import { randomUUID } from 'node:crypto'
import { roleReviewOrganizations } from './semantic-role-flags.js'
import { readSystemSetting } from '../admin/platform-runtime-settings.js'
import type { Pool, PoolClient } from 'pg'
import { correctedContentFingerprint, transcriptRoleReviewWarning, type CorrectedTranscriptTurn } from './transcript-postprocessing.js'
import { loadRoleManifest } from './completion-review.js'
import { roleInputFingerprint, type RoleReviewBatch } from './semantic-role-plan.js'
import { frozenRoleBatchValid, reconcileRoleBatches, type StoredRoleBatch, type FrozenRoleBatch } from './semantic-role-incremental.js'
import { semanticRoleLocked, queueSemanticRoles, type SemanticRoleTurn } from './semantic-role-review.js'

type Db = Pick<Pool, 'query'> | PoolClient
export interface RoleQueueClaim { sessionId: string; claim: string; generation: number }
export interface RoleSnapshot {
  turns: SemanticRoleTurn[]; scope: 'live' | 'canonical'; fingerprint: string; applicationId: string
  version?: Record<string, any>
  flush?: boolean; queuedAt?: Record<string, number>
}
type BatchRow = StoredRoleBatch
export interface RoleQueueProgress {
  status: 'pending' | 'processing' | 'completed' | 'failed'; total: number; completed: number
  pending: number; failed: number; uncertain: number; retrying: number
  phase?: 'live' | 'text_processing' | 'final'; refining?: number
}
export interface PreparedRoleBatch { snapshot: RoleSnapshot; batch?: RoleReviewBatch | undefined; attempts: number; previousResults?: SemanticRoleTurn[]; waitUntil?: number; modelKey?: string }

async function snapshot(db: Db, sessionId: string): Promise<RoleSnapshot> {
  const session = (await db.query('SELECT s.*,i.application_id FROM interview_live_sessions s JOIN interviews i ON i.id=s.interview_id WHERE s.id=$1::uuid', [sessionId])).rows[0]
  if (!session) throw new Error('LIVE_SESSION_NOT_FOUND')
  const version = session.corrected_transcript_version_id ? (await db.query('SELECT * FROM interview_transcript_versions WHERE id=$1::uuid AND session_id=$2::uuid', [session.corrected_transcript_version_id, sessionId])).rows[0] : undefined
  const scope = version ? 'canonical' : 'live'
  const segments = version ? [] : (await db.query('SELECT * FROM interview_live_segments WHERE session_id=$1::uuid ORDER BY start_ms,end_ms,id', [sessionId])).rows
  const turns: SemanticRoleTurn[] = version ? version.turns : segments.map(row => ({
    id: String(row.id), text: String(row.text), speakerId: String(row.speaker_id), role: row.role,
    confidence: Number(row.role_confidence), startMs: Number(row.start_ms), endMs: Number(row.end_ms),
    speakerConfirmed: row.speaker_confirmed === true, ...(row.audio_source ? { audioSource: row.audio_source } : {}),
    ...(row.role_review ? { roleReview: row.role_review } : {}),
  }))
  return { turns, scope, fingerprint: roleInputFingerprint(turns, scope), applicationId: String(session.application_id),
    flush: !!session.ended_at || scope === 'canonical',
    queuedAt: Object.fromEntries(segments.map(row => [String(row.id), new Date(row.created_at ?? 0).getTime()])),
    ...(version ? { version } : {}) }
}

export class SemanticRoleQueue {
  constructor(private readonly pool: Pool) {}

  async claim(): Promise<RoleQueueClaim | null> {
    const organizations = roleReviewOrganizations(await readSystemSetting(this.pool, 'runtime.semantic_role_review_organizations', ''))
    if (organizations?.length === 0) return null
    const claim = randomUUID()
    const result = await this.pool.query(
      `UPDATE interview_role_review_jobs j SET status='processing',claim=$1::uuid,heartbeat_at=now(),updated_at=now()
       WHERE j.session_id=(SELECT q.session_id FROM interview_role_review_jobs q
        JOIN interview_live_sessions s ON s.id=q.session_id
        WHERE (q.status='pending' AND q.available_at<=now() OR q.status='processing' AND q.heartbeat_at<now()-interval '2 minutes')
        AND s.status<>'failed'
        AND ($2::uuid[] IS NULL OR s.organization_id=ANY($2::uuid[]))
        AND (s.ended_at IS NULL OR (s.corrected_transcript_version_id IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM interview_transcript_postprocess_jobs p WHERE p.session_id=s.id AND p.status<>'completed')
          AND NOT EXISTS(SELECT 1 FROM interview_audio_transcription_jobs a WHERE a.session_id=s.id AND a.status<>'completed')))
        ORDER BY q.available_at,q.updated_at FOR UPDATE OF q SKIP LOCKED LIMIT 1)
       RETURNING session_id,generation`, [claim, organizations])
    const row = result.rows[0]
    return row ? { sessionId: String(row.session_id), claim, generation: Number(row.generation) } : null
  }

  load(job: RoleQueueClaim): Promise<RoleSnapshot> { return snapshot(this.pool, job.sessionId) }

  async heartbeat(job: RoleQueueClaim): Promise<void> {
    const result = await this.pool.query("UPDATE interview_role_review_jobs SET heartbeat_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND status='processing'", [job.sessionId, job.claim])
    if (!result.rowCount) throw new Error('ROLE_REVIEW_LEASE_LOST')
  }

  private async owned(client: PoolClient, job: RoleQueueClaim): Promise<boolean> {
    await client.query('SELECT id FROM interview_live_sessions WHERE id=$1::uuid FOR UPDATE', [job.sessionId])
    return !!(await client.query("SELECT session_id FROM interview_role_review_jobs WHERE session_id=$1::uuid AND claim=$2::uuid AND generation=$3 AND status='processing' FOR UPDATE", [job.sessionId, job.claim, job.generation])).rowCount
  }

  async prepare(job: RoleQueueClaim, input: RoleSnapshot, modelKey: string): Promise<PreparedRoleBatch | null> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      if (!(await this.owned(client, job))) {
        await client.query("UPDATE interview_role_review_jobs SET status='pending',claim=NULL,available_at=now(),updated_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND status='processing'", [job.sessionId, job.claim])
        await client.query('COMMIT'); return null
      }
      const current = await snapshot(client, job.sessionId)
      if (current.applicationId !== input.applicationId) {
        await this.release(client, job); await client.query('COMMIT'); return null
      }
      const stored = (await client.query<BatchRow>('SELECT * FROM interview_role_review_batches WHERE session_id=$1::uuid', [job.sessionId])).rows
      const incremental = reconcileRoleBatches(current.turns, current.scope, modelKey, stored,
        { flush: current.flush === true, now: Date.now(), ...(current.queuedAt ? { queuedAt: current.queuedAt } : {}) })
      const plan = incremental.rows.map(row => row.plan!)
      await client.query('UPDATE interview_role_review_batches SET active=false WHERE session_id=$1::uuid AND active AND NOT (batch_key=ANY($2::text[]))', [job.sessionId, plan.map(batch => batch.key)])
      if (plan.length) await client.query(
        `INSERT INTO interview_role_review_batches(session_id,batch_key,target_ids,plan,status,attempts,results,available_at)
         SELECT $1::uuid,b->>'batch_key',b->'target_ids',b->'plan',b->>'status',(b->>'attempts')::int,b->'results',
           CASE WHEN b->>'status'='pending' AND (b->>'attempts')::int=0 THEN now() ELSE (b->>'available_at')::timestamptz END
         FROM jsonb_array_elements($2::jsonb) b
         ON CONFLICT(session_id,batch_key) DO UPDATE SET active=true,plan=EXCLUDED.plan
         WHERE NOT interview_role_review_batches.active OR interview_role_review_batches.plan IS NULL`,
        [job.sessionId, JSON.stringify(incremental.rows)])
      // Crashes also consume an attempt; repeatedly expiring leases cannot bypass the cap.
      await client.query(
        `UPDATE interview_role_review_batches b SET status='failed',error_code='interrupted',
          results=(SELECT coalesce(jsonb_agg(r),'[]'::jsonb) FROM jsonb_array_elements(b.results) r WHERE r->'roleReview' IS NOT NULL AND NOT (r->'roleReview' ? 'failure'))
          || (SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'role','unknown','confidence',0.35,
            'roleReview',jsonb_build_object('method','semantic_context','status','uncertain','confidence',0,
              'failure','request','executionStatus','failed','reason','识别任务多次中断，可重试失败片段','model','','promptVersion','interrupted'))),'[]'::jsonb)
            FROM jsonb_array_elements_text(b.target_ids) id
            WHERE NOT EXISTS(SELECT 1 FROM jsonb_array_elements(b.results) r WHERE r->>'id'=id AND r->'roleReview' IS NOT NULL AND NOT (r->'roleReview' ? 'failure'))),updated_at=now()
         WHERE session_id=$1::uuid AND active AND status IN ('pending','retry_wait') AND attempts>=3`, [job.sessionId])
      await client.query('UPDATE interview_role_review_jobs SET total_count=$4,confirmed_count=$5 WHERE session_id=$1::uuid AND claim=$2::uuid AND generation=$3',
        [job.sessionId, job.claim, job.generation, current.turns.length, current.turns.filter(semanticRoleLocked).length])
      const rows = await client.query<BatchRow>("SELECT * FROM interview_role_review_batches WHERE session_id=$1::uuid AND active AND status IN ('pending','retry_wait') AND available_at<=now() ORDER BY (plan->'turns'->0->>'startMs')::bigint,available_at,batch_key LIMIT 1", [job.sessionId])
      const selected = rows.rows[0]
      if (selected) await client.query('UPDATE interview_role_review_batches SET attempts=attempts+1,updated_at=now() WHERE session_id=$1::uuid AND batch_key=$2', [job.sessionId, selected.batch_key])
      await client.query('COMMIT')
      return { snapshot: current, modelKey, batch: selected ? plan.find(batch => batch.key === selected.batch_key) : undefined, attempts: selected ? Number(selected.attempts) + 1 : 0,
        ...(incremental.waitUntil !== undefined ? { waitUntil: incremental.waitUntil } : {}),
        ...(selected ? { previousResults: selected.results } : {}) }
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }

  private async release(client: Db, job: RoleQueueClaim, delayMs = 0): Promise<void> {
    await client.query("UPDATE interview_role_review_jobs SET status='pending',claim=NULL,available_at=now()+$4*interval '1 millisecond',updated_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND generation=$3", [job.sessionId, job.claim, job.generation, delayMs])
  }

  async defer(job: RoleQueueClaim, batchKey?: string): Promise<void> {
    if (batchKey) await this.pool.query(
      `UPDATE interview_role_review_batches b SET attempts=greatest(0,attempts-1) WHERE session_id=$1::uuid AND batch_key=$4
       AND EXISTS(SELECT 1 FROM interview_role_review_jobs j WHERE j.session_id=b.session_id AND j.claim=$2::uuid AND j.generation=$3)`,
      [job.sessionId, job.claim, job.generation, batchKey])
    await this.release(this.pool, job, 5000)
    await this.pool.query("UPDATE interview_role_review_jobs SET status='pending',claim=NULL,available_at=now(),updated_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND generation<>$3 AND status='processing'", [job.sessionId, job.claim, job.generation])
  }

  async finish(job: RoleQueueClaim, prepared: PreparedRoleBatch, results?: SemanticRoleTurn[], retryDelayMs?: number, durationMs?: number): Promise<void> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const batch = prepared.batch
      if (!(await this.owned(client, job))) {
        // Only the superseded owner may cache results; an expired owner cannot overwrite a newer attempt.
        const owner = (await client.query('SELECT claim FROM interview_role_review_jobs WHERE session_id=$1::uuid FOR UPDATE', [job.sessionId])).rows[0]
        const successful = results?.filter(turn => turn.roleReview && !turn.roleReview.failure) ?? []
        if (batch && owner?.claim === job.claim && successful.length) {
          const previous = (await client.query<BatchRow>('SELECT * FROM interview_role_review_batches WHERE session_id=$1::uuid AND batch_key=$2 FOR UPDATE', [job.sessionId, batch.key])).rows[0]
          if (previous) {
            const merged = new Map(previous.results.filter(turn => turn.roleReview && !turn.roleReview.failure).map(turn => [turn.id, turn]))
            for (const turn of successful) if (previous.target_ids.includes(turn.id)) merged.set(turn.id, turn)
            const complete = previous.target_ids.every(id => merged.has(id))
            await client.query("UPDATE interview_role_review_batches SET status=$3,results=$4::jsonb,error_code=NULL,updated_at=now() WHERE session_id=$1::uuid AND batch_key=$2",
              [job.sessionId, batch.key, complete ? 'succeeded' : previous.status, JSON.stringify([...merged.values()])])
          }
        }
        await client.query("UPDATE interview_role_review_jobs SET status='pending',claim=NULL,available_at=now(),updated_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND status='processing'", [job.sessionId, job.claim])
        await client.query('COMMIT'); return
      }
      const current = await snapshot(client, job.sessionId)
      if (current.scope !== prepared.snapshot.scope || batch && 'scope' in batch && !frozenRoleBatchValid(batch as FrozenRoleBatch, current.turns, current.scope)) {
        if (batch) await client.query('UPDATE interview_role_review_batches SET active=false WHERE session_id=$1::uuid AND batch_key=$2', [job.sessionId, batch.key])
        await this.release(client, job); await client.query('COMMIT'); return
      }
      if (batch && results) {
        const failed = results.some(turn => turn.roleReview?.failure)
        await client.query(
          `UPDATE interview_role_review_batches SET status=$3,results=$4::jsonb,error_code=$5,
           available_at=now()+$6*interval '1 millisecond',duration_ms=$7,updated_at=now() WHERE session_id=$1::uuid AND batch_key=$2`,
          [job.sessionId, batch.key, failed ? retryDelayMs !== undefined ? 'retry_wait' : 'failed' : 'succeeded',
            JSON.stringify(results), results.find(turn => turn.roleReview?.failure)?.roleReview?.failure ?? null, retryDelayMs ?? 0, durationMs ?? null])
      }
      // Stopping capture may race a live model request. Cache it, but do not invalidate the final text job by rewriting raw rows.
      if (current.scope === 'live' && current.flush) {
        await this.release(client, job); await client.query('COMMIT'); return
      }
      const historical = (await client.query<BatchRow>('SELECT * FROM interview_role_review_batches WHERE session_id=$1::uuid', [job.sessionId])).rows
      const active = historical.filter(row => row.active)
      const rows = active.filter(row => !row.plan || frozenRoleBatchValid(row.plan, current.turns, current.scope))
      const invalid = active.filter(row => !rows.includes(row))
      if (invalid.length) await client.query('UPDATE interview_role_review_batches SET active=false WHERE session_id=$1::uuid AND batch_key=ANY($2::text[])', [job.sessionId, invalid.map(row => row.batch_key)])
      rows.sort((a, b) => (a.plan?.round ?? 0) - (b.plan?.round ?? 0))
      const decisions = new Map(rows.flatMap(row => row.results.filter(turn => turn.roleReview && !(row.plan?.round === 1 && turn.roleReview.failure)).map(turn => [turn.id, { ...turn,
        roleReview: { ...turn.roleReview!, executionStatus: !turn.roleReview!.failure ? 'succeeded' as const : row.status === 'retry_wait' ? 'retry_wait' as const : 'failed' as const },
      }] as const)))
      const turns = current.turns.map(turn => {
        const decision = decisions.get(turn.id)
        if (semanticRoleLocked(turn)) return turn
        return !decision ? queueSemanticRoles([turn])[0]! : { ...turn, role: decision.role, confidence: decision.confidence, roleReview: decision.roleReview }
      })
      const changed = turns.filter((turn, index) => JSON.stringify(turn) !== JSON.stringify(current.turns[index]))
      if (changed.length) {
        // Queue publication must not recursively schedule itself; evidence invalidation remains active.
        await client.query("SELECT set_config('app.semantic_role_publish','on',true)")
        if (current.scope === 'canonical') await this.publishCanonical(client, job.sessionId, current.version!, turns)
        else for (const turn of changed) {
          if (semanticRoleLocked(turn) || !decisions.has(turn.id)) continue
          await client.query('UPDATE interview_live_segments SET role=$3,role_confidence=$4,role_review=$5::jsonb WHERE session_id=$1::uuid AND id=$2::uuid AND speaker_confirmed IS NOT TRUE',
            [job.sessionId, turn.id, turn.role, turn.confidence, JSON.stringify(turn.roleReview)])
        }
      }
      await client.query('UPDATE interview_role_review_jobs SET total_count=$4,confirmed_count=$5 WHERE session_id=$1::uuid AND claim=$2::uuid AND generation=$3',
        [job.sessionId, job.claim, job.generation, current.turns.length, current.turns.filter(semanticRoleLocked).length])
      const covered = new Set(rows.filter(row => row.plan?.round !== 1).flatMap(row => row.target_ids))
      const unplanned = current.turns.some(turn => !semanticRoleLocked(turn) && !covered.has(turn.id))
      const followup = reconcileRoleBatches(current.turns, current.scope, prepared.modelKey ?? '', [...rows, ...historical.filter(row => !row.active)],
        { flush: current.flush === true, now: Date.now(), ...(current.queuedAt ? { queuedAt: current.queuedAt } : {}) })
      const needsFollowup = followup.rows.some(row => row.plan?.round === 1 && !rows.some(previous => previous.batch_key === row.batch_key))
      const waiting = rows.filter(row => row.status === 'pending' || row.status === 'retry_wait')
      if (waiting.length || unplanned || invalid.length || needsFollowup || prepared.waitUntil !== undefined) {
        const next = waiting.length ? Math.min(...waiting.map(row => new Date(row.available_at).getTime())) : prepared.waitUntil ?? Date.now()
        await this.release(client, job, Math.max(0, next - Date.now()))
      } else {
        await client.query("UPDATE interview_role_review_jobs SET status=$4,claim=NULL,updated_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND generation=$3",
          [job.sessionId, job.claim, job.generation, rows.some(row => row.status === 'failed' && row.plan?.round !== 1) ? 'failed' : 'completed'])
      }
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
  }

  private async publishCanonical(client: PoolClient, sessionId: string, version: Record<string, any>, turns: SemanticRoleTurn[]): Promise<void> {
    const warning = transcriptRoleReviewWarning(await loadRoleManifest(client, sessionId), turns as CorrectedTranscriptTurn[])
    const warnings: string[] = (version.metadata?.warnings ?? []).filter((value: string) => !/^(角色复核未完成：|全场语义角色识别|语义角色复核)/u.test(value))
    if (warning) warnings.push(warning)
    const fingerprint = correctedContentFingerprint(turns as CorrectedTranscriptTurn[], version.corrections, version.uncertainties, warnings, !!warning)
    const metadata = { ...version.metadata, warnings, roleReviewRequired: !!warning, roleReviewFrom: version.id }
    await client.query(
      `INSERT INTO interview_transcript_versions(session_id,content_fingerprint,turns,evidence,corrections,uncertainties,metadata)
       VALUES($1::uuid,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb) ON CONFLICT(session_id,content_fingerprint) DO NOTHING`,
      [sessionId, fingerprint, JSON.stringify(turns), JSON.stringify(version.evidence), JSON.stringify(version.corrections), JSON.stringify(version.uncertainties), JSON.stringify(metadata)])
    await client.query(
      `UPDATE interview_live_sessions SET corrected_transcript_version_id=(SELECT id FROM interview_transcript_versions WHERE session_id=$1::uuid AND content_fingerprint=$2),
       summary_revision=summary_revision+1,summary_status='pending',summary_claim=NULL,summary_stale=true,summary_error=NULL,updated_at=now() WHERE id=$1::uuid`, [sessionId, fingerprint])
  }

  async progress(sessionId: string): Promise<RoleQueueProgress | null> {
    const result = await this.pool.query(
      `WITH decisions AS (
        SELECT DISTINCT ON (r->>'id') r,b.status
        FROM interview_role_review_batches b CROSS JOIN LATERAL jsonb_array_elements(b.results) r
        WHERE b.session_id=$1::uuid AND b.active AND r->'roleReview' IS NOT NULL
        ORDER BY r->>'id',NOT (r->'roleReview' ? 'failure') DESC,coalesce((b.plan->>'round')::int,0) DESC,b.updated_at DESC
       ) SELECT j.status,j.total_count,j.confirmed_count,
        (SELECT count(*) FROM decisions WHERE NOT (r->'roleReview' ? 'failure')) AS done,
        (SELECT count(*) FROM decisions WHERE r->'roleReview' ? 'failure' AND status='failed') AS failed,
        (SELECT count(*) FROM decisions WHERE r->'roleReview' ? 'failure' AND status='retry_wait') AS retrying,
        (SELECT count(*) FROM decisions WHERE r->>'role'='unknown' AND NOT (r->'roleReview' ? 'failure')) AS uncertain,
        (SELECT coalesce(sum(jsonb_array_length(b.target_ids)),0) FROM interview_role_review_batches b
          WHERE b.session_id=j.session_id AND b.active AND b.plan->>'round'='1' AND b.status IN ('pending','retry_wait')) AS refining,
        CASE WHEN s.ended_at IS NULL THEN 'live' WHEN s.corrected_transcript_version_id IS NULL
          OR EXISTS(SELECT 1 FROM interview_transcript_postprocess_jobs p WHERE p.session_id=s.id AND p.status<>'completed')
          THEN 'text_processing' ELSE 'final' END AS phase
       FROM interview_role_review_jobs j JOIN interview_live_sessions s ON s.id=j.session_id WHERE j.session_id=$1::uuid`, [sessionId])
    const row = result.rows[0]
    if (!row) return null
    const completed = Number(row.done) + Number(row.confirmed_count), failed = Number(row.failed)
    return { status: row.status, phase: row.phase, refining: Number(row.refining), total: Number(row.total_count), completed, failed,
      pending: Math.max(0, Number(row.total_count) - completed - failed), uncertain: Number(row.uncertain), retrying: Number(row.retrying) }
  }

  async retryFailed(sessionId: string): Promise<RoleQueueProgress | null> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT id FROM interview_live_sessions WHERE id=$1::uuid FOR UPDATE', [sessionId])
      const job = (await client.query('SELECT * FROM interview_role_review_jobs WHERE session_id=$1::uuid FOR UPDATE', [sessionId])).rows[0]
      if (job && job.status !== 'processing' && (!job.last_manual_retry_at || Date.now() - new Date(job.last_manual_retry_at).getTime() >= 30_000)) {
        const changed = await client.query("UPDATE interview_role_review_batches b SET status='pending',attempts=0,manual_retries=manual_retries+1,results=(SELECT coalesce(jsonb_agg(r),'[]'::jsonb) FROM jsonb_array_elements(b.results) r WHERE NOT (r->'roleReview' ? 'failure')),error_code=NULL,available_at=now(),updated_at=now() WHERE session_id=$1::uuid AND active AND status='failed'", [sessionId])
        if (changed.rowCount) await client.query("UPDATE interview_role_review_jobs SET status='pending',claim=NULL,generation=generation+1,last_manual_retry_at=now(),available_at=now(),updated_at=now() WHERE session_id=$1::uuid", [sessionId])
      }
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error } finally { client.release() }
    return this.progress(sessionId)
  }
}
