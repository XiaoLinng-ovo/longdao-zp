import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Pool } from 'pg'
import { AdminService } from './service.js'

function fakePool() {
  let row: { value: { values: Record<string, unknown>; secrets_ciphertext: string | null } } | undefined
  let transactionRow: typeof row
  let audits = 0, failAudit = false
  const query = async (sql: string, values: unknown[] = []) => {
    if (sql === 'BEGIN') { transactionRow = row ? { ...row } : undefined; return { rows: [] } }
    if (sql === 'ROLLBACK') { row = transactionRow; return { rows: [] } }
    if (sql.includes('SELECT value FROM public.system_settings')) return { rows: row ? [{ ...row }] : [] }
    if (sql.includes('INSERT INTO public.system_settings')) {
      row = { value: JSON.parse(String(values[1])) }
      return { rows: [] }
    }
    if (sql.includes('INSERT INTO public.platform_audit_logs')) {
      if (failAudit) throw new Error('audit unavailable')
      audits += 1
      return { rows: [] }
    }
    if (sql === 'COMMIT' || sql.startsWith('SELECT pg_advisory')) return { rows: [] }
    throw new Error('Unexpected SQL: ' + sql)
  }
  const pool = {
    query,
    connect: async () => ({ query, release() {} }),
  } as unknown as Pool
  return { pool, get row() { return row }, get audits() { return audits }, failAudit(value: boolean) { failAudit = value } }
}

describe('AdminService channel settings', () => {
  it('reads and masks database credentials without exposing secret plaintext', async () => {
    const previousKey = process.env.AI_CONFIG_ENCRYPTION_KEY
    process.env.AI_CONFIG_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
    try {
      const fake = fakePool(), service = new AdminService(fake.pool)
      await service.updateChannelSettings({
        CHANNEL_BOSS_ENABLED: 'true', CHANNEL_BOSS_BASE_URL: 'https://open.example.com',
        CHANNEL_BOSS_APP_KEY: 'app-key', CHANNEL_BOSS_APP_SECRET: 'app-secret',
      }, '00000000-0000-4000-8000-000000000001', 'req-1')
      const settings = await service.getChannelSettings()
      assert.equal(settings.boss.configured, true)
      assert.equal(settings.boss.values.CHANNEL_BOSS_APP_KEY!.value, 'app-key')
      assert.equal(settings.boss.values.CHANNEL_BOSS_APP_SECRET!.value, 'ap••••et')
      assert.ok(fake.row?.value.secrets_ciphertext)
      assert.equal(JSON.stringify(fake.row).includes('app-secret'), false)
      assert.equal(fake.audits, 1)
    } finally {
      if (previousKey === undefined) delete process.env.AI_CONFIG_ENCRYPTION_KEY
      else process.env.AI_CONFIG_ENCRYPTION_KEY = previousKey
    }
  })

  it('rolls back settings when the audit insert fails', async () => {
    const previousKey = process.env.AI_CONFIG_ENCRYPTION_KEY
    process.env.AI_CONFIG_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64')
    try {
      const fake = fakePool(), service = new AdminService(fake.pool)
      fake.failAudit(true)
      await assert.rejects(service.updateChannelSettings({ CHANNEL_BOSS_ENABLED: 'true' }, '00000000-0000-4000-8000-000000000001'), /audit unavailable/u)
      assert.equal(fake.row, undefined)
    } finally {
      if (previousKey === undefined) delete process.env.AI_CONFIG_ENCRYPTION_KEY
      else process.env.AI_CONFIG_ENCRYPTION_KEY = previousKey
    }
  })

  it('reports a complete platform configuration as not implemented instead of connected', async () => {
    const previousKey = process.env.AI_CONFIG_ENCRYPTION_KEY
    process.env.AI_CONFIG_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString('base64')
    try {
      const service = new AdminService(fakePool().pool)
      await service.updateChannelSettings({
        CHANNEL_BOSS_ENABLED: 'true', CHANNEL_BOSS_BASE_URL: 'https://open.example.com',
        CHANNEL_BOSS_APP_KEY: 'app-key', CHANNEL_BOSS_APP_SECRET: 'app-secret',
      }, '00000000-0000-4000-8000-000000000001')
      const result = await service.testChannelConnection('boss')
      assert.equal(result.status, 'not_implemented')
      assert.match(result.message, /接口文档/u)
    } finally {
      if (previousKey === undefined) delete process.env.AI_CONFIG_ENCRYPTION_KEY
      else process.env.AI_CONFIG_ENCRYPTION_KEY = previousKey
    }
  })
})
