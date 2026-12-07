import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SemanticRoleQueue, type RoleQueueClaim } from './semantic-role-queue.js'

test('a long interview registers all checkpoints in one bulk insert without rewriting unchanged batches', async () => {
  const calls: Array<{ sql: string; values: unknown[] }> = []
  const segments = Array.from({ length: 1200 }, (_, i) => ({ id: String(i), text: 'synthetic answer ' + i,
    speaker_id: 'shared', role: 'unknown', role_confidence: .35, start_ms: i * 1000, end_ms: i * 1000 + 900 }))
  const query = async (sql: string, values: unknown[] = []) => {
    calls.push({ sql, values })
    if (sql.startsWith('SELECT s.*,i.application_id')) return { rows: [{ application_id: 'app' }], rowCount: 1 }
    if (sql.startsWith('SELECT * FROM interview_live_segments')) return { rows: segments, rowCount: segments.length }
    if (sql.startsWith('SELECT session_id FROM interview_role_review_jobs')) return { rows: [{ session_id: 'session' }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  }
  const queue = new SemanticRoleQueue({ query, async connect() { return { query, release() {} } } } as never)
  const job: RoleQueueClaim = { sessionId: 'session', claim: 'claim', generation: 1 }
  await queue.prepare(job, await queue.load(job), 'model')
  const inserts = calls.filter(call => call.sql.includes('INSERT INTO interview_role_review_batches'))
  assert.equal(inserts.length, 1)
  const plan = JSON.parse(String(inserts[0]!.values[1])) as Array<{ batch_key: string; target_ids: string[] }>
  assert.equal(plan.length, 150)
  assert.equal(new Set(plan.flatMap(batch => batch.target_ids)).size, 1200)
  assert.ok(inserts[0]!.sql.includes('WHERE NOT interview_role_review_batches.active'))
  const deactivate = calls.find(call => call.sql.includes('SET active=false'))!
  assert.ok(deactivate.sql.includes('NOT (batch_key=ANY($2::text[]))'))
  assert.equal((deactivate.values[1] as string[]).length, 150)
})
