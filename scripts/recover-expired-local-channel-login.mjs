import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { resolve, join } from 'node:path'
import { promisify } from 'node:util'
import { readRuntimeConfig } from './runtime-config.mjs'
import { preparePrivateRecoveryDirectory, writePrivateRecoveryFile } from './private-recovery-files.mjs'
import { loadDatabaseConfig } from '../apps/api/dist/src/db/config.js'
import { resolveChannelLoginConfig } from '../apps/api/dist/src/integrations/channels/automation/login-runtime-settings.js'
import { organizationSchemaName } from '../apps/api/dist/src/db/tenant-context.js'

// Local-only operator recovery. Expiry alone is never proof that a browser stopped.
const [connectionId, sessionId, flag] = process.argv.slice(2)
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
assert(uuid.test(connectionId ?? '') && uuid.test(sessionId ?? ''), 'Explicit connection and session UUIDs are required')
assert(flag === undefined || flag === '--apply', 'Only --apply is supported; otherwise this is a dry run')
const root = resolve(import.meta.dirname, '..')
const env = readRuntimeConfig(root).env
const { target, ...db } = loadDatabaseConfig(env)
const databaseHost = db.connectionString ? new URL(db.connectionString).hostname : db.host
assert(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(databaseHost), 'This recovery procedure is local-only')
const { Pool } = createRequire(join(root, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...db, max: 1 })
const execute = promisify(execFile)
let client
let committed = false
try {
  const config = await resolveChannelLoginConfig(pool, true, env)
  for (const key of config?.keys.values() ?? []) key.fill(0)
  assert(config?.mode === 'remote' && config.endpoint?.origin === 'http://127.0.0.1:4010', 'Expected local private executor')
  client = await pool.connect()
  await client.query('BEGIN')
  await client.query("SET LOCAL lock_timeout='5s'")
  await client.query('SELECT pg_advisory_xact_lock(782336,1)')
  const claims = (await client.query('SELECT *, expires_at<clock_timestamp() AS expired FROM public.channel_login_runtime_claims ORDER BY slot FOR UPDATE')).rows
  assert.equal(claims.length, 1, 'Refuse recovery while another login reservation exists')
  const claim = claims[0]
  assert.equal(claim.connection_id, connectionId)
  assert.equal(claim.session_id, sessionId)
  assert(['active', 'recovery_required'].includes(claim.state), 'Only expired login reservations can be recovered')
  assert.equal(claim.expired, true, 'Never recover an unexpired login')
  const schema = organizationSchemaName(claim.organization_id)
  const before = (await client.query(`SELECT * FROM ${schema}.channel_browser_connections
    WHERE id=$1 AND organization_id=$2 AND owner_user_id=$3 FOR UPDATE`,
  [connectionId, claim.organization_id, claim.owner_user_id])).rows[0]
  assert.equal(before?.status, 'running')
  assert.equal(before.revision, claim.connection_revision)
  const response = await fetch(new URL('/health', config.endpoint), {
    headers: { authorization: 'Bearer ' + config.token }, redirect: 'error', signal: AbortSignal.timeout(5000),
  })
  assert.equal(response.status, 200)
  const health = await response.json()
  assert.equal(health.ok, true)
  assert.equal(health.service, 'smartrecruit-channel-desktop')
  assert.equal(health.protocol, 1)
  assert.equal(health.sessions, 0, 'Executor must confirm no retained sessions')
  const containers = await execute('D:/docker/resources/bin/docker.exe', [
    'ps', '-a', '--filter', 'label=smartrecruit.role=channel-login', '--format', '{{.ID}}',
  ], { windowsHide: true, timeout: 15000 })
  assert.equal(containers.stdout.trim(), '', 'No channel browser container may remain')
  const expectedStatus = before.credential_envelope === null ? 'login_required' : 'needs_verification'
  const evidence = { target, checkedAt: new Date().toISOString(), executor: health,
    noChannelContainers: true, claim, connectionBefore: before, expectedStatus }
  if (flag !== '--apply') {
    console.log(JSON.stringify({ dryRun: true, connectionId, sessionId, expired: true,
      state: claim.state, executorSessions: 0, channelContainers: 0, expectedStatus }, null, 2))
  } else {
    const audit = join(root, 'logs/runtime/channel-recovery-' + new Date().toISOString().replaceAll(/[:.]/g, '-'))
    await preparePrivateRecoveryDirectory(audit)
    await writePrivateRecoveryFile(join(audit, 'before.json'), JSON.stringify(evidence, null, 2) + '\n')
    const updated = await client.query(`UPDATE ${schema}.channel_browser_connections
      SET status=$5,automation_enabled=false,last_verified_at=NULL,revision=revision+1,updated_at=clock_timestamp()
      WHERE id=$1 AND organization_id=$2 AND owner_user_id=$3 AND revision=$4 AND status='running'
      RETURNING id,status,revision,credential_revision,credential_envelope`,
    [connectionId, claim.organization_id, claim.owner_user_id, claim.connection_revision, expectedStatus])
    assert.equal(updated.rowCount, 1)
    assert.equal(updated.rows[0].credential_revision, before.credential_revision)
    assert.deepEqual(updated.rows[0].credential_envelope, before.credential_envelope)
    const deleted = await client.query(`DELETE FROM public.channel_login_runtime_claims
      WHERE connection_id=$1 AND session_id=$2 AND runtime_id=$3 AND state=$4
      AND expires_at<clock_timestamp()`, [connectionId, sessionId, claim.runtime_id, claim.state])
    assert.equal(deleted.rowCount, 1)
    await client.query('COMMIT'); committed = true
    await writePrivateRecoveryFile(join(audit, 'result.json'), JSON.stringify({ recovered: true, connectionId,
      sessionId, status: expectedStatus, revision: updated.rows[0].revision, credentialsPreserved: true }, null, 2) + '\n')
    console.log(JSON.stringify({ recovered: true, status: expectedStatus, credentialsPreserved: true, audit }, null, 2))
  }
} finally {
  try { if (client && !committed) await client.query('ROLLBACK') }
  finally { client?.release(); await pool.end() }
}
