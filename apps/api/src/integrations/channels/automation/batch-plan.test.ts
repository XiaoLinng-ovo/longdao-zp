import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { describe, it } from 'node:test'
import { channelBatchAccountKey, channelBatchSlot, channelBusinessDate, dueChannelBatchSlots } from './batch-plan.js'

describe('Shanghai channel batch planning', () => {
  it('derives the business date independently of the host timezone', () => {
    assert.equal(channelBusinessDate(new Date('2026-12-02T16:00:00Z')), '2026-12-03')
  })
  it('starts morning at 05:00 and stops dispatch at 12:00', () => {
    assert.deepEqual(dueChannelBatchSlots(new Date('2026-12-03T04:59:59+08:00')), [])
    assert.equal(dueChannelBatchSlots(new Date('2026-12-03T05:00:00+08:00'))[0]?.phase, 'request_resume')
    assert.equal(dueChannelBatchSlots(new Date('2026-12-03T11:59:59+08:00')).length, 1)
    assert.deepEqual(dueChannelBatchSlots(new Date('2026-12-03T12:00:00+08:00')), [])
  })
  it('resumes a previous evening batch after midnight, not a new business date', () => {
    const [slot] = dueChannelBatchSlots(new Date('2027-01-01T01:00:00+08:00'))
    assert.equal(slot?.businessDate, '2026-12-31'); assert.equal(slot?.phase, 'collect_resume')
    assert.equal(slot?.startsAt, '2026-12-31T14:00:00.000Z')
    assert.equal(slot?.dispatchUntil, '2026-12-31T20:30:00.000Z')
    assert.deepEqual(dueChannelBatchSlots(new Date('2027-01-01T04:30:00+08:00')), [])
  })
  it('does not catch up expired morning work in the afternoon', () => {
    assert.deepEqual(dueChannelBatchSlots(new Date('2026-12-03T18:00:00+08:00')), [])
    const slots = dueChannelBatchSlots(new Date('2026-12-03T22:00:00+08:00'))
    assert.equal(slots.length, 1); assert.equal(slots[0]?.phase, 'collect_resume')
    assert.equal(slots[0]?.cutoffAt, slots[0]?.startsAt)
  })
  it('supports month boundaries and leap days and rejects invalid dates', () => {
    assert.equal(channelBatchSlot('2028-02-29', 'collect_resume').dispatchUntil, '2028-02-29T20:30:00.000Z')
    for (const date of ['2026-02-29', '2026-13-01', 'not-a-date', '2026-2-1']) assert.throws(() => channelBatchSlot(date, 'collect_resume'))
    assert.throws(() => dueChannelBatchSlots(new Date(NaN)))
    assert.throws(() => channelBatchSlot('2026-12-03', 'invalid' as never))
  })
  it('produces stable keys with per-enterprise, per-user, per-connection separation', () => {
    const scope = { organizationId: randomUUID(), ownerUserId: randomUUID(), connectionId: randomUUID(), provider: 'boss' as const }
    const slot = channelBatchSlot('2026-12-03', 'request_resume')
    const key = channelBatchAccountKey(scope, slot)
    assert.equal(channelBatchAccountKey({ ...scope, organizationId: scope.organizationId.toUpperCase() }, slot), key)
    for (const field of ['organizationId', 'ownerUserId', 'connectionId'] as const) {
      assert.notEqual(channelBatchAccountKey({ ...scope, [field]: randomUUID() }, slot), key)
    }
    assert.notEqual(channelBatchAccountKey(scope, channelBatchSlot('2026-12-03', 'collect_resume')), key)
    assert.throws(() => channelBatchAccountKey(scope, { ...slot, cutoffAt: new Date().toISOString() }))
    assert.throws(() => channelBatchAccountKey({ ...scope, connectionId: '../other' }, slot))
  })
  it('plans 1000 independent accounts without creating any browser sessions', () => {
    const slot = channelBatchSlot('2026-12-03', 'request_resume')
    const organizationId = randomUUID()
    const keys = Array.from({ length: 1000 }, () => channelBatchAccountKey({ organizationId,
      ownerUserId: randomUUID(), connectionId: randomUUID(), provider: 'boss' }, slot))
    assert.equal(new Set(keys).size, 1000)
  })
})
