import { createHash, randomUUID } from 'node:crypto'
import { parseChannelLoginAction, type ChannelConnectionScope, type ChannelCredentialEnvelope, type ChannelLoginAction, type ChannelLoginView } from '@smartrecruit-pro/contracts'
import { ChannelCredentialCipher } from './credential-cipher.js'
import { channelScopeKey, normalizeChannelScope } from './scope.js'
import { ChannelLoginError, PostgresChannelLoginStore, type ChannelLoginStore, type LoginReservation } from './login-store.js'
import { spawnLoginChild, type LoginChild } from './login-child.js'
import { spawnDesktopLoginChild } from './desktop-login-child.js'
import { readChannelLoginConfig } from './login-config.js'
import { remoteLoginChild } from './remote-login-child.js'
import { bossCliAccountRef, bossCliLoginChild } from './boss-cli-child.js'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'

export interface ChannelLoginService {
  readonly cli?: boolean
  start(scope: ChannelConnectionScope, expectedRevision: number, sessionId?: string, purpose?: 'login' | 'publication' | 'inspection'): Promise<ChannelLoginView>
  read(scope: ChannelConnectionScope, sessionId: string): Promise<ChannelLoginView>
  act(scope: ChannelConnectionScope, sessionId: string, sequence: number, action: ChannelLoginAction): Promise<ChannelLoginView>
  stop(scope: ChannelConnectionScope, sessionId: string): Promise<ChannelLoginView>
  recover?(scope: ChannelConnectionScope, expectedRevision: number): Promise<void>
  logout?(scope: ChannelConnectionScope, expectedRevision: number): Promise<void>
  publication?(scope: ChannelConnectionScope, sessionId: string, command: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}
interface Entry {
  scope: ChannelConnectionScope
  purpose: 'login' | 'publication' | 'inspection'
  reservation: LoginReservation
  child: LoginChild
  sequence: number
  busy: boolean
  lastAction: number
  terminal: ChannelLoginView | null
  stopped?: boolean
  pendingSnapshot?: string | undefined
  pendingEnvelope?: ChannelCredentialEnvelope | undefined
  bindingKey?: string | undefined
  saveRequested?: boolean
  publicationReady?: boolean
  smsReady?: boolean
  guidedReady?: boolean
  loginVerified?: boolean
  loginFeedback?: ChannelLoginView['loginFeedback']
  smsFeedback?: ChannelLoginView['smsFeedback']
  identity?: { recruiterName: string; companyName: string; confirmedAt: string; verification: 'user_confirmed' }
}
const unavailable = () => new ChannelLoginError(404, 'CHANNEL_LOGIN_NOT_FOUND', '登录会话不存在或不属于当前账号')
const stale = () => new ChannelLoginError(409, 'CHANNEL_LOGIN_STALE', '登录画面已变化，请刷新后重试')
const nativeAccount = (scope: ChannelConnectionScope) => 'platform-' + createHash('sha256').update(channelScopeKey(scope)).digest('hex').slice(0, 48)

export class LocalChannelLoginService implements ChannelLoginService {
  private readonly runtimeId = randomUUID()
  private readonly entries = new Map<string, Entry>()
  private closing = false
  private readonly timer: NodeJS.Timeout
  constructor(private readonly store: ChannelLoginStore, private readonly cipher: ChannelCredentialCipher,
    private readonly createChild: () => LoginChild = spawnLoginChild, private readonly capacity = 2,
    private readonly channel = 'chrome', private readonly now = Date.now, private readonly desktop = false, private readonly native = false,
    readonly cli = false) {
    this.timer = setInterval(() => { void this.sweep() }, 15_000)
    this.timer.unref()
  }
  private find(input: ChannelConnectionScope, id: string): Entry {
    const entry = this.entries.get(id)
    if (!entry || channelScopeKey(input) !== channelScopeKey(entry.scope)) throw unavailable()
    return entry
  }
  private terminal(entry: Entry, state: ChannelLoginView['state']): ChannelLoginView {
    return { sessionId: entry.reservation.sessionId, state, sequence: entry.sequence,
      expiresAt: entry.reservation.expiresAt, frame: null,
      ...(this.cli ? { cliLogin: true as const } : {}),
      ...(entry.guidedReady ? { guidedLoginProtocol: 1 as const } : {}),
      ...(entry.smsReady ? { smsLoginProtocol: 1 as const } : {}),
      ...(state === 'saved' && entry.loginVerified ? { loginVerified: true as const } : {}) }
  }
  private async finish(entry: Entry): Promise<ChannelLoginView> {
    if (entry.terminal && entry.terminal.state !== 'recovery_required') return entry.terminal
    try {
      if (!entry.stopped) {
        const stopped = await entry.child.request('stop', { capture: false }) as { closed?: boolean }
        if (stopped?.closed !== true) throw new Error('CHANNEL_BROWSER_CLOSE_UNCONFIRMED')
        entry.stopped = true
      }
      await this.store.finish(entry.scope, entry.reservation.sessionId, this.runtimeId, null)
      entry.terminal = this.terminal(entry, 'closed')
    } catch {
      // A timeout/crash is not proof of browser termination. Keep its durable capacity slot.
      await this.store.recovery(entry.scope, entry.reservation.sessionId, this.runtimeId).catch(() => undefined)
      entry.terminal = this.terminal(entry, 'recovery_required')
      entry.lastAction = this.now()
      return entry.terminal
    }
    entry.child.abandon(); entry.pendingSnapshot = undefined; entry.pendingEnvelope = undefined
    entry.lastAction = this.now()
    return entry.terminal
  }
  private async save(entry: Entry): Promise<ChannelLoginView> {
    if (!entry.saveRequested || !(this.desktop || this.cli)) throw stale()
    if (!entry.stopped) {
      try {
        const stopped = await entry.child.request('stop', { capture: true }) as { closed?: boolean; profileArchive?: unknown; accountRef?: unknown; bindingKey?: unknown }
        if (stopped.closed !== true) throw new Error('CHANNEL_BROWSER_CLOSE_UNCONFIRMED')
        entry.stopped = true
        if (this.native || this.cli) {
          if (stopped.accountRef !== (this.cli ? bossCliAccountRef(entry.scope) : nativeAccount(entry.scope))
            || (this.cli && (typeof stopped.bindingKey !== 'string' || !/^[a-f0-9]{64}$/u.test(stopped.bindingKey)))) {
            entry.saveRequested = false
            return this.finish(entry)
          }
          entry.pendingSnapshot = stopped.accountRef as string
          if (this.cli) entry.bindingKey = stopped.bindingKey as string
        } else {
          if (typeof stopped.profileArchive !== 'string' || !stopped.profileArchive.length
            || stopped.profileArchive.length > 5_592_408 || !/^[A-Za-z0-9+/]+={0,2}$/.test(stopped.profileArchive)
            || Buffer.from(stopped.profileArchive, 'base64').toString('base64') !== stopped.profileArchive) throw new Error('CHANNEL_PROFILE_INVALID')
          entry.pendingSnapshot = stopped.profileArchive
        }
      } catch {
        await this.store.recovery(entry.scope, entry.reservation.sessionId, this.runtimeId).catch(() => undefined)
        entry.terminal = this.terminal(entry, 'recovery_required')
        return entry.terminal
      }
    }
    try {
      if (!entry.pendingEnvelope) {
        if (!entry.pendingSnapshot) throw new Error('CHANNEL_PROFILE_MISSING')
        const plaintext = Buffer.from(JSON.stringify(this.cli
          ? { format: 'boss-cli-account-v1', accountRef: entry.pendingSnapshot, bindingKey: entry.bindingKey }
          : this.native
          ? { format: 'boss-native-account-v1', accountRef: entry.pendingSnapshot, identity: entry.identity }
          : { format: 'desktop-profile-v1', archive: entry.pendingSnapshot, identity: entry.identity }))
        try { entry.pendingEnvelope = this.cipher.seal(entry.scope, entry.reservation.credentialRevision + 1, plaintext) }
        finally { plaintext.fill(0) }
        entry.pendingSnapshot = undefined
      }
      // finish is fenced, transactional and idempotent for the exact encrypted snapshot.
      if (this.cli) await this.store.finish(entry.scope, entry.reservation.sessionId, this.runtimeId, entry.pendingEnvelope, true, entry.bindingKey)
      else await this.store.finish(entry.scope, entry.reservation.sessionId, this.runtimeId, entry.pendingEnvelope, entry.loginVerified === true)
      entry.pendingEnvelope = undefined
      entry.terminal = this.terminal(entry, 'saved')
      entry.lastAction = this.now()
      entry.child.abandon()
      return entry.terminal
    } catch (error) {
      if (error instanceof ChannelLoginError && error.code === 'BOSS_CLI_BINDING_CONFLICT') {
        await this.finish(entry)
        throw error
      }
      return this.terminal(entry, 'save_failed')
    }
  }
  private async render(entry: Entry): Promise<ChannelLoginView> {
    let view: { state?: string; frame?: ChannelLoginView['frame']; pageIssue?: unknown; cliLogin?: boolean;
      loginVerified?: boolean; scanStarted?: boolean; scanPending?: boolean; loginFeedback?: ChannelLoginView['loginFeedback'] }
    for (let attempt = 0; ; attempt++) {
      try { view = await entry.child.request('view') as typeof view; break }
      catch (error) {
        if (!(error instanceof ChannelLoginError) || error.code !== 'DESKTOP_FRAME_NOT_READY' || attempt >= 4) throw error
        await new Promise(resolve => setTimeout(resolve, 500))
      }
    }
    if (view?.state === 'page_unavailable') return { ...this.terminal(entry, 'page_unavailable'),
      ...(view.pageIssue === 'returned_to_blank' ? { pageIssue: 'returned_to_blank' as const } : {}) }
    if (this.cli && view?.cliLogin === true) {
      if (view.loginVerified === true) {
        entry.loginVerified = true
        entry.saveRequested = true
        return this.save(entry)
      }
      return { ...this.terminal(entry, 'verification_pending'), cliLogin: true as const,
        loginSession: view.scanStarted && view.scanPending ? 'scanning' as const : 'scan_required' as const,
        loginFeedback: { state: 'ready' as const,
          reason: view.scanStarted && view.scanPending
            ? '请在刚打开的专属 BOSS 窗口中扫码；扫码后系统会核验招聘者与公司'
            : '点击“打开扫码登录”后，在专属浏览器窗口中用 BOSS App 扫码' } }
    }
    // A protected-looking URL is not proof of an authenticated recruiter account.
    if (view?.state === 'verification_pending') return { ...this.terminal(entry, 'verification_pending'),
      ...(entry.loginFeedback ? { loginFeedback: entry.loginFeedback } : {}) }
    if (view?.state === 'closed') return this.finish(entry)
    if (view?.state !== 'waiting_login') throw new ChannelLoginError(503, 'CHANNEL_LOGIN_STATE_INVALID', '登录运行器返回了未知状态')
    const frame = view.frame
    if (!frame || frame.width !== 1280 || frame.height !== 800 || typeof frame.image !== 'string'
      || !/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(frame.image) || frame.image.length > 1_400_000) {
      throw new ChannelLoginError(503, 'CHANNEL_LOGIN_FRAME_INVALID', '登录画面暂不可用')
    }
    return { ...this.terminal(entry, 'waiting_login'), frame,
      ...(entry.smsReady ? { smsLoginProtocol: 1 as const } : {}),
      ...(entry.guidedReady ? { guidedLoginProtocol: 1 as const } : {}),
      ...(entry.loginFeedback ? { loginFeedback: entry.loginFeedback } : {}),
      ...(entry.smsFeedback ? { smsFeedback: entry.smsFeedback } : {}) }
  }
  async start(input: ChannelConnectionScope, expectedRevision: number, requestedSessionId: string = randomUUID(),
    purpose: 'login' | 'publication' | 'inspection' = 'login'): Promise<ChannelLoginView> {
    const scope = normalizeChannelScope(input)
    if (this.closing || scope.provider !== 'boss') throw new ChannelLoginError(503, 'CHANNEL_LOGIN_DISABLED', '渠道登录服务未启用')
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(requestedSessionId))
      throw new ChannelLoginError(400, 'CHANNEL_LOGIN_INPUT_INVALID', '登录参数无效')
    const reservation = this.cli ? await this.store.acquire(scope, expectedRevision, requestedSessionId, this.runtimeId, this.capacity, true)
      : await this.store.acquire(scope, expectedRevision, requestedSessionId, this.runtimeId, this.capacity)
    if (this.closing) {
      await this.store.finish(scope, reservation.sessionId, this.runtimeId, null)
      throw new ChannelLoginError(503, 'CHANNEL_LOGIN_DISABLED', '登录服务正在关闭')
    }
    let child: LoginChild
    try { child = this.createChild() }
    catch (error) {
      // No child was created, so this reservation can be released without terminating a browser.
      await this.store.finish(scope, reservation.sessionId, this.runtimeId, null)
      throw error
    }
    const entry: Entry = { scope, purpose, reservation, child, sequence: 1, busy: true, lastAction: this.now(), terminal: null }
    this.entries.set(reservation.sessionId, entry)
    try {
      let storageState: unknown
      if (reservation.credentialEnvelope) {
        const buffer = this.cipher.open(scope, reservation.credentialRevision, reservation.credentialEnvelope)
        try {
          storageState = JSON.parse(buffer.toString('utf8'))
          if (this.cli) {
            const profile = storageState as { format?: string; accountRef?: unknown; bindingKey?: unknown }
            if (profile?.format === 'desktop-profile-v1' || profile?.format === 'boss-native-account-v1') storageState = undefined
            else if (profile?.format !== 'boss-cli-account-v1' || profile.accountRef !== bossCliAccountRef(scope)
              || typeof profile.bindingKey !== 'string' || !/^[a-f0-9]{64}$/u.test(profile.bindingKey)) throw new Error('Invalid CLI account')
          } else if (this.native) {
            const profile = storageState as { format?: string; accountRef?: unknown }
            if (profile?.format === 'desktop-profile-v1') storageState = undefined
            else if (profile?.format !== 'boss-native-account-v1' || profile.accountRef !== nativeAccount(scope)) throw new Error('Invalid native account')
          } else if (this.desktop) {
            const profile = storageState as { format?: string; archive?: unknown }
            if (profile?.format !== 'desktop-profile-v1' || typeof profile.archive !== 'string' || !profile.archive.length
              || profile.archive.length > 5_592_408) throw new Error('Invalid desktop profile')
          } else if (!storageState || typeof storageState !== 'object' || !Array.isArray((storageState as { cookies?: unknown }).cookies)
            || !Array.isArray((storageState as { origins?: unknown }).origins)) throw new Error('Invalid stored state')
        } catch { throw new ChannelLoginError(409, 'CHANNEL_LOGIN_STATE_INVALID', '保存的登录状态不可用，请联系管理员重新授权') }
        finally { buffer.fill(0) }
      }
      const initialized = await child.request('init', this.desktop ? {
        binding: { ...scope, sessionId: reservation.sessionId, generation: expectedRevision + 1 },
        ...(this.cli ? { accountRef: (storageState as { accountRef?: string } | undefined)?.accountRef ?? null,
          bindingKey: (storageState as { bindingKey?: string } | undefined)?.bindingKey, purpose }
          : this.native ? { accountRef: (storageState as { accountRef?: string } | undefined)?.accountRef ?? null,
          expiresAt: Date.parse(reservation.expiresAt) }
          : { profileArchive: (storageState as { archive?: string } | undefined)?.archive ?? null }),
      } : { channel: this.channel, storageState }) as { publicationProtocol?: number; smsLoginProtocol?: number; guidedLoginProtocol?: number }
      entry.publicationReady = initialized?.publicationProtocol === 1
      entry.smsReady = this.desktop && initialized?.smsLoginProtocol === 1
      entry.guidedReady = this.desktop && initialized?.guidedLoginProtocol === 1
      await this.store.assertActive(scope, reservation.sessionId, this.runtimeId)
      if (this.cli) {
        await child.request('act', { action: { kind: 'refresh' }, purpose: 'login' })
        return await this.render(entry)
      }
      try { return await this.render(entry) }
      catch { return this.terminal(entry, 'page_unavailable') }
    } catch (error) {
      const stopped = await this.finish(entry)
      if (stopped.state === 'recovery_required')
        throw new ChannelLoginError(503, 'CHANNEL_LOGIN_RECOVERY_REQUIRED', '桌面启动异常，关闭尚未确认，请检查并恢复运行会话')
      throw error
    }
    finally { entry.busy = false }
  }
  private async operate(input: ChannelConnectionScope, sessionId: string,
    operation: (entry: Entry) => Promise<ChannelLoginView>): Promise<ChannelLoginView> {
    const entry = this.find(input, sessionId)
    if (entry.busy) throw stale()
    if (entry.terminal) return entry.terminal
    entry.busy = true
    try {
      if (this.now() >= Date.parse(entry.reservation.expiresAt)) return await this.finish(entry)
      try { if (!entry.pendingEnvelope) await this.store.assertActive(entry.scope, sessionId, this.runtimeId) }
      catch (error) { await this.finish(entry); throw error }
      return await operation(entry)
    } finally { entry.busy = false }
  }
  read(scope: ChannelConnectionScope, id: string): Promise<ChannelLoginView> {
    return this.operate(scope, id, async entry => {
      entry.sequence += 1
      if (entry.saveRequested) return this.save(entry)
      // CLI confirmation closes and persists through the same two-phase
      // stop/capture path as other runtimes, not a parallel credential store.
      // A screenshot/navigation race or IPC timeout does not mean cancellation.
      return this.render(entry)
    })
  }
  act(scope: ChannelConnectionScope, id: string, sequence: number, input: ChannelLoginAction): Promise<ChannelLoginView> {
    const action = parseChannelLoginAction(input)
    return this.operate(scope, id, async entry => {
      if (!Number.isSafeInteger(sequence) || sequence !== entry.sequence) throw stale()
      entry.sequence += 1; entry.lastAction = this.now()
      if (entry.saveRequested) throw stale()
      if (this.cli && action.kind === 'save_session') {
        const result = await entry.child.request('act', { action, purpose: 'login' }) as { scanReady?: boolean; loginVerified?: boolean }
        if (result?.scanReady !== true || result.loginVerified !== true)
          throw new ChannelLoginError(409, 'BOSS_SCAN_PENDING', '请先在专属 BOSS 窗口中完成扫码，再核验招聘者与公司')
        entry.loginVerified = true
        return { ...this.terminal(entry, 'verification_pending'), cliLogin: true,
          loginSession: 'saving', loginFeedback: { state: 'verifying', reason: '招聘者与公司已核验，正在关闭专属窗口并保存登录凭据' } }
      }
      if (action.kind === 'login_mode' || action.kind === 'verify_login') {
        if (!entry.guidedReady) throw new ChannelLoginError(409, 'CHANNEL_GUIDED_LOGIN_UNAVAILABLE', '当前执行器尚不支持引导登录，请升级执行器')
        entry.loginFeedback = undefined
        if (action.kind === 'login_mode') entry.smsFeedback = undefined
        const result = await entry.child.request('act', { action }) as { loginFeedback?: ChannelLoginView['loginFeedback']; loginVerified?: boolean }
        if (!result?.loginFeedback || !['ready', 'verifying', 'needs_attention'].includes(result.loginFeedback.state)
          || (result.loginFeedback.stage !== undefined && (result.loginFeedback.state !== 'ready' || !['qr_ready', 'sms_ready', 'authenticated'].includes(result.loginFeedback.stage)))
          || typeof result.loginFeedback.reason !== 'string' || result.loginFeedback.reason.length > 500) throw new ChannelLoginError(503, 'CHANNEL_LOGIN_RESULT_INVALID', '登录状态核验结果不明，尚未保存')
        entry.loginFeedback = result.loginFeedback
        if (action.kind === 'verify_login' && result.loginVerified === true && result.loginFeedback.state === 'ready' && (!result.loginFeedback.stage || result.loginFeedback.stage === 'authenticated')) {
          entry.loginVerified = true
          entry.saveRequested = true
          return this.save(entry)
        }
        return this.render(entry)
      }
      if (action.kind === 'save_session' || action.kind === 'confirm_identity') {
        if (this.native) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_CONFIRM_UNAVAILABLE', '请先使用核验登录')
        if (!this.desktop && !this.cli) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_CONFIRM_UNAVAILABLE', '请使用独立桌面登录')
        entry.saveRequested = true
        if (action.kind === 'confirm_identity') entry.identity = { recruiterName: action.recruiterName, companyName: action.companyName,
          confirmedAt: new Date(this.now()).toISOString(), verification: 'user_confirmed' }
        return this.save(entry)
      }
      if (action.kind === 'sms_request' || action.kind === 'sms_login') {
        entry.loginFeedback = undefined
        if (!entry.smsReady) throw new ChannelLoginError(409, 'CHANNEL_SMS_UNAVAILABLE', '当前执行器尚不支持快捷短信登录')
        const result = await entry.child.request('act', { action }) as { smsFeedback?: ChannelLoginView['smsFeedback'] }
        if (!result?.smsFeedback || !['awaiting_code', 'needs_attention', 'login_clicked'].includes(result.smsFeedback.state)
          || typeof result.smsFeedback.reason !== 'string' || result.smsFeedback.reason.length > 500) throw new ChannelLoginError(503, 'CHANNEL_SMS_RESULT_INVALID', '登录结果不明，请查看平台画面，勿重复操作')
        entry.smsFeedback = result.smsFeedback
      } else await entry.child.request('act', { action })
      return this.render(entry)
    })
  }
  async stop(scope: ChannelConnectionScope, id: string): Promise<ChannelLoginView> {
    const entry = this.find(scope, id)
    if (entry.busy) throw stale()
    entry.busy = true
    try {
      if (!this.cli || entry.terminal) return await this.finish(entry)
      if (entry.loginVerified !== true) {
        const cancelled = await this.finish(entry)
        entry.terminal = this.terminal(entry, 'closed')
        return entry.terminal
      }
      try { await this.store.assertActive(entry.scope, id, this.runtimeId) }
      catch (error) { await this.finish(entry); throw error }
      const stopped = await entry.child.request('stop', { capture: true }) as { closed?: boolean; accountRef?: unknown; bindingKey?: unknown }
      if (stopped?.closed !== true) throw new Error('CHANNEL_BROWSER_CLOSE_UNCONFIRMED')
      entry.stopped = true
      if (typeof stopped.accountRef !== 'string' || !stopped.accountRef.startsWith('connection-')
        || typeof stopped.bindingKey !== 'string' || !/^[a-f0-9]{64}$/u.test(stopped.bindingKey))
        throw new Error('CHANNEL_PROFILE_MISSING')
      entry.pendingSnapshot = stopped.accountRef
      entry.bindingKey = stopped.bindingKey
      if (this.cli) {
        const plain = Buffer.from(JSON.stringify({ format: 'boss-cli-account-v1', accountRef: stopped.accountRef, bindingKey: stopped.bindingKey }))
        try { entry.pendingEnvelope = this.cipher.seal(entry.scope, entry.reservation.credentialRevision + 1, plain) }
        finally { plain.fill(0) }
        entry.saveRequested = true
        entry.pendingSnapshot = undefined
        return await this.save(entry)
      }
      return await this.save(entry)
    } catch (error) {
      if (error instanceof ChannelLoginError && error.code === 'BOSS_SCAN_PENDING') throw error
      await this.store.recovery(entry.scope, id, this.runtimeId).catch(() => undefined)
      entry.terminal = this.terminal(entry, 'recovery_required')
      return entry.terminal
    } finally { entry.busy = false }
  }
  async logout(input: ChannelConnectionScope, expectedRevision: number): Promise<void> {
    if (!this.cli || !this.store.clearAccount) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_LOGOUT_UNSUPPORTED', '当前执行模式不支持退出 BOSS 登录')
    const scope = normalizeChannelScope(input)
    const sessionId = randomUUID()
    const reservation = await this.store.acquire(scope, expectedRevision, sessionId, this.runtimeId, this.capacity, true)
    let child: LoginChild | undefined
    try {
      if (!reservation.credentialEnvelope) throw new ChannelLoginError(409, 'BOSS_CLI_LOGIN_REQUIRED', '当前连接尚未绑定 BOSS 账号')
      const buffer = this.cipher.open(scope, reservation.credentialRevision, reservation.credentialEnvelope)
      let profile: { format?: unknown; accountRef?: unknown; bindingKey?: unknown }
      try { profile = JSON.parse(buffer.toString('utf8')) as typeof profile } finally { buffer.fill(0) }
      if (profile.format !== 'boss-cli-account-v1' || profile.accountRef !== bossCliAccountRef(scope)
        || typeof profile.bindingKey !== 'string' || !/^[a-f0-9]{64}$/u.test(profile.bindingKey))
        throw new ChannelLoginError(409, 'CHANNEL_LOGIN_STATE_INVALID', '保存的登录状态不可用，无法退出 BOSS 登录')
      child = this.createChild()
      await child.request('init', { binding: { ...scope, sessionId, generation: expectedRevision + 1 },
        accountRef: profile.accountRef, bindingKey: profile.bindingKey, purpose: 'logout' })
      await child.request('publication', { command: { kind: 'logout' } })
      const stopped = await child.request('stop', { capture: false }) as { closed?: boolean }
      if (stopped?.closed !== true) throw new ChannelLoginError(503, 'CHANNEL_LOGIN_RECOVERY_REQUIRED', 'BOSS CLI 退出后未能确认关闭，请检查运行会话')
      await this.store.clearAccount(scope, sessionId, this.runtimeId)
    } catch (error) {
      try {
        child?.abandon()
        if (child) await child.request('stop', { capture: false }).catch(() => undefined)
        await this.store.finish(scope, sessionId, this.runtimeId, null).catch(() => undefined)
      } catch { /* Recovery is best effort; the original failure remains authoritative. */ }
      throw error
    }
  }

  async recover(input: ChannelConnectionScope, expectedRevision: number): Promise<void> {
    if (!this.cli) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_RECOVERY_UNSUPPORTED', '当前执行模式不支持自动恢复旧会话')
    const scope = normalizeChannelScope(input)
    const key = channelScopeKey(scope)
    if ([...this.entries.values()].some(entry => channelScopeKey(entry.scope) === key
      && (!entry.terminal || entry.terminal.state === 'recovery_required'))) {
      throw new ChannelLoginError(409, 'CHANNEL_LOGIN_RECOVERY_ACTIVE', '当前服务仍持有该连接会话，请先关闭登录窗口或稍后重试')
    }
    if (!this.store.recoverStale) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_RECOVERY_UNSUPPORTED', '当前登录存储不支持恢复旧会话')
    await this.store.recoverStale(scope, expectedRevision, this.runtimeId)
  }

  async publication(scope: ChannelConnectionScope, id: string, command: Record<string, unknown>): Promise<unknown> {
    const entry = this.find(scope, id)
    if (!this.desktop || !entry.publicationReady || this.closing || entry.busy || entry.terminal || entry.saveRequested
      || this.now() >= Date.parse(entry.reservation.expiresAt)) throw stale()
    entry.busy = true
    try {
      await this.store.assertActive(entry.scope, id, this.runtimeId)
      entry.sequence += 1
      if (this.native || this.cli) return await entry.child.request('publication', { command })
      const { publicationId: _publicationId, ...legacyCommand } = command
      return await entry.child.request('publication', { command: legacyCommand })
    } finally { entry.busy = false }
  }
  async withBossCli<T>(scope: ChannelConnectionScope, revision: number,
    operation: (run: (args: readonly string[], command: string) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
    if (!this.cli) throw unavailable()
    const session = await this.start(scope, revision, randomUUID(), 'inspection')
    let completed = false
    try {
      const result = await operation(async (args, command) => await this.publication(scope, session.sessionId,
        { kind: 'workbench', args, operation: command }) as Record<string, unknown>)
      completed = true
      return result
    } finally {
      const view = await this.stop(scope, session.sessionId)
      if (completed && view.state === 'recovery_required')
        throw new ChannelLoginError(503, 'CHANNEL_LOGIN_RECOVERY_REQUIRED', 'BOSS 运行会话未确认关闭，请核对后再操作')
    }
  }
  async sweep(): Promise<void> {
    for (const [id, entry] of this.entries) {
      if (entry.busy) continue
      if (entry.terminal) {
        if (entry.terminal.state === 'recovery_required') {
          if (this.cli) await this.stop(entry.scope, id).catch(() => undefined)
          continue
        }
        if (this.now() - entry.lastAction > 60_000) this.entries.delete(id)
        continue
      }
      if (this.now() >= Date.parse(entry.reservation.expiresAt)) {
        await this.stop(entry.scope, id).catch(() => undefined)
      } else if (this.cli && entry.purpose === 'login') {
        // The verified result must not depend on an active Web tab.
        entry.busy = true
        try {
          if (!entry.pendingEnvelope) await this.store.assertActive(entry.scope, id, this.runtimeId)
          if (entry.saveRequested) await this.save(entry)
          else await this.render(entry)
        } catch { /* A background check can retry without cancelling the login. */ }
        finally { entry.busy = false }
      }
    }
  }
  async close(): Promise<void> {
    this.closing = true; clearInterval(this.timer)
    await Promise.all([...this.entries.values()].map(async entry => {
      if (entry.busy) {
        entry.terminal = this.terminal(entry, 'recovery_required')
        entry.child.abandon()
        await this.store.recovery(entry.scope, entry.reservation.sessionId, this.runtimeId)
      } else await this.stop(entry.scope, entry.reservation.sessionId)
    }))
  }
}

export function createConfiguredChannelLogin(pool: RepositoryPool, enabled: boolean): LocalChannelLoginService | undefined {
  return createChannelLoginFromConfig(pool, readChannelLoginConfig(enabled))
}

export function createChannelLoginFromConfig(pool: RepositoryPool, config: ReturnType<typeof readChannelLoginConfig>): LocalChannelLoginService | undefined {
  if (!config) return undefined
  try {
    const native = config.mode === 'native'
    const child = config.cli ? () => bossCliLoginChild(config.cli!)
      : config.endpoint ? () => remoteLoginChild(config.endpoint!, config.token, native) : () => spawnDesktopLoginChild()
    return new LocalChannelLoginService(new PostgresChannelLoginStore(pool),
      new ChannelCredentialCipher(config.keys, config.activeKeyId), child, config.capacity, 'chromium', Date.now, true, native, !!config.cli)
  } finally { for (const key of config.keys.values()) key.fill(0) }
}
