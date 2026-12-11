import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { startIsolatedPostgres } from './isolated-environment.mjs'
import { fingerprintTables, verifyTableFingerprints } from './recovery-snapshot.mjs'
import { writePrivateRecoveryFile } from './private-recovery-files.mjs'
import { readRuntimeConfig } from './runtime-config.mjs'
import { captureStructure, normalizeStructure, compareStructure } from '../packages/database-readiness/structure-contract.js'

const [release, backup, planFile, bin] = process.argv.slice(2, 6).map(value => resolve(value))
const expectedPending = (process.argv[6] ?? '0119,0120,0121,0122,0123,0124').split(',')
assert.ok(expectedPending.length && expectedPending.every(value => /^\d{4}$/.test(value)))
assert.ok(release && backup && planFile && bin)
const plan = JSON.parse(await readFile(planFile, 'utf8'))
assert.deepEqual(plan.snapshot.pending.map(name => name.slice(0, 4)), expectedPending)
const dump = join(backup, 'database.dump'), report = JSON.parse(await readFile(join(backup, 'rehearsal-report.json'), 'utf8'))
assert.equal(createHash('sha256').update(await readFile(dump)).digest('hex'), report.dumpSha256)
const original = JSON.parse(await readFile(join(backup, 'table-fingerprints.json'), 'utf8'))
// Single-transaction restores retain locks across every tenant's tables and constraints.
const instance = await startIsolatedPostgres(bin, { maxLocksPerTransaction: 1024 })
const { Pool } = createRequire(join(release, 'apps/api/package.json'))('pg')
const admin = new Pool(instance.connection)
let pool
try {
  await admin.query('CREATE DATABASE "' + instance.database + '"')
  await promisify(execFile)(join(bin, 'pg_restore.exe'), ['--no-password', '--no-owner', '--no-acl', '--no-tablespaces', '--exit-on-error', '--single-transaction', '--dbname=' + instance.database, dump],
    { env: { ...instance.env, PGOPTIONS: '-c timezone=UTC' }, windowsHide: true, timeout: 600000, maxBuffer: 1024 * 1024 })
  pool = new Pool({ ...instance.connection, database: instance.database, max: 1, options: '-c timezone=UTC -c search_path=public -c lock_timeout=5s' })
  verifyTableFingerprints(original, await fingerprintTables(pool))
  console.log('PASS all restored table fingerprints match the backup snapshot')
  const { inspectMigrationApproval, runMigrations } = await import(pathToFileURL(join(release, 'apps/api/dist/src/db/migrations.js')).href)
  const approval = await inspectMigrationApproval(pool, join(release, 'db/migrations'))
  assert.deepEqual(approval.pending, plan.snapshot.pending)
  assert.deepEqual(approval.files, plan.snapshot.files)
  const result = await runMigrations(pool, join(release, 'db/migrations'), { approval })
  const oldTables = new Set(original.map(table => table.schema + '.' + table.name))
  const republishOnly = expectedPending.length === 1 && expectedPending[0] === '0131'
  const republishSchemas = republishOnly ? ['public', ...(await pool.query("SELECT schema_name FROM public.organization_schemas WHERE schema_name <> 'public'")).rows.map(row => row.schema_name)] : []
  for (const schema of republishSchemas) {
    assert.match(schema, /^(public|company_[0-9a-f]{32})$/)
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM "' + schema + '".channel_publication_executions WHERE superseded_at IS NOT NULL')).rows[0].count, 0,
      'Migration must not supersede any existing execution')
  }
  const after = await fingerprintTables(pool, { omitPublicationSupersededSchemas: republishSchemas })
  verifyTableFingerprints(original, after.filter(table => oldTables.has(table.schema + '.' + table.name)), { excludeLedger: true })
  const pending = (await inspectMigrationApproval(pool, join(release, 'db/migrations'))).pending
  assert.deepEqual(pending, [])
  const { checkReleaseReadiness } = await import(pathToFileURL(join(release, 'apps/api/dist/src/db/release-readiness.js')).href)
  // --no-acl restores default PUBLIC function execution; reestablish owner-only control in this disposable clone.
  await pool.query('REVOKE ALL ON SCHEMA recovery_control FROM PUBLIC; REVOKE ALL ON ALL TABLES IN SCHEMA recovery_control FROM PUBLIC; REVOKE ALL ON ALL FUNCTIONS IN SCHEMA recovery_control FROM PUBLIC')
  const prior = process.env
  process.env = readRuntimeConfig(resolve(import.meta.dirname, '..')).env
  try { await checkReleaseReadiness(pool) }
  catch (error) {
    const contract = JSON.parse(await readFile(join(release, 'packages/database-readiness/structure-contract.json'), 'utf8'))
    const companies = (await pool.query('SELECT organization_id,schema_name FROM public.organization_schemas')).rows
    await pool.query('SET search_path=pg_catalog,public')
    const rows = await captureStructure(pool, ['public', ...companies.map(company => company.schema_name)])
    const differences = []
    for (const [schema, expected, organizationId] of [['public', contract.public, undefined],
      ...companies.map(company => [company.schema_name, contract.company, company.organization_id])]) {
      const actual = normalizeStructure(rows, schema, organizationId)
      for (const object of expected) {
        const found = actual.find(row => row.kind === object.kind && row.name === object.name)
        try { compareStructure(found ? [found] : [], [object], schema) }
        catch { differences.push({ schema, expected: object, actual: found ?? null }) }
      }
    }
    await writePrivateRecoveryFile(join(backup, 'rehearsal-structure-differences.json'), JSON.stringify(differences, null, 2))
    console.error('Rehearsal structure differences: ' + differences.map(item => item.schema + '.' + item.expected.kind + ':' + item.expected.name).join(', '))
    throw error
  } finally { process.env = prior }
  const evidence = { passed: true, dumpSha256: report.dumpSha256, tables: original.length,
    migrated: result.applied, existingBusinessRowsUnchanged: true, releaseReadiness: true,
    planSnapshotSha256: plan.snapshotSha256, checkedAt: new Date().toISOString(),
    limitations: 'Read-only source backup; frozen cutover backup and writer drain still required before business migration.' }
  await writePrivateRecoveryFile(join(backup, 'channel-migration-rehearsal.json'), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence, null, 2))
} finally {
  try { await pool?.end(); await admin.end() }
  finally { await instance.stop() }
}
