// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import InterviewDetailPage from './InterviewDetailPage.vue'
import { completeInterview, correctInterviewConclusion, getInterview } from '../api'
import { apiClient } from '../../../shared/api'
import { loadWorkflowEvents } from '../../../shared/api/workflow-events'
import { loadInterviewSummary, requestInterviewSummary } from '../api/summary'
import { authSession } from '../../auth/session'

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>()
  return {
    ...actual,
    getInterview: vi.fn(),
    completeInterview: vi.fn(),
    correctInterviewConclusion: vi.fn(),
    updateInterviewSchedule: vi.fn(),
  }
})
vi.mock('../../../shared/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../shared/api')>()
  return { ...actual, apiClient: { getJson: vi.fn() } }
})
vi.mock('../../../shared/api/workflow-events', () => ({ loadWorkflowEvents: vi.fn().mockResolvedValue([]) }))
vi.mock('../api/question-sheets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/question-sheets')>()
  return {
    ...actual,
    loadQuestionSheets: vi.fn().mockResolvedValue({ applicationId: 'app-1', sheets: [], reviews: [], stages: [] }),
  }
})

vi.mock('../api/summary', () => ({ loadInterviewSummary: vi.fn(), requestInterviewSummary: vi.fn(), loadInterviewSummaryVersions: vi.fn().mockResolvedValue([]) }))
const mockedGetInterview = vi.mocked(getInterview)
const mockedGetJson = vi.mocked(apiClient.getJson)

let app: App | undefined
let root: HTMLDivElement | undefined
const baseInterview = {
  id: 'interview-1',
  code: 'INT-1',
  applicationId: 'app-1',
  round: 1,
  type: 'technical',
  title: '技术面试',
  timezone: 'Asia/Shanghai',
  participants: [{ userId: 'user-1', name: '面试官甲', role: 'interviewer', required: true }],
  feedbackStatus: 'pending',
  application: { id: 'app-1', code: 'APP-1', candidateId: 'candidate-1', jobId: 'job-1', status: 'interviewing' },
  feedback: [],
  createdAt: '2026-09-20T00:00:00Z',
  updatedAt: '2026-09-20T00:00:00Z',
}

async function flush() {
  for (let index = 0; index < 20; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

let testRouter: ReturnType<typeof createRouter>
async function mountPage(status: 'scheduled' | 'completed' | 'cancelled', overrides: Record<string, unknown> = {}, query = '') {
  mockedGetInterview.mockResolvedValue({ ...baseInterview, ...overrides, status } as never)
  mockedGetJson.mockImplementation(async (path) => {
    if (path === '/candidates') return { ok: true, requestId: 'test', data: [{ id: 'candidate-1', code: 'CAN-1', fullName: '跨部门候选人' }] } as never
    if (path === '/jobs') return { ok: true, requestId: 'test', data: [{ id: 'job-1', title: '跨部门越权验证岗位' }] } as never
    throw new Error(`unexpected path ${path}`)
  })
  root = document.createElement('div')
  document.body.appendChild(root)
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/interviews', component: { template: '<div />' } },
      { path: '/interviews/:id', component: { template: '<div />' } },
      { path: '/interviews/:id/live', component: { template: '<div>AI 面试室</div>' } },
    ],
  })
  testRouter = router
  await router.push('/interviews/interview-1' + query)
  await router.isReady()
  app = createApp(InterviewDetailPage)
  app.use(router)
  app.mount(root)
  await flush()
  return root
}

beforeEach(() => {
  authSession.user = { id: 'user-1', workspaceId: 'test-workspace' } as never
  authSession.workspaces = [{ id: 'test-workspace', role: 'admin' }] as never
  vi.mocked(loadInterviewSummary).mockResolvedValue(null)
})

afterEach(() => {
  app?.unmount()
  app = undefined
  root?.remove()
  authSession.user = null; authSession.workspaces = []
  vi.resetAllMocks()
})

describe('InterviewDetailPage', () => {
  it('shows candidate and job in the interview facts instead of a page heading', async () => {
    const page = await mountPage('scheduled')
    expect(page.querySelector('.page-header')).toBeNull()
    const facts = page.querySelector('.interview-summary .summary-facts')!
    const entries = [...facts.querySelectorAll('div')]
    expect(entries.find(entry => entry.querySelector('dt')?.textContent === '候选人')?.querySelector('dd')?.textContent).toBe('跨部门候选人')
    expect(entries.find(entry => entry.querySelector('dt')?.textContent === '应聘岗位')?.querySelector('dd')?.textContent).toBe('跨部门越权验证岗位')
    expect(page.querySelector('.interview-detail-toolbar')?.textContent).toContain('考察点评分')
    const back = page.querySelector<HTMLButtonElement>('.interview-detail-toolbar > button')!
    expect(back.textContent).toBe('返回面试中心')
    expect(page.querySelector('.interview-detail-toolbar > .inline-actions')?.textContent).not.toContain('返回面试中心')
    expect(page.querySelector('.summary-title')?.textContent).toContain('技术面试')
    back.click(); await flush()
    expect(testRouter.currentRoute.value.path).toBe('/interviews')
  })
  it('automatically loads the inline summary before feedback and audit without a popup or generation request', async () => {
    const page = await mountPage('scheduled')
    const summary = page.querySelector('[aria-label="面试总结表"]')!
    expect(summary.getAttribute('role')).toBe('region')
    expect(page.querySelector('[role="dialog"]')).toBeNull()
    expect(page.querySelector('.summary-overlay')).toBeNull()
    expect([...page.querySelectorAll('button')].some(button => button.textContent?.trim() === '面试总结表')).toBe(false)
    expect(loadInterviewSummary).toHaveBeenCalledWith('interview-1')
    expect(requestInterviewSummary).not.toHaveBeenCalled()
    expect(page.textContent).toContain('尚无已保存的面试录音')
    expect(summary.compareDocumentPosition(page.querySelector('.audit-details')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
  it('locates the inline summary from existing notification links without opening a modal', async () => {
    const scroll = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll })
    const page = await mountPage('completed', {}, '?openSummary=1')
    expect(scroll).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' })
    expect(page.querySelector('[role="dialog"]')).toBeNull()
  })

  it('未安排复试时提供安排入口并禁止直接进入面试室', async () => {
    const page = await mountPage('scheduled', { round: 2, stage: 'final' })
    expect(page.textContent).toContain('安排复试')
    expect(page.textContent).not.toContain('进入 AI 面试室')
    ;[...page.querySelectorAll('button')].find(button => button.textContent?.trim() === '安排复试')!.click()
    await flush()
    expect(testRouter.currentRoute.value.path).toBe('/interviews')
    expect(testRouter.currentRoute.value.query).toEqual({ applicationId: 'app-1', interviewId: 'interview-1', stage: 'final' })
  })

  it('初试确认后的跳转自动打开待安排复试流程', async () => {
    await mountPage('scheduled', { round: 2, stage: 'final' }, '?arrange=1')
    await flush()
    expect(testRouter.currentRoute.value.path).toBe('/interviews')
    expect(testRouter.currentRoute.value.query.interviewId).toBe('interview-1')
  })

  it('已确认时间和面试官的复试允许进入面试室', async () => {
    const page = await mountPage('scheduled', { round: 2, stage: 'final', scheduledStartAt: '2026-11-19T01:00:00Z' })
    expect(page.textContent).toContain('进入 AI 面试室')
    expect(page.textContent).not.toContain('安排复试')
    ;[...page.querySelectorAll('button')].find(button => button.textContent?.trim() === '进入 AI 面试室')!.click()
    await flush()
    expect(testRouter.currentRoute.value.path).toBe('/interviews/interview-1/live')
  })

  it('入口加载时防止重复点击，失败后保留详情并允许重试', async () => {
    const page = await mountPage('scheduled')
    let rejectEntry!: (cause: Error) => void
    const push = vi.spyOn(testRouter, 'push').mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectEntry = reject }))
    const button = [...page.querySelectorAll('button')].find(button => button.textContent?.trim() === '进入 AI 面试室')!
    button.click()
    button.click()
    await flush()
    expect(push).toHaveBeenCalledTimes(1)
    expect(button.disabled).toBe(true)
    expect(button.textContent).toContain('正在进入')
    rejectEntry(new Error('network unavailable'))
    await flush()
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('进入面试室失败')
    expect(page.querySelector('.interview-summary')).not.toBeNull()
    expect(button.disabled).toBe(false)
    button.click()
    await flush()
    expect(testRouter.currentRoute.value.path).toBe('/interviews/interview-1/live')
  })

  it('旧版本懒加载失败时提供完整页面重新打开入口', async () => {
    const page = await mountPage('completed')
    vi.spyOn(testRouter, 'push').mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module: /assets/LiveInterviewPage-old.js'))
    ;[...page.querySelectorAll('button')].find(button => button.textContent?.trim() === '查看面试记录')!.click()
    await flush()
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('页面版本已更新或资源加载失败')
    expect(page.querySelector('[role="alert"] a')?.getAttribute('href')).toBe('/interviews/interview-1/live')
    expect(testRouter.currentRoute.value.path).toBe('/interviews/interview-1')
  })

  it('导航被拦截时显示失败提示并恢复按钮', async () => {
    const page = await mountPage('scheduled')
    testRouter.beforeEach(() => false)
    const button = [...page.querySelectorAll('button')].find(button => button.textContent?.trim() === '进入 AI 面试室')!
    button.click()
    await flush()
    expect(page.querySelector('[role="alert"]')?.textContent).toContain('未能进入面试室')
    expect(button.disabled).toBe(false)
  })

  it('允许从详情修改已记录的结论并填写原因', async () => {
    vi.mocked(correctInterviewConclusion).mockResolvedValue({})
    const page = await mountPage('completed', { outcome: 'reject' })
    const action = [...page.querySelectorAll('button')].find((item) => item.textContent?.trim() === '修改面试结论')
    expect(action).toBeTruthy()
    expect(action?.classList.contains('btn-primary')).toBe(true)
    expect(action?.textContent?.trim()).toBe('修改面试结论')
    action!.click()
    await flush()
    const dialog = page.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('未通过')
    const select = dialog.querySelector('select') as HTMLSelectElement
    select.value = 'continue'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    const reason = dialog.querySelector('textarea') as HTMLTextAreaElement
    reason.value = '复核后发现选择有误'
    reason.dispatchEvent(new Event('input', { bubbles: true }))
    dialog.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(correctInterviewConclusion).toHaveBeenCalledWith('interview-1', 'continue', '复核后发现选择有误')
    expect(page.textContent).toContain('面试结论已更正')
  })

  it('已完成的面试只提供查看记录入口，不再显示进入 AI 面试室', async () => {
    const page = await mountPage('completed')

    expect(page.textContent).toContain('查看面试记录')
    expect(page.textContent).not.toContain('进入 AI 面试室')
  })

  it('已取消的面试不显示实时面试入口', async () => {
    const page = await mountPage('cancelled')

    expect(page.textContent).not.toContain('查看面试记录')
    expect(page.textContent).not.toContain('进入 AI 面试室')
  })

  it('renders a compact key-information summary instead of repeated detail cards', async () => {
    mockedGetInterview.mockResolvedValue({
      id: 'interview-1',
      code: 'INT-1',
      applicationId: 'app-1',
      round: 1,
      type: 'technical',
      title: '技术面试',
      status: 'scheduled',
      timezone: 'Asia/Shanghai',
      participants: [{ userId: 'user-1', name: '面试官甲', role: 'interviewer', required: true }],
      feedbackStatus: 'pending',
      application: { id: 'app-1', code: 'APP-1', candidateId: 'candidate-1', jobId: 'job-1', status: 'interviewing' },
      feedback: [],
      createdAt: '2026-09-20T00:00:00Z',
      updatedAt: '2026-09-20T00:00:00Z',
    })
    mockedGetJson.mockImplementation(async (path) => {
      if (path === '/candidates') return { ok: true, requestId: 'test', data: [{ id: 'candidate-1', code: 'CAN-1', fullName: '跨部门候选人' }] } as never
      if (path === '/jobs') return { ok: true, requestId: 'test', data: [{ id: 'job-1', title: '跨部门越权验证岗位' }] } as never
      throw new Error(`unexpected path ${path}`)
    })

    root = document.createElement('div')
    document.body.appendChild(root)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/interviews', component: { template: '<div />' } },
        { path: '/interviews/:id', component: { template: '<div />' } },
      ],
    })
    await router.push('/interviews/interview-1')
    await router.isReady()
    app = createApp(InterviewDetailPage)
    app.use(router)
    app.mount(root)
    await flush()

    expect(vi.mocked(loadWorkflowEvents)).toHaveBeenCalledWith(undefined, 500, 'candidate-1')
    expect(root.querySelector('.interview-summary')).not.toBeNull()
    expect(root.textContent).toContain('考察点评分')
    expect(root.textContent).toContain('完成面试')
    expect(root.textContent).not.toContain('填写综合反馈')
    expect(root.textContent).toContain('技术面试')
    expect(root.textContent).toContain('面试官甲')
    expect(root.textContent).not.toContain('基础信息')
    expect(root.textContent).not.toContain('面试操作')
  })

  it('keeps historical feedback visible without exposing the old feedback form', async () => {
    const page = await mountPage('completed', {
      feedback: [{
        id: 'feedback-1',
        interviewId: 'interview-1',
        interviewerId: 'user-1',
        status: 'locked',
        overallScore: 88,
        recommendation: 'yes',
        ratings: {},
        strengths: ['基础扎实'],
        concerns: ['沟通需继续观察'],
        notes: '历史反馈',
        submittedAt: '2026-09-20T01:00:00Z',
        lockedAt: '2026-09-20T01:05:00Z',
      }],
    })

    expect(page.textContent).toContain('历史反馈')
    expect(page.textContent).toContain('基础扎实')
    expect(page.textContent).not.toContain('填写综合反馈')
    expect(completeInterview).not.toHaveBeenCalled()
  })

  it('仅保留考察点评分入口，通过弹窗打开评分表', async () => {
    mockedGetInterview.mockResolvedValue({
      id: 'interview-1',
      code: 'INT-1',
      applicationId: 'app-1',
      round: 2,
      stage: 'final',
      type: 'onsite',
      title: '复试',
      status: 'scheduled',
      timezone: 'Asia/Shanghai',
      participants: [{ userId: 'user-1', name: '面试官甲', role: 'interviewer', required: true }],
      feedbackStatus: 'pending',
      application: { id: 'app-1', code: 'APP-1', candidateId: 'candidate-1', jobId: 'job-1', status: 'interviewing' },
      feedback: [],
      createdAt: '2026-09-20T00:00:00Z',
      updatedAt: '2026-09-20T00:00:00Z',
    })
    mockedGetJson.mockImplementation(async (path) => {
      if (path === '/candidates') return { ok: true, requestId: 'test', data: [{ id: 'candidate-1', code: 'CAN-1', fullName: '跨部门候选人' }] } as never
      if (path === '/jobs') return { ok: true, requestId: 'test', data: [{ id: 'job-1', title: '跨部门越权验证岗位' }] } as never
      throw new Error(`unexpected path ${path}`)
    })

    root = document.createElement('div')
    document.body.appendChild(root)
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/interviews', component: { template: '<div />' } },
        { path: '/interviews/:id', component: { template: '<div />' } },
      ],
    })
    await router.push('/interviews/interview-1')
    await router.isReady()
    app = createApp(InterviewDetailPage)
    app.use(router)
    app.mount(root)
    await flush()

    expect(root.querySelector('.sheet-panel')).toBeNull()
    expect(root.querySelector('.sheet-entry')).toBeNull()
    expect([...root.querySelectorAll('button')].some(button => button.textContent?.includes('面试问题表'))).toBe(false)
    const trigger = [...root.querySelectorAll('button')].find((button) => button.textContent?.includes('考察点评分'))
    expect(trigger).toBeTruthy()
    trigger?.click()
    await flush()

    expect(root.querySelector('.sheet-dialog')).not.toBeNull()
    expect(root.querySelector('.sheet-panel')).not.toBeNull()
  })
})
