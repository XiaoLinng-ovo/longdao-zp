import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, copyFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listMigrationFiles } from '../packages/database-readiness/index.js'
import { projectRoot as root, startIsolatedPostgres } from './isolated-environment.mjs'

assert.ok(process.argv[2], 'Explicit isolated PostgreSQL bin directory required; business database fallback is forbidden')
const instance = await startIsolatedPostgres(process.argv[2])
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, instance.env, { NODE_ENV: 'test' })
const require = createRequire(join(root, 'apps/api/package.json'))
require(join(root, 'scripts/isolated-network-guard.cjs'))
const { Pool } = require('pg')
const admin = new Pool(instance.connection)
const load = file => import(pathToFileURL(join(root, 'apps/api/dist/src', file + '.js')).href)
let pool, created = false
try {
  assert.match(instance.database, /^closure_verify_[a-f0-9]{32}$/)
  await admin.query('CREATE DATABASE "' + instance.database + '"'); created = true
  pool = new Pool({ ...instance.connection, database: instance.database, max: 8 })
  const { runMigrations } = await load('db/migrations')
  const directory = join(root, 'db/migrations'), baseline = join(instance.directory, 'baseline')
  await mkdir(baseline)
  for (const file of await listMigrationFiles(directory)) if (file.version < '0122') await copyFile(file.path, join(baseline, file.name))
  await runMigrations(pool, baseline)
  const fixture = async name => {
    const organizationId = randomUUID(), ownerUserId = randomUUID()
    await pool.query("INSERT INTO public.organizations(id,name,kind,service_status) VALUES($1,$2,'test','enabled')", [organizationId, name])
    await pool.query('INSERT INTO public.users(id,email,display_name,is_active) VALUES($1,$2,$3,true)', [ownerUserId, ownerUserId + '@example.invalid', name])
    await pool.query("INSERT INTO public.organization_members(organization_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, ownerUserId])
    const schema = (await pool.query('SELECT public.initialize_organization_schema($1) AS name', [organizationId])).rows[0].name
    return { organizationId, ownerUserId, schema }
  }
  const a = await fixture('channel-existing-tenant')
  await runMigrations(pool, directory)
  const b = await fixture('channel-new-tenant')
  for (const tenant of [a, b]) {
    assert.equal((await pool.query('SELECT public.organization_schema_structure_ready($1) AS ready', [tenant.organizationId])).rows[0].ready, true)
    for (const table of ['channel_browser_connections', 'channel_batch_runs', 'channel_batch_accounts', 'channel_job_bindings', 'channel_publication_drafts', 'channel_publication_executions']) {
      assert.ok((await pool.query('SELECT to_regclass($1) AS relation', [tenant.schema + '.' + table])).rows[0].relation)
    }
  }
  console.log('PASS existing and newly initialized tenant schemas include the channel foundation')

  const { ChannelFoundationStore } = await load('integrations/channels/automation/foundation-store')
  const { channelBatchSlot, dueChannelBatchSlots } = await load('integrations/channels/automation/batch-plan')
  const storeA = new ChannelFoundationStore(pool, a.organizationId, a.ownerUserId)
  const storeB = new ChannelFoundationStore(pool, b.organizationId, b.ownerUserId)
  const connectionA = await storeA.createConnection('boss', 'Personal BOSS account')
  const connectionB = await storeB.createConnection('boss', 'Personal BOSS account')
  assert.equal(connectionA.status, 'login_required'); assert.equal(connectionA.automationEnabled, false)
  assert.equal(connectionA.revision, 1)
  assert.deepEqual((await storeA.listConnections()).map(value => value.id), [connectionA.id])
  await assert.rejects(storeA.getConnection(connectionB.id), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(storeB.getConnection(connectionA.id), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(storeA.createConnection('boss', ''), /CHANNEL_CONNECTION_INPUT_INVALID/)

  const otherUser = randomUUID()
  await pool.query('INSERT INTO public.users(id,email,display_name,is_active) VALUES($1,$2,$3,true)', [otherUser, otherUser + '@example.invalid', 'other HR'])
  await pool.query("INSERT INTO public.organization_members(organization_id,user_id,role) VALUES($1,$2,'member')", [a.organizationId, otherUser])
  const other = new ChannelFoundationStore(pool, a.organizationId, otherUser)
  assert.deepEqual(await other.listConnections(), [])
  const unused = await storeA.createConnection('boss', 'Unused test connection')
  assert.equal((await storeA.listConnectionPage()).items.find(row => row.id === unused.id).canDelete, true)
  await assert.rejects(other.deleteUnusedConnection(unused.id, unused.revision), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(storeA.deleteUnusedConnection(unused.id, unused.revision + 1), { code: 'CHANNEL_CONNECTION_CONFLICT' })
  await storeA.deleteUnusedConnection(unused.id, unused.revision)
  await assert.rejects(storeA.getConnection(unused.id), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(other.getConnection(connectionA.id), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(other.updateConnection(connectionA.id, 1, { kind: 'disable' }), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(storeB.updateConnection(connectionA.id, 1, { kind: 'rename', label: 'cross-tenant' }), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  const updates = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
    storeA.updateConnection(connectionA.id, 1, { kind: 'rename', label: 'HR-' + index })))
  assert.equal(updates.filter(result => result.status === 'fulfilled').length, 1)
  assert.ok(updates.filter(result => result.status === 'rejected').every(result => result.reason.code === 'CHANNEL_CONNECTION_CONFLICT'))
  const disabled = await storeA.updateConnection(connectionA.id, 2, { kind: 'disable' })
  assert.equal(disabled.status, 'disabled'); assert.equal(disabled.automationEnabled, false)
  await assert.rejects(storeA.updateConnection(connectionA.id, 2, { kind: 'enable' }), { code: 'CHANNEL_CONNECTION_CONFLICT' })
  const restored = await storeA.updateConnection(connectionA.id, 3, { kind: 'enable' })
  assert.equal(restored.status, 'login_required'); assert.equal(restored.automationEnabled, false)
  await pool.query(`UPDATE ${a.schema}.channel_browser_connections SET status='running' WHERE id=$1`, [connectionA.id])
  assert.equal((await storeA.listConnectionPage()).items.find(row => row.id === connectionA.id).loginRecoveryRequired, true)
  await assert.rejects(storeA.deleteUnusedConnection(connectionA.id, 4), { code: 'CHANNEL_CONNECTION_CONFLICT' })
  await assert.rejects(storeA.updateConnection(connectionA.id, 4, { kind: 'disable' }), { code: 'CHANNEL_CONNECTION_CONFLICT' })
  await pool.query(`UPDATE ${a.schema}.channel_browser_connections SET status='login_required' WHERE id=$1`, [connectionA.id])
  console.log('PASS eight concurrent edits accept only one revision; account lifecycle cannot fake ready state or stop a running browser')

  const { PostgresChannelLoginStore } = await load('integrations/channels/automation/login-store')
  const { ChannelCredentialCipher } = await load('integrations/channels/automation/credential-cipher')
  const loginStore = new PostgresChannelLoginStore(pool), runtimeId = randomUUID()
  const scopeA = { organizationId: a.organizationId, ownerUserId: a.ownerUserId, provider: 'boss', connectionId: connectionA.id }
  const scopeB = { organizationId: b.organizationId, ownerUserId: b.ownerUserId, provider: 'boss', connectionId: connectionB.id }
  const loginAttempts = await Promise.allSettled(Array.from({ length: 8 }, () => loginStore.acquire(scopeA, 4, randomUUID(), runtimeId, 2)))
  const accepted = loginAttempts.filter(item => item.status === 'fulfilled')
  assert.equal(accepted.length, 1)
  assert.ok(loginAttempts.filter(item => item.status === 'rejected').every(item => item.reason.code === 'CHANNEL_CONNECTION_CONFLICT'))
  const claimA = accepted[0].value
  const claimB = await loginStore.acquire(scopeB, 1, randomUUID(), runtimeId, 2)
  await loginStore.assertActive(scopeB, claimB.sessionId, runtimeId)
  await pool.query(`UPDATE ${b.schema}.channel_browser_connections SET revision=revision+1 WHERE id=$1`, [connectionB.id])
  await assert.rejects(loginStore.assertActive(scopeB, claimB.sessionId, runtimeId), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await pool.query(`UPDATE ${b.schema}.channel_browser_connections SET revision=revision-1 WHERE id=$1`, [connectionB.id])
  const third = await other.createConnection('boss', 'Other HR login')
  const scopeOther = { ...scopeA, ownerUserId: otherUser, connectionId: third.id }
  await assert.rejects(loginStore.acquire(scopeOther, 1, randomUUID(), randomUUID(), 2), { code: 'CHANNEL_LOGIN_CAPACITY' })
  await assert.rejects(loginStore.assertActive(scopeA, claimB.sessionId, runtimeId), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await loginStore.finish(scopeA, claimA.sessionId, randomUUID(), null)
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_login_runtime_claims')).rows[0].count, 2)
  await pool.query("UPDATE public.channel_login_runtime_claims SET expires_at=clock_timestamp()-interval '1 minute' WHERE session_id=$1", [claimA.sessionId])
  await loginStore.recovery(scopeA, claimA.sessionId, runtimeId)
  await assert.rejects(loginStore.acquire(scopeOther, 1, randomUUID(), runtimeId, 2), { code: 'CHANNEL_LOGIN_CAPACITY' })
  await assert.rejects(loginStore.assertActive(scopeA, claimA.sessionId, runtimeId), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await loginStore.finish(scopeA, claimA.sessionId, runtimeId, null)
  const cipher = new ChannelCredentialCipher(new Map([['isolated-test', Buffer.alloc(32, 9)]]), 'isolated-test')
  const encrypted = cipher.seal(scopeB, 1, Buffer.from('{"cookies":[],"origins":[],"marker":"private-state-only"}'))
  await assert.rejects(loginStore.checkpoint(scopeA, claimB.sessionId, runtimeId, 0, encrypted), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await assert.rejects(loginStore.checkpoint(scopeB, claimB.sessionId, randomUUID(), 0, encrypted), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await assert.rejects(loginStore.checkpoint({ ...scopeB, provider: 'liepin' }, claimB.sessionId, runtimeId, 0, encrypted), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await assert.rejects(loginStore.checkpoint(scopeB, claimB.sessionId, runtimeId, 1, encrypted), { code: 'CHANNEL_LOGIN_CHECKPOINT_INVALID' })
  await loginStore.checkpoint(scopeB, claimB.sessionId, runtimeId, 0, encrypted)
  await loginStore.assertActive(scopeB, claimB.sessionId, runtimeId)
  assert.equal((await storeB.getConnection(connectionB.id)).status, 'running')
  assert.deepEqual((await pool.query(`SELECT credential_envelope FROM ${b.schema}.channel_browser_connections WHERE id=$1`, [connectionB.id])).rows[0].credential_envelope, encrypted)
  await loginStore.checkpoint(scopeB, claimB.sessionId, runtimeId, 0, encrypted)
  const conflicting = cipher.seal(scopeB, 1, Buffer.from('{"cookies":[],"origins":[],"marker":"not-the-same-checkpoint"}'))
  await assert.rejects(loginStore.checkpoint(scopeB, claimB.sessionId, runtimeId, 0, conflicting), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await loginStore.finish(scopeB, claimB.sessionId, runtimeId, null)
  const bAfterLogin = await storeB.getConnection(connectionB.id)
  assert.equal(bAfterLogin.status, 'session_saved'); assert.equal(bAfterLogin.automationEnabled, false)
  assert.equal(JSON.stringify(bAfterLogin).includes('credential'), false)
  const restoredClaim = await loginStore.acquire(scopeB, bAfterLogin.revision, randomUUID(), runtimeId, 2)
  assert.equal(restoredClaim.credentialRevision, 1)
  assert.match(cipher.open(scopeB, 1, restoredClaim.credentialEnvelope).toString(), /private-state-only/)
  assert.equal(JSON.stringify(restoredClaim.credentialEnvelope).includes('private-state-only'), false)
  await loginStore.finish(scopeB, restoredClaim.sessionId, runtimeId, null)
  assert.equal((await storeB.getConnection(connectionB.id)).status, 'session_saved')
  assert.deepEqual((await pool.query(`SELECT credential_envelope FROM ${b.schema}.channel_browser_connections WHERE id=$1`, [connectionB.id])).rows[0].credential_envelope, encrypted)
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_login_runtime_claims')).rows[0].count, 0)
  console.log('PASS database login admission serializes accounts, bounds global capacity, retains expired/uncertain claims and restores only encrypted unverified state')
  console.log('PASS default connections stay disabled and cross-enterprise/cross-user reads are rejected')

  const saveClaim = await loginStore.acquire(scopeB, (await storeB.getConnection(connectionB.id)).revision, randomUUID(), runtimeId, 2)
  const snapshot = cipher.seal(scopeB, 2, Buffer.from('{"format":"desktop-profile-v1","archive":"synthetic-only"}'))
  await assert.rejects(loginStore.finish(scopeB, saveClaim.sessionId, randomUUID(), snapshot), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await pool.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2', [b.organizationId, b.ownerUserId])
  await assert.rejects(loginStore.finish(scopeB, saveClaim.sessionId, runtimeId, snapshot), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  await pool.query('UPDATE public.organization_members SET is_active=true WHERE organization_id=$1 AND user_id=$2', [b.organizationId, b.ownerUserId])
  await loginStore.assertActive(scopeB, saveClaim.sessionId, runtimeId)
  await loginStore.finish(scopeB, saveClaim.sessionId, runtimeId, snapshot)
  await loginStore.finish(scopeB, saveClaim.sessionId, runtimeId, snapshot)
  await assert.rejects(loginStore.finish(scopeB, saveClaim.sessionId, runtimeId,
    cipher.seal(scopeB, 2, Buffer.from('different snapshot'))), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
  assert.equal((await storeB.getConnection(connectionB.id)).status, 'session_saved')
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_login_runtime_claims')).rows[0].count, 0)
  console.log('PASS desktop profile finalization is fenced, membership-checked, atomic and idempotent only for the same envelope')

  await assert.rejects(pool.query(`INSERT INTO ${a.schema}.channel_browser_connections(organization_id,owner_user_id,provider,label)
    VALUES($1,$2,'boss','cross-tenant')`, [b.organizationId, b.ownerUserId]), { code: '23514' })
  await assert.rejects(pool.query(`INSERT INTO ${a.schema}.channel_browser_connections(organization_id,owner_user_id,provider,label)
    VALUES($1,$2,'boss','cross-owner')`, [a.organizationId, b.ownerUserId]), { code: '23503' })

  const slot = dueChannelBatchSlots(new Date())[0] ?? channelBatchSlot('2030-12-03', 'request_resume')
  const runs = await Promise.all(Array.from({ length: 16 }, () => storeA.registerBatch(slot)))
  assert.equal(new Set(runs.map(run => run.id)).size, 1)
  assert.ok(runs.every(run => run.accountCount === 0))
  const runA = runs[0]
  const runB = await storeB.registerBatch(slot)
  assert.notEqual(runA.id, runB.id)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${a.schema}.channel_batch_runs`)).rows[0].count, 1)

  await assert.rejects(pool.query(`INSERT INTO ${a.schema}.channel_batch_accounts
    (organization_id,batch_id,connection_id,owner_user_id,connection_revision) VALUES($1,$2,$3,$4,1)`,
  [a.organizationId, runA.id, connectionA.id, otherUser]), { code: '23503' })
  await assert.rejects(pool.query(`INSERT INTO ${a.schema}.channel_batch_accounts
    (organization_id,batch_id,connection_id,owner_user_id,connection_revision) VALUES($1,$2,$3,$4,1)`,
  [a.organizationId, runB.id, connectionA.id, a.ownerUserId]), { code: '23503' })
  console.log('PASS concurrent batch registration is idempotent and composite foreign keys prevent account/batch ownership mixing')

  const { ChannelJobBindingStore } = await load('integrations/channels/automation/job-binding-store')
  const job = async tenant => (await pool.query(`INSERT INTO ${tenant.schema}.jobs
    (job_no,title,status,headcount,organization_id) VALUES($1,'Mapping fixture','draft',1,$2) RETURNING id`,
  ['JOB-' + randomUUID(), tenant.organizationId])).rows[0].id
  const jobA = await job(a), nextJobA = await job(a), jobB = await job(b)
  const bindingScopeA = { organizationId: a.organizationId, ownerUserId: a.ownerUserId, connectionId: connectionA.id, provider: 'boss' }
  const bindingsA = new ChannelJobBindingStore(pool, bindingScopeA)
  const bindingsB = new ChannelJobBindingStore(pool, { organizationId: b.organizationId, ownerUserId: b.ownerUserId, connectionId: connectionB.id, provider: 'boss' })
  const policy = { version: 1, experience: { kind: 'minimum', minimumMonths: 24 }, minimumEducation: 'bachelor' }
  const input = { jobId: jobA, externalJobId: 'external-job-1', filterPolicy: policy }
  const concurrentBindings = await Promise.all(Array.from({ length: 8 }, () => bindingsA.record(input)))
  assert.equal(new Set(concurrentBindings.map(row => row.id)).size, 1)
  assert.equal((await bindingsA.resolve(input.externalJobId)).jobId, jobA)
  await assert.rejects(bindingsA.record({ ...input, jobId: nextJobA }), { code: 'CHANNEL_JOB_BINDING_CONFLICT' })
  await assert.rejects(bindingsA.record({ ...input, filterPolicy: { ...policy, version: 2 } }), { code: 'CHANNEL_JOB_BINDING_CONFLICT' })
  await assert.rejects(bindingsA.record({ ...input, jobId: jobB, externalJobId: 'cross-company' }), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  await assert.rejects(bindingsB.resolve(input.externalJobId), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  const bindingOther = new ChannelJobBindingStore(pool, { ...bindingScopeA, ownerUserId: otherUser })
  await assert.rejects(bindingOther.resolve(input.externalJobId), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  const ownOther = new ChannelJobBindingStore(pool, { ...bindingScopeA, ownerUserId: otherUser, connectionId: third.id })
  await ownOther.record({ ...input, jobId: nextJobA })
  assert.equal((await ownOther.resolve(input.externalJobId)).jobId, nextJobA)
  assert.equal((await bindingsA.resolve(input.externalJobId)).jobId, jobA)
  await assert.rejects(bindingsA.resolve('missing-job'), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  const evidence = { experience: { state: 'known', value: { minimumMonths: 36, maximumMonths: 36 }, source: 'fixture' },
    education: { state: 'known', value: { level: 'bachelor', completed: true }, source: 'fixture' }, graduate: { state: 'unknown', source: 'fixture' } }
  assert.equal((await bindingsA.assess(input.externalJobId, evidence)).screening.decision, 'eligible')
  assert.equal((await bindingsA.assess(input.externalJobId, { ...evidence, education: { state: 'unknown', source: 'fixture' } })).screening.decision, 'needs_review')
  assert.equal((await bindingsA.assess(input.externalJobId, { ...evidence, experience: { state: 'known', value: { minimumMonths: 12, maximumMonths: 12 }, source: 'fixture' } })).screening.decision, 'ineligible')
  await assert.rejects(pool.query(`DELETE FROM ${a.schema}.jobs WHERE id=$1`, [jobA]), { code: '23503' })
  await bindingsB.record({ ...input, jobId: jobB })
  assert.deepEqual(await bindingsB.listForJob(jobB), [input.externalJobId])
  await assert.rejects(bindingsB.removeForJob(jobA, input.externalJobId), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  await bindingsB.removeForJob(jobB, input.externalJobId)
  assert.deepEqual(await bindingsB.listForJob(jobB), [])
  await bindingsB.record({ ...input, jobId: jobB })
  await pool.query(`UPDATE ${b.schema}.channel_browser_connections SET status='disabled' WHERE id=$1`, [connectionB.id])
  await assert.rejects(bindingsB.resolve(input.externalJobId), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  await pool.query(`UPDATE ${b.schema}.channel_browser_connections SET status='login_required' WHERE id=$1`, [connectionB.id])
  await pool.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2', [b.organizationId, b.ownerUserId])
  await assert.rejects(bindingsB.resolve(input.externalJobId), { code: 'CHANNEL_JOB_BINDING_NOT_FOUND' })
  await pool.query('UPDATE public.organization_members SET is_active=true WHERE organization_id=$1 AND user_id=$2', [b.organizationId, b.ownerUserId])
  console.log('PASS exact account/job mapping, concurrent idempotency, immutable policies, revoked access and hard screening')
  const used = await storeB.getConnection(connectionB.id)
  await assert.rejects(storeB.deleteUnusedConnection(connectionB.id, used.revision), { code: 'CHANNEL_CONNECTION_HAS_HISTORY' })

  const { ChannelPublicationStore } = await load('integrations/channels/automation/publication-store')
  const publications = new ChannelPublicationStore(pool, a.organizationId, a.ownerUserId)
  const otherPublications = new ChannelPublicationStore(pool, a.organizationId, otherUser)
  const foreignPublications = new ChannelPublicationStore(pool, b.organizationId, b.ownerUserId)
  const publicationInput = { connectionId: connectionA.id, expectedRevision: 0, expectedSourceHash: 'a'.repeat(64),
    content: { title: 'Draft fixture', description: 'Private draft', location: '', salaryMin: null, salaryMax: null,
      salaryMonths: 12, education: 'any', experience: 'any', employmentType: 'full_time', recruitmentType: null, phoneExchangeAssistant: 'disabled' } }
  const creations = await Promise.allSettled(Array.from({ length: 8 }, () => publications.save(jobA, publicationInput)))
  assert.equal(creations.filter(item => item.status === 'fulfilled').length, 1)
  assert.ok(creations.filter(item => item.status === 'rejected').every(item => item.reason.code === 'CHANNEL_PUBLICATION_CONFLICT'))
  const firstDraft = (await publications.list(jobA))[0]
  assert.equal(firstDraft.status, 'draft'); assert.equal(firstDraft.revision, 1)
  const edits = await Promise.allSettled(Array.from({ length: 8 }, () => publications.save(jobA, { ...publicationInput, expectedRevision: 1 })))
  assert.equal(edits.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal((await publications.list(jobA))[0].revision, 2)
  for (const [expectedRevision, phoneExchangeAssistant] of [[2, 'requested'], [3, 'disabled']]) {
    await publications.save(jobA, { ...publicationInput, expectedRevision,
      content: { ...publicationInput.content, phoneExchangeAssistant } })
    const restored = (await publications.list(jobA))[0]
    assert.equal(restored.content.phoneExchangeAssistant, phoneExchangeAssistant)
    assert.equal(restored.revision, expectedRevision + 1)
    const recreatedStore = new ChannelPublicationStore(pool, a.organizationId, a.ownerUserId)
    assert.equal((await recreatedStore.list(jobA))[0].content.phoneExchangeAssistant, phoneExchangeAssistant)
  }
  assert.deepEqual(await otherPublications.list(jobA), [])
  assert.deepEqual(await foreignPublications.list(jobA), [])
  await assert.rejects(otherPublications.save(jobA, publicationInput), { code: 'CHANNEL_PUBLICATION_NOT_FOUND' })
  await assert.rejects(publications.save(jobB, publicationInput), { code: 'CHANNEL_PUBLICATION_NOT_FOUND' })
  await assert.rejects(publications.save(jobA, { ...publicationInput, expectedRevision: 99 }), { code: 'CHANNEL_PUBLICATION_CONFLICT' })
  for (const status of ['disabled', 'running']) {
    await pool.query(`UPDATE ${a.schema}.channel_browser_connections SET status=$2 WHERE id=$1`, [connectionA.id, status])
    await assert.rejects(publications.save(jobA, { ...publicationInput, expectedRevision: 4 }), { code: 'CHANNEL_PUBLICATION_CONFLICT' })
  }
  await pool.query(`UPDATE ${a.schema}.channel_browser_connections SET status='login_required' WHERE id=$1`, [connectionA.id])
  await pool.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2', [a.organizationId, a.ownerUserId])
  assert.deepEqual(await publications.list(jobA), [])
  await assert.rejects(publications.save(jobA, { ...publicationInput, expectedRevision: 4 }), { code: 'CHANNEL_PUBLICATION_NOT_FOUND' })
  await pool.query('UPDATE public.organization_members SET is_active=true WHERE organization_id=$1 AND user_id=$2', [a.organizationId, a.ownerUserId])
  const deleteJob = await job(a)
  await publications.save(deleteJob, publicationInput)
  await pool.query(`DELETE FROM ${a.schema}.jobs WHERE id=$1`, [deleteJob])
  assert.deepEqual(await publications.list(deleteJob), [])
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${a.schema}.job_channel_publications`)).rows[0].count, 0)
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_publication_drafts')).rows[0].count, 0)
  console.log('PASS publication draft create/edit concurrency, tenant/owner isolation, revoked access, disabled/running rejection and no publication side effects')

  const { ChannelPublicationExecutionStore } = await load('integrations/channels/automation/publication-execution-store')
  const executions = new ChannelPublicationExecutionStore(pool, a.organizationId, a.ownerUserId)
  const foreignExecutions = new ChannelPublicationExecutionStore(pool, b.organizationId, b.ownerUserId)
  const otherExecutions = new ChannelPublicationExecutionStore(pool, a.organizationId, otherUser)
  const connectionRevision = (await pool.query(`SELECT revision FROM ${a.schema}.channel_browser_connections WHERE id=$1`, [connectionA.id])).rows[0].revision
  const executionAttempts = await Promise.allSettled(Array.from({ length: 8 }, () => executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), connectionRevision)))
  assert.equal(executionAttempts.filter(item => item.status === 'fulfilled').length, 1)
  let execution = executionAttempts.find(item => item.status === 'fulfilled').value
  assert.deepEqual(await foreignExecutions.list(jobA), []); assert.deepEqual(await otherExecutions.list(jobA), [])
  await assert.rejects(foreignExecutions.get(jobA, execution.id), { code: 'CHANNEL_PUBLICATION_EXECUTION_NOT_FOUND' })
  const reservation = await loginStore.acquire(scopeA, connectionRevision, randomUUID(), runtimeId, 2)
  execution = await executions.transition(jobA, execution.id, execution.revision, ['opening'], { state: 'waiting_login', sessionId: reservation.sessionId })
  const platformSnapshot = { identity: { 招聘者: 'synthetic', 公司名称: 'synthetic' }, fields: { 职位名称: 'Draft fixture' }, assistant: 'disabled', warnings: [] }
  execution = await executions.transition(jobA, execution.id, execution.revision, ['waiting_login'],
    { state: 'awaiting_confirmation', snapshot: platformSnapshot, confirmationDigest: 'b'.repeat(64) })
  await assert.rejects(executions.transition(jobA, execution.id, execution.revision, ['awaiting_confirmation'], { state: 'submitting' }, 'c'.repeat(64)), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  await pool.query(`UPDATE ${a.schema}.channel_publication_executions SET confirmation_expires_at=now()-interval '1 second' WHERE id=$1`, [execution.id])
  await assert.rejects(executions.transition(jobA, execution.id, execution.revision, ['awaiting_confirmation'], { state: 'submitting' }, 'b'.repeat(64)), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  await pool.query(`UPDATE ${a.schema}.channel_publication_executions SET confirmation_expires_at=now()+interval '60 seconds' WHERE id=$1`, [execution.id])
  await pool.query(`UPDATE ${a.schema}.channel_publication_drafts SET revision=5 WHERE job_id=$1`, [jobA])
  await assert.rejects(executions.transition(jobA, execution.id, execution.revision, ['awaiting_confirmation'], { state: 'submitting' }, 'b'.repeat(64)), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  await pool.query(`UPDATE ${a.schema}.channel_publication_drafts SET revision=4 WHERE job_id=$1`, [jobA])
  await pool.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2', [a.organizationId, a.ownerUserId])
  await assert.rejects(executions.transition(jobA, execution.id, execution.revision, ['awaiting_confirmation'], { state: 'submitting' }, 'b'.repeat(64)), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  await pool.query('UPDATE public.organization_members SET is_active=true WHERE organization_id=$1 AND user_id=$2', [a.organizationId, a.ownerUserId])
  const confirmations = await Promise.allSettled(Array.from({ length: 8 }, () => executions.transition(jobA, execution.id, execution.revision, ['awaiting_confirmation'], { state: 'submitting' }, 'b'.repeat(64))))
  assert.equal(confirmations.filter(item => item.status === 'fulfilled').length, 1)
  execution = confirmations.find(item => item.status === 'fulfilled').value
  const reconstructed = new ChannelPublicationExecutionStore(pool, a.organizationId, a.ownerUserId)
  assert.equal((await reconstructed.get(jobA, execution.id)).state, 'submitting')
  await assert.rejects(executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), connectionRevision), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  execution = await executions.transition(jobA, execution.id, execution.revision, ['submitting'], { state: 'unknown', reason: 'Synthetic lost response' })
  assert.deepEqual(execution.snapshot, platformSnapshot)
  assert.equal(execution.confirmationDigest, null)
  await loginStore.finish(scopeA, reservation.sessionId, runtimeId, null)
  const nextRevision = (await pool.query(`SELECT revision FROM ${a.schema}.channel_browser_connections WHERE id=$1`, [connectionA.id])).rows[0].revision
  await assert.rejects(executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), nextRevision), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_publication_executions')).rows[0].count, 0)
  console.log('PASS durable execution/confirmation concurrency, tenant and revoked-member isolation, expiry, draft fencing and crash/unknown replay prevention; no platform requests')

  const previous = { id: execution.id, revision: execution.revision, platformChecked: true }
  await assert.rejects(executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), nextRevision, { ...previous, revision: previous.revision + 1 }), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  await assert.rejects(executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), nextRevision + 1, previous), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  assert.equal((await executions.get(jobA, execution.id)).supersededAt, null, 'failed insert must roll back supersession')
  const retries = await Promise.allSettled(Array.from({ length: 8 }, () => executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), nextRevision, previous)))
  assert.equal(retries.filter(item => item.status === 'fulfilled').length, 1)
  let retry = retries.find(item => item.status === 'fulfilled').value
  const old = await executions.get(jobA, execution.id)
  assert.equal(old.state, 'unknown'); assert.ok(old.supersededAt)
  assert.deepEqual(old.snapshot, platformSnapshot)
  assert.equal((await executions.list(jobA))[0].id, retry.id)
  await assert.rejects(executions.transition(jobA, old.id, old.revision, ['unknown'], { state: 'failed' }), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  await assert.rejects(executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), nextRevision, { id: retry.id, revision: retry.revision, platformChecked: true }), { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  for (const state of ['submitted', 'pending_review', 'published']) {
    await pool.query(`UPDATE ${a.schema}.channel_publication_executions SET state=$2 WHERE id=$1`, [retry.id, state])
    const attempt = await executions.create(jobA, connectionA.id, 4, 'a'.repeat(64), nextRevision, { id: retry.id, revision: retry.revision, platformChecked: true })
    assert.equal((await executions.get(jobA, retry.id)).state, state)
    retry = attempt
  }
  console.log('PASS explicit republish preserves outcomes, rolls back failed starts, rejects stale/active tasks and fences eight concurrent replacements; no platform requests')

  const cliScope = { ...scopeA, connectionId: (await storeA.createConnection('boss', 'CLI bound account')).id }
  const otherCliScope = { ...scopeA, connectionId: (await other.createConnection('boss', 'Second recruiter')).id, ownerUserId: otherUser }
  const accountKey = '1'.repeat(64)
  const bindClaim = await loginStore.acquire(cliScope, 1, randomUUID(), runtimeId, 1, true)
  const bindingEnvelope = cipher.seal(cliScope, 1, Buffer.from('synthetic-cli-profile'))
  await loginStore.finish(cliScope, bindClaim.sessionId, runtimeId, bindingEnvelope, true, accountKey)
  await loginStore.finish(cliScope, bindClaim.sessionId, runtimeId, bindingEnvelope, true, accountKey)
  assert.equal((await storeA.createConnection('boss', 'Reuse bound account', true)).id, cliScope.connectionId)
  assert.deepEqual((await storeA.listConnectionPage(100, undefined, true)).items.filter(item => item.bossCliBound).map(item => item.id), [cliScope.connectionId])
  await assert.rejects(loginStore.acquire(scopeA, nextRevision, randomUUID(), runtimeId, 1, true), { code: 'BOSS_CLI_BINDING_CONFLICT' })
  const otherBind = await loginStore.acquire(otherCliScope, 1, randomUUID(), runtimeId, 1, true)
  await assert.rejects(loginStore.finish(otherCliScope, otherBind.sessionId, runtimeId,
    cipher.seal(otherCliScope, 1, Buffer.from('synthetic-other-profile')), true, accountKey), { code: 'BOSS_CLI_BINDING_CONFLICT' })
  await loginStore.assertActive(otherCliScope, otherBind.sessionId, runtimeId)
  await loginStore.finish(otherCliScope, otherBind.sessionId, runtimeId, null)
  assert.equal((await other.getConnection(otherCliScope.connectionId)).status, 'login_required')
  await publications.save(jobA, { ...publicationInput, connectionId: cliScope.connectionId, expectedRevision: 0 })
  await assert.rejects(executions.create(jobA, cliScope.connectionId, 1, 'a'.repeat(64), 3, undefined, true),
    { code: 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT' })
  console.log('PASS CLI identity cannot be double-bound; duplicate binding rolls back and legacy unknown blocks a new connection')

  await pool.query(`INSERT INTO ${a.schema}.channel_browser_connections(organization_id,owner_user_id,provider,label)
    SELECT $1,$2,'boss','synthetic-'||n FROM generate_series(1,1000) n`, [a.organizationId, a.ownerUserId])
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${a.schema}.channel_browser_connections`)).rows[0].count, 1004)
  assert.equal((await storeA.registerBatch(slot)).accountCount, 0)
  const seen = new Set()
  let after
  do {
    const page = await storeA.listConnectionPage(73, after)
    assert.ok(page.items.length <= 73)
    for (const record of page.items) {
      assert.equal(seen.has(record.id), false)
      assert.equal(record.ownerUserId, a.ownerUserId)
      seen.add(record.id)
    }
    after = page.nextCursor
  } while (after)
  assert.equal(seen.size, 1002)
  console.log('PASS cursor pagination returns every dormant connection once without crossing ownership')
  await pool.query('UPDATE public.organization_members SET is_active=false WHERE organization_id=$1 AND user_id=$2', [a.organizationId, a.ownerUserId])
  await assert.rejects(storeA.createConnection('boss', 'disabled member'), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(storeA.getConnection(connectionA.id), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  await assert.rejects(storeA.updateConnection(connectionA.id, 6, { kind: 'rename', label: 'revoked' }), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  assert.deepEqual(await storeA.listConnectionPage(), { items: [], nextCursor: null })
  await assert.rejects(storeA.registerBatch(slot), { code: 'CHANNEL_CONNECTION_NOT_FOUND' })
  assert.deepEqual(await storeA.listConnections(), [])
  console.log('PASS 1000 dormant connections launch no browsers or tasks; disabled members cannot create new connections')
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_browser_connections')).rows[0].count, 0)
  console.log('PASS enterprise operations never populate the public template tables')
} finally {
  await pool?.end()
  if (created) await admin.query('DROP DATABASE "' + instance.database + '" WITH (FORCE)')
  await admin.end()
  await instance.stop()
}
