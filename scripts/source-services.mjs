import { existsSync, mkdirSync, openSync, closeSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

export async function ensureNativeBoss(root, release, env) {
  if (env.CHANNEL_LOGIN_CONFIG_INSTANCE !== undefined) {
    const load = file => import(pathToFileURL(join(release, 'apps/api/dist/src', file + '.js')).href)
    const { loadDatabaseConfig } = await load('db/config')
    const { createDatabasePool } = await load('db/connection')
    const { resolveChannelLoginConfig } = await load('integrations/channels/automation/login-runtime-settings')
    const pool = createDatabasePool(loadDatabaseConfig(env))
    try {
      const config = await resolveChannelLoginConfig(pool, true, env)
      for (const key of config?.keys.values() ?? []) key.fill(0)
      if (config?.mode !== 'native') return
      env = { ...env, BOSS_LOCAL_API_ENDPOINT: config.endpoint.origin, BOSS_LOCAL_API_TOKEN: config.token,
        BOSS_LOCAL_API_TOKEN_FILE: undefined, CHANNEL_LOGIN_CAPACITY: String(config.capacity) }
    } finally { await pool.end() }
  } else if (env.CHANNEL_DESKTOP_TRANSPORT !== 'native') return
  const configured = env.BOSS_LOCAL_API_ENDPOINT ?? ''
  if (process.platform !== 'win32' || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(configured)) throw new Error('BOSS_NATIVE_LOOPBACK_REQUIRED')
  const url = new URL(configured), port = Number(url.port || 80)
  const inline = env.BOSS_LOCAL_API_TOKEN?.trim(), file = env.BOSS_LOCAL_API_TOKEN_FILE?.trim()
  if ((inline && file) || (file && !isAbsolute(file))) throw new Error('BOSS_NATIVE_TOKEN_INVALID')
  const token = file ? readFileSync(file, 'utf8').trim() : inline
  const capacity = Number(env.CHANNEL_LOGIN_CAPACITY ?? '2')
  if (!/^[!-~]{32,}$/.test(token ?? '') || !Number.isInteger(capacity) || capacity < 1 || capacity > 8) throw new Error('BOSS_NATIVE_CONFIGURATION_INVALID')
  const ready = async () => {
    try {
      const response = await fetch(new URL('/v1/health', url), { redirect: 'error', signal: AbortSignal.timeout(1200), headers: { authorization: 'Bearer ' + token } })
      const result = response.ok ? await response.json() : null
      return result?.service === 'smartrecruit-boss-native' && result.state === 'ready' && result.protocol === 1
        && result.publicationProtocol === 1 && result.release === (release === root ? 'source' : release.split(/[\\/]/u).at(-1))
    } catch { return false }
  }
  if (await ready()) return { ready: true, started: false }
  if (await occupied(port)) throw new Error('BOSS_NATIVE_PORT_OCCUPIED_OR_RELEASE_MISMATCH')
  const python = env.BOSS_NATIVE_PYTHON?.trim() || join(root, 'apps/boss-service/.venv/Scripts/python.exe')
  const cwd = join(release, 'apps/boss-service')
  if (!isAbsolute(python) || !existsSync(python) || !existsSync(join(cwd, 'boss_service/platform_api.py'))) throw new Error('BOSS_NATIVE_ARTIFACT_OR_PYTHON_MISSING')
  const logs = resolve(env.RUNTIME_HOME || join(root, 'logs/runtime'), 'logs')
  mkdirSync(logs, { recursive: true })
  const fd = openSync(join(logs, 'boss-native.log'), 'a')
  let failed = false
  try {
    const serviceEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|PATHEXT|SYSTEMDRIVE|PROGRAMFILES(?:\(X86\))?|PLAYWRIGHT_BROWSERS_PATH)$/iu.test(key)))
    const child = spawn(python, ['-m', 'boss_service.local_api', '--platform-only', '--port', String(port), '--capacity', String(capacity)], {
      cwd, detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: { ...serviceEnv,
        BOSS_LOCAL_API_TOKEN: token, BOSS_NATIVE_RELEASE: release === root ? 'source' : release.split(/[\\/]/u).at(-1), PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    })
    child.once('error', () => { failed = true })
    child.once('exit', () => { failed = true })
    child.unref()
    for (let i = 0; i < 40 && !failed; i++) {
      if (await ready()) return { ready: true, started: true }
      await delay(300)
    }
    throw new Error('BOSS_NATIVE_NOT_READY')
  } finally { closeSync(fd) }
}

function localEndpoint(value, path) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) || url.username || url.password) return undefined
    return { port: Number(url.port || 80), health: `${url.origin}${path}` }
  } catch { return undefined }
}

async function occupied(port) {
  return new Promise(resolveResult => {
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = value => { socket.destroy(); resolveResult(value) }
    socket.setTimeout(1000)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
  })
}

async function ensurePythonService({ root, name, configured, healthPath, expectedService, directory, args, env, log }) {
  const endpoint = localEndpoint(configured, healthPath)
  if (!endpoint) return { name, enabled: false, reason: 'not configured for a local endpoint' }
  try {
    const response = await fetch(endpoint.health, { redirect: 'error', headers: name === 'faster-whisper' && env.FASTER_WHISPER_TOKEN ? { authorization: `Bearer ${env.FASTER_WHISPER_TOKEN}` } : {}, signal: AbortSignal.timeout(1500) })
    const health = response.ok ? await response.json() : undefined
    const identified = name === 'ocr' ? health?.engine === 'PP-StructureV3'
      : health?.service === expectedService
    if (identified) return { name, enabled: true, started: false, endpoint: endpoint.health }
  } catch {}
  if (await occupied(endpoint.port)) return { name, enabled: true, started: false, endpoint: endpoint.health, warning: 'port occupied by another service' }
  const cwd = resolve(root, directory)
  const python = resolve(cwd, '.venv', 'Scripts', 'python.exe')
  if (!existsSync(python)) return { name, enabled: true, started: false, endpoint: endpoint.health, warning: `missing ${python}` }
  mkdirSync(resolve(root, '.codex-logs'), { recursive: true })
  const stamp = Date.now()
  const out = openSync(join(root, '.codex-logs', `${name}-${stamp}.stdout.log`), 'a')
  const err = openSync(join(root, '.codex-logs', `${name}-${stamp}.stderr.log`), 'a')
  try {
    const serviceEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
      /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|PATHEXT|SYSTEMDRIVE|FFMPEG_PATH|CUDA_PATH|HF_HOME|MODELSCOPE_CACHE)$/iu.test(key)
      || key.startsWith(({ ocr: 'PADDLE_', funasr: 'FUNASR_', 'faster-whisper': 'FASTER_WHISPER_' })[name])))
    const child = spawn(python, ['-m', 'uvicorn', ...args, '--host', '127.0.0.1', '--port', String(endpoint.port)], {
      cwd, detached: true, windowsHide: true, stdio: ['ignore', out, err], env: { ...serviceEnv, PYTHONUTF8: '1' },
    })
    try {
      await new Promise((yes, no) => { child.once('spawn', yes); child.once('error', no) })
    } catch (error) {
      log(`${name} failed to start: ${error.message}`)
      return { name, enabled: true, started: false, endpoint: endpoint.health, warning: 'could not launch Python' }
    }
    child.unref()
    return { name, enabled: true, started: true, endpoint: endpoint.health }
  } finally { closeSync(out); closeSync(err) }
}

export async function ensureSourceServices(root, env, { log = console.warn } = {}) {
  const services = []
  services.push(await ensurePythonService({ root, name: 'ocr', configured: env.OCR_SERVICE_URL, healthPath: '/health', directory: 'ocr-service', args: ['main:app'], env, log }))
  services.push(await ensurePythonService({ root, name: 'funasr', configured: env.FUNASR_BASE_URL, healthPath: '/health', expectedService: 'funasr', directory: 'funasr-service', args: ['server:app'], env, log }))
  services.push(await ensurePythonService({ root, name: 'faster-whisper', configured: env.FASTER_WHISPER_BASE_URL, healthPath: '/health', expectedService: 'faster-whisper', directory: 'faster-whisper-service', args: ['server:app'], env, log }))
  return services
}
