import { createHash } from 'node:crypto'
import { SEMANTIC_ROLE_PROMPT_VERSION, semanticRoleLocked, type SemanticRoleTurn, type SemanticReviewOptions } from './semantic-role-review.js'

export interface RoleReviewBatch {
  key: string
  turns: SemanticRoleTurn[]
  context: NonNullable<SemanticReviewOptions['context']>
}

// Automatic conclusions must not become their own evidence or change cache keys.
function evidence(turn: SemanticRoleTurn): SemanticRoleTurn {
  const trusted = semanticRoleLocked(turn)
  return { id: turn.id, text: turn.text, speakerId: turn.speakerId, startMs: turn.startMs, endMs: turn.endMs,
    role: trusted ? turn.role : 'unknown', confidence: trusted ? 1 : .35,
    ...(trusted && turn.reasons ? { reasons: turn.reasons } : {}),
    ...(turn.speakerConfirmed ? { speakerConfirmed: true } : {}),
    ...(turn.audioSource ? { audioSource: turn.audioSource } : {}),
    ...(turn.speakerVerified !== undefined ? { speakerVerified: turn.speakerVerified } : {}),
    ...(turn.speakerMixed !== undefined ? { speakerMixed: turn.speakerMixed } : {}) }
}

function bounded(turns: SemanticRoleTurn[], seen: Set<string>, budget: { remaining: number }): SemanticRoleTurn[] {
  return turns.filter(turn => {
    if (seen.has(turn.id) || turn.text.length > budget.remaining) return false
    seen.add(turn.id); budget.remaining -= turn.text.length
    return true
  })
}

export function planRoleReview(turns: SemanticRoleTurn[], scope: 'live' | 'canonical', modelKey: string): RoleReviewBatch[] {
  const ordered = [...turns].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id)).map(evidence)
  const batches: RoleReviewBatch[] = []
  for (let offset = 0; offset < ordered.length;) {
    let end = offset, chars = 0
    while (end < ordered.length && end - offset < 8) {
      const next = ordered[end]!
      if (end > offset && chars + next.text.length > 6000) break
      chars += next.text.length; end++
    }
    const targets = ordered.slice(offset, end).filter(turn => !semanticRoleLocked(turn))
    if (targets.length) {
      const seen = new Set(targets.map(turn => turn.id)), budget = { remaining: 12_000 }
      const anchors = bounded(ordered.filter(semanticRoleLocked).slice(-12), seen, budget)
      const opening = bounded(ordered.slice(0, 8), seen, budget)
      const before = bounded(ordered.slice(Math.max(0, offset - 8), offset).reverse(), seen, budget).reverse()
      const after = bounded(ordered.slice(end, end + 4), seen, budget)
      const context = { opening, anchors, before, after }
      const key = createHash('sha256').update(JSON.stringify([scope, modelKey, SEMANTIC_ROLE_PROMPT_VERSION, targets, context])).digest('hex')
      batches.push({ key, turns: targets, context })
    }
    offset = end
  }
  return batches
}

export function roleInputFingerprint(turns: SemanticRoleTurn[], scope: 'live' | 'canonical'): string {
  return createHash('sha256').update(JSON.stringify([scope, turns.map(evidence)])).digest('hex')
}

export function roleSubrequestContext(batch: RoleReviewBatch, targets: SemanticRoleTurn[]): RoleReviewBatch['context'] {
  const seen = new Set(targets.map(turn => turn.id)), budget = { remaining: 12_000 }
  const anchors = bounded(batch.context.anchors ?? [], seen, budget)
  const opening = bounded(batch.context.opening ?? [], seen, budget)
  const before = bounded([...(batch.context.before ?? []), ...batch.turns.filter(turn => turn.endMs <= targets[0]!.startMs)].reverse(), seen, budget).reverse()
  const after = bounded([...batch.turns.filter(turn => turn.startMs >= targets.at(-1)!.endMs), ...(batch.context.after ?? [])], seen, budget)
  return { anchors, opening, before, after }
}
