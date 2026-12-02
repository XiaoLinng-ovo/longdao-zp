import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectRoot, startIsolatedPostgres } from './isolated-environment.mjs'

// Diagnostic only: a new cluster, synthetic transcripts and no network model.
// Regression assertions: appends and automatic labels must preserve completed work.
assert.ok(process.argv[2], 'Explicit isolated PostgreSQL binaries required')
const instance = await startIsolatedPostgres(process.argv[2])
const { Pool } = createRequire(join(projectRoot, 'apps/api/package.json'))('pg')
const admin = new Pool(instance.connection)
const previousAllowlist = process.env.INTERVIEW_ROLE_REVIEW_ORGS
let pool
const observations = []
try {
  assert.equal((await admin.query('SHOW cluster_name')).rows[0].cluster_name, instance.cluster)
  await admin.query('CREATE DATABASE "' + instance.database + '"')
  pool = new Pool({ ...instance.connection, database: instance.database, max: 4 })
  const load = name => import(pathToFileURL(join(projectRoot, 'apps/api/dist/src', name + '.js')).href)
  const { runMigrations } = await load('db/migrations')
  await runMigrations(pool, join(projectRoot, 'db/migrations'))
  const { SemanticRoleQueue } = await load('interviews/semantic-role-queue')
  const { SemanticRoleService } = await load('interviews/semantic-role-service')
  const { SemanticRoleReviewer, SEMANTIC_ROLE_PROMPT_VERSION } = await load('interviews/semantic-role-review')
  const { LiveInterviewSessionRepository } = await load('interviews/live-session-repository')
  const f = Object.fromEntries(['org', 'user', 'candidate', 'job', 'app'].map(key => [key, randomUUID()]))
  process.env.INTERVIEW_ROLE_REVIEW_ORGS = f.org
  await pool.query("INSERT INTO organizations(id,name,kind,service_status) VALUES($1,'progress-reproduction','test','enabled')", [f.org])
  await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'synthetic')", [f.user, f.user + '@example.invalid'])
  await pool.query('INSERT INTO organization_members(organization_id,user_id) VALUES($1,$2)', [f.org, f.user])
  await pool.query("INSERT INTO candidates(id,organization_id,candidate_no,name) VALUES($1,$2,$3,'synthetic')", [f.candidate, f.org, f.candidate])
  await pool.query("INSERT INTO jobs(id,organization_id,job_no,title,headcount) VALUES($1,$2,$3,'synthetic',1)", [f.job, f.org, f.job])
  await pool.query("INSERT INTO applications(id,organization_id,application_no,candidate_id,job_id,status) VALUES($1,$2,$3,$4,$5,'interviewing')", [f.app, f.org, f.app, f.candidate, f.job])
  const sessions = new LiveInterviewSessionRepository(pool), queue = new SemanticRoleQueue(pool)
  const modelKey = JSON.stringify(['https://synthetic.invalid/v1', 'test'])
  const makeTurns = (count, offset = 0, mixedSources = false) => Array.from({ length: count }, (_, index) => {
    const i = index + offset, trusted = mixedSources && i % 2 === 0
    return { id: randomUUID(), text: 'synthetic answer ' + i, speakerId: trusted ? 'microphone:single' : 'meeting:voice_0',
      role: trusted ? 'interviewer' : 'unknown', confidence: trusted ? 1 : .35,
      audioSource: trusted ? 'microphone' : 'meeting', startMs: i * 1000, endMs: i * 1000 + 900 }
  })
  const decision = (turn, confidence = .95) => ({ ...turn, role: 'candidate', confidence,
    roleReview: { method: 'semantic_context', status: 'inferred', executionStatus: 'succeeded', confidence,
      reason: 'synthetic', model: 'test', promptVersion: SEMANTIC_ROLE_PROMPT_VERSION } })
  async function createSession() {
    const interviewId = randomUUID()
    await pool.query(`INSERT INTO interviews(id,organization_id,application_id,interview_no,round,stage,type,title,participants,status)
      VALUES($1::uuid,$2,$3,$4,1,'initial','technical','synthetic','[]','scheduled')`, [interviewId, f.org, f.app, interviewId])
    const session = await sessions.create(interviewId, f.user)
    await pool.query('UPDATE interview_live_sessions SET organization_id=$2 WHERE id=$1', [session.id, f.org])
    return session.id
  }
  async function addLive(sessionId, turns) {
    await pool.query(`INSERT INTO interview_live_segments(id,session_id,speaker_id,role,role_confidence,text,start_ms,end_ms,audio_source,created_at)
      SELECT x.id,$1::uuid,x."speakerId",x.role,x.confidence,x.text,x."startMs",x."endMs",x."audioSource",now()-interval '20 seconds'
      FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,"speakerId" text,role text,confidence numeric,text text,"startMs" integer,"endMs" integer,"audioSource" text)`,
    [sessionId, JSON.stringify(turns)])
  }
  async function prepare(sessionId) {
    await pool.query("UPDATE interview_role_review_jobs SET available_at=now()+interval '1 day' WHERE session_id<>$1", [sessionId])
    await pool.query('UPDATE interview_role_review_jobs SET available_at=now() WHERE session_id=$1', [sessionId])
    const job = await queue.claim()
    assert.equal(job?.sessionId, sessionId)
    const prepared = await queue.prepare(job, await queue.load(job), modelKey)
    assert.ok(prepared)
    return { job, prepared }
  }
  async function point(label, sessionId) {
    const progress = await queue.progress(sessionId)
    const counts = (await pool.query(`SELECT count(*) FILTER(WHERE active)::int AS active,
      count(*) FILTER(WHERE NOT active)::int AS inactive FROM interview_role_review_batches WHERE session_id=$1`, [sessionId])).rows[0]
    const generation = Number((await pool.query('SELECT generation FROM interview_role_review_jobs WHERE session_id=$1', [sessionId])).rows[0].generation)
    const value = { label, ...progress, ...counts, generation }
    observations.push(value)
    console.log(JSON.stringify(value))
    return value
  }
  async function seedCompleted(sessionId, completed) {
    const { job, prepared } = await prepare(sessionId)
    const ids = new Set(prepared.snapshot.turns.filter(turn => turn.confidence !== 1).slice(0, completed).map(turn => turn.id))
    const registered = (await pool.query('SELECT plan FROM interview_role_review_batches WHERE session_id=$1 AND active', [sessionId])).rows
    const batches = registered.filter(row => row.plan.round === 0).map(({ plan: batch }) => {
      const results = batch.turns.filter(turn => ids.has(turn.id)).map(turn => decision(turn))
      return { key: batch.key, results, status: results.length === batch.turns.length ? 'succeeded' : 'pending' }
    })
    // Fast-forward synthetic checkpoints; publication and replanning use the real queue.
    await pool.query(`UPDATE interview_role_review_batches b SET results=x.results,status=x.status
      FROM jsonb_to_recordset($2::jsonb) AS x(key text,results jsonb,status text)
      WHERE b.session_id=$1 AND b.batch_key=x.key`, [sessionId, JSON.stringify(batches)])
    await queue.finish(job, prepared)
  }
  async function canonical(sessionId, turns) {
    const versionId = (await pool.query(`INSERT INTO interview_transcript_versions(session_id,content_fingerprint,turns,evidence,metadata)
      VALUES($1,$2,$3::jsonb,'[]','{}') RETURNING id`, [sessionId, randomUUID(), JSON.stringify(turns)])).rows[0].id
    await pool.query("UPDATE interview_live_sessions SET status='paused',ended_at=now(),corrected_transcript_version_id=$2 WHERE id=$1", [sessionId, versionId])
    await pool.query("UPDATE interview_transcript_postprocess_jobs SET status='completed' WHERE session_id=$1", [sessionId])
  }
  // Ordinary unconfirmed tail additions preserve early checkpoints.
  const growing = await createSession()
  await addLive(growing, makeTurns(600))
  await seedCompleted(growing, 598)
  assert.equal((await point('growth:598-of-600', growing)).completed, 598)
  await addLive(growing, makeTurns(100, 600))
  const growthPlan = await prepare(growing)
  const grown = await point('growth:append-100-before-processing', growing)
  assert.equal(grown.total, 700)
  assert.equal(grown.completed, 598)
  await queue.defer(growthPlan.job, growthPlan.prepared.batch?.key)
  await seedCompleted(growing, 670)
  await point('growth:670-of-700', growing)
  await addLive(growing, makeTurns(50, 700))
  const tail = await prepare(growing)
  await point('growth:append-50', growing)
  await queue.defer(tail.job, tail.prepared.batch?.key)
  await canonical(growing, makeTurns(750))
  const switched = await prepare(growing)
  assert.equal((await point('phase:canonical-start', growing)).completed, 0)
  await queue.defer(switched.job, switched.prepared.batch?.key)

  // Confirmed-source additions must not rotate historical batch context.
  const anchors = await createSession()
  await addLive(anchors, makeTurns(600, 0, true))
  await seedCompleted(anchors, 298)
  const anchorBefore = await point('anchors:near-completion', anchors)
  await addLive(anchors, makeTurns(1, 600, true))
  const rotated = await prepare(anchors)
  const anchorAfter = await point('anchors:one-new-trusted-segment', anchors)
  assert.equal(anchorAfter.inactive, anchorBefore.inactive)
  assert.equal(anchorAfter.completed, 599)
  await queue.defer(rotated.job, rotated.prepared.batch?.key)
  await seedCompleted(anchors, 290)
  await point('anchors:processed-again', anchors)
  await addLive(anchors, makeTurns(2, 601, true))
  const rotatedAgain = await prepare(anchors)
  assert.equal((await point('anchors:another-trusted-segment', anchors)).completed, 592)
  await queue.defer(rotatedAgain.job, rotatedAgain.prepared.batch?.key)

  // AI confidence=1 on a single-source ID must not create a trusted anchor.
  const automatic = await createSession()
  await canonical(automatic, makeTurns(750).map(turn => ({ ...turn, speakerId: 'meeting:single' })))
  await seedCompleted(automatic, 670)
  await point('automatic:670-of-750', automatic)
  const next = await prepare(automatic)
  assert.ok(next.prepared.batch)
  await queue.finish(next.job, next.prepared, next.prepared.batch.turns.map(turn => decision(turn, 1)))
  const publishedAutomatic = await point('automatic:published-confidence-one', automatic)
  const replanned = await prepare(automatic)
  const automaticReset = await point('automatic:next-claim', automatic)
  assert.equal(automaticReset.completed, publishedAutomatic.completed)
  assert.ok(automaticReset.completed >= 670)
  assert.equal(automaticReset.inactive, 0)
  await queue.defer(replanned.job, replanned.prepared.batch?.key)

  // New transcripts arriving while inference is in flight cannot revoke the claim.
  const inFlight = await createSession()
  await addLive(inFlight, makeTurns(8))
  const running = await prepare(inFlight)
  await addLive(inFlight, makeTurns(5, 8))
  await queue.finish(running.job, running.prepared, running.prepared.batch.turns.map(turn => decision(turn)))
  assert.equal((await point('in-flight:append-before-commit', inFlight)).completed, 8)
  const remaining = await prepare(inFlight)
  assert.equal(remaining.prepared.batch.turns.length, 5)
  await queue.finish(remaining.job, remaining.prepared, remaining.prepared.batch.turns.map(turn => decision(turn)))
  assert.equal((await queue.progress(inFlight)).completed, 13)

  // Unchanged canonical evidence can reuse checkpoints even when turn IDs change.
  const reusable = await createSession(), reusableTurns = makeTurns(16)
  await addLive(reusable, reusableTurns)
  await seedCompleted(reusable, 16)
  await canonical(reusable, reusableTurns.map(turn => ({ ...turn, id: 'turn-' + turn.id, evidenceIds: ['live:' + turn.id] })))
  const reused = await prepare(reusable)
  assert.equal(reused.prepared.batch, undefined)
  await queue.finish(reused.job, reused.prepared)
  assert.equal((await point('canonical:reuse-exact-evidence', reusable)).completed, 16)

  // Small live tails wait; their real creation time, not each poll time, bounds the delay.
  const waiting = await createSession()
  await addLive(waiting, makeTurns(4))
  await pool.query('UPDATE interview_live_segments SET created_at=now() WHERE session_id=$1', [waiting])
  const collecting = await prepare(waiting)
  assert.equal(collecting.prepared.batch, undefined)
  assert.ok(collecting.prepared.waitUntil > Date.now())
  await queue.finish(collecting.job, collecting.prepared)
  assert.equal((await queue.progress(waiting)).status, 'pending')
  await pool.query("UPDATE interview_live_segments SET created_at=now()-interval '11 seconds' WHERE session_id=$1", [waiting])
  const expired = await prepare(waiting)
  assert.equal(expired.prepared.batch.turns.length, 4)
  await queue.finish(expired.job, expired.prepared, expired.prepared.batch.turns.map(turn => decision(turn)))
  assert.equal((await point('collection:deadline-flush', waiting)).completed, 4)
  // A fixed canonical snapshot finishes without retries or self-enqueue.
  const stable = await createSession()
  await canonical(stable, makeTurns(750))
  let requests = 0
  const targetRequests = new Map()
  const reviewer = new SemanticRoleReviewer(async (_url, init) => {
    requests++
    const input = JSON.parse(JSON.parse(init.body).messages[1].content)
    const turns = input.turnsToReview.map((turn, index) => {
      targetRequests.set(turn.turnId, (targetRequests.get(turn.turnId) ?? 0) + 1)
      return { turnId: turn.turnId, role: index % 3 ? 'candidate' : 'unknown', confidence: index % 3 ? .95 : .3, mixed: false, reason: 'synthetic' }
    })
    return Response.json({ choices: [{ message: { content: JSON.stringify({ turns }) } }] })
  })
  const service = new SemanticRoleService(queue, async () => ({ OPENAI_BASE_URL: 'https://synthetic.invalid/v1', OPENAI_MODEL: 'test', OPENAI_API_KEY: 'synthetic' }), reviewer, async (_env, action) => action())
  const generationBefore = Number((await pool.query('SELECT generation FROM interview_role_review_jobs WHERE session_id=$1', [stable])).rows[0].generation)
  try {
    await pool.query("UPDATE interview_role_review_jobs SET available_at=now()+interval '1 day' WHERE session_id<>$1", [stable])
    for (let i = 0; i < 100; i++) {
      await pool.query('UPDATE interview_role_review_jobs SET available_at=now() WHERE session_id=$1', [stable])
      await service.processPending()
      if ((await queue.progress(stable)).status === 'completed') break
    }
  } finally { await service.close() }
  const stableResult = await point('stable:completed-including-uncertainty', stable)
  assert.equal(stableResult.status, 'completed')
  assert.equal(stableResult.completed, 750)
  assert.equal(stableResult.pending, 0)
  assert.ok(stableResult.uncertain > 0)
  assert.equal(stableResult.generation, generationBefore)
  assert.ok(requests >= 94 && requests <= 98)
  assert.equal(targetRequests.size, 750)
  assert.ok([...targetRequests.values()].every(count => count <= 2))
  assert.ok([...targetRequests.values()].filter(count => count === 2).length <= 4)
  console.log(JSON.stringify({ isolated: true, externalModelRequests: 0, simulatedModelRequests: requests,
    fixedInputTerminates: true, rotatingAnchorsPreserveOldWork: true,
    automaticConfidenceOnePreservesOldWork: true, liveToCanonicalHasExplicitPhase: true,
    observations }, null, 2))
} finally {
  if (previousAllowlist === undefined) delete process.env.INTERVIEW_ROLE_REVIEW_ORGS
  else process.env.INTERVIEW_ROLE_REVIEW_ORGS = previousAllowlist
  await pool?.end()
  await admin.end()
  await instance.stop()
}
