import { randomUUID } from 'node:crypto'
import type { BrowserChannelProvider, ChannelBatchSlot, ChannelConnectionRecord, ChannelConnectionPage } from '@smartrecruit-pro/contracts'
import { organizationSchemaName } from '../../../db/tenant-context.js'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { channelBatchSlot } from './batch-plan.js'
import { normalizeChannelScope } from './scope.js'

export type { ChannelConnectionRecord } from '@smartrecruit-pro/contracts'

export class ChannelConnectionNotFoundError extends Error {
  readonly code = 'CHANNEL_CONNECTION_NOT_FOUND'
  constructor() { super('Channel connection not found') }
}

export class ChannelConnectionConflictError extends Error {
  readonly code = 'CHANNEL_CONNECTION_CONFLICT'
  constructor() { super('Connection changed or is running; refresh before retrying') }
}

export class ChannelConnectionHasHistoryError extends Error {
  readonly code = 'CHANNEL_CONNECTION_HAS_HISTORY'
}

// Legacy persisted needs_verification means a saved profile, not a platform challenge.
const fields = `id,organization_id AS "organizationId",owner_user_id AS "ownerUserId",provider,label,
 CASE WHEN status='needs_verification' THEN CASE WHEN credential_envelope IS NOT NULL
 THEN 'session_saved' ELSE 'login_required' END ELSE status END AS status,
 automation_enabled AS "automationEnabled",revision`
const activeMembership = `EXISTS(SELECT 1 FROM public.organization_members m
 JOIN public.users u ON u.id=m.user_id JOIN public.organizations o ON o.id=m.organization_id
 WHERE m.organization_id=$1 AND m.user_id=$2 AND m.is_active AND m.ended_at IS NULL
  AND u.is_active AND public.organization_service_available(o.id))`

// Construct only from authenticated scope; every query is schema-qualified and owner-filtered.
// This repository deliberately cannot mark a connection ready or opt it into automation.
export class ChannelFoundationStore {
  private readonly schema: string
  private readonly organizationId: string
  private readonly ownerUserId: string
  constructor(private readonly pool: RepositoryPool, organizationId: string, ownerUserId: string) {
    const scope = normalizeChannelScope({ organizationId, ownerUserId, connectionId: randomUUID(), provider: 'boss' })
    this.organizationId = scope.organizationId; this.ownerUserId = scope.ownerUserId
    this.schema = organizationSchemaName(scope.organizationId)
  }

  async createConnection(provider: BrowserChannelProvider, label: string, reuseBossCliBinding = false): Promise<ChannelConnectionRecord> {
    if (!['boss', 'liepin', '51job'].includes(provider) || typeof label !== 'string' || !label.trim() || label.trim().length > 80) {
      throw new Error('CHANNEL_CONNECTION_INPUT_INVALID')
    }
    if (provider === 'boss' && reuseBossCliBinding) {
      const bound = await this.pool.query<{ connection_id: string }>(`SELECT connection_id FROM public.channel_boss_cli_bindings
       WHERE organization_id=$1 AND owner_user_id=$2 AND ${activeMembership}`, [this.organizationId, this.ownerUserId])
      if (bound.rows[0]) return { ...await this.getConnection(bound.rows[0].connection_id), bossCliBound: true }
    }
    const result = await this.pool.query<ChannelConnectionRecord>(`INSERT INTO ${this.schema}.channel_browser_connections
     (organization_id,owner_user_id,provider,label)
     SELECT m.organization_id,m.user_id,$3,$4 FROM public.organization_members m
     JOIN public.users u ON u.id=m.user_id JOIN public.organizations o ON o.id=m.organization_id
     WHERE m.organization_id=$1 AND m.user_id=$2 AND m.is_active AND m.ended_at IS NULL
      AND u.is_active AND public.organization_service_available(o.id)
     RETURNING ${fields}`, [this.organizationId, this.ownerUserId, provider, label.trim()])
    if (!result.rows[0]) throw new ChannelConnectionNotFoundError()
    return result.rows[0]
  }

  async listConnections(limit = 50): Promise<ChannelConnectionRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('CHANNEL_CONNECTION_LIMIT_INVALID')
    return (await this.pool.query<ChannelConnectionRecord>(`SELECT ${fields} FROM ${this.schema}.channel_browser_connections
     WHERE organization_id=$1 AND owner_user_id=$2 AND ${activeMembership}
     ORDER BY created_at,id LIMIT $3`, [this.organizationId, this.ownerUserId, limit])).rows
  }

  async getConnection(id: string): Promise<ChannelConnectionRecord> {
    const scope = normalizeChannelScope({ organizationId: this.organizationId, ownerUserId: this.ownerUserId, provider: 'boss', connectionId: id })
    const result = await this.pool.query<ChannelConnectionRecord>(`SELECT ${fields} FROM ${this.schema}.channel_browser_connections
     WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND ${activeMembership}`, [this.organizationId, this.ownerUserId, scope.connectionId])
    if (!result.rows[0]) throw new ChannelConnectionNotFoundError()
    return result.rows[0]
  }

  async getBossCliConnection(): Promise<ChannelConnectionRecord> {
    const result = await this.pool.query<{ connection_id: string }>(`SELECT connection_id FROM public.channel_boss_cli_bindings
      WHERE organization_id=$1 AND owner_user_id=$2 AND ${activeMembership}`, [this.organizationId, this.ownerUserId])
    if (!result.rows[0]) throw new ChannelConnectionNotFoundError()
    return this.getConnection(result.rows[0].connection_id)
  }

  async listConnectionPage(limit = 20, after?: string, includeBossCliBinding = false): Promise<ChannelConnectionPage> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('CHANNEL_CONNECTION_LIMIT_INVALID')
    const cursor = after ? normalizeChannelScope({ organizationId: this.organizationId, ownerUserId: this.ownerUserId,
      provider: 'boss', connectionId: after }).connectionId : null
    const marker = includeBossCliBinding ? `,EXISTS(SELECT 1 FROM public.channel_boss_cli_bindings b
     WHERE b.organization_id=$1 AND b.owner_user_id=$2 AND b.connection_id=c.id) AS "bossCliBound"` : ''
    const result = await this.pool.query<ChannelConnectionRecord>(`SELECT ${fields}${marker},
     (${this.removable()}) AS "canDelete",
     (c.status='running' AND NOT EXISTS(SELECT 1 FROM public.channel_login_runtime_claims r
      WHERE r.organization_id=$1 AND r.owner_user_id=$2 AND r.connection_id=c.id
      AND r.state='active' AND r.expires_at>clock_timestamp())) AS "loginRecoveryRequired"
     FROM ${this.schema}.channel_browser_connections c
     WHERE organization_id=$1 AND owner_user_id=$2 AND ${activeMembership}
      AND ($3::uuid IS NULL OR id>$3::uuid) ORDER BY id LIMIT $4`,
    [this.organizationId, this.ownerUserId, cursor, limit + 1])
    const items = result.rows.slice(0, limit)
    return { items, nextCursor: result.rows.length > limit ? items.at(-1)!.id : null }
  }

  private removable(): string {
    const noReference = (table: string) => `NOT EXISTS(SELECT 1 FROM ${table} ref
      WHERE ref.organization_id=$1 AND ref.owner_user_id=$2 AND ref.connection_id=c.id)`
    return `c.status IN ('login_required','disabled') AND NOT c.automation_enabled
      AND c.credential_revision=0 AND c.credential_envelope IS NULL AND c.last_verified_at IS NULL
      AND ${['public.channel_login_runtime_claims', 'public.channel_boss_cli_bindings',
        ...['channel_batch_accounts','channel_job_bindings','channel_publication_drafts','channel_publication_executions']
          .map(name => `${this.schema}.${name}`)].map(noReference).join(' AND ')}`
  }

  async deleteUnusedConnection(id: string, expectedRevision: number): Promise<void> {
    const current = await this.getConnection(id)
    if (current.revision !== expectedRevision || current.status === 'running') throw new ChannelConnectionConflictError()
    // The admission mutex prevents a login reservation racing removal. Foreign keys guard concurrent business writes.
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(782336,1)')
      const result = await client.query(`DELETE FROM ${this.schema}.channel_browser_connections c
        WHERE c.organization_id=$1 AND c.owner_user_id=$2 AND c.id=$3 AND c.revision=$4
        AND ${activeMembership} AND ${this.removable()} RETURNING c.id`,
      [this.organizationId, this.ownerUserId, current.id, expectedRevision])
      if (!result.rows[0]) {
        const live = await client.query<{ revision: number; status: string }>(`SELECT revision,status FROM ${this.schema}.channel_browser_connections
          WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND ${activeMembership}`,
        [this.organizationId, this.ownerUserId, current.id])
        if (!live.rows[0]) throw new ChannelConnectionNotFoundError()
        if (live.rows[0].revision !== expectedRevision || live.rows[0].status === 'running') throw new ChannelConnectionConflictError()
        throw new ChannelConnectionHasHistoryError()
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      if ((error as { code?: string }).code === '23503') throw new ChannelConnectionHasHistoryError()
      throw error
    } finally { client.release() }
  }

  async updateConnection(id: string, expectedRevision: number,
    change: { kind: 'rename'; label: string } | { kind: 'disable' | 'enable' }): Promise<ChannelConnectionRecord> {
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) throw new Error('CHANNEL_CONNECTION_REVISION_INVALID')
    if (!['rename', 'disable', 'enable'].includes(change.kind)) throw new Error('CHANNEL_CONNECTION_INPUT_INVALID')
    if (change.kind === 'rename' && (typeof change.label !== 'string' || !change.label.trim() || change.label.trim().length > 80)) {
      throw new Error('CHANNEL_CONNECTION_INPUT_INVALID')
    }
    // Resolve ownership before reporting conflicts; another owner's UUID must always look absent.
    const current = await this.getConnection(id)
    if (current.revision !== expectedRevision || current.status === 'running'
      || (change.kind === 'enable' && current.status !== 'disabled')
      || (change.kind === 'disable' && current.status === 'disabled')) throw new ChannelConnectionConflictError()
    const result = await this.pool.query<ChannelConnectionRecord>(`UPDATE ${this.schema}.channel_browser_connections
     SET label=CASE WHEN $5='rename' THEN $6 ELSE label END,
      status=CASE WHEN $5='disable' THEN 'disabled' WHEN $5='enable' THEN 'login_required' ELSE status END,
      automation_enabled=CASE WHEN $5='rename' THEN automation_enabled ELSE false END,
      last_verified_at=CASE WHEN $5='enable' THEN NULL ELSE last_verified_at END,
      revision=revision+1,updated_at=clock_timestamp()
     WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND revision=$4 AND status<>'running'
      AND ${activeMembership}
      AND ($5<>'enable' OR status='disabled') AND ($5<>'disable' OR status<>'disabled')
     RETURNING ${fields}`, [this.organizationId, this.ownerUserId, current.id, expectedRevision, change.kind,
      change.kind === 'rename' ? change.label.trim() : null])
    if (!result.rows[0]) {
      await this.getConnection(id)
      throw new ChannelConnectionConflictError()
    }
    return result.rows[0]
  }

  async registerBatch(input: ChannelBatchSlot): Promise<{ id: string; accountCount: number }> {
    const slot = channelBatchSlot(input.businessDate, input.phase)
    if (input.timezone !== slot.timezone || input.startsAt !== slot.startsAt || input.dispatchUntil !== slot.dispatchUntil || input.cutoffAt !== slot.cutoffAt) {
      throw new Error('CHANNEL_BATCH_SLOT_INVALID')
    }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const permission = await client.query<{ allowed: boolean }>(`SELECT ${activeMembership} AS allowed`, [this.organizationId, this.ownerUserId])
      if (!permission.rows[0]?.allowed) throw new ChannelConnectionNotFoundError()
      const run = await client.query<{ id: string }>(`INSERT INTO ${this.schema}.channel_batch_runs
       (organization_id,business_date,phase,starts_at,dispatch_until,cutoff_at) VALUES($1,$2,$3,$4,$5,$6)
       ON CONFLICT(organization_id,business_date,phase) DO UPDATE SET business_date=excluded.business_date RETURNING id`,
      [this.organizationId, slot.businessDate, slot.phase, slot.startsAt, slot.dispatchUntil, slot.cutoffAt])
      const id = run.rows[0]!.id
      await client.query(`INSERT INTO ${this.schema}.channel_batch_accounts
       (organization_id,batch_id,connection_id,owner_user_id,connection_revision)
       SELECT c.organization_id,$3,c.id,c.owner_user_id,c.revision FROM ${this.schema}.channel_browser_connections c
       JOIN public.organization_members m ON m.organization_id=c.organization_id AND m.user_id=c.owner_user_id
       JOIN public.users u ON u.id=m.user_id JOIN public.organizations o ON o.id=c.organization_id
       WHERE c.organization_id=$1 AND c.owner_user_id=$2 AND c.automation_enabled
        AND c.status IN ('ready_idle','needs_verification') AND m.is_active AND m.ended_at IS NULL
        AND u.is_active AND public.organization_service_available(o.id)
        AND clock_timestamp()>=$4::timestamptz AND clock_timestamp()<$5::timestamptz
       ON CONFLICT(organization_id,batch_id,connection_id) DO NOTHING`,
      [this.organizationId, this.ownerUserId, id, slot.startsAt, slot.dispatchUntil])
      const count = await client.query<{ count: string }>(`SELECT count(*) AS count FROM ${this.schema}.channel_batch_accounts
       WHERE organization_id=$1 AND batch_id=$2 AND owner_user_id=$3`, [this.organizationId, id, this.ownerUserId])
      await client.query('COMMIT')
      return { id, accountCount: Number(count.rows[0]!.count) }
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }
}
