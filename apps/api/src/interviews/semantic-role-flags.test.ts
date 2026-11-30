import assert from 'node:assert/strict'
import { test } from 'node:test'
import { roleReviewOrganizations } from './semantic-role-flags.js'
import { SemanticRoleQueue } from './semantic-role-queue.js'
import { createConfiguredSemanticRoleService } from './semantic-role-service.js'

const organization = '00000000-0000-0000-0000-00000000000a'
test('role rollout preserves omission, supports explicit pause and validates the entire allowlist', () => {
  assert.equal(roleReviewOrganizations({}), null)
  assert.equal(roleReviewOrganizations({ INTERVIEW_ROLE_REVIEW_ORGS: ' * ' }), null)
  assert.deepEqual(roleReviewOrganizations({ INTERVIEW_ROLE_REVIEW_ORGS: ' ' }), [])
  assert.deepEqual(roleReviewOrganizations({ INTERVIEW_ROLE_REVIEW_ORGS: organization.toUpperCase() + ',' + organization }), [organization])
  for (const value of ['typo', '*,' + organization, organization + ',invalid']) {
    assert.throws(() => roleReviewOrganizations({ INTERVIEW_ROLE_REVIEW_ORGS: value }), /INVALID_INTERVIEW_ROLE_REVIEW_ORGS/u)
  }
})
test('empty rollout never claims work and tenant selection is applied before taking a lease', async t => {
  let queries = 0
  const queue = new SemanticRoleQueue({ async query(sql: string, values: unknown[]) {
    queries++
    assert.ok(sql.includes('s.organization_id=ANY($2::uuid[])'))
    assert.deepEqual(values[1], [organization])
    return { rows: [] }
  } } as never)
  const previous = process.env.INTERVIEW_ROLE_REVIEW_ORGS
  t.after(() => { if (previous === undefined) delete process.env.INTERVIEW_ROLE_REVIEW_ORGS; else process.env.INTERVIEW_ROLE_REVIEW_ORGS = previous })
  process.env.INTERVIEW_ROLE_REVIEW_ORGS = ''
  assert.equal(await queue.claim(), null)
  assert.equal(queries, 0)
  process.env.INTERVIEW_ROLE_REVIEW_ORGS = organization
  assert.equal(await queue.claim(), null)
  assert.equal(queries, 1)
  process.env.INTERVIEW_ROLE_REVIEW_ORGS = 'invalid'
  assert.throws(() => createConfiguredSemanticRoleService({} as never), /INVALID_INTERVIEW_ROLE_REVIEW_ORGS/u)
})
