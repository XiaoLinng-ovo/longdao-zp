import assert from 'node:assert/strict'
import { test } from 'node:test'
import { platformDiagnostic } from '../src/login-platform-diagnostic.mjs'

const endpoint = 'https://logapi.zhipin.com/dap/api/json'
const event = { eventType: 'dts', dtType: 6, dtTypeDesc: 'Performance', dtEnabled: true }
const request = (body, url = endpoint, method = 'POST') => ({
  url: () => url, method: () => method, postData: () => body,
})

test('passive diagnostic records a fixed detector without identity, URL or arbitrary payload', () => {
  const result = platformDiagnostic(request(JSON.stringify({ distinct_id: 'secret-user',
    events: [{ ...event, href: 'secret-url', user_agent: 'secret-agent', extra: 'secret-data' }] })))
  assert.deepEqual(result, [{ kind: 'platform_diagnostic', detector: 'Performance', type: 6 }])
  assert.equal(JSON.stringify(result).includes('secret'), false)
})

test('diagnostic fails closed for malformed, unrelated, forged and oversized telemetry', () => {
  for (const url of ['https://logapi.zhipin.com.evil.invalid/dap/api/json',
    'http://logapi.zhipin.com/dap/api/json', 'https://user:pass@logapi.zhipin.com/dap/api/json',
    'https://logapi.zhipin.com/other', 'https://logapi.zhipin.com:444/dap/api/json']) {
    assert.deepEqual(platformDiagnostic(request(JSON.stringify({ events: [event] }), url)), [])
  }
  for (const body of [null, '{', 'x'.repeat(65537), '{}', '{"events":{}}',
    JSON.stringify({ events: [null, { ...event, dtType: '6' }, { ...event, dtEnabled: false },
      { ...event, dtType: 100 }, { ...event, dtTypeDesc: 'arbitrary' }, { ...event, eventType: 'other' }] })]) {
    assert.deepEqual(platformDiagnostic(request(body)), [])
  }
  assert.deepEqual(platformDiagnostic(request(JSON.stringify({ events: [event] }), endpoint, 'GET')), [])
  assert.equal(platformDiagnostic(request(JSON.stringify({ events: Array(100).fill(event) }))).length, 32)
  assert.deepEqual(platformDiagnostic({ method() { throw new Error('unavailable') } }), [])
})
