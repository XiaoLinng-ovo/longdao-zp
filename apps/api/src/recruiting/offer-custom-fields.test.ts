import assert from 'node:assert/strict'
import { it } from 'node:test'
import { RecruitingService } from './service.js'
import { LocalRecruitingStore } from './store.js'
import { offerTemplateFieldValues } from './offer-template-fields.js'

it('persists custom fields across offer creation, unrelated revisions and email context', async () => {
  process.env.NODE_ENV = 'test'
  const service = new RecruitingService(new LocalRecruitingStore())
  const interview = await service.createInterview({ applicationId: 'application-8814', round: 2, title: 'Final', participants: [{ userId: 'user-demo', role: 'interviewer' }] })
  await service.submitFeedback(interview.id, { interviewerId: 'user-demo', overallScore: 90 })
  await service.lockFeedback(interview.id, 'user-demo')
  await service.concludeInterview(interview.id, 'offer')
  const offer = await service.createOffer({ applicationId: 'application-8814', positionTitle: '测试岗位', departmentId: 'dept-tech', employmentType: 'full_time', baseSalary: { amount: 8000, currency: 'CNY' }, content: '<h1>录用通知书</h1><p>联系电话：{{联系方式}}</p>', templateFields: { customFields: { 联系方式: ' 0571-12345678 ' } } })
  await service.updateOffer(offer.id, { positionTitle: '修订岗位' })
  let context = await service.getOfferEmailContext(offer.id)
  assert.equal(offerTemplateFieldValues(context.templateFields)['联系方式'], '0571-12345678')
  await service.updateOffer(offer.id, { templateFields: { customFields: { 联系方式: '0571-87654321' } } })
  context = await service.getOfferEmailContext(offer.id)
  assert.equal(offerTemplateFieldValues(context.templateFields)['联系方式'], '0571-87654321')
  const original = (await service.getOffer(offer.id)).versions.find(version => version.version === 1)
  assert.equal(original?.templateFields?.customFields?.['联系方式'], '0571-12345678')
  await service.updateOffer(offer.id, { templateFields: { customFields: { 联系方式: '' } } })
  assert.equal(offerTemplateFieldValues((await service.getOfferEmailContext(offer.id)).templateFields)['联系方式'], '')
})
