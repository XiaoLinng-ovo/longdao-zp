import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { readRuntimeConfig } from './runtime-config.mjs'
import { inspectCompanyData } from './check-company-schemas.mjs'
import { fingerprintTables, verifyTableFingerprints } from './recovery-snapshot.mjs'
import { fingerprintSelection } from './company-data-model.mjs'
import { preparePrivateRecoveryDirectory, protectRecoveryPath, writePrivateRecoveryFile } from './private-recovery-files.mjs'

// Only the single channel-settings audit explicitly reviewed by the operator.
export const reviewedAudit = Object.freeze({
  organizationId: '00000000-0000-4000-8000-000000000028',
  schema: 'company_00000000000040008000000000000028',
  id: '06a59882-c2ce-43ca-9fc3-967d251397aa',
  action: 'admin.channel_settings.update',
  sha256: '859c4e6e1981259104151323dd05688a98726f6cdbc7bd34a7fb960394a19b9b',
})
const hash = value => createHash('sha256').update(value).digest('hex')

// Caller holds a transaction; this function never commits or alters the source.
export async function repairReviewedChannelAudit(client) {
  const { organizationId: org, schema, id, action, sha256 } = reviewedAudit
  await client.query("SET LOCAL lock_timeout='5s'")
  await client.query("SET LOCAL statement_timeout='120s'")
  await client.query("SET LOCAL timezone='UTC'")
  for (const name of ['smartrecruit:migrations', 'smartrecruit:company-data-maintenance']) {
    assert((await client.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked', [name])).rows[0].locked)
  }
  await client.query('LOCK TABLE recovery_control.company_data_cutovers IN SHARE MODE')
  await client.query('LOCK TABLE public.audit_logs,"' + schema + '".audit_logs IN SHARE ROW EXCLUSIVE MODE')
  assert.equal((await client.query('SELECT public.read_company_data_cutover($1) AS cutover', [org])).rows[0].cutover, null)
  const columns = (await client.query("SELECT table_schema,array_agg(column_name::text ORDER BY ordinal_position) AS names FROM information_schema.columns WHERE table_name='audit_logs' AND table_schema=ANY($1) GROUP BY table_schema ORDER BY table_schema", [['public', schema]])).rows
  assert.equal(columns.length, 2)
  assert.deepEqual(columns[0].names, columns[1].names)
  const triggers = (await client.query("SELECT n.nspname AS schema,t.tgname,pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE NOT t.tgisinternal AND c.relname='audit_logs' AND n.nspname=ANY($1) ORDER BY n.nspname,t.tgname", [['public', schema]])).rows
  assert.equal(triggers.length, 4)
  assert(triggers.every(t => ['company_legacy_snapshot_guard', 'company_legacy_snapshot_no_truncate'].includes(t.tgname) && t.definition.includes('guard_company_legacy_snapshot()')))
  const rules = await client.query('SELECT 1 FROM pg_rewrite WHERE ev_class=ANY($1::regclass[])', [['public.audit_logs', schema + '.audit_logs']])
  assert.equal(rules.rowCount, 0)
  const beforeCheck = await inspectCompanyData(client, { compareLegacy: true, classifyKeys: true, includeEntries: true })
  const differences = beforeCheck.companies.flatMap(c => c.differences.map(d => ({ organizationId: c.organization_id, ...d })))
  assert.equal(differences.length, 1, 'Only the reviewed difference may be repaired')
  const difference = differences[0]
  assert.equal(difference.organizationId, org)
  assert.equal(difference.table, 'audit_logs')
  assert.equal(difference.legacyOnly, 1)
  assert.equal(difference.companyOnly, 0)
  assert.equal(difference.conflicting, 0)
  assert.deepEqual(difference.entries.map(e => ({ id: e.primaryKey[0], sha256: e.legacyHash })), [{ id, sha256 }])
  const provenance = (await client.query("SELECT a.action,a.organization_id,a.resource_type,a.resource_id,(u.id IS NOT NULL) AS actor_exists,encode(sha256(convert_to(to_jsonb(a)::text,'UTF8')),'hex') AS sha256 FROM public.audit_logs a LEFT JOIN public.users u ON u.id=a.actor_user_id WHERE a.id=$1", [id])).rows[0]
  assert.equal(provenance?.sha256, sha256)
  assert.equal(provenance.action, action)
  assert.equal(provenance.organization_id, org)
  assert.equal(provenance.resource_type, 'env_file')
  assert.equal(provenance.resource_id, null)
  assert.equal(provenance.actor_exists, true)
  assert.equal((await client.query('SELECT 1 FROM "' + schema + '".audit_logs WHERE id=$1', [id])).rowCount, 0)
  const before = await fingerprintTables(client)
  const existing = await fingerprintSelection(client, 'SELECT * FROM "' + schema + '".audit_logs WHERE id<>$1', [id])
  const columnList = columns[0].names.map(n => '"' + n.replaceAll('"', '""') + '"').join(',')
  const copied = await client.query('INSERT INTO "' + schema + '".audit_logs (' + columnList + ') SELECT ' + columnList + ' FROM public.audit_logs WHERE id=$1 AND organization_id=$2 RETURNING id', [id, org])
  assert.equal(copied.rowCount, 1)
  assert.equal((await client.query('SELECT c.id FROM "' + schema + '".audit_logs c JOIN public.audit_logs p USING(id) WHERE c.id=$1 AND to_jsonb(c)=to_jsonb(p)', [id])).rowCount, 1)
  assert.deepEqual(await fingerprintSelection(client, 'SELECT * FROM "' + schema + '".audit_logs WHERE id<>$1', [id]), existing)
  const after = await fingerprintTables(client)
  const unrelated = t => t.schema !== schema || t.name !== 'audit_logs'
  verifyTableFingerprints(before.filter(unrelated), after.filter(unrelated))
  assert.equal(BigInt(after.find(t => !unrelated(t)).rows), BigInt(before.find(t => !unrelated(t)).rows) + 1n)
  const afterCheck = await inspectCompanyData(client, { compareLegacy: true })
  assert.equal(afterCheck.ready, true)
  return { inserted: 1, id, sourceSha256: sha256, before, after, noDeletion: true, noCutoverChange: true, noOtherTableChanged: true, companyChecksReady: true }
}

async function main() {
  const [mode, output] = process.argv.slice(2)
  assert.equal(mode, '--apply-reviewed')
  assert.equal(process.argv.length, 4)
  assert(isAbsolute(output ?? ''))
  const root = process.cwd(), configuration = readRuntimeConfig(root)
  const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
  Object.assign(process.env, configuration.env)
  const { Pool } = createRequire(join(active.directory, 'apps/api/package.json'))('pg')
  const { loadDatabaseConfig } = await import(pathToFileURL(join(active.directory, 'apps/api/dist/src/db/config.js')).href)
  const { target, ...connection } = loadDatabaseConfig(configuration.env)
  const pool = new Pool({ ...connection, max: 1, connectionTimeoutMillis: 5000, application_name: 'smartrecruit-reviewed-audit-maintenance' })
  const run = promisify(execFile)
  await preparePrivateRecoveryDirectory(output)
  try {
    const { stdout } = await run(process.execPath, ['scripts/runtime-control.mjs', 'status'], { cwd: root, windowsHide: true }).catch(error => {
      assert(error.stdout, 'Could not inspect managed runtime')
      return { stdout: error.stdout }
    })
    const status = JSON.parse(stdout)
    assert(status.managed && status.processes.length === 3 && status.processes.every(p => p.pid === 0 && p.status === 'stopped'), 'Main services must be stopped')
    const token = (await readFile(join(root, 'logs/runtime/channel-secrets/executor-token'), 'utf8')).trim()
    const response = await fetch('http://127.0.0.1:4010/health', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) })
    assert(response.ok)
    const broker = await response.json()
    assert.equal(broker.sessions, 0)
    const backup = join(output, 'database.dump')
    const url = connection.connectionString ? new URL(connection.connectionString) : null
    const fields = url ? { host: url.hostname, port: url.port || '5432', user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database: decodeURIComponent(url.pathname.slice(1)) } : connection
    assert(fields.host && fields.port && fields.user && fields.database, 'Explicit PostgreSQL connection fields are required for backup')
    const pgEnv = { ...process.env, PGPASSWORD: fields.password ?? process.env.PGPASSWORD, PGSSLMODE: url?.searchParams.get('sslmode') || (connection.ssl ? 'require' : 'disable') }
    const args = ['-h', fields.host, '-p', String(fields.port), '-U', fields.user, '-d', fields.database, '--format=custom', '--file', backup]
    console.log(JSON.stringify({ stage: 'backup', target }))
    await run('D:/software/pgsql/bin/pg_dump.exe', args, { env: pgEnv, windowsHide: true, timeout: 180000, maxBuffer: 1024 * 1024 })
    await protectRecoveryPath(backup)
    await run('D:/software/pgsql/bin/pg_restore.exe', ['--list', backup], { windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })
    const backupSha256 = hash(await readFile(backup))
    const client = await pool.connect()
    try {
      console.log(JSON.stringify({ stage: 'rollback_rehearsal' }))
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      const rehearsal = await repairReviewedChannelAudit(client)
      await client.query('ROLLBACK')
      assert.equal((await client.query('SELECT 1 FROM "' + reviewedAudit.schema + '".audit_logs WHERE id=$1', [reviewedAudit.id])).rowCount, 0)
      await writePrivateRecoveryFile(join(output, 'rehearsal.json'), JSON.stringify({ ...rehearsal, rolledBack: true, backupSha256 }, null, 2))
      const approval = { operation: 'single-reviewed-channel-settings-audit', reviewedAudit, backupSha256, approvedBy: 'user-authorized-in-current-chat', approvedAt: new Date().toISOString(), rehearsalPassed: true }
      const planSha256 = hash(JSON.stringify(approval))
      await writePrivateRecoveryFile(join(output, 'approval.json'), JSON.stringify({ ...approval, planSha256 }, null, 2))
      console.log(JSON.stringify({ stage: 'apply', planSha256 }))
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
      const result = await repairReviewedChannelAudit(client)
      const receipt = { operation: approval.operation, id: reviewedAudit.id, inserted: 1, noDeletion: true, noOtherBusinessTableChanged: true, companyChecksReady: true }
      await client.query('INSERT INTO recovery_control.maintenance_receipts(plan_sha256,organization_id,intent,approved_by,evidence,result) VALUES($1,$2,$3,$4,$5,$6)', [planSha256, reviewedAudit.organizationId, 'reconcile', approval.approvedBy, JSON.stringify({ backupSha256, rehearsal: join(output, 'rehearsal.json'), approval: join(output, 'approval.json') }), JSON.stringify(receipt)])
      await writePrivateRecoveryFile(join(output, 'precommit.json'), JSON.stringify({ ...result, receipt, planSha256 }, null, 2))
      await client.query('COMMIT')
      await writePrivateRecoveryFile(join(output, 'committed.json'), JSON.stringify({ ...receipt, planSha256, committedAt: new Date().toISOString() }, null, 2))
      console.log(JSON.stringify({ ...receipt, planSha256, evidenceDirectory: output }))
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  } finally { await pool.end() }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main() }
  catch (error) { console.error(JSON.stringify({ failed: true, code: error.code ?? error.message })); process.exitCode = 1 }
}
