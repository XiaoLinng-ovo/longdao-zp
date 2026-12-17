import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { lstat, mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ChannelLoginError } from './login-store.js'
import type { LoginChild } from './login-child.js'
import { channelScopeKey, normalizeChannelScope } from './scope.js'

type Json = Record<string, unknown>
const object = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const digestPattern = /^[a-f0-9]{64}$/u
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const key = (id: string, company: string) => createHash('sha256').update(JSON.stringify([id, company])).digest('hex')
const compactText = (value: unknown, max = 200) => typeof value === 'string' ? value.trim().slice(0, max) : ''
const unavailable = () => new ChannelLoginError(503, 'BOSS_CLI_UNAVAILABLE', 'BOSS CLI 不可用，请检查运行配置')
const reauthorize = () => new ChannelLoginError(409, 'BOSS_CLI_LOGIN_REQUIRED', '请先在招聘渠道完成 BOSS 招聘者登录及核验')
const interrupted = () => new ChannelLoginError(503, 'BOSS_CLI_RESULT_UNKNOWN', 'BOSS CLI 结果不明，请勿重复提交')
export interface BossCliOptions { executable: string; root: string; browserPort?: () => Promise<number>; python?: string; browserEndpoint?: string; assistant?: string }
export interface BossCliRun { result: Promise<Json>; exited: Promise<void> }
export type BossCliStart = (options: BossCliOptions, dir: string, args: readonly string[], command: string, input?: Json, endpoint?: string) => BossCliRun

function cliEnvironment() {
  const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'PATH', 'Path', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOME', 'ProgramFiles', 'ProgramFiles(x86)']
    .flatMap(name => process.env[name] ? [[name, process.env[name]!]] : []))
  return { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1', BOSS_JSON_STRING_LARGE_INTS: '1' }
}

const arrayCommands = new Set(['hr.jobs.list', 'hr.applications', 'hr.chat', 'hr.recommendations', 'hr.candidates'])
const attachmentFormats = ['pdf', 'docx', 'doc', 'png', 'jpg'] as const

async function cleanAttachment(directory: string) {
  await Promise.all(attachmentFormats.map(format => unlink(join(directory, `resume.${format}`)).catch(() => undefined)))
  await rmdir(directory).catch(() => undefined)
}

export async function preflightBossCli(options: BossCliOptions) {
  for (const [args, required] of [[['login'], '--isolated-browser'], [['hr', 'whoami'], '--binding'],
    [['hr', 'jobs', 'publish', 'prepare'], '--input'], [['hr', 'jobs', 'publish', 'confirm'], '--digest'],
    [['hr', 'download-resume'], '--output-dir'], [['hr', 'resume'], '--conversation-id']] as const) {
    const { stdout } = await promisify(execFile)(options.executable, ['--json', ...args, '--help'], {
      cwd: dirname(options.executable), env: cliEnvironment(), windowsHide: true, timeout: 8000, maxBuffer: 64 * 1024,
    })
    if (!stdout.includes(required)) throw unavailable()
  }
}

export function startBossCli(options: BossCliOptions, dir: string, actualArgs: readonly string[], command: string, input?: Json): BossCliRun {
  return spawnBossCli(options.executable, dir, actualArgs, command, input, options.browserEndpoint)
}
export function spawnBossCli(executable: string, dir: string, actualArgs: readonly string[], command: string, input?: Json, endpoint?: string): BossCliRun {
  // A tenant browser uses a process-owned endpoint, not a fixed port shared by
  // different users. Both `boss login --cdp-url` and later CDP operations use
  // that exact endpoint and never fall back to a desktop Chrome profile.
  const extra = endpoint ? ['--cdp-url', endpoint, '--browser-source', 'stored-cookie'] : []
  const args = command === 'login'
    ? [...actualArgs.filter(value => value !== '--isolated-browser'), ...extra]
    : [...actualArgs]
  const child = spawn(executable, ['--json', '--platform', 'zhipin', '--role', 'recruiter', '--data-dir', dir, ...args], {
    cwd: dirname(executable), shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: cliEnvironment(),
  })
  const exited = new Promise<void>(resolve => child.once('close', () => resolve()))
  const result = new Promise<Json>((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const timer = setTimeout(() => reject(interrupted()), command === 'login' ? 245_000 : 90_000)
    void exited.then(() => clearTimeout(timer))
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size <= 2 * 1024 * 1024) chunks.push(chunk)
      else reject(interrupted())
    })
    child.stdin.on('error', () => { /* The exit and envelope determine the result. */ })
    child.once('error', () => reject(unavailable()))
    child.once('close', code => {
      try {
        const envelope: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
        if (!object(envelope) || envelope.schema_version !== '2.0' || envelope.command !== command
          || typeof envelope.ok !== 'boolean' || code === null || envelope.ok !== (code === 0)
          || (envelope.ok ? envelope.error !== null || (!object(envelope.data) && !(arrayCommands.has(command) && Array.isArray(envelope.data)))
            : !object(envelope.error) || typeof envelope.error.code !== 'string')) throw interrupted()
        if (!envelope.ok) {
          const error = (envelope.error as Json).code
          if (error === 'AUTH_REQUIRED' || error === 'AUTH_EXPIRED' || error === 'TOKEN_REFRESH_FAILED') throw reauthorize()
          if (error === 'RATE_LIMITED' || error === 'REQUEST_BUDGET_EXCEEDED')
            throw new ChannelLoginError(429, 'BOSS_CLI_RATE_LIMITED', 'BOSS 暂时限制请求，请稍后操作；如已提交外部操作，请先在 BOSS 核对结果')
          if (error === 'ACCOUNT_RISK' || error === 'ENVIRONMENT_RISK' || error === 'ENVIRONMENT_RISK_LOCKED')
            throw new ChannelLoginError(409, 'BOSS_CLI_PLATFORM_BLOCKED', 'BOSS 要求人工核验或限制访问，本次操作已停止')
          if (error === 'INVALID_PARAM') throw new ChannelLoginError(409, 'BOSS_CLI_INVALID_PARAM', 'BOSS 无法核验身份或接受当前职位参数')
          throw interrupted()
        }
        const data = Array.isArray(envelope.data) ? { items: envelope.data } : envelope.data as Json
        const page = object(envelope.pagination) ? envelope.pagination : {}
        resolve({ ...data, ...(arrayCommands.has(command) || command === 'hr.chatmsg' ? {
          cliPagination: { hasMore: typeof page.has_more === 'boolean' ? page.has_more : null,
            nextMessageId: typeof page.next_max_msg_id === 'string' || Number.isSafeInteger(page.next_max_msg_id) ? String(page.next_max_msg_id) : null },
        } : {}) })
      } catch (error) { reject(error instanceof ChannelLoginError ? error : interrupted()) }
    })
    child.stdin.end(input === undefined ? undefined : JSON.stringify(input), 'utf8')
  })
  return { result, exited }
}

export function bossCliAccountRef(scope: Parameters<typeof channelScopeKey>[0]): string {
  return 'connection-' + createHash('sha256').update(channelScopeKey(scope)).digest('hex')
}

interface Identity { key: string; recruiter: string; company: string }
function identityOf(data: Json): Identity {
  if (data.ready !== true || data.side !== 'recruiter' || !object(data.binding)) throw reauthorize()
  const { recruiterId, companyId, recruiterName, companyName } = data.binding
  const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,120}$/u.test(value)
  const label = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 140 && !/[\u0000-\u001f\u007f]/u.test(value)
  if (!id(recruiterId) || !id(companyId) || !label(recruiterName) || !label(companyName)) throw reauthorize()
  return { key: key(recruiterId, companyId), recruiter: recruiterName, company: companyName }
}

function snapshotOf(raw: Json, content: Json, identity: Identity, warnings: unknown) {
  const partTime = content.recruitmentType === 'part_time', monthly = ['social_full_time', 'campus_graduate'].includes(String(content.recruitmentType))
  const low = partTime ? raw.partTimeLowSalary : raw.lowSalary, high = partTime ? raw.partTimeHighSalary : raw.highSalary
  const unit = monthly ? 'K/月' : partTime && object(content.details) ? content.details.salaryUnit : '元/天'
  if (raw.title !== content.title || raw.description !== content.description || raw.recruitmentType !== content.recruitmentType
    || typeof raw.title !== 'string' || typeof raw.description !== 'string'
    || typeof raw.addressLabel !== 'string' || !raw.addressLabel.trim() || raw.hasRelationIdJson !== true
    || typeof raw.positionCategory !== 'string' || !raw.positionCategory.trim()
    || (content.positionCategory && raw.positionCategory !== content.positionCategory) || raw.salaryUnit !== unit
    || typeof low !== 'number' || typeof high !== 'number' || low * (monthly ? 1000 : 1) !== content.salaryMin
    || high * (monthly ? 1000 : 1) !== content.salaryMax || (monthly && raw.salaryMonth !== content.salaryMonths)
    || (partTime && (!object(raw.details) || !object(content.details) || raw.details.workPeriod !== content.details.period))
    || raw.phoneAssistantStatus !== 0) throw interrupted()
  const fields: Record<string, string> = { 职位名称: raw.title, 职位描述: raw.description }
  for (const [label, value] of Object.entries({ 职位类别: raw.positionCategory, 工作地点: raw.addressLabel,
    招聘类型: raw.recruitmentType, 薪资单位: raw.salaryUnit, 最低薪资: low,
    最高薪资: high, 薪资月数: monthly ? raw.salaryMonth : null, 学历代码: raw.degree, 经验代码: raw.experience,
    毕业年份: raw.graduateYear, 每周出勤天数: raw.daysPerWeek, 最少实习月数: raw.leastMonth, 截止日期: raw.recruitEndTime ?? raw.deadline })) {
    if (typeof value === 'string' || typeof value === 'number') fields[label] = String(value).slice(0, 500)
  }
  if (object(raw.details)) fields['招聘补充要求'] = JSON.stringify(raw.details).slice(0, 3000)
  const notices = Array.isArray(warnings) ? warnings.filter((item): item is string => typeof item === 'string').slice(0, 8).map(item => item.slice(0, 400)) : []
  return { identity: { 招聘者: identity.recruiter, 公司名称: identity.company }, fields, assistant: 'disabled', warnings: notices }
}

export function bossCliLoginChild(options: BossCliOptions, start: BossCliStart = (o, d, a, c, i, endpoint) => spawnBossCli(o.executable, d, a, c, i, endpoint)): LoginChild {
  let dir: string | undefined, rootDir: string | undefined, accountRef: string | undefined, expectedKey: string | undefined
  let identity: Identity | undefined, running = false, abandoned = false, stopped = false
  let loginState: 'idle' | 'ready' | 'failed' = 'idle'
  let scanStarted = false
  let loginReason = '请在本机打开的 BOSS 窗口扫码或使用手机号登录'
  let prepared: { id: string; digest: string; expires: number } | undefined
  let inFlight: BossCliRun | undefined
  let browserPort = 0
  let browserProcess: ReturnType<typeof spawn> | undefined
  let browserStarting = false
  let scanDir: string | undefined
  // Both source (src/...) and compiled (dist/src/...) trees keep this helper in
  // the same source automation directory. Never search unrelated install homes.
  const compiledRoot = dirname(fileURLToPath(import.meta.url))
  const assistant = options.assistant ?? (existsSync(join(compiledRoot, 'boss-cli-qr.py')) ? join(compiledRoot, 'boss-cli-qr.py')
    : resolve(compiledRoot, '..', '..', '..', '..', '..', 'src', 'integrations', 'channels', 'automation', 'boss-cli-qr.py'))

  function safeChildDirectory(root: string, path: string): string {
    const resolved = resolve(path)
    if (dirname(resolved) !== root) throw unavailable()
    if (!existsSync(resolved)) return resolved
    const info = lstatSync(resolved)
    if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(resolved) !== resolved) throw unavailable()
    return resolved
  }
  function removeLoginStaging(path: string | undefined) {
    if (!path || !rootDir || dirname(resolve(path)) !== rootDir || !path.startsWith(join(rootDir, '.boss-login-'))) return
    try {
      const info = lstatSync(path)
      if (info.isDirectory() && !info.isSymbolicLink()) rmSync(path, { recursive: true, force: true })
    } catch { /* A stale private staging directory is safer than deleting an unexpected path. */ }
  }
  function openLoginStaging() {
    if (!rootDir) throw unavailable()
    if (!scanDir) scanDir = safeChildDirectory(rootDir, mkdtempSync(join(rootDir, '.boss-login-')))
  }
  async function stopBrowser() {
    // Do not even ask a helper to stop until it is up; a not-yet-ready window
    // has no verified identity and will be closed instead of reused.
    const child = browserProcess
    if (!child) return true
    browserProcess = undefined
    if (child.exitCode !== null) return true
    return await new Promise<boolean>(resolve => {
      let done = false
      const finish = (value: boolean) => { if (!done) { done = true; clearTimeout(timer); resolve(value) } }
      const timer = setTimeout(() => { try { child.kill() } catch {} finish(false) }, 4000)
      child.once('close', () => finish(true))
      try { child.stdin?.write('stop\n') } catch { finish(true) }
    })
  }
  async function startBrowser() {
    if (!scanDir || !options.browserPort) return
    const chosen = await options.browserPort()
    if (!Number.isInteger(chosen) || chosen < 20000 || chosen > 60999) throw unavailable()
    browserPort = chosen
    const helperPython = options.python || join(dirname(options.executable), 'python.exe')
    // `python.exe` sits alongside boss.exe in the same scoped runtime.
    if (!existsSync(helperPython)) throw unavailable()
    const child: ReturnType<typeof spawn> = spawn(helperPython,
      [assistant, 'browser', String(chosen), scanDir], { cwd: rootDir, windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore'], env: cliEnvironment() })
    browserProcess = child
    const stdout = child.stdout
    browserStarting = true
    try {
      await new Promise<void>((resolve, reject) => {
        let text = '', done = false
        const finish = (error?: Error) => { if (done) return; done = true; clearTimeout(timer); error ? reject(error) : resolve() }
        const timer = setTimeout(() => finish(new Error('browser timeout')), 20000)
        child.once('error', () => finish(new Error('browser start failed')))
        child.once('close', () => finish(new Error('browser closed')))
        stdout?.on('data', (chunk: Buffer) => {
          text += chunk.toString('utf8')
          if (text.includes('BOSS_BROWSER_READY')) finish()
        })
      })
    } catch (error) {
      await stopBrowser()
      throw error
    } finally { browserStarting = false }
  }
  function commitLoginStaging(): boolean {
    if (!scanDir) return false
    if (!rootDir || !accountRef || !existsSync(scanDir)) throw unavailable()
    const credential = join(scanDir, 'auth', 'session.enc')
    if (!existsSync(credential)) {
      removeLoginStaging(scanDir); scanDir = undefined; dir = undefined
      return false
    }
    const staging = safeChildDirectory(rootDir, scanDir)
    const canonical = safeChildDirectory(rootDir, join(rootDir, accountRef))
    const backup = join(rootDir, '.boss-backup-' + randomUUID())
    let moved = false
    if (existsSync(canonical)) { renameSync(canonical, backup); moved = true }
    try { renameSync(staging, canonical) }
    catch (error) { if (moved && !existsSync(canonical)) renameSync(backup, canonical); throw error }
    if (moved) rmSync(safeChildDirectory(rootDir, backup), { recursive: true, force: true })
    dir = canonical
    scanDir = undefined
    return true
  }
  async function run(args: readonly string[], command: string, input?: Json): Promise<Json> {
    if (!dir || abandoned || stopped || inFlight) throw unavailable()
    const active = start(options, dir, args, command, input, browserPort && (command === 'login' || command === 'hr.whoami')
      ? `http://127.0.0.1:${browserPort}` : undefined)
    inFlight = active
    void active.exited.then(() => { if (inFlight === active) inFlight = undefined })
    const result = await active.result
    await active.exited
    return result
  }
  async function verify(): Promise<Identity> {
    try {
      const fresh = identityOf(await run(['hr', 'whoami', '--binding'], 'hr.whoami'))
      if (expectedKey && expectedKey !== fresh.key) throw new ChannelLoginError(409, 'BOSS_CLI_ACCOUNT_MISMATCH', '当前招聘者或公司与原绑定不一致，未覆盖原账号')
      return fresh
    } catch (error) {
      if (expectedKey && !scanStarted && error instanceof ChannelLoginError && error.code === 'BOSS_CLI_LOGIN_REQUIRED') return undefined as unknown as Identity
      throw error
    }
  }
  async function authorize() {
    running = true
    const isScanRequest = !scanStarted
    scanStarted = true
    try {
      if (expectedKey && !isScanRequest) {
        identity = undefined
        try { identity = await verify() } catch (error) {
          if (!(error instanceof ChannelLoginError) || !['BOSS_CLI_LOGIN_REQUIRED', 'BOSS_CLI_ACCOUNT_MISMATCH'].includes(error.code)) throw error
        }
        if (identity) scanStarted = true
        else if (!scanDir) openLoginStaging()
        if (!identity && !stopped && !abandoned) {
          const staging = scanDir
          if (!staging) throw unavailable()
          await startBrowser()
          const prior = dir
          dir = staging
          try {
            await run(['login', '--isolated-browser', '--timeout', '180'], 'login')
            dir = prior
            if (!stopped && !abandoned) identity = await verify()
          } catch (error) { dir = prior; throw error }
        }

      } else if (!identity && !stopped && !abandoned) {
        if (!scanDir) openLoginStaging()
        const staging = scanDir
        if (!staging) throw unavailable()
        await startBrowser()
        dir = staging
        await run(['login', '--isolated-browser', '--timeout', '180'], 'login')
        if (!stopped && !abandoned) identity = await verify()
      }
      if (identity) loginState = 'ready'
    } catch (error) {
      loginState = 'failed'
      loginReason = error instanceof ChannelLoginError ? error.message : error instanceof Error && error.name === 'TimeoutError'
        ? '扫码超时，请关闭当前窗口后重新扫码' : 'BOSS 登录未完成，请关闭后重试'
    } finally { running = false }
  }

  return {
    async request(method, data = {}) {
      if (method === 'stop') {
        // A timed-out child may still be alive; do not release the database claim.
        if (running || inFlight || browserStarting) { stopped = true; return { closed: false } }
        stopped = true
        if (await stopBrowser() === false) {
          if (scanDir) removeLoginStaging(scanDir)
          scanDir = undefined
          return { closed: false }
        }
        if (identity) { if (!commitLoginStaging() && scanDir) { removeLoginStaging(scanDir); scanDir = undefined } }
        else if (scanDir) { removeLoginStaging(scanDir); scanDir = undefined }
        return { closed: true, ...(data.capture && identity ? { accountRef, bindingKey: identity.key } : {}) }
      }
      if (abandoned || stopped) throw unavailable()
      if (method === 'init') {
        if (dir || !object(data.binding)) throw unavailable()
        const scope = normalizeChannelScope(data.binding as unknown as Parameters<typeof normalizeChannelScope>[0])
        accountRef = bossCliAccountRef(scope)
        if (data.accountRef !== null && data.accountRef !== accountRef) throw unavailable()
        if (data.accountRef !== null) {
          if (typeof data.bindingKey !== 'string' || !digestPattern.test(data.bindingKey)) throw unavailable()
          expectedKey = data.bindingKey
        }
        rootDir = realpathSync(options.root)
        const candidate = safeChildDirectory(rootDir, join(rootDir, accountRef))
        mkdirSync(candidate, { recursive: true, mode: 0o700 })
        const folder = lstatSync(candidate)
        if (!folder.isDirectory() || folder.isSymbolicLink() || realpathSync(candidate) !== candidate) throw unavailable()
        dir = candidate
        return { publicationProtocol: 1 }
      }
      if (method === 'view') return { state: loginState === 'failed' ? 'verification_pending' : 'waiting_login', frame: null,
        cliLogin: true, loginVerified: loginState === 'ready', scanStarted, scanPending: running || !scanStarted,
        loginFeedback: { state: loginState === 'ready' ? 'ready' : loginState === 'failed' ? 'needs_attention' : 'verifying', reason: loginReason } }
      if (method === 'act' && object(data.action)) {
        if (data.action.kind === 'refresh' && data.purpose === 'login') {
          if (!running && !stopped && !scanStarted) {
            // Starting a scan is a single user operation. Existing valid
            // credentials stay in place and do not trigger a redundant scan;
            // stale credentials are re-authenticated in private staging.
            void authorize()
          }
          return {}
        }
        if (data.action.kind === 'save_session' && data.purpose === 'login') {
          if (!scanStarted || loginState === 'failed') throw reauthorize()
          // Service only calls this to confirm readiness. The actual save is
          // driven by stop+capture after CLI and recruiter identity checks.
          return { scanReady: Boolean(identity), ...(identity ? { loginVerified: true } : {}) }
        }
      }
      if (method !== 'publication' || !object(data.command)) throw unavailable()
      if (data.command.kind === 'workbench') {
        if (!expectedKey) throw reauthorize()
        await verify()
        const { args, operation } = data.command
        if (!Array.isArray(args) || !args.every(value => typeof value === 'string') || typeof operation !== 'string') throw unavailable()
        if (operation !== 'hr.download-resume') return run(args, operation)
        const folder = await mkdtemp(join(dir!, 'attachment-'))
        try {
          const result = await run([...args, '--output-dir', folder], operation)
          const format = attachmentFormats.find(value => result.format === value)
          if (!format || result.downloaded !== true || typeof result.path !== 'string') throw interrupted()
          const file = join(folder, `resume.${format}`)
          if (resolve(result.path) !== file) throw interrupted()
          const info = await lstat(file)
          if (!info.isFile() || info.isSymbolicLink() || info.size !== result.bytes || !info.size) throw interrupted()
          if (info.size > 10 * 1024 * 1024) throw new ChannelLoginError(422, 'BOSS_ATTACHMENT_TOO_LARGE', '附件超过优渥导入上限 10 MiB')
          const bytes = await readFile(file)
          if (bytes.length !== info.size) throw interrupted()
          return { format, bytes, friendId: result.friend_id, messageId: result.message_id }
        } finally {
          const child = inFlight
          if (child) void child.exited.then(() => cleanAttachment(folder))
          else await cleanAttachment(folder)
        }
      }
      if (data.command.kind === 'logout') {
        if (!expectedKey) throw reauthorize()
        return run(['logout'], 'logout')
      }
      if ((data.command.kind === 'status' || data.command.kind === 'cancel') && typeof data.command.publicationId === 'string') {
        if (!expectedKey) throw reauthorize()
        const publicationId = data.command.publicationId
        if (!uuidPattern.test(publicationId)) throw unavailable()
        const command = data.command.kind === 'status' ? 'hr.jobs.publish.status' : 'hr.jobs.publish.cancel'
        const result = await run(['hr', 'jobs', 'publish', data.command.kind, publicationId], command)
        if (result.publicationId !== publicationId) throw interrupted()
        if (data.command.kind === 'cancel' && result.state !== 'cancelled') throw interrupted()
        return result
      }
      const { kind, publicationId: id, title, digest, content } = data.command
      if (!expectedKey) return kind === 'inspect'
        ? { state: 'login_required', conclusion: 'unknown', title, evidence: [], reason: reauthorize().message }
        : { state: 'needs_attention', reason: reauthorize().message }
      if (typeof id !== 'string' || !uuidPattern.test(id)) throw unavailable()
      if (kind === 'prepare' && object(content)) {
        let current: Identity
        try { current = await verify() } catch (error) {
          if (error instanceof ChannelLoginError) return { state: 'needs_attention', reason: error.message }
          throw error
        }
        if (content.phoneExchangeAssistant === 'requested') return { state: 'needs_attention', reason: '暂不能核验电话交换助手权益，请关闭该选项后预填' }
        let cliContent = content
        if (content.recruitmentType === 'part_time' && object(content.details)) {
          const { period, ...details } = content.details
          cliContent = { ...content, details: { ...details, workPeriod: period } }
        }
        prepared = undefined
        const result = await run(['hr', 'jobs', 'publish', 'prepare', '--input', '-'], 'hr.jobs.publish.prepare', { publicationId: id, content: cliContent })
        if (result.publicationId !== id) throw interrupted()
        if (result.state === 'needs_attention') {
          const choices = [result.positionCandidates, result.addressCandidates].find(Array.isArray)
          const labels = choices?.filter(object).map(item => item.positionName ?? item.relationName ?? item.showName ?? item.address)
            .filter((label): label is string => typeof label === 'string' && !!label.trim() && label.length <= 120 && !/[\x00-\x1f]/u.test(label)).slice(0, 6) ?? []
          const reason = typeof result.reason === 'string' ? result.reason.slice(0, 300) : '请核对职类和工作地址'
          return { state: 'needs_attention', reason: reason + (labels.length ? '。BOSS 候选项：' + [...new Set(labels)].join('、') : '') }
        }
        const expires = typeof result.expiresAt === 'string' ? Date.parse(result.expiresAt) : NaN
        if (result.state !== 'awaiting_confirmation' || !object(result.snapshot) || typeof result.digest !== 'string'
          || !digestPattern.test(result.digest) || !Number.isFinite(expires) || expires <= Date.now()) throw interrupted()
        const snapshot = snapshotOf(result.snapshot, content, current, result.warnings)
        prepared = { id, digest: result.digest, expires }
        return { state: result.state, digest: result.digest, snapshot, expiresAt: result.expiresAt }
      }
      if (kind === 'submit') {
        const attempt = prepared
        prepared = undefined
        if (!attempt || attempt.id !== id || attempt.digest !== digest || attempt.expires <= Date.now())
          return { state: 'needs_attention', reason: '确认已失效，未调用发布。请重新预填核对' }
        try { await verify() } catch (error) {
          if (error instanceof ChannelLoginError) return { state: 'needs_attention', reason: '未调用发布。' + error.message }
          throw error
        }
        if (attempt.expires <= Date.now()) return { state: 'needs_attention', reason: '确认已过期，未调用发布' }
        const result = await run(['hr', 'jobs', 'publish', 'confirm', id, '--digest', attempt.digest, '--yes'], 'hr.jobs.publish.confirm')
        const jobId = result.jobId ?? (object(result.result) ? result.result.jobId : undefined)
        if (result.publicationId === id && result.state === 'submitted' && typeof jobId === 'string' && /^[A-Za-z0-9_-]{1,160}$/u.test(jobId))
          return { state: 'submitted', bossReceiptJobId: jobId, reason: 'BOSS 已接收提交，不代表审核通过或职位已上线' }
        if (result.publicationId === id && (result.state === 'expired' || (result.state === 'needs_attention' && result.writeDispatched === false)))
          return { state: 'needs_attention', reason: 'CLI 已拒绝本次确认，未调用发布。请重新预填核对' }
        return { state: 'unknown', reason: '未取得可靠发布回执，请在 BOSS 职位管理中核对，勿重发' }
      }
      if (kind === 'inspect' && typeof title === 'string') {
        try { await verify() } catch (error) {
          if (error instanceof ChannelLoginError && error.code === 'BOSS_CLI_LOGIN_REQUIRED')
            return { state: 'login_required', conclusion: 'unknown', title, evidence: [], reason: error.message }
          throw error
        }
        const result = await run(['hr', 'jobs', 'list', '--page', '1'], 'hr.jobs.list')
        const rows = [result.jobList, result.items, result.list, result.data].find(Array.isArray)
        if (!rows) return { state: 'unavailable', conclusion: 'unknown', title, evidence: [], reason: '平台未返回可识别的职位列表' }
        const receiptJobId = typeof data.command.receiptJobId === 'string' && /^[A-Za-z0-9_-]{1,160}$/u.test(data.command.receiptJobId)
          ? data.command.receiptJobId : undefined
        if (receiptJobId) {
          const exact = rows.filter(row => object(row) && [row.jobId, row.encryptJobId, row.encryptId]
            .some(value => typeof value === 'string' && value === receiptJobId))
          if (exact.length === 1 && object(exact[0])) {
            const match = exact[0]
            const identity = [match.encryptJobId, match.encryptId, match.jobId]
              .find((value): value is string => typeof value === 'string' && /^[A-Za-z0-9_.=~-]{1,160}$/u.test(value))
            let detail: Json = match
            if (identity) {
              try {
                const response = await run(['hr', 'jobs', 'detail', identity], 'hr.jobs.detail')
                if (object(response.job)) detail = response.job
                else if (Object.keys(response).length) detail = response
              } catch { /* List evidence still proves an exact receipt match. */ }
            }
            const status = compactText(detail.jobStatusDesc) || compactText(detail.statusDesc) || compactText(detail.status)
              || compactText(match.jobStatusDesc) || compactText(match.statusDesc) || compactText(match.status)
            return { state: 'matched', conclusion: 'unknown', title,
              reason: `已按提交回执匹配到 BOSS 职位${status ? `（${status}）` : ''}；审核或上线结论仍需在 BOSS 页面确认`,
              evidence: [`提交回执 jobId=${receiptJobId}`, ...(identity ? [`BOSS 职位标识=${identity}`] : []), ...(status ? [`BOSS 职位状态=${status}`] : [])] }
          }
        }
        const count = rows.filter(row => object(row) && (row.positionName === title || row.jobName === title)).length
        return { state: count ? 'candidates_found' : 'unavailable', conclusion: 'unknown', title,
          evidence: count ? [`职位列表首屏有 ${count} 条同名记录`] : [], reason: '只检查了第一页，不能据此确认本次发布结果' }
      }
      throw unavailable()
    },
    abandon() { abandoned = true },
  }
}
