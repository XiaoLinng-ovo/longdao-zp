import { channelPublicationMissingFields, type ChannelConnectionRecord, type ChannelConnectionScope, type ChannelLoginView, type ChannelPublicationExecution, type ChannelPublicationInspection,
  type ChannelPublicationSnapshot, type ChannelPublicationSource, type ChannelPublicationRepublishConfirmation } from '@smartrecruit-pro/contracts'
import { ChannelLoginError } from './login-store.js'
import type { ChannelLoginService } from './login-service.js'
import type { ChannelPublicationStore } from './publication-store.js'
import type { ChannelPublicationExecutionStore } from './publication-execution-store.js'
import { normalizeChannelScope } from './scope.js'
import { desktopError } from './desktop-errors.js'

const invalid = () => new ChannelLoginError(400, 'CHANNEL_PUBLICATION_INPUT_INVALID', '发布参数无效，请重新读取草稿')
const unavailable = () => new ChannelLoginError(409, 'CHANNEL_PUBLICATION_EXECUTION_UNAVAILABLE', '发布任务已过期或结果待核对，请勿重复发布')
const preparable = ['waiting_login', 'needs_attention', 'awaiting_confirmation'] as const
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const confirmationErrorCodes = new Set(['CHANNEL_LOGIN_NOT_FOUND', 'CHANNEL_LOGIN_STALE', 'DESKTOP_SESSION_INACTIVE',
  'DESKTOP_BROWSER_CLOSED', 'PUBLICATION_CONFIRMATION_STALE', 'CHANNEL_DESKTOP_TIMEOUT', 'CHANNEL_DESKTOP_UNAVAILABLE'])

export function publicationSnapshot(value: unknown): ChannelPublicationSnapshot {
  if (!record(value) || !record(value.identity) || !record(value.fields) || !Array.isArray(value.warnings)
    || !['enabled', 'disabled', 'unavailable'].includes(String(value.assistant))
    || JSON.stringify(value).length > 20_000) throw unavailable()
  const strings = (fields: Record<string, unknown>) => Object.keys(fields).length <= 20
    && Object.entries(fields).every(([key, item]) => key.length <= 100 && typeof item === 'string' && item.length <= 5000)
  if (!strings(value.identity) || !strings(value.fields) || !value.identity['招聘者'] || !value.identity['公司名称']
    || value.warnings.length > 10 || value.warnings.some(item => typeof item !== 'string' || item.length > 1000)) throw unavailable()
  return value as unknown as ChannelPublicationSnapshot
}

export class ChannelPublicationExecutionService {
  constructor(private readonly scope: Omit<ChannelConnectionScope, 'connectionId'>,
    private readonly store: Pick<ChannelPublicationExecutionStore, 'create' | 'list' | 'get' | 'transition' | 'isDesktopReleased' | 'restoreSuperseded'>,
    private readonly drafts: Pick<ChannelPublicationStore, 'list'>, private readonly login: ChannelLoginService,
    private readonly inspectionConnection?: (id: string) => Promise<ChannelConnectionRecord>) {}
  list(jobId: string) { return this.store.list(jobId) }
  get(jobId: string, id: string) { return this.store.get(jobId, id) }
  get cli() { return this.login.cli === true }
  async inspect(jobId: string, id: string): Promise<ChannelPublicationInspection> {
    return (await this.inspectSession(jobId, id, false)).inspection
  }
  openInspection(jobId: string, id: string) { return this.inspectSession(jobId, id, true) }
  private async inspectSession(jobId: string, id: string, interactive: boolean) {
    let execution = await this.store.get(jobId, id)
    if (!['unknown', 'submitted', 'published', 'pending_review'].includes(execution.state))
      throw new ChannelLoginError(409, 'CHANNEL_PUBLICATION_INSPECTION_BLOCKED', '任务尚未完成提交阶段，不能打开另一核对会话。')
    const title = execution.snapshot?.fields['职位名称']
    if (!title || title.length > 100 || /[\x00-\x1f]/.test(title) || !this.inspectionConnection || !this.login.publication) throw unavailable()
    if (!await this.store.isDesktopReleased(execution.connectionId))
      throw new ChannelLoginError(409, 'CHANNEL_PUBLICATION_DESKTOP_BUSY', '原平台会话仍在使用，请先关闭发布任务窗口，再进行平台核对。')
    const connection = await this.inspectionConnection(execution.connectionId)
    if (connection.id !== execution.connectionId || connection.status === 'disabled' || connection.provider !== 'boss'
      || connection.ownerUserId !== this.scope.ownerUserId || connection.organizationId !== this.scope.organizationId) throw unavailable()
    const binding = this.binding(execution)
    let session: ChannelLoginView | undefined
    let handedOff = false
    try {
      session = this.cli ? await this.login.start(binding, connection.revision, undefined, 'inspection')
        : await this.login.start(binding, connection.revision)
      if (this.cli) {
        let localStatus: unknown
        try { localStatus = await this.login.publication(binding, session.sessionId, { kind: 'status', publicationId: execution.id }) }
        catch { /* A missing local snapshot must not block BOSS verification. */ }
        const status = record(localStatus) ? localStatus : {}
        const receipt = record(status.result) && typeof status.result.jobId === 'string'
          && /^[A-Za-z0-9_-]{1,160}$/u.test(status.result.jobId) ? status.result.jobId : undefined
        if (execution.state === 'unknown' && status.publicationId === execution.id && status.state === 'submitted' && receipt) {
          execution = await this.store.transition(jobId, execution.id, execution.revision, ['unknown'], { state: 'submitted',
            bossReceiptJobId: receipt, reason: 'CLI 本地发布记录已确认提交；仍需在 BOSS 职位管理核对审核状态' })
        }
      }
      const result = await this.login.publication(binding, session.sessionId, { kind: 'inspect', title, publicationId: execution.id,
        ...(execution.bossReceiptJobId ? { receiptJobId: execution.bossReceiptJobId } : {}) })
      const allowed = ['not_found', 'candidates_found', 'matched', 'login_required', 'unavailable']
      if (!record(result) || !allowed.includes(String(result.state)) || !['failed', 'pending_review', 'published', 'unknown'].includes(String(result.conclusion)) || result.title !== title
        || typeof result.reason !== 'string' || result.reason.length > 1000 || !Array.isArray(result.evidence)
        || result.evidence.length > 20 || result.evidence.some(item => typeof item !== 'string' || item.length > 500)) throw unavailable()
      if (['login_required', 'unavailable'].includes(String(result.state)) && result.conclusion !== 'unknown') throw unavailable()
      // Older executors may infer a verdict from a title-only search. Never expose it as a submission receipt.
      const titleOnly = ['not_found', 'candidates_found'].includes(String(result.state))
      const reason = titleOnly ? result.state === 'not_found'
        ? '本次名称查询未查到职位，不能据此判定本次提交失败。请勿重复发布。'
        : '查到同名候选职位，但未关联本次提交；可能是历史职位，不能据此确认本次发布结果。' : result.reason
      // The new session is evidence only. Never overwrite the original submission ledger.
      let frameUnavailable = false
      const view = await this.login.read(binding, session.sessionId).catch(error => {
        if (interactive) throw error
        frameUnavailable = true
        return { ...session!, frame: null }
      })
      const inspection: ChannelPublicationInspection = { state: result.state as ChannelPublicationInspection['state'], conclusion: 'unknown', title,
        reason: frameUnavailable ? reason + ' 本次平台截图读取失败，查询信息已保留；不是发布回执。' : reason,
        evidence: result.evidence as string[], checkedAt: new Date().toISOString(), frame: view.frame }
      handedOff = interactive && ['waiting_login', 'page_unavailable', 'verification_pending'].includes(view.state)
      if (interactive && !handedOff) throw unavailable()
      return { inspection, login: view, connection }
    } finally {
      if (session && !handedOff) {
        const stopped = await this.login.stop(binding, session.sessionId)
        if (stopped.state !== 'closed' && stopped.state !== 'saved')
          throw new ChannelLoginError(503, 'CHANNEL_PUBLICATION_INSPECTION_CLEANUP', '平台核对会话未能确认关闭，请管理员检查执行器。')
      }
    }
  }
  private binding(execution: ChannelPublicationExecution): ChannelConnectionScope {
    return { ...this.scope, connectionId: execution.connectionId }
  }
  private eligible(source: ChannelPublicationSource) {
    if (source.closed || !source.jdConfirmed || !source.specConfirmed) throw new ChannelLoginError(409,
      'CHANNEL_PUBLICATION_SOURCE_NOT_READY', '岗位已关闭或岗位说明书、JD 尚未确认')
  }
  async start(source: ChannelPublicationSource, input: Record<string, unknown>): Promise<{ execution: ChannelPublicationExecution; login: ChannelLoginView }> {
    this.eligible(source)
    const previous = input.previous
    if ((Object.keys(input).length !== (previous === undefined ? 4 : 5))
      || Object.keys(input).some(key => !['connectionId', 'expectedRevision', 'connectionRevision', 'expectedSourceHash', 'previous'].includes(key))
      || (previous !== undefined && (!record(previous) || Object.keys(previous).length !== 3
        || typeof previous.id !== 'string' || !/^[a-f0-9-]{36}$/.test(previous.id)
        || !Number.isSafeInteger(previous.revision) || Number(previous.revision) < 1 || previous.platformChecked !== true))
      || typeof input.connectionId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.connectionId)
      || !Number.isSafeInteger(input.expectedRevision) || Number(input.expectedRevision) < 1
      || !Number.isSafeInteger(input.connectionRevision) || Number(input.connectionRevision) < 1
      || input.expectedSourceHash !== source.hash) throw invalid()
    normalizeChannelScope({ ...this.scope, connectionId: input.connectionId })
    const draft = (await this.drafts.list(source.jobId)).find(item => item.connectionId === input.connectionId)
    if (!draft || draft.revision !== input.expectedRevision || draft.sourceHash !== source.hash
      || draft.content.title !== source.title || channelPublicationMissingFields(draft.content).length) throw invalid()
    const republish = previous as ChannelPublicationRepublishConfirmation | undefined
    const execution = this.cli
      ? await this.store.create(source.jobId, input.connectionId, draft.revision, source.hash, Number(input.connectionRevision), republish, true)
      : await this.store.create(source.jobId, input.connectionId, draft.revision, source.hash, Number(input.connectionRevision), republish)
    let view: ChannelLoginView | undefined
    try {
      view = this.cli ? await this.login.start(this.binding(execution), Number(input.connectionRevision), execution.sessionId ?? undefined, 'publication')
        : await this.login.start(this.binding(execution), Number(input.connectionRevision), execution.sessionId ?? undefined)
      const saved = await this.store.transition(source.jobId, execution.id, execution.revision, ['opening'],
        { state: 'waiting_login', sessionId: view.sessionId })
      return { execution: saved, login: view }
    } catch (error) {
      if (view) await this.login.stop(this.binding(execution), view.sessionId).catch(() => undefined)
      const released = await this.store.isDesktopReleased(execution.connectionId).catch(() => false)
      const failed = await this.store.transition(source.jobId, execution.id, execution.revision, ['opening'],
        { state: released ? 'failed' : 'needs_attention', reason: released
          ? '平台桌面启动失败，未提交岗位，运行资源已释放'
          : '平台桌面启动异常，本次未提交岗位，运行会话关闭尚未确认，请检查并恢复' }).catch(() => undefined)
      if (!released && execution.sessionId && failed?.sessionId !== execution.sessionId) {
        await this.store.transition(source.jobId, execution.id, execution.revision, ['opening'],
          { state: 'needs_attention', sessionId: execution.sessionId,
            reason: '平台桌面启动异常，本次未提交岗位，运行会话关闭尚未确认，请检查并恢复' }).catch(() => undefined)
      }
      if (republish && !released) await this.store.restoreSuperseded(source.jobId, republish.id, republish.revision + 1).catch(() => undefined)
      throw error
    }
  }
  async prepare(source: ChannelPublicationSource, id: string, revision: number): Promise<ChannelPublicationExecution> {
    this.eligible(source)
    let execution = await this.store.get(source.jobId, id)
    if (execution.revision !== revision || !preparable.includes(execution.state as typeof preparable[number])
      || !execution.sessionId || execution.sourceHash !== source.hash || !this.login.publication) throw unavailable()
    const draft = (await this.drafts.list(source.jobId)).find(item => item.connectionId === execution.connectionId)
    if (!draft || draft.revision !== execution.draftRevision || draft.sourceHash !== source.hash) throw unavailable()
    if (channelPublicationMissingFields(draft.content).length) throw invalid()
    execution = await this.store.transition(source.jobId, id, revision, [...preparable], { state: 'waiting_login', reason: '正在填表，尚未提交' })
    let result: unknown
    try { result = await this.login.publication(this.binding(execution), execution.sessionId!, { kind: 'prepare', content: draft.content, publicationId: execution.id }) }
    catch (error) { return this.store.transition(source.jobId, id, execution.revision, ['waiting_login'],
      { state: 'needs_attention', reason: desktopError(error instanceof ChannelLoginError ? error.code : undefined).message + '；未执行最终发布' }) }
    if (!record(result)) throw unavailable()
    if (result.state === 'needs_attention') return this.store.transition(source.jobId, id, execution.revision, ['waiting_login'],
      { state: 'needs_attention', reason: typeof result.reason === 'string' ? result.reason.slice(0, 1000) : '请检查平台页面' })
    if (result.state !== 'awaiting_confirmation' || typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest)) throw unavailable()
    const snapshot = publicationSnapshot(result.snapshot)
    const expires = typeof result.expiresAt === 'string' ? Date.parse(result.expiresAt) : NaN
    if (this.cli && (!Number.isFinite(expires) || expires <= Date.now())) throw unavailable()
    return this.store.transition(source.jobId, id, execution.revision, ['waiting_login'],
      { state: 'awaiting_confirmation', snapshot, confirmationDigest: result.digest,
        ...(this.cli ? { confirmationExpiresAt: new Date(expires).toISOString() } : {}) })
  }
  async confirm(source: ChannelPublicationSource, id: string, revision: number, digest: string): Promise<ChannelPublicationExecution> {
    const started = performance.now()
    const trace = (stage: string, outcome?: string) => {
      // No draft, account, proof, raw platform text or error message goes to logs.
      const executionId = /^[0-9a-f-]{36}$/.test(id) ? id : undefined
      try { console.info('[channel-publication-confirm] ' + JSON.stringify({ executionId, stage, outcome, elapsedMs: Math.round(performance.now() - started) })) }
      catch { /* A log write failure must not change the publish flow. */ }
    }
    trace('received')
    let execution: ChannelPublicationExecution
    try {
      this.eligible(source)
      execution = await this.store.get(source.jobId, id)
      if (execution.sourceHash !== source.hash || !execution.sessionId || !this.login.publication
        || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw unavailable()
      // Commit intent before touching the platform. A crash leaves a blocking, non-retryable ledger entry.
      execution = await this.store.transition(source.jobId, id, revision, ['awaiting_confirmation'], { state: 'submitting' }, digest)
    } catch (error) { trace('stopped_before_dispatch'); throw error }
    trace('intent_saved')
    let result: unknown
    let desktopReturned = false
    let unknownReason = '发布请求响应中断，无法确认平台是否接收；请查看原窗口，勿重复发布'
    try {
      result = await this.login.publication(this.binding(execution), execution.sessionId!, { kind: 'submit', digest, publicationId: execution.id })
      desktopReturned = true
    } catch (error) {
      const code = error instanceof ChannelLoginError && confirmationErrorCodes.has(error.code) ? error.code : 'UNCLASSIFIED'
      trace('desktop_error', code)
      unknownReason = code === 'CHANNEL_DESKTOP_TIMEOUT'
        ? '执行器等待超时，无法确认点击或平台回执阶段；请查看原窗口，勿重复发布'
        : code === 'PUBLICATION_CONFIRMATION_STALE'
          ? '平台确认凭据已失效，未确认本次点击；请检查原窗口'
          : code === 'DESKTOP_SESSION_INACTIVE' || code === 'DESKTOP_BROWSER_CLOSED' || code === 'CHANNEL_LOGIN_NOT_FOUND'
            ? '原平台会话已关闭，无法读取提交结果；请勿重复发布'
            : code === 'UNCLASSIFIED'
              ? '发布执行器返回异常，平台是否接收无法确认；请查看原窗口，勿重复发布'
              : '发布请求响应中断，无法确认平台是否接收；请查看原窗口，勿重复发布'
      result = { state: 'unknown', reason: unknownReason }
    }
    const receipt = this.cli && record(result) && typeof result.bossReceiptJobId === 'string'
      && /^[A-Za-z0-9_-]{1,160}$/u.test(result.bossReceiptJobId) ? result.bossReceiptJobId : undefined
    const state = record(result) && (this.cli ? ['submitted', 'needs_attention'] : ['submitted', 'pending_review', 'published', 'needs_attention']).includes(String(result.state))
      && (!this.cli || result.state !== 'submitted' || receipt)
      ? result.state as 'submitted' | 'pending_review' | 'published' | 'needs_attention' : 'unknown'
    if (desktopReturned) trace('desktop_result', state)
    try {
      const saved = await this.store.transition(source.jobId, id, execution.revision, ['submitting'], { state,
        ...(state === 'submitted' && receipt ? { bossReceiptJobId: receipt } : {}),
        reason: record(result) && typeof result.reason === 'string'
          ? result.reason.slice(0, 1000) : '请核对平台结果' })
      trace('result_saved', state)
      return saved
    } catch (error) { trace('result_save_failed', state); throw error }
  }
  async close(jobId: string, id: string, revision: number): Promise<ChannelPublicationExecution> {
    const execution = await this.store.get(jobId, id)
    if (execution.revision !== revision || execution.state === 'submitting') throw unavailable()
    if (this.cli && execution.sessionId && this.login.publication && execution.state !== 'opening'
      && preparable.includes(execution.state as typeof preparable[number])) {
      // `publish cancel` only clears the CLI's local pending snapshot; it never revokes a
      // submitted job. Best effort cleanup must not prevent closing a task that never published.
      try { await this.login.publication(this.binding(execution), execution.sessionId, { kind: 'cancel', publicationId: execution.id }) }
      catch { /* The platform write cannot have happened before explicit confirm. */ }
    }
    if (execution.sessionId) {
      try {
        const stopped = await this.login.stop(this.binding(execution), execution.sessionId)
        if (stopped.state !== 'closed' && stopped.state !== 'saved') throw unavailable()
      } catch (error) {
        // A missing in-memory session is not proof that its desktop claim was released.
        if (!(error instanceof ChannelLoginError) || error.code !== 'CHANNEL_LOGIN_NOT_FOUND'
          || !await this.store.isDesktopReleased(execution.connectionId)) throw error
      }
    }
    if (!execution.sessionId && !await this.store.isDesktopReleased(execution.connectionId))
      throw new ChannelLoginError(409, 'CHANNEL_LOGIN_RECOVERY_REQUIRED', '该历史任务未关联运行会话，请使用账号的检查并恢复入口')
    if (execution.state !== 'opening' && !preparable.includes(execution.state as typeof preparable[number])) return execution
    return this.store.transition(jobId, id, revision, ['opening', ...preparable], { state: 'cancelled', reason: '用户关闭，未提交岗位' })
  }
}
