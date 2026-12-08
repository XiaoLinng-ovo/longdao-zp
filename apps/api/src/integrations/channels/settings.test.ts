import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { channelConnectionInputFromValues, channelSettingsFromValues, validateChannelSettingsPatch } from './settings.js'

describe('channel settings mapping', () => {
  it('masks secrets and reports missing required values', () => {
    const result = channelSettingsFromValues(new Map([
      ['CHANNEL_BOSS_ENABLED', 'true'], ['CHANNEL_BOSS_APP_KEY', 'key'], ['CHANNEL_BOSS_APP_SECRET', 'very-secret'],
    ]))
    assert.equal(result.boss.enabled, true)
    assert.equal(result.boss.configured, false)
    assert.deepEqual(result.boss.missing, ['CHANNEL_BOSS_BASE_URL'])
    assert.equal(result.boss.values.CHANNEL_BOSS_APP_KEY!.value, 'key')
    assert.equal(result.boss.values.CHANNEL_BOSS_APP_SECRET!.value, 've••••et')
    assert.equal(result.boss.values.CHANNEL_BOSS_APP_SECRET!.masked, true)
  })

  it('maps stored credentials to the connector and rejects unsupported values', () => {
    const values = new Map([['CHANNEL_BOSS_ENABLED', 'true'], ['CHANNEL_BOSS_APP_SECRET', 'secret']])
    assert.equal(channelConnectionInputFromValues(values, 'boss').appSecret, 'secret')
    assert.throws(() => validateChannelSettingsPatch({ CHANNEL_BOSS_APP_SECRET: 'x\ny' }), /不能包含换行/u)
    assert.throws(() => validateChannelSettingsPatch({ UNKNOWN_CHANNEL_KEY: 'x' }), /不支持/u)
  })

  it('reports configured credentials even while disabled', () => {
    const result = channelSettingsFromValues(new Map([
      ['CHANNEL_BOSS_ENABLED', 'false'], ['CHANNEL_BOSS_BASE_URL', 'https://open.example.com'],
      ['CHANNEL_BOSS_APP_KEY', 'key'], ['CHANNEL_BOSS_APP_SECRET', 'secret'],
    ]))
    assert.equal(result.boss.enabled, false)
    assert.equal(result.boss.configured, true)
  })
})
