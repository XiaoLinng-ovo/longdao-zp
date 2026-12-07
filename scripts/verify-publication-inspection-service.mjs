import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readRuntimeConfig } from './runtime-config.mjs'

const [organizationId, ownerUserId, jobId, executionId, screenshotPath, mode] = process.argv.slice(2)
assert([7, 8].includes(process.argv.length))
assert(mode === undefined || mode === '--interactive')
for (const id of [organizationId, ownerUserId, jobId, executionId]) assert.match(id ?? '', /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
const root = process.cwd(), env = readRuntimeConfig(root).env
Object.assign(process.env, env)
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const load = path => import(pathToFileURL(join(active.directory, 'apps/api/dist/src', path + '.js')).href)
const { loadDatabaseConfig } = await load('db/config')
const { createConfiguredChannelLogin } = await load('integrations/channels/automation/login-service')
const { ChannelPublicationExecutionService } = await load('integrations/channels/automation/publication-execution-service')
const { ChannelPublicationExecutionStore } = await load('integrations/channels/automation/publication-execution-store')
const { ChannelPublicationStore } = await load('integrations/channels/automation/publication-store')
const { ChannelFoundationStore } = await load('integrations/channels/automation/foundation-store')
const { target, ...config } = loadDatabaseConfig(env)
const { Pool } = createRequire(join(active.directory, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...config, max: 2 })
const login = createConfiguredChannelLogin(pool, true)
assert(login)
try {
  const store = new ChannelPublicationExecutionStore(pool, organizationId, ownerUserId)
  const before = await store.get(jobId, executionId)
  const service = new ChannelPublicationExecutionService({ organizationId, ownerUserId, provider: 'boss' }, store,
    new ChannelPublicationStore(pool, organizationId, ownerUserId), login,
    id => new ChannelFoundationStore(pool, organizationId, ownerUserId).getConnection(id))
  let result, interactionVerified = false, dynamicFramesRead = 0
  if (mode === '--interactive') {
    const opened = await service.openInspection(jobId, executionId)
    const binding = { organizationId, ownerUserId, provider: 'boss', connectionId: opened.connection.id }
    try {
      assert.equal(opened.login.state, 'waiting_login')
      const current = await login.read(binding, opened.login.sessionId)
      const after = await login.act(binding, opened.login.sessionId, current.sequence, { kind: 'key', key: 'Tab' })
      assert.equal(after.sessionId, opened.login.sessionId)
      assert(after.sequence > current.sequence); assert(after.frame)
      // Verified 1280x800 desktop: this is the read-only All tab, not the Publish button.
      const clicked = await login.act(binding, opened.login.sessionId, after.sequence, { kind: 'click', x: 225, y: 90 })
      assert(clicked.sequence > after.sequence); assert(clicked.frame)
      let latest = clicked
      for (let index = 0; index < 3; index++) {
        await new Promise(done => setTimeout(done, 1500))
        const next = await login.read(binding, opened.login.sessionId)
        assert.equal(next.state, 'waiting_login'); assert(next.frame)
        assert(next.sequence > latest.sequence)
        latest = next; dynamicFramesRead++
      }
      result = { ...opened.inspection, frame: latest.frame }; interactionVerified = true
    } finally {
      const closed = await login.stop(binding, opened.login.sessionId)
      assert(['closed', 'saved'].includes(closed.state))
    }
  } else result = await service.inspect(jobId, executionId)
  assert.deepEqual(await store.get(jobId, executionId), before, 'Read-only inspection must preserve the original ledger')
  if (result.frame) await writeFile(screenshotPath, Buffer.from(result.frame.image.split(',')[1], 'base64'))
  const inspectionCompleted = result.state === 'not_found' || result.state === 'candidates_found'
  console.log(JSON.stringify({ ...result, frame: result.frame ? { width: result.frame.width, height: result.frame.height, screenshotPath } : null,
    inspectionCompleted, interactionVerified, dynamicFramesRead, originalLedgerUnchanged: true, realSubmit: false }))
  if (!inspectionCompleted) process.exitCode = 1
} catch (error) { console.error(JSON.stringify({ code: error.code ?? error.message, realSubmit: false })); process.exitCode = 1 }
finally { try { await login.close() } finally { await pool.end() } }
