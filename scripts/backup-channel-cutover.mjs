import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile, cp } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readRuntimeConfig } from './runtime-config.mjs'
import { preparePrivateRecoveryDirectory, writePrivateRecoveryFile, protectRecoveryPath } from './private-recovery-files.mjs'
import { fingerprintTables } from './recovery-snapshot.mjs'
import { isolatedEnvironment } from './isolated-environment.mjs'

const root = resolve(import.meta.dirname, '..'), directory = resolve(process.argv[2])
await preparePrivateRecoveryDirectory(directory)
const configuration = readRuntimeConfig(root)
const { loadDatabaseConfig } = await import('../apps/api/dist/src/db/config.js')
const { target, ...connection } = loadDatabaseConfig(configuration.env)
assert.equal(target, '127.0.0.1:5432/smartrecruit')
const { Pool } = createRequire(join(root, 'apps/api/package.json'))('pg')
const pool = new Pool({ ...connection, max: 1, options: '-c timezone=UTC -c default_transaction_read_only=on', application_name: 'channel-cutover-backup' })
let client
try {
  client = await pool.connect()
  const others = (await client.query("SELECT application_name,state FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND backend_type='client backend'")).rows
  assert.equal(others.length, 0, 'BUSINESS_CONNECTIONS_NOT_DRAINED')
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  const snapshot = (await client.query('SELECT pg_export_snapshot() AS snapshot')).rows[0].snapshot
  const parameters = client.connectionParameters
  const env = isolatedEnvironment({ PGHOST: parameters.host, PGPORT: String(parameters.port), PGDATABASE: parameters.database,
    PGUSER: parameters.user, PGPASSWORD: parameters.password || '', PGSSLMODE: 'disable', PGOPTIONS: '-c default_transaction_read_only=on -c timezone=UTC' })
  console.log('Creating frozen database and role backups; recruitment writers are stopped')
  const run = (name, args) => promisify(execFile)(join('D:/software/pgsql/bin', name + '.exe'), args, { env, windowsHide: true, timeout: 600000, maxBuffer: 1024 * 1024 })
  const dump = join(directory, 'database.dump')
  await run('pg_dump', ['--format=custom', '--no-password', '--lock-wait-timeout=5s', '--snapshot=' + snapshot, '--file=' + dump])
  await protectRecoveryPath(dump)
  await run('pg_dumpall', ['--globals-only', '--no-role-passwords', '--no-password', '--file=' + join(directory, 'globals.sql')])
  await protectRecoveryPath(join(directory, 'globals.sql'))
  const tables = await fingerprintTables(client)
  await writePrivateRecoveryFile(join(directory, 'table-fingerprints.json'), JSON.stringify(tables))
  await client.query('COMMIT')
  await writePrivateRecoveryFile(join(directory, 'source-profile.env'), await readFile(join(root, '.env')))
  console.log('Copying frozen attachment storage and channel keyring to owner-only backup directory')
  const storage = [...new Set([configuration.env.RECRUITING_QUARANTINE_ROOT, configuration.env.INTERVIEW_STORAGE_ROOT].map(value => resolve(value)))]
  for (let index = 0; index < storage.length; index++) await cp(storage[index], join(directory, 'objects-' + index), { recursive: true, errorOnExist: true, force: false })
  await cp(join(root, 'logs/runtime/channel-secrets'), join(directory, 'channel-secrets'), { recursive: true, errorOnExist: true, force: false })
  const report = { target, dumpSha256: createHash('sha256').update(await readFile(dump)).digest('hex'), tables: tables.length,
    writersDrained: true, storageSources: storage, frozenObjectBackupCopied: true, rolePasswordsIncluded: false,
    checkedAt: new Date().toISOString() }
  await writePrivateRecoveryFile(join(directory, 'rehearsal-report.json'), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report))
} finally { client?.release(); await pool.end() }
