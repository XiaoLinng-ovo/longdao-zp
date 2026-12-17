import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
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
  const { createChannelLoginFromConfig, createConfiguredChannelLogin } = await load('integrations/channels/automation/login-service')
  const { importChannelLoginConfig, resolveChannelLoginConfig } = await load('integrations/channels/automation/login-runtime-settings')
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
  Object.assign(process.env, { NODE_ENV: 'production', CHANNEL_DESKTOP_TRANSPORT: 'remote',
    CHANNEL_DESKTOP_TOKEN: token, CHANNEL_CREDENTIAL_KEY_ID: 'old', CHANNEL_CREDENTIAL_KEYS_JSON_FILE: keyring,
    ALLOWED_ORIGINS: 'https://recruitment.example.invalid' })
  await writeFile(keyring, JSON.stringify({ old: oldKey }), { mode: 0o600, flag: 'wx' })
  await startBroker()
  process.env.AI_CONFIG_ENCRYPTION_KEY = randomBytes(32).toString('base64')
  const { PlatformRuntimeSettingsStore } = await load('admin/platform-runtime-settings')
  await new PlatformRuntimeSettingsStore(pool).update('channel_integrations',
    { CHANNEL_BOSS_ENABLED: 'true', CHANNEL_BOSS_APP_SECRET: 'synthetic-doctor-secret' },
    ['CHANNEL_BOSS_APP_SECRET'], ownerUserId)
  await pool.query("UPDATE public.system_settings SET value='true'::jsonb WHERE key='runtime.channel_connection_management'")
  const execute = promisify(execFile)
  const doctor = async (overrides = {}) => {
    const options = { cwd: root, env: { ...process.env, ...overrides }, windowsHide: true, timeout: 15000 }
    let stdout, code = 0
    try { ({ stdout } = await execute(process.execPath, ['scripts/check-channel-runtime.mjs'], options)) }
    catch (error) {
      assert.equal(error.code, 1)
      stdout = error.stdout; code = error.code
    }
    for (const secret of [token, oldKey, process.env.AI_CONFIG_ENCRYPTION_KEY, 'synthetic-doctor-secret']) {
      assert.equal(stdout.includes(secret), false)
    }
    return { code, result: JSON.parse(stdout) }
  }
  assert.equal((await fetch(new URL('/health', process.env.CHANNEL_DESKTOP_ENDPOINT))).status, 401)
  const healthy = await doctor()
  assert.equal(healthy.code, 0)
  assert.equal(healthy.result.ready, true)
  assert.equal(healthy.result.publishingEnabled, false)
  const invalidToken = await doctor({ CHANNEL_DESKTOP_TOKEN: randomBytes(32).toString('hex') })
  assert.equal(invalidToken.code, 1)
  assert.ok(invalidToken.result.issues.includes('CHANNEL_EXECUTOR_AUTH_OR_PROTOCOL_FAILED'))
  await pool.query("UPDATE public.system_settings SET value='false'::jsonb WHERE key='runtime.channel_connection_management'")
  const disabled = await doctor({ CHANNEL_CONNECTION_MANAGEMENT: 'on' })
  assert.equal(disabled.code, 1)
  assert.ok(disabled.result.issues.includes('CHANNEL_CONNECTION_MANAGEMENT_DISABLED_IN_DATABASE'))
  await pool.query("UPDATE public.system_settings SET value='true'::jsonb WHERE key='runtime.channel_connection_management'")
  console.log('PASS doctor CLI reads PostgreSQL and encrypted provider settings, rejects wrong bearer and ignores legacy env switches')
  const save = async () => {
    service = process.env.CHANNEL_LOGIN_CONFIG_INSTANCE
      ? createChannelLoginFromConfig(pool, await resolveChannelLoginConfig(pool, true))
      : createConfiguredChannelLogin(pool, true)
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
  process.env.CHANNEL_LOGIN_CONFIG_INSTANCE = 'server-test'
  const args = ['scripts/import-channel-login-config.mjs']
  const execOptions = { cwd: root, env: process.env, windowsHide: true, timeout: 15000 }
  const dry = JSON.parse((await execute(process.execPath, args, execOptions)).stdout)
  assert.equal(dry.applied, false)
  await assert.rejects(resolveChannelLoginConfig(pool, true), /CHANNEL_LOGIN_DB_CONFIG_MISSING/)
  const imported = JSON.parse((await execute(process.execPath, [...args, '--apply'], execOptions)).stdout)
  assert.equal(imported.applied, true)
  const { value } = (await pool.query("SELECT value FROM public.system_settings WHERE key='platform_runtime:channel_login:server-test'")).rows[0]
  assert.deepEqual(value.values, {})
  assert.match(value.secrets_ciphertext, /^v1\./)
  for (const secret of [token, oldKey, newKey, keyring]) assert.ok(!JSON.stringify(value).includes(secret))
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.platform_audit_logs WHERE action='admin.channel_login:server-test.update' AND actor_user_id IS NULL")).rows[0].count, 1)
  await assert.rejects(resolveChannelLoginConfig(pool, true, { ...process.env, CHANNEL_LOGIN_CONFIG_INSTANCE: 'other-host' }), /CHANNEL_LOGIN_DB_CONFIG_MISSING/)
  await assert.rejects(resolveChannelLoginConfig(pool, true, { ...process.env, AI_CONFIG_ENCRYPTION_KEY: randomBytes(32).toString('base64') }),
    { code: 'PLATFORM_SETTINGS_DECRYPTION_FAILED' })
  await new PlatformRuntimeSettingsStore(pool).update('channel_login:incomplete', { config: { CHANNEL_DESKTOP_TRANSPORT: 'remote' } }, ['config'], null)
  await assert.rejects(resolveChannelLoginConfig(pool, true, { ...process.env, CHANNEL_LOGIN_CONFIG_INSTANCE: 'incomplete' }), /CHANNEL_LOGIN_DB_CONFIG_INVALID/)
  assert.equal((await importChannelLoginConfig(pool, false)).transport, 'remote')
  for (const field of ['CHANNEL_DESKTOP_TRANSPORT', 'CHANNEL_DESKTOP_ENDPOINT', 'CHANNEL_DESKTOP_TOKEN', 'CHANNEL_CREDENTIAL_KEY_ID', 'CHANNEL_CREDENTIAL_KEYS_JSON_FILE']) delete process.env[field]
  process.env.CHANNEL_DESKTOP_ENDPOINT = 'invalid-env-value-must-not-be-read'
  const fromDb = await doctor()
  assert.equal(fromDb.result.configurationSource, 'postgresql')
  assert.equal(fromDb.result.ready, true)
  assert.equal(fromDb.result.publishingEnabled, false)
  const second = await save()
  assert.equal(restored[1], archive)
  assert.equal(second.keyId, 'current')
  assert.equal(second.revision, first.revision + 1)
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.channel_login_runtime_claims')).rows[0].count, 0)
  console.log('PASS production configuration uses the shared login service through authenticated private RPC')
  console.log('PASS isolated PostgreSQL imports encrypted instance settings and restores pre-import state after executor recreation and key rotation')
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
