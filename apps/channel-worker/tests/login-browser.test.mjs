import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname } from 'node:path'
import { parseChannelLoginAction } from '@smartrecruit-pro/contracts'
import { allowedLoginResource, allowedLoginSocket, createLoginBrowser, loginPageState } from '../src/login-browser.mjs'

async function removeFailedTestProfile(path) {
  assert.equal(dirname(path), await realpath(tmpdir()))
  assert.ok(basename(path).startsWith('smartrecruit-login-session-'))
  await rm(path, { recursive: true, force: true })
}

test('login egress rejects private, unrelated, credential-bearing and lookalike origins', () => {
  for (const url of ['http://127.0.0.1', 'http://www.zhipin.com', 'https://zhipin.com.evil.invalid/',
    'https://user:pass@www.zhipin.com/', 'https://www.zhipin.com:444/', 'file:///C:/secret', 'javascript:alert(1)',
    'https://img.bosszhipin.com.evil.invalid/', 'https://evil.bosszhipin.com/', 'https://sub.img.bosszhipin.com/',
    'http://img.bosszhipin.com/', 'https://img.bosszhipin.com:444/']) assert.equal(allowedLoginResource(url), false, url)
  assert.equal(allowedLoginResource('https://www.zhipin.com/web/user/'), true)
  assert.equal(allowedLoginResource('https://static.zpstatic.com/image.png'), true)
  assert.equal(allowedLoginResource('https://img.bosszhipin.com/static/zhipin/geek/sdk/browser-check-v2.js'), true)
})
test('only login pages receive input; employer navigation is pending verification, never ready', () => {
  assert.equal(loginPageState('https://www.zhipin.com/web/user/?intent=1'), 'waiting_login')
  assert.equal(loginPageState('https://www.zhipin.com/web/chat/index'), 'verification_pending')
  assert.equal(loginPageState('about:blank'), 'page_unavailable')
  for (const url of ['https://www.zhipin.com/web/geek/', 'https://www.zhipin.com/web/common/', 'https://evil.invalid/web/user/', 'https://www.zhipin.com.evil.invalid/web/user/']) assert.equal(loginPageState(url), 'page_unavailable')
})
test('secure platform sockets are allowed without opening local or unrelated endpoints', () => {
  assert.equal(allowedLoginSocket('wss://www.zhipin.com/chat'), true)
  for (const url of ['ws://www.zhipin.com/chat', 'wss://127.0.0.1/', 'wss://www.zhipin.com.evil.invalid/',
    'wss://www.zhipin.com:444/', 'wss://user:pass@www.zhipin.com/', 'https://www.zhipin.com/']) {
    assert.equal(allowedLoginSocket(url), false, url)
  }
})
test('shared gesture parser bounds coordinates, path lengths, input and allowed keys', () => {
  for (const action of [{ kind: 'click', x: -1, y: 0 }, { kind: 'click', x: 1280, y: 0 }, { kind: 'click', x: 0, y: Infinity },
    { kind: 'click', x: 0, y: 0, url: 'https://evil.invalid' }, { kind: 'drag', points: [] },
    { kind: 'drag', points: Array(81).fill({ x: 1, y: 1 }) }, { kind: 'text', text: 'a'.repeat(257) },
    { kind: 'text', text: 'one\ntwo' }, { kind: 'key', key: 'Control+L' }, { kind: 'evaluate', code: 'document.cookie' }]) {
    assert.throws(() => parseChannelLoginAction(action), /CHANNEL_LOGIN_ACTION_INVALID/)
  }
  assert.deepEqual(parseChannelLoginAction({ kind: 'click', x: 1279, y: 799 }), { kind: 'click', x: 1279, y: 799 })
  assert.deepEqual(parseChannelLoginAction({ kind: 'refresh' }), { kind: 'refresh' })
})

test('login browser validates diagnostics mode and defaults production driver to headless sandboxing', async () => {
  let options
  const profiles = []
  const marker = new Error('test launch stopped')
  const chromium = { async launchPersistentContext(path, input) { profiles.push(path); options = input; throw marker } }
  await assert.rejects(createLoginBrowser({ chromium, headless: 'false' }), /CHANNEL_BROWSER_MODE_INVALID/)
  assert.equal(options, undefined)
  await assert.rejects(createLoginBrowser({ chromium, diagnosticNetwork: 'true' }), /DIAGNOSTIC_INVALID/)
  await assert.rejects(createLoginBrowser({ chromium, diagnosticNetwork: true, storageState: {} }), /DIAGNOSTIC_INVALID/)
  try {
    await assert.rejects(createLoginBrowser({ chromium }), error => error === marker)
    assert.equal(options.headless, true)
    assert.equal(options.chromiumSandbox, true)
    assert.equal(options.serviceWorkers, 'block')
    await assert.rejects(createLoginBrowser({ chromium, headless: false }), error => error === marker)
    assert.equal(options.headless, false)
    assert.notEqual(profiles[0], profiles[1])
    for (const profile of profiles) assert.equal(existsSync(profile), true)
  } finally { for (const profile of profiles) await removeFailedTestProfile(profile) }
})

test('navigation racing a screenshot reports pending verification without closing the browser', async () => {
  let url = 'https://www.zhipin.com/web/user/', closed = false
  const page = {
    on() {}, setDefaultTimeout() {}, async goto() {}, isClosed: () => false, url: () => url,
    async screenshot() { url = 'https://www.zhipin.com/web/chat/index'; throw new Error('Navigation interrupted screenshot') },
  }
  const context = { async route() {}, async routeWebSocket() {}, pages: () => [page], on() {}, async close() { closed = true } }
  const driver = await createLoginBrowser({ chromium: { async launchPersistentContext() { return context } } })
  try {
    assert.deepEqual(await driver.view(), { state: 'verification_pending', frame: null })
    assert.equal(closed, false)
  } finally { await driver.close() }
})

test('private profile is retained on unconfirmed close and removed only after a successful retry', async () => {
  let profile, failClose = true, routeSocket
  const context = {
    pages: () => [], on() {}, async route() {}, async routeWebSocket(_pattern, handler) { routeSocket = handler },
    async newPage() { return { on() {}, setDefaultTimeout() {}, async goto() {}, isClosed: () => false, url: () => 'about:blank' } },
    async close() { if (failClose) throw new Error('Close unconfirmed') },
  }
  const driver = await createLoginBrowser({ chromium: { async launchPersistentContext(path) { profile = path; return context } } })
  try {
    const calls = []
    routeSocket({ url: () => 'wss://www.zhipin.com/chat', connectToServer: () => calls.push('connect') })
    routeSocket({ url: () => 'ws://127.0.0.1/', close: () => calls.push('block') })
    assert.deepEqual(calls, ['connect', 'block'])
    await assert.rejects(driver.close(), /Close unconfirmed/)
    assert.equal(existsSync(profile), true)
    failClose = false
    await driver.close()
    assert.equal(existsSync(profile), false)
    await driver.close()
  } finally { failClose = false; await driver.close() }
})

test('a setup failure closes the owning context before deleting its profile', async () => {
  let profile, closes = 0
  const context = { on() {}, async route() { throw new Error('Setup failed') }, async close() {
    assert.equal(existsSync(profile), true)
    closes++
  } }
  await assert.rejects(createLoginBrowser({ chromium: { async launchPersistentContext(path) {
    profile = path; return context
  } } }), /Setup failed/)
  assert.equal(closes, 1)
  assert.equal(existsSync(profile), false)
})

test('platform-default network is diagnostic only and never accepts restored credentials or production', async () => {
  const original = process.env.NODE_ENV
  let launched = false
  try {
    process.env.NODE_ENV = 'production'
    await assert.rejects(createLoginBrowser({ diagnosticNetwork: true,
      chromium: { async launchPersistentContext() { launched = true } } }), /DIAGNOSTIC_INVALID/)
    assert.equal(launched, false)
  } finally {
    if (original === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = original
  }
})

test('real Chrome synthetic login screenshots, isolation, capture and restore use no platform network',
  { skip: process.env.CHANNEL_LOGIN_BROWSER_SMOKE !== '1' }, async () => {
    const { chromium } = await import('playwright')
    const profiles = [], contexts = []
    const trackedChromium = { async launchPersistentContext(path, options) {
      profiles.push(path)
      const context = await chromium.launchPersistentContext(path, options)
      contexts.push(context)
      return context
    } }
    const setup = marker => async context => {
      await context.route('**/*', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Synthetic login</title>
       <script>if(!localStorage.getItem('owner'))localStorage.setItem('owner','${marker}')</script>
       <input style="position:absolute;left:10px;top:10px;width:200px;height:30px">
       <button style="position:absolute;left:10px;top:100px;width:200px;height:30px" onclick="location.href='/web/chat/index'">Continue</button>` }))
    }
    const first = await createLoginBrowser({ chromium: trackedChromium, setupTestContext: setup('owner-a') })
    const second = await createLoginBrowser({ chromium: trackedChromium, setupTestContext: setup('owner-b') })
    let savedA, savedB
    const awaitNavigation = async driver => {
      for (let attempt = 0; attempt < 20; attempt++) {
        if ((await driver.view()).state === 'verification_pending') return
        await new Promise(resolve => setTimeout(resolve, 25))
      }
      assert.fail('Synthetic login navigation did not complete')
    }
    try {
      const view = await first.view()
      assert.notEqual(profiles[0], profiles[1])
      assert.equal(contexts[0].pages().length, 1)
      assert.equal(contexts[1].pages().length, 1)
      assert.equal(existsSync(profiles[0]), true)
      await contexts[0].pages()[0].evaluate(() => sessionStorage.setItem('same-session', 'retained'))
      await first.view(); await first.view()
      assert.equal(await contexts[0].pages()[0].evaluate(() => sessionStorage.getItem('same-session')), 'retained')
      assert.equal(await contexts[1].pages()[0].evaluate(() => sessionStorage.getItem('same-session')), null)
      assert.equal(view.state, 'waiting_login'); assert.ok(view.frame.image.length > 1000)
      await assert.rejects(first.capture(), /CAPTURE_NOT_AVAILABLE/)
      await assert.rejects(first.act({ kind: 'text', text: 'not focused' }))
      await first.act({ kind: 'click', x: 30, y: 25 })
      await first.act({ kind: 'text', text: 'test only' })
      await first.act({ kind: 'click', x: 30, y: 115 })
      assert.equal((await first.view()).state, 'verification_pending')
      const captured = await first.capture()
      assert.equal(first.isClosed(), false)
      assert.equal(JSON.parse(captured).origins[0].localStorage.find(item => item.name === 'owner').value, 'owner-a')
      await assert.rejects(first.act({ kind: 'click', x: 30, y: 25 }), /PAGE_LEFT/)
      savedA = await first.close(true)
      await second.act({ kind: 'click', x: 30, y: 115 })
      await awaitNavigation(second)
      savedB = await second.close(true)
    } finally { await first.close(); await second.close() }
    assert.equal(existsSync(profiles[0]), false); assert.equal(existsSync(profiles[1]), false)
    const owner = storage => JSON.parse(storage).origins[0].localStorage.find(item => item.name === 'owner').value
    assert.equal(owner(savedA), 'owner-a'); assert.equal(owner(savedB), 'owner-b')
    const restored = await createLoginBrowser({ chromium: trackedChromium, storageState: JSON.parse(savedA), setupTestContext: setup('not-owner-a') })
    try {
      await contexts[2].pages()[0].goto('about:blank')
      assert.deepEqual(await restored.view(), { state: 'page_unavailable', frame: null, pageIssue: 'returned_to_blank' })
      assert.equal(restored.isClosed(), false)
      await restored.act({ kind: 'refresh' })
      assert.equal((await restored.view()).pageIssue, undefined)
      assert.equal((await restored.view()).state, 'waiting_login')
      await restored.act({ kind: 'click', x: 30, y: 115 })
      await awaitNavigation(restored)
      assert.equal(owner(await restored.close(true)), 'owner-a')
    } finally { await restored.close() }
    assert.equal(existsSync(profiles[2]), false)
  })
