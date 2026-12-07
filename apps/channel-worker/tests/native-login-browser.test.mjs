import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { test } from 'node:test'
import { createNativeLoginBrowser, findNativeChrome } from '../src/native-login-browser.mjs'
import { createManualLoginSession } from '../src/manual-login-session.mjs'

function fixture({ terminateFails = false, noExit = false, startFails = false } = {}) {
  const child = new EventEmitter()
  child.pid = startFails ? undefined : 12345
  const launches = [], terminated = []
  return {
    child, launches, terminated,
    options: { platform: 'win32', env: { PROGRAMFILES: 'C:/Program Files', DATABASE_URL: 'private', NODE_OPTIONS: '--inspect' },
      findExecutable: () => 'C:/Program Files/Google/Chrome/Application/chrome.exe', exitTimeoutMs: 10,
      spawnProcess(executable, args, options) {
        launches.push({ executable, args, options, profile: args[0].slice('--user-data-dir='.length) })
        queueMicrotask(() => child.emit(startFails ? 'error' : 'spawn', ...(startFails ? [new Error('private details')] : [])))
        return child
      },
      async terminateProcess(pid) {
        terminated.push(pid)
        if (terminateFails) throw new Error('private details')
        if (!noExit) child.emit('exit', 0)
      },
    },
  }
}

test('native Chrome lookup checks installed paths and never falls back to a PATH executable', () => {
  const expected = join('C:/Local', 'Google', 'Chrome', 'Application', 'chrome.exe')
  assert.equal(findNativeChrome({ PROGRAMFILES: 'C:/Apps', LOCALAPPDATA: 'C:/Local' }, path => path === expected), expected)
  assert.throws(() => findNativeChrome({}, () => true), /CHROME_NOT_FOUND/)
})

test('native human login has no debugging flags, arbitrary URL, credential access or inherited secrets', async () => {
  const f = fixture()
  const driver = await createNativeLoginBrowser(f.options)
  try {
    const launch = f.launches[0]
    assert.equal(launch.options.shell, false)
    assert.equal(launch.options.windowsHide, false)
    assert.equal(launch.options.env.DATABASE_URL, undefined)
    assert.equal(launch.options.env.NODE_OPTIONS, undefined)
    assert.ok(launch.args.includes('https://www.zhipin.com/web/user/'))
    assert.equal(launch.args.some(arg => /remote-debugging|enable-automation|disable-blink-features/.test(arg)), false)
    assert.equal(driver.status(), 'waiting_login')
    assert.equal(driver.isClosed(), false)
    assert.deepEqual(await driver.view(), { state: 'waiting_login', frame: null, pageObserved: false })
  } finally { await driver.close() }
  assert.deepEqual(f.terminated, [12345])
  assert.equal(existsSync(f.launches[0].profile), false)
  await driver.close()
  assert.equal(f.terminated.length, 1)
})

test('each native window gets its own temporary profile', async () => {
  const a = fixture(), b = fixture()
  const first = await createNativeLoginBrowser(a.options)
  const second = await createNativeLoginBrowser(b.options)
  try { assert.notEqual(a.launches[0].profile, b.launches[0].profile) }
  finally { await first.close(); await second.close() }
})

test('physical process exit is closed, not authenticated, and does not kill another browser', async () => {
  const f = fixture()
  const driver = await createNativeLoginBrowser(f.options)
  f.child.emit('exit', 0)
  assert.equal(driver.status(), 'closed')
  assert.equal(driver.isClosed(), true)
  assert.equal(createManualLoginSession(driver).status().authenticated, false)
  await driver.close()
  assert.deepEqual(f.terminated, [])
})

test('native session waits for user and only ends at its explicit hard expiry', async () => {
  const f = fixture()
  const driver = await createNativeLoginBrowser(f.options)
  let now = 0
  const session = createManualLoginSession(driver, { now: () => now })
  now = 180001; await session.expire()
  assert.equal(driver.isClosed(), false)
  now = 600000; await session.expire()
  assert.equal(driver.isClosed(), true)
  assert.equal(session.status().authenticated, false)
})

test('failed native spawn cleans up its unused private profile', async () => {
  const f = fixture({ startFails: true })
  await assert.rejects(createNativeLoginBrowser(f.options), /CHANNEL_NATIVE_START_FAILED/)
  assert.equal(existsSync(f.launches[0].profile), false)
})

for (const fault of [{ terminateFails: true }, { noExit: true }]) {
  test('uncertain native shutdown retains profile rather than deleting live browser data: ' + Object.keys(fault)[0], async () => {
    const f = fixture(fault)
    const driver = await createNativeLoginBrowser(f.options)
    const profile = f.launches[0].profile
    try {
      await assert.rejects(driver.close(), /CHANNEL_NATIVE_CLOSE_UNCONFIRMED/)
      assert.equal(existsSync(profile), true)
    } finally {
      // This fixture never launches a real process. Delete only its generated test directory.
      assert.ok(basename(profile).startsWith('smartrecruit-native-login-'))
      assert.equal(dirname(await realpath(profile)), await realpath(tmpdir()))
      await rm(profile, { recursive: true, force: true })
    }
  })
}

test('native local entry rejects unsupported OS and production before spawning', async () => {
  let called = false
  const spawnProcess = () => { called = true }
  await assert.rejects(createNativeLoginBrowser({ platform: 'linux', spawnProcess }), /PLATFORM_UNSUPPORTED/)
  await assert.rejects(createNativeLoginBrowser({ platform: 'win32', env: { NODE_ENV: 'production' }, spawnProcess }), /LOCAL_ONLY/)
  assert.equal(called, false)
})
