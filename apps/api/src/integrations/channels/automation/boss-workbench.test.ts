import assert from 'node:assert/strict'
import test from 'node:test'
import { bossArtifactKey, bossMessage, numericBossId, runBossWorkbench } from './boss-workbench.js'
import type { ResumeImportBatch, ResumeImportItem } from '../../../recruiting/resume-import.js'

const scope = { organizationId: 'org', ownerUserId: 'user', connectionId: 'account', provider: 'boss' as const }
const friendId = '1844674407370955161', messageId = '1844674407370955160'
const target = { externalJobId: 'job_enc', page: 2, subject: friendId, source: 'applications' }
const artifact = { format: 'pdf', bytes: Buffer.from('%PDF-1.7 fixture'), friendId, messageId }

function fixture(response: Record<string, Record<string, unknown>> = {}) {
  const calls: { args: readonly string[]; command: string }[] = []
  const imported: string[] = []
  let existing: ResumeImportBatch | undefined
  const execute = (body: Record<string, unknown>, mappedJob = 'job-a') => runBossWorkbench({ scope, jobId: 'job-a', revision: 12, body,
    login: { withBossCli: async (_scope, _rev, operation) => operation(async (args, command) => {
      calls.push({ args, command })
      if (Object.hasOwn(response, command)) return response[command]!
      if (command === 'hr.applications') return { friendList: [{ friendId, name: '测试候选人' }] }
      if (command === 'hr.download-resume') return artifact
      throw new Error(`Unexpected operation ${command}`)
    }) },
    bindings: { listForJob: async () => ['job_enc'], resolve: async () => ({ ...scope, id: 'id', jobId: mappedJob,
      externalJobId: 'job_enc', filterPolicy: { version: 1, experience: { kind: 'any' }, minimumEducation: null }, createdAt: 'now' }),
      removeForJob: async () => { throw new Error('Unexpected removal') },
      record: async () => { throw new Error('Unexpected binding') } },
    imports: () => ({ findBossBatch: async () => existing, importBossFile: async (_job, batchId, _file, bytes) => {
      assert.deepEqual(bytes, artifact.bytes)
      imported.push(batchId)
      const item = { status: 'queued' } as ResumeImportItem
      existing = { id: batchId, items: [item] } as ResumeImportBatch
      return item
    } }),
  })
  return { execute, calls, imported }
}

test('recognizes inbound attachment request cards and preserves message IDs exactly', () => {
  assert.equal(numericBossId(messageId), messageId)
  assert.equal(numericBossId(Number(messageId)), undefined)
  const body = { type: 7, dialog: { type: 2, operated: false } }
  assert.equal(bossMessage({ mid: messageId, from: { uid: friendId }, body }, friendId).request, true)
  assert.equal(bossMessage({ mid: messageId, from: { uid: '999' }, body }, friendId).request, false)
})

test('checks binding and human confirmation before opening the CLI', async () => {
  const f = fixture()
  await assert.rejects(f.execute({ action: 'request', ...target, confirmed: true }, 'other-job'), { code: 'BOSS_WORKBENCH_TARGET_CHANGED' })
  await assert.rejects(f.execute({ action: 'reply', ...target, message: 'hello' }), { code: 'BOSS_WORKBENCH_INPUT_INVALID' })
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.execute({ action: 'request', ...target, subject: '999', confirmed: true }), { code: 'BOSS_WORKBENCH_TARGET_CHANGED' })
  assert.deepEqual(f.calls.map(call => call.command), ['hr.applications'])
})

test('imports the exact attachment receipt once and rejects an unrelated receipt', async () => {
  const f = fixture()
  const request = { action: 'import-attachment', confirmed: true, ...target, messageId }
  const { batchId } = bossArtifactKey(scope, 'job-a', 'job_enc', friendId, 'attachment:' + messageId)
  assert.deepEqual(await f.execute(request), { batchId, itemStatus: 'queued' })
  assert.deepEqual(await f.execute(request), { batchId, itemStatus: 'queued' })
  assert.deepEqual(f.imported, [batchId])
  assert.equal(f.calls.filter(call => call.command === 'hr.download-resume').length, 1)
  const wrong = fixture({ 'hr.download-resume': { ...artifact, messageId: '1' } })
  await assert.rejects(wrong.execute(request), { code: 'BOSS_ATTACHMENT_RECEIPT_INVALID' })
})
