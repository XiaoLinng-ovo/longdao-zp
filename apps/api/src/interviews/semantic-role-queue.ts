import { randomUUID } from 'node:crypto'
import { roleReviewOrganizations } from './semantic-role-flags.js'
import type { Pool, PoolClient } from 'pg'
import { correctedContentFingerprint, transcriptRoleReviewWarning, type CorrectedTranscriptTurn } from './transcript-postprocessing.js'
import { loadRoleManifest } from './completion-review.js'
import { planRoleReview, roleInputFingerprint, type RoleReviewBatch } from './semantic-role-plan.js'
import { semanticRoleLocked, queueSemanticRoles, type SemanticRoleTurn } from './semantic-role-review.js'

type Db = Pick<Pool, 'query'> | PoolClient
export interface RoleQueueClaim { sessionId: string; claim: string; generation: number }
export interface RoleSnapshot {
  turns: SemanticRoleTurn[]; scope: 'live' | 'canonical'; fingerprint: string; applicationId: string
  version?: Record<string, any>
}
interface BatchRow { batch_key: string; status: string; target_ids: string[]; attempts: number; results: SemanticRoleTurn[]; available_at: string }
export interface RoleQueueProgress {
  status: 'pending' | 'processing' | 'completed' | 'failed'; total: number; completed: number
  pending: number; failed: number; uncertain: number; retrying: number
}
export interface PreparedRoleBatch { snapshot: RoleSnapshot; batch?: RoleReviewBatch | undefined; attempts: number; previousResults?: SemanticRoleTurn[] }

async function snapshot(db: Db, sessionId: string): Promise<RoleSnapshot> {
  const session = (await db.query('SELECT s.*,i.application_id FROM interview_live_sessions s JOIN interviews i ON i.id=s.interview_id WHERE s.id=$1::uuid', [sessionId])).rows[0]
  if (!session) throw new Error('LIVE_SESSION_NOT_FOUND')
  const version = session.corrected_transcript_version_id ? (await db.query('SELECT * FROM interview_transcript_versions WHERE id=$1::uuid AND session_id=$2::uuid', [session.corrected_transcript_version_id, sessionId])).rows[0] : undefined
  const scope = version ? 'canonical' : 'live'
  const turns: SemanticRoleTurn[] = version ? version.turns : (await db.query('SELECT * FROM interview_live_segments WHERE session_id=$1::uuid ORDER BY start_ms,end_ms,id', [sessionId])).rows.map(row => ({
    id: String(row.id), text: String(row.text), speakerId: String(row.speaker_id), role: row.role,
    confidence: Number(row.role_confidence), startMs: Number(row.start_ms), endMs: Number(row.end_ms),
    speakerConfirmed: row.speaker_confirmed === true, ...(row.audio_source ? { audioSource: row.audio_source } : {}),
    ...(row.role_review ? { roleReview: row.role_review } : {}),
  }))
  return { turns, scope, fingerprint: roleInputFingerprint(turns, scope), applicationId: String(session.application_id), ...(version ? { version } : {}) }
}

export class SemanticRoleQueue {
  constructor(private readonly pool: Pool) {}

  async claim(): Promise<RoleQueueClaim | null> {
    const organizations = roleReviewOrganizations()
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
      if (current.fingerprint !== input.fingerprint) {
        await this.release(client, job); await client.query('COMMIT'); return null
      }
      const plan = planRoleReview(current.turns, current.scope, modelKey)
      await client.query('UPDATE interview_role_review_batches SET active=false WHERE session_id=$1::uuid AND active AND NOT (batch_key=ANY($2::text[]))', [job.sessionId, plan.map(batch => batch.key)])
      if (plan.length) await client.query(
        `INSERT INTO interview_role_review_batches(session_id,batch_key,target_ids)
         SELECT $1::uuid,b->>'key',b->'ids' FROM jsonb_array_elements($2::jsonb) b
         ON CONFLICT(session_id,batch_key) DO UPDATE SET active=true WHERE NOT interview_role_review_batches.active`,
        [job.sessionId, JSON.stringify(plan.map(batch => ({ key: batch.key, ids: batch.turns.map(turn => turn.id) })))])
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
      const rows = await client.query<BatchRow>("SELECT * FROM interview_role_review_batches WHERE session_id=$1::uuid AND active AND status IN ('pending','retry_wait') AND available_at<=now() ORDER BY available_at,batch_key LIMIT 1", [job.sessionId])
      const selected = rows.rows[0]
      if (selected) await client.query('UPDATE interview_role_review_batches SET attempts=attempts+1,updated_at=now() WHERE session_id=$1::uuid AND batch_key=$2', [job.sessionId, selected.batch_key])
      await client.query('COMMIT')
      return { snapshot: current, batch: selected ? plan.find(batch => batch.key === selected.batch_key) : undefined, attempts: selected ? Number(selected.attempts) + 1 : 0,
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
      if (batch && results) {
        const failed = results.some(turn => turn.roleReview?.failure)
        await client.query(
          `UPDATE interview_role_review_batches SET status=$3,results=$4::jsonb,error_code=$5,
           available_at=now()+$6*interval '1 millisecond',duration_ms=$7,updated_at=now() WHERE session_id=$1::uuid AND batch_key=$2`,
          [job.sessionId, batch.key, failed ? retryDelayMs !== undefined ? 'retry_wait' : 'failed' : 'succeeded',
            JSON.stringify(results), results.find(turn => turn.roleReview?.failure)?.roleReview?.failure ?? null, retryDelayMs ?? 0, durationMs ?? null])
      }
      const current = await snapshot(client, job.sessionId)
      if (current.fingerprint !== prepared.snapshot.fingerprint) {
        await this.release(client, job); await client.query('COMMIT'); return
      }
      const rows = (await client.query<BatchRow>('SELECT * FROM interview_role_review_batches WHERE session_id=$1::uuid AND active', [job.sessionId])).rows
      const decisions = new Map(rows.flatMap(row => row.results.filter(turn => turn.roleReview).map(turn => [turn.id, { ...turn,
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
      const waiting = rows.filter(row => row.status === 'pending' || row.status === 'retry_wait')
      if (waiting.length) {
        const next = Math.min(...waiting.map(row => new Date(row.available_at).getTime()))
        await this.release(client, job, Math.max(0, next - Date.now()))
      } else {
        await client.query("UPDATE interview_role_review_jobs SET status=$4,claim=NULL,updated_at=now() WHERE session_id=$1::uuid AND claim=$2::uuid AND generation=$3",
          [job.sessionId, job.claim, job.generation, rows.some(row => row.status === 'failed') ? 'failed' : 'completed'])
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
      `SELECT j.status,j.total_count,j.confirmed_count,
        coalesce(sum((SELECT count(*) FROM jsonb_array_elements(b.results) r WHERE r->'roleReview' IS NOT NULL AND NOT (r->'roleReview' ? 'failure'))),0) AS done,
        coalesce(sum((SELECT count(*) FROM jsonb_array_elements(b.results) r WHERE r->'roleReview' ? 'failure')) FILTER(WHERE b.status='failed'),0) AS failed,
        coalesce(sum((SELECT count(*) FROM jsonb_array_elements(b.results) r WHERE r->'roleReview' ? 'failure')) FILTER(WHERE b.status='retry_wait'),0) AS retrying,
        (SELECT count(*) FROM interview_role_review_batches u,jsonb_array_elements(u.results) r
          WHERE u.session_id=j.session_id AND u.active AND r->>'role'='unknown'
            AND r->'roleReview' IS NOT NULL AND NOT (r->'roleReview' ? 'failure')) AS uncertain
       FROM interview_role_review_jobs j LEFT JOIN interview_role_review_batches b ON b.session_id=j.session_id AND b.active
       WHERE j.session_id=$1::uuid GROUP BY j.session_id`, [sessionId])
    const row = result.rows[0]
    if (!row) return null
    const completed = Number(row.done) + Number(row.confirmed_count), failed = Number(row.failed)
    return { status: row.status, total: Number(row.total_count), completed, failed,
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
