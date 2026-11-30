import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { SummaryExecutionOptions } from './interview-summary.js'

export type SummaryStages = NonNullable<SummaryExecutionOptions['stages']>
export function summaryStages(pool: Pool, sessionId: string, claim: string, revision?: number): SummaryStages {
 const column = revision === undefined ? 'summary_preanalysis_state' : 'summary_stage_state'
 const owned = revision === undefined
  ? "summary_preanalysis_claim=$2::uuid AND $3::int IS NULL AND status='active' AND ended_at IS NULL"
  : "summary_claim=$2::uuid AND summary_revision=$3::int AND summary_status='generating'"
 const params = [sessionId, claim, revision ?? null]
 const eligible = revision === undefined ? " AND coalesce("+column+"->$4->>'status','')<>'ready'" : ''
 const lost = () => Object.assign(new Error('评分阶段所有权已变化'), {code:'SUMMARY_LEASE_LOST'})
 return {
  async begin(key, phase, inputChars) {
   const token = randomUUID()
   const result = await pool.query(
    `UPDATE interview_live_sessions SET ` + column + `=jsonb_set(` + column + `,ARRAY[$4::text],
     coalesce(` + column + `->$4,'{}'::jsonb) || jsonb_build_object('phase',$5::text,'attempts',
      coalesce((` + column + `->$4->>'attempts')::int,0)+1,'token',$6::text,'status','running',
      'inputChars',$7::int,'startedAt',clock_timestamp(),'updatedAt',clock_timestamp()))
     WHERE id=$1::uuid AND ` + owned + eligible + ` AND coalesce((` + column + `->$4->>'attempts')::int,0)<3
     AND (` + column + ` ? $4 OR (SELECT count(*) FROM jsonb_object_keys(` + column + `))<256)
     RETURNING id`, [...params,key,phase,token,inputChars])
   if (result.rowCount !== 1) {
    const owner=await pool.query('SELECT '+column+"->$4::text->>'status' AS status FROM interview_live_sessions WHERE id=$1::uuid AND "+owned,[...params,key])
    if(!owner.rowCount) throw lost()
    if(revision===undefined && owner.rows[0]?.status==='ready') throw Object.assign(new Error('稳定阶段已完成，缓存淘汰后不重复预分析'),{code:'SUMMARY_PREANALYSIS_COMPLETED',retryable:false})
    throw Object.assign(new Error('评分阶段重试预算已耗尽或阶段数量超限，已保留转写及完成阶段。'), {code:'SUMMARY_STAGE_EXHAUSTED',retryable:false})
   }
   return token
  },
  async finish(key, token, result) {
   await pool.query(`UPDATE interview_live_sessions SET ` + column + `=jsonb_set(` + column + `,ARRAY[$4::text],
    (` + column + `->$4) || $6::jsonb || jsonb_build_object('updatedAt',clock_timestamp(),
     'attempts',greatest(0,(` + column + `->$4->>'attempts')::int-CASE WHEN $7::boolean THEN 1 ELSE 0 END),
     'failures',coalesce((` + column + `->$4->>'failures')::int,0)+CASE WHEN $8::boolean THEN 1 ELSE 0 END,
     'totalDurationMs',coalesce((` + column + `->$4->>'totalDurationMs')::bigint,0)+$9::bigint))
    WHERE id=$1::uuid AND ` + owned + ` AND ` + column + `->$4->>'token'=$5 AND ` + column + `->$4->>'status'='running'`,
    [...params,key,token,JSON.stringify(result),result.status==='busy',result.status==='failed',Math.max(0,Math.round(result.durationMs))])
  },
  async cacheHit(key, phase, source) {
   await pool.query(`UPDATE interview_live_sessions SET ` + column + `=jsonb_set(` + column + `,ARRAY[$4::text],
    coalesce(` + column + `->$4,'{}'::jsonb) || jsonb_build_object('phase',$5::text,'cacheSource',$6::text,
     'cacheHits',coalesce((` + column + `->$4->>'cacheHits')::int,0)+1,'updatedAt',clock_timestamp()))
    WHERE id=$1::uuid AND ` + owned + ` AND (` + column + ` ? $4 OR (SELECT count(*) FROM jsonb_object_keys(` + column + `))<256)`,
    [...params,key,phase,source])
  },
 }
}
