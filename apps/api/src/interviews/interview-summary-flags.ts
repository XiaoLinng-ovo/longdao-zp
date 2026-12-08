export function summaryOptimizationOrganizations(value = ''): string[] {
 return value.split(',').map(id=>id.trim().toLowerCase()).filter(id=>id==='*' || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id))
}
export function summaryOptimizationFlags(organizationId: string, config: { organizations?: string; provisionalEvidence?: boolean; compactEvaluation?: boolean } = {}) {
 const orgs=summaryOptimizationOrganizations(config.organizations)
 const allowed=orgs.includes('*') || orgs.includes(organizationId.toLowerCase())
 return {provisionalEvidence:allowed && config.provisionalEvidence === true,
  compactEvaluation:allowed && config.compactEvaluation === true}
}
