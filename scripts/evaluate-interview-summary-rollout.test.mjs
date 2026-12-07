import assert from 'node:assert/strict'
import { it } from 'node:test'
import { evaluateSummaryRollout } from './evaluate-interview-summary-rollout.mjs'
const fixture=()=>({realInterviews:true,environment:'staging',deployedRevision:'test-revision',samples:[8,20,45].flatMap(durationMinutes=>['baseline','optimized'].flatMap(mode=>Array.from({length:10},(_,i)=>({id:mode+'_'+durationMinutes+'_'+i,mode,durationMinutes,success:true,endToReadyMs:mode==='baseline'?100000:70000,qualityAccepted:true,evidenceGrounded:true,hasCorrection:i===0,correctionHandled:true}))))})
it('requires real marked, independently reviewed short, medium and long cohorts before expansion',()=>{
 const result=evaluateSummaryRollout(fixture())
 assert.equal(result.eligibleForManualExpansion,true);assert.equal(result.automaticEnablement,false)
 assert.throws(()=>evaluateSummaryRollout({...fixture(),realInterviews:false}))
 const missing=fixture();missing.samples=missing.samples.filter(row=>row.durationMinutes<30)
 assert.equal(evaluateSummaryRollout(missing).eligibleForManualExpansion,false)
})
it('blocks expansion on failures, quality regression, unhandled corrections or insufficient latency improvement',()=>{
 for(const patch of [{success:false},{qualityAccepted:false},{evidenceGrounded:false},{correctionHandled:false},{endToReadyMs:95000}]) {
  const input=fixture();Object.assign(input.samples.find(row=>row.mode==='optimized'&&row.hasCorrection),patch)
  assert.equal(evaluateSummaryRollout(input).eligibleForManualExpansion,false)
 }
})
