import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readSystemSetting } from './platform-runtime-settings.js'

test('required runtime settings reject missing rows and invalid types instead of falling back', async () => {
  const read = (rows: unknown[], expected: boolean | number) => readSystemSetting({ query: async () => ({ rows }) }, 'runtime.required', expected)
  await assert.rejects(read([], true), { code: 'RUNTIME_SETTING_MISSING' })
  for (const value of [null, 'true', 1, {}, []]) {
    await assert.rejects(read([{ value }], true), { code: 'RUNTIME_SETTING_INVALID' })
  }
  await assert.rejects(read([{ value: NaN }], 1), { code: 'RUNTIME_SETTING_INVALID' })
  assert.equal(await read([{ value: false }], true), false)
  assert.equal(await read([{ value: 0 }], 1), 0)
})
