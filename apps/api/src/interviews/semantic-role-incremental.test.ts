import assert from 'node:assert/strict'
import { test } from 'node:test'
import { reconcileRoleBatches, frozenRoleBatchValid, type StoredRoleBatch } from './semantic-role-incremental.js'
import { semanticRoleLocked, type SemanticRoleTurn } from './semantic-role-review.js'

const input = (n: number): SemanticRoleTurn[] => Array.from({ length: n }, (_, i) => ({ id: String(i), text: 'synthetic ' + i,
  speakerId: 'meeting:voice_0', role: 'unknown', confidence: .35, startMs: i * 1000, endMs: i * 1000 + 900 }))
const options = { flush: true, now: 20_000 }
const plan = (turns: SemanticRoleTurn[], rows: StoredRoleBatch[] = [], flush = true) => reconcileRoleBatches(turns, 'live', 'model', rows, { ...options, flush })
const done = (rows: StoredRoleBatch[], unknown = false): StoredRoleBatch[] => rows.map(row => ({ ...row, status: 'succeeded',
  results: row.plan!.turns.map(turn => ({ ...turn, role: unknown ? 'unknown' : 'candidate', confidence: unknown ? .3 : .95,
    roleReview: { method: 'semantic_context', status: unknown ? 'uncertain' : 'inferred', confidence: unknown ? .3 : .95, reason: 'synthetic', model: 'm', promptVersion: 'v' } })) }))

test('AI confidence one never becomes trusted, even on single and manual IDs', () => {
  for (const speakerId of ['meeting:single', 'microphone:single', 'manual_1']) {
    const turn = { ...done(plan(input(1)).rows)[0]!.results[0]!, speakerId, confidence: 1 }
    assert.equal(semanticRoleLocked(turn), false)
    assert.equal(semanticRoleLocked({ ...turn, speakerConfirmed: true }), true)
  }
})
test('wait for five segments or ten seconds, but flush at stop and text budget', () => {
  const turns = input(4)
  assert.equal(plan(turns, [], false).rows.length, 0)
  assert.equal(plan(turns, [], false).waitUntil, 30_000)
  assert.equal(reconcileRoleBatches(turns, 'live', 'model', [], { now: 30_000, flush: false, queuedAt: { '0': 20_000 } }).rows.length, 1)
  assert.equal(plan(input(5), [], false).rows.length, 1)
  assert.equal(plan(turns).rows.length, 1)
  assert.equal(plan([{ ...turns[0]!, text: 'a'.repeat(6000) }], [], false).rows.length, 1)
})
test('new trusted speech cannot invalidate completed batches or repartition a short frozen batch', () => {
  const turns = input(598), first = done(plan(turns).rows)
  const appended = [...turns, { ...input(600)[599]!, role: 'interviewer' as const, confidence: 1, speakerId: 'microphone:single' }]
  const next = plan(appended, first)
  assert.deepEqual(next.rows.map(row => row.batch_key), first.map(row => row.batch_key))
  assert.equal(next.rows.flatMap(row => row.results).length, 598)
})
test('append during inference is valid, but edits and local late insertions invalidate only dependencies', () => {
  const turns = input(32), rows = plan(turns).rows, batch = rows[2]!.plan!
  assert.equal(frozenRoleBatchValid(batch, input(40), 'live'), true)
  const edited = input(32); edited[10]!.text = 'changed'
  const next = plan(edited, rows)
  assert.equal(next.rows.some(row => row.batch_key === rows[0]!.batch_key), true)
  assert.equal(next.rows.some(row => row.batch_key === batch.key), false)
  const inserted = [...turns, { ...turns[15]!, id: 'late', startMs: 15_500, endMs: 15_900 }]
  assert.equal(frozenRoleBatchValid(batch, inserted, 'live'), false)
  assert.equal(frozenRoleBatchValid(rows[0]!.plan!, inserted, 'live'), true)
})
test('tail uncertainty receives only one bounded follow-up and stable progress is deduplicated', () => {
  const turns = input(8), rows = done(plan(turns).rows, true)
  const followup = plan(turns, rows)
  assert.equal(followup.rows.filter(row => row.plan?.round === 1).length, 3)
  const final = plan(turns, done(followup.rows, true))
  assert.deepEqual(final.rows.map(row => row.batch_key), followup.rows.map(row => row.batch_key))
  const more = plan(input(11), done(followup.rows, true), false)
  assert.ok(more.rows.filter(row => row.plan?.round === 1).length <= 4)
})
test('canonical reuse requires exact evidence mapping for all targets and context', () => {
  const turns = input(16), rows = done(plan(turns).rows)
  const canonical = turns.map(turn => ({ ...turn, id: 'canonical-' + turn.id, evidenceIds: ['live:' + turn.id] }))
  const reused = reconcileRoleBatches(canonical, 'canonical', 'model', rows, options)
  assert.equal(reused.rows.flatMap(row => row.results).length, 16)
  assert.ok(reused.rows.every(row => row.status === 'succeeded'))
  canonical[3]!.text = 'changed'
  const changed = reconcileRoleBatches(canonical, 'canonical', 'model', rows, options)
  assert.ok(changed.rows.some(row => row.status === 'pending'))
})
test('inactive follow-ups still consume the semantic budget for unchanged targets', () => {
  const turns = input(8), original = done(plan(turns).rows, true)
  const followups = done(plan(turns, original).rows, true).filter(row => row.plan?.round === 1)
  const stored = [...original, ...followups.map(row => ({ ...row, active: false }))]
  assert.equal(plan(turns, stored).rows.some(row => row.plan?.round === 1), false)
})
