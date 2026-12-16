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
