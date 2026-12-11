// @vitest-environment jsdom
import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelLoginView, ChannelPublicationExecution } from '@smartrecruit-pro/contracts'
import ChannelPublicationStatusDialog from './ChannelPublicationStatusDialog.vue'

const api = vi.hoisted(() => ({ getPublicationExecution: vi.fn(), inspectPublicationExecution: vi.fn(), readPersonalLogin: vi.fn(),
  startPersonalLogin: vi.fn(), actPersonalLogin: vi.fn(), stopPersonalLogin: vi.fn(), actPublicationExecution: vi.fn(), openPublicationInspection: vi.fn() }))
vi.mock('../api', () => api)
vi.mock('../publication-api', () => api)
vi.mock('../../auth/session', () => ({ authSession: { sessionId: 'test', user: { id: 'owner', workspaceId: 'company' } } }))
const task: ChannelPublicationExecution = { id: 'execution', jobId: 'job', connectionId: 'connection', draftRevision: 2, sourceHash: 'a'.repeat(64),
  sessionId: 'session', state: 'unknown', revision: 6, snapshot: null, confirmationDigest: null, confirmationExpiresAt: null,
  reason: '提交结果待核对，请勿重复发布', updatedAt: '2026-12-07T03:54:46Z' }
const picture: ChannelLoginView = { sessionId: 'session', state: 'waiting_login', sequence: 7, expiresAt: '2026-12-07T04:00:00Z',
  frame: { width: 1280, height: 800, image: 'data:image/jpeg;base64,/9j/' } }
let app: App | undefined, root: HTMLDivElement
const closed = vi.fn()
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
const originalClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')
async function flush() { for (let i = 0; i < 20; i++) { await Promise.resolve(); await nextTick() } }
function mount() {
  app = createApp(ChannelPublicationStatusDialog, { jobId: 'job', connectionId: 'connection', label: 'BOSS 测试账号', execution: task, onClosed: closed })
  app.mount(root)
}
const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))!
beforeEach(() => {
  picture.expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
  Object.values(api).forEach(mock => mock.mockReset()); closed.mockReset()
  api.getPublicationExecution.mockResolvedValue(task)
  api.inspectPublicationExecution.mockResolvedValue({ state: 'not_found', conclusion: 'failed', title: 'JAVA工程师', reason: '全部状态中搜索返回暂无数据',
    evidence: ['职位管理', '全部', '搜索职位名称：JAVA工程师', '暂无数据'], checkedAt: '2026-12-07T05:00:00Z', frame: picture.frame })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value() { this.setAttribute('open', '') } })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value() { this.removeAttribute('open') } })
  root = document.createElement('div'); document.body.append(root)
})
afterEach(() => {
  app?.unmount(); app = undefined; root?.remove(); vi.restoreAllMocks()
  if (originalShow) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShow)
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
  if (originalClose) Object.defineProperty(HTMLDialogElement.prototype, 'close', originalClose)
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'close')
})
it('opens with a fresh stored task and a newly read platform image without publishing or starting a session', async () => {
  mount(); await flush()
  expect(root.querySelector('dialog[open]')).not.toBeNull()
  expect(api.getPublicationExecution).toHaveBeenCalledWith('job', 'execution')
  expect(api.inspectPublicationExecution).toHaveBeenCalledWith('job', 'execution')
  expect(root.querySelector('[aria-label="平台核对结果"]')?.textContent).toContain('BOSS 当前未查到该岗位')
  expect(root.querySelector('[aria-label="平台核对结果"] h4')?.textContent).toContain('本次发布结果尚未确认（名称查询未查到记录）')
  expect(root.querySelector('[aria-label="平台核对结果"]')?.textContent).toContain('暂无数据')
  expect(root.textContent).toContain('无法确认是否发布成功')
  expect(root.textContent).toContain('2026/12/07 11:54:46')
  expect(root.textContent).toContain('不等同于发布成功回执')
  expect(root.querySelector('img')?.getAttribute('src')).toBe(picture.frame!.image)
  expect(root.querySelector('textarea')).toBeNull()
  expect(api.startPersonalLogin).not.toHaveBeenCalled(); expect(api.actPersonalLogin).not.toHaveBeenCalled()
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
  app!.unmount(); app = undefined
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
})
it('clears the previous image on refresh and keeps the record when the desktop is unavailable', async () => {
  mount(); await flush(); expect(root.querySelector('img')).not.toBeNull()
  let resolve!: (value: ChannelPublicationExecution) => void
  api.getPublicationExecution.mockReturnValueOnce(new Promise(done => { resolve = done }))
  api.inspectPublicationExecution.mockRejectedValueOnce(new Error('执行器暂时不可用'))
  button('重新核对 BOSS').click(); await flush(); button('重新核对 BOSS').click(); await flush()
  expect(root.querySelector('img')).toBeNull(); expect(button('重新核对 BOSS').disabled).toBe(true)
  expect(api.getPublicationExecution).toHaveBeenCalledTimes(2)
  resolve(task); await flush()
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('执行器暂时不可用')
  expect(root.textContent).toContain('无法确认是否发布成功')
  expect(root.querySelector('img')).toBeNull()
})
it('opens the queried desktop interactively without starting another login or publishing, then closes it', async () => {
  const connection = { id: 'connection', label: 'BOSS 测试账号', provider: 'boss', revision: 10, status: 'session_saved' }
  api.openPublicationInspection.mockResolvedValue({ inspection: await api.inspectPublicationExecution(), login: picture, connection })
  api.stopPersonalLogin.mockResolvedValue({ ...picture, state: 'closed', frame: null })
  mount(); await flush(); button('打开平台查看').click(); await flush(); await vi.dynamicImportSettled(); await flush()
  expect(api.openPublicationInspection).toHaveBeenCalledWith('job', 'execution')
  expect(root.querySelector('.channel-login-dialog[open]')).not.toBeNull()
  expect(root.querySelector('.channel-login-dialog')?.textContent).toContain('BOSS 职位管理')
  expect(root.querySelector('.channel-login-dialog textarea')).not.toBeNull()
  expect(root.textContent).not.toContain('完成登录并保存')
  expect(api.startPersonalLogin).not.toHaveBeenCalled(); expect(api.actPublicationExecution).not.toHaveBeenCalled()
  root.querySelector<HTMLButtonElement>('.channel-login-dialog [aria-label="关闭登录窗口"]')!.click(); await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'session')
  expect(root.querySelector('.publication-status-dialog[open]')).not.toBeNull()
})
it('keeps the status dialog available when interactive opening fails', async () => {
  api.openPublicationInspection.mockRejectedValue(new Error('desktop busy'))
  mount(); await flush(); button('打开平台查看').click(); await flush()
  expect(root.querySelector('.publication-status-dialog[open]')).not.toBeNull()
  expect(root.querySelector('[role="alert"]')?.textContent).toContain('平台交互窗口打开失败')
})
it('releases a late interactive result after the status dialog is unmounted', async () => {
  let resolve!: (value: unknown) => void
  api.openPublicationInspection.mockReturnValue(new Promise(done => { resolve = done }))
  mount(); await flush(); button('打开平台查看').click(); await flush()
  app!.unmount(); app = undefined
  resolve({ inspection: {}, connection: { id: 'connection' }, login: picture }); await flush()
  expect(api.stopPersonalLogin).toHaveBeenCalledWith('connection', 'session')
})
it('retains the last record but not a stale screenshot when the task read fails', async () => {
  api.getPublicationExecution.mockRejectedValueOnce(new Error('offline')); mount(); await flush()
  expect(root.querySelector('[role="alert"]')).not.toBeNull()
  expect(root.textContent).toContain('无法确认是否发布成功')
  expect(api.readPersonalLogin).not.toHaveBeenCalled()
  expect(root.querySelector('img')).toBeNull()
})
it.each(['submitting', 'awaiting_confirmation'] as const)('does not query BOSS while the task is %s', async state => {
  api.getPublicationExecution.mockResolvedValue({ ...task, state })
  mount(); await flush()
  expect(api.inspectPublicationExecution).not.toHaveBeenCalled()
  expect(root.textContent).toContain('尚未完成提交阶段')
})
it('shows a concrete login requirement rather than silently returning an old unknown state', async () => {
  api.inspectPublicationExecution.mockResolvedValue({ state: 'login_required', title: 'JAVA工程师', reason: '请先重新登录渠道账号', evidence: [], checkedAt: '', frame: null }); mount(); await flush()
  expect(root.querySelector('img')).toBeNull(); expect(root.querySelector('[aria-label="平台核对结果"]')?.textContent).toContain('需要重新登录 BOSS')
})
it.each(['published', 'pending_review', 'failed', 'unknown'])('does not treat a title-only verdict %s as a receipt', async (conclusion) => {
  api.inspectPublicationExecution.mockResolvedValue({ state: 'candidates_found', conclusion, title: 'JAVA工程师', reason: '职位行状态', evidence: [], checkedAt: '', frame: picture.frame })
  mount(); await flush()
  expect(root.querySelector('[aria-label="平台核对结果"] h4')?.textContent).toBe('本次发布结果尚未确认')
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
})
it('can close while reading and ignores a late task result without terminating the desktop', async () => {
  let resolve!: (value: ChannelPublicationExecution) => void
  api.getPublicationExecution.mockReturnValueOnce(new Promise(done => { resolve = done }))
  mount(); await flush(); button('关闭').click(); await flush(); expect(closed).toHaveBeenCalledTimes(1)
  app!.unmount(); app = undefined; resolve(task); await flush()
  expect(api.inspectPublicationExecution).not.toHaveBeenCalled(); expect(api.stopPersonalLogin).not.toHaveBeenCalled()
})
