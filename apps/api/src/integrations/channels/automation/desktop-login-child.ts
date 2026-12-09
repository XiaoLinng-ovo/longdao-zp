import { spawn, type ChildProcess } from 'node:child_process'
import { dirname, join } from 'node:path'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { LoginChild } from './login-child.js'
import { ChannelLoginError } from './login-store.js'
import { desktopError } from './desktop-errors.js'

export interface DesktopLoginOptions { docker: string; image: string; seccomp: string; proxy?: string; network?: string; containerName?: string }
export function desktopLoginOptions(): DesktopLoginOptions {
  let root = dirname(fileURLToPath(import.meta.url))
  while (!existsSync(join(root, 'apps/channel-desktop-agent/seccomp-browser.json'))) {
    const parent = dirname(root)
    if (parent === root) throw new Error('CHANNEL_DESKTOP_RUNTIME_NOT_FOUND')
    root = parent
  }
  const proxy = process.env.CHANNEL_DESKTOP_PROXY
  if (proxy && !/^http:\/\/[A-Za-z0-9.-]+:\d{1,5}$/.test(proxy)) throw new Error('CHANNEL_DESKTOP_PROXY_INVALID')
  const network = process.env.CHANNEL_DESKTOP_NETWORK
  if (network && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(network)) throw new Error('CHANNEL_DESKTOP_NETWORK_INVALID')
  return { docker: process.env.CHANNEL_DESKTOP_DOCKER || 'docker',
    image: process.env.CHANNEL_DESKTOP_IMAGE || 'smartrecruit-desktop-login:local',
    seccomp: join(root, 'apps/channel-desktop-agent/seccomp-browser.json'), ...(proxy ? { proxy } : {}), ...(network ? { network } : {}) }
}

export function desktopLoginArguments(options: DesktopLoginOptions): string[] {
  return ['run', '--rm', '--init', '-i', '--network', options.network ?? 'bridge', '--read-only', '--cap-drop', 'ALL',
    '--label', 'smartrecruit.role=channel-login', ...(options.containerName ? ['--name', options.containerName] : []),
    '--security-opt', 'no-new-privileges', '--security-opt', `seccomp=${options.seccomp}`,
    '--pids-limit', '256', '--memory', '512m', '--cpus', '1', '--shm-size', '256m',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
    '--tmpfs', '/home/desktop:rw,nosuid,nodev,uid=10001,gid=10001,size=256m',
    ...(options.proxy ? ['--env', `CHANNEL_DESKTOP_PROXY=${options.proxy}`] : []), options.image, '--login']
}

// Private pipes only: no VNC/CDP ports, host profile mounts, shell interpolation or public worker API.
export function spawnDesktopLoginChild(options = desktopLoginOptions(),
  launch: (options: DesktopLoginOptions) => ChildProcess = value => spawn(value.docker, desktopLoginArguments(value), {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'WINDIR', 'HOME', 'USERPROFILE', 'DOCKER_CONFIG', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'TEMP', 'TMP']
      .flatMap(key => process.env[key] ? [[key, process.env[key]!]] : [])),
  })): LoginChild {
  const child = launch(options)
  const fail = () => new ChannelLoginError(503, 'CHANNEL_DESKTOP_UNAVAILABLE', '独立登录桌面暂不可用，请关闭后重试')
  let unavailable = false, publicationSupported = false, counter = 0, buffer = '', assigned: unknown, frame: { sequence: number; frameId: string } | undefined
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: NodeJS.Timeout }>()
  const rejectAll = () => {
    unavailable = true
    for (const item of pending.values()) { clearTimeout(item.timer); item.reject(fail()) }
    pending.clear()
  }
  const exited = new Promise<boolean>(resolve => {
    child.once('exit', (code, signal) => { resolve(code === 0 && signal === null); rejectAll() })
    child.once('error', () => { resolve(false); rejectAll() })
  })
  child.stdin?.on('error', rejectAll)
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    buffer += chunk
    if (buffer.length > 8 * 1024 * 1024) { buffer = ''; child.stdin?.end(); rejectAll(); return }
    for (;;) {
      const end = buffer.indexOf('\n')
      if (end < 0) break
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1)
      try {
        const message = JSON.parse(line) as { id?: number; ok?: boolean; value?: unknown; code?: unknown }
        if (typeof message.id !== 'number') continue
        const item = pending.get(message.id)
        if (!item) continue
        pending.delete(message.id); clearTimeout(item.timer)
        if (message.ok === true) item.resolve(message.value)
        else item.reject(desktopError(message.code))
      } catch { child.stdin?.end(); rejectAll(); return }
    }
  })
  const send = (method: string, data: Record<string, unknown> = {}): Promise<unknown> => {
    if (unavailable || !child.stdin?.writable) return Promise.reject(fail())
    const id = ++counter
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(desktopError('CHANNEL_DESKTOP_TIMEOUT')); child.stdin?.end(); rejectAll() }, method === 'init' ? 60_000 : method === 'publication' ? 90_000 : 30_000)
      pending.set(id, { resolve, reject, timer })
      child.stdin!.write(JSON.stringify({ id, method, binding: assigned, ...data }) + '\n', error => {
        if (error) rejectAll()
      })
    })
  }
  return {
    async request(method, data = {}) {
      if (method === 'init') {
        if (assigned) throw fail()
        assigned = data.binding
        const initialized = await send('init', { profileArchive: data.profileArchive ?? null }) as { publicationProtocol?: number; smsLoginProtocol?: number; guidedLoginProtocol?: number }
        publicationSupported = initialized?.publicationProtocol === 1
        return { state: 'waiting_login', ...(publicationSupported ? { publicationProtocol: 1 } : {}), ...(initialized.smsLoginProtocol === 1 ? { smsLoginProtocol: 1 } : {}), ...(initialized.guidedLoginProtocol === 1 ? { guidedLoginProtocol: 1 } : {}) }
      }
      if (!assigned) throw fail()
      if (method === 'publication') {
        if (!publicationSupported) throw fail()
        frame = undefined
        return send('publication', { command: data.command })
      }
      if (method === 'view') {
        frame = undefined
        const result = await send('view') as { sequence: number; frameId: string; frame: unknown }
        if (!Number.isSafeInteger(result.sequence) || typeof result.frameId !== 'string') throw fail()
        frame = { sequence: result.sequence, frameId: result.frameId }
        return { state: 'waiting_login', frame: result.frame }
      }
      if (method === 'act') {
        if (!frame) throw fail()
        const current = frame; frame = undefined
        return send('act', { ...current, action: data.action })
      }
      if (method === 'stop') {
        const result = await send('stop', { capture: data.capture === true }) as { terminationConfirmed?: boolean; profileArchive?: string }
        child.stdin?.end()
        let timer: NodeJS.Timeout | undefined
        const clean = await Promise.race([exited, new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 10_000) })])
        clearTimeout(timer)
        if (!clean || result.terminationConfirmed !== true) throw fail()
        return { closed: true, profileArchive: result.profileArchive }
      }
      throw fail()
    },
    hasExited() { return child.exitCode !== null || child.signalCode !== null },
    abandon() { frame = undefined; child.stdin?.end(); child.unref(); rejectAll() },
  }
}
