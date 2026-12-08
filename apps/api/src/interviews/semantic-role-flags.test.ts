import assert from 'node:assert/strict'
import { test } from 'node:test'
import { roleReviewOrganizations } from './semantic-role-flags.js'
import { SemanticRoleQueue } from './semantic-role-queue.js'

const organization = '00000000-0000-0000-0000-00000000000a'
test('role rollout parses database values and validates the entire allowlist', () => {
  assert.equal(roleReviewOrganizations('* '), null)
  assert.deepEqual(roleReviewOrganizations(' '), [])
  assert.deepEqual(roleReviewOrganizations(organization.toUpperCase() + ',' + organization), [organization])
  for (const value of ['typo', '*,' + organization, organization + ',invalid']) {
    assert.throws(() => roleReviewOrganizations(value), /INVALID_INTERVIEW_ROLE_REVIEW_ORGS/u)
  }
})
test('database allowlist controls tenant selection before taking a lease', async () => {
  let queries = 0
  let configured = ''
  const queue = new SemanticRoleQueue({ async query(sql: string, values: unknown[] = []) {
    queries++
    if (sql.includes('system_settings')) return { rows: [{ value: configured }] }
    assert.ok(sql.includes('s.organization_id=ANY($2::uuid[])'))
    assert.deepEqual(values[1], configured ? [organization] : [])
    return { rows: [] }
  } } as never)
  configured = ''
  assert.equal(await queue.claim(), null)
  assert.equal(queries, 1)
  configured = organization
  assert.equal(await queue.claim(), null)
  assert.equal(queries, 3)
  configured = 'invalid'
  await assert.rejects(queue.claim(), /INVALID_INTERVIEW_ROLE_REVIEW_ORGS/u)
})
