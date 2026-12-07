import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createDesktopBroker, preflightDesktop } from './desktop-broker.js'
import { remoteLoginChild } from './remote-login-child.js'
import type { LoginChild } from './login-child.js'

const token = 'test-only-executor-token-'.repeat(3)
const binding = { organizationId: '11111111-1111-4111-8111-111111111111', ownerUserId: '22222222-2222-4222-8222-222222222222',
  connectionId: '33333333-3333-4333-8333-333333333333', provider: 'boss', sessionId: '44444444-4444-4444-8444-444444444444', generation: 2 }
async function fixture(failClose = false, absent = false) {
  const calls: { method: string; data?: Record<string, unknown> }[] = []
  let now = 0, abandoned = 0
  const broker = createDesktopBroker({ token, capacity: 1, now: () => now, confirmAbsent: async () => absent, createChild: () => ({
    async request(method, data) {
      calls.push({ method, ...(data ? { data } : {}) })
      if (method === 'stop') { if (failClose) throw Error('not terminated'); return { closed: true, profileArchive: data?.capture ? 'eA==' : undefined } }
      if (method === 'view') return { state: 'waiting_login', frame: { image: 'data:image/jpeg;base64,/9j/', width: 1280, height: 800 } }
      return { state: 'waiting_login' }
    }, abandon() { abandoned++ },
  } satisfies LoginChild) })
  await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve))
  const address = broker.server.address()
  assert.ok(address && typeof address !== 'string')
  const endpoint = new URL('http://127.0.0.1:' + address.port)
  const rpc = async (method: string, b = binding, data: Record<string, unknown> = {}) => {
    const response = await fetch(new URL('/v1/rpc', endpoint), { method: 'POST', headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json' }, body: JSON.stringify({ method, binding: b, data }) })
    return { status: response.status, body: await response.json() as { ok: boolean; value?: unknown } }
  }
  return { broker, endpoint, rpc, calls, advance() { now = 700_000 }, abandoned: () => abandoned }
}
test('private executor authenticates every endpoint and never accepts arbitrary methods or foreign scope', async () => {
  const f = await fixture()
  try {
    assert.equal((await fetch(new URL('/health', f.endpoint))).status, 401)
    const unauthorized = await fetch(new URL('/v1/rpc', f.endpoint), { method: 'POST', body: '{}' })
    assert.equal(unauthorized.status, 401)
    assert.equal(f.calls.length, 0)
    assert.equal((await f.rpc('init')).status, 200)
    assert.equal((await f.rpc('view', { ...binding, ownerUserId: '55555555-5555-4555-8555-555555555555' })).status, 404)
    assert.equal((await f.rpc('view', { ...binding, generation: 3 })).status, 404)
    assert.equal((await f.rpc('exec')).status, 503)
    assert.equal(f.calls.length, 1)
  } finally { await f.broker.close() }
})
test('an uninitialized remote driver can release an unstarted reservation without contacting the executor', async () => {
  const driver = remoteLoginChild(new URL('http://127.0.0.1:1'), token)
  assert.deepEqual(await driver.request('stop'), { closed: true })
  driver.abandon()
  await assert.rejects(driver.request('view'), { code: 'CHANNEL_DESKTOP_UNAVAILABLE' })
})
test('the same login driver restores a profile, forwards frames, and only exports after confirmed stop', async () => {
  const f = await fixture(), driver = remoteLoginChild(f.endpoint, token)
  try {
    await driver.request('init', { binding, profileArchive: 'eA==' })
    assert.equal(f.calls[0]?.data?.profileArchive, 'eA==')
    const view = await driver.request('view') as { state: string }
    assert.equal(view.state, 'waiting_login')
    await driver.request('act', { action: { kind: 'click', x: 1, y: 2 } })
    assert.deepEqual(await driver.request('stop', { capture: true }), { closed: true, profileArchive: 'eA==' })
    assert.deepEqual((await f.rpc('stop')).body.value, { closed: true, profileArchive: 'eA==' })
    assert.equal(f.calls.filter(call => call.method === 'stop').length, 1)
    await f.rpc('release')
    assert.equal(f.abandoned(), 1)
  } finally { driver.abandon(); await f.broker.close() }
})
test('capacity, duplicate initialization and expiry cannot silently replace an existing browser', async () => {
  const f = await fixture()
  try {
    assert.equal((await f.rpc('init')).status, 200)
    assert.equal((await f.rpc('init')).status, 409)
    assert.equal((await f.rpc('init', { ...binding, sessionId: '66666666-6666-4666-8666-666666666666' })).status, 409)
    f.advance()
    assert.equal((await f.rpc('view')).status, 410)
    assert.equal(f.calls.filter(call => call.method === 'stop').length, 1)
    assert.equal((await f.rpc('init', { ...binding, sessionId: '66666666-6666-4666-8666-666666666666' })).status, 200)
  } finally { await f.broker.close() }
})
test('a failed close retains the executor slot and never returns a saved profile', async () => {
  const f = await fixture(true)
  try {
    await f.rpc('init')
    assert.equal((await f.rpc('stop', binding, { capture: true })).status, 503)
    await f.rpc('release')
    assert.equal((await f.rpc('init', { ...binding, sessionId: '66666666-6666-4666-8666-666666666666' })).status, 409)
  } finally { await f.broker.close() }
})
test('a production executor rejects mutable images and unrestricted browser networks before invoking Docker', async () => {
  const options = { docker: 'must-not-run', image: 'mutable:latest', seccomp: '/trusted/seccomp.json' }
  await assert.rejects(preflightDesktop(options, true), /PRODUCTION_POLICY/)
  await assert.rejects(preflightDesktop({ ...options, image: 'sha256:' + 'a'.repeat(64), network: 'bridge', proxy: 'http://proxy:3128' }, true), /PRODUCTION_POLICY/)
})
test('an expired session returns its confirmed close receipt to the API sweep', async () => {
  const f = await fixture()
  try {
    await f.rpc('init'); f.advance()
    assert.deepEqual((await f.rpc('stop')).body.value, { closed: true })
    assert.deepEqual((await f.rpc('stop')).body.value, { closed: true })
    assert.equal(f.calls.filter(call => call.method === 'stop').length, 1)
    assert.equal((await f.rpc('stop', { ...binding, generation: 3 })).status, 404)
    assert.equal((await f.rpc('stop', binding, { capture: true })).status, 410)
    assert.equal((await f.rpc('act')).status, 410)
  } finally { await f.broker.close() }
})
test('executor expiry before the API sweep retains a scoped non-saving receipt', async () => {
  const f = await fixture()
  try {
    await f.rpc('init'); f.advance()
    assert.equal((await f.rpc('view')).status, 410)
    assert.deepEqual((await f.rpc('stop')).body.value, { closed: true })
    assert.equal((await f.rpc('stop', { ...binding, ownerUserId: '55555555-5555-4555-8555-555555555555' })).status, 404)
  } finally { await f.broker.close() }
})
test('a lost stop IPC can release only a confirmed absent container and never save a profile', async () => {
  const f = await fixture(true, true)
  try {
    await f.rpc('init')
    assert.equal((await f.rpc('stop', binding, { capture: true })).status, 503)
    assert.deepEqual((await f.rpc('stop')).body.value, { closed: true })
    await f.rpc('release')
    assert.equal((await f.rpc('init', { ...binding, sessionId: '66666666-6666-4666-8666-666666666666' })).status, 200)
  } finally { await f.broker.close() }
})
test('expiry alone cannot release a session when termination cannot be confirmed', async () => {
  const f = await fixture(true, false)
  try {
    await f.rpc('init'); f.advance()
    assert.equal((await f.rpc('stop')).status, 410)
    assert.equal((await f.rpc('init', { ...binding, sessionId: '66666666-6666-4666-8666-666666666666' })).status, 409)
  } finally { await f.broker.close() }
})
test('concurrent expiry cleanup and API stop share the same close confirmation', async () => {
  let now = 0, stopping!: () => void, resume!: () => void, calls = 0
  const entered = new Promise<void>(resolve => { stopping = resolve })
  const released = new Promise<void>(resolve => { resume = resolve })
  const broker = createDesktopBroker({ token, now: () => now, confirmAbsent: async () => false, createChild: () => ({
    async request(method) {
      if (method === 'stop') { calls++; stopping(); await released; return { closed: true } }
      return {}
    }, abandon() {},
  }) })
  await new Promise<void>(resolve => broker.server.listen(0, '127.0.0.1', resolve))
  const address = broker.server.address()
  assert.ok(address && typeof address !== 'string')
  const rpc = async (method: string) => fetch('http://127.0.0.1:' + address.port + '/v1/rpc', {
    method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ method, binding, data: {} }),
  })
  try {
    await rpc('init'); now = 700_000
    const expired = rpc('view'); await entered
    const stopped = rpc('stop')
    await new Promise(resolve => setTimeout(resolve, 25)); resume()
    assert.equal((await expired).status, 410)
    const result = await stopped
    assert.equal(result.status, 200)
    assert.deepEqual(await result.json(), { ok: true, value: { closed: true } })
    assert.equal(calls, 1)
  } finally { resume(); await broker.close() }
})
