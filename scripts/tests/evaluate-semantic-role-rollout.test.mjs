import assert from 'node:assert/strict'
import { test } from 'node:test'
import { evaluateRoleRollout } from '../evaluate-semantic-role-rollout.mjs'

function fixture() {
  return { realInterviews: true, environment: 'staging', deployedRevision: 'revision-test', currency: 'CNY',
    samples: [5, 20, 45].flatMap(durationMinutes => Array.from({ length: 10 }, (_, i) => ['baseline', 'optimized'].map(mode => ({
      id: 'case_' + durationMinutes + '_' + i, mode, durationMinutes, completed: true, endToReadyMs: mode === 'baseline' ? 10000 : 7000,
      batchDurationsMs: [100, 200], totalTurns: 100, correctTurns: 100, humanReviewed: true, inputTokens: 1000, outputTokens: 100,
      cost: 1, manualEditsTested: i === 0, manualEditsPreserved: true }))).flat()) }
}
test('paired human-reviewed measurements pass every cohort without automatically enabling rollout', () => {
  const report = evaluateRoleRollout(fixture())
  assert.equal(report.eligibleForManualExpansion, true)
  assert.equal(report.automaticEnablement, false)
  assert.equal(report.results.length, 3)
  assert.equal(report.results[0].optimized.batchP95Ms, 200)
})
test('unresolved or incorrect roles, higher cost, slower runs, failures and lost manual edits block expansion', () => {
  for (const change of [{ correctTurns: 97 }, { cost: 3 }, { endToReadyMs: 12000 }, { completed: false }, { manualEditsPreserved: false }]) {
    const input = fixture()
    for (const row of input.samples.filter(row => row.mode === 'optimized')) Object.assign(row, change)
    assert.equal(evaluateRoleRollout(input).eligibleForManualExpansion, false)
  }
})
test('insufficient or empty samples cannot qualify', () => {
  const input = fixture(); input.samples = []
  assert.equal(evaluateRoleRollout(input).eligibleForManualExpansion, false)
  input.samples = fixture().samples.slice(0, 2)
  assert.equal(evaluateRoleRollout(input).eligibleForManualExpansion, false)
})
test('invalid, unpaired, duplicate, synthetic, unreviewed or private records are rejected', () => {
  const changes = [input => { input.realInterviews = false }, input => { input.samples.pop() },
    input => { input.samples.push(input.samples[0]) }, input => { input.samples[0].humanReviewed = false },
    input => { input.samples[0].correctTurns = 101 }, input => { input.samples[0].cost = -1 },
    input => { input.samples[0].text = 'private transcript' }, input => { input.samples[0].durationMinutes = 6 },
    input => { input.samples[0].inputTokens = NaN }, input => { input.samples[0].batchDurationsMs = [] }]
  for (const change of changes) { const input = fixture(); change(input); assert.throws(() => evaluateRoleRollout(input)) }
})
