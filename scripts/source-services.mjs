import { existsSync, mkdirSync, openSync, closeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { join, resolve } from 'node:path'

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
