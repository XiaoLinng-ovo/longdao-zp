import { randomUUID } from 'node:crypto'
import { summaryOptimizationFlags, summaryOptimizationOrganizations } from './interview-summary-flags.js'
import { summaryStages } from './interview-summary-stages.js'
import type { Pool } from 'pg'
import { createBillingFetch, EnterpriseAiStore, meterAiOperation, isExecutionBusy } from '@smartrecruit-pro/enterprise-ai'
import { createHash } from 'node:crypto'
import { createUnscoredSummary, createInterviewSummaryGenerator, SummaryRequestError } from './interview-summary.js'
import { LiveInterviewSessionRepository } from './live-session-repository.js'
import { QuestionSheetRepository } from './question-sheet-repository.js'
import { createQuestionSheetAiResolver } from './question-sheet-runtime.js'
import { loadQuestionSheetGeneratorConfig } from './question-sheet-generator.js'

export function classificationCache(pool: Pool, sessionId: string, claim?: string) {
 return {
  async read(key: string): Promise<unknown | undefined> {
   const result = await pool.query("SELECT summary_preanalysis->$2->'value' AS value FROM interview_live_sessions WHERE id=$1::uuid", [sessionId,key])
   return result.rows[0]?.value ?? undefined
  },
  async write(key: string, value: unknown) {
   const result = await pool.query(
    `UPDATE interview_live_sessions SET summary_preanalysis=(SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb)
      FROM (SELECT key,value FROM jsonb_each(summary_preanalysis || jsonb_build_object($2::text,jsonb_build_object('value',$3::jsonb,'at',clock_timestamp())))
      ORDER BY value->>'at' DESC LIMIT 128) entries)
     WHERE id=$1::uuid AND ($4::uuid IS NULL OR (summary_preanalysis_claim=$4::uuid AND status='active' AND ended_at IS NULL))`,
    [sessionId,key,JSON.stringify(value),claim ?? null])
   if (result.rowCount !== 1) throw Object.assign(new Error('Preanalysis ownership lost'), {code:'SUMMARY_LEASE_LOST'})
  },
 }
}

export class InterviewSummaryPreanalysisService {
 constructor(private readonly pool: Pool, private readonly fetchImpl: typeof fetch = fetch) {}
 async processPending(): Promise<boolean> {
  const settingRows = await this.pool.query<{key:string;value:unknown}>("SELECT key,value FROM public.system_settings WHERE key IN ('runtime.interview_summary_optimization_organizations','runtime.interview_summary_provisional_evidence')")
  const settingValues = new Map(settingRows.rows.map(item=>[item.key,item.value]))
  const organizations = typeof settingValues.get('runtime.interview_summary_optimization_organizations') === 'string' ? settingValues.get('runtime.interview_summary_optimization_organizations') as string : ''
  const orgs=summaryOptimizationOrganizations(organizations)
  if(!orgs.length) return false
  const claim=randomUUID()
  const found=await this.pool.query(`UPDATE interview_live_sessions SET summary_preanalysis_claim=$1::uuid,
   summary_preanalysis_available_at=now()+interval '2 minutes'
   WHERE id=(SELECT s.id FROM interview_live_sessions s WHERE s.status='active' AND s.ended_at IS NULL
    AND s.summary_preanalysis_available_at<=now()
    AND ($2::boolean OR s.organization_id::text=ANY($3::text[]))
    AND (SELECT count(*) FROM interview_live_segments t WHERE t.session_id=s.id)>=13
    AND NOT EXISTS(SELECT 1 FROM interview_live_sessions q WHERE q.summary_status IN ('pending','generating')
     AND q.organization_id IS NOT DISTINCT FROM s.organization_id)
    ORDER BY s.summary_preanalysis_available_at,s.id FOR UPDATE SKIP LOCKED LIMIT 1)
   RETURNING id,organization_id,(SELECT application_id FROM interviews WHERE id=interview_id) AS application_id`,[claim,orgs.includes('*'),orgs.filter(id=>id!=='*')])
  const row=found.rows[0]
  if (!row) return false
  let delay=30
  try {
   const snapshot=await new LiveInterviewSessionRepository(this.pool).get(String(row.id))
   const base=createUnscoredSummary(snapshot.segments)
   if(base.transcript.length<13) return true
   const context=await new QuestionSheetRepository(this.pool).getApplicationJobContext(String(row.application_id))
   if(!context) return true
   const env=await createQuestionSheetAiResolver(this.pool,new EnterpriseAiStore(this.pool))(String(row.application_id))
   const config=loadQuestionSheetGeneratorConfig(env)
   const cache=classificationCache(this.pool,String(row.id),claim)
   const billingFetch=createBillingFetch(env,this.fetchImpl)
   let dispatched=false
   const guardedFetch: typeof fetch=async (url,init)=> {
    const eligible=await this.pool.query(`SELECT 1 FROM interview_live_sessions s WHERE s.id=$1::uuid
     AND s.summary_preanalysis_claim=$2::uuid AND s.status='active' AND s.ended_at IS NULL
     AND NOT EXISTS(SELECT 1 FROM interview_live_sessions q WHERE q.summary_status IN ('pending','generating')
      AND q.organization_id IS NOT DISTINCT FROM s.organization_id)`,[row.id,claim])
    if(!eligible.rowCount) throw Object.assign(new Error('Final scoring takes priority'),{code:'SUMMARY_LEASE_LOST'})
    dispatched=true
    // Bill each exact classification request, not the growing whole interview.
    const fingerprint=createHash('sha256').update(JSON.stringify([config.baseUrl,config.model,String(init?.body)])).digest('hex')
    const payload=await meterAiOperation(env,'interview_summary','preanalysis:'+row.id+':'+fingerprint,
     {model:config.model,baseUrl:config.baseUrl,fingerprint}, async()=> {
      const response=await billingFetch(url,init)
      if(!response.ok) throw new SummaryRequestError('MODEL_HTTP_ERROR','预分析模型服务暂不可用',[408,429,500,502,503,504].includes(response.status),{httpStatus:response.status})
      return response.json()
     },1,'background',{retryUncertainAnalysis:true})
    return new Response(JSON.stringify(payload),{status:200,headers:{'Content-Type':'application/json'}})
   }
   await createInterviewSummaryGenerator({...config,timeoutMs:45000},guardedFetch,undefined,undefined,{
    signal:AbortSignal.timeout(90000),maxRequestAttempts:1,classificationBatchSize:12,
    classificationOnly:true,classificationCache:cache,
    provisionalEvidence:summaryOptimizationFlags(String(row.organization_id), {organizations, provisionalEvidence:settingValues.get('runtime.interview_summary_provisional_evidence') === true}).provisionalEvidence,
    stages:summaryStages(this.pool,String(row.id),claim),
   }).generate(base,context)
   if(!dispatched) delay=60
  } catch(error) {
   delay=isExecutionBusy(error)?30:120
   const code=(error as {code?: unknown})?.code
   if (!isExecutionBusy(error) && code !== 'SUMMARY_LEASE_LOST') console.warn('[interview-summary-preanalysis]', typeof code === 'string' ? code : 'MODEL_REQUEST_FAILED')
   // Provisional work must never mark final scoring failed or publish a score.
  } finally {
   await this.pool.query(`UPDATE interview_live_sessions SET summary_preanalysis_claim=NULL,
    summary_preanalysis_available_at=now()+($3::int*interval '1 second') WHERE id=$1::uuid AND summary_preanalysis_claim=$2::uuid`,[row.id,claim,delay])
  }
  return true
 }
}
