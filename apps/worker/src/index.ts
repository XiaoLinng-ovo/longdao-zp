import { fileURLToPath } from 'node:url'
import { loadConfig, loadWorkerRuntimeConfig, type WorkerConfig } from './config.js'
import { WorkerFailure, classifyFailure, isRetryableFailure, shouldRetryFailure } from './errors.js'
import { HealthStateStore, createHealthServer, startHealthServer, type HealthSnapshot } from './health.js'
import { createResumeAnalysisHandler, resumeAnalysisHandler } from './handlers/resume-analysis.js'
import { createTaskExecutor, InMemoryIdempotencyStore, TaskExecutor } from './runner.js'
import { beginTaskAttempt, createTask, hasAttemptsRemaining, isSupportedTaskType, TaskExhaustedError, TaskValidationError, validateTaskEnvelope, type CreateTaskInput, type TaskEnvelope, type TaskHandler, type TaskHandlerContext, type TaskType } from './task.js'
import { startWorker, type StartWorkerOptions, type WorkerRuntime } from './worker.js'
import { ClamdClient } from './security/clamd-client.js'
import { processNextResumeScan, startResumeScanPoll } from './security/resume-scan.js'
import { createOpenAIResumeAnalyzer } from './handlers/openai-resume-analyzer.js'
import { createWorkerPool, loadWorkerPoolConfig } from './db/pool.js'
import { loadSharedAnalysisBudgetFromPostgres } from './db/shared-analysis-budget.js'

export {
  beginTaskAttempt,
  classifyFailure,
  createHealthServer,
  createResumeAnalysisHandler,
  createTask,
  createTaskExecutor,
  hasAttemptsRemaining,
  HealthStateStore,
  InMemoryIdempotencyStore,
  isRetryableFailure,
  loadConfig,
  resumeAnalysisHandler,
  shouldRetryFailure,
  startHealthServer,
  startWorker,
  TaskExecutor,
  TaskExhaustedError,
  TaskValidationError,
  validateTaskEnvelope,
  isSupportedTaskType,
  WorkerFailure,
  ClamdClient,
  processNextResumeScan,
  startResumeScanPoll,
  createOpenAIResumeAnalyzer,
}

export type {
  CreateTaskInput,
  HealthSnapshot,
  StartWorkerOptions,
  TaskEnvelope,
  TaskHandler,
  TaskHandlerContext,
  TaskType,
  WorkerConfig,
  WorkerRuntime,
}

const entrypoint = process.argv[1] ? fileURLToPath(import.meta.url) === process.argv[1] : false

if (entrypoint) {
  let config = loadConfig()
  let runtime: WorkerRuntime | undefined
  let runtimePool: ReturnType<typeof createWorkerPool> | undefined
  let stopping = false

  const stop = async (signal: string): Promise<void> => {
    if (stopping) return
    stopping = true
    console.log(`${config.appName} received ${signal}; stopping`)
    try {
      await runtime?.close()
      await runtimePool?.end()
    } catch (error: unknown) {
      console.error('Failed to stop worker cleanly', error)
      process.exitCode = 1
    }
  }

  process.once('SIGINT', () => void stop('SIGINT'))
  process.once('SIGTERM', () => void stop('SIGTERM'))

  void (async () => {
    runtimePool = createWorkerPool(loadWorkerPoolConfig())
    config = await loadWorkerRuntimeConfig(runtimePool, config)
    const sharedBudget = await loadSharedAnalysisBudgetFromPostgres(runtimePool)
    return startWorker(config, { pool: runtimePool, sharedBudget })
  })()
    .then(async (started) => {
      runtime = started
      if (stopping) { await started.close(); await runtimePool?.end(); return }
      const address = started.healthServer.address()
      const displayAddress = typeof address === 'string' ? address : `${address?.address}:${address?.port}`
      console.log(`${config.appName} ${config.appVersion} ready on ${displayAddress}; queue=${config.queueName}; concurrency=${config.concurrency}; postgresPolling=${config.pollPostgres}`)
    })
    .catch((error: unknown) => {
      void runtimePool?.end().catch(() => undefined)
      if ((error as { code?: string }).code === 'EADDRINUSE') {
        console.error(`Worker health port ${config.healthHost}:${config.healthPort} is already in use. Stop the old Worker or set WORKER_HEALTH_PORT to a free port.`)
      }
      console.error('Failed to start worker', error)
      process.exitCode = 1
    })
}
