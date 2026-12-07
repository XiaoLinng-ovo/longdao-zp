export const CHANNEL_PART_TIME_SETTLEMENTS = ['日结', '周结', '月结', '完工结'] as const
export const CHANNEL_PART_TIME_UNITS = ['元/时', '元/天', '元/周', '元/月'] as const
export const CHANNEL_PART_TIME_DURATIONS = ['1个月', '2个月', '3个月', '6个月', '长期兼职', '自定义'] as const
export const CHANNEL_PART_TIME_PERIODS = ['工作日', '周末节假日', '全周轮班', '按单安排时间', '不限时间'] as const
export const CHANNEL_PART_TIME_DAYS = ['5天及以上', '3-4天', '2-3天', '1-2天', '无要求'] as const
export const CHANNEL_PART_TIME_SHIFTS = ['早班', '午班', '晚班', '夜班'] as const

export type ChannelPublicationDetails =
  | { kind: 'campus_graduate'; graduationYear: number | 'any' | null; deadline: string | null }
  | { kind: 'internship'; minimumMonths: number | null; daysPerWeek: number | null }
  | { kind: 'part_time'; settlement: typeof CHANNEL_PART_TIME_SETTLEMENTS[number] | null;
      salaryUnit: typeof CHANNEL_PART_TIME_UNITS[number] | null; deadline: string | null;
      duration: typeof CHANNEL_PART_TIME_DURATIONS[number] | null; startDate: string | null; endDate: string | null;
      period: typeof CHANNEL_PART_TIME_PERIODS[number] | null; daysPerWeek: typeof CHANNEL_PART_TIME_DAYS[number] | null;
      timeMode: '不限时间' | '按班次' | '自定义' | null; shifts: (typeof CHANNEL_PART_TIME_SHIFTS[number])[];
      startTime: string | null; endTime: string | null }

export function emptyChannelPublicationDetails(kind: string | null): ChannelPublicationDetails | undefined {
  if (kind === 'campus_graduate') return { kind, graduationYear: null, deadline: null }
  if (kind === 'internship') return { kind, minimumMonths: null, daysPerWeek: null }
  if (kind === 'part_time') return { kind, settlement: null, salaryUnit: null, deadline: null, duration: null,
    startDate: null, endDate: null, period: null, daysPerWeek: null, timeMode: null, shifts: [], startTime: null, endTime: null }
}

export function validPublicationDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

export function parseChannelPublicationDetails(value: unknown, kind: string | null): ChannelPublicationDetails {
  const fail = (): never => { throw Error('CHANNEL_PUBLICATION_INPUT_INVALID') }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail()
  const body = value as Record<string, unknown>, template = emptyChannelPublicationDetails(kind)
  if (!template || body.kind !== kind || Object.keys(body).length !== Object.keys(template).length
    || Object.keys(template).some(key => !Object.hasOwn(body, key))) return fail()
  const option = (key: string, choices: readonly unknown[]) => body[key] === null || choices.includes(body[key])
  const integer = (key: string, low: number, high: number) => body[key] === null || (Number.isSafeInteger(body[key]) && Number(body[key]) >= low && Number(body[key]) <= high)
  const date = (key: string) => body[key] === null || validPublicationDate(body[key])
  if (kind === 'campus_graduate') {
    if (!option('graduationYear', ['any']) && !integer('graduationYear', 2000, 2100) || !date('deadline')) return fail()
  } else if (kind === 'internship') {
    if (!integer('minimumMonths', 1, 12) || !integer('daysPerWeek', 1, 7)) return fail()
  } else {
    if (!option('settlement', CHANNEL_PART_TIME_SETTLEMENTS) || !option('salaryUnit', CHANNEL_PART_TIME_UNITS)
      || !option('duration', CHANNEL_PART_TIME_DURATIONS) || !option('period', CHANNEL_PART_TIME_PERIODS)
      || !option('daysPerWeek', CHANNEL_PART_TIME_DAYS) || !option('timeMode', ['不限时间', '按班次', '自定义'])
      || !date('deadline') || !date('startDate') || !date('endDate')
      || !Array.isArray(body.shifts) || body.shifts.length > 4 || new Set(body.shifts).size !== body.shifts.length
      || body.shifts.some(item => !CHANNEL_PART_TIME_SHIFTS.includes(item as typeof CHANNEL_PART_TIME_SHIFTS[number]))
      || ['startTime', 'endTime'].some(key => body[key] !== null && (typeof body[key] !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body[key] as string)))
      || (body.startDate && body.endDate && String(body.startDate) > String(body.endDate))
      || (body.startTime && body.endTime && String(body.startTime) >= String(body.endTime))) return fail()
  }
  return JSON.parse(JSON.stringify(value)) as ChannelPublicationDetails
}

export function channelPublicationDetailMissingFields(kind: string | null, details?: ChannelPublicationDetails): string[] {
  if (!kind || kind === 'social_full_time') return []
  const d = details?.kind === kind ? details : emptyChannelPublicationDetails(kind)
  if (!d) return ['招聘专属字段']
  if (d.kind === 'campus_graduate') return d.graduationYear === null ? ['毕业时间'] : []
  if (d.kind === 'internship') return [d.minimumMonths === null && '最少实习月数', d.daysPerWeek === null && '最少周到岗天数'].filter((v): v is string => !!v)
  return [!d.settlement && '结算方式', !d.salaryUnit && '薪资单位', !d.deadline && '招聘截止时间', !d.duration && '工作日期',
    d.duration === '自定义' && (!d.startDate || !d.endDate) && '起止日期', !d.period && '工作时间段', !d.daysPerWeek && '每周工作天数',
    !d.timeMode && '工作时间', d.timeMode === '按班次' && !d.shifts.length && '班次',
    d.timeMode === '自定义' && (!d.startTime || !d.endTime) && '起止时间'].filter((v): v is string => !!v)
}
