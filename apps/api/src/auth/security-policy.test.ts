import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'pg'
import { loadAuthSecurityPolicy } from './security-policy.js'

function fixture(values: Record<string, unknown>) {
  return { query: async (_sql: string, args: string[]) => ({
    rows: Object.hasOwn(values, args[0]!) ? [{ value: values[args[0]!] }] : [],
  }) } as unknown as Pool
}
const settings = {
  'runtime.auth_mfa_required': true,
  'runtime.auth_mfa_exempt_emails': ' ADMIN@EXAMPLE.COM, operator@example.com ',
  'runtime.turnstile_enabled': false,
  'runtime.turnstile_site_key': '',
}

test('authentication policy is loaded from PostgreSQL with normalized exemption addresses', async () => {
  const policy = await loadAuthSecurityPolicy(fixture(settings))
  assert.equal(policy.mfaRequired, true)
  assert.deepEqual(policy.mfaExemptEmails, ['admin@example.com', 'operator@example.com'])
  assert.deepEqual(policy.turnstile, { enabled: false, siteKey: '', secretKey: '' })
})

test('enabled Turnstile with missing encrypted credentials fails closed', async () => {
  await assert.rejects(loadAuthSecurityPolicy(fixture({ ...settings,
    'runtime.turnstile_enabled': true, 'runtime.turnstile_site_key': 'site',
  })), { code: 'AUTH_SECURITY_CONFIG_INVALID' })
})
