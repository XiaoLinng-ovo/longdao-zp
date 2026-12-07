import { createLoginBrowser } from './login-browser.mjs'

let driver, busy = false, closing = false, initializationAttempted = false
const watchdog = setTimeout(() => { void shutdown() }, 11 * 60_000)
watchdog.unref()
async function shutdown() {
  if (closing) return
  closing = true
  try { await driver?.close() } catch { /* Preserve the database claim on uncertain cleanup. */ }
  process.disconnect?.()
}
process.on('disconnect', () => { void shutdown() })
process.on('SIGTERM', () => { void shutdown() })
process.on('message', async message => {
  if (!message || !Number.isSafeInteger(message.id) || busy || closing) return
  busy = true
  const reply = data => { if (process.connected) process.send({ id: message.id, ...data }) }
  try {
    if (message.method === 'init' && !driver) {
      if (initializationAttempted) throw new Error('CHANNEL_INIT_ALREADY_ATTEMPTED')
      initializationAttempted = true
      const { chromium } = await import('playwright')
      driver = await createLoginBrowser({ chromium, channel: message.channel, storageState: message.storageState })
      reply({ ok: true, value: null })
    } else if (message.method === 'view' && driver) reply({ ok: true, value: await driver.view() })
    else if (message.method === 'capture' && driver) reply({ ok: true, value: { storage: await driver.capture() } })
    else if (message.method === 'act' && driver) { await driver.act(message.action); reply({ ok: true, value: null }) }
    else if (message.method === 'stop') {
      if (initializationAttempted && !driver) throw new Error('CHANNEL_BROWSER_CLOSE_UNCONFIRMED')
      const storage = await driver?.close(message.capture === true) ?? null
      driver = undefined; closing = true
      reply({ ok: true, value: { closed: true, storage } })
      process.disconnect?.()
    } else reply({ ok: false })
  } catch { reply({ ok: false }) }
  finally { busy = false }
})
