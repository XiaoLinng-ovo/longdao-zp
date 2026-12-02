import type { Pool, PoolClient } from 'pg'
import { summaryConfiguration, type SummaryConfigurationDiagnostic } from './interview-summary-diagnostics.js'

export interface RecoveryFilters { from?: string; to?: string; failure?: 'connection'|'provider'|'validation'|'budget'|'configuration'|'other' }
export function parseRecoveryFilters(value: unknown): RecoveryFilters {
 const invalid=()=>Object.assign(new Error('补跑筛选参数无效；时间须为带时区的完整日期时间，结束时间须晚于开始时间'),{status:400,code:'INVALID_INPUT'})
 if(!value || typeof value!=='object' || Array.isArray(value)) throw invalid()
 const input=value as Record<string,unknown>
 if(Object.keys(input).some(key=>!['from','to','failure'].includes(key))) throw invalid()
 const result: RecoveryFilters={}
 for(const key of ['from','to'] as const) {
  const raw=input[key]
  if(raw===undefined || raw==='') continue
  if(typeof raw!=='string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/u.test(raw) || !Number.isFinite(Date.parse(raw))) throw invalid()
  const day=raw.slice(0,10)
  const [year,month,date]=day.split('-').map(Number)
  if(new Date(Date.UTC(year!,month!-1,date!)).toISOString().slice(0,10)!==day) throw invalid()
  result[key]=new Date(raw).toISOString()
 }
 if(result.from && result.to && result.from>=result.to) throw invalid()
 if(input.failure!==undefined && input.failure!=='') {
  if(typeof input.failure!=='string' || !['connection','provider','validation','budget','configuration','other'].includes(input.failure)) throw invalid()
  result.failure=input.failure as NonNullable<RecoveryFilters['failure']>
 }
 return result
}
const failureCategorySql = `CASE
 WHEN coalesce(s.summary_error_code,'') ~ '(NOT_CONFIGURED|CONFIGURATION|NOT_AUTHORIZED|SERVICE_UNAVAILABLE)' OR coalesce(s.summary_error,'') ~ 'HTTP (400|401|403)' THEN 'configuration'
 WHEN s.summary_error_code='MODEL_REQUEST_FAILED' OR coalesce(s.summary_error,'') ~ '(连接中断|超时|ECONNRESET|ETIMEDOUT)' THEN 'connection'
 WHEN s.summary_error_code='MODEL_HTTP_ERROR' OR coalesce(s.summary_error,'') ~ '(通道繁忙|429|502|503|504)' THEN 'provider'
 WHEN s.summary_error_code='MODEL_RESPONSE_INVALID' THEN 'validation'
 WHEN s.summary_error_code='SUMMARY_STAGE_EXHAUSTED' THEN 'budget'
 ELSE 'other' END`

interface RecoveryItem { sessionId: string; interviewId: string; revision: number; state: 'waiting'|'queued'|'ready'|'failed'|'skipped'; queuedRevision?: number; reason?: string }
const conflict=(message: string)=>Object.assign(new Error(message),{status:409,code:'RECOVERY_CONFLICT'})
export class InterviewSummaryRecovery {
 constructor(private readonly pool: Pool,
  private readonly checkConfiguration: (db: Pick<Pool,'query'>,organizationId: string)=>Promise<SummaryConfigurationDiagnostic> = summaryConfiguration) {}
 async list(organizationId: string) {
  return (await this.pool.query(`SELECT id,state,items,audit,filters,created_at,updated_at FROM public.interview_summary_recovery_batches WHERE organization_id=$1::uuid ORDER BY CASE WHEN state IN ('running','paused') THEN 0 ELSE 1 END,created_at DESC,id DESC LIMIT 10`,[organizationId])).rows
 }
 async preview(organizationId: string, actorId: string, input: unknown = {}) {
   const filters=parseRecoveryFilters(input)
   const configuration=await this.checkConfiguration(this.pool,organizationId)
  const items=(await this.pool.query(`SELECT s.id AS "sessionId",s.interview_id AS "interviewId",i.interview_no AS "interviewNo",i.title,
   s.summary_revision AS revision,s.summary_error_code AS "errorCode",s.ended_at AS "endedAt",'waiting' AS state
   FROM interview_live_sessions s JOIN interviews i ON i.id=s.interview_id AND i.organization_id=s.organization_id WHERE s.organization_id=$1::uuid AND s.summary_status='failed'
   AND s.ended_at IS NOT NULL AND s.status IN ('paused','completed')
   AND s.id=(SELECT l.id FROM interview_live_sessions l WHERE l.interview_id=s.interview_id ORDER BY l.started_at DESC,l.id DESC LIMIT 1)
   AND ($2::timestamptz IS NULL OR s.ended_at >= $2::timestamptz)
    AND ($3::timestamptz IS NULL OR s.ended_at < $3::timestamptz)
    AND ($4::text IS NULL OR (`+failureCategorySql+`)=$4::text)
    ORDER BY s.summary_queued_at,s.id LIMIT 100`,[organizationId,filters.from ?? null,filters.to ?? null,filters.failure ?? null])).rows
  for (const item of items) {
   if (await this.requiresReconciliation(this.pool, organizationId, String(item.sessionId))) {
    item.state='skipped'; item.reason='BILLING_RECONCILIATION_REQUIRED'
   }
  }
  const result=await this.pool.query(`INSERT INTO public.interview_summary_recovery_batches(organization_id,created_by,items,filters,audit)
   VALUES($1::uuid,$2::uuid,$3::jsonb,$4::jsonb,jsonb_build_array(jsonb_build_object('action','preview','actor',$2::text,'at',now(),'configuration',$5::jsonb))) RETURNING id,state,items,filters`,[organizationId,actorId,JSON.stringify(items),JSON.stringify(filters),JSON.stringify(configuration)])
  return {...result.rows[0],configuration}
 }
 async transition(organizationId: string, actorId: string, id: string, action: 'confirm'|'pause'|'resume') {
  const client=await this.pool.connect()
  try {
   await client.query('BEGIN')
   await client.query('SELECT pg_advisory_xact_lock(1397901643,hashtext($1))',[organizationId])
   const row=(await client.query('SELECT * FROM public.interview_summary_recovery_batches WHERE id=$1::uuid AND organization_id=$2::uuid FOR UPDATE',[id,organizationId])).rows[0]
   if(!row) throw Object.assign(new Error('补跑批次不存在'),{status:404,code:'NOT_FOUND'})
   const target=action==='pause'?'paused':'running'
   if(row.state===target || row.state==='completed') {await client.query('COMMIT');return row}
   if(action==='confirm' && row.state!=='preview' || action==='pause' && row.state!=='running' || action==='resume' && row.state!=='paused') throw conflict('批次状态已变化，请刷新')
   if(target==='running') {
    const configuration=await this.checkConfiguration(client,organizationId)
    if(!configuration.available) throw Object.assign(new Error(configuration.message),{status:409,code:configuration.code})
   }
   if(target==='running' && (await client.query("SELECT 1 FROM public.interview_summary_recovery_batches WHERE organization_id=$1::uuid AND id<>$2::uuid AND state IN ('running','paused')",[organizationId,id])).rowCount) throw conflict('已有补跑批次，请先完成当前批次')
   const result=await client.query(`UPDATE public.interview_summary_recovery_batches SET state=$3,
    audit=audit||jsonb_build_array(jsonb_build_object('action',$4::text,'actor',$5::text,'at',now())),updated_at=now()
    WHERE id=$1::uuid AND organization_id=$2::uuid RETURNING id,state,items,audit`,[id,organizationId,target,action,actorId])
   await client.query('COMMIT');return result.rows[0]
  } catch(error){await client.query('ROLLBACK');throw error} finally{client.release()}
 }
 async processPending(): Promise<boolean> {
  const client=await this.pool.connect()
  try {
   await client.query('BEGIN')
   // Only batches visible through the current tenant's session table are eligible.
   const batch=(await client.query(`SELECT b.* FROM public.interview_summary_recovery_batches b
    WHERE (b.state='running' OR b.state='paused' AND EXISTS(SELECT 1 FROM jsonb_array_elements(b.items) item WHERE item->>'state'='queued'))
    AND EXISTS(SELECT 1 FROM interview_live_sessions s WHERE s.organization_id=b.organization_id)
    ORDER BY b.updated_at,b.id FOR UPDATE OF b SKIP LOCKED LIMIT 1`)).rows[0]
   if(!batch){await client.query('COMMIT');return false}
   const items=batch.items as RecoveryItem[]
   const before=JSON.stringify(items)
   for(const item of items.filter(i=>i.state==='queued')) {
    const row=(await client.query('SELECT summary_revision,summary_status FROM interview_live_sessions WHERE id=$1::uuid AND organization_id=$2::uuid',[item.sessionId,batch.organization_id])).rows[0]
    if(!row || Number(row.summary_revision)!==item.queuedRevision) item.state='skipped'
    else if(row.summary_status==='ready' || row.summary_status==='failed') item.state=row.summary_status
   }
   const busy=items.some(i=>i.state==='queued') || Boolean((await client.query("SELECT 1 FROM interview_live_sessions WHERE organization_id=$1::uuid AND summary_status IN ('pending','generating') LIMIT 1",[batch.organization_id])).rowCount)
   if(batch.state==='running' && !busy) {
    const next=items.find(i=>i.state==='waiting')
    if(next) {
     const configuration=await this.checkConfiguration(client,batch.organization_id)
     if(configuration.available) await this.enqueue(client,batch.organization_id,batch.created_by,next)
     else {
      batch.state='paused'
      await client.query(`UPDATE public.interview_summary_recovery_batches SET state='paused',
       audit=audit||jsonb_build_array(jsonb_build_object('action','configuration_paused','at',now(),'configuration',$2::jsonb)) WHERE id=$1::uuid`,[batch.id,JSON.stringify(configuration)])
     }
    }
   }
   const state=items.every(i=>!['waiting','queued'].includes(i.state))?'completed':batch.state
   const changed=before!==JSON.stringify(items) || state!==batch.state
   await client.query(`UPDATE public.interview_summary_recovery_batches SET items=$2::jsonb,state=$3,updated_at=now(),
    audit=audit || CASE WHEN $4::boolean THEN jsonb_build_array(jsonb_build_object('action','progress','at',now(),'state',$3::text,'items',$2::jsonb)) ELSE '[]'::jsonb END
    WHERE id=$1::uuid`,[batch.id,JSON.stringify(items),state,changed])
   await client.query('COMMIT');return true
  } catch(error){await client.query('ROLLBACK');throw error} finally{client.release()}
 }
 private async requiresReconciliation(db: Pick<Pool, 'query'> | PoolClient, organizationId: string, sessionId: string): Promise<boolean> {
  const result=await db.query(`SELECT 1 FROM (SELECT DISTINCT ON (operation,request_key) state FROM public.billing_tasks
   WHERE organization_id=$1::uuid AND ((operation='interview_summary' AND request_key LIKE 'summary:'||$2::text||':%')
    OR (operation='transcript_processing' AND request_key LIKE 'post:'||$2::text||':%'))
   ORDER BY operation,request_key,attempt DESC) latest WHERE state IN ('reserved','uncertain') LIMIT 1`,[organizationId,sessionId])
  return Boolean(result.rowCount)
 }
 private async enqueue(client: PoolClient, organizationId: string, actorId: string, item: RecoveryItem) {
  const row=(await client.query(`SELECT s.* FROM interview_live_sessions s WHERE s.id=$1::uuid AND s.organization_id=$2::uuid FOR UPDATE`,[item.sessionId,organizationId])).rows[0]
  const latest=(await client.query('SELECT id FROM interview_live_sessions WHERE interview_id=$1::uuid ORDER BY started_at DESC,id DESC LIMIT 1',[item.interviewId])).rows[0]
  if(!row || latest?.id!==item.sessionId || Number(row.summary_revision)!==item.revision || row.summary_status!=='failed' || !row.ended_at || !['paused','completed'].includes(row.status)) {item.state='skipped';return}
  if (await this.requiresReconciliation(client,organizationId,item.sessionId)) {
   item.state='skipped';item.reason='BILLING_RECONCILIATION_REQUIRED';return
  }
  for(const table of ['interview_audio_transcription_jobs','interview_transcript_postprocess_jobs']) {
   await client.query("UPDATE "+table+" SET status='pending',attempts=0,claim=NULL,error=NULL,available_at=now(),updated_at=now() WHERE session_id=$1::uuid AND status='failed'",[item.sessionId])
  }
  await client.query(`UPDATE interview_live_sessions SET summary_status='pending',summary_error=NULL,
   summary_revision=summary_revision+1,summary_priority=10,summary_requested_by=$2::uuid,updated_at=now() WHERE id=$1::uuid`,[item.sessionId,actorId])
  item.state='queued';item.queuedRevision=item.revision+1
 }
}
