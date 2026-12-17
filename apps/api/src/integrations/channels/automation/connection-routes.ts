import { parseChannelLoginAction, type BrowserChannelProvider, type ChannelConnectionCapabilities, type ChannelConnectionRecord } from '@smartrecruit-pro/contracts'
import { readJson } from '../../../body.js'
import { HttpError, type RequestContext } from '../../../http.js'
import { sendSuccess } from '../../../response.js'
import { isTrustedProxyAddress } from '../../../auth/client-ip.js'
import { requestOrigin } from '../../../auth/request-origin.js'
import { ChannelConnectionConflictError, ChannelConnectionHasHistoryError, ChannelConnectionNotFoundError, type ChannelFoundationStore } from './foundation-store.js'
import { ChannelScopeError, normalizeChannelScope } from './scope.js'
import { ChannelLoginError } from './login-store.js'
import type { ChannelLoginService } from './login-service.js'

export type PersonalConnectionStore = Pick<ChannelFoundationStore,
  'createConnection' | 'getConnection' | 'listConnectionPage' | 'updateConnection' | 'deleteUnusedConnection'>
const prefix = '/api/v1/channel-connections'
const invalid = () => new HttpError(400, 'CHANNEL_CONNECTION_INPUT_INVALID', '连接参数无效，请检查后重试')

export function isLocalCliRequest(context: RequestContext): boolean {
  const origin = requestOrigin(context.req)
  if (!origin || !isTrustedProxyAddress(context.req.socket.remoteAddress, '127.0.0.1/8,::1')) return false
  const source = context.req.headers.origin
  return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname)
    && (source === undefined || source === origin)
}

function exactKeys(body: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(body).some(key => !keys.includes(key)) || keys.some(key => !Object.hasOwn(body, key))) throw invalid()
}
function label(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) throw invalid()
  return value.trim()
}
function revision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw invalid()
  return value
}
function publicConnection(record: ChannelConnectionRecord): ChannelConnectionRecord {
  return { id: record.id, organizationId: record.organizationId, ownerUserId: record.ownerUserId,
    provider: record.provider, label: record.label, status: record.status,
    automationEnabled: record.automationEnabled, revision: record.revision, ...(record.bossCliBound ? { bossCliBound: true as const } : {}),
    ...(record.canDelete ? { canDelete: true } : {}), ...(record.loginRecoveryRequired ? { loginRecoveryRequired: true } : {}) }
}

// Called only inside the application's protected, CSRF-checked route branch.
// Scope is obtained from auth, never from body/query or a browser runtime identifier.
export async function handleChannelConnectionRequest(context: RequestContext,
  createStore: (organizationId: string, ownerUserId: string) => PersonalConnectionStore,
  enabled: boolean, login?: ChannelLoginService, publicationEnabled = false, allowedProviders: readonly BrowserChannelProvider[] = ['boss']): Promise<void> {
  const auth = context.auth
  if (!auth) throw new HttpError(401, 'AUTHENTICATION_REQUIRED', '请先登录')
  if (!auth.user.workspaceId) throw new HttpError(409, 'WORKSPACE_REQUIRED', '请先选择企业')
  const path = context.url.pathname
  const method = context.req.method
  context.res.setHeader('cache-control', 'private, no-store')
  if (path === `${prefix}/capabilities` && method === 'GET') {
    const canUseLogin = enabled && allowedProviders.includes('boss') && !!login && (!login.cli || isLocalCliRequest(context))
    const capabilities: ChannelConnectionCapabilities = { managementEnabled: enabled, loginEnabled: canUseLogin,
      ...(enabled && allowedProviders.includes('boss') && login?.cli ? { bossCliLogin: true } : {}),
      publishingEnabled: canUseLogin && !!login?.publication && publicationEnabled,
      messagingEnabled: canUseLogin && !!login?.publication && publicationEnabled, providers: enabled ? [...allowedProviders] : [] }
    sendSuccess(context, capabilities)
    return
  }
  if (!enabled) throw new HttpError(503, 'CHANNEL_CONNECTION_MANAGEMENT_DISABLED', '招聘渠道连接管理尚未启用')
  try {
    const store = createStore(auth.user.workspaceId, auth.user.id)
    const loginMatch = path.match(/^\/api\/v1\/channel-connections\/([^/]+)\/login(?:\/([^/]+)(?:\/(action))?)?$/)
    if (loginMatch) {
      if (!login) throw new ChannelLoginError(503, 'CHANNEL_LOGIN_DISABLED', '平台登录试点尚未启用')
      if (login.cli && !isLocalCliRequest(context))
        throw new ChannelLoginError(403, 'BOSS_CLI_LOCAL_DESKTOP_REQUIRED', '请在运行优渥 API 和 BOSS CLI 的电脑上打开本机端入口')
      const scope = normalizeChannelScope({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id,
        provider: 'boss', connectionId: loginMatch[1]! })
      const connection = await store.getConnection(scope.connectionId)
      if (connection.provider !== 'boss') throw invalid()
      if (!allowedProviders.includes(connection.provider)) throw new HttpError(403, 'CHANNEL_PROVIDER_DISABLED', '管理员已停用该招聘渠道')
      const sessionId = loginMatch[2]
      if (!sessionId && method === 'POST') {
        const body = await readJson(context); exactKeys(body, ['expectedRevision'])
        sendSuccess(context, await login.start(scope, revision(body.expectedRevision)), 201); return
      }
      if (sessionId) {
        normalizeChannelScope({ ...scope, connectionId: sessionId })
        if (!loginMatch[3] && method === 'GET') { sendSuccess(context, await login.read(scope, sessionId)); return }
        if (!loginMatch[3] && method === 'DELETE') { sendSuccess(context, await login.stop(scope, sessionId)); return }
        if (loginMatch[3] && method === 'POST') {
          const body = await readJson(context); exactKeys(body, ['expectedSequence', 'action'])
          let action
          try { action = parseChannelLoginAction(body.action) } catch { throw invalid() }
          sendSuccess(context, await login.act(scope, sessionId, revision(body.expectedSequence), action)); return
        }
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', '不支持此登录操作')
    }
    if (path === prefix) {
      if (method === 'GET') {
        const params = context.url.searchParams
        if ([...params.keys()].some(key => !['limit', 'after'].includes(key))
          || params.getAll('limit').length > 1 || params.getAll('after').length > 1) throw invalid()
        const rawLimit = params.get('limit')
        if (rawLimit !== null && !/^[1-9][0-9]{0,2}$/.test(rawLimit)) throw invalid()
        const limit = rawLimit === null ? 20 : Number(rawLimit)
        if (limit > 100) throw invalid()
        const after = params.get('after')
        if (after !== null) normalizeChannelScope({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id,
          provider: 'boss', connectionId: after })
        const result = login?.cli ? await store.listConnectionPage(limit, after ?? undefined, true)
          : await store.listConnectionPage(limit, after ?? undefined)
        sendSuccess(context, { items: result.items.map(publicConnection), nextCursor: result.nextCursor })
        return
      }
      if (method === 'POST') {
        const body = await readJson(context)
        exactKeys(body, ['provider', 'label'])
        if (typeof body.provider !== 'string' || !['boss', 'liepin', '51job'].includes(body.provider)) throw invalid()
        if (!allowedProviders.includes(body.provider as BrowserChannelProvider)) throw new HttpError(403, 'CHANNEL_PROVIDER_DISABLED', '管理员尚未启用该招聘渠道')
        const provider = body.provider as BrowserChannelProvider, title = label(body.label)
        const connection = login?.cli && provider === 'boss' ? await store.createConnection(provider, title, true) : await store.createConnection(provider, title)
        sendSuccess(context, publicConnection(connection), connection.bossCliBound ? 200 : 201)
        return
      }
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', '此接口仅支持 GET 和 POST')
    }
    const match = path.match(/^\/api\/v1\/channel-connections\/([^/]+)(?:\/(disable|enable|delete|recover|logout))?$/)
    if (!match) throw new HttpError(404, 'CHANNEL_ROUTE_NOT_FOUND', '渠道接口不存在')
    const id = normalizeChannelScope({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id,
      provider: 'boss', connectionId: match[1]! }).connectionId
    const action = match[2]
    if (!action && method === 'GET') {
      sendSuccess(context, publicConnection(await store.getConnection(id)))
      return
    }
    if (action === 'logout') {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '此接口仅支持 POST')
      if (login?.cli && !isLocalCliRequest(context))
        throw new ChannelLoginError(403, 'BOSS_CLI_LOCAL_DESKTOP_REQUIRED', '请在运行优渥 API 和 BOSS CLI 的电脑上打开本机端入口')
      if (!login?.logout) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_LOGOUT_UNSUPPORTED', '当前执行模式不支持退出 BOSS 登录')
      const body = await readJson(context)
      exactKeys(body, ['expectedRevision', 'confirmed'])
      if (body.confirmed !== true) throw invalid()
      await store.getConnection(id)
      await login.logout({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id, provider: 'boss', connectionId: id }, revision(body.expectedRevision))
      sendSuccess(context, publicConnection(await store.getConnection(id)))
      return
    }
    if (action === 'recover') {
      if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', '此接口仅支持 POST')
      if (login?.cli && !isLocalCliRequest(context))
        throw new ChannelLoginError(403, 'BOSS_CLI_LOCAL_DESKTOP_REQUIRED', '请在运行优渥 API 和 BOSS CLI 的电脑上打开本机端入口')
      if (!login?.recover) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_RECOVERY_UNSUPPORTED', '当前执行模式不支持恢复旧会话')
      const body = await readJson(context)
      exactKeys(body, ['expectedRevision', 'confirmed'])
      if (body.confirmed !== true) throw invalid()
      await store.getConnection(id)
      await login.recover({ organizationId: auth.user.workspaceId, ownerUserId: auth.user.id, provider: 'boss', connectionId: id }, revision(body.expectedRevision))
      sendSuccess(context, publicConnection(await store.getConnection(id)))
      return
    }
    if ((!action && method === 'PATCH') || (action && method === 'POST')) {
      const body = await readJson(context)
      exactKeys(body, action ? ['expectedRevision'] : ['expectedRevision', 'label'])
      if (action === 'delete') {
        await store.deleteUnusedConnection(id, revision(body.expectedRevision))
        sendSuccess(context, { deleted: true })
        return
      }
      if (action === 'enable' && !allowedProviders.includes((await store.getConnection(id)).provider)) {
        throw new HttpError(403, 'CHANNEL_PROVIDER_DISABLED', '管理员已停用该招聘渠道')
      }
      const change = action ? { kind: action as 'disable' | 'enable' } : { kind: 'rename' as const, label: label(body.label) }
      sendSuccess(context, publicConnection(await store.updateConnection(id, revision(body.expectedRevision), change)))
      return
    }
    throw new HttpError(405, 'METHOD_NOT_ALLOWED', '不支持此连接操作')
  } catch (error) {
    if (error instanceof ChannelLoginError) throw new HttpError(error.status, error.code, error.message)
    if (error instanceof ChannelScopeError) throw invalid()
    if (error instanceof ChannelConnectionNotFoundError) throw new HttpError(404, error.code, '连接不存在或无权访问')
    if (error instanceof ChannelConnectionConflictError) throw new HttpError(409, error.code, '连接已变更或正在执行任务，请刷新后重试')
    if (error instanceof ChannelConnectionHasHistoryError) throw new HttpError(409, error.code, '该连接已有授权或业务记录，不能删除；可以停用以保留历史')
    throw error
  }
}
