import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, extname, join } from 'node:path'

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

export function nativeEndpoint(value: string): URL {
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(value)) throw invalid()
  return desktopEndpoint(value)
}

export function readChannelLoginConfig(enabled: boolean, env: Environment = process.env) {
  const production = env.NODE_ENV === 'production'
  if (!enabled) return undefined
  const cliConfigured = Boolean(env.BOSS_CLI_EXECUTABLE?.trim() || env.BOSS_CLI_DATA_ROOT?.trim())
  const mode = env.CHANNEL_DESKTOP_TRANSPORT !== undefined
    ? env.CHANNEL_DESKTOP_TRANSPORT
    : cliConfigured ? 'boss-cli' : production ? 'remote' : 'docker'
  if (!['docker', 'remote', 'native', 'boss-cli'].includes(mode) || (production && mode === 'docker')) throw invalid()
  const capacity = mode === 'boss-cli' ? 1 : Number(env.CHANNEL_LOGIN_CAPACITY ?? '2')
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 8) throw invalid()
  const activeKeyId = env.CHANNEL_CREDENTIAL_KEY_ID ?? ''
  const encoded = readSecret(env, 'CHANNEL_CREDENTIAL_KEY_BASE64')
  const keyring = readSecret(env, 'CHANNEL_CREDENTIAL_KEYS_JSON')
  if (!encoded && !keyring) return undefined
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(activeKeyId)) throw invalid()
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
    const endpoint = mode === 'native' ? nativeEndpoint(env.BOSS_LOCAL_API_ENDPOINT ?? '')
      : mode === 'remote' ? desktopEndpoint(env.CHANNEL_DESKTOP_ENDPOINT ?? '') : undefined
    const token = mode === 'native' ? readSecret(env, 'BOSS_LOCAL_API_TOKEN')
      : mode === 'remote' ? readSecret(env, 'CHANNEL_DESKTOP_TOKEN') : ''
    if (mode === 'native' && !/^[!-~]{32,}$/.test(token)) throw invalid()
    if (endpoint && (token.length < 32 || /[\s\x00-\x1f\x7f]/.test(token))) throw invalid()
    if (production && !env.ALLOWED_ORIGINS?.split(',').every(origin => {
      try { const url = new URL(origin.trim()); return url.protocol === 'https:' && url.origin === origin.trim() } catch { return false }
    })) throw invalid()
    let cli
    if (mode === 'boss-cli') {
      try {
        const executable = env.BOSS_CLI_EXECUTABLE?.trim() ?? '', root = env.BOSS_CLI_DATA_ROOT?.trim() ?? ''
        if (!isAbsolute(executable) || !isAbsolute(root) || (process.platform === 'win32' && extname(executable).toLowerCase() !== '.exe')
          || !lstatSync(executable).isFile() || !lstatSync(root).isDirectory()) throw invalid()
        const rootPath = realpathSync(root)
        const realExecutable = realpathSync(executable)
        const tool = env.BOSS_CLI_PYTHON?.trim()
          ? realpathSync(env.BOSS_CLI_PYTHON.trim())
          : join(realExecutable, '..', 'python.exe')
        if (env.BOSS_CLI_PYTHON?.trim() && !lstatSync(tool).isFile()) throw invalid()
        cli = { executable: realExecutable, root: rootPath, ...(env.BOSS_CLI_PYTHON?.trim() ? { python: tool } : {}) }
      } catch { throw invalid() }
    }
    return { mode, capacity, activeKeyId, keys, endpoint, token, cli }
  } catch (error) { for (const key of keys.values()) key.fill(0); throw error }
}
