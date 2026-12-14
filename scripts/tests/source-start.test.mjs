import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSource } from '../start-source.mjs'

test('source startup builds shared packages, production API and worker, then web without secrets', async () => {
  const calls = []
  await buildSource({ env: { PATH: 'tooling', PGPASSWORD: 'not-forwarded', OPENAI_API_KEY: 'not-forwarded' }, runCommand: async (command, args, env) => {
    calls.push({ command, args, env })
    assert.equal(env.PGPASSWORD, undefined)
    assert.equal(env.OPENAI_API_KEY, undefined)
  }})
  assert.deepEqual(calls.map(call => call.args), [
    ['--filter', '@smartrecruit-pro/contracts', 'build'],
    ['--filter', '@smartrecruit-pro/object-storage', 'build'],
    ['--filter', '@smartrecruit-pro/resume-intelligence', 'build'],
    ['--filter', '@smartrecruit-pro/enterprise-ai', 'build'],
    ['--filter', '@smartrecruit-pro/api', 'build:production'],
    ['--filter', '@smartrecruit-pro/worker', 'build:production'],
    ['--dir', 'web', 'build'],
  ])
})
