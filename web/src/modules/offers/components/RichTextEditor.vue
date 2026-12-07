<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { EditorContent, useEditor } from '@tiptap/vue-3'
import StarterKit from '@tiptap/starter-kit'
import Underline from '@tiptap/extension-underline'
import Placeholder from '@tiptap/extension-placeholder'
import { Color, FontFamily, FontSize, TextStyle } from '@tiptap/extension-text-style'
import { OFFER_FONT_FAMILIES, OFFER_FONT_SIZES, OFFER_TEXT_COLORS } from '@smartrecruit-pro/contracts'
import { Bold, Italic, List, ListOrdered, Redo2, Underline as UnderlineIcon, Undo2 } from '@lucide/vue'
import { Extension, Mark, mergeAttributes } from '@tiptap/core'
import type { Node as ProseMirrorNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { normalizeRichHtml } from '../utils/richText'
import { SelectionListShortcuts, toggleSelectedList } from '../utils/selectionList'
import { matchPastedTypography } from '../utils/pasteTypography'

function variableDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = []

  doc.descendants((node, position) => {
    if (!node.isText || !node.text) return

    for (const match of node.text.matchAll(/\{\{[^{}\n]+?\}\}/gu)) {
      decorations.push(Decoration.inline(
        position + match.index,
        position + match.index + match[0].length,
        { class: 'template-variable' },
      ))
    }
  })

  return DecorationSet.create(doc, decorations)
}

const OfferReference = Mark.create({
  name: 'offerReference',
  inclusive: false,
  addAttributes() {
    return {
      variable: { default: null, parseHTML: element => element.getAttribute('data-offer-variable'), renderHTML: attributes => ({ 'data-offer-variable': attributes.variable }) },
      original: { default: null, parseHTML: element => element.getAttribute('data-offer-original'), renderHTML: attributes => ({ 'data-offer-original': attributes.original }) },
    }
  },
  parseHTML: () => [{ tag: 'span[data-offer-variable]' }],
  renderHTML: ({ HTMLAttributes }) => ['span', mergeAttributes(HTMLAttributes, { style: 'text-decoration: underline; text-underline-offset: 3px;' }), 0],
})

const OfferBlockRole = Extension.create({
  name: 'offerBlockRole',
  addGlobalAttributes() {
    return [{ types: ['paragraph', 'heading', 'listItem', 'bulletList', 'orderedList'], attributes: {
      offerRole: { default: null, parseHTML: element => element.getAttribute('data-offer-role'), renderHTML: attributes => attributes.offerRole ? { 'data-offer-role': attributes.offerRole } : {} },
    } }]
  },
})

const TemplateVariableUnderline = Extension.create({
  name: 'templateVariableUnderline',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('templateVariableUnderline'),
      state: {
        init: (_config, state) => variableDecorations(state.doc),
        apply: (transaction, previous) => transaction.docChanged
          ? variableDecorations(transaction.doc)
          : previous,
      },
      props: {
        decorations(state) {
          return this.getState(state)
        },
      },
    })]
  },
})

const props = withDefaults(defineProps<{
  modelValue: string
  placeholder?: string
  editable?: boolean
  showToolbar?: boolean
  minHeight?: number
  variables?: Array<{ value: string; label: string }>
}>(), {
  placeholder: '开始编辑邮件正文...',
  editable: true,
  showToolbar: true,
  minHeight: 280,
  variables: () => [],
})

const emit = defineEmits<{ 'update:modelValue': [value: string] }>()
const revision = ref(0)

const editor = useEditor({
  content: normalizeRichHtml(props.modelValue),
  editable: props.editable,
  extensions: [
    StarterKit.configure({ heading: { levels: [1, 2, 3] }, underline: false }),
    Underline,
    TextStyle,
    FontFamily,
    FontSize,
    Color,
    Placeholder.configure({ placeholder: props.placeholder }),
    TemplateVariableUnderline,
    OfferReference,
    OfferBlockRole,
    SelectionListShortcuts,
  ],
  editorProps: {
    transformPasted: (slice, view) => matchPastedTypography(slice, view.state),
    attributes: {
      class: 'rich-text-content',
      'aria-label': 'Offer 邮件正文',
    },
  },
  onUpdate: ({ editor: current }) => emit('update:modelValue', current.getHTML()),
  onTransaction: () => { revision.value += 1 },
})

const currentEditor = computed(() => {
  revision.value
  return editor.value
})

watch(() => props.modelValue, (value) => {
  if (!editor.value) return
  const next = normalizeRichHtml(value)
  if (next === editor.value.getHTML()) return
  editor.value.commands.setContent(next, { emitUpdate: false })
  revision.value += 1
})

watch(() => props.editable, (editable) => editor.value?.setEditable(editable))

const textStyle = computed(() => {
  revision.value
  return editor.value?.getAttributes('textStyle') ?? {}
})
const blockStyle = computed(() => {
  revision.value
  return editor.value?.isActive('heading') ? String(editor.value.getAttributes('heading').level) : 'paragraph'
})

function setBlockStyle(value: string) {
  if (value === 'paragraph') currentEditor.value?.chain().focus().setParagraph().run()
  else if (['1', '2', '3'].includes(value)) currentEditor.value?.chain().focus().setHeading({ level: Number(value) as 1 | 2 | 3 }).run()
}

function setFontFamily(value: string) {
  if (OFFER_FONT_FAMILIES.some(font => font.value === value)) currentEditor.value?.chain().focus().setFontFamily(value).run()
}

function setFontSize(value: string) {
  if (OFFER_FONT_SIZES.some(size => String(size) + 'pt' === value)) currentEditor.value?.chain().focus().setFontSize(value).run()
}

function colorIsActive(value: string) {
  const color = textStyle.value.color?.toLowerCase().replace(/\s/gu, '')
  const rgb = value.slice(1).match(/.{2}/gu)?.map(part => parseInt(part, 16)).join(',')
  return color === value || color === 'rgb(' + rgb + ')'
}

function insertVariable(value: string) {
  if (!value || !editor.value) return
  editor.value.chain().focus().insertContent(value).run()
}
</script>

<template>
  <div class="rich-text-editor" :class="{ 'display-only': !editable }">
    <div v-if="showToolbar && editable" class="rich-text-toolbar" role="toolbar" aria-label="正文格式">
      <select class="format-picker font-picker" aria-label="字体" title="字体" :value="textStyle.fontFamily ?? ''" @change="setFontFamily(($event.target as HTMLSelectElement).value)">
        <option value="" disabled>字体</option>
        <option v-for="font in OFFER_FONT_FAMILIES" :key="font.value" :value="font.value" :style="{ fontFamily: font.value }">{{ font.label }}</option>
      </select>
      <select class="format-picker size-picker" aria-label="字号" title="字号（磅）" :value="textStyle.fontSize ?? ''" @change="setFontSize(($event.target as HTMLSelectElement).value)">
        <option value="" disabled>字号</option>
        <option v-for="size in OFFER_FONT_SIZES" :key="size" :value="String(size) + 'pt'">{{ size }} 磅</option>
      </select>
      <select class="format-picker block-picker" aria-label="段落样式" title="标题与正文" :value="blockStyle" @change="setBlockStyle(($event.target as HTMLSelectElement).value)">
        <option value="paragraph">正文</option>
        <option value="1">标题</option>
        <option value="2">标题 1</option>
        <option value="3">标题 2</option>
      </select>
      <span class="toolbar-divider" />
      <button type="button" title="加粗" :class="{ active: currentEditor?.isActive('bold') }" @mousedown.prevent @click="currentEditor?.chain().focus().toggleBold().run()"><Bold :size="16" /></button>
      <button type="button" title="斜体" :class="{ active: currentEditor?.isActive('italic') }" @mousedown.prevent @click="currentEditor?.chain().focus().toggleItalic().run()"><Italic :size="16" /></button>
      <button type="button" title="下划线" :class="{ active: currentEditor?.isActive('underline') }" @mousedown.prevent @click="currentEditor?.chain().focus().toggleUnderline().run()"><UnderlineIcon :size="16" /></button>
      <span class="toolbar-divider" />
      <div class="text-color-palette" role="group" aria-label="字体颜色">
        <button v-for="color in OFFER_TEXT_COLORS" :key="color.value" class="color-button" type="button" :title="'字体颜色：' + color.label" :aria-label="'字体颜色：' + color.label" :aria-pressed="colorIsActive(color.value)" :class="{ active: colorIsActive(color.value) }" @mousedown.prevent @click="currentEditor?.chain().focus().setColor(color.value).run()">
          <span class="color-swatch" :style="{ backgroundColor: color.value }" />
        </button>
      </div>
      <span class="toolbar-divider" />
      <button type="button" title="无序列表" :class="{ active: currentEditor?.isActive('bulletList') }" @mousedown.prevent @click="currentEditor && toggleSelectedList(currentEditor, 'bulletList')"><List :size="16" /></button>
      <button type="button" title="有序列表" :class="{ active: currentEditor?.isActive('orderedList') }" @mousedown.prevent @click="currentEditor && toggleSelectedList(currentEditor, 'orderedList')"><ListOrdered :size="16" /></button>
      <span class="toolbar-divider" />
      <div class="history-actions" role="group" aria-label="历史操作">
        <button type="button" title="撤销" :disabled="!currentEditor?.can().chain().focus().undo().run()" @mousedown.prevent @click="currentEditor?.chain().focus().undo().run()"><Undo2 :size="16" /></button>
        <button type="button" title="重做" :disabled="!currentEditor?.can().chain().focus().redo().run()" @mousedown.prevent @click="currentEditor?.chain().focus().redo().run()"><Redo2 :size="16" /></button>
      </div>
      <select v-if="variables.length" class="variable-picker" aria-label="插入模板变量" @change="insertVariable(($event.target as HTMLSelectElement).value); ($event.target as HTMLSelectElement).value = ''">
        <option value="">插入变量</option>
        <option v-for="variable in variables" :key="variable.value" :value="variable.value">{{ variable.label }}</option>
      </select>
    </div>
    <EditorContent :editor="editor" class="rich-text-surface" :style="{ minHeight: `${minHeight}px` }" />
  </div>
</template>

<style scoped>
.rich-text-editor { overflow: hidden; border: 1px solid var(--border, #dbe3ef); border-radius: 7px; background: #fff; }
.rich-text-toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: 3px; padding: 7px; border-bottom: 1px solid #e5eaf0; background: #f8fafb; }
.rich-text-toolbar button { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; padding: 0; border: 1px solid transparent; border-radius: 5px; background: transparent; color: #4c5b6d; cursor: pointer; }
.rich-text-toolbar button:hover:not(:disabled), .rich-text-toolbar button.active { border-color: #c8d6ce; background: #eaf3ed; color: #275b3d; }
.rich-text-toolbar button:disabled { color: #b5bdc7; cursor: default; }
.toolbar-divider { width: 1px; height: 20px; margin: 0 4px; background: #dce3e9; }
.format-picker { height: 30px; min-width: 0; padding: 3px 6px; border: 1px solid #d5dde5; border-radius: 4px; background: #fff; color: #263044; font-size: 12px; }
.font-picker { width: 80px; }
.size-picker { width: 78px; }
.block-picker { width: 84px; }
.text-color-palette { display: flex; align-items: center; gap: 1px; }
.history-actions { display: flex; align-items: center; gap: 3px; }
.rich-text-toolbar .color-button { width: 26px; height: 30px; }
.color-swatch { display: block; width: 14px; height: 14px; border: 1px solid rgba(0, 0, 0, .22); border-radius: 2px; }
.rich-text-toolbar button:focus-visible, .format-picker:focus-visible, .variable-picker:focus-visible { outline: 2px solid #34764c; outline-offset: 1px; }
.variable-picker { min-width: 112px; height: 30px; margin-left: auto; padding: 3px 7px; border: 1px solid #d5dde5; border-radius: 5px; background: #fff; color: #405064; font-size: 12px; }
.rich-text-surface { min-width: 0; overflow: auto; }
.rich-text-editor.display-only { border: 0; border-radius: 0; background: transparent; }
.rich-text-editor.display-only .rich-text-surface { overflow: visible; }
:deep(.rich-text-content) { min-height: inherit; padding: 18px 20px; box-sizing: border-box; color: #263044; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", Arial, sans-serif; font-size: 16px; line-height: 1.85; outline: none; overflow-wrap: anywhere; }
:deep(.rich-text-content:focus) { box-shadow: inset 0 0 0 2px rgba(52, 118, 76, .18); }
:deep(.rich-text-content p) { margin: 0 0 12px; text-indent: 2em; }
:deep(.rich-text-content h1) { margin: 0 0 24px; color: #172033; font-size: 28px; line-height: 1.4; text-align: center; }
:deep(.rich-text-content h2) { margin: 24px 0 12px; padding-bottom: 6px; border-bottom: 1px solid #e1e6ec; color: #172033; font-size: 19px; line-height: 1.5; }
:deep(.rich-text-content h3) { margin: 20px 0 10px; color: #172033; font-size: 17px; line-height: 1.5; }
:deep(.rich-text-content ul), :deep(.rich-text-content ol) { margin: 0 0 14px; padding-left: 28px; }
:deep(.rich-text-content li) { margin: 0 0 7px; }
:deep(.rich-text-content li > p) { margin: 0; text-indent: 0; }
:deep(.rich-text-content p.is-editor-empty:first-child::before) { height: 0; float: left; color: #9aa5b1; content: attr(data-placeholder); pointer-events: none; }
:deep(.rich-text-content .template-variable), :deep(.rich-text-content [data-offer-variable]) { text-decoration-line: underline; text-decoration-color: #4f9280; text-decoration-thickness: 1.5px; text-underline-offset: 3px; }
.rich-text-editor.display-only :deep(.rich-text-content) { padding: 0; font-size: 14px; line-height: 1.75; }
.rich-text-editor.display-only :deep(.rich-text-content h1) { margin-bottom: 18px; font-size: 22px; text-align: center; }
.rich-text-editor.display-only :deep(.rich-text-content h2) { font-size: 16px; }
</style>
