import { createHash } from 'node:crypto'
import { roleEvidence, roleInputFingerprint, type RoleReviewBatch } from './semantic-role-plan.js'
import { semanticRoleLocked, SEMANTIC_ROLE_PROMPT_VERSION, type SemanticRoleTurn } from './semantic-role-review.js'

export interface FrozenRoleBatch extends RoleReviewBatch {
  scope: 'live' | 'canonical'
  model: string
  round: 0 | 1
  beforeIds: string[]
  memberIds?: string[]
  legacy?: boolean
}
export interface StoredRoleBatch {
  batch_key: string; active: boolean; status: string; target_ids: string[]; attempts: number
  results: SemanticRoleTurn[]; available_at: string; plan: FrozenRoleBatch | null
}
export interface IncrementalRolePlan {
  rows: StoredRoleBatch[]
  waitUntil?: number
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const same = (a: SemanticRoleTurn, b: SemanticRoleTurn) => roleInputFingerprint([a], 'live') === roleInputFingerprint([b], 'live')
const ordered = (turns: SemanticRoleTurn[]) => [...turns].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || a.id.localeCompare(b.id))
function bounded(turns: SemanticRoleTurn[]): SemanticRoleTurn[] {
  let remaining = 12_000
  return turns.filter(turn => { if (turn.text.length > remaining) return false; remaining -= turn.text.length; return true })
}
function freeze(all: SemanticRoleTurn[], targets: SemanticRoleTurn[], scope: FrozenRoleBatch['scope'], model: string, round: 0 | 1): FrozenRoleBatch {
  const first = all.findIndex(turn => turn.id === targets[0]!.id)
  const beforeWindow = all.slice(Math.max(0, first - 8), first)
  const last = all.findIndex(turn => turn.id === targets.at(-1)!.id)
  const after = round ? bounded(all.slice(last + 1, last + 4)) : []
  const before = bounded([...beforeWindow].reverse()).reverse()
  const context = { opening: [], anchors: [], before, after }
  const beforeIds = beforeWindow.map(turn => turn.id)
  const memberIds = all.slice(first, last + 1).map(turn => turn.id)
  return { key: hash(['incremental-v1', scope, model, SEMANTIC_ROLE_PROMPT_VERSION, round, targets, context, beforeIds, memberIds]),
    scope, model, round, turns: targets, context, beforeIds, memberIds }
}
function canonicalCheckpoint(row: StoredRoleBatch, all: SemanticRoleTurn[]): StoredRoleBatch | undefined {
  const plan = row.plan
  if (!plan || plan.scope !== 'live' || plan.legacy) return undefined
  const remap = new Map<string, SemanticRoleTurn>()
  for (const dependency of [...plan.turns, ...Object.values(plan.context).flat()]) {
    const matches = all.filter(turn => (turn.id === dependency.id
      || (turn as SemanticRoleTurn & { evidenceIds?: string[] }).evidenceIds?.includes('live:' + dependency.id))
      && same({ ...dependency, id: turn.id }, turn))
    if (matches.length !== 1) return undefined
    remap.set(dependency.id, matches[0]!)
  }
  if ([...plan.beforeIds, ...(plan.memberIds ?? [])].some(id => !remap.has(id))) return undefined
  const targets = plan.turns.map(turn => remap.get(turn.id)!), context = Object.fromEntries(
    Object.entries(plan.context).map(([key, turns]) => [key, turns.map(turn => remap.get(turn.id)!)])) as RoleReviewBatch['context']
  const beforeIds = plan.beforeIds.map(id => remap.get(id)!.id)
  const memberIds = plan.memberIds?.map(id => remap.get(id)!.id)
  const key = hash(['canonical-reuse-v1', plan.key, targets, context, beforeIds])
  const converted: FrozenRoleBatch = { ...plan, key, scope: 'canonical', turns: targets.map(roleEvidence),
    context: Object.fromEntries(Object.entries(context).map(([key, turns]) => [key, turns.map(roleEvidence)])) as RoleReviewBatch['context'], beforeIds,
    ...(memberIds ? { memberIds } : {}) }
  return { ...row, batch_key: key, plan: converted, target_ids: targets.map(turn => turn.id),
    results: row.results.flatMap(turn => remap.has(turn.id) ? [{ ...turn, id: remap.get(turn.id)!.id }] : []) }
}
export function frozenRoleBatchValid(plan: FrozenRoleBatch, turns: SemanticRoleTurn[], scope: FrozenRoleBatch['scope']): boolean {
  if (scope !== plan.scope) return false
  const all = ordered(turns).map(roleEvidence), byId = new Map(all.map(turn => [turn.id, turn]))
  const dependencies = [...plan.turns, ...Object.values(plan.context).flat()]
  if (!dependencies.every(turn => byId.has(turn.id) && same(turn, byId.get(turn.id)!))) return false
  const first = all.findIndex(turn => turn.id === plan.turns[0]!.id)
  const last = all.findIndex(turn => turn.id === plan.turns.at(-1)!.id)
  // Frozen target membership survives appends; an inserted local predecessor is a real dependency change.
  return plan.legacy === true || JSON.stringify(all.slice(Math.max(0, first - 8), first).map(turn => turn.id)) === JSON.stringify(plan.beforeIds)
    && (!plan.memberIds || JSON.stringify(all.slice(first, last + 1).map(turn => turn.id)) === JSON.stringify(plan.memberIds))
}

export function reconcileRoleBatches(turns: SemanticRoleTurn[], scope: FrozenRoleBatch['scope'], modelKey: string,
  stored: StoredRoleBatch[], options: { flush: boolean; now: number; queuedAt?: Record<string, number> }): IncrementalRolePlan {
  const raw = ordered(turns), all = raw.map(roleEvidence), byId = new Map(all.map(turn => [turn.id, turn])), model = hash(modelKey)
  const retained: StoredRoleBatch[] = []
  for (let row of stored.filter(row => row.active)) {
    if (scope === 'canonical' && row.plan?.scope === 'live') {
      const converted = canonicalCheckpoint(row, raw)
      if (!converted) continue
      row = converted
    }
    let plan = row.plan
    if (!plan) {
      // Legacy checkpoints lack a frozen context. Adopt only still-identical target evidence; never invent past dependencies.
      const targets = row.target_ids.map(id => byId.get(id)).filter((turn): turn is SemanticRoleTurn => !!turn && !semanticRoleLocked(turn))
      if (!targets.length || targets.length !== row.target_ids.length || row.results.some(result => result.text !== undefined && (!byId.has(result.id) || !same(result, byId.get(result.id)!)))) continue
      plan = { ...freeze(all, targets, scope, model, 0), key: row.batch_key, legacy: true }
    }
    if (plan.model === model && frozenRoleBatchValid(plan, all, scope)) retained.push({ ...row, plan })
  }
  const covered = new Set(retained.flatMap(row => row.target_ids))
  const pending = all.filter(turn => !semanticRoleLocked(turn) && !covered.has(turn.id))
  let waitUntil: number | undefined
  for (let offset = 0; offset < pending.length;) {
    let end = offset, chars = 0
    while (end < pending.length && end - offset < 8) {
      const turn = pending[end]!
      if (end > offset && chars + turn.text.length > 6000) break
      chars += turn.text.length; end++
    }
    const targets = pending.slice(offset, end)
    const deadline = Math.min(...targets.map(turn => options.queuedAt?.[turn.id] ?? options.now)) + 10_000
    if (!options.flush && targets.length < 5 && chars < 6000 && end === pending.length && deadline > options.now) {
      waitUntil = deadline; break
    }
    const plan = freeze(all, targets, scope, model, 0)
    retained.push({ batch_key: plan.key, plan, active: true, status: 'pending', target_ids: targets.map(turn => turn.id),
      attempts: 0, results: [], available_at: new Date(options.now).toISOString() })
    offset = end
  }
  // Only the latest four utterances may receive one semantic follow-up. Technical retries keep their own cap.
  const tailIds = new Set(all.slice(-4).map(turn => turn.id))
  const refined = new Set([...retained, ...stored].filter(row => row.plan?.round === 1 && row.plan.model === model && row.plan.scope === scope)
    .flatMap(row => row.plan!.turns.filter(turn => byId.has(turn.id) && same(turn, byId.get(turn.id)!)).map(turn => turn.id)))
  const uncertain = retained.filter(row => row.plan?.round === 0 && row.status === 'succeeded').flatMap(row => row.results)
    .filter(turn => turn.role === 'unknown' && turn.roleReview && !turn.roleReview.failure && tailIds.has(turn.id) && !refined.has(turn.id))
  for (const turn of uncertain) {
    const index = all.findIndex(item => item.id === turn.id), after = all.slice(index + 1)
    if (after.length < (options.flush ? 1 : 3) || all.at(-1)!.endMs - turn.endMs > 60_000 || !byId.has(turn.id)) continue
    const plan = freeze(all, [byId.get(turn.id)!], scope, model, 1)
    retained.push({ batch_key: plan.key, plan, active: true, status: 'pending', target_ids: [turn.id], attempts: 0,
      results: [], available_at: new Date(options.now).toISOString() })
  }
  return { rows: retained, ...(waitUntil !== undefined ? { waitUntil } : {}) }
}
