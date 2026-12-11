import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import type { ChannelConnectionScope } from '@smartrecruit-pro/contracts'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { ChannelCredentialCipher } from './credential-cipher.js'
import { PostgresChannelLoginStore } from './login-store.js'

const scope: ChannelConnectionScope = { organizationId: '11111111-1111-4111-8111-111111111111',
  ownerUserId: '22222222-2222-4222-8222-222222222222', provider: 'boss', connectionId: '33333333-3333-4333-8333-333333333333' }
const cipher = new ChannelCredentialCipher(new Map([['test', randomBytes(32)]]), 'test')
const envelope = cipher.seal(scope, 1, Buffer.from('synthetic-profile'))
function fixture(claim = true, updated = true) {
  const calls: Array<{ sql: string; values?: readonly unknown[] }> = []
  let released = false
  const client = {
    async query(sql: string, values?: readonly unknown[]) {
      calls.push({ sql, ...(values ? { values } : {}) })
      if (sql.startsWith('SELECT status,revision')) return { rows: [{ status: 'ready_idle', revision: 1, credentialRevision: 1, credentialEnvelope: envelope }] }
      if (sql.startsWith('SELECT n AS slot')) return { rows: [{ slot: 1 }] }
      if (sql.startsWith('INSERT INTO public.channel_login_runtime_claims')) return { rows: [{ expiresAt: new Date('2026-12-11T12:00:00Z') }] }
      if (sql.startsWith('DELETE')) return { rows: claim ? [{ connection_revision: 2 }] : [] }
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
