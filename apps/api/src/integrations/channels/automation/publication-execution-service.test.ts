import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { ChannelLoginView, ChannelPublicationContent, ChannelPublicationExecution, ChannelPublicationExecutionState, ChannelPublicationSnapshot } from '@smartrecruit-pro/contracts'
import { channelPublicationSource } from './publication-routes.js'
import { ChannelPublicationExecutionService, publicationSnapshot } from './publication-execution-service.js'
import type { ExecutionPatch } from './publication-execution-store.js'
import { ChannelLoginError } from './login-store.js'

const source = channelPublicationSource({ id: randomUUID(), title: '招聘专员', employmentType: 'full_time', status: 'ready',
  spec: { version: 1, confirmed: true }, jd: { version: 1, confirmed: true, content: '招聘职责' } })
const connectionId = randomUUID(), sessionId = randomUUID()
const snapshot: ChannelPublicationSnapshot = { identity: { 招聘者: '平台账号', 公司名称: '平台公司' },
  fields: { 职位名称: '招聘专员', 工作地址: '平台已有地址' }, assistant: 'disabled', warnings: [] }
const digest = 'b'.repeat(64)
function fixture() {
  let current: ChannelPublicationExecution | undefined
  let draftRevision = 3, published = 0, cancels = 0, starts = 0, stopCount = 0, failPublication = false, failStart = false, cli = false
  let prepareError: Error | undefined
  let result: unknown = { state: 'submitted' }
  let stopError: Error | undefined, released = false
  let experience: ChannelPublicationContent['experience'] = 'any'
  const view: ChannelLoginView = { sessionId, sequence: 1, state: 'waiting_login', expiresAt: new Date(Date.now() + 60_000).toISOString(), frame: null }
  const store = {
    async isDesktopReleased() { return released },
    async restoreSuperseded(_jobId: string, _id: string, _revision: number) {},
    async list() { return current ? [structuredClone(current)] : [] },
    async get() { if (!current) throw Error('not found'); return structuredClone(current) },
    async create() {
      if (current && !['failed', 'cancelled'].includes(current.state)) throw Error('conflict')
      current = { id: randomUUID(), jobId: source.jobId, connectionId, draftRevision: 3, sourceHash: source.hash,
        sessionId, state: 'opening', revision: 1, snapshot: null, confirmationDigest: null,
        confirmationExpiresAt: null, reason: '', updatedAt: new Date().toISOString() }
      return structuredClone(current)
    },
    async transition(_job: string, _id: string, revision: number, from: ChannelPublicationExecutionState[], patch: ExecutionPatch, proof?: string) {
      if (!current || current.revision !== revision || !from.includes(current.state)) throw Error('conflict')
      if (patch.state === 'submitting' && (proof !== current.confirmationDigest || Date.parse(current.confirmationExpiresAt!) <= Date.now())) throw Error('conflict')
      current = { ...current, ...patch, revision: current.revision + 1, confirmationDigest: patch.confirmationDigest ?? null,
        confirmationExpiresAt: patch.confirmationDigest ? new Date(Date.now() + 120_000).toISOString() : null }
      return structuredClone(current)
    },
  }
  const login = {
    async start() { starts++; if (failStart) throw Error('start failed'); return view },
    async read() { return view },
    async act() { return { ...view, state: 'saved' as const } },
    async stop() { stopCount++; if (stopError) throw stopError; return { ...view, state: 'closed' as const } },
    async close() {},
    get cli() { return cli },
    async publication(_scope: unknown, _id: string, command: Record<string, unknown>) {
      if (command.kind === 'prepare' && prepareError) throw prepareError
      if (command.kind === 'prepare') return { state: 'awaiting_confirmation', digest, snapshot }
      if (command.kind === 'cancel') { cancels++; return { state: 'cancelled', publicationId: command.publicationId } }
      published++
      assert.equal(current?.state, 'submitting', 'durable intent must precede the external click')
      if (failPublication) throw Error('response lost')
      return result
    },
  }
  const service = new ChannelPublicationExecutionService({ organizationId: randomUUID(), ownerUserId: randomUUID(), provider: 'boss' }, store,
    { async list() { return [{ id: randomUUID(), jobId: source.jobId, connectionId, revision: draftRevision, sourceHash: source.hash,
      content: { ...source.defaults, recruitmentType: 'social_full_time', experience, salaryMin: 8000, salaryMax: 12000 }, status: 'draft', updatedAt: '' }] } }, login)
  const start = () => service.start(source, { connectionId, expectedRevision: 3, expectedSourceHash: source.hash, connectionRevision: 1 })
  return { service, start, store, get published() { return published }, get cancels() { return cancels }, get starts() { return starts }, get stopCount() { return stopCount }, setCli() { cli = true },
    failPublication() { failPublication = true }, failStart(desktopReleased: boolean) { failStart = true; released = desktopReleased }, failPrepare(error: Error) { prepareError = error }, changeDraft() { draftRevision++ },
    setResult(value: unknown) { result = value },
    setExperience(value: ChannelPublicationContent['experience']) { experience = value },
    missingSession(desktopReleased: boolean) { stopError = new ChannelLoginError(404, 'CHANNEL_LOGIN_NOT_FOUND', 'missing'); released = desktopReleased },
    stopFails() { stopError = new Error('runtime unavailable'); released = true } }
}

test('unsupported or empty experience is blocked before starting or preparing the desktop', async () => {
  for (const experience of ['graduate', null] as const) {
    const f = fixture()
    f.setExperience(experience)
    await assert.rejects(f.start(), { code: 'CHANNEL_PUBLICATION_INPUT_INVALID' })
    assert.equal(f.starts, 0)
    f.setExperience('any')
    const started = await f.start()
    f.setExperience(experience)
    await assert.rejects(f.service.prepare(source, started.execution.id, started.execution.revision), { code: 'CHANNEL_PUBLICATION_INPUT_INVALID' })
    assert.equal((await f.store.get()).state, 'waiting_login')
    assert.equal(f.published, 0)
  }
})

test('republishing forwards explicit checked task revision and rejects malformed confirmation before starting', async () => {
  const f = fixture()
  const input = { connectionId, expectedRevision: 3, expectedSourceHash: source.hash, connectionRevision: 1 }
  const create = f.store.create.bind(f.store)
  let received: unknown
  f.store.create = async (...args: unknown[]) => { received = args; return create() }
  for (const previous of [null, {}, { id: randomUUID(), revision: 1, platformChecked: false },
    { id: 'invalid', revision: 1, platformChecked: true }, { id: randomUUID(), revision: 0, platformChecked: true },
    { id: randomUUID(), revision: 1, platformChecked: true, extra: true }]) {
    await assert.rejects(f.service.start(source, { ...input, previous }), { code: 'CHANNEL_PUBLICATION_INPUT_INVALID' })
  }
  assert.equal(f.starts, 0)
  assert.equal(received, undefined)
  const previous = { id: randomUUID(), revision: 4, platformChecked: true }
  await f.service.start(source, { ...input, previous })
  assert.deepEqual(received, [source.jobId, connectionId, 3, source.hash, 1, previous])
  assert.equal(f.starts, 1)
  assert.equal(f.published, 0)
})

test('start opens one isolated login and prepare produces an actual snapshot without publishing', async () => {
  const f = fixture(), { execution } = await f.start()
  assert.equal(execution.state, 'waiting_login'); assert.equal(execution.sessionId, sessionId)
  const prepared = await f.service.prepare(source, execution.id, execution.revision)
  assert.equal(prepared.state, 'awaiting_confirmation'); assert.deepEqual(prepared.snapshot, snapshot)
  assert.equal(f.published, 0)
})
test('confirmed submission commits intent first and duplicate confirmations cannot execute twice', async () => {
  const f = fixture(), { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, () => f.service.confirm(source, prepared.id, prepared.revision, digest)))
  assert.equal(attempts.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(f.published, 1)
  await assert.rejects(f.start())
})
test('transport failure becomes a durable unknown result, never a retryable failed start', async () => {
  const f = fixture(), { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
  const trace: unknown[][] = []
  const info = console.info
  console.info = (...args: unknown[]) => { trace.push(args) }
  try {
  f.failPublication()
  const result = await f.service.confirm(source, prepared.id, prepared.revision, digest)
  assert.equal(result.state, 'unknown'); assert.equal(f.published, 1)
  assert.equal(result.reason, '发布执行器返回异常，平台是否接收无法确认；请查看原窗口，勿重复发布')
  assert.deepEqual(trace.map(args => JSON.parse(String(args[0]).replace(/^\[channel-publication-confirm\] /u, '')).stage),
    ['received', 'intent_saved', 'desktop_error', 'result_saved'])
  await assert.rejects(f.service.confirm(source, prepared.id, result.revision, digest))
  await assert.rejects(f.start())
  } finally { console.info = info }
})
test('source changes, incomplete source and stale drafts reject without an external publish', async () => {
  const f = fixture(), { execution } = await f.start()
  await assert.rejects(f.service.prepare({ ...source, hash: 'c'.repeat(64) }, execution.id, execution.revision))
  await assert.rejects(f.service.prepare({ ...source, jdConfirmed: false }, execution.id, execution.revision))
  f.changeDraft(); await assert.rejects(f.service.prepare(source, execution.id, execution.revision))
  assert.equal(f.published, 0)
})
test('prepare failures retain a safe diagnostic reason and never submit', async () => {
  const f = fixture(), { execution } = await f.start()
  f.failPrepare(new ChannelLoginError(503, 'PUBLICATION_CONTENT_INVALID', 'private stack or platform text'))
  const result = await f.service.prepare(source, execution.id, execution.revision)
  assert.equal(result.state, 'needs_attention')
  assert.match(result.reason, /发布内容不符合平台要求/)
  assert.doesNotMatch(result.reason, /private stack|平台 text/)
  assert.equal(f.published, 0)
})
test('closed source cannot start or confirm', async () => {
  const f = fixture()
  await assert.rejects(f.service.start({ ...source, closed: true }, {}))
  const { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
  await assert.rejects(f.service.confirm({ ...source, closed: true }, prepared.id, prepared.revision, digest))
  assert.equal(f.published, 0)
})
test('wrong digest and revision never reach the platform', async () => {
  const f = fixture(), { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
  await assert.rejects(f.service.confirm(source, prepared.id, prepared.revision, 'f'.repeat(64)))
  await assert.rejects(f.service.confirm(source, prepared.id, prepared.revision - 1, digest))
  assert.equal(f.published, 0)
})
test('closing before final submission cancels the task without posting', async () => {
  const f = fixture(), { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
  const closed = await f.service.close(source.jobId, prepared.id, prepared.revision)
  assert.equal(closed.state, 'cancelled'); assert.equal(f.published, 0)
  assert.equal(f.stopCount, 1)
  await f.start(); assert.equal(f.starts, 2)
})
test('an expired session can cancel only after durable desktop release is verified', async () => {
  const f = fixture(), { execution } = await f.start()
  f.missingSession(false)
  await assert.rejects(f.service.close(source.jobId, execution.id, execution.revision))
  assert.equal((await f.store.get()).state, 'waiting_login')
  f.missingSession(true)
  assert.equal((await f.service.close(source.jobId, execution.id, execution.revision)).state, 'cancelled')
  assert.equal(f.published, 0)
})
test('transport failure never counts as confirmed desktop release', async () => {
  const f = fixture(), { execution } = await f.start()
  f.stopFails()
  await assert.rejects(f.service.close(source.jobId, execution.id, execution.revision))
  assert.equal((await f.store.get()).state, 'waiting_login')
})
test('a crash after durable submitting intent blocks cancellation and later starts', async () => {
  const f = fixture(), { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
  const stuck = await f.store.transition(source.jobId, prepared.id, prepared.revision, ['awaiting_confirmation'], { state: 'submitting' }, digest)
  await assert.rejects(f.service.close(source.jobId, stuck.id, stuck.revision)); await assert.rejects(f.start())
  assert.equal(f.published, 0)
})
test('opening failure can be retried because no platform publish occurred', async () => {
  const f = fixture(); f.failStart(true); await assert.rejects(f.start())
  assert.equal((await f.store.get()).state, 'failed'); assert.equal(f.published, 0)
})
test('opening failure retains the reserved session when desktop release is unconfirmed', async () => {
  const f = fixture(); f.failStart(false); await assert.rejects(f.start())
  assert.equal((await f.store.get()).state, 'needs_attention')
  assert.equal((await f.store.get()).sessionId, sessionId)
  assert.equal(f.published, 0)
})
test('platform pre-click pause returns to needs attention, arbitrary success assertions become unknown', async () => {
  for (const state of ['needs_attention', 'invented_success']) {
    const f = fixture(), { execution } = await f.start(), prepared = await f.service.prepare(source, execution.id, execution.revision)
    f.setResult({ state })
    const result = await f.service.confirm(source, prepared.id, prepared.revision, digest)
    assert.equal(result.state, state === 'needs_attention' ? 'needs_attention' : 'unknown')
  }
})
test('snapshot parser rejects invented entitlement states and unbounded platform text', () => {
  assert.deepEqual(publicationSnapshot(snapshot), snapshot)
  for (const value of [null, { ...snapshot, assistant: 'VIP' }, { ...snapshot, identity: {} },
    { ...snapshot, fields: { JD: 'a'.repeat(5001) } }, { ...snapshot, warnings: [42] }]) assert.throws(() => publicationSnapshot(value))
})
test('CLI mode cancels only the local pending snapshot when closing before submission', async () => {
  const f = fixture(); f.setCli()
  const { execution } = await f.start()
  const closed = await f.service.close(source.jobId, execution.id, execution.revision)
  assert.equal(closed.state, 'cancelled')
  assert.equal(f.cancels, 1)
  assert.equal(f.published, 0)
})
