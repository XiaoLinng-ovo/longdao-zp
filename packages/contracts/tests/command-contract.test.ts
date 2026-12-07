import {
  validateCreateJob,
  validateCreateRecruitmentRequest,
  type CreateJobInput,
  type CreateRecruitmentRequestInput,
} from '../src/index.js'
import { parseChannelLoginAction } from '../src/channel-automation.js'

const validRequest: CreateRecruitmentRequestInput = {
  title: '高级后端工程师',
  departmentId: 'dept-1',
  headcount: 2,
  employmentType: 'full_time',
  workMode: 'hybrid',
  justification: '业务增长',
}

const validJob: CreateJobInput = {
  title: validRequest.title,
  departmentId: validRequest.departmentId,
  recruitmentRequestId: 'request-1',
  headcount: validRequest.headcount,
  employmentType: validRequest.employmentType,
  workMode: validRequest.workMode,
}

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

assert(validateCreateRecruitmentRequest(validRequest).length === 0, 'valid request should pass')
assert(
  validateCreateRecruitmentRequest({ ...validRequest, title: '', headcount: 0, justification: '' }).length === 3,
  'invalid request should report required fields'
)
assert(
  validateCreateRecruitmentRequest({
    ...validRequest,
    salaryRange: {
      min: { amount: 50, currency: 'CNY' },
      max: { amount: 30, currency: 'CNY' },
    },
  }).some((issue) => issue.field === 'salaryRange'),
  'invalid salary range should be rejected'
)
assert(validateCreateJob(validJob).length === 0, 'valid job should pass')
assert(
  validateCreateJob({ ...validJob, departmentId: '', recruitmentRequestId: '', headcount: 0 }).length === 3,
  'invalid job should report required fields'
)
console.log('command contract tests passed: 5')

for (const phase of ['down', 'move', 'up', 'cancel']) {
  const action = { kind: 'pointer', phase, x: 20, y: 30 }
  assert(JSON.stringify(parseChannelLoginAction(action)) === JSON.stringify(action), 'explicit pointer phases should round trip')
}
const pointer = { kind: 'pointer', phase: 'move', x: 20, y: 30 }
for (const invalid of [{ ...pointer, phase: 'doubleclick' }, { ...pointer, x: -1 }, { ...pointer, y: 800 },
  { ...pointer, x: Infinity }, { ...pointer, y: NaN }, { ...pointer, button: 2 }, { ...pointer, phase: undefined }]) {
  let rejected = false
  try { parseChannelLoginAction(invalid) } catch { rejected = true }
  assert(rejected, 'invalid pointer coordinates, phases and extra fields must be rejected')
}
console.log('channel pointer contract tests passed')
assert(JSON.stringify(parseChannelLoginAction({ kind: 'save_session' })) === '{"kind":"save_session"}', 'save needs no identity fields')
for (const action of [{ kind: 'save_session', recruiterName: 'not-required' }, { kind: 'save_session', companyName: 'not-required' }]) {
  let rejected = false
  try { parseChannelLoginAction(action) } catch { rejected = true }
  assert(rejected, 'save rejects unexpected personal fields')
}
