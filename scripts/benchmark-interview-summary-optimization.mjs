import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { projectRoot } from './isolated-environment.mjs'
const {createUnscoredSummary,createInterviewSummaryGenerator}=await import(pathToFileURL(join(projectRoot,'apps/api/dist/src/interviews/interview-summary.js')).href)
const config={baseUrl:'https://synthetic.invalid/v1',apiKey:'not-a-real-key',model:'synthetic',timeoutMs:1000}
const job={jobTitle:'开发',requirements:['项目经验'],skills:['测试']}
const reply=value=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(value)}}]}))
const results=[]
for(const [cohort,count] of [['short',8],['medium',60],['long',180]]) {
 const segments=Array.from({length:count},(_,i)=>({id:'segment-'+i,sessionId:'synthetic',speakerId:i%2?'candidate':'interviewer',role:i%2?'candidate':'interviewer',confidence:.99,status:'transcribed',startMs:i*2000,endMs:i*2000+1000,text:i%2?'我参与了开发与测试，并核对了回归结果。':'请说明你的项目职责与验证方式。'}))
 const base=createUnscoredSummary(segments)
 let calls=0
 const fetcher=async(_url,init)=>{
  calls++
  const body=JSON.parse(String(init.body)),system=body.messages[0].content,input=JSON.parse(body.messages[1].content)
  if(system.includes('只分类'))return reply({turnKinds:'a'.repeat(input.transcript.length)})
  if(system.includes('阶段性证据'))return reply({dimensions:[],strengths:[],concerns:[]})
  const turn=input.transcript.findLast(turn=>turn.role==='candidate')
  return reply({summary:'候选人自述参与项目开发与测试并核对回归结果，技术深度与实际产出仍需进一步核实。',dimensions:[{name:'项目执行',score:75,text:'自述参与开发与测试。',evidence:[{turnId:turn.id,quote:'我参与了开发与测试'}]}],strengths:[],concerns:[],recommendation:{outcome:'hold',text:'继续核实实际职责。',evidence:[]},unassessed:['技术深度待核实'],reconciliations:(input.provisionalNotes??[]).map(note=>({block:note.block,status:'upheld',reason:'后续无新补充，仍仅为自述。',excludedEvidence:[],laterEvidence:[]}))})
 }
 const baseline=await createInterviewSummaryGenerator(config,fetcher,undefined,undefined,{classificationBatchSize:12}).generate(base,job)
 const baselineEndCalls=calls;calls=0
 const values=new Map(),cache={read:async key=>values.get(key),write:async(key,value)=>{values.set(key,value)}}
 for(let i=0;i<Math.ceil(count/12);i++) await createInterviewSummaryGenerator(config,fetcher,undefined,undefined,{classificationOnly:true,classificationBatchSize:12,provisionalEvidence:true,classificationCache:cache}).generate(createUnscoredSummary(segments.slice(0,-1)),job)
 const preanalysisCalls=calls;calls=0
 const optimized=await createInterviewSummaryGenerator(config,fetcher,undefined,undefined,{classificationBatchSize:12,provisionalEvidence:true,compactEvaluation:true,classificationCache:cache}).generate(base,job)
 assert.equal(optimized.overallScore,baseline.overallScore);assert.equal(optimized.transcript.length,count)
 assert.ok(calls<baselineEndCalls)
 results.push({cohort,turns:count,baselineEndCalls,preanalysisCalls,optimizedEndCalls:calls,optimizedTotalCalls:preanalysisCalls+calls,score:optimized.overallScore})
}
console.log(JSON.stringify({synthetic:true,remoteCalls:0,realQualityVerified:false,inferenceLatencyMeasured:false,results},null,2))
