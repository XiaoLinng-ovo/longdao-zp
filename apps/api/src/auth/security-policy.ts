import type { Pool } from 'pg'
import { PlatformRuntimeSettingsStore, readSystemSetting } from '../admin/platform-runtime-settings.js'
import type { TurnstileConfig } from './turnstile.js'

export interface AuthSecurityPolicy {
  mfaRequired: boolean
  mfaExemptEmails: string[]
  turnstile: TurnstileConfig
}

export async function loadAuthSecurityPolicy(pool: Pool): Promise<AuthSecurityPolicy> {
  const mfaRequired = await readSystemSetting(pool, 'runtime.auth_mfa_required', false)
  const emails = await readSystemSetting(pool, 'runtime.auth_mfa_exempt_emails', '')
  const enabled = await readSystemSetting(pool, 'runtime.turnstile_enabled', false)
  const siteKey = await readSystemSetting(pool, 'runtime.turnstile_site_key', '')
  const secrets = enabled ? await new PlatformRuntimeSettingsStore(pool).get('auth_security') : {}
  const secretKey = typeof secrets.TURNSTILE_SECRET_KEY === 'string' ? secrets.TURNSTILE_SECRET_KEY : ''
  if (enabled && (!siteKey.trim() || !secretKey.trim())) {
    throw Object.assign(new Error('Turnstile 已启用但数据库密钥配置不完整'), { code: 'AUTH_SECURITY_CONFIG_INVALID', status: 503 })
  }
  return { mfaRequired, mfaExemptEmails: emails.split(',').map(value => value.trim().toLowerCase()).filter(Boolean),
    turnstile: { enabled, siteKey, secretKey } }
}
