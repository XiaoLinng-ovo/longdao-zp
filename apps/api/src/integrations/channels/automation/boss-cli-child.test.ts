import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { bossCliAccountRef, bossCliLoginChild, type BossCliStart } from './boss-cli-child.js'

const scope = { organizationId: randomUUID(), ownerUserId: randomUUID(), connectionId: randomUUID(), provider: 'boss' as const }
const id = randomUUID(), digest = 'a'.repeat(64)
const accountRef = bossCliAccountRef(scope)
const bindingKey = createHash('sha256').update(JSON.stringify(['recruiter1', 'company1'])).digest('hex')
const whoami = { ready: true, side: 'recruiter', binding: { recruiterId: 'recruiter1', companyId: 'company1', recruiterName: '测试招聘者', companyName: '测试公司' } }
const draft = { title: '后端工程师', description: '岗位职责\n研发', recruitmentType: 'social_full_time', salaryMin: 10000, salaryMax: 20000, salaryMonths: 13 }
const result = () => ({ state: 'awaiting_confirmation', publicationId: id, digest, expiresAt: new Date(Date.now() + 30000).toISOString(),
  snapshot: { ...draft, lowSalary: 10, highSalary: 20, salaryMonth: 13, salaryUnit: 'K/月', positionCategory: '软件研发',
    addressLabel: '深圳总部', hasRelationIdJson: true, phoneAssistantStatus: 0 } })

async function fixture(t: TestContext, respond: (command: string, input?: Record<string, unknown>) => Record<string, unknown> | Promise<Record<string, unknown>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boss-cli-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls: string[] = []
  const start: BossCliStart = (_, dir, args, command, input) => {
    calls.push(command)
    assert.equal(dir, join(root, accountRef))
    if (command === 'login') assert.deepEqual(args, ['login', '--isolated-browser', '--timeout', '180'])
    const result = Promise.resolve().then(() => respond(command, input))
    return { result, exited: result.then(() => {}, () => {}) }
  }
  const child = bossCliLoginChild({ root, executable: 'not-invoked' }, start)
  const init = (purpose: string, bound = true) => child.request('init', { binding: scope, purpose, accountRef: bound ? accountRef : null, bindingKey })
  const prepare = () => child.request('publication', { command: { kind: 'prepare', publicationId: id, content: draft } })
  const submit = () => child.request('publication', { command: { kind: 'submit', publicationId: id, digest } })
  return { child, calls, init, prepare, submit }
}

test('isolated local login captures only an online-verified recruiter binding', async t => {
  const f = await fixture(t, command => command === 'login' ? {} : whoami)
  await f.init('login', false)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await f.child.request('view') as { loginVerified: boolean }).loginVerified, true)
  assert.deepEqual(await f.child.request('stop', { capture: true }), { closed: true, accountRef, bindingKey })
  assert.deepEqual(f.calls, ['login', 'hr.whoami'])
})

test('publication scopes Chinese draft without opening a login window; submission returns a receipt once', async t => {
  const f = await fixture(t, (command, input) => {
    if (command === 'hr.whoami') return whoami
    if (command === 'hr.jobs.publish.prepare') { assert.deepEqual(input, { publicationId: id, content: draft }); return result() }
    return { state: 'submitted', publicationId: id, jobId: 'receipt-1' }
  })
  await f.init('publication')
  assert.equal((await f.prepare() as { digest: string }).digest, digest)
  assert.equal((await f.submit() as { bossReceiptJobId: string }).bossReceiptJobId, 'receipt-1')
  assert.equal((await f.submit() as { state: string }).state, 'needs_attention')
  assert.deepEqual(f.calls, ['hr.whoami', 'hr.jobs.publish.prepare', 'hr.whoami', 'hr.jobs.publish.confirm'])
})

test('an account change after preparation prevents any BOSS submission', async t => {
  let verification = 0
  const f = await fixture(t, command => command === 'hr.whoami'
    ? (++verification === 1 ? whoami : { ...whoami, binding: { ...whoami.binding, recruiterId: 'recruiter2' } }) : result())
  await f.init('publication')
  await f.prepare()
  assert.equal((await f.submit() as { state: string }).state, 'needs_attention')
  assert.ok(!f.calls.includes('hr.jobs.publish.confirm'))
})

test('needs attention without a no-dispatch signal is not retryable', async t => {
  const f = await fixture(t, command => command === 'hr.whoami' ? whoami : command.endsWith('prepare') ? result()
    : { state: 'needs_attention', publicationId: id, reason: 'success code but no job ID' })
  await f.init('publication')
  await f.prepare()
  assert.equal((await f.submit() as { state: string }).state, 'unknown')
  assert.equal((await f.submit() as { state: string }).state, 'needs_attention')
  assert.equal(f.calls.filter(c => c.endsWith('confirm')).length, 1)
})

test('expired CLI preparation and wrong salary unit are rejected before confirmation', async t => {
  const expired = await fixture(t, command => command === 'hr.whoami' ? whoami : { ...result(), expiresAt: '2000-01-01T00:00:00Z' })
  await expired.init('publication')
  await assert.rejects(expired.prepare(), { code: 'BOSS_CLI_RESULT_UNKNOWN' })
  const wrong = await fixture(t, command => command === 'hr.whoami' ? whoami : { ...result(), snapshot: { ...result().snapshot, salaryUnit: '元/天' } })
  await wrong.init('publication')
  await assert.rejects(wrong.prepare(), { code: 'BOSS_CLI_RESULT_UNKNOWN' })
})
