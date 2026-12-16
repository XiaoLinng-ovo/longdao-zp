import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readChannelLoginConfig, desktopEndpoint } from './login-config.js'
import { ChannelCredentialCipher } from './credential-cipher.js'

const key = Buffer.alloc(32, 7).toString('base64')
const local = { CHANNEL_LOGIN_ENABLED: 'on', CHANNEL_CREDENTIAL_KEY_ID: 'v1', CHANNEL_CREDENTIAL_KEY_BASE64: key }
const production = { ...local, NODE_ENV: 'production', CHANNEL_DESKTOP_ENDPOINT: 'https://executor.example.test',
  CHANNEL_DESKTOP_TOKEN: 'a'.repeat(48), ALLOWED_ORIGINS: 'https://recruit.example.test' }
const scope = { organizationId: '11111111-1111-4111-8111-111111111111', ownerUserId: '22222222-2222-4222-8222-222222222222',
  connectionId: '33333333-3333-4333-8333-333333333333', provider: 'boss' as const }
test('local and public deployments use the same explicit login switch; legacy pilot never enables production', () => {
  assert.equal(readChannelLoginConfig(true, {})?.mode, undefined)
  assert.equal(readChannelLoginConfig(false, local), undefined)
  assert.equal(readChannelLoginConfig(true, { ...local, CHANNEL_LOGIN_ENABLED: 'off' })?.mode, 'docker')
  assert.equal(readChannelLoginConfig(true, local)?.mode, 'docker')
  assert.equal(readChannelLoginConfig(true, production)?.mode, 'remote')
  assert.equal(readChannelLoginConfig(true, { ...production, CHANNEL_LOGIN_ENABLED: undefined, CHANNEL_BROWSER_LOGIN_PILOT: 'on' })?.mode, 'remote')
})
test('configured BOSS CLI paths select boss-cli automatically unless transport is explicit', () => {
  const directory = mkdtempSync(join(tmpdir(), 'channel-cli-config-'))
  try {
    const executable = join(directory, process.platform === 'win32' ? 'boss.exe' : 'boss'), dataRoot = join(directory, 'data')
    writeFileSync(executable, '')
    mkdirSync(dataRoot)
    const config = readChannelLoginConfig(true, { ...local, BOSS_CLI_EXECUTABLE: executable, BOSS_CLI_DATA_ROOT: dataRoot })!
    assert.equal(config.mode, 'boss-cli')
    assert.equal(config.capacity, 1)
    assert.equal(config.cli?.root, realpathSync(dataRoot))
    assert.equal(readChannelLoginConfig(true, { ...local, CHANNEL_DESKTOP_TRANSPORT: 'docker',
      BOSS_CLI_EXECUTABLE: executable, BOSS_CLI_DATA_ROOT: dataRoot })?.mode, 'docker')
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('native transport requires a bearer-authenticated loopback BOSS service in every environment', () => {
  const config = readChannelLoginConfig(true, { ...local, CHANNEL_DESKTOP_TRANSPORT: 'native',
    BOSS_LOCAL_API_ENDPOINT: 'http://127.0.0.1:8410', BOSS_LOCAL_API_TOKEN: 'n'.repeat(48) })!
  assert.equal(config.mode, 'native')
  assert.equal(config.endpoint?.origin, 'http://127.0.0.1:8410')
  assert.equal(config.token, 'n'.repeat(48))
  for (const endpoint of ['http://localhost:8410', 'http://127.0.0.1:8410/path', 'http://127.0.0.1:8410?token=x', 'http://10.0.0.1:8410']) {
    assert.throws(() => readChannelLoginConfig(true, { ...local, CHANNEL_DESKTOP_TRANSPORT: 'native',
      BOSS_LOCAL_API_ENDPOINT: endpoint, BOSS_LOCAL_API_TOKEN: 'n'.repeat(48) }), /CONFIGURATION_INVALID/)
  }
  assert.throws(() => readChannelLoginConfig(true, { ...production, CHANNEL_DESKTOP_TRANSPORT: 'native',
    BOSS_LOCAL_API_ENDPOINT: 'https://executor.example.test', BOSS_LOCAL_API_TOKEN: 'n'.repeat(48) }), /CONFIGURATION_INVALID/)
})
test('production refuses missing stable keys, weak tokens, direct Docker, invalid capacity and insecure origins', () => {
  assert.equal(readChannelLoginConfig(true, { ...production, CHANNEL_CREDENTIAL_KEY_BASE64: '' }), undefined)
  for (const extra of [{ CHANNEL_DESKTOP_TOKEN: 'weak' }, { CHANNEL_DESKTOP_TRANSPORT: 'docker' },
    { CHANNEL_LOGIN_CAPACITY: '9' }, { ALLOWED_ORIGINS: 'http://example.test' }, { CHANNEL_DESKTOP_ENDPOINT: 'http://10.0.0.2:4010' },
    { CHANNEL_CREDENTIAL_KEY_ID: '../key' }, { ALLOWED_ORIGINS: 'https://recruit.example.test,http://other.test' }]) {
    assert.throws(() => readChannelLoginConfig(true, { ...production, ...extra }), /CONFIGURATION_INVALID/)
  }
  for (const endpoint of ['https://user:pass@executor.example', 'https://executor.example/path', 'https://executor.example/?token=x',
    'https://executor.example/#x', 'ftp://executor.example', 'http://executor.example']) assert.throws(() => desktopEndpoint(endpoint))
  assert.equal(desktopEndpoint('http://127.0.0.1:4010').hostname, '127.0.0.1')
})
test('a persisted keyring restores old profiles after restart and encrypts new profiles with the active key', () => {
  const directory = mkdtempSync(join(tmpdir(), 'channel-keys-'))
  try {
    const file = join(directory, 'keys.json'), next = Buffer.alloc(32, 8).toString('base64')
    writeFileSync(file, JSON.stringify({ v1: key, v2: next }), { mode: 0o600 })
    const old = new ChannelCredentialCipher(new Map([['v1', Buffer.from(key, 'base64')]]), 'v1')
    const envelope = old.seal(scope, 1, Buffer.from('persisted-private-profile'))
    const env = { ...production, CHANNEL_CREDENTIAL_KEY_BASE64: undefined, CHANNEL_CREDENTIAL_KEY_ID: 'v2', CHANNEL_CREDENTIAL_KEYS_JSON_FILE: file }
    for (let restart = 0; restart < 2; restart++) {
      const config = readChannelLoginConfig(true, env)!
      const cipher = new ChannelCredentialCipher(config.keys, config.activeKeyId)
      assert.equal(cipher.open(scope, 1, envelope).toString(), 'persisted-private-profile')
      assert.equal(cipher.seal(scope, 2, Buffer.from('new-profile')).keyId, 'v2')
      for (const buffer of config.keys.values()) buffer.fill(0)
    }
    assert.throws(() => readChannelLoginConfig(true, { ...env, CHANNEL_CREDENTIAL_KEYS_JSON: '{}' }))
  } finally { rmSync(directory, { recursive: true, force: true }) }
})
