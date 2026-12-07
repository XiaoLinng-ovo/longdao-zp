import { Extension, type Editor } from '@tiptap/core'
import { EditorState, Selection, TextSelection } from '@tiptap/pm/state'
import { liftListItem } from '@tiptap/pm/schema-list'

export function toggleSelectedList(editor: Editor, target: 'bulletList' | 'orderedList'): boolean {
  return editor.chain().focus().command(({ tr, state, commands }) => {
    const { $from, $to, empty } = tr.selection
    for (let depth = $from.depth; depth > 0; depth--) {
      const list = $from.node(depth)
      if (!['bulletList', 'orderedList'].includes(list.type.name)) continue
      if ($to.pos > $from.end(depth)) continue
      const first = $from.index(depth)
      let last = $to.index(depth)
      // A selection ending at the start of the next item does not include it.
      if (!empty && last > first && $to.depth > depth + 1 && $to.pos === $to.start(depth + 1) + 1) {
        last--
        const end = $to.before(depth + 1) - 2
        tr.setSelection(TextSelection.create(tr.doc, tr.selection.anchor > tr.selection.head ? end : $from.pos, tr.selection.anchor > tr.selection.head ? $from.pos : end))
      }
      const offsets: number[] = []
      list.forEach((_node, offset) => { offsets.push(offset) })
      const listStart = $from.start(depth)
      // Split from the end so offsets stay valid and undo remains atomic.
      if (last < list.childCount - 1) {
        const end = listStart + offsets[last + 1]!
        tr.split(end, 1)
        if (list.type.name === 'orderedList') {
          tr.setNodeMarkup(end + 1, undefined, { ...list.attrs, start: Number(list.attrs.start ?? 1) + last + 1 })
        }
      }
      if (first > 0) tr.split(listStart + offsets[first]!, 1)
      if (list.type.name === target) {
        // The list command maps its own positions; preceding splits must not be mapped twice.
        const isolated = EditorState.create({ schema: state.schema, doc: tr.doc, selection: tr.selection })
        return liftListItem(state.schema.nodes.listItem!)(isolated, lifted => {
          lifted.steps.forEach(step => tr.step(step))
          tr.setSelection(Selection.fromJSON(tr.doc, lifted.selection.toJSON()))
        })
      }
      const selectedList = tr.selection.$from
      tr.setNodeMarkup(selectedList.before(depth), state.schema.nodes[target], { ...list.attrs, start: 1 })
      return true
    }
    return commands.toggleList(target, 'listItem')
  }).run()
}

export const SelectionListShortcuts = Extension.create({
  name: 'offerSelectionListShortcuts',
  priority: 1100,
  addKeyboardShortcuts() {
    return {
      'Mod-Shift-7': () => toggleSelectedList(this.editor, 'orderedList'),
      'Mod-Shift-8': () => toggleSelectedList(this.editor, 'bulletList'),
    }
  },
})
