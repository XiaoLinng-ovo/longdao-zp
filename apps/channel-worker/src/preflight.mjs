import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const supportedNode = version => {
  const [major, minor] = version.split('.').map(Number)
  return (major === 20 && minor >= 16) || (major === 22 && minor >= 3) || major > 22
}

export function inspectChannelPrerequisites(env = process.env, nodeVersion = process.versions.node) {
  const key = env.CHANNEL_CREDENTIAL_KEY_BASE64 ?? ''
  const decoded = Buffer.from(key.length === 44 ? key : '', 'base64')
  const validKey = decoded.length === 32 && decoded.toString('base64') === key
  decoded.fill(0)
  const checks = [
    { name: 'node_version', ok: supportedNode(nodeVersion) },
    { name: 'credential_key', ok: validKey },
    { name: 'credential_key_id', ok: /^[A-Za-z0-9_-]{1,64}$/.test(env.CHANNEL_CREDENTIAL_KEY_ID ?? '') },
  ]
  return { checks, prerequisitesReady: checks.every(check => check.ok), platformAcceptance: 'not_run', platformActionsEnabled: false }
}

export function checkAesGcm() {
  const key = randomBytes(32), iv = randomBytes(12), plaintext = randomBytes(64), aad = Buffer.from('channel-preflight')
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aad)
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAAD(aad); decipher.setAuthTag(cipher.getAuthTag())
    const restored = Buffer.concat([decipher.update(encrypted), decipher.final()])
    return restored.equals(plaintext)
  } finally { key.fill(0); plaintext.fill(0) }
}

// Uses only intercepted synthetic content. It never visits BOSS or uses real credentials.
export async function smokeChannelBrowser(chromium, { channel = 'chrome' } = {}) {
  if (!['chrome', 'msedge', 'chromium'].includes(channel)) throw new Error('CHANNEL_BROWSER_CHANNEL_INVALID')
  const parent = await realpath(tmpdir())
  const directory = await mkdtemp(resolve(parent, 'smartrecruit-channel-preflight-'))
  const canonical = await realpath(directory)
  if (dirname(canonical) !== parent || !basename(canonical).startsWith('smartrecruit-channel-preflight-')) throw new Error('CHANNEL_PREFLIGHT_PATH_INVALID')
  const origin = 'https://channel-preflight.invalid'
  const marker = randomUUID()
  let context
  try {
    const launch = async () => {
      context = await chromium.launchPersistentContext(canonical, {
        ...(channel === 'chromium' ? {} : { channel }), headless: true, chromiumSandbox: true,
        serviceWorkers: 'block', timeout: 30_000,
      })
      await context.route('**/*', route => route.request().url() === origin + '/'
        ? route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>Channel preflight</title><p>Local persistence check</p>' })
        : route.abort())
      const page = context.pages()[0] ?? await context.newPage()
      await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 10_000 })
      return page
    }
    const first = await launch()
    await first.evaluate(value => localStorage.setItem('channel-preflight', value), marker)
    await context.close(); context = undefined
    const second = await launch()
    if (await second.evaluate(() => localStorage.getItem('channel-preflight')) !== marker) throw new Error('CHANNEL_PROFILE_RESTORE_FAILED')
    return { browserStarted: true, syntheticProfileRestored: true, bossSessionRestored: 'not_tested' }
  } finally {
    // Never remove a profile while its owning browser may still be alive.
    if (context) await context.close()
    if (await realpath(directory) !== canonical || dirname(canonical) !== parent) throw new Error('CHANNEL_PREFLIGHT_PATH_CHANGED')
    await rm(canonical, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

export async function runChannelPreflight({ env = process.env, browserSmoke = false, loadChromium = async () => (await import('playwright')).chromium } = {}) {
  const report = inspectChannelPrerequisites(env)
  report.checks.push({ name: 'aes_gcm', ok: checkAesGcm() })
  let chromium
  try { chromium = await loadChromium(); report.checks.push({ name: 'playwright_dependency', ok: true }) }
  catch { report.checks.push({ name: 'playwright_dependency', ok: false }) }
  if (browserSmoke) {
    if (chromium) {
      try {
        report.browser = await smokeChannelBrowser(chromium, { channel: env.CHANNEL_BROWSER_CHANNEL ?? 'chrome' })
        report.checks.push({ name: 'synthetic_browser_restore', ok: true })
      } catch {
        // Browser exceptions may contain paths or secrets. Keep diagnostics bounded and non-sensitive.
        report.checks.push({ name: 'synthetic_browser_restore', ok: false })
      }
    } else report.checks.push({ name: 'synthetic_browser_restore', ok: false })
  }
  report.prerequisitesReady = report.checks.every(check => check.ok)
  return report
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2)
  if (args.some(arg => arg !== '--browser-smoke') || args.length > 1) {
    console.error('Usage: node src/preflight.mjs [--browser-smoke]'); process.exitCode = 2
  } else {
    try {
      const report = await runChannelPreflight({ browserSmoke: args.includes('--browser-smoke') })
      console.log(JSON.stringify(report, null, 2))
      if (!report.prerequisitesReady) process.exitCode = 1
    } catch { console.error('CHANNEL_PREFLIGHT_FAILED'); process.exitCode = 1 }
  }
}
