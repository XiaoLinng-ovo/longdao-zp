import { readFileSync } from 'node:fs'

type Environment = NodeJS.ProcessEnv
const invalid = () => new Error('CHANNEL_LOGIN_CONFIGURATION_INVALID')

export function desktopEndpoint(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw invalid() }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw invalid()
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))) throw invalid()
  return url
}

export function readSecret(env: Environment, name: string): string {
  const file = env[name + '_FILE']?.trim(), inline = env[name]?.trim()
  if (file && inline) throw invalid()
  try { return file ? readFileSync(file, 'utf8').trim() : inline ?? '' } catch { throw invalid() }
}

export function readChannelLoginConfig(enabled: boolean, env: Environment = process.env) {
  const production = env.NODE_ENV === 'production'
  const flag = env.CHANNEL_LOGIN_ENABLED ?? (production ? 'off' : env.CHANNEL_BROWSER_LOGIN_PILOT ?? 'off')
  if (!['on', 'off'].includes(flag)) throw invalid()
  if (!enabled || flag === 'off') return undefined
  const mode = env.CHANNEL_DESKTOP_TRANSPORT ?? (production ? 'remote' : 'docker')
  if (!['docker', 'remote'].includes(mode) || (production && mode !== 'remote')) throw invalid()
  const capacity = Number(env.CHANNEL_LOGIN_CAPACITY ?? '2')
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8) throw invalid()
  const activeKeyId = env.CHANNEL_CREDENTIAL_KEY_ID ?? ''
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(activeKeyId)) throw invalid()
  const encoded = readSecret(env, 'CHANNEL_CREDENTIAL_KEY_BASE64')
  const keyring = readSecret(env, 'CHANNEL_CREDENTIAL_KEYS_JSON')
  if (encoded && keyring) throw invalid()
  let values: unknown
  try { values = keyring ? JSON.parse(keyring) : { [activeKeyId]: encoded } } catch { throw invalid() }
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw invalid()
  const keys = new Map<string, Buffer>()
  try {
    for (const [id, value] of Object.entries(values)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof value !== 'string') throw invalid()
      const key = Buffer.from(value, 'base64')
      keys.set(id, key)
      if (key.length !== 32 || key.toString('base64') !== value) throw invalid()
    }
    if (!keys.has(activeKeyId) || keys.size > 16) throw invalid()
    const endpoint = mode === 'remote' ? desktopEndpoint(env.CHANNEL_DESKTOP_ENDPOINT ?? '') : undefined
    const token = mode === 'remote' ? readSecret(env, 'CHANNEL_DESKTOP_TOKEN') : ''
    if (endpoint && (token.length < 32 || /[\s\x00-\x1f\x7f]/.test(token))) throw invalid()
    if (production && !env.ALLOWED_ORIGINS?.split(',').every(origin => {
      try { const url = new URL(origin.trim()); return url.protocol === 'https:' && url.origin === origin.trim() } catch { return false }
    })) throw invalid()
    return { mode, capacity, activeKeyId, keys, endpoint, token }
  } catch (error) { for (const key of keys.values()) key.fill(0); throw error }
}
