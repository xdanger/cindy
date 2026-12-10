import { joinTextblockBackward, joinTextblockForward } from '@tiptap/pm/commands';
import type { Node as PMNode, NodeType } from '@tiptap/pm/model';
import { liftListItem } from '@tiptap/pm/schema-list';
import type { EditorState, Transaction } from '@tiptap/pm/state';
import { canJoin } from '@tiptap/pm/transform';

const splitListGapByDoc = new WeakMap<PMNode, number>();

export function isInsideListItem(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type.name === 'listItem') return true;
  }
  return false;
}

export function isEmptyListItem(state: EditorState): boolean {
  const { $from, empty } = state.selection;
  if (!empty) return false;
  for (let d = $from.depth; d > 0; d -= 1) {
    const node = $from.node(d);
    if (node.type.name === 'listItem') {
      return (
        node.childCount === 1 &&
        node.firstChild?.type.name === 'paragraph' &&
        node.firstChild.content.size === 0
      );
    }
  }
  return false;
}

function isListNodeTypeName(name: string | undefined): boolean {
  return name === 'bulletList' || name === 'orderedList';
}

function isDirectListItemParagraphEnd(listNode: PMNode): boolean {
  let parent: PMNode | null = null;
  let scan: PMNode | null = listNode;
  while (scan && !scan.isTextblock) {
    if (!isListNodeTypeName(scan.type.name) && scan.type.name !== 'listItem') {
      return false;
    }
    parent = scan;
    scan = scan.lastChild;
  }
  return scan?.type.name === 'paragraph' && parent?.type.name === 'listItem';
}

function isUnquotedListItemParagraphPath(
  $from: EditorState['selection']['$from'],
  listDepth: number,
): boolean {
  if ($from.parent.type.name !== 'paragraph' || $from.depth <= listDepth) {
    return false;
  }
  if ($from.node($from.depth - 1).type.name !== 'listItem') {
    return false;
  }
  for (let depth = $from.depth - 1; depth >= listDepth; depth -= 1) {
    const name = $from.node(depth).type.name;
    if (name !== 'listItem' && !isListNodeTypeName(name)) {
      return false;
    }
  }
  return true;
}

export function liftListItemWithSplitTracking(
  itemType: NodeType,
  state: EditorState,
  dispatch: (tr: Transaction) => void,
): boolean {
  return liftListItem(itemType)(state, (tr) => {
    const $sel = tr.selection.$from;
    if ($sel.depth >= 1) {
      const gapPos = $sel.before();
      const before = tr.doc.resolve(gapPos).nodeBefore;
      const after = tr.doc.resolve($sel.after()).nodeAfter;
      if (before && after && before.type === after.type && isListNodeTypeName(before.type.name)) {
        splitListGapByDoc.set(tr.doc, gapPos);
      }
    }
    dispatch(tr);
  });
}

function canRejoinAdjacentLists(
  before: PMNode | null,
  after: PMNode | null,
  isSplitGap: boolean,
): boolean {
  if (!before || !after || before.type !== after.type) return false;
  if (before.type.name === 'bulletList') {
    return before.attrs.marker === after.attrs.marker;
  }
  if (before.type.name === 'orderedList') {
    if (isSplitGap) return true;
    const beforeStart = Number(before.attrs.start) || 1;
    const afterStart = Number(after.attrs.start) || 1;
    return afterStart === beforeStart + before.childCount;
  }
  return false;
}

function dispatchWithListRejoin(
  dispatch: (tr: Transaction) => void,
  listDepth: number,
  isSplitGap: boolean,
): (tr: Transaction) => void {
  return (tr) => {
    const $sel = tr.selection.$from;
    if ($sel.depth >= listDepth) {
      const afterListPos = $sel.after(listDepth);
      const $boundary = tr.doc.resolve(afterListPos);
      if (
        canRejoinAdjacentLists($boundary.nodeBefore, $boundary.nodeAfter, isSplitGap) &&
        canJoin(tr.doc, afterListPos)
      ) {
        tr.join(afterListPos);
      }
    }
    dispatch(tr);
  };
}

export function joinParagraphBackwardIntoList(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== 'paragraph' || $from.parentOffset !== 0) {
    return false;
  }
  const gapPos = $from.before();
  const prev = state.doc.resolve(gapPos).nodeBefore;
  if (!prev || !isListNodeTypeName(prev.type.name)) {
    return false;
  }
  if ($from.parent.content.size > 0 && !isDirectListItemParagraphEnd(prev)) {
    return true;
  }
  const listDepth = $from.depth;
  const isSplitGap = splitListGapByDoc.get(state.doc) === gapPos;
  if (joinTextblockBackward(state, dispatchWithListRejoin(dispatch, listDepth, isSplitGap))) {
    return true;
  }
  return true;
}

export function joinParagraphForwardIntoList(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  if (
    !empty ||
    $from.parent.content.size === 0 ||
    $from.parentOffset !== $from.parent.content.size ||
    !isInsideListItem(state)
  ) {
    return false;
  }
  for (let d = $from.depth; d > 0; d -= 1) {
    const node = $from.node(d);
    if ($from.index(d - 1) < $from.node(d - 1).childCount - 1) {
      if (isListNodeTypeName(node.type.name)) {
        const gapPos = $from.after(d);
        const next = state.doc.resolve(gapPos).nodeAfter;
        if (next?.type.name === 'paragraph') {
          if (next.content.size > 0 && !isUnquotedListItemParagraphPath($from, d)) {
            return true;
          }
          const isSplitGap = splitListGapByDoc.get(state.doc) === gapPos;
          if (joinTextblockForward(state, dispatchWithListRejoin(dispatch, d, isSplitGap))) {
            return true;
          }
          return true;
        }
      }
      return false;
    }
  }
  return false;
}
