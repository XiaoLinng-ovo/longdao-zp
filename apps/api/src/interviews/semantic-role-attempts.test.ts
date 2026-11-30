import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SemanticRoleAttempts } from './semantic-role-attempts.js'
import { SemanticRoleReviewer, type SemanticRequestMetrics, type SemanticRoleTurn } from './semantic-role-review.js'
import { planRoleReview, roleInputFingerprint } from './semantic-role-plan.js'

const turn: SemanticRoleTurn = { id: 'target', text: 'private transcript', speakerId: 'shared', role: 'unknown', confidence: .35, startMs: 0, endMs: 1000 }
const env = { OPENAI_BASE_URL: 'https://model.invalid/v1', OPENAI_MODEL: 'test-model', OPENAI_API_KEY: 'private-key' }
function fixture(failInsert = false, failFinish = false, leaseLost = false) {
  const queries: Array<{ sql: string; values: unknown[] }> = []
  const pool = { async query(sql: string, values: unknown[]) {
    queries.push({ sql, values })
    if (failInsert && sql.startsWith('INSERT')) throw new Error('audit unavailable')
    if (failFinish && sql.includes('duration_ms=$3')) throw new Error('audit unavailable')
    return { rows: [], rowCount: leaseLost && sql.startsWith('INSERT') ? 0 : 1 }
  } }
  const audit = new SemanticRoleAttempts(pool as never).observer({ sessionId: 'session', claim: 'claim', generation: 2 }, {
    snapshot: { turns: [turn], scope: 'live', applicationId: 'app', fingerprint: roleInputFingerprint([turn], 'live') },
    batch: planRoleReview([turn], 'live', 'model')[0]!, attempts: 2,
  })
  return { audit, queries }
}
const response = (usage: unknown = { prompt_tokens: 123, completion_tokens: 45 }) => Response.json({ usage,
  choices: [{ message: { content: JSON.stringify({ turns: [{ turnId: 'target', role: 'candidate', confidence: .99, mixed: false, reason: 'synthetic' }] }) } }] })
test('each provider request is independently recorded with reported token usage and no private content', async () => {
  const f = fixture()
  const result = await new SemanticRoleReviewer(async () => response()).review([turn], env, { timeoutMs: 1000, requestAudit: f.audit })
  assert.equal(result.turns[0]!.role, 'candidate')
  const insert = f.queries.find(row => row.sql.startsWith('INSERT'))!
  assert.equal(insert.values[5], 2)
  assert.equal(insert.values[6], 1)
  const completed = f.queries.find(row => row.sql.includes('duration_ms=$3'))!
  assert.equal(completed.values[1], 'succeeded')
  assert.equal(completed.values[3], 200)
  assert.equal(completed.values[6], 123)
  assert.equal(completed.values[7], 45)
  assert.ok(!JSON.stringify(f.queries).includes(turn.text))
  assert.ok(!JSON.stringify(f.queries).includes(env.OPENAI_API_KEY))
})
test('failure to persist the request start prevents an untracked paid call', async () => {
  const f = fixture(true); let calls = 0
  await assert.rejects(new SemanticRoleReviewer(async () => { calls++; return response() }).review([turn], env, { timeoutMs: 1000, requestAudit: f.audit }))
  assert.equal(calls, 0)
})
test('a stale queue owner cannot dispatch another paid request', async () => {
  const f = fixture(false, false, true); let calls = 0
  await assert.rejects(new SemanticRoleReviewer(async () => { calls++; return response() }).review([turn], env, { timeoutMs: 1000, requestAudit: f.audit }), /ROLE_REVIEW_LEASE_LOST/u)
  assert.equal(calls, 0)
})
test('telemetry completion failure cannot turn a successful paid request into a model retry', async () => {
  const f = fixture(false, true); let calls = 0
  const result = await new SemanticRoleReviewer(async () => { calls++; return response() }).review([turn], env, { timeoutMs: 1000, requestAudit: f.audit })
  assert.equal(calls, 1)
  assert.equal(result.turns[0]!.roleReview?.failure, undefined)
})
test('rate limit and timeout attempts preserve error classification without inventing token use', async () => {
  for (const fetcher of [async () => new Response('', { status: 429, headers: { 'retry-after': '8' } }),
    async () => { throw new DOMException('synthetic', 'TimeoutError') }]) {
    const f = fixture()
    await new SemanticRoleReviewer(fetcher).review([turn], env, { timeoutMs: 1000, requestAudit: f.audit })
    const metrics = f.queries.find(row => row.sql.includes('duration_ms=$3'))!.values
    assert.equal(metrics[1], 'failed')
    assert.ok(['request', 'timeout'].includes(String(metrics[4])))
    assert.equal(metrics[6], null); assert.equal(metrics[7], null)
    if (metrics[3] === 429) assert.equal(metrics[5], 8000)
  }
})
test('invalid model output retains provider usage and response failure separately', async () => {
  const seen: SemanticRequestMetrics[] = []
  await new SemanticRoleReviewer(async () => Response.json({ usage: { prompt_tokens: 10, completion_tokens: 2 }, choices: [] }))
    .review([turn], env, { timeoutMs: 1000, requestAudit: { async start() { return 'id' }, async finish(_id, metrics) { seen.push(metrics) } } })
  assert.equal(seen[0]!.errorCode, 'response')
  assert.equal(seen[0]!.inputTokens, 10)
})
test('absent or invalid provider usage stays unknown, not zero', async () => {
  for (const usage of [{}, { prompt_tokens: -1, completion_tokens: '100' }, { prompt_tokens: 1.5, completion_tokens: null }]) {
    const f = fixture()
    await new SemanticRoleReviewer(async () => response(usage)).review([turn], env, { timeoutMs: 1000, requestAudit: f.audit })
    const metrics = f.queries.find(row => row.sql.includes('duration_ms=$3'))!.values
    assert.equal(metrics[6], null); assert.equal(metrics[7], null)
  }
})
