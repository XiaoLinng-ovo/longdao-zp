import assert from 'node:assert/strict'
import test from 'node:test'
import { reviewedAudit, repairReviewedChannelAudit } from '../maintenance-channel-settings-audit.mjs'

for (const failure of ['busy', 'sealed', 'columns', 'triggers', 'rules']) {
  test('reviewed audit repair rejects ' + failure + ' before any insert', async () => {
    const calls = []
    const client = { async query(sql) {
      calls.push(sql)
      if (sql.includes('pg_try_advisory')) return { rows: [{ locked: failure !== 'busy' }] }
      if (sql.includes('read_company_data_cutover')) return { rows: [{ cutover: failure === 'sealed' ? {} : null }] }
      if (sql.includes('information_schema.columns')) return { rows: failure === 'columns' ? [] : [{ names: ['id'] }, { names: ['id'] }] }
      if (sql.includes('FROM pg_trigger')) return { rows: failure === 'triggers' ? [] : Array.from({ length: 4 }, () => ({ tgname: 'company_legacy_snapshot_guard', definition: 'guard_company_legacy_snapshot()' })) }
      if (sql.includes('FROM pg_rewrite')) return { rowCount: failure === 'rules' ? 1 : 0 }
      if (sql.startsWith('SET ') || sql.startsWith('LOCK ')) return { rows: [] }
      throw Error('Unexpected query')
    } }
    await assert.rejects(repairReviewedChannelAudit(client))
    assert(calls.every(sql => !/^(INSERT|UPDATE|DELETE|TRUNCATE|COMMIT)/.test(sql)))
  })
}
test('reviewed audit scope is immutable and restricted to the approved row', () => {
  assert(Object.isFrozen(reviewedAudit))
  assert.equal(reviewedAudit.id, '06a59882-c2ce-43ca-9fc3-967d251397aa')
  assert.equal(reviewedAudit.action, 'admin.channel_settings.update')
  assert.equal(reviewedAudit.schema, 'company_' + reviewedAudit.organizationId.replaceAll('-', ''))
  assert.match(reviewedAudit.sha256, /^[a-f0-9]{64}$/)
})
