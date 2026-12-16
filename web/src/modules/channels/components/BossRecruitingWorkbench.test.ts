// @vitest-environment jsdom
import { createApp, h, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, expect, it, vi } from 'vitest'
import BossRecruitingWorkbench from './BossRecruitingWorkbench.vue'

const post = vi.hoisted(() => vi.fn())
vi.mock('../../../shared/api', async importOriginal => ({ ...await importOriginal<typeof import('../../../shared/api')>(), apiClient: { postJson: post } }))
let app: App | undefined, root: HTMLElement | undefined
afterEach(() => { app?.unmount(); root?.remove(); vi.restoreAllMocks(); post.mockReset() })

it('only imports a confirmed attachment and opens the existing import batch', async () => {
  const mid = '1844674407370955161'
  post.mockImplementation(async (_path, { action }) => ({ data: {
    mapped: { jobIds: ['job_enc'] },
    list: { items: [{ id: '42', name: '合成候选人', conversation: true }], hasMore: false },
    messages: { messages: [{ id: mid, text: '', incoming: true, attachment: true, request: false, time: null }] },
    'import-attachment': { batchId: 'batch-existing' },
  }[action as string] }))
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: { template: '<div />' } },
    { path: '/resume-import-batches/:id', name: 'resume-import-detail', component: { template: '<div />' } },
  ] })
  await router.push('/')
  root = document.createElement('div'); document.body.appendChild(root)
  app = createApp({ render: () => h(BossRecruitingWorkbench, { jobId: 'internal-job', externalWrites: false }) })
  app.use(router); app.mount(root)
  const button = (label: string) => [...root!.querySelectorAll('button')].find(node => node.textContent?.includes(label))
  await vi.waitFor(() => expect(button('查询')).toBeDefined())
  expect(post).toHaveBeenCalledTimes(1)
  root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(button('会话')).toBeDefined())
  button('会话')!.click()
  await vi.waitFor(() => expect(button('导入原始附件')).toBeDefined())
  expect(button('索要附件')).toBeUndefined()
  button('导入原始附件')!.click()
  expect(post).toHaveBeenCalledTimes(3)
  button('导入原始附件')!.click()
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(post).toHaveBeenLastCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({
    action: 'import-attachment', externalJobId: 'job_enc', subject: '42', messageId: mid, confirmed: true,
  }))
  await vi.waitFor(() => expect(root!.querySelector('a[href="/resume-import-batches/batch-existing"]')).not.toBeNull())
})

it('connects job detail, recommendation outreach and conversation actions', async () => {
  post.mockImplementation(async (_path, { action, source }) => ({ data: action === 'list' ? {
    items: source === 'recommendations'
      ? [{ id: 'geek_enc', name: '推荐候选人', hasOnlineResume: false, conversation: false }]
      : [{ id: '42', name: '沟通候选人', hasOnlineResume: true, conversation: true }],
    hasMore: false,
  } : {
    mapped: { jobIds: ['job_enc'] },
    jobs: { items: [{ id: 'job_enc', title: 'Agent 开发', status: '在线' }], hasMore: false },
    detail: { detail: { id: 'job_enc', title: 'Agent 开发', description: '负责 Agent 平台' } },
    messages: { messages: [], nextMessageId: null },
    greet: { done: true }, collect: { done: true }, location: { done: true }, exchange: { done: true },
  }[action as string] }))
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  root = document.createElement('div'); document.body.appendChild(root)
  app = createApp({ render: () => h(BossRecruitingWorkbench, { jobId: 'internal-job', externalWrites: true }) })
  app.use(router); app.mount(root)
  const button = (label: string) => [...root!.querySelectorAll('button')].find(node => node.textContent?.includes(label))
  const settle = () => vi.waitFor(() => expect(root!.querySelector('.boss-toolbar')).not.toBeNull())
  const idle = () => vi.waitFor(() => expect(root!.querySelector('section')!.getAttribute('aria-busy')).toBe('false'))
  await settle()
  await vi.waitFor(() => expect(button('读取 BOSS 职位')!.hasAttribute('disabled')).toBe(false))
  button('读取 BOSS 职位')!.click()
  await vi.waitFor(() => expect(button('详情')).toBeDefined())
  button('详情')!.click()
  await vi.waitFor(() => expect(root!.textContent).toContain('负责 Agent 平台'))
  const sourceSelect = [...root.querySelectorAll('select')].find(node => [...node.options].some(option => option.value === 'recommendations'))!
  sourceSelect.value = 'recommendations'; sourceSelect.dispatchEvent(new Event('change'))
  const greetInput = await vi.waitFor(() => {
    const input = root!.querySelector<HTMLInputElement>('input[placeholder="首次招呼内容"]')
    expect(input).not.toBeNull()
    return input!
  })
  greetInput.value = '您好，想进一步沟通'; greetInput.dispatchEvent(new Event('input'))
  root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(button('打招呼')).toBeDefined())
  button('打招呼')!.click()
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({
    action: 'greet', source: 'recommendations', subject: 'geek_enc', message: '您好，想进一步沟通', confirmed: true,
  })))
  await idle()
  button('收藏')!.click()
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({
    action: 'collect', source: 'recommendations', subject: 'geek_enc', confirmed: true,
  })))
  await idle()
  sourceSelect.value = 'applications'; sourceSelect.dispatchEvent(new Event('change'))
  root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(button('会话')).toBeDefined())
  await idle()
  button('会话')!.click()
  await vi.waitFor(() => expect(button('发送地点')).toBeDefined())
  await idle()
  button('发送地点')!.click()
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({ action: 'location', confirmed: true })))
  await idle()
  button('换手机号')!.click()
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({ action: 'exchange', exchangeType: 'phone', confirmed: true })))
})
it('sends advanced candidate filters and renders recent-message summaries', async () => {
  post.mockImplementation(async (_path, { action, source }) => ({ data: action === 'list' ? {
    items: source === 'candidates'
      ? [{ id: 'geek_filtered', name: '筛选候选人', hasOnlineResume: false, conversation: false }]
      : [{ id: '42', name: '沟通候选人', hasOnlineResume: true, conversation: true }],
    hasMore: false,
  } : action === 'summaries' ? {
    items: [{ id: '42', unread: 2, status: '新消息', lastMessage: '您好，方便沟通吗', time: '10-09 12:00' }],
  } : { mapped: { jobIds: ['job_enc'] } }[action as string] }))
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div />' } }] })
  await router.push('/')
  root = document.createElement('div'); document.body.appendChild(root)
  app = createApp({ render: () => h(BossRecruitingWorkbench, { jobId: 'internal-job', externalWrites: true }) })
  app.use(router); app.mount(root)
  const button = (label: string) => [...root!.querySelectorAll('button')].find(node => node.textContent?.includes(label))
  const sourceSelect = () => [...root!.querySelectorAll('select')].find(node => [...node.options].some(option => option.value === 'candidates'))!
  await vi.waitFor(() => expect(sourceSelect()).toBeDefined())
  sourceSelect().value = 'candidates'; sourceSelect().dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(root!.querySelector('input[aria-label="城市代码"]')).not.toBeNull())
  const fill = (label: string, value: string) => { const input = root!.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!; input.value = value; input.dispatchEvent(new Event('input')) }
  const keyword = root!.querySelector<HTMLInputElement>('input[aria-label="候选人关键词"]')!
  keyword.value = 'agent'; keyword.dispatchEvent(new Event('input'))
  for (const [label, value] of [['城市代码', '101020100'], ['经验编码', '-3,-3'], ['学历编码', '201,201'], ['年龄范围', '20,25'], ['学校层次', '1101'], ['活跃度', '2'], ['来源编码', '4'], ['薪资范围', '-1,3']] as const) fill(label, value)
  const select = root!.querySelector<HTMLInputElement>('input[type="checkbox"]')!; select.checked = true; select.dispatchEvent(new Event('change'))
  root!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({
    action: 'list', source: 'candidates', keyword: 'agent', city: '101020100', experience: '-3,-3', degree: '201,201', age: '20,25',
    schoolLevel: '1101', activeness: '2', candidateSource: '4', salary: '-1,3', select: true,
  })))
  await vi.waitFor(() => expect(root!.querySelector('input[aria-label="城市代码"]')).not.toBeNull())
  sourceSelect().value = 'applications'; sourceSelect().dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(button('最近消息摘要')).toBeDefined())
  root!.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await vi.waitFor(() => expect(button('最近消息摘要')).toBeDefined())
  await vi.waitFor(() => expect(button('最近消息摘要')!.hasAttribute('disabled')).toBe(false))
  button('最近消息摘要')!.click()
  await vi.waitFor(() => expect(post).toHaveBeenCalledWith('/jobs/internal-job/boss-workbench', expect.objectContaining({ action: 'summaries', limit: 50, labelId: 0 })))
  await vi.waitFor(() => expect(root!.textContent).toContain('您好，方便沟通吗'))
})
