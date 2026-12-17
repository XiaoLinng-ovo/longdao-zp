// @vitest-environment jsdom
import { createApp, nextTick, reactive, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChannelConnectionsPage from './ChannelConnectionsPage.vue'
import type { ChannelConnectionRecord } from '@smartrecruit-pro/contracts'
import { authSession } from '../../auth/session'

const api = vi.hoisted(() => ({ getConnectionCapabilities: vi.fn(), listPersonalConnections: vi.fn(),
  createPersonalConnection: vi.fn(), renamePersonalConnection: vi.fn(), setPersonalConnectionEnabled: vi.fn(), deleteUnusedPersonalConnection: vi.fn(), recoverPersonalConnection: vi.fn(), logoutPersonalConnection: vi.fn() }))
vi.mock('../api', () => api)
vi.mock('../../auth/session', async () => {
  const { reactive } = await import('vue')
  return { authSession: reactive({ sessionId: 'session', user: { id: 'user-a', workspaceId: 'workspace-a' } }) }
})

let app: App, root: HTMLDivElement
const dialogMethods = {
  showModal: Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal'),
  close: Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close'),
}
const connection = (updates: Partial<ChannelConnectionRecord> = {}): ChannelConnectionRecord => ({
  id: 'connection-a', organizationId: 'workspace-a', ownerUserId: 'user-a', label: '上海招聘账号',
  provider: 'boss', status: 'login_required', revision: 7, automationEnabled: false, ...updates,
})
const capabilities = { managementEnabled: true, loginEnabled: false, publishingEnabled: false, messagingEnabled: false, providers: ['boss'] }
async function flush() { for (let index = 0; index < 12; index++) { await Promise.resolve(); await nextTick() } }
function button(text: string) { return [...root.querySelectorAll<HTMLButtonElement>('button')].find(element => element.textContent?.includes(text))! }
function namedButton(label: string) { return root.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)! }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
async function setLabel(value: string) {
  const input = root.querySelector<HTMLInputElement>('#channel-connection-label')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
}
async function submit() { root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush() }
beforeEach(() => {
  Object.values(api).forEach(mock => mock.mockReset())
  Object.assign(authSession, { sessionId: 'session', user: reactive({ id: 'user-a', workspaceId: 'workspace-a' }) })
  api.getConnectionCapabilities.mockResolvedValue(capabilities)
  api.listPersonalConnections.mockResolvedValue({ items: [connection()], nextCursor: null })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', '') }) })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open') }) })
  root = document.createElement('div'); document.body.appendChild(root)
})
function mount() { app = createApp(ChannelConnectionsPage); app.mount(root) }
afterEach(() => {
  app?.unmount(); root?.remove(); vi.restoreAllMocks()
  for (const [key, descriptor] of Object.entries(dialogMethods)) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, key, descriptor)
    else Reflect.deleteProperty(HTMLDialogElement.prototype, key)
  }
})

describe('personal recruitment channel management', () => {
  it('shows real connection status without claiming login or platform automation is available', async () => {
    mount(); await flush()
    expect(root.textContent).toContain('上海招聘账号')
    expect(root.textContent).toContain('待登录')
    expect(root.textContent).toContain('平台登录暂未开放')
    expect(root.textContent).toContain('岗位发布与消息任务未启用')
    expect(api.listPersonalConnections).toHaveBeenCalledWith(undefined)
  })
  it('shows the desktop requirement without offering host-browser login from a public entry', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, bossCliLogin: true })
    mount(); await flush()
    expect(root.textContent).toContain('当前入口不支持桌面登录')
    expect(namedButton('登录 上海招聘账号')).toBeNull()
    expect(root.textContent).toContain('上海招聘账号')
  })
  it('fails closed when management is disabled or capabilities cannot load', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, managementEnabled: false })
    mount(); await flush()
    expect(button('添加连接').disabled).toBe(true)
    expect(api.listPersonalConnections).not.toHaveBeenCalled()
    api.getConnectionCapabilities.mockResolvedValue(capabilities)
    namedButton('刷新连接').click(); await flush()
    expect(button('添加连接').disabled).toBe(false)
    api.getConnectionCapabilities.mockRejectedValue(new Error('network'))
    namedButton('刷新连接').click(); await flush()
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
    expect(button('添加连接').disabled).toBe(true)
  })
  it('explains an undeployed channel API without enabling connection actions', async () => {
    api.getConnectionCapabilities.mockRejectedValue(Object.assign(new Error('not found'), { status: 404, code: 'NOT_FOUND' }))
    mount(); await flush()
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('当前后端尚未部署招聘渠道服务')
    expect(button('添加连接').disabled).toBe(true)
    expect(api.listPersonalConnections).not.toHaveBeenCalled()
  })
  it('creates only a dormant BOSS connection and blocks blank labels and duplicate submits', async () => {
    mount(); await flush()
    button('添加连接').click(); await flush()
    expect(button('保存').disabled).toBe(true)
    await setLabel(' 广州招聘 ')
    const pending = deferred<ChannelConnectionRecord>()
    api.createPersonalConnection.mockReturnValue(pending.promise)
    await submit(); await submit()
    expect(api.createPersonalConnection).toHaveBeenCalledTimes(1)
    expect(api.createPersonalConnection).toHaveBeenCalledWith('广州招聘', 'boss')
    pending.resolve(connection()); await flush()
    expect(root.querySelector('dialog[open]')).toBeNull()
    expect(root.textContent).toContain('连接已创建，等待登录验证')
  })
  it('offers only enabled platforms and sends the selected provider', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, providers: ['liepin', '51job'] })
    mount(); await flush()
    button('添加连接').click(); await flush()
    const select = root.querySelector<HTMLSelectElement>('#channel-connection-provider')!
    expect([...select.options].map(option => option.value)).toEqual(['liepin', '51job'])
    select.value = '51job'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await setLabel('杭州招聘')
    api.createPersonalConnection.mockResolvedValue(connection({ provider: '51job' }))
    await submit()
    expect(api.createPersonalConnection).toHaveBeenCalledWith('杭州招聘', '51job')
  })
  it('retains existing connections but blocks creation when no platform is enabled', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, providers: [] })
    mount(); await flush()
    expect(button('添加连接').disabled).toBe(true)
    expect(root.textContent).toContain('管理员尚未启用招聘渠道')
    expect(root.textContent).toContain('上海招聘账号')
  })
  it('uses a snapshot revision for edits and preserves input and error on conflicts', async () => {
    mount(); await flush()
    namedButton('修改 上海招聘账号 的备注').click(); await flush()
    await setLabel('新备注')
    api.renamePersonalConnection.mockRejectedValue(new Error('连接已变更，请刷新后重试'))
    await submit()
    expect(api.renamePersonalConnection).toHaveBeenCalledWith('connection-a', 7, '新备注')
    expect(root.querySelector('dialog[open]')).not.toBeNull()
    expect(root.querySelector<HTMLInputElement>('input')!.value).toBe('新备注')
    expect(root.querySelector('dialog [role="alert"]')).not.toBeNull()
  })
  it('requires confirmation to disable and restores only to login-required state', async () => {
    mount(); await flush()
    namedButton('停用 上海招聘账号').click(); await flush()
    expect(api.setPersonalConnectionEnabled).not.toHaveBeenCalled()
    expect(root.textContent).toContain('此操作不会退出平台账号')
    api.setPersonalConnectionEnabled.mockResolvedValue(connection({ status: 'disabled', revision: 8 }))
    api.listPersonalConnections.mockResolvedValue({ items: [connection({ status: 'disabled', revision: 8 })], nextCursor: null })
    await submit()
    expect(api.setPersonalConnectionEnabled).toHaveBeenCalledWith('connection-a', 7, false)
    namedButton('启用 上海招聘账号').click(); await flush()
    expect(root.textContent).toContain('自动化仍保持关闭')
    await submit()
    expect(api.setPersonalConnectionEnabled).toHaveBeenLastCalledWith('connection-a', 8, true)
  })
  it('distinguishes a historical BOSS login from a CLI binding and confirms removal of unused connections', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, loginEnabled: true, bossCliLogin: true })
    api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ status: 'ready_idle' }), connection({ id: 'unused', label: '测试', canDelete: true }),
      connection({ id: 'stale', label: '旧会话', status: 'running', loginRecoveryRequired: true })], nextCursor: null })
    mount(); await flush()
    expect(root.querySelector('.channel-status')?.textContent).toBe('待绑定 BOSS')
    expect(root.textContent).toContain('旧会话待恢复')
    expect(namedButton('删除 上海招聘账号')).toBeNull()
    namedButton('删除 测试').click(); await flush()
    expect(api.deleteUnusedPersonalConnection).not.toHaveBeenCalled()
    await submit()
    expect(api.deleteUnusedPersonalConnection).toHaveBeenCalledWith('unused', 7)
    expect(root.textContent).toContain('连接已删除')
  })
  it('logs out only the current platform user BOSS binding after explicit confirmation', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, loginEnabled: true, bossCliLogin: true })
    api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ bossCliBound: true, status: 'ready_idle' })], nextCursor: null })
    mount(); await flush()
    const logout = namedButton('退出 BOSS 登录 上海招聘账号')
    expect(logout).toBeDefined()
    expect(logout.disabled).toBe(false)
    logout.click(); await flush()
    expect(root.textContent).toContain('只清理当前平台用户专属目录中的 BOSS 登录态')
    expect(api.logoutPersonalConnection).not.toHaveBeenCalled()
    api.logoutPersonalConnection.mockResolvedValue(connection({ status: 'login_required', revision: 8 }))
    api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ status: 'login_required', revision: 8 })], nextCursor: null })
    await submit()
    expect(api.logoutPersonalConnection).toHaveBeenCalledWith('connection-a', 7)
    expect(root.textContent).toContain('已退出 BOSS 登录，账号绑定已解除')
  })
  it('recovers a stale occupied connection only through an explicit confirmed action', async () => {
    api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, loginEnabled: true, bossCliLogin: true })
    api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ id: 'stale', label: '旧会话', status: 'running', loginRecoveryRequired: true })], nextCursor: null })
    mount(); await flush()
    const recover = namedButton('恢复 旧会话')
    expect(recover).toBeDefined()
    expect(recover.disabled).toBe(false)
    recover.click(); await flush()
    expect(root.textContent).toContain('仅在确认没有对应 BOSS 窗口仍在运行时操作')
    expect(api.recoverPersonalConnection).not.toHaveBeenCalled()
    api.recoverPersonalConnection.mockResolvedValue(connection({ id: 'stale', label: '旧会话', status: 'login_required', revision: 8 }))
    api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ id: 'stale', label: '旧会话', status: 'login_required', revision: 8 })], nextCursor: null })
    await submit()
    expect(api.recoverPersonalConnection).toHaveBeenCalledWith('stale', 7)
    expect(root.textContent).toContain('旧会话占用已释放')
  })
  it('disables actions on running connections and loads more without repeating rows', async () => {
    api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ status: 'running' })], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ items: [connection(), connection({ id: 'connection-b', label: '第二账号' })], nextCursor: null })
    mount(); await flush()
    expect(namedButton('停用 上海招聘账号').disabled).toBe(true)
    expect(namedButton('修改 上海招聘账号 的备注').disabled).toBe(true)
    button('加载更多').click(); await flush()
    expect(api.listPersonalConnections).toHaveBeenLastCalledWith('cursor-1')
    expect(root.querySelectorAll('tbody tr')).toHaveLength(2)
  })
  it('explains an occupied connection without implying publication and unlocks only after a server refresh', async () => {
    vi.useFakeTimers()
    try {
      api.getConnectionCapabilities.mockResolvedValue({ ...capabilities, loginEnabled: true })
      api.listPersonalConnections.mockResolvedValue({ items: [connection({ status: 'running' })], nextCursor: null })
      mount(); await flush()
      expect(root.querySelector('.channel-status')?.textContent).toBe('连接占用中')
      expect(root.textContent).toContain('并不代表正在发布岗位')
      expect(namedButton('登录 上海招聘账号').disabled).toBe(true)
      api.listPersonalConnections.mockRejectedValueOnce(new Error('network'))
      await vi.advanceTimersByTimeAsync(5000); await flush()
      expect(namedButton('登录 上海招聘账号').disabled).toBe(true)
      api.listPersonalConnections.mockResolvedValue({ items: [connection({ status: 'needs_verification', revision: 8 })], nextCursor: null })
      await vi.advanceTimersByTimeAsync(5000); await flush()
      expect(root.querySelector('.channel-status')?.textContent).toBe('需在平台登录或验证')
      expect(namedButton('登录 上海招聘账号').disabled).toBe(false)
      expect(namedButton('修改 上海招聘账号 的备注').disabled).toBe(false)
      const requests = api.listPersonalConnections.mock.calls.length
      await vi.advanceTimersByTimeAsync(10000); await flush()
      expect(api.listPersonalConnections).toHaveBeenCalledTimes(requests)
    } finally { vi.useRealTimers() }
  })
  it('refreshes occupied connections across loaded pages without removing previously loaded rows', async () => {
    vi.useFakeTimers()
    try {
      const first = connection({ status: 'running' })
      const second = connection({ id: 'connection-b', label: '第二账号', status: 'running' })
      api.listPersonalConnections.mockResolvedValueOnce({ items: [first], nextCursor: 'page-2' })
        .mockResolvedValueOnce({ items: [second], nextCursor: null })
      mount(); await flush()
      button('加载更多').click(); await flush()
      api.listPersonalConnections.mockResolvedValueOnce({ items: [{ ...first, status: 'needs_verification', revision: 8 }], nextCursor: 'page-2' })
        .mockResolvedValueOnce({ items: [{ ...second, status: 'needs_verification', revision: 8 }], nextCursor: null })
      await vi.advanceTimersByTimeAsync(5000); await flush()
      expect(api.listPersonalConnections.mock.calls.slice(-2)).toEqual([[undefined], ['page-2']])
      expect(root.querySelectorAll('tbody tr')).toHaveLength(2)
      expect(namedButton('修改 上海招聘账号 的备注').disabled).toBe(false)
      expect(namedButton('修改 第二账号 的备注').disabled).toBe(false)
    } finally { vi.useRealTimers() }
  })
  it('does not apply an occupied connection poll after the workspace changes', async () => {
    vi.useFakeTimers()
    try {
      api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ status: 'running' })], nextCursor: null })
      mount(); await flush()
      const pending = deferred<{ items: ChannelConnectionRecord[]; nextCursor: null }>()
      api.listPersonalConnections.mockReturnValueOnce(pending.promise)
      await vi.advanceTimersByTimeAsync(5000); await flush()
      api.listPersonalConnections.mockResolvedValueOnce({ items: [connection({ id: 'new', label: '新工作区账号' })], nextCursor: null })
      authSession.user!.workspaceId = 'workspace-b'; await flush()
      pending.resolve({ items: [connection({ status: 'needs_verification' })], nextCursor: null }); await flush()
      expect(root.textContent).toContain('新工作区账号')
      expect(root.textContent).not.toContain('上海招聘账号')
    } finally { vi.useRealTimers() }
  })
  it('does not present saved browser data as a verified platform login', async () => {
    api.listPersonalConnections.mockResolvedValue({ items: [connection({ status: 'session_saved' })], nextCursor: null })
    mount(); await flush()
    expect(root.querySelector('.channel-status')!.textContent).toBe('资料已保存，登录待验证')
  })
  it('keeps platform verification distinct from a verified login', async () => {
    api.listPersonalConnections.mockResolvedValue({ items: [connection({ status: 'needs_verification' }),
      connection({ id: 'verified', status: 'ready_idle' })], nextCursor: null })
    mount(); await flush()
    expect([...root.querySelectorAll('.channel-status')].map(node => node.textContent))
      .toEqual(['需在平台登录或验证', '已登录'])
  })
  it('does not render a previous workspace response after a workspace switch', async () => {
    const pending = deferred<{ items: ChannelConnectionRecord[]; nextCursor: null }>()
    api.listPersonalConnections.mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ items: [connection({ label: '新企业账号' })], nextCursor: null })
    mount(); await flush()
    authSession.user!.workspaceId = 'workspace-b'
    await flush()
    pending.resolve({ items: [connection()], nextCursor: null }); await flush()
    expect(root.textContent).toContain('新企业账号')
    expect(root.textContent).not.toContain('上海招聘账号')
  })
  it('closes a dialog and ignores old mutation results after switching user', async () => {
    mount(); await flush()
    button('添加连接').click(); await flush(); await setLabel('旧账号连接')
    const pending = deferred<ChannelConnectionRecord>()
    api.createPersonalConnection.mockReturnValue(pending.promise)
    await submit()
    authSession.user!.id = 'user-b'
    await flush()
    pending.resolve(connection()); await flush()
    expect(root.querySelector('dialog[open]')).toBeNull()
    expect(root.textContent).not.toContain('连接已创建')
    expect(api.listPersonalConnections).toHaveBeenCalledTimes(2)
  })
})
