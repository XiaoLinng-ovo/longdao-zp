import { createDatabasePool } from '../db/connection.js'
import { startBackgroundPoll } from '../background-poll.js'
import { createQuestionSheetAiResolver } from './question-sheet-runtime.js'
import { EnterpriseAiStore, createBillingFetch, meterAiOperation, isExecutionBusy } from '@smartrecruit-pro/enterprise-ai'
import { LiveInterviewSessionRepository } from './live-session-repository.js'
import { QuestionSheetRepository } from './question-sheet-repository.js'
import { loadQuestionSheetGeneratorConfig } from './question-sheet-generator.js'
import { assessTranscriptQuality, createInterviewSummaryGenerator, createUnscoredSummary } from './interview-summary.js'
import { InterviewSummaryRepository } from './interview-summary-repository.js'
import { classificationCache } from './interview-summary-preanalysis.js'
import { summaryOptimizationFlags } from './interview-summary-flags.js'
import { summaryStages, type SummaryStages } from './interview-summary-stages.js'
import type { SummaryJob } from './interview-summary-repository.js'

export class InterviewSummaryService {
  private closing: Promise<void> | undefined
  private readonly active = new Set<Promise<boolean>>()
  constructor(private readonly repository: Pick<InterviewSummaryRepository, 'claim' | 'save' | 'latest' | 'request'> & Partial<Pick<InterviewSummaryRepository, 'defer' | 'retry' | 'heartbeat' | 'readCheckpoint' | 'writeCheckpoint'>>,
    private readonly sessions: Pick<LiveInterviewSessionRepository, 'get'>,
    private readonly jobs: Pick<QuestionSheetRepository, 'getApplicationJobContext'>,
    private readonly resolveAiEnv: (applicationId: string) => Promise<NodeJS.ProcessEnv>,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly closeResources?: () => Promise<void>,
    private readonly cacheForSession?: (sessionId: string) => NonNullable<import('./interview-summary.js').SummaryExecutionOptions['classificationCache']>,
    private readonly stagesForJob?: (job: SummaryJob) => SummaryStages,
    private readonly optimizationForSession?: (sessionId: string) => Promise<{provisionalEvidence:boolean;compactEvaluation:boolean}>) {}
  close(): Promise<void> {
    return this.closing ??= (async () => {
      await Promise.allSettled([...this.active])
      await this.closeResources?.()
    })()
  }
  latest(interviewId: string) { return this.repository.latest(interviewId) }
  request(interviewId: string, actorId: string) { return this.repository.request(interviewId, actorId) }
  processPending(): Promise<boolean> {
    if (this.closing) return Promise.resolve(false)
    const work = this.run().finally(() => this.active.delete(work))
    this.active.add(work)
    return work
  }
  private async run(): Promise<boolean> {
    const job = await this.repository.claim()
    if (!job) return false
    const controller = new AbortController()
    let heartbeat: Promise<void> | undefined
    const pulse = () => {
      if (heartbeat || controller.signal.aborted || !this.repository.heartbeat) return
      heartbeat = this.repository.heartbeat(job).then(owned => {
        if (!owned) throw new Error('lease lost')
      }).catch(() => controller.abort(Object.assign(new Error('评分任务连接或版本已变化，已停止旧任务'), { code: 'SUMMARY_LEASE_LOST' })))
        .finally(() => { heartbeat = undefined })
    }
    const timer = setInterval(pulse, 15000)
    timer.unref()
    const previousReport = job.previousReport
    let report = previousReport ?? createUnscoredSummary([])
    try {
      const { segments, completionReview, transcriptWarnings = [], transcriptRoleReviewRequired = false } = await this.sessions.get(job.sessionId)
      report = createUnscoredSummary(segments)
      report.warnings.push(...transcriptWarnings)
      const uncertain = report.transcript.filter(turn => turn.role === 'unknown')
      if (uncertain.length) report.warnings.push('本次评分仅依据可靠候选人证据；' + uncertain.length + ' 段角色不确定内容未纳入，未覆盖内容不按零分处理。')
      report.warnings = [...new Set(report.warnings)]
      if (!report.transcript.length) {
        report.summary = '本场尚无已保存的语音转写，无法进行有证据的评分。'
        report.warnings.push('请检查录音是否成功保存，不能用参考面试表代替本场实际内容。')
      } else {
        const quality = assessTranscriptQuality(report.transcript, transcriptRoleReviewRequired)
        if (!quality.usable) {
          report.reviewRequired = true
          report.summary = quality.warning ?? '面试转写证据不足，暂不评分。'
          report.warnings.push(report.summary)
          report.warnings.push('不确定和混合发言已排除；可选择在面试结束后校正说话人并重新评分。')
          report.warnings = [...new Set(report.warnings)]
          report.sourceRevision = job.revision
          if (completionReview?.versionId) report.sourceTranscriptVersionId = completionReview.versionId
          await this.repository.save(job, report, null)
          return true
        }
        const context = await this.jobs.getApplicationJobContext(job.applicationId)
        if (!context) throw new Error('无法读取所属岗位，未使用其他岗位规则评分。')
        const env = await this.resolveAiEnv(job.applicationId)
        const config = loadQuestionSheetGeneratorConfig(env)
        const optimization = await this.optimizationForSession?.(job.sessionId) ?? {provisionalEvidence:false,compactEvaluation:false}
        // A full interview needs a larger budget than a short question-sheet request.
        // Each completed phase is checkpointed before the next model request.
        const timeoutMs = Math.min(300000, Math.max(config.timeoutMs, report.transcript.length >= 100 ? 300000 : 180000))
        const billingFetch = createBillingFetch(env, this.fetchImpl)
        const guardedFetch: typeof fetch = (url, init) => {
          controller.signal.throwIfAborted()
          return billingFetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal })
        }
        const checkpoints = this.repository.readCheckpoint && this.repository.writeCheckpoint ? {
          read: (key: string) => this.repository.readCheckpoint!(job, key),
          write: (key: string, value: unknown) => this.repository.writeCheckpoint!(job, key, value),
        } : undefined
        report = await meterAiOperation(env, 'interview_summary', 'summary:' + job.sessionId + ':' + job.revision,
          { sessionId: job.sessionId, revision: job.revision },
          () => createInterviewSummaryGenerator({ ...config, timeoutMs }, guardedFetch, undefined, undefined, {
            signal: controller.signal,
            ...optimization,
            ...(this.stagesForJob ? {stages:this.stagesForJob(job)} : {}),
            ...(this.cacheForSession ? { classificationCache: this.cacheForSession(job.sessionId) } : {}),
            ...(checkpoints ? { checkpoints, classificationBatchSize: 12 } : {}),
            maxRequestAttempts: this.repository.retry ? 1 : 4,
          }).generate({ ...report, model: config.model }, context),
          1, 'background', { retryUncertainAnalysis: true })
      }
      report.sourceRevision = job.revision
      if (completionReview?.versionId) report.sourceTranscriptVersionId = completionReview.versionId
      await this.repository.save(job, report, null)
    } catch (error) {
      if (controller.signal.aborted || (error as { code?: string })?.code === 'SUMMARY_LEASE_LOST') return true
      if (isExecutionBusy(error) && this.repository.defer) { await this.repository.defer(job); return true }
      const failure = error as { code?: string; retryable?: boolean }
      const retryable = failure.retryable === true || failure.code === 'MODEL_RESPONSE_INVALID'
      if (retryable && this.repository.retry && await this.repository.retry(job)) return true
      // A model failure must leave the complete transcript and all actual questions available.
      // Never replace an already evidenced report with an empty placeholder after regeneration fails.
      await this.repository.save(job, previousReport ?? report, error instanceof Error ? error.message : String(error), failure.code)
    } finally {
      clearInterval(timer)
      await heartbeat
    }
    return true
  }
}

export function createConfiguredInterviewSummaryService(providedPool?: ReturnType<typeof createDatabasePool>): InterviewSummaryService {
  const pool = providedPool ?? createDatabasePool()
  return new InterviewSummaryService(new InterviewSummaryRepository(pool), new LiveInterviewSessionRepository(pool),
    new QuestionSheetRepository(pool), createQuestionSheetAiResolver(pool, new EnterpriseAiStore(pool)), undefined,
    async () => { if (!providedPool) await pool.end() }, sessionId => classificationCache(pool, sessionId), job => summaryStages(pool,job.sessionId,job.claim,job.revision), async sessionId => {
      const row=(await pool.query('SELECT organization_id FROM interview_live_sessions WHERE id=$1::uuid',[sessionId])).rows[0]
      const settings = await pool.query<{ key: string; value: unknown }>("SELECT key,value FROM public.system_settings WHERE key IN ('runtime.interview_summary_optimization_organizations','runtime.interview_summary_provisional_evidence','runtime.interview_summary_compact_evaluation')")
      const values = new Map(settings.rows.map(item => [item.key, item.value]))
      return summaryOptimizationFlags(String(row?.organization_id ?? ''), {
        organizations: typeof values.get('runtime.interview_summary_optimization_organizations') === 'string' ? values.get('runtime.interview_summary_optimization_organizations') as string : '',
        provisionalEvidence: values.get('runtime.interview_summary_provisional_evidence') === true,
        compactEvaluation: values.get('runtime.interview_summary_compact_evaluation') === true,
      })
    })
}

export function startInterviewSummaryPoll(service: Pick<InterviewSummaryService, 'processPending'> & Partial<Pick<InterviewSummaryService, 'close'>>, intervalMs = 3000): () => Promise<void> {
  const stop = startBackgroundPoll({ intervalMs, concurrency: 2, run: async stopped => {
    for (let count = 0; count < 3 && !stopped() && await service.processPending(); count++) { /* Bounded drain. */ }
  }, onError: error => { console.error('[interview-summary]', error instanceof Error ? error.name : 'unknown') } })
  let closing: Promise<void> | undefined
  return () => closing ??= (async () => { try { await stop() } finally { await service.close?.() } })()
}
