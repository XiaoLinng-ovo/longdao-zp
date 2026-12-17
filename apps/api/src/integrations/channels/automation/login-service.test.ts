import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import type { ChannelConnectionScope } from '@smartrecruit-pro/contracts'
import { ChannelCredentialCipher } from './credential-cipher.js'
import { LocalChannelLoginService } from './login-service.js'
import { ChannelLoginError, type ChannelLoginStore, type LoginReservation } from './login-store.js'
import type { LoginChild } from './login-child.js'
import { channelScopeKey } from './scope.js'
import { bossCliAccountRef } from './boss-cli-child.js'

const scope: ChannelConnectionScope = { organizationId: '11111111-1111-4111-8111-111111111111',
  ownerUserId: '22222222-2222-4222-8222-222222222222', provider: 'boss', connectionId: '33333333-3333-4333-8333-333333333333' }
function fixture(desktop = false, sms = false, guided = false, cli = false) {
  let verified = false
  let now = Date.parse('2026-12-03T00:00:00Z'), active = true, pageState = 'waiting_login', failStop = false
  let viewFailures = 0, frameNotReadyFailures = 0
  let pageIssue: unknown
  let saveFailure = false
  const claims = new Set<string>(), calls: Array<{ method: string; data?: Record<string, unknown> }> = []
  const finished: unknown[] = [], verificationResults: boolean[] = [], recovery: string[] = [], checkpoints: unknown[] = [], events: string[] = []
  const store: ChannelLoginStore = {
    async acquire(input, _revision, sessionId) {
      const key = channelScopeKey(input)
      if (claims.has(key) || claims.size >= 2) throw new ChannelLoginError(429, 'CHANNEL_LOGIN_CAPACITY', 'Full')
      claims.add(key)
      return { sessionId, expiresAt: new Date(now + 600_000).toISOString(), credentialRevision: 0, credentialEnvelope: null }
    },
    async assertActive() { if (!active) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', 'Unavailable') },
    async checkpoint(_input, _id, _runtime, _revision, envelope) {
      events.push('checkpoint')
      checkpoints.push(envelope)
    },
    async finish(input, _id, _runtime, envelope, loginVerified = false) {
      if (envelope && saveFailure) { saveFailure = false; throw new Error('Transient database failure') }
      events.push('finish'); finished.push(envelope); verificationResults.push(loginVerified); claims.delete(channelScopeKey(input))
    },
    async recovery(_input, id) { recovery.push(id) },
  }
  const child: LoginChild = {
    async request(method, data) {
      calls.push({ method, ...(data ? { data } : {}) })
      if (method === 'init' && guided) return { smsLoginProtocol: 1, guidedLoginProtocol: 1 }
      if (method === 'init' && sms) return { smsLoginProtocol: 1 }
      if (method === 'act' && guided && (data?.action as { kind: string })?.kind === 'verify_login') return {
        loginVerified: verified, loginFeedback: { state: verified ? 'ready' : 'verifying', reason: 'synthetic verification' } }
      if (method === 'act' && guided && (data?.action as { kind: string })?.kind === 'login_mode') return {
        loginVerified: true, loginFeedback: { state: 'ready', reason: 'synthetic mode switch is not login proof' } }
      if (method === 'act' && sms) return { smsFeedback: { state: 'awaiting_code', reason: '平台已进入验证码等待状态' } }
      if (method === 'view') {
        if (frameNotReadyFailures > 0) { frameNotReadyFailures--; throw new ChannelLoginError(503, 'DESKTOP_FRAME_NOT_READY', 'not ready') }
        if (viewFailures > 0) { viewFailures--; throw new Error('Transient screenshot failure') }
        if (cli) return { state: 'verification_pending', cliLogin: true, loginVerified: verified }
        return { state: pageState, pageIssue, frame: pageState === 'waiting_login' ? { width: 1280, height: 800, image: 'data:image/jpeg;base64,/9j/' } : null }
      }
      if (method === 'capture') { events.push('capture'); throw new Error('Unverified state must not be captured') }
      if (method === 'stop') {
        events.push('stop')
        if (failStop) throw new Error('Unknown browser termination')
        if (cli) return { closed: true, ...(data?.capture ? { accountRef: bossCliAccountRef(scope), bindingKey: 'a'.repeat(64) } : {}) }
        return { closed: true, profileArchive: data?.capture ? Buffer.from('synthetic-profile').toString('base64') : undefined,
          storage: data?.capture ? '{"cookies":[],"origins":[]}' : null }
      }
      return null
    },
    abandon() {},
  }
  const cipher = new ChannelCredentialCipher(new Map([['test', randomBytes(32)]]), 'test')
  const service = new LocalChannelLoginService(store, cipher, () => child, 2, 'chrome', () => now, desktop, false, cli)
  return { service, store, calls, claims, finished, verificationResults, checkpoints, events, recovery, cipher,
    verify: () => { verified = true },
    advance: (ms: number) => { now += ms }, deactivate: () => { active = false },
    failNextView: () => { viewFailures++ }, failNextFrameNotReady: () => { frameNotReadyFailures++ },
    failNextSave: () => { saveFailure = true },
    setPageIssue: (value: unknown) => { pageIssue = value },
    leaveLogin: () => { pageState = 'verification_pending' }, returnToLogin: () => { pageState = 'waiting_login' },
    setState: (value: string) => { pageState = value }, blankPage: () => { pageState = 'page_unavailable' }, failClose: () => { failStop = true } }
}
test('verified CLI login persists and retries without a browser polling request', async () => {
  const f = fixture(true, false, false, true)
  try {
    const first = await f.service.start(scope, 1)
    assert.equal(first.state, 'verification_pending')
    await f.service.sweep()
    assert.deepEqual(f.events, [])
    f.verify(); f.failNextSave()
    await f.service.sweep()
    assert.deepEqual(f.events, ['stop'])
    await f.service.sweep()
    assert.deepEqual(f.events, ['stop', 'finish'])
    assert.deepEqual(f.verificationResults, [true])
    assert.equal(f.claims.size, 0)
    const envelope = f.finished[0] as Parameters<ChannelCredentialCipher['open']>[2]
    assert.deepEqual(JSON.parse(f.cipher.open(scope, 1, envelope).toString()), {
      format: 'boss-cli-account-v1', accountRef: bossCliAccountRef(scope), bindingKey: 'a'.repeat(64),
    })
    assert.equal((await f.service.read(scope, first.sessionId)).state, 'saved')
  } finally { await f.service.close() }
})
test('desktop save needs no identity fields, closes first, seals a scoped profile and reopens it', async () => {
  const f = fixture(true)
  try {
    const first = await f.service.start(scope, 1)
    assert.deepEqual(f.calls[0]?.data?.binding, { ...scope, sessionId: first.sessionId, generation: 2 })
    const result = await f.service.act(scope, first.sessionId, first.sequence,
      { kind: 'save_session' })
    assert.equal(result.state, 'saved'); assert.equal(result.frame, null)
    assert.deepEqual(f.verificationResults, [false])
    assert.deepEqual(f.events, ['stop', 'finish'])
    const envelope = f.finished[0] as Parameters<ChannelCredentialCipher['open']>[2]
    const plaintext = f.cipher.open(scope, 1, envelope)
    const profile = JSON.parse(plaintext.toString()); plaintext.fill(0)
    assert.equal(profile.format, 'desktop-profile-v1')
    assert.equal(profile.identity, undefined)
    assert.equal(JSON.stringify(result).includes('synthetic'), false)
    f.store.acquire = async (_scope, _revision, sessionId) => ({ sessionId, expiresAt: first.expiresAt, credentialRevision: 1, credentialEnvelope: envelope })
    await f.service.start(scope, 3)
    assert.equal(f.calls.filter(call => call.method === 'init').at(-1)?.data?.profileArchive, profile.archive)
    assert.throws(() => f.cipher.open({ ...scope, ownerUserId: '44444444-4444-4444-8444-444444444444' }, 1, envelope))
  } finally { await f.service.close() }
})
test('guided login saves only after an explicit verification command proves login, not mode selection', async () => {
  const f = fixture(true, true, true)
  try {
    const first = await f.service.start(scope, 1)
    assert.equal(first.guidedLoginProtocol, 1)
    const selected = await f.service.act(scope, first.sessionId, first.sequence, { kind: 'login_mode', mode: 'qr' })
    assert.equal(f.finished.length, 0)
    const pending = await f.service.act(scope, first.sessionId, selected.sequence, { kind: 'verify_login' })
    assert.equal(pending.loginFeedback?.state, 'verifying')
    assert.equal(f.finished.length, 0)
    assert.equal(f.events.includes('stop'), false)
    f.verify()
    const saved = await f.service.act(scope, first.sessionId, pending.sequence, { kind: 'verify_login' })
    assert.equal(saved.state, 'saved')
    assert.equal(saved.loginVerified, true)
    assert.deepEqual(f.verificationResults, [true])
    assert.deepEqual(f.events, ['stop', 'finish'])
    const count = f.calls.length
    assert.equal((await f.service.act(scope, first.sessionId, first.sequence, { kind: 'verify_login' })).state, 'saved')
    assert.equal(f.calls.length, count)
  } finally { await f.service.close() }
})
test('verified login survives a database retry without losing its verified outcome', async () => {
  const f = fixture(true, true, true)
  try {
    const first = await f.service.start(scope, 1)
    f.verify(); f.failNextSave()
    assert.equal((await f.service.act(scope, first.sessionId, first.sequence, { kind: 'verify_login' })).state, 'save_failed')
    const saved = await f.service.read(scope, first.sessionId)
    assert.equal(saved.state, 'saved')
    assert.equal(saved.loginVerified, true)
    assert.deepEqual(f.verificationResults, [true])
    assert.equal(f.calls.filter(call => call.method === 'stop').length, 1)
  } finally { await f.service.close() }
})
test('mode selection cannot promote a manually saved profile to verified', async () => {
  const f = fixture(true, true, true)
  try {
    const first = await f.service.start(scope, 1)
    const selected = await f.service.act(scope, first.sessionId, first.sequence, { kind: 'login_mode', mode: 'qr' })
    const saved = await f.service.act(scope, first.sessionId, selected.sequence, { kind: 'save_session' })
    assert.equal(saved.state, 'saved')
    assert.equal(saved.loginVerified, undefined)
    assert.deepEqual(f.verificationResults, [false])
  } finally { await f.service.close() }
})
test('unavailable guided capability cannot invoke executor verification', async () => {
  const f = fixture(true, true)
  try {
    const first = await f.service.start(scope, 1)
    await assert.rejects(f.service.act(scope, first.sessionId, first.sequence, { kind: 'verify_login' }), { code: 'CHANNEL_GUIDED_LOGIN_UNAVAILABLE' })
    assert.equal(f.calls.filter(call => call.method === 'act').length, 0)
  } finally { await f.service.close() }
})
test('SMS login requires an explicit capability, consumes sequence and never persists phone or code', async () => {
  const f = fixture(true, true)
  try {
    const first = await f.service.start(scope, 1)
    assert.equal(first.smsLoginProtocol, 1)
    const result = await f.service.act(scope, first.sessionId, first.sequence,
      { kind: 'sms_request', phone: '13800000000', acceptPolicy: true })
    assert.equal(result.smsFeedback?.state, 'awaiting_code')
    assert.equal(JSON.stringify(result).includes('13800000000'), false)
    assert.equal(f.finished.length, 0)
    await assert.rejects(f.service.act(scope, first.sessionId, first.sequence,
      { kind: 'sms_request', phone: '13800000000', acceptPolicy: true }), { code: 'CHANNEL_LOGIN_STALE' })
    assert.equal(f.calls.filter(call => call.method === 'act').length, 1)
  } finally { await f.service.close() }
  const unsupported = fixture(true)
  try {
    const first = await unsupported.service.start(scope, 1)
    await assert.rejects(unsupported.service.act(scope, first.sessionId, first.sequence,
      { kind: 'sms_login', code: '123456' }), { code: 'CHANNEL_SMS_UNAVAILABLE' })
    assert.equal(unsupported.calls.filter(call => call.method === 'act').length, 0)
  } finally { await unsupported.service.close() }
})
test('a transient save failure retains the encrypted snapshot and retries without reopening or recapturing', async () => {
  const f = fixture(true)
  try {
    const first = await f.service.start(scope, 1); f.failNextSave()
    assert.equal((await f.service.act(scope, first.sessionId, first.sequence,
      { kind: 'save_session' })).state, 'save_failed')
    assert.equal(f.claims.size, 1)
    assert.equal((await f.service.read(scope, first.sessionId)).state, 'saved')
    assert.equal(f.calls.filter(call => call.method === 'stop').length, 1)
  } finally { await f.service.close() }
})
test('unconfirmed desktop termination never saves any profile', async () => {
  const f = fixture(true)
  try {
    const first = await f.service.start(scope, 1); f.failClose()
    assert.equal((await f.service.act(scope, first.sessionId, first.sequence,
      { kind: 'save_session' })).state, 'recovery_required')
    assert.equal(f.finished.length, 0); assert.equal(f.claims.size, 1)
  } finally { await f.service.close() }
})
test('scope authorization, monotonic frames and stale/replayed gestures cannot drive another session', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    assert.equal(first.state, 'waiting_login')
    await assert.rejects(f.service.read({ ...scope, ownerUserId: '44444444-4444-4444-8444-444444444444' }, first.sessionId), { code: 'CHANNEL_LOGIN_NOT_FOUND' })
    const second = await f.service.read(scope, first.sessionId)
    assert.ok(second.sequence > first.sequence)
    await assert.rejects(f.service.act(scope, first.sessionId, first.sequence, { kind: 'click', x: 1, y: 1 }), { code: 'CHANNEL_LOGIN_STALE' })
    await f.service.act(scope, first.sessionId, second.sequence, { kind: 'text', text: 'SECRET' })
    await assert.rejects(f.service.act(scope, first.sessionId, second.sequence, { kind: 'click', x: 1, y: 1 }), { code: 'CHANNEL_LOGIN_STALE' })
    assert.equal(f.calls.filter(call => call.method === 'act').length, 1)
  } finally { await f.service.close() }
})
test('capacity reservations remain bounded and idle sessions close without public ready state', async () => {
  const f = fixture()
  try {
    await f.service.start(scope, 1)
    await f.service.start({ ...scope, connectionId: '44444444-4444-4444-8444-444444444444' }, 1)
    await assert.rejects(f.service.start({ ...scope, connectionId: '55555555-5555-4555-8555-555555555555' }, 1), { code: 'CHANNEL_LOGIN_CAPACITY' })
    f.advance(180_001); await f.service.sweep()
    assert.equal(f.claims.size, 2); assert.equal(f.finished.length, 0)
    f.advance(420_000); await f.service.sweep()
    assert.equal(f.claims.size, 0); assert.equal(f.finished.length, 2)
  } finally { await f.service.close() }
})
test('unverified page navigation retains the browser and claim without capturing or saving credentials', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.leaveLogin()
    const final = await f.service.read(scope, first.sessionId)
    assert.equal(final.state, 'verification_pending'); assert.equal(final.frame, null)
    assert.equal(f.claims.size, 1)
    assert.deepEqual(f.events, [])
    assert.equal(f.checkpoints.length, 0)
    assert.equal(JSON.stringify(final).includes('cookies'), false)
  } finally { await f.service.close() }
})
test('pending verification continues polling and can return to a usable login frame', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.leaveLogin()
    const pending = await f.service.read(scope, first.sessionId)
    const next = await f.service.read(scope, first.sessionId)
    assert.equal(next.state, 'verification_pending'); assert.ok(next.sequence > pending.sequence)
    f.returnToLogin()
    const returned = await f.service.read(scope, first.sessionId)
    assert.equal(returned.state, 'waiting_login'); assert.ok(returned.frame)
    assert.equal(f.claims.size, 1); assert.deepEqual(f.events, [])
  } finally { await f.service.close() }
})
test('a frame-not-ready response is retried only by the read-only view path', async () => {
  const f = fixture(true)
  try {
    f.failNextFrameNotReady()
    const first = await f.service.start(scope, 1)
    assert.equal(first.state, 'waiting_login')
    assert.ok(first.frame)
    assert.equal(f.claims.size, 1)
  } finally { await f.service.close() }
})
test('cancelling pending verification closes without exporting credentials', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.leaveLogin(); await f.service.read(scope, first.sessionId)
    assert.equal((await f.service.stop(scope, first.sessionId)).state, 'closed')
    assert.equal(f.claims.size, 0); assert.deepEqual(f.events, ['stop', 'finish'])
    assert.deepEqual(f.calls.find(call => call.method === 'stop')?.data, { capture: false })
  } finally { await f.service.close() }
})
test('pending verification retains capacity until the hard expiry and then cancels without saving', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.leaveLogin()
    await f.service.read(scope, first.sessionId)
    f.advance(180_001); await f.service.sweep()
    assert.equal(f.claims.size, 1); assert.deepEqual(f.events, [])
    f.advance(420_000); await f.service.sweep()
    assert.equal(f.claims.size, 0); assert.deepEqual(f.events, ['stop', 'finish'])
  } finally { await f.service.close() }
})
test('unconfirmed cancellation of pending verification preserves the capacity reservation', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.leaveLogin(); await f.service.read(scope, first.sessionId); f.failClose()
    assert.equal((await f.service.stop(scope, first.sessionId)).state, 'recovery_required')
    assert.equal(f.checkpoints.length, 0); assert.equal(f.finished.length, 0); assert.equal(f.claims.size, 1)
    assert.deepEqual(f.events, ['stop'])
  } finally { await f.service.close() }
})
test('new sessions restore only the exact scoped encrypted checkpoint', async () => {
  const f = fixture()
  try {
    const envelope = f.cipher.seal(scope, 1, Buffer.from('{"cookies":[],"origins":[]}'))
    f.store.acquire = async (_scope, _revision, id) => ({ sessionId: id, expiresAt: '2026-12-03T00:10:00Z',
      credentialRevision: 1, credentialEnvelope: envelope })
    const first = await f.service.start(scope, 2)
    assert.deepEqual(f.calls.filter(call => call.method === 'init').at(-1)?.data?.storageState, { cookies: [], origins: [] })
    f.leaveLogin()
    assert.equal((await f.service.read(scope, first.sessionId)).state, 'verification_pending')
    assert.deepEqual(f.events, [])
    await assert.rejects(f.service.start({ ...scope, ownerUserId: '44444444-4444-4444-8444-444444444444' }, 2))
  } finally { await f.service.close() }
})
test('blank page preserves the runtime and reservation without misreporting logout', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.blankPage()
    assert.equal((await f.service.read(scope, first.sessionId)).state, 'page_unavailable')
    assert.equal(f.claims.size, 1)
    assert.equal(f.finished.length, 0)
    f.advance(180_001); await f.service.sweep()
    assert.equal(f.claims.size, 1)
  } finally { await f.service.close() }
})
test('only a recognized page issue is exposed, and never on a usable login frame', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.blankPage(); f.setPageIssue('returned_to_blank')
    assert.equal((await f.service.read(scope, first.sessionId)).pageIssue, 'returned_to_blank')
    f.setPageIssue('https://untrusted.invalid/private-token')
    assert.equal((await f.service.read(scope, first.sessionId)).pageIssue, undefined)
    f.returnToLogin(); f.setPageIssue('returned_to_blank')
    assert.equal((await f.service.read(scope, first.sessionId)).pageIssue, undefined)
    assert.equal(f.claims.size, 1); assert.deepEqual(f.events, [])
  } finally { await f.service.close() }
})
test('a failed first frame still returns the owned session for subsequent recovery', async () => {
  const f = fixture()
  try {
    f.failNextView()
    const first = await f.service.start(scope, 1)
    assert.equal(first.state, 'page_unavailable'); assert.equal(first.frame, null)
    assert.equal(f.claims.size, 1); assert.deepEqual(f.events, [])
    assert.equal((await f.service.read(scope, first.sessionId)).state, 'waiting_login')
    assert.equal(f.calls.filter(call => call.method === 'init').length, 1)
  } finally { await f.service.close() }
})
test('transient frame errors during login or verification do not close or restart the browser', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    for (const state of ['waiting_login', 'verification_pending']) {
      f.setState(state); f.failNextView()
      await assert.rejects(f.service.read(scope, first.sessionId), /Transient screenshot failure/)
      assert.equal(f.claims.size, 1); assert.deepEqual(f.events, [])
      assert.equal((await f.service.read(scope, first.sessionId)).state, state)
    }
    assert.equal(f.calls.filter(call => call.method === 'init').length, 1)
  } finally { await f.service.close() }
})
test('unconfirmed browser close retains slot for recovery instead of allowing unsafe takeover', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.failClose()
    assert.equal((await f.service.stop(scope, first.sessionId)).state, 'recovery_required')
    assert.equal(f.finished.length, 0); assert.equal(f.claims.size, 1); assert.equal(f.recovery.length, 1)
    f.advance(700_000); await f.service.sweep()
    assert.equal(f.claims.size, 1)
    await assert.rejects(f.service.start(scope, 1), { code: 'CHANNEL_LOGIN_CAPACITY' })
  } finally { await f.service.close() }
})
test('revoked membership closes existing runtime before rejecting further frames', async () => {
  const f = fixture()
  try {
    const first = await f.service.start(scope, 1)
    f.deactivate()
    await assert.rejects(f.service.read(scope, first.sessionId), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
    assert.equal(f.claims.size, 0)
  } finally { await f.service.close() }
})
test('shutdown while admission is pending releases only the unstarted reservation', async () => {
  const f = fixture()
  let resolve!: (value: LoginReservation) => void
  f.store.acquire = async () => new Promise<LoginReservation>(done => { resolve = done })
  const pending = f.service.start(scope, 1)
  await f.service.close()
  resolve({ sessionId: '66666666-6666-4666-8666-666666666666', expiresAt: '2026-12-03T00:10:00Z', credentialRevision: 0, credentialEnvelope: null })
  await assert.rejects(pending, { code: 'CHANNEL_LOGIN_DISABLED' })
  assert.equal(f.calls.length, 0); assert.equal(f.finished.length, 1)
})
test('logout decrypts the scoped BOSS CLI account, runs logout, and clears only that account', async () => {
  const accountRef = bossCliAccountRef(scope)
  const bindingKey = 'c'.repeat(64)
  const logoutCipher = new ChannelCredentialCipher(new Map([['test', randomBytes(32)]]), 'test')
  const logoutEnvelope = logoutCipher.seal(scope, 1, Buffer.from(JSON.stringify({ format: 'boss-cli-account-v1', accountRef, bindingKey })))
  const events: string[] = []
  let released = false
  const store: ChannelLoginStore = {
    async acquire() { events.push('acquire'); return { sessionId: 'logout-session', expiresAt: new Date(Date.now() + 60_000).toISOString(), credentialRevision: 1, credentialEnvelope: logoutEnvelope } },
    async assertActive() {}, async checkpoint() {}, async recovery() {},
    async finish() { events.push('finish'); released = true },
    async clearAccount(input) { assert.equal(bossCliAccountRef(input), accountRef); events.push('clear'); released = true },
  }
  const child: LoginChild = {
    async request(method, data) {
      if (method === 'init') {
        assert.equal(data?.accountRef, accountRef); assert.equal(data?.bindingKey, bindingKey); assert.equal(data?.purpose, 'logout')
        events.push('init'); return { publicationProtocol: 1 }
      }
      if (method === 'publication') { assert.deepEqual(data?.command, { kind: 'logout' }); events.push('logout'); return { message: '已退出登录' } }
      if (method === 'stop') { events.push('stop'); return { closed: true } }
      return null
    },
    abandon() {},
  }
  const service = new LocalChannelLoginService(store, logoutCipher, () => child, 1, 'chrome', () => Date.now(), true, false, true)
  await service.logout(scope, 1)
  assert.equal(released, true)
  assert.deepEqual(events, ['acquire', 'init', 'logout', 'stop', 'clear'])
})

test('CLI QR login keeps credentials out of the DB until explicit owner confirmation', async () => {
  const accountRef = bossCliAccountRef(scope), key = 'b'.repeat(64)
  const cipher = new ChannelCredentialCipher(new Map([['test', randomBytes(32)]]), 'test')
  let confirm = false, released = false, closed = false, verifiedSave = false
  const claims = new Set([channelScopeKey(scope)])
  const store: ChannelLoginStore = {
    async acquire() { return { sessionId: 'scan-session', expiresAt: new Date(Date.now() + 600_000).toISOString(), credentialRevision: 0, credentialEnvelope: null } },
    async assertActive() {}, async checkpoint() {}, async recovery() {},
    async finish(_scope, _id, _runtime, envelope, verified) {
      assert.equal(verifyDb, true); assert.equal(verified, true); assert.ok(envelope); sealed = envelope
      released = true; claims.delete(channelScopeKey(scope))
    },
  }
  let verifyDb = false, sealed: import('@smartrecruit-pro/contracts').ChannelCredentialEnvelope | undefined
  const child: LoginChild = {
    async request(method, data) {
      if (method === 'init') return { publicationProtocol: 1 }
      if (method === 'act') {
        if ((data?.action as { kind: string }).kind === 'refresh') return {}
        assert.equal((data?.action as { kind: string }).kind, 'save_session')
        return { scanReady: confirm, ...(confirm ? { loginVerified: true } : {}) }
      }
      if (method === 'view') return { state: 'waiting_login', cliLogin: true, loginVerified: confirm, scanStarted: true, scanPending: !confirm }
      if (method === 'stop') { assert.equal(data?.capture, true); assert.equal(confirm, true); closed = true; return { closed: true, accountRef, bindingKey: key } }
      throw Error('unexpected')
    }, abandon() {},
  }
  const service = new LocalChannelLoginService(store, cipher, () => child, 1, 'chrome', Date.now, true, false, true)
  try {
    const opened = await service.start(scope, 1)
    assert.equal(opened.loginSession, 'scanning')
    assert.equal(service.cli, true)
    verifyDb = true
    assert.equal(released, false)
    await assert.rejects(service.act(scope, opened.sessionId, opened.sequence, { kind: 'save_session' }), { code: 'BOSS_SCAN_PENDING' })
    assert.equal(released, false)
    confirm = true
    const pending = await service.act(scope, opened.sessionId, opened.sequence + 1, { kind: 'save_session' })
    assert.equal(pending.loginSession, 'saving')
    assert.equal(released, false)
    const saved = await service.stop(scope, opened.sessionId)
    assert.equal(saved.state, 'saved'); assert.equal(saved.loginVerified, true); assert.equal(closed, true); assert.equal(released, true)
    assert.ok(sealed); const plain = cipher.open(scope, 1, sealed!); const profile = JSON.parse(plain.toString()); plain.fill(0)
    assert.deepEqual(profile, { format: 'boss-cli-account-v1', accountRef, bindingKey: key })
    assert.throws(() => cipher.open({ ...scope, ownerUserId: '44444444-4444-4444-8444-444444444444' }, 1, sealed!))
  } finally { await service.close() }
})
