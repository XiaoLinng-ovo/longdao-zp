import { createRequire } from 'node:module'
import { resolve, join, isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readRuntimeConfig } from './runtime-config.mjs'

export function parseRoleDiagnosticsArgs(args) {
  const result = {}
  if (args.length % 2) throw new Error('ROLE_DIAGNOSTICS_ARGS')
  for (let i = 0; i < args.length; i += 2) {
    const key = new Map([['--env', 'envFile'], ['--organization', 'organizationId']]).get(args[i])
    if (!key || result[key] !== undefined) throw new Error('ROLE_DIAGNOSTICS_ARGS')
    result[key] = args[i + 1]
  }
  if (!isAbsolute(result.envFile || '') || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(result.organizationId || '')) {
    throw new Error('ROLE_DIAGNOSTICS_ARGS: Explicit absolute --env and --organization UUID are required')
  }
  return result
}

export async function runRoleDiagnostics({ envFile, organizationId }, base = process.env) {
  const root = resolve(import.meta.dirname, '..')
  const env = readRuntimeConfig(root, { ...base, ENV_FILE_PATH: envFile }).env
  const load = name => import(pathToFileURL(join(root, 'apps/api/dist/src', name + '.js')).href)
  const { loadDatabaseConfig } = await load('db/config')
  const { roleReviewDiagnostics } = await load('interviews/semantic-role-diagnostics')
  const { roleReviewOrganizations } = await load('interviews/semantic-role-flags')
  const organizations = roleReviewOrganizations(env)
  const { target: _target, ...connection } = loadDatabaseConfig(env)
  const { Pool } = createRequire(join(root, 'apps/api/package.json'))('pg')
  const pool = new Pool({ ...connection, max: 1, connectionTimeoutMillis: 3000, statement_timeout: 15000,
    options: '-c default_transaction_read_only=on', application_name: 'semantic-role-readonly-diagnostics' })
  try {
    const client = await pool.connect()
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      let schema = 'public'
      if (env.TENANT_SCHEMA_ROUTING === 'on') {
        const row = (await client.query("SELECT schema_name FROM public.organization_schemas WHERE organization_id=$1::uuid AND status='ready'", [organizationId])).rows[0]
        if (!row) throw new Error('ROLE_DIAGNOSTICS_TENANT_NOT_READY')
        schema = row.schema_name
      }
      const report = await roleReviewDiagnostics(client, organizationId, schema)
      await client.query('COMMIT')
      return { observedAt: new Date().toISOString(), workerEnabled: (env.INTERVIEW_ROLE_REVIEW_POLL ?? '').toLowerCase() !== 'off',
        tenantAllowed: organizations === null || organizations.includes(organizationId.toLowerCase()), ...report }
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error }
    finally { client.release() }
  } finally { await pool.end() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(await runRoleDiagnostics(parseRoleDiagnosticsArgs(process.argv.slice(2))), null, 2)) }
  catch { console.error('ROLE_DIAGNOSTICS_FAILED: Check arguments, selected runtime profile, database access and migration readiness.'); process.exitCode = 1 }
}
