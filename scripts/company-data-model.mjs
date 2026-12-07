import { snapshotDigest } from './migration-approval.mjs'

export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
export const owners = {
  ai_resume_scoring_skill_jobs: ['jobs', 'job_id', 'id'],
  department_approval_policies: ['departments', 'department_id', 'id'],
  interview_audio_recordings: ['interview_live_sessions', 'session_id', 'id'],
  interview_audio_transcription_jobs: ['interview_live_sessions', 'session_id', 'id'],
  interview_question_preparations: ['interviews', 'interview_id', 'id'],
  interview_transcript_versions: ['interview_live_sessions', 'session_id', 'id'],
  interview_summary_versions: ['interview_live_sessions', 'session_id', 'id'],
  interview_transcript_postprocess_jobs: ['interview_live_sessions', 'session_id', 'id'],
  interview_role_review_jobs: ['interview_live_sessions', 'session_id', 'id'],
  interview_role_review_batches: ['interview_live_sessions', 'session_id', 'id'],
  interview_role_review_attempts: ['interview_live_sessions', 'session_id', 'id'],
}
export const workflowSubjects = { recruitment_request: 'recruitment_requests', job: 'jobs', candidate: 'candidates', application: 'applications', interview: 'interviews', offer: 'offers', onboarding: 'onboarding_records', onboarding_record: 'onboarding_records', resume: 'resumes' }
export function identifier(value) {
  if (typeof value !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(value)) throw new Error('DATA_IDENTIFIER_INVALID')
  return '"' + value + '"'
}
export const qualified = (schema, table) => identifier(schema) + '.' + identifier(table)
export function companySchema(id) {
  if (!uuidPattern.test(id || '')) throw new Error('DATA_ORGANIZATION_INVALID')
  return 'company_' + id.replaceAll('-', '')
}
export async function legacySelection(client, table) {
  const source = qualified('public', table)
  const direct = (await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 AND column_name='organization_id'", [table])).rowCount > 0
  if (direct) return 'SELECT s.* FROM ' + source + ' s WHERE s.organization_id=$1'
  const owner = owners[table]
  if (owner) return 'SELECT s.* FROM ' + source + ' s JOIN ' + qualified('public', owner[0]) + ' p ON p.' + identifier(owner[2]) + '=s.' + identifier(owner[1]) + ' WHERE p.organization_id=$1'
  // These legacy integration tables are globally scoped, not company-owned snapshots.
  if (['external_entity_mappings', 'external_event_receipts'].includes(table)) return 'SELECT s.* FROM ' + source + ' s WHERE false AND $1::uuid IS NOT NULL'
  throw new Error('DATA_OWNERSHIP_UNKNOWN: ' + table)
}
export async function fingerprintSelection(client, selection, values = []) {
  return (await client.query("SELECT count(*)::text AS rows,encode(sha256(convert_to(COALESCE(string_agg(digest,'' ORDER BY digest),''),'UTF8')),'hex') AS sha256 FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text,'UTF8')),'hex') AS digest FROM (" + selection + ') t) hashes', values)).rows[0]
}
export async function legacyBaseline(client, organizationId, tables) {
  const baseline = []
  for (const table of [...tables].sort()) baseline.push({ table, ...await fingerprintSelection(client, await legacySelection(client, table), [organizationId]) })
  return baseline
}
export async function legacyBaselineMatches(client, organizationId, tables, expected) {
  const current = await legacyBaseline(client, organizationId, tables)
  if (sameSnapshot(current, expected)) return true
  const emptyAdditions = new Set(['interview_role_review_jobs', 'interview_role_review_batches', 'interview_role_review_attempts',
    'channel_browser_connections', 'channel_batch_runs', 'channel_batch_accounts', 'channel_job_bindings', 'channel_publication_drafts', 'channel_publication_executions'])
  const expectedTables = new Set(expected.map(entry => entry.table))
  const newTables = current.filter(entry => !expectedTables.has(entry.table))
  if (newTables.some(entry => !emptyAdditions.has(entry.table) || entry.rows !== '0'
    || entry.sha256 !== 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')) return false
  // Only documented default-false additions may be projected out of older receipts.
  // Nondefault values and every pre-existing field remain part of the fingerprint.
  const additions = { enterprise_ai_settings: 'self_service_enabled', interview_live_sessions: 'summary_stale' }
  const compatible = current.filter(entry => expectedTables.has(entry.table))
  for (const [table, column] of Object.entries(additions)) {
    const index = compatible.findIndex(entry => entry.table === table)
    if (index < 0) continue
    const expectedEntry = expected.find(entry => entry.table === table)
    if (!expectedEntry) return false
    if (sameSnapshot(compatible[index], expectedEntry)) continue
    const selection = await legacySelection(client, table)
    let projection = 'to_jsonb(t)'
    const hash = async value => (await client.query("SELECT count(*)::text AS rows,encode(sha256(convert_to(COALESCE(string_agg(digest,'' ORDER BY digest),''),'UTF8')),'hex') AS sha256 FROM (SELECT encode(sha256(convert_to((" + value + ")::text,'UTF8')),'hex') AS digest FROM (" + selection + ') t) hashes', [organizationId])).rows[0]
    if (table === 'interview_live_sessions') {
      const installed = (await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='interview_live_sessions' AND column_name='summary_stage_state'")).rowCount > 0
      if (installed) {
        // Only untouched migration defaults may disappear from a pre-0116 sealed receipt.
        projection = "(CASE WHEN to_jsonb(t) ? 'summary_attempts' AND\n to_jsonb(t) @> '{\"summary_attempts\":0,\"summary_heartbeat_at\":null,\"summary_error_code\":null,\"summary_checkpoints\":{},\"summary_priority\":0,\"summary_preanalysis\":{},\"summary_preanalysis_claim\":null,\"summary_started_at\":null,\"summary_finished_at\":null,\"summary_stage_state\":{},\"summary_preanalysis_state\":{}}'::jsonb\n AND t.summary_available_at=(SELECT applied_at FROM public.schema_migrations WHERE version='0116')\n AND t.summary_queued_at=(SELECT applied_at FROM public.schema_migrations WHERE version='0116')\n AND t.summary_preanalysis_available_at=(SELECT applied_at FROM public.schema_migrations WHERE version='0117')\n THEN to_jsonb(t)-ARRAY['summary_attempts','summary_available_at','summary_queued_at','summary_heartbeat_at','summary_error_code','summary_checkpoints','summary_priority','summary_preanalysis','summary_preanalysis_claim','summary_preanalysis_available_at','summary_started_at','summary_finished_at','summary_stage_state','summary_preanalysis_state'] ELSE to_jsonb(t) END)"
        const recent = { table, ...await hash(projection) }
        if (sameSnapshot(recent, expectedEntry)) { compatible[index] = recent; continue }
      }
    }
    const previous = await hash("CASE WHEN " + projection + "->'" + column + "'='false'::jsonb THEN " + projection + "-'" + column + "' ELSE " + projection + " END")
    compatible[index] = { table, ...previous }
  }
  return sameSnapshot(compatible, expected)
}
export async function readCutover(client, organizationId) {
  const installed = (await client.query("SELECT to_regprocedure('public.read_company_data_cutover(uuid)') IS NOT NULL AS installed")).rows[0].installed
  return installed ? (await client.query('SELECT public.read_company_data_cutover($1) AS cutover', [organizationId])).rows[0].cutover : null
}
export async function companyIntegrity(client, organizationId, schema, tables) {
  if (schema !== companySchema(organizationId)) throw new Error('DATA_SCHEMA_MISMATCH')
  const issues = []
  for (const table of tables) {
    const direct = (await client.query("SELECT 1 FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name='organization_id'", [schema, table])).rowCount > 0
    if (direct && (await client.query('SELECT 1 FROM ' + qualified(schema, table) + ' WHERE organization_id IS DISTINCT FROM $1::uuid LIMIT 1', [organizationId])).rowCount) issues.push({ code: 'COMPANY_OWNER_MISMATCH', table })
    const owner = owners[table]
    if (!direct && owner) {
      const parentSchema = tables.includes(owner[0]) ? schema : 'public'
      const selection = 'SELECT 1 FROM ' + qualified(schema, table) + ' s JOIN ' + qualified(parentSchema, owner[0]) + ' p ON p.' + identifier(owner[2]) + '=s.' + identifier(owner[1]) + ' WHERE p.organization_id IS DISTINCT FROM $1::uuid LIMIT 1'
      if ((await client.query(selection, [organizationId])).rowCount) issues.push({ code: 'COMPANY_OWNER_MISMATCH', table })
    }
  }
  // Check actual relationships too: a historical row can predate a validated FK.
  const foreignKeys = (await client.query(`SELECT c.conname AS name,t.relname AS table,pn.nspname AS parent_schema,p.relname AS parent_table,
    array_agg(a.attname::text ORDER BY u.ord) AS columns,array_agg(b.attname::text ORDER BY u.ord) AS parent_columns
    FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_class p ON p.oid=c.confrelid JOIN pg_namespace pn ON pn.oid=p.relnamespace
    CROSS JOIN LATERAL unnest(c.conkey,c.confkey) WITH ORDINALITY u(a,b,ord)
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=u.a JOIN pg_attribute b ON b.attrelid=p.oid AND b.attnum=u.b
    WHERE c.contype='f' AND n.nspname=$1 AND t.relname=ANY($2::text[]) GROUP BY c.oid,t.relname,pn.nspname,p.relname ORDER BY t.relname,c.conname`, [schema, tables])).rows
  for (const fk of foreignKeys) {
    if (fk.parent_schema !== schema && tables.includes(fk.parent_table)) { issues.push({ code: 'CROSS_SCHEMA_BUSINESS_REFERENCE', table: fk.table, constraint: fk.name }); continue }
    const nonNull = fk.columns.map(column => 's.' + identifier(column) + ' IS NOT NULL').join(' AND ')
    const match = fk.columns.map((column, i) => 'p.' + identifier(fk.parent_columns[i]) + '=s.' + identifier(column)).join(' AND ')
    if ((await client.query('SELECT 1 FROM ' + qualified(schema, fk.table) + ' s WHERE ' + nonNull + ' AND NOT EXISTS(SELECT 1 FROM ' + qualified(fk.parent_schema, fk.parent_table) + ' p WHERE ' + match + ') LIMIT 1')).rowCount) issues.push({ code: 'REFERENCE_MISSING', table: fk.table, constraint: fk.name })
  }
  // Existing workflow history may intentionally outlive a deleted subject. Import checks are separate.
  return { ready: !issues.length, issues }
}
export const sameSnapshot = (a, b) => snapshotDigest(a) === snapshotDigest(b)
