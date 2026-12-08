import assert from 'node:assert/strict'
import { after, describe, it } from 'node:test'
import { loadConfig, loadWorkerRuntimeConfig } from '../src/config.js'
import { classifyFailure, shouldRetryFailure, WorkerFailure } from '../src/errors.js'
import { createResumeAnalysisHandler, type ResumeAnalysisResult } from '../src/handlers/resume-analysis.js'
import { InMemoryIdempotencyStore, createTaskExecutor } from '../src/runner.js'
import { beginTaskAttempt, createTask, hasAttemptsRemaining, TaskExhaustedError, TaskValidationError } from '../src/task.js'
import { HealthStateStore, createHealthServer } from '../src/health.js'
import { isTenantSchemaRoutingEnabled, startWorker } from '../src/worker.js'
import type { Pool } from 'pg'

const basePayload = {
  applicationId: 'app-1',
  resumeId: 'resume-1',
  fileName: 'resume.txt',
  mimeType: 'text/plain',
  text: '张三\nTypeScript Node.js PostgreSQL',
  source: 'test' as const,
}

function runtimeConfig(overrides: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}) {
  const values: Record<string, unknown> = {
    poll_postgres: true,
    use_llm_analysis: true,
    max_attempts: 3,
    concurrency: 3,
    poll_interval_ms: 1000,
    lease_duration_ms: 360_000,
    ...overrides,
  }
  const pool = { query: async () => ({ rows: Object.entries(values).map(([key, value]) => ({ key: `runtime.worker.${key}`, value })) }) } as unknown as Pool
  return loadWorkerRuntimeConfig(pool, loadConfig(env, 'test-host'))
}

void describe('worker task runtime', () => {
  it('rejects watermark-only content before calling any analyzer', async () => {
    let calls = 0
    const executor = createTaskExecutor({ handlers: { 'resume-analysis': createResumeAnalysisHandler({ analyze: async () => {
      calls++
      throw new Error('must not run')
    } }) } })
    const task = createTask({ type: 'resume-analysis', payload: { ...basePayload, text: 'b43175958f5b36471H1_09-7GFdYy4i3WfOXWOCkn_bUPhBh' }, maxAttempts: 2, idempotencyKey: 'watermark-body' })
    const result = await executor.execute(task)
    assert.equal(result.status, 'failed')
    assert.equal(result.failure?.code, 'RESUME_BODY_MISSING')
    assert.equal(result.retryable, false)
    assert.equal(calls, 0)
  })
  it('validates task envelopes and advances attempts', () => {
    const task = createTask({ type: 'resume-analysis', payload: basePayload, maxAttempts: 2, idempotencyKey: 'idem-1' })
    assert.equal(task.attempts, 0)
    assert.equal(hasAttemptsRemaining(task), true)
    const started = beginTaskAttempt(task, new Date('2026-09-09T00:00:00.000Z'))
    assert.equal(started.attempts, 1)
    assert.equal(started.updatedAt, '2026-09-09T00:00:00.000Z')
    assert.throws(() => beginTaskAttempt({ ...started, attempts: 2 }), TaskExhaustedError)
    assert.throws(() => createTask({ type: 'resume-analysis', payload: basePayload, maxAttempts: 0, idempotencyKey: 'bad' }), TaskValidationError)
  })

  it('rejects garbled inline and loaded text before model calls without automatic retries', async () => {
    for (const inline of [true, false]) {
      let calls = 0
      const damaged = 'Python Software Engineer ' + '\uFFFD'.repeat(60)
      const executor = createTaskExecutor({ handlers: { 'resume-analysis': createResumeAnalysisHandler({
        loadText: async () => ({ text: damaged, fileName: 'resume.pdf' }),
        analyze: async () => { calls++; throw new Error('must not run') },
      }) } })
      const task = createTask({ type: 'resume-analysis', payload: { ...basePayload, text: inline ? damaged : '', storageKey: 'resumes/damaged.pdf' }, maxAttempts: 3, idempotencyKey: `damaged-${inline}` })
      const result = await executor.execute(task)
      assert.equal(result.status, 'failed')
      assert.equal(result.failure?.code, 'RESUME_TEXT_GARBLED')
      assert.equal(result.retryable, false)
      assert.equal(calls, 0)
      assert.equal(result.result, undefined)
    }
  })

  it('classifies retryable failures only while attempts remain', () => {
    assert.deepEqual(classifyFailure(new WorkerFailure('temporary queue outage', { category: 'dependency_unavailable' })), {
      category: 'dependency_unavailable',
      message: 'temporary queue outage',
      retryable: true,
    })
    assert.equal(shouldRetryFailure(new Error('invalid required field'), 1, 3), false)
    assert.equal(shouldRetryFailure(new WorkerFailure('timeout', { category: 'timeout' }), 1, 3), true)
    assert.equal(shouldRetryFailure(new WorkerFailure('timeout', { category: 'timeout' }), 3, 3), false)
  })

  it('runs resume analysis with an advisory-only result and de-duplicates successes', async () => {
    let calls = 0
    const store = new InMemoryIdempotencyStore()
    const executor = createTaskExecutor({
      idempotencyStore: store,
      now: () => '2026-09-09T00:00:00.000Z',
      handlers: {
        'resume-analysis': async (task, context) => {
          calls += 1
          return createResumeAnalysisHandler()(task, context)
        },
      },
    })
    const task = createTask({ type: 'resume-analysis', payload: basePayload, maxAttempts: 3, idempotencyKey: 'idem-success' })
    const first = await executor.execute<ResumeAnalysisResult>(task)
    const second = await executor.execute<ResumeAnalysisResult>(task)
    assert.equal(first.status, 'completed')
    assert.equal(first.attempts, 1)
    assert.equal(second.status, 'skipped')
    assert.equal(second.attempts, 1)
    assert.equal(calls, 1)
    assert.equal(first.result?.safety.advisoryOnly, true)
    assert.equal(first.result?.safety.applicationStatusMutation, 'none')
    assert.equal(first.result?.analysis.engine, 'deterministic-rules')
    assert.ok(first.result?.analysis.report.assessment)
  })

  it('does not invoke the handler twice for concurrent duplicate deliveries', async () => {
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const executor = createTaskExecutor({
      handlers: {
        'resume-analysis': async () => {
          calls += 1
          await gate
          return { taskType: 'resume-analysis', status: 'completed', safety: { advisoryOnly: true, applicationStatusMutation: 'none' } } as ResumeAnalysisResult
        },
      },
    })
    const task = createTask({ type: 'resume-analysis', payload: basePayload, maxAttempts: 3, idempotencyKey: 'idem-concurrent' })
    const firstPromise = executor.execute<ResumeAnalysisResult>(task)
    const secondPromise = executor.execute<ResumeAnalysisResult>(task)
    await new Promise((resolve) => setImmediate(resolve))
    release()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(first.status, 'completed')
    assert.equal(second.status, 'skipped')
    assert.equal(calls, 1)
  })

  it('returns a retryable result for transient handler failures', async () => {
    const executor = createTaskExecutor({
      handlers: {
        'resume-analysis': async () => {
          throw new WorkerFailure('model timeout', { category: 'timeout', code: 'MODEL_TIMEOUT' })
        },
      },
    })
    const task = createTask({ type: 'resume-analysis', payload: basePayload, maxAttempts: 2, idempotencyKey: 'idem-timeout' })
    const result = await executor.execute(task)
    assert.equal(result.status, 'failed')
    assert.equal(result.attempts, 1)
    assert.equal(result.retryable, true)
    assert.equal(result.failure?.code, 'MODEL_TIMEOUT')
  })

  it('rejects unsupported task types with a stable validation failure', async () => {
    const executor = createTaskExecutor()
    const result = await executor.execute({
      id: 'task-unsupported',
      type: 'offer-send',
      payload: {},
      attempts: 0,
      maxAttempts: 3,
      idempotencyKey: 'idem-unsupported',
      createdAt: '2026-09-09T00:00:00.000Z',
    })
    assert.equal(result.status, 'failed')
    assert.equal(result.retryable, false)
    assert.equal(result.failure?.code, 'UNSUPPORTED_TASK_TYPE')
  })
})

it('enables tenant schema routing only when explicitly switched on', () => {
  assert.equal(isTenantSchemaRoutingEnabled({}), false)
  assert.equal(isTenantSchemaRoutingEnabled({ TENANT_SCHEMA_ROUTING: 'off' }), false)
  assert.equal(isTenantSchemaRoutingEnabled({ TENANT_SCHEMA_ROUTING: ' ON ' }), false)
  assert.equal(isTenantSchemaRoutingEnabled({ TENANT_SCHEMA_ROUTING: 'on' }), true)
})

void describe('worker health', () => {
  let server: ReturnType<typeof createHealthServer> | undefined
  after(async () => {
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()))
  })

  it('serves health and readiness probes', async () => {
    const config = loadConfig({ WORKER_HEALTH_PORT: '0', WORKER_ID: 'test-worker' }, 'test-host')
    const state = new HealthStateStore(config, () => '2026-09-09T00:00:00.000Z')
    server = createHealthServer(state)
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}`
    const health = await fetch(`${base}/health`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).status, 'starting')
    const readyBefore = await fetch(`${base}/ready`)
    assert.equal(readyBefore.status, 503)
    state.setState('ready')
    const readyAfter = await fetch(`${base}/ready`)
    assert.equal(readyAfter.status, 200)
  })

  it('loads ClamAV scanning only when a host is configured', () => {
    const disabled = loadConfig({}, 'test-host')
    const enabled = loadConfig({ CLAMAV_HOST: 'clamav', CLAMAV_PORT: '3311', CLAMAV_TIMEOUT_MS: '45000' }, 'test-host')
    assert.equal(disabled.clamavHost, undefined)
    assert.equal(enabled.clamavHost, 'clamav')
    assert.equal(enabled.clamavPort, 3311)
    assert.equal(enabled.clamavTimeoutMs, 45_000)
  })

  it('reports ClamAV as not configured when no scanner host is set', () => {
    const state = new HealthStateStore(loadConfig({}, 'test-host'))
    assert.equal(state.snapshot().externalDependencies.clamav, 'not_configured')
  })

  it('loads task policy from PostgreSQL and ignores legacy business environment settings', async () => {
    const disabled = loadConfig({ OPENAI_BASE_URL: 'https://llm.example/v1' }, 'test-host')
    const enabled = loadConfig({
      OPENAI_BASE_URL: 'https://llm.example/v1/',
      OPENAI_API_KEY: 'secret',
      OPENAI_MODEL: 'resume-model',
      OPENAI_TIMEOUT_MS: '45000',
      WORKER_USE_LLM_ANALYSIS: 'false',
      WORKER_LEASE_DURATION_MS: '200000',
    }, 'test-host')
    assert.equal('openai' in disabled, false)
    assert.equal('openai' in enabled, false)
    assert.equal(enabled.leaseDurationMs, 360_000)
    assert.equal(enabled.useLlmAnalysis, true)
    assert.equal((await runtimeConfig({ poll_postgres: false, use_llm_analysis: false, lease_duration_ms: 60_000 })).useLlmAnalysis, false)
    assert.equal((await runtimeConfig({ lease_duration_ms: 350_000 })).leaseDurationMs, 350_000)
  })

  it('loads bounded worker concurrency from PostgreSQL', async () => {
    assert.equal(loadConfig({}, 'test-host').concurrency, 3)
    assert.equal((await runtimeConfig({ concurrency: 8 }, { WORKER_CONCURRENCY: '2' })).concurrency, 8)
    await assert.rejects(runtimeConfig({ concurrency: 0 }), /WORKER_RUNTIME_SETTING_INVALID:concurrency/)
    assert.equal((await runtimeConfig({ concurrency: 20 })).concurrency, 20)
    await assert.rejects(runtimeConfig({ concurrency: 21 }), /WORKER_RUNTIME_SETTING_INVALID:concurrency/)
  })

  it('reports selected object storage readiness when the worker starts', async () => {
    const config = loadConfig({ WORKER_HEALTH_PORT: '0', WORKER_ID: 'storage-health-worker' }, 'test-host')
    const runtime = await startWorker(config, {
      storage: {
        kind: 'local', put: async () => undefined, get: async () => Buffer.alloc(0), delete: async () => undefined,
        health: async () => true,
      },
    })
    try {
      assert.equal(runtime.health.snapshot().externalDependencies.objectStorage, 'ok')
    } finally {
      await runtime.close()
    }
  })

  it('reports unavailable object storage without preventing worker readiness', async () => {
    const config = loadConfig({ WORKER_HEALTH_PORT: '0', WORKER_ID: 'storage-unavailable-worker' }, 'test-host')
    const runtime = await startWorker(config, {
      storage: {
        kind: 'local', put: async () => undefined, get: async () => Buffer.alloc(0), delete: async () => undefined,
        health: async () => false,
      },
    })
    try {
      assert.equal(runtime.health.snapshot().externalDependencies.objectStorage, 'unavailable')
      assert.equal(runtime.health.snapshot().status, 'ready')
    } finally {
      await runtime.close()
    }
  })

  it('重复关闭等待同一次在途领取排空，外部连接池不被关闭', async () => {
    let release!: () => void, enter!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { enter = resolve })
    let poolCloses = 0, clientReleases = 0, storageCloses = 0, ended = false
    const pool = { connect: async () => {
      enter(); await pending
      return { query: async () => ({ rows: [] }), release() { clientReleases++ } }
    }, end: async () => { poolCloses++ } } as unknown as Pool
    const config = { ...loadConfig({ WORKER_HEALTH_PORT: '0' }, 'test-host'), pollPostgres: true, concurrency: 1 }
    const runtime = await startWorker(config, { pool, preflight: async () => {},
      storage: { kind: 'local', put: async () => {}, get: async () => Buffer.alloc(0), delete: async () => {}, health: async () => true,
        close: async () => { storageCloses++ } },
    })
    try {
      await entered
      const closing = runtime.close()
      assert.equal(runtime.close(), closing)
      void closing.then(() => { ended = true })
      await Promise.resolve()
      assert.equal(ended, false)
      assert.equal(runtime.health.snapshot().status, 'stopping')
      release(); await closing
      assert.equal(runtime.health.snapshot().status, 'stopped')
      assert.equal(runtime.healthServer.listening, false)
      assert.equal(poolCloses, 0)
      assert.equal(storageCloses, 0)
      assert.equal(clientReleases, 1)
    } finally { release(); await runtime.close() }
  })

  it('不可取消的外部领取超时失败，立即停止健康监听且不越权关闭外部资源', async () => {
    let release!: () => void, enter!: () => void, poolCloses = 0
    const pending = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { enter = resolve })
    const pool = { connect: async () => {
      enter(); await pending
      return { query: async () => ({ rows: [] }), release() {} }
    }, end: async () => { poolCloses++ } } as unknown as Pool
    const config = { ...loadConfig({ WORKER_HEALTH_PORT: '0', WORKER_SHUTDOWN_TIMEOUT_MS: '100' }, 'test-host'), pollPostgres: true, concurrency: 1 }
    const runtime = await startWorker(config, { pool, preflight: async () => {},
      storage: { kind: 'local', put: async () => {}, get: async () => Buffer.alloc(0), delete: async () => {}, health: async () => true },
    })
    await entered
    const closing = runtime.close()
    try {
      assert.equal(runtime.close(), closing)
      await assert.rejects(closing, (error: unknown) => (error as { code?: string }).code === 'SHUTDOWN_TIMEOUT')
      assert.equal(runtime.health.snapshot().status, 'degraded')
      assert.equal(runtime.healthServer.listening, false)
      assert.equal(poolCloses, 0)
    } finally { release(); await new Promise(resolve => setTimeout(resolve, 20)) }
    await assert.rejects(runtime.close(), (error: unknown) => (error as { code?: string }).code === 'SHUTDOWN_TIMEOUT')
  })

  it('后台领取故障透传到注入的诊断日志，不丢失启动器日志配置', async () => {
    const messages: string[] = []
    let observed!: () => void
    const logged = new Promise<void>(resolve => { observed = resolve })
    const pool = { connect: async () => { throw new Error('synthetic-claim-failure') } } as unknown as Pool
    const config = { ...loadConfig({ WORKER_HEALTH_PORT: '0' }, 'test-host'), pollPostgres: true, concurrency: 1 }
    const runtime = await startWorker(config, { pool, preflight: async () => {},
      logger: { error: (...args: unknown[]) => { messages.push(args.map(String).join(' ')); observed() }, warn: () => {}, log: () => {} },
      storage: { kind: 'local', put: async () => {}, get: async () => Buffer.alloc(0), delete: async () => {}, health: async () => true },
    })
    try {
      await logged
      assert.ok(messages.some(message => message.includes('synthetic-claim-failure')))
    } finally { await runtime.close() }
  })

  it('只读门禁失败时不启动领取、健康端口或关闭外部资源', async () => {
    let connections = 0, closes = 0, healthCalls = 0
    const pool = { connect: async () => { connections++; throw new Error('must not claim') }, end: async () => { closes++ } } as unknown as Pool
    const config = { ...loadConfig({ WORKER_HEALTH_PORT: '0' }, 'test-host'), pollPostgres: true }
    await assert.rejects(startWorker(config, { pool,
      preflight: async () => { throw new Error('synthetic release gate failure') },
      storage: { kind: 'local', put: async () => {}, get: async () => Buffer.alloc(0), delete: async () => {}, health: async () => { healthCalls++; return true } },
    }), /synthetic release gate failure/)
    assert.equal(connections, 0)
    assert.equal(closes, 0)
    assert.equal(healthCalls, 0)
  })
})

