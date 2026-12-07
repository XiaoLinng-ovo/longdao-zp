// @vitest-environment jsdom
import { createApp, nextTick } from 'vue'
import { describe, it, expect } from 'vitest'
import RoleReviewProgress from './RoleReviewProgress.vue'

describe('role review progress', () => {
  it('distinguishes final text processing from a reset role counter', () => {
    const container = document.createElement('div')
    const app = createApp(RoleReviewProgress, { progress: { phase: 'text_processing', status: 'pending', total: 600, completed: 598, pending: 2, failed: 0, uncertain: 0, retrying: 0 }, retrying: false })
    app.mount(container)
    expect(container.textContent).toContain('最终文本整理')
    expect(container.textContent).not.toContain('已处理')
    app.unmount()
  })
  it('labels final role inference and its bounded follow-up separately', () => {
    const container = document.createElement('div')
    const app = createApp(RoleReviewProgress, { progress: { phase: 'final', refining: 2, status: 'pending', total: 750, completed: 750, pending: 0, failed: 0, uncertain: 3, retrying: 0 }, retrying: false })
    app.mount(container)
    expect(container.textContent).toContain('最终角色识别')
    expect(container.textContent).toContain('已处理 750/750 段')
    expect(container.textContent).toContain('尾部补判 2 段')
    app.unmount()
  })
  it('distinguishes provider failures from completed semantic uncertainty and supports retry', async () => {
    const container = document.createElement('div'); document.body.append(container)
    let retries = 0
    const app = createApp(RoleReviewProgress, { progress: { status: 'failed', total: 120, completed: 80, pending: 30, failed: 10, uncertain: 6, retrying: 8 }, retrying: false, onRetry: () => { retries++ } })
    app.mount(container); await nextTick()
    expect(container.textContent).toContain('已处理 80/120 段')
    expect(container.textContent).toContain('角色不确定 6 段')
    expect(container.textContent).toContain('失败 10 段')
    container.querySelector('button')!.click()
    expect(retries).toBe(1)
    app.unmount(); container.remove()
  })
  it('does not show a retry command for semantic uncertainty alone', () => {
    const container = document.createElement('div')
    const app = createApp(RoleReviewProgress, { progress: { status: 'completed', total: 8, completed: 8, pending: 0, failed: 0, uncertain: 3, retrying: 0 }, retrying: false })
    app.mount(container)
    expect(container.querySelector('button')).toBeNull()
    expect(container.textContent).toContain('角色不确定 3 段')
    app.unmount()
  })
})
