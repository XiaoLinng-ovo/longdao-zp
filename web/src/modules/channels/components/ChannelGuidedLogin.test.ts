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
  const action = vi.fn(), verify = vi.fn()
  const props = reactive({ view: { state: 'waiting_login', guidedLoginProtocol: 1 } as ChannelLoginView, busy: false, verifying: false, pending: '' })
  // A reactive wrapper allows server feedback to drive each separate step.
  const { h } = await import('vue')
  app = createApp({ render: () => h(ChannelGuidedLogin, { ...props, onAction: action, onVerify: verify }) }); app.mount(root)
  return { action, verify, props }
}
function button(text: string) { return [...root.querySelectorAll('button')].find(n => n.textContent?.includes(text))! }
it('starts with two choices, and QR requires explicit user confirmation', async () => {
  const f = await setup()
  expect(root.querySelector('input')).toBeNull()
  button('二维码登录').click(); await nextTick()
  expect(f.action).toHaveBeenLastCalledWith({ kind: 'login_mode', mode: 'qr' })
  expect(f.verify).not.toHaveBeenCalled()
  button('已扫码').click(); expect(f.verify).toHaveBeenCalledOnce()
})
it('asks for the code only after sending returns, and clears code on submit', async () => {
  const f = await setup()
  button('手机号登录').click(); await nextTick()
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
