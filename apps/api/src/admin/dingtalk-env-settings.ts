export const DINGTALK_ENV_KEYS = [
  'DINGTALK_APP_KEY',
  'DINGTALK_APP_SECRET',
  'DINGTALK_INTEGRATION_TOKEN',
] as const

export type DingTalkEnvKey = typeof DINGTALK_ENV_KEYS[number]
export type DingTalkEnvPatch = Partial<Record<DingTalkEnvKey, string>>
export interface DingTalkEnvSetting { value: string; configured: boolean; masked: boolean }
export type DingTalkEnvSettings = Record<DingTalkEnvKey, DingTalkEnvSetting>
const SECRET_KEYS = new Set<DingTalkEnvKey>([
  'DINGTALK_APP_SECRET',
  'DINGTALK_INTEGRATION_TOKEN',
])

function mask(value: string): string {
  if (!value) return ''
  if (value.length <= 4) return '••••'
  return `${value.slice(0, 2)}••••${value.slice(-2)}`
}

export function readDingTalkSettings(values: Record<string, unknown>): DingTalkEnvSettings {
  return Object.fromEntries(DINGTALK_ENV_KEYS.map((key) => {
    const value = typeof values[key] === 'string' ? values[key] as string : ''
    const masked = SECRET_KEYS.has(key)
    return [key, { value: masked ? mask(value) : value, configured: Boolean(value), masked }]
  })) as DingTalkEnvSettings
}

function validatePatch(patch: DingTalkEnvPatch): void {
  for (const [key, value] of Object.entries(patch)) {
    if (!(DINGTALK_ENV_KEYS as readonly string[]).includes(key)) throw new Error(`不支持的钉钉配置项：${key}`)
    if (typeof value !== 'string') throw new Error(`${key} 必须是字符串`)
    if (/[\r\n]/u.test(value)) throw new Error(`${key} 不能包含换行符`)
  }
}

export function validateDingTalkSettingsPatch(patch: DingTalkEnvPatch): void {
  validatePatch(patch)
}
