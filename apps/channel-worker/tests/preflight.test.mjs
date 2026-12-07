import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import { checkAesGcm, inspectChannelPrerequisites, runChannelPreflight } from '../src/preflight.mjs'

const config = () => ({ CHANNEL_CREDENTIAL_KEY_BASE64: randomBytes(32).toString('base64'), CHANNEL_CREDENTIAL_KEY_ID: 'test-only' })

test('requires a configured key, but never echoes it or enables platform actions', () => {
  const env = config(), report = inspectChannelPrerequisites(env, '22.3.0')
  assert.equal(report.prerequisitesReady, true)
  assert.equal(report.platformActionsEnabled, false); assert.equal(report.platformAcceptance, 'not_run')
  assert.ok(!JSON.stringify(report).includes(env.CHANNEL_CREDENTIAL_KEY_BASE64))
  assert.equal(inspectChannelPrerequisites({}, '22.3.0').prerequisitesReady, false)
})

test('rejects unsupported versions and noncanonical or incorrectly sized keys', () => {
  for (const version of ['18.20.0', '20.15.0', '21.0.0', '22.2.0']) assert.equal(inspectChannelPrerequisites(config(), version).prerequisitesReady, false)
  for (const key of ['', 'not-base64', randomBytes(16).toString('base64'), config().CHANNEL_CREDENTIAL_KEY_BASE64 + '\n']) {
    assert.equal(inspectChannelPrerequisites({ ...config(), CHANNEL_CREDENTIAL_KEY_BASE64: key }, '22.3.0').prerequisitesReady, false)
  }
})

test('checks encryption without external connections or persistence', () => { assert.equal(checkAesGcm(), true) })

test('dependency failure produces a redacted report without leaking the thrown message', async () => {
  const report = await runChannelPreflight({ env: config(), loadChromium: async () => { throw new Error('secret-url-cookie') } })
  assert.equal(report.prerequisitesReady, false)
  assert.deepEqual(report.checks.find(check => check.name === 'playwright_dependency'), { name: 'playwright_dependency', ok: false })
  assert.ok(!JSON.stringify(report).includes('secret-url-cookie'))
})

test('browser launch is opt-in and prerequisite success is not platform acceptance', async () => {
  const report = await runChannelPreflight({ env: config(), loadChromium: async () => ({ launchPersistentContext() { throw Error('must not launch') } }) })
  assert.equal(report.prerequisitesReady, true); assert.equal(report.platformActionsEnabled, false)
})
