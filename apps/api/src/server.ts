import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import type { Pool } from 'pg'
import { createInterviewObjectStorageFromEnv, createObjectStorageFromEnv } from '@smartrecruit-pro/object-storage'
import { attachBilledStreamGateway } from './interviews/billed-stream-gateway.js'
import { createPlatformAccessMiddleware } from './platform/access.js'
import { PlatformService } from './platform/service.js'
import { createSystemAdministrationAccessMiddleware } from './admin/access.js'
import { PaymentService } from './payments/service.js'
import { paymentRoutes } from './payments/routes.js'
import { loadConfig, type AppConfig } from './config.js'
import { compose, type RequestContext } from './http.js'
import { errorMiddleware } from './error-middleware.js'
import { requestIdMiddleware } from './middleware.js'
import { attachAuth } from './auth/middleware.js'
import { createAccountWriteSecurityMiddleware } from './auth/account-write-security.js'
import { AuthService, createAuthSessionStore } from './auth/auth-service.js'
import { loadAuthSecurityPolicy } from './auth/security-policy.js'
import { createWorkspaceContextMiddleware } from './auth/workspace-context.js'
import { createIdempotencyMiddleware } from './idempotency.js'
import { PostgresIdempotencyStore } from './idempotency-postgres.js'
import { createDatabasePool } from './db/connection.js'
import { PlatformRuntimeSettingsStore, readSystemSetting } from './admin/platform-runtime-settings.js'
import { sendSmtpMail } from './integrations/email/smtp.js'
import { checkReleaseReadiness } from './db/release-readiness.js'
import { createRouteMiddleware, notFoundMiddleware } from './routes.js'
import { usesDatabaseChannelLogin } from './integrations/channels/automation/login-runtime-settings.js'
import { startQuestionSheetPoll } from './interviews/question-sheet-service.js'
import { createConfiguredQuestionPreparationService } from './interviews/question-preparation-runtime.js'
import { startQuestionPreparationPoll } from './interviews/question-preparation-service.js'
import { createConfiguredQuestionSheetService } from './interviews/question-sheet-runtime.js'
import { createConfiguredInterviewSummaryService, startInterviewSummaryPoll } from './interviews/interview-summary-service.js'
import { createConfiguredInterviewTranscriptPostprocessService, startInterviewTranscriptPostprocessPoll } from './interviews/interview-transcript-postprocess-service.js'
import { createConfiguredLiveAudioTranscriptionService, startLiveAudioTranscriptionPoll } from './interviews/live-audio-transcription.js'
import { createConfiguredSemanticRoleService, startSemanticRolePoll } from './interviews/semantic-role-service.js'
import { createResumeUploadAdmission, loadResumeUploadLimitsFromPostgres } from './recruiting/upload-admission.js'
import { analysisQueueDepth } from './recruiting/analysis-capacity.js'
import { tenantBackgroundService } from './db/tenant-background.js'
import { ObjectCleanupService } from './recruiting/object-cleanup.js'
import { createConfiguredPersistentFullAudioTranscription, startPersistentFullAudioPoll } from './interviews/persistent-full-audio.js'
import { startBackgroundPoll } from './background-poll.js'
import { InterviewSummaryPreanalysisService } from './interviews/interview-summary-preanalysis.js'
import { InterviewSummaryRecovery } from './interviews/interview-summary-recovery.js'
import { createShutdownBudget, runWithRuntimeSignal, type ShutdownBudget } from '@smartrecruit-pro/runtime-lifecycle'

interface AppOptions { paymentService?: PaymentService; poolFactory?: () => Pool; preflight?: (pool: Pool) => Promise<void> }
export type HttpApp = ((req: IncomingMessage, res: ServerResponse) => void) & {
  pool: Pool
  authenticate(context: RequestContext): Promise<void>
  initializeChannelLogin(): Promise<void>
  stopAccepting(): void
  close(): Promise<void>
  readonly shutdownBudget: ShutdownBudget
}
export type HttpServer = Server & { closeAsync(): Promise<void> }

export function createApp(config: AppConfig = loadConfig(), options: AppOptions = {}): HttpApp {
  if (process.env.NODE_ENV !== 'test' && usesDatabaseChannelLogin()) throw new Error('CHANNEL_LOGIN_DB_CONFIG_REQUIRES_START_SERVER')
  return buildApp(config, options)
}

function buildApp(config: AppConfig, options: AppOptions): HttpApp {
  const budget = createShutdownBudget(config.shutdownTimeoutMs ?? 10000)
  return runWithRuntimeSignal(budget.signal, () => createScopedApp(config, options, budget))
}

function createScopedApp(config: AppConfig, options: AppOptions, budget: ShutdownBudget): HttpApp {
  const pool = (options.poolFactory ?? createDatabasePool)()
  let routes: ReturnType<typeof createRouteMiddleware>
  let auth: AuthService
  let pipeline: ReturnType<typeof compose>
  try {
    auth = new AuthService(createAuthSessionStore(process.env, pool), {
      ...(process.env.NODE_ENV === 'test' ? {} : { resolveSecurityPolicy: () => loadAuthSecurityPolicy(pool) }),
      verificationMailer: { send: async input => sendSmtpMail(input, await new PlatformRuntimeSettingsStore(pool).get('smtp') as NodeJS.ProcessEnv) },
    })
    routes = createRouteMiddleware(pool, auth)
    const uploadAdmission = createResumeUploadAdmission({
      ...(process.env.NODE_ENV === 'test' ? {} : {
        resolveLimits: () => loadResumeUploadLimitsFromPostgres(pool),
        queueDepth: (workspaceId: string) => analysisQueueDepth(pool, workspaceId),
      }),
    })
    pipeline = compose([
      errorMiddleware, requestIdMiddleware,
      async (context, next) => { await attachAuth(context, auth); await next() },
      createAccountWriteSecurityMiddleware(),
      createWorkspaceContextMiddleware(undefined, pool),
      createSystemAdministrationAccessMiddleware(auth),
      createPlatformAccessMiddleware(new PlatformService(pool)),
      uploadAdmission,
      paymentRoutes(options.paymentService ?? new PaymentService(pool)),
      createIdempotencyMiddleware(process.env.NODE_ENV === 'test' ? {} : {
        store: new PostgresIdempotencyStore(pool), resolveEnabled: () => readSystemSetting(pool, 'runtime.idempotency_enabled', true),
      }),
      routes.middleware, notFoundMiddleware,
    ])
  } catch (error) {
    void pool.end().catch(() => console.warn('启动失败后的数据库资源回收失败'))
    throw error
  }
  let accepting = true, closing: Promise<void> | undefined
  const requests = new Set<Promise<void>>()
  const app = (req: IncomingMessage, res: ServerResponse) => {
    if (!accepting) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', connection: 'close' })
      res.end(JSON.stringify({ ok: false, error: 'SERVER_CLOSING' }))
      return
    }
    let url: URL
    try { url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost')) }
    catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', connection: 'close' })
      res.end(JSON.stringify({ ok: false, error: 'INVALID_REQUEST_URL' }))
      return
    }
    const context: RequestContext = { req, res, config, requestId: '', auth: undefined, url }
    const work = Promise.resolve(runWithRuntimeSignal(budget.signal, () => pipeline(context, async () => undefined))).catch(() => {
      if (!res.headersSent) { res.writeHead(500); res.end() }
      else if (!res.writableEnded) res.destroy()
    })
    requests.add(work)
    void work.then(() => requests.delete(work))
  }
  return Object.assign(app, {
    pool, shutdownBudget: budget, authenticate: (context: RequestContext) => runWithRuntimeSignal(budget.signal, () => attachAuth(context, auth)),
    initializeChannelLogin: () => runWithRuntimeSignal(budget.signal, routes.initializeChannelLogin),
    stopAccepting: () => { accepting = false },
    close: () => {
      accepting = false
      return closing ??= budget.run('接口请求、路由与连接池', async () => {
        try { await Promise.all(requests); await routes.close() }
        finally { await pool.end() }
      })
    },
  })
}

function buildHttpServer(app: HttpApp, config: AppConfig) {
  const server = createServer(app) as HttpServer
  app.shutdownBudget.signal.addEventListener('abort', () => server.closeAllConnections(), { once: true })
  let stopGateway: () => Promise<void>
  try { stopGateway = attachBilledStreamGateway(server, config, { pool: app.pool, authenticate: app.authenticate }) }
  catch (error) { void app.close().catch(() => undefined); throw error }
  const stoppers: Array<() => Promise<void>> = []
  let closing: Promise<void> | undefined, httpClosing: Promise<void> | undefined
  const drain = () => {
    app.stopAccepting()
    return closing ??= app.shutdownBudget.run('HTTP网关与后台任务', async () => {
      const outcomes = await Promise.allSettled([stopGateway(), ...stoppers.map(stop => stop())])
      try {
        const failures = outcomes.filter((item): item is PromiseRejectedResult => item.status === 'rejected')
        if (failures.length) throw new AggregateError(failures.map(item => item.reason), '后台任务关闭失败')
      } finally { await app.close() }
    })
  }
  const close = server.close.bind(server)
  const closeAll = () => httpClosing ??= app.shutdownBudget.run('HTTP监听与全部资源', async () => {
    app.stopAccepting()
    const nativeClose = new Promise<void>((resolve, reject) => close(error => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
      else resolve()
    }))
    const outcomes = await Promise.allSettled([nativeClose, drain()])
    const failures = outcomes.filter((item): item is PromiseRejectedResult => item.status === 'rejected')
    if (failures.length === 1) throw failures[0]!.reason
    if (failures.length) throw new AggregateError(failures.map(item => item.reason), '服务器及资源关闭失败')
  })
  server.close = ((callback?: (error?: Error) => void) => {
    void closeAll().then(() => callback?.(), failure => {
      if (callback) callback(failure)
      else console.warn('服务器关闭失败，请检查残余资源')
    })
    return server
  }) as typeof server.close
  server.closeAsync = closeAll
  server.once('close', () => { void drain().catch(() => console.warn('服务器资源关闭失败')) })
  return { server, app, stoppers }
}

export function createHttpServer(config: AppConfig = loadConfig(), options: AppOptions = {}): HttpServer {
  return buildHttpServer(createApp(config, options), config).server
}

async function startBackgroundServices(pool: Pool, stoppers: Array<() => Promise<void>>, options: AppOptions): Promise<void> {
  if (process.env.NODE_ENV === 'test') return
  const settingNames: Record<string, string> = {
    OBJECT_CLEANUP_POLL: 'object_cleanup', INTERVIEW_QUESTION_PREPARATION_POLL: 'interview_question_preparation',
    QUESTION_SHEET_POLL: 'question_sheet', INTERVIEW_AUDIO_POLL: 'interview_audio',
    INTERVIEW_TRANSCRIPT_POSTPROCESS_POLL: 'interview_transcript_postprocess', INTERVIEW_ROLE_REVIEW_POLL: 'interview_role_review',
    INTERVIEW_SUMMARY_POLL: 'interview_summary', INTERVIEW_SUMMARY_RECOVERY_POLL: 'interview_summary_recovery',
    INTERVIEW_SUMMARY_PREANALYSIS: 'interview_summary_preanalysis',
  }
  const enabled = async (key: string) => await readSystemSetting<boolean>(pool, 'runtime.background.' + settingNames[key], true) === true
  if (await enabled('OBJECT_CLEANUP_POLL')) {
    const resumes = createObjectStorageFromEnv(process.env, process.env.RECRUITING_QUARANTINE_ROOT || resolve(process.cwd(), '../../data/resumes/quarantine'))
    const interviews = createInterviewObjectStorageFromEnv(process.env)
    const cleanup = new ObjectCleanupService(pool, resumes, interviews)
    const stop = startBackgroundPoll({ intervalMs: 10_000, immediate: false, run: async () => { await cleanup.processPending() },
      onError: () => console.warn('文件清理任务执行失败，请检查数据库迁移及存储状态') })
    let closing: Promise<void> | undefined
    stoppers.push(() => closing ??= (async () => {
      try { await stop() } finally { await Promise.all([resumes.close?.(), interviews.close?.()]) }
    })())
  }
  if (await enabled('INTERVIEW_QUESTION_PREPARATION_POLL')) stoppers.push(startQuestionPreparationPoll(tenantBackgroundService(createConfiguredQuestionPreparationService({ pool }), 'processPending', pool)))
  if (await enabled('QUESTION_SHEET_POLL')) {
    const interval = await readSystemSetting<number>(pool, 'runtime.question_sheet_poll_interval_ms', 5000)
    if (!Number.isSafeInteger(interval) || interval < 100 || interval > 60_000) throw new Error('RUNTIME_SETTING_INVALID:runtime.question_sheet_poll_interval_ms')
    stoppers.push(startQuestionSheetPoll({ service: tenantBackgroundService(createConfiguredQuestionSheetService(pool), 'processPendingGeneration', pool), pollIntervalMs: interval }))
  }
  if (await enabled('INTERVIEW_AUDIO_POLL')) {
    const audioConcurrency = await readSystemSetting<number>(pool, 'runtime.ai_audio_global_concurrency', 1)
    if (!Number.isSafeInteger(audioConcurrency) || audioConcurrency < 1 || audioConcurrency > 32) throw new Error('RUNTIME_SETTING_INVALID:runtime.ai_audio_global_concurrency')
    stoppers.push(startLiveAudioTranscriptionPoll(tenantBackgroundService(createConfiguredLiveAudioTranscriptionService(pool), 'processPending', pool), 1000, audioConcurrency))
    stoppers.push(startPersistentFullAudioPoll(createConfiguredPersistentFullAudioTranscription(pool)))
  }
  if (await enabled('INTERVIEW_TRANSCRIPT_POSTPROCESS_POLL')) stoppers.push(startInterviewTranscriptPostprocessPoll(tenantBackgroundService(createConfiguredInterviewTranscriptPostprocessService(pool), 'processPending', pool)))
  if (await enabled('INTERVIEW_ROLE_REVIEW_POLL')) stoppers.push(startSemanticRolePoll(tenantBackgroundService(createConfiguredSemanticRoleService(pool), 'processPending', pool)))
  if (await enabled('INTERVIEW_SUMMARY_POLL')) stoppers.push(startInterviewSummaryPoll(tenantBackgroundService(createConfiguredInterviewSummaryService(pool), 'processPending', pool)))
  if (await enabled('INTERVIEW_SUMMARY_POLL') && await enabled('INTERVIEW_SUMMARY_RECOVERY_POLL')) {
    const recovery = tenantBackgroundService(new InterviewSummaryRecovery(pool), 'processPending', pool)
    stoppers.push(startBackgroundPoll({ intervalMs: 10000, run: async () => { await recovery.processPending() },
      onError: () => console.warn('[interview-summary-recovery] poll failed') }))
  }
  if (await enabled('INTERVIEW_SUMMARY_PREANALYSIS')) {
    const preanalysis = tenantBackgroundService(new InterviewSummaryPreanalysisService(pool), 'processPending', pool)
    stoppers.push(startBackgroundPoll({ intervalMs: 15000, run: async () => { await preanalysis.processPending() },
      onError: () => console.warn('[interview-summary-preanalysis] poll failed') }))
  }
  const payments = options.paymentService ?? new PaymentService(pool)
  stoppers.push(startBackgroundPoll({ intervalMs: 60_000, immediate: false, run: async () => { await payments.reconcile() },
    onError: () => console.warn('支付核对任务执行失败，已保留待核对状态') }))
}

export async function startServer(config: AppConfig = loadConfig(), options: AppOptions = {}): Promise<HttpServer> {
  const app = buildApp(config, options)
  const { server, stoppers } = buildHttpServer(app, config)
  try {
    await (options.preflight ?? checkReleaseReadiness)(app.pool)
    await app.initializeChannelLogin()
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => { server.off('listening', onListening); reject(error) }
      const onListening = () => { server.off('error', onError); resolve() }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(config.port, config.host)
    })
    await runWithRuntimeSignal(app.shutdownBudget.signal, () => startBackgroundServices(app.pool, stoppers, options))
    return server
  } catch (error) {
    try { await server.closeAsync() }
    catch (failure) { throw new AggregateError([error, failure], '服务器启动及回收失败') }
    throw error
  }
}
