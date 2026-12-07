import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChannelConnectionScope, ChannelFilterPolicy } from '@smartrecruit-pro/contracts'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { ChannelJobBindingStore } from './job-binding-store.js'

const scope: ChannelConnectionScope = { organizationId: '11111111-1111-4111-8111-111111111111',
  ownerUserId: '22222222-2222-4222-8222-222222222222', connectionId: '33333333-3333-4333-8333-333333333333', provider: 'boss' }
const jobId = '44444444-4444-4444-8444-444444444444'
const policy: ChannelFilterPolicy = { version: 1, experience: { kind: 'minimum', minimumMonths: 24 }, minimumEducation: 'bachelor' }
function fixture(rows: unknown[][]) {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  const pool = { async query(sql: string, values?: readonly unknown[]) {
    calls.push({ sql, ...(values ? { values } : {}) }); return { rows: rows.shift() ?? [] }
  } } as unknown as RepositoryPool
  return { store: new ChannelJobBindingStore(pool, scope), calls }
}
const row = { id: 'binding-fixture', jobId, externalJobId: 'platform-job', filterPolicy: policy }

test('job mapping uses exact scoped account and job; publication policy cannot be silently overwritten', async () => {
  const { store, calls } = fixture([[row]])
  assert.equal((await store.record({ jobId, externalJobId: row.externalJobId, filterPolicy: policy })).jobId, jobId)
  assert.deepEqual(calls[0]?.values, [scope.organizationId, scope.ownerUserId, scope.connectionId, 'boss', jobId, row.externalJobId, JSON.stringify(policy)])
  assert.match(calls[0]!.sql, /b\.filter_policy=excluded\.filter_policy/)
  assert.match(calls[0]!.sql, /j\.organization_id=c\.organization_id/)
})
test('missing or inaccessible mapping never falls back to title or another job', async () => {
  const { store } = fixture([[]])
  await assert.rejects(store.resolve('unknown'), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
})
test('conflicting publication snapshot is rejected', async () => {
  const { store } = fixture([[], [row]])
  await assert.rejects(store.record({ jobId, externalJobId: row.externalJobId, filterPolicy: policy }), { code: 'CHANNEL_JOB_BINDING_CONFLICT' })
})
test('invalid identifiers or policies are rejected before database access', async () => {
  const { store, calls } = fixture([])
  for (const externalJobId of ['', ' leading', 'two words', 'a'.repeat(257), 'bad\u0000id']) {
    await assert.rejects(store.resolve(externalJobId), { code: 'CHANNEL_JOB_BINDING_INPUT_INVALID' })
  }
  await assert.rejects(store.record({ jobId, externalJobId: 'valid', filterPolicy: { ...policy, version: 0 } }))
  assert.equal(calls.length, 0)
})
test('uncertain education is review-only and screening retains the exact mapped job', async () => {
  const { store } = fixture([[row]])
  const assessed = await store.assess(row.externalJobId, {
    experience: { state: 'known', value: { minimumMonths: 36, maximumMonths: 36 }, source: 'fixture' },
    education: { state: 'unknown', source: 'fixture' }, graduate: { state: 'unknown', source: 'fixture' },
  })
  assert.equal(assessed.binding.jobId, jobId)
  assert.equal(assessed.screening.decision, 'needs_review')
})
