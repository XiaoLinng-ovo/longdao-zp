import type { PoolClient } from 'pg'
import { organizationSchemaName } from '../db/tenant-context.js'

type Reader = Pick<PoolClient, 'query'>

// The caller supplies a read-only transaction. Only aggregates leave the database.
export async function roleReviewDiagnostics(db: Reader, organizationId: string, schema: string) {
  const expected = organizationSchemaName(organizationId)
  if (schema !== 'public' && schema !== expected) throw new Error('INVALID_TENANT_SCHEMA')
  const table = (name: string) => '"' + schema + '".' + name
  const exists = (await db.query('SELECT to_regclass($1) IS NOT NULL AND to_regclass($2) IS NOT NULL AND to_regclass($3) IS NOT NULL AS ready',
    [schema + '.interview_role_review_jobs', schema + '.interview_role_review_batches', schema + '.interview_role_review_attempts'])).rows[0]?.ready
  if (!exists) return { organizationId, schema, ready: false, reason: 'ROLE_QUEUE_MIGRATION_REQUIRED' }
  const sessions = table('interview_live_sessions'), jobs = table('interview_role_review_jobs'), batches = table('interview_role_review_batches')
  const attempts = table('interview_role_review_attempts')
  const jobCounts = await db.query(`SELECT j.status,count(*)::int AS count,
    count(*) FILTER(WHERE j.status='pending' AND j.available_at>now())::int AS delayed,
    count(*) FILTER(WHERE j.status='processing' AND j.heartbeat_at<now()-interval '2 minutes')::int AS expired_leases,
    max(extract(epoch FROM now()-j.updated_at)) FILTER(WHERE j.status='pending') AS oldest_pending_update_age_seconds
    FROM ${jobs} j JOIN ${sessions} s ON s.id=j.session_id WHERE s.organization_id=$1::uuid GROUP BY j.status ORDER BY j.status`, [organizationId])
  const batchCounts = await db.query(`SELECT b.status,count(*)::int AS count,sum(b.attempts)::bigint AS recorded_attempts,
    sum(b.manual_retries)::bigint AS manual_retries,
    percentile_cont(0.5) WITHIN GROUP(ORDER BY b.duration_ms) AS latest_attempt_p50_ms,
    percentile_cont(0.95) WITHIN GROUP(ORDER BY b.duration_ms) AS latest_attempt_p95_ms
    FROM ${batches} b JOIN ${sessions} s ON s.id=b.session_id WHERE s.organization_id=$1::uuid AND b.active GROUP BY b.status ORDER BY b.status`, [organizationId])
  const errors = await db.query(`SELECT b.error_code,count(*)::int AS count
    FROM ${batches} b JOIN ${sessions} s ON s.id=b.session_id
    WHERE s.organization_id=$1::uuid AND b.active AND b.error_code IS NOT NULL GROUP BY b.error_code ORDER BY count DESC`, [organizationId])
  const outcomes = await db.query(`SELECT count(*) FILTER(WHERE r->'roleReview' IS NOT NULL AND NOT (r->'roleReview' ? 'failure'))::int AS completed,
    count(*) FILTER(WHERE r->'roleReview' ? 'failure')::int AS failed,
    count(*) FILTER(WHERE r->>'role'='unknown' AND r->'roleReview' IS NOT NULL AND NOT (r->'roleReview' ? 'failure'))::int AS uncertain
    FROM ${batches} b JOIN ${sessions} s ON s.id=b.session_id CROSS JOIN LATERAL jsonb_array_elements(b.results) r
    WHERE s.organization_id=$1::uuid AND b.active`, [organizationId])
  const requestMetrics = await db.query(`SELECT a.status,a.error_code,a.http_status,count(*)::int AS count,
    count(*) FILTER(WHERE a.input_tokens IS NULL OR a.output_tokens IS NULL)::int AS missing_usage,
    sum(a.input_tokens)::bigint AS reported_input_tokens,sum(a.output_tokens)::bigint AS reported_output_tokens,
    count(*) FILTER(WHERE a.status='started' AND a.started_at<now()-interval '2 minutes')::int AS long_running_or_unknown,
    percentile_cont(0.5) WITHIN GROUP(ORDER BY a.duration_ms) AS request_p50_ms,
    percentile_cont(0.95) WITHIN GROUP(ORDER BY a.duration_ms) AS request_p95_ms
    FROM ${attempts} a JOIN ${sessions} s ON s.id=a.session_id WHERE s.organization_id=$1::uuid
    GROUP BY a.status,a.error_code,a.http_status ORDER BY a.status,a.error_code,a.http_status`, [organizationId])
  const latency = await db.query(`SELECT
    count(*) FILTER(WHERE j.status='completed' AND j.finished_at>=s.ended_at)::int AS ended_to_ready_samples,
    percentile_cont(0.5) WITHIN GROUP(ORDER BY extract(epoch FROM j.finished_at-s.ended_at)*1000)
      FILTER(WHERE j.status='completed' AND j.finished_at>=s.ended_at) AS ended_to_ready_p50_ms,
    percentile_cont(0.95) WITHIN GROUP(ORDER BY extract(epoch FROM j.finished_at-s.ended_at)*1000)
      FILTER(WHERE j.status='completed' AND j.finished_at>=s.ended_at) AS ended_to_ready_p95_ms,
    percentile_cont(0.95) WITHIN GROUP(ORDER BY extract(epoch FROM j.finished_at-j.cycle_enqueued_at)*1000)
      FILTER(WHERE j.status='completed' AND j.finished_at>=j.cycle_enqueued_at) AS cycle_to_ready_p95_ms,
    max(extract(epoch FROM now()-j.cycle_enqueued_at)) FILTER(WHERE j.status IN ('pending','processing')) AS oldest_cycle_age_seconds
    FROM ${jobs} j JOIN ${sessions} s ON s.id=j.session_id WHERE s.organization_id=$1::uuid`, [organizationId])
  return { organizationId, schema, ready: true, jobs: jobCounts.rows, batches: batchCounts.rows, errors: errors.rows, outcomes: outcomes.rows[0],
    requests: requestMetrics.rows, latency: latency.rows[0],
    limitations: ['Request history starts at migration 0120; failed or interrupted requests may have unknown token usage.',
      'Legacy enqueue times are unknown; end-to-ready uses the latest completed generation, not a retained history of generations.',
      'Missing token usage is not zero cost. Provider prices and human-reviewed accuracy require separately authorized acceptance samples.'] }
}
