export type BrowserChannelProvider = 'boss' | 'liepin' | '51job'
export type ChannelBatchPhase = 'request_resume' | 'collect_resume'
export type ChannelScreeningDecision = 'eligible' | 'ineligible' | 'needs_review'

export interface ChannelConnectionRecord {
  id: string
  organizationId: string
  ownerUserId: string
  provider: BrowserChannelProvider
  label: string
  status: 'login_required' | 'session_saved' | 'ready_idle' | 'running' | 'needs_verification' | 'disabled'
  automationEnabled: boolean
  revision: number
  bossCliBound?: boolean
  canDelete?: boolean
  loginRecoveryRequired?: boolean
}

export interface ChannelConnectionPage {
  items: ChannelConnectionRecord[]
  nextCursor: string | null
}

export interface ChannelConnectionCapabilities {
  managementEnabled: boolean
  loginEnabled: boolean
  bossCliLogin?: boolean
  publishingEnabled: boolean
  messagingEnabled: boolean
  providers: BrowserChannelProvider[]
}

export interface ChannelConnectionScope {
  organizationId: string
  ownerUserId: string
  provider: BrowserChannelProvider
  connectionId: string
}

export type ChannelLoginAction =
  | { kind: 'login_mode'; mode: 'qr' | 'sms' }
  | { kind: 'verify_login' }
  | { kind: 'sms_request'; phone: string; acceptPolicy: true }
  | { kind: 'sms_login'; code: string }
  | { kind: 'save_session' }
  | { kind: 'confirm_identity'; recruiterName: string; companyName: string }
  | { kind: 'click'; x: number; y: number }
  | { kind: 'drag'; points: Array<{ x: number; y: number }> }
  | { kind: 'pointer'; phase: 'down' | 'move' | 'up' | 'cancel'; x: number; y: number }
  | { kind: 'text'; text: string }
  | { kind: 'key'; key: 'Tab' | 'Enter' | 'Backspace' | 'Escape' }
  | { kind: 'refresh' }

export interface ChannelLoginView {
  sessionId: string
  state: 'waiting_login' | 'page_unavailable' | 'save_failed' | 'verification_pending' | 'saved' | 'closed' | 'recovery_required'
  sequence: number
  expiresAt: string
  frame: { image: string; width: number; height: number } | null
  pageIssue?: 'returned_to_blank'
  cliLogin?: true
  loginSession?: 'scan_required' | 'scanning' | 'saving' | 'invalid'
  scanExpiresAt?: string
  smsLoginProtocol?: 1
  guidedLoginProtocol?: 1
  loginVerified?: true
  loginFeedback?: { state: 'ready' | 'verifying' | 'needs_attention'; reason: string; stage?: 'qr_ready' | 'sms_ready' | 'authenticated' }
  smsFeedback?: { state: 'awaiting_code' | 'needs_attention' | 'login_clicked'; reason: string }
}

export const CHANNEL_LOGIN_VIEWPORT = { width: 1280, height: 800 } as const
export function parseChannelLoginAction(value: unknown): ChannelLoginAction {
  const fail = (): never => { throw new Error('CHANNEL_LOGIN_ACTION_INVALID') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail()
  const body = value as Record<string, unknown>
  const keys = (...allowed: string[]) => {
    if (Object.keys(body).length !== allowed.length || allowed.some(key => !Object.hasOwn(body, key))) fail()
  }
  const point = (value: unknown): { x: number; y: number } => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fail()
    const p = value as Record<string, unknown>
    if (Object.keys(p).length !== 2 || typeof p.x !== 'number' || typeof p.y !== 'number'
      || !Number.isFinite(p.x) || !Number.isFinite(p.y) || p.x < 0 || p.x >= CHANNEL_LOGIN_VIEWPORT.width
      || p.y < 0 || p.y >= CHANNEL_LOGIN_VIEWPORT.height) return fail()
    return { x: p.x, y: p.y }
  }
  if (body.kind === 'login_mode') {
    keys('kind', 'mode')
    if (body.mode !== 'qr' && body.mode !== 'sms') return fail()
    return { kind: 'login_mode', mode: body.mode }
  }
  if (body.kind === 'verify_login') { keys('kind'); return { kind: 'verify_login' } }
  if (body.kind === 'sms_request') {
    keys('kind', 'phone', 'acceptPolicy')
    if (typeof body.phone !== 'string' || !/^1[3-9][0-9]{9}$/.test(body.phone) || body.acceptPolicy !== true) return fail()
    return { kind: 'sms_request', phone: body.phone, acceptPolicy: true }
  }
  if (body.kind === 'sms_login') {
    keys('kind', 'code')
    if (typeof body.code !== 'string' || !/^[0-9]{6}$/.test(body.code)) return fail()
    return { kind: 'sms_login', code: body.code }
  }
  if (body.kind === 'confirm_identity') {
    keys('kind', 'recruiterName', 'companyName')
    for (const field of ['recruiterName', 'companyName']) {
      const text = body[field]
      if (typeof text !== 'string' || !text.trim() || text.trim().length > 120 || /[\x00-\x1f\x7f]/.test(text)) return fail()
    }
    return { kind: 'confirm_identity', recruiterName: (body.recruiterName as string).trim(), companyName: (body.companyName as string).trim() }
  }
  if (body.kind === 'save_session') { keys('kind'); return { kind: 'save_session' } }
  if (body.kind === 'refresh') { keys('kind'); return { kind: 'refresh' } }
  if (body.kind === 'click') { keys('kind', 'x', 'y'); const p = point({ x: body.x, y: body.y }); return { kind: 'click', ...p } }
  if (body.kind === 'pointer') {
    keys('kind', 'phase', 'x', 'y')
    if (!['down', 'move', 'up', 'cancel'].includes(body.phase as string)) return fail()
    return { kind: 'pointer', phase: body.phase as 'down' | 'move' | 'up' | 'cancel', ...point({ x: body.x, y: body.y }) }
  }
  if (body.kind === 'drag') {
    keys('kind', 'points')
    if (!Array.isArray(body.points) || body.points.length < 2 || body.points.length > 80) return fail()
    return { kind: 'drag', points: body.points.map(point) }
  }
  if (body.kind === 'text') {
    keys('kind', 'text')
    if (typeof body.text !== 'string' || body.text.length < 1 || body.text.length > 256 || /[\r\n\x00]/.test(body.text)) return fail()
    return { kind: 'text', text: body.text }
  }
  if (body.kind === 'key') {
    keys('kind', 'key')
    if (!['Tab', 'Enter', 'Backspace', 'Escape'].includes(body.key as string)) return fail()
    return { kind: 'key', key: body.key as 'Tab' | 'Enter' | 'Backspace' | 'Escape' }
  }
  return fail()
}

export type ChannelExperienceRequirement =
  | { kind: 'any' }
  | { kind: 'graduate' }
  | { kind: 'minimum'; minimumMonths: number }
  | { kind: 'range'; minimumMonths: number; maximumMonths: number }

export const CHANNEL_EDUCATION_LEVELS = [
  'junior_secondary', 'senior_secondary', 'associate', 'bachelor', 'master', 'doctorate',
] as const
export type ChannelEducationLevel = typeof CHANNEL_EDUCATION_LEVELS[number]

export interface ChannelFilterPolicy {
  version: number
  experience: ChannelExperienceRequirement
  minimumEducation: ChannelEducationLevel | null
}

export type ChannelEvidence<T> =
  | { state: 'known'; value: T; source: string }
  | { state: 'unknown' | 'conflict'; source: string }

export interface ChannelCandidateEvidence {
  // Bounds preserve uncertainty in rounded or approximate platform summaries.
  experience: ChannelEvidence<{ minimumMonths: number; maximumMonths: number | null }>
  graduate: ChannelEvidence<boolean>
  education: ChannelEvidence<{ level: ChannelEducationLevel; completed: boolean }>
}

export interface ChannelScreeningCheck {
  decision: ChannelScreeningDecision
  reason: 'unrestricted' | 'meets_requirement' | 'below_requirement' | 'above_requirement'
    | 'not_graduate' | 'unknown' | 'conflict' | 'uncertain_boundary' | 'education_not_completed'
  source: string | null
}

export interface ChannelScreeningResult {
  policyVersion: number
  decision: ChannelScreeningDecision
  experience: ChannelScreeningCheck
  education: ChannelScreeningCheck
}

export interface ChannelBatchSlot {
  businessDate: string
  timezone: 'Asia/Shanghai'
  phase: ChannelBatchPhase
  startsAt: string
  dispatchUntil: string
  cutoffAt: string
}

export interface ChannelCredentialEnvelope {
  format: 1
  algorithm: 'aes-256-gcm'
  keyId: string
  revision: number
  iv: string
  tag: string
  ciphertext: string
}
