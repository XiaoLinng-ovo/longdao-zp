import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnLoginChild } from './login-child.js'

test('private IPC driver redacts initialization errors and never infers closed from a failed initialization', async () => {
  const child = spawnLoginChild()
  try {
    // Invalid channel is rejected before launch. No platform request or browser is created.
    await assert.rejects(child.request('init', { channel: 'invalid-channel-private-marker' }), error => {
      assert.equal((error as { code?: string }).code, 'CHANNEL_LOGIN_DRIVER_UNAVAILABLE')
      assert.equal((error as Error).message.includes('private-marker'), false)
      return true
    })
    await assert.rejects(child.request('stop'), { code: 'CHANNEL_LOGIN_DRIVER_UNAVAILABLE' })
  } finally { child.abandon() }
})

test('private IPC driver may confirm shutdown only when initialization was never attempted', async () => {
  const child = spawnLoginChild()
  try { assert.deepEqual(await child.request('stop'), { closed: true, storage: null }) }
  finally { child.abandon() }
})
