// Operator acceptance: restore one explicitly selected connection, never submit.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readRuntimeConfig } from './runtime-config.mjs'

const [connectionId, evidencePath] = process.argv.slice(2)
assert.match(connectionId ?? '', /^[a-f0-9-]{36}$/)
assert(evidencePath, 'Explicit private recovery evidence is required for scope selection')
const root = process.cwd(), env = readRuntimeConfig(root).env
assert(!process.argv.slice(4).length, 'Unexpected arguments')
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const claim = JSON.parse(await readFile(evidencePath, 'utf8')).claim
assert.equal(claim.connection_id, connectionId)
Object.assign(process.env, env)
const load = path => import(pathToFileURL(join(active.directory, 'apps/api/dist/src', path + '.js')).href)
const { loadDatabaseConfig } = await load('db/config')
const { createConfiguredChannelLogin } = await load('integrations/channels/automation/login-service')
const { organizationSchemaName } = await load('db/tenant-context')
const { target, ...db } = loadDatabaseConfig(env)
const { Pool } = createRequire(join(active.directory, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...db, max: 2 })
const scope = { organizationId: claim.organization_id, ownerUserId: claim.owner_user_id, connectionId, provider: 'boss' }
const service = createConfiguredChannelLogin(pool, true)
assert(service)
let stopped = false
let lifetime
async function stop() {
  if (stopped) return
  stopped = true
  clearTimeout(lifetime)
  process.stdin.pause()
  await service.close()
  await pool.end()
  // Let the remote child's asynchronous release RPC drain before process exit.
  process.exitCode = 0
}
try {
  const row = (await pool.query(`SELECT revision,credential_envelope IS NOT NULL AS saved
    FROM ${organizationSchemaName(scope.organizationId)}.channel_browser_connections
    WHERE id=$1 AND owner_user_id=$2`, [connectionId, scope.ownerUserId])).rows[0]
  assert(row?.saved, 'Saved platform session required')
  const draft = (await pool.query(`SELECT id,content FROM ${organizationSchemaName(scope.organizationId)}.channel_publication_drafts
    WHERE connection_id=$1 AND owner_user_id=$2 ORDER BY updated_at DESC LIMIT 1`, [connectionId, scope.ownerUserId])).rows[0]
  assert(draft, 'Existing publication draft required; do not open unrelated accounts')
  const view = await service.start(scope, row.revision)
  console.log(JSON.stringify({ sessionId: view.sessionId, state: view.state, expiresAt: view.expiresAt, realSubmit: false }))
  let busy = false
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', value => {
    if (value.trim() === 'stop' && !busy) void stop()
    if (value.trim() === 'prepare' && !busy) {
      busy = true
      const started = Date.now()
      void service.publication(scope, view.sessionId, { kind: 'prepare', content: draft.content }).then(result => {
        console.log(JSON.stringify({ seconds: (Date.now() - started) / 1000, state: result.state,
          reason: result.reason ?? '', snapshotReturned: !!result.snapshot, realSubmit: false }))
      }).catch(error => console.error(JSON.stringify({ prepareFailed: true, code: error.code ?? error.message })))
        .finally(() => { busy = false })
    }
  })
  lifetime = setTimeout(() => void stop(), 8 * 60_000)
  process.once('SIGINT', () => void stop())
} catch (error) {
  console.error(JSON.stringify({ failed: true, code: error.code ?? error.message }))
  await stop()
  process.exitCode = 1
}
