export interface SystemSettingField {
  key: string
  label: string
  group: string
  kind: 'boolean' | 'integer' | 'url' | 'text' | 'emails' | 'organizations'
  min?: number
  max?: number
  unit?: string
}

export const systemSettingGroups = [
  { id: 'channels', label: '招聘渠道' },
  { id: 'security', label: '登录与安全' },
  { id: 'resumes', label: '简历与识别服务' },
  { id: 'ai', label: 'AI 与音频并发' },
  { id: 'interviews', label: '面试分析' },
  { id: 'background', label: '后台任务' },
  { id: 'worker', label: '任务执行器' },
  { id: 'payments', label: '支付与账单' },
] as const

const field = (name: string, label: string, group: string, kind: SystemSettingField['kind'], extra: Partial<SystemSettingField> = {}): SystemSettingField =>
  ({ key: 'runtime.' + name, label, group, kind, ...extra })
const integer = (name: string, label: string, group: string, min: number, max: number, unit = '个') =>
  field(name, label, group, 'integer', { min, max, unit })

export const systemSettingFields: readonly SystemSettingField[] = [
  field('channel_connection_management', '渠道连接管理', 'channels', 'boolean'),
  field('channel_publication_enabled', '渠道岗位发布', 'channels', 'boolean'),
  field('auth_mfa_required', '强制邮箱二次验证', 'security', 'boolean'),
  field('auth_mfa_exempt_emails', '免二次验证邮箱', 'security', 'emails'),
  field('turnstile_enabled', '人机验证', 'security', 'boolean'),
  field('turnstile_site_key', '人机验证站点公钥', 'security', 'text'),
  field('idempotency_enabled', '请求防重复处理', 'security', 'boolean'),
  field('resume_upload_relax_origin', '放宽简历上传来源限制', 'security', 'boolean'),
  field('ocr_service_url', '文字识别服务地址', 'resumes', 'url'),
  integer('resume_upload_concurrency', '平台上传并发上限', 'resumes', 1, 100),
  integer('resume_upload_workspace_concurrency', '单企业上传并发上限', 'resumes', 1, 100),
  integer('resume_analysis_queue_limit', '平台简历分析队列上限', 'resumes', 1, 100000),
  integer('resume_analysis_workspace_queue_limit', '单企业简历分析队列上限', 'resumes', 1, 100000),
  field('ai_channel_isolation', 'AI 执行通道隔离', 'ai', 'boolean'),
  integer('ai_text_global_concurrency', '平台文本任务并发上限', 'ai', 1, 32),
  integer('ai_audio_global_concurrency', '平台音频任务并发上限', 'ai', 1, 32),
  integer('ai_audio_organization_concurrency', '单企业音频任务并发上限', 'ai', 1, 32),
  integer('full_audio_shared_concurrency', '完整音频平台并发上限', 'ai', 1, 16),
  integer('full_audio_workspace_concurrency', '完整音频单企业并发上限', 'ai', 1, 16),
  field('semantic_role_review_organizations', '语义角色复核企业', 'interviews', 'organizations'),
  field('interview_summary_optimization_organizations', '面试总结优化企业', 'interviews', 'organizations'),
  field('interview_summary_provisional_evidence', '面试总结临时证据', 'interviews', 'boolean'),
  field('interview_summary_compact_evaluation', '面试总结精简评估', 'interviews', 'boolean'),
  integer('question_sheet_poll_interval_ms', '面试题单轮询间隔', 'background', 100, 60000, '毫秒'),
  ...Object.entries({ object_cleanup: '过期文件清理', interview_question_preparation: '面试问题准备', question_sheet: '面试题单处理', interview_audio: '面试音频处理', interview_transcript_postprocess: '转写后处理', interview_role_review: '面试角色复核', interview_summary: '面试总结生成', interview_summary_recovery: '面试总结恢复', interview_summary_preanalysis: '面试总结预分析' })
    .map(([key, label]) => field('background.' + key, label, 'background', 'boolean')),
  field('worker.poll_postgres', '数据库任务轮询', 'worker', 'boolean'),
  field('worker.use_llm_analysis', 'AI 简历分析', 'worker', 'boolean'),
  integer('worker.max_attempts', '最大尝试次数', 'worker', 1, 20, '次'),
  integer('worker.concurrency', '执行器并发上限', 'worker', 1, 20),
  integer('worker.poll_interval_ms', '执行器轮询间隔', 'worker', 100, 60000, '毫秒'),
  integer('worker.lease_duration_ms', '任务租约时长', 'worker', 1, 3600000, '毫秒'),
  integer('worker.shared_analysis_platform_concurrency', '共享分析平台并发上限', 'worker', 1, 100),
  integer('worker.shared_analysis_workspace_concurrency', '共享分析单企业并发上限', 'worker', 1, 100),
  field('payment_bill_auto_enabled', '自动账单处理', 'payments', 'boolean'),
]

export function validateSystemSetting(key: string, value: unknown): string | undefined {
  if (key === 'recruitment_reports_enabled') return typeof value === 'boolean' ? undefined : '招聘报表必须为开关值'
  const spec = systemSettingFields.find(item => item.key === key)
  if (!spec) return '不支持修改此配置项：' + key
  const invalid = (detail: string) => spec.label + detail
  if (spec.kind === 'boolean') return typeof value === 'boolean' ? undefined : invalid('必须为开关值')
  if (spec.kind === 'integer') return typeof value === 'number' && Number.isSafeInteger(value) && value >= spec.min! && value <= spec.max!
    ? undefined : invalid(`必须为 ${spec.min} 到 ${spec.max} 之间的整数`)
  if (typeof value !== 'string') return invalid('必须为文本')
  if (value.length > 4096) return invalid('不能超过 4096 个字符')
  if (spec.kind === 'url') {
    try {
      const url = new URL(value)
      if (value !== value.trim() || !['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash) throw new Error()
    } catch { return invalid('必须为有效的 HTTP 或 HTTPS 地址，不能包含账号、密码或片段') }
  }
  if (spec.kind === 'emails' && value.trim() && value.split(',').some(email => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email.trim()))) return invalid('格式无效，多个邮箱请用英文逗号分隔')
  if (spec.kind === 'organizations' && value.trim() && value.trim() !== '*' && value.split(',').some(id => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id.trim()))) return invalid('必须为企业 UUID 列表、* 或空值')
  return undefined
}

export function validateSystemSettingDependencies(values: Record<string, unknown>, changedKeys: readonly string[]): Record<string, string> {
  const errors: Record<string, string> = {}
  if (changedKeys.some(key => ['runtime.worker.poll_postgres', 'runtime.worker.lease_duration_ms'].includes(key)) && values['runtime.worker.poll_postgres'] === true &&
    (typeof values['runtime.worker.lease_duration_ms'] !== 'number' || values['runtime.worker.lease_duration_ms'] < 330000)) {
    errors['runtime.worker.lease_duration_ms'] = '开启数据库任务轮询时，任务租约时长不能少于 330000 毫秒'
  }
  if (changedKeys.some(key => ['runtime.turnstile_enabled', 'runtime.turnstile_site_key'].includes(key)) && values['runtime.turnstile_enabled'] === true &&
    (typeof values['runtime.turnstile_site_key'] !== 'string' || !values['runtime.turnstile_site_key'].trim())) {
    errors['runtime.turnstile_site_key'] = '开启人机验证前必须填写站点公钥'
  }
  return errors
}
