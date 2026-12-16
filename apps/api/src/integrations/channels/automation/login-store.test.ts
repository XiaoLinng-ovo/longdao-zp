import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { ChannelConnectionScope } from '@smartrecruit-pro/contracts'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { ChannelCredentialCipher } from './credential-cipher.js'
import { PostgresChannelLoginStore } from './login-store.js'

const scope: ChannelConnectionScope = { organizationId: '11111111-1111-4111-8111-111111111111',
  ownerUserId: '22222222-2222-4222-8222-222222222222', provider: 'boss', connectionId: '33333333-3333-4333-8333-333333333333' }
const cipher = new ChannelCredentialCipher(new Map([['test', randomBytes(32)]]), 'test')
const envelope = cipher.seal(scope, 1, Buffer.from('synthetic-profile'))
function fixture(claim = true, updated = true, options: { boundConnection?: string; bindingUniqueConflict?: boolean; connectionStatus?: string; connectionRevision?: number; recoveryClaim?: { slot: number; runtimeId: string; state: string; expired: boolean } } = {}) {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  let released = false
  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      calls.push({ sql, ...(values ? { values } : {}) })
      if (sql.startsWith('SELECT status,revision')) return { rows: [{ status: options.connectionStatus ?? 'ready_idle', revision: options.connectionRevision ?? 1, credentialRevision: 1, credentialEnvelope: envelope }] }
      if (sql.startsWith('SELECT connection_id FROM public.channel_boss_cli_bindings')) {
        return { rows: options.boundConnection ? [{ connection_id: options.boundConnection }] : [] }
      }
      if (sql.startsWith('INSERT INTO public.channel_boss_cli_bindings') && options.bindingUniqueConflict) {
        throw Object.assign(new Error('duplicate account binding'), { code: '23505' })
      }
      if (sql.startsWith('SELECT n AS slot')) return { rows: [{ slot: 1 }] }
      if (sql.startsWith('INSERT INTO public.channel_login_runtime_claims')) return { rows: [{ expiresAt: new Date('2026-12-11T12:00:00Z') }] }
      if (sql.startsWith('SELECT slot,runtime_id')) return { rows: options.recoveryClaim ? [options.recoveryClaim] : [] }
      if (sql.startsWith('DELETE')) return { rows: claim ? [sql.includes('slot=$4') ? { slot: options.recoveryClaim?.slot ?? 1 } : { connection_revision: 2 }] : [] }
      if (sql.startsWith('UPDATE') || sql.startsWith('SELECT id')) return { rows: updated ? [{ id: scope.connectionId }] : [] }
      return { rows: [] }
    },
    release() { released = true },
  }
  const pool = { async connect() { return client } } as unknown as RepositoryPool
  return { store: new PostgresChannelLoginStore(pool), calls, released: () => released }
}

test('verified profile saves ready_idle and verification time without enabling automation', async () => {
  const f = fixture()
  await f.store.finish(scope, 'session', 'runtime', envelope, true)
  const update = f.calls.find(call => call.sql.startsWith('UPDATE'))!
  assert.equal(update.values?.[6], true)
  assert.ok(update.sql.includes("THEN 'ready_idle'"))
  assert.ok(update.sql.includes('last_verified_at=CASE WHEN $7::boolean THEN clock_timestamp()'))
  assert.match(update.sql, /automation_enabled=false/)
  assert.ok(update.sql.includes("revision=$4 AND status='running'"))
  assert.equal(f.calls.at(-1)?.sql, 'COMMIT')
  assert.equal(f.released(), true)
})
test('manual save and close never promote an unverified profile', async () => {
  for (const profile of [envelope, null]) {
    const f = fixture()
    await f.store.finish(scope, 'session', 'runtime', profile, profile === null)
    const update = f.calls.find(call => call.sql.startsWith('UPDATE'))!
    assert.equal(update.values?.[6], false)
    assert.match(update.sql, /ELSE 'needs_verification' END/)
    assert.match(update.sql, /IS NULL THEN 'login_required'/)
  }
})
test('opening a login window preserves prior verification without enabling automation', async () => {
  const f = fixture()
  const reservation = await f.store.acquire(scope, 1, 'session', 'runtime', 1)
  const update = f.calls.find(call => call.sql.startsWith('UPDATE'))!
  assert.doesNotMatch(update.sql, /last_verified_at/)
  assert.match(update.sql, /automation_enabled=false/)
  assert.deepEqual(reservation.credentialEnvelope, envelope)
})
test('closing without replacing credentials retains last verification but an unverified replacement clears it', async () => {
  const f = fixture()
  await f.store.finish(scope, 'session', 'runtime', null)
  const update = f.calls.find(call => call.sql.startsWith('UPDATE'))!
  assert.equal(update.values?.[5], null)
  assert.equal(update.values?.[6], false)
  assert.ok(update.sql.includes('$6::jsonb IS NULL AND last_verified_at IS NOT NULL'))
  assert.ok(update.sql.includes('WHEN $6::jsonb IS NULL THEN last_verified_at ELSE NULL END'))
})
test('idempotent save retry requires the exact snapshot and verification outcome', async () => {
  for (const verified of [true, false]) {
    const f = fixture(false)
    await f.store.finish(scope, 'session', 'runtime', envelope, verified)
    const saved = f.calls.find(call => call.sql.startsWith('SELECT id'))!
    assert.equal(saved.values?.[6], verified)
    assert.equal(saved.values?.[5], JSON.stringify(envelope))
    assert.ok(saved.sql.includes("status=CASE WHEN $7::boolean THEN 'ready_idle' ELSE 'needs_verification' END"))
    assert.match(saved.sql, /last_verified_at IS NOT NULL/)
  }
})
test('failed fenced update or retry rolls back instead of accepting stale login proof', async () => {
  for (const claim of [true, false]) {
    const f = fixture(claim, false)
    await assert.rejects(f.store.finish(scope, 'session', 'runtime', envelope, true), { code: 'CHANNEL_LOGIN_UNAVAILABLE' })
    assert.equal(f.calls.at(-1)?.sql, 'ROLLBACK')
    assert.equal(f.released(), true)
  }
})
test('a platform user cannot open BOSS login on a second connection when already bound', async () => {
  const f = fixture(true, true, { boundConnection: randomUUID() })
  await assert.rejects(f.store.acquire(scope, 1, 'session', 'runtime', 1, true), { code: 'BOSS_CLI_BINDING_CONFLICT' })
  const binding = f.calls.find(call => call.sql.startsWith('SELECT connection_id FROM public.channel_boss_cli_bindings'))!
  assert.deepEqual(binding.values, [scope.organizationId, scope.ownerUserId])
  assert.ok(!f.calls.some(call => call.sql.startsWith('UPDATE')))
  assert.equal(f.calls.at(-1)?.sql, 'ROLLBACK')
})

test('the database rejects binding one BOSS account to another platform user and rolls back', async () => {
  const f = fixture(true, true, { bindingUniqueConflict: true })
  await assert.rejects(f.store.finish(scope, 'session', 'runtime', envelope, true, 'a'.repeat(64)), { code: 'BOSS_CLI_BINDING_CONFLICT' })
  assert.equal(f.calls.at(-1)?.sql, 'ROLLBACK')
  assert.ok(!f.calls.some(call => call.sql.startsWith('UPDATE')))
  assert.ok(!f.calls.some(call => call.sql === 'COMMIT'))
})
test('releases a recovery_required claim left by a previous runtime and restores the connection state', async () => {
  const f = fixture(true, true, { connectionStatus: 'running', connectionRevision: 2,
    recoveryClaim: { slot: 1, runtimeId: 'old-runtime', state: 'recovery_required', expired: false } })
  await f.store.recoverStale(scope, 2, 'current-runtime')
  assert.ok(f.calls.some(call => call.sql.startsWith('DELETE FROM public.channel_login_runtime_claims')))
  const update = f.calls.find(call => call.sql.startsWith('UPDATE'))!
  assert.match(update.sql, /WHEN credential_envelope IS NULL THEN 'login_required'/)
  assert.equal(update.values?.[4], 2)
  assert.equal(f.calls.at(-1)?.sql, 'COMMIT')
})

test('refuses to force-release an unexpired active or same-runtime claim', async () => {
  for (const recoveryClaim of [
    { slot: 1, runtimeId: 'another-live-runtime', state: 'active', expired: false },
    { slot: 1, runtimeId: 'current-runtime', state: 'recovery_required', expired: false },
  ]) {
    const f = fixture(true, true, { connectionStatus: 'running', connectionRevision: 2, recoveryClaim })
    await assert.rejects(f.store.recoverStale(scope, 2, 'current-runtime'), { code: 'CHANNEL_LOGIN_RECOVERY_NOT_ELIGIBLE' })
    assert.ok(!f.calls.some(call => call.sql.startsWith('DELETE')))
    assert.ok(!f.calls.some(call => call.sql.startsWith('UPDATE')))
    assert.equal(f.calls.at(-1)?.sql, 'ROLLBACK')
  }
})

test('allows an expired active claim to be recovered', async () => {
  const f = fixture(true, true, { connectionStatus: 'running', connectionRevision: 2,
    recoveryClaim: { slot: 1, runtimeId: 'old-runtime', state: 'active', expired: true } })
  await f.store.recoverStale(scope, 2, 'current-runtime')
  assert.ok(f.calls.some(call => call.sql.startsWith('DELETE')))
  assert.equal(f.calls.at(-1)?.sql, 'COMMIT')
})
test('clearing an account removes only the scoped BOSS binding and credentials transactionally', async () => {
  const f = fixture()
  await f.store.clearAccount(scope, 'session', 'runtime')
  assert.ok(f.calls.some(call => call.sql.startsWith('DELETE FROM public.channel_boss_cli_bindings')))
  const update = f.calls.find(call => call.sql.startsWith('UPDATE'))!
  assert.match(update.sql, /status='login_required'/)
  assert.match(update.sql, /credential_envelope=NULL/)
  assert.match(update.sql, /last_verified_at=NULL/)
  assert.equal(update.values?.[4], 2)
  assert.equal(f.calls.at(-1)?.sql, 'COMMIT')
})
