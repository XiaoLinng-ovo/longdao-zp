import type { ChannelCandidateEvidence, ChannelConnectionScope, ChannelFilterPolicy } from '@smartrecruit-pro/contracts'
import { organizationSchemaName } from '../../../db/tenant-context.js'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { parseChannelFilterPolicy, screenChannelCandidate } from './filter-policy.js'
import { normalizeChannelScope } from './scope.js'

export interface ChannelJobBinding extends ChannelConnectionScope {
  id: string
  jobId: string
  externalJobId: string
  filterPolicy: ChannelFilterPolicy
}
type BindingRow = Pick<ChannelJobBinding, 'id' | 'jobId' | 'externalJobId' | 'filterPolicy'>
export class ChannelJobBindingError extends Error {
  constructor(readonly code: 'CHANNEL_JOB_BINDING_NOT_FOUND' | 'CHANNEL_JOB_BINDING_CONFLICT' | 'CHANNEL_JOB_BINDING_INPUT_INVALID') { super(code) }
}
const fields = 'b.id,b.job_id AS "jobId",b.external_job_id AS "externalJobId",b.filter_policy AS "filterPolicy"'
function externalId(value: string): string {
  if (typeof value !== 'string' || !value || value.length > 256 || value.trim() !== value || /[\s\x00-\x1f\x7f]/.test(value)) {
    throw new ChannelJobBindingError('CHANNEL_JOB_BINDING_INPUT_INVALID')
  }
  return value
}

// Internal adapter repository only. No public endpoint may assert that a platform publication occurred.
export class ChannelJobBindingStore {
  private readonly scope: ChannelConnectionScope
  private readonly schema: string
  constructor(private readonly pool: RepositoryPool, scope: ChannelConnectionScope) {
    this.scope = normalizeChannelScope(scope)
    this.schema = organizationSchemaName(this.scope.organizationId)
  }
  private values(): string[] {
    const s = this.scope
    return [s.organizationId, s.ownerUserId, s.connectionId, s.provider]
  }
  private get source(): string {
    return `${this.schema}.channel_browser_connections c
     JOIN public.organization_members m ON m.organization_id=c.organization_id AND m.user_id=c.owner_user_id
     JOIN public.users u ON u.id=m.user_id
     JOIN public.organizations o ON o.id=m.organization_id`
  }
  private get allowed(): string {
    return `c.organization_id=$1 AND c.owner_user_id=$2 AND c.id=$3 AND c.provider=$4
     AND c.status<>'disabled' AND m.is_active AND m.ended_at IS NULL AND u.is_active
     AND public.organization_service_available(o.id)`
  }
  async record(input: { jobId: string; externalJobId: string; filterPolicy: ChannelFilterPolicy }): Promise<ChannelJobBinding> {
    const id = externalId(input.externalJobId)
    const jobId = normalizeChannelScope({ ...this.scope, connectionId: input.jobId }).connectionId
    const policy = parseChannelFilterPolicy(input.filterPolicy)
    const result = await this.pool.query<BindingRow>(`INSERT INTO ${this.schema}.channel_job_bindings AS b
     (organization_id,owner_user_id,connection_id,job_id,external_job_id,filter_policy)
     SELECT c.organization_id,c.owner_user_id,c.id,j.id,$6,$7::jsonb FROM ${this.source}
     JOIN ${this.schema}.jobs j ON j.organization_id=c.organization_id AND j.id=$5
     WHERE ${this.allowed}
     ON CONFLICT(organization_id,connection_id,external_job_id) DO UPDATE SET external_job_id=excluded.external_job_id
      WHERE b.job_id=excluded.job_id AND b.owner_user_id=excluded.owner_user_id AND b.filter_policy=excluded.filter_policy
     RETURNING ${fields}`, [...this.values(), jobId, id, JSON.stringify(policy)])
    if (result.rows[0]) return { ...this.scope, ...result.rows[0] }
    // Do not leak another owner's binding or silently overwrite a job/policy snapshot.
    await this.resolve(id)
    throw new ChannelJobBindingError('CHANNEL_JOB_BINDING_CONFLICT')
  }
  async resolve(input: string): Promise<ChannelJobBinding> {
    const result = await this.pool.query<BindingRow>(`SELECT ${fields} FROM ${this.source}
     JOIN ${this.schema}.channel_job_bindings b ON c.organization_id=b.organization_id AND c.id=b.connection_id AND c.owner_user_id=b.owner_user_id
     JOIN ${this.schema}.jobs j ON j.id=b.job_id AND j.organization_id=b.organization_id
     WHERE ${this.allowed} AND b.external_job_id=$5`, [...this.values(), externalId(input)])
    if (!result.rows[0]) throw new ChannelJobBindingError('CHANNEL_JOB_BINDING_NOT_FOUND')
    return { ...this.scope, ...result.rows[0], filterPolicy: parseChannelFilterPolicy(result.rows[0].filterPolicy) }
  }
  async listForJob(jobId: string): Promise<string[]> {
    const result = await this.pool.query<{ externalJobId: string }>(`SELECT b.external_job_id AS "externalJobId" FROM ${this.source}
     JOIN ${this.schema}.channel_job_bindings b ON c.organization_id=b.organization_id AND c.id=b.connection_id AND c.owner_user_id=b.owner_user_id
     WHERE ${this.allowed} AND b.job_id=$5 ORDER BY b.created_at,b.id`, [...this.values(), jobId])
    return result.rows.map(row => row.externalJobId)
  }
  async removeForJob(jobId: string, externalJobId: string): Promise<void> {
    const result = await this.pool.query(`WITH available AS (
      SELECT c.id,c.organization_id,c.owner_user_id FROM ${this.source}
      WHERE ${this.allowed} AND c.status<>'running' FOR UPDATE OF c
      ) DELETE FROM ${this.schema}.channel_job_bindings b USING available c
      WHERE b.organization_id=c.organization_id AND b.connection_id=c.id AND b.owner_user_id=c.owner_user_id
      AND b.job_id=$5 AND b.external_job_id=$6 RETURNING b.id`, [...this.values(), jobId, externalId(externalJobId)])
    if (!result.rows.length) throw new ChannelJobBindingError('CHANNEL_JOB_BINDING_NOT_FOUND')
  }
  async assess(externalJobId: string, evidence: ChannelCandidateEvidence) {
    const binding = await this.resolve(externalJobId)
    const screening = screenChannelCandidate(binding.filterPolicy, evidence)
    return { binding, screening }
  }
}
