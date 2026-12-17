import type { Pool } from 'pg'
import { PlatformRuntimeSettingsStore } from '../../../admin/platform-runtime-settings.js'
import { readChannelLoginConfig, readSecret } from './login-config.js'

const fields = [
  'CHANNEL_DESKTOP_TRANSPORT', 'CHANNEL_LOGIN_CAPACITY', 'CHANNEL_CREDENTIAL_KEY_ID',
  'CHANNEL_CREDENTIAL_KEY_BASE64', 'CHANNEL_CREDENTIAL_KEYS_JSON',
  'CHANNEL_DESKTOP_ENDPOINT', 'CHANNEL_DESKTOP_TOKEN', 'BOSS_LOCAL_API_ENDPOINT', 'BOSS_LOCAL_API_TOKEN',
  'BOSS_CLI_EXECUTABLE', 'BOSS_CLI_DATA_ROOT',
] as const
const secretFields = new Set<string>([
  'CHANNEL_CREDENTIAL_KEY_BASE64', 'CHANNEL_CREDENTIAL_KEYS_JSON', 'CHANNEL_DESKTOP_TOKEN', 'BOSS_LOCAL_API_TOKEN',
])

function instanceKey(env: NodeJS.ProcessEnv): string | undefined {
  const instance = env.CHANNEL_LOGIN_CONFIG_INSTANCE
  if (instance === undefined) return undefined
  if (!/^[a-z0-9][a-z0-9_-]{0,47}$/.test(instance)) throw new Error('CHANNEL_LOGIN_CONFIG_INSTANCE_INVALID')
  return 'channel_login:' + instance
}

export function usesDatabaseChannelLogin(env: NodeJS.ProcessEnv = process.env): boolean {
  return instanceKey(env) !== undefined
}

function parseSnapshot(snapshot: unknown, env: NodeJS.ProcessEnv) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('CHANNEL_LOGIN_DB_CONFIG_MISSING')
  // Never inherit host-specific CLI paths, file references or credentials from the old environment.
  const configEnv: NodeJS.ProcessEnv = { NODE_ENV: env.NODE_ENV, ALLOWED_ORIGINS: env.ALLOWED_ORIGINS }
  for (const [name, value] of Object.entries(snapshot)) {
    if (!fields.some(field => field === name) || typeof value !== 'string') throw new Error('CHANNEL_LOGIN_DB_CONFIG_INVALID')
    configEnv[name] = value
  }
  if (!configEnv.CHANNEL_DESKTOP_TRANSPORT || !configEnv.CHANNEL_LOGIN_CAPACITY) throw new Error('CHANNEL_LOGIN_DB_CONFIG_INVALID')
  const config = readChannelLoginConfig(true, configEnv)
  if (!config) throw new Error('CHANNEL_LOGIN_DB_CONFIG_INVALID')
  return config
}

export async function resolveChannelLoginConfig(pool: Pool, enabled: boolean, env: NodeJS.ProcessEnv = process.env) {
  if (!enabled) return undefined
  const key = instanceKey(env)
  if (!key) return readChannelLoginConfig(true, env)
  const settings = await new PlatformRuntimeSettingsStore(pool, env).get(key, { secretsOnly: true })
  return parseSnapshot(settings.config, env)
}

export async function importChannelLoginConfig(pool: Pool, apply: boolean, env: NodeJS.ProcessEnv = process.env) {
  const key = instanceKey(env)
  if (!key) throw new Error('CHANNEL_LOGIN_CONFIG_INSTANCE_REQUIRED')
  const snapshot: Record<string, string> = {}
  for (const field of fields) {
    const value = secretFields.has(field) ? readSecret(env, field) : env[field]
    if (value !== undefined && value !== '') snapshot[field] = value
  }
  const config = readChannelLoginConfig(true, { ...snapshot, NODE_ENV: env.NODE_ENV, ALLOWED_ORIGINS: env.ALLOWED_ORIGINS })
  if (!config) throw new Error('CHANNEL_CREDENTIAL_KEYRING_MISSING')
  try {
    snapshot.CHANNEL_DESKTOP_TRANSPORT = config.mode
    snapshot.CHANNEL_LOGIN_CAPACITY = String(config.capacity)
    // Store the complete snapshot as authenticated ciphertext, including paths and endpoint.
    if (apply) await new PlatformRuntimeSettingsStore(pool, env).update(key, { config: snapshot }, ['config'], null)
    return { applied: apply, instance: env.CHANNEL_LOGIN_CONFIG_INSTANCE, transport: config.mode, capacity: config.capacity }
  } finally {
    for (const keyBytes of config.keys.values()) keyBytes.fill(0)
  }
}
