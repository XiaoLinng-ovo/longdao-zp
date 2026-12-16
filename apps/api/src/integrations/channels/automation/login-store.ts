import type { ChannelConnectionScope, ChannelCredentialEnvelope } from '@smartrecruit-pro/contracts'
import { organizationSchemaName } from '../../../db/tenant-context.js'
import type { RepositoryPool } from '../../../recruiting/repositories/types.js'
import { ChannelConnectionConflictError, ChannelConnectionNotFoundError } from './foundation-store.js'
import { normalizeChannelScope } from './scope.js'

export class ChannelLoginError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}
export interface LoginReservation {
  sessionId: string
  expiresAt: string
  credentialRevision: number
  credentialEnvelope: ChannelCredentialEnvelope | null
}
export interface ChannelLoginStore {
  acquire(scope: ChannelConnectionScope, expectedRevision: number, sessionId: string, runtimeId: string, capacity: number, cli?: boolean): Promise<LoginReservation>
  assertActive(scope: ChannelConnectionScope, sessionId: string, runtimeId: string): Promise<void>
  checkpoint(scope: ChannelConnectionScope, sessionId: string, runtimeId: string, previousRevision: number, envelope: ChannelCredentialEnvelope): Promise<void>
  finish(scope: ChannelConnectionScope, sessionId: string, runtimeId: string, envelope: ChannelCredentialEnvelope | null, loginVerified?: boolean, bindingKey?: string): Promise<void>
  recovery(scope: ChannelConnectionScope, sessionId: string, runtimeId: string): Promise<void>
  recoverStale?(scope: ChannelConnectionScope, expectedRevision: number, runtimeId: string): Promise<void>
  clearAccount?(scope: ChannelConnectionScope, sessionId: string, runtimeId: string): Promise<void>
}
const availableMember = `EXISTS(SELECT 1 FROM public.organization_members m
 JOIN public.users u ON u.id=m.user_id
 WHERE m.organization_id=$1 AND m.user_id=$2 AND m.is_active AND m.ended_at IS NULL
 AND u.is_active AND public.organization_service_available(m.organization_id))`

export class PostgresChannelLoginStore implements ChannelLoginStore {
  constructor(private readonly pool: RepositoryPool) {}
  async acquire(input: ChannelConnectionScope, expectedRevision: number, sessionId: string, runtimeId: string, capacity: number, cli = false): Promise<LoginReservation> {
    const scope = normalizeChannelScope(input), schema = organizationSchemaName(scope.organizationId)
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || !Number.isInteger(capacity) || capacity < 1 || capacity > 8) {
      throw new ChannelLoginError(400, 'CHANNEL_LOGIN_INPUT_INVALID', '登录参数无效')
    }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      // Short transaction mutex serializes global admission, not browser execution.
      await client.query('SELECT pg_advisory_xact_lock(782336,1)')
      const result = await client.query<{ status: string; revision: number; credentialRevision: number; credentialEnvelope: ChannelCredentialEnvelope | null }>(
        `SELECT status,revision,credential_revision AS "credentialRevision",credential_envelope AS "credentialEnvelope"
         FROM ${schema}.channel_browser_connections WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3
         AND provider=$4 AND ${availableMember} FOR UPDATE`, [scope.organizationId, scope.ownerUserId, scope.connectionId, scope.provider])
      const current = result.rows[0]
      if (!current) throw new ChannelConnectionNotFoundError()
      if (current.revision !== expectedRevision || current.status === 'running' || current.status === 'disabled') throw new ChannelConnectionConflictError()
      if (cli) {
        const bound = await client.query<{ connection_id: string }>(`SELECT connection_id FROM public.channel_boss_cli_bindings
         WHERE organization_id=$1 AND owner_user_id=$2`, [scope.organizationId, scope.ownerUserId])
        if (bound.rows[0] && bound.rows[0].connection_id !== scope.connectionId)
          throw new ChannelLoginError(409, 'BOSS_CLI_BINDING_CONFLICT', '当前企业的优渥用户已绑定其他 BOSS 连接，请使用原连接')
      }
      const free = await client.query<{ slot: number }>(`SELECT n AS slot FROM generate_series(1,$1::integer) n
       WHERE NOT EXISTS(SELECT 1 FROM public.channel_login_runtime_claims c WHERE c.slot=n) ORDER BY n LIMIT 1`, [capacity])
      if (!free.rows[0]) throw new ChannelLoginError(429, 'CHANNEL_LOGIN_CAPACITY', '登录窗口已满，请稍后重试')
      await client.query(`UPDATE ${schema}.channel_browser_connections SET status='running',revision=revision+1,
       automation_enabled=false,updated_at=clock_timestamp() WHERE id=$1`, [scope.connectionId])
      const reservation = await client.query<{ expiresAt: Date }>(`INSERT INTO public.channel_login_runtime_claims
       (slot,session_id,runtime_id,organization_id,owner_user_id,connection_id,connection_revision,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,clock_timestamp()+interval '10 minutes') RETURNING expires_at AS "expiresAt"`,
      [free.rows[0].slot, sessionId, runtimeId, scope.organizationId, scope.ownerUserId, scope.connectionId, expectedRevision + 1])
      await client.query('COMMIT')
      return { sessionId, expiresAt: reservation.rows[0]!.expiresAt.toISOString(),
        credentialRevision: current.credentialRevision, credentialEnvelope: current.credentialEnvelope }
    } catch (error) {
      await client.query('ROLLBACK')
      if ((error as { code?: string }).code === '23505') throw new ChannelConnectionConflictError()
      throw error
    } finally { client.release() }
  }

  async assertActive(input: ChannelConnectionScope, sessionId: string, runtimeId: string): Promise<void> {
    const scope = normalizeChannelScope(input)
    const schema = organizationSchemaName(scope.organizationId)
    const result = await this.pool.query(`SELECT 1 FROM public.channel_login_runtime_claims r
     JOIN ${schema}.channel_browser_connections c ON c.organization_id=r.organization_id AND c.id=r.connection_id
      AND c.owner_user_id=r.owner_user_id AND c.revision=r.connection_revision AND c.status='running' AND c.provider=$6
     WHERE r.organization_id=$1 AND r.owner_user_id=$2 AND r.connection_id=$3 AND r.session_id=$4 AND r.runtime_id=$5
     AND r.state='active' AND r.expires_at>clock_timestamp() AND ${availableMember}`,
    [scope.organizationId, scope.ownerUserId, scope.connectionId, sessionId, runtimeId, scope.provider])
    if (!result.rows[0]) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', '登录会话已失效或需人工恢复')
  }

  async checkpoint(input: ChannelConnectionScope, sessionId: string, runtimeId: string,
    previousRevision: number, envelope: ChannelCredentialEnvelope): Promise<void> {
    const scope = normalizeChannelScope(input), schema = organizationSchemaName(scope.organizationId)
    if (!Number.isSafeInteger(previousRevision) || previousRevision < 0 || envelope.revision !== previousRevision + 1) {
      throw new ChannelLoginError(409, 'CHANNEL_LOGIN_CHECKPOINT_INVALID', '登录状态版本无效')
    }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const claim = await client.query<{ connection_revision: number }>(`SELECT connection_revision FROM public.channel_login_runtime_claims
       WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3 AND session_id=$4 AND runtime_id=$5
       AND state='active' AND expires_at>clock_timestamp() FOR UPDATE`,
      [scope.organizationId, scope.ownerUserId, scope.connectionId, sessionId, runtimeId])
      if (!claim.rows[0]) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', '登录会话已失效或需人工恢复')
      const result = await client.query(`UPDATE ${schema}.channel_browser_connections SET
       credential_envelope=$6::jsonb,credential_revision=$7,updated_at=clock_timestamp()
       WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND provider=$4 AND revision=$5
       AND status='running' AND (credential_revision=$8 OR (credential_revision=$7 AND credential_envelope=$6::jsonb))
       AND ${availableMember} RETURNING id`,
      [scope.organizationId, scope.ownerUserId, scope.connectionId, scope.provider, claim.rows[0].connection_revision,
        JSON.stringify(envelope), envelope.revision, previousRevision])
      if (!result.rows[0]) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', '登录会话已变化，请重试')
      await client.query('COMMIT')
    } catch (error) { await client.query('ROLLBACK'); throw error }
    finally { client.release() }
  }

  async finish(input: ChannelConnectionScope, sessionId: string, runtimeId: string, envelope: ChannelCredentialEnvelope | null, loginVerified = false, bindingKey?: string): Promise<void> {
    const scope = normalizeChannelScope(input), schema = organizationSchemaName(scope.organizationId)
    const verified = envelope !== null && loginVerified === true
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const claim = await client.query<{ connection_revision: number }>(`DELETE FROM public.channel_login_runtime_claims
       WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3 AND session_id=$4 AND runtime_id=$5
       AND ($6::boolean=false OR (state='active' AND expires_at>clock_timestamp() AND ${availableMember}))
       RETURNING connection_revision`, [scope.organizationId, scope.ownerUserId, scope.connectionId, sessionId, runtimeId, envelope !== null])
      if (claim.rows[0]) {
        if (bindingKey !== undefined) {
          if (!verified || scope.provider !== 'boss' || !/^[a-f0-9]{64}$/u.test(bindingKey)) throw new Error('Invalid BOSS binding')
          const binding = await client.query(`INSERT INTO public.channel_boss_cli_bindings AS b
           (organization_id,owner_user_id,connection_id,account_key) VALUES($1,$2,$3,$4)
           ON CONFLICT (organization_id,owner_user_id) DO UPDATE SET account_key=EXCLUDED.account_key
           WHERE b.connection_id=EXCLUDED.connection_id AND b.account_key=EXCLUDED.account_key RETURNING connection_id`,
          [scope.organizationId, scope.ownerUserId, scope.connectionId, bindingKey])
          if (!binding.rows[0]) throw new ChannelLoginError(409, 'BOSS_CLI_BINDING_CONFLICT', '当前企业的优渥用户已绑定另一个 BOSS 连接或账号')
        }
        const updated = await client.query(`UPDATE ${schema}.channel_browser_connections SET
         status=CASE WHEN COALESCE($6::jsonb,credential_envelope) IS NULL THEN 'login_required'
          WHEN $7::boolean OR ($6::jsonb IS NULL AND last_verified_at IS NOT NULL) THEN 'ready_idle' ELSE 'needs_verification' END,
         last_verified_at=CASE WHEN $7::boolean THEN clock_timestamp()
          WHEN $6::jsonb IS NULL THEN last_verified_at ELSE NULL END,
         credential_revision=CASE WHEN $6::jsonb IS NULL THEN credential_revision ELSE $5 END,
         credential_envelope=COALESCE($6::jsonb,credential_envelope),automation_enabled=false,
         revision=revision+1,updated_at=clock_timestamp()
         WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND revision=$4 AND status='running'
         AND ($6::jsonb IS NULL OR credential_revision=$5-1) RETURNING id`,
        [scope.organizationId, scope.ownerUserId, scope.connectionId, claim.rows[0].connection_revision,
          envelope?.revision ?? null, envelope ? JSON.stringify(envelope) : null, verified])
        if (!updated.rows[0]) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', '登录会话已变化，不能保存')
      } else if (envelope) {
        const saved = await client.query(`SELECT id FROM ${schema}.channel_browser_connections
         WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND provider=$4
         AND credential_revision=$5 AND credential_envelope=$6::jsonb
         AND status=CASE WHEN $7::boolean THEN 'ready_idle' ELSE 'needs_verification' END
         AND (NOT $7::boolean OR last_verified_at IS NOT NULL)
         AND ${availableMember}`, [scope.organizationId, scope.ownerUserId, scope.connectionId, scope.provider,
          envelope.revision, JSON.stringify(envelope), verified])
        if (!saved.rows[0]) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', '登录会话已失效，不能保存')
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      if (bindingKey && (error as { code?: string }).code === '23505')
        throw new ChannelLoginError(409, 'BOSS_CLI_BINDING_CONFLICT', '该 BOSS 招聘账号已绑定到另一优渥用户')
      throw error
    }
    finally { client.release() }
  }

  async clearAccount(input: ChannelConnectionScope, sessionId: string, runtimeId: string): Promise<void> {
    const scope = normalizeChannelScope(input), schema = organizationSchemaName(scope.organizationId)
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const claim = await client.query<{ connection_revision: number }>(`DELETE FROM public.channel_login_runtime_claims
       WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3 AND session_id=$4 AND runtime_id=$5
       AND state='active' AND expires_at>clock_timestamp() RETURNING connection_revision`,
      [scope.organizationId, scope.ownerUserId, scope.connectionId, sessionId, runtimeId])
      if (!claim.rows[0]) throw new ChannelLoginError(409, 'CHANNEL_LOGIN_UNAVAILABLE', '登录会话已失效或需人工恢复')
      await client.query(`DELETE FROM public.channel_boss_cli_bindings
       WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3`,
      [scope.organizationId, scope.ownerUserId, scope.connectionId])
      const updated = await client.query(`UPDATE ${schema}.channel_browser_connections SET
       status='login_required',credential_revision=0,credential_envelope=NULL,last_verified_at=NULL,
       automation_enabled=false,revision=revision+1,updated_at=clock_timestamp()
       WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND provider=$4 AND revision=$5 AND status='running'
       RETURNING id`,
      [scope.organizationId, scope.ownerUserId, scope.connectionId, scope.provider, claim.rows[0].connection_revision])
      if (!updated.rows[0]) throw new ChannelConnectionConflictError()
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async recoverStale(input: ChannelConnectionScope, expectedRevision: number, runtimeId: string): Promise<void> {
    const scope = normalizeChannelScope(input), schema = organizationSchemaName(scope.organizationId)
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1 || typeof runtimeId !== 'string' || !runtimeId) {
      throw new ChannelLoginError(400, 'CHANNEL_LOGIN_INPUT_INVALID', '恢复参数无效')
    }
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(782336,1)')
      const connection = await client.query<{ status: string; revision: number }>(
        `SELECT status,revision FROM ${schema}.channel_browser_connections
         WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND provider=$4 AND ${availableMember} FOR UPDATE`,
        [scope.organizationId, scope.ownerUserId, scope.connectionId, scope.provider])
      const current = connection.rows[0]
      if (!current) throw new ChannelConnectionNotFoundError()
      if (current.revision !== expectedRevision || current.status !== 'running') throw new ChannelConnectionConflictError()
      const claim = await client.query<{ slot: number; runtimeId: string; state: string; expired: boolean }>(
        `SELECT slot,runtime_id AS "runtimeId",state,expires_at<=clock_timestamp() AS expired
         FROM public.channel_login_runtime_claims
         WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3 FOR UPDATE`,
        [scope.organizationId, scope.ownerUserId, scope.connectionId])
      const active = claim.rows[0]
      if (active && !active.expired && (active.state === 'active' || active.runtimeId === runtimeId)) {
        // Another runtime may still own a live BOSS child or browser, and this runtime
        // must not force-release a claim it created itself. Only a recovery claim left by
        // a previous runtime or an expired lease can be released here.
        throw new ChannelLoginError(409, 'CHANNEL_LOGIN_RECOVERY_NOT_ELIGIBLE', '当前登录会话仍可能在运行，暂不能强制释放')
      }
      if (active) {
        await client.query(`DELETE FROM public.channel_login_runtime_claims
         WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3 AND slot=$4`,
        [scope.organizationId, scope.ownerUserId, scope.connectionId, active.slot])
      }
      const updated = await client.query(`UPDATE ${schema}.channel_browser_connections SET
       status=CASE WHEN credential_envelope IS NULL THEN 'login_required'
        WHEN last_verified_at IS NOT NULL THEN 'ready_idle' ELSE 'needs_verification' END,
       automation_enabled=false,revision=revision+1,updated_at=clock_timestamp()
       WHERE organization_id=$1 AND owner_user_id=$2 AND id=$3 AND provider=$4 AND revision=$5 AND status='running'
       AND ${availableMember} RETURNING id`,
      [scope.organizationId, scope.ownerUserId, scope.connectionId, scope.provider, expectedRevision])
      if (!updated.rows[0]) throw new ChannelConnectionConflictError()
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  async recovery(input: ChannelConnectionScope, sessionId: string, runtimeId: string): Promise<void> {
    const scope = normalizeChannelScope(input)
    await this.pool.query(`UPDATE public.channel_login_runtime_claims SET state='recovery_required'
     WHERE organization_id=$1 AND owner_user_id=$2 AND connection_id=$3 AND session_id=$4 AND runtime_id=$5`,
    [scope.organizationId, scope.ownerUserId, scope.connectionId, sessionId, runtimeId])
  }
}
