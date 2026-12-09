import { channelPublicationMissingFields, type ChannelConnectionRecord, type ChannelConnectionScope, type ChannelLoginView, type ChannelPublicationExecution, type ChannelPublicationInspection,
  type ChannelPublicationSnapshot, type ChannelPublicationSource } from '@smartrecruit-pro/contracts'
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
    private readonly store: Pick<ChannelPublicationExecutionStore, 'create' | 'list' | 'get' | 'transition' | 'isDesktopReleased'>,
    private readonly drafts: Pick<ChannelPublicationStore, 'list'>, private readonly login: ChannelLoginService,
    private readonly inspectionConnection?: (id: string) => Promise<ChannelConnectionRecord>) {}
  list(jobId: string) { return this.store.list(jobId) }
  get(jobId: string, id: string) { return this.store.get(jobId, id) }
  async inspect(jobId: string, id: string): Promise<ChannelPublicationInspection> {
    return (await this.inspectSession(jobId, id, false)).inspection
  }
  openInspection(jobId: string, id: string) { return this.inspectSession(jobId, id, true) }
  private async inspectSession(jobId: string, id: string, interactive: boolean) {
    const execution = await this.store.get(jobId, id)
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
      session = await this.login.start(binding, connection.revision)
      const result = await this.login.publication(binding, session.sessionId, { kind: 'inspect', title })
      const allowed = ['not_found', 'candidates_found', 'login_required', 'unavailable']
      if (!record(result) || !allowed.includes(String(result.state)) || !['failed', 'pending_review', 'published', 'unknown'].includes(String(result.conclusion)) || result.title !== title
        || typeof result.reason !== 'string' || result.reason.length > 1000 || !Array.isArray(result.evidence)
        || result.evidence.length > 20 || result.evidence.some(item => typeof item !== 'string' || item.length > 500)) throw unavailable()
      if ((result.state === 'not_found' && result.conclusion !== 'failed')
        || (['login_required', 'unavailable'].includes(String(result.state)) && result.conclusion !== 'unknown')) throw unavailable()
      // The new session is evidence only. Never overwrite the original submission ledger.
      const view = await this.login.read(binding, session.sessionId).catch(error => {
        if (result.state !== 'unavailable' && result.state !== 'login_required') throw error
        if (interactive) throw error
        return { ...session!, frame: null }
      })
      const inspection: ChannelPublicationInspection = { state: result.state as ChannelPublicationInspection['state'], conclusion: result.conclusion as ChannelPublicationInspection['conclusion'], title, reason: result.reason,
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
    if (Object.keys(input).length !== 4 || typeof input.connectionId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.connectionId)
      || !Number.isSafeInteger(input.expectedRevision) || Number(input.expectedRevision) < 1
      || !Number.isSafeInteger(input.connectionRevision) || Number(input.connectionRevision) < 1
      || input.expectedSourceHash !== source.hash) throw invalid()
    normalizeChannelScope({ ...this.scope, connectionId: input.connectionId })
    const draft = (await this.drafts.list(source.jobId)).find(item => item.connectionId === input.connectionId)
    if (!draft || draft.revision !== input.expectedRevision || draft.sourceHash !== source.hash
      || draft.content.title !== source.title || channelPublicationMissingFields(draft.content).length) throw invalid()
    const execution = await this.store.create(source.jobId, input.connectionId, draft.revision, source.hash, Number(input.connectionRevision))
    let view: ChannelLoginView | undefined
    try {
      view = await this.login.start(this.binding(execution), Number(input.connectionRevision))
      const saved = await this.store.transition(source.jobId, execution.id, execution.revision, ['opening'],
        { state: 'waiting_login', sessionId: view.sessionId })
      return { execution: saved, login: view }
    } catch (error) {
      if (view) await this.login.stop(this.binding(execution), view.sessionId).catch(() => undefined)
      await this.store.transition(source.jobId, execution.id, execution.revision, ['opening'],
        { state: 'failed', reason: '平台桌面启动失败，未提交岗位' }).catch(() => undefined)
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
    try { result = await this.login.publication(this.binding(execution), execution.sessionId!, { kind: 'prepare', content: draft.content }) }
    catch (error) { return this.store.transition(source.jobId, id, execution.revision, ['waiting_login'],
      { state: 'needs_attention', reason: desktopError(error instanceof ChannelLoginError ? error.code : undefined).message + '；未执行最终发布' }) }
    if (!record(result)) throw unavailable()
    if (result.state === 'needs_attention') return this.store.transition(source.jobId, id, execution.revision, ['waiting_login'],
      { state: 'needs_attention', reason: typeof result.reason === 'string' ? result.reason.slice(0, 1000) : '请检查平台页面' })
    if (result.state !== 'awaiting_confirmation' || typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest)) throw unavailable()
    const snapshot = publicationSnapshot(result.snapshot)
    return this.store.transition(source.jobId, id, execution.revision, ['waiting_login'],
      { state: 'awaiting_confirmation', snapshot, confirmationDigest: result.digest })
  }
  async confirm(source: ChannelPublicationSource, id: string, revision: number, digest: string): Promise<ChannelPublicationExecution> {
    this.eligible(source)
    let execution = await this.store.get(source.jobId, id)
    if (execution.sourceHash !== source.hash || !execution.sessionId || !this.login.publication
      || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw unavailable()
    // Commit intent before touching the platform. A crash leaves a blocking, non-retryable ledger entry.
    execution = await this.store.transition(source.jobId, id, revision, ['awaiting_confirmation'], { state: 'submitting' }, digest)
    let result: unknown
    try { result = await this.login.publication(this.binding(execution), execution.sessionId!, { kind: 'submit', digest }) }
    catch { result = { state: 'unknown' } }
    const state = record(result) && ['submitted', 'pending_review', 'published', 'needs_attention'].includes(String(result.state))
      ? result.state as 'submitted' | 'pending_review' | 'published' | 'needs_attention' : 'unknown'
    return this.store.transition(source.jobId, id, execution.revision, ['submitting'], { state,
      reason: state === 'unknown' ? '提交结果待核对，请勿重复发布' : record(result) && typeof result.reason === 'string'
        ? result.reason.slice(0, 1000) : '请核对平台结果' })
  }
  async close(jobId: string, id: string, revision: number): Promise<ChannelPublicationExecution> {
    const execution = await this.store.get(jobId, id)
    if (execution.revision !== revision || execution.state === 'submitting' || execution.state === 'opening') throw unavailable()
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
    if (!preparable.includes(execution.state as typeof preparable[number])) return execution
    return this.store.transition(jobId, id, revision, [...preparable], { state: 'cancelled', reason: '用户关闭，未提交岗位' })
  }
}
