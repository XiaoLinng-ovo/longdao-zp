// Explicitly scoped operator verification. This script never submits a publication.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { readRuntimeConfig } from './runtime-config.mjs'

const [organizationId, ownerUserId, connectionId, jobId, screenshotPath] = process.argv.slice(2)
assert.equal(process.argv.length, 7)
for (const id of [organizationId, ownerUserId, connectionId, jobId]) {
  assert.match(id ?? '', /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
}
assert(screenshotPath)
const root = process.cwd()
const env = readRuntimeConfig(root).env
Object.assign(process.env, env)
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const load = path => import(pathToFileURL(join(active.directory, 'apps/api/dist/src', path + '.js')).href)
const { loadDatabaseConfig } = await load('db/config')
const { createConfiguredChannelLogin } = await load('integrations/channels/automation/login-service')
const { organizationSchemaName } = await load('db/tenant-context')
const { target, ...config } = loadDatabaseConfig(env)
const { Pool } = createRequire(join(active.directory, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...config, max: 2 })
const scope = { organizationId, ownerUserId, connectionId, provider: 'boss' }
const service = createConfiguredChannelLogin(pool, true)
assert(service)
let sessionId
try {
  const schema = organizationSchemaName(organizationId)
  const connection = (await pool.query(
    'SELECT revision, credential_envelope IS NOT NULL AS saved FROM ' + schema + '.channel_browser_connections WHERE id=$1 AND owner_user_id=$2 AND organization_id=$3',
    [connectionId, ownerUserId, organizationId])).rows[0]
  assert(connection?.saved, 'Selected connection must have a saved session')
  const draft = (await pool.query(
    'SELECT content FROM ' + schema + '.channel_publication_drafts WHERE connection_id=$1 AND owner_user_id=$2 AND organization_id=$3 AND job_id=$4 ORDER BY updated_at DESC LIMIT 1',
    [connectionId, ownerUserId, organizationId, jobId])).rows[0]
  assert(draft, 'Selected job must have an existing publication draft')
  const initial = await service.start(scope, connection.revision)
  sessionId = initial.sessionId
  console.log(JSON.stringify({ sessionId, initialState: initial.state, realSubmit: false }))
  let readyView = initial
  for (let attempt = 0; attempt < 12; attempt++) {
    await delay(3000)
    try { readyView = await service.read(scope, sessionId) }
    catch (error) { console.log(JSON.stringify({ waitingForFrame: true, code: error.code ?? error.message })); continue }
    if (readyView.frame) break
  }
  assert(readyView.frame, 'Platform desktop did not become ready within 36 seconds')
  const loadingPath = screenshotPath + '.loading.jpg'
  await writeFile(loadingPath, Buffer.from(readyView.frame.image.split(',')[1], 'base64'))
  console.log(JSON.stringify({ screenshotPath: loadingPath, stage: 'initial_page_only', formVerified: false }))
  await delay(5000)
  const started = Date.now()
  const result = await service.publication(scope, sessionId, { kind: 'prepare', content: draft.content })
  console.log(JSON.stringify({ state: result.state, reason: result.reason ?? '', snapshot: result.snapshot ?? null,
    seconds: (Date.now() - started) / 1000, realSubmit: false }))
  const view = await service.read(scope, sessionId)
  if (view.frame?.image) {
    const resultPath = result.state === 'awaiting_confirmation' ? screenshotPath : screenshotPath + '.failed.jpg'
    await writeFile(resultPath, Buffer.from(view.frame.image.split(',')[1], 'base64'))
    console.log(JSON.stringify({ screenshotPath: resultPath, stage: result.state, formVerified: result.state === 'awaiting_confirmation' }))
  }
  if (result.state !== 'awaiting_confirmation') process.exitCode = 2
} catch (error) {
  console.error(JSON.stringify({ failed: true, code: error.code ?? error.message, realSubmit: false }))
  process.exitCode = 1
} finally {
  try {
    if (sessionId) {
      const stopped = await service.stop(scope, sessionId)
      console.log(JSON.stringify({ cleanupState: stopped.state }))
      if (stopped.state !== 'closed') process.exitCode = 1
    }
    await service.close()
    await delay(1000)
  } finally { await pool.end() }
}
