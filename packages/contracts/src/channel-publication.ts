import { channelPublicationDetailMissingFields, parseChannelPublicationDetails, type ChannelPublicationDetails } from './channel-publication-details.js'
export * from './channel-publication-details.js'
export const CHANNEL_PUBLICATION_EDUCATIONS = ['any', 'junior_secondary', 'senior_secondary', 'associate', 'bachelor', 'master', 'doctorate'] as const
export const CHANNEL_PUBLICATION_EXPERIENCES = ['any', 'graduate', 'under_1', '1_3', '3_5', '5_10', 'over_10'] as const
export const CHANNEL_PUBLICATION_RECRUITMENT_TYPES = {
  social_full_time: '社招全职', campus_graduate: '应届校园招聘', internship: '实习生招聘', part_time: '兼职招聘',
} as const
export const CHANNEL_PUBLICATION_EXPERIENCE_LABELS = {
  any: '不限', graduate: '在校/应届', under_1: '1年以内', '1_3': '1-3年',
  '3_5': '3-5年', '5_10': '5-10年', over_10: '10年以上',
} as const
const workingExperiences = ['any', 'under_1', '1_3', '3_5', '5_10', 'over_10'] as const
// Observed in the BOSS publish form on 2026-12-05; campus/internship are fixed disabled fields.
export const CHANNEL_PUBLICATION_EXPERIENCE_RULES = {
  social_full_time: { options: workingExperiences, fixed: false },
  campus_graduate: { options: ['graduate'], fixed: true },
  internship: { options: ['graduate'], fixed: true },
  part_time: { options: workingExperiences, fixed: false },
} as const
export function channelPublicationExperienceAllowed(content: Pick<ChannelPublicationContent, 'recruitmentType' | 'experience'>): boolean {
  if (!content.recruitmentType || content.experience === null) return false
  const options: readonly string[] = CHANNEL_PUBLICATION_EXPERIENCE_RULES[content.recruitmentType].options
  return options.includes(content.experience)
}

export interface ChannelPublicationContent {
  title: string
  description: string
  location: string
  positionCategory?: string
  salaryMin: number | null
  salaryMax: number | null
  // Only BOSS monthly-salary forms (social/campus) expose salary months.
  salaryMonths: number | null
  education: typeof CHANNEL_PUBLICATION_EDUCATIONS[number]
  experience: typeof CHANNEL_PUBLICATION_EXPERIENCES[number] | null
  employmentType: 'full_time' | 'part_time' | 'internship'
  recruitmentType: keyof typeof CHANNEL_PUBLICATION_RECRUITMENT_TYPES | null
  // User intent only; never a claim about platform entitlement or the actual checkbox.
  phoneExchangeAssistant: 'disabled' | 'requested'
  details?: ChannelPublicationDetails
}

export interface ChannelPublicationSource {
  jobId: string
  title: string
  hash: string
  jdVersion: number | null
  jdConfirmed: boolean
  specConfirmed: boolean
  closed: boolean
  defaults: ChannelPublicationContent
}

export interface ChannelPublicationDraft {
  id: string
  connectionId: string
  jobId: string
  sourceHash: string
  content: ChannelPublicationContent
  revision: number
  updatedAt: string
  status: 'draft'
}

export interface ChannelPublicationWorkspace {
  source: ChannelPublicationSource
  drafts: ChannelPublicationDraft[]
  submission: { enabled: boolean; reason: string; transport?: 'boss-cli' }
  executions?: ChannelPublicationExecution[]
}

export type ChannelPublicationExecutionState = 'opening' | 'waiting_login' | 'needs_attention' | 'awaiting_confirmation'
  | 'submitting' | 'submitted' | 'pending_review' | 'published' | 'unknown' | 'failed' | 'cancelled'
export const CHANNEL_PUBLICATION_REPUBLISHABLE_STATES: readonly ChannelPublicationExecutionState[] = ['submitted', 'pending_review', 'published', 'unknown']
export interface ChannelPublicationRepublishConfirmation {
  id: string
  revision: number
  platformChecked: true
}
export interface ChannelPublicationSnapshot {
  identity: Record<string, string>
  fields: Record<string, string>
  assistant: 'enabled' | 'disabled' | 'unavailable'
  warnings: string[]
}
export interface ChannelPublicationExecution {
  id: string
  connectionId: string
  jobId: string
  draftRevision: number
  sourceHash: string
  sessionId: string | null
  state: ChannelPublicationExecutionState
  revision: number
  snapshot: ChannelPublicationSnapshot | null
  confirmationDigest: string | null
  confirmationExpiresAt: string | null
  reason: string
  updatedAt: string
  supersededAt?: string | null
  bossReceiptJobId?: string | null
}

export interface ChannelPublicationInspection {
  state: 'not_found' | 'candidates_found' | 'matched' | 'login_required' | 'unavailable'
  conclusion: 'failed' | 'pending_review' | 'published' | 'unknown'
  title: string
  reason: string
  evidence: string[]
  checkedAt: string
  frame: import('./channel-automation.js').ChannelLoginView['frame']
}

export interface ChannelPublicationInspectionSession {
  inspection: ChannelPublicationInspection
  login: import('./channel-automation.js').ChannelLoginView
  connection: import('./channel-automation.js').ChannelConnectionRecord
}

export interface SaveChannelPublicationDraft {
  connectionId: string
  expectedRevision: number
  expectedSourceHash: string
  content: ChannelPublicationContent
}

// Drafts may be incomplete, but never contain executable platform input or result assertions.
export function parseChannelPublicationContent(value: unknown): ChannelPublicationContent {
  const fail = (): never => { throw new Error('CHANNEL_PUBLICATION_INPUT_INVALID') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail()
  const body = value as Record<string, unknown>
  const keys = ['title', 'description', 'location', 'salaryMin', 'salaryMax', 'salaryMonths', 'education', 'experience', 'employmentType', 'recruitmentType', 'phoneExchangeAssistant']
  if (Object.keys(body).some(key => !keys.includes(key) && !['details', 'positionCategory'].includes(key)) || keys.some(key => !Object.hasOwn(body, key))) return fail()
  const text = (key: string, maximum: number, multiline = false): string => {
    const result = body[key]
    if (typeof result !== 'string' || result.length > maximum || (multiline ? /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/ : /[\x00-\x1f\x7f]/).test(result)) return fail()
    return result.trim()
  }
  const salary = (value: unknown): number | null => {
    if (value === null) return null
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 10_000_000) return fail()
    return value
  }
  const salaryMin = salary(body.salaryMin), salaryMax = salary(body.salaryMax)
  if (salaryMin !== null && salaryMax !== null && salaryMin > salaryMax) return fail()
  const monthlySalary = body.recruitmentType === 'social_full_time' || body.recruitmentType === 'campus_graduate'
  const unselectedType = body.recruitmentType === null
  if ((monthlySalary && (!Number.isSafeInteger(body.salaryMonths) || Number(body.salaryMonths) < 12 || Number(body.salaryMonths) > 24))
    || (!monthlySalary && !unselectedType && body.salaryMonths !== null && (!Number.isSafeInteger(body.salaryMonths) || Number(body.salaryMonths) < 12 || Number(body.salaryMonths) > 24))
    || (unselectedType && body.salaryMonths !== null && (!Number.isSafeInteger(body.salaryMonths) || Number(body.salaryMonths) < 12 || Number(body.salaryMonths) > 24))
    || !CHANNEL_PUBLICATION_EDUCATIONS.includes(body.education as ChannelPublicationContent['education'])
    || (body.experience !== null && !CHANNEL_PUBLICATION_EXPERIENCES.includes(body.experience as typeof CHANNEL_PUBLICATION_EXPERIENCES[number]))
    || !['full_time', 'part_time', 'internship'].includes(body.employmentType as string)
    || (body.recruitmentType !== null && (typeof body.recruitmentType !== 'string' || !Object.hasOwn(CHANNEL_PUBLICATION_RECRUITMENT_TYPES, body.recruitmentType)))
    || !['disabled', 'requested'].includes(body.phoneExchangeAssistant as string)) return fail()
  const result: ChannelPublicationContent = { title: text('title', 100), description: text('description', 5000, true), location: text('location', 500),
    salaryMin, salaryMax, salaryMonths: monthlySalary || unselectedType ? body.salaryMonths as number | null : null,
    education: body.education as ChannelPublicationContent['education'], experience: body.experience as ChannelPublicationContent['experience'],
    employmentType: body.employmentType as ChannelPublicationContent['employmentType'],
    recruitmentType: body.recruitmentType as ChannelPublicationContent['recruitmentType'],
    phoneExchangeAssistant: body.phoneExchangeAssistant as ChannelPublicationContent['phoneExchangeAssistant'] }
  if (result.recruitmentType && result.experience !== null && !channelPublicationExperienceAllowed(result)) return fail()
  if (Object.hasOwn(body, 'positionCategory')) result.positionCategory = text('positionCategory', 200)
  if (Object.hasOwn(body, 'details')) result.details = parseChannelPublicationDetails(body.details, result.recruitmentType)
  return result
}

export function channelPublicationMissingFields(content: ChannelPublicationContent): string[] {
  return [!content.recruitmentType && '招聘类型', !content.title.trim() && '岗位名称', !content.description.trim() && '岗位描述',
    !!content.recruitmentType && !channelPublicationExperienceAllowed(content) && '经验',
    content.salaryMin === null && (content.recruitmentType === 'internship' ? '最低日薪' : content.recruitmentType === 'part_time' ? '最低薪资' : '最低月薪'),
    content.salaryMax === null && (content.recruitmentType === 'internship' ? '最高日薪' : content.recruitmentType === 'part_time' ? '最高薪资' : '最高月薪'),
    ...channelPublicationDetailMissingFields(content.recruitmentType, content.details)].filter((value): value is string => !!value)
}
