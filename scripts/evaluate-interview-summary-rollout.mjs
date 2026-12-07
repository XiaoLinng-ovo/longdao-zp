import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const percentile=(values,p)=>{
 if(!values.length)return null
 const sorted=[...values].sort((a,b)=>a-b),index=(sorted.length-1)*p,lower=Math.floor(index)
 return sorted[lower]+(sorted[Math.ceil(index)]-sorted[lower])*(index-lower)
}
export function evaluateSummaryRollout(input) {
 assert.ok(input && input.realInterviews===true,'Only explicitly identified real interviews qualify; synthetic benchmarks do not')
 assert.ok(typeof input.deployedRevision==='string' && input.deployedRevision.trim(),'Record the deployed revision')
 assert.ok(['staging','production'].includes(input.environment),'Record the validated environment')
 assert.ok(Array.isArray(input.samples) && input.samples.length<=10000,'Supply at most 10000 anonymized sample records')
 const seen=new Set()
 for(const row of input.samples) {
  assert.ok(typeof row.id==='string' && /^[A-Za-z0-9_-]{1,100}$/.test(row.id),'Use pseudonymous sample IDs, not candidate data')
  assert.ok(!seen.has(row.id),'Sample IDs must be unique');seen.add(row.id)
  assert.ok(['baseline','optimized'].includes(row.mode),'Unknown mode')
  assert.ok(typeof row.durationMinutes==='number' && Number.isFinite(row.durationMinutes) && row.durationMinutes>0,'Invalid interview duration')
  assert.ok(typeof row.success==='boolean' && typeof row.hasCorrection==='boolean','Explicit outcome and correction markers required')
  if(row.success) {
   assert.ok(Number.isFinite(row.endToReadyMs) && row.endToReadyMs>=0,'Measure end-to-ready latency outside the UI')
   assert.ok(typeof row.qualityAccepted==='boolean' && typeof row.evidenceGrounded==='boolean','Independent human quality review required')
   if(row.hasCorrection)assert.ok(typeof row.correctionHandled==='boolean','Review later corrections explicitly')
  }
 }
 const results=[]
 for(const cohort of ['short','medium','long']) {
  const matches=row=>cohort===(row.durationMinutes<=10?'short':row.durationMinutes<=30?'medium':'long')
  const groups={}
  for(const mode of ['baseline','optimized']) {
   const rows=input.samples.filter(row=>matches(row)&&row.mode===mode),ready=rows.filter(row=>row.success)
   groups[mode]={samples:rows.length,successRate:rows.length?ready.length/rows.length:0,
    p50Ms:percentile(ready.map(row=>row.endToReadyMs),.5),p95Ms:percentile(ready.map(row=>row.endToReadyMs),.95),
    qualityAccepted:ready.length>0 && ready.every(row=>row.qualityAccepted&&row.evidenceGrounded),
    correctionCases:ready.filter(row=>row.hasCorrection).length,
    correctionsPassed:ready.filter(row=>row.hasCorrection).every(row=>row.correctionHandled)}
  }
  const {baseline,optimized}=groups
  const enoughSamples=baseline.samples>=10&&optimized.samples>=10
  const reliable=optimized.successRate>=.98 && optimized.successRate>=baseline.successRate
  const quality=baseline.qualityAccepted&&optimized.qualityAccepted&&optimized.correctionCases>=1&&optimized.correctionsPassed
  const faster=baseline.p95Ms>0 && optimized.p95Ms!==null && optimized.p95Ms<=baseline.p95Ms*.8
  results.push({cohort,...groups,gates:{enoughSamples,reliable,quality,faster},passed:enoughSamples&&reliable&&quality&&faster})
 }
 return {environment:input.environment,deployedRevision:input.deployedRevision,realInterviews:true,eligibleForManualExpansion:results.every(row=>row.passed),automaticEnablement:false,results}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
 assert.ok(process.argv[2],'Supply a JSON file containing anonymized real interview validation records; this tool never calls AI or changes feature flags')
 console.log(JSON.stringify(evaluateSummaryRollout(JSON.parse(await readFile(process.argv[2],'utf8'))),null,2))
}
