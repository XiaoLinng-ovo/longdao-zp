import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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

async function waitFor(check: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('fixture wait timed out')
}

async function fixture(t: TestContext, respond: (command: string, input: Record<string, unknown> | undefined, dir: string) => Record<string, unknown> | Promise<Record<string, unknown>>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boss-cli-test-')))
  const canonical = join(root, accountRef)
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls: string[] = [], dirs: string[] = []
  const start: BossCliStart = (_, dir, args, command, input) => {
    calls.push(command); dirs.push(dir)
    assert.ok(dir === canonical || dir.startsWith(join(root, '.boss-login-')), 'CLI must only receive its scoped account directory or a private login staging directory')
    if (command === 'login') assert.deepEqual(args, ['login', '--isolated-browser', '--timeout', '180'])
    const result = Promise.resolve().then(() => respond(command, input, dir))
    return { result, exited: result.then(() => {}, () => {}) }
  }
  const child = bossCliLoginChild({ root, executable: 'not-invoked' }, start)
  const startScan = () => child.request('act', { action: { kind: 'refresh' }, purpose: 'login' })
  const init = (purpose: string, bound = true) => child.request('init', { binding: scope, purpose, accountRef: bound ? accountRef : null, bindingKey })
  const prepare = () => child.request('publication', { command: { kind: 'prepare', publicationId: id, content: draft } })
  const submit = () => child.request('publication', { command: { kind: 'submit', publicationId: id, digest } })
  const workbench = (args: readonly string[], operation: string) => child.request('publication', { command: { kind: 'workbench', args, operation } })
  return { child, calls, dirs, root, canonical, init, startScan, prepare, submit, workbench }
}

test('isolated local login captures only an online-verified recruiter binding', async t => {
  const f = await fixture(t, (command, _input, dir) => command === 'login'
    ? (mkdirSync(join(dir, 'auth'), { recursive: true }), writeFileSync(join(dir, 'auth', 'session.enc'), 'verified'), {}) : whoami)
  await f.init('login', false)
  await f.startScan()
  await waitFor(async () => (await f.child.request('view') as { loginVerified: boolean }).loginVerified)
  assert.equal((await f.child.request('view') as { loginVerified: boolean }).loginVerified, true)
  assert.deepEqual(await f.child.request('stop', { capture: true }), { closed: true, accountRef, bindingKey })
  assert.deepEqual(f.calls, ['login', 'hr.whoami'])
})

test('different enterprise, platform user, connection and provider scopes always map to distinct CLI directories', () => {
  const variants = [scope,
    { ...scope, organizationId: randomUUID(), connectionId: randomUUID() },
    { ...scope, ownerUserId: randomUUID(), connectionId: randomUUID() },
    { ...scope, connectionId: randomUUID() },
    { ...scope, provider: 'liepin' as const, connectionId: randomUUID() }]
  const refs = variants.map(bossCliAccountRef)
  assert.equal(new Set(refs).size, variants.length)
  for (const ref of refs) assert.match(ref, /^connection-[a-f0-9]{64}$/u)
})

test('initial BOSS login is staged and only the verified directory is published', async t => {
  const f = await fixture(t, (command, _input, dir) => {
    if (command === 'login') { mkdirSync(join(dir, 'auth'), { recursive: true }); writeFileSync(join(dir, 'auth', 'session.enc'), 'verified'); return {} }
    return whoami
  })
  await f.init('login', false)
  await f.startScan()
  await waitFor(async () => (await f.child.request('view') as { loginVerified: boolean }).loginVerified)
  assert.ok(f.dirs[0]!.startsWith(join(f.root, '.boss-login-')))
  assert.equal(existsSync(join(f.canonical, 'auth', 'session.enc')), false)
  assert.deepEqual(await f.child.request('stop', { capture: true }), { closed: true, accountRef, bindingKey })
  assert.equal(readFileSync(join(f.canonical, 'auth', 'session.enc'), 'utf8'), 'verified')
  assert.deepEqual(readdirSync(f.root), [accountRef])

  const reopened = bossCliLoginChild({ root: f.root, executable: 'not-invoked' }, (_, dir, _args, command) => {
    assert.equal(command, 'hr.whoami', 'a valid saved account must not launch another browser')
    assert.equal(dir, f.canonical)
    assert.equal(readFileSync(join(dir, 'auth', 'session.enc'), 'utf8'), 'verified')
    return { result: Promise.resolve(whoami), exited: Promise.resolve() }
  })
  await reopened.request('init', { binding: scope, purpose: 'login', accountRef, bindingKey })
  await reopened.request('act', { action: { kind: 'refresh' }, purpose: 'login' })
  await waitFor(async () => (await reopened.request('view') as { loginVerified: boolean }).loginVerified)
  assert.deepEqual(await reopened.request('stop', { capture: true }), { closed: true, accountRef, bindingKey })
})

test('cancelling even after identity verification never promotes a staged BOSS profile', async t => {
  const f = await fixture(t, (command, _input, dir) => {
    if (command === 'login') {
      mkdirSync(join(dir, 'auth'), { recursive: true })
      writeFileSync(join(dir, 'auth', 'session.enc'), 'staged'); return {}
    }
    return whoami
  })
  await f.init('login', false)
  await f.startScan()
  await waitFor(async () => (await f.child.request('view') as { loginVerified: boolean }).loginVerified)
  assert.deepEqual(await f.child.request('stop', { capture: false }), { closed: true })
  assert.equal(existsSync(join(f.canonical, 'auth', 'session.enc')), false)
  assert.ok(readdirSync(f.root).every(name => name === accountRef))
})

test('reauthentication into another BOSS account discards the staging directory and preserves the active account', async t => {
  const other = { ...whoami, binding: { ...whoami.binding, recruiterId: 'recruiter2' } }
  const f = await fixture(t, (command, _input, dir) => command === 'login'
    ? (mkdirSync(join(dir, 'auth'), { recursive: true }), writeFileSync(join(dir, 'auth', 'session.enc'), 'other-account'), {})
    : dir === f.canonical && existsSync(join(dir, 'checks', 'matching')) ? { ready: false, side: 'unknown' } : other)
  mkdirSync(join(f.canonical, 'auth'), { recursive: true })
  writeFileSync(join(f.canonical, 'auth', 'session.enc'), 'original-account')
  mkdirSync(join(f.canonical, 'checks'), { recursive: true })
  writeFileSync(join(f.canonical, 'checks', 'matching'), 're-authenticate')
  await f.init('login', true)
  f.calls.length = 0; f.dirs.length = 0
  await f.startScan()
  await waitFor(async () => (await f.child.request('view') as { loginFeedback?: { state: string } }).loginFeedback?.state === 'needs_attention')
  assert.deepEqual(f.calls, ['hr.whoami', 'login', 'hr.whoami'])
  assert.ok(f.dirs[1]!.startsWith(join(f.root, '.boss-login-')))
  const stopped = await f.child.request('stop', { capture: true }) as { closed: boolean; bindingKey?: string }
  assert.equal(stopped.closed, true)
  assert.equal(stopped.bindingKey, undefined)
  assert.equal(readFileSync(join(f.canonical, 'auth', 'session.enc'), 'utf8'), 'original-account')
  assert.deepEqual(readdirSync(f.root), [accountRef])
  assert.ok(!f.calls.some(command => command.startsWith('hr.jobs.') || command.startsWith('hr.reply')))
})

test('matching staged reauthentication atomically replaces the active account directory', async t => {
  const f = await fixture(t, (command, _input, dir) => {
    if (command === 'login') { mkdirSync(join(dir, 'auth'), { recursive: true }); writeFileSync(join(dir, 'auth', 'session.enc'), 'refreshed'); return {} }
    return dir === f.canonical && existsSync(join(dir, 'checks', 'matching')) ? { ready: false, side: 'unknown' } : whoami
  })
  mkdirSync(f.canonical, { recursive: true })
  mkdirSync(join(f.canonical, 'auth'), { recursive: true }); writeFileSync(join(f.canonical, 'auth', 'session.enc'), 'old')
  mkdirSync(join(f.canonical, 'checks'), { recursive: true }); writeFileSync(join(f.canonical, 'checks', 'matching'), 're-authenticate')
  await f.init('login', true)
  await f.startScan()
  await f.startScan()
  await waitFor(async () => (await f.child.request('view') as { loginVerified: boolean }).loginVerified)
  assert.equal(readFileSync(join(f.canonical, 'auth', 'session.enc'), 'utf8'), 'old')
  assert.deepEqual(await f.child.request('stop', { capture: true }), { closed: true, accountRef, bindingKey })
  assert.equal(readFileSync(join(f.canonical, 'auth', 'session.enc'), 'utf8'), 'refreshed')
  assert.deepEqual(readdirSync(f.root), [accountRef])
})

test('two platform users run concurrently against distinct scoped directories without cross-routing', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'boss-cli-two-users-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ownerA = randomUUID(), ownerB = randomUUID(), connectionA = randomUUID(), connectionB = randomUUID()
  const scopeA = { ...scope, ownerUserId: ownerA, connectionId: connectionA }
  const scopeB = { ...scope, ownerUserId: ownerB, connectionId: connectionB }
  const refA = bossCliAccountRef(scopeA), refB = bossCliAccountRef(scopeB)
  assert.notEqual(refA, refB)
  const identityKey = (id: string, company: string) => createHash('sha256').update(JSON.stringify([id, company])).digest('hex')
  const keyA = identityKey('recruiter-a', 'company-a'), keyB = identityKey('recruiter-b', 'company-b')
  const seen: Array<{ command: string; dir: string }> = []
  const start: BossCliStart = (_, dir, _args, command) => {
    seen.push({ command, dir })
    const owner = dir === join(root, refA) ? 'a' : dir === join(root, refB) ? 'b' : 'unexpected'
    const result = Promise.resolve(command === 'hr.whoami'
      ? { ready: true, side: 'recruiter', binding: { recruiterId: `recruiter-${owner}`, companyId: `company-${owner}`, recruiterName: `招聘者${owner}`, companyName: `公司${owner}` } }
      : { sent: true })
    return { result, exited: result.then(() => {}, () => {}) }
  }
  const childA = bossCliLoginChild({ root, executable: 'not-invoked' }, start)
  const childB = bossCliLoginChild({ root, executable: 'not-invoked' }, start)
  await childA.request('init', { binding: scopeA, purpose: 'publication', accountRef: refA, bindingKey: keyA })
  await childB.request('init', { binding: scopeB, purpose: 'publication', accountRef: refB, bindingKey: keyB })
  await Promise.all([
    childA.request('publication', { command: { kind: 'workbench', args: ['hr', 'reply', '--', '1', 'a'], operation: 'hr.reply' } }),
    childB.request('publication', { command: { kind: 'workbench', args: ['hr', 'reply', '--', '2', 'b'], operation: 'hr.reply' } }),
  ])
  const replies = seen.filter(item => item.command === 'hr.reply')
  assert.deepEqual(replies.map(item => item.dir).sort(), [join(root, refA), join(root, refB)].sort())
  assert.equal(new Set(seen.filter(item => item.command === 'hr.whoami').map(item => item.dir)).size, 2)
})

test('business operations run only after the scoped directory proves the exact bound BOSS account', async t => {
  const other = { ...whoami, binding: { ...whoami.binding, recruiterId: 'recruiter2' } }
  const f = await fixture(t, command => command === 'hr.whoami' ? other : { sent: true, friend_id: '42' })
  await f.init('publication')
  await assert.rejects(f.workbench(['hr', 'reply', '--', '42', 'hello'], 'hr.reply'), { code: 'BOSS_CLI_ACCOUNT_MISMATCH' })
  assert.deepEqual(f.calls, ['hr.whoami'])
})

test('supports logout and local publication status/cancel commands only for a bound account directory', async t => {
  const cancelled = { publicationId: id, state: 'cancelled' }
  const f = await fixture(t, command => command === 'logout' ? { message: '已退出登录' }
    : command === 'hr.jobs.publish.status' ? { publicationId: id, state: 'submitted', result: { jobId: 'receipt-1' } }
      : command === 'hr.jobs.publish.cancel' ? cancelled : { unexpected: true })
  await f.init('publication')
  assert.deepEqual(await f.child.request('publication', { command: { kind: 'logout' } }), { message: '已退出登录' })
  assert.equal((await f.child.request('publication', { command: { kind: 'status', publicationId: id } }) as { state: string }).state, 'submitted')
  assert.deepEqual(await f.child.request('publication', { command: { kind: 'cancel', publicationId: id } }), cancelled)
  assert.deepEqual(f.calls, ['logout', 'hr.jobs.publish.status', 'hr.jobs.publish.cancel'])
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

test('inspection matches the exact submission receipt before using title candidates', async t => {
  const f = await fixture(t, command => {
    if (command === 'hr.whoami') return whoami
    if (command === 'hr.jobs.list') return { jobList: [{ jobId: 'receipt-1', encryptJobId: 'job_enc', jobName: '后端工程师', jobStatusDesc: '招聘中' }] }
    if (command === 'hr.jobs.detail') return { encryptJobId: 'job_enc', job: { jobStatusDesc: '招聘中' } }
    return {}
  })
  await f.init('publication')
  const result = await f.child.request('publication', { command: { kind: 'inspect', title: '后端工程师', publicationId: id, receiptJobId: 'receipt-1' } }) as { state: string; evidence: string[]; reason: string }
  assert.equal(result.state, 'matched')
  assert.ok(result.evidence.includes('提交回执 jobId=receipt-1'))
  assert.match(result.reason, /招聘中/u)
  assert.deepEqual(f.calls, ['hr.whoami', 'hr.jobs.list', 'hr.jobs.detail'])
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
