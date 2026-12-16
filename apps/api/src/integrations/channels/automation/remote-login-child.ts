import type { LoginChild } from './login-child.js'
import { ChannelLoginError } from './login-store.js'
import { desktopError } from './desktop-errors.js'

const unavailable = () => new ChannelLoginError(503, 'CHANNEL_DESKTOP_UNAVAILABLE', '登录执行器暂不可用，请关闭后重试')
const MAX_RESPONSE = 8 * 1024 * 1024

export async function desktopRpc(endpoint: URL, token: string, body: unknown, timeout = 65_000): Promise<unknown> {
  const response = await fetch(new URL('/v1/rpc', endpoint), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.body) throw unavailable()
  const reader = response.body.getReader(), parts: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (bytes > MAX_RESPONSE) throw unavailable()
      parts.push(part.value)
    }
    const result = JSON.parse(Buffer.concat(parts).toString('utf8')) as { ok?: boolean; value?: unknown; code?: unknown }
    if (!response.ok) throw desktopError(result.code)
    if (result.ok !== true) throw unavailable()
    return result.value
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock() }
}

// No action is retried: a lost response does not prove that a platform click did not happen.
export function remoteLoginChild(endpoint: URL, token: string, native = false): LoginChild {
  let binding: unknown, abandoned = false
  return {
    async request(method, data = {}) {
      if (!binding && !abandoned && method === 'stop') return { closed: true }
      if (abandoned || (method !== 'init' && !binding) || (method === 'init' && binding)) throw unavailable()
      if (method === 'init') {
        if (native) {
          try {
            const probe = await fetch(new URL('/v1/health', endpoint), { redirect: 'error', signal: AbortSignal.timeout(4000),
              headers: { authorization: 'Bearer ' + token } })
            const health = probe.ok ? await probe.json() : undefined
            if (health?.service !== 'smartrecruit-boss-native' || health.state !== 'ready' || health.protocol !== 1) throw unavailable()
          } catch { throw unavailable() }
        }
        binding = data.binding
      }
      const payload = native && method === 'init' ? { accountRef: data.accountRef ?? null, expiresAt: data.expiresAt } : data
      try { return await desktopRpc(endpoint, token, { method, binding, data: payload }, method === 'publication' ? 95_000 : 65_000) }
      catch (error) { if (error instanceof ChannelLoginError) throw error; throw unavailable() }
    },
    abandon() {
      if (abandoned) return
      abandoned = true
      // Also release a retained post-stop result; an uncertain stop never becomes confirmed here.
      if (binding) void desktopRpc(endpoint, token, { method: 'release', binding, data: {} }, 35_000).catch(() => undefined)
    },
  }
}
