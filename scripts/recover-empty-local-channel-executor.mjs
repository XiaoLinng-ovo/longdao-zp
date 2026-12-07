import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import { readRuntimeConfig } from './runtime-config.mjs'
import { preparePrivateRecoveryDirectory, writePrivateRecoveryFile } from './private-recovery-files.mjs'
import { loadDatabaseConfig } from '../apps/api/dist/src/db/config.js'

// Restart only an empty, expired local executor. Never terminates a browser or edits a DB claim.
const [sessionId, flag] = process.argv.slice(2)
assert.match(sessionId ?? '', /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/)
assert(flag === undefined || flag === '--apply')
const root = resolve(import.meta.dirname, '..'), env = readRuntimeConfig(root).env
const { target, ...db } = loadDatabaseConfig(env)
assert(['127.0.0.1', 'localhost', '::1', '[::1]'].includes(db.connectionString ? new URL(db.connectionString).hostname : db.host))
const active = JSON.parse(await readFile(join(root, 'logs/runtime/active-release.json'), 'utf8'))
const require = createRequire(join(active.directory, 'package.json'))
const { Pool } = createRequire(join(active.directory, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...db, max: 1 })
const home = join(process.env.LOCALAPPDATA || homedir(), 'SmartRecruit', 'pm2')
const pm2 = new (require('pm2').custom)({ pm2_home: home })
const call = (method, ...args) => new Promise((yes, no) => pm2[method](...args, (error, value) => error ? no(error) : yes(value)))
try {
  const claims = (await pool.query('SELECT session_id,state,expires_at,expires_at<clock_timestamp() AS expired FROM public.channel_login_runtime_claims')).rows
  assert.equal(claims.length, 1); assert.equal(claims[0].session_id, sessionId)
  assert.equal(claims[0].expired, true); assert.equal(claims[0].state, 'recovery_required')
  const token = (await readFile(join(root, 'logs/runtime/channel-secrets/executor-token'), 'utf8')).trim()
  const response = await fetch('http://127.0.0.1:4010/health', { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000) })
  assert.equal(response.status, 200)
  const health = await response.json()
  assert.equal(health.service, 'smartrecruit-channel-desktop'); assert.equal(health.sessions, 1)
  const docker = await promisify(execFile)('D:/docker/resources/bin/docker.exe', ['ps', '-a', '--filter', 'label=smartrecruit.role=channel-login', '--format', '{{.ID}}'], { windowsHide: true, timeout: 15000 })
  assert.equal(docker.stdout.trim(), '', 'Refuse to restart while any channel container remains')
  await call('connect')
  const processes = await call('list')
  assert(!processes.some(p => p.pm2_env.pm_exec_path && resolve(p.pm2_env.pm_exec_path) === join(root, 'scripts/runtime-role.mjs') && p.pm2_env.status === 'online'), 'Stop main runtime first')
  const executor = processes.find(p => p.name === 'smartrecruit-local-channel-executor')
  assert(executor); assert.equal(resolve(executor.pm2_env.pm_exec_path), join(root, 'scripts/local-channel-executor-entry.mjs'))
  const evidence = { checkedAt: new Date().toISOString(), sessionId, claims, health, noContainers: true, mainStopped: true, executorId: executor.pm_id }
  if (flag === '--apply') {
    const audit = join(root, 'logs/runtime/empty-executor-recovery-' + Date.now())
    await preparePrivateRecoveryDirectory(audit)
    await writePrivateRecoveryFile(join(audit, 'before.json'), JSON.stringify(evidence, null, 2) + '\n')
    await call('restart', executor.pm_id)
    await writePrivateRecoveryFile(join(audit, 'result.json'), JSON.stringify({ restarted: true, databaseUnchanged: true, audit }) + '\n')
    console.log(JSON.stringify({ restarted: true, databaseUnchanged: true, audit }))
  } else console.log(JSON.stringify({ dryRun: true, ...evidence }))
} finally { pm2.disconnect(); await pool.end() }
