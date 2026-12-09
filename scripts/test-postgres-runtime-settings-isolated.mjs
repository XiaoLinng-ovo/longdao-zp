import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { startIsolatedPostgres, projectRoot, isolatedEnvironment } from './isolated-environment.mjs'

const require = createRequire(join(projectRoot, 'apps/api/package.json'))
const { Pool } = require('pg')
const load = path => import(pathToFileURL(join(projectRoot, path)).href)
const execute = promisify(execFile)

async function child(role) {
  assert.equal(process.env.ENV_FILE_PATH, undefined)
  await assert.rejects(access(join(process.cwd(), '.env')), { code: 'ENOENT' })
  if (process.env.CONTAINER_CONFIG_ACCEPTANCE === 'true') {
    for (const path of ['.env', 'apps/api/dist/src/env.js', 'apps/api/dist/src/admin/env-file.js', 'apps/worker/dist/src/env.js']) {
      await assert.rejects(access(join(projectRoot, path)), { code: 'ENOENT' })
    }
  }
  const guard = process.env.CONTAINER_CONFIG_ACCEPTANCE === 'true' ? undefined
    : require(join(projectRoot, 'scripts/isolated-network-guard.cjs'))
  const pool = new Pool({ max: 4 })
  try {
    const { PlatformRuntimeSettingsStore } = await load('apps/api/dist/src/admin/platform-runtime-settings.js')
    const { loadAuthSecurityPolicy } = await load('apps/api/dist/src/auth/security-policy.js')
    const saved = await new PlatformRuntimeSettingsStore(pool).get('smtp')
    assert.equal(saved.SMTP_HOST, 'smtp.acceptance.invalid')
    assert.equal(saved.SMTP_PASSWORD, 'isolated-secret')
    const policy = await loadAuthSecurityPolicy(pool)
    assert.equal(policy.mfaRequired, true)
    assert.equal(policy.turnstile.secretKey, 'isolated-turnstile-secret')
    const { readSystemSetting } = await load('apps/api/dist/src/admin/platform-runtime-settings.js')
    assert.equal(await readSystemSetting(pool, 'runtime.payment_bill_auto_enabled', true), false)
    if (role === 'api') {
      const { startServer } = await load('apps/api/dist/src/server.js')
      const { loadConfig } = await load('apps/api/dist/src/config.js')
      const server = await startServer(loadConfig({ ...process.env, HOST: '127.0.0.1', PORT: '0' }))
      try {
        const { port } = server.address()
        guard?.allowLoopbackPort(port)
        const result = await fetch(`http://127.0.0.1:${port}/api/v1/auth/security-config`)
        assert.equal(result.status, 200)
        const body = await result.json()
        assert.equal(body.data.adminMfaRequired, true)
        assert.equal(body.data.turnstileSiteKey, 'isolated-site')
        assert.equal(JSON.stringify(body).includes('isolated-turnstile-secret'), false)
      } finally { await server.closeAsync() }
    } else {
      const { loadConfig, loadWorkerRuntimeConfig } = await load('apps/worker/dist/src/config.js')
      const { startWorker } = await load('apps/worker/dist/src/worker.js')
      const { loadSharedAnalysisBudgetFromPostgres } = await load('apps/worker/dist/src/db/shared-analysis-budget.js')
      const config = await loadWorkerRuntimeConfig(pool, loadConfig())
      assert.equal(config.concurrency, 5)
      assert.equal(config.pollPostgres, false)
      const runtime = await startWorker({ ...config, healthPort: 0 }, { pool,
        sharedBudget: await loadSharedAnalysisBudgetFromPostgres(pool) })
      await runtime.close()
    }
    console.log(JSON.stringify({ role, passed: true, envFile: false }))
  } finally { await pool.end() }
}

async function startContainerPostgres() {
  const suffix = randomUUID().replaceAll('-', ''), name = 'config_acceptance_' + suffix
  const directory = await mkdtemp(join(projectRoot, 'tmp/config_container_'))
  const password = randomBytes(32).toString('base64url')
  const docker = async args => (await execute('docker', args, { env: isolatedEnvironment({ POSTGRES_PASSWORD: password }),
    windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024 })).stdout.trim()
  let network = false, container = false
  const stop = async () => {
    if (container) {
      const labels = JSON.parse(await docker(['inspect', '--format', '{{json .Config.Labels}}', name]))
      assert.equal(labels['smartrecruit.config-acceptance'], suffix)
      await docker(['rm', '--force', '--volumes', name]); container = false
    }
    if (network) {
      const labels = JSON.parse(await docker(['network', 'inspect', '--format', '{{json .Labels}}', name]))
      assert.equal(labels['smartrecruit.config-acceptance'], suffix)
      await docker(['network', 'rm', name]); network = false
    }
  }
  try {
    await docker(['network', 'create', '--label', 'smartrecruit.config-acceptance=' + suffix, name]); network = true
    await docker(['run', '-d', '--name', name, '--network', name, '--label', 'smartrecruit.config-acceptance=' + suffix,
      '-p', '127.0.0.1::5432', '-e', 'POSTGRES_USER=closure_owner', '-e', 'POSTGRES_PASSWORD', 'postgres:17-alpine']); container = true
    const port = Number((await docker(['port', name, '5432/tcp'])).split(':').at(-1))
    let ready = false
    for (let attempt = 0; attempt < 120; attempt++) {
      try { await docker(['exec', name, 'pg_isready', '-h', '127.0.0.1', '-U', 'closure_owner']); ready = true; break }
      catch { await new Promise(resolve => setTimeout(resolve, 500)) }
    }
    assert.equal(ready, true, 'Isolated container PostgreSQL did not become ready')
    const database = 'closure_verify_' + suffix
    return { directory, database, network: name, postgresHost: name, stop,
      connection: { host: '127.0.0.1', port, user: 'closure_owner', password, database: 'postgres', max: 2 },
      env: isolatedEnvironment({ PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'closure_owner', PGPASSWORD: password,
        PGDATABASE: database, ISOLATED_TEST_CLUSTER: 'closure_' + suffix, ISOLATED_ALLOWED_PORTS: String(port),
        RECRUITING_QUARANTINE_ROOT: join(directory, 'storage'), INTERVIEW_STORAGE_ROOT: join(directory, 'interviews') }) }
  } catch (error) { await stop(); throw error }
}

async function acceptance(binDirectory, image) {
  const instance = image ? await startContainerPostgres() : await startIsolatedPostgres(binDirectory)
  const env = { ...instance.env, AI_CONFIG_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    AUTH_OTP_HMAC_SECRET: randomBytes(48).toString('base64'), AUTH_MFA_ENCRYPTION_KEY: randomBytes(48).toString('base64') }
  delete env.ENV_FILE_PATH
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env, env)
  require(join(projectRoot, 'scripts/isolated-network-guard.cjs'))
  const admin = new Pool(instance.connection)
  let pool
  const checks = []
  try {
    await admin.query(`CREATE DATABASE "${instance.database}"`)
    pool = new Pool({ ...instance.connection, database: instance.database, max: 4 })
    const { runMigrations } = await load('apps/api/dist/src/db/migrations.js')
    const migrated = await runMigrations(pool, join(projectRoot, 'db/migrations'))
    assert.equal(migrated.applied.length + migrated.alreadyApplied.length, 130)
    checks.push('130 migrations on a new isolated database')
    const actor = randomUUID()
    await pool.query('INSERT INTO public.users(id,email,display_name,is_active) VALUES($1,$2,$3,true)',
      [actor, 'config-acceptance@example.invalid', 'Configuration acceptance'])
    const { AdminService } = await load('apps/api/dist/src/admin/service.js')
    const { PlatformRuntimeSettingsStore } = await load('apps/api/dist/src/admin/platform-runtime-settings.js')
    const service = new AdminService(pool), store = new PlatformRuntimeSettingsStore(pool)
    const { validateSystemSetting } = await load('packages/contracts/dist/index.js')
    for (const [key, value] of Object.entries(await service.getSettings())) {
      assert.equal(validateSystemSetting(key, value), undefined, key)
    }
    const auditBefore = (await pool.query("SELECT count(*) FROM public.audit_logs WHERE action='admin.settings.update'")).rows[0].count
    await assert.rejects(service.updateSettings({ 'runtime.worker.concurrency': '5' }, actor), /必须为/)
    await assert.rejects(service.updateSettings({ 'runtime.worker.concurrency': 5, 'runtime.worker.lease_duration_ms': 1000 }, actor), /不能少于/)
    await assert.rejects(service.updateSettings({ 'runtime.turnstile_enabled': true, 'runtime.turnstile_site_key': 'site-key' }, actor), /服务端密钥/)
    assert.equal((await service.getSettings())['runtime.turnstile_enabled'], false)
    assert.equal((await service.getSettings())['runtime.worker.concurrency'], 3)
    assert.equal((await service.getSettings())['runtime.worker.lease_duration_ms'], 360000)
    assert.equal((await pool.query("SELECT count(*) FROM public.audit_logs WHERE action='admin.settings.update'")).rows[0].count, auditBefore)
    checks.push('typed defaults validate; invalid settings and dependent settings leave no changes or audit records')
    await store.update('smtp', { SMTP_HOST: 'smtp.acceptance.invalid', SMTP_PASSWORD: 'isolated-secret' }, ['SMTP_PASSWORD'], actor)
    const raw = (await pool.query("SELECT value FROM public.system_settings WHERE key='platform_runtime:smtp'")).rows[0].value
    assert.equal(JSON.stringify(raw).includes('isolated-secret'), false)
    assert.equal(typeof raw.secrets_ciphertext, 'string')
    assert.equal(Number((await pool.query("SELECT count(*) FROM public.platform_audit_logs WHERE action='admin.smtp.update'")).rows[0].count), 1)
    checks.push('encrypted configuration and audit committed together')

    await pool.query("ALTER TABLE public.platform_audit_logs ADD CONSTRAINT acceptance_reject_audit CHECK(action <> 'admin.smtp.update') NOT VALID")
    await assert.rejects(store.update('smtp', { SMTP_HOST: 'must-rollback.invalid' }, [], actor))
    assert.equal((await store.get('smtp')).SMTP_HOST, 'smtp.acceptance.invalid')
    await pool.query('ALTER TABLE public.platform_audit_logs DROP CONSTRAINT acceptance_reject_audit')
    await pool.query("ALTER TABLE public.audit_logs ADD CONSTRAINT acceptance_reject_audit CHECK(action <> 'admin.settings.update') NOT VALID")
    await assert.rejects(service.updateSettings({ 'runtime.worker.concurrency': 9 }, actor))
    assert.equal((await service.getSettings())['runtime.worker.concurrency'], 3)
    await pool.query('ALTER TABLE public.audit_logs DROP CONSTRAINT acceptance_reject_audit')
    checks.push('audit failures roll back both dedicated and generic settings')

    const transactionalOnly = { connect: () => pool.connect(), query: async () => { throw new Error('post-commit read unavailable') } }
    const result = await new AdminService(transactionalOnly).updateSettings({ 'runtime.worker.concurrency': 5 }, actor)
    assert.equal(result['runtime.worker.concurrency'], 5)
    checks.push('save response needs no post-commit database read')
    await service.updateAuthSecuritySettings({ TURNSTILE_SECRET_KEY: 'isolated-turnstile-secret' }, actor)
    const policies = { 'runtime.auth_mfa_required': true, 'runtime.turnstile_enabled': true,
      'runtime.turnstile_site_key': 'isolated-site', 'runtime.worker.poll_postgres': false,
      'runtime.payment_bill_auto_enabled': false }
    for (const key of Object.keys(await service.getSettings()).filter(key => key.startsWith('runtime.background.'))) policies[key] = false
    await service.updateSettings(policies, actor)
    await mkdir(env.RECRUITING_QUARANTINE_ROOT, { recursive: true })
    await mkdir(env.INTERVIEW_STORAGE_ROOT, { recursive: true })
    for (const cycle of [1, 2]) for (const role of ['api', 'worker']) {
      const script = 'scripts/test-postgres-runtime-settings-isolated.mjs'
      const args = image ? ['run', '--rm', '--network', instance.network, '--workdir', '/tmp',
        ...['PGUSER', 'PGPASSWORD', 'PGDATABASE', 'TENANT_SCHEMA_ROUTING', 'AI_CONFIG_ENCRYPTION_KEY', 'AUTH_OTP_HMAC_SECRET', 'AUTH_MFA_ENCRYPTION_KEY']
          .flatMap(key => ['--env', key]),
        '--env', 'NODE_ENV=production',
        '--env', 'PGHOST=' + instance.postgresHost, '--env', 'PGPORT=5432', '--env', 'CONTAINER_CONFIG_ACCEPTANCE=true',
        '--env', 'RECRUITING_QUARANTINE_ROOT=/tmp/config-storage', '--env', 'INTERVIEW_STORAGE_ROOT=/tmp/config-interviews',
        ...[script, 'scripts/isolated-environment.mjs', 'db/migrations'].flatMap(path => ['--mount', `type=bind,source=${join(projectRoot, path)},target=/app/${path},readonly`]),
        image, 'node', '/app/' + script, '--child', role] : [join(projectRoot, script), '--child', role]
      const output = await execute(image ? 'docker' : process.execPath, args,
        { cwd: instance.directory, env, windowsHide: true, timeout: 120000, maxBuffer: 2 * 1024 * 1024 })
      assert.equal(JSON.parse(output.stdout.trim().split(/\r?\n/).at(-1)).passed, true)
      checks.push(`${role} ${image ? 'container recreation' : 'process'} cycle ${cycle} loaded persisted settings without an env file`)
    }
    console.log(JSON.stringify({ passed: true, checks }, null, 2))
  } finally {
    try {
      try { await pool?.end() }
      finally {
        try { await admin.query(`DROP DATABASE IF EXISTS "${instance.database}" WITH (FORCE)`) }
        finally { await admin.end() }
      }
    } finally { await instance.stop() }
  }
}

if (process.argv[2] === '--child') await child(process.argv[3])
else if (process.argv[2] === '--docker') {
  assert.ok(process.argv[3], 'Specify the newly built API/Worker image')
  await acceptance(undefined, process.argv[3])
}
else {
  assert.ok(process.argv[2], 'Usage: node scripts/test-postgres-runtime-settings-isolated.mjs <postgres-bin-directory>')
  await acceptance(process.argv[2])
}
