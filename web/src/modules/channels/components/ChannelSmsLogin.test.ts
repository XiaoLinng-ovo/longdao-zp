// @vitest-environment jsdom
import { createApp, nextTick, type App } from 'vue'
import { afterEach, expect, it, vi } from 'vitest'
import ChannelSmsLogin from './ChannelSmsLogin.vue'
let app: App | undefined
let root: HTMLDivElement
afterEach(() => { app?.unmount(); root?.remove(); vi.useRealTimers() })
async function setup() {
  vi.useFakeTimers()
  root = document.createElement('div'); document.body.append(root)
  const action = vi.fn()
  app = createApp(ChannelSmsLogin, { disabled: false, onAction: action }); app.mount(root)
  const phone = root.querySelector<HTMLInputElement>('[aria-label="BOSS 手机号"]')!
  phone.value = '13800000000'; phone.dispatchEvent(new Event('input'))
  await nextTick()
  return action
}
it('requires explicit consent and sends exactly once without screenshot clicks', async () => {
  const action = await setup()
  const send = root.querySelector<HTMLButtonElement>('button')!
  expect(send.disabled).toBe(true)
  root.querySelector<HTMLInputElement>('[type="checkbox"]')!.click(); await nextTick()
  send.click(); await nextTick()
  expect(action).toHaveBeenCalledWith({ kind: 'sms_request', phone: '13800000000', acceptPolicy: true })
  send.click(); await nextTick()
  expect(action).toHaveBeenCalledTimes(1)
  expect(send.textContent).toContain('60 秒后重发')
  await vi.advanceTimersByTimeAsync(60000); await nextTick()
  expect(send.disabled).toBe(false)
})
it('accepts a user entered code and clears it after login submission', async () => {
  const action = await setup()
  root.querySelector<HTMLInputElement>('[type="checkbox"]')!.click(); await nextTick()
  root.querySelector<HTMLButtonElement>('button')!.click(); await nextTick()
  const code = root.querySelector<HTMLInputElement>('[aria-label="BOSS 短信验证码"]')!
  code.value = '123456'; code.dispatchEvent(new Event('input')); await nextTick()
  root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })); await nextTick()
  expect(action).toHaveBeenLastCalledWith({ kind: 'sms_login', code: '123456' })
  expect(code.value).toBe('')
})
