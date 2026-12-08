import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { readDingTalkSettings, validateDingTalkSettingsPatch } from './dingtalk-env-settings.js'

describe('DingTalk setting mapping', () => {
  it('masks credentials and reports unconfigured defaults', () => {
    const result = readDingTalkSettings({ DINGTALK_APP_KEY: 'corp-key', DINGTALK_APP_SECRET: 'very-secret' })
    assert.equal(result.DINGTALK_APP_KEY.value, 'corp-key')
    assert.equal(result.DINGTALK_APP_SECRET.value, 've••••et')
    assert.equal(result.DINGTALK_INTEGRATION_TOKEN.configured, false)
  })

  it('rejects unknown keys and newline values', () => {
    assert.throws(() => validateDingTalkSettingsPatch({ DINGTALK_APP_SECRET: 'x\ny' }), /不能包含换行/u)
    assert.throws(() => validateDingTalkSettingsPatch({ NOT_A_KEY: 'x' } as never), /不支持/u)
  })
})
