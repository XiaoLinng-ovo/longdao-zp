import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { ChannelConnectionRecord, ChannelLoginView, ChannelPublicationExecution, ChannelPublicationExecutionState } from '@smartrecruit-pro/contracts'
import { ChannelPublicationExecutionService } from './publication-execution-service.js'
import type { ExecutionPatch } from './publication-execution-store.js'

function fixture(cli = false) {
  const scope = { organizationId: randomUUID(), ownerUserId: randomUUID(), provider: 'boss' as const }
  const connection: ChannelConnectionRecord = { ...scope, id: randomUUID(), label: 'test', status: 'session_saved', automationEnabled: true, revision: 7 }
  const execution: ChannelPublicationExecution = { id: randomUUID(), jobId: randomUUID(), connectionId: connection.id,
    state: 'unknown', revision: 9, sessionId: randomUUID(), draftRevision: 1, sourceHash: 'a'.repeat(64),
    snapshot: { identity: {}, fields: { '职位名称': 'Original title' }, assistant: 'disabled', warnings: [] },
    confirmationDigest: null, confirmationExpiresAt: null, reason: 'unknown', updatedAt: 'original' }
  const view: ChannelLoginView = { sessionId: randomUUID(), state: 'waiting_login', sequence: 1, expiresAt: '', frame: null }
  let released = true, stops = 0, starts = 0, failRead = false, failCleanup = false, transitions = 0
  let statusResult: unknown = { state: 'not_found' }
  let result: unknown = { state: 'not_found', conclusion: 'failed', title: 'Original title', reason: 'No data', evidence: ['All', 'No data'] }
  const service = new ChannelPublicationExecutionService(scope, {
    async get(jobId, id) { assert.equal(jobId, execution.jobId); assert.equal(id, execution.id); return structuredClone(execution) },
    async list() { return [] }, async create() { throw Error('must not create') },
    async transition(_job: string, _id: string, _revision: number, from: ChannelPublicationExecutionState[], patch: ExecutionPatch) {
      if (!cli || !from.includes(execution.state)) throw Error('unexpected ledger mutation')
      Object.assign(execution, patch, { revision: execution.revision + 1 }); transitions++; return structuredClone(execution)
    },
    async restoreSuperseded() { throw Error('must not mutate the original ledger') },
    async isDesktopReleased(id) { assert.equal(id, connection.id); return released },
  }, { async list() { throw Error('must not use a mutable draft') } }, {
    get cli() { return cli },
    async start(binding, revision) { assert.deepEqual(binding, { ...scope, connectionId: connection.id }); assert.equal(revision, 7); starts++; return view },
    async publication(_binding, id, command) {
      assert.equal(id, view.sessionId); assert.notEqual(id, execution.sessionId)
      if (command.kind === 'status') return statusResult
      assert.deepEqual(command, { kind: 'inspect', title: 'Original title', publicationId: execution.id,
        ...(execution.bossReceiptJobId ? { receiptJobId: execution.bossReceiptJobId } : {}) })
      return result
    },
    async read() { if (failRead) throw Error('capture failed'); return view },
    async stop() { stops++; return { ...view, state: failCleanup ? 'recovery_required' : 'closed' } },
    async act() { throw Error('must not act') }, async close() {},
  }, async id => { assert.equal(id, connection.id); return connection })
  return { service, execution, connection, run: () => service.inspect(execution.jobId, execution.id),
    open: () => service.openInspection(execution.jobId, execution.id),
    get stops() { return stops }, get starts() { return starts }, get transitions() { return transitions }, setReleased(value: boolean) { released = value },
    setResult(value: unknown) { result = value }, setStatus(value: unknown) { statusResult = value }, failRead() { failRead = true }, failCleanup() { failCleanup = true } }
}

test('inspection uses a fresh scoped session without altering the submission ledger', async () => {
  const f = fixture(), before = structuredClone(f.execution), result = await f.run()
  assert.equal(result.state, 'not_found'); assert.equal(result.title, 'Original title')
  assert.equal(result.conclusion, 'unknown')
  assert.ok(Date.parse(result.checkedAt)); assert.equal(f.stops, 1); assert.deepEqual(f.execution, before)
})
test('interactive inspection hands the queried desktop to the caller without changing the original ledger', async () => {
  const f = fixture(), before = structuredClone(f.execution), result = await f.open()
  assert.equal(result.inspection.state, 'not_found')
  assert.equal(result.login.state, 'waiting_login')
  assert.notEqual(result.login.sessionId, f.execution.sessionId)
  assert.equal(result.connection.id, f.connection.id)
  assert.equal(f.starts, 1); assert.equal(f.stops, 0); assert.deepEqual(f.execution, before)
})
test('interactive inspection cleans up when evidence or desktop capture fails', async () => {
  const f = fixture(); f.failRead()
  await assert.rejects(f.open(), /capture failed/); assert.equal(f.stops, 1)
  const malformed = fixture(); malformed.setResult(null)
  await assert.rejects(malformed.open()); assert.equal(malformed.stops, 1)
})
test('inspection rejects in-flight tasks and occupied desktop before opening a session', async () => {
  for (const state of ['submitting', 'awaiting_confirmation', 'waiting_login'] as const) {
    const f = fixture(); f.execution.state = state
    await assert.rejects(f.run(), { code: 'CHANNEL_PUBLICATION_INSPECTION_BLOCKED' }); assert.equal(f.starts, 0)
  }
  const f = fixture(); f.setReleased(false)
  await assert.rejects(f.run(), { code: 'CHANNEL_PUBLICATION_DESKTOP_BUSY' }); assert.equal(f.starts, 0)
})
test('legacy title-only verdicts are downgraded without changing the original ledger', async () => {
  for (const conclusion of ['published', 'pending_review', 'failed', 'unknown']) {
    const f = fixture(), before = structuredClone(f.execution)
    f.setResult({ state: 'candidates_found', conclusion, title: 'Original title', reason: 'Row evidence', evidence: ['Row status'] })
    const result = await f.run()
    assert.equal(result.conclusion, 'unknown'); assert.deepEqual(f.execution, before)
    assert.match(result.reason, /历史职位/)
  }
  const f = fixture()
  f.setResult({ state: 'not_found', conclusion: 'published', title: 'Original title', reason: '', evidence: [] })
  assert.equal((await f.run()).conclusion, 'unknown'); assert.equal(f.stops, 1)
})
test('inspection refuses a cross-owner account', async () => {
  const f = fixture(); f.connection.ownerUserId = randomUUID()
  await assert.rejects(f.run()); assert.equal(f.starts, 0)
})
test('malformed evidence closes the isolated session; failed capture retains an unknown query result', async () => {
  for (const result of [null, { state: 'published' }, { state: 'not_found', title: 'Other title', reason: '', evidence: [] },
    { state: 'not_found', title: 'Original title', reason: '', evidence: [42] }]) {
    const f = fixture(); f.setResult(result); await assert.rejects(f.run()); assert.equal(f.stops, 1)
  }
  const f = fixture(); f.failRead()
  const result = await f.run()
  assert.equal(result.conclusion, 'unknown'); assert.equal(result.frame, null)
  assert.match(result.reason, /截图读取失败/); assert.equal(f.stops, 1)
})
test('unconfirmed cleanup is not returned as a successful inspection', async () => {
  const f = fixture(); f.failCleanup()
  await assert.rejects(f.run(), { code: 'CHANNEL_PUBLICATION_INSPECTION_CLEANUP' }); assert.equal(f.stops, 1)
})
test('CLI local submitted status can recover an unknown receipt without claiming official publication', async () => {
  const f = fixture(true)
  f.setStatus({ publicationId: f.execution.id, state: 'submitted', result: { jobId: 'receipt-1' } })
  const result = await f.run()
  assert.equal(f.transitions, 1)
  assert.equal(f.execution.state, 'submitted')
  assert.equal(f.execution.bossReceiptJobId, 'receipt-1')
  assert.equal(result.conclusion, 'unknown')
})
