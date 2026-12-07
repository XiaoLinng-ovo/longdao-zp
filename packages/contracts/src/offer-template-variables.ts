export const OFFER_CUSTOM_FIELD_LIMITS = { count: 50, name: 80, value: 1000 } as const

const builtInVariables = new Set([
  'candidateName', '候选人姓名', 'candidateEmail', 'salutation', '称谓', 'jobTitle', 'positionTitle', '岗位名称',
  'department', '所属部门', 'employmentType', '用工类型', 'startDate', 'reportDate', 'reportingDate', '报到日期',
  'reportingTime', '报到时间', 'reportingLocation', '报到地点', '报到地址', '报到地点/房间号',
  'invoiceTitle', '发票抬头', 'taxNumber', '企业税号', 'supervisorName', '直属上级姓名', 'supervisorTitle', '直属上级职务',
  'probationDuration', '试用期时长', 'probationSalaryMonths', '试用期薪资适用月数', '初期薪资适用月数',
  'formalSalaryStartMonth', '正常月薪起始月', '转正后薪资生效月份', '调薪起始月（入职第几个月）', 'payday', '发薪日',
  'probationSalary', '试用期月薪', '试用期工资', 'baseSalary', 'formalSalary', '转正后月薪', '转正后工资',
  'initialSalary', '初期月薪', 'normalSalary', '正常月薪', 'salaryArrangement', '薪资安排说明',
  'bonus', 'equity', 'benefits', '其他福利或约定', 'materials', 'onboardingMaterials', '入职材料',
  'otherOnboardingMaterials', '其他入职材料', 'bankName', '工资卡银行名称', 'photoQuantity', '照片数量', 'companyName', 'offerCode',
  '__proto__', 'constructor', 'prototype',
])

export function isCustomOfferVariableName(name: string): boolean {
  return name.length > 0 && name.length <= OFFER_CUSTOM_FIELD_LIMITS.name && name === name.trim()
    && !/[{}<>]/u.test(name) && ![...name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    && !builtInVariables.has(name)
}

export function normalizeOfferCustomFields(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Offer 自定义填写项格式无效')
  const entries = Object.entries(value)
  if (entries.length > OFFER_CUSTOM_FIELD_LIMITS.count) throw new Error('Offer 自定义填写项不能超过 50 项')
  return Object.fromEntries(entries.map(([key, raw]) => {
    if (!isCustomOfferVariableName(key)) throw new Error('无效或重复的 Offer 模板填写项：' + key)
    if (typeof raw !== 'string') throw new Error(key + '必须为文本')
    const text = raw.trim()
    if (text.length > OFFER_CUSTOM_FIELD_LIMITS.value) throw new Error(key + '长度不能超过 1000 个字符')
    return [key, text]
  }))
}
