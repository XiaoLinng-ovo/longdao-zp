import type { Pool } from 'pg'
import { EnterpriseAiStore } from '@smartrecruit-pro/enterprise-ai'
import { loadQuestionSheetGeneratorConfig } from './question-sheet-generator.js'

export async function summaryDiagnostics(db: Pick<Pool,'query'>, organizationId: string) {
 const configuration=await summaryConfiguration(db,organizationId)
 const recent=`SELECT summary_status,summary_stage_state,summary_preanalysis_state,summary_started_at,summary_finished_at,summary_queued_at,ended_at
  FROM interview_live_sessions WHERE organization_id=$1::uuid AND ended_at>=now()-interval '30 days'
  ORDER BY ended_at DESC,id DESC LIMIT 1000`
 const sessions=(await db.query(`WITH recent AS (`+recent+`) SELECT summary_status AS status,count(*)::int AS count FROM recent GROUP BY summary_status`,[organizationId])).rows
 const stages=(await db.query(`WITH recent AS (`+recent+`), entries AS (
  SELECT 'final' AS source,value FROM recent CROSS JOIN LATERAL jsonb_each(summary_stage_state)
  UNION ALL SELECT 'preanalysis',value FROM recent CROSS JOIN LATERAL jsonb_each(summary_preanalysis_state))
  SELECT source,value->>'phase' AS phase,count(*)::int AS stages,
   sum(coalesce((value->>'attempts')::int,0))::int AS attempts,
   sum(coalesce((value->>'failures')::int,0))::int AS failures,
   sum(coalesce((value->>'cacheHits')::int,0))::int AS "cacheHits",
   sum(coalesce((value->>'totalDurationMs')::bigint,0))::float8 AS "totalDurationMs",
   percentile_cont(.5) WITHIN GROUP(ORDER BY (value->>'durationMs')::float8) AS "lastAttemptP50Ms",
   percentile_cont(.95) WITHIN GROUP(ORDER BY (value->>'durationMs')::float8) AS "lastAttemptP95Ms"
  FROM entries GROUP BY source,value->>'phase' ORDER BY source,phase`,[organizationId])).rows
 const pipeline=(await db.query(`WITH recent AS (`+recent+`)
  SELECT count(*) FILTER(WHERE summary_finished_at IS NOT NULL)::int AS "timedSamples",
   percentile_cont(.5) WITHIN GROUP(ORDER BY extract(epoch FROM(summary_started_at-summary_queued_at))*1000) FILTER(WHERE summary_started_at>=summary_queued_at) AS "queueP50Ms",
   percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch FROM(summary_started_at-summary_queued_at))*1000) FILTER(WHERE summary_started_at>=summary_queued_at) AS "queueP95Ms",
   percentile_cont(.5) WITHIN GROUP(ORDER BY extract(epoch FROM(summary_finished_at-ended_at))*1000) FILTER(WHERE summary_status='ready' AND summary_finished_at>=ended_at) AS "endToReadyP50Ms",
   percentile_cont(.95) WITHIN GROUP(ORDER BY extract(epoch FROM(summary_finished_at-ended_at))*1000) FILTER(WHERE summary_status='ready' AND summary_finished_at>=ended_at) AS "endToReadyP95Ms"
  FROM recent`,[organizationId])).rows[0]
 const errors=(await db.query(`WITH recent AS (`+recent+`), entries AS (
  SELECT value FROM recent CROSS JOIN LATERAL jsonb_each(summary_stage_state)
  UNION ALL SELECT value FROM recent CROSS JOIN LATERAL jsonb_each(summary_preanalysis_state))
  SELECT value->>'errorCode' AS code,value->>'httpStatus' AS "httpStatus",count(*)::int AS stages,
   sum(coalesce((value->>'failures')::int,0))::int AS failures FROM entries
  WHERE value->>'errorCode' IS NOT NULL GROUP BY value->>'errorCode',value->>'httpStatus'`,[organizationId])).rows
 return {configuration,windowDays:30,sessionLimit:1000,sessions,stages,pipeline,errors}
}

export interface SummaryConfigurationDiagnostic { available: boolean; code: string; message: string; checkedAt: string; remoteVerified: false }
export async function summaryConfiguration(db: Pick<Pool,'query'>, organizationId: string): Promise<SummaryConfigurationDiagnostic> {
 const checkedAt=new Date().toISOString()
 try {
  const row=(await db.query('SELECT organization_service_available($1::uuid) AS available',[organizationId])).rows[0]
  if(!row?.available) return {available:false,code:'WORKSPACE_SERVICE_UNAVAILABLE',message:'企业服务当前不可用',checkedAt,remoteVerified:false}
  const env=await new EnterpriseAiStore({query:(sql,values)=>db.query(sql,values),async connect(){throw new Error('Read-only configuration diagnostic')}}).runtimeEnv(organizationId)
  const config=loadQuestionSheetGeneratorConfig(env)
  if(!['https:','http:'].includes(new URL(config.baseUrl).protocol)) throw new Error('Invalid endpoint protocol')
  return {available:true,code:'CONFIGURED',message:'本地配置检查通过，尚未验证模型连通性和余额',checkedAt,remoteVerified:false}
 } catch(error) {
  const code=(error as {code?: string})?.code
  const safe=code && /^(?:AI_|ENTERPRISE_AI_|PLATFORM_AI_|WORKSPACE_|BILLING_)[A-Z0-9_]+$/u.test(code) ? code : 'AI_CONFIGURATION_UNAVAILABLE'
  return {available:false,code:safe,message:'模型配置不可用，请检查模型授权、密钥和服务配置',checkedAt,remoteVerified:false}
 }
}
