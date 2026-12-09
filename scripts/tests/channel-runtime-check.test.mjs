import assert from 'node:assert/strict'
import test from 'node:test'
import { checkChannelRuntime } from '../lib/channel-runtime-check.mjs'

const setup = (overrides = {}) => {
  const values = {
    'runtime.channel_connection_management': true,
    'runtime.channel_publication_enabled': false,
  }
  const key = Buffer.alloc(32, 7).toString('base64')
  const config = { mode: 'remote', capacity: 2, keys: new Map([['channel-v1', Buffer.from(key, 'base64')]]), activeKeyId: 'channel-v1',
    endpoint: new URL('https://executor.internal.example.com'), token: 'test-token-with-more-than-32-characters' }
  return {
    pool: {},
    readSetting: async (_pool, setting) => values[setting],
    readIntegrations: async () => ({ CHANNEL_BOSS_ENABLED: 'true', CHANNEL_BOSS_APP_SECRET: 'never-report-this-secret' }),
    readLoginConfig: () => config,
    desktopOptions: () => ({}), preflight: async () => {},
    fetchImpl: async (_url, options) => {
      assert.equal(options.headers.authorization, 'Bearer test-token-with-more-than-32-characters')
      return { ok: true, json: async () => ({ service: 'smartrecruit-channel-desktop', protocol: 1, publicationProtocol: 1 }) }
    },
    values, config, ...overrides,
  }
}

test('reads channel and publication switches from PostgreSQL and checks authenticated executor protocol', async () => {
  const deps = setup()
  const result = await checkChannelRuntime(deps)
  assert.equal(result.ready, true)
  assert.equal(result.enabled, true)
  assert.equal(result.providerEnabled, true)
  assert.equal(result.publishingEnabled, false)
  assert.equal(result.platformAuthenticated, false)
  assert.deepEqual(result.credentialKeyIds, ['channel-v1'])
  for (const key of deps.config.keys.values()) assert.ok(key.every(byte => byte === 0))
})

test('reports database-disabled management and provider switches without trusting legacy env switches', async () => {
  const deps = setup({ env: { CHANNEL_CONNECTION_MANAGEMENT: 'on', CHANNEL_PUBLICATION_ENABLED: 'on' } })
  deps.values['runtime.channel_connection_management'] = false
  deps.readIntegrations = async () => ({ CHANNEL_BOSS_ENABLED: 'false' })
  const result = await checkChannelRuntime(deps)
  assert.equal(result.enabled, false)
  assert.equal(result.publishingEnabled, false)
  assert.deepEqual(result.issues, ['CHANNEL_CONNECTION_MANAGEMENT_DISABLED_IN_DATABASE', 'BOSS_PROVIDER_DISABLED_IN_DATABASE'])
})

test('reports absent keyring and never serializes provider credentials', async () => {
  const deps = setup({ readLoginConfig: () => undefined })
  const result = await checkChannelRuntime(deps)
  assert.ok(result.issues.includes('CHANNEL_CREDENTIAL_KEYRING_MISSING'))
  assert.equal(JSON.stringify(result).includes('never-report-this-secret'), false)
})

test('rejects executor auth and protocol failures without exposing response bodies', async () => {
  const deps = setup({ fetchImpl: async () => ({ ok: false, json: async () => ({ error: 'sensitive response' }) }) })
  const result = await checkChannelRuntime(deps)
  assert.ok(result.issues.includes('CHANNEL_EXECUTOR_AUTH_OR_PROTOCOL_FAILED'))
  assert.equal(JSON.stringify(result).includes('sensitive response'), false)
  for (const key of deps.config.keys.values()) assert.ok(key.every(byte => byte === 0))
})

test('clears keyring when the executor is unreachable', async () => {
  const deps = setup({ fetchImpl: async () => { throw new Error('network unavailable') } })
  const result = await checkChannelRuntime(deps)
  assert.ok(result.issues.includes('CHANNEL_EXECUTOR_UNREACHABLE_OR_POLICY_FAILED'))
  for (const key of deps.config.keys.values()) assert.ok(key.every(byte => byte === 0))
})

test('checks publication protocol only when PostgreSQL publication policy is on', async () => {
  const deps = setup({ fetchImpl: async () => ({ ok: true, json: async () => ({ service: 'smartrecruit-channel-desktop', protocol: 1 }) }) })
  deps.values['runtime.channel_publication_enabled'] = true
  const result = await checkChannelRuntime(deps)
  assert.ok(result.issues.includes('CHANNEL_PUBLICATION_EXECUTOR_PROTOCOL_UNAVAILABLE'))
})
