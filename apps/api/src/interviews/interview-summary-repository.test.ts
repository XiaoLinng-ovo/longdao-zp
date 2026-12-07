import assert from 'node:assert/strict'
import { it } from 'node:test'
import type { InterviewSummaryReport } from './interview-summary.js'
import { InterviewSummaryRepository, type SummaryJob } from './interview-summary-repository.js'

const job: SummaryJob = {
  sessionId: 'session-1',
  applicationId: 'application-1',
  revision: 3,
  claim: 'claim-1',
  previousReport: null,
}

function fixture() {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const pool = {
    async query(sql: string, values: unknown[] = []) {
      calls.push({ sql, values })
      return { rowCount: 1, rows: sql.includes('pg_try_advisory_xact_lock') ? [{ acquired: true }] : [] }
    },
  }
  return { repository: new InterviewSummaryRepository({ ...pool, connect: async () => ({ ...pool, release() {} }) } as never), calls }
}

it('takes the scheduling lock in a separate statement before claiming', async () => {
  const f = fixture()
  await f.repository.claim()
  const begin = f.calls.findIndex(call => call.sql === 'BEGIN')
  const gate = f.calls.findIndex(call => call.sql.includes('pg_try_advisory_xact_lock'))
  const claim = f.calls.findIndex(call => call.sql.includes("SET summary_status='generating'"))
  assert.ok(begin >= 0 && gate > begin && claim > gate)
  assert.equal(f.calls.at(-1)?.sql, 'COMMIT')
  assert.match(f.calls[claim]!.sql, /summary_queued_at/)
  assert.match(f.calls[claim]!.sql, /summary_heartbeat_at/)
})

it('marks a failed regeneration as failed when the retained report has no score evidence', async () => {
  const f = fixture()
  const report = { overallScore: null } as unknown as InterviewSummaryReport
  assert.equal(await f.repository.save(job, report, '模型输出不完整'), true)
  assert.equal(f.calls[0]?.values[3], 'failed')
  assert.equal(f.calls[0]?.values[4], JSON.stringify(report))
})

it('only ready earlier jobs can block the next summary in the same organization', async () => {
  const f = fixture()
  await f.repository.claim()
  const claim = f.calls.find(call => call.sql.includes("SET summary_status='generating'"))!.sql
  const earlier = claim.slice(claim.indexOf('FROM interview_live_sessions earlier'))
  assert.ok(earlier.includes('earlier.summary_available_at<=now()'))
  assert.ok(earlier.includes('a.session_id=earlier.id'))
  assert.ok(earlier.includes('p.session_id=earlier.id'))
  assert.ok(earlier.includes("r.session_id=earlier.id AND r.status IN ('pending','processing')"))
})

it('preserves a previously evidenced report but exposes failed regeneration', async () => {
  const f = fixture()
  const report = { overallScore: 82 } as unknown as InterviewSummaryReport
  assert.equal(await f.repository.save(job, report, '模型输出不完整'), true)
  assert.equal(f.calls[0]?.values[3], 'failed')
})

it('marks a successful summary ready even when it is intentionally unscored', async () => {
  const f = fixture()
  const report = { overallScore: null } as unknown as InterviewSummaryReport
  assert.equal(await f.repository.save(job, report, null), true)
  assert.equal(f.calls[0]?.values[3], 'ready')
})

it('defers busy work without discarding its report or changing the revision', async () => {
  const f = fixture()
  await f.repository.defer(job)
  assert.deepEqual(f.calls[0]?.values, [job.sessionId, job.revision, job.claim])
  assert.match(f.calls[0]!.sql, /summary_status='pending',summary_claim=NULL/)
  assert.doesNotMatch(f.calls[0]!.sql.split('WHERE')[0]!, /summary_report|summary_revision/)
  await f.repository.claim()
  assert.ok(f.calls.some(call => /interval '5 seconds'/.test(call.sql)))
})
