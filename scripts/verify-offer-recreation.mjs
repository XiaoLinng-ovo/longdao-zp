import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'
const origin = process.argv[2] || 'http://127.0.0.1:5175'
const output = resolve(import.meta.dirname, '../reports/qa-2026-12-05-offer-recreation')
const runtime = createRequire(join(process.env.CODEX_NODE_MODULES || join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules'), 'playwright/package.json'))
const { chromium } = runtime('playwright')
const stamp = '2026-12-05T01:00:00Z'
const workspace = { id: 'qa-recreation', name: '隔离验收企业', kind: 'test', status: 'active', role: 'owner', serviceStatus: 'enabled', serviceAvailable: true, createdAt: stamp }
const application = { id: 'qa-application', code: 'APP-QA', candidateId: 'qa-candidate', jobId: 'qa-job', status: 'offer_approval' }
const version = { id: 'qa-version', version: 1, positionTitle: 'AI应用工程师（应届培养）', departmentId: 'qa-dept', employmentType: 'full_time', startDate: '2026-11-03', reportingLocation: '杭州', templateFields: { probationSalaryMonths: '1', formalSalaryStartMonth: '2' }, compensation: { baseSalary: { amount: 8000, currency: 'CNY' }, probationSalary: { amount: 7000, currency: 'CNY' } }, benefits: [], materials: [], content: '<p>{{候选人姓名}}，您好：</p><p>原录用条款</p>' }
const offer = { id: 'qa-old-offer', code: 'OFF-QA', applicationId: application.id, status: 'cancelled', currentVersionId: version.id, version: 1, versions: [version], updatedAt: stamp, createdAt: stamp }
const fixtures = {
  '/me': { user: { id: 'qa-user', name: '验收用户', email: 'qa@example.invalid', role: 'recruiter', departmentId: 'qa-dept', workspaceId: workspace.id, workspaceName: workspace.name, workspaceKind: 'test' }, sessionId: 'qa-session', method: 'session', workspaces: [workspace] },
  '/workspaces': [workspace], '/system/features': { recruitmentReportsEnabled: true }, '/trial-usage': { enforced: false, serviceStatus: 'enabled' }, '/auth/csrf': { token: 'isolated-qa' },
  '/applications': [application], '/offers/eligible-applications': [application], '/candidates': [{ id: 'qa-candidate', fullName: '重建验收候选人', code: 'CAN-QA' }],
  '/jobs': [{ id: 'qa-job', code: 'JOB-QA', title: version.positionTitle, departmentId: 'qa-dept', department: '技术部', status: 'published', employmentType: 'full_time', location: '杭州', createdAt: stamp, updatedAt: stamp }],
  '/departments': [{ id: 'qa-dept', name: '技术部' }], '/workflow-events': [], '/onboarding': [], '/offers': [offer], '/offers/qa-old-offer': offer, '/offer-templates': [], '/dashboard/notifications': { items: [], unreadCount: 0, nextBefore: null },
}
version.content = '<h1>录用通知书</h1><p>{{候选人姓名}}，您好：</p><p>原录用条款</p><h2>四、联系方式</h2><p>联系电话：{{联系方式}}</p><p>联系人：{{招聘联系人}}</p>'
fixtures['/offer-templates'] = [{ id: 'qa-contact-template', name: '联系方式验收模板', filename: 'offer.html', content: version.content, isActive: true, isDefault: true, createdAt: stamp, updatedAt: stamp }]
fixtures['/candidates'][0].email = 'qa@example.invalid'
fixtures['/offers/qa-created'] = { ...offer, id: 'qa-created', status: 'draft' }
const errors = [], checks = []
let saved, preview
const browser = await chromium.launch({ headless: true })
try {
  await mkdir(output, { recursive: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 }, locale: 'zh-CN' })
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const path = url.pathname.slice('/api/v1'.length)
    const send = data => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data }) })
    if (request.method() === 'GET' && Object.hasOwn(fixtures, path)) return send(fixtures[path])
    if (request.method() === 'POST' && path === '/offers') {
      saved = request.postDataJSON()
      fixtures['/offers/qa-created'] = { ...offer, id: 'qa-created', status: 'draft', versions: [{ ...version, content: saved.content, templateFields: saved.templateFields }] }
      return send(fixtures['/offers/qa-created'])
    }
    if (request.method() === 'PATCH' && path === '/offers/qa-created') {
      const input = request.postDataJSON(), current = fixtures[path]
      const nextVersion = current.version + 1, nextId = 'qa-revised-version-' + nextVersion
      fixtures[path] = { ...current, version: nextVersion, currentVersionId: nextId, versions: [...current.versions, { ...current.versions.at(-1), ...input, version: nextVersion, id: nextId }] }
      return send(fixtures[path])
    }
    if (request.method() === 'POST' && path === '/offers/qa-created/email-preview') { preview = request.postDataJSON(); return send({ ...preview, versionId: fixtures['/offers/qa-created'].currentVersionId }) }
    errors.push('Unexpected isolated request: ' + request.method() + ' ' + path)
    return route.fulfill({ status: 501, body: '{}' })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/offers')
  await page.getByRole('button', { name: '新建 Offer', exact: true }).click()
  const fresh = page.locator('.offer-create-dialog')
  await fresh.locator('select').first().selectOption(application.id)
  await fresh.getByLabel('联系方式', { exact: true }).fill('0571-12345678')
  await fresh.getByLabel('招聘联系人', { exact: true }).fill('李老师')
  assert.match(await fresh.locator('.rich-text-content').innerText(), /0571-12345678/u)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    const field = fresh.getByLabel('联系方式', { exact: true })
    await field.scrollIntoViewIfNeeded()
    const bounds = await field.boundingBox()
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width)
    await page.screenshot({ path: join(output, 'custom-field-' + width + '.png') })
  }
  await fresh.getByRole('button', { name: '取消', exact: true }).click()
  await page.setViewportSize({ width: 1280, height: 1000 })
  checks.push('new-offer-generates-custom-template-inputs-and-updates-body-without-overflow')
  await page.getByRole('button', { name: '重新创建', exact: true }).click()
  const dialog = page.locator('.offer-create-dialog')
  const select = dialog.locator('select').first()
  await page.waitForFunction(() => document.querySelector('.offer-create-dialog select')?.value === 'qa-application')
  assert.match(await select.locator('option:checked').innerText(), /重建验收候选人/u)
  assert.match(await dialog.locator('.rich-text-content').innerText(), /重建验收候选人/u)
  checks.push('recreation-restores-original-application-and-candidate')
  assert.equal(await dialog.getByLabel('联系方式', { exact: true }).inputValue(), '')
  await dialog.getByLabel('联系方式', { exact: true }).fill('0571-12345678')
  await dialog.getByLabel('招聘联系人', { exact: true }).fill('李老师')
  await page.screenshot({ path: join(output, 'recreated-application.png') })
  await dialog.getByRole('button', { name: '保存草稿', exact: true }).click()
  await page.waitForFunction(() => !document.querySelector('.offer-create-dialog'))
  assert.equal(saved.applicationId, application.id)
  assert.equal(saved.baseSalary.amount, 8000)
  assert.equal(saved.reportingLocation, '杭州')
  assert.equal(saved.templateFields.customFields['联系方式'], '0571-12345678')
  assert.equal(saved.templateFields.customFields['招聘联系人'], '李老师')
  checks.push('save-draft-retains-application-and-original-terms')
  await page.goto(origin + '/offers/qa-created')
  await page.getByRole('button', { name: '编辑', exact: true }).click()
  const revise = page.locator('.offer-revise-dialog')
  assert.equal(await revise.getByLabel('联系方式', { exact: true }).inputValue(), '0571-12345678')
  await revise.getByLabel('联系方式', { exact: true }).fill('0571-87654321')
  await revise.getByRole('button', { name: '保存修订', exact: true }).click()
  await revise.waitFor({ state: 'hidden' })
  assert.equal(fixtures['/offers/qa-created'].versions.at(-1).templateFields.customFields['联系方式'], '0571-87654321')
  checks.push('custom-values-survive-save-reopen-and-revision')
  // Simulate an older draft created before custom fields were available.
  const legacy = fixtures['/offers/qa-created'].versions.at(-1)
  legacy.templateFields = { ...legacy.templateFields, customFields: {} }
  legacy.content = version.content
  await page.reload()
  await page.getByRole('button', { name: '发送 Offer', exact: true }).click()
  const email = page.locator('.offer-email-dialog')
  const body = email.locator('#offer-email-editor .rich-text-content')
  await email.getByLabel('联系方式', { exact: true }).fill('0571-87654321')
  await email.getByLabel('招聘联系人', { exact: true }).fill('李老师')
  assert.match(await body.innerText(), /0571-87654321/u)
  const assertTitleFirst = async () => {
    const blocks = await body.evaluate(element => Array.from(element.children).map(node => ({ tag: node.tagName, text: node.textContent, top: node.getBoundingClientRect().top })))
    assert.equal(blocks[0].tag, 'H1')
    assert.equal(blocks[0].text, '录用通知书')
    assert.match(blocks[1].text, /重建验收候选人，您好：/u)
    assert.ok(blocks[0].top < blocks[1].top)
  }
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 1000 })
    const contact = email.getByLabel('联系方式', { exact: true })
    await contact.scrollIntoViewIfNeeded()
    const bounds = await contact.boundingBox()
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width)
    await page.screenshot({ path: join(output, 'send-custom-fields-' + width + '.png') })
    await assertTitleFirst()
    await page.screenshot({ path: join(output, 'title-first-' + width + '.png') })
  }
  checks.push('email-composer-keeps-template-title-above-greeting-desktop-and-mobile')
  await email.getByRole('button', { name: '预览邮件', exact: true }).click()
  await page.waitForFunction(() => Boolean(document.querySelector('.email-final-preview iframe')))
  assert.equal(fixtures['/offers/qa-created'].versions.at(-1).templateFields.customFields['联系方式'], '0571-87654321')
  checks.push('legacy-draft-custom-fields-filled-and-saved-in-send-window')
  assert.ok(preview.html.indexOf('录用通知书') < preview.html.indexOf('重建验收候选人'))
  assert.match(preview.html, /0571-87654321/u)
  assert.ok(!preview.html.includes('{{联系方式}}'))
  const finalBody = email.frameLocator('iframe').locator('body')
  assert.equal(await finalBody.locator(':scope > h1').first().innerText(), '录用通知书')
  checks.push('final-email-preview-retains-template-order-without-sending')
  assert.deepEqual(errors, [])
  checks.push('no-browser-errors-or-business-writes')
} finally {
  await browser.close()
  await writeFile(join(output, 'verification.json'), JSON.stringify({ checks, errors }, null, 2))
}
console.log(JSON.stringify({ passed: checks.length, checks, output }, null, 2))
