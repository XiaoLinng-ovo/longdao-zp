import { createManualLoginSession } from './manual-login-session.mjs'

let session, driver, timer, busy = false, ending = false
async function close() {
  if (ending) return
  ending = true
  clearInterval(timer)
  try { await session?.close() }
  catch { console.error('CHANNEL_MANUAL_LOGIN_CLEANUP_UNCONFIRMED'); process.exitCode = 1 }
  finally { if (process.connected) process.disconnect() }
}
process.on('SIGTERM', () => { void close() })
process.on('SIGINT', () => { void close() })
process.on('disconnect', () => { void close() })
process.on('message', async message => {
  if (!session || busy || !Number.isSafeInteger(message?.id)) return
  busy = true
  try {
    if (message.method === 'status') process.send?.({ id: message.id, ...session.status() })
    else if (message.method === 'view') process.send?.({ id: message.id, view: await driver.view() })
    else if (message.method === 'stop') { await close() }
  } catch { if (process.connected) process.send({ id: message.id, error: 'CHANNEL_MANUAL_LOGIN_OPERATION_FAILED' }) }
  finally { busy = false }
})
try {
  if (process.env.NODE_ENV === 'production') throw new Error('CHANNEL_MANUAL_LOGIN_LOCAL_ONLY')
  const args = process.argv.slice(2)
  if (args.length > 1 || args.some(arg => !['--automation-diagnostic', '--native-diagnostic'].includes(arg))) {
    throw new Error('CHANNEL_MANUAL_LOGIN_ARGUMENT_INVALID')
  }
  const nativeDiagnostic = args.includes('--native-diagnostic')
  if (!nativeDiagnostic) {
    const { chromium } = await import('playwright')
    const { createLoginBrowser } = await import('./login-browser.mjs')
    driver = await createLoginBrowser({ chromium, headless: false })
  } else {
    const { createNativeLoginBrowser } = await import('./native-login-browser.mjs')
    driver = await createNativeLoginBrowser()
  }
  if (ending) { await driver.close(); throw new Error('CHANNEL_MANUAL_LOGIN_CANCELLED') }
  session = createManualLoginSession(driver)
  timer = setInterval(async () => {
    if (busy) return
    busy = true
    try {
      await session.expire()
      if (session.isClosed() || driver.isClosed()) await close()
    } catch { await close() }
    finally { busy = false }
  }, 1000)
  const ready = { event: 'manual_login_ready', ...session.status(),
    browserMode: nativeDiagnostic ? 'native_diagnostic_only' : 'persistent_private_profile', pageObserved: !nativeDiagnostic }
  if (process.connected) process.send(ready)
  else console.log(JSON.stringify(ready))
} catch {
  console.error('CHANNEL_MANUAL_LOGIN_FAILED')
  await close()
  process.exitCode = 1
}
