import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createManualLoginSession } from '../src/manual-login-session.mjs'

test('manual login waits through inactivity, blank navigation and employer navigation until explicit close', async () => {
  let now = 0, state = 'waiting_login', closes = 0
  const session = createManualLoginSession({ status: () => state, async close() { closes++ } }, { now: () => now })
  now = 180_001; await session.expire(); assert.equal(closes, 0)
  state = 'page_unavailable'; await session.expire(); assert.equal(closes, 0)
  state = 'verification_pending'; await session.expire(); assert.equal(closes, 0)
  state = 'closed'; await session.expire(); assert.equal(closes, 0)
  assert.equal(session.isClosed(), false)
  assert.equal(session.status().authenticated, false)
  await session.close(); await session.close(); assert.equal(closes, 1)
})
test('manual login closes at its disclosed hard expiry', async () => {
  let now = 0, closes = 0
  const session = createManualLoginSession({ status: () => 'waiting_login', async close() { closes++ } }, { now: () => now })
  now = 600_000; await session.expire(); assert.equal(closes, 1)
  assert.equal(session.status().state, 'closed')
})
