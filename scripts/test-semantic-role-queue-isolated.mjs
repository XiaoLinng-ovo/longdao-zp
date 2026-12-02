import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdir, readdir, copyFile, writeFile } from 'node:fs/promises'
import { runRoleDiagnostics } from './semantic-role-diagnostics.mjs'
import { pathToFileURL } from 'node:url'
import { projectRoot, startIsolatedPostgres } from './isolated-environment.mjs'

assert.ok(process.argv[2], 'Explicit isolated PostgreSQL binaries required; no business connection fallback')
const instance = await startIsolatedPostgres(process.argv[2])
const require = createRequire(join(projectRoot, 'apps/api/package.json'))
const { Pool } = require('pg'), admin = new Pool(instance.connection)
let pool
const checks = []
try {
  assert.equal((await admin.query('SHOW cluster_name')).rows[0].cluster_name, instance.cluster)
  await admin.query('CREATE DATABASE "' + instance.database + '"')
  pool = new Pool({ ...instance.connection, database: instance.database, max: 10 })
  const load = name => import(pathToFileURL(join(projectRoot, 'apps/api/dist/src', name + '.js')).href)
  const { runMigrations } = await load('db/migrations')
  const migrations = join(projectRoot, 'db/migrations'), beforeQueue = join(instance.directory, 'before-role-queue')
  await mkdir(beforeQueue)
  for (const file of await readdir(migrations)) if (file.endsWith('.sql') && file < '0119') await copyFile(join(migrations,file),join(beforeQueue,file))
  await runMigrations(pool, beforeQueue)
  const existingOrg = randomUUID()
  await pool.query("INSERT INTO organizations(id,name,kind,service_status) VALUES($1,'pre-queue-enterprise','test','enabled')",[existingOrg])
  const existingSchema=(await pool.query('SELECT public.initialize_organization_schema($1) AS schema',[existingOrg])).rows[0].schema
  await runMigrations(pool,migrations)
  assert.ok((await pool.query('SELECT to_regclass($1) AS name',[existingSchema+'.interview_role_review_jobs'])).rows[0].name)
  assert.equal((await pool.query('SELECT public.organization_schema_structure_ready($1) AS ready',[existingOrg])).rows[0].ready,true)
  checks.push('migration 0119 upgrades existing enterprises and readiness checks fail closed')
  const { SemanticRoleQueue } = await load('interviews/semantic-role-queue')
  const { SemanticRoleService } = await load('interviews/semantic-role-service')
  const { SemanticRoleReviewer } = await load('interviews/semantic-role-review')
  const { SemanticRoleAttempts } = await load('interviews/semantic-role-attempts')
  const { LiveInterviewSessionRepository } = await load('interviews/live-session-repository')
  const { consolidateTranscript, rawSegmentsToEvidence } = await load('interviews/transcript-postprocessing')
  const f = Object.fromEntries(['org','user','candidate','job','app','interview'].map(key => [key,randomUUID()]))
  await pool.query("INSERT INTO organizations(id,name,kind,service_status) VALUES($1,'isolated-role-queue','test','enabled')", [f.org])
  await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'isolated')", [f.user,f.user+'@example.invalid'])
  await pool.query('INSERT INTO organization_members(organization_id,user_id) VALUES($1,$2)',[f.org,f.user])
  await pool.query("INSERT INTO candidates(id,organization_id,candidate_no,name) VALUES($1,$2,$3,'synthetic')",[f.candidate,f.org,f.candidate])
  await pool.query("INSERT INTO jobs(id,organization_id,job_no,title,headcount) VALUES($1,$2,$3,'synthetic',1)",[f.job,f.org,f.job])
  await pool.query("INSERT INTO applications(id,organization_id,application_no,candidate_id,job_id,status) VALUES($1,$2,$3,$4,$5,'interviewing')",[f.app,f.org,f.app,f.candidate,f.job])
  await pool.query("INSERT INTO interviews(id,organization_id,application_id,interview_no,round,stage,type,title,participants,status) VALUES($1,$2,$3,$4,1,'initial','technical','synthetic','[]','scheduled')",[f.interview,f.org,f.app,f.interview])
  const sessions = new LiveInterviewSessionRepository(pool), session = await sessions.create(f.interview,f.user)
  await pool.query('UPDATE interview_live_sessions SET organization_id=$2 WHERE id=$1',[session.id,f.org])
  const ids=[]
  for(let i=0;i<40;i++) ids.push((await sessions.addSegment(session.id,{speakerId:'shared',role:'unknown',confidence:.35,text:'synthetic answer '+i,startMs:i*1000,endMs:i*1000+900})).id)
  let liveWrites=0
  const queuePool={query:(...args)=>pool.query(...args),async connect(){
    const client=await pool.connect()
    return {async query(sql,...args){
      if(sql.startsWith('UPDATE interview_live_segments SET role='))liveWrites++
      return client.query(sql,...args)
    },release:()=>client.release()}
  }}
  const queue = new SemanticRoleQueue(queuePool)
  const ready = () => pool.query("UPDATE interview_role_review_jobs SET available_at=now() WHERE session_id=$1",[session.id])
  await ready()
  const rolloutBefore = process.env.INTERVIEW_ROLE_REVIEW_ORGS
  try {
    process.env.INTERVIEW_ROLE_REVIEW_ORGS = existingOrg
    assert.equal(await queue.claim(), null)
    process.env.INTERVIEW_ROLE_REVIEW_ORGS = ''
    assert.equal(await queue.claim(), null)
    process.env.INTERVIEW_ROLE_REVIEW_ORGS = f.org
    const canary = await queue.claim()
    assert.equal(canary?.sessionId, session.id)
    await queue.defer(canary)
    await ready()
  } finally { if (rolloutBefore === undefined) delete process.env.INTERVIEW_ROLE_REVIEW_ORGS; else process.env.INTERVIEW_ROLE_REVIEW_ORGS = rolloutBefore }
  checks.push('tenant allowlist and explicit pause are enforced by real PostgreSQL claims')
  const claims = await Promise.all([queue.claim(),queue.claim()])
  assert.equal(claims.filter(Boolean).length,1)
  const first=claims.find(Boolean), initial=await queue.prepare(first,await queue.load(first),'model')
  assert.ok(initial.batch)
  const decide = batch => batch.turns.map(turn=>({...turn,role:'candidate',confidence:.95,roleReview:{method:'semantic_context',status:'inferred',executionStatus:'succeeded',confidence:.95,reason:'synthetic',model:'test',promptVersion:'test'}}))
  await queue.finish(first,initial,decide(initial.batch))
  assert.equal((await queue.progress(session.id)).completed,8)
  assert.equal(liveWrites,8)
  checks.push('concurrent claims serialize a session; a completed batch is immediately checkpointed')
  await ready()
  const abandoned=await queue.claim(), pending=await queue.prepare(abandoned,await queue.load(abandoned),'model')
  await pool.query("UPDATE interview_role_review_jobs SET heartbeat_at=now()-interval '3 minutes' WHERE session_id=$1",[session.id])
  const recovered=await queue.claim()
  assert.notEqual(recovered.claim,abandoned.claim)
  const resume=await queue.prepare(recovered,await queue.load(recovered),'model')
  assert.equal(resume.batch.key,pending.batch.key)
  await queue.finish(abandoned,pending,decide(pending.batch))
  const protectedBatch=(await pool.query('SELECT results,attempts FROM interview_role_review_batches WHERE session_id=$1 AND batch_key=$2',[session.id,resume.batch.key])).rows[0]
  assert.equal(protectedBatch.results.length,0)
  assert.equal(protectedBatch.attempts,resume.attempts)
  assert.equal((await pool.query('SELECT claim FROM interview_role_review_jobs WHERE session_id=$1',[session.id])).rows[0].claim,recovered.claim)
  checks.push('an expired owner cannot overwrite the checkpoint or release a newer claim')
  await queue.finish(recovered,resume,decide(resume.batch))
  assert.equal((await queue.progress(session.id)).completed,16)
  assert.equal(liveWrites,16)
  checks.push('publishing the next batch never rewrites previously settled live segments')
  checks.push('expired leases resume unfinished batches without redoing successful batches')
  await ready()
  const stale=await queue.claim(), stalePlan=await queue.prepare(stale,await queue.load(stale),'model')
  const manualId=stalePlan.batch.turns[0].id
  await sessions.correctRole(manualId,'interviewer')
  const partial=decide(stalePlan.batch)
  for(const turn of partial.slice(4)) turn.roleReview={...turn.roleReview,failure:'timeout',retryable:true}
  await queue.finish(stale,stalePlan,partial)
  const superseded=(await pool.query('SELECT results,status FROM interview_role_review_batches WHERE session_id=$1 AND batch_key=$2',[session.id,stalePlan.batch.key])).rows[0]
  assert.equal(superseded.results.length,4)
  assert.ok(superseded.results.every(turn=>!turn.roleReview.failure))
  assert.equal(superseded.status,'pending')
  checks.push('superseded attempts retain partial successes without publishing stale results')
  assert.equal((await pool.query('SELECT role,speaker_confirmed FROM interview_live_segments WHERE id=$1',[manualId])).rows[0].role,'interviewer')
  checks.push('an in-flight model result cannot overwrite a newer human confirmation')

  // Publish a canonical input and verify immutable version updates do not rerun audio or text processing.
  const raw=(await sessions.get(session.id)).segments
  const consolidated=consolidateTranscript([],rawSegmentsToEvidence(raw))
  const version=(await pool.query("INSERT INTO interview_transcript_versions(session_id,content_fingerprint,turns,evidence,metadata) VALUES($1,'synthetic-base',$2::jsonb,$3::jsonb,'{}') RETURNING id",[session.id,JSON.stringify(consolidated.turns),JSON.stringify(consolidated.evidence)])).rows[0].id
  await pool.query("UPDATE interview_live_sessions SET status='completed',ended_at=now(),corrected_transcript_version_id=$2 WHERE id=$1",[session.id,version])
  await pool.query("UPDATE interview_transcript_postprocess_jobs SET status='completed' WHERE session_id=$1",[session.id])
  let calls=0
  const reviewer=new SemanticRoleReviewer(async(_url,init)=>{
    calls++
    const input=JSON.parse(JSON.parse(init.body).messages[1].content)
    return Response.json({usage:{prompt_tokens:100,completion_tokens:20},choices:[{message:{content:JSON.stringify({turns:input.turnsToReview.map(turn=>({turnId:turn.turnId,role:'candidate',confidence:.95,mixed:false,reason:'synthetic'}))})}}]})
  })
  const service=new SemanticRoleService(queue,async()=>({OPENAI_BASE_URL:'https://synthetic.invalid/v1',OPENAI_API_KEY:'synthetic',OPENAI_MODEL:'test'}),reviewer,async(_env,action)=>action(),new SemanticRoleAttempts(pool))
  for(let i=0;i<30;i++){
    await ready(); await service.processPending()
    if((await queue.progress(session.id)).status==='completed')break
  }
  await service.close()
  const requestAudit = (await pool.query('SELECT * FROM interview_role_review_attempts WHERE session_id=$1 ORDER BY started_at', [session.id])).rows
  assert.equal(requestAudit.length,calls)
  assert.ok(requestAudit.every(row=>row.status==='succeeded' && Number(row.input_tokens)===100 && Number(row.output_tokens)===20 && row.duration_ms!==null))
  const timing = (await pool.query('SELECT * FROM interview_role_review_jobs WHERE session_id=$1',[session.id])).rows[0]
  assert.ok(timing.cycle_enqueued_at && timing.finished_at)
  const completedGenerationTiming = timing.finished_at
  assert.ok(new Date(timing.finished_at)>=new Date(timing.cycle_enqueued_at))
  checks.push('actual model requests retain independent token and duration audit rows; terminal generation has exact queue timestamps')
  const progress=await queue.progress(session.id)
  assert.equal(progress.status,'completed')
  assert.equal(progress.pending,0)
  const versionsBefore=(await pool.query('SELECT count(*)::int AS n FROM interview_transcript_versions WHERE session_id=$1',[session.id])).rows[0].n
  const current=await sessions.get(session.id)
  assert.notEqual(current.completionReview.versionId,version)
  assert.ok(current.segments.filter(turn=>!turn.speakerConfirmed).every(turn=>turn.role==='candidate'))
  assert.equal(current.segments.find(turn=>turn.speakerConfirmed)?.role,'interviewer')
  assert.equal((await pool.query('SELECT status FROM interview_transcript_postprocess_jobs WHERE session_id=$1',[session.id])).rows[0].status,'completed')
  assert.equal((await pool.query('SELECT turns FROM interview_transcript_versions WHERE id=$1',[version])).rows[0].turns.length,consolidated.turns.length)
  assert.ok(calls<=6)
  checks.push('canonical inference publishes append-only versions, preserves human roles and never reruns transcription')

  // A model/context-identical replay must not ask the provider again or create another version.
  await pool.query("UPDATE interview_role_review_jobs SET status='pending',available_at=now() WHERE session_id=$1",[session.id])
  const replay=new SemanticRoleService(queue,async()=>({OPENAI_BASE_URL:'https://synthetic.invalid/v1',OPENAI_API_KEY:'synthetic',OPENAI_MODEL:'test'}),reviewer,async(_env,action)=>action())
  const callsBefore=calls
  await replay.processPending();await replay.close()
  assert.equal(calls,callsBefore)
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM interview_transcript_versions WHERE session_id=$1',[session.id])).rows[0].n,versionsBefore)
  checks.push('replaying a completed input reuses checkpoints without another model call or version')

  await pool.query("UPDATE interview_role_review_batches SET status='failed',attempts=3,error_code='timeout',results=(SELECT jsonb_agg(jsonb_set(r,'{roleReview,failure}',to_jsonb('timeout'::text))) FROM jsonb_array_elements(results) r) WHERE session_id=$1 AND active",[session.id])
  await pool.query("UPDATE interview_role_review_jobs SET status='failed' WHERE session_id=$1",[session.id])
  await queue.retryFailed(session.id); await queue.retryFailed(session.id)
  const retriedTiming = (await pool.query('SELECT * FROM interview_role_review_jobs WHERE session_id=$1',[session.id])).rows[0]
  assert.equal(retriedTiming.finished_at,null)
  assert.ok(new Date(retriedTiming.cycle_enqueued_at)>=new Date(completedGenerationTiming))
  const retries=(await pool.query('SELECT manual_retries,attempts FROM interview_role_review_batches WHERE session_id=$1 AND active',[session.id])).rows
  assert.ok(retries.every(row=>row.manual_retries===1&&row.attempts===0))
  checks.push('manual retry is idempotent and resets only failed active batches')
  await pool.query("UPDATE interview_role_review_batches SET attempts=3 WHERE session_id=$1 AND active",[session.id])
  await ready()
  const capped=await queue.claim(),capPlan=await queue.prepare(capped,await queue.load(capped),JSON.stringify(['https://synthetic.invalid/v1','test']))
  assert.equal(capPlan.batch,undefined)
  await queue.finish(capped,capPlan)
  assert.equal((await queue.progress(session.id)).status,'failed')
  assert.ok((await queue.progress(session.id)).failed>0)
  checks.push('three interrupted attempts terminate without another provider call')

  const { InterviewSummaryRepository } = await load('interviews/interview-summary-repository')
  const nextSession=await sessions.create(f.interview,f.user)
  await pool.query("UPDATE interview_live_sessions SET organization_id=$2,status='completed',ended_at=now(),summary_status='pending',summary_queued_at=now(),summary_available_at=now(),summary_attempts=0 WHERE id=$1",[nextSession.id,f.org])
  await pool.query("UPDATE interview_transcript_postprocess_jobs SET status='completed' WHERE session_id=$1",[nextSession.id])
  await pool.query("UPDATE interview_role_review_jobs SET status='completed' WHERE session_id=$1",[nextSession.id])
  await pool.query("UPDATE interview_live_sessions SET summary_status='pending',summary_queued_at=now()-interval '1 hour',summary_available_at=now(),summary_attempts=0 WHERE id=$1",[session.id])
  await pool.query("UPDATE interview_role_review_jobs SET status='pending',available_at=now()+interval '1 hour' WHERE session_id=$1",[session.id])
  const summaries=new InterviewSummaryRepository(pool)
  const readySummary=await summaries.claim()
  assert.equal(readySummary?.sessionId,nextSession.id)
  await pool.query("UPDATE interview_live_sessions SET summary_status='ready',summary_claim=NULL WHERE id=$1",[nextSession.id])
  assert.equal(await summaries.claim(),null)
  await pool.query("UPDATE interview_role_review_jobs SET status='completed' WHERE session_id=$1",[session.id])
  await pool.query("UPDATE interview_live_sessions SET summary_available_at=now()+interval '1 hour' WHERE id=$1",[session.id])
  await pool.query("UPDATE interview_live_sessions SET summary_status='pending',summary_available_at=now(),summary_attempts=0 WHERE id=$1",[nextSession.id])
  assert.equal((await summaries.claim())?.sessionId,nextSession.id)
  checks.push('waiting role review and future retries never block another ready summary; unfinished roles remain gated')
  const schema=(await pool.query('SELECT public.initialize_organization_schema($1) AS schema',[f.org])).rows[0].schema
  assert.ok((await pool.query("SELECT to_regclass($1) AS name",[schema+'.interview_role_review_jobs'])).rows[0].name)
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid=($1||'.interview_live_segments')::regclass AND tgname='interview_role_review_segments'",[schema])).rows[0].n,1)
  checks.push('new tenant schemas inherit the queue and durable enqueue trigger')
  assert.ok((await pool.query('SELECT to_regclass($1) AS name',[schema+'.interview_role_review_attempts'])).rows[0].name)
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid=($1||'.interview_role_review_jobs')::regclass AND tgname='track_interview_role_review_timing'",[schema])).rows[0].n,1)
  assert.ok((await pool.query('SELECT to_regclass($1) AS name',[existingSchema+'.interview_role_review_attempts'])).rows[0].name)
  checks.push('migration 0120 upgrades existing and new tenant audit tables and timing triggers; manual retries clear stale completion time')
  for (const name of ['public', existingSchema, schema]) {
    assert.equal((await pool.query("SELECT data_type FROM information_schema.columns WHERE table_schema=$1 AND table_name='interview_role_review_batches' AND column_name='plan'", [name])).rows[0]?.data_type, 'jsonb')
  }
  checks.push('migration 0121 persists frozen plans in public, existing and new enterprise schemas')
  const { roleReviewDiagnostics } = await load('interviews/semantic-role-diagnostics')
  const reader = await pool.connect()
  try {
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const report = await roleReviewDiagnostics(reader, f.org, 'public')
    assert.equal(report.ready, true)
    assert.ok(report.batches.length > 0)
    assert.ok(report.jobs.length > 0)
    assert.ok(report.requests.length > 0)
    assert.equal(report.latency.ended_to_ready_samples, 1)
    const other = await roleReviewDiagnostics(reader, existingOrg, 'public')
    assert.deepEqual(other.jobs, [])
    assert.deepEqual(other.batches, [])
    const tenantReport = await roleReviewDiagnostics(reader, f.org, schema)
    assert.equal(tenantReport.ready, true)
    await assert.rejects(reader.query("UPDATE interview_role_review_jobs SET status='completed'"), error => error.code === '25006')
    await reader.query('ROLLBACK')
  } finally { reader.release() }
  checks.push('diagnostics SQL runs read-only, aggregates actual batches and isolates public and tenant schemas')
  const diagnosticProfile = join(instance.directory, 'role-diagnostics.env')
  await writeFile(diagnosticProfile, '', { flag: 'wx' })
  const diagnosticEnv = { ...instance.env, DATABASE_URL: '', PGDATABASE: instance.database, TENANT_SCHEMA_ROUTING: 'off',
    INTERVIEW_ROLE_REVIEW_POLL: 'OFF', INTERVIEW_ROLE_REVIEW_ORGS: f.org }
  const commandReport = await runRoleDiagnostics({ envFile: diagnosticProfile, organizationId: f.org }, diagnosticEnv)
  assert.equal(commandReport.ready, true)
  assert.equal(commandReport.workerEnabled, false)
  assert.equal(commandReport.tenantAllowed, true)
  assert.ok(commandReport.batches.length > 0)
  const pausedReport = await runRoleDiagnostics({ envFile: diagnosticProfile, organizationId: f.org }, { ...diagnosticEnv, INTERVIEW_ROLE_REVIEW_ORGS: '' })
  assert.equal(pausedReport.tenantAllowed, false)
  assert.ok(!JSON.stringify(commandReport).includes('synthetic answer'))
  assert.ok(!JSON.stringify(commandReport).includes(instance.connection.password))
  checks.push('diagnostic command loads an explicit isolated profile, reports rollout switches and never exports transcript or credentials')
  const partialReader = await pool.connect()
  try {
    await partialReader.query('BEGIN')
    await partialReader.query("UPDATE interview_role_review_batches SET status='retry_wait',results='[ {\"id\":\"uncertain-test\",\"role\":\"unknown\",\"roleReview\":{\"status\":\"uncertain\"}} ]'::jsonb WHERE session_id=$1 AND active", [session.id])
    const partialProgress = await new SemanticRoleQueue(partialReader).progress(session.id)
    assert.ok(partialProgress.uncertain > 0)
    await partialReader.query('ROLLBACK')
  } finally { partialReader.release() }
  checks.push('genuine uncertainty in partially failed batches is counted without waiting for total batch success')
  console.log(JSON.stringify({passed:true,checks,calls,progress},null,2))
} finally { await pool?.end(); await admin.end(); await instance.stop() }
