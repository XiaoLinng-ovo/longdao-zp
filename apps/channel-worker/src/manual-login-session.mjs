// No URL polling, reload or auto-close on navigation. Only cancellation and a hard expiry end this session.
export function createManualLoginSession(driver, { now = Date.now, durationMs = 600_000 } = {}) {
  const expiresAt = now() + durationMs
  let closed = false
  return {
    isClosed() { return closed },
    status() { return { state: closed ? 'closed' : driver.status(), expiresAt: new Date(expiresAt).toISOString(), authenticated: false } },
    async expire() { if (now() >= expiresAt) await this.close() },
    async close() { if (!closed) { await driver.close(); closed = true } },
  }
}
