// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import RichTextEditor from './RichTextEditor.vue'
import { bindOfferContent, synchronizeOfferContent } from '../utils/offerContent'
import type { Editor } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'

let app: App | undefined
let root: HTMLDivElement | undefined

async function flush() {
  for (let index = 0; index < 5; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

afterEach(() => {
  app?.unmount()
  app = undefined
  root?.remove()
})

describe('RichTextEditor template variables', () => {
  async function mountList(content: string) {
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(RichTextEditor, { modelValue: content + '<p>结束</p>' })
    app.mount(root)
    await flush()
    return (root.querySelector('.tiptap') as HTMLElement & { editor: Editor }).editor
  }

  function selectText(editor: Editor, first: string, last = first, endAtStart = false) {
    let from = 0, to = 0
    editor.state.doc.descendants((node, pos) => {
      if (node.isText && node.text === first) from = pos
      if (node.isText && node.text === last) to = pos + (endAtStart ? 0 : node.nodeSize)
    })
    editor.commands.setTextSelection({ from, to })
  }

  it('switches only middle list items, preserves references and trailing numbering, and undoes atomically', async () => {
    const html = '<ol start="5"><li><p>前文</p></li><li><p><strong><span data-offer-variable="jobTitle" data-offer-original="岗位">岗位</span></strong></p></li><li><p>薪资</p></li><li><p>后文</p></li></ol>'
    const editor = await mountList(html)
    const original = editor.getHTML()
    selectText(editor, '岗位', '薪资')
    root!.querySelector<HTMLButtonElement>('[title="无序列表"]')!.click()
    await flush()
    const blocks = Array.from(root!.querySelector('.tiptap')!.children).slice(0, -1)
    expect(blocks.map(block => block.tagName)).toEqual(['OL', 'UL', 'OL'])
    expect(blocks.map(block => block.textContent)).toEqual(['前文', '岗位薪资', '后文'])
    expect(blocks[0]!.getAttribute('start')).toBe('5')
    expect(blocks[2]!.getAttribute('start')).toBe('8')
    expect(root!.querySelector('ul strong [data-offer-variable="jobTitle"]')).not.toBeNull()
    editor.commands.undo()
    expect(editor.getHTML()).toBe(original)
    editor.commands.redo()
    expect(editor.getHTML()).toContain('<ul>')
  })

  it('changes only the cursor item from bullets to numbering', async () => {
    const editor = await mountList('<ul><li><p>前文</p></li><li><p>中间</p></li><li><p>后文</p></li></ul>')
    selectText(editor, '中间', '中间', true)
    root!.querySelector<HTMLButtonElement>('[title="有序列表"]')!.click()
    await flush()
    expect(Array.from(root!.querySelector('.tiptap')!.children).slice(0, -1).map(block => [block.tagName, block.textContent])).toEqual([['UL', '前文'], ['OL', '中间'], ['UL', '后文']])
  })

  it('removes several selected numbers atomically without changing surrounding items', async () => {
    const editor = await mountList('<ol start="5"><li><p>前文</p></li><li><p>中间一</p></li><li><p>中间二</p></li><li><p>后文</p></li></ol>')
    const original = editor.getHTML()
    selectText(editor, '中间一', '中间二')
    const { from, to } = editor.state.selection
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, to, from)))
    root!.querySelector<HTMLButtonElement>('[title="有序列表"]')!.click()
    await flush()
    expect(Array.from(root!.querySelector('.tiptap')!.children).slice(0, -1).map(block => [block.tagName, block.textContent])).toEqual([['OL', '前文'], ['P', '中间一'], ['P', '中间二'], ['OL', '后文']])
    expect(root!.querySelector('.tiptap > ol:last-of-type')?.getAttribute('start')).toBe('8')
    editor.commands.undo()
    expect(editor.getHTML()).toBe(original)
  })

  it('matches pasted typography to the insertion point while preserving emphasis and references', async () => {
    const editor = await mountList('<p><span style="font-family: SimSun; font-size: 14pt; color: #0000ff">模板正文</span></p>')
    selectText(editor, '模板正文')
    editor.commands.setTextSelection(editor.state.selection.to)
    editor.view.pasteHTML('<p style="line-height: 3; margin: 40px"><span style="font-family: SimHei; font-size: 32pt; color: red"><strong>引用内容</strong><span data-offer-variable="jobTitle" data-offer-original="工程师">工程师</span></span></p>', new Event('paste') as ClipboardEvent)
    const content = root!.querySelector('.tiptap')!
    expect(content.textContent).toContain('模板正文引用内容工程师')
    expect(content.querySelector('strong')?.textContent).toBe('引用内容')
    expect(content.querySelector('[data-offer-variable="jobTitle"]')?.textContent).toBe('工程师')
    expect(editor.getHTML()).not.toMatch(/32pt|SimHei|line-height|40px/)
    for (const span of content.querySelectorAll<HTMLElement>('span[style*="font-family"]')) {
      expect(span.style.fontFamily).toBe('SimSun')
      expect(span.style.fontSize).toBe('14pt')
      expect(span.style.color).toBe('rgb(0, 0, 255)')
    }
  })

  it('uses template defaults when pasting into unformatted body text', async () => {
    const editor = await mountList('<p>默认正文</p>')
    selectText(editor, '默认正文')
    editor.commands.setTextSelection(editor.state.selection.to)
    editor.view.pasteHTML('<p><span style="font-family: SimHei; font-size: 32pt">外部文字</span></p><p>第二段</p>', new Event('paste') as ClipboardEvent)
    expect(editor.getHTML()).not.toMatch(/font-family|font-size/)
    expect(editor.getHTML()).toContain('外部文字')
    expect(editor.getHTML()).toContain('<p>第二段</p>')
  })

  it('removes numbering only from selected middle items', async () => {
    const editor = await mountList('<ol><li><p>前文</p></li><li><p>中间</p></li><li><p>后文</p></li></ol>')
    selectText(editor, '中间')
    root!.querySelector<HTMLButtonElement>('[title="有序列表"]')!.click()
    await flush()
    expect(Array.from(root!.querySelector('.tiptap')!.children).slice(0, -1).map(block => [block.tagName, block.textContent])).toEqual([['OL', '前文'], ['P', '中间'], ['OL', '后文']])
    expect(root!.querySelector('.tiptap > ol:last-of-type')?.getAttribute('start')).toBe('3')
  })

  it('excludes an unselected next item when the selection ends at its text start', async () => {
    const editor = await mountList('<ol><li><p>前文</p></li><li><p>中间</p></li><li><p>后文</p></li></ol>')
    selectText(editor, '中间', '后文', true)
    root!.querySelector<HTMLButtonElement>('[title="无序列表"]')!.click()
    await flush()
    expect(Array.from(root!.querySelector('.tiptap')!.children).slice(0, -1).map(block => [block.tagName, block.textContent])).toEqual([['OL', '前文'], ['UL', '中间'], ['OL', '后文']])
  })

  it('offers only the requested fonts and colors and persists selected formatting across reloads', async () => {
    root = document.createElement('div')
    document.body.appendChild(root)
    let saved = ''
    app = createApp(RichTextEditor, { modelValue: '<p>录用通知</p>', 'onUpdate:modelValue': (value: string) => { saved = value } })
    app.mount(root)
    await flush()
    const editor = (root.querySelector('.tiptap') as HTMLElement & { editor: Editor }).editor
    editor.commands.selectAll()
    const change = async (label: string, value: string) => {
      const select = root!.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    }
    expect(Array.from(root.querySelectorAll('select[aria-label="字体"] option')).map(option => option.textContent)).toEqual(['字体', '宋体', '黑体'])
    expect(root.querySelectorAll('[aria-label="字体颜色"] button')).toHaveLength(5)
    await change('字体', 'SimSun')
    await change('字号', '18pt')
    root.querySelector<HTMLButtonElement>('[aria-label="字体颜色：红色"]')!.click()
    root.querySelector<HTMLButtonElement>('[title="下划线"]')!.click()
    await flush()
    expect(saved).toContain('font-family: SimSun')
    expect(saved).toContain('font-size: 18pt')
    expect(saved).toContain('color: rgb(255, 0, 0)')
    expect(saved).toContain('<u>')
    expect(root.querySelector('[aria-label="字体颜色：红色"]')?.getAttribute('aria-pressed')).toBe('true')
    await change('段落样式', '2')
    expect(saved).toContain('<h2>')
    await change('段落样式', 'paragraph')
    root.querySelector<HTMLButtonElement>('[title="有序列表"]')!.click()
    await flush()
    expect(saved).toContain('<ol>')
    app.unmount()
    app = createApp(RichTextEditor, { modelValue: saved, editable: false })
    app.mount(root)
    await flush()
    const span = root.querySelector<HTMLElement>('.rich-text-content span[style]')!
    expect(span.style.fontFamily).toBe('SimSun')
    expect(span.style.fontSize).toBe('18pt')
    expect(span.style.color).toBe('rgb(255, 0, 0)')
    expect(root.querySelector('.rich-text-content ol u')).not.toBeNull()
    expect(root.querySelector('[role="toolbar"]')).toBeNull()
  })

  it('keeps typography when a bound reference value changes', async () => {
    root = document.createElement('div')
    document.body.appendChild(root)
    const content = bindOfferContent('<p><span style="font-family: SimHei; font-size: 14pt; color: #0000ff">{{报到地点}}</span></p>', { reportingLocation: '旧地址' })
    app = createApp(RichTextEditor, { modelValue: content })
    app.mount(root)
    await flush()
    const updated = synchronizeOfferContent(root.querySelector('.rich-text-content')!.innerHTML, { reportingLocation: '新地址' })
    expect(updated).toContain('font-family: SimHei')
    expect(updated).toContain('font-size: 14pt')
    expect(updated).toContain('新地址')
    expect(updated).not.toContain('旧地址')
  })

  it('keeps every filled reference underlined after editing, serialization and field updates', async () => {
    root = document.createElement('div')
    document.body.appendChild(root)
    const values = { candidateName: '马良泽', jobTitle: '工程师', supervisorName: '刘凌', supervisorTitle: '负责人', startDate: '2026-11-12', reportingTime: '12:44', reportingLocation: '杭州', probationDuration: '1', probationSalaryMonths: '1', formalSalaryStartMonth: '2', probationSalary: '4000', baseSalary: '8000', payday: '15', invoiceTitle: '123', taxNumber: '123456', benefits: '五险一金', materials: '1. 身份证；\n2. 工资卡；' }
    const template = Object.keys(values).map(key => '<p><strong>{{' + key + '}}</strong></p>').join('') + '<p>普通正文不标记</p>'
    const model = { modelValue: bindOfferContent(template, values) }
    app = createApp(RichTextEditor, model)
    app.mount(root)
    await flush()
    const references = root.querySelectorAll<HTMLElement>('[data-offer-variable]')
    expect(references).toHaveLength(Object.keys(values).length)
    for (const reference of references) {
      expect(reference.style.textDecoration).toBe('underline')
      expect(reference.style.textUnderlineOffset).toBe('3px')
    }
    expect(root.querySelector('.rich-text-content p:last-child [style]')).toBeNull()
    const serialized = root.querySelector('.rich-text-content')!.innerHTML
    const nextValues = { ...values, baseSalary: '9000' }
    const updated = synchronizeOfferContent(serialized, nextValues)
    app.unmount()
    app = createApp(RichTextEditor, { modelValue: updated })
    app.mount(root)
    await flush()
    const salary = root.querySelector<HTMLElement>('[data-offer-variable="baseSalary"]')
    expect(salary?.textContent).toBe('9000')
    expect(salary?.style.textDecoration).toBe('underline')
    expect(root.querySelector('[data-offer-variable="materials"] br')).not.toBeNull()
  })
  it('preserves bound multiline materials and formatting through editor serialization', async () => {
    root = document.createElement('div')
    document.body.appendChild(root)
    const content = bindOfferContent('<p data-offer-role="onboarding-materials">{{入职材料}}</p><p><strong>{{报到地点}}</strong></p>', { materials: ['1. 身份证', '2. 工资卡'].join(String.fromCharCode(10)), reportingLocation: '旧地址' })
    app = createApp(RichTextEditor, { modelValue: content })
    app.mount(root)
    await flush()
    const serialized = root.querySelector('.rich-text-content')!.innerHTML
    expect(serialized).toContain('data-offer-variable="materials"')
    expect(serialized).toContain('data-offer-role="onboarding-materials"')
    const updated = synchronizeOfferContent(serialized, { materials: '1. 体检报告', reportingLocation: '新地址' })
    expect(new DOMParser().parseFromString(updated, 'text/html').body.textContent).toBe('1. 体检报告新地址')
    expect(updated).toContain('<strong>')
  })
  it('underlines only template variables without changing their text', async () => {
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(RichTextEditor, {
      modelValue: '<p>{{候选人姓名}} 和 {{岗位名称}}</p><p>这是一段普通正文。</p>',
    })
    app.mount(root)
    await flush()

    const content = root.querySelector('.rich-text-content')
    const variables = content?.querySelectorAll('.template-variable')
    expect(variables).toHaveLength(2)
    expect(Array.from(variables ?? []).map((element) => element.textContent)).toEqual([
      '{{候选人姓名}}',
      '{{岗位名称}}',
    ])
    expect(content?.querySelector('p:last-child .template-variable')).toBeNull()
    expect(content?.textContent).toContain('这是一段普通正文。')
  })
})
