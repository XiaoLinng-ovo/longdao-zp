import { CHANNEL_LOGIN_VIEWPORT, parseChannelLoginAction } from '@smartrecruit-pro/contracts'
import { createLoginProfile } from './login-profile.mjs'

const loginUrl = 'https://www.zhipin.com/web/user/'
export function allowedLoginResource(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443')
      && (url.hostname === 'img.bosszhipin.com'
        || ['zhipin.com', 'zpstatic.com'].some(host => url.hostname === host || url.hostname.endsWith('.' + host)))
  } catch { return false }
}
export function allowedLoginSocket(value) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'wss:') return false
    url.protocol = 'https:'
    return allowedLoginResource(url.href)
  } catch { return false }
}
export function loginPageState(value) {
  try {
    if (value === 'about:blank') return 'page_unavailable'
    const url = new URL(value)
    if (url.origin !== 'https://www.zhipin.com') return 'page_unavailable'
    if (url.pathname === '/web/user' || url.pathname.startsWith('/web/user/')) return 'waiting_login'
    if (url.pathname === '/web/chat' || url.pathname.startsWith('/web/chat/') || url.pathname.startsWith('/web/boss/')) return 'verification_pending'
    return 'page_unavailable'
  } catch { return 'page_unavailable' }
}

export async function createLoginBrowser({ chromium, channel = 'chrome', headless = true, storageState, setupTestContext,
  diagnosticNetwork = false } = {}) {
  if (!['chrome', 'msedge', 'chromium'].includes(channel)) throw new Error('CHANNEL_BROWSER_CHANNEL_INVALID')
  if (typeof headless !== 'boolean') throw new Error('CHANNEL_BROWSER_MODE_INVALID')
  if (typeof diagnosticNetwork !== 'boolean' || (diagnosticNetwork && (process.env.NODE_ENV === 'production' || storageState))) {
    throw new Error('CHANNEL_LOGIN_DIAGNOSTIC_INVALID')
  }
  const profile = await createLoginProfile()
  // Keep the private directory if launch fails and browser termination cannot be confirmed.
  const context = await chromium.launchPersistentContext(profile.directory, {
    ...(channel === 'chromium' ? {} : { channel }), headless, chromiumSandbox: true, timeout: 30_000,
    viewport: CHANNEL_LOGIN_VIEWPORT, deviceScaleFactor: 1, acceptDownloads: false,
    serviceWorkers: diagnosticNetwork ? 'allow' : 'block',
  })
  let closed = false, removed = false, closing
  context.on('close', () => { closed = true })
  const closeContext = async () => {
    if (!closing) closing = (async () => {
      await context.close()
      closed = true
      if (!removed) { await profile.removeAfterClose(); removed = true }
    })().catch(error => { closing = undefined; throw error })
    return closing
  }
  try {
    if (!diagnosticNetwork) {
      await context.route('**/*', route => allowedLoginResource(route.request().url()) ? route.continue() : route.abort())
      await context.routeWebSocket('**/*', socket => allowedLoginSocket(socket.url()) ? socket.connectToServer() : socket.close())
    }
    if (storageState) await context.setStorageState(storageState)
    if (setupTestContext) await setupTestContext(context)
    const page = context.pages()[0] ?? await context.newPage()
    context.on('page', other => { if (other !== page) void other.close().catch(() => undefined) })
    for (const other of context.pages()) { if (other !== page) await other.close() }
    let sawLoginPage = false, returnedToBlank = false
    const observeNavigation = () => {
      const current = page.url()
      if (loginPageState(current) === 'waiting_login') sawLoginPage = true
      returnedToBlank = current === 'about:blank' && sawLoginPage
    }
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) observeNavigation() })
    page.on('download', download => { void download.cancel().catch(() => undefined) })
    page.setDefaultTimeout(5_000)
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    observeNavigation()
    const state = () => closed || page.isClosed() ? 'closed' : loginPageState(page.url())
    const noFrame = current => ({ state: current, frame: null,
      ...(current === 'page_unavailable' && returnedToBlank ? { pageIssue: 'returned_to_blank' } : {}) })
    const captureState = async () => {
      if (state() !== 'verification_pending') throw new Error('CHANNEL_LOGIN_CAPTURE_NOT_AVAILABLE')
      const saved = JSON.stringify(await context.storageState({ indexedDB: true }))
      if (state() !== 'verification_pending') throw new Error('CHANNEL_LOGIN_CAPTURE_PAGE_CHANGED')
      if (Buffer.byteLength(saved) > 8 * 1024 * 1024) throw new Error('CHANNEL_LOGIN_STATE_TOO_LARGE')
      return saved
    }
    return {
      status() { return state() },
      isClosed() { return closed || page.isClosed() },
      capture: captureState,
      async view() {
        const current = state()
        if (current !== 'waiting_login') return noFrame(current)
        let image
        try { image = await page.screenshot({ type: 'jpeg', quality: 65, timeout: 5_000 }) }
        catch (error) {
          if (state() !== 'waiting_login') return noFrame(state())
          throw error
        }
        if (state() !== 'waiting_login') return noFrame(state())
        if (image.length > 1024 * 1024) throw new Error('CHANNEL_LOGIN_FRAME_TOO_LARGE')
        return { state: 'waiting_login', frame: { image: 'data:image/jpeg;base64,' + image.toString('base64'), ...CHANNEL_LOGIN_VIEWPORT } }
      },
      async act(input) {
        const action = parseChannelLoginAction(input)
        if (state() === 'page_unavailable' && action.kind === 'refresh') {
          await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 })
          return
        }
        if (state() !== 'waiting_login') throw new Error('CHANNEL_LOGIN_PAGE_LEFT')
        // All controls are direct user gestures on the login page, not scripts or URLs.
        if (action.kind === 'click') await page.mouse.click(action.x, action.y)
        else if (action.kind === 'drag') {
          await page.mouse.move(action.points[0].x, action.points[0].y); await page.mouse.down()
          try { for (const point of action.points.slice(1)) { if (state() !== 'waiting_login') break; await page.mouse.move(point.x, point.y) } }
          finally { await page.mouse.up() }
        } else if (action.kind === 'text') {
          const inputFocused = await page.evaluate(() => {
            const element = document.activeElement
            return element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element?.tagName === 'IFRAME'
          })
          if (!inputFocused) throw new Error('CHANNEL_LOGIN_INPUT_NOT_FOCUSED')
          await page.keyboard.insertText(action.text)
        } else if (action.kind === 'key') await page.keyboard.press(action.key)
        else if (action.kind === 'refresh') await page.reload({ waitUntil: 'domcontentloaded', timeout: 15_000 })
      },
      async close(capture = false) {
        let saved
        try { if (capture && state() === 'verification_pending') saved = await captureState() }
        finally { await closeContext() }
        if (saved && Buffer.byteLength(saved) > 8 * 1024 * 1024) throw new Error('CHANNEL_LOGIN_STATE_TOO_LARGE')
        return saved ?? null
      },
    }
  } catch (error) { await closeContext(); throw error }
}
