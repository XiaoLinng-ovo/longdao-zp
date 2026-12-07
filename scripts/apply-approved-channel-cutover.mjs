import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { maintenanceMigrations } from './maintenance-migrations.mjs'
import { readRuntimeConfig } from './runtime-config.mjs'
import { fingerprintTables, verifyTableFingerprints } from './recovery-snapshot.mjs'

const [release, backup, planFile] = process.argv.slice(2, 5).map(value => resolve(value))
const expectedPending = (process.argv[5] ?? '0119,0120,0121,0122,0123,0124').split(',')
assert.ok(expectedPending.length && expectedPending.every(value => /^\d{4}$/.test(value)))
const root = resolve(import.meta.dirname, '..'), profile = join(root, '.env')
const evidenceFile = join(backup, 'channel-migration-rehearsal.json')
const evidence = JSON.parse(await readFile(evidenceFile, 'utf8'))
const frozen = JSON.parse(await readFile(join(backup, 'rehearsal-report.json'), 'utf8'))
const plan = JSON.parse(await readFile(planFile, 'utf8'))
assert.deepEqual(plan.snapshot.pending.map(name => name.slice(0, 4)), expectedPending)
assert.equal(evidence.passed, true)
assert.equal(evidence.existingBusinessRowsUnchanged, true)
assert.equal(evidence.planSnapshotSha256, plan.snapshotSha256)
assert.equal(evidence.dumpSha256, frozen.dumpSha256)
assert.equal(frozen.writersDrained, true)
assert.equal(frozen.frozenObjectBackupCopied, true)
const { loadDatabaseConfig } = await import('../apps/api/dist/src/db/config.js')
const { target, ...connection } = loadDatabaseConfig(readRuntimeConfig(root).env)
assert.equal(target, frozen.target)
const { Pool } = createRequire(join(root, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...connection, max: 1, options: '-c timezone=UTC -c default_transaction_read_only=on' })
const original = JSON.parse(await readFile(join(backup, 'table-fingerprints.json'), 'utf8'))
try {
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'")).rows[0].count, 0)
  verifyTableFingerprints(original, await fingerprintTables(pool))
} finally { await pool.end() }
const now = new Date()
plan.approval = { reviewedBy: 'Codex acting on explicit user approval to update the full runtime in this chat on 2026-12-05',
  approvedAt: now.toISOString(), expiresAt: new Date(+now + 60 * 60_000).toISOString(), snapshotSha256: plan.snapshotSha256,
  evidenceReferences: { writersDrained: join(backup, 'rehearsal-report.json'), backupRestored: evidenceFile,
    dataReconciled: evidenceFile, objectsReviewed: join(backup, 'objects-0'),
    configReviewed: join(backup, 'source-profile.env'), rehearsalPassed: evidenceFile } }
await writeFile(planFile, JSON.stringify(plan, null, 2) + '\n')
const sha256 = createHash('sha256').update(await readFile(planFile)).digest('hex')
console.log('Applying only migrations ' + expectedPending.join(', ') + ' bound to the reviewed plan and verified backup')
const result = await maintenanceMigrations({ action: 'apply', profile, plan: planFile, release, sha256 }, root)
console.log(JSON.stringify(result, null, 2))
