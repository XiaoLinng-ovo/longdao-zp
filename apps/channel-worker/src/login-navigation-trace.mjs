// Diagnostic only: observe call sites without replacing history or platform scripts.
export async function traceLoginNavigation(context, page, record) {
  const session = await context.newCDPSession(page)
  const scripts = new Map()
  const historyBreakpoints = new Map()
  let stopped = false, lastPause = 0
  session.on('Debugger.scriptParsed', script => {
    if (scripts.size < 2000) scripts.set(script.scriptId, script.url)
  })
  session.on('Debugger.paused', event => {
    lastPause = Date.now()
    try {
      const method = event.hitBreakpoints?.map(id => historyBreakpoints.get(id)).find(Boolean)
      if (!stopped && method) record({ kind: 'navigation_call', method, frames: event.callFrames.slice(0, 10).map(frame => ({
        functionName: /^[A-Za-z0-9_.$]{0,100}$/.test(frame.functionName) ? frame.functionName : 'anonymous',
        url: scripts.get(frame.location.scriptId) || frame.url || '',
        line: frame.location.lineNumber + 1,
      })) })
    } finally { void session.send('Debugger.resume').catch(() => undefined) }
  })
  try {
    await session.send('Debugger.enable')
    await session.send('Runtime.enable')
    const install = async () => {
      for (const name of ['back', 'go']) {
        const { result } = await session.send('Runtime.evaluate', { expression: 'history.' + name, silent: true })
        if (result.objectId) {
          const { breakpointId } = await session.send('Debugger.setBreakpointOnFunctionCall', { objectId: result.objectId })
          historyBreakpoints.set(breakpointId, 'history.' + name)
        }
      }
    }
    await install()
    session.on('Runtime.executionContextCreated', event => {
      if (!stopped && event.context.auxData?.isDefault) void install().catch(() => undefined)
    })
    // Do not leave a page suspended by its own debugger statements.
    const timer = setInterval(() => {
      if (Date.now() - lastPause > 1000) void session.send('Debugger.resume').catch(() => undefined)
    }, 500)
    timer.unref()
    return async () => {
      stopped = true
      clearInterval(timer)
      await session.send('Debugger.disable').catch(() => undefined)
      await session.detach().catch(() => undefined)
    }
  } catch (error) {
    await session.send('Debugger.disable').catch(() => undefined)
    await session.detach().catch(() => undefined)
    throw error
  }
}
