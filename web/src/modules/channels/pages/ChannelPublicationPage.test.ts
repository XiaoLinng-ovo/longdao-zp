// @vitest-environment jsdom
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChannelPublicationPage from './ChannelPublicationPage.vue'
import type { ChannelConnectionRecord, ChannelPublicationContent, ChannelPublicationDetails, ChannelPublicationDraft, ChannelPublicationWorkspace } from '@smartrecruit-pro/contracts'
import { authSession } from '../../auth/session'

const api = vi.hoisted(() => ({ getPublicationWorkspace: vi.fn(), savePublicationDraft: vi.fn(), listPersonalConnections: vi.fn(), startPublicationExecution: vi.fn(), getPublicationExecution: vi.fn() }))
vi.mock('../publication-api', () => api)
vi.mock('../components/ChannelLoginDialog.vue', () => ({ default: { props: ['connection', 'publication'], template: '<div data-test="execution-dialog">{{ publication.execution.state }}</div>' } }))
vi.mock('../components/ChannelPublicationStatusDialog.vue', () => ({ default: { props: ['jobId', 'connectionId', 'execution'], template: '<div data-test="status-dialog">{{ execution.id }} {{ connectionId }}</div>' } }))
vi.mock('../api', () => ({ listPersonalConnections: api.listPersonalConnections }))
vi.mock('../../auth/session', async () => {
  const { reactive } = await import('vue')
  return { authSession: reactive({ sessionId: 'session', user: { id: 'owner', workspaceId: 'company' } }) }
})
const defaults: ChannelPublicationContent = { title: '招聘专员', description: '负责招聘\n维护人才库', location: '上海',
  salaryMin: null, salaryMax: null, salaryMonths: 12, education: 'any', experience: 'any', employmentType: 'full_time',
  recruitmentType: null, phoneExchangeAssistant: 'disabled' }
const account = (id: string): ChannelConnectionRecord => ({ id, label: `账号 ${id}`, organizationId: 'company', ownerUserId: 'owner',
  provider: 'boss', status: 'session_saved', automationEnabled: false, revision: 1 })
const saved = (changes: Partial<ChannelPublicationDraft> = {}): ChannelPublicationDraft => ({ id: 'draft', connectionId: 'a', jobId: 'job',
  sourceHash: 'a'.repeat(64), content: { ...defaults }, revision: 3, updatedAt: '2026-12-04T10:00:00Z', status: 'draft', ...changes })
const workspace = (drafts: ChannelPublicationDraft[] = []): ChannelPublicationWorkspace => ({
  source: { jobId: 'job', title: defaults.title, hash: 'a'.repeat(64), jdVersion: 2, jdConfirmed: true, specConfirmed: true, closed: false, defaults: { ...defaults } },
  drafts, submission: { enabled: false, reason: 'BOSS 真实发布适配器尚未接通，未向平台提交。' },
})
let app: App, router: Router, root: HTMLDivElement
async function flush() { for (let n = 0; n < 15; n++) { await Promise.resolve(); await nextTick() } }
async function mount() {
  router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/jobs/:id/channel-publication', component: ChannelPublicationPage },
    { path: '/jobs/:id', component: { template: '<p>岗位详情</p>' } },
    { path: '/channel-connections', component: { template: '<p>渠道账号</p>' } },
  ] })
  await router.push('/jobs/job/channel-publication'); await router.isReady()
  root = document.createElement('div'); document.body.appendChild(root)
  app = createApp({ render: () => h(RouterView) }); app.use(router); app.mount(root); await flush()
}
const button = (text: string) => [...root.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.includes(text))!
const assistantCheckbox = () => root.querySelector<HTMLInputElement>('#publication-phone-assistant')!
async function input(id: string, value: string) {
  const element = root.querySelector<HTMLInputElement>(`#publication-${id}`)!
  element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); await flush()
}
async function submit() { root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush() }
beforeEach(() => {
  Object.values(api).forEach(mock => mock.mockReset())
  Object.assign(authSession, { sessionId: 'session', user: { id: 'owner', workspaceId: 'company' } })
  api.getPublicationWorkspace.mockResolvedValue(workspace())
  api.listPersonalConnections.mockResolvedValue({ items: [account('a'), account('b')], nextCursor: null })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { app?.unmount(); root?.remove(); vi.restoreAllMocks() })

describe('channel publication preparation', () => {
  it('does not show work location in the form or preview and preserves it when saving', async () => {
    const draft = saved()
    api.getPublicationWorkspace.mockResolvedValue(workspace([draft]))
    api.savePublicationDraft.mockResolvedValue(draft)
    await mount()
    expect(root.querySelector('#publication-location')).toBeNull()
    expect(root.querySelector('form')?.textContent).not.toContain('工作地点')
    expect(root.querySelector('.publication-preview')?.textContent).not.toContain(defaults.location)
    await submit()
    expect(api.savePublicationDraft.mock.calls[0]?.[1].content.location).toBe(defaults.location)
  })
  it.each(['submitted', 'pending_review', 'published', 'unknown'] as const)('allows explicit republishing after %s and keeps the old task accessible', async (state) => {
    const draft = saved({ content: { ...defaults, recruitmentType: 'social_full_time', salaryMin: 8000, salaryMax: 12000 } })
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([draft]), submission: { enabled: true, reason: '' },
      executions: [{ id: 'old-task', connectionId: 'a', state, revision: 4 }] })
    api.startPublicationExecution.mockResolvedValue({ execution: { id: 'new-task', state: 'waiting_login' }, login: null })
    await mount()
    expect(button('查看发布任务')).toBeTruthy()
    expect(button('查看当前状态')).toBeTruthy()
    expect(button('重新发布到 BOSS').disabled).toBe(false)
    vi.mocked(window.confirm).mockReturnValueOnce(false)
    button('重新发布到 BOSS').click(); await flush()
    expect(api.startPublicationExecution).not.toHaveBeenCalled()
    button('重新发布到 BOSS').click(); button('重新发布到 BOSS').click(); await flush()
    expect(api.startPublicationExecution).toHaveBeenCalledTimes(1)
    expect(api.startPublicationExecution).toHaveBeenCalledWith('job', { connectionId: 'a', connectionRevision: 1,
      expectedRevision: 3, expectedSourceHash: 'a'.repeat(64), previous: { id: 'old-task', revision: 4, platformChecked: true } })
    expect(root.querySelector('[data-test="execution-dialog"]')?.textContent).toBe('waiting_login')
  })
  it.each(['failed', 'cancelled'] as const)('allows a fresh attempt after %s without replacing history', async (state) => {
    const draft = saved({ content: { ...defaults, recruitmentType: 'social_full_time', salaryMin: 8000, salaryMax: 12000 } })
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([draft]), submission: { enabled: true, reason: '' },
      executions: [{ id: 'old-task', connectionId: 'a', state, revision: 4 }] })
    api.startPublicationExecution.mockResolvedValue({ execution: { id: 'new-task', state: 'waiting_login' }, login: null })
    await mount(); button('提交到 BOSS').click(); await flush()
    expect(api.startPublicationExecution.mock.calls[0]![1]).not.toHaveProperty('previous')
  })
  it.each(['opening', 'waiting_login', 'needs_attention', 'awaiting_confirmation', 'submitting'] as const)('does not replace an active %s execution', async (state) => {
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([saved()]), submission: { enabled: true, reason: '' },
      executions: [{ id: 'old-task', connectionId: 'a', state, revision: 4 }] })
    await mount()
    expect(button('重新发布到 BOSS')).toBeUndefined()
    expect(button('提交到 BOSS')).toBeUndefined()
    expect(api.startPublicationExecution).not.toHaveBeenCalled()
  })
  it('ignores superseded executions when locating the current task', async () => {
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([saved()]), executions: [
      { id: 'old-task', connectionId: 'a', state: 'published', supersededAt: '2026-12-10T01:00:00Z' },
      { id: 'current-task', connectionId: 'a', state: 'waiting_login' },
    ] })
    await mount(); button('查看当前状态').click(); await flush()
    expect(root.querySelector('[data-test="status-dialog"]')?.textContent).toContain('current-task')
    expect(button('重新发布到 BOSS')).toBeUndefined()
  })
  it('opens the read-only status dialog for an existing task without launching publication', async () => {
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([saved()]), executions: [{ id: 'existing-task', connectionId: 'a', state: 'unknown', reason: '结果待核对' }] })
    await mount(); button('查看当前状态').click(); await flush()
    expect(root.querySelector('[data-test="status-dialog"]')?.textContent).toContain('existing-task a')
    expect(root.querySelector('[data-test="execution-dialog"]')).toBeNull()
    expect(api.startPublicationExecution).not.toHaveBeenCalled()
    expect(api.getPublicationExecution).not.toHaveBeenCalled()
    expect(button('提交到 BOSS')).toBeUndefined()
  })
  it('matches BOSS experience availability for all recruitment types and clears incompatible choices', async () => {
    await mount()
    const type = root.querySelector<HTMLSelectElement>('#publication-recruitment-type')!
    const experience = root.querySelector<HTMLSelectElement>('#publication-experience')!
    expect(experience.disabled).toBe(true)
    async function change(value: string) {
      type.value = value; type.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    }
    for (const value of ['campus_graduate', 'internship']) {
      await change(value)
      expect(experience.disabled).toBe(true)
      expect([...experience.options].map(option => option.text)).toEqual(['在校/应届'])
      expect(experience.value).toBe('graduate')
    }
    for (const value of ['social_full_time', 'part_time']) {
      await change(value)
      expect(experience.disabled).toBe(false)
      expect([...experience.options].filter(option => !option.disabled).map(option => option.text))
        .toEqual(['不限', '1年以内', '1-3年', '3-5年', '5-10年', '10年以上'])
      expect(experience.selectedIndex).toBe(0)
      expect(root.textContent).toContain('待补充：经验')
    }
  })
  it('clears an unsupported legacy social experience without silently choosing any', async () => {
    const draft = saved({ content: { ...defaults, recruitmentType: 'social_full_time', experience: 'graduate', salaryMin: 6000, salaryMax: 9000 } })
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([draft]), submission: { enabled: true, reason: '' } })
    await mount()
    expect(root.querySelector<HTMLSelectElement>('#publication-experience')!.selectedIndex).toBe(0)
    expect(root.textContent).toContain('有未保存修改')
    expect(button('提交到 BOSS').disabled).toBe(true)
    api.savePublicationDraft.mockResolvedValue(saved({ content: { ...draft.content, experience: null } }))
    await submit()
    expect(api.savePublicationDraft.mock.calls[0]![1].content.experience).toBeNull()
    expect(button('提交到 BOSS').disabled).toBe(true)
  })
  it('allows notices to be dismissed without unlocking a running account or hiding its task action', async () => {
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace(), executions: [{ id: 'task', connectionId: 'a', revision: 2,
      state: 'needs_attention', reason: '平台页面尚未就绪，请稍后继续自动填表' }] })
    api.listPersonalConnections.mockResolvedValue({ items: [{ ...account('a'), status: 'running' }], nextCursor: null })
    await mount()
    expect(root.textContent).not.toContain('当前账号已停用或正在执行任务')
    expect(root.querySelectorAll('button[aria-label="收起提示"]')).toHaveLength(2)
    root.querySelectorAll<HTMLButtonElement>('button[aria-label="收起提示"]').forEach(item => item.click())
    await flush()
    expect(root.querySelectorAll('.publication-warning')).toHaveLength(0)
    expect(button('保存草稿').disabled).toBe(true)
    expect(button('查看发布任务')).toBeTruthy()
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace(), executions: [{ id: 'task', connectionId: 'a', revision: 3,
      state: 'unknown', reason: '提交结果待核对' }] })
    root.querySelector<HTMLButtonElement>('button[aria-label="重新读取发布草稿"]')!.click(); await flush()
    expect(root.textContent).toContain('提交结果待核对')
  })
  it('starts only a complete saved draft and binds the account/source revisions to the isolated execution', async () => {
    const draft = saved({ content: { ...defaults, recruitmentType: 'social_full_time', salaryMin: 8000, salaryMax: 12000 } })
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([draft]), submission: { enabled: true, reason: '待平台核对' } })
    api.startPublicationExecution.mockResolvedValue({ execution: { id: 'execution', state: 'waiting_login' }, login: null })
    await mount(); expect(button('提交到 BOSS').disabled).toBe(false)
    button('提交到 BOSS').click(); await flush()
    expect(api.startPublicationExecution).toHaveBeenCalledWith('job', { connectionId: 'a', connectionRevision: 1, expectedRevision: 3, expectedSourceHash: 'a'.repeat(64) })
    expect(root.querySelector('[data-test="execution-dialog"]')?.textContent).toBe('waiting_login')
    expect(root.querySelector('fieldset')!.disabled).toBe(true)
  })
  it('does not start an edited unsaved draft or a source without confirmed JD', async () => {
    const draft = saved({ content: { ...defaults, recruitmentType: 'social_full_time', salaryMin: 8000, salaryMax: 12000 } })
    api.getPublicationWorkspace.mockResolvedValue({ ...workspace([draft]), submission: { enabled: true, reason: '' } })
    await mount(); await input('salary-min', '9000')
    expect(button('提交到 BOSS').disabled).toBe(true); expect(api.startPublicationExecution).not.toHaveBeenCalled()
  })
  it('prefills current JD and keeps real submission disabled even with complete source and saved login', async () => {
    await mount()
    expect(root.querySelector<HTMLInputElement>('#publication-title')!.value).toBe(defaults.title)
    expect(root.querySelector<HTMLInputElement>('#publication-title')!.readOnly).toBe(true)
    expect(root.querySelector<HTMLTextAreaElement>('textarea')!.maxLength).toBe(5000)
    const types = root.querySelector<HTMLSelectElement>('#publication-recruitment-type')!
    expect(types.selectedIndex).toBe(0)
    expect([...types.options].slice(1).map(item => item.textContent)).toEqual(['社招全职', '应届校园招聘', '实习生招聘', '兼职招聘'])
    expect(root.textContent).toContain('待补充：招聘类型')
    expect(root.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe(defaults.description)
    expect(root.textContent).toContain('草稿 · 未提交')
    expect(root.textContent).toContain('最低月薪、最高月薪')
    expect(button('提交到 BOSS').disabled).toBe(true)
    expect(assistantCheckbox().checked).toBe(false)
    expect(assistantCheckbox().getAttribute('aria-describedby')).toBe('publication-assistant-hint')
    expect(root.textContent).toContain('无权限请勿勾选')
    expect(root.textContent).toContain('电话交换助手：未选择开启')
    expect(api.savePublicationDraft).not.toHaveBeenCalled()
  })
  it('saves a normalized snapshot, blocks duplicate requests and restores the saved revision', async () => {
    await mount(); await input('salary-min', '8000'); await input('salary-max', '12000')
    let resolve!: (value: ChannelPublicationDraft) => void
    api.savePublicationDraft.mockReturnValue(new Promise(done => { resolve = done }))
    await submit(); await submit()
    expect(api.savePublicationDraft).toHaveBeenCalledTimes(1)
    expect(api.savePublicationDraft).toHaveBeenCalledWith('job', { connectionId: 'a', expectedRevision: 0, expectedSourceHash: 'a'.repeat(64),
      content: { ...defaults, salaryMin: 8000, salaryMax: 12000 } })
    expect(root.querySelector('fieldset')!.disabled).toBe(true)
    resolve(saved({ revision: 1, content: { ...defaults, salaryMin: 8000, salaryMax: 12000 } })); await flush()
    expect(root.textContent).toContain('草稿已保存，尚未向 BOSS 提交')
    expect(root.textContent).not.toContain('有未保存修改')
    expect(root.textContent).toContain('版本 1')
  })
  it.each(['social_full_time', 'campus_graduate', 'internship', 'part_time'] as const)('persists the explicit %s recruitment choice without opting in to the assistant', async (recruitmentType) => {
    await mount()
    const select = root.querySelector<HTMLSelectElement>('#publication-recruitment-type')!
    select.value = recruitmentType; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    const details: ChannelPublicationDetails | undefined = recruitmentType === 'campus_graduate' ? { kind: recruitmentType, graduationYear: 'any', deadline: null }
      : recruitmentType === 'internship' ? { kind: recruitmentType, minimumMonths: 3, daysPerWeek: 3 }
      : recruitmentType === 'part_time' ? { kind: recruitmentType, settlement: '日结', salaryUnit: '元/时', deadline: '2026-12-15', duration: '长期兼职', startDate: null, endDate: null, period: '不限时间', daysPerWeek: '无要求', timeMode: '不限时间', shifts: [], startTime: null, endTime: null } : undefined
    api.savePublicationDraft.mockResolvedValue(saved({ content: { ...defaults, recruitmentType, experience: recruitmentType === 'campus_graduate' || recruitmentType === 'internship' ? 'graduate' : 'any', salaryMin: recruitmentType === 'internship' ? 200 : 8000, salaryMax: recruitmentType === 'internship' ? 250 : 12000, details } }))
    if (details) {
      for (const [selector, value] of [['#publication-salary-min', recruitmentType === 'internship' ? '200' : '8000'], ['#publication-salary-max', recruitmentType === 'internship' ? '250' : '12000']] as const) { const element = root.querySelector<HTMLInputElement>(selector)!; element.value = value; element.dispatchEvent(new Event('input', { bubbles: true })); await flush() }
      const complete = recruitmentType === 'campus_graduate' ? [['#publication-graduation-year', 'any'], ['#publication-campus-deadline', '']] : recruitmentType === 'internship' ? [['#publication-internship-months', '3'], ['#publication-internship-days', '3']] : [['#publication-settlement', '日结'], ['#publication-salary-unit', '元/时'], ['#publication-part-time-duration', '长期兼职'], ['#publication-part-time-period', '不限时间'], ['#publication-part-time-days', '无要求'], ['#publication-part-time-mode', '不限时间'], ['#publication-part-time-deadline', '2026-12-15']]
      for (const [selector, value] of complete) { const element = root.querySelector<HTMLSelectElement | HTMLInputElement>(selector)!; element.value = value; element.dispatchEvent(new Event(element.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); await flush() }
    }
    await submit()
    expect(api.savePublicationDraft.mock.calls[0]![1].content).toMatchObject({ recruitmentType, title: defaults.title, phoneExchangeAssistant: 'disabled' })
    expect(root.textContent).toContain('电话交换助手：未选择开启')
    expect(root.textContent).not.toContain('发布时必须开启')
    expect(button('提交到 BOSS').disabled).toBe(true)
  })
  it('saves explicit assistant opt-in and restores it after reloading the workspace', async () => {
    await mount()
    assistantCheckbox().click(); await flush()
    expect(root.textContent).toContain('有未保存修改')
    expect(root.textContent).toContain('电话交换助手：已选择开启，尚未在 BOSS 开启')
    const result = saved({ revision: 1, content: { ...defaults, phoneExchangeAssistant: 'requested' } })
    api.savePublicationDraft.mockResolvedValue(result)
    await submit()
    expect(api.savePublicationDraft.mock.calls[0]![1].content.phoneExchangeAssistant).toBe('requested')
    expect(assistantCheckbox().checked).toBe(true)
    expect(root.textContent).not.toContain('有未保存修改')
    api.getPublicationWorkspace.mockResolvedValue(workspace([result]))
    root.querySelector<HTMLButtonElement>('button[aria-label="重新读取发布草稿"]')!.click(); await flush()
    expect(assistantCheckbox().checked).toBe(true)
    expect(root.textContent).toContain('尚未在 BOSS 开启')
  })
  it('persists deselection instead of restoring a previously requested assistant', async () => {
    api.getPublicationWorkspace.mockResolvedValue(workspace([saved({ content: { ...defaults, phoneExchangeAssistant: 'requested' } })]))
    await mount()
    expect(assistantCheckbox().checked).toBe(true)
    assistantCheckbox().click(); await flush()
    api.savePublicationDraft.mockResolvedValue(saved({ revision: 4 }))
    await submit()
    expect(api.savePublicationDraft.mock.calls[0]![1].content.phoneExchangeAssistant).toBe('disabled')
    expect(assistantCheckbox().checked).toBe(false)
    expect(root.textContent).toContain('电话交换助手：未选择开启')
  })
  it('keeps assistant intent scoped to each account and protects unsaved checkbox changes', async () => {
    api.getPublicationWorkspace.mockResolvedValue(workspace([saved({ content: { ...defaults, phoneExchangeAssistant: 'requested' } })]))
    await mount()
    const select = root.querySelector<HTMLSelectElement>('#publication-account')!
    select.value = 'b'; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    expect(assistantCheckbox().checked).toBe(false)
    assistantCheckbox().click(); await flush()
    vi.mocked(window.confirm).mockReturnValue(false)
    select.value = 'a'; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    expect(select.value).toBe('b')
    expect(assistantCheckbox().checked).toBe(true)
    vi.mocked(window.confirm).mockReturnValue(true)
    select.value = 'a'; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    expect(assistantCheckbox().checked).toBe(true)
    select.value = 'b'; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    expect(assistantCheckbox().checked).toBe(false)
  })
  it('does not convert a legacy automatic policy into user opt-in', async () => {
    const legacy = saved()
    Object.assign(legacy.content, { phoneExchangeAssistant: 'if_available' })
    api.getPublicationWorkspace.mockResolvedValue(workspace([legacy]))
    await mount()
    expect(assistantCheckbox().checked).toBe(false)
    api.savePublicationDraft.mockResolvedValue(saved({ revision: 4 }))
    await submit()
    expect(api.savePublicationDraft.mock.calls[0]![1].content.phoneExchangeAssistant).toBe('disabled')
  })
  it('preserves local input and saved revision on a conflict', async () => {
    api.getPublicationWorkspace.mockResolvedValue(workspace([saved()])); await mount()
    await input('description', '新的岗位描述')
    api.savePublicationDraft.mockRejectedValue(new Error('草稿已变更，请重新核对'))
    await submit()
    expect(root.querySelector<HTMLTextAreaElement>('#publication-description')!.value).toBe('新的岗位描述')
    expect(root.querySelector('[role="alert"]')!.textContent).toContain('草稿已变更')
    expect(api.savePublicationDraft.mock.calls[0]![1].expectedRevision).toBe(3)
    expect(button('保存草稿').disabled).toBe(false)
  })
  it('requires acknowledgement for old source snapshots without silently replacing edited content', async () => {
    api.getPublicationWorkspace.mockResolvedValue(workspace([saved({ sourceHash: 'b'.repeat(64), content: { ...defaults, title: '旧岗位名称', description: '旧草稿内容' } })]))
    await mount()
    expect(button('保存草稿').disabled).toBe(true)
    expect(root.querySelector<HTMLInputElement>('#publication-title')!.value).toBe(defaults.title)
    expect(root.querySelector<HTMLTextAreaElement>('#publication-description')!.value).toBe('旧草稿内容')
    button('确认当前岗位版本').click(); await flush()
    expect(button('保存草稿').disabled).toBe(false)
    expect(root.querySelector<HTMLTextAreaElement>('#publication-description')!.value).toBe('旧草稿内容')
    expect(root.textContent).toContain('有未保存修改')
  })
  it('checks salary locally and permits clearing it back to an incomplete draft', async () => {
    await mount(); await input('salary-min', '9000'); await input('salary-max', '8000'); await submit()
    expect(api.savePublicationDraft).not.toHaveBeenCalled()
    expect(root.querySelector('[role="alert"]')).not.toBeNull()
    await input('salary-min', ''); await input('salary-max', '')
    api.savePublicationDraft.mockResolvedValue(saved()); await submit()
    expect(api.savePublicationDraft.mock.calls[0]![1].content.salaryMin).toBeNull()
  })
  it('protects unsaved edits when switching accounts or navigating away', async () => {
    await mount(); await input('description', '未保存内容')
    vi.mocked(window.confirm).mockReturnValue(false)
    const select = root.querySelector<HTMLSelectElement>('#publication-account')!
    select.value = 'b'; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    expect(select.value).toBe('a')
    expect(root.querySelector<HTMLTextAreaElement>('#publication-description')!.value).toBe('未保存内容')
    await router.push('/jobs/job'); expect(router.currentRoute.value.path).toBe('/jobs/job/channel-publication')
  })
  it('reads all account pages and restores distinct account drafts', async () => {
    api.listPersonalConnections.mockResolvedValueOnce({ items: [account('a')], nextCursor: 'a' })
      .mockResolvedValueOnce({ items: [account('b')], nextCursor: null })
    api.getPublicationWorkspace.mockResolvedValue(workspace([saved({ connectionId: 'b', content: { ...defaults, description: '账号 B 草稿', recruitmentType: 'campus_graduate' } })]))
    await mount()
    expect(api.listPersonalConnections).toHaveBeenLastCalledWith('a')
    const select = root.querySelector<HTMLSelectElement>('#publication-account')!
    select.value = 'b'; select.dispatchEvent(new Event('change', { bubbles: true })); await flush()
    expect(root.querySelector<HTMLTextAreaElement>('#publication-description')!.value).toBe('账号 B 草稿')
    expect(root.querySelector<HTMLSelectElement>('#publication-recruitment-type')!.value).toBe('campus_graduate')
  })
  it.each(['disabled', 'running'])('does not save through an unavailable %s account', async (status) => {
    api.listPersonalConnections.mockResolvedValue({ items: [{ ...account('a'), status }], nextCursor: null })
    await mount(); await submit()
    expect(button('保存草稿').disabled).toBe(true); expect(api.savePublicationDraft).not.toHaveBeenCalled()
  })
  it('clears old enterprise content immediately and ignores late responses after an enterprise switch', async () => {
    await mount(); await input('description', '企业 A 私有内容')
    let resolve!: (value: ChannelPublicationWorkspace) => void
    api.getPublicationWorkspace.mockReturnValueOnce(new Promise(done => { resolve = done }))
      .mockReturnValueOnce(new Promise(() => {}))
    authSession.user!.workspaceId = 'other-company'; await flush()
    expect(root.querySelector('textarea')).toBeNull()
    expect(root.textContent).not.toContain('企业 A 私有内容')
    authSession.user!.workspaceId = 'third-company'; await flush()
    resolve(workspace()); await flush()
    expect(root.querySelector('textarea')).toBeNull()
  })
  it('shows empty accounts and service failures without offering a false submission', async () => {
    api.listPersonalConnections.mockResolvedValue({ items: [], nextCursor: null }); await mount()
    expect(root.textContent).toContain('添加渠道账号'); expect(root.querySelector('form')).toBeNull()
    api.getPublicationWorkspace.mockRejectedValue(new Error('发布服务不可用'))
    root.querySelector<HTMLButtonElement>('button[aria-label="重新读取发布草稿"]')!.click(); await flush()
    expect(root.querySelector('[role="alert"]')!.textContent).toContain('发布服务不可用')
  })
})
