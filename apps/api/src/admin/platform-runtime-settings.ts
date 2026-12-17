import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'

type JsonObject = Record<string, unknown>

export async function readSystemSetting<T>(database: unknown, key: string, fallback: T): Promise<T> {
  const pool = database as Pool
  const result = await pool.query<{ value: T }>('SELECT value FROM public.system_settings WHERE key=$1', [key])
  if (key.startsWith('runtime.')) {
    const row = result.rows[0]
    if (!row) throw Object.assign(new Error('运行配置缺失，请完成数据库迁移：' + key), { code: 'RUNTIME_SETTING_MISSING', status: 503 })
    if (row.value === null || typeof row.value !== typeof fallback || (typeof row.value === 'number' && !Number.isFinite(row.value))) {
      throw Object.assign(new Error('运行配置类型无效：' + key), { code: 'RUNTIME_SETTING_INVALID', status: 503 })
    }
    return row.value
  }
  return result.rows[0]?.value ?? fallback
}

function keyBytes(masterKey: string | undefined): Buffer {
  const decoded = typeof masterKey === 'string' ? Buffer.from(masterKey, 'base64') : Buffer.alloc(0)
  if (decoded.length !== 32 || decoded.toString('base64') !== masterKey) {
    const error = new Error('平台配置加密密钥未配置或无效') as Error & { code: string; status: number }
    error.code = 'PLATFORM_SETTINGS_KEY_UNAVAILABLE'; error.status = 503
    throw error
  }
  return decoded
}

function seal(value: JsonObject, settingKey: string, masterKey: string | undefined): string | null {
  if (!Object.keys(value).length) return null
  const nonce = randomBytes(12), cipher = createCipheriv('aes-256-gcm', keyBytes(masterKey), nonce)
  cipher.setAAD(Buffer.from('platform-runtime-settings:v1:' + settingKey))
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()])
  return ['v1', nonce.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.')
}

function open(value: string | null, settingKey: string, masterKey: string | undefined): JsonObject {
  if (!value) return {}
  try {
    const [version, nonceText, tagText, bodyText, extra] = value.split('.')
    if (version !== 'v1' || !nonceText || !tagText || !bodyText || extra !== undefined) throw new Error('invalid')
    const nonce = Buffer.from(nonceText, 'base64'), tag = Buffer.from(tagText, 'base64')
    if (nonce.length !== 12 || tag.length !== 16) throw new Error('invalid')
    const decipher = createDecipheriv('aes-256-gcm', keyBytes(masterKey), nonce)
    decipher.setAAD(Buffer.from('platform-runtime-settings:v1:' + settingKey)); decipher.setAuthTag(tag)
    const decoded: unknown = JSON.parse(Buffer.concat([decipher.update(Buffer.from(bodyText, 'base64')), decipher.final()]).toString('utf8'))
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new Error('invalid')
    return decoded as JsonObject
  } catch {
    const error = new Error('平台配置凭据无法解密，请核对配置加密密钥') as Error & { code: string; status: number }
    error.code = 'PLATFORM_SETTINGS_DECRYPTION_FAILED'; error.status = 503
    throw error
  }
}

export class PlatformRuntimeSettingsStore {
  constructor(private readonly pool: Pool, private readonly env: NodeJS.ProcessEnv = process.env) {}

  async get(settingKey: string, options: { secretsOnly?: boolean } = {}): Promise<JsonObject> {
    const result = await this.pool.query<{ value: { values?: JsonObject; secrets_ciphertext?: string | null } }>(
      'SELECT value FROM public.system_settings WHERE key=$1', ['platform_runtime:' + settingKey])
    const row = result.rows[0]
    return row ? { ...(options.secretsOnly ? {} : row.value.values),
      ...open(row.value.secrets_ciphertext ?? null, settingKey, this.env.AI_CONFIG_ENCRYPTION_KEY) } : {}
  }

  async update(settingKey: string, patch: JsonObject, secretKeys: readonly string[], actorId: string | null, requestId?: string): Promise<JsonObject> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['platform-runtime:' + settingKey])
      const storageKey = 'platform_runtime:' + settingKey
      const currentResult = await client.query<{ value: { values?: JsonObject; secrets_ciphertext?: string | null } }>(
        'SELECT value FROM public.system_settings WHERE key=$1 FOR UPDATE', [storageKey])
      const current = currentResult.rows[0]
      const currentSecrets = open(current?.value.secrets_ciphertext ?? null, settingKey, this.env.AI_CONFIG_ENCRYPTION_KEY)
      const publicPatch: JsonObject = {}, secretPatch: JsonObject = {}
      for (const [key, value] of Object.entries(patch)) (secretKeys.includes(key) ? secretPatch : publicPatch)[key] = value
      const nextPublic = { ...(current?.value.values ?? {}), ...publicPatch }
      const nextSecrets = { ...currentSecrets }
      for (const [key, value] of Object.entries(secretPatch)) {
        if (value === '') delete nextSecrets[key]
        else nextSecrets[key] = value
      }
      await client.query('INSERT INTO public.system_settings(key,value,updated_by) VALUES($1,$2::jsonb,$3::uuid) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_by=excluded.updated_by,updated_at=now()',
        [storageKey, JSON.stringify({ values: nextPublic, secrets_ciphertext: seal(nextSecrets, settingKey, this.env.AI_CONFIG_ENCRYPTION_KEY) }), actorId])
      await client.query('INSERT INTO public.platform_audit_logs(actor_user_id,action,request_id,metadata) VALUES($1::uuid,$2,$3,$4::jsonb)',
        [actorId, 'admin.' + settingKey + '.update', requestId ?? null, JSON.stringify({ keys: Object.keys(patch), secretKeys: Object.keys(secretPatch) })])
      await client.query('COMMIT')
      return { ...nextPublic, ...nextSecrets }
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally { client.release() }
  }
}
