import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { remoteLoginChild } from './remote-login-child.js'

const python = process.env.BOSS_NATIVE_TEST_PYTHON

test('Node RPC client interoperates with the FastAPI platform contract', { skip: !python, timeout: 20000 }, async () => {
  const token = randomBytes(32).toString('hex')
  const server = spawn(python!, ['tests/native_http_fixture.py'], {
    cwd: join(process.cwd(), 'apps/boss-service'), windowsHide: true,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|USERPROFILE|HOME|SYSTEMDRIVE)$/iu.test(key))),
      BOSS_LOCAL_API_TOKEN: token, PYTHONPATH: '.', PYTHONDONTWRITEBYTECODE: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const done = once(server, 'close')
  void done.catch(() => undefined)
  server.stdin.on('error', () => undefined)
  const lines = createInterface({ input: server.stdout })
  try {
    const [line] = await Promise.race([once(lines, 'line'), done.then(() => { throw Error('Fixture exited before startup') }),
      delay(5000, null, { ref: false }).then(() => { throw Error('Fixture startup timeout') })])
    const endpoint = new URL(JSON.parse(line).endpoint)
    const health = new URL('/v1/health', endpoint)
    let unauthorized: Response | undefined
    for (let attempt = 0; attempt < 40 && !unauthorized; attempt++) {
      unauthorized = await fetch(health, { signal: AbortSignal.timeout(300) }).catch(() => undefined)
      if (!unauthorized) await delay(50)
    }
    assert.equal(unauthorized?.status, 401)
    const child = remoteLoginChild(endpoint, token, true)
    const binding = { provider: 'boss', organizationId: randomUUID(), ownerUserId: randomUUID(),
      connectionId: randomUUID(), sessionId: randomUUID(), generation: 1 }
    assert.deepEqual(await child.request('init', { binding, expiresAt: Date.now() + 60_000 }),
      { guidedLoginProtocol: 1, smsLoginProtocol: 1, publicationProtocol: 1 })
    assert.deepEqual(await child.request('view'), { state: 'verification_pending' })
    assert.equal((await child.request('act', { action: { kind: 'verify_login' } }) as { loginVerified: boolean }).loginVerified, true)
    const stopped = await child.request('stop', { capture: true }) as { closed: boolean; accountRef: string }
    assert.equal(stopped.closed, true)
    assert.match(stopped.accountRef, /^platform-[a-f0-9]{48}$/u)
  } finally {
    lines.close()
    server.stdin.end()
    const kill = setTimeout(() => server.kill(), 3000).unref()
    try { await done } finally { clearTimeout(kill) }
  }
})
