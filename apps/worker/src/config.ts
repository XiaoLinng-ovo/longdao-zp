import os from 'node:os'
import type { Pool } from 'pg'

export interface WorkerConfig {
  appName: string
  appVersion: string
  nodeEnv: string
  workerId: string
  queueName: string
  maxAttempts: number
  concurrency: number
  pollIntervalMs: number
  leaseDurationMs: number
  healthHost: string
  healthPort: number
  shutdownTimeoutMs: number
  pollPostgres: boolean
  useLlmAnalysis: boolean
  clamavHost?: string
  clamavPort: number
  clamavTimeoutMs: number
  quarantineRoot?: string
}

function readInteger(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  options: { minimum: number; maximum?: number },
): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback

  const value = Number(raw)
  if (!Number.isInteger(value) || value < options.minimum || (options.maximum !== undefined && value > options.maximum)) {
    const maximumMessage = options.maximum === undefined ? '' : ` and <= ${options.maximum}`
    throw new Error(`${name} must be an integer >= ${options.minimum}${maximumMessage}`)
  }
  return value
}

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  return readInteger(env, name, fallback, { minimum: 0, maximum: 65535 })
}

/**
 * Loads process configuration without opening any external connection.
 * Passing an environment object and hostname keeps tests deterministic.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  hostname: string = os.hostname(),
): WorkerConfig {
  const clamavHost = env.CLAMAV_HOST?.trim() || undefined
  const quarantineRoot = env.RECRUITING_QUARANTINE_ROOT?.trim() || undefined

  return {
    appName: env.APP_NAME?.trim() || 'smartrecruit-pro-worker',
    appVersion: env.APP_VERSION?.trim() || '0.1.0',
    nodeEnv: env.NODE_ENV?.trim() || 'development',
    workerId: env.WORKER_ID?.trim() || `${hostname}-${process.pid}`,
    queueName: env.WORKER_QUEUE_NAME?.trim() || 'smartrecruit.tasks',
    maxAttempts: 3,
    // Resume parsing can invoke PDF extraction/OCR and an LLM at the same time.
    // Keep the single-machine default conservative; deployments can opt into more.
    concurrency: 3,
    pollIntervalMs: 1000,
    leaseDurationMs: 360_000,
    healthHost: env.WORKER_HEALTH_HOST?.trim() || '127.0.0.1',
    healthPort: readPort(env, 'WORKER_HEALTH_PORT', 4001),
    shutdownTimeoutMs: readInteger(env, 'WORKER_SHUTDOWN_TIMEOUT_MS', 10_000, { minimum: 1, maximum: 600000 }),
    pollPostgres: false,
    useLlmAnalysis: true,
    ...(clamavHost === undefined ? {} : { clamavHost }),
    clamavPort: readPort(env, 'CLAMAV_PORT', 3310),
    clamavTimeoutMs: readInteger(env, 'CLAMAV_TIMEOUT_MS', 30_000, { minimum: 1 }),
    ...(quarantineRoot === undefined ? {} : { quarantineRoot }),
  }
}

export async function loadWorkerRuntimeConfig(pool: Pool, base: WorkerConfig): Promise<WorkerConfig> {
  const keys = ['poll_postgres', 'use_llm_analysis', 'max_attempts', 'concurrency', 'poll_interval_ms', 'lease_duration_ms'] as const
  const result = await pool.query<{ key: string; value: unknown }>(
    "SELECT key,value FROM public.system_settings WHERE key LIKE 'runtime.worker.%'",
  )
  const values = new Map(result.rows.map(row => [row.key, row.value]))
  const read = (key: typeof keys[number]): unknown => {
    const fullKey = 'runtime.worker.' + key
    if (!values.has(fullKey)) throw new Error('WORKER_RUNTIME_SETTING_MISSING:' + fullKey)
    return values.get(fullKey)
  }
  const boolean = (key: 'poll_postgres' | 'use_llm_analysis'): boolean => {
    const value = read(key)
    if (typeof value !== 'boolean') throw new Error('WORKER_RUNTIME_SETTING_INVALID:' + key)
    return value
  }
  const integer = (key: 'max_attempts' | 'concurrency' | 'poll_interval_ms' | 'lease_duration_ms', min: number, max: number): number => {
    const value = Number(read(key))
    if (!Number.isInteger(value) || value < min || value > max) throw new Error('WORKER_RUNTIME_SETTING_INVALID:' + key)
    return value
  }
  const pollPostgres = boolean('poll_postgres')
  const leaseDurationMs = integer('lease_duration_ms', pollPostgres ? 330_000 : 1, 3_600_000)
  return {
    ...base,
    pollPostgres,
    useLlmAnalysis: boolean('use_llm_analysis'),
    maxAttempts: integer('max_attempts', 1, 20),
    concurrency: integer('concurrency', 1, 20),
    pollIntervalMs: integer('poll_interval_ms', 100, 60_000),
    leaseDurationMs,
  }
}
