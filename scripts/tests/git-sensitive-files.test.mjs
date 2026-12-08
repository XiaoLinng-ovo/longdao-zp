import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))

function ignored(path) {
  const result = spawnSync('git', ['check-ignore', '--no-index', '--quiet', '--', path],
    { cwd: root, encoding: 'utf8', windowsHide: true })
  assert.ifError(result.error)
  assert.ok(result.status === 0 || result.status === 1, 'git check-ignore must succeed')
  return result.status === 0
}

test('database contents, master keys and real deployment environment files are ignored', () => {
  for (const path of [
    '.env', '.env.production', '.env.bak-20261208', 'apps/api/.env',
    'deploy/runtime.production.env', 'deploy/staging.env', 'deploy/staging.env.bak',
    'deploy/modelscope/runtime.native.env', 'deploy/channel-executor.env',
    'database.sql', 'database.sql.gz', 'exports/recruitment.sql',
    'database.dump', 'database.dump.gz', 'database.backup', 'database.backup.zip',
    'database.sqlite', 'database.sqlite3', 'database.sqlite3-wal', 'database.db',
    'backups/settings.json', 'deploy/backups/audit.json', 'pgdata/PG_VERSION',
    'secrets/ai-master.txt', '.secrets/payment.json', 'credentials/service.json',
    'AI_CONFIG_ENCRYPTION_KEY.txt', 'deploy/PAYMENT_CONFIG_ENCRYPTION_KEY',
    'deploy/server.key', '.pgpass', 'deploy/pgpass.conf', 'compose.override.yml',
  ]) assert.equal(ignored(path), true, 'Sensitive local file must be ignored: ' + path)
})

test('schema migrations, synthetic seed data and environment templates remain source files', () => {
  for (const path of [
    'db/migrations/0127_platform_runtime_settings.sql',
    'db/migrations/0130_payment_runtime_policy.sql', 'scripts/seed-local-demo.sql',
    '.env.example', 'deploy/runtime.production.env.example',
    'deploy/channel-executor.env.example', 'deploy/modelscope/runtime.env.example',
    'deploy/modelscope/runtime.native.env.example',
  ]) assert.equal(ignored(path), false, 'Source template must not be ignored: ' + path)
})

test('sensitive paths are not already tracked despite ignore rules', () => {
  const result = spawnSync('git', ['ls-files', '-z'],
    { cwd: root, encoding: 'utf8', windowsHide: true })
  assert.ifError(result.error)
  assert.equal(result.status, 0)
  const blocked = result.stdout.split('\0').filter(Boolean).filter(path => {
    if (/(?:^|\/)\.env\.example$|\.env\.example$/.test(path)) return false
    if (/^db\/migrations\/[^/]+\.sql$/.test(path) || path === 'scripts/seed-local-demo.sql') return false
    return /(?:^|\/)(?:\.env(?:\.|$)|[^/]+\.env(?:\.|$)|backups?\/|pgdata\/|pg_data\/|secrets\/|\.secrets\/|credentials\/|\.pgpass$|pgpass\.conf$|(?:AI|PAYMENT)_CONFIG_ENCRYPTION_KEY)/.test(path)
      || /\.(?:sql|dump|backup|sqlite3?|db|pem|key|p12|pfx)(?:\.|$)/i.test(path)
  })
  assert.deepEqual(blocked, [], 'Ignore rules cannot protect sensitive files already tracked by Git')
})
