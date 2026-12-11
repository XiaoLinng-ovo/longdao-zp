// @vitest-environment jsdom
import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ChannelLoginDialog from './ChannelLoginDialog.vue'
import type { ChannelConnectionRecord, ChannelLoginView } from '@smartrecruit-pro/contracts'
const api = vi.hoisted(() => ({ startPersonalLogin: vi.fn(), readPersonalLogin: vi.fn(), actPersonalLogin: vi.fn(), stopPersonalLogin: vi.fn() }))
vi.mock('../api', () => api)
vi.mock('../../auth/session', () => ({ authSession: { sessionId: 'session', user: { id: 'owner', workspaceId: 'workspace' } } }))
const connection: ChannelConnectionRecord = { id: 'connection', organizationId: 'workspace', ownerUserId: 'owner', provider: 'boss', label: 'Test account', status: 'login_required', revision: 9, automationEnabled: false }
const view = (updates: Partial<ChannelLoginView> = {}): ChannelLoginView => ({ sessionId: 'login-session', state: 'waiting_login', sequence: 1,
  expiresAt: '2026-12-03T12:00:00Z', frame: { image: 'data:image/jpeg;base64,/9j/', width: 1280, height: 800 }, ...updates })
let app: App | undefined, root: HTMLDivElement
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
async function flush() { for (let i = 0; i < 10; i++) { await Promise.resolve(); await nextTick() } }
function mount(inspectionLogin?: ChannelLoginView, status = connection.status, onClosed?: (...args: unknown[]) => void) { app = createApp(ChannelLoginDialog, { connection: { ...connection, status }, inspectionLogin, onClosed }); app.mount(root) }
async function updateFrame() { root.querySelector<HTMLButtonElement>('[aria-label="刷新登录画面"]')!.click(); await flush() }
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail }); return { promise, resolve, reject } }
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-03T11:50:00Z'))
  Object.values(api).forEach(mock => mock.mockReset())
  api.startPersonalLogin.mockResolvedValue(view()); api.readPersonalLogin.mockResolvedValue(view({ sequence: 2 }))
  api.actPersonalLogin.mockResolvedValue(view({ sequence: 2 })); api.stopPersonalLogin.mockResolvedValue(view({ state: 'closed', frame: null }))
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value() { this.setAttribute('open', '') } })
  root = document.createElement('div'); document.body.appendChild(root)
})
afterEach(() => {
  app?.unmount(); app = undefined; root.remove(); vi.useRealTimers()
  if (originalShow) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShow)
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
})
it('starts with exact connection revision and leaves the screenshot unchanged until manually updated', async () => {
  mount(); await flush()
  expect(api.startPersonalLogin).toHaveBeenCalledWith('connection', 9)
  expect(root.querySelector('dialog[open]')).not.toBeNull()
  expect(root.querySelector('img')?.getAttribute('width')).toBe('1280')
  await vi.advanceTimersByTimeAsync(30000); await flush()
  expect(api.readPersonalLogin).not.toHaveBeenCalled()
  await updateFrame()
  expect(api.readPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
  expect(root.textContent).toContain('等待扫码或登录')
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
})
it('queues close while a platform request is in flight and releases the session when it settles', async () => {
  mount(); await flush()
  const pending = deferred<ChannelLoginView>(); api.readPersonalLogin.mockReturnValueOnce(pending.promise)
  root.querySelector<HTMLButtonElement>('[aria-label="刷新登录画面"]')!.click(); await flush()
  const closeButton = root.querySelector<HTMLButtonElement>('[aria-label="关闭登录窗口"]')!
  expect(closeButton.disabled).toBe(false)
  closeButton.click(); await flush()
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
  expect(root.textContent).toContain('当前平台操作完成后将立即关闭')
  pending.resolve(view({ sequence: 2 })); await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
})

it('uses an existing inspection desktop for input and releases it without another login or save', async () => {
  api.actPersonalLogin.mockResolvedValue(view({ sessionId: 'inspection-session', sequence: 2 }))
  mount(view({ sessionId: 'inspection-session' })); await flush()
  expect(api.startPersonalLogin).not.toHaveBeenCalled()
  expect(root.textContent).toContain('BOSS 职位管理')
  expect(root.querySelector('.save-login')).toBeNull()
  root.querySelector<HTMLButtonElement>('[aria-label="切换输入框"]')!.click(); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'inspection-session', 1, { kind: 'key', key: 'Tab' })
  root.querySelector<HTMLButtonElement>('[aria-label="关闭登录窗口"]')!.click(); await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'inspection-session')
})
it('continuously reads inspection frames and stops polling on close without saving or publishing', async () => {
  api.readPersonalLogin.mockResolvedValue(view({ sessionId: 'inspection-session', sequence: 2 }))
  mount(view({ sessionId: 'inspection-session' })); await flush()
  await vi.advanceTimersByTimeAsync(4500); await flush()
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(3)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  root.querySelector<HTMLButtonElement>('[aria-label="关闭登录窗口"]')!.click(); await flush()
  await vi.advanceTimersByTimeAsync(3000); await flush()
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(3)
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'inspection-session')
})
it('updates a stale screenshot without forwarding or replaying input to an outdated page', async () => {
  mount(); await flush(); await vi.advanceTimersByTimeAsync(5000)
  directInput('123'); await flush(); await vi.advanceTimersByTimeAsync(80)
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  expect(root.querySelector('[role="alert"]')!.textContent).toContain('再次操作')
  directInput('456'); await vi.advanceTimersByTimeAsync(80); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 2, { kind: 'text', text: '456' })
})
it('offers a single refresh button that reads the frame without reloading a working platform page', async () => {
  mount(); await flush(); await vi.advanceTimersByTimeAsync(10000)
  await updateFrame()
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  expect(root.querySelectorAll('[aria-label="刷新登录画面"]')).toHaveLength(1)
})
it('does not reload the platform when the preceding screenshot read fails', async () => {
  mount(); await flush(); api.readPersonalLogin.mockRejectedValueOnce(new Error('offline'))
  await updateFrame()
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  expect(root.querySelector('[role="alert"]')).not.toBeNull()
})
it('does not require recruiter name, company or identity confirmation to save a login', async () => {
  mount(); await flush()
  expect(root.querySelector('.identity-confirmation')).toBeNull()
  expect(root.querySelector('input[type=checkbox]')).toBeNull()
  expect(root.textContent).not.toContain('平台身份待核验')
  expect(root.querySelector<HTMLButtonElement>('.save-login')!.disabled).toBe(false)
})
it('queues login saving behind a pending read and prevents duplicate submission', async () => {
  mount(); await flush()
  const pending = deferred<ChannelLoginView>(); api.readPersonalLogin.mockReturnValueOnce(pending.promise)
  await updateFrame()
  const save = root.querySelector<HTMLButtonElement>('.save-login')!
  expect(save.disabled).toBe(false)
  save.click(); await flush(); save.click()
  expect(save.disabled).toBe(true)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  pending.resolve(view({ sequence: 8 })); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 8,
    { kind: 'save_session' })
  expect(save.disabled).toBe(false)
})
it('clears typed credentials immediately and sends only the current sequence', async () => {
  mount(); await flush()
  const input = root.querySelector<HTMLInputElement>('#channel-login-text')!
  input.value = 'private-test-value'; input.dispatchEvent(new Event('input', { bubbles: true })); await flush()
  const pending = deferred<ChannelLoginView>(); api.actPersonalLogin.mockReturnValue(pending.promise)
  root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush()
  expect(input.value).toBe('')
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 1, { kind: 'text', text: 'private-test-value' })
  expect(root.querySelector<HTMLButtonElement>('[aria-label="刷新登录画面"]')!.disabled).toBe(true)
  pending.resolve(view({ sequence: 2 })); await flush()
})
it('updates unverified navigation only on request without claiming saved credentials', async () => {
  api.readPersonalLogin.mockResolvedValue(view({ state: 'verification_pending', frame: null, sequence: 2 }))
  mount(); await flush(); await updateFrame()
  expect(root.textContent).toContain('请查看平台页面')
  expect(root.textContent).not.toContain('身份尚未验证')
  expect(root.textContent).not.toContain('已加密保存')
  expect(root.textContent).toContain('登录窗口剩余')
  expect(root.querySelector('img')).toBeNull()
  expect(root.querySelector('form')).toBeNull()
  await vi.advanceTimersByTimeAsync(10000)
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
  app!.unmount(); app = undefined; await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
})
it('closes an idle runtime on unmount', async () => {
  mount(); await flush(); app!.unmount(); app = undefined; await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
})
it('shows a real navigation failure instead of an endless loading panel and retries only on user request', async () => {
  api.startPersonalLogin.mockResolvedValue(view({ state: 'page_unavailable', frame: null, pageIssue: 'returned_to_blank' }))
  api.readPersonalLogin.mockResolvedValue(view({ state: 'page_unavailable', frame: null, pageIssue: 'returned_to_blank', sequence: 2 }))
  mount(); await flush()
  expect(root.textContent).toContain('平台登录页已返回空白')
  expect(root.querySelector('.login-placeholder')?.textContent).toContain('尚未登录成功')
  expect(root.querySelector('img')).toBeNull()
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  await updateFrame()
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 2, { kind: 'refresh' })
  expect(root.querySelector('img')).not.toBeNull()
  expect(api.startPersonalLogin).toHaveBeenCalledTimes(1)
})
it('retries a transient screenshot failure only on request in the same session', async () => {
  api.readPersonalLogin.mockRejectedValueOnce(new Error('Temporary frame failure'))
    .mockResolvedValue(view({ sequence: 3 }))
  mount(); await flush(); await updateFrame()
  expect(root.querySelector('[role="alert"]')).not.toBeNull()
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(10000)
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(1)
  await updateFrame()
  expect(root.querySelector('[role="alert"]')).toBeNull()
  expect(root.querySelector('img')).not.toBeNull()
  expect(api.startPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(2)
})
it('restores login input when pending verification returns to the login page', async () => {
  api.readPersonalLogin.mockResolvedValueOnce(view({ state: 'verification_pending', frame: null, sequence: 2 }))
    .mockResolvedValue(view({ sequence: 3 }))
  mount(); await flush(); await updateFrame()
  expect(root.querySelector('img')).toBeNull()
  await updateFrame()
  expect(root.querySelector('img')).not.toBeNull()
  expect(root.querySelector('form')).not.toBeNull()
  expect(api.startPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
})
it('keeps blank navigation open for manual recovery without polling or restarting', async () => {
  api.startPersonalLogin.mockResolvedValue(view({ state: 'page_unavailable', pageIssue: 'returned_to_blank', frame: null }))
  api.readPersonalLogin.mockResolvedValue(view({ state: 'page_unavailable', pageIssue: 'returned_to_blank', frame: null, sequence: 2 }))
  mount(); await flush()
  expect(root.textContent).toContain('平台登录页已返回空白')
  expect(root.textContent).toContain('登录窗口剩余')
  expect(root.querySelector('[aria-label="刷新登录画面"]')).not.toBeNull()
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2500); await flush()
  expect(api.startPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.readPersonalLogin).not.toHaveBeenCalled()
})
it('closes a late-started runtime when the dialog was already unmounted', async () => {
  const pending = deferred<ChannelLoginView>(); api.startPersonalLogin.mockReturnValue(pending.promise)
  mount(); await flush(); app!.unmount(); app = undefined
  pending.resolve(view()); await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
})
it('keeps polling after save failure without offering platform input and cancels the retained runtime on unmount', async () => {
  api.readPersonalLogin.mockResolvedValue(view({ state: 'save_failed', frame: null, sequence: 2 }))
  mount(); await flush(); await updateFrame()
  expect(root.textContent).toContain('登录态保存失败')
  expect(root.textContent).toContain('关闭将取消本次保存')
  expect(root.querySelector('img')).toBeNull(); expect(root.querySelector('form')).toBeNull()
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(5000); await flush()
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(3)
  app!.unmount(); app = undefined; await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
})
it('shows a start failure without polling or exposing typed credentials', async () => {
  api.startPersonalLogin.mockRejectedValue(new Error('Capacity full'))
  mount(); await flush()
  expect(root.querySelector('[role="alert"]')).not.toBeNull()
  await vi.advanceTimersByTimeAsync(10000)
  expect(api.readPersonalLogin).not.toHaveBeenCalled()
})
it('saves on one explicit command and closes only after the server reports encrypted persistence', async () => {
  const closed = vi.fn()
  app = createApp(ChannelLoginDialog, { connection, onClosed: closed }); app.mount(root); await flush()
  const button = root.querySelector<HTMLButtonElement>('.save-login')!
  expect(button.disabled).toBe(false)
  api.actPersonalLogin.mockResolvedValueOnce(view({ state: 'saved', frame: null, sequence: 2 }))
  button.click(); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 1,
    { kind: 'save_session' })
  expect(closed).toHaveBeenCalledWith(true)
  await vi.advanceTimersByTimeAsync(5000)
  expect(api.readPersonalLogin).not.toHaveBeenCalled()
})

it('keeps waiting after SMS submission, verifies automatically, then reports verified persistence', async () => {
  api.startPersonalLogin.mockResolvedValue(view({ guidedLoginProtocol: 1, smsLoginProtocol: 1 }))
  const closed = vi.fn()
  app = createApp(ChannelLoginDialog, { connection, onClosed: closed }); app.mount(root); await flush()
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))!
  api.actPersonalLogin.mockResolvedValueOnce(view({ sequence: 2, guidedLoginProtocol: 1, loginFeedback: { state: 'ready', stage: 'sms_ready', reason: '短信表单就绪' } }))
  button('手机号登录').click(); await flush()
  const phone = root.querySelector<HTMLInputElement>('[aria-label="BOSS 手机号"]')!
  phone.value = '13800000000'; phone.dispatchEvent(new Event('input'))
  root.querySelector<HTMLInputElement>('[type="checkbox"]')!.click(); await flush()
  api.actPersonalLogin.mockResolvedValueOnce(view({ sequence: 3, guidedLoginProtocol: 1, smsFeedback: { state: 'awaiting_code', reason: '等待短信' } }))
  button('发送验证码').click(); await flush()
  const code = root.querySelector<HTMLInputElement>('[aria-label="BOSS 短信验证码"]')!
  code.value = '123456'; code.dispatchEvent(new Event('input')); await flush()
  api.actPersonalLogin.mockResolvedValueOnce(view({ sequence: 4, guidedLoginProtocol: 1, smsFeedback: { state: 'login_clicked', reason: '已提交' } }))
  root.querySelector('form[aria-label="输入短信验证码"]')!.dispatchEvent(new Event('submit', { cancelable: true })); await flush()
  expect(root.textContent).toContain('正在核验 BOSS 登录并保存状态')
  expect(closed).not.toHaveBeenCalled()
  api.actPersonalLogin.mockResolvedValueOnce(view({ sequence: 5, state: 'saved', loginVerified: true, frame: null }))
  await vi.advanceTimersByTimeAsync(1500); await flush()
  expect(api.actPersonalLogin).toHaveBeenLastCalledWith('connection', 'login-session', 4, { kind: 'verify_login' })
  expect(closed).toHaveBeenCalledWith(true, true)
})
it('QR login waits for explicit confirmation and does not loop indefinitely on unknown verification', async () => {
  api.startPersonalLogin.mockResolvedValue(view({ guidedLoginProtocol: 1 }))
  api.actPersonalLogin.mockImplementation(async (_connection, _session, sequence, action) => view({ sequence: sequence + 1, guidedLoginProtocol: 1,
    loginFeedback: action.kind === 'login_mode' ? { state: 'ready', stage: 'qr_ready', reason: '二维码就绪' } : { state: 'verifying', reason: '等待平台' } }))
  mount(); await flush()
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))!
  button('二维码登录').click(); await flush()
  await vi.advanceTimersByTimeAsync(3000); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(1)
  button('已扫码').click(); await flush()
  expect(root.querySelector('.login-spinner')).not.toBeNull()
  await vi.advanceTimersByTimeAsync(31000); await flush()
  expect(root.textContent).toContain('尚未确认登录成功，未保存登录状态')
  const calls = api.actPersonalLogin.mock.calls.length
  await vi.advanceTimersByTimeAsync(10000); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(calls)
  expect(api.actPersonalLogin.mock.calls.some(c => c[3].kind === 'save_session')).toBe(false)
})

it('closes QR login only after the verified session has been saved', async () => {
  const closed = vi.fn()
  api.startPersonalLogin.mockResolvedValue(view({ guidedLoginProtocol: 1 }))
  api.actPersonalLogin
    .mockResolvedValueOnce(view({ sequence: 2, guidedLoginProtocol: 1, loginFeedback: { state: 'ready', stage: 'qr_ready', reason: '二维码就绪' } }))
    .mockResolvedValueOnce(view({ sequence: 3, guidedLoginProtocol: 1, state: 'save_failed', frame: null }))
  api.readPersonalLogin.mockResolvedValueOnce(view({ sequence: 3, state: 'saved', loginVerified: true, frame: null }))
  app = createApp(ChannelLoginDialog, { connection, onClosed: closed }); app.mount(root); await flush()
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))!
  button('二维码登录').click(); await flush()
  button('已扫码').click(); await flush()
  expect(api.actPersonalLogin).toHaveBeenLastCalledWith('connection', 'login-session', 2, { kind: 'verify_login' })
  expect(closed).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(2500); await flush()
  expect(closed).toHaveBeenCalledExactlyOnceWith(true, true)
})

it('retains a QR selection through missing frames and switches exactly once after a usable frame', async () => {
  const unavailable = view({ guidedLoginProtocol: 1, state: 'page_unavailable', frame: null })
  api.startPersonalLogin.mockResolvedValue(unavailable)
  api.readPersonalLogin.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(view({ sequence: 3, guidedLoginProtocol: 1 }))
  api.actPersonalLogin.mockResolvedValueOnce(view({ sequence: 4, guidedLoginProtocol: 1, loginFeedback: { state: 'ready', stage: 'qr_ready', reason: '二维码就绪' } }))
  mount(); await flush()
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))
  button('二维码登录')!.click(); await flush()
  expect(button('已扫码')).toBeUndefined()
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1500); await flush()
  expect(button('已扫码')).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1500); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledExactlyOnceWith('connection', 'login-session', 3, { kind: 'login_mode', mode: 'qr' })
  expect(root.querySelector('img')).not.toBeNull()
  expect(button('已扫码')).toBeDefined()
})

it('allows retrying the same QR mode but never exposes scan confirmation without QR evidence', async () => {
  api.startPersonalLogin.mockResolvedValue(view({ guidedLoginProtocol: 1 }))
  api.actPersonalLogin.mockResolvedValueOnce(view({ sequence: 2, guidedLoginProtocol: 1, loginFeedback: { state: 'needs_attention', reason: '未找到二维码' } }))
    .mockResolvedValueOnce(view({ sequence: 3, guidedLoginProtocol: 1, loginFeedback: { state: 'ready', stage: 'authenticated', reason: '已有会话' } }))
    .mockResolvedValueOnce(view({ state: 'saved', frame: null, loginVerified: true }))
  mount(); await flush()
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))
  button('二维码登录')!.click(); await flush()
  expect(button('已扫码')).toBeUndefined()
  button('二维码登录')!.click(); await flush()
  expect(button('已扫码')).toBeUndefined()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(3)
  expect(api.actPersonalLogin.mock.calls.at(-1)?.[3]).toEqual({ kind: 'verify_login' })
})

it.each(['ready_idle', 'session_saved', 'needs_verification'] as const)('automatically verifies a restored %s session and saves only trusted login proof', async status => {
  const closed = vi.fn()
  api.startPersonalLogin.mockResolvedValue(view({ guidedLoginProtocol: 1 }))
  api.actPersonalLogin.mockResolvedValue(view({ state: 'saved', frame: null, loginVerified: true }))
  mount(undefined, status, closed); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledExactlyOnceWith('connection', 'login-session', 1, { kind: 'verify_login' })
  expect(closed).toHaveBeenCalledWith(true, true)
})

it('does not treat a restored profile or inconclusive platform check as authenticated or send login messages', async () => {
  const closed = vi.fn()
  api.startPersonalLogin.mockResolvedValue(view({ guidedLoginProtocol: 1 }))
  api.actPersonalLogin.mockResolvedValue(view({ sequence: 2, guidedLoginProtocol: 1, loginFeedback: { state: 'needs_attention', reason: '平台需要安全验证' } }))
  mount(undefined, 'ready_idle', closed); await flush()
  await vi.advanceTimersByTimeAsync(45000); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(1)
  expect(closed).not.toHaveBeenCalled()
  expect(root.textContent).toContain('平台需要安全验证')
})

it('does not automatically verify an inspection desktop even if credentials were previously saved', async () => {
  mount(view({ guidedLoginProtocol: 1 }), 'ready_idle'); await flush()
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
})

it('bounds the missing-frame retry window and cancels the pending selection on close', async () => {
  const unavailable = view({ guidedLoginProtocol: 1, state: 'page_unavailable', frame: null })
  api.startPersonalLogin.mockResolvedValue(unavailable)
  api.readPersonalLogin.mockResolvedValue(unavailable)
  mount(); await flush()
  const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))
  button('二维码登录')!.click(); await flush()
  await vi.advanceTimersByTimeAsync(46000); await flush()
  expect(root.textContent).toContain('平台画面加载超时')
  expect(button('已扫码')).toBeUndefined()
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  button('二维码登录')!.click(); await flush()
  root.querySelector<HTMLButtonElement>('[aria-label="关闭登录窗口"]')!.click(); await flush()
  const count = api.readPersonalLogin.mock.calls.length
  await vi.advanceTimersByTimeAsync(10000); await flush()
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(count)
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'login-session')
})

function directInput(value: string) {
  const target = root.querySelector<HTMLTextAreaElement>('.login-keyboard')!
  target.value = value
  target.dispatchEvent(new InputEvent('input', { bubbles: true, data: value }))
  return target
}
it('focuses the keyboard bridge when clicking the scaled remote screen', async () => {
  mount(); await flush()
  const image = root.querySelector('img')!
  Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ left: 0, top: 0, width: 640, height: 400 }) })
  Object.defineProperty(image, 'setPointerCapture', { value: vi.fn() })
  const event = (name: string) => {
    const value = new MouseEvent(name, { bubbles: true, cancelable: true, clientX: 200, clientY: 100, button: 0 })
    Object.defineProperty(value, 'isPrimary', { value: true })
    return value
  }
  image.dispatchEvent(event('pointerdown')); image.dispatchEvent(event('pointerup')); await flush()
  expect(document.activeElement).toBe(root.querySelector('.login-keyboard'))
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 1, { kind: 'pointer', phase: 'down', x: 400, y: 200 })
  expect(api.actPersonalLogin.mock.calls.at(-1)?.[3]).toEqual({ kind: 'pointer', phase: 'up', x: 400, y: 200 })
})

it('streams pointer movement before release and coalesces pending moves without losing pointer-up', async () => {
  mount(); await flush()
  const image = root.querySelector('img')!
  Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ left: 0, top: 0, width: 1280, height: 800 }) })
  Object.defineProperty(image, 'setPointerCapture', { value: vi.fn() })
  const event = (name: string, x: number, pointerId = 1) => {
    const value = new MouseEvent(name, { bubbles: true, cancelable: true, clientX: x, clientY: 100, button: 0 })
    Object.defineProperties(value, { isPrimary: { value: true }, pointerId: { value: pointerId } })
    return value
  }
  const pending = deferred<ChannelLoginView>(); api.actPersonalLogin.mockReturnValueOnce(pending.promise)
  image.dispatchEvent(event('pointerdown', 100)); await flush()
  expect(api.actPersonalLogin.mock.calls[0]?.[3]).toEqual({ kind: 'pointer', phase: 'down', x: 100, y: 100 })
  image.dispatchEvent(event('pointermove', 120)); image.dispatchEvent(event('pointermove', 180))
  image.dispatchEvent(event('pointermove', 900, 2))
  pending.resolve(view({ sequence: 5 })); await flush()
  expect(api.actPersonalLogin.mock.calls[1]).toEqual(['connection', 'login-session', 5, { kind: 'pointer', phase: 'move', x: 180, y: 100 }])
  image.dispatchEvent(event('pointerup', 190)); await flush()
  expect(api.actPersonalLogin.mock.calls.at(-1)?.[3]).toEqual({ kind: 'pointer', phase: 'up', x: 190, y: 100 })
})

it('releases a held pointer when the page loses focus', async () => {
  mount(); await flush()
  const image = root.querySelector('img')!
  Object.defineProperty(image, 'getBoundingClientRect', { value: () => ({ left: 0, top: 0, width: 1280, height: 800 }) })
  Object.defineProperty(image, 'setPointerCapture', { value: vi.fn() })
  const event = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 100, clientY: 100, button: 0 })
  Object.defineProperties(event, { isPrimary: { value: true }, pointerId: { value: 1 } })
  image.dispatchEvent(event); await flush()
  window.dispatchEvent(new Event('blur')); await flush()
  expect(api.actPersonalLogin.mock.calls.at(-1)?.[3]).toEqual({ kind: 'pointer', phase: 'cancel', x: 0, y: 0 })
})
it('batches direct typing and clears local text immediately', async () => {
  mount(); await flush()
  expect(directInput('138').value).toBe('')
  directInput('0013'); directInput('8000')
  await vi.advanceTimersByTimeAsync(80); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 1, { kind: 'text', text: '13800138000' })
})
it('queues input during a manual screenshot read and uses its sequence without overlapping requests', async () => {
  mount(); await flush()
  const pending = deferred<ChannelLoginView>(); api.readPersonalLogin.mockReturnValueOnce(pending.promise)
  await updateFrame()
  directInput('123456'); await vi.advanceTimersByTimeAsync(80)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  pending.resolve(view({ sequence: 8 })); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledWith('connection', 'login-session', 8, { kind: 'text', text: '123456' })
})
it('preserves text, delete, paste and Tab order while a request is in flight', async () => {
  mount(); await flush()
  const pending = deferred<ChannelLoginView>(); api.actPersonalLogin.mockReturnValueOnce(pending.promise)
  const target = directInput('12'); await vi.advanceTimersByTimeAsync(80)
  const key = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
  target.dispatchEvent(key)
  const paste = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(paste, 'clipboardData', { value: { getData: () => '34' } }); target.dispatchEvent(paste)
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
  expect(key.defaultPrevented).toBe(true)
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(1)
  pending.resolve(view({ sequence: 3 })); await flush()
  expect(api.actPersonalLogin.mock.calls.map(call => call[3])).toEqual([
    { kind: 'text', text: '12' }, { kind: 'key', key: 'Backspace' }, { kind: 'text', text: '34' }, { kind: 'key', key: 'Tab' },
  ])
})
it('does not replay uncertain input and discards queued credentials after a failed action', async () => {
  mount(); await flush()
  const pending = deferred<ChannelLoginView>()
  api.actPersonalLogin.mockReturnValueOnce(pending.promise)
  directInput('12'); await vi.advanceTimersByTimeAsync(80)
  directInput('34')
  pending.reject(new Error('Uncertain action')); await flush()
  expect(api.actPersonalLogin).toHaveBeenCalledTimes(1)
  expect(api.readPersonalLogin).toHaveBeenCalledTimes(1)
})
it('rejects unsupported composition and clears queued text on unmount', async () => {
  mount(); await flush()
  const target = root.querySelector<HTMLTextAreaElement>('.login-keyboard')!
  target.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
  directInput('中文')
  await vi.advanceTimersByTimeAsync(100)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
  target.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' })); await flush()
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('仅支持')
  expect(target.value).toBe('')
  directInput('secret'); app!.unmount(); app = undefined
  await vi.advanceTimersByTimeAsync(100)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
})
