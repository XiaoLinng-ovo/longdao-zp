import { randomUUID } from 'node:crypto'
import { CHANNEL_PUBLICATION_REPUBLISHABLE_STATES, type ChannelPublicationExecution, type ChannelPublicationExecutionState,
  type ChannelPublicationRepublishConfirmation, type ChannelPublicationSnapshot } from '@smartrecruit-pro/contracts'
import { organizationSchemaName } from '../../../db/tenant-context.js'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { ChannelLoginError } from './login-store.js'
import { normalizeChannelScope } from './scope.js'

const columns = `e.id,e.connection_id AS "connectionId",e.job_id AS "jobId",e.draft_revision AS "draftRevision",
 e.source_hash AS "sourceHash",e.session_id AS "sessionId",e.state,e.revision,e.snapshot,
 e.confirmation_digest AS "confirmationDigest",e.confirmation_expires_at AS "confirmationExpiresAt",e.reason,e.updated_at AS "updatedAt",
 e.superseded_at AS "supersededAt",e.boss_receipt_job_id AS "bossReceiptJobId"`
const conflict = () => new ChannelLoginError(409, 'CHANNEL_PUBLICATION_EXECUTION_CONFLICT', '发布任务已变化或结果待核对，请刷新，勿重复发布')
export interface ExecutionPatch {
  state: ChannelPublicationExecutionState; sessionId?: string; snapshot?: ChannelPublicationSnapshot
  confirmationDigest?: string; confirmationExpiresAt?: string; reason?: string; bossReceiptJobId?: string
}
export class ChannelPublicationExecutionStore {
  private readonly schema: string
  constructor(private readonly pool: RepositoryPool, private readonly organizationId: string, private readonly ownerUserId: string) {
    const scope = normalizeChannelScope({ organizationId, ownerUserId, provider: 'boss', connectionId: randomUUID() })
    this.schema = organizationSchemaName(scope.organizationId)
  }
  private get allowed(): string {
    return `EXISTS(SELECT 1 FROM public.organization_members m JOIN public.users u ON u.id=m.user_id
     WHERE m.organization_id=$1 AND m.user_id=$2 AND m.is_active AND m.ended_at IS NULL AND u.is_active
     AND public.organization_service_available(m.organization_id))`
  }
  async list(jobId: string): Promise<ChannelPublicationExecution[]> {
    return (await this.pool.query<ChannelPublicationExecution>(`SELECT ${columns} FROM ${this.schema}.channel_publication_executions e
     WHERE e.organization_id=$1 AND e.owner_user_id=$2 AND e.job_id=$3 AND ${this.allowed}
     ORDER BY (e.superseded_at IS NULL AND e.state NOT IN ('failed','cancelled')) DESC,e.created_at DESC,e.id DESC LIMIT 100`,
    [this.organizationId, this.ownerUserId, jobId])).rows
  }
  async get(jobId: string, id: string): Promise<ChannelPublicationExecution> {
    const result = await this.pool.query<ChannelPublicationExecution>(`SELECT ${columns} FROM ${this.schema}.channel_publication_executions e
     WHERE e.organization_id=$1 AND e.owner_user_id=$2 AND e.job_id=$3 AND e.id=$4 AND ${this.allowed}`,
    [this.organizationId, this.ownerUserId, jobId, id])
    if (!result.rows[0]) throw new ChannelLoginError(404, 'CHANNEL_PUBLICATION_EXECUTION_NOT_FOUND', '发布任务不存在或无权访问')
    return result.rows[0]
  }
  async isDesktopReleased(connectionId: string): Promise<boolean> {
    const result = await this.pool.query(`SELECT 1 FROM ${this.schema}.channel_browser_connections c
     WHERE c.organization_id=$1 AND c.owner_user_id=$2 AND c.id=$3 AND c.provider='boss'
     AND c.status<>'running' AND ${this.allowed}
     AND NOT EXISTS(SELECT 1 FROM public.channel_login_runtime_claims r
      WHERE r.organization_id=$1 AND r.owner_user_id=$2 AND r.connection_id=c.id)`,
    [this.organizationId, this.ownerUserId, connectionId])
    return !!result.rows[0]
  }
  async restoreSuperseded(jobId: string, id: string, revision: number): Promise<void> {
    await this.pool.query(`UPDATE ${this.schema}.channel_publication_executions e SET
      superseded_at=NULL,revision=e.revision+1,updated_at=clock_timestamp()
      WHERE e.organization_id=$1 AND e.owner_user_id=$2 AND e.job_id=$3 AND e.id=$4
      AND e.revision=$5 AND e.superseded_at IS NOT NULL AND e.state=ANY($6::text[]) AND ${this.allowed}`,
    [this.organizationId, this.ownerUserId, jobId, id, revision, CHANNEL_PUBLICATION_REPUBLISHABLE_STATES])
  }
  async create(jobId: string, connectionId: string, draftRevision: number, sourceHash: string, connectionRevision: number,
    previous?: ChannelPublicationRepublishConfirmation, cli = false): Promise<ChannelPublicationExecution> {
    const client = previous ? await this.pool.connect() : undefined
    let broken = false
    try {
      if (client && previous) {
        if (previous.platformChecked !== true) throw conflict()
        await client.query('BEGIN')
        const superseded = await client.query(`UPDATE ${this.schema}.channel_publication_executions e SET
         superseded_at=clock_timestamp(),revision=revision+1
         WHERE e.organization_id=$1 AND e.owner_user_id=$2 AND e.job_id=$3 AND e.connection_id=$4
         AND e.id=$5 AND e.revision=$6 AND e.superseded_at IS NULL AND e.state=ANY($7::text[]) AND ${this.allowed} RETURNING e.id`,
        [this.organizationId, this.ownerUserId, jobId, connectionId, previous.id, previous.revision,
          CHANNEL_PUBLICATION_REPUBLISHABLE_STATES.filter(state => !cli || state !== 'unknown')])
        if (superseded.rows.length !== 1) throw conflict()
      }
      const result = await (client ?? this.pool).query<ChannelPublicationExecution>(`INSERT INTO ${this.schema}.channel_publication_executions AS e
       (organization_id,owner_user_id,connection_id,job_id,draft_revision,source_hash,session_id)
       SELECT $1,$2,c.id,d.job_id,d.revision,d.source_hash,gen_random_uuid() FROM ${this.schema}.channel_browser_connections c
       JOIN ${this.schema}.channel_publication_drafts d ON d.organization_id=c.organization_id AND d.owner_user_id=c.owner_user_id AND d.connection_id=c.id
       WHERE c.organization_id=$1 AND c.owner_user_id=$2 AND c.id=$4 AND c.provider='boss' AND c.status NOT IN ('disabled','running')
       AND c.revision=$7 AND d.job_id=$3 AND d.revision=$5 AND d.source_hash=$6 AND ${this.allowed}
       AND NOT EXISTS(SELECT 1 FROM public.channel_login_runtime_claims r WHERE r.organization_id=$1 AND r.owner_user_id=$2 AND r.connection_id=c.id)
       AND (NOT $8::boolean OR (
        EXISTS(SELECT 1 FROM public.channel_boss_cli_bindings b WHERE b.organization_id=$1 AND b.owner_user_id=$2 AND b.connection_id=c.id)
        AND NOT EXISTS(SELECT 1 FROM ${this.schema}.channel_publication_executions u
         WHERE u.organization_id=$1 AND u.job_id=$3 AND u.state IN ('submitting','unknown'))))
       RETURNING ${columns}`,
      [this.organizationId, this.ownerUserId, jobId, connectionId, draftRevision, sourceHash, connectionRevision, cli])
      if (!result.rows[0]) throw conflict()
      await client?.query('COMMIT')
      return result.rows[0]
    } catch (error) {
      if (client) try { await client.query('ROLLBACK') } catch { broken = true }
      if ((error as { code?: string }).code === '23505') throw conflict()
      throw error
    } finally { client?.release(broken) }
  }
  async transition(jobId: string, id: string, revision: number, from: ChannelPublicationExecutionState[], patch: ExecutionPatch,
    confirmDigest?: string): Promise<ChannelPublicationExecution> {
    const confirming = patch.state === 'submitting'
    const result = await this.pool.query<ChannelPublicationExecution>(`UPDATE ${this.schema}.channel_publication_executions e SET
     state=$6,revision=e.revision+1,session_id=COALESCE($7::uuid,e.session_id),snapshot=COALESCE($8::jsonb,e.snapshot),
     confirmation_digest=$9,confirmation_expires_at=CASE WHEN $9::text IS NULL THEN NULL
      ELSE LEAST(clock_timestamp()+interval '120 seconds',$14::timestamptz) END,
     boss_receipt_job_id=COALESCE($15,e.boss_receipt_job_id),
     reason=$10,updated_at=clock_timestamp()
     WHERE e.organization_id=$1 AND e.owner_user_id=$2 AND e.job_id=$3 AND e.id=$4 AND e.revision=$5
     AND e.state=ANY($11::text[]) AND e.superseded_at IS NULL AND ${this.allowed}
     AND ($12::boolean=false OR (e.confirmation_digest=$13 AND e.confirmation_expires_at>clock_timestamp()
       AND EXISTS(SELECT 1 FROM ${this.schema}.channel_publication_drafts d
        WHERE d.organization_id=$1 AND d.owner_user_id=$2 AND d.job_id=$3 AND d.connection_id=e.connection_id
        AND d.revision=e.draft_revision AND d.source_hash=e.source_hash)
       AND EXISTS(SELECT 1 FROM public.channel_login_runtime_claims r JOIN ${this.schema}.channel_browser_connections c
        ON c.id=r.connection_id AND c.organization_id=r.organization_id AND c.owner_user_id=r.owner_user_id
        WHERE r.organization_id=$1 AND r.owner_user_id=$2 AND r.connection_id=e.connection_id AND r.session_id=e.session_id
        AND r.state='active' AND r.expires_at>clock_timestamp() AND c.status='running' AND c.revision=r.connection_revision)))
     RETURNING ${columns}`, [this.organizationId, this.ownerUserId, jobId, id, revision, patch.state, patch.sessionId ?? null,
      patch.snapshot ? JSON.stringify(patch.snapshot) : null, patch.confirmationDigest ?? null, patch.reason ?? '', from, confirming, confirmDigest ?? null,
      patch.confirmationExpiresAt ?? null, patch.bossReceiptJobId ?? null])
    if (!result.rows[0]) throw conflict()
    return result.rows[0]
  }
}
