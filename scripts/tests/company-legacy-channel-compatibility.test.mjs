import assert from 'node:assert/strict'
import test from 'node:test'
import { legacyBaselineMatches } from '../company-data-model.mjs'

const empty = { rows: '0', sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855' }
const original = { rows: '2', sha256: 'old-business-hash' }
const expected = [{ table: 'candidates', ...original }]
const org = '11111111-1111-4111-8111-111111111111'
function client(addition = empty, before = original) {
  return { async query(sql, values) {
    if (sql.includes('information_schema.columns')) return { rowCount: 1 }
    if (sql.includes('"public"."candidates"')) return { rows: [before] }
    return { rows: [addition] }
  } }
}
test('only reviewed empty post-cutover tables may be absent from an older sealed receipt', async () => {
  for (const table of ['interview_role_review_jobs', 'interview_role_review_batches', 'interview_role_review_attempts',
    'channel_browser_connections', 'channel_batch_runs', 'channel_batch_accounts', 'channel_job_bindings', 'channel_publication_drafts']) {
    assert.equal(await legacyBaselineMatches(client(), org, ['candidates', table], expected), true)
    assert.equal(await legacyBaselineMatches(client({ ...empty, rows: '1' }), org, ['candidates', table], expected), false)
    assert.equal(await legacyBaselineMatches(client({ ...empty, sha256: 'changed' }), org, ['candidates', table], expected), false)
  }
  assert.equal(await legacyBaselineMatches(client(), org, ['candidates', 'unknown_table'], expected), false)
  assert.equal(await legacyBaselineMatches(client(empty, { ...original, sha256: 'changed' }), org, ['candidates', 'channel_browser_connections'], expected), false)
  assert.equal(await legacyBaselineMatches(client(), org, ['channel_browser_connections'], expected), false)
})
