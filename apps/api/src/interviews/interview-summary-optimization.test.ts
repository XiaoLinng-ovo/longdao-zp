import assert from 'node:assert/strict'
import { it } from 'node:test'
import { createInterviewSummaryGenerator, createUnscoredSummary, type SummaryExecutionOptions } from './interview-summary.js'
import type { LiveSegment } from './live-session-repository.js'
import { summaryConfiguration } from './interview-summary-diagnostics.js'
import { parseRecoveryFilters } from './interview-summary-recovery.js'
import { summaryOptimizationFlags } from './interview-summary-flags.js'

const config={baseUrl:'https://model.invalid/v1',apiKey:'test',model:'fixture',timeoutMs:1000}
const job={jobTitle:'开发',requirements:['项目经验'],skills:['系统设计']}
const reply=(value: unknown)=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}]}),{headers:{'Content-Type':'application/json'}})
const source=(count=14)=>createUnscoredSummary(Array.from({length:count},(_,i)=>({id:'s'+i,sessionId:'fixture',speakerId:i%2?'candidate':'interviewer',role:i%2?'candidate':'interviewer',confidence:.99,status:'transcribed',startMs:i*2000,endMs:i*2000+1000,
 text:i===1?'我独立设计了支付系统。':i===13?'更正前面的说法，我只参与了测试，没有负责设计。':i%2?'我参与了开发和测试工作。':'请说明你的具体职责。'} as LiveSegment)))
const notes={dimensions:[{name:'系统设计',score:90,text:'片段内自述独立设计，尚待后续核实。',evidence:[{turnId:'t2',quote:'我独立设计了支付系统'}]}],strengths:[],concerns:[]}
const final={summary:'候选人更正早期设计职责自述，整场证据只能支持参与测试，设计能力尚需进一步核实。',dimensions:[{name:'项目职责',score:60,text:'根据后续更正，仅确认参与测试的自述。',evidence:[{turnId:'t14',quote:'我只参与了测试，没有负责设计'}]}],strengths:[],concerns:[],recommendation:{outcome:'hold',text:'补充核实设计职责。',evidence:[]},unassessed:['系统设计能力待核实'],reconciliations:[{block:0,status:'withdrawn',reason:'后续明确否认早期设计职责。',excludedEvidence:[{turnId:'t2',quote:'我独立设计了支付系统'}],laterEvidence:[{turnId:'t14',quote:'我只参与了测试，没有负责设计'}]}]}
const cache=()=>{const values=new Map<string,unknown>();return {values,read:async(key:string)=>values.get(key),write:async(key:string,value:unknown)=>{values.set(key,value)}}}

it('reuses validated provisional evidence but exposes the full later correction to final synthesis',async()=>{
 const stable=cache();let preCalls=0
 await createInterviewSummaryGenerator(config,async(_url,init)=>{preCalls++;const body=JSON.parse(String(init?.body));return reply(body.messages[0].content.includes('阶段性证据')?notes:{turnKinds:'a'.repeat(12)})},undefined,undefined,
  {classificationOnly:true,classificationBatchSize:12,provisionalEvidence:true,classificationCache:stable}).generate(source(13),job)
 assert.equal(preCalls,2)
 let finalCalls=0
 const report=await createInterviewSummaryGenerator(config,async(_url,init)=>{
  finalCalls++;const body=JSON.parse(String(init?.body));const input=JSON.parse(body.messages[1].content)
  if(body.messages[0].content.includes('只分类')) return reply({turnKinds:'a'.repeat(input.transcript.length)})
  assert.equal(input.provisionalNotes.length,1)
  assert.equal(input.provisionalNotes[0].dimensions[0].score,90)
  assert.ok(input.transcript.some((turn:{text:string})=>turn.text.includes('更正前面的说法')))
  assert.match(body.messages[0].content,/被推翻的早期说法不可继续/)
  return reply(final)
 },undefined,undefined,{classificationBatchSize:12,provisionalEvidence:true,compactEvaluation:true,classificationCache:stable}).generate(source(),job)
 assert.equal(finalCalls,2);assert.equal(report.overallScore,60)
 assert.equal(report.dimensions[0]!.evidence[0]!.turnId,'s13')
 assert.equal(report.applicationStatusMutation,'none')
})

it('rejects invalidated early evidence in compact and fallback stages before publishing',async()=>{
 const stable=cache()
 await createInterviewSummaryGenerator(config,async(_url,init)=>reply(JSON.parse(String(init?.body)).messages[0].content.includes('阶段性证据')?notes:{turnKinds:'a'.repeat(12)}),undefined,undefined,
  {classificationOnly:true,classificationBatchSize:12,provisionalEvidence:true,classificationCache:stable}).generate(source(13),job)
 let combined=0,dimensions=0
 const report=await createInterviewSummaryGenerator(config,async(_url,init)=>{
  const body=JSON.parse(String(init?.body)),system=body.messages[0].content,input=JSON.parse(body.messages[1].content)
  if(system.includes('只分类'))return reply({turnKinds:'aa'})
  if(system.includes('一次生成整场报告')){combined++;return reply({...final,dimensions:notes.dimensions})}
  if(system.includes('本步只生成整场总结'))return reply({summary:final.summary,reconciliations:final.reconciliations})
  assert.equal(input.evidenceReconciliation[0].excludedEvidence[0].turnId,'t2')
  if(system.includes('本步只生成已实际考察')){dimensions++;return reply({dimensions:dimensions===1?notes.dimensions:final.dimensions})}
  if(system.includes('本步只生成已有原文依据'))return reply({strengths:[],concerns:[]})
  return reply({recommendation:final.recommendation,unassessed:final.unassessed})
 },undefined,undefined,{classificationBatchSize:12,provisionalEvidence:true,compactEvaluation:true,classificationCache:stable}).generate(source(),job)
 assert.equal(combined,2);assert.equal(dimensions,2);assert.equal(report.overallScore,60)
 assert.equal(report.provisionalReview?.[0]?.status,'withdrawn')
 assert.equal(report.dimensions[0]!.evidence[0]!.turnId,'s13')
})

it('does not reuse notes after exact source changes and never starts missing pre-evaluation during final scoring',async()=>{
 const stable=cache()
 await createInterviewSummaryGenerator(config,async(_url,init)=>reply(JSON.parse(String(init?.body)).messages[0].content.includes('阶段性证据')?notes:{turnKinds:'a'.repeat(12)}),undefined,undefined,
  {classificationOnly:true,classificationBatchSize:12,provisionalEvidence:true,classificationCache:stable}).generate(source(13),job)
 const changed=source();changed.transcript[1]!.text='我从未负责设计，只参加测试。'
 let calls=0
 await createInterviewSummaryGenerator(config,async(_url,init)=>{
  calls++;const body=JSON.parse(String(init?.body));const input=JSON.parse(body.messages[1].content)
  if(body.messages[0].content.includes('只分类')) return reply({turnKinds:'a'.repeat(input.transcript.length)})
  assert.equal(input.provisionalNotes.length,0)
  return reply({...final,reconciliations:[]})
 },undefined,undefined,{classificationBatchSize:12,provisionalEvidence:true,compactEvaluation:true,classificationCache:stable}).generate(changed,job)
 assert.equal(calls,3)
})

it('rejects provisional evidence that cites interviewer speech instead of the candidate',async()=>{
 const stable=cache();let evidenceCalls=0
 await assert.rejects(createInterviewSummaryGenerator(config,async(_url,init)=>{
  if(JSON.parse(String(init?.body)).messages[0].content.includes('只分类')) return reply({turnKinds:'a'.repeat(12)})
  evidenceCalls++;return reply({...notes,dimensions:[{...notes.dimensions[0],evidence:[{turnId:'t1',quote:'请说明你的具体职责'}]}]})
 },undefined,undefined,{classificationOnly:true,classificationBatchSize:12,provisionalEvidence:true,classificationCache:stable}).generate(source(13),job),{code:'MODEL_RESPONSE_INVALID'})
 assert.equal(evidenceCalls,2);assert.equal(stable.values.size,1)
})

it('persists a stage dispatch budget across generator restarts including invalid JSON retries',async()=>{
 const attempts=new Map<string,number>();let calls=0
 const stages: NonNullable<SummaryExecutionOptions['stages']>={
  async begin(key){const count=attempts.get(key)??0;if(count>=3)throw Object.assign(new Error('exhausted'),{code:'SUMMARY_STAGE_EXHAUSTED'});attempts.set(key,count+1);return 'token'},
  async finish(){},async cacheHit(){},
 }
 const generate=()=>createInterviewSummaryGenerator(config,async()=>{calls++;return reply({})},undefined,undefined,{stages,maxRequestAttempts:1}).generate(source(1),job)
 await assert.rejects(generate(),{code:'MODEL_RESPONSE_INVALID'})
 await assert.rejects(generate(),{code:'SUMMARY_STAGE_EXHAUSTED'})
 assert.equal(calls,3)
})

it('does not fall back to extra model calls on provider failures in compact evaluation',async()=>{
 let calls=0
 await assert.rejects(createInterviewSummaryGenerator(config,async()=>{calls++;return calls===1?reply({turnKinds:'a'}):new Response('{}',{status:503})},undefined,undefined,
  {compactEvaluation:true,maxRequestAttempts:1}).generate(source(1),job),{code:'MODEL_HTTP_ERROR'})
 assert.equal(calls,2)
})

it('normalizes recovery time bounds and rejects ambiguous, inverted or injected filters',()=>{
 assert.deepEqual(parseRecoveryFilters({from:'2026-11-01T00:00:00+08:00',to:'2026-12-01T00:00:00+08:00',failure:'connection'}),{from:'2026-10-31T16:00:00.000Z',to:'2026-11-30T16:00:00.000Z',failure:'connection'})
 for(const input of [null,[],{from:'2026-11-30'},{from:'2026-12-01T00:00:00Z',to:'2026-11-30T00:00:00Z'},{failure:"x' OR true"},{sql:'x'},{failure:['connection']},{from:'2026-02-30T00:00:00Z'}]) assert.throws(()=>parseRecoveryFilters(input),{code:'INVALID_INPUT'})
})

it('never exposes raw configuration errors or credentials in diagnostics',async()=>{
 const diagnostic=await summaryConfiguration({query:async()=>{throw new Error('sensitive-provider-secret')}} as never,'00000000-0000-0000-0000-000000000001')
 assert.equal(diagnostic.available,false);assert.equal(diagnostic.remoteVerified,false)
 assert.equal(JSON.stringify(diagnostic).includes('sensitive-provider-secret'),false)
})

it('requires explicit feature flags and organization allowlisting for canary rollout',()=>{
 const org='00000000-0000-0000-0000-000000000001'
 assert.deepEqual(summaryOptimizationFlags(org,{INTERVIEW_SUMMARY_EVIDENCE_PREANALYSIS:'on',INTERVIEW_SUMMARY_COMPACT_EVALUATION:'on'}),{provisionalEvidence:false,compactEvaluation:false})
 assert.deepEqual(summaryOptimizationFlags(org,{INTERVIEW_SUMMARY_OPTIMIZATION_ORGS:org,INTERVIEW_SUMMARY_EVIDENCE_PREANALYSIS:'on'}),{provisionalEvidence:true,compactEvaluation:false})
 assert.deepEqual(summaryOptimizationFlags(org,{INTERVIEW_SUMMARY_OPTIMIZATION_ORGS:'*',INTERVIEW_SUMMARY_COMPACT_EVALUATION:'on'}),{provisionalEvidence:false,compactEvaluation:true})
})
