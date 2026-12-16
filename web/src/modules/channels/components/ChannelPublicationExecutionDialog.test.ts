// @vitest-environment jsdom
import { createApp, nextTick, type App } from 'vue'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelConnectionRecord, ChannelLoginView, ChannelPublicationExecution } from '@smartrecruit-pro/contracts'
import ChannelLoginDialog from './ChannelLoginDialog.vue'

const api = vi.hoisted(() => ({ startPersonalLogin: vi.fn(), readPersonalLogin: vi.fn(), actPersonalLogin: vi.fn(), stopPersonalLogin: vi.fn(),
  actPublicationExecution: vi.fn(), getPublicationExecution: vi.fn(), inspectPublicationExecution: vi.fn() }))
vi.mock('../api', () => api)
vi.mock('../publication-api', () => api)
vi.mock('../../auth/session', () => ({ authSession: { sessionId: 'test', user: { id: 'owner', workspaceId: 'company' } } }))
const account: ChannelConnectionRecord = { id: 'connection', organizationId: 'company', ownerUserId: 'owner', provider: 'boss', label: '测试账号',
  status: 'session_saved', revision: 1, automationEnabled: false }
const picture: ChannelLoginView = { sessionId: 'session', state: 'waiting_login', sequence: 1,
  expiresAt: '2026-12-05T04:10:00Z', frame: { width: 1280, height: 800, image: 'data:image/jpeg;base64,/9j/' } }
const base: ChannelPublicationExecution = { id: 'execution', jobId: 'job', connectionId: 'connection', draftRevision: 2, sourceHash: 'a'.repeat(64),
  sessionId: 'session', state: 'waiting_login', revision: 2, snapshot: null, confirmationDigest: null, confirmationExpiresAt: null, reason: '', updatedAt: '' }
const prepared = (): ChannelPublicationExecution => ({ ...base, state: 'awaiting_confirmation', revision: 4, confirmationDigest: 'b'.repeat(64),
  confirmationExpiresAt: '2026-12-05T04:02:00Z', snapshot: { identity: { 招聘者: '平台招聘者', 公司名称: '平台公司' },
    fields: { 职位名称: '招聘专员', 职位描述: '岗位职责\n沟通协作', 工作地址: '平台实际地址' }, assistant: 'disabled', warnings: ['无可用权益，未开启电话交换助手'] } })
let app: App | undefined, root: HTMLDivElement
const originalShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
async function flush() { for (let i = 0; i < 20; i++) { await Promise.resolve(); await nextTick() } }
function mount(execution = base, autoPrepare = true, login: ChannelLoginView | null = picture) {
  app = createApp(ChannelLoginDialog, { connection: account, publication: { jobId: 'job', execution, login, autoPrepare } })
  app.mount(root)
}
const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(n => n.textContent?.includes(text))!
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime('2026-12-05T04:00:00Z'); Object.values(api).forEach(mock => mock.mockReset())
  api.actPublicationExecution.mockResolvedValue(prepared()); api.readPersonalLogin.mockResolvedValue(picture)
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value() { this.setAttribute('open', '') } })
  root = document.createElement('div'); document.body.append(root)
})
afterEach(() => {
  app?.unmount(); app = undefined; root.remove(); vi.useRealTimers()
  if (originalShow) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShow)
  else Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal')
})
it('automatically prepares the existing isolated session without starting another login or publishing', async () => {
  mount(); await flush()
  expect(api.startPersonalLogin).not.toHaveBeenCalled()
  expect(api.actPublicationExecution).toHaveBeenCalledTimes(1)
  expect(api.actPublicationExecution.mock.calls[0]).toEqual(['job', base, 'prepare'])
  expect(root.textContent).toContain('平台实际地址'); expect(root.textContent).toContain('无可用权益')
  expect(root.textContent).not.toContain('完成登录并保存')
  expect(button('确认真实发布').disabled).toBe(false)
})
it('shows a loading screen during background preparation, then the full actual preview', async () => {
  let resolve!: (value: ChannelPublicationExecution) => void
  api.actPublicationExecution.mockReturnValueOnce(new Promise(done => { resolve = done }))
  mount(); await flush()
  expect(root.textContent).toContain('正在自动填报岗位')
  expect(root.querySelector('dialog')).toBeNull()
  expect(root.textContent).not.toContain('完成登录并保存')
  expect(root.querySelector('img')).toBeNull()
  expect(root.querySelector('[aria-label="平台发布内容核对"]')).toBeNull()
  expect(root.textContent).not.toContain('确认真实发布')
  const result = prepared()
  result.snapshot!.fields['职位描述'] = '完整岗位描述\n' + '职责与任职要求。'.repeat(600) + '\n最后一行'
  resolve(result); await flush()
  expect(root.textContent).not.toContain('正在自动填报岗位')
  expect(root.querySelector('[aria-label="平台发布内容核对"]')?.textContent).toContain(result.snapshot!.fields['职位描述'])
  expect(button('确认真实发布').disabled).toBe(false)
  expect(api.actPublicationExecution.mock.calls.filter(call => call[2] === 'confirm')).toHaveLength(0)
})
it('requires an explicit confirmation and blocks duplicate clicks while awaiting a response', async () => {
  mount(); await flush()
  let resolve!: (value: ChannelPublicationExecution) => void
  api.actPublicationExecution.mockReturnValueOnce(new Promise(done => { resolve = done }))
  button('确认真实发布').click(); await flush(); button('确认真实发布').click(); await flush()
  expect(root.querySelector('[aria-label="发布结果"]')?.textContent).toContain('尚未收到平台结果')
  expect(root.querySelector('img')).toBeNull()
  expect(api.actPublicationExecution.mock.calls.filter(call => call[2] === 'confirm')).toHaveLength(1)
  expect(button('确认真实发布').disabled).toBe(true)
  resolve({ ...prepared(), state: 'submitted', revision: 6, confirmationDigest: null }); await flush()
  expect(root.textContent).toContain('BOSS 已接收提交')
  expect(root.textContent).not.toContain('确认真实发布')
})
it('expires confirmation locally and offers a new preparation instead of a stale publish', async () => {
  mount(); await flush(); await vi.advanceTimersByTimeAsync(121000); await flush()
  expect(button('确认真实发布').disabled).toBe(true)
  expect(root.textContent).toContain('确认已过期')
  expect(button('重新填表核对').disabled).toBe(false)
})
it('a lost submit response re-reads the durable task and never retries the submit', async () => {
  mount(); await flush()
  api.actPublicationExecution.mockRejectedValueOnce(new Error('response lost'))
  api.getPublicationExecution.mockResolvedValue({ ...prepared(), state: 'unknown', revision: 6, reason: '结果待核对' })
  button('确认真实发布').click(); await flush()
  expect(api.getPublicationExecution).toHaveBeenCalledWith('job', 'execution')
  expect(api.actPublicationExecution.mock.calls.filter(call => call[2] === 'confirm')).toHaveLength(1)
  expect(root.textContent).toContain('结果待核对'); expect(root.textContent).not.toContain('确认真实发布')
})
it('keeps a read-only original desktop when a confirmed click has no receipt and never retries', async () => {
  mount(); await flush()
  const unknown = { ...prepared(), state: 'unknown' as const, revision: 6, confirmationDigest: null }
  api.actPublicationExecution.mockResolvedValueOnce(unknown)
  button('确认真实发布').click(); await flush()
  const screen = root.querySelector('[aria-label="原发布窗口画面"]')!
  expect(screen.querySelector('img')).not.toBeNull()
  expect(screen.querySelector('textarea')).toBeNull()
  expect(root.textContent).not.toContain('确认真实发布')
  const reads = api.readPersonalLogin.mock.calls.length
  button('刷新原窗口画面').click(); await flush()
  expect(api.readPersonalLogin.mock.calls.length).toBe(reads + 1)
  expect(api.actPublicationExecution.mock.calls.filter(call => call[2] === 'confirm')).toHaveLength(1)
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
})
it('a simultaneous task-read failure still removes the confirmation action', async () => {
  mount(); await flush(); api.actPublicationExecution.mockRejectedValueOnce(new Error('offline'))
  api.getPublicationExecution.mockRejectedValueOnce(new Error('offline'))
  button('确认真实发布').click(); await flush()
  expect(root.textContent).toContain('无法确认是否发布成功'); expect(root.textContent).not.toContain('确认真实发布')
})
it('login/verification pause leaves manual platform controls and does not claim a prepared form', async () => {
  api.actPublicationExecution.mockResolvedValue({ ...base, state: 'needs_attention', revision: 4, reason: '请完成平台登录' })
  mount(); await flush()
  expect(root.textContent).toContain('请完成平台登录'); expect(root.textContent).toContain('继续自动填表')
  expect(root.querySelector('img')).not.toBeNull(); expect(root.textContent).not.toContain('确认真实发布')
  expect(root.querySelector('dialog[open]')).not.toBeNull()
})
it('a page startup failure stays inline instead of opening a platform popup or showing a stale black frame', async () => {
  api.actPublicationExecution.mockResolvedValue({ ...base, state: 'needs_attention', revision: 4, reason: '平台页面加载超时，自动填报尚未开始，请重试连接' })
  mount(); await flush()
  expect(root.querySelector('dialog')).toBeNull()
  expect(root.querySelector('img')).toBeNull()
  expect(root.textContent).toContain('自动填报已暂停，尚未发布')
  expect(api.readPersonalLogin).toHaveBeenCalledWith('connection', 'session')
  expect(button('重试自动填报')).toBeTruthy()
})
it('closing before confirmation sends close, never confirm or save_session through login input', async () => {
  mount(); await flush(); api.actPublicationExecution.mockResolvedValue({ ...base, state: 'cancelled', revision: 5 })
  button('关闭').click(); await flush()
  expect(api.actPublicationExecution.mock.calls.at(-1)?.[2]).toBe('close')
  expect(api.actPersonalLogin).not.toHaveBeenCalled()
})
it('resuming an unknown/submitting task never automatically prepares or submits again', async () => {
  mount({ ...base, state: 'unknown', reason: '结果待核对' }, false); await flush()
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
  expect(root.textContent).not.toContain('确认真实发布'); expect(root.textContent).not.toContain('继续自动填表')
})
it('failed desktop closure offers exit while keeping the durable task instead of trapping the modal', async () => {
  mount({ ...base, state: 'unknown' }, false); await flush()
  api.actPublicationExecution.mockRejectedValueOnce(new Error('runtime unavailable'))
  button('关闭').click(); await flush()
  expect(button('退出查看，保留任务')).toBeTruthy()
  expect(api.actPublicationExecution.mock.calls.at(-1)?.[2]).toBe('close')
  expect(root.textContent).not.toContain('确认真实发布')
})
it('an unknown outcome is explicit and never presents a stale form image as a publication receipt', async () => {
  mount({ ...prepared(), state: 'unknown', confirmationDigest: null, reason: '提交结果待核对，请勿重复发布' }, false); await flush()
  const outcome = root.querySelector('[aria-label="发布结果"]')!
  expect(outcome.textContent).toContain('无法确认是否发布成功')
  expect(outcome.textContent).toContain('这不代表发布失败')
  expect(outcome.textContent).toContain('BOSS 职位管理核对')
  expect(root.textContent).toContain('提交前核对内容（非发布回执）')
  expect(root.querySelector('img')).toBeNull()
  expect(root.querySelector('.publication-platform-view')).toBeNull()
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
})
it('releases the old desktop before opening a read-only status popup without replaying submission', async () => {
  const task = { ...prepared(), state: 'unknown' as const, confirmationDigest: null }
  api.actPublicationExecution.mockResolvedValue(task)
  api.getPublicationExecution.mockResolvedValue(task)
  mount(task, false); await flush(); button('查看当前状态').click(); await flush()
  const popup = root.querySelector('dialog[aria-labelledby="publication-status-title"]')!
  expect(popup).not.toBeNull()
  expect(popup.textContent).toContain('本次平台查询画面')
  popup.querySelector<HTMLButtonElement>('[aria-label="关闭状态窗口"]')!.click(); await flush()
  expect(root.querySelector('dialog[aria-labelledby="publication-status-title"]')).toBeNull()
  expect(root.querySelector('dialog[aria-labelledby="channel-login-title"]')).not.toBeNull()
  expect(api.actPublicationExecution.mock.calls).toEqual([['job', task, 'close']])
  expect(api.stopPersonalLogin).not.toHaveBeenCalled()
})
it('does not start another platform inspection if releasing the old desktop fails', async () => {
  const task = { ...prepared(), state: 'unknown' as const, confirmationDigest: null }
  api.actPublicationExecution.mockRejectedValue(new Error('desktop still busy'))
  mount(task, false); await flush(); button('查看当前状态').click(); await flush()
  expect(root.querySelector('dialog[aria-labelledby="publication-status-title"]')).toBeNull()
  expect(api.inspectPublicationExecution).not.toHaveBeenCalled()
  expect(api.actPublicationExecution.mock.calls).toEqual([['job', task, 'close']])
})
it.each([
  ['submitted', 'BOSS 已接收提交', '职位是否对外展示'],
  ['pending_review', '平台审核中', '尚不能视为已对外发布'],
  ['published', '平台已发布', '平台已确认职位发布'],
] as const)('displays a distinct %s receipt without treating the old snapshot as the result', async (state, title, detail) => {
  mount({ ...prepared(), state, confirmationDigest: null, reason: '平台已返回发布结果' }, false); await flush()
  const outcome = root.querySelector('[aria-label="发布结果"]')!
  expect(outcome.querySelector('h4')?.textContent).toBe(title)
  expect(outcome.textContent).toContain(detail)
  expect(root.querySelector('img')).toBeNull()
  expect(root.textContent).not.toContain('确认真实发布')
})
it('refreshes only the stored task state and blocks concurrent reads without replaying a submission', async () => {
  mount({ ...prepared(), state: 'submitting', confirmationDigest: null }, false); await flush()
  let resolve!: (value: ChannelPublicationExecution) => void
  api.getPublicationExecution.mockReturnValueOnce(new Promise(done => { resolve = done }))
  button('刷新任务状态').click(); await flush(); button('刷新任务状态').click(); await flush()
  expect(api.getPublicationExecution).toHaveBeenCalledTimes(1)
  expect(api.getPublicationExecution).toHaveBeenCalledWith('job', 'execution')
  resolve({ ...prepared(), state: 'pending_review', confirmationDigest: null }); await flush()
  expect(root.querySelector('[aria-label="发布结果"]')?.textContent).toContain('平台审核中')
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
  expect(api.readPersonalLogin).not.toHaveBeenCalled()
})
it('reloads the platform frame for an existing task whose view was not restored', async () => {
  mount({ ...base, state: 'needs_attention', reason: '平台填表执行异常', revision: 3 }, false, null)
  await flush()
  expect(api.readPersonalLogin).toHaveBeenCalledWith('connection', 'session')
  button('查看平台').click(); await flush()
  expect(root.querySelector('img')).not.toBeNull()
  expect(root.textContent).toContain('平台填表执行异常')
})
it('marks a missing task session unavailable and blocks prepare or confirmation', async () => {
  const task = { ...base, state: 'needs_attention' as const, reason: '平台会话已失效', revision: 3 }
  api.readPersonalLogin.mockRejectedValueOnce(Object.assign(new Error('expired'), { code: 'CHANNEL_LOGIN_NOT_FOUND' }))
  mount(task, false, null)
  await flush()
  expect(root.textContent).toContain('平台会话已失效或无法继续使用')
  expect(button('重试自动填报').disabled).toBe(true)
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
})
it('keeps an uncertain outcome when a read-only refresh fails', async () => {
  mount({ ...prepared(), state: 'unknown', confirmationDigest: null }, false); await flush()
  api.getPublicationExecution.mockRejectedValueOnce(new Error('offline'))
  button('刷新任务状态').click(); await flush()
  expect(root.querySelector('[aria-label="发布结果"]')?.textContent).toContain('无法确认是否发布成功')
  expect(root.querySelector('[role="alert"]')).not.toBeNull()
  expect(root.querySelector('img')).toBeNull()
  expect(api.actPublicationExecution).not.toHaveBeenCalled()
})
