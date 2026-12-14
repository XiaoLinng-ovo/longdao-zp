import { createHash, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { normalizeChannelScope } from './scope.js'
import { readSecret } from './login-config.js'
import { desktopLoginOptions, spawnDesktopLoginChild, type DesktopLoginOptions } from './desktop-login-child.js'
import type { LoginChild } from './login-child.js'
import type { ChannelConnectionScope } from '@smartrecruit-pro/contracts'
import { ChannelLoginError } from './login-store.js'
import { desktopError } from './desktop-errors.js'

type Binding = ChannelConnectionScope & { sessionId: string; generation: number }
interface Entry { binding: Binding; child: LoginChild; busy: boolean; expires: number; closed: boolean; result?: unknown;
  cleanup?: Promise<void> | undefined; idle?: Promise<void>; signalIdle?: (() => void) | undefined; stopRequested?: boolean }
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const hash = (value: string) => createHash('sha256').update(value).digest()
const MAX_BODY = 6 * 1024 * 1024
const execute = promisify(execFile)

export async function confirmDesktopContainerAbsent(binding: Binding, docker = desktopLoginOptions().docker): Promise<boolean> {
  const checked = bindingOf(binding)
  const result = await execute(docker, ['ps', '-a', '--filter',
    'name=^/smartrecruit-channel-' + checked.sessionId + '$', '--format', '{{.Names}}'],
  { timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true })
  return result.stdout.trim() === ''
}

function bindingOf(value: unknown): Binding {
  if (!value || typeof value !== 'object') throw new Error('INVALID_BINDING')
  const input = value as Binding, scope = normalizeChannelScope(input)
  if (scope.provider !== 'boss' || !uuid.test(input.sessionId) || !Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('INVALID_BINDING')
  return { ...scope, sessionId: input.sessionId, generation: input.generation }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY || req.headers['content-type'] !== 'application/json') throw new Error('INVALID_BODY')
  const parts: Buffer[] = []
  let bytes = 0
  const timer = setTimeout(() => req.destroy(), 10_000)
  try {
    for await (const part of req) {
      bytes += part.length
      if (bytes > MAX_BODY) throw new Error('INVALID_BODY')
      parts.push(Buffer.from(part))
    }
    const body: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('INVALID_BODY')
    return body as Record<string, unknown>
  } finally { clearTimeout(timer) }
}

export async function preflightDesktop(options: DesktopLoginOptions, production: boolean): Promise<void> {
  if (production && (!/^(?:[^\s]+@)?sha256:[a-f0-9]{64}$/.test(options.image)
    || !options.network || ['bridge', 'host', 'none'].includes(options.network) || !options.proxy)) throw new Error('CHANNEL_DESKTOP_PRODUCTION_POLICY')
  const run = async (args: string[]) => JSON.parse((await execute(options.docker, args, { timeout: 15_000, maxBuffer: 1024 * 1024, windowsHide: true })).stdout)
  const image = await run(['image', 'inspect', options.image]) as { Os?: string; Config?: { User?: string } }[]
  const user = image[0]?.Config?.User?.split(':')[0]
  if (image[0]?.Os !== 'linux' || !user || ['root', '0'].includes(user)) throw new Error('CHANNEL_DESKTOP_IMAGE_POLICY')
  if (production) {
    const network = await run(['network', 'inspect', options.network!]) as { Internal?: boolean }[]
    if (network[0]?.Internal !== true) throw new Error('CHANNEL_DESKTOP_EGRESS_POLICY')
  }
}

export function createDesktopBroker({ token, capacity = 2, now = Date.now, confirmAbsent = async (binding: Binding, child: LoginChild) =>
  child.hasExited?.() === true && await confirmDesktopContainerAbsent(binding), createChild = (binding: Binding) =>
  spawnDesktopLoginChild({ ...desktopLoginOptions(), containerName: 'smartrecruit-channel-' + binding.sessionId }) }:
  { token: string; capacity?: number; now?: () => number; createChild?: (binding: Binding) => LoginChild;
    confirmAbsent?: (binding: Binding, child: LoginChild) => Promise<boolean> }) {
  if (token.length < 32 || /[\s\x00-\x1f\x7f]/.test(token) || !Number.isInteger(capacity) || capacity < 1 || capacity > 8) throw new Error('CHANNEL_DESKTOP_BROKER_CONFIGURATION_INVALID')
  const entries = new Map<string, Entry>(), secret = hash('Bearer ' + token)
  const closedBindings = new Map<string, { binding: Binding; until: number }>()
  let closing = false
  const stopWithoutCapture = async (entry: Entry) => {
    try {
      const result = await entry.child.request('stop', { capture: false }) as { closed?: boolean }
      if (result?.closed !== true) throw new Error('UNCONFIRMED_STOP')
    } catch {
      // IPC loss is not evidence; query the exact container on the Docker daemon.
      if (!await confirmAbsent(entry.binding, entry.child)) throw new Error('UNCONFIRMED_STOP')
    }
    entry.closed = true; entry.result = { closed: true }
  }
  const discard = (entry: Entry): Promise<void> => {
    if (entry.cleanup) return entry.cleanup
    if (entry.busy) return Promise.resolve()
    entry.busy = true
    entry.cleanup = (async () => {
    try {
      if (!entry.closed) {
        await stopWithoutCapture(entry)
      }
      closedBindings.set(entry.binding.sessionId, { binding: entry.binding, until: now() + 120_000 })
      entry.child.abandon(); entry.result = undefined; entries.delete(entry.binding.sessionId)
    } catch { entry.child.abandon() } // Never recycle a slot without confirmed termination.
    finally { entry.busy = false; entry.cleanup = undefined }
    })()
    return entry.cleanup
  }
  const reply = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    res.end(JSON.stringify(body))
  }
  const server = createServer(async (req, res) => {
    if (!timingSafeEqual(secret, hash(req.headers.authorization ?? ''))) { req.resume(); reply(res, 401, { ok: false }); return }
    if (req.method === 'GET' && req.url === '/health') { reply(res, closing ? 503 : 200, { ok: true, service: 'smartrecruit-channel-desktop', protocol: 1, sessions: entries.size, publicationProtocol: 1 }); return }
    if (closing || req.method !== 'POST' || req.url !== '/v1/rpc') { req.resume(); reply(res, 404, { ok: false }); return }
    try {
      const body = await readBody(req), binding = bindingOf(body.binding), method = body.method
      const data = body.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data as Record<string, unknown> : {}
      if (!['init', 'view', 'act', 'stop', 'release', 'publication'].includes(String(method))) throw new Error('INVALID_METHOD')
      let entry = entries.get(binding.sessionId)
      const closed = closedBindings.get(binding.sessionId)
      if (closed && closed.until > now()) {
        if (JSON.stringify(closed.binding) !== JSON.stringify(binding)) { reply(res, 404, { ok: false }); return }
        if (method === 'release' || (method === 'stop' && data.capture !== true)) {
          reply(res, 200, { ok: true, value: { closed: true } }); return
        }
        reply(res, 410, { ok: false }); return
      }
      if (method === 'init') {
        if (entry || entries.size >= capacity) { reply(res, 409, { ok: false }); return }
        entry = { binding, child: createChild(binding), busy: false, expires: now() + 600_000, closed: false }
        entries.set(binding.sessionId, entry)
      }
      if (!entry || JSON.stringify(entry.binding) !== JSON.stringify(binding)) { reply(res, 404, { ok: false }); return }
      if (entry.cleanup && method === 'stop' && data.capture !== true) {
        await entry.cleanup
        reply(res, entries.has(binding.sessionId) ? 503 : 200,
          entries.has(binding.sessionId) ? { ok: false } : { ok: true, value: { closed: true } }); return
      }
      if (entry.busy) {
        if (method !== 'stop' || data.capture === true || !entry.idle) { reply(res, 409, { ok: false }); return }
        entry.stopRequested = true
        await entry.idle
        await discard(entry)
        reply(res, entries.has(binding.sessionId) ? 503 : 200,
          entries.has(binding.sessionId) ? { ok: false } : { ok: true, value: { closed: true } }); return
      }
      if (entry.stopRequested && method !== 'stop' && method !== 'release') { reply(res, 409, { ok: false }); return }
      if (method === 'release') { await discard(entry); reply(res, 200, { ok: true, value: { closed: !entries.has(binding.sessionId) } }); return }
      if (now() >= entry.expires) {
        await discard(entry)
        if (method === 'stop' && data.capture !== true && !entries.has(binding.sessionId)) {
          reply(res, 200, { ok: true, value: { closed: true } }); return
        }
        reply(res, 410, { ok: false }); return
      }
      if (entry.closed) {
        if (method === 'stop') { reply(res, 200, { ok: true, value: entry.result }); return }
        reply(res, 410, { ok: false }); return
      }
      entry.busy = true
      entry.idle = new Promise(resolve => { entry.signalIdle = resolve })
      try {
        const value = await entry.child.request(method as 'init' | 'view' | 'act' | 'stop' | 'publication', method === 'init'
          ? { binding, profileArchive: data.profileArchive ?? null }
          : method === 'act' ? { action: data.action } : method === 'publication' ? { command: data.command }
            : method === 'stop' ? { capture: data.capture === true } : {})
        if (method === 'stop') {
          if ((value as { closed?: boolean })?.closed !== true) throw new Error('UNCONFIRMED_STOP')
          entry.closed = true; entry.result = value
        }
        reply(res, 200, { ok: true, value })
      } catch (error) {
        if (method !== 'stop' || data.capture === true) throw error
        if (!await confirmAbsent(entry.binding, entry.child)) throw error
        entry.closed = true; entry.result = { closed: true }
        reply(res, 200, { ok: true, value: entry.result })
      } finally {
        entry.busy = false
        entry.signalIdle?.(); entry.signalIdle = undefined; delete entry.idle
      }
    } catch (error) {
      const safe = desktopError(error instanceof ChannelLoginError ? error.code : undefined)
      if (!res.headersSent) reply(res, 503, { ok: false, code: safe.code })
    }
  })
  server.maxConnections = 32; server.headersTimeout = 10_000; server.requestTimeout = 15_000; server.keepAliveTimeout = 5_000
  const timer = setInterval(() => {
    for (const [id, closed] of closedBindings) if (now() >= closed.until) closedBindings.delete(id)
    for (const entry of entries.values()) if (now() >= entry.expires) void discard(entry)
  }, 15_000)
  timer.unref()
  return {
    server,
    async close() {
      closing = true; clearInterval(timer)
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeIdleConnections() })
      await Promise.all([...entries.values()].map(discard))
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = desktopLoginOptions()
    await preflightDesktop(options, process.env.NODE_ENV === 'production')
    const broker = createDesktopBroker({ token: readSecret(process.env, 'CHANNEL_DESKTOP_TOKEN'), capacity: Number(process.env.CHANNEL_LOGIN_CAPACITY ?? 2) })
    const host = process.env.CHANNEL_DESKTOP_BIND ?? '127.0.0.1', port = Number(process.env.CHANNEL_DESKTOP_PORT ?? 4010)
    if (host !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('CHANNEL_DESKTOP_BIND_INVALID')
    await new Promise<void>((resolve, reject) => { broker.server.once('error', reject); broker.server.listen(port, host, resolve) })
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { void broker.close().catch(() => { process.exitCode = 1 }) })
    console.log(JSON.stringify({ service: 'smartrecruit-channel-desktop', host, port, ready: true }))
  } catch { console.error('CHANNEL_DESKTOP_STARTUP_FAILED: Check image, network, proxy and private authentication configuration'); process.exitCode = 1 }
}
