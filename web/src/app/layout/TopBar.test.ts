// @vitest-environment jsdom
import { createApp, type App } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TopBar from './TopBar.vue'

const session = vi.hoisted(() => ({
  user: { workspaceId: 'company-a', isSystemAdmin: false },
  workspaces: [{ id: 'company-a', role: 'member', membershipActive: true }],
}))
vi.mock('../../modules/auth/session', () => ({ authSession: session }))
let app: App | undefined
let root: HTMLDivElement | undefined
beforeEach(() => {
  session.user.isSystemAdmin = false
  session.workspaces[0] = { id: 'company-a', role: 'member', membershipActive: true }
})
afterEach(() => { app?.unmount(); root?.remove() })
it('顶部只保留页面标题，不重复展示用户信息入口', () => {
  session.user.isSystemAdmin = true
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(TopBar, { title: '招聘工作台', crumb: '首页 / 招聘工作台' })
  app.component('router-link', { props: ['to'], template: '<a :href="to"><slot /></a>' })
  app.mount(root)
  expect(root.querySelector('h1')?.textContent).toBe('招聘工作台')
  expect(root.querySelector('.crumb')?.textContent).toBe('首页 / 招聘工作台')
  expect(root.querySelector('.account-trigger')).toBeNull()
  expect(root.querySelector('.workspace-switcher')).toBeNull()
  expect(root.querySelector('.topbar-action-link')).toBeNull()
})

it('在招聘工作台页头右侧显示算力充值链接', () => {
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(TopBar, { title: '招聘工作台', crumb: '首页 / 招聘工作台', showComputeRecharge: true })
  app.mount(root)

  const link = root.querySelector('.topbar-user a')
  expect(link?.textContent).toBe('算力充值 →')
  expect(link?.getAttribute('href')).toBe('https://ai.longdaoec.com')
  expect(link?.getAttribute('target')).toBe('_blank')
  expect(link?.getAttribute('rel')?.split(/\s+/)).toContain('noopener')
  expect(root.textContent).not.toContain('去配置')
})

it.each(['owner', 'admin', 'system-admin'])('为 %s 在充值右侧提供当前标签页内的 AI 配置入口', async role => {
  session.user.isSystemAdmin = role === 'system-admin'
  session.workspaces[0]!.role = role === 'system-admin' ? 'member' : role
  const page = { render: () => null }
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', name: 'dashboard', component: page },
    { path: '/enterprise/ai', name: 'enterprise-ai', component: page },
  ] })
  root = document.createElement('div')
  document.body.appendChild(root)
  app = createApp(TopBar, { title: '招聘工作台', crumb: '首页 / 招聘工作台', showComputeRecharge: true })
  app.use(router)
  await router.isReady()
  app.mount(root)

  const links = root.querySelectorAll<HTMLAnchorElement>('.topbar-user a')
  expect(Array.from(links, link => link.textContent)).toEqual(['算力充值 →', '去配置'])
  expect(links[1]!.getAttribute('href')).toBe('/enterprise/ai')
  expect(links[1]!.getAttribute('target')).toBeNull()
  links[1]!.click()
  await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('enterprise-ai'))
})
