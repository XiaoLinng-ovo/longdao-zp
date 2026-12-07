import { Fragment, Slice, type Node as ProseMirrorNode } from '@tiptap/pm/model'
import type { EditorState } from '@tiptap/pm/state'

export function matchPastedTypography(slice: Slice, state: EditorState): Slice {
  const destinationStyle = (state.storedMarks ?? state.selection.$from.marks())
    .find(mark => mark.type.name === 'textStyle')
  const mapNode = (node: ProseMirrorNode): ProseMirrorNode => {
    if (node.isInline) {
      const marks = node.marks.filter(mark => mark.type.name !== 'textStyle')
      if (destinationStyle) marks.push(destinationStyle)
      return node.mark(marks)
    }
    return node.copy(Fragment.fromArray(mapContent(node.content)))
  }
  const mapContent = (content: Fragment): ProseMirrorNode[] => {
    const nodes: ProseMirrorNode[] = []
    content.forEach(node => nodes.push(mapNode(node)))
    return nodes
  }
  return new Slice(Fragment.fromArray(mapContent(slice.content)), slice.openStart, slice.openEnd)
}
