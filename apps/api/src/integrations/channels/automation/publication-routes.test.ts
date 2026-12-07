import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { loadConfig } from '../../../config.js'
import { errorMiddleware } from '../../../error-middleware.js'
import { compose } from '../../../http.js'
import { requestIdMiddleware } from '../../../middleware.js'
import { channelPublicationSource, handleChannelPublicationRequest, type PublicationJob } from './publication-routes.js'
import { ChannelPublicationError } from './publication-store.js'
import type { ChannelPublicationExecutionService } from './publication-execution-service.js'

const organizationId = '11111111-1111-4111-8111-111111111111', owner = '22222222-2222-4222-8222-222222222222'
const jobId = '33333333-3333-4333-8333-333333333333', connectionId = '44444444-4444-4444-8444-444444444444'
const original: PublicationJob = { id: jobId, title: '招聘专员', location: '上海', employmentType: 'full_time', status: 'ready',
  spec: { version: 1, confirmed: true }, jd: { version: 2, confirmed: true, content: '负责招聘' } }
let job = structuredClone(original), enabled = true, authenticated = true, workspace: string | undefined = organizationId
let saves = 0, constructions = 0, failure = false
let listed: unknown[] = []
let executions: ChannelPublicationExecutionService | undefined
const factory = (organization: string, user: string) => {
  constructions++; assert.equal(organization, organizationId); assert.equal(user, owner)
  return {
    async list(id: string) { assert.equal(id, jobId); return listed as never[] },
    async save(id: string, input: { connectionId: string; expectedRevision: number; expectedSourceHash: string; content: unknown }) {
      assert.equal(id, jobId); saves++
      if (failure) throw new ChannelPublicationError('CHANNEL_PUBLICATION_CONFLICT')
      return { id: 'draft', jobId: id, connectionId: input.connectionId, sourceHash: input.expectedSourceHash,
        content: input.content, revision: input.expectedRevision + 1, status: 'draft' as const, updatedAt: new Date().toISOString() } as never
    },
  }
}
const pipeline = compose([errorMiddleware, requestIdMiddleware, async (context) => {
  if (authenticated) context.auth = { sessionId: 'session', method: 'session', user: { id: owner, name: 'HR', email: 'test@example.invalid',
    departmentId: '', role: 'recruiter', ...(workspace ? { workspaceId: workspace } : {}) } }
  await handleChannelPublicationRequest(context, job, factory, enabled, executions)
}])
const server = createServer((req, res) => { void pipeline({ req, res, config: loadConfig(), requestId: '', auth: undefined,
  url: new URL(req.url!, 'http://localhost') }, async () => undefined) })
let base: string
before(async () => {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/api/v1/jobs/${jobId}/channel-publications`
})
after(async () => { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) })
const input = () => ({ connectionId, expectedRevision: 0, expectedSourceHash: channelPublicationSource(job).hash,
  content: channelPublicationSource(job).defaults })
const request = (body?: unknown, suffix = '', method = body === undefined ? 'GET' : 'POST') => fetch(base + suffix, {
  method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

test('publication source detects meaningful source changes, not just the legacy job version', () => {
  const hash = channelPublicationSource(original).hash
  for (const change of [{ title: 'changed' }, { location: '杭州' }, { status: 'closed' },
    { jd: { ...original.jd!, content: 'changed' } }, { jd: { ...original.jd!, confirmed: false } },
    { spec: { version: 2, confirmed: true } }]) assert.notEqual(channelPublicationSource({ ...original, ...change }).hash, hash)
})
test('workspace exposes only draft preparation; submits fail before repository construction', async () => {
  const response = await request(), data = (await response.json()).data
  assert.equal(response.status, 200); assert.match(response.headers.get('cache-control')!, /no-store/)
  assert.equal(data.submission.enabled, false); assert.deepEqual(data.drafts, [])
  assert.equal(data.source.defaults.description, original.jd!.content)
  assert.equal(data.source.defaults.recruitmentType, null)
  assert.equal(data.source.defaults.phoneExchangeAssistant, 'disabled')
  const count = constructions
  assert.equal((await request(input(), '/submit')).status, 503)
  assert.equal(constructions, count); assert.equal(saves, 0)
})
test('saves a draft snapshot without modifying the source job or claiming a publication', async () => {
  const response = await request(input()), data = (await response.json()).data
  assert.equal(response.status, 200); assert.equal(data.status, 'draft'); assert.equal(data.revision, 1)
  assert.deepEqual(job, original)
})
test('preserves both explicit assistant choices in saves and subsequent workspace reads', async () => {
  try {
    for (const phoneExchangeAssistant of ['requested', 'disabled']) {
      const response = await request({ ...input(), content: { ...input().content, phoneExchangeAssistant } })
      assert.equal(response.status, 200)
      const draft = (await response.json()).data
      assert.equal(draft.content.phoneExchangeAssistant, phoneExchangeAssistant)
      assert.equal(draft.status, 'draft')
      listed = [draft]
      const data = (await (await request()).json()).data
      assert.equal(data.drafts[0].content.phoneExchangeAssistant, phoneExchangeAssistant)
      assert.equal(data.submission.enabled, false)
    }
  } finally { listed = [] }
})
test('keeps all four recruitment choices distinct and rejects title overrides or unrecognized assistant policy', async () => {
  for (const recruitmentType of ['social_full_time', 'campus_graduate', 'internship', 'part_time']) {
    const experience = recruitmentType === 'campus_graduate' || recruitmentType === 'internship' ? 'graduate' : input().content.experience
    const salaryMonths = recruitmentType === 'social_full_time' || recruitmentType === 'campus_graduate' ? 12 : null
    const response = await request({ ...input(), content: { ...input().content, recruitmentType, experience, salaryMonths } })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).data.content.recruitmentType, recruitmentType)
  }
  const count = saves
  for (const changes of [{ title: '改名绕过岗位来源' }, { recruitmentType: 'full_time' }, { phoneExchangeAssistant: false },
    { phoneExchangeAssistant: true }, { phoneExchangeAssistant: 'available' }, { phoneExchangeAssistant: 'if_available' },
    { phoneExchangeAssistant: 'checked' }, { description: 'a'.repeat(5001) }]) {
    assert.equal((await request({ ...input(), content: { ...input().content, ...changes } })).status, 400)
  }
  assert.equal(saves, count)
})
test('inspection route accepts only an empty POST and returns platform evidence without saving drafts', async () => {
  let inspections = 0
  executions = { async inspect(id: string, executionId: string) {
    assert.equal(id, jobId); assert.equal(executionId, connectionId); inspections++
    return { state: 'not_found', title: original.title, evidence: ['No data'], frame: null }
  } } as unknown as ChannelPublicationExecutionService
  const count = saves, suffix = '/executions/' + connectionId + '/inspect'
  try {
    const response = await request({}, suffix)
    assert.equal(response.status, 200); assert.equal((await response.json()).data.state, 'not_found')
    assert.equal((await request({ title: 'override' }, suffix)).status, 400)
    assert.equal((await request(undefined, suffix)).status, 405)
    assert.equal((await request({}, suffix + '?owner=other')).status, 400)
    assert.equal(inspections, 1); assert.equal(saves, count)
  } finally { executions = undefined }
})
test('interactive inspection route accepts no caller-supplied session, scope or title', async () => {
  let calls = 0
  executions = { async openInspection(id: string, executionId: string) {
    assert.equal(id, jobId); assert.equal(executionId, connectionId); calls++
    return { inspection: { state: 'not_found' }, login: { sessionId: 'owned-session' } }
  } } as unknown as ChannelPublicationExecutionService
  const count = saves, suffix = '/executions/' + connectionId + '/inspect-platform'
  try {
    const response = await request({}, suffix)
    assert.equal(response.status, 200); assert.equal((await response.json()).data.login.sessionId, 'owned-session')
    for (const body of [{ title: 'override' }, { sessionId: 'other' }, { ownerUserId: owner }])
      assert.equal((await request(body, suffix)).status, 400)
    assert.equal((await request(undefined, suffix)).status, 405)
    assert.equal((await request({}, suffix + '?owner=other')).status, 400)
    assert.equal(calls, 1); assert.equal(saves, count)
  } finally { executions = undefined }
})
test('old draft reads require an explicit recruitment choice and use the current job title', async () => {
  const { recruitmentType, phoneExchangeAssistant, ...legacy } = input().content
  listed = [{ id: 'old', content: { ...legacy, title: '旧标题' }, sourceHash: 'b'.repeat(64) },
    { id: 'old-required', content: { ...legacy, phoneExchangeAssistant: true }, sourceHash: 'b'.repeat(64) },
    { id: 'old-automatic', content: { ...legacy, phoneExchangeAssistant: 'if_available' }, sourceHash: 'b'.repeat(64) }]
  try {
    const response = await request(), data = (await response.json()).data
    assert.equal(data.drafts[0].content.recruitmentType, null)
    assert.equal(data.drafts[0].content.title, original.title)
    for (const draft of data.drafts) assert.equal(draft.content.phoneExchangeAssistant, 'disabled')
    assert.equal(data.drafts[0].sourceHash, 'b'.repeat(64))
  } finally { listed = [] }
})
test('rejects arbitrary scope/results and stale or closed source without saving', async () => {
  const count = saves
  for (const body of [{ ...input(), organizationId }, { ...input(), status: 'published' }, { ...input(), externalJobId: 'invented' },
    { ...input(), expectedRevision: -1 }, { ...input(), expectedRevision: 2147483647 }, { ...input(), expectedRevision: '0' }, { ...input(), connectionId: 'bad' },
    { ...input(), content: { ...input().content, salaryMin: 100, salaryMax: 1 } }]) assert.equal((await request(body)).status, 400)
  assert.equal((await request({ ...input(), expectedSourceHash: 'a'.repeat(64) })).status, 409)
  job = { ...job, status: 'closed' }
  assert.equal((await request(input())).status, 409); job = structuredClone(original)
  assert.equal(saves, count)
  assert.equal((await request(undefined, '?ownerUserId=' + owner)).status, 400)
})
test('auth, workspace and capability checks fail before constructing the scoped store', async () => {
  const count = constructions
  authenticated = false; assert.equal((await request()).status, 401); authenticated = true
  workspace = undefined; assert.equal((await request()).status, 409); workspace = organizationId
  enabled = false; assert.equal((await request()).status, 503); enabled = true
  assert.equal(constructions, count)
})
test('concurrent edit conflicts stay conflicts and unsupported methods never save', async () => {
  failure = true; assert.equal((await request(input())).status, 409); failure = false
  const count = saves
  assert.equal((await request(undefined, '', 'DELETE')).status, 405)
  assert.equal(saves, count)
})
