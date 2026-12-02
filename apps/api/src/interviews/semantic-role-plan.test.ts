import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planRoleReview, roleInputFingerprint, roleSubrequestContext } from './semantic-role-plan.js'
import { queueSemanticRoles, semanticRolePending, type SemanticRoleTurn } from './semantic-role-review.js'

const input = (count: number): SemanticRoleTurn[] => Array.from({ length: count }, (_, i) => ({ id: String(i), text: '项目经历' + i,
  role: 'unknown', confidence: .35, speakerId: 'meeting:shared', startMs: i * 1000, endMs: i * 1000 + 900 }))

test('long interviews have independently resumable bounded batches without a session deadline', () => {
  const turns = input(1200), batches = planRoleReview(turns, 'canonical', 'model')
  assert.equal(batches.length, 150)
  assert.equal(new Set(batches.flatMap(batch => batch.turns.map(turn => turn.id))).size, 1200)
  assert.ok(batches.every(batch => batch.turns.length <= 8))
  assert.deepEqual(planRoleReview(turns, 'canonical', 'model'), batches)
})
test('automatic labels cannot change cache keys or turn into trusted evidence', () => {
  const turns = input(20)
  const reviewed = turns.map(turn => ({ ...turn, role: 'candidate' as const, confidence: .98,
    roleReview: { method: 'semantic_context' as const, status: 'inferred' as const, confidence: .98, reason: 'auto', model: 'm', promptVersion: 'v' } }))
  assert.equal(roleInputFingerprint(turns, 'live'), roleInputFingerprint(reviewed, 'live'))
  assert.deepEqual(planRoleReview(turns, 'live', 'm'), planRoleReview(reviewed, 'live', 'm'))
  assert.ok(planRoleReview(reviewed, 'live', 'm').flatMap(batch => batch.turns).every(turn => turn.role === 'unknown' && !turn.roleReview))
})
test('manual changes invalidate dependent evidence, never appear among recognition targets', () => {
  const turns = input(20), original = planRoleReview(turns, 'canonical', 'm')
  turns[0] = { ...turns[0]!, speakerConfirmed: true, role: 'interviewer', confidence: 1 }
  const changed = planRoleReview(turns, 'canonical', 'm')
  assert.notEqual(changed[0]!.key, original[0]!.key)
  assert.equal(changed[2]!.key, original[2]!.key)
  assert.ok(changed.every(batch => !batch.turns.some(turn => turn.id === '0')))
  assert.notEqual(changed[0]!.key, planRoleReview(turns, 'live', 'm')[0]!.key)
})
test('late context invalidates only dependent batches and model changes invalidate every batch', () => {
  const turns = input(100), before = planRoleReview(turns, 'canonical', 'm')
  turns[96]!.text = '补充最后的回答'
  const after = planRoleReview(turns, 'canonical', 'm')
  assert.equal(before[0]!.key, after[0]!.key)
  assert.notEqual(before.at(-1)!.key, after.at(-1)!.key)
  assert.notEqual(after[0]!.key, planRoleReview(turns, 'canonical', 'new-model')[0]!.key)
})
test('context is deduplicated and bounded without truncating target text', () => {
  const turns = input(20).map(turn => ({ ...turn, text: 'a'.repeat(4000) }))
  const batches = planRoleReview(turns, 'live', 'm')
  assert.equal(batches.length, 20)
  for (const batch of batches) {
    const context = Object.values(batch.context).flat()
    const ids = [...context, ...batch.turns].map(turn => turn.id)
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(context.reduce((total, turn) => total + turn.text.length, 0) <= 12_000)
    assert.equal(batch.turns[0]!.text.length, 4000)
  }
})
test('split retries keep context within budget and exclude duplicate targets', () => {
  const turns = input(32).map(turn => ({ ...turn, text: 'a'.repeat(2500) }))
  for (const batch of planRoleReview(turns, 'live', 'm')) {
    for (const target of batch.turns) {
      const context = Object.values(roleSubrequestContext(batch, [target])).flat()
      assert.ok(context.reduce((sum, turn) => sum + turn.text.length, 0) <= 12000)
      assert.equal(new Set([...context, target].map(turn => turn.id)).size, context.length + 1)
      assert.equal(target.text.length, 2500)
    }
  }
})
test('queued roles preserve original content and manual conclusions and cannot be scored', () => {
  const turns = input(2)
  turns[0] = { ...turns[0]!, role: 'candidate', speakerConfirmed: true, confidence: 1 }
  const queued = queueSemanticRoles(turns)
  assert.equal(queued[0], turns[0])
  assert.equal(queued[1]!.roleReview?.executionStatus, 'pending')
  assert.equal(queued[1]!.text, turns[1]!.text)
  assert.ok(semanticRolePending(queued[1]!))
  assert.equal(turns[1]!.roleReview, undefined)
})
