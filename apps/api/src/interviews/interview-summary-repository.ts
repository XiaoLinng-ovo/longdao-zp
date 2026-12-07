import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { InterviewSummaryReport } from './interview-summary.js'

export interface InterviewSummaryView {
  sessionId: string; status: 'none' | 'pending' | 'generating' | 'ready' | 'failed'
  report: InterviewSummaryReport | null; error: string | null; revision: number; stale?: boolean
  errorCode?: string | null
  phase?: 'transcribing' | 'role_review' | 'queued' | 'retry_wait' | 'scoring' | 'failed' | 'ready' | 'idle'
}
export interface SummaryJob { sessionId: string; applicationId: string; revision: number; claim: string; previousReport: InterviewSummaryReport | null; attempts?: number }
const view = (row: Record<string, unknown>): InterviewSummaryView => ({ sessionId: String(row.id),
  status: row.summary_status as InterviewSummaryView['status'], report: row.summary_report as InterviewSummaryReport | null,
  errorCode: typeof row.summary_error_code === 'string' ? row.summary_error_code : null,
  error: typeof row.summary_error === 'string' ? row.summary_error : null, revision: Number(row.summary_revision), stale: row.summary_stale === true })

export class InterviewSummaryRepository {
  constructor(private readonly pool: Pool) {}
  async latest(interviewId: string): Promise<InterviewSummaryView | null> {
    const result = await this.pool.query('SELECT id, summary_status, summary_report, summary_error, summary_error_code, summary_revision, summary_stale FROM interview_live_sessions WHERE interview_id=$1::uuid ORDER BY started_at DESC, id DESC LIMIT 1', [interviewId])
    const row = result.rows[0]
    if (!row) return null
    const progress = await this.pool.query(
      "SELECT EXISTS(SELECT 1 FROM interview_audio_transcription_jobs WHERE session_id=$1::uuid AND status<>'completed') AS audio_pending, (SELECT status FROM interview_transcript_postprocess_jobs WHERE session_id=$1::uuid) AS postprocess_status, (SELECT status FROM interview_role_review_jobs WHERE session_id=$1::uuid) AS role_review_status, (SELECT error FROM interview_audio_transcription_jobs WHERE session_id=$1::uuid AND status='failed' LIMIT 1) AS audio_error, (SELECT error FROM interview_transcript_postprocess_jobs WHERE session_id=$1::uuid AND status='failed') AS postprocess_error", [row.id])
    const state = progress.rows[0] ?? {}
    const current = view(row)
    if (state.audio_error || state.postprocess_error) return { ...current, status: 'failed' as const, phase: 'failed' as const, error: String(state.audio_error || state.postprocess_error) }
    if (['pending', 'processing'].includes(state.role_review_status)) return { ...current, phase: 'role_review' }
    return { ...current, phase: state.audio_pending ? 'transcribing' as const : state.postprocess_status && state.postprocess_status !== 'completed' ? 'role_review' as const : current.status === 'pending' ? (current.errorCode === 'SUMMARY_RETRY_WAIT' ? 'retry_wait' as const : 'queued' as const) : current.status === 'generating' ? 'scoring' as const : current.status === 'ready' ? 'ready' as const : current.status === 'failed' ? 'failed' as const : 'idle' as const }
  }
  async history(interviewId: string) {
    const result = await this.pool.query('SELECT v.id,v.revision,v.transcript_version_id,v.report,v.created_at FROM interview_summary_versions v JOIN interview_live_sessions s ON s.id=v.session_id WHERE s.interview_id=$1::uuid ORDER BY v.created_at DESC,v.id DESC LIMIT 30', [interviewId])
    return result.rows.map(row => ({ id: String(row.id), revision: Number(row.revision), transcriptVersionId: row.transcript_version_id, report: row.report as InterviewSummaryReport, createdAt: String(row.created_at) }))
  }
  async request(interviewId: string, actorId: string): Promise<InterviewSummaryView> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const row = (await client.query("SELECT * FROM interview_live_sessions WHERE interview_id=$1::uuid ORDER BY started_at DESC,id DESC LIMIT 1 FOR UPDATE", [interviewId])).rows[0]
      if (!row || !row.ended_at || !['paused','completed'].includes(String(row.status))) throw Object.assign(new Error('请先结束并保存本场面试，再生成总结。'), { status: 409, code: 'INTERVIEW_NOT_ENDED' })
      for (const table of ['interview_audio_transcription_jobs', 'interview_transcript_postprocess_jobs']) {
        await client.query("UPDATE " + table + " SET status='pending',attempts=0,claim=NULL,error=NULL,available_at=now(),updated_at=now() WHERE session_id=$1::uuid AND status='failed'", [row.id])
      }
      const result = await client.query("UPDATE interview_live_sessions SET summary_status=CASE WHEN summary_status IN ('pending','generating') THEN summary_status ELSE 'pending' END,summary_error=NULL,summary_requested_by=$2::uuid,summary_priority=0,summary_revision=summary_revision+CASE WHEN summary_status IN ('pending','generating') THEN 0 ELSE 1 END,updated_at=CASE WHEN summary_status IN ('pending','generating') THEN updated_at ELSE now() END WHERE id=$1::uuid RETURNING *", [row.id,actorId])
      await client.query('COMMIT')
      return view(result.rows[0]!)
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
  async claim(): Promise<SummaryJob | null> {
    // Recover old stopped sessions without requiring a browser to press End again.
    await this.pool.query("UPDATE interview_live_sessions s SET status='completed',updated_at=now() WHERE status='paused' AND ended_at IS NOT NULL AND corrected_transcript_version_id IS NOT NULL AND EXISTS(SELECT 1 FROM interview_transcript_postprocess_jobs p WHERE p.session_id=s.id AND p.status='completed') AND NOT EXISTS(SELECT 1 FROM interview_audio_transcription_jobs a WHERE a.session_id=s.id AND a.status<>'completed')")
    await this.pool.query("UPDATE interview_live_sessions s SET summary_status='failed',summary_claim=NULL,summary_error='录音转写或角色整理失败，已停止自动重试，请重新评分以重试处理。',updated_at=now() WHERE summary_status IN ('pending','generating') AND (EXISTS(SELECT 1 FROM interview_audio_transcription_jobs a WHERE a.session_id=s.id AND a.status='failed') OR EXISTS(SELECT 1 FROM interview_transcript_postprocess_jobs p WHERE p.session_id=s.id AND p.status='failed'))")
    const claim = randomUUID()
    await this.pool.query("UPDATE interview_live_sessions SET summary_status='failed',summary_claim=NULL,summary_heartbeat_at=NULL,summary_error_code='SUMMARY_RECOVERY_EXHAUSTED',summary_error='评分恢复次数已用完，完整转写已保留，可重新评分。' WHERE summary_status='generating' AND summary_attempts>=3 AND coalesce(summary_heartbeat_at,updated_at)<now()-interval '2 minutes'")
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      // Use a new statement snapshot after acquiring the scheduler gate.
      const gate = await client.query("SELECT pg_try_advisory_xact_lock(1397901642,hashtext(current_schema() || ':interview-summary')) AS acquired")
      if (!gate.rows[0]?.acquired) { await client.query('COMMIT'); return null }
      const result = await client.query(`UPDATE interview_live_sessions SET summary_status='generating',summary_claim=$1::uuid,
      summary_attempts=summary_attempts+1,summary_heartbeat_at=now(),summary_error=NULL,summary_error_code=NULL,updated_at=now()
      WHERE id=(SELECT s.id FROM interview_live_sessions s WHERE s.status='completed'
        AND s.summary_attempts<3
        AND NOT EXISTS (SELECT 1 FROM interview_audio_transcription_jobs j WHERE j.session_id=s.id AND j.status<>'completed')
        AND NOT EXISTS (SELECT 1 FROM interview_transcript_postprocess_jobs p WHERE p.session_id=s.id AND p.status<>'completed')
        AND NOT EXISTS (SELECT 1 FROM interview_role_review_jobs r WHERE r.session_id=s.id AND r.status IN ('pending','processing'))
        AND (s.summary_status='pending' AND s.summary_available_at<=now()
          OR s.summary_status='generating' AND coalesce(s.summary_heartbeat_at,s.updated_at)<now()-interval '2 minutes')
        AND NOT EXISTS (SELECT 1 FROM interview_live_sessions running WHERE running.summary_status='generating'
          AND running.organization_id IS NOT DISTINCT FROM s.organization_id
          AND coalesce(running.summary_heartbeat_at,running.updated_at)>=now()-interval '2 minutes')
        AND NOT EXISTS (SELECT 1 FROM interview_live_sessions earlier WHERE earlier.summary_status='pending'
          AND earlier.summary_attempts<3 AND earlier.status='completed'
          AND earlier.summary_available_at<=now()
          AND NOT EXISTS (SELECT 1 FROM interview_audio_transcription_jobs a WHERE a.session_id=earlier.id AND a.status<>'completed')
          AND NOT EXISTS (SELECT 1 FROM interview_transcript_postprocess_jobs p WHERE p.session_id=earlier.id AND p.status<>'completed')
          AND NOT EXISTS (SELECT 1 FROM interview_role_review_jobs r WHERE r.session_id=earlier.id AND r.status IN ('pending','processing'))
          AND earlier.organization_id IS NOT DISTINCT FROM s.organization_id
          AND (earlier.summary_priority,earlier.summary_queued_at,earlier.id)<(s.summary_priority,s.summary_queued_at,s.id))
        ORDER BY s.summary_priority,s.summary_queued_at,s.id FOR UPDATE OF s SKIP LOCKED LIMIT 1)
      RETURNING id,summary_revision,summary_report,summary_attempts,
        (SELECT application_id FROM interviews WHERE id=interview_id) AS application_id`, [claim])
    await client.query('COMMIT')
    const row = result.rows[0]
    return row ? { sessionId: String(row.id), applicationId: String(row.application_id), revision: Number(row.summary_revision), claim,
      attempts: Number(row.summary_attempts), previousReport: row.summary_report as InterviewSummaryReport | null } : null
    } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error }
    finally { client.release() }
  }
  async heartbeat(job: SummaryJob): Promise<boolean> {
    const result = await this.pool.query(`UPDATE interview_live_sessions SET summary_heartbeat_at=now()
      WHERE id=$1::uuid AND summary_revision=$2 AND summary_claim=$3::uuid AND summary_status='generating'`,
    [job.sessionId,job.revision,job.claim])
    return result.rowCount === 1
  }
  async defer(job: SummaryJob): Promise<void> {
    await this.pool.query(`UPDATE interview_live_sessions SET summary_status='pending',summary_claim=NULL,
      summary_attempts=greatest(0,summary_attempts-1),summary_heartbeat_at=NULL,summary_error_code='AI_CHANNEL_BUSY',
      summary_error='后台通道繁忙，正在排队等待自动继续',summary_available_at=now()+interval '5 seconds',updated_at=now()
      WHERE id=$1::uuid AND summary_revision=$2 AND summary_claim=$3::uuid`, [job.sessionId,job.revision,job.claim])
  }
  async retry(job: SummaryJob): Promise<boolean> {
    const result = await this.pool.query(`UPDATE interview_live_sessions SET summary_status='pending',summary_claim=NULL,
      summary_heartbeat_at=NULL,summary_error_code='SUMMARY_RETRY_WAIT',summary_error=NULL,
      summary_available_at=now()+CASE WHEN summary_attempts<=1 THEN interval '30 seconds' ELSE interval '2 minutes' END,updated_at=now()
      WHERE id=$1::uuid AND summary_revision=$2 AND summary_claim=$3::uuid AND summary_attempts<3`,
    [job.sessionId,job.revision,job.claim])
    return result.rowCount === 1
  }
  async readCheckpoint(job: SummaryJob, key: string): Promise<unknown | undefined> {
    const result = await this.pool.query(`SELECT summary_checkpoints->$4 AS checkpoint FROM interview_live_sessions
      WHERE id=$1::uuid AND summary_revision=$2 AND summary_claim=$3::uuid`, [job.sessionId,job.revision,job.claim,key])
    return result.rows[0]?.checkpoint ?? undefined
  }
  async writeCheckpoint(job: SummaryJob, key: string, value: unknown): Promise<void> {
    const result = await this.pool.query(`UPDATE interview_live_sessions SET summary_checkpoints=jsonb_set(summary_checkpoints,ARRAY[$4::text],$5::jsonb)
      WHERE id=$1::uuid AND summary_revision=$2 AND summary_claim=$3::uuid AND summary_status='generating'`,
    [job.sessionId,job.revision,job.claim,key,JSON.stringify(value)])
    if (result.rowCount !== 1) throw Object.assign(new Error('评分任务版本已变化，已停止旧任务'), { code: 'SUMMARY_LEASE_LOST' })
  }
  async save(job: SummaryJob, report: InterviewSummaryReport, error: string | null, errorCode?: string): Promise<boolean> {
    const result = await this.pool.query(`UPDATE interview_live_sessions SET
      summary_status=$4,
      summary_report=$5::jsonb,
      summary_error=$6,summary_error_code=CASE WHEN $6::text IS NULL THEN NULL ELSE coalesce($7::text,'SUMMARY_FAILED') END,summary_heartbeat_at=NULL, summary_claim=NULL,summary_stale=CASE WHEN $6::text IS NULL THEN false ELSE summary_stale END, updated_at=now()
      WHERE id=$1::uuid AND summary_revision=$2 AND summary_claim=$3::uuid`,
    [job.sessionId, job.revision, job.claim, error ? 'failed' : 'ready', JSON.stringify(report), error?.slice(0, 600) ?? null, errorCode && /^[A-Z][A-Z0-9_]{1,79}$/u.test(errorCode) ? errorCode : null])
    return result.rowCount === 1
  }
}
