import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { systemSettingFields, systemSettingGroups, validateSystemSetting, validateSystemSettingDependencies } from '@smartrecruit-pro/contracts'

describe('shared system setting schema', () => {
  it('has unique keys, valid Chinese groups and complete numeric bounds', () => {
    assert.equal(new Set(systemSettingFields.map(field => field.key)).size, systemSettingFields.length)
    for (const field of systemSettingFields) {
      assert.ok(systemSettingGroups.some(group => group.id === field.group))
      assert.match(field.label, /[\u4e00-\u9fff]/)
      if (field.kind === 'integer') {
        assert.equal(validateSystemSetting(field.key, field.min), undefined)
        assert.equal(validateSystemSetting(field.key, field.max), undefined)
        for (const value of [field.min! - 1, field.max! + 1, 1.5, '', null, NaN, Infinity, String(field.min)]) {
          assert.ok(validateSystemSetting(field.key, value), field.key + ': ' + value)
        }
      }
      if (field.kind === 'boolean') {
        assert.equal(validateSystemSetting(field.key, false), undefined)
        assert.equal(validateSystemSetting(field.key, true), undefined)
        for (const value of ['true', 'false', 1, 0, null]) assert.ok(validateSystemSetting(field.key, value))
      }
    }
  })
  it('checks URL protocols, credentials, fragments and required address', () => {
    const key = 'runtime.ocr_service_url'
    for (const value of ['http://ocr:8090', 'https://ocr.example.com/v1', 'http://127.0.0.1:8090']) assert.equal(validateSystemSetting(key, value), undefined)
    for (const value of ['', 'ocr:8090', 'file:///tmp', 'javascript:alert(1)', 'https://user:pass@example.com', 'http://ocr/#fragment', ' http://ocr']) assert.ok(validateSystemSetting(key, value))
  })
  it('validates list fields and preserves text without JSON guessing', () => {
    assert.equal(validateSystemSetting('runtime.auth_mfa_exempt_emails', 'a@example.com, b@example.com'), undefined)
    assert.ok(validateSystemSetting('runtime.auth_mfa_exempt_emails', 'a@example.com,'))
    for (const value of ['', '*', '11111111-1111-4111-8111-111111111111']) assert.equal(validateSystemSetting('runtime.semantic_role_review_organizations', value), undefined)
    assert.ok(validateSystemSetting('runtime.semantic_role_review_organizations', 'not-an-id'))
    assert.equal(validateSystemSetting('runtime.turnstile_site_key', '123'), undefined)
    assert.ok(validateSystemSetting('runtime.turnstile_site_key', 123))
    assert.ok(validateSystemSetting('runtime.turnstile_site_key', 'a'.repeat(4097)))
  })
  it('applies dependent constraints only when their related keys are changed', () => {
    const snapshot = { 'runtime.worker.poll_postgres': true, 'runtime.worker.lease_duration_ms': 1000, 'runtime.turnstile_enabled': true, 'runtime.turnstile_site_key': '' }
    assert.deepEqual(validateSystemSettingDependencies(snapshot, ['runtime.idempotency_enabled']), {})
    assert.equal(Object.keys(validateSystemSettingDependencies(snapshot, Object.keys(snapshot))).length, 2)
    assert.deepEqual(validateSystemSettingDependencies({ ...snapshot, 'runtime.worker.poll_postgres': false, 'runtime.turnstile_enabled': false }, Object.keys(snapshot)), {})
  })
})
