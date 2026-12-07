// A separate local acceptance app. Never reads .env or connects to the business database.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { projectRoot as root, startIsolatedPostgres } from './isolated-environment.mjs'
import { ephemeralLoopbackPort } from './isolated-browser-ingress.mjs'

assert.ok(process.argv[2], 'Explicit isolated PostgreSQL bin directory required')
const desktop = Object.fromEntries(['CHANNEL_DESKTOP_DOCKER', 'CHANNEL_DESKTOP_IMAGE', 'CHANNEL_DESKTOP_PROXY']
  .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []))
const instance = await startIsolatedPostgres(process.argv[2])
for (const key of Object.keys(process.env)) delete process.env[key]
Object.assign(process.env, instance.env, desktop, { SMARTRECRUIT_MANAGED_ENV: '1',
  CHANNEL_CONNECTION_MANAGEMENT: 'on', CHANNEL_BROWSER_LOGIN_PILOT: 'on', CHANNEL_LOGIN_CAPACITY: '2',
  CHANNEL_CREDENTIAL_KEY_ID: 'local-pilot', CHANNEL_CREDENTIAL_KEY_BASE64: randomBytes(32).toString('base64') })
const require = createRequire(join(root, 'apps/api/package.json'))
const { Pool } = require('pg')
const load = name => import(pathToFileURL(join(root, 'apps/api/dist/src', name + '.js')).href)
const admin = new Pool(instance.connection)
let pool, api, web, stopping = false
async function stop() {
  if (stopping) return
  stopping = true
  clearTimeout(lifetime)
  process.stdin.pause()
  try { await web?.close() } finally {
    try { await api?.closeAsync() } finally {
      await pool?.end()
      await admin.end()
      await instance.stop()
    }
  }
}
const lifetime = setTimeout(() => { void stop() }, 45 * 60_000)
process.once('SIGINT', () => { void stop() })
process.once('SIGTERM', () => { void stop() })
process.stdin.setEncoding('utf8')
process.stdin.on('data', command => { if (command.trim() === 'stop') void stop() })
try {
  assert.match(instance.database, /^closure_verify_[a-f0-9]{32}$/)
  await admin.query('CREATE DATABASE "' + instance.database + '"')
  pool = new Pool({ ...instance.connection, database: instance.database, max: 4 })
  const { runMigrations } = await load('db/migrations')
  await runMigrations(pool, join(root, 'db/migrations'))
  const { hashPassword } = await load('auth/password')
  const organizationId = randomUUID(), userId = randomUUID()
  const email = 'desktop-pilot@example.invalid', password = 'Local-Pilot-2026!'
  await pool.query("INSERT INTO public.organizations(id,name,kind,service_status) VALUES($1,'Desktop login acceptance','test','enabled')", [organizationId])
  await pool.query('INSERT INTO public.users(id,email,display_name,password_hash,is_active) VALUES($1,$2,$3,$4,true)',
    [userId, email, 'Desktop pilot HR', await hashPassword(password)])
  await pool.query("INSERT INTO public.organization_members(organization_id,user_id,role,business_role) VALUES($1,$2,'owner','recruiter')", [organizationId, userId])
  await pool.query('SELECT public.initialize_organization_schema($1)', [organizationId])
  const { ChannelFoundationStore } = await load('integrations/channels/automation/foundation-store')
  await new ChannelFoundationStore(pool, organizationId, userId).createConnection('boss', 'Local desktop login acceptance')
  const { loadConfig } = await load('config'), { startServer } = await load('server')
  api = await startServer(loadConfig({ NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '0' }))
  const address = api.address()
  assert.ok(address && typeof address !== 'string')
  const port = await ephemeralLoopbackPort()
  // Different loopback host prevents the pilot cookie from replacing the live app cookie.
  const origin = `http://127.0.0.2:${port}`
  process.env.ALLOWED_ORIGINS = origin
  const webRequire = createRequire(join(root, 'web/package.json'))
  const { createServer } = await import(pathToFileURL(webRequire.resolve('vite')).href)
  web = await createServer({ root: join(root, 'web'), configFile: join(root, 'web/vite.config.ts'),
    server: { host: '127.0.0.2', port, strictPort: true, proxy: {
      '/api': { target: `http://127.0.0.1:${address.port}`, xfwd: true },
    } } })
  await web.listen()
  const status = { origin, page: origin + '/channel-connections', email, password,
    expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(), database: instance.database,
    directory: instance.directory, productionTouched: false, keyLifetime: 'this pilot process only' }
  await writeFile(join(instance.directory, 'pilot-status.json'), JSON.stringify(status, null, 2))
  console.log(JSON.stringify(status))
} catch (error) {
  console.error('Local desktop login acceptance startup failed', error?.code ?? error?.message)
  await stop()
  process.exitCode = 1
}
