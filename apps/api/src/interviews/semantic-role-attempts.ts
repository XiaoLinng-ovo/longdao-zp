import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { RoleQueueClaim, PreparedRoleBatch } from './semantic-role-queue.js'
import { SEMANTIC_ROLE_PROMPT_VERSION, type SemanticRequestAudit, type SemanticRequestMetrics } from './semantic-role-review.js'

export class SemanticRoleAttempts {
  constructor(private readonly pool: Pool) {}

  observer(job: RoleQueueClaim, prepared: PreparedRoleBatch): SemanticRequestAudit {
    return {
      start: async ({ model, targetCount }) => {
        // Expired owners may have reached the provider; never report those calls as free or successful.
        await this.pool.query(`UPDATE interview_role_review_attempts SET status='outcome_unknown',error_code='interrupted',finished_at=clock_timestamp()
          WHERE session_id=$1::uuid AND claim<>$2::uuid AND status='started'
          AND EXISTS(SELECT 1 FROM interview_role_review_jobs j WHERE j.session_id=$1::uuid AND j.claim=$2::uuid AND j.generation=$3 AND j.status='processing')`, [job.sessionId, job.claim, job.generation])
        const id = randomUUID()
        const inserted = await this.pool.query(`INSERT INTO interview_role_review_attempts(id,session_id,batch_key,generation,claim,attempt,target_count,model,prompt_version)
          SELECT $1::uuid,$2::uuid,$3,$4,$5::uuid,$6,$7,$8,$9 WHERE EXISTS(
            SELECT 1 FROM interview_role_review_jobs WHERE session_id=$2::uuid AND claim=$5::uuid AND generation=$4 AND status='processing')`,
        [id, job.sessionId, prepared.batch!.key, job.generation, job.claim, prepared.attempts, targetCount, model.slice(0, 200), SEMANTIC_ROLE_PROMPT_VERSION])
        if (!inserted.rowCount) throw new Error('ROLE_REVIEW_LEASE_LOST')
        return id
      },
      finish: (id, metrics) => this.finish(id, metrics),
    }
  }

  private async finish(id: string, metrics: SemanticRequestMetrics): Promise<void> {
    try {
      await this.pool.query(`UPDATE interview_role_review_attempts SET status=$2,finished_at=clock_timestamp(),duration_ms=$3,
        http_status=$4,error_code=$5,retry_after_ms=$6,input_tokens=$7,output_tokens=$8 WHERE id=$1::uuid`,
      [id, metrics.status, metrics.durationMs, metrics.httpStatus ?? null, metrics.errorCode ?? null,
        metrics.retryAfterMs ?? null, metrics.inputTokens ?? null, metrics.outputTokens ?? null])
    } catch {
      // Do not repeat a paid successful request because its telemetry update failed.
      console.warn('[semantic-role-queue] attempt audit completion unavailable', { attemptId: id })
    }
  }
}
