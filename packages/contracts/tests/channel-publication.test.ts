import { parseChannelPublicationContent, channelPublicationMissingFields, type ChannelPublicationContent } from '../src/channel-publication.js'

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Unexpected contract result: ${JSON.stringify(actual)}`)
}

const draft: ChannelPublicationContent = { title: '招聘专员', description: '岗位职责\n负责招聘', location: '上海',
  salaryMin: 8000, salaryMax: 12000, salaryMonths: 13, education: 'bachelor', experience: '1_3', employmentType: 'full_time',
  recruitmentType: 'social_full_time', phoneExchangeAssistant: 'disabled' }
  equal(parseChannelPublicationContent({ ...draft, title: ' 招聘专员 ' }), draft)
  equal(channelPublicationMissingFields(draft), [])
  equal(channelPublicationMissingFields(parseChannelPublicationContent({ ...draft, title: '', description: '', location: '', salaryMin: null, salaryMax: null })),
    ['岗位名称', '岗位描述', '最低月薪', '最高月薪'])
  equal(channelPublicationMissingFields({ ...draft, recruitmentType: null }), ['招聘类型'])
  equal(channelPublicationMissingFields({ ...draft, location: '' }), [])
  for (const phoneExchangeAssistant of ['disabled', 'requested'] as const) {
    equal(parseChannelPublicationContent({ ...draft, phoneExchangeAssistant }).phoneExchangeAssistant, phoneExchangeAssistant)
    equal(channelPublicationMissingFields({ ...draft, phoneExchangeAssistant }), [])
  }
  for (const recruitmentType of ['social_full_time', 'campus_graduate', 'internship', 'part_time', null] as const) {
    const experience = recruitmentType === 'campus_graduate' || recruitmentType === 'internship' ? 'graduate' : draft.experience
    equal(parseChannelPublicationContent({ ...draft, recruitmentType, experience }).recruitmentType, recruitmentType)
  }
  equal(parseChannelPublicationContent({ ...draft, experience: null }).experience, null)
  equal(channelPublicationMissingFields({ ...draft, experience: null }), ['经验'])
  equal(channelPublicationMissingFields({ ...draft, experience: 'graduate' }), ['经验'])
  for (const invalid of [null, [], { ...draft, experience: 'graduate' },
    { ...draft, recruitmentType: 'campus_graduate' }, { ...draft, recruitmentType: 'internship' },
    { ...draft, recruitmentType: 'part_time', experience: 'graduate' },
    { ...draft, status: 'published' }, { ...draft, externalJobId: 'invented' },
    { ...draft, title: 'a'.repeat(101) }, { ...draft, description: 'a'.repeat(5001) }, { ...draft, description: 'bad\u0000' },
    { ...draft, title: 'bad\n' }, { ...draft, salaryMin: '8000' }, { ...draft, salaryMax: 100 },
    { ...draft, salaryMin: 0 }, { ...draft, salaryMin: 1.5 }, { ...draft, salaryMonths: 11 },
    { ...draft, education: 'unknown' }, { ...draft, experience: 'unknown' }, { ...draft, employmentType: 'unknown' },
    { ...draft, recruitmentType: 'full_time' }, { ...draft, recruitmentType: 'toString' },
    { ...draft, phoneExchangeAssistant: false }, { ...draft, phoneExchangeAssistant: true },
    { ...draft, phoneExchangeAssistant: 'if_available' }, { ...draft, phoneExchangeAssistant: 'true' },
    { ...draft, phoneExchangeAssistant: 'available' }, { ...draft, phoneExchangeAssistant: 'checked' },
    { ...draft, phoneExchangeAssistant: null }, { ...draft, phoneExchangeAssistant: { requested: true } }]) {
    let rejected = false
    try { parseChannelPublicationContent(invalid) } catch { rejected = true }
    if (!rejected) throw new Error('Unsafe publication content accepted')
  }
console.log('channel publication content contracts passed')
