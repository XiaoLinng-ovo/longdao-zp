export function summaryOptimizationOrganizations(env: NodeJS.ProcessEnv = process.env): string[] {
 return (env.INTERVIEW_SUMMARY_OPTIMIZATION_ORGS ?? '').split(',').map(id=>id.trim().toLowerCase()).filter(id=>id==='*' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id))
}
export function summaryOptimizationFlags(organizationId: string, env: NodeJS.ProcessEnv = process.env) {
 const orgs=summaryOptimizationOrganizations(env)
 const allowed=orgs.includes('*') || orgs.includes(organizationId.toLowerCase())
 return {provisionalEvidence:allowed && env.INTERVIEW_SUMMARY_EVIDENCE_PREANALYSIS==='on',
  compactEvaluation:allowed && env.INTERVIEW_SUMMARY_COMPACT_EVALUATION==='on'}
}
