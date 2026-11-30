import { randomUUID } from 'node:crypto'
import { assertInterviewSessionsEnded } from '../../interviews/completion-review.js'
import { reserveAnalysisCapacity } from '../analysis-capacity.js'
import { recordStageDecisionWithExecutor } from '../../interviews/question-sheet-repository.js'
import { RecruitingWorkflowError } from '../workflow.js'
import { isOnboardingEditable } from '../onboarding-workbench.js'
import { interviewOutcome, summaryScore, validateInterviewOutcome, type InterviewResult } from '../interview-result.js'
import { prepareInterviewScheduleUpdate } from '../interview-schedule.js'
import { normalizeInterviewParticipants } from '../interview-responsibilities.js'
import { OFFER_ELIGIBILITY_SQL } from '../offer-eligibility.js'
import { applyResumeReview, type ResumeReviewInput } from '../resume-scoring.js'
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg'
import { bindTenantSearchPath } from '../../db/connection.js'
import { objectTenantSchema, recordObjectWriteFailure } from '../object-write-intent.js'
import { currentTenantContext } from '../../db/tenant-context.js'
import type { ResumeUploadCheckpoint } from '../resume-upload.js'

// DATE 列按字面返回，避免驱动按本地午夜解析 Date 后序列化出现时区偏移（差一天）。
import { types as pgTypes } from 'pg'
pgTypes.setTypeParser(1082, (value: string) => value)
import type {
  ApplicationCreateInput,
  ApplicationRecord,
  ApplicationUpdateInput,
  CandidateCreateInput,
  CandidateRecord,
  CandidateUpdateInput,
  JobCreateInput,
  JobRecord,
  JobRelatedRecord,
  JobUpdateInput,
  RecruitmentRequestCreateInput,
  RecruitmentRequestRecord,
  RecruitmentRequestUpdateInput,
  RepositoryClient,
  RepositoryOptions,
  RepositoryPool,
  TransactionCallback,
  ResumeCreateInput, ResumeRecord,
  RecruitmentApprovalInstanceRecord,
  RecruitmentApprovalStepRecord,
  RecruitmentApprovalAuditRecord,
  AnalysisTaskRecord, AnalysisResultRecord,
  JobSpecVersionDbRecord, JobDescriptionVersionDbRecord,
  JobSpecVersionCreateInput, JobDescriptionVersionCreateInput,
  InterviewDbRecord, InterviewParticipantDbRecord, InterviewCreateInput, InterviewUpdateInput,
  InterviewFeedbackDbRecord, InterviewFeedbackUpsertInput, InterviewFeedbackUpdateInput,
  OfferDbRecord, OfferVersionDbRecord, OfferCreateInput, OfferUpdateInput, OfferTransitionInput, OfferTransitionResult, OfferVersionCreateInput,
  OfferTemplateDbRecord, OfferTemplateCreateInput, OfferTemplateUpdateInput,
  OnboardingDbRecord, OnboardingCreateInput, OnboardingUpdateInput, OnboardingTaskDbRecord, OnboardingTaskCreateInput, OnboardingTaskUpdateInput,
  OnboardingMaterialDbRecord, OnboardingMaterialCreateInput, OnboardingMaterialUpdateInput,
  OnboardingReminderDbRecord, OnboardingReminderCreateInput, OnboardingReminderUpdateInput,
  OnboardingIntegrationDbRecord, OnboardingIntegrationCreateInput, OnboardingIntegrationUpdateInput,
  WorkflowEventDbRecord, WorkflowEventCreateInput, WorkflowEventFilter,
} from './types.js'

export class RepositoryNotFoundError extends Error {
  readonly code = 'REPOSITORY_NOT_FOUND'

  constructor(message: string) {
    super(message)
    this.name = 'RepositoryNotFoundError'
  }
}

export class RepositoryValidationError extends Error {
  readonly code = 'REPOSITORY_VALIDATION_ERROR'
  readonly status = 400

  constructor(message: string) {
    super(message)
    this.name = 'RepositoryValidationError'
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value)
}

function text(value: string | null | undefined): string {
  return value?.trim() ?? ''
}

function required(value: string | null | undefined, field: string): string {
  const result = text(value)
  if (!result) throw new RepositoryValidationError(`${field} is required`)
  return result
}

function uuidOrGenerated(value: string | undefined): string {
  return value && isUuid(value) ? value : randomUUID()
}

function businessNumber(prefix: string, legacyPrefix: string, input: string | undefined, generate: (prefix: string) => string): string {
  const value = text(input)
  if (!value) return generate(prefix)
  if (new RegExp(`^${prefix}-`, 'i').test(value)) return value.toUpperCase()
  if (new RegExp(`^${legacyPrefix}-`, 'i').test(value)) return `${prefix}-${value.slice(legacyPrefix.length + 1)}`.toUpperCase()
  return value
}

function legacyId(prefix: string, businessId: string): string {
  const suffix = businessId.startsWith(`${prefix}-`) ? businessId.slice(prefix.length + 1) : businessId
  const legacyPrefix = prefix === 'REQ' ? 'rr' : prefix === 'APP' ? 'application' : prefix === 'CAN' ? 'candidate' : 'job'
  return `${legacyPrefix}-${suffix}`
}

function numberValue(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const result = Number(value)
  return Number.isFinite(result) ? result : null
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString()
}

function poolConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  if (env.DATABASE_URL?.trim()) return { connectionString: env.DATABASE_URL.trim(), max: 10 }
  return {
    host: env.PGHOST?.trim() || '127.0.0.1',
    port: Number(env.PGPORT || 5432),
    user: env.PGUSER?.trim() || 'postgres',
    password: env.PGPASSWORD,
    database: env.PGDATABASE?.trim() || 'smartrecruit',
    max: 10,
  }
}

function defaultGeneratedBusinessId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`
}

function whereReference(idColumn: string, businessColumn: string, value: string, parameter: number): string {
  return isUuid(value) ? `${idColumn} = $${parameter}::uuid` : `${businessColumn} = $${parameter}`
}

function normalizeReference(value: string, prefix: string, legacyPrefix: string): string {
  return businessNumber(prefix, legacyPrefix, value, () => value)
}

async function queryOne<T extends QueryResultRow>(executor: Pick<RepositoryPool, 'query'> | Pick<RepositoryClient, 'query'>, sql: string, values: readonly unknown[]): Promise<T> {
  const result = await executor.query<T>(sql, values as unknown[])
  const row = result.rows[0]
  if (!row) throw new RepositoryNotFoundError('Expected one database row, but no row was returned')
  return row
}

export class NormalizedRecruitingRepository {
  readonly pool: RepositoryPool
  private readonly generateBusinessId: (prefix: string) => string
  private readonly organizationId: string | undefined
  private readonly ownsPool: boolean

  constructor(poolOrConfig: RepositoryPool | PoolConfig = poolConfigFromEnv(), options: RepositoryOptions = {}) {
    this.ownsPool = !isRepositoryPool(poolOrConfig)
    this.pool = isRepositoryPool(poolOrConfig) ? poolOrConfig : bindTenantSearchPath(new Pool(poolOrConfig))
    this.generateBusinessId = options.generatedBusinessId ?? defaultGeneratedBusinessId
    this.organizationId = text(options.organizationId) || undefined
  }

  /** Create an immutable request-scoped view over the same pool. */
  withOrganization(organizationId: string): NormalizedRecruitingRepository {
    if (!isUuid(organizationId)) throw new RepositoryValidationError('organizationId must be a UUID')
    return new NormalizedRecruitingRepository(this.pool, { generatedBusinessId: this.generateBusinessId, organizationId })
  }

  /** Borrow an upload lock's connection; checkpoints remain separate short transactions. */
  withUploadConnection(client: RepositoryClient): NormalizedRecruitingRepository {
    let leased = false
    const pool: RepositoryPool = {
      query: (sql, values) => {
        if (leased) throw new Error('上传连接正在事务中，不能发起独立查询')
        return client.query(sql, values)
      },
      async connect() {
        if (leased) throw new Error('上传连接不支持嵌套或并行事务')
        leased = true
        let released = false
        return { query: client.query.bind(client), release() {
          if (released) throw new Error('上传事务连接已释放')
          released = true
          leased = false
        } }
      },
      async end() {},
    }
    return new NormalizedRecruitingRepository(pool, { generatedBusinessId: this.generateBusinessId,
      ...(this.organizationId ? { organizationId: this.organizationId } : {}) })
  }

  private scope(alias: string, values: unknown[]): string {
    return this.organizationId ? `${alias}.organization_id = $${values.push(this.organizationId)}::uuid` : ''
  }

  private scopedWhere(alias: string, values: unknown[], conditions: string[] = []): string {
    const scoped = this.scope(alias, values)
    if (scoped) conditions.unshift(scoped)
    return conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  }

  private interviewWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('a.organization_id = i.organization_id')
    return this.scopedWhere('i', values, conditions)
  }

  private feedbackWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('i.organization_id = f.organization_id', 'a.organization_id = i.organization_id')
    return this.scopedWhere('f', values, conditions)
  }

  private offerWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=o.application_id AND a.organization_id=o.organization_id AND j.organization_id=o.organization_id)')
    return this.scopedWhere('o', values, conditions)
  }

  private offerTemplateWhere(values: unknown[], conditions: string[] = []): string {
    return this.scopedWhere('t', values, conditions)
  }

  private onboardingWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('a.organization_id=r.organization_id', 'EXISTS (SELECT 1 FROM offers o JOIN jobs j ON j.id=a.job_id WHERE o.id=r.offer_id AND o.application_id=r.application_id AND o.organization_id=r.organization_id AND j.organization_id=r.organization_id)')
    return this.scopedWhere('r', values, conditions)
  }

  private onboardingTaskWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('r.organization_id=t.organization_id')
    return this.scopedWhere('t', values, conditions)
  }

  private onboardingMaterialWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('r.organization_id=m.organization_id')
    return this.scopedWhere('m', values, conditions)
  }

  private onboardingReminderWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('r.organization_id=n.organization_id')
    return this.scopedWhere('n', values, conditions)
  }

  private onboardingIntegrationWhere(values: unknown[], conditions: string[] = []): string {
    if (this.organizationId) conditions.push('r.organization_id=i.organization_id')
    return this.scopedWhere('i', values, conditions)
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end()
  }

  async transaction<T>(callback: TransactionCallback<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await callback(client)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }

  async withTransaction<T>(callback: TransactionCallback<T>): Promise<T> {
    return this.transaction(callback)
  }

  async listRecruitmentRequests(status?: string): Promise<RecruitmentRequestRecord[]> {
    const values: unknown[] = []
    const conditions: string[] = []
    const filter = text(status)
    if (filter) conditions.push(`rr.status = $${values.push(filter)}`)
    const where = this.scopedWhere('rr', values, conditions)
    const result = await this.pool.query<RecruitmentRequestRow>(`${REQUEST_SELECT} ${where} ORDER BY rr.updated_at DESC, rr.request_no`, values)
    return result.rows.map(mapRecruitmentRequest)
  }

  async getRecruitmentRequest(idOrBusinessId: string): Promise<RecruitmentRequestRecord> {
    const reference = normalizeReference(required(idOrBusinessId, 'recruitment request id'), 'REQ', 'rr')
    const values: unknown[] = [reference]
    const where = this.scopedWhere('rr', values, [whereReference('rr.id', 'rr.request_no', reference, 1)])
    const result = await this.pool.query<RecruitmentRequestRow>(`${REQUEST_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Recruitment request not found: ${idOrBusinessId}`)
    return mapRecruitmentRequest(row)
  }

  async createRecruitmentRequest(input: RecruitmentRequestCreateInput): Promise<RecruitmentRequestRecord> {
    return this.transaction(async (client) => {
      const id = uuidOrGenerated(input.id)
      const requestNo = businessNumber('REQ', 'rr', input.businessId ?? input.requestNo ?? input.id, this.generateBusinessId)
      const departmentId = await resolveForeignKey(client, 'departments', 'id', 'code', input.departmentId, this.organizationId)
      const requestedById = await resolveForeignKey(client, 'users', 'id', 'email', input.requestedById)
      const hiringManagerId = input.hiringManagerId ? await resolveForeignKey(client, 'users', 'id', 'email', input.hiringManagerId).catch(() => null) : null
      const row = await queryOne<RecruitmentRequestRow>(client,
        `INSERT INTO recruitment_requests
          (${this.organizationId ? 'organization_id, ' : ''}id, request_no, title, department_id, requested_by, hiring_manager_id, headcount, budget_min, budget_max, employment_type, work_mode, location, reason, status, version)
         VALUES (${this.organizationId ? '$1::uuid, ' : ''}${this.organizationId ? '$2::uuid' : '$1::uuid'}, ${this.organizationId ? '$3' : '$2'}, ${this.organizationId ? '$4' : '$3'}, ${this.organizationId ? '$5' : '$4'}::uuid, ${this.organizationId ? '$6' : '$5'}::uuid, ${this.organizationId ? '$7' : '$6'}::uuid, ${this.organizationId ? '$8' : '$7'}, ${this.organizationId ? '$9' : '$8'}, ${this.organizationId ? '$10' : '$9'}, ${this.organizationId ? '$11' : '$10'}, ${this.organizationId ? '$12' : '$11'}, ${this.organizationId ? '$13' : '$12'}, ${this.organizationId ? '$14' : '$13'}, ${this.organizationId ? '$15' : '$14'}, ${this.organizationId ? '$16' : '$15'})
         RETURNING ${REQUEST_COLUMNS}`,
        [ ...(this.organizationId ? [this.organizationId] : []), id, requestNo, required(input.title, 'title'), departmentId, requestedById, hiringManagerId, input.headcount, input.budgetMin ?? null, input.budgetMax ?? null, input.employmentType ?? null, input.workMode ?? null, input.location ?? null, input.reason ?? '', input.status ?? 'draft', input.version ?? 1],
      )
      return this.getRecruitmentRequestWithExecutor(client, id)
    })
  }

  async updateRecruitmentRequest(idOrBusinessId: string, input: RecruitmentRequestUpdateInput): Promise<RecruitmentRequestRecord> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'recruitment_requests', 'request_no', 'REQ', 'rr', idOrBusinessId, this.organizationId)
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.title !== undefined) add('title', required(input.title, 'title'))
      if (input.departmentId !== undefined) add('department_id', await resolveForeignKey(client, 'departments', 'id', 'code', input.departmentId, this.organizationId), '::uuid')
      if (input.requestedById !== undefined) add('requested_by', await resolveForeignKey(client, 'users', 'id', 'email', input.requestedById), '::uuid')
      if (input.headcount !== undefined) add('headcount', input.headcount)
      if (input.budgetMin !== undefined) add('budget_min', input.budgetMin)
      if (input.budgetMax !== undefined) add('budget_max', input.budgetMax)
      if (input.hiringManagerId !== undefined) add('hiring_manager_id', input.hiringManagerId ? await resolveForeignKey(client, 'users', 'id', 'email', input.hiringManagerId).catch(() => null) : null, '::uuid')
      if (input.employmentType !== undefined) add('employment_type', input.employmentType)
      if (input.workMode !== undefined) add('work_mode', input.workMode)
      if (input.location !== undefined) add('location', input.location)
      if (input.reason !== undefined) add('reason', input.reason)
      if (input.status !== undefined) add('status', input.status)
      if (input.version !== undefined) add('version', input.version)
      if (!assignments.length) return this.getRecruitmentRequestWithExecutor(client, id)
      values.push(id)
      const scope = this.organizationId ? ` AND organization_id = $${values.length + 1}::uuid` : ''
      if (this.organizationId) values.push(this.organizationId)
      const row = await queryOne<RecruitmentRequestRow>(client, `UPDATE recruitment_requests SET ${assignments.join(', ')} WHERE id = $${this.organizationId ? values.length - 1 : values.length}::uuid${scope} RETURNING ${REQUEST_COLUMNS}`, values)
      return this.getRecruitmentRequestWithExecutor(client, id)
    })
  }

  async listJobs(status?: string, recruitmentRequestId?: string): Promise<JobRecord[]> {
    const values: string[] = []
    const conditions: string[] = []
    if (text(status)) conditions.push(`j.status = $${values.push(text(status))}`)
    if (text(recruitmentRequestId)) {
      const reference = normalizeReference(text(recruitmentRequestId), 'REQ', 'rr')
      if (isUuid(reference)) conditions.push(`j.recruitment_request_id = $${values.push(reference)}::uuid`)
      else conditions.push(`rr.request_no = $${values.push(reference)}`)
    }
    const where = this.scopedWhere('j', values, conditions)
    const result = await this.pool.query<JobRow>(`${JOB_SELECT} ${where} ORDER BY j.updated_at DESC, j.job_no`, values)
    return result.rows.map(mapJob)
  }

  async getJob(idOrBusinessId: string): Promise<JobRecord> {
    const reference = normalizeReference(required(idOrBusinessId, 'job id'), 'JOB', 'job')
    const values: unknown[] = [reference]
    const where = this.scopedWhere('j', values, [whereReference('j.id', 'j.job_no', reference, 1)])
    const result = await this.pool.query<JobRow>(`${JOB_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Job not found: ${idOrBusinessId}`)
    return mapJob(row)
  }

  async listJobRelatedRecords(idOrBusinessId: string): Promise<JobRelatedRecord[]> {
    const job = await this.getJob(idOrBusinessId)
    const values = [job.id, ...(this.organizationId ? [this.organizationId] : [])]
    const scope = this.organizationId ? ' AND a.organization_id = $2::uuid AND c.organization_id = $2::uuid' : ''
    const batchScope = this.organizationId ? ' AND b.organization_id = $2::uuid' : ''
    const result = await this.pool.query<JobRelatedRecord>(`
      SELECT 'application' AS kind, a.id, c.name || ' · ' || a.application_no AS title,
        a.status, a.candidate_id AS "candidateId", a.id AS "applicationId", a.updated_at AS "updatedAt"
      FROM applications a JOIN candidates c ON c.id = a.candidate_id
      WHERE a.job_id = $1::uuid${scope}
      UNION ALL
      SELECT 'resume_import' AS kind, b.id,
        COALESCE((SELECT i.original_filename FROM resume_import_items i
          WHERE i.batch_id = b.id AND i.organization_id = b.organization_id ORDER BY i.ordinal LIMIT 1), '空导入批次') AS title,
        b.status, NULL::uuid AS "candidateId", NULL::uuid AS "applicationId", b.updated_at AS "updatedAt"
      FROM resume_import_batches b WHERE b.job_id = $1::uuid${batchScope}
      ORDER BY "updatedAt" DESC, kind, id`, values)
    return result.rows.map(row => ({ ...row, updatedAt: iso(row.updatedAt) }))
  }

  /** Delete only unreferenced jobs; shared candidate and resume records are never touched. */
  async deleteJob(idOrBusinessId: string, actorId?: string): Promise<void> {
    await this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'jobs', 'job_no', 'JOB', 'job', idOrBusinessId, this.organizationId)
      const values: unknown[] = [id, ...(this.organizationId ? [this.organizationId] : [])]
      const scope = this.organizationId ? ' AND organization_id = $2::uuid' : ''
      // Serialize deletion with FK checks performed by concurrent application inserts.
      const selected = await client.query<{ id: string; title: string }>(
        `SELECT id, title FROM jobs WHERE id = $1::uuid${scope} FOR UPDATE`, values)
      const job = selected.rows[0]
      if (!job) throw new RepositoryNotFoundError(`Job not found: ${idOrBusinessId}`)
      const applications = await client.query<{ id: string }>('SELECT id FROM applications WHERE job_id = $1::uuid LIMIT 1', [id])
      if (applications.rows.length) throw new RecruitingWorkflowError('JOB_IN_USE', '该岗位已有候选人申请记录，不能直接删除。请先在简历管理中处理关联的岗位申请；候选人及简历资料不会被自动删除。')
      try {
        const deleted = await client.query<{ id: string }>(`DELETE FROM jobs WHERE id = $1::uuid${scope} RETURNING id`, values)
        if (!deleted.rows[0]) throw new RepositoryNotFoundError(`Job not found: ${idOrBusinessId}`)
      } catch (error) {
        if ((error as { code?: string }).code === '23503') throw new RecruitingWorkflowError('JOB_IN_USE', '该岗位存在关联业务记录，不能直接删除，请先处理关联记录。')
        throw error
      }
      await this.appendWorkflowEventWithExecutor(client, {
        subjectType: 'job', subjectId: id, action: 'delete', ...(actorId ? { actorId } : {}),
        metadata: { title: job.title, candidatesRetained: true, resumesRetained: true },
      })
    })
  }

  async createJob(input: JobCreateInput): Promise<JobRecord> {
    return this.transaction(async (client) => {
      const id = uuidOrGenerated(input.id)
      const jobNo = businessNumber('JOB', 'job', input.businessId ?? input.jobNo ?? input.id, this.generateBusinessId)
      const requestId = await resolveForeignKey(client, 'recruitment_requests', 'id', 'request_no', input.recruitmentRequestId, this.organizationId)
      const departmentId = await resolveForeignKey(client, 'departments', 'id', 'code', input.departmentId, this.organizationId)
      if (!departmentId) throw new RepositoryValidationError('departmentId is required for a job')
      const createdById = await resolveForeignKey(client, 'users', 'id', 'email', input.createdById)
      const row = await queryOne<JobRow>(client,
        `INSERT INTO jobs
          (${this.organizationId ? 'organization_id, ' : ''}id, job_no, recruitment_request_id, department_id, title, status, headcount, employment_type, work_mode, location, created_by, hiring_manager_names)
         VALUES (${this.organizationId ? '$1::uuid, ' : ''}${this.organizationId ? '$2::uuid' : '$1::uuid'}, ${this.organizationId ? '$3' : '$2'}, ${this.organizationId ? '$4' : '$3'}::uuid, ${this.organizationId ? '$5' : '$4'}::uuid, ${this.organizationId ? '$6' : '$5'}, ${this.organizationId ? '$7' : '$6'}, ${this.organizationId ? '$8' : '$7'}, ${this.organizationId ? '$9' : '$8'}, ${this.organizationId ? '$10' : '$9'}, ${this.organizationId ? '$11' : '$10'}, ${this.organizationId ? '$12' : '$11'}::uuid, ${this.organizationId ? '$13' : '$12'})
         RETURNING ${JOB_COLUMNS}`,
        [ ...(this.organizationId ? [this.organizationId] : []), id, jobNo, requestId, departmentId, required(input.title, 'title'), input.status ?? 'draft', input.headcount, input.employmentType ?? null, input.workMode ?? null, input.location ?? null, createdById, input.hiringManagerId?.trim() || null],
      )
      return this.getJobWithExecutor(client, id)
    })
  }

  async updateJob(idOrBusinessId: string, input: JobUpdateInput): Promise<JobRecord> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'jobs', 'job_no', 'JOB', 'job', idOrBusinessId, this.organizationId)
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.departmentId !== undefined) add('department_id', await resolveForeignKey(client, 'departments', 'id', 'code', input.departmentId, this.organizationId), '::uuid')
      if (input.title !== undefined) add('title', required(input.title, 'title'))
      if (input.status !== undefined) add('status', input.status)
      if (input.headcount !== undefined) add('headcount', input.headcount)
      if (input.employmentType !== undefined) add('employment_type', input.employmentType)
      if (input.workMode !== undefined) add('work_mode', input.workMode)
      if (input.location !== undefined) add('location', input.location)
      if (input.hiringManagerId !== undefined) add('hiring_manager_names', input.hiringManagerId?.trim() || null)
      if (input.createdById !== undefined) add('created_by', await resolveForeignKey(client, 'users', 'id', 'email', input.createdById), '::uuid')
      if (!assignments.length) return this.getJobWithExecutor(client, id)
      values.push(id)
      const row = await queryOne<JobRow>(client, `UPDATE jobs SET ${assignments.join(', ')} WHERE id = $${values.length}::uuid RETURNING ${JOB_COLUMNS}`, values)
      return this.getJobWithExecutor(client, id)
    })
  }

  async listCandidates(): Promise<CandidateRecord[]> {
    const values: unknown[] = []
    const where = this.scopedWhere('c', values)
    const result = await this.pool.query<CandidateRow>(`${CANDIDATE_SELECT} ${where} ORDER BY c.updated_at DESC, c.candidate_no`, values)
    return result.rows.map(mapCandidate)
  }

  async getCandidate(idOrBusinessId: string): Promise<CandidateRecord> {
    const reference = normalizeReference(required(idOrBusinessId, 'candidate id'), 'CAN', 'candidate')
    const values: unknown[] = [reference]
    const where = this.scopedWhere('c', values, [whereReference('c.id', 'c.candidate_no', reference, 1)])
    const result = await this.pool.query<CandidateRow>(`${CANDIDATE_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Candidate not found: ${idOrBusinessId}`)
    return mapCandidate(row)
  }

  async createCandidate(input: CandidateCreateInput): Promise<CandidateRecord> {
    return this.transaction(async (client) => {
      const id = uuidOrGenerated(input.id)
      const candidateNo = businessNumber('CAN', 'candidate', input.businessId ?? input.candidateNo ?? input.id, this.generateBusinessId)
      const row = await queryOne<CandidateRow>(client,
        `INSERT INTO candidates
          (${this.organizationId ? 'organization_id, ' : ''}id, candidate_no, name, email, phone, location, source, consent_status)
         VALUES (${this.organizationId ? '$1::uuid, ' : ''}${this.organizationId ? '$2::uuid' : '$1::uuid'}, ${this.organizationId ? '$3' : '$2'}, ${this.organizationId ? '$4' : '$3'}, ${this.organizationId ? '$5' : '$4'}, ${this.organizationId ? '$6' : '$5'}, ${this.organizationId ? '$7' : '$6'}, ${this.organizationId ? '$8' : '$7'}, ${this.organizationId ? '$9' : '$8'})
         RETURNING ${CANDIDATE_COLUMNS}`,
        [ ...(this.organizationId ? [this.organizationId] : []), id, candidateNo, required(input.name, 'name'), input.email ?? null, input.phone ?? null, input.location ?? null, input.source ?? null, input.consentStatus ?? 'unknown'],
      )
      return mapCandidate(row)
    })
  }

  async updateCandidate(idOrBusinessId: string, input: CandidateUpdateInput): Promise<CandidateRecord> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'candidates', 'candidate_no', 'CAN', 'candidate', idOrBusinessId, this.organizationId)
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown) => { assignments.push(`${column} = $${values.push(value)}`) }
      if (input.name !== undefined) {
        const name = required(input.name, 'name')
        if (input.nameManuallyEdited === false) {
          assignments.push(`name = CASE WHEN name_manually_edited THEN name ELSE $${values.push(name)} END`)
        } else {
          add('name', name)
          add('name_manually_edited', true)
        }
      }
      if (input.email !== undefined) add('email', input.email)
      if (input.phone !== undefined) add('phone', input.phone)
      if (input.location !== undefined) add('location', input.location)
      if (input.source !== undefined) add('source', input.source)
      if (input.consentStatus !== undefined) add('consent_status', input.consentStatus)
      if (!assignments.length) return this.getCandidateWithExecutor(client, id)
      values.push(id)
      const row = await queryOne<CandidateRow>(client, `UPDATE candidates SET ${assignments.join(', ')} WHERE id = $${values.length}::uuid RETURNING ${CANDIDATE_COLUMNS}`, values)
      return mapCandidate(row)
    })
  }

  /** Delete only pre-interview candidates; retain audit history in the same transaction. */
  async deleteCandidate(idOrBusinessId: string, actorId?: string): Promise<string[]> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'candidates', 'candidate_no', 'CAN', 'candidate', idOrBusinessId, this.organizationId)
      const values: unknown[] = [id, ...(this.organizationId ? [this.organizationId] : [])]
      const scope = this.organizationId ? ' AND organization_id = $2::uuid' : ''
      const candidate = await client.query<{ id: string; organization_id: string }>(`SELECT id, organization_id FROM candidates WHERE id = $1::uuid${scope} FOR UPDATE`, values)
      if (!candidate.rows[0]) throw new RepositoryNotFoundError(`Candidate not found: ${idOrBusinessId}`)
      // Parent row locks prevent new applications/resumes appearing during cleanup.
      const applications = await client.query<{ id: string }>(`SELECT id FROM applications WHERE candidate_id = $1::uuid${scope} FOR UPDATE`, values)
      const resumes = await client.query<{ id: string; storage_key: string }>(`SELECT id, storage_key FROM resumes WHERE candidate_id = $1::uuid${scope} FOR UPDATE`, values)
      const applicationIds = applications.rows.map((row) => row.id)
      const resumeIds = resumes.rows.map((row) => row.id)
      const relatedValues: unknown[] = [applicationIds, resumeIds, ...(this.organizationId ? [this.organizationId] : [])]
      const relatedScope = this.organizationId ? ' AND organization_id = $3::uuid' : ''
      const protectedRecords = await client.query<{ id: string }>(
        `SELECT id FROM interviews WHERE application_id = ANY($1::uuid[])
         UNION ALL SELECT id FROM offers WHERE application_id = ANY($1::uuid[])
         UNION ALL SELECT id FROM onboarding_records WHERE application_id = ANY($1::uuid[]) LIMIT 1`, [applicationIds])
      if (protectedRecords.rows.length) throw new RecruitingWorkflowError('CANDIDATE_IN_USE', '该候选人已有面试、Offer 或入职记录，不能直接删除，请先处理关联流程。')
      const tasks = await client.query<{ status: string }>(
        `SELECT status FROM analysis_tasks WHERE (application_id = ANY($1::uuid[]) OR resume_id = ANY($2::uuid[]))${relatedScope} FOR UPDATE`, relatedValues)
      if (tasks.rows.some((task) => task.status === 'processing')) throw new RecruitingWorkflowError('CANDIDATE_ANALYSIS_IN_PROGRESS', '该候选人的 AI 分析正在进行，请等待分析结束后再删除。')
      for (const table of ['analysis_results', 'analysis_tasks']) {
        await client.query(`DELETE FROM ${table} WHERE (application_id = ANY($1::uuid[]) OR resume_id = ANY($2::uuid[]))${relatedScope}`, relatedValues)
      }
      await client.query(`DELETE FROM resumes WHERE candidate_id = $1::uuid${scope}`, values)
      await client.query(`DELETE FROM applications WHERE candidate_id = $1::uuid${scope}`, values)
      const deleted = await client.query<{ id: string }>(`DELETE FROM candidates WHERE id = $1::uuid${scope} RETURNING id`, values)
      if (!deleted.rows[0]) throw new RepositoryNotFoundError(`Candidate not found: ${idOrBusinessId}`)
      await this.appendWorkflowEventWithExecutor(client, {
        subjectType: 'candidate', subjectId: id, action: 'delete', ...(actorId ? { actorId } : {}),
        metadata: { applicationCount: applicationIds.length, resumeCount: resumeIds.length },
      })
      for (const resume of resumes.rows) {
        await client.query("INSERT INTO public.object_cleanup_tasks(organization_id,storage_key,schema_name) VALUES($1,$2,current_schema()) ON CONFLICT (organization_id,storage_key) DO UPDATE SET status='pending',attempts=0,available_at=now(),lease_token=NULL,last_error=NULL", [candidate.rows[0].organization_id, resume.storage_key])
      }
      return resumes.rows.map((row) => row.storage_key)
    })
  }

  /** Delete an application and its unused data; the last application also removes the candidate. */
  async deleteApplication(idOrBusinessId: string, actorId?: string): Promise<{ candidateDeleted: boolean }> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'applications', 'application_no', 'APP', 'application', idOrBusinessId, this.organizationId)
      const values: unknown[] = [id, ...(this.organizationId ? [this.organizationId] : [])]
      const scope = this.organizationId ? ' AND organization_id = $2::uuid' : ''
      const selected = await client.query<{ id: string; candidate_id: string }>(
        `SELECT id, candidate_id FROM applications WHERE id = $1::uuid${scope}`, values)
      const application = selected.rows[0]
      if (!application) throw new RepositoryNotFoundError(`Application not found: ${idOrBusinessId}`)
      const candidateValues: unknown[] = [application.candidate_id, ...(this.organizationId ? [this.organizationId] : [])]
      // Match candidate deletion's lock order and serialize sibling deletions and new uploads/applications.
      const candidate = await client.query<{ id: string; organization_id: string }>(
        `SELECT id, organization_id FROM candidates WHERE id = $1::uuid${scope} FOR UPDATE`, candidateValues)
      if (!candidate.rows[0]) throw new RepositoryNotFoundError(`Application not found: ${idOrBusinessId}`)
      const applications = await client.query<{ id: string }>(
        `SELECT id FROM applications WHERE candidate_id = $1::uuid${scope} ORDER BY id FOR UPDATE`, candidateValues)
      if (!applications.rows.some((row) => row.id === id)) throw new RepositoryNotFoundError(`Application not found: ${idOrBusinessId}`)
      const candidateDeleted = applications.rows.length === 1
      const protectedRecords = await client.query<{ id: string }>(
        `SELECT id FROM interviews WHERE application_id = $1::uuid${scope}
         UNION ALL SELECT id FROM offers WHERE application_id = $1::uuid${scope}
         UNION ALL SELECT id FROM onboarding_records WHERE application_id = $1::uuid${scope} LIMIT 1`, values)
      if (protectedRecords.rows.length) throw new RecruitingWorkflowError('APPLICATION_IN_USE', '此岗位申请已有面试、Offer 或入职记录，不能直接删除，请先处理关联流程。')
      const resumes = await client.query<{ id: string; storage_key: string; application_id: string | null }>(
        `SELECT id, storage_key, application_id FROM resumes WHERE candidate_id = $1::uuid${scope} FOR UPDATE`, candidateValues)
      const relatedValues: unknown[] = [id, resumes.rows.map((row) => row.id), ...(this.organizationId ? [this.organizationId] : [])]
      const relatedScope = this.organizationId ? ' AND organization_id = $3::uuid' : ''
      const tasks = await client.query<{ resume_id: string; application_id: string | null; status: string }>(
        `SELECT resume_id, application_id, status FROM analysis_tasks WHERE (application_id = $1::uuid OR resume_id = ANY($2::uuid[]))${relatedScope} FOR UPDATE`, relatedValues)
      const results = await client.query<{ resume_id: string; application_id: string | null }>(
        `SELECT resume_id, application_id FROM analysis_results WHERE (application_id = $1::uuid OR resume_id = ANY($2::uuid[]))${relatedScope} FOR UPDATE`, relatedValues)
      const sharedResumeIds = new Set([...tasks.rows, ...results.rows]
        .filter((row) => row.application_id && row.application_id !== id).map((row) => row.resume_id))
      const targetResumeIds = new Set([...tasks.rows, ...results.rows].filter((row) => row.application_id === id).map((row) => row.resume_id))
      const deletedResumes = resumes.rows.filter((row) => candidateDeleted
        || (row.application_id === id || !row.application_id && targetResumeIds.has(row.id)) && !sharedResumeIds.has(row.id))
      const deletedResumeIds = new Set(deletedResumes.map((row) => row.id))
      if (tasks.rows.some((task) => task.status === 'processing' && (task.application_id === id || deletedResumeIds.has(task.resume_id)))) {
        throw new RecruitingWorkflowError('APPLICATION_ANALYSIS_IN_PROGRESS', '此岗位申请或其关联简历的 AI 分析正在进行，请等待分析结束后再删除。')
      }
      const deleteValues: unknown[] = [id, [...deletedResumeIds], ...(this.organizationId ? [this.organizationId] : [])]
      for (const table of ['analysis_results', 'analysis_tasks']) {
        await client.query(`DELETE FROM ${table} WHERE (application_id = $1::uuid OR resume_id = ANY($2::uuid[]))${relatedScope}`, deleteValues)
      }
      await client.query(`DELETE FROM resumes WHERE id = ANY($1::uuid[])${scope}`, [[...deletedResumeIds], ...(this.organizationId ? [this.organizationId] : [])])
      await client.query(`UPDATE resumes SET application_id = NULL WHERE application_id = $1::uuid${scope}`, values)
      await client.query(`DELETE FROM applications WHERE id = $1::uuid${scope}`, values)
      if (candidateDeleted) {
        await client.query(`DELETE FROM candidates WHERE id = $1::uuid${scope}`, candidateValues)
        await this.appendWorkflowEventWithExecutor(client, {
          subjectType: 'candidate', subjectId: application.candidate_id, action: 'delete', ...(actorId ? { actorId } : {}),
          metadata: { applicationCount: 1, resumeCount: deletedResumes.length, reason: 'last_application_deleted', applicationId: id },
        })
      }
      await this.appendWorkflowEventWithExecutor(client, {
        subjectType: 'application', subjectId: id, action: 'delete', ...(actorId ? { actorId } : {}),
        metadata: { candidateId: application.candidate_id, candidateDeleted, deletedResumeCount: deletedResumes.length, resumesRetained: resumes.rows.length > deletedResumes.length },
      })
      for (const resume of deletedResumes) {
        await client.query("INSERT INTO public.object_cleanup_tasks(organization_id,storage_key,schema_name) VALUES($1,$2,current_schema()) ON CONFLICT (organization_id,storage_key) DO UPDATE SET status='pending',attempts=0,available_at=now(),lease_token=NULL,last_error=NULL", [candidate.rows[0].organization_id, resume.storage_key])
      }
      return { candidateDeleted }
    })
  }

  async listApplications(candidateId?: string, jobId?: string, offerEligibleOnly = false): Promise<ApplicationRecord[]> {
    const values: string[] = []
    const conditions: string[] = []
    if (text(candidateId)) conditions.push(isUuid(text(candidateId)) ? `a.candidate_id = $${values.push(text(candidateId))}::uuid` : `c.candidate_no = $${values.push(normalizeReference(text(candidateId), 'CAN', 'candidate'))}`)
    if (text(jobId)) conditions.push(isUuid(text(jobId)) ? `a.job_id = $${values.push(text(jobId))}::uuid` : `j.job_no = $${values.push(normalizeReference(text(jobId), 'JOB', 'job'))}`)
    if (offerEligibleOnly) conditions.push(OFFER_ELIGIBILITY_SQL)
    const where = this.scopedWhere('a', values, conditions)
    const result = await this.pool.query<ApplicationRow>(`${APPLICATION_SELECT} ${where} ORDER BY a.applied_at DESC, a.application_no`, values)
    return result.rows.map(mapApplication)
  }

  async getApplication(idOrBusinessId: string): Promise<ApplicationRecord> {
    const reference = normalizeReference(required(idOrBusinessId, 'application id'), 'APP', 'application')
    const values: unknown[] = [reference]
    const where = this.scopedWhere('a', values, [whereReference('a.id', 'a.application_no', reference, 1)])
    const result = await this.pool.query<ApplicationRow>(`${APPLICATION_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Application not found: ${idOrBusinessId}`)
    return mapApplication(row)
  }

  async createApplication(input: ApplicationCreateInput): Promise<ApplicationRecord> {
    try {
      return await this.transaction(async (client) => {
        const id = uuidOrGenerated(input.id)
        const applicationNo = businessNumber('APP', 'application', input.businessId ?? input.applicationNo ?? input.id, this.generateBusinessId)
        const candidateId = await resolveRequiredForeignKey(client, 'candidates', 'id', 'candidate_no', input.candidateId, 'candidateId', this.organizationId)
        const jobId = await resolveRequiredForeignKey(client, 'jobs', 'id', 'job_no', input.jobId, 'jobId', this.organizationId)
        const recruiterId = await resolveForeignKey(client, 'users', 'id', 'email', input.recruiterId)
        const row = await queryOne<ApplicationRow>(client,
          `INSERT INTO applications
            (${this.organizationId ? 'organization_id, ' : ''}id, application_no, candidate_id, job_id, status, recruiter_id, source, applied_at)
           VALUES (${this.organizationId ? '$1::uuid, ' : ''}${this.organizationId ? '$2::uuid' : '$1::uuid'}, ${this.organizationId ? '$3' : '$2'}, ${this.organizationId ? '$4' : '$3'}::uuid, ${this.organizationId ? '$5' : '$4'}::uuid, ${this.organizationId ? '$6' : '$5'}, ${this.organizationId ? '$7' : '$6'}::uuid, ${this.organizationId ? '$8' : '$7'}, COALESCE(${this.organizationId ? '$9' : '$8'}::timestamptz, now()))
           RETURNING ${APPLICATION_COLUMNS}`,
          [ ...(this.organizationId ? [this.organizationId] : []), id, applicationNo, candidateId, jobId, input.status ?? 'pending_analysis', recruiterId, input.source ?? null, input.appliedAt ?? null],
        )
        return mapApplication(row)
      })
    } catch (error) {
      // Map only the candidate/job collision; other unique constraints are unrelated.
      const violation = error as { code?: string; constraint?: string } | null
      if (violation?.code === '23505' && violation.constraint === 'applications_candidate_id_job_id_key') {
        throw new RecruitingWorkflowError('APPLICATION_ALREADY_EXISTS', '该候选人已申请此岗位，请在原申请上继续处理；简历筛选通过后请选择“安排面试”，无需新建申请。', 409)
      }
      throw error
    }
  }

  async updateApplication(idOrBusinessId: string, input: ApplicationUpdateInput): Promise<ApplicationRecord> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'applications', 'application_no', 'APP', 'application', idOrBusinessId, this.organizationId)
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown) => { assignments.push(`${column} = $${values.push(value)}`) }
      if (input.status !== undefined) add('status', input.status)
      if (input.recruiterId !== undefined) add('recruiter_id', await resolveForeignKey(client, 'users', 'id', 'email', input.recruiterId))
      if (input.source !== undefined) add('source', input.source)
      if (input.rejectedReason !== undefined) add('rejected_reason', input.rejectedReason)
      if (input.withdrawnAt !== undefined) add('withdrawn_at', input.withdrawnAt)
      if (!assignments.length) return this.getApplicationWithExecutor(client, id)
      values.push(id)
      const row = await queryOne<ApplicationRow>(client, `UPDATE applications SET ${assignments.join(', ')} WHERE id = $${values.length}::uuid RETURNING ${APPLICATION_COLUMNS}`, values)
      return mapApplication(row)
    })
  }

  async updateApplicationStatus(idOrBusinessId: string, status: string, rejectedReason?: string): Promise<ApplicationRecord> {
    return this.updateApplication(idOrBusinessId, { status, ...(rejectedReason === undefined ? {} : { rejectedReason }) })
  }

  async listResumes(candidateId?: string, applicationId?: string): Promise<ResumeRecord[]> {
    const values: unknown[] = []; const where: string[] = []
    if (candidateId) where.push(`r.candidate_id = $${values.push(candidateId)}::uuid`)
    if (applicationId) where.push(`r.application_id = $${values.push(applicationId)}::uuid`)
    const scoped = this.scopedWhere('r', values, where)
    const result = await this.pool.query<any>(`SELECT r.id, r.candidate_id, r.application_id, r.storage_key, r.original_filename, r.mime_type, r.size_bytes, r.scan_status, r.content_hash, r.created_at FROM resumes r ${scoped} ORDER BY r.created_at DESC`, values)
    return result.rows.map((row) => ({ id: row.id, candidateId: row.candidate_id, applicationId: row.application_id, storageKey: row.storage_key, originalFilename: row.original_filename, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), scanStatus: row.scan_status, contentHash: row.content_hash, createdAt: iso(row.created_at) }))
  }

  async getResume(id: string): Promise<ResumeRecord> {
    const values: unknown[] = [id]
    const where = this.scopedWhere('r', values, ['r.id = $1::uuid'])
    const result = await this.pool.query<any>(`SELECT id, candidate_id, application_id, storage_key, original_filename, mime_type, size_bytes, scan_status, content_hash, created_at FROM resumes r ${where}`, values)
    const row = result.rows[0]; if (!row) throw new RepositoryNotFoundError(`Resume not found: ${id}`)
    return { id: row.id, candidateId: row.candidate_id, applicationId: row.application_id, storageKey: row.storage_key, originalFilename: row.original_filename, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), scanStatus: row.scan_status, contentHash: row.content_hash, createdAt: iso(row.created_at) }
  }

  async createResume(input: ResumeCreateInput): Promise<ResumeRecord> {
    return this.transaction(client => this.createResumeWithExecutor(client, input))
  }

  async createResumeWithAnalysisTask(input: ResumeCreateInput, write?: { attempt: string; locationId: string | null }, checkpoint?: ResumeUploadCheckpoint): Promise<{ resume: ResumeRecord; task: AnalysisTaskRecord }> {
    return this.transaction(async client => {
      if (write) {
        const parent = await this.lockResumeWriteParent(client,input.candidateId)
        const intent = await client.query("UPDATE public.object_write_intents SET status='bound',updated_at=now() WHERE attempt_id=$1 AND organization_id=$2 AND schema_name=$3 AND storage_kind='resume' AND parent_id=$4 AND storage_key=$5 AND content_version=$6 AND location_id IS NOT DISTINCT FROM $7 AND status='writing' AND lease_until>now() RETURNING attempt_id",
          [write.attempt,parent.organization_id,parent.schema_name,input.candidateId,input.storageKey,input.contentHash,write.locationId])
        if (!intent.rows.length) throw new Error('RESUME_OBJECT_WRITE_EXPIRED')
        if (write.locationId) await client.query("INSERT INTO public.stored_object_locations(organization_id,storage_kind,storage_key,location_id) VALUES($1,'resume',$2,$3)", [parent.organization_id,input.storageKey,write.locationId])
      }
      const resume = await this.createResumeWithExecutor(client, input)
      const task = await this.createAnalysisTaskWithExecutor(client, {
        resumeId: resume.id, applicationId: resume.applicationId,
        idempotencyKey: 'resume-analysis:' + resume.id + ':' + input.contentHash,
      })
      await checkpoint?.(client, { resume, task })
      return { resume, task }
    })
  }

  private async lockResumeWriteParent(client: RepositoryClient, candidateId: string) {
    const schema = currentTenantContext()?.schemaName ?? 'public'
    const values: unknown[] = [candidateId]
    const row = await queryOne<{ organization_id: string; schema_name: string }>(client,
      'SELECT c.organization_id,current_schema() AS schema_name FROM "' + schema + '".candidates c ' + this.scopedWhere('c',values,['c.id=$1::uuid']) + ' FOR SHARE OF c', values)
    objectTenantSchema(row.organization_id,row.schema_name)
    return row
  }

  async registerResumeWrite(candidateId: string, storageKey: string, locationId: string | null, version: string): Promise<string> {
    const attempt = randomUUID()
    await this.transaction(async client => {
      const parent = await this.lockResumeWriteParent(client,candidateId)
      await client.query("INSERT INTO public.object_write_intents(attempt_id,organization_id,schema_name,storage_kind,parent_id,logical_key,storage_key,location_id,content_version) VALUES($1,$2,$3,'resume',$4,$5,$5,$6,$7)", [attempt,parent.organization_id,parent.schema_name,candidateId,storageKey,locationId,version])
    })
    return attempt
  }

  async recordResumeWriteFailure(attempt: string, acknowledged: boolean): Promise<void> {
    await recordObjectWriteFailure(this.pool,attempt,acknowledged)
  }

  async discardQuotaRejectedImport(input: { batchId: string; itemId: string; attempts: number; candidateId: string; applicationId: string; writeAttempt: string }): Promise<boolean> {
    if (!this.organizationId) return false
    return this.transaction(async client => {
      const candidate = await client.query(
        "SELECT id FROM candidates WHERE id=$1 AND organization_id=$2 AND name='待解析候选人' AND NOT name_manually_edited AND created_at=updated_at FOR UPDATE",
        [input.candidateId, this.organizationId])
      if (!candidate.rows.length) return false
      const application = await client.query(
        "SELECT id FROM applications WHERE id=$1 AND candidate_id=$2 AND organization_id=$3 AND status='pending_analysis' AND created_at=updated_at FOR UPDATE",
        [input.applicationId, input.candidateId, this.organizationId])
      if (!application.rows.length) return false
      const item = await client.query(
        "SELECT id FROM resume_import_items WHERE id=$1 AND batch_id=$2 AND organization_id=$3 AND candidate_id=$4 AND application_id=$5 AND attempts=$6 AND status='uploading' AND resume_id IS NULL AND analysis_task_id IS NULL FOR UPDATE",
        [input.itemId, input.batchId, this.organizationId, input.candidateId, input.applicationId, input.attempts])
      if (!item.rows.length) return false
      const intent = await client.query(
        "SELECT attempt_id FROM public.object_write_intents WHERE organization_id=$1 AND parent_id=$2 AND (attempt_id<>$3 OR status NOT IN ('cleanup_pending','deleting','deleted')) LIMIT 1",
        [this.organizationId, input.candidateId, input.writeAttempt])
      if (intent.rows.length) return false
      // Discover every FK, including future CASCADE/SET NULL relations. Parent locks block new references.
      const references = await client.query<{ relation: string; parent_relation: string; join_sql: string; candidate_parent: boolean; own_application: boolean; import_item: boolean }>(
        `SELECT format('%I.%I', ns.nspname, child.relname) AS relation,
          format('%I.%I', pn.nspname, parent.relname) AS parent_relation,
          string_agg(format('r.%I=p.%I', ca.attname, pa.attname), ' AND ' ORDER BY keys.ordinality) AS join_sql,
          co.confrelid='candidates'::regclass AS candidate_parent,
          co.conrelid='applications'::regclass AS own_application,
          co.conrelid='resume_import_items'::regclass AS import_item
        FROM pg_constraint co JOIN pg_class child ON child.oid=co.conrelid
        JOIN pg_namespace ns ON ns.oid=child.relnamespace
        JOIN pg_class parent ON parent.oid=co.confrelid JOIN pg_namespace pn ON pn.oid=parent.relnamespace
        CROSS JOIN LATERAL unnest(co.conkey,co.confkey) WITH ORDINALITY AS keys(child_key,parent_key,ordinality)
        JOIN pg_attribute ca ON ca.attrelid=child.oid AND ca.attnum=keys.child_key
        JOIN pg_attribute pa ON pa.attrelid=parent.oid AND pa.attnum=keys.parent_key
        WHERE co.contype='f' AND co.confrelid IN ('candidates'::regclass,'applications'::regclass)
        GROUP BY ns.nspname,child.relname,pn.nspname,parent.relname,co.oid`)
      for (const reference of references.rows) {
        const excludedId = reference.import_item ? input.itemId : reference.candidate_parent && reference.own_application ? input.applicationId : null
        const related = await client.query(`SELECT 1 FROM ${reference.relation} r JOIN ${reference.parent_relation} p ON ${reference.join_sql} WHERE p.id=$1 ${excludedId ? 'AND r.id<>$2::uuid' : ''} LIMIT 1`,
          [reference.candidate_parent ? input.candidateId : input.applicationId, ...(excludedId ? [excludedId] : [])])
        if (related.rows.length) return false
      }
      await client.query('DELETE FROM applications WHERE id=$1 AND organization_id=$2', [input.applicationId, this.organizationId])
      await client.query('DELETE FROM candidates WHERE id=$1 AND organization_id=$2', [input.candidateId, this.organizationId])
      return true
    })
  }

  async scheduleResumeUploadCleanup(candidateId: string, storageKey: string): Promise<void> {
    if (this.organizationId) {
      // The candidate may already be deleted; the write-time location still owns the object.
      const registered = await this.pool.query('INSERT INTO public.object_cleanup_tasks(organization_id,storage_key,schema_name,storage_location_id) '
        + "SELECT organization_id,storage_key,current_schema(),location_id FROM public.stored_object_locations WHERE organization_id=$1::uuid AND storage_kind='resume' AND storage_key=$2 "
        + 'ON CONFLICT (organization_id,storage_key) DO NOTHING RETURNING id', [this.organizationId, storageKey])
      if (registered.rows.length) return
    }
    const values: unknown[] = [candidateId, storageKey]
    const where = this.scopedWhere('c', values, ['c.id=$1::uuid'])
    await this.pool.query('INSERT INTO public.object_cleanup_tasks(organization_id,storage_key,schema_name) '
      + 'SELECT c.organization_id,$2,current_schema() FROM candidates c ' + where
      + ' ON CONFLICT (organization_id,storage_key) DO NOTHING', values)
  }

  private async createResumeWithExecutor(client: RepositoryClient, input: ResumeCreateInput): Promise<ResumeRecord> {
      const values: unknown[] = [uuidOrGenerated(input.id), input.candidateId, input.applicationId ?? null, input.storageKey, input.originalFilename, input.mimeType, input.sizeBytes, input.scanStatus ?? 'clean', input.contentHash]
      const where = this.scopedWhere('c', values, ['c.id = $2::uuid', '($3::uuid IS NULL OR (a.id IS NOT NULL AND j.id IS NOT NULL))'])
      // Inherit the persisted parent, never the legacy column default or a payload tenant.
      const row = await queryOne<any>(client, `INSERT INTO resumes (id, candidate_id, application_id, storage_key, original_filename, mime_type, size_bytes, scan_status, content_hash, organization_id)
        SELECT $1::uuid, c.id, $3::uuid, $4, $5, $6, $7, $8, $9, c.organization_id
        FROM candidates c LEFT JOIN applications a ON a.id = $3::uuid AND a.candidate_id = c.id AND a.organization_id = c.organization_id
        LEFT JOIN jobs j ON j.id = a.job_id AND j.organization_id = c.organization_id ${where}
        RETURNING id, candidate_id, application_id, storage_key, original_filename, mime_type, size_bytes, scan_status, content_hash, created_at`, values)
      return { id: row.id, candidateId: row.candidate_id, applicationId: row.application_id, storageKey: row.storage_key, originalFilename: row.original_filename, mimeType: row.mime_type, sizeBytes: Number(row.size_bytes), scanStatus: row.scan_status, contentHash: row.content_hash, createdAt: iso(row.created_at) }
  }

  async hasActiveResumeScoringSkill(jobId: string): Promise<boolean> {
    const result = await this.pool.query(`SELECT 1 FROM ai_resume_scoring_skill_jobs b
      JOIN ai_prompt_skills s ON s.id = b.skill_id JOIN jobs j ON j.id = b.job_id
      WHERE b.job_id = $1::uuid AND s.target_type = 'resume_score' AND s.is_active = true AND s.organization_id = j.organization_id`, [jobId])
    return result.rows.length > 0
  }

  async createAnalysisTask(input: { resumeId: string; applicationId?: string | null; idempotencyKey: string }): Promise<{ id: string; resumeId: string; applicationId: string | null; status: string; attempts: number; idempotencyKey: string; availableAt: string; createdAt: string }> {
    return this.transaction(client => this.createAnalysisTaskWithExecutor(client, input))
  }

  private async createAnalysisTaskWithExecutor(client: RepositoryClient, input: { resumeId: string; applicationId?: string | null; idempotencyKey: string }): Promise<AnalysisTaskRecord> {
    const id = randomUUID()
    const values: unknown[] = [id, input.resumeId, input.applicationId ?? null, input.idempotencyKey]
    const where = this.scopedWhere('r', values, ['r.id = $2::uuid', '($3::uuid IS NULL OR (a.id IS NOT NULL AND j.id IS NOT NULL))'])
    const parentValues: unknown[] = [input.resumeId]
    const parentWhere = this.scopedWhere('r', parentValues, ['r.id=$1::uuid'])
    const parent = await client.query<{ organization_id: string }>(`SELECT r.organization_id FROM resumes r ${parentWhere}`, parentValues)
    if (!parent.rows[0]) throw new RepositoryNotFoundError('Resume not found')
    await client.query("SELECT pg_advisory_xact_lock(hashtext('smartrecruit:analysis-capacity'))")
    const active = await client.query<AnalysisTaskRow>(`${ANALYSIS_TASK_COLUMNS} FROM analysis_tasks at WHERE at.resume_id=$1 AND at.application_id IS NOT DISTINCT FROM $2::uuid AND at.organization_id=$3 AND at.status IN ('queued','processing') ORDER BY at.created_at LIMIT 1`,
      [input.resumeId, input.applicationId ?? null, parent.rows[0].organization_id])
    if (active.rows[0]) return mapAnalysisTask(active.rows[0])
    await reserveAnalysisCapacity(client, parent.rows[0].organization_id)
    const result = await client.query<any>(`INSERT INTO analysis_tasks (id, resume_id, application_id, status, attempts, idempotency_key, organization_id)
      SELECT $1::uuid, r.id, $3::uuid, 'queued', 0, $4, r.organization_id
      FROM resumes r JOIN candidates c ON c.id = r.candidate_id AND c.organization_id = r.organization_id
      LEFT JOIN applications a ON a.id = $3::uuid AND a.candidate_id = c.id AND a.organization_id = r.organization_id
      LEFT JOIN jobs j ON j.id = a.job_id AND j.organization_id = r.organization_id ${where}
      RETURNING id, resume_id, application_id, status, attempts, idempotency_key, available_at, created_at`, values)
    const row = result.rows[0]; if (!row) throw new RepositoryNotFoundError('Analysis task insert returned no row')
    return { id: row.id, resumeId: row.resume_id, applicationId: row.application_id, status: row.status, attempts: row.attempts, idempotencyKey: row.idempotency_key, availableAt: iso(row.available_at), createdAt: iso(row.created_at), lastError: null, startedAt: null, completedAt: null }
  }

  async getAnalysisTask(id: string): Promise<AnalysisTaskRecord> {
    const values: unknown[] = [id]
    const where = this.scopedWhere('at', values, ['at.id = $1::uuid'])
    const result = await this.pool.query<AnalysisTaskRow>(`${ANALYSIS_TASK_COLUMNS} FROM analysis_tasks at ${where}`, values)
    const row = result.rows[0]; if (!row) throw new RepositoryNotFoundError(`Analysis task not found: ${id}`)
    return mapAnalysisTask(row)
  }

  async listAnalysisTasks(status?: string): Promise<AnalysisTaskRecord[]> {
    const values: unknown[] = []
    const conditions = status ? [`at.status = $${values.push(status)}`] : []
    const where = this.scopedWhere('at', values, conditions)
    const result = await this.pool.query<AnalysisTaskRow>(`${ANALYSIS_TASK_COLUMNS} FROM analysis_tasks at ${where} ORDER BY created_at DESC`, values)
    return result.rows.map(mapAnalysisTask)
  }

  async updateAnalysisTask(id: string, input: { status?: string; attempts?: number; lastError?: string | null; startedAt?: string | null; completedAt?: string | null }): Promise<AnalysisTaskRecord> {
    return this.transaction(async (client) => {
      if (input.status === 'queued' || input.status === 'processing') {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('smartrecruit:analysis-capacity'))")
        const parentValues: unknown[] = [id]
        const parentWhere = this.scopedWhere('at', parentValues, ['at.id=$1::uuid'])
        const parent = await queryOne<{ organization_id: string; status: string }>(client,
          'SELECT at.organization_id,at.status FROM analysis_tasks at ' + parentWhere + ' FOR UPDATE', parentValues)
        if (!['queued', 'processing'].includes(parent.status)) await reserveAnalysisCapacity(client, parent.organization_id)
      }
      const assignments: string[] = []; const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => assignments.push(`${column} = $${values.push(value)}${cast}`)
      if (input.status !== undefined) add('status', input.status)
      if (input.attempts !== undefined) add('attempts', input.attempts)
      if (input.lastError !== undefined) add('last_error', input.lastError)
      if (input.startedAt !== undefined) add('started_at', input.startedAt, '::timestamptz')
      if (input.completedAt !== undefined) add('completed_at', input.completedAt, '::timestamptz')
      if (!assignments.length) return this.getAnalysisTaskWithExecutor(client, id)
      values.push(id)
      const where = this.scopedWhere('at', values, [`at.id = $${values.length}::uuid`])
      const row = await queryOne<AnalysisTaskRow>(client, `UPDATE analysis_tasks at SET ${assignments.join(', ')} ${where} RETURNING ${ANALYSIS_TASK_RETURNING}`, values)
      return mapAnalysisTask(row)
    })
  }

  async listAnalysisResults(resumeId?: string, applicationId?: string): Promise<AnalysisResultRecord[]> {
    const values: unknown[] = []; const where: string[] = []
    if (resumeId) where.push(`resume_id = $${values.push(resumeId)}::uuid`)
    if (applicationId) where.push(`application_id = $${values.push(applicationId)}::uuid`)
    const scoped = this.scopedWhere('ar', values, where)
    const result = await this.pool.query<AnalysisResultRow>(`${ANALYSIS_RESULT_COLUMNS} FROM analysis_results ar ${scoped} ORDER BY created_at DESC`, values)
    return result.rows.map(mapAnalysisResult)
  }

  async getAnalysisResultByTask(taskId: string): Promise<AnalysisResultRecord> {
    const values: unknown[] = [taskId]
    const where = this.scopedWhere('ar', values, ['ar.analysis_task_id = $1::uuid'])
    const result = await this.pool.query<AnalysisResultRow>(`${ANALYSIS_RESULT_COLUMNS} FROM analysis_results ar ${where}`, values)
    const row = result.rows[0]; if (!row) throw new RepositoryNotFoundError(`Analysis result not found for task: ${taskId}`)
    return mapAnalysisResult(row)
  }

  async getAnalysisResult(id: string): Promise<AnalysisResultRecord> {
    const values: unknown[] = [id]
    const where = this.scopedWhere('ar', values, ['ar.id = $1::uuid'])
    const result = await this.pool.query<AnalysisResultRow>(`${ANALYSIS_RESULT_COLUMNS} FROM analysis_results ar ${where}`, values)
    const row = result.rows[0]; if (!row) throw new RepositoryNotFoundError(`Analysis result not found: ${id}`)
    return mapAnalysisResult(row)
  }

  async createAnalysisResult(input: { id?: string; analysisTaskId: string; resumeId: string; applicationId?: string | null; result: Record<string, unknown>; analyzerVersion?: string | null; inputHash?: string | null; humanReviewStatus?: string }): Promise<AnalysisResultRecord> {
    return this.transaction(async (client) => {
      const values: unknown[] = [uuidOrGenerated(input.id), input.analysisTaskId, input.resumeId, input.applicationId ?? null, JSON.stringify(input.result), input.analyzerVersion ?? null, input.inputHash ?? null, input.humanReviewStatus ?? 'pending']
      const where = this.scopedWhere('t', values, ['t.id = $2::uuid', 't.resume_id = $3::uuid', 't.application_id IS NOT DISTINCT FROM $4::uuid', '($4::uuid IS NULL OR (a.id IS NOT NULL AND j.id IS NOT NULL))'])
      const row = await queryOne<AnalysisResultRow>(client, `INSERT INTO analysis_results (id, analysis_task_id, resume_id, application_id, result, analyzer_version, input_hash, human_review_status, organization_id)
        SELECT $1::uuid, t.id, t.resume_id, t.application_id, $5::jsonb, $6, $7, $8, t.organization_id
        FROM analysis_tasks t JOIN resumes r ON r.id = t.resume_id AND r.organization_id = t.organization_id
        JOIN candidates c ON c.id = r.candidate_id AND c.organization_id = t.organization_id
        LEFT JOIN applications a ON a.id = t.application_id AND a.candidate_id = c.id AND a.organization_id = t.organization_id
        LEFT JOIN jobs j ON j.id = a.job_id AND j.organization_id = t.organization_id ${where}
        ON CONFLICT (analysis_task_id) DO UPDATE SET result = EXCLUDED.result, analyzer_version = EXCLUDED.analyzer_version, input_hash = EXCLUDED.input_hash, human_review_status = EXCLUDED.human_review_status
        WHERE analysis_results.organization_id = EXCLUDED.organization_id AND analysis_results.resume_id = EXCLUDED.resume_id AND analysis_results.application_id IS NOT DISTINCT FROM EXCLUDED.application_id
        RETURNING ${ANALYSIS_RESULT_RETURNING}`, values)
      return mapAnalysisResult(row)
    })
  }

  async reviewAnalysisResult(id: string, status: string, result: Record<string, unknown>): Promise<AnalysisResultRecord> {
    const values: unknown[] = [status, JSON.stringify(result), id]
    const where = this.scopedWhere('ar', values, ['ar.id = $3::uuid'])
    const row = await queryOne<AnalysisResultRow>(this.pool, `UPDATE analysis_results ar SET human_review_status = $1, result = $2::jsonb ${where} RETURNING ${ANALYSIS_RESULT_RETURNING}`, values)
    return mapAnalysisResult(row)
  }

  async updateResumeReview(id: string, input: ResumeReviewInput, actorId: string): Promise<AnalysisResultRecord> {
    return this.transaction(async (client) => {
      const values: unknown[] = [id]
      const where = this.scopedWhere('a', values, ['r.id = $1::uuid'])
      const row = await queryOne<AnalysisResultRow & { application_status: string; candidate_id: string }>(client,
        `SELECT r.*, a.status AS application_status, a.candidate_id FROM analysis_results r
         JOIN applications a ON a.id = r.application_id ${where} FOR UPDATE OF a, r`, values)
      const latest = await queryOne<{ id: string }>(client,
        'SELECT id FROM analysis_results WHERE application_id = $1::uuid ORDER BY created_at DESC, id DESC LIMIT 1', [row.application_id])
      if (latest.id !== id) throw new RecruitingWorkflowError('ANALYSIS_RESULT_STALE', '分析结果已更新，请刷新后重新处理', 409)
      const active = await client.query("SELECT id FROM analysis_tasks WHERE application_id = $1::uuid AND status IN ('queued', 'processing') LIMIT 1", [row.application_id])
      if (active.rows.length) throw new RecruitingWorkflowError('ANALYSIS_TASK_BUSY', '简历正在重新解析，请完成后再处理', 409)
      const updated = applyResumeReview(id, row.result, row.application_status, input, actorId)
      const saved = await queryOne<AnalysisResultRow>(client,
        `UPDATE analysis_results SET result = $2::jsonb, human_review_status = 'accepted' WHERE id = $1::uuid RETURNING ${ANALYSIS_RESULT_RETURNING}`,
        [id, JSON.stringify(updated.report)])
      const reason = (updated.report.humanDecision as { reason?: string } | undefined)?.reason
      await client.query("UPDATE applications SET status = $2, rejected_reason = CASE WHEN $2 = 'rejected' THEN $3 ELSE rejected_reason END, updated_at = now() WHERE id = $1::uuid",
        [row.application_id, updated.nextStatus, reason ?? null])
      await this.appendWorkflowEventWithExecutor(client, {
        subjectType: 'candidate', subjectId: row.candidate_id, action: 'resume_review_updated', actorId,
        reason: input.comment?.trim() || null,
        metadata: { resultId: id, applicationId: row.application_id, aiScore: updated.summary.aiScore, humanScore: updated.summary.humanScore, finalScore: updated.summary.finalScore, decision: updated.summary.decision, talentPool: updated.summary.talentPool },
      })
      if (updated.nextStatus !== row.application_status) await this.appendWorkflowEventWithExecutor(client, {
        subjectType: 'application', subjectId: row.application_id!, action: 'status_changed', actorId,
        fromStatus: row.application_status, toStatus: updated.nextStatus, reason: reason ?? '保存 AI 简历筛选结果',
      })
      return mapAnalysisResult(saved)
    })
  }

  private async getAnalysisTaskWithExecutor(executor: RepositoryClient, id: string): Promise<AnalysisTaskRecord> {
    const values: unknown[] = [id]
    const where = this.scopedWhere('at', values, ['at.id = $1::uuid'])
    return mapAnalysisTask(await queryOne<AnalysisTaskRow>(executor, `${ANALYSIS_TASK_COLUMNS} FROM analysis_tasks at ${where}`, values))
  }

  async requestApprovalAction(
    idOrBusinessId: string,
    action: 'submit' | 'resubmit' | 'approve' | 'reject' | 'withdraw' | 'close' | 'cancel' | 'convert',
    actorId: string,
    reason?: string,
  ): Promise<RecruitmentRequestRecord> {
    return this.transaction(async (client) => {
      const requestId = await resolveEntityId(client, 'recruitment_requests', 'request_no', 'REQ', 'rr', idOrBusinessId, this.organizationId)
      const currentValues: unknown[] = [requestId]
      const currentOrganization = this.organizationId ? ` AND organization_id = $${currentValues.push(this.organizationId)}::uuid` : ''
      const current = await queryOne<{ id: string; status: string; version: number }>(client,
        `SELECT id, status, version FROM recruitment_requests WHERE id = $1::uuid${currentOrganization} FOR UPDATE`, currentValues)
      const normalizedReason = text(reason)
      if (['reject', 'withdraw', 'close', 'cancel'].includes(action) && !normalizedReason) {
        throw new RepositoryValidationError('Operation reason is required')
      }

      const updateRequest = async (status: string): Promise<RecruitmentRequestRecord> => {
        const values: unknown[] = [requestId, status]
        const organization = this.organizationId ? ` AND organization_id = $${values.push(this.organizationId)}::uuid` : ''
        const row = await queryOne<RecruitmentRequestRow>(client,
          `UPDATE recruitment_requests SET status = $2, version = version + 1, updated_at = now()
           WHERE id = $1::uuid${organization} RETURNING ${REQUEST_COLUMNS}`, values)
        await this.appendWorkflowEventWithExecutor(client, {
          subjectType: 'recruitment_request',
          subjectId: requestId,
          action,
          fromStatus: current.status,
          toStatus: status,
          actorId,
          ...(normalizedReason ? { reason: normalizedReason } : {}),
        })
        return mapRecruitmentRequest(row)
      }

      if (action === 'submit' || action === 'resubmit') {
        if (!['draft', 'rejected', 'pending_approval'].includes(current.status)) {
          throw new RepositoryValidationError(`Recruitment request status ${current.status} cannot be submitted`)
        }
        return updateRequest('approved')
      }

      if (action === 'approve' || action === 'reject') {
        throw new RepositoryValidationError('RECRUITMENT_APPROVAL_DISABLED')
      }

      if (action === 'withdraw' || action === 'cancel') {
        const allowed = action === 'withdraw'
          ? ['draft', 'pending_approval', 'approved']
          : ['draft', 'pending_approval', 'rejected']
        if (!allowed.includes(current.status)) {
          throw new RepositoryValidationError(`Recruitment request status ${current.status} cannot be ${action}ed`)
        }
        return updateRequest(action === 'withdraw' ? 'withdrawn' : 'cancelled')
      }

      if (action === 'close') {
        if (!['approved', 'converted', 'withdrawn'].includes(current.status)) {
          throw new RepositoryValidationError(`Recruitment request status ${current.status} cannot be closed`)
        }
        return updateRequest('closed')
      }

      if (action === 'convert') {
        if (current.status !== 'approved') {
          throw new RepositoryValidationError(`Recruitment request status ${current.status} cannot be converted`)
        }
        const jobValues: unknown[] = [requestId]
        const jobOrganization = this.organizationId ? ` AND organization_id = $${jobValues.push(this.organizationId)}::uuid` : ''
        const jobs = await client.query<{ id: string }>(
          `SELECT id FROM jobs WHERE recruitment_request_id = $1::uuid${jobOrganization} LIMIT 1`, jobValues)
        if (!jobs.rows[0]) throw new RepositoryValidationError('需求必须先创建关联岗位才能转换')
        return updateRequest('converted')
      }

      throw new RepositoryValidationError(`Unsupported recruitment request action: ${action}`)
    })
  }

  async getRecruitmentRequestApproval(idOrBusinessId: string): Promise<{ current: RecruitmentApprovalInstanceRecord | null; steps: RecruitmentApprovalStepRecord[]; records: RecruitmentApprovalAuditRecord[] }> {
    const requestId = await resolveEntityId(this.pool as Pick<RepositoryPool, 'query'>, 'recruitment_requests', 'request_no', 'REQ', 'rr', idOrBusinessId, this.organizationId)
    const instances = await this.pool.query<ApprovalInstanceRow>(
      `SELECT id, subject_type, subject_id, version, status, provider, external_instance_id, created_at, updated_at, completed_at
       FROM approval_instances WHERE subject_type = 'recruitment_request' AND subject_id = $1::uuid${this.organizationId ? ' AND organization_id = $2::uuid' : ''} ORDER BY version DESC, created_at DESC`, this.organizationId ? [requestId, this.organizationId] : [requestId])
    const current = instances.rows[0] ? mapApprovalInstance(instances.rows[0]) : null
    const ids = instances.rows.map((row) => row.id)
    if (!ids.length) return { current, steps: [], records: [] }
    const steps = await this.pool.query<ApprovalStepRow>(
      `SELECT id, approval_instance_id, step_no, approver_role_code, node_name, external_step_id, status, acted_at FROM approval_steps WHERE approval_instance_id = ANY($1::uuid[])${this.organizationId ? ' AND organization_id = $2::uuid' : ''} ORDER BY approval_instance_id, step_no`, this.organizationId ? [ids, this.organizationId] : [ids])
    const records = await this.pool.query<ApprovalRecordRow>(
      `SELECT id, approval_instance_id, approval_step_id, actor_user_id, decision, comment, created_at FROM approval_records WHERE approval_instance_id = ANY($1::uuid[])${this.organizationId ? ' AND organization_id = $2::uuid' : ''} ORDER BY created_at`, this.organizationId ? [ids, this.organizationId] : [ids])
    const externalEvents = await this.pool.query<WorkflowEventRow>(
      `SELECT e.id, e.subject_type, e.subject_id, e.event_type, e.from_status, e.to_status, e.actor_user_id,
              u.display_name AS actor_name, e.reason, e.metadata, e.created_at
       FROM workflow_events e
       LEFT JOIN users u ON u.id = e.actor_user_id
       WHERE e.subject_type = 'recruitment_request' AND e.subject_id = $1::uuid
         ${this.organizationId ? 'AND e.organization_id = $2::uuid\n         ' : ''}AND e.event_type IN ('dingtalk.approval.progress', 'dingtalk.approval.finished')
       ORDER BY e.created_at`, this.organizationId ? [requestId, this.organizationId] : [requestId])
    return {
      current,
      steps: steps.rows.map(mapApprovalStep),
      records: [...records.rows.map(mapApprovalRecord), ...externalEvents.rows.map(mapExternalApprovalEvent)]
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    }
  }

  // ===== 岗位说明书 / JD 版本 =====
  async assertJobAnalysisContextScope(reference: string): Promise<void> {
    const jobId = await resolveReferenceLine(this.pool, 'jobs', 'job_no', 'JOB', 'job', reference, this.organizationId)
    const result = await this.pool.query<{ scope_mismatch: boolean }>(
      `SELECT (EXISTS (SELECT 1 FROM job_spec_versions v WHERE v.job_id = j.id AND v.organization_id <> j.organization_id AND v.confirmed_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM job_description_versions v WHERE v.job_id = j.id AND v.organization_id <> j.organization_id AND v.confirmed_at IS NOT NULL)) AS scope_mismatch
       FROM jobs j WHERE j.id = $1::uuid`, [jobId])
    if (result.rows[0]?.scope_mismatch) throw new RecruitingWorkflowError('JOB_ANALYSIS_CONTEXT_SCOPE_MISMATCH', '岗位说明书或JD的企业归属与岗位不一致，请管理员修复关联数据后重新解析。', 409)
  }

  private async jobVersionOwner(client: RepositoryClient, reference: string): Promise<{ id: string; organization_id: string }> {
    const id = await resolveReferenceLine(client, 'jobs', 'job_no', 'JOB', 'job', required(reference, 'jobId'), this.organizationId)
    const values: unknown[] = [id]
    const scope = this.organizationId ? ` AND organization_id = $${values.push(this.organizationId)}::uuid` : ''
    return queryOne<{ id: string; organization_id: string }>(client,
      `SELECT id, organization_id FROM jobs WHERE id = $1::uuid${scope} FOR UPDATE`, values)
  }

  async listJobSpecVersions(jobIdOrBusinessId?: string): Promise<JobSpecVersionDbRecord[]> {
    const values: unknown[] = []
    const conditions = ['v.organization_id = j.organization_id']
    if (text(jobIdOrBusinessId)) {
      const jobId = await resolveReferenceLine(this.pool, 'jobs', 'job_no', 'JOB', 'job', text(jobIdOrBusinessId), this.organizationId)
      conditions.push(`v.job_id = $${values.push(jobId)}::uuid`)
    }
    const where = this.scopedWhere('j', values, conditions)
    const columns = JOB_SPEC_VERSION_COLUMNS.split(', ').map((column) => `v.${column}`).join(', ')
    const result = await this.pool.query<JobSpecVersionRow>(`SELECT ${columns} FROM job_spec_versions v JOIN jobs j ON j.id = v.job_id ${where} ORDER BY v.job_id, v.version DESC`, values)
    return result.rows.map(mapJobSpecVersion)
  }

  /** 确认岗位说明书最新版本（transitionJob 的 confirm_spec 需要落库）。 */
  async confirmJobSpecVersion(jobIdOrBusinessId: string, version?: number): Promise<JobSpecVersionDbRecord> {
    return this.transaction(async (client) => {
      const owner = await this.jobVersionOwner(client, jobIdOrBusinessId)
      const jobId = owner.id
      const row = await queryOne<JobSpecVersionRow>(client,
        `UPDATE job_spec_versions SET confirmed_at = now()
          WHERE job_id = $1::uuid AND organization_id = $3::uuid AND version = COALESCE($2::int, (SELECT MAX(version) FROM job_spec_versions WHERE job_id = $1::uuid AND organization_id = $3::uuid))
          RETURNING ${JOB_SPEC_VERSION_COLUMNS}`,
        [jobId, version ?? null, owner.organization_id])
      return mapJobSpecVersion(row)
    })
  }

  async createJobSpecVersion(input: JobSpecVersionCreateInput): Promise<JobSpecVersionDbRecord> {
    return this.transaction(async (client) => {
      const owner = await this.jobVersionOwner(client, input.jobId)
      const jobId = owner.id
      const createdById = await resolveActorId(client, input.createdById)
      const version = input.version ?? await nextVersionFor(client, 'job_spec_versions', 'job_id', jobId)
      const row = await queryOne<JobSpecVersionRow>(client,
        `INSERT INTO job_spec_versions (id, job_id, version, content, created_by, confirmed_at, organization_id)
         VALUES ($1::uuid, $2::uuid, $3, $4::jsonb, $5::uuid, $6::timestamptz, $7::uuid)
         RETURNING ${JOB_SPEC_VERSION_COLUMNS}`,
        [uuidOrGenerated(input.id), jobId, version, JSON.stringify({ ...input.content, version }), createdById, input.confirmedAt ?? null, owner.organization_id])
      return mapJobSpecVersion(row)
    })
  }

  async listJobDescriptionVersions(jobIdOrBusinessId?: string): Promise<JobDescriptionVersionDbRecord[]> {
    const values: unknown[] = []
    const conditions = ['v.organization_id = j.organization_id']
    if (text(jobIdOrBusinessId)) {
      const jobId = await resolveReferenceLine(this.pool, 'jobs', 'job_no', 'JOB', 'job', text(jobIdOrBusinessId), this.organizationId)
      conditions.push(`v.job_id = $${values.push(jobId)}::uuid`)
    }
    const where = this.scopedWhere('j', values, conditions)
    const columns = JD_VERSION_COLUMNS.split(', ').map((column) => `v.${column}`).join(', ')
    const result = await this.pool.query<JobDescriptionVersionRow>(`SELECT ${columns} FROM job_description_versions v JOIN jobs j ON j.id = v.job_id ${where} ORDER BY v.job_id, v.version DESC`, values)
    return result.rows.map(mapJobDescriptionVersion)
  }

  /** 确认 JD 最新版本（transitionJob 的 confirm_jd 需要落库）。 */
  async confirmJobDescriptionVersion(jobIdOrBusinessId: string, version?: number): Promise<JobDescriptionVersionDbRecord> {
    return this.transaction(async (client) => {
      const owner = await this.jobVersionOwner(client, jobIdOrBusinessId)
      const jobId = owner.id
      const row = await queryOne<JobDescriptionVersionRow>(client,
        `UPDATE job_description_versions SET confirmed_at = now(), status = 'confirmed'
          WHERE job_id = $1::uuid AND organization_id = $3::uuid AND version = COALESCE($2::int, (SELECT MAX(version) FROM job_description_versions WHERE job_id = $1::uuid AND organization_id = $3::uuid))
          RETURNING ${JD_VERSION_COLUMNS}`,
        [jobId, version ?? null, owner.organization_id])
      return mapJobDescriptionVersion(row)
    })
  }

  async createJobDescriptionVersion(input: JobDescriptionVersionCreateInput): Promise<JobDescriptionVersionDbRecord> {
    return this.transaction(async (client) => {
      const owner = await this.jobVersionOwner(client, input.jobId)
      const jobId = owner.id
      const createdById = await resolveActorId(client, input.createdById)
      const version = input.version ?? await nextVersionFor(client, 'job_description_versions', 'job_id', jobId)
      const row = await queryOne<JobDescriptionVersionRow>(client,
        `INSERT INTO job_description_versions (id, job_id, version, title, content, status, created_by, organization_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7::uuid, $8::uuid)
         RETURNING ${JD_VERSION_COLUMNS}`,
        [uuidOrGenerated(input.id), jobId, version, text(input.title) || `v${version}`, input.content ?? '', input.status ?? 'draft', createdById, owner.organization_id])
      return mapJobDescriptionVersion(row)
    })
  }

  // ===== 面试 =====
  async listInterviews(applicationId?: string): Promise<InterviewDbRecord[]> {
    const values: string[] = []
    const conditions: string[] = []
    if (text(applicationId)) {
      const reference = normalizeReference(text(applicationId), 'APP', 'application')
      if (isUuid(reference)) conditions.push(`i.application_id = $${values.push(reference)}::uuid`)
      else conditions.push(`a.application_no = $${values.push(reference)}`)
    }
    const where = this.interviewWhere(values, conditions)
    const result = await this.pool.query<InterviewRow>(`${INTERVIEW_SELECT} ${where} ORDER BY i.round, i.created_at`, values)
    return result.rows.map(mapInterview)
  }

  async listInterviewResults(ids: string[]): Promise<Map<string, InterviewResult>> {
    if (!ids.length) return new Map()
    const values: unknown[] = [ids]
    const where = this.interviewWhere(values, ['i.id = ANY($1::uuid[])'])
    const result = await this.pool.query(
      `SELECT i.id, conclusion.metadata->>'outcome' AS outcome,
              live.status AS session_status, live.summary_status, live.summary_report, live.summary_stale, live.summary_error_code
       FROM interviews i JOIN applications a ON a.id = i.application_id AND a.organization_id = i.organization_id
       LEFT JOIN LATERAL (
         SELECT e.metadata FROM workflow_events e
         WHERE e.subject_type = 'interview' AND e.subject_id = i.id AND e.organization_id = i.organization_id AND e.event_type IN ('conclude','correct_conclusion')
         ORDER BY e.created_at DESC, e.id DESC LIMIT 1
       ) conclusion ON true
       LEFT JOIN LATERAL (
         SELECT s.status, s.summary_status, s.summary_report, s.summary_stale, s.summary_error_code FROM interview_live_sessions s
         WHERE s.interview_id = i.id ORDER BY s.started_at DESC, s.id DESC LIMIT 1
       ) live ON true ` + where, values)
    return new Map(result.rows.map(row => [String(row.id), {
      outcome: interviewOutcome(row.outcome),
      aiScore: row.session_status === 'completed' && !row.summary_stale ? summaryScore(row.summary_status, row.summary_report) : null,
      aiScoreStatus: row.summary_status === 'pending' ? (row.summary_error_code === 'SUMMARY_RETRY_WAIT' ? 'retry_wait' : 'queued') : row.summary_stale && !['pending','generating','failed'].includes(String(row.summary_status)) ? 'stale' : row.summary_status === 'ready' && summaryScore(row.summary_status, row.summary_report) === null ? 'insufficient' : typeof row.summary_status === 'string' ? row.summary_status : 'none',
    }]))
  }

  async getInterview(idOrBusinessId: string): Promise<InterviewDbRecord> {
    const reference = normalizeReference(required(idOrBusinessId, 'interview id'), 'INT', 'int')
    const values: unknown[] = [reference]
    const where = this.interviewWhere(values, [whereReference('i.id', 'i.interview_no', reference, 1)])
    const result = await this.pool.query<InterviewRow>(`${INTERVIEW_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Interview not found: ${idOrBusinessId}`)
    return mapInterview(row)
  }

  async createInterview(input: InterviewCreateInput): Promise<InterviewDbRecord> {
    return this.transaction(async (client) => {
      const applicationId = await resolveRequiredForeignKey(client, 'applications', 'id', 'application_no', input.applicationId, 'applicationId', this.organizationId)
      await client.query('SELECT id FROM applications WHERE id = $1::uuid FOR UPDATE', [applicationId])
      const participants = await Promise.all((input.participants ?? []).map(async (participant) => ({
        ...participant,
        userId: await resolveActorId(client, participant.userId, { required: true, allowDisplayName: true, organizationId: this.organizationId }) as string,
      })))
      const interviewNo = businessNumber('INT', 'int', input.businessId ?? input.id, this.generateBusinessId)
      const round = input.round ?? await this.nextInterviewRound(client, applicationId)
      if (!Number.isInteger(round) || round < 1 || round > 2) throw new RepositoryValidationError('系统仅支持初试和复试两轮面试')
      const existingRounds = await client.query<{ round: number }>('SELECT round FROM interviews WHERE application_id = $1::uuid FOR UPDATE', [applicationId])
      if (existingRounds.rows.some((item) => Number(item.round) === round)) throw new RepositoryValidationError(`${round === 1 ? '初试' : '复试'}已经存在，不能重复创建`)
      // 阶段跟着轮次走：第 1 轮=初试，第 2 轮及以后=复试（与迁移 0021 的口径一致，面试问题表按阶段归属）。
      const stage = round >= 2 ? 'final' : 'initial'
      const row = await queryOne<InterviewRow>(client,
        `INSERT INTO interviews
          (id, interview_no, application_id, round, stage, type, title, status, scheduled_start_at, scheduled_end_at, timezone, location, meeting_url, participants${this.organizationId ? ', organization_id' : ''})
         VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6, $7, $8, $9::timestamptz, $10::timestamptz, $11, $12, $13, $14::jsonb${this.organizationId ? ', $15::uuid' : ''})
         RETURNING ${INTERVIEW_COLUMNS}`,
        [uuidOrGenerated(input.id), interviewNo, applicationId, round, stage, input.type ?? 'other', required(input.title, 'title'),
         input.status ?? 'scheduled', input.scheduledStartAt ?? null, input.scheduledEndAt ?? null, input.timezone ?? null,
         input.location ?? null, input.meetingUrl ?? null, JSON.stringify(participants), ...(this.organizationId ? [this.organizationId] : [])])
      if (input.createdBy && (input.status ?? 'scheduled') === 'scheduled') {
        const actor = await resolveActorId(client, input.createdBy, { required: true, organizationId: this.organizationId })
        await client.query('INSERT INTO interview_question_preparations (interview_id, requested_by) VALUES ($1::uuid, $2::uuid) ON CONFLICT DO NOTHING', [row.id, actor])
      }
      return mapInterview(row)
    })
  }

  async deleteInterview(idOrBusinessId: string): Promise<void> {
    await this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'interviews', 'interview_no', 'INT', 'int', idOrBusinessId, this.organizationId)
      const values: unknown[] = [id]
      const where = this.interviewWhere(values, ['i.id = $1::uuid'])
      const parent = await queryOne<{ organization_id: string }>(client,
        'SELECT organization_id FROM interviews WHERE id=$1::uuid FOR UPDATE', [id])
      await client.query(`INSERT INTO public.object_cleanup_tasks(organization_id,storage_key,schema_name,storage_kind)
        SELECT $2::uuid,objects.storage_key,current_schema(),'interview' FROM (
          SELECT COALESCE(o.physical_key,r.object_key) AS storage_key FROM interview_audio_recordings r JOIN interview_live_sessions s ON s.id=r.session_id LEFT JOIN public.interview_stored_objects o ON o.organization_id=$2 AND o.session_id=s.id AND o.storage_key=r.object_key WHERE s.interview_id=$1::uuid
          UNION SELECT COALESCE(o.physical_key,o.storage_key) FROM public.interview_stored_objects o JOIN interview_live_sessions s ON s.id=o.session_id WHERE s.interview_id=$1::uuid AND o.organization_id=$2::uuid
        ) objects ON CONFLICT (organization_id,storage_key) DO UPDATE SET status='pending',available_at=now(),lease_token=NULL`, [id, parent.organization_id])
      await client.query('DELETE FROM public.interview_stored_objects o USING interview_live_sessions s WHERE s.id=o.session_id AND s.interview_id=$1::uuid AND o.organization_id=$2::uuid', [id, parent.organization_id])
      await client.query('DELETE FROM public.full_audio_transcription_tasks WHERE interview_id=$1 AND organization_id=$2', [id, parent.organization_id])
      const result = await client.query<{ id: string }>(this.organizationId
        ? `DELETE FROM interviews WHERE id IN (SELECT i.id ${INTERVIEW_FROM} ${where}) RETURNING id`
        : 'DELETE FROM interviews WHERE id = $1::uuid RETURNING id', values)
      if (!result.rows[0]) throw new RepositoryNotFoundError(`Interview not found: ${idOrBusinessId}`)
    })
  }

  async assignInterviewResponsibilities(idOrBusinessId: string, input: unknown, actorId: string): Promise<InterviewDbRecord> {
    return this.transaction(async client => {
      const reference = normalizeReference(required(idOrBusinessId, 'interview id'), 'INT', 'int')
      const values: unknown[] = [reference]
      const where = this.interviewWhere(values, [whereReference('i.id', 'i.interview_no', reference, 1)])
      const current = mapInterview(await queryOne<InterviewRow>(client, `${INTERVIEW_SELECT} ${where} FOR UPDATE OF i`, values))
      if (current.status === 'cancelled') throw new RepositoryValidationError('已取消的面试不能重新分配')
      const participants = await Promise.all(normalizeInterviewParticipants(input, current.stage ?? (current.round >= 2 ? 'final' : 'initial')).map(async person => ({
        ...person, userId: await resolveActorId(client, person.userId, {required: true, organizationId: this.organizationId}) as string,
      })))
      if (!participants.some(person => person.lead)) throw new RepositoryValidationError('请选择面试负责人并分配评分表')
      const row = await queryOne<InterviewRow>(client, `UPDATE interviews SET participants=$2::jsonb,updated_at=now() WHERE id=$1::uuid RETURNING ${INTERVIEW_COLUMNS}`, [current.id,JSON.stringify(participants)])
      await this.appendWorkflowEventWithExecutor(client, { subjectType:'interview',subjectId:current.id,action:'responsibilities_assigned',actorId,metadata:{before:current.participants,after:participants} })
      return mapInterview(row)
    })
  }

  async updateInterviewSchedule(idOrBusinessId: string, input: unknown, actorId: string): Promise<InterviewDbRecord> {
    return this.transaction(async (client) => {
      const reference = normalizeReference(required(idOrBusinessId, 'interview id'), 'INT', 'int')
      const scopeValues: unknown[] = [reference]
      const where = this.interviewWhere(scopeValues, [whereReference('i.id', 'i.interview_no', reference, 1)])
      // Lock the current schedule so validation, changes and audit are committed together.
      const current = mapInterview(await queryOne<InterviewRow>(client, `${INTERVIEW_SELECT} ${where} FOR UPDATE OF i`, scopeValues))
      const patch = prepareInterviewScheduleUpdate(current, input)
      if (patch.participants) {
        patch.participants = await Promise.all(patch.participants.map(async (participant) => ({
          ...participant,
          userId: await resolveActorId(client, participant.userId, { required: true, allowDisplayName: true, organizationId: this.organizationId }) as string,
        })))
      }
      const keys = Object.keys(patch) as Array<keyof typeof patch>
      if (!keys.length) return current
      const columns = { scheduledStartAt: 'scheduled_start_at', scheduledEndAt: 'scheduled_end_at', location: 'location', meetingUrl: 'meeting_url', participants: 'participants' }
      const values: unknown[] = keys.map((key) => key === 'participants' ? JSON.stringify(patch.participants) : patch[key])
      const assignments = keys.map((key, index) => `${columns[key]} = $${index + 1}${key.startsWith('scheduled') ? '::timestamptz' : key === 'participants' ? '::jsonb' : ''}`)
      values.push(current.id)
      const updateWhere = this.interviewWhere(values, [`i.id = $${values.length}::uuid`])
      const updated = mapInterview(await queryOne<InterviewRow>(client,
        `UPDATE interviews SET ${assignments.join(', ')}, updated_at = now() WHERE id IN (SELECT i.id ${INTERVIEW_FROM} ${updateWhere}) RETURNING ${INTERVIEW_COLUMNS}`, values))
      await this.appendWorkflowEventWithExecutor(client, { subjectType: 'interview', subjectId: current.id, action: 'update', actorId,
        reason: '修改面试安排', metadata: { before: Object.fromEntries(keys.map((key) => [key, current[key]])), after: patch } })
      const actor = await resolveActorId(client, actorId, { required: true, organizationId: this.organizationId })
      await client.query(`INSERT INTO interview_question_preparations (interview_id, requested_by)
        SELECT $1::uuid, $2::uuid WHERE NOT EXISTS (SELECT 1 FROM interview_resume_question_sets WHERE interview_id = $1::uuid AND jsonb_array_length(questions) > 0)
        ON CONFLICT DO NOTHING`, [current.id, actor])
      return updated
    })
  }

  async concludeInterview(idOrBusinessId: string, outcome: 'continue' | 'offer' | 'reject' | 'cancelled', actorId: string, directCompletion = false): Promise<InterviewDbRecord> {
    if (!['continue', 'offer', 'reject', 'cancelled'].includes(outcome)) throw new RepositoryValidationError('无效的面试结论')
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'interviews', 'interview_no', 'INT', 'int', idOrBusinessId, this.organizationId)
      const initial = await this.getInterviewWithExecutor(client, id)
      // Match stage advancement's lock order so concurrent confirmations share one next round.
      const application = await queryOne<{ status: string; organization_id: string }>(client,
        'SELECT status, organization_id FROM applications WHERE id = $1::uuid FOR UPDATE', [initial.applicationId])
      await client.query('SELECT id FROM interviews WHERE id = $1::uuid FOR UPDATE', [initial.id])
      const interview = await this.getInterviewWithExecutor(client, initial.id)
      validateInterviewOutcome(interview, outcome)
      const previous = (await client.query<{ metadata: { outcome?: string } }>(
        "SELECT metadata FROM workflow_events WHERE subject_type = 'interview' AND subject_id = $1::uuid AND event_type = 'conclude' ORDER BY created_at DESC LIMIT 1", [interview.id])).rows[0]
      if (interview.status === 'cancelled') {
        if (previous?.metadata.outcome === 'cancelled' && outcome === 'cancelled') return interview
        throw new RecruitingWorkflowError('INTERVIEW_CANCELLED', '已取消的面试不能确认其他结论', 409)
      }
      if (previous && previous.metadata.outcome !== outcome) throw new RecruitingWorkflowError('INTERVIEW_ALREADY_CONCLUDED', '该面试已确认其他结论，请在当前面试阶段继续处理', 409)
      const advance = (interview.stage === 'initial' || (!interview.stage && interview.round === 1)) && outcome === 'continue'
      const completingFinalOffer = application.status === 'offer_approval' && outcome === 'offer' && (interview.stage === 'final' || interview.round >= 2)
      if (!previous && !['interviewing', 'human_review'].includes(application.status) && !completingFinalOffer) throw new RecruitingWorkflowError('APPLICATION_NOT_INTERVIEWABLE', '当前申请状态不能确认面试结论', 409)
      const actor = await resolveActorId(client, actorId, { required: true, organizationId: application.organization_id }) as string
      if (previous) {
        if (advance) await recordStageDecisionWithExecutor(client, interview.applicationId, 'initial', 'advanced', actor)
        return interview
      }
      const feedback = (await client.query<{ interviewer_id: string; status: string }>(
        'SELECT interviewer_id, status FROM interview_feedback WHERE interview_id = $1::uuid FOR UPDATE', [interview.id])).rows
      const missingRequired = interview.participants.some(person => person.required && (person.role ?? 'interviewer') === 'interviewer'
        && !feedback.some(item => item.interviewer_id === person.userId && item.status === 'locked'))
      if (!directCompletion && outcome !== 'cancelled' && (!feedback.length || feedback.some(item => item.status !== 'locked') || missingRequired)) throw new RecruitingWorkflowError('INTERVIEW_FEEDBACK_INCOMPLETE', '所有面试官反馈锁定后才能完成面试')
      if (advance) await recordStageDecisionWithExecutor(client, interview.applicationId, 'initial', 'advanced', actor)
      else if (directCompletion && outcome !== 'cancelled') await recordStageDecisionWithExecutor(client, interview.applicationId, interview.round >= 2 ? 'final' : 'initial', outcome === 'offer' ? 'hired' : 'rejected', actor)
      const nextInterviewStatus = outcome === 'cancelled' ? 'cancelled' : 'completed'
      if (outcome !== 'cancelled') await assertInterviewSessionsEnded(client, interview.id)
      await client.query('UPDATE interviews SET status = $2, updated_at = now() WHERE id = $1::uuid', [interview.id, nextInterviewStatus])
      // 面试一旦有了结论，仍处于 active/paused 的实时会话必须在同一事务内关闭。
      // 否则已完成（或已取消）的面试会残留"可续写"的会话：转写与摘要因会话未结束而
      // 永不生成，旧页面还能继续往已完成面试里追加发言。completed 会触发后处理队列，
      // 已取消的面试则标记为 failed，避免为取消的面试白白消耗 AI 摘要额度。
      await client.query(
        "UPDATE interview_live_sessions SET status = CASE WHEN $2 = 'completed' THEN 'completed' ELSE 'failed' END, ended_at = COALESCE(ended_at, now()), updated_at = now() WHERE interview_id = $1::uuid AND status IN ('active','paused')",
        [interview.id, nextInterviewStatus])
      const nextStatus = outcome === 'offer' ? 'offer_approval' : outcome === 'reject' ? 'rejected' : 'interviewing'
      await client.query('UPDATE applications SET status = $2, rejected_reason = CASE WHEN $2 = \'rejected\' THEN \'面试未通过\' ELSE rejected_reason END, updated_at = now() WHERE id = $1::uuid', [interview.applicationId, nextStatus])
      await this.appendWorkflowEventWithExecutor(client, { subjectType: 'interview', subjectId: interview.id, action: 'conclude', fromStatus: interview.status, toStatus: nextInterviewStatus, actorId: actor, metadata: { outcome, ...(directCompletion ? { completionMode: 'direct' } : {}) } })
      return this.getInterviewWithExecutor(client, interview.id)
    })
  }

  async correctInterviewConclusion(idOrBusinessId: string, outcome: 'continue' | 'offer' | 'reject' | 'cancelled', reason: string, actorId: string): Promise<InterviewDbRecord> {
    const correctionReason = required(reason, '更正原因').trim()
    if (!correctionReason) throw new RepositoryValidationError('更正原因不能为空')
    if (correctionReason.length > 1000) throw new RepositoryValidationError('更正原因不能超过 1000 个字符')
    if (!['continue', 'offer', 'reject', 'cancelled'].includes(outcome)) throw new RepositoryValidationError('无效的面试结论')
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'interviews', 'interview_no', 'INT', 'int', idOrBusinessId, this.organizationId)
      const initial = await this.getInterviewWithExecutor(client, id)
      const application = await queryOne<{ status: string; organization_id: string }>(client,
        'SELECT status, organization_id FROM applications WHERE id = $1::uuid FOR UPDATE', [initial.applicationId])
      await client.query('SELECT id FROM interviews WHERE id = $1::uuid FOR UPDATE', [initial.id])
      const interview = await this.getInterviewWithExecutor(client, initial.id)
      validateInterviewOutcome(interview, outcome)
      const previous = (await client.query<{ metadata: { outcome?: string } }>(
        "SELECT metadata FROM workflow_events WHERE subject_type = 'interview' AND subject_id = $1::uuid AND organization_id = $2::uuid AND event_type IN ('conclude','correct_conclusion') ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE",
        [interview.id, application.organization_id])).rows[0]
      const previousOutcome = previous?.metadata.outcome
      if (!previousOutcome || !['continue', 'offer', 'reject', 'cancelled'].includes(previousOutcome)) {
        throw new RecruitingWorkflowError('INTERVIEW_NOT_CONCLUDED', '该面试尚无可更正的结论', 409)
      }
      if (previousOutcome === outcome) throw new RecruitingWorkflowError('INTERVIEW_CONCLUSION_UNCHANGED', '新结论与当前结论相同', 400)

      const stage = interview.stage === 'final' || interview.round >= 2 ? 'final' : 'initial'
      const downstream = await client.query<{ id: string }>(
        `SELECT i.id FROM interviews i WHERE i.application_id = $1::uuid AND i.organization_id = $2::uuid AND i.round > $3
          AND (i.status = 'completed' OR EXISTS (SELECT 1 FROM interview_feedback f WHERE f.interview_id = i.id)
            OR EXISTS (SELECT 1 FROM interview_live_sessions s WHERE s.interview_id = i.id AND s.status IN ('active','completed')))
          LIMIT 1 FOR UPDATE`,
        [interview.applicationId, application.organization_id, interview.round])
      const offerOrOnboarding = await client.query<{ id: string }>(
        `SELECT id FROM offers WHERE application_id = $1::uuid AND organization_id = $2::uuid
         UNION ALL SELECT id FROM onboarding_records WHERE application_id = $1::uuid AND organization_id = $2::uuid LIMIT 1`,
        [interview.applicationId, application.organization_id])
      if (downstream.rows.length || offerOrOnboarding.rows.length) {
        throw new RecruitingWorkflowError('INTERVIEW_CONCLUSION_HAS_DOWNSTREAM', '后续面试、Offer 或入职流程已建立，不能直接更正；请先处理后续流程记录', 409)
      }

      const actor = await resolveActorId(client, actorId, { required: true, organizationId: application.organization_id }) as string
      const decision = outcome === 'continue' ? 'advanced' : outcome === 'offer' ? 'hired' : outcome === 'reject' ? 'rejected' : null
      if (stage === 'initial' && previousOutcome === 'continue' && outcome !== 'continue') {
        await client.query(
          `UPDATE interviews i SET status = 'cancelled', updated_at = now() WHERE i.application_id = $1::uuid AND i.organization_id = $2::uuid AND i.round > $3 AND i.status = 'scheduled'
            AND EXISTS (SELECT 1 FROM workflow_events e WHERE e.subject_type = 'application' AND e.subject_id = i.application_id
              AND e.event_type = 'advance_to_final_interview' AND e.metadata->>'interviewId' = i.id::text AND e.organization_id = i.organization_id)`,
          [interview.applicationId, application.organization_id, interview.round])
      }
      if (stage === 'initial' && previousOutcome !== 'continue' && outcome === 'continue') {
        await client.query(
          `UPDATE interviews i SET status = 'scheduled', updated_at = now() WHERE i.application_id = $1::uuid AND i.organization_id = $2::uuid AND i.stage = 'final' AND i.status = 'cancelled'
            AND EXISTS (SELECT 1 FROM workflow_events e WHERE e.subject_type = 'application' AND e.subject_id = i.application_id
              AND e.event_type = 'advance_to_final_interview' AND e.metadata->>'interviewId' = i.id::text AND e.organization_id = i.organization_id)`,
          [interview.applicationId, application.organization_id])
      }
      if (decision) await recordStageDecisionWithExecutor(client, interview.applicationId, stage, decision, actor, true)
      else await client.query(
        'UPDATE interview_stage_reviews SET decision = NULL, decided_by = NULL, decided_at = NULL, updated_at = now() WHERE application_id = $1::uuid AND stage = $2',
        [interview.applicationId, stage])

      const nextInterviewStatus = outcome === 'cancelled' ? 'cancelled' : 'completed'
      await client.query('UPDATE interviews SET status = $2, updated_at = now() WHERE id = $1::uuid', [interview.id, nextInterviewStatus])
      const nextApplicationStatus = outcome === 'offer' ? 'offer_approval' : outcome === 'reject' ? 'rejected' : 'interviewing'
      await client.query(
        `UPDATE applications SET status = $2, rejected_reason = CASE WHEN $2 = 'rejected' THEN '面试未通过' ELSE NULL END, updated_at = now() WHERE id = $1::uuid`,
        [interview.applicationId, nextApplicationStatus])
      await this.appendWorkflowEventWithExecutor(client, {
        subjectType: 'interview', subjectId: interview.id, action: 'correct_conclusion',
        fromStatus: previousOutcome, toStatus: outcome, actorId: actor, reason: correctionReason,
        metadata: { previousOutcome, outcome, applicationStatusBefore: application.status, applicationStatusAfter: nextApplicationStatus },
      })
      return this.getInterviewWithExecutor(client, interview.id)
    })
  }

  async updateInterview(idOrBusinessId: string, input: InterviewUpdateInput): Promise<InterviewDbRecord> {
    return this.transaction(async (client) => {
      const id = await resolveEntityId(client, 'interviews', 'interview_no', 'INT', 'int', idOrBusinessId, this.organizationId)
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.round !== undefined) {
        add('round', input.round)
        add('stage', input.round >= 2 ? 'final' : 'initial')
      }
      if (input.type !== undefined) add('type', input.type)
      if (input.title !== undefined) add('title', required(input.title, 'title'))
      if (input.status !== undefined) add('status', input.status)
      if (input.scheduledStartAt !== undefined) add('scheduled_start_at', input.scheduledStartAt, '::timestamptz')
      if (input.scheduledEndAt !== undefined) add('scheduled_end_at', input.scheduledEndAt, '::timestamptz')
      if (input.timezone !== undefined) add('timezone', input.timezone)
      if (input.location !== undefined) add('location', input.location)
      if (input.meetingUrl !== undefined) add('meeting_url', input.meetingUrl)
      if (input.participants !== undefined) {
        const participants = await Promise.all(input.participants.map(async (participant) => ({
          ...participant,
          userId: await resolveActorId(client, participant.userId, { required: true, allowDisplayName: true, organizationId: this.organizationId }) as string,
        })))
        add('participants', JSON.stringify(participants), '::jsonb')
      }
      if (!assignments.length) return this.getInterviewWithExecutor(client, id)
      assignments.push('updated_at = now()')
      values.push(id)
      const where = this.interviewWhere(values, [`i.id = $${values.length}::uuid`])
      const row = await queryOne<InterviewRow>(client, `UPDATE interviews SET ${assignments.join(', ')} WHERE id IN (SELECT i.id ${INTERVIEW_FROM} ${where}) RETURNING ${INTERVIEW_COLUMNS}`, values)
      return mapInterview(row)
    })
  }

  async listInterviewFeedback(interviewId?: string, interviewerId?: string): Promise<InterviewFeedbackDbRecord[]> {
    const values: string[] = []
    const conditions: string[] = []
    if (text(interviewId)) conditions.push(`f.interview_id = $${values.push(await resolveReferenceLine(this.pool, 'interviews', 'interview_no', 'INT', 'int', text(interviewId), this.organizationId))}::uuid`)
    if (text(interviewerId)) conditions.push(`f.interviewer_id = $${values.push(await this.resolveUserId(this.pool, text(interviewerId), true) as string)}::uuid`)
    const where = this.feedbackWhere(values, conditions)
    const result = await this.pool.query<InterviewFeedbackRow>(`${FEEDBACK_SELECT} ${where} ORDER BY f.submitted_at DESC NULLS LAST, f.id`, values)
    return result.rows.map(mapInterviewFeedback)
  }

  async getInterviewFeedbackForInterviewer(interviewId: string, interviewerId: string): Promise<InterviewFeedbackDbRecord | null> {
    const interview = await resolveReferenceLine(this.pool, 'interviews', 'interview_no', 'INT', 'int', required(interviewId, 'interviewId'), this.organizationId)
    const interviewer = await this.resolveUserId(this.pool, required(interviewerId, 'interviewerId'))
    const values: unknown[] = [interview, interviewer]
    const where = this.feedbackWhere(values, ['f.interview_id = $1::uuid', 'f.interviewer_id = $2::uuid'])
    const result = await this.pool.query<InterviewFeedbackRow>(`${FEEDBACK_SELECT} ${where}`, values)
    const row = result.rows[0]
    return row ? mapInterviewFeedback(row) : null
  }

  async getInterviewFeedback(id: string): Promise<InterviewFeedbackDbRecord> {
    const values: unknown[] = [required(id, 'feedback id')]
    const where = this.feedbackWhere(values, ['f.id = $1::uuid'])
    const result = await this.pool.query<InterviewFeedbackRow>(`${FEEDBACK_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Interview feedback not found: ${id}`)
    return mapInterviewFeedback(row)
  }

  async createInterviewFeedback(input: InterviewFeedbackUpsertInput): Promise<InterviewFeedbackDbRecord> {
    return this.transaction(async (client) => {
      const interviewId = await resolveReferenceLine(client, 'interviews', 'interview_no', 'INT', 'int', input.interviewId, this.organizationId)
      if (this.organizationId) await this.getInterviewWithExecutor(client, interviewId)
      const interviewerId = await this.resolveUserId(client, input.interviewerId, true) as string
      const row = await queryOne<InterviewFeedbackRow>(client,
        `INSERT INTO interview_feedback
          (id, interview_id, interviewer_id, status, overall_score, recommendation, ratings, strengths, concerns, notes, submitted_at, locked_at${this.organizationId ? ', organization_id' : ''})
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11::timestamptz, $12::timestamptz${this.organizationId ? ', $13::uuid' : ''})
         RETURNING ${FEEDBACK_RETURNING}`,
        [uuidOrGenerated(input.id), interviewId, interviewerId, input.status ?? 'draft',
         input.overallScore ?? null, input.recommendation ?? null, JSON.stringify(input.ratings ?? {}),
         JSON.stringify(input.strengths ?? []), JSON.stringify(input.concerns ?? []), input.notes ?? null,
         input.submittedAt ?? null, input.lockedAt ?? null, ...(this.organizationId ? [this.organizationId] : [])])
      return mapInterviewFeedback(row)
    })
  }

  async updateInterviewFeedback(id: string, input: InterviewFeedbackUpdateInput): Promise<InterviewFeedbackDbRecord> {
    return this.transaction(async (client) => {
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.status !== undefined) add('status', input.status)
      if (input.overallScore !== undefined) add('overall_score', input.overallScore)
      if (input.recommendation !== undefined) add('recommendation', input.recommendation)
      if (input.ratings !== undefined) add('ratings', JSON.stringify(input.ratings), '::jsonb')
      if (input.strengths !== undefined) add('strengths', JSON.stringify(input.strengths), '::jsonb')
      if (input.concerns !== undefined) add('concerns', JSON.stringify(input.concerns), '::jsonb')
      if (input.notes !== undefined) add('notes', input.notes)
      if (input.submittedAt !== undefined) add('submitted_at', input.submittedAt, '::timestamptz')
      if (input.lockedAt !== undefined) add('locked_at', input.lockedAt, '::timestamptz')
      values.push(required(id, 'feedback id'))
      const where = this.feedbackWhere(values, [`f.id = $${values.length}::uuid`])
      const row = await queryOne<InterviewFeedbackRow>(client, `UPDATE interview_feedback SET ${assignments.join(', ')} WHERE id IN (SELECT f.id ${FEEDBACK_FROM} ${where}) RETURNING ${FEEDBACK_RETURNING}`, values)
      return mapInterviewFeedback(row)
    })
  }

  // ===== Offer =====
  async listOffers(status?: string): Promise<OfferDbRecord[]> {
    const values: string[] = []
    const conditions = text(status) ? [`o.status = $${values.push(text(status))}`] : []
    const where = this.offerWhere(values, conditions)
    const result = await this.pool.query<OfferRow>(`${OFFER_SELECT} ${where} ORDER BY o.updated_at DESC, o.id`, values)
    return result.rows.map(mapOffer)
  }

  async getOffer(id: string): Promise<OfferDbRecord> {
    const reference = required(id, 'offer id')
    if (!isUuid(reference)) throw new RepositoryValidationError('offer lookups require the database uuid (offers table has no business-number column)')
    const values: unknown[] = [reference]
    const where = this.offerWhere(values, ['o.id = $1::uuid'])
    const result = await this.pool.query<OfferRow>(`${OFFER_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Offer not found: ${id}`)
    return mapOffer(row)
  }

  async createOffer(input: OfferCreateInput): Promise<OfferDbRecord> {
    return this.transaction(async (client) => {
      const applicationId = await resolveRequiredForeignKey(client, 'applications', 'id', 'application_no', input.applicationId, 'applicationId', this.organizationId)
      await client.query('SELECT id FROM applications WHERE id = $1::uuid FOR UPDATE', [applicationId])
      const eligible = await client.query(`SELECT a.id FROM applications a WHERE a.id = $1::uuid AND ${OFFER_ELIGIBILITY_SQL}`, [applicationId])
      if (!eligible.rows[0]) throw new RecruitingWorkflowError('OFFER_APPLICATION_INVALID', '只有第二轮复试已确认通过的申请才能创建 Offer', 409)
      const row = await queryOne<OfferRow>(client,
        `INSERT INTO offers (id, application_id, status, approval_status, version${this.organizationId ? ', organization_id' : ''})
         VALUES ($1::uuid, $2::uuid, $3, $4, $5${this.organizationId ? ', $6::uuid' : ''})
         RETURNING ${OFFER_COLUMNS}`,
        [uuidOrGenerated(input.id), applicationId, input.status ?? 'draft', input.approvalStatus ?? 'pending', input.version ?? 1, ...(this.organizationId ? [this.organizationId] : [])])
      return mapOffer(row)
    })
  }

  private async assertOfferEmailIdle(client: RepositoryClient, offerId: string, completing = false): Promise<void> {
    if (!this.organizationId) return
    const result = await client.query<{ status: string }>("SELECT status FROM public.offer_email_deliveries WHERE organization_id=$1 AND offer_id=$2 AND status IN ('sending','accepted','unknown')", [this.organizationId, offerId])
    if (result.rows.some(row => !completing || row.status !== 'accepted')) throw new RecruitingWorkflowError('OFFER_EMAIL_STATUS_UNKNOWN', '邮件正在发送或投递结果待核实，暂不能变更 Offer', 409)
  }

  async updateOffer(id: string, input: OfferUpdateInput): Promise<OfferDbRecord> {
    return this.transaction(async (client) => {
      if (this.organizationId) {
        await this.getOfferWithExecutor(client, required(id, 'offer id'))
        await client.query('SELECT id FROM offers WHERE id=$1::uuid AND organization_id=$2::uuid FOR UPDATE', [id, this.organizationId])
        await this.assertOfferEmailIdle(client, id)
        if (input.currentVersionId) {
          const version = await client.query('SELECT id FROM offer_versions WHERE id=$1::uuid AND offer_id=$2::uuid AND organization_id=$3::uuid', [input.currentVersionId, id, this.organizationId])
          if (!version.rows[0]) throw new RepositoryNotFoundError('Offer version not found in current enterprise')
        }
      }
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.status !== undefined) add('status', input.status)
      if (input.approvalStatus !== undefined) add('approval_status', input.approvalStatus)
      if (input.currentVersionId !== undefined) add('current_version_id', input.currentVersionId, '::uuid')
      if (input.sentAt !== undefined) add('sent_at', input.sentAt, '::timestamptz')
      if (input.respondedAt !== undefined) add('responded_at', input.respondedAt, '::timestamptz')
      if (input.expiresAt !== undefined) add('expires_at', input.expiresAt, '::timestamptz')
      if (input.version !== undefined) add('version', input.version)
      if (!assignments.length) return this.getOfferWithExecutor(client, required(id, 'offer id'))
      assignments.push('updated_at = now()')
      values.push(required(id, 'offer id'))
      const where = this.offerWhere(values, [`o.id = $${values.length}::uuid`])
      const row = await queryOne<OfferRow>(client, `UPDATE offers SET ${assignments.join(', ')} WHERE id IN (SELECT o.id FROM offers o ${where}) RETURNING ${OFFER_COLUMNS}`, values)
      return mapOffer(row)
    })
  }

  async transitionOffer(id: string, input: OfferTransitionInput): Promise<OfferTransitionResult> {
    return this.transaction(client => this.transitionOfferWithExecutor(client, id, input))
  }

  async transitionOfferWithExecutor(client: RepositoryClient, id: string, input: OfferTransitionInput): Promise<OfferTransitionResult> {
    const offerId = required(id, 'offer id')
    if (!isUuid(offerId)) throw new RepositoryValidationError('offer transitions require the database uuid')

    const initial = await this.getOfferWithExecutor(client, offerId)
    const applicationValues: unknown[] = [initial.applicationId]
    const applicationScope = this.organizationId ? ` AND organization_id = $${applicationValues.push(this.organizationId)}::uuid` : ''
    await client.query(`SELECT id FROM applications WHERE id = $1::uuid${applicationScope} FOR UPDATE`, applicationValues)

    const offerValues: unknown[] = [offerId]
    const offerWhere = this.offerWhere(offerValues, [`o.id = $1::uuid`])
    await client.query(`SELECT o.id FROM offers o ${offerWhere} FOR UPDATE`, offerValues)

    const offer = await this.getOfferWithExecutor(client, offerId)
    await this.assertOfferEmailIdle(client, offerId, ['send', 'resend', 'resend_cancelled'].includes(input.action))
    if (offer.status !== input.fromStatus) {
      throw new RecruitingWorkflowError('OFFER_INVALID_TRANSITION', `Offer 状态已变更为 ${offer.status}，请刷新后重试`)
    }
    const application = await this.getApplicationWithExecutor(client, offer.applicationId)
    if (!offer.currentVersionId) throw new RecruitingWorkflowError('OFFER_VERSION_REQUIRED', 'Offer 缺少当前版本，无法变更状态')
    if (input.expectedVersionId && offer.currentVersionId !== input.expectedVersionId) throw new RecruitingWorkflowError('OFFER_VERSION_CONFLICT', 'Offer 已有新版本，请刷新并重新预览')

    const versionValues: unknown[] = [offer.currentVersionId, offer.id]
    const versionScope = this.organizationId ? ` AND organization_id = $${versionValues.push(this.organizationId)}::uuid` : ''
    const version = await client.query(`SELECT id FROM offer_versions WHERE id = $1::uuid AND offer_id = $2::uuid${versionScope}`, versionValues)
    if (!version.rows[0]) throw new RecruitingWorkflowError('OFFER_VERSION_NOT_FOUND', 'Offer 当前版本不属于该 Offer，无法变更状态')

    const sentAtSql = input.action === 'send' || input.action === 'resend' || input.action === 'resend_cancelled' ? 'sent_at = COALESCE(sent_at, now()),' : ''
    const respondedAtSql = input.action === 'accept' || input.action === 'decline' ? 'responded_at = now(),' : ''
    const expiresAtSql = input.expiresAt !== undefined ? 'expires_at = $3::timestamptz,' : input.action === 'expire' ? 'expires_at = COALESCE(expires_at, now()),' : ''
    const updatedOffer = await queryOne<OfferRow>(client,
      `UPDATE offers
       SET status = $1, ${sentAtSql}${respondedAtSql}${expiresAtSql} version = version + 1, updated_at = now()
       WHERE id = $2::uuid
       RETURNING ${OFFER_COLUMNS}`,
      input.expiresAt !== undefined ? [input.toStatus, offer.id, input.expiresAt] : [input.toStatus, offer.id])

    const preserveApplication = input.fromStatus === 'accepted'
    const updatedApplication = preserveApplication ? undefined : await queryOne<ApplicationRow>(client,
      `UPDATE applications SET status = $1, updated_at = now() WHERE id = $2::uuid RETURNING ${APPLICATION_COLUMNS}`,
      [input.applicationStatus, offer.applicationId])

    await this.appendWorkflowEventWithExecutor(client, {
      subjectType: 'offer', subjectId: offer.id, action: input.action,
      fromStatus: input.fromStatus, toStatus: input.toStatus, actorId: input.actorId,
      ...(input.reason ? { reason: input.reason } : {}),
      metadata: { ...input.metadata, applicationId: offer.applicationId, fromApplicationStatus: application.status, versionId: offer.currentVersionId },
    })
    if (!preserveApplication) await this.appendWorkflowEventWithExecutor(client, {
      subjectType: 'application', subjectId: offer.applicationId, action: 'status_changed',
      fromStatus: application.status, toStatus: input.applicationStatus, actorId: input.actorId,
      metadata: { offerId: offer.id, offerAction: input.action },
    })

    if (this.organizationId && ['send', 'resend', 'resend_cancelled'].includes(input.action)) {
      await client.query("UPDATE public.offer_email_deliveries SET status='completed',updated_at=now() WHERE organization_id=$1 AND offer_id=$2 AND version_id=$3 AND workflow_version=$4 AND status='accepted'", [this.organizationId, offer.id, offer.currentVersionId, offer.version])
    }
    return { offer: mapOffer(updatedOffer), application: updatedApplication ? mapApplication(updatedApplication) : application }
  }

  async listOfferVersions(offerId?: string): Promise<OfferVersionDbRecord[]> {
    const values: string[] = []
    const conditions = text(offerId) ? [`v.offer_id = $${values.push(required(offerId, 'offerId'))}::uuid`] : []
    if (this.organizationId) conditions.push(`EXISTS (SELECT 1 FROM offers o WHERE o.id=v.offer_id AND o.organization_id=v.organization_id AND EXISTS (SELECT 1 FROM applications a JOIN jobs j ON j.id=a.job_id WHERE a.id=o.application_id AND a.organization_id=o.organization_id AND j.organization_id=o.organization_id))`)
    const where = this.scopedWhere('v', values, conditions)
    const result = await this.pool.query<OfferVersionRow>(`SELECT ${OFFER_VERSION_COLUMNS} FROM offer_versions v ${where} ORDER BY v.version DESC`, values)
    return result.rows.map(mapOfferVersion)
  }

  async createOfferVersion(input: OfferVersionCreateInput): Promise<OfferVersionDbRecord> {
    return this.transaction(client => this.createOfferVersionWithExecutor(client, input))
  }

  private async createOfferVersionWithExecutor(client: RepositoryClient, input: OfferVersionCreateInput): Promise<OfferVersionDbRecord> {
    const offerId = required(input.offerId, 'offerId')
    if (this.organizationId) {
      await this.getOfferWithExecutor(client, offerId)
      await client.query('SELECT id FROM offers WHERE id=$1::uuid AND organization_id=$2::uuid FOR UPDATE', [offerId, this.organizationId])
      await this.assertOfferEmailIdle(client, offerId)
    } else await client.query('SELECT id FROM offers WHERE id=$1::uuid FOR UPDATE', [offerId])
    const departmentId = await resolveForeignKey(client, 'departments', 'id', 'code', input.departmentId, this.organizationId)
    const version = await nextVersionFor(client, 'offer_versions', 'offer_id', offerId)
    if (input.version !== undefined && input.version !== version) throw new RecruitingWorkflowError('OFFER_VERSION_CONFLICT', 'Offer 版本由系统递增，请刷新后重新编辑')
    const row = await queryOne<OfferVersionRow>(client,
      `INSERT INTO offer_versions (id, offer_id, version, position_title, department_id, employment_type, start_date, reporting_location, invoice_title, tax_number, compensation, benefits, materials, content, template_fields${this.organizationId ? ', organization_id' : ''})
       VALUES ($1::uuid, $2::uuid, $3, $4, $5::uuid, $6, $7::date, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb, $14, $15::jsonb${this.organizationId ? ', $16::uuid' : ''})
       RETURNING ${OFFER_VERSION_RETURNING}`,
      [uuidOrGenerated(input.id), offerId, version, required(input.positionTitle, 'positionTitle'), departmentId,
       required(input.employmentType, 'employmentType'), input.startDate ?? null, input.reportingLocation ?? null, input.invoiceTitle ?? null, input.taxNumber ?? null, JSON.stringify(input.compensation ?? {}),
       JSON.stringify(input.benefits ?? []), JSON.stringify(input.materials ?? []), input.content ?? '', JSON.stringify(input.templateFields ?? {}), ...(this.organizationId ? [this.organizationId] : [])])
    return mapOfferVersion(row)
  }

  async reviseOffer(input: OfferVersionCreateInput, expectedVersionId: string | null, expectedWorkflowVersion: number, actorId: string): Promise<OfferDbRecord> {
    return this.transaction(async client => {
      const initial = await this.getOfferWithExecutor(client, input.offerId)
      // Keep the same lock order as status transitions.
      await client.query('SELECT id FROM applications WHERE id=$1::uuid FOR UPDATE', [initial.applicationId])
      const values: unknown[] = [initial.id]
      const where = this.offerWhere(values, ['o.id=$1::uuid'])
      await client.query('SELECT o.id FROM offers o ' + where + ' FOR UPDATE', values)
      const current = await this.getOfferWithExecutor(client, initial.id)
      await this.assertOfferEmailIdle(client, current.id)
      if (current.currentVersionId !== expectedVersionId || current.version !== expectedWorkflowVersion) throw new RecruitingWorkflowError('OFFER_VERSION_CONFLICT', 'Offer 已有变更，请刷新后重新编辑')
      if (!['draft', 'sent', 'cancelled', 'accepted'].includes(current.status)) throw new RecruitingWorkflowError('OFFER_IMMUTABLE', '当前状态的 Offer 不允许修改')
      const version = await this.createOfferVersionWithExecutor(client, input)
      const updated = await queryOne<OfferRow>(client, 'UPDATE offers SET current_version_id=$1::uuid, version=version+1, updated_at=now() WHERE id=$2::uuid RETURNING ' + OFFER_COLUMNS, [version.id, current.id])
      await this.appendWorkflowEventWithExecutor(client, { subjectType: 'offer', subjectId: current.id, action: 'revise', fromStatus: current.status, toStatus: current.status, actorId, metadata: { previousVersionId: expectedVersionId, versionId: version.id } })
      return mapOffer(updated)
    })
  }

  // ===== Offer Markdown 模板 =====
  async listOfferTemplates(): Promise<OfferTemplateDbRecord[]> {
    const values: unknown[] = []
    const where = this.offerTemplateWhere(values)
    const result = await this.pool.query<OfferTemplateRow>(`${OFFER_TEMPLATE_SELECT} ${where} ORDER BY t.is_default DESC, t.is_active DESC, t.updated_at DESC, t.id`, values)
    return result.rows.map(mapOfferTemplate)
  }

  async createOfferTemplate(input: OfferTemplateCreateInput): Promise<OfferTemplateDbRecord> {
    if (!this.organizationId) throw new RepositoryValidationError('Offer templates require an organization')
    return this.transaction(async (client) => {
      const isDefault = input.isDefault === true
      const isActive = input.isActive !== false
      if (isDefault && !isActive) throw new RepositoryValidationError('A default offer template must be active')
      if (isDefault) await client.query('UPDATE offer_templates SET is_default = false WHERE organization_id = $1::uuid AND is_default = true', [this.organizationId])
      const row = await queryOne<OfferTemplateRow>(client,
        `INSERT INTO offer_templates (id, organization_id, name, filename, content, is_active, is_default, created_by)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::uuid)
         RETURNING ${OFFER_TEMPLATE_COLUMNS}`,
        [uuidOrGenerated(input.id), this.organizationId, required(input.name, 'name'), required(input.filename, 'filename'), input.content ?? '', isActive, isDefault, input.createdById ?? null])
      return mapOfferTemplate(row)
    })
  }

  async updateOfferTemplate(id: string, input: OfferTemplateUpdateInput): Promise<OfferTemplateDbRecord> {
    if (!this.organizationId) throw new RepositoryValidationError('Offer templates require an organization')
    return this.transaction(async (client) => {
      const templateId = required(id, 'offer template id')
      const current = await this.getOfferTemplateWithExecutor(client, templateId)
      const nextActive = input.isActive ?? current.isActive
      const nextDefault = input.isDefault ?? current.isDefault
      if (input.isDefault === true && !nextActive) throw new RepositoryValidationError('A default offer template must be active')
      if (input.isDefault === true) await client.query('UPDATE offer_templates SET is_default = false WHERE organization_id = $1::uuid AND id <> $2::uuid AND is_default = true', [this.organizationId, templateId])
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown) => { assignments.push(`${column} = $${values.push(value)}`) }
      if (input.name !== undefined) add('name', required(input.name, 'name'))
      if (input.filename !== undefined) add('filename', required(input.filename, 'filename'))
      if (input.content !== undefined) add('content', input.content)
      if (input.isActive !== undefined) add('is_active', input.isActive)
      if (input.isDefault !== undefined || (current.isDefault && input.isActive === false)) add('is_default', nextActive ? nextDefault : false)
      if (!assignments.length) return current
      values.push(templateId)
      const where = this.offerTemplateWhere(values, [`t.id = $${values.length}::uuid`])
      const row = await queryOne<OfferTemplateRow>(client, `UPDATE offer_templates SET ${assignments.join(', ')} WHERE id IN (SELECT t.id FROM offer_templates t ${where}) RETURNING ${OFFER_TEMPLATE_COLUMNS}`, values)
      return mapOfferTemplate(row)
    })
  }

  async deleteOfferTemplate(id: string): Promise<void> {
    if (!this.organizationId) throw new RepositoryValidationError('Offer templates require an organization')
    const values: unknown[] = [required(id, 'offer template id')]
    const where = this.offerTemplateWhere(values, ['t.id = $1::uuid'])
    const result = await this.pool.query(`DELETE FROM offer_templates WHERE id IN (SELECT t.id FROM offer_templates t ${where})`, values)
    if ((result as { rowCount?: number }).rowCount === 0) throw new RepositoryNotFoundError(`Offer template not found: ${id}`)
  }

  // ===== 入职归档 =====
  async listOnboarding(applicationId?: string): Promise<OnboardingDbRecord[]> {
    const values: string[] = []
    const conditions: string[] = []
    if (text(applicationId)) {
      const reference = normalizeReference(text(applicationId), 'APP', 'application')
      if (isUuid(reference)) conditions.push(`r.application_id = $${values.push(reference)}::uuid`)
      else conditions.push(`a.application_no = $${values.push(reference)}`)
    }
    const where = this.onboardingWhere(values, conditions)
    const result = await this.pool.query<OnboardingRow>(`${ONBOARDING_SELECT} ${where} ORDER BY r.created_at`, values)
    return result.rows.map(mapOnboarding)
  }

  async getOnboarding(id: string): Promise<OnboardingDbRecord> {
    const reference = required(id, 'onboarding id')
    if (!isUuid(reference)) throw new RepositoryValidationError('onboarding lookups require the database uuid')
    const values: unknown[] = [reference]
    const where = this.onboardingWhere(values, ['r.id = $1::uuid'])
    const result = await this.pool.query<OnboardingRow>(`${ONBOARDING_SELECT} ${where}`, values)
    const row = result.rows[0]
    if (!row) throw new RepositoryNotFoundError(`Onboarding record not found: ${id}`)
    return mapOnboarding(row)
  }

  async getOnboardingByOfferId(offerId: string): Promise<OnboardingDbRecord | undefined> {
    const reference = required(offerId, 'offer id')
    if (!isUuid(reference)) throw new RepositoryValidationError('onboarding offer lookups require the database uuid')
    const values: unknown[] = [reference]
    const where = this.onboardingWhere(values, ['r.offer_id = $1::uuid'])
    const result = await this.pool.query<OnboardingRow>(`${ONBOARDING_SELECT} ${where} LIMIT 1`, values)
    return result.rows[0] ? mapOnboarding(result.rows[0]) : undefined
  }

  async createOnboarding(input: OnboardingCreateInput): Promise<OnboardingDbRecord> {
    return this.transaction(async (client) => {
      const applicationId = await resolveRequiredForeignKey(client, 'applications', 'id', 'application_no', input.applicationId, 'applicationId', this.organizationId)
      const offerId = await resolveRequiredForeignKey(client, 'offers', 'id', 'id', input.offerId, 'offerId', this.organizationId)
      if (this.organizationId) {
        const offer = await this.getOfferWithExecutor(client, offerId)
        if (offer.applicationId !== applicationId) throw new RepositoryValidationError('Offer and onboarding application must match')
      }
      const row = await queryOne<OnboardingRow>(client,
        `INSERT INTO onboarding_records (
           id, application_id, offer_id, planned_start_date, planned_start_time,
           reporting_mode, reporting_location, reporting_contact_name, reporting_contact_phone,
           hr_owner_name, hiring_manager_name, work_city, office_location, risk_notes, status, notes
           ${this.organizationId ? ', organization_id' : ''}
         ) VALUES (
           $1::uuid, $2::uuid, $3::uuid, $4::date, $5::time,
           $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16
           ${this.organizationId ? ', $17::uuid' : ''}
         )
         ON CONFLICT (offer_id) DO UPDATE SET offer_id = EXCLUDED.offer_id
         ${this.organizationId ? 'WHERE onboarding_records.organization_id = EXCLUDED.organization_id AND onboarding_records.application_id = EXCLUDED.application_id' : ''}
         RETURNING ${ONBOARDING_COLUMNS}`,
        [uuidOrGenerated(input.id), applicationId, offerId, input.plannedStartDate ?? null, input.plannedStartTime ?? null,
          input.reportingMode ?? null, input.reportingLocation ?? null, input.reportingContactName ?? null, input.reportingContactPhone ?? null,
          input.hrOwnerName ?? null, input.hiringManagerName ?? null, input.workCity ?? null, input.officeLocation ?? null,
          input.riskNotes ?? null, input.status ?? 'pending', input.notes ?? null,
          ...(this.organizationId ? [this.organizationId] : [])])
      return mapOnboarding(row)
    })
  }

  async updateOnboarding(id: string, input: OnboardingUpdateInput): Promise<OnboardingDbRecord> {
    return this.transaction(async (client) => {
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.plannedStartDate !== undefined) add('planned_start_date', input.plannedStartDate, '::date')
      if (input.plannedStartTime !== undefined) add('planned_start_time', input.plannedStartTime, '::time')
      if (input.reportingMode !== undefined) add('reporting_mode', input.reportingMode)
      if (input.reportingLocation !== undefined) add('reporting_location', input.reportingLocation)
      if (input.reportingContactName !== undefined) add('reporting_contact_name', input.reportingContactName)
      if (input.reportingContactPhone !== undefined) add('reporting_contact_phone', input.reportingContactPhone)
      if (input.hrOwnerName !== undefined) add('hr_owner_name', input.hrOwnerName)
      if (input.hiringManagerName !== undefined) add('hiring_manager_name', input.hiringManagerName)
      if (input.workCity !== undefined) add('work_city', input.workCity)
      if (input.officeLocation !== undefined) add('office_location', input.officeLocation)
      if (input.riskNotes !== undefined) add('risk_notes', input.riskNotes)
      if (input.cancellationReasonCode !== undefined) add('cancellation_reason_code', input.cancellationReasonCode)
      if (input.cancellationNotes !== undefined) add('cancellation_notes', input.cancellationNotes)
      if (input.cancelledAt !== undefined) add('cancelled_at', input.cancelledAt, '::timestamptz')
      if (input.noShowReasonCode !== undefined) add('no_show_reason_code', input.noShowReasonCode)
      if (input.noShowNotes !== undefined) add('no_show_notes', input.noShowNotes)
      if (input.noShowAt !== undefined) add('no_show_at', input.noShowAt, '::timestamptz')
      if (input.actualArrivalAt !== undefined) add('actual_arrival_at', input.actualArrivalAt, '::timestamptz')
      if (input.status !== undefined) add('status', input.status)
      if (input.notes !== undefined) add('notes', input.notes)
      if (input.archivedAt !== undefined) add('archived_at', input.archivedAt, '::timestamptz')
      if (!assignments.length) return this.getOnboardingWithExecutor(client, required(id, 'onboarding id'))
      assignments.push('updated_at = now()')
      values.push(required(id, 'onboarding id'))
      const where = this.onboardingWhere(values, [`r.id = $${values.length}::uuid`])
      const row = await queryOne<OnboardingRow>(client, `UPDATE onboarding_records SET ${assignments.join(', ')} WHERE id IN (SELECT r.id FROM onboarding_records r LEFT JOIN applications a ON a.id=r.application_id ${where}) RETURNING ${ONBOARDING_COLUMNS}`, values)
      return mapOnboarding(row)
    })
  }

  async listOnboardingTasks(onboardingId?: string): Promise<OnboardingTaskDbRecord[]> {
    const values: unknown[] = []
    const conditions: string[] = []
    if (onboardingId !== undefined) conditions.push(`t.onboarding_id = $${values.push(required(onboardingId, 'onboarding id'))}::uuid`)
    const where = this.onboardingTaskWhere(values, conditions)
    const result = await this.pool.query<OnboardingTaskRow>(`${ONBOARDING_TASK_SELECT} ${where} ORDER BY t.category, t.created_at`, values)
    return result.rows.map(mapOnboardingTask)
  }

  async createOnboardingTask(input: OnboardingTaskCreateInput): Promise<OnboardingTaskDbRecord> {
    const values: unknown[] = [uuidOrGenerated(input.id), required(input.onboardingId, 'onboarding id'), required(input.title, '任务标题'), input.category, input.status ?? 'pending', input.isRequired !== false, input.ownerRole ?? null, input.templateKey ?? null, input.ownerName ?? null, input.dueDate ?? null, input.notes ?? null]
    const organizationFilter = this.organizationId ? ' AND r.organization_id = $12::uuid' : ''
    if (this.organizationId) values.push(this.organizationId)
    const row = await queryOne<OnboardingTaskRow>(this.pool, `INSERT INTO onboarding_tasks (id, organization_id, onboarding_id, title, category, status, is_required, owner_role, template_key, owner_name, due_date, notes)
      SELECT $1::uuid, r.organization_id, r.id, $3, $4, $5, $6, $7, $8, $9, $10::date, $11 FROM onboarding_records r WHERE r.id = $2::uuid${organizationFilter}
      ON CONFLICT (onboarding_id, template_key) WHERE template_key IS NOT NULL DO UPDATE SET updated_at = onboarding_tasks.updated_at
      RETURNING ${ONBOARDING_TASK_RETURNING}`, values)
    return mapOnboardingTask(row)
  }

  async updateOnboardingTask(onboardingId: string, taskId: string, input: OnboardingTaskUpdateInput): Promise<OnboardingTaskDbRecord> {
    const assignments: string[] = []
    const values: unknown[] = []
    const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
    if (input.title !== undefined) add('title', input.title)
    if (input.category !== undefined) add('category', input.category)
    if (input.status !== undefined) add('status', input.status)
    if (input.isRequired !== undefined) add('is_required', input.isRequired)
    if (input.ownerRole !== undefined) add('owner_role', input.ownerRole)
    if (input.templateKey !== undefined) add('template_key', input.templateKey)
    if (input.ownerName !== undefined) add('owner_name', input.ownerName)
    if (input.dueDate !== undefined) add('due_date', input.dueDate, '::date')
    if (input.notes !== undefined) add('notes', input.notes)
    if (input.blockedReason !== undefined) add('blocked_reason', input.blockedReason)
    if (input.completedAt !== undefined) add('completed_at', input.completedAt, '::timestamptz')
    if (!assignments.length) throw new RepositoryValidationError('No onboarding task fields to update')
    values.push(required(onboardingId, 'onboarding id'), required(taskId, 'onboarding task id'))
    const where = this.onboardingTaskWhere(values, [`t.onboarding_id = $${values.length - 1}::uuid`, `t.id = $${values.length}::uuid`])
    const row = await queryOne<OnboardingTaskRow>(this.pool, `UPDATE onboarding_tasks SET ${assignments.join(', ')} WHERE id IN (SELECT t.id ${ONBOARDING_TASK_FROM} ${where}) RETURNING ${ONBOARDING_TASK_RETURNING}`, values)
    return mapOnboardingTask(row)
  }

  async listOnboardingMaterials(onboardingId?: string): Promise<OnboardingMaterialDbRecord[]> {
    const values: unknown[] = []
    const conditions: string[] = []
    if (onboardingId !== undefined) conditions.push(`m.onboarding_id = $${values.push(required(onboardingId, 'onboarding id'))}::uuid`)
    const where = this.onboardingMaterialWhere(values, conditions)
    const result = await this.pool.query<OnboardingMaterialRow>(`SELECT ${ONBOARDING_MATERIAL_COLUMNS} ${ONBOARDING_MATERIAL_FROM} ${where} ORDER BY m.is_required DESC, m.created_at, m.id`, values)
    return result.rows.map(mapOnboardingMaterial)
  }

  private async lockEditableOnboarding(client: RepositoryClient, onboardingId: string): Promise<void> {
    const values = [required(onboardingId, 'onboarding id')]
    const scope = this.organizationId ? ' AND organization_id = $2::uuid' : ''
    if (this.organizationId) values.push(this.organizationId)
    const row = await queryOne<{ status: Parameters<typeof isOnboardingEditable>[0] }>(client,
      'SELECT status FROM onboarding_records WHERE id = $1::uuid' + scope + ' FOR UPDATE', values)
    if (!isOnboardingEditable(row.status)) throw new RecruitingWorkflowError('ONBOARDING_NOT_EDITABLE', '当前入职记录不允许修改材料', 409)
  }

  async createOnboardingMaterial(input: OnboardingMaterialCreateInput, actorId?: string): Promise<OnboardingMaterialDbRecord> {
    return this.transaction(async (client) => {
      await this.lockEditableOnboarding(client, input.onboardingId)
      if (actorId) {
        const existing = await client.query('SELECT id FROM onboarding_materials WHERE onboarding_id = $1::uuid AND code = $2', [input.onboardingId, input.code])
        if (existing.rows.length) throw new RecruitingWorkflowError('ONBOARDING_MATERIAL_EXISTS', '该材料已存在', 409)
      }
      const values: unknown[] = [uuidOrGenerated(input.id), required(input.onboardingId, 'onboarding id'), required(input.code, 'material code'), required(input.label, 'material label'), input.status ?? 'pending', input.isRequired !== false, input.notes ?? null]
      const organizationFilter = this.organizationId ? ' AND r.organization_id = $8::uuid' : ''
      if (this.organizationId) values.push(this.organizationId)
      const row = await queryOne<OnboardingMaterialRow>(client, `INSERT INTO onboarding_materials (id, organization_id, onboarding_id, code, label, status, is_required, notes)
        SELECT $1::uuid, r.organization_id, r.id, $3, $4, $5, $6, $7 FROM onboarding_records r WHERE r.id = $2::uuid${organizationFilter}
        ${actorId ? 'ON CONFLICT (onboarding_id, code) DO NOTHING' : 'ON CONFLICT (onboarding_id, code) DO UPDATE SET label = EXCLUDED.label, is_required = onboarding_materials.is_required OR EXCLUDED.is_required, notes = COALESCE(EXCLUDED.notes, onboarding_materials.notes), updated_at = now()'}
        RETURNING ${ONBOARDING_MATERIAL_RETURNING}`, values)
      if (actorId) await this.appendWorkflowEventWithExecutor(client, { subjectType: 'onboarding', subjectId: input.onboardingId, action: 'material_create', actorId })
      return mapOnboardingMaterial(row)
    })
  }

  async updateOnboardingMaterial(onboardingId: string, materialId: string, input: OnboardingMaterialUpdateInput, actorId?: string, action = 'material_update'): Promise<OnboardingMaterialDbRecord> {
    return this.transaction(async (client) => {
      await this.lockEditableOnboarding(client, onboardingId)
      const assignments: string[] = []
      const values: unknown[] = []
      const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
      if (input.status !== undefined) add('status', input.status)
      if (input.isRequired !== undefined) add('is_required', input.isRequired)
      if (input.collectedAt !== undefined) add('collected_at', input.collectedAt, '::timestamptz')
      if (input.verifiedAt !== undefined) add('verified_at', input.verifiedAt, '::timestamptz')
      if (input.verifiedByUserId !== undefined) add('verified_by_user_id', input.verifiedByUserId, '::uuid')
      if (input.waivedAt !== undefined) add('waived_at', input.waivedAt, '::timestamptz')
      if (input.notes !== undefined) add('notes', input.notes)
      if (!assignments.length) throw new RepositoryValidationError('No onboarding material fields to update')
      values.push(required(onboardingId, 'onboarding id'), required(materialId, 'onboarding material id'))
      const where = this.onboardingMaterialWhere(values, [`m.onboarding_id = $${values.length - 1}::uuid`, `m.id = $${values.length}::uuid`])
      const row = await queryOne<OnboardingMaterialRow>(client, `UPDATE onboarding_materials SET ${assignments.join(', ')} WHERE id IN (SELECT m.id ${ONBOARDING_MATERIAL_FROM} ${where}) RETURNING ${ONBOARDING_MATERIAL_RETURNING}`, values)
      if (actorId) await this.appendWorkflowEventWithExecutor(client, { subjectType: 'onboarding', subjectId: onboardingId, action, actorId })
      return mapOnboardingMaterial(row)
    })
  }

  async listOnboardingReminders(onboardingId?: string): Promise<OnboardingReminderDbRecord[]> {
    const values: unknown[] = []
    const conditions: string[] = []
    if (onboardingId !== undefined) conditions.push(`n.onboarding_id = $${values.push(required(onboardingId, 'onboarding id'))}::uuid`)
    const where = this.onboardingReminderWhere(values, conditions)
    const result = await this.pool.query<OnboardingReminderRow>(`SELECT ${ONBOARDING_REMINDER_COLUMNS} ${ONBOARDING_REMINDER_FROM} ${where} ORDER BY n.scheduled_at, n.milestone, n.audience`, values)
    return result.rows.map(mapOnboardingReminder)
  }

  async createOnboardingReminder(input: OnboardingReminderCreateInput): Promise<OnboardingReminderDbRecord> {
    const values: unknown[] = [uuidOrGenerated(input.id), required(input.onboardingId, 'onboarding id'), input.milestone, input.audience, input.channel ?? 'in_app', input.status ?? 'scheduled', required(input.scheduledAt, 'scheduledAt')]
    const organizationFilter = this.organizationId ? ' AND r.organization_id = $8::uuid' : ''
    if (this.organizationId) values.push(this.organizationId)
    const row = await queryOne<OnboardingReminderRow>(this.pool, `INSERT INTO onboarding_reminders (id, organization_id, onboarding_id, milestone, audience, channel, status, scheduled_at)
      SELECT $1::uuid, r.organization_id, r.id, $3, $4, $5, $6, $7::timestamptz FROM onboarding_records r WHERE r.id = $2::uuid${organizationFilter}
      ON CONFLICT (onboarding_id, milestone, audience, channel) DO UPDATE SET scheduled_at = EXCLUDED.scheduled_at, status = CASE WHEN onboarding_reminders.status IN ('sent','failed','skipped') THEN onboarding_reminders.status ELSE EXCLUDED.status END, updated_at = now()
      RETURNING ${ONBOARDING_REMINDER_RETURNING}`, values)
    return mapOnboardingReminder(row)
  }

  async updateOnboardingReminder(onboardingId: string, reminderId: string, input: OnboardingReminderUpdateInput): Promise<OnboardingReminderDbRecord> {
    const assignments: string[] = []
    const values: unknown[] = []
    const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
    if (input.status !== undefined) add('status', input.status)
    if (input.scheduledAt !== undefined) add('scheduled_at', input.scheduledAt, '::timestamptz')
    if (input.sentAt !== undefined) add('sent_at', input.sentAt, '::timestamptz')
    if (input.failedAt !== undefined) add('failed_at', input.failedAt, '::timestamptz')
    if (input.failureReason !== undefined) add('failure_reason', input.failureReason)
    if (!assignments.length) throw new RepositoryValidationError('No onboarding reminder fields to update')
    values.push(required(onboardingId, 'onboarding id'), required(reminderId, 'onboarding reminder id'))
    const where = this.onboardingReminderWhere(values, [`n.onboarding_id = $${values.length - 1}::uuid`, `n.id = $${values.length}::uuid`])
    const row = await queryOne<OnboardingReminderRow>(this.pool, `UPDATE onboarding_reminders SET ${assignments.join(', ')} WHERE id IN (SELECT n.id ${ONBOARDING_REMINDER_FROM} ${where}) RETURNING ${ONBOARDING_REMINDER_RETURNING}`, values)
    return mapOnboardingReminder(row)
  }

  async listOnboardingIntegrations(onboardingId?: string): Promise<OnboardingIntegrationDbRecord[]> {
    const values: unknown[] = []
    const conditions: string[] = []
    if (onboardingId !== undefined) conditions.push(`i.onboarding_id = $${values.push(required(onboardingId, 'onboarding id'))}::uuid`)
    const where = this.onboardingIntegrationWhere(values, conditions)
    const result = await this.pool.query<OnboardingIntegrationRow>(`SELECT ${ONBOARDING_INTEGRATION_COLUMNS} ${ONBOARDING_INTEGRATION_FROM} ${where} ORDER BY i.provider, i.id`, values)
    return result.rows.map(mapOnboardingIntegration)
  }

  async createOnboardingIntegration(input: OnboardingIntegrationCreateInput): Promise<OnboardingIntegrationDbRecord> {
    const values: unknown[] = [uuidOrGenerated(input.id), required(input.onboardingId, 'onboarding id'), input.provider, input.status ?? 'not_configured']
    const organizationFilter = this.organizationId ? ' AND r.organization_id = $5::uuid' : ''
    if (this.organizationId) values.push(this.organizationId)
    const row = await queryOne<OnboardingIntegrationRow>(this.pool, `INSERT INTO onboarding_integrations (id, organization_id, onboarding_id, provider, status)
      SELECT $1::uuid, r.organization_id, r.id, $3, $4 FROM onboarding_records r WHERE r.id = $2::uuid${organizationFilter}
      ON CONFLICT (onboarding_id, provider) DO UPDATE SET updated_at = onboarding_integrations.updated_at
      RETURNING ${ONBOARDING_INTEGRATION_RETURNING}`, values)
    return mapOnboardingIntegration(row)
  }

  async updateOnboardingIntegration(onboardingId: string, integrationId: string, input: OnboardingIntegrationUpdateInput): Promise<OnboardingIntegrationDbRecord> {
    const assignments: string[] = []
    const values: unknown[] = []
    const add = (column: string, value: unknown, cast = '') => { assignments.push(`${column} = $${values.push(value)}${cast}`) }
    if (input.status !== undefined) add('status', input.status)
    if (input.externalReference !== undefined) add('external_reference', input.externalReference)
    if (input.lastAttemptAt !== undefined) add('last_attempt_at', input.lastAttemptAt, '::timestamptz')
    if (input.lastSuccessAt !== undefined) add('last_success_at', input.lastSuccessAt, '::timestamptz')
    if (input.lastError !== undefined) add('last_error', input.lastError)
    if (!assignments.length) throw new RepositoryValidationError('No onboarding integration fields to update')
    values.push(required(onboardingId, 'onboarding id'), required(integrationId, 'onboarding integration id'))
    const where = this.onboardingIntegrationWhere(values, [`i.onboarding_id = $${values.length - 1}::uuid`, `i.id = $${values.length}::uuid`])
    const row = await queryOne<OnboardingIntegrationRow>(this.pool, `UPDATE onboarding_integrations SET ${assignments.join(', ')} WHERE id IN (SELECT i.id ${ONBOARDING_INTEGRATION_FROM} ${where}) RETURNING ${ONBOARDING_INTEGRATION_RETURNING}`, values)
    return mapOnboardingIntegration(row)
  }

  // ===== 流程事件（审计轨迹）=====
  private async appendWorkflowEventWithExecutor(executor: RepositoryClient, input: WorkflowEventCreateInput): Promise<WorkflowEventDbRecord> {
    const actorId = await resolveActorId(executor, input.actorId)
    const fields = this.organizationId
      ? 'organization_id, id, subject_type, subject_id, event_type, from_status, to_status, actor_user_id, reason, metadata'
      : 'id, subject_type, subject_id, event_type, from_status, to_status, actor_user_id, reason, metadata'
    const offset = this.organizationId ? 1 : 0
    const values: unknown[] = [
      ...(this.organizationId ? [this.organizationId] : []),
      uuidOrGenerated(input.id),
      required(input.subjectType, 'subjectType'),
      required(input.subjectId, 'subjectId'),
      required(input.action, 'action'),
      input.fromStatus ?? null,
      input.toStatus ?? null,
      actorId,
      input.reason ?? '',
      JSON.stringify(input.metadata ?? {}),
    ]
    const placeholders = [
      `$${1 + offset}::uuid`, `$${2 + offset}`, `$${3 + offset}::uuid`, `$${4 + offset}`,
      `$${5 + offset}`, `$${6 + offset}`, `$${7 + offset}::uuid`, `$${8 + offset}`, `$${9 + offset}::jsonb`,
    ]
    const result = await executor.query<WorkflowEventRow>(
      `INSERT INTO workflow_events (${fields})
       VALUES (${this.organizationId ? '$1::uuid, ' : ''}${placeholders.join(', ')})
       RETURNING ${WORKFLOW_EVENT_COLUMNS}`,
      values)
    const row = result.rows[0]
    // PostgreSQL always returns the inserted row; the fallback keeps lightweight SQL contract fakes
    // compatible while still returning a useful event to callers.
    return row ? mapWorkflowEvent(row) : {
      id: values[offset] as string,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      action: input.action,
      fromStatus: input.fromStatus ?? null,
      toStatus: input.toStatus ?? null,
      actorId,
      actorName: null,
      reason: input.reason ?? null,
      metadata: input.metadata ?? {},
      createdAt: new Date().toISOString(),
    }
  }

  async appendWorkflowEvent(input: WorkflowEventCreateInput): Promise<WorkflowEventDbRecord> {
    return this.transaction((client) => this.appendWorkflowEventWithExecutor(client, input))
  }

  async listDashboardActivityEvents(to: string): Promise<WorkflowEventDbRecord[]> {
    const values: unknown[] = [to]
    const scope = this.organizationId ? ' AND e.organization_id=$2::uuid' : ''
    if (this.organizationId) values.push(this.organizationId)

    const result = await this.pool.query<WorkflowEventRow>(
      `SELECT e.*, NULL::text AS actor_name FROM workflow_events e
       WHERE e.created_at < $1::timestamptz AND
         (e.subject_type='application' AND e.to_status IN ('interviewing','onboarding_archived')
          OR e.subject_type='offer' AND (e.event_type='send' OR e.to_status='sent'))` + scope + ' ORDER BY e.created_at,e.id', values)
    return result.rows.map(mapWorkflowEvent)
  }

  async listWorkflowEvents(filter: WorkflowEventFilter = {}): Promise<WorkflowEventDbRecord[]> {
    const values: string[] = []
    const conditions: string[] = []
    if (this.organizationId) conditions.push(`e.organization_id = $${values.push(this.organizationId)}::uuid`)
    if (text(filter.subjectType)) conditions.push(`e.subject_type = $${values.push(text(filter.subjectType))}`)
    if (text(filter.subjectId)) conditions.push(`e.subject_id = $${values.push(required(filter.subjectId, 'subjectId'))}::uuid`)
    if (text(filter.candidateId)) {
      const candidateId = values.push(required(filter.candidateId, 'candidateId'))
      const departmentId = text(filter.departmentId) ? values.push(required(filter.departmentId, 'departmentId')) : undefined
      const appScope = departmentId ? ` AND j.department_id = $${departmentId}::uuid` : ''
      const candidateScope = departmentId
        ? `EXISTS (SELECT 1 FROM applications scoped_a JOIN jobs scoped_j ON scoped_j.id = scoped_a.job_id WHERE scoped_a.candidate_id = $${candidateId}::uuid AND scoped_j.department_id = $${departmentId}::uuid)`
        : `e.subject_id = $${candidateId}::uuid`
      conditions.push(`( (e.subject_type = 'candidate' AND ${candidateScope})
        OR EXISTS (
          SELECT 1 FROM applications a JOIN jobs j ON j.id = a.job_id
          WHERE a.candidate_id = $${candidateId}::uuid${appScope}
            AND (
              (e.subject_type = 'application' AND e.subject_id = a.id)
              OR (e.subject_type = 'interview' AND EXISTS (SELECT 1 FROM interviews i WHERE i.id = e.subject_id AND i.application_id = a.id))
              OR (e.subject_type = 'offer' AND EXISTS (SELECT 1 FROM offers o WHERE o.id = e.subject_id AND o.application_id = a.id))
              OR (e.subject_type = 'onboarding' AND EXISTS (SELECT 1 FROM onboarding_records ob WHERE ob.id = e.subject_id AND ob.application_id = a.id))
            )
        ))`)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const limit = Math.max(1, Math.min(filter.limit ?? 200, 500))
    const limitSql = filter.allForSubject && filter.subjectId ? '' : ` LIMIT ${limit}`
    const result = await this.pool.query<WorkflowEventRow>(`SELECT e.id, e.subject_type, e.subject_id, e.event_type, e.from_status, e.to_status, e.actor_user_id, u.display_name AS actor_name, e.reason, e.metadata, e.created_at FROM workflow_events e LEFT JOIN users u ON u.id = e.actor_user_id ${where} ORDER BY e.created_at DESC, e.id${limitSql}`, values)
    return result.rows.map(mapWorkflowEvent)
  }

  /** 批量解析用户 display_name，用于面试参与人、审计操作人等只读展示。 */
  async resolveUserDisplayNames(userIds: string[]): Promise<Map<string, string>> {
    const unique = [...new Set(userIds.filter((userId) => isUuid(userId)))]
    if (!unique.length) return new Map()
    const result = await this.pool.query<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE id = ANY($1::uuid[])', [unique])
    return new Map(result.rows.map((row) => [row.id, row.display_name]))
  }

  // ===== 内部辅助 =====
  private async resolveUserId(executor: Pick<RepositoryClient, 'query'>, value: string | null | undefined, requiredActor = false): Promise<string | null> {
    // 面试官引用允许用系统用户姓名：安排面试时参与者可以按姓名写，
    // 反馈提交必须能解析回同一个真实用户，否则「姓名可用、反馈不可用」会前后矛盾。
    return resolveActorId(executor as RepositoryClient, value, { required: requiredActor, allowDisplayName: true, organizationId: this.organizationId })
  }

  private async nextInterviewRound(client: RepositoryClient, applicationId: string): Promise<number> {
    const result = await client.query<{ next: number }>('SELECT COALESCE(MAX(round), 0) + 1 AS next FROM interviews WHERE application_id = $1::uuid', [applicationId])
    return Number(result.rows[0]?.next ?? 1)
  }

  private async getInterviewWithExecutor(client: RepositoryClient, id: string): Promise<InterviewDbRecord> {
    const values: unknown[] = [id]
    const where = this.interviewWhere(values, ['i.id = $1::uuid'])
    const row = await queryOne<InterviewRow>(client, `${INTERVIEW_SELECT} ${where}`, values)
    return mapInterview(row)
  }

  private async getOfferWithExecutor(client: RepositoryClient, id: string): Promise<OfferDbRecord> {
    const values: unknown[] = [id]
    const row = await queryOne<OfferRow>(client, `${OFFER_SELECT} ${this.offerWhere(values, ['o.id = $1::uuid'])}`, values)
    return mapOffer(row)
  }

  private async getOfferTemplateWithExecutor(client: RepositoryClient, id: string): Promise<OfferTemplateDbRecord> {
    const values: unknown[] = [id]
    const row = await queryOne<OfferTemplateRow>(client, `${OFFER_TEMPLATE_SELECT} ${this.offerTemplateWhere(values, ['t.id = $1::uuid'])}`, values)
    return mapOfferTemplate(row)
  }

  private async getOnboardingWithExecutor(client: RepositoryClient, id: string): Promise<OnboardingDbRecord> {
    const values: unknown[] = [id]
    const row = await queryOne<OnboardingRow>(client, `${ONBOARDING_SELECT} ${this.onboardingWhere(values, ['r.id = $1::uuid'])}`, values)
    return mapOnboarding(row)
  }

  private async getRecruitmentRequestWithExecutor(executor: RepositoryClient, id: string): Promise<RecruitmentRequestRecord> {
    return mapRecruitmentRequest(await queryOne<RecruitmentRequestRow>(executor, `${REQUEST_SELECT} WHERE rr.id = $1::uuid${this.organizationId ? ' AND rr.organization_id = $2::uuid' : ''}`, this.organizationId ? [id, this.organizationId] : [id]))
  }

  private async getJobWithExecutor(executor: RepositoryClient, id: string): Promise<JobRecord> {
    return mapJob(await queryOne<JobRow>(executor, `${JOB_SELECT} WHERE j.id = $1::uuid`, [id]))
  }

  private async getCandidateWithExecutor(executor: RepositoryClient, id: string): Promise<CandidateRecord> {
    return mapCandidate(await queryOne<CandidateRow>(executor, `${CANDIDATE_SELECT} WHERE c.id = $1::uuid`, [id]))
  }

  private async getApplicationWithExecutor(executor: RepositoryClient, id: string): Promise<ApplicationRecord> {
    return mapApplication(await queryOne<ApplicationRow>(executor, `${APPLICATION_SELECT} WHERE a.id = $1::uuid`, [id]))
  }
}

async function resolveForeignKey(client: RepositoryClient, table: string, idColumn: string, businessColumn: string, value: string | null | undefined, organizationId?: string): Promise<string | null> {
  if (value === null || value === undefined || !text(value)) return null
  const reference = text(value)
  const normalizedBusinessId = normalizeTableBusinessId(table, reference)
  const scopedTables = new Set(['departments', 'recruitment_requests', 'jobs', 'candidates', 'applications', 'resumes', 'interviews', 'offers'])
  const scoped = organizationId && scopedTables.has(table)
  const conditions = isUuid(reference) ? [`${idColumn} = $1::uuid`] : [`(${businessColumn} = $1 OR ${businessColumn} = $2)`]
  const values: unknown[] = isUuid(reference) ? [reference] : [reference, normalizedBusinessId]
  if (scoped) conditions.push(`organization_id = $${values.push(organizationId)}::uuid`)
  const result = await client.query<{ id: string }>(`SELECT ${idColumn} AS id FROM ${table} WHERE ${conditions.join(' AND ')}`, values)
  const row = result.rows[0]
  if (!row) throw new RepositoryNotFoundError(`Referenced ${table} row not found: ${value}`)
  return row.id
}

function normalizeTableBusinessId(table: string, value: string): string {
  if (table === 'recruitment_requests') return normalizeReference(value, 'REQ', 'rr')
  if (table === 'jobs') return normalizeReference(value, 'JOB', 'job')
  if (table === 'candidates') return normalizeReference(value, 'CAN', 'candidate')
  if (table === 'applications') return normalizeReference(value, 'APP', 'application')
  return value
}

async function resolveRequiredForeignKey(client: RepositoryClient, table: string, idColumn: string, businessColumn: string, value: string, field: string, organizationId?: string): Promise<string> {
  const result = await resolveForeignKey(client, table, idColumn, businessColumn, value, organizationId)
  if (!result) throw new RepositoryValidationError(`${field} is required`)
  return result
}

async function resolveEntityId(client: Pick<RepositoryPool, 'query'> | Pick<RepositoryClient, 'query'>, table: string, businessColumn: string, prefix: string, legacyPrefix: string, value: string, organizationId?: string): Promise<string> {
  const reference = normalizeReference(required(value, 'id'), prefix, legacyPrefix)
  const values: unknown[] = [reference]
  const conditions = [isUuid(reference) ? 'id = $1::uuid' : `${businessColumn} = $1`]
  if (organizationId) conditions.push(`organization_id = $${values.push(organizationId)}::uuid`)
  const result = await client.query<{ id: string }>(`SELECT id FROM ${table} WHERE ${conditions.join(' AND ')}`, values)
  const row = result.rows[0]
  if (!row) throw new RepositoryNotFoundError(`${table} row not found: ${value}`)
  return row.id
}

async function nextVersionFor(client: RepositoryClient, table: string, column: string, owner: string): Promise<number> {
  const result = await client.query<{ next: number }>(`SELECT COALESCE(MAX(version), 0) + 1 AS next FROM ${table} WHERE ${column} = $1::uuid`, [owner])
  return Number(result.rows[0]?.next ?? 1)
}

async function resolveReferenceLine(executor: Pick<RepositoryPool, 'query'> | Pick<RepositoryClient, 'query'>, table: string, businessColumn: string, prefix: string, legacyPrefix: string, value: string, organizationId?: string): Promise<string> {
  return resolveEntityId(executor, table, businessColumn, prefix, legacyPrefix, required(value, 'id'), organizationId)
}

/**
 * 解析操作者/面试官引用：uuid → 直接校验存在；邮箱 → 按邮箱查；
 * 其余（历史 seed 里的 user-recruiter 之类）返回 null，由调用方决定是否必须（NOT NULL 列传 required）。
 */
async function resolveActorId(executor: Pick<RepositoryClient, 'query'>, value: string | null | undefined, options: { required?: boolean; allowDisplayName?: boolean; organizationId?: string | undefined } = {}): Promise<string | null> {
  const reference = text(value)
  if (!reference) {
    if (options.required) throw new RepositoryValidationError('actor is required but was empty')
    return null
  }
  if (options.organizationId) {
    const condition = isUuid(reference) ? 'u.id = $1::uuid'
      : reference.includes('@') ? 'lower(u.email) = lower($1)'
        : options.allowDisplayName ? 'lower(u.display_name) = lower($1)' : undefined
    const lookup = condition ? await executor.query<{ id: string }>(
      `SELECT u.id FROM users u JOIN organization_members m ON m.user_id = u.id
       WHERE ${condition} AND m.organization_id = $2::uuid AND m.is_active = true AND u.is_active = true ORDER BY u.id`,
      [reference, options.organizationId],
    ) : { rows: [] }
    if (lookup.rows.length > 1) throw new RepositoryValidationError(`面试官姓名不唯一，请填写邮箱或用户 ID：${reference}`)
    if (lookup.rows[0]) return lookup.rows[0].id
    if (options.required) throw new RepositoryValidationError('请选择当前企业的有效系统面试官')
    return null
  }
  const lookup = isUuid(reference)
    ? await executor.query<{ id: string }>('SELECT id FROM users WHERE id = $1::uuid', [reference])
    : reference.includes('@')
      ? await executor.query<{ id: string }>('SELECT id FROM users WHERE lower(email) = lower($1)', [reference])
      : options.allowDisplayName
        ? await executor.query<{ id: string }>('SELECT id FROM users WHERE lower(display_name) = lower($1) AND is_active = true ORDER BY id', [reference])
        : { rows: [] as Array<{ id: string }> }
  if (lookup.rows.length > 1) throw new RepositoryValidationError(`面试官姓名不唯一，请填写邮箱或用户 ID：${reference}`)
  const row = lookup.rows[0]
  if (row) return row.id
  if (options.required) {
    throw new RepositoryValidationError(options.allowDisplayName
      ? `未找到有效面试官：${reference}，请填写系统用户姓名、邮箱或用户 ID`
      : `actor must reference an existing user: ${reference}`)
  }
  return null
}

function dateText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value.toISOString().slice(0, 10)
  const raw = String(value)
  return raw.length >= 10 ? raw.slice(0, 10) : raw
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function jsonArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

interface RecruitmentRequestRow extends QueryResultRow {
  id: string; request_no: string; title: string; department_id: string | null; department_name: string | null; department_code: string | null; requested_by: string | null; requester_name?: string | null; requester_email?: string | null; hiring_manager_id: string | null; headcount: number; budget_min: string | number | null; budget_max: string | number | null; employment_type: string | null; work_mode: string | null; location: string | null; reason: string; status: string; approval_status?: 'pending' | 'approved' | 'rejected' | 'cancelled' | null; approval_provider?: string | null; approval_external_instance_id?: string | null; version: number; created_at: string | Date; updated_at: string | Date
}
interface JobRow extends QueryResultRow {
  id: string; job_no: string; recruitment_request_id: string | null; recruitment_request_no: string | null; department_id: string; department_name: string | null; department_code: string | null; hiring_manager_names: string | null; title: string; status: string; headcount: number; employment_type: string | null; work_mode: string | null; location: string | null; created_by: string | null; created_at: string | Date; updated_at: string | Date
}
interface CandidateRow extends QueryResultRow {
  name_manually_edited?: boolean
  id: string; candidate_no: string; name: string; email: string | null; phone: string | null; location: string | null; source: string | null; consent_status: string; created_at: string | Date; updated_at: string | Date
}
interface ApplicationRow extends QueryResultRow {
  id: string; application_no: string; candidate_id: string; candidate_no: string | null; job_id: string; job_no: string | null; status: string; recruiter_id: string | null; source: string | null; applied_at: string | Date; rejected_reason: string | null; withdrawn_at: string | Date | null; created_at: string | Date; updated_at: string | Date
}
interface AnalysisTaskRow extends QueryResultRow { id: string; resume_id: string; application_id: string | null; status: string; attempts: number; idempotency_key: string; last_error: string | null; available_at: string | Date; started_at: string | Date | null; completed_at: string | Date | null; created_at: string | Date }
interface AnalysisResultRow extends QueryResultRow { id: string; analysis_task_id: string; resume_id: string; application_id: string | null; result: Record<string, unknown>; analyzer_version: string | null; input_hash: string | null; human_review_status: string; created_at: string | Date }
interface ApprovalInstanceRow extends QueryResultRow { id: string; subject_type: string; subject_id: string; version: number; status: 'pending' | 'approved' | 'rejected' | 'cancelled'; provider: string | null; external_instance_id: string | null; created_at: string | Date; updated_at: string | Date; completed_at: string | Date | null }
interface ApprovalStepRow extends QueryResultRow { id: string; approval_instance_id: string; step_no: number; approver_role_code: string | null; node_name: string | null; external_step_id: string | null; status: 'pending' | 'approved' | 'rejected' | 'cancelled'; acted_at: string | Date | null }
interface ApprovalRecordRow extends QueryResultRow { id: string; approval_instance_id: string; approval_step_id: string | null; actor_user_id: string | null; decision: 'approved' | 'rejected'; comment: string; created_at: string | Date }

interface JobSpecVersionRow extends QueryResultRow { id: string; job_id: string; version: number; content: Record<string, unknown> | null; created_by: string | null; created_at: string | Date; confirmed_at: string | Date | null }
interface JobDescriptionVersionRow extends QueryResultRow { id: string; job_id: string; version: number; title: string; content: string; status: string; created_by: string | null; created_at: string | Date; confirmed_at: string | Date | null }
interface InterviewRow extends QueryResultRow { id: string; interview_no: string; application_id: string; round: number; stage: string; type: string; title: string; status: string; scheduled_start_at: string | Date | null; scheduled_end_at: string | Date | null; timezone: string | null; location: string | null; meeting_url: string | null; participants: unknown; created_at: string | Date; updated_at: string | Date }
interface InterviewFeedbackRow extends QueryResultRow { id: string; interview_id: string; interviewer_id: string; status: string; overall_score: string | number | null; recommendation: string | null; ratings: unknown; strengths: unknown; concerns: unknown; notes: string | null; submitted_at: string | Date | null; locked_at: string | Date | null }
interface OfferRow extends QueryResultRow { id: string; application_id: string; status: string; current_version_id: string | null; approval_status: string; sent_at: string | Date | null; responded_at: string | Date | null; expires_at: string | Date | null; version: number; created_at: string | Date; updated_at: string | Date }
interface OfferVersionRow extends QueryResultRow { id: string; offer_id: string; version: number; position_title: string; department_id: string; employment_type: string; start_date: string | Date | null; reporting_location: string | null; invoice_title: string | null; tax_number: string | null; template_fields?: import('../offer-template-fields.js').OfferTemplateFields; compensation: unknown; benefits: unknown; materials: unknown; content: string; created_at: string | Date }
interface OfferTemplateRow extends QueryResultRow { id: string; name: string; filename: string; content: string; is_active: boolean; is_default: boolean; created_by: string | null; created_at: string | Date; updated_at: string | Date }
interface OnboardingRow extends QueryResultRow {
  id: string; application_id: string; offer_id: string; planned_start_date: string | Date | null; planned_start_time: string | null
  reporting_mode: 'onsite' | 'remote' | 'hybrid' | null; reporting_location: string | null; reporting_contact_name: string | null; reporting_contact_phone: string | null
  hr_owner_name: string | null; hiring_manager_name: string | null; work_city: string | null; office_location: string | null; risk_notes: string | null
  cancellation_reason_code: string | null; cancellation_notes: string | null; cancelled_at: string | Date | null
  no_show_reason_code: string | null; no_show_notes: string | null; no_show_at: string | Date | null; actual_arrival_at: string | Date | null
  status: string; notes: string | null; archived_at: string | Date | null; created_at: string | Date; updated_at: string | Date
}
interface OnboardingTaskRow extends QueryResultRow { id: string; onboarding_id: string; title: string; category: 'hr' | 'it' | 'admin' | 'manager' | 'training' | 'candidate'; status: 'pending' | 'in_progress' | 'completed' | 'blocked' | 'not_required'; is_required: boolean; owner_role: 'recruiter' | 'hiring_manager' | 'admin' | 'hr_admin' | 'candidate' | null; template_key: string | null; owner_name: string | null; due_date: string | Date | null; notes: string | null; blocked_reason: string | null; completed_at: string | Date | null; created_at: string | Date; updated_at: string | Date }
interface OnboardingMaterialRow extends QueryResultRow { id: string; onboarding_id: string; code: string; label: string; status: 'pending' | 'collected' | 'verified' | 'waived'; is_required: boolean; collected_at: string | Date | null; verified_at: string | Date | null; verified_by_user_id: string | null; waived_at: string | Date | null; notes: string | null; created_at: string | Date; updated_at: string | Date }
interface OnboardingReminderRow extends QueryResultRow { id: string; onboarding_id: string; milestone: '7_days' | '3_days' | 'day_of'; audience: 'candidate' | 'hr' | 'manager' | 'it' | 'admin'; channel: 'in_app' | 'email'; status: 'scheduled' | 'sent' | 'failed' | 'skipped'; scheduled_at: string | Date; sent_at: string | Date | null; failed_at: string | Date | null; failure_reason: string | null; created_at: string | Date; updated_at: string | Date }
interface OnboardingIntegrationRow extends QueryResultRow { id: string; onboarding_id: string; provider: 'oa' | 'it_service_desk' | 'access_control' | 'email_account' | 'hris'; status: 'not_configured' | 'pending' | 'syncing' | 'ready' | 'failed'; external_reference: string | null; last_attempt_at: string | Date | null; last_success_at: string | Date | null; last_error: string | null; created_at: string | Date; updated_at: string | Date }
interface WorkflowEventRow extends QueryResultRow { id: string; subject_type: string; subject_id: string; event_type: string; from_status: string | null; to_status: string | null; actor_user_id: string | null; actor_name?: string | null; reason: string | null; metadata: unknown; created_at: string | Date }

const REQUEST_COLUMNS = 'id, request_no, title, department_id, NULL::text AS department_name, requested_by, hiring_manager_id, headcount, budget_min, budget_max, employment_type, work_mode, location, reason, status, version, created_at, updated_at'
const JOB_COLUMNS = 'hiring_manager_names, id, job_no, recruitment_request_id, NULL::text AS recruitment_request_no, department_id, NULL::text AS department_name, title, status, headcount, employment_type, work_mode, location, created_by, created_at, updated_at'
const CANDIDATE_COLUMNS = 'id, candidate_no, name, name_manually_edited, email, phone, location, source, consent_status, created_at, updated_at'
const APPLICATION_COLUMNS = 'id, application_no, candidate_id, NULL::text AS candidate_no, job_id, NULL::text AS job_no, status, recruiter_id, source, applied_at, rejected_reason, withdrawn_at, created_at, updated_at'
const ANALYSIS_TASK_COLUMNS = 'SELECT id, resume_id, application_id, status, attempts, idempotency_key, last_error, available_at, started_at, completed_at, created_at'
const ANALYSIS_TASK_RETURNING = 'id, resume_id, application_id, status, attempts, idempotency_key, last_error, available_at, started_at, completed_at, created_at'
const ANALYSIS_RESULT_COLUMNS = 'SELECT id, analysis_task_id, resume_id, application_id, result, analyzer_version, input_hash, human_review_status, created_at'
const ANALYSIS_RESULT_RETURNING = 'id, analysis_task_id, resume_id, application_id, result, analyzer_version, input_hash, human_review_status, created_at'

const JOB_SPEC_VERSION_COLUMNS = 'id, job_id, version, content, created_by, created_at, confirmed_at'
const JD_VERSION_COLUMNS = 'id, job_id, version, title, content, status, created_by, created_at, confirmed_at'
const INTERVIEW_COLUMNS = 'id, interview_no, application_id, round, stage, type, title, status, scheduled_start_at, scheduled_end_at, timezone, location, meeting_url, participants, created_at, updated_at'
const FEEDBACK_COLUMNS = 'f.id, f.interview_id, f.interviewer_id, f.status, f.overall_score, f.recommendation, f.ratings, f.strengths, f.concerns, f.notes, f.submitted_at, f.locked_at'
const OFFER_COLUMNS = 'id, application_id, status, current_version_id, approval_status, sent_at, responded_at, expires_at, version, created_at, updated_at'
const OFFER_VERSION_COLUMNS = 'v.id, v.offer_id, v.version, v.position_title, v.department_id, v.employment_type, v.start_date, v.reporting_location, v.invoice_title, v.tax_number, v.template_fields, v.compensation, v.benefits, v.materials, v.content, v.created_at'
const ONBOARDING_COLUMNS = 'id, application_id, offer_id, planned_start_date, planned_start_time::text, reporting_mode, reporting_location, reporting_contact_name, reporting_contact_phone, hr_owner_name, hiring_manager_name, work_city, office_location, risk_notes, cancellation_reason_code, cancellation_notes, cancelled_at, no_show_reason_code, no_show_notes, no_show_at, actual_arrival_at, status, notes, archived_at, created_at, updated_at'
const WORKFLOW_EVENT_COLUMNS = 'id, subject_type, subject_id, event_type, from_status, to_status, actor_user_id, reason, metadata, created_at'
// RETURNING 子句里没有 FROM 别名，必须使用不带前缀的列清单。
const FEEDBACK_RETURNING = 'id, interview_id, interviewer_id, status, overall_score, recommendation, ratings, strengths, concerns, notes, submitted_at, locked_at'
const OFFER_VERSION_RETURNING = 'id, offer_id, version, position_title, department_id, employment_type, start_date, reporting_location, invoice_title, tax_number, template_fields, compensation, benefits, materials, content, created_at'
const OFFER_TEMPLATE_COLUMNS = 'id, name, filename, content, is_active, is_default, created_by, created_at, updated_at'
const OFFER_TEMPLATE_SELECT = `SELECT ${OFFER_TEMPLATE_COLUMNS} FROM offer_templates t`

const REQUEST_SELECT = `SELECT rr.id, rr.request_no, rr.title, rr.department_id, d.name AS department_name, d.code AS department_code, rr.requested_by, u.display_name AS requester_name, u.email AS requester_email, rr.hiring_manager_id, rr.headcount, rr.budget_min, rr.budget_max, rr.employment_type, rr.work_mode, rr.location, rr.reason, rr.status, approval_instance.approval_status, approval_instance.approval_provider, approval_instance.approval_external_instance_id, rr.version, rr.created_at, rr.updated_at
  FROM recruitment_requests rr
  LEFT JOIN departments d ON d.id = rr.department_id
  LEFT JOIN users u ON u.id = rr.requested_by
  LEFT JOIN LATERAL (
    SELECT ai.provider AS approval_provider, ai.external_instance_id AS approval_external_instance_id, ai.status AS approval_status
    FROM approval_instances ai
    WHERE ai.subject_type = 'recruitment_request'
      AND ai.subject_id = rr.id
      AND ai.organization_id = rr.organization_id
    ORDER BY ai.version DESC, ai.created_at DESC
    LIMIT 1
  ) approval_instance ON TRUE`
const JOB_SELECT = `SELECT j.hiring_manager_names, j.id, j.job_no, j.recruitment_request_id, rr.request_no AS recruitment_request_no, j.department_id, d.name AS department_name, d.code AS department_code, j.title, j.status, j.headcount, j.employment_type, j.work_mode, j.location, j.created_by, j.created_at, j.updated_at
  FROM jobs j
  LEFT JOIN recruitment_requests rr ON rr.id = j.recruitment_request_id
  LEFT JOIN departments d ON d.id = j.department_id`
const CANDIDATE_SELECT = `SELECT c.id, c.candidate_no, c.name, c.email, c.phone, c.location, c.source, c.consent_status, c.created_at, c.updated_at
  FROM candidates c`
const APPLICATION_SELECT = `SELECT a.id, a.application_no, a.candidate_id, c.candidate_no, a.job_id, j.job_no, a.status, a.recruiter_id, a.source, a.applied_at, a.rejected_reason, a.withdrawn_at, a.created_at, a.updated_at
  FROM applications a
  LEFT JOIN candidates c ON c.id = a.candidate_id
  LEFT JOIN jobs j ON j.id = a.job_id`

const INTERVIEW_FROM = `FROM interviews i LEFT JOIN applications a ON a.id = i.application_id`
const INTERVIEW_SELECT = `SELECT i.id, i.interview_no, i.application_id, i.round, i.stage, i.type, i.title, i.status, i.scheduled_start_at, i.scheduled_end_at, i.timezone, i.location, i.meeting_url, i.participants, i.created_at, i.updated_at
  ${INTERVIEW_FROM}`
const FEEDBACK_FROM = `FROM interview_feedback f JOIN interviews i ON i.id = f.interview_id JOIN applications a ON a.id = i.application_id`
const FEEDBACK_SELECT = `SELECT ${FEEDBACK_COLUMNS} ${FEEDBACK_FROM}`
const OFFER_SELECT = `SELECT o.id, o.application_id, o.status, o.current_version_id, o.approval_status, o.sent_at, o.responded_at, o.expires_at, o.version, o.created_at, o.updated_at
  FROM offers o`
const ONBOARDING_SELECT = `SELECT r.id, r.application_id, r.offer_id, r.planned_start_date, r.planned_start_time::text, r.reporting_mode, r.reporting_location, r.reporting_contact_name, r.reporting_contact_phone, r.hr_owner_name, r.hiring_manager_name, r.work_city, r.office_location, r.risk_notes, r.cancellation_reason_code, r.cancellation_notes, r.cancelled_at, r.no_show_reason_code, r.no_show_notes, r.no_show_at, r.actual_arrival_at, r.status, r.notes, r.archived_at, r.created_at, r.updated_at
  FROM onboarding_records r
  LEFT JOIN applications a ON a.id = r.application_id`
const ONBOARDING_TASK_COLUMNS = 't.id, t.onboarding_id, t.title, t.category, t.status, t.is_required, t.owner_role, t.template_key, t.owner_name, t.due_date, t.notes, t.blocked_reason, t.completed_at, t.created_at, t.updated_at'
const ONBOARDING_TASK_RETURNING = 'id, onboarding_id, title, category, status, is_required, owner_role, template_key, owner_name, due_date, notes, blocked_reason, completed_at, created_at, updated_at'
const ONBOARDING_TASK_FROM = 'FROM onboarding_tasks t JOIN onboarding_records r ON r.id = t.onboarding_id'
const ONBOARDING_TASK_SELECT = `SELECT ${ONBOARDING_TASK_COLUMNS} ${ONBOARDING_TASK_FROM}`
const ONBOARDING_MATERIAL_COLUMNS = 'm.id, m.onboarding_id, m.code, m.label, m.status, m.is_required, m.collected_at, m.verified_at, m.verified_by_user_id, m.waived_at, m.notes, m.created_at, m.updated_at'
const ONBOARDING_MATERIAL_RETURNING = 'id, onboarding_id, code, label, status, is_required, collected_at, verified_at, verified_by_user_id, waived_at, notes, created_at, updated_at'
const ONBOARDING_MATERIAL_FROM = 'FROM onboarding_materials m JOIN onboarding_records r ON r.id = m.onboarding_id'
const ONBOARDING_REMINDER_COLUMNS = 'n.id, n.onboarding_id, n.milestone, n.audience, n.channel, n.status, n.scheduled_at, n.sent_at, n.failed_at, n.failure_reason, n.created_at, n.updated_at'
const ONBOARDING_REMINDER_RETURNING = 'id, onboarding_id, milestone, audience, channel, status, scheduled_at, sent_at, failed_at, failure_reason, created_at, updated_at'
const ONBOARDING_REMINDER_FROM = 'FROM onboarding_reminders n JOIN onboarding_records r ON r.id = n.onboarding_id'
const ONBOARDING_INTEGRATION_COLUMNS = 'i.id, i.onboarding_id, i.provider, i.status, i.external_reference, i.last_attempt_at, i.last_success_at, i.last_error, i.created_at, i.updated_at'
const ONBOARDING_INTEGRATION_RETURNING = 'id, onboarding_id, provider, status, external_reference, last_attempt_at, last_success_at, last_error, created_at, updated_at'
const ONBOARDING_INTEGRATION_FROM = 'FROM onboarding_integrations i JOIN onboarding_records r ON r.id = i.onboarding_id'

function mapRecruitmentRequest(row: RecruitmentRequestRow): RecruitmentRequestRecord {
  return { id: row.id, businessId: row.request_no, legacyId: legacyId('REQ', row.request_no), code: row.request_no, title: row.title, departmentId: row.department_code ?? row.department_id ?? '', departmentName: row.department_name, requestedById: row.requested_by, requesterName: row.requester_name ?? null, requesterEmail: row.requester_email ?? null, hiringManagerId: row.hiring_manager_id, headcount: row.headcount, budgetMin: numberValue(row.budget_min), budgetMax: numberValue(row.budget_max), employmentType: row.employment_type, workMode: row.work_mode, location: row.location, reason: row.reason, status: row.status, ...(row.approval_status ? { approvalStatus: row.approval_status } : {}), ...(row.approval_provider ? { approvalProvider: row.approval_provider } : {}), ...(row.approval_external_instance_id ? { approvalExternalInstanceId: row.approval_external_instance_id } : {}), version: row.version, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapJob(row: JobRow): JobRecord {
  return { id: row.id, businessId: row.job_no, legacyId: legacyId('JOB', row.job_no), code: row.job_no, recruitmentRequestId: row.recruitment_request_id, recruitmentRequestBusinessId: row.recruitment_request_no, departmentId: row.department_code ?? row.department_id, departmentName: row.department_name, hiringManagerId: row.hiring_manager_names ?? null, title: row.title, status: row.status, headcount: row.headcount, employmentType: row.employment_type, workMode: row.work_mode, location: row.location, createdById: row.created_by, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapCandidate(row: CandidateRow): CandidateRecord {
  return { id: row.id, businessId: row.candidate_no, legacyId: legacyId('CAN', row.candidate_no), code: row.candidate_no, name: row.name, nameManuallyEdited: row.name_manually_edited === true, email: row.email, phone: row.phone, location: row.location, source: row.source, consentStatus: row.consent_status, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapApplication(row: ApplicationRow): ApplicationRecord {
  return { id: row.id, businessId: row.application_no, legacyId: legacyId('APP', row.application_no), code: row.application_no, candidateId: row.candidate_id, candidateBusinessId: row.candidate_no, jobId: row.job_id, jobBusinessId: row.job_no, status: row.status, recruiterId: row.recruiter_id, source: row.source, appliedAt: iso(row.applied_at), rejectedReason: row.rejected_reason, withdrawnAt: row.withdrawn_at ? iso(row.withdrawn_at) : null, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapAnalysisTask(row: AnalysisTaskRow): AnalysisTaskRecord {
  return { id: row.id, resumeId: row.resume_id, applicationId: row.application_id, status: row.status, attempts: Number(row.attempts), idempotencyKey: row.idempotency_key, lastError: row.last_error, availableAt: iso(row.available_at), startedAt: row.started_at ? iso(row.started_at) : null, completedAt: row.completed_at ? iso(row.completed_at) : null, createdAt: iso(row.created_at) }
}

function mapAnalysisResult(row: AnalysisResultRow): AnalysisResultRecord {
  return { id: row.id, analysisTaskId: row.analysis_task_id, resumeId: row.resume_id, applicationId: row.application_id, result: row.result ?? {}, analyzerVersion: row.analyzer_version, inputHash: row.input_hash, humanReviewStatus: row.human_review_status, createdAt: iso(row.created_at) }
}

function mapJobSpecVersion(row: JobSpecVersionRow): JobSpecVersionDbRecord {
  return { id: row.id, jobId: row.job_id, version: Number(row.version), content: jsonObject(row.content), createdById: row.created_by, createdAt: iso(row.created_at), confirmedAt: row.confirmed_at ? iso(row.confirmed_at) : null }
}

function mapJobDescriptionVersion(row: JobDescriptionVersionRow): JobDescriptionVersionDbRecord {
  return { id: row.id, jobId: row.job_id, version: Number(row.version), title: row.title, content: row.content, status: row.status, createdById: row.created_by, createdAt: iso(row.created_at), confirmedAt: row.confirmed_at ? iso(row.confirmed_at) : null }
}

function mapInterview(row: InterviewRow): InterviewDbRecord {
  return { id: row.id, businessId: row.interview_no, applicationId: row.application_id, round: Number(row.round), stage: (row.stage === 'final' ? 'final' : 'initial'), type: row.type, title: row.title, status: row.status, scheduledStartAt: row.scheduled_start_at ? iso(row.scheduled_start_at) : null, scheduledEndAt: row.scheduled_end_at ? iso(row.scheduled_end_at) : null, timezone: row.timezone, location: row.location, meetingUrl: row.meeting_url, participants: jsonArray<InterviewParticipantDbRecord>(row.participants), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapInterviewFeedback(row: InterviewFeedbackRow): InterviewFeedbackDbRecord {
  return { id: row.id, interviewId: row.interview_id, interviewerId: row.interviewer_id, status: row.status, overallScore: numberValue(row.overall_score), recommendation: row.recommendation, ratings: jsonObject(row.ratings) as Record<string, number>, strengths: jsonArray<string>(row.strengths), concerns: jsonArray<string>(row.concerns), notes: row.notes, submittedAt: row.submitted_at ? iso(row.submitted_at) : null, lockedAt: row.locked_at ? iso(row.locked_at) : null }
}

function mapOffer(row: OfferRow): OfferDbRecord {
  return { id: row.id, businessId: `OFF-${row.id.replaceAll('-', '').slice(0, 10).toUpperCase()}`, applicationId: row.application_id, status: row.status, currentVersionId: row.current_version_id, approvalStatus: row.approval_status, sentAt: row.sent_at ? iso(row.sent_at) : null, respondedAt: row.responded_at ? iso(row.responded_at) : null, expiresAt: row.expires_at ? iso(row.expires_at) : null, version: Number(row.version), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapOfferVersion(row: OfferVersionRow): OfferVersionDbRecord {
  return { id: row.id, offerId: row.offer_id, version: Number(row.version), positionTitle: row.position_title, departmentId: row.department_id, employmentType: row.employment_type, startDate: dateText(row.start_date), reportingLocation: row.reporting_location, invoiceTitle: row.invoice_title, taxNumber: row.tax_number, templateFields: row.template_fields ?? {}, compensation: jsonObject(row.compensation), benefits: jsonArray<string>(row.benefits), materials: jsonArray<string>(row.materials), content: row.content, createdAt: iso(row.created_at) }
}

function mapOfferTemplate(row: OfferTemplateRow): OfferTemplateDbRecord {
  return { id: row.id, name: row.name, filename: row.filename, content: row.content, isActive: row.is_active, isDefault: row.is_default, createdById: row.created_by, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapOnboarding(row: OnboardingRow): OnboardingDbRecord {
  return { id: row.id, applicationId: row.application_id, offerId: row.offer_id, plannedStartDate: dateText(row.planned_start_date), plannedStartTime: row.planned_start_time, reportingMode: row.reporting_mode, reportingLocation: row.reporting_location, reportingContactName: row.reporting_contact_name, reportingContactPhone: row.reporting_contact_phone, hrOwnerName: row.hr_owner_name, hiringManagerName: row.hiring_manager_name, workCity: row.work_city, officeLocation: row.office_location, riskNotes: row.risk_notes, cancellationReasonCode: row.cancellation_reason_code, cancellationNotes: row.cancellation_notes, cancelledAt: row.cancelled_at ? iso(row.cancelled_at) : null, noShowReasonCode: row.no_show_reason_code, noShowNotes: row.no_show_notes, noShowAt: row.no_show_at ? iso(row.no_show_at) : null, actualArrivalAt: row.actual_arrival_at ? iso(row.actual_arrival_at) : null, status: row.status, notes: row.notes, archivedAt: row.archived_at ? iso(row.archived_at) : null, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapOnboardingTask(row: OnboardingTaskRow): OnboardingTaskDbRecord {
  return { id: row.id, onboardingId: row.onboarding_id, title: row.title, category: row.category, status: row.status, isRequired: row.is_required, ownerRole: row.owner_role, templateKey: row.template_key, ownerName: row.owner_name, dueDate: dateText(row.due_date), notes: row.notes, blockedReason: row.blocked_reason, completedAt: row.completed_at ? iso(row.completed_at) : null, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapOnboardingMaterial(row: OnboardingMaterialRow): OnboardingMaterialDbRecord {
  return { id: row.id, onboardingId: row.onboarding_id, code: row.code, label: row.label, status: row.status, isRequired: row.is_required, collectedAt: row.collected_at ? iso(row.collected_at) : null, verifiedAt: row.verified_at ? iso(row.verified_at) : null, verifiedByUserId: row.verified_by_user_id, waivedAt: row.waived_at ? iso(row.waived_at) : null, notes: row.notes, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapOnboardingReminder(row: OnboardingReminderRow): OnboardingReminderDbRecord {
  return { id: row.id, onboardingId: row.onboarding_id, milestone: row.milestone, audience: row.audience, channel: row.channel, status: row.status, scheduledAt: iso(row.scheduled_at), sentAt: row.sent_at ? iso(row.sent_at) : null, failedAt: row.failed_at ? iso(row.failed_at) : null, failureReason: row.failure_reason, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapOnboardingIntegration(row: OnboardingIntegrationRow): OnboardingIntegrationDbRecord {
  return { id: row.id, onboardingId: row.onboarding_id, provider: row.provider, status: row.status, externalReference: row.external_reference, lastAttemptAt: row.last_attempt_at ? iso(row.last_attempt_at) : null, lastSuccessAt: row.last_success_at ? iso(row.last_success_at) : null, lastError: row.last_error, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }
}

function mapWorkflowEvent(row: WorkflowEventRow): WorkflowEventDbRecord {
  return { id: row.id, subjectType: row.subject_type, subjectId: row.subject_id, action: row.event_type, fromStatus: row.from_status, toStatus: row.to_status, actorId: row.actor_user_id, actorName: row.actor_name ?? null, reason: row.reason, metadata: jsonObject(row.metadata), createdAt: iso(row.created_at) }
}

function mapApprovalInstance(row: ApprovalInstanceRow): RecruitmentApprovalInstanceRecord {
  return { id: row.id, entityType: 'recruitment_request', entityId: row.subject_id, version: row.version, status: row.status, ...(row.provider ? { provider: row.provider } : {}), ...(row.external_instance_id ? { externalInstanceId: row.external_instance_id } : {}), createdAt: iso(row.created_at), updatedAt: iso(row.updated_at), ...(row.completed_at ? { completedAt: iso(row.completed_at) } : {}) }
}

function mapApprovalStep(row: ApprovalStepRow): RecruitmentApprovalStepRecord {
  return { id: row.id, instanceId: row.approval_instance_id, order: row.step_no, name: row.node_name ?? row.approver_role_code ?? '招聘需求审批', approverRole: row.approver_role_code ?? 'approver', ...(row.node_name ? { nodeName: row.node_name } : {}), ...(row.external_step_id ? { externalStepId: row.external_step_id } : {}), status: row.status, ...(row.acted_at ? { actedAt: iso(row.acted_at) } : {}) }
}

function mapApprovalRecord(row: ApprovalRecordRow): RecruitmentApprovalAuditRecord {
  return { id: row.id, instanceId: row.approval_instance_id, stepId: row.approval_step_id ?? '', actorId: row.actor_user_id ?? '', action: row.decision === 'approved' ? 'approve' : 'reject', ...(row.comment ? { comment: row.comment } : {}), createdAt: iso(row.created_at) }
}

function mapExternalApprovalEvent(row: WorkflowEventRow): RecruitmentApprovalAuditRecord {
  const metadata = jsonObject(row.metadata)
  const decision = String(metadata.status ?? row.to_status ?? '').toLowerCase()
  const action: RecruitmentApprovalAuditRecord['action'] = row.event_type === 'dingtalk.approval.finished'
    ? (decision === 'approved' ? 'approve' : 'reject')
    : 'progress'
  const processInstanceId = typeof metadata.processInstanceId === 'string' ? metadata.processInstanceId : undefined
  const nodeName = typeof metadata.nodeName === 'string' ? metadata.nodeName : undefined
  const comment = row.reason?.trim() || (nodeName ? `钉钉审批节点：${nodeName}` : processInstanceId ? `钉钉审批实例：${processInstanceId}` : undefined)
  return { id: row.id, instanceId: '', stepId: '', actorId: row.actor_user_id ?? '', ...(row.actor_name ? { approver: row.actor_name } : {}), action, ...(comment ? { comment } : {}), createdAt: iso(row.created_at) }
}

export function createNormalizedRecruitingRepository(config: PoolConfig = poolConfigFromEnv(), options?: RepositoryOptions): NormalizedRecruitingRepository {
  return new NormalizedRecruitingRepository(config, options)
}

function isRepositoryPool(value: RepositoryPool | PoolConfig): value is RepositoryPool {
  return typeof (value as RepositoryPool).query === 'function' && typeof (value as RepositoryPool).connect === 'function'
}

export { Pool }
