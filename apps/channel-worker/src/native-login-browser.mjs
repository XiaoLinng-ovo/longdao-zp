import { spawn, execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

const loginUrl = 'https://www.zhipin.com/web/user/'
const profilePrefix = 'smartrecruit-native-login-'

export function findNativeChrome(env = process.env, exists = existsSync) {
  const roots = [env.PROGRAMFILES ?? env.ProgramFiles, env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)'], env.LOCALAPPDATA]
  for (const root of roots.filter(Boolean)) {
    const candidate = join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')
    if (exists(candidate)) return candidate
  }
  throw new Error('CHANNEL_NATIVE_CHROME_NOT_FOUND')
}

function terminateTree(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return Promise.reject(new Error('CHANNEL_NATIVE_PID_INVALID'))
  const executable = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'taskkill.exe')
  return new Promise((resolve, reject) => {
    execFile(executable, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 10_000 }, error => {
      if (error) reject(new Error('CHANNEL_NATIVE_CLOSE_UNCONFIRMED'))
      else resolve()
    })
  })
}

// Local human login only. No CDP, page inspection, credential export or automated account verification.
export async function createNativeLoginBrowser({ platform = process.platform, env = process.env,
  spawnProcess = spawn, terminateProcess = terminateTree, findExecutable = findNativeChrome, exitTimeoutMs = 5000 } = {}) {
  if (platform !== 'win32') throw new Error('CHANNEL_NATIVE_PLATFORM_UNSUPPORTED')
  if (env.NODE_ENV === 'production') throw new Error('CHANNEL_NATIVE_LOCAL_ONLY')
  const executable = findExecutable(env)
  const parent = await realpath(tmpdir())
  const directory = await mkdtemp(join(parent, profilePrefix))
  const canonical = await realpath(directory)
  if (dirname(canonical) !== parent || !basename(canonical).startsWith(profilePrefix)) throw new Error('CHANNEL_NATIVE_PROFILE_INVALID')
  const removeProfile = async () => {
    if (await realpath(directory) !== canonical || dirname(canonical) !== parent) throw new Error('CHANNEL_NATIVE_PROFILE_CHANGED')
    await rm(canonical, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  let child, exited = false, closing
  const stopAndConfirm = async () => {
    let timer
    const exit = new Promise(resolve => {
      const onExit = () => { clearTimeout(timer); resolve(true) }
      child.once('exit', onExit)
      timer = setTimeout(() => { child.off('exit', onExit); resolve(false) }, exitTimeoutMs)
    })
    let terminated = false
    try { await terminateProcess(child.pid); terminated = true } catch { /* A failed kill does not confirm cleanup. */ }
    if (!await exit || !terminated) throw new Error('CHANNEL_NATIVE_CLOSE_UNCONFIRMED')
  }
  const allowedEnv = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'USERPROFILE',
    'PROGRAMFILES', 'ProgramFiles', 'PROGRAMFILES(X86)', 'ProgramFiles(x86)', 'HOMEDRIVE']
    .flatMap(key => env[key] ? [[key, env[key]]] : []))
  try {
    child = spawnProcess(executable, ['--user-data-dir=' + canonical, '--no-first-run', '--no-default-browser-check',
      '--disable-background-mode', '--new-window', loginUrl], { env: allowedEnv, windowsHide: false, shell: false, stdio: 'ignore' })
    child.once('exit', () => { exited = true })
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', () => reject(new Error('CHANNEL_NATIVE_START_FAILED')))
    })
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0 || exited) throw new Error('CHANNEL_NATIVE_START_FAILED')
  } catch (error) {
    // Failed spawn has no owning Chrome. A live process must be closed before removing its profile.
    if (child?.pid && !exited) await stopAndConfirm()
    await removeProfile()
    throw error
  }
  const state = () => exited ? 'closed' : 'waiting_login'
  return {
    status: state,
    isClosed() { return exited },
    async view() { return { state: state(), frame: null, pageObserved: false } },
    async close() {
      if (!closing) closing = (async () => {
        if (!exited) await stopAndConfirm()
        await removeProfile()
        return null
      })()
      return closing
    },
  }
}
