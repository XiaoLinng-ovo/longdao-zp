// @vitest-environment jsdom
import { createApp, nextTick, reactive, type App } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import type { ChannelLoginView } from '@smartrecruit-pro/contracts'
import ChannelGuidedLogin from './ChannelGuidedLogin.vue'
let app: App | undefined, root: HTMLDivElement
afterEach(() => { app?.unmount(); root?.remove(); vi.useRealTimers() })
async function setup() {
  vi.useFakeTimers()
  root = document.createElement('div'); document.body.append(root)
  const action = vi.fn(), verify = vi.fn(), select = vi.fn()
  const props = reactive({ view: { state: 'waiting_login', guidedLoginProtocol: 1, frame: { image: 'data:image/jpeg;base64,/9j/', width: 1280, height: 800 } } as ChannelLoginView, mode: null as 'qr' | 'sms' | null, modePending: false, busy: false, verifying: false, pending: '' })
  // A reactive wrapper allows server feedback to drive each separate step.
  const { h } = await import('vue')
  app = createApp({ render: () => h(ChannelGuidedLogin, { ...props, onAction: action, onSelect: select, onVerify: verify }) }); app.mount(root)
  return { action, verify, props, select }
}
function button(text: string) { return [...root.querySelectorAll('button')].find(n => n.textContent?.includes(text))! }
it('starts with two choices, and QR requires explicit user confirmation', async () => {
  const f = await setup()
  expect(root.querySelector('input')).toBeNull()
  button('二维码登录').click(); await nextTick()
  expect(f.select).toHaveBeenLastCalledWith('qr')
  f.props.mode = 'qr'; await nextTick()
  expect(button('已扫码')).toBeUndefined()
  f.props.view.loginFeedback = { state: 'ready', stage: 'qr_ready', reason: '二维码已就绪' }; await nextTick()
  expect(f.verify).not.toHaveBeenCalled()
  button('已扫码').click(); expect(f.verify).toHaveBeenCalledOnce()
})
it('distinguishes an unconfirmed platform result from a QR prompt and from a local save failure', async () => {
  const f = await setup()
  f.props.mode = 'qr'
  f.props.view.loginFeedback = { state: 'needs_attention', reason: '未找到可确认的扫码切换控件' }
  await nextTick()
  expect(root.textContent).toContain('平台登录尚未核验成功')
  expect(root.textContent).toContain('本系统尚未确认登录结果')
  expect(root.textContent).not.toContain('重新选择二维码登录')
  expect(button('已扫码')).toBeUndefined()
  expect(button('继续核验登录')).toBeDefined()
  expect(f.verify).not.toHaveBeenCalled()
  f.props.view.loginFeedback = { state: 'ready', stage: 'authenticated', reason: '平台登录已识别' }
  await nextTick()
  expect(root.textContent).toContain('平台登录已识别，尚未保存')
  expect(root.textContent).not.toContain('已核验并保存')
  f.props.view.state = 'save_failed'; f.props.view.frame = null
  await nextTick()
  expect(root.textContent).toContain('本地保存失败')
  expect(root.textContent).not.toContain('已核验并保存')
  expect(f.verify).not.toHaveBeenCalled()
})
it('asks for the code only after sending returns, and clears code on submit', async () => {
  const f = await setup()
  button('手机号登录').click(); await nextTick()
  f.props.mode = 'sms'; f.props.view.loginFeedback = { state: 'ready', stage: 'sms_ready', reason: '表单已就绪' }; await nextTick()
  const phone = root.querySelector<HTMLInputElement>('[aria-label="BOSS 手机号"]')!
  phone.value = '13800000000'; phone.dispatchEvent(new Event('input'))
  root.querySelector<HTMLInputElement>('[type="checkbox"]')!.click(); await nextTick()
  button('发送验证码').click(); await nextTick()
  expect(f.action).toHaveBeenLastCalledWith({ kind: 'sms_request', phone: '13800000000', acceptPolicy: true })
  expect(root.querySelector('[aria-label="BOSS 短信验证码"]')).toBeNull()
  f.props.busy = true; f.props.pending = 'sms_request'; await nextTick()
  expect(root.querySelector('.login-spinner')).not.toBeNull()
  expect(root.textContent).toContain('请求验证码，请稍候')
  f.props.view.smsFeedback = { state: 'awaiting_code', reason: '等待短信' }; f.props.busy = false; await nextTick()
  const code = root.querySelector<HTMLInputElement>('[aria-label="BOSS 短信验证码"]')!
  code.value = '123456'; code.dispatchEvent(new Event('input')); await nextTick()
  root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await nextTick()
  expect(f.action).toHaveBeenLastCalledWith({ kind: 'sms_login', code: '123456' })
  expect(code.value).toBe('')
  f.props.verifying = true; await nextTick()
  expect(root.textContent).toContain('正在核验 BOSS 登录并保存状态')
  expect(root.querySelector('form')).toBeNull()
  expect(button('二维码登录').disabled).toBe(true)
})

it('shows one explicit owner scan action, then a separate confirmation, never a simulated QR', async () => {
  const f = await setup()
  f.props.mode = 'qr'
  f.props.view = { state: 'verification_pending', cliLogin: true, loginSession: 'scan_required', sequence: 2, expiresAt: '2026-12-03T12:00:00Z', frame: null } as ChannelLoginView
  await nextTick()
  expect(button('打开扫码登录')).toBeDefined()
  expect(button('我已扫码')).toBeUndefined()
  expect(root.querySelector('img')).toBeNull()
  button('打开扫码登录').click(); expect(f.action).toHaveBeenLastCalledWith({ kind: 'refresh' })
  f.props.view = { ...f.props.view, loginSession: 'scanning' }; await nextTick()
  expect(button('我已扫码，确认并保存')).toBeDefined()
  button('我已扫码，确认并保存').click(); expect(f.verify).toHaveBeenCalledOnce()
  expect(root.textContent).toContain('当前用户的连接')
})
