import { chromium } from 'playwright'
import { createLoginBrowser } from './login-browser.mjs'
import { traceLoginNavigation } from './login-navigation-trace.mjs'
import { platformDiagnostic } from './login-platform-diagnostic.mjs'

// Diagnostic only: fixed entry point and fresh profile; never exports credentials or page content.
const args = process.argv.slice(2)
if (args.some(arg => !['--headed', '--platform-network', '--trace-history'].includes(arg)) || new Set(args).size !== args.length) {
  console.error('Usage: node src/login-probe.mjs [--headed] [--platform-network] [--trace-history]')
  process.exitCode = 1
} else {
  const events = []
  const safeUrl = value => {
    if (value === 'about:blank') return value
    try { const url = new URL(value); return url.protocol === 'https:' ? url.origin + url.pathname : url.protocol }
    catch { return 'invalid' }
  }
  let driver, page, stopTrace, stage = 'launch_or_navigation'
  try {
    driver = await createLoginBrowser({ chromium, headless: !args.includes('--headed'),
      diagnosticNetwork: args.includes('--platform-network'), setupTestContext: async context => {
      context.on('request', request => {
        for (const event of platformDiagnostic(request)) {
          if (events.length < 100) events.push(event)
        }
      })
      context.on('requestfailed', request => {
        if (events.length < 100) events.push({ kind: 'request_failed', url: safeUrl(request.url()) })
      })
      const observePage = created => {
        if (page && page !== created) return
        page = created
        page.on('framenavigated', frame => {
          if (frame === page.mainFrame() && events.length < 100) events.push({ kind: 'navigation', url: safeUrl(frame.url()) })
        })
      }
      context.on('page', observePage)
      for (const existing of context.pages()) observePage(existing)
      if (args.includes('--trace-history')) {
        page ??= await context.newPage()
        stopTrace = await traceLoginNavigation(context, page, event => {
          if (events.length < 100) events.push({ ...event, frames: event.frames.map(frame => ({ ...frame, url: safeUrl(frame.url) })) })
        })
      }
    } })
    stage = 'observe'
    const observations = []
    for (let step = 0; step < 6; step++) {
      await page.waitForTimeout(2000)
      const view = await driver.view()
      observations.push({ second: (step + 1) * 2, state: view.state, url: safeUrl(page.url()), hasFrame: Boolean(view.frame) })
      if (view.state !== 'waiting_login') break
    }
    let navigationHistory = null
    const diagnostics = await page.context().newCDPSession(page)
    try {
      const history = await diagnostics.send('Page.getNavigationHistory')
      navigationHistory = { currentIndex: history.currentIndex, entryCount: history.entries.length,
        entries: history.entries.slice(0, 20).map(entry => ({ url: safeUrl(entry.url), transition: entry.transitionType })),
        returnedToInitialPage: history.currentIndex === 0 && history.entries[0]?.url === 'about:blank'
          && history.entries.slice(1).some(entry => entry.url.startsWith('https://www.zhipin.com/web/user/')) }
    } finally { await diagnostics.detach() }
    console.log(JSON.stringify({ mode: args.includes('--headed') ? 'headed' : 'headless',
      sessionMode: 'persistent_private_profile', networkMode: args.includes('--platform-network') ? 'platform_default_diagnostic' : 'restricted',
      observations, events, navigationHistory,
      authenticated: false, note: 'A login-page frame alone does not verify login readiness or authentication.' }))
    if (['closed', 'page_unavailable'].includes(observations.at(-1)?.state)) process.exitCode = 2
  } catch (error) {
    // Keep raw browser errors private: they may include tokens or page data.
    console.error(JSON.stringify({ code: 'CHANNEL_LOGIN_PROBE_FAILED', stage,
      category: /out of memory|allocat|resource/i.test(String(error)) ? 'resource_failure'
        : /timeout/i.test(String(error)) ? 'timeout' : 'browser_failure' }))
    process.exitCode = 1
  } finally { await stopTrace?.(); await driver?.close() }
}
