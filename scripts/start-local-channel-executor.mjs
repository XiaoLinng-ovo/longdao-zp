import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'

const release = resolve(process.argv[2])
const replace = process.argv.includes('--replace-idle')
const image = process.env.CHANNEL_DESKTOP_IMAGE || 'sha256:7ffee0222ef7f0e8d68091e92ff1c104b2f1cfd64a42aea11c38a34fd6188424'
if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('EXECUTOR_IMAGE_MUST_BE_PINNED')
const root = resolve(import.meta.dirname, '..')
const home = join(process.env.LOCALAPPDATA || homedir(), 'SmartRecruit', 'pm2')
process.env.PM2_HOME = home
process.env.PM2_SILENT = 'true'
const PM2 = createRequire(join(release, 'package.json'))('pm2').custom
const pm2 = new PM2({ pm2_home: home })
const call = (method, ...args) => new Promise((yes, no) => pm2[method](...args, (error, result) => error ? no(error) : yes(result)))
try {
  await promisify(execFile)('D:/docker/resources/bin/docker.exe', ['image', 'inspect', image], { windowsHide: true, timeout: 15000 })
  await call('connect')
  const name = 'smartrecruit-local-channel-executor'
  const script = join(root, 'scripts/local-channel-executor-entry.mjs')
  let existing = (await call('list')).find(item => item.name === name)
  const oldEntry = join(release, 'apps/api/dist/src/integrations/channels/automation/desktop-broker.js')
  if (existing && resolve(existing.pm2_env.pm_exec_path) === oldEntry) { await call('delete', existing.pm_id); existing = undefined }
  if (existing && resolve(existing.pm2_env.pm_exec_path) !== script) throw new Error('EXECUTOR_IDENTITY_MISMATCH')
  if (existing && replace) {
    const token = (await readFile(join(root, 'logs/runtime/channel-secrets/executor-token'), 'utf8')).trim()
    const response = await fetch('http://127.0.0.1:4010/health', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) })
    const health = await response.json()
    if (!response.ok || health.service !== 'smartrecruit-channel-desktop' || health.sessions !== 0) throw new Error('EXECUTOR_NOT_IDLE')
    const result = await promisify(execFile)('D:/docker/resources/bin/docker.exe', ['ps', '-a', '--filter', 'label=smartrecruit.role=channel-login', '--format', '{{.ID}}'], { windowsHide: true, timeout: 15000 })
    if (result.stdout.trim()) throw new Error('CHANNEL_BROWSER_CONTAINERS_REMAIN')
    const processes = await call('list')
    if (processes.some(item => item.pm2_env.pm_exec_path && resolve(item.pm2_env.pm_exec_path) === join(root, 'scripts/runtime-role.mjs') && item.pm2_env.status === 'online')) throw new Error('STOP_MAIN_RUNTIME_BEFORE_EXECUTOR_REPLACEMENT')
    await call('delete', existing.pm_id); existing = undefined
  }
  if (!existing) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|COMSPEC|USERPROFILE|HOME|PATHEXT|SYSTEMDRIVE|LOCALAPPDATA|APPDATA|DOCKER_CONFIG|DOCKER_CONTEXT)$/i.test(key)))
    Object.assign(env, { NODE_ENV: 'development', CHANNEL_EXECUTOR_RELEASE: release, CHANNEL_DESKTOP_BIND: '127.0.0.1', CHANNEL_DESKTOP_PORT: '4010',
      CHANNEL_DESKTOP_TOKEN_FILE: join(root, 'logs/runtime/channel-secrets/executor-token'), CHANNEL_LOGIN_CAPACITY: '2',
      CHANNEL_DESKTOP_DOCKER: 'D:/docker/resources/bin/docker.exe',
      CHANNEL_DESKTOP_IMAGE: image,
      CHANNEL_DESKTOP_PROXY: 'http://host.docker.internal:7897' })
    await call('start', { name, script, cwd: release, interpreter: process.execPath, exec_mode: 'fork', instances: 1,
      filter_env: true, env, autorestart: true, max_restarts: 3, min_uptime: 60000, kill_timeout: 90000,
      out_file: join(root, 'logs/runtime/logs/channel-executor.out.log'), error_file: join(root, 'logs/runtime/logs/channel-executor.error.log') })
  }
  const token = (await readFile(join(root, 'logs/runtime/channel-secrets/executor-token'), 'utf8')).trim()
  let ready = false
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const response = await fetch('http://127.0.0.1:4010/health', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(2000) })
      const health = await response.json()
      if (response.ok && health.service === 'smartrecruit-channel-desktop' && health.protocol === 1) { ready = true; break }
    } catch {}
    await delay(500)
  }
  if (!ready) throw new Error('EXECUTOR_STARTUP_NOT_READY')
  console.log(JSON.stringify({ executor: name, endpoint: 'http://127.0.0.1:4010', localExecutionPolicy: true }))
} finally { pm2.disconnect() }
