import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const percentile = (values, fraction) => {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b), index = (sorted.length - 1) * fraction, lower = Math.floor(index)
  return sorted[lower] + (sorted[Math.ceil(index)] - sorted[lower]) * (index - lower)
}
const cohort = row => row.durationMinutes <= 10 ? 'short' : row.durationMinutes <= 30 ? 'medium' : 'long'
const sum = (rows, key) => rows.reduce((total, row) => total + row[key], 0)
const allowedFields = new Set(['id', 'mode', 'durationMinutes', 'completed', 'endToReadyMs', 'batchDurationsMs',
  'totalTurns', 'correctTurns', 'humanReviewed', 'inputTokens', 'outputTokens', 'cost', 'manualEditsTested', 'manualEditsPreserved'])

export function evaluateRoleRollout(input) {
  assert.ok(input?.realInterviews === true, 'Explicit real-interview measurements are required')
  assert.ok(['staging', 'production'].includes(input.environment), 'Record the measured environment')
  assert.ok(typeof input.deployedRevision === 'string' && /^[A-Za-z0-9_.-]{1,100}$/u.test(input.deployedRevision), 'Record the deployed revision')
  assert.ok(typeof input.currency === 'string' && /^[A-Z]{3}$/u.test(input.currency), 'Use one explicitly named currency')
  assert.ok(Array.isArray(input.samples) && input.samples.length <= 10000, 'Supply at most 10000 anonymized records')
  const pairs = new Map()
  for (const row of input.samples) {
    assert.ok(row && Object.keys(row).every(key => allowedFields.has(key)), 'Unknown sample fields; do not include transcript or personal data')
    assert.ok(typeof row.id === 'string' && /^[A-Za-z0-9_-]{1,100}$/u.test(row.id), 'Use pseudonymous sample IDs')
    assert.ok(['baseline', 'optimized'].includes(row.mode), 'Invalid mode')
    assert.ok(Number.isFinite(row.durationMinutes) && row.durationMinutes > 0, 'Invalid interview duration')
    assert.ok(typeof row.completed === 'boolean' && row.humanReviewed === true, 'Explicit completion and independent human review required')
    assert.ok(Number.isFinite(row.endToReadyMs) && row.endToReadyMs >= 0, 'Record elapsed latency even for failed runs')
    assert.ok(Array.isArray(row.batchDurationsMs) && row.batchDurationsMs.length <= 100000 && row.batchDurationsMs.every(value => Number.isFinite(value) && value >= 0), 'Invalid batch durations')
    for (const key of ['totalTurns', 'correctTurns', 'inputTokens', 'outputTokens']) assert.ok(Number.isSafeInteger(row[key]) && row[key] >= 0, 'Invalid count: ' + key)
    assert.ok(row.totalTurns > 0 && row.correctTurns <= row.totalTurns, 'Review every target against human labels; unresolved targets are not correct')
    assert.ok(Number.isFinite(row.cost) && row.cost >= 0, 'Record actual provider cost, including failed and retried calls')
    assert.ok(typeof row.manualEditsTested === 'boolean' && typeof row.manualEditsPreserved === 'boolean', 'Record manual correction checks')
    if (row.completed) assert.ok(row.batchDurationsMs.length > 0, 'Completed measurements need batch timings')
    const pair = pairs.get(row.id) ?? {}
    assert.ok(!pair[row.mode], 'Duplicate sample mode')
    pair[row.mode] = row; pairs.set(row.id, pair)
  }
  for (const pair of pairs.values()) {
    assert.ok(pair.baseline && pair.optimized, 'Each interview requires paired baseline and optimized measurements')
    assert.equal(pair.baseline.durationMinutes, pair.optimized.durationMinutes, 'Paired durations differ')
    assert.equal(pair.baseline.totalTurns, pair.optimized.totalTurns, 'Paired target counts differ')
  }
  const results = ['short', 'medium', 'long'].map(name => {
    const groups = {}
    for (const mode of ['baseline', 'optimized']) {
      const rows = input.samples.filter(row => row.mode === mode && cohort(row) === name)
      const complete = rows.filter(row => row.completed), targets = sum(rows, 'totalTurns')
      groups[mode] = { samples: rows.length, completionRate: rows.length ? complete.length / rows.length : 0,
        accuracy: targets ? sum(rows, 'correctTurns') / targets : 0,
        endToReadyP50Ms: percentile(complete.map(row => row.endToReadyMs), .5),
        endToReadyP95Ms: percentile(complete.map(row => row.endToReadyMs), .95),
        batchP50Ms: percentile(rows.flatMap(row => row.batchDurationsMs), .5),
        batchP95Ms: percentile(rows.flatMap(row => row.batchDurationsMs), .95),
        cost: sum(rows, 'cost'), inputTokens: sum(rows, 'inputTokens'), outputTokens: sum(rows, 'outputTokens'),
        manualCases: rows.filter(row => row.manualEditsTested).length,
        manualEditsPreserved: rows.filter(row => row.manualEditsTested).every(row => row.manualEditsPreserved) }
    }
    const { baseline, optimized } = groups
    const gates = { enoughPairedSamples: baseline.samples >= 10 && optimized.samples >= 10,
      reliable: optimized.completionRate >= .98 && optimized.completionRate >= baseline.completionRate,
      accurate: optimized.accuracy >= .98 && optimized.accuracy >= baseline.accuracy,
      faster: baseline.endToReadyP95Ms > 0 && optimized.endToReadyP95Ms !== null && optimized.endToReadyP95Ms <= baseline.endToReadyP95Ms * .8,
      costBounded: optimized.cost <= baseline.cost * 1.1,
      manualEditsSafe: optimized.manualCases >= 1 && optimized.manualEditsPreserved }
    return { cohort: name, ...groups, gates, passed: Object.values(gates).every(Boolean) }
  })
  return { environment: input.environment, deployedRevision: input.deployedRevision, currency: input.currency,
    realInterviews: true, automaticEnablement: false, eligibleForManualExpansion: results.every(row => row.passed), results }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    assert.equal(process.argv.length, 3, 'Supply one anonymized JSON measurement file; this tool never calls AI or changes configuration')
    const report = evaluateRoleRollout(JSON.parse(await readFile(process.argv[2], 'utf8')))
    console.log(JSON.stringify(report, null, 2))
    if (!report.eligibleForManualExpansion) process.exitCode = 2
  } catch { console.error('ROLE_ACCEPTANCE_INVALID: Check anonymized measurement fields and paired human-reviewed samples.'); process.exitCode = 1 }
}
