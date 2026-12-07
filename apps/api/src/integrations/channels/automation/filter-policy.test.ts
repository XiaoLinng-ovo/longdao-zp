import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ChannelCandidateEvidence, ChannelFilterPolicy, ChannelEvidence } from '@smartrecruit-pro/contracts'
import { parseChannelFilterPolicy, screenChannelCandidate, ChannelPolicyValidationError } from './filter-policy.js'

const known = <T>(value: T): ChannelEvidence<T> => ({ state: 'known', value, source: 'attachment:fixture:v1' })
const unknown = { state: 'unknown', source: 'online:missing' } as const
const policy: ChannelFilterPolicy = { version: 1, experience: { kind: 'minimum', minimumMonths: 36 }, minimumEducation: 'bachelor' }
function candidate(months = 48): ChannelCandidateEvidence {
  return { experience: known({ minimumMonths: months, maximumMonths: months }), graduate: unknown,
    education: known({ level: 'bachelor', completed: true }) }
}

describe('channel experience and education hard screening', () => {
  it('accepts the exact minimum and preserves evidence and policy version', () => {
    const result = screenChannelCandidate({ ...policy, version: 7 }, candidate(36))
    assert.equal(result.decision, 'eligible'); assert.equal(result.policyVersion, 7)
    assert.equal(result.experience.source, 'attachment:fixture:v1')
  })
  it('does not reject experience above a minimum-only requirement', () => {
    assert.equal(screenChannelCandidate(policy, candidate(120)).decision, 'eligible')
  })
  it('rejects an explicit shortfall', () => {
    const result = screenChannelCandidate(policy, candidate(35))
    assert.equal(result.decision, 'ineligible'); assert.equal(result.experience.reason, 'below_requirement')
  })
  it('treats an approximate range spanning the threshold as uncertain', () => {
    assert.equal(screenChannelCandidate(policy, { ...candidate(), experience: known({ minimumMonths: 30, maximumMonths: 42 }) }).decision, 'needs_review')
  })
  it('accepts an open upper bound when the lower bound meets a minimum', () => {
    assert.equal(screenChannelCandidate(policy, { ...candidate(), experience: known({ minimumMonths: 36, maximumMonths: null }) }).decision, 'eligible')
  })
  it('requires full containment in an explicitly strict range', () => {
    const strict = { ...policy, experience: { kind: 'range', minimumMonths: 36, maximumMonths: 60 } }
    assert.equal(screenChannelCandidate(strict, candidate(60)).decision, 'eligible')
    assert.equal(screenChannelCandidate(strict, candidate(61)).experience.reason, 'above_requirement')
    assert.equal(screenChannelCandidate(strict, { ...candidate(), experience: known({ minimumMonths: 48, maximumMonths: 72 }) }).decision, 'needs_review')
    assert.equal(screenChannelCandidate(strict, { ...candidate(), experience: known({ minimumMonths: 48, maximumMonths: null }) }).decision, 'needs_review')
  })
  it('does not infer graduate status from zero experience', () => {
    const graduate = { ...policy, experience: { kind: 'graduate' } }
    assert.equal(screenChannelCandidate(graduate, candidate(0)).decision, 'needs_review')
    assert.equal(screenChannelCandidate(graduate, { ...candidate(0), graduate: known(true) }).decision, 'eligible')
    assert.equal(screenChannelCandidate(graduate, { ...candidate(0), graduate: known(false) }).decision, 'ineligible')
  })
  it('accepts higher completed education, not an unfinished degree', () => {
    assert.equal(screenChannelCandidate(policy, { ...candidate(), education: known({ level: 'master', completed: true }) }).decision, 'eligible')
    assert.equal(screenChannelCandidate(policy, { ...candidate(), education: known({ level: 'bachelor', completed: false }) }).decision, 'needs_review')
    assert.equal(screenChannelCandidate(policy, { ...candidate(), education: known({ level: 'associate', completed: true }) }).decision, 'ineligible')
  })
  it('requires review for missing or contradictory evidence', () => {
    assert.equal(screenChannelCandidate(policy, { ...candidate(), education: unknown }).decision, 'needs_review')
    const result = screenChannelCandidate(policy, { ...candidate(), experience: { state: 'conflict', source: 'online-vs-attachment' } })
    assert.equal(result.decision, 'needs_review'); assert.equal(result.experience.reason, 'conflict')
  })
  it('lets a definite failure dominate a missing second field', () => {
    assert.equal(screenChannelCandidate(policy, { ...candidate(12), education: unknown }).decision, 'ineligible')
  })
  it('does not require evidence for unrestricted fields', () => {
    const result = screenChannelCandidate({ version: 1, experience: { kind: 'any' }, minimumEducation: null },
      { experience: unknown, graduate: unknown, education: unknown })
    assert.equal(result.decision, 'eligible'); assert.equal(result.education.source, null)
  })
  it('copies the policy so caller mutation cannot rewrite its snapshot', () => {
    const input = structuredClone(policy)
    const parsed = parseChannelFilterPolicy(input)
    input.experience = { kind: 'any' }
    assert.equal(parsed.experience.kind, 'minimum')
  })
  it('rejects malformed policies instead of silently weakening conditions', () => {
    for (const value of [null, {}, { ...policy, version: 0 }, { ...policy, version: 1.5 },
      { ...policy, minimumEducation: 'university' }, { ...policy, salary: 10 },
      { ...policy, experience: { kind: 'minimum', minimumMonths: -1 } },
      { ...policy, experience: { kind: 'minimum', minimumMonths: '36' } },
      { ...policy, experience: { kind: 'range', minimumMonths: 60, maximumMonths: 36 } },
      { ...policy, experience: { kind: 'any', minimumMonths: 36 } }]) {
      assert.throws(() => parseChannelFilterPolicy(value), ChannelPolicyValidationError)
    }
  })
  it('rejects malformed evidence and never returns a passing score for it', () => {
    for (const experience of [known({ minimumMonths: 36, maximumMonths: 12 }), known({ minimumMonths: NaN, maximumMonths: null }),
      known({ minimumMonths: 0.5, maximumMonths: 1 }), { state: 'known', value: {}, source: '' }]) {
      assert.throws(() => screenChannelCandidate(policy, { ...candidate(), experience } as ChannelCandidateEvidence), ChannelPolicyValidationError)
    }
  })
})
