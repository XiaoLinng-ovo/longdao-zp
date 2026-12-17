import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import type { BrowserChannelProvider, ChannelConnectionRecord } from '@smartrecruit-pro/contracts'
import { loadConfig } from '../../../config.js'
import { errorMiddleware } from '../../../error-middleware.js'
import { compose, type Middleware } from '../../../http.js'
import { requestIdMiddleware } from '../../../middleware.js'
import { createWorkspaceContextMiddleware } from '../../../auth/workspace-context.js'
import { handleChannelConnectionRequest, type PersonalConnectionStore } from './connection-routes.js'
import { ChannelConnectionConflictError, ChannelConnectionHasHistoryError, ChannelConnectionNotFoundError } from './foundation-store.js'
import type { ChannelLoginService } from './login-service.js'

const organizationId = '11111111-1111-4111-8111-111111111111'
const ownerUserId = '22222222-2222-4222-8222-222222222222'
const connectionId = '33333333-3333-4333-8333-333333333333'
const otherId = '44444444-4444-4444-8444-444444444444'
let enabled = true, authenticated = true, workspace: string | undefined = organizationId
let allowedProviders: BrowserChannelProvider[] = ['boss']
let calls = 0
let login: ChannelLoginService | undefined
let current: ChannelConnectionRecord
const record = (): ChannelConnectionRecord => ({ id: connectionId, organizationId, ownerUserId, provider: 'boss',
  label: 'My account', status: 'login_required', revision: 1, automationEnabled: false })
const factory = (organization: string, owner: string): PersonalConnectionStore => {
  calls += 1
  assert.equal(organization, organizationId)
  assert.equal(owner, ownerUserId)
  return {
    async createConnection(provider, label) { current = { ...record(), provider, label }; return { ...current, cookie: 'SECRET' } },
    async listConnectionPage(limit, after) {
      assert.equal(limit, 20)
      assert.ok(after === undefined || after === connectionId)
      return { items: after ? [] : [{ ...current, cookie: 'SECRET' }], nextCursor: after ? null : connectionId }
    },
    async getConnection(id) {
      if (id !== connectionId) throw new ChannelConnectionNotFoundError()
      return current
    },
    async deleteUnusedConnection(id, revision) {
      if (id !== connectionId) throw new ChannelConnectionNotFoundError()
      if (revision !== current.revision || current.status === 'running') throw new ChannelConnectionConflictError()
      if (!current.canDelete) throw new ChannelConnectionHasHistoryError()
    },
    async updateConnection(id, revision, change) {
      if (id !== connectionId) throw new ChannelConnectionNotFoundError()
      if (revision !== current.revision || current.status === 'running') throw new ChannelConnectionConflictError()
      current = { ...current, revision: current.revision + 1,
        label: change.kind === 'rename' ? change.label : current.label,
        status: change.kind === 'disable' ? 'disabled' : change.kind === 'enable' ? 'login_required' : current.status,
        automationEnabled: false }
      return current
    },
  }
}
const authenticate: Middleware = async (context, next) => {
  if (authenticated) context.auth = { sessionId: 'session', method: 'session', user: {
    id: ownerUserId, name: 'HR', email: 'hr@example.invalid', departmentId: '', role: 'recruiter', ...(workspace ? { workspaceId: workspace } : {}),
  } }
  await next()
}
const pipeline = compose([errorMiddleware, requestIdMiddleware, authenticate, createWorkspaceContextMiddleware(true),
  context => handleChannelConnectionRequest(context, factory, enabled, login, false, allowedProviders)])
const server = createServer((req, res) => {
  void pipeline({ req, res, config: loadConfig(), requestId: '', auth: undefined, url: new URL(req.url!, 'http://localhost') }, async () => undefined)
})
let base: string
before(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/api/v1/channel-connections`
})
after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) })
async function request(path = '', method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return fetch(base + path, { method, headers: { 'x-workspace-id': organizationId, 'content-type': 'application/json', ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
}

test('only the owner can delete an unused connection with the current revision', async () => {
  current = { ...record(), canDelete: true }
  const path = `/${connectionId}/delete`
  assert.equal((await request(`/${otherId}/delete`, 'POST', { expectedRevision: 1 })).status, 404)
  assert.equal((await request(path, 'POST', { expectedRevision: 2 })).status, 409)
  assert.deepEqual((await (await request(path, 'POST', { expectedRevision: 1 })).json()).data, { deleted: true })
  current = record()
  const refused = await request(path, 'POST', { expectedRevision: 1 })
  assert.equal(refused.status, 409)
  assert.equal((await refused.json()).error.code, 'CHANNEL_CONNECTION_HAS_HISTORY')
})

test('capabilities fail closed; management never enables login, publishing or messages', async () => {
  current = record(); enabled = false
  const count = calls
  const response = await request('/capabilities')
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).data, { managementEnabled: false, loginEnabled: false,
    publishingEnabled: false, messagingEnabled: false, providers: [] })
  assert.match(response.headers.get('cache-control')!, /no-store/)
  assert.equal((await request()).status, 503)
  assert.equal((await request('', 'POST', { provider: 'boss', label: 'HR' })).status, 503)
  assert.equal(calls, count)
  enabled = true
})
test('auth/workspace required and stale enterprise headers are rejected before store construction', async () => {
  const count = calls
  authenticated = false
  assert.equal((await request()).status, 401)
  authenticated = true; workspace = undefined
  assert.equal((await request()).status, 409)
  workspace = organizationId
  assert.equal((await request('', 'GET', undefined, { 'x-workspace-id': otherId })).status, 409)
  assert.equal(calls, count)
})
test('create/list/detail/actions use only authenticated scope, redact internal properties and compare revisions', async () => {
  const created = await request('', 'POST', { provider: 'boss', label: ' HR BOSS ' })
  assert.equal(created.status, 201)
  const data = (await created.json()).data
  assert.equal(data.label, 'HR BOSS')
  assert.equal(data.cookie, undefined)
  const list = await request()
  assert.equal((await list.json()).data.items[0].cookie, undefined)
  assert.deepEqual((await (await request(`?after=${connectionId}`)).json()).data.items, [])
  assert.equal((await request(`/${connectionId}`)).status, 200)
  assert.equal((await request(`/${otherId}`)).status, 404)
  const rename = await request(`/${connectionId}`, 'PATCH', { expectedRevision: 1, label: 'New name' })
  assert.equal((await rename.json()).data.revision, 2)
  assert.equal((await request(`/${connectionId}/disable`, 'POST', { expectedRevision: 1 })).status, 409)
  assert.equal((await (await request(`/${connectionId}/disable`, 'POST', { expectedRevision: 2 })).json()).data.status, 'disabled')
  const restored = (await (await request(`/${connectionId}/enable`, 'POST', { expectedRevision: 3 })).json()).data
  assert.equal(restored.status, 'login_required')
  assert.equal(restored.automationEnabled, false)
  assert.equal((await request(`/${otherId}/disable`, 'POST', { expectedRevision: 1 })).status, 404)
  current.status = 'running'
  assert.equal((await request(`/${connectionId}/disable`, 'POST', { expectedRevision: current.revision })).status, 409)
})
test('rejects mass assignment, unsupported providers, invalid identifiers and ambiguous pagination', async () => {
  for (const body of [{ provider: 'unknown', label: 'HR' }, { provider: 'boss', label: ' ' },
    { provider: 'boss', label: 'HR', organizationId: otherId }, { provider: 'boss', label: 'HR', status: 'ready_idle' },
    { provider: 'boss', label: 'HR', automationEnabled: true }]) {
    assert.equal((await request('', 'POST', body)).status, 400)
  }
  for (const body of [{ expectedRevision: '1', label: 'HR' }, { expectedRevision: 0, label: 'HR' },
    { expectedRevision: 1, label: 'HR', ownerUserId: otherId }]) {
    assert.equal((await request(`/${connectionId}`, 'PATCH', body)).status, 400)
  }
  for (const path of ['/not-a-uuid', '?limit=101', '?limit=1.5', '?limit=20&limit=20', '?after=', '?after=bad', '?organizationId=' + otherId]) {
    assert.equal((await request(path)).status, 400, path)
  }
  assert.equal((await request('', 'DELETE')).status, 405)
  assert.equal((await request(`/${connectionId}/login`, 'POST', {})).status, 503)
})

test('enabled platforms can be selected without API credentials; disabled platforms are rejected', async () => {
  allowedProviders = ['liepin', '51job']
  try {
    assert.deepEqual((await (await request('/capabilities')).json()).data.providers, ['liepin', '51job'])
    for (const provider of allowedProviders) {
      const response = await request('', 'POST', { provider, label: 'HR' })
      assert.equal(response.status, 201)
      assert.equal((await response.json()).data.provider, provider)
    }
    assert.equal((await request('', 'POST', { provider: 'boss', label: 'HR' })).status, 403)
    allowedProviders = []
    assert.equal((await request()).status, 200)
    assert.equal((await request('/' + connectionId + '/enable', 'POST', { expectedRevision: 1 })).status, 403)
  } finally { allowedProviders = ['boss']; current = record() }
})

test('logout clears only the authenticated connection after explicit confirmation', async () => {
  current = { ...record(), status: 'ready_idle', revision: 4, bossCliBound: true }
  const loggedOut: Array<{ organizationId: string; ownerUserId: string; connectionId: string; revision: number }> = []
  login = {
    async start() { throw new Error('unexpected start') },
    async read() { throw new Error('unexpected read') },
    async act() { throw new Error('unexpected act') },
    async stop() { throw new Error('unexpected stop') },
    async logout(scope, revision) {
      loggedOut.push({ organizationId: scope.organizationId, ownerUserId: scope.ownerUserId, connectionId: scope.connectionId, revision })
      current = { ...current, status: 'login_required', revision: current.revision + 1, bossCliBound: false }
    },
    async close() {},
  }
  try {
    assert.equal((await request(`/${connectionId}/logout`, 'POST', { expectedRevision: 4 })).status, 400)
    assert.equal((await request(`/${connectionId}/logout`, 'POST', { expectedRevision: 4, confirmed: false })).status, 400)
    assert.equal((await request(`/${otherId}/logout`, 'POST', { expectedRevision: 4, confirmed: true })).status, 404)
    assert.equal((await request(`/${connectionId}/logout`, 'POST', { expectedRevision: 4, confirmed: true })).status, 200)
    assert.deepEqual(loggedOut, [{ organizationId, ownerUserId, connectionId, revision: 4 }])
  } finally { login = undefined }
})

test('recovery requires confirmation and current revision, and stays inside the authenticated connection scope', async () => {
  current = { ...record(), status: 'running', revision: 2 }
  const recovered: Array<{ organizationId: string; ownerUserId: string; connectionId: string; revision: number }> = []
  login = {
    async start() { throw new Error('unexpected start') },
    async read() { throw new Error('unexpected read') },
    async act() { throw new Error('unexpected act') },
    async stop() { throw new Error('unexpected stop') },
    async recover(scope, revision) {
      recovered.push({ organizationId: scope.organizationId, ownerUserId: scope.ownerUserId, connectionId: scope.connectionId, revision })
      current = { ...current, status: 'login_required', revision: current.revision + 1 }
    },
    async close() {},
  }
  try {
    assert.equal((await request(`/${connectionId}/recover`, 'POST', { expectedRevision: 2 })).status, 400)
    assert.equal((await request(`/${connectionId}/recover`, 'POST', { expectedRevision: 2, confirmed: false })).status, 400)
    assert.equal((await request(`/${otherId}/recover`, 'POST', { expectedRevision: 2, confirmed: true })).status, 404)
    const response = await request(`/${connectionId}/recover`, 'POST', { expectedRevision: 2, confirmed: true })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.status, 'login_required')
    assert.deepEqual(recovered, [{ organizationId, ownerUserId, connectionId, revision: 2 }])
  } finally { login = undefined }
})

test('login API binds authenticated scope and validates gesture/sequence before calling a private runtime', async () => {
  current = record()
  const sessionId = '55555555-5555-4555-8555-555555555555'
  const events: string[] = []
  const result = { sessionId, state: 'waiting_login' as const, sequence: 1, expiresAt: '2026-12-03T00:10:00Z', frame: null }
  const check = (scope: { organizationId: string; ownerUserId: string; connectionId: string }) => {
    assert.equal(scope.organizationId, organizationId); assert.equal(scope.ownerUserId, ownerUserId); assert.equal(scope.connectionId, connectionId)
  }
  login = {
    async start(scope, revision) { check(scope); assert.equal(revision, 1); events.push('start'); return result },
    async read(scope, id) { check(scope); assert.equal(id, sessionId); events.push('read'); return result },
    async act(scope, id, sequence, action) { check(scope); assert.equal(id, sessionId); assert.equal(sequence, 1); assert.deepEqual(action, { kind: 'click', x: 20, y: 30 }); events.push('act'); return result },
    async stop(scope, id) { check(scope); assert.equal(id, sessionId); events.push('stop'); return { ...result, state: 'closed' } },
    async close() {},
  }
  try {
    assert.equal((await (await request('/capabilities')).json()).data.loginEnabled, true)
    assert.equal((await request(`/${connectionId}/login`, 'POST', { expectedRevision: 1 })).status, 201)
    const path = `/${connectionId}/login/${sessionId}`
    assert.equal((await request(path)).status, 200)
    assert.equal((await request(path + '/action', 'POST', { expectedSequence: 1, action: { kind: 'click', x: 20, y: 30 } })).status, 200)
    for (const action of [{ kind: 'click', x: 2000, y: 0 }, { kind: 'navigate', url: 'http://127.0.0.1/' }, { kind: 'key', key: 'Control+L' }]) {
      assert.equal((await request(path + '/action', 'POST', { expectedSequence: 1, action })).status, 400)
    }
    assert.equal((await request(`/${otherId}/login`, 'POST', { expectedRevision: 1 })).status, 404)
    assert.equal((await request(path, 'DELETE')).status, 200)
    assert.deepEqual(events, ['start', 'read', 'act', 'stop'])
  } finally { login = undefined }
})

test('public gateway can show CLI binding state but cannot launch the host browser', async () => {
  current = record()
  let launches = 0
  const view = { sessionId: otherId, state: 'verification_pending' as const, sequence: 1, expiresAt: '2026-12-03T00:10:00Z', frame: null }
  login = {
    cli: true,
    async start() { launches++; return view },
    async read() { throw new Error('unexpected read') },
    async act() { throw new Error('unexpected act') },
    async stop() { throw new Error('unexpected stop') },
    async recover() { throw new Error('unexpected recovery') },
    async close() {},
  }
  const path = `/${connectionId}/login`
  const gateway = { 'x-forwarded-host': 'recruit.example.test', 'x-forwarded-proto': 'https' }
  try {
    const available = await (await request('/capabilities', 'GET', undefined, gateway)).json()
    assert.equal(available.data.bossCliLogin, true)
    assert.equal(available.data.loginEnabled, false)
    const response = await request(path, 'POST', { expectedRevision: 1 }, gateway)
    assert.equal(response.status, 403)
    assert.equal((await response.json()).error.code, 'BOSS_CLI_LOCAL_DESKTOP_REQUIRED')
    assert.equal((await request(`/${connectionId}/recover`, 'POST', { expectedRevision: 1, confirmed: true }, gateway)).status, 403)
    assert.equal((await request(`/${connectionId}/logout`, 'POST', { expectedRevision: 1, confirmed: true }, gateway)).status, 403)
    assert.equal((await request(path, 'POST', { expectedRevision: 1 }, { origin: 'https://other.example.test' })).status, 403)
    assert.equal(launches, 0)
    assert.equal((await request(path, 'POST', { expectedRevision: 1 }, { origin: 'http://127.0.0.1:5180', 'x-forwarded-host': '127.0.0.1:5180' })).status, 201)
    assert.equal(launches, 1)
  } finally { login = undefined }
})
