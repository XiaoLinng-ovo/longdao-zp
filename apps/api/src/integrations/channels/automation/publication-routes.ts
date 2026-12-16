import { createHash } from 'node:crypto'
import { parseChannelPublicationContent, type ChannelPublicationSource, type ChannelPublicationWorkspace, type SaveChannelPublicationDraft } from '@smartrecruit-pro/contracts'
import { readJson } from '../../../body.js'
import { HttpError, type RequestContext } from '../../../http.js'
import { sendSuccess } from '../../../response.js'
import { ChannelPublicationError, type ChannelPublicationStore } from './publication-store.js'
import { ChannelScopeError, normalizeChannelScope } from './scope.js'
import { ChannelLoginError } from './login-store.js'
import type { ChannelPublicationExecutionService } from './publication-execution-service.js'

export interface PublicationJob {
  id: string; title: string; location?: string; employmentType: string; status: string
  spec?: { version: number; confirmed: boolean }
  jd?: { version: number; confirmed: boolean; content: string }
}

export function channelPublicationSource(job: PublicationJob): ChannelPublicationSource {
  const snapshot = { id: job.id, title: job.title, location: job.location ?? '', employmentType: job.employmentType,
    status: job.status, spec: job.spec ?? null, jd: job.jd ?? null }
  return { jobId: job.id, title: job.title, hash: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
    jdVersion: job.jd?.version ?? null, jdConfirmed: job.jd?.confirmed === true, specConfirmed: job.spec?.confirmed === true,
    closed: job.status === 'closed', defaults: { title: job.title, description: job.jd?.content ?? '', location: job.location ?? '',
      salaryMin: null, salaryMax: null, salaryMonths: null, education: 'any', experience: 'any',
      recruitmentType: null, phoneExchangeAssistant: 'disabled',
      employmentType: ['full_time', 'part_time', 'internship'].includes(job.employmentType)
        ? job.employmentType as 'full_time' | 'part_time' | 'internship' : 'full_time' } }
}

// Called from the existing jobs route after authentication, CSRF, role and department checks.
export async function handleChannelPublicationRequest(context: RequestContext, job: PublicationJob,
  createStore: (organizationId: string, ownerUserId: string) => Pick<ChannelPublicationStore, 'list' | 'save'>,
  enabled: boolean, executions?: ChannelPublicationExecutionService, history: Pick<ChannelPublicationExecutionService, 'list' | 'get'> | undefined = executions,
  cli = executions?.cli === true): Promise<void> {
  const auth = context.auth
  if (!auth) throw new HttpError(401, 'AUTHENTICATION_REQUIRED', '请先登录')
  if (!auth.user.workspaceId) throw new HttpError(409, 'WORKSPACE_REQUIRED', '请先选择企业')
  context.res.setHeader('cache-control', 'private, no-store')
  if (!enabled) throw new HttpError(503, 'CHANNEL_PUBLICATION_DISABLED', '渠道发布准备服务尚未启用')
  if (context.url.search) throw new HttpError(400, 'CHANNEL_PUBLICATION_INPUT_INVALID', '发布参数无效')
  const source = channelPublicationSource(job)
  const submission: ChannelPublicationWorkspace['submission'] = { enabled: !!executions,
    reason: executions?.cli ? '核对 BOSS 待提交内容并确认后才会发布。' : executions ? '平台填表完成后，核对实际内容并确认才会发布。'
      : 'BOSS 发布执行未启用，当前仅可保存发布草稿，未向平台提交。',
    ...(cli ? { transport: 'boss-cli' } : {}) }
  if (context.url.pathname.endsWith('/submit')) throw new HttpError(503, 'CHANNEL_PUBLICATION_ADAPTER_UNAVAILABLE', submission.reason)
  try {
    const executionPath = context.url.pathname.match(/\/channel-publications\/executions(?:\/([a-f0-9-]{36})(?:\/(prepare|confirm|close|inspect|inspect-platform))?)?$/)
    if (executionPath) {
      const [, id, action] = executionPath
      if (id) normalizeChannelScope({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id, provider: 'boss', connectionId: id })
      if (context.req.method === 'GET' && id && !action && history) { sendSuccess(context, await history.get(job.id, id)); return }
      if (!executions) throw new HttpError(503, 'CHANNEL_PUBLICATION_ADAPTER_UNAVAILABLE', submission.reason)
      if (context.req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '此接口仅支持 GET 和 POST')
      const body = await readJson(context)
      if (!id) { sendSuccess(context, await executions.start(source, body)); return }
      if (action === 'inspect' || action === 'inspect-platform') {
        if (Object.keys(body).length) throw new ChannelPublicationError('CHANNEL_PUBLICATION_INPUT_INVALID')
        sendSuccess(context, action === 'inspect-platform' ? await executions.openInspection(job.id, id) : await executions.inspect(job.id, id)); return
      }
      const keys = action === 'confirm' ? ['expectedRevision', 'digest'] : ['expectedRevision']
      if (!action || Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key))
        || !Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 1) throw new ChannelPublicationError('CHANNEL_PUBLICATION_INPUT_INVALID')
      sendSuccess(context, action === 'prepare' ? await executions.prepare(source, id, Number(body.expectedRevision))
        : action === 'confirm' ? await executions.confirm(source, id, Number(body.expectedRevision), body.digest as string)
          : await executions.close(job.id, id, Number(body.expectedRevision)))
      return
    }
    const store = createStore(auth.user.workspaceId, auth.user.id)
    if (context.req.method === 'GET') {
      const drafts = (await store.list(job.id)).map(draft => ({ ...draft,
        content: { ...draft.content, title: source.title, recruitmentType: draft.content.recruitmentType ?? null,
          // Legacy automatic policies are not explicit user opt-in.
          phoneExchangeAssistant: draft.content.phoneExchangeAssistant === 'requested' ? 'requested' as const : 'disabled' as const } }))
      const result: ChannelPublicationWorkspace = { source, drafts, submission,
        ...(history ? { executions: await history.list(job.id) } : {}) }
      sendSuccess(context, result); return
    }
    if (context.req.method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '此接口仅支持 GET 和 POST')
    const body = await readJson(context)
    const keys = ['connectionId', 'expectedRevision', 'expectedSourceHash', 'content']
    if (Object.keys(body).length !== keys.length || keys.some(key => !Object.hasOwn(body, key))) throw new ChannelPublicationError('CHANNEL_PUBLICATION_INPUT_INVALID')
    normalizeChannelScope({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id, provider: 'boss', connectionId: body.connectionId as string })
    if (!Number.isSafeInteger(body.expectedRevision) || Number(body.expectedRevision) < 0 || Number(body.expectedRevision) > 2147483646) throw new ChannelPublicationError('CHANNEL_PUBLICATION_INPUT_INVALID')
    const content = parseChannelPublicationContent(body.content)
    if (body.expectedSourceHash !== source.hash) throw new HttpError(409, 'CHANNEL_PUBLICATION_SOURCE_CHANGED', '岗位或 JD 已变更，请重新读取并核对发布内容')
    if (content.title !== source.defaults.title) throw new ChannelPublicationError('CHANNEL_PUBLICATION_INPUT_INVALID')
    if (source.closed) throw new HttpError(409, 'CHANNEL_PUBLICATION_JOB_CLOSED', '岗位已关闭，不能保存发布草稿')
    sendSuccess(context, await store.save(job.id, { connectionId: body.connectionId, expectedRevision: body.expectedRevision,
      expectedSourceHash: source.hash, content } as SaveChannelPublicationDraft)); return
  } catch (error) {
    if (error instanceof ChannelLoginError) throw new HttpError(error.status, error.code, error.message)
    if (error instanceof ChannelScopeError || (error instanceof Error && error.message === 'CHANNEL_PUBLICATION_INPUT_INVALID')) {
      throw new HttpError(400, 'CHANNEL_PUBLICATION_INPUT_INVALID', '发布内容无效，请检查字段长度、薪资范围与选项')
    }
    if (error instanceof ChannelPublicationError) {
      if (error.code === 'CHANNEL_PUBLICATION_NOT_FOUND') throw new HttpError(404, error.code, '岗位或个人渠道连接不存在或无权访问')
      throw new HttpError(409, error.code, '草稿已变更，或连接已停用、正在执行任务，请重新读取后核对')
    }
    throw error
  }
}
