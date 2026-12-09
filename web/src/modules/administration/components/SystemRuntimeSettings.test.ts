// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import SystemRuntimeSettings from './SystemRuntimeSettings.vue'
import { updateAdminSettings } from '../api'

vi.mock('../api', () => ({ updateAdminSettings: vi.fn() }))
const update = vi.mocked(updateAdminSettings)
const settings = {
  'runtime.channel_connection_management': false,
  'runtime.ocr_service_url': 'http://ocr:8090',
  'runtime.worker.concurrency': 3,
  'runtime.worker.poll_postgres': true,
  'runtime.worker.lease_duration_ms': 360000,
  'runtime.turnstile_enabled': false,
  'runtime.turnstile_site_key': '',
  recruitment_reports_enabled: true,
}
let app: App | undefined
let root: HTMLDivElement
const flush = async () => { for (let i = 0; i < 8; i++) { await Promise.resolve(); await nextTick() } }
async function mount(values = settings) {
  root = document.createElement('div'); document.body.append(root)
  app = createApp(SystemRuntimeSettings, { settings: { ...values } }); app.mount(root)
  await flush()
}
function input(key: string) { return root.querySelector<HTMLInputElement>(`[id="runtime-${key}"]`)! }
async function fill(key: string, value: string) {
  input(key).value = value; input(key).dispatchEvent(new Event('input', { bubbles: true })); await flush()
}
async function submit() { root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await flush() }
afterEach(() => { app?.unmount(); root?.remove(); vi.resetAllMocks() })

describe('SystemRuntimeSettings', () => {
  it('renders Chinese groups with switches, numbers and URL controls without raw keys', async () => {
    await mount()
    expect(root.textContent).toContain('招聘渠道')
    expect(root.textContent).toContain('任务执行器')
    expect(root.textContent).not.toContain('runtime.')
    expect(input('runtime.channel_connection_management').type).toBe('checkbox')
    expect(input('runtime.worker.concurrency').type).toBe('number')
    expect(input('runtime.ocr_service_url').type).toBe('url')
    expect(root.querySelector('button')!.disabled).toBe(true)
  })
  it('saves only changed values with their real JSON types and shows success', async () => {
    await mount()
    input('runtime.channel_connection_management').click()
    await fill('runtime.worker.concurrency', '5')
    update.mockResolvedValue({ ...settings, 'runtime.channel_connection_management': true, 'runtime.worker.concurrency': 5 })
    await submit()
    expect(update).toHaveBeenCalledExactlyOnceWith({ 'runtime.channel_connection_management': true, 'runtime.worker.concurrency': 5 })
    expect(root.textContent).toContain('系统设置已保存')
    expect(root.textContent).toContain('需重启对应服务')
    expect(root.querySelector('button')!.disabled).toBe(true)
  })
  for (const value of ['', '0', '21', '1.5']) {
    it(`blocks invalid numeric input: ${value || 'empty'}`, async () => {
      await mount(); await fill('runtime.worker.concurrency', value); await submit()
      expect(update).not.toHaveBeenCalled()
      expect(input('runtime.worker.concurrency').getAttribute('aria-invalid')).toBe('true')
      expect(root.textContent).toContain('1 到 20')
    })
  }
  it('blocks invalid URLs and accepts an internal HTTP service address', async () => {
    await mount(); await fill('runtime.ocr_service_url', 'ftp://ocr'); await submit()
    expect(update).not.toHaveBeenCalled()
    expect(root.textContent).toContain('有效的 HTTP 或 HTTPS')
    await fill('runtime.ocr_service_url', 'http://ocr:8091')
    update.mockResolvedValue({ ...settings, 'runtime.ocr_service_url': 'http://ocr:8091' })
    await submit()
    expect(update).toHaveBeenCalledWith({ 'runtime.ocr_service_url': 'http://ocr:8091' })
  })
  it('checks lease duration and site key dependencies before submitting', async () => {
    await mount(); await fill('runtime.worker.lease_duration_ms', '1000'); await submit()
    expect(update).not.toHaveBeenCalled()
    expect(root.textContent).toContain('不能少于 330000')
    await fill('runtime.worker.lease_duration_ms', '360000')
    input('runtime.turnstile_enabled').click(); await submit()
    expect(update).not.toHaveBeenCalled()
    expect(root.textContent).toContain('必须填写站点公钥')
  })
  it('preserves edits and supports retry after server failure', async () => {
    await mount(); await fill('runtime.worker.concurrency', '5')
    update.mockRejectedValueOnce(new Error('审计写入失败'))
    await submit()
    expect(root.textContent).toContain('审计写入失败')
    expect(root.textContent).not.toContain('系统设置已保存')
    expect(input('runtime.worker.concurrency').value).toBe('5')
    update.mockResolvedValue({ ...settings, 'runtime.worker.concurrency': 5 })
    await submit(); expect(update).toHaveBeenCalledTimes(2)
  })
  it('does not create missing defaults or edit unknown configuration', async () => {
    await mount({ recruitment_reports_enabled: true, 'future.key': 'value' } as never)
    expect(root.textContent).toContain('当前没有可编辑的系统设置项')
    expect(root.textContent).toContain('暂不支持在此编辑')
    expect(root.querySelectorAll('input')).toHaveLength(0)
    await submit(); expect(update).not.toHaveBeenCalled()
  })
})
