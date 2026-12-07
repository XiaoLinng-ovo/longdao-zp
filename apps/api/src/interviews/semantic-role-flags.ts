// An omitted value preserves existing deployments; an explicit empty value pauses all tenants.
export function roleReviewOrganizations(env: NodeJS.ProcessEnv = process.env): string[] | null {
  const value = env.INTERVIEW_ROLE_REVIEW_ORGS
  if (value === undefined || value.trim() === '*') return null
  const ids = value.split(',').map(id => id.trim().toLowerCase()).filter(Boolean)
  if (ids.some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id))) {
    throw new Error('INVALID_INTERVIEW_ROLE_REVIEW_ORGS')
  }
  return [...new Set(ids)]
}
