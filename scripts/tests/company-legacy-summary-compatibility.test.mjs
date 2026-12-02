import assert from 'node:assert/strict'
import test from 'node:test'
import {legacyBaselineMatches} from '../company-data-model.mjs'
const organization='00000000-0000-4000-8000-000000000028'
const row=sha256=>({rows:'1',sha256})
function client({summary='new-summary',projectedSummary='old-summary',ai='new-ai',projectedAi='old-ai',candidate='candidate'}={}) {
 return {async query(sql,values) {
  if(sql.includes('information_schema.columns'))return {rowCount:sql.includes("column_name='summary_stage_state'") ? 0 : 1}
  assert.deepEqual(values,[organization])
  const projected=sql.includes('CASE WHEN')
  if(sql.includes('interview_live_sessions')) {
   if(projected)assert.ok(sql.includes("to_jsonb(t)->'summary_stale'='false'::jsonb THEN to_jsonb(t)-'summary_stale'"))
   return {rows:[row(projected ? projectedSummary : summary)]}
  }
  if(sql.includes('enterprise_ai_settings'))return {rows:[row(projected ? projectedAi : ai)]}
  return {rows:[row(candidate)]}
 }}
}
const tables=['candidates','enterprise_ai_settings','interview_live_sessions']
const expected=[{table:'candidates',...row('candidate')},{table:'enterprise_ai_settings',...row('old-ai')},{table:'interview_live_sessions',...row('old-summary')}]
test('0107 and 0112 defaults can match one immutable legacy receipt together',async()=> {
 assert.equal(await legacyBaselineMatches(client(),organization,tables,expected),true)
})
test('0112 compatibility also applies to receipts without AI settings',async()=> {
 assert.equal(await legacyBaselineMatches(client(),organization,['interview_live_sessions'],[expected[2]]),true)
})
test('stale flags, summary/body changes, and unrelated changes still fail',async()=> {
 for(const input of [{projectedSummary:'stale-true'},{projectedSummary:'changed-body'},{candidate:'changed-candidate'},{projectedAi:'changed-model'}])
  assert.equal(await legacyBaselineMatches(client(input),organization,tables,expected),false)
})
test('a post-0112 baseline keeps the full summary fingerprint',async()=> {
 assert.equal(await legacyBaselineMatches(client(),organization,['interview_live_sessions'],[{table:'interview_live_sessions',...row('new-summary')}]),true)
})

test('0116-0118 compatibility only projects untouched migration defaults',async()=>{
 const queries=[]
 const db={async query(sql,values){
  queries.push(sql)
  if(sql.includes('information_schema.columns'))return {rowCount:1}
  assert.deepEqual(values,[organization])
  return {rows:[row(sql.includes("summary_attempts")?'old-summary':'new-summary')]}
 }}
 assert.equal(await legacyBaselineMatches(db,organization,['interview_live_sessions'],[expected[2]]),true)
 const projection=queries.find(q=>q.includes('summary_attempts'))
 assert.ok(projection.includes("summary_available_at=(SELECT applied_at FROM public.schema_migrations WHERE version='0116')"))
 assert.ok(projection.includes('"summary_stage_state":{}'))
 assert.ok(projection.includes('"summary_preanalysis_claim":null'))
 assert.ok(projection.includes('ELSE to_jsonb(t) END'))
})
test('changed 0116-0118 fields cannot match an old sealed baseline',async()=>{
 const db={async query(sql){
  if(sql.includes('information_schema.columns'))return {rowCount:1}
  return {rows:[row('changed-diagnostic-state')]}
 }}
 assert.equal(await legacyBaselineMatches(db,organization,['interview_live_sessions'],[expected[2]]),false)
})
