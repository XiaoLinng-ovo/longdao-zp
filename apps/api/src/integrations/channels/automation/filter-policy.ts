import { CHANNEL_EDUCATION_LEVELS } from '@smartrecruit-pro/contracts'
import type {
  ChannelCandidateEvidence, ChannelEvidence, ChannelFilterPolicy,
  ChannelScreeningCheck, ChannelScreeningDecision, ChannelScreeningResult,
} from '@smartrecruit-pro/contracts'

export class ChannelPolicyValidationError extends Error {
  readonly code = 'CHANNEL_POLICY_INVALID'
  constructor() { super('Invalid channel screening policy or evidence') }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChannelPolicyValidationError()
  return value as Record<string, unknown>
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new ChannelPolicyValidationError()
}

function months(value: unknown): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 1200) throw new ChannelPolicyValidationError()
}

export function parseChannelFilterPolicy(input: unknown): ChannelFilterPolicy {
  const value = object(input)
  onlyKeys(value, ['version', 'experience', 'minimumEducation'])
  if (!Number.isSafeInteger(value.version) || (value.version as number) < 1) throw new ChannelPolicyValidationError()
  const experience = object(value.experience)
  if (experience.kind === 'any' || experience.kind === 'graduate') {
    onlyKeys(experience, ['kind'])
  } else if (experience.kind === 'minimum' || experience.kind === 'range') {
    onlyKeys(experience, experience.kind === 'range' ? ['kind', 'minimumMonths', 'maximumMonths'] : ['kind', 'minimumMonths'])
    months(experience.minimumMonths)
    if (experience.kind === 'range') {
      months(experience.maximumMonths)
      if (experience.maximumMonths < experience.minimumMonths) throw new ChannelPolicyValidationError()
    }
  } else throw new ChannelPolicyValidationError()
  if (value.minimumEducation !== null && !CHANNEL_EDUCATION_LEVELS.includes(value.minimumEducation as never)) {
    throw new ChannelPolicyValidationError()
  }
  return structuredClone(value) as unknown as ChannelFilterPolicy
}

function validateEvidence<T>(evidence: ChannelEvidence<T>, validate: (value: T) => void): void {
  const entry = object(evidence)
  if (typeof entry.source !== 'string' || !entry.source.trim() || entry.source.length > 1000) throw new ChannelPolicyValidationError()
  if (entry.state === 'known') {
    onlyKeys(entry, ['state', 'value', 'source'])
    validate(entry.value as T)
  } else if (entry.state === 'unknown' || entry.state === 'conflict') {
    onlyKeys(entry, ['state', 'source'])
  } else throw new ChannelPolicyValidationError()
}

function uncertain(evidence: ChannelEvidence<unknown>): ChannelScreeningCheck | undefined {
  return evidence.state === 'known' ? undefined : { decision: 'needs_review', reason: evidence.state, source: evidence.source }
}

const unrestricted = (): ChannelScreeningCheck => ({ decision: 'eligible', reason: 'unrestricted', source: null })

function checkExperience(policy: ChannelFilterPolicy, candidate: ChannelCandidateEvidence): ChannelScreeningCheck {
  const requirement = policy.experience
  if (requirement.kind === 'any') return unrestricted()
  if (requirement.kind === 'graduate') {
    const evidence = candidate.graduate
    const missing = uncertain(evidence)
    if (missing) return missing
    if (evidence.state !== 'known') throw new ChannelPolicyValidationError()
    return { decision: evidence.value ? 'eligible' : 'ineligible', reason: evidence.value ? 'meets_requirement' : 'not_graduate', source: evidence.source }
  }
  const evidence = candidate.experience
  const missing = uncertain(evidence)
  if (missing) return missing
  if (evidence.state !== 'known') throw new ChannelPolicyValidationError()
  const { minimumMonths: lower, maximumMonths: upper } = evidence.value
  let decision: ChannelScreeningDecision = 'eligible'
  let reason: ChannelScreeningCheck['reason'] = 'meets_requirement'
  if (upper !== null && upper < requirement.minimumMonths) {
    decision = 'ineligible'; reason = 'below_requirement'
  } else if (requirement.kind === 'range' && lower > requirement.maximumMonths) {
    decision = 'ineligible'; reason = 'above_requirement'
  } else if (lower < requirement.minimumMonths || (requirement.kind === 'range' && (upper === null || upper > requirement.maximumMonths))) {
    decision = 'needs_review'; reason = 'uncertain_boundary'
  }
  return { decision, reason, source: evidence.source }
}

function checkEducation(policy: ChannelFilterPolicy, candidate: ChannelCandidateEvidence): ChannelScreeningCheck {
  if (policy.minimumEducation === null) return unrestricted()
  const evidence = candidate.education
  const missing = uncertain(evidence)
  if (missing) return missing
  if (evidence.state !== 'known') throw new ChannelPolicyValidationError()
  if (!evidence.value.completed) return { decision: 'needs_review', reason: 'education_not_completed', source: evidence.source }
  const sufficient = CHANNEL_EDUCATION_LEVELS.indexOf(evidence.value.level) >= CHANNEL_EDUCATION_LEVELS.indexOf(policy.minimumEducation)
  return { decision: sufficient ? 'eligible' : 'ineligible', reason: sufficient ? 'meets_requirement' : 'below_requirement', source: evidence.source }
}

export function screenChannelCandidate(input: unknown, candidate: ChannelCandidateEvidence): ChannelScreeningResult {
  const policy = parseChannelFilterPolicy(input)
  object(candidate)
  validateEvidence(candidate.experience, value => {
    const entry = object(value)
    onlyKeys(entry, ['minimumMonths', 'maximumMonths'])
    months(entry.minimumMonths)
    if (entry.maximumMonths !== null) {
      months(entry.maximumMonths)
      if (entry.maximumMonths < entry.minimumMonths) throw new ChannelPolicyValidationError()
    }
  })
  validateEvidence(candidate.graduate, value => { if (typeof value !== 'boolean') throw new ChannelPolicyValidationError() })
  validateEvidence(candidate.education, value => {
    const entry = object(value)
    onlyKeys(entry, ['level', 'completed'])
    if (!CHANNEL_EDUCATION_LEVELS.includes(entry.level as never) || typeof entry.completed !== 'boolean') throw new ChannelPolicyValidationError()
  })
  const experience = checkExperience(policy, candidate)
  const education = checkEducation(policy, candidate)
  const checks = [experience.decision, education.decision]
  const decision = checks.includes('ineligible') ? 'ineligible' : checks.includes('needs_review') ? 'needs_review' : 'eligible'
  return { policyVersion: policy.version, decision, experience, education }
}
