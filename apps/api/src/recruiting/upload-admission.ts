import { HttpError, type Middleware } from '../http.js'
import type { Pool } from 'pg'

export interface ResumeUploadLimits {
  concurrency: number
  workspaceConcurrency: number
  queueLimit: number
  workspaceQueueLimit: number
}

export function loadResumeUploadLimits(env: Record<string, unknown> = {}): ResumeUploadLimits {
  const integer = (key: string, fallback: number, maximum: number) => {
    const value = env[key]
    if (value === undefined) return fallback
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) throw new Error(`${key} must be an integer between 1 and ${maximum}`)
    return parsed
  }
  return {
    concurrency: integer('concurrency', 6, 100),
    workspaceConcurrency: integer('workspaceConcurrency', 3, 100),
    queueLimit: integer('queueLimit', 2000, 100000),
    workspaceQueueLimit: integer('workspaceQueueLimit', 500, 100000),
  }
}

export async function loadResumeUploadLimitsFromPostgres(database: unknown): Promise<ResumeUploadLimits> {
  const pool = database as Pool
  const result = await pool.query<{key:string;value:unknown}>("SELECT key,value FROM public.system_settings WHERE key LIKE 'runtime.resume_%'")
  const values = new Map(result.rows.map(row=>[row.key,row.value]))
  const keys = ['concurrency','workspaceConcurrency','queueLimit','workspaceQueueLimit']
  const names = ['runtime.resume_upload_concurrency','runtime.resume_upload_workspace_concurrency','runtime.resume_analysis_queue_limit','runtime.resume_analysis_workspace_queue_limit']
  if (names.some(key=>!values.has(key))) throw new Error('RESUME_UPLOAD_RUNTIME_SETTINGS_MISSING')
  return loadResumeUploadLimits(Object.fromEntries(keys.map((key,index)=>[key,values.get(names[index]!)])))
}

export function createResumeUploadAdmission(options: {
  limits?: ResumeUploadLimits
  resolveLimits?: () => Promise<ResumeUploadLimits>
  queueDepth?: (workspaceId: string) => Promise<{ total: number; workspace: number }>
} = {}): Middleware {
  const limits = options.limits ?? loadResumeUploadLimits()
  const activeByWorkspace = new Map<string, number>()
  let active = 0
  return async (context, next) => {
    const path = context.url.pathname
    const upload = context.req.method === 'POST' && (
      /^\/api\/v1\/resume-import-batches\/[^/]+\/items\/[^/]+\/content$/.test(path)
      || path === '/api/v1/resumes'
      || /^\/api\/v1\/candidates\/[^/]+\/resumes$/.test(path)
    )
    const workspace = context.auth?.user.workspaceId
    if (!upload || !context.auth) { await next(); return }
    const key = workspace ?? context.auth.user.id
    const limits = options.resolveLimits ? await options.resolveLimits() : options.limits ?? loadResumeUploadLimits()
    const workspaceActive = activeByWorkspace.get(key) ?? 0
    const busy = (code: string, message: string, retryAfterSeconds = 2): never => {
      context.res.setHeader('retry-after', String(retryAfterSeconds))
      throw new HttpError(429, code, message, { retryable: true, retryAfterSeconds })
    }
    // Reserve before awaiting or reading the base64 body; reads and other routes stay independent.
    if (active >= limits.concurrency || workspaceActive >= limits.workspaceConcurrency) {
      busy('RESUME_UPLOAD_BUSY', '上传通道繁忙，正在等待可用通道')
    }
    active++
    activeByWorkspace.set(key, workspaceActive + 1)
    try {
      if (workspace && options.queueDepth) {
        const depth = await options.queueDepth(workspace)
        if (depth.total >= limits.queueLimit || depth.workspace >= limits.workspaceQueueLimit) {
          busy('RESUME_ANALYSIS_QUEUE_FULL', '简历解析队列已满，请稍后重试', 10)
        }
      }
      await next()
    } finally {
      active--
      const remaining = (activeByWorkspace.get(key) ?? 1) - 1
      if (remaining) activeByWorkspace.set(key, remaining)
      else activeByWorkspace.delete(key)
    }
  }
}
