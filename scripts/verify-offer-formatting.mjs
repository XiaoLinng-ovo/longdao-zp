import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { mkdir, writeFile } from 'node:fs/promises'

const root = resolve(import.meta.dirname, '..')
const origin = process.argv[2] || 'http://127.0.0.1:5175'
const output = join(root, 'reports/qa-2026-12-05-offer-formatting')
const requireRuntime = createRequire(join(process.env.CODEX_NODE_MODULES || join(homedir(), '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules'), 'playwright/package.json'))
const { chromium } = requireRuntime('playwright')
const stamp = '2026-12-05T01:00:00Z'
const workspace = { id: 'offer-format-qa', name: '隔离验收企业', kind: 'test', status: 'active', role: 'owner', serviceStatus: 'enabled', serviceAvailable: true, createdAt: stamp }
let template = { id: 'template-qa', name: '排版验收模板', filename: 'offer.html', content: '<h1>录用通知书</h1><p>{{候选人姓名}}，您好：</p><p>报到时请携带身份证。</p>', isActive: true, isDefault: true, createdAt: stamp, updatedAt: stamp }
const fixtures = {
  '/me': { user: { id: 'qa-user', name: '验收用户', email: 'qa@example.invalid', role: 'recruiter', departmentId: 'dept-qa', workspaceId: workspace.id, workspaceName: workspace.name, workspaceKind: 'test' }, sessionId: 'qa-session', method: 'session', workspaces: [workspace] },
  '/workspaces': [workspace], '/system/features': { recruitmentReportsEnabled: true }, '/trial-usage': { enforced: false, serviceStatus: 'enabled' }, '/auth/csrf': { token: 'isolated-format-csrf' },
  '/applications': [], '/offers/eligible-applications': [], '/candidates': [], '/jobs': [], '/departments': [], '/workflow-events': [], '/onboarding': [], '/offers': [],
  '/dashboard/notifications': { items: [], unreadCount: 0, nextBefore: null },
}
const requests = [], errors = [], checks = []
const browser = await chromium.launch({ headless: true })
try {
  await mkdir(output, { recursive: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const path = url.pathname.replace(/^\/api\/v1/u, '')
    requests.push({ path, method: request.method() })
    const send = data => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, data }) })
    if (request.method() === 'GET' && Object.hasOwn(fixtures, path)) return send(fixtures[path])
    if (request.method() === 'GET' && path === '/offer-templates') return send([template])
    if (request.method() === 'PATCH' && path === '/offer-templates/template-qa') {
      template = { ...template, ...request.postDataJSON() }
      return send(template)
    }
    errors.push('Unexpected isolated request: ' + request.method() + ' ' + path)
    return route.fulfill({ status: 501, contentType: 'application/json', body: JSON.stringify({ ok: false, error: { message: 'Undefined isolated request' } }) })
  })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin + '/offers')
  await page.getByRole('button', { name: 'Offer 模板', exact: true }).click()
  const dialog = page.locator('.offer-template-dialog')
  await dialog.getByRole('button', { name: /排版验收模板/ }).click()
  const editor = dialog.locator('.template-editor .rich-text-editor').first()
  const content = editor.locator('.tiptap')
  await content.waitFor()
  await content.evaluate(element => {
    element.editor.commands.setContent('<ol start="5"><li><p>前文</p></li><li><p>中间一</p></li><li><p>中间二</p></li><li><p>后文</p></li></ol>')
    const items = element.querySelectorAll('li p')
    const range = document.createRange()
    range.setStart(items[1].firstChild, 0)
    range.setEnd(items[2].firstChild, items[2].textContent.length)
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(range)
  })
  await editor.getByTitle('无序列表', { exact: true }).click()
  assert.deepEqual(await content.evaluate(element => Array.from(element.children).filter(node => node.textContent).map(node => [node.tagName, node.textContent])), [['OL', '前文'], ['UL', '中间一中间二'], ['OL', '后文']])
  assert.equal(await content.locator('ol').last().getAttribute('start'), '8')
  await editor.getByTitle('有序列表', { exact: true }).click()
  await editor.getByTitle('有序列表', { exact: true }).click()
  assert.deepEqual(await content.evaluate(element => Array.from(element.children).filter(node => node.textContent).map(node => [node.tagName, node.textContent])), [['OL', '前文'], ['P', '中间一'], ['P', '中间二'], ['OL', '后文']])
  checks.push('middle-list-selection-and-number-removal')
  await content.evaluate(element => {
    const current = element.editor
    current.commands.setContent('<p><span style="font-family: SimSun; font-size: 14pt">模板正文</span></p>')
    current.commands.setTextSelection(5)
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/html', '<p style="line-height:3;margin:40px"><span style="font-family:SimHei;font-size:32pt"><strong>引用内容</strong></span></p>')
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  const typography = await content.evaluate(element => {
    const original = element.querySelector('span')
    const pasted = element.querySelector('strong span') ?? element.querySelector('strong')
    const style = node => { const css = getComputedStyle(node); return [css.fontFamily, css.fontSize, css.lineHeight] }
    return { original: style(original), pasted: style(pasted), html: element.innerHTML }
  })
  assert.deepEqual(typography.pasted, typography.original)
  assert.doesNotMatch(typography.html, /SimHei|32pt|40px/)
  await page.screenshot({ path: join(output, 'matched-paste-typography.png') })
  checks.push('real-clipboard-matches-font-size-and-line-height')
  await content.evaluate((element, html) => element.editor.commands.setContent(html), template.content)
  await content.evaluate(element => {
    const last = element.querySelector('p:last-child')
    const range = document.createRange()
    range.selectNodeContents(last)
    const selection = window.getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
  })
  await editor.getByLabel('字体', { exact: true }).selectOption('SimSun')
  await editor.getByLabel('字号', { exact: true }).selectOption('18pt')
  await editor.getByRole('button', { name: '字体颜色：红色', exact: true }).click()
  await editor.getByTitle('下划线', { exact: true }).click()
  await editor.getByLabel('段落样式').selectOption('2')
  assert.match(await content.innerHTML(), /<h2>/u)
  await editor.getByLabel('段落样式').selectOption('paragraph')
  await editor.getByTitle('有序列表', { exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.template-editor .tiptap ol span')?.style.fontSize === '18pt')
  assert.equal(await editor.getByRole('button', { name: '字体颜色：红色' }).getAttribute('aria-pressed'), 'true')
  checks.push('selection-formatting-and-toolbar-state')
  for (const width of [1440, 768, 375, 320]) {
    await page.setViewportSize({ width, height: 1000 })
    await editor.scrollIntoViewIfNeeded()
    const overflow = await editor.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return { client: element.clientWidth, scroll: element.scrollWidth, left: bounds.left, right: bounds.right }
    })
    assert.ok(overflow.scroll <= overflow.client + 1 && overflow.left >= 0 && overflow.right <= width, JSON.stringify(overflow))
    await page.screenshot({ path: join(output, 'editor-' + width + '.png') })
    checks.push('responsive-' + width)
  }
  await page.setViewportSize({ width: 1440, height: 1000 })
  await dialog.getByRole('button', { name: '保存模板', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.template-editor input')?.value === '')
  assert.match(template.content, /font-family: SimSun/u)
  assert.match(template.content, /font-size: 18pt/u)
  assert.match(template.content, /color: rgb\(255, 0, 0\)/u)
  assert.match(template.content, /<ol>/u)
  assert.match(template.content, /<u>/u)
  checks.push('template-save-payload')
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await page.getByRole('button', { name: 'Offer 模板', exact: true }).click()
  await dialog.getByRole('button', { name: /排版验收模板/ }).click()
  await dialog.locator('.template-preview summary').click()
  assert.equal(await dialog.locator('.template-preview .tiptap').evaluate(element => element.firstElementChild?.tagName), 'H1')
  const previewText = await dialog.locator('.template-preview .tiptap').innerText()
  assert.ok(previewText.indexOf('录用通知书') < previewText.indexOf('候选人姓名'))
  checks.push('template-preview-preserves-title-before-greeting')
  const preview = dialog.locator('.template-preview .tiptap ol span')
  assert.equal(await preview.evaluate(element => getComputedStyle(element).fontFamily), 'SimSun')
  assert.equal(await preview.evaluate(element => getComputedStyle(element).color), 'rgb(255, 0, 0)')
  assert.equal(await preview.evaluate(element => element.style.fontSize), '18pt')
  await page.screenshot({ path: join(output, 'saved-preview.png') })
  checks.push('reopen-and-preview')
  assert.deepEqual(errors, [])
  assert.ok(!requests.some(request => /send-email/u.test(request.path)))
  checks.push('no-browser-errors-or-real-email')
} finally {
  await browser.close()
  await writeFile(join(output, 'verification.json'), JSON.stringify({ checks, errors, requests }, null, 2))
}
console.log(JSON.stringify({ passed: checks.length, checks, output }, null, 2))
