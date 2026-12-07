import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChannelLoginError } from './login-store.js'

export interface LoginChild {
  request(method: 'init' | 'view' | 'act' | 'capture' | 'stop' | 'publication', data?: Record<string, unknown>): Promise<unknown>
  abandon(): void
  hasExited?(): boolean
}
export function loginWorkerPath(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const candidate = join(directory, 'apps/channel-worker/src/login-driver.mjs')
    if (existsSync(candidate)) return candidate
    const parent = dirname(directory)
    if (parent === directory) throw new Error('CHANNEL_LOGIN_WORKER_UNAVAILABLE')
    directory = parent
  }
}

export function spawnLoginChild(path = loginWorkerPath()): LoginChild {
  // Do not inherit database passwords, API keys, NODE_OPTIONS or debug ports.
  const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'HOME', 'USERPROFILE',
    'PROGRAMFILES', 'ProgramFiles', 'PROGRAMFILES(X86)', 'ProgramFiles(x86)', 'HOMEDRIVE']
    .flatMap(key => process.env[key] ? [[key, process.env[key]!]] : []))
  const child = spawn(process.execPath, [resolve(path)], { env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true })
  let counter = 0, unavailable = false
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>()
  const failure = () => new ChannelLoginError(503, 'CHANNEL_LOGIN_DRIVER_UNAVAILABLE', '登录运行器暂不可用，请关闭后重试')
  const rejectAll = () => {
    unavailable = true
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(failure()) }
    pending.clear()
  }
  child.on('error', rejectAll); child.on('exit', rejectAll); child.on('disconnect', rejectAll)
  child.on('message', message => {
    if (!message || typeof message !== 'object' || !('id' in message)) return
    const payload = message as { id: number; ok: boolean; value?: unknown }
    const item = pending.get(payload.id)
    if (!item) return
    clearTimeout(item.timer); pending.delete(payload.id)
    if (payload.ok === true) item.resolve(payload.value)
    else item.reject(failure())
  })
  return {
    request(method, data = {}) {
      if (unavailable || !child.connected) return Promise.reject(failure())
      const id = ++counter
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(failure()) }, method === 'init' ? 45_000 : ['act', 'capture'].includes(method) ? 20_000 : 10_000)
        pending.set(id, { resolve, reject, timer })
        child.send({ id, method, ...data }, error => {
          if (error) { clearTimeout(timer); pending.delete(id); reject(failure()) }
        })
      })
    },
    abandon() {
      // IPC disconnect asks the worker to close Chrome; no database release is inferred.
      if (child.connected) child.disconnect()
      child.unref()
      rejectAll()
    },
  }
}
