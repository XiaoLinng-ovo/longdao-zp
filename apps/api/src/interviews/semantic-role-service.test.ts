import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SemanticRoleService } from './semantic-role-service.js'
import { SemanticRoleReviewer } from './semantic-role-review.js'
import { planRoleReview, roleInputFingerprint } from './semantic-role-plan.js'
import type { PreparedRoleBatch, RoleQueueClaim, RoleSnapshot } from './semantic-role-queue.js'
import type { SemanticRoleTurn } from './semantic-role-review.js'

const env = { OPENAI_BASE_URL: 'https://model.invalid/v1', OPENAI_API_KEY: 'test', OPENAI_MODEL: 'test' }
function fixture(fetchImpl: typeof fetch, attempts = 1, configured = true) {
  const turn: SemanticRoleTurn = { id: 't', text: '我负责后端研发', speakerId: 'shared', role: 'unknown', confidence: .35, startMs: 0, endMs: 1000 }
  const snapshot: RoleSnapshot = { turns: [turn], scope: 'live', applicationId: 'app', fingerprint: roleInputFingerprint([turn], 'live') }
  const prepared: PreparedRoleBatch = { snapshot, batch: planRoleReview([turn], 'live', 'm')[0]!, attempts }
  const calls: { results?: SemanticRoleTurn[]; retry?: number; deferred?: boolean; finish?: boolean } = {}
  const queue = { async claim(): Promise<RoleQueueClaim> { return { sessionId: 's', claim: 'c', generation: 1 } },
    async load() { return snapshot }, async prepare() { return prepared }, async heartbeat() {},
    async finish(_job: RoleQueueClaim, _prepared: PreparedRoleBatch, results?: SemanticRoleTurn[], retry?: number) {
      calls.finish = true
      if (results) calls.results = results
      if (retry !== undefined) calls.retry = retry
    }, async defer() { calls.deferred = true } }
  return { calls, prepared, queue, service: new SemanticRoleService(queue, async () => { if (!configured) throw new Error('missing'); return env }, new SemanticRoleReviewer(fetchImpl), async (_env, action) => action()) }
}
test('a successful semantic uncertainty is completed and never automatically retried', async () => {
  const f = fixture(async () => Response.json({ choices: [{ message: { content: JSON.stringify({ turns: [{ turnId: 't', role: 'unknown', confidence: .3, mixed: false, reason: '上下文不足' }] }) } }] }))
  await f.service.processPending(); await f.service.close()
  assert.equal(f.calls.retry, undefined)
  assert.equal(f.calls.results?.[0]?.roleReview?.executionStatus, 'succeeded')
  assert.equal(f.calls.results?.[0]?.role, 'unknown')
})
test('429 honors Retry-After and does not multiply model calls inside a batch', async () => {
  let requests = 0
  const f = fixture(async () => { requests++; return new Response('', { status: 429, headers: { 'Retry-After': '60' } }) })
  await f.service.processPending(); await f.service.close()
  assert.equal(requests, 1); assert.equal(f.calls.retry, 60_000)
})
test('timeouts stop after three attempts', async () => {
  const f = fixture(async () => { throw new DOMException('timeout', 'TimeoutError') }, 3)
  await f.service.processPending(); await f.service.close()
  assert.equal(f.calls.results?.[0]?.roleReview?.failure, 'timeout')
  assert.equal(f.calls.retry, undefined)
})
test('authentication failure is not automatically retried', async () => {
  const f = fixture(async () => new Response('', { status: 401 }))
  await f.service.processPending(); await f.service.close()
  assert.equal(f.calls.results?.[0]?.roleReview?.retryable, false)
  assert.equal(f.calls.retry, undefined)
})
test('missing tenant configuration does not issue a provider request', async () => {
  let requests = 0
  const f = fixture(async () => { requests++; throw new Error('must not call') }, 1, false)
  await f.service.processPending(); await f.service.close()
  assert.equal(requests, 0); assert.equal(f.calls.results?.[0]?.roleReview?.failure, 'configuration')
  assert.equal(f.calls.retry, undefined)
})
test('an already settled plan finishes without issuing another provider request', async () => {
  const f = fixture(async () => { throw new Error('must not call') })
  delete f.prepared.batch
  await f.service.processPending(); await f.service.close()
  assert.equal(f.calls.finish, true); assert.equal(f.calls.results, undefined)
})
test('successful partial results are reused while retry requests shrink', async () => {
  const targets: string[][] = []
  const f = fixture(async (_url, init) => {
    const input = JSON.parse(JSON.parse(String(init?.body)).messages[1].content)
    targets.push(input.turnsToReview.map((turn: { turnId: string }) => turn.turnId))
    return Response.json({ choices: [{ message: { content: JSON.stringify({ turns: input.turnsToReview.map((turn: { turnId: string }) => ({ turnId: turn.turnId, role: 'candidate', confidence: .95, mixed: false, reason: 'synthetic' })) }) } }] })
  }, 2)
  const first = f.prepared.batch!.turns[0]!
  f.prepared.batch!.turns = [first, ...Array.from({ length: 3 }, (_, i) => ({ ...first, id: 't' + i, startMs: (i + 1) * 2000, endMs: (i + 1) * 2000 + 1000 }))]
  f.prepared.previousResults = [{ ...first, role: 'candidate', confidence: .95, roleReview: { method: 'semantic_context', status: 'inferred', confidence: .95, reason: 'cached', model: 'm', promptVersion: 'v' } }]
  await f.service.processPending(); await f.service.close()
  assert.deepEqual(targets, [['t0','t1'],['t2']])
  assert.equal(f.calls.results?.length, 4)
  assert.equal(f.calls.results?.[0]?.roleReview?.reason, 'cached')
})

function expand(f: ReturnType<typeof fixture>, count = 4) {
  const first = f.prepared.batch!.turns[0]!
  f.prepared.batch!.turns = Array.from({ length: count }, (_, i) => ({ ...first, id: 't' + i, startMs: i * 2000, endMs: i * 2000 + 1000 }))
  return f.prepared.batch!.turns
}
function success(turn: SemanticRoleTurn): SemanticRoleTurn {
  return { ...turn, role: 'candidate', confidence: .95, roleReview: { method: 'semantic_context', status: 'inferred', confidence: .95, reason: 'cached', model: 'm', promptVersion: 'v' } }
}
test('configuration failure preserves successful targets from an earlier attempt', async () => {
  const f = fixture(async () => { throw new Error('must not call') }, 2, false)
  const turns = expand(f)
  f.prepared.previousResults = [success(turns[0]!)]
  await f.service.processPending(); await f.service.close()
  assert.equal(f.calls.results?.[0]?.role, 'candidate')
  assert.equal(f.calls.results?.[0]?.roleReview?.failure, undefined)
  assert.equal(f.calls.results?.[1]?.roleReview?.failure, 'configuration')
})
test('rate limiting stops remaining split requests and retains Retry-After', async () => {
  let requests = 0
  const f = fixture(async () => { requests++; return new Response('', { status: 429, headers: { 'Retry-After': '60' } }) }, 3)
  expand(f)
  await f.service.processPending(); await f.service.close()
  assert.equal(requests, 1)
  assert.equal(f.calls.results?.length, 4)
  assert.ok(f.calls.results?.every(turn => turn.roleReview?.retryAfterMs === 60000))
})
test('authentication failures stop remaining split requests without retrying', async () => {
  let requests = 0
  const f = fixture(async () => { requests++; return new Response('', { status: 401 }) }, 2)
  expand(f)
  await f.service.processPending(); await f.service.close()
  assert.equal(requests, 1)
  assert.equal(f.calls.retry, undefined)
  assert.ok(f.calls.results?.every(turn => turn.roleReview?.retryable === false))
})
test('unexpected subrequest exceptions preserve results completed earlier in the attempt', async () => {
  const f = fixture(async () => { throw new Error('unused') }, 2)
  expand(f)
  let requests = 0
  const reviewer = { async review<T extends SemanticRoleTurn>(turns: T[]) {
    if (++requests > 1) throw new Error('unexpected')
    return { turns: turns.map(turn => ({ ...turn, ...success(turn) })), warnings: [] }
  } }
  const service = new SemanticRoleService(f.queue, async () => env, reviewer, async (_env, action) => action())
  await service.processPending(); await service.close(); await f.service.close()
  assert.equal(f.calls.results?.filter(turn => !turn.roleReview?.failure).length, 2)
  assert.equal(f.calls.results?.filter(turn => turn.roleReview?.failure).length, 2)
  assert.equal(f.calls.retry, 10000)
})
test('transient heartbeat errors do not turn a retryable provider failure terminal', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let complete!: (response: Response) => void
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const f = fixture(async () => { started(); return new Promise<Response>(resolve => { complete = resolve }) })
  f.queue.heartbeat = async () => { throw new Error('temporary database outage') }
  const processing = f.service.processPending()
  await ready
  t.mock.timers.tick(10000)
  await Promise.resolve(); await Promise.resolve()
  complete(new Response('', { status: 503 }))
  await processing; await f.service.close()
  assert.ok(f.calls.retry! >= 5000)
})
