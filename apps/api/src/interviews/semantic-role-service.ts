import { EnterpriseAiStore, isExecutionBusy, withAiExecutionPermit } from '@smartrecruit-pro/enterprise-ai'
import type { Pool } from 'pg'
import { startBackgroundPoll } from '../background-poll.js'
import { createQuestionSheetAiResolver } from './question-sheet-runtime.js'
import { SemanticRoleReviewer, SEMANTIC_ROLE_PROMPT_VERSION, type SemanticRoleTurn } from './semantic-role-review.js'
import { SemanticRoleQueue, type RoleQueueClaim, type PreparedRoleBatch } from './semantic-role-queue.js'
import { roleSubrequestContext } from './semantic-role-plan.js'
import { roleReviewOrganizations } from './semantic-role-flags.js'
import { SemanticRoleAttempts } from './semantic-role-attempts.js'

type Queue = Pick<SemanticRoleQueue, 'claim' | 'load' | 'prepare' | 'finish' | 'heartbeat' | 'defer'>
export class SemanticRoleService {
  private readonly active = new Set<Promise<boolean>>()
  private closing: Promise<void> | undefined
  constructor(private readonly queue: Queue,
    private readonly resolveEnv: (applicationId: string) => Promise<NodeJS.ProcessEnv>,
    private readonly reviewer: Pick<SemanticRoleReviewer, 'review'> = new SemanticRoleReviewer(),
    private readonly admit = <T>(env: NodeJS.ProcessEnv, action: () => Promise<T>) => withAiExecutionPermit(env, 'background', action),
    private readonly attempts?: SemanticRoleAttempts) {}

  processPending(): Promise<boolean> {
    if (this.closing) return Promise.resolve(false)
    const work = this.run().finally(() => this.active.delete(work))
    this.active.add(work)
    return work
  }
  close(): Promise<void> { return this.closing ??= Promise.allSettled([...this.active]).then(() => {}) }

  private async run(): Promise<boolean> {
    const job = await this.queue.claim()
    if (!job) return false
    let prepared: PreparedRoleBatch | null = null
    let beating = false
    let heartbeatWork: Promise<void> | undefined
    const timer = setInterval(() => {
      if (beating) return
      beating = true
      heartbeatWork = this.queue.heartbeat(job).catch(() => {
        console.warn('[semantic-role-queue] heartbeat failed', { sessionId: job.sessionId })
      }).finally(() => { beating = false })
    }, 10_000)
    timer.unref?.()
    const started = Date.now()
    try {
      const input = await this.queue.load(job)
      let env: NodeJS.ProcessEnv = {}, configured = true
      try { env = await this.resolveEnv(input.applicationId) } catch { configured = false }
      // Neither credentials nor transcript content belong in logs or identifiers.
      const modelKey = JSON.stringify([env.OPENAI_BASE_URL ?? '', env.OPENAI_MODEL ?? ''])
      prepared = await this.queue.prepare(job, input, modelKey)
      if (!prepared) return true
      if (!prepared.batch) { await this.queue.finish(job, prepared); return true }
      let turns: SemanticRoleTurn[]
      if (!configured || !env.OPENAI_BASE_URL || !env.OPENAI_MODEL || !env.OPENAI_API_KEY) {
        turns = this.failed(prepared, 'configuration', '企业 AI 配置不可用，修复后可重试', false)
      } else if (prepared.batch.turns.some(turn => turn.text.length > 24_000)) {
        turns = this.failed(prepared, 'response', '单段文本过长，需要整理分段后重新识别', false)
      } else {
        turns = await this.admit(env, async () => {
          const batch = prepared!.batch!, deadline = Date.now() + 45_000
          const cached = (prepared!.previousResults ?? []).filter(turn => turn.roleReview && (!turn.roleReview.failure || turn.roleReview.retryable === false))
          const completedIds = new Set(cached.map(turn => turn.id))
          const pending = batch.turns.filter(turn => !completedIds.has(turn.id))
          const size = Math.max(1, Math.ceil(pending.length / 2 ** (prepared!.attempts - 1)))
          const decisions: SemanticRoleTurn[] = [...cached]
          for (let offset = 0; offset < pending.length; offset += size) {
            const targets = pending.slice(offset, offset + size)
            if (deadline <= Date.now()) {
              decisions.push(...targets.map(turn => ({ ...turn, role: 'unknown' as const, confidence: .35,
                roleReview: { method: 'semantic_context' as const, status: 'uncertain' as const, confidence: 0,
                  failure: 'timeout' as const, reason: '本批请求时间预算已用完', model: env.OPENAI_MODEL ?? '', promptVersion: SEMANTIC_ROLE_PROMPT_VERSION } })))
              continue
            }
            const result = await this.reviewer.review(targets, env, { timeoutMs: deadline - Date.now(),
              ...(this.attempts ? { requestAudit: this.attempts.observer(job, prepared!) } : {}),
              context: roleSubrequestContext(batch, targets) })
            decisions.push(...result.turns)
            prepared!.previousResults = [...decisions]
            const blocked = result.turns.find(turn => turn.roleReview?.failure && (turn.roleReview.retryable === false || (turn.roleReview.retryAfterMs ?? 0) > 0))
            if (blocked) {
              decisions.push(...pending.slice(offset + size).map(turn => ({ ...turn, role: 'unknown' as const, confidence: .35, roleReview: { ...blocked.roleReview! } })))
              break
            }
          }
          return decisions
        })
      }
      const failure = turns.find(turn => turn.roleReview?.failure)?.roleReview
      const retryable = turns.filter(turn => turn.roleReview?.failure && turn.roleReview.failure !== 'configuration' && turn.roleReview.retryable !== false)
      const retry = retryable.length > 0 && prepared.attempts < 3
      const delay = retry ? Math.max(...retryable.map(turn => turn.roleReview?.retryAfterMs ?? 0), Math.round(5000 * 2 ** (prepared.attempts - 1) * (1 + Math.random() * .2))) : undefined
      await this.queue.finish(job, prepared, turns, delay, Date.now() - started)
      console.info('[semantic-role-queue] batch', { sessionId: job.sessionId, batchKey: prepared.batch.key,
        count: prepared.batch.turns.length, attempt: prepared.attempts, durationMs: Date.now() - started,
        status: failure ? retry ? 'retry_wait' : 'failed' : 'succeeded', errorCode: failure?.failure })
    } catch (error) {
      // Admission contention is not a provider failure and does not consume a retry.
      if (isExecutionBusy(error)) await this.queue.defer(job, prepared?.batch?.key)
      else if (prepared?.batch) {
        await this.queue.finish(job, prepared, this.failed(prepared, 'request', '角色识别暂时失败', true), prepared.attempts < 3 ? 10_000 : undefined)
      } else await this.queue.defer(job, prepared?.batch?.key)
      console.warn('[semantic-role-queue] interrupted', { sessionId: job.sessionId, error: error instanceof Error ? error.name : 'unknown' })
    } finally { clearInterval(timer); await heartbeatWork }
    return true
  }

  private failed(prepared: PreparedRoleBatch, failure: 'configuration' | 'request' | 'response', reason: string, retryable: boolean): SemanticRoleTurn[] {
    const cached = new Map((prepared.previousResults ?? []).filter(turn => turn.roleReview && (!turn.roleReview.failure || turn.roleReview.retryable === false)).map(turn => [turn.id, turn]))
    return prepared.batch!.turns.map(turn => cached.get(turn.id) ?? ({ ...turn, role: 'unknown', confidence: .35,
      roleReview: { method: 'semantic_context', status: 'uncertain', confidence: 0, failure, retryable,
        reason, model: '', promptVersion: SEMANTIC_ROLE_PROMPT_VERSION } }))
  }
}

export function createConfiguredSemanticRoleService(pool: Pool): SemanticRoleService {
  roleReviewOrganizations()
  return new SemanticRoleService(new SemanticRoleQueue(pool), createQuestionSheetAiResolver(pool, new EnterpriseAiStore(pool)), undefined, undefined, new SemanticRoleAttempts(pool))
}
export function startSemanticRolePoll(service: Pick<SemanticRoleService, 'processPending' | 'close'>): () => Promise<void> {
  const stop = startBackgroundPoll({ intervalMs: 1000, run: async stopped => {
    for (let count = 0; count < 4 && !stopped() && await service.processPending(); count++) { /* One durable batch per claim. */ }
  }, onError: () => console.warn('[semantic-role-queue] poll failed') })
  return async () => { await stop(); await service.close() }
}
