import assert from 'node:assert/strict'
import { test } from 'node:test'
import { roleReviewDiagnostics } from './semantic-role-diagnostics.js'

const organization = '00000000-0000-0000-0000-00000000000a'
test('diagnostics reject schema injection and foreign tenant schemas before querying', async () => {
  const db = { async query() { throw new Error('must not query') } }
  for (const schema of ['company_0000000000000000000000000000000b', 'public; DROP TABLE x']) {
    await assert.rejects(roleReviewDiagnostics(db as never, organization, schema), /INVALID_TENANT_SCHEMA/u)
  }
})
test('missing migration returns a readiness blocker without querying nonexistent tables', async () => {
  let calls = 0
  const db = { async query() { calls++; return { rows: [{ ready: false }] } } }
  const report = await roleReviewDiagnostics(db as never, organization, 'public')
  assert.equal(report.ready, false)
  assert.equal(report.reason, 'ROLE_QUEUE_MIGRATION_REQUIRED')
  assert.equal(calls, 1)
})
test('all aggregate queries are scoped and do not select transcript bodies or credentials', async () => {
  let calls = 0
  const db = { async query(sql: string, values: unknown[]) {
    calls++
    if (calls === 1) return { rows: [{ ready: true }] }
    assert.deepEqual(values, [organization])
    assert.ok(sql.includes('s.organization_id=$1::uuid'))
    assert.ok(!/SELECT \*|api_key|s\.text/iu.test(sql))
    return { rows: [] }
  } }
  const report = await roleReviewDiagnostics(db as never, organization, 'public')
  assert.equal(report.ready, true)
  assert.equal(calls, 7)
  assert.equal(report.limitations?.length, 3)
})
