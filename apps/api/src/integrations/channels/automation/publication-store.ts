import { randomUUID } from 'node:crypto'
import { parseChannelPublicationContent, type ChannelPublicationDraft, type SaveChannelPublicationDraft } from '@smartrecruit-pro/contracts'
import { organizationSchemaName } from '../../../db/tenant-context.js'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { normalizeChannelScope } from './scope.js'

export class ChannelPublicationError extends Error {
  constructor(readonly code: 'CHANNEL_PUBLICATION_INPUT_INVALID' | 'CHANNEL_PUBLICATION_CONFLICT' | 'CHANNEL_PUBLICATION_NOT_FOUND') { super(code) }
}
const fields = `d.id,d.connection_id AS "connectionId",d.job_id AS "jobId",d.source_hash AS "sourceHash",
 d.content,d.revision,d.updated_at AS "updatedAt",'draft' AS status`

export class ChannelPublicationStore {
  private readonly schema: string
  private readonly values: string[]
  constructor(private readonly pool: RepositoryPool, organizationId: string, ownerUserId: string) {
    const scope = normalizeChannelScope({ organizationId, ownerUserId, provider: 'boss', connectionId: randomUUID() })
    this.schema = organizationSchemaName(scope.organizationId)
    this.values = [scope.organizationId, scope.ownerUserId]
  }
  private id(value: string): string {
    return normalizeChannelScope({ organizationId: this.values[0]!, ownerUserId: this.values[1]!, provider: 'boss', connectionId: value }).connectionId
  }
  private get source(): string {
    return `${this.schema}.channel_browser_connections c
     JOIN public.organization_members m ON m.organization_id=c.organization_id AND m.user_id=c.owner_user_id
     JOIN public.users u ON u.id=m.user_id JOIN public.organizations o ON o.id=m.organization_id
     JOIN ${this.schema}.jobs j ON j.organization_id=c.organization_id AND j.id=$3`
  }
  private get allowed(): string {
    return `c.organization_id=$1 AND c.owner_user_id=$2 AND c.provider='boss'
     AND m.is_active AND m.ended_at IS NULL AND u.is_active AND public.organization_service_available(o.id)`
  }
  async list(jobId: string): Promise<ChannelPublicationDraft[]> {
    const result = await this.pool.query<ChannelPublicationDraft>(`SELECT ${fields} FROM ${this.source}
     JOIN ${this.schema}.channel_publication_drafts d ON d.organization_id=c.organization_id
      AND d.owner_user_id=c.owner_user_id AND d.connection_id=c.id AND d.job_id=j.id
     WHERE ${this.allowed} ORDER BY d.updated_at DESC,d.id`, [...this.values, this.id(jobId)])
    return result.rows
  }
  async save(jobId: string, input: SaveChannelPublicationDraft): Promise<ChannelPublicationDraft> {
    const job = this.id(jobId), connection = this.id(input.connectionId)
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0 || input.expectedRevision > 2147483646
      || !/^[a-f0-9]{64}$/.test(input.expectedSourceHash)) throw new ChannelPublicationError('CHANNEL_PUBLICATION_INPUT_INVALID')
    const content = parseChannelPublicationContent(input.content)
    const values = [...this.values, job, connection, input.expectedRevision, input.expectedSourceHash, JSON.stringify(content)]
    // Explicit create versus update: a vanished/stale draft must never be recreated by an old editor.
    const sql = input.expectedRevision === 0
      ? `INSERT INTO ${this.schema}.channel_publication_drafts AS d
       (organization_id,owner_user_id,connection_id,job_id,source_hash,content)
       SELECT c.organization_id,c.owner_user_id,c.id,j.id,$6,$7::jsonb FROM ${this.source}
       WHERE ${this.allowed} AND c.id=$4 AND c.status NOT IN ('disabled','running') AND $5::integer=0
       ON CONFLICT(organization_id,owner_user_id,connection_id,job_id) DO NOTHING RETURNING ${fields}`
      : `UPDATE ${this.schema}.channel_publication_drafts d SET source_hash=$6,content=$7::jsonb,
       revision=d.revision+1,updated_at=clock_timestamp() FROM ${this.source}
       WHERE ${this.allowed} AND c.id=$4 AND c.status NOT IN ('disabled','running')
        AND d.organization_id=c.organization_id AND d.owner_user_id=c.owner_user_id
        AND d.connection_id=c.id AND d.job_id=j.id AND d.revision=$5 RETURNING ${fields}`
    const result = await this.pool.query<ChannelPublicationDraft>(sql, values)
    if (result.rows[0]) return result.rows[0]
    const accessible = await this.pool.query(`SELECT c.id FROM ${this.source} WHERE ${this.allowed} AND c.id=$4`, values.slice(0, 4))
    throw new ChannelPublicationError(accessible.rows[0] ? 'CHANNEL_PUBLICATION_CONFLICT' : 'CHANNEL_PUBLICATION_NOT_FOUND')
  }
}
