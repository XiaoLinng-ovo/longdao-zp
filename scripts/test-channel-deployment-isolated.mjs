import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { projectRoot as root, startIsolatedPostgres } from './isolated-environment.mjs'

assert.ok(process.argv[2], 'Explicit isolated PostgreSQL bin directory required; business database fallback is forbidden')
const instance = await startIsolatedPostgres(process.argv[2])
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, instance.env)
const require = createRequire(join(root, 'apps/api/package.json'))
const { Pool } = require('pg')
const load = file => import(pathToFileURL(join(root, 'apps/api/dist/src', file + '.js')).href)
const admin = new Pool(instance.connection)
let pool, broker, service
try {
  assert.match(instance.database, /^closure_verify_[a-f0-9]{32}$/)
  await admin.query('CREATE DATABASE "' + instance.database + '"')
  pool = new Pool({ ...instance.connection, database: instance.database, max: 4 })
  const { runMigrations } = await load('db/migrations')
  await runMigrations(pool, join(root, 'db/migrations'))
  const organizationId = randomUUID(), ownerUserId = randomUUID()
  await pool.query("INSERT INTO public.organizations(id,name,kind,service_status) VALUES($1,'channel-deployment-test','test','enabled')", [organizationId])
  await pool.query('INSERT INTO public.users(id,email,display_name,is_active) VALUES($1,$2,$3,true)', [ownerUserId, ownerUserId + '@example.invalid', 'Deployment fixture'])
  await pool.query("INSERT INTO public.organization_members(organization_id,user_id,role) VALUES($1,$2,'owner')", [organizationId, ownerUserId])
  const schema = (await pool.query('SELECT public.initialize_organization_schema($1) AS name', [organizationId])).rows[0].name
  const { ChannelFoundationStore } = await load('integrations/channels/automation/foundation-store')
  const { createConfiguredChannelLogin } = await load('integrations/channels/automation/login-service')
  const { createDesktopBroker } = await load('integrations/channels/automation/desktop-broker')
  const foundation = new ChannelFoundationStore(pool, organizationId, ownerUserId)
  const connection = await foundation.createConnection('boss', 'Deployment fixture')
  const scope = { organizationId, ownerUserId, connectionId: connection.id, provider: 'boss' }
  const token = randomBytes(32).toString('hex'), keyring = join(instance.directory, 'channel-keys.json')
  const oldKey = randomBytes(32).toString('base64'), newKey = randomBytes(32).toString('base64')
  const archive = Buffer.from('synthetic-test-profile-not-a-real-browser-account').toString('base64')
  const restored = []
  const startBroker = async () => {
    broker = createDesktopBroker({ token, createChild: () => ({
      async request(method, data = {}) {
        if (method === 'init') { restored.push(data.profileArchive); return {} }
        if (method === 'view') return { state: 'waiting_login', frame: { width: 1280, height: 800, image: 'data:image/jpeg;base64,/9j/' } }
        if (method === 'stop') return { closed: true, ...(data.capture ? { profileArchive: archive } : {}) }
        return {}
      }, abandon() {},
    }) })
    await new Promise(resolve => broker.server.listen(0, '127.0.0.1', resolve))
    process.env.CHANNEL_DESKTOP_ENDPOINT = 'http://127.0.0.1:' + broker.server.address().port
  }
  Object.assign(process.env, { NODE_ENV: 'production', CHANNEL_LOGIN_ENABLED: 'on', CHANNEL_DESKTOP_TRANSPORT: 'remote',
    CHANNEL_DESKTOP_TOKEN: token, CHANNEL_CREDENTIAL_KEY_ID: 'old', CHANNEL_CREDENTIAL_KEYS_JSON_FILE: keyring,
    ALLOWED_ORIGINS: 'https://recruitment.example.invalid' })
  await writeFile(keyring, JSON.stringify({ old: oldKey }), { mode: 0o600, flag: 'wx' })
  await startBroker()
  const save = async () => {
    service = createConfiguredChannelLogin(pool, true)
    assert.ok(service)
    const current = await foundation.getConnection(connection.id)
    const view = await service.start(scope, current.revision)
    assert.equal(view.state, 'waiting_login')
    const saved = await service.act(scope, view.sessionId, view.sequence, { kind: 'save_session' })
    assert.equal(saved.state, 'saved')
    await service.close(); service = undefined
    const after = await foundation.getConnection(connection.id)
    assert.equal(after.status, 'session_saved')
    assert.equal(after.automationEnabled, false)
    assert.equal(JSON.stringify(after).includes(archive), false)
    return (await pool.query(`SELECT credential_envelope FROM ${schema}.channel_browser_connections WHERE id=$1`, [connection.id])).rows[0].credential_envelope
  }
  const first = await save()
  assert.equal(first.keyId, 'old')
  assert.equal(JSON.stringify(first).includes(archive), false)
  assert.equal(restored[0], null)
  await broker.close(); broker = undefined
  await writeFile(keyring, JSON.stringify({ old: oldKey, current: newKey }), { mode: 0o600 })
  process.env.CHANNEL_CREDENTIAL_KEY_ID = 'current'
  await startBroker()
  const second = await save()
  assert.equal(restored[1], archive)
  assert.equal(second.keyId, 'current')
  assert.equal(second.revision, first.revision + 1)
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_login_runtime_claims')).rows[0].count, 0)
  console.log('PASS production configuration uses the shared login service through authenticated private RPC')
  console.log('PASS isolated PostgreSQL saves encrypted state and restores it after API/executor recreation and key rotation')
  console.log('PASS saved state remains unverified and automation stays disabled; no real platform login was simulated as authenticated')
} finally {
  try { await service?.close() }
  finally {
    try { await broker?.close() }
    finally {
      try { await pool?.end(); await admin.end() }
      finally { await instance.stop() }
    }
  }
}
