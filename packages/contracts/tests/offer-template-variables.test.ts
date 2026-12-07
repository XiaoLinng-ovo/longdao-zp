import { isCustomOfferVariableName, normalizeOfferCustomFields } from '../src/offer-template-variables.js'

function assert(condition: boolean, message: string) { if (!condition) throw new Error(message) }

const fields = normalizeOfferCustomFields({ 联系方式: ' 0571-12345678 ', 招聘联系人: '' })
assert(fields['联系方式'] === '0571-12345678' && fields['招聘联系人'] === '', 'custom values should normalize and allow clearing')
assert(isCustomOfferVariableName('招聘联系人'), 'custom Chinese names should be accepted')
assert(!isCustomOfferVariableName('候选人姓名'), 'built-in aliases must not be overridden')
for (const invalid of [null, [], 'x', { 联系方式: 1 }, { 联系方式: 'x'.repeat(1001) }, { candidateName: 'x' }, { 报到时间: 'x' }, { constructor: 'x' }, JSON.parse('{"__proto__":"x"}'), { ' 联系方式 ': 'x' }, { ['x'.repeat(81)]: 'x' }, Object.fromEntries(Array.from({ length: 51 }, (_, i) => ['item' + i, 'x']))]) {
  let rejected = false
  try { normalizeOfferCustomFields(invalid) } catch { rejected = true }
  assert(rejected, 'invalid custom fields must be rejected')
}
console.log('Offer custom template variable contract tests passed')
