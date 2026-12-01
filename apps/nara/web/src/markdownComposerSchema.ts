import {
  InputRule,
  Mark,
  Node,
  mergeAttributes,
  textblockTypeInputRule,
  wrappingInputRule,
  type Extensions,
} from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import History from '@tiptap/extension-history';
import Paragraph from '@tiptap/extension-paragraph';
import Placeholder from '@tiptap/extension-placeholder';
import Text from '@tiptap/extension-text';
import {
  joinTextblockBackward,
  joinTextblockForward,
  lift,
  liftEmptyBlock,
  splitBlock,
} from '@tiptap/pm/commands';
import {
  Fragment,
  Slice,
  type Mark as PMMark,
  type MarkType,
  type Node as PMNode,
  type NodeType,
  type Schema,
} from '@tiptap/pm/model';
import { liftListItem, sinkListItem, splitListItem } from '@tiptap/pm/schema-list';
import { TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state';
import { canJoin } from '@tiptap/pm/transform';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  SHORTCUT_DEFINITIONS,
  detectIsMac,
  loadShortcutOverrides,
  normalizeCombo,
  resolveShortcutBindings,
  type ComposerSendMode,
  type ShortcutOverrides,
} from './shortcuts';
import { SlashCommandDecoration } from './slashCommandEditor';

export function isClaimedByGlobalInputShortcut(
  combo: string,
  overrides: ShortcutOverrides = loadShortcutOverrides(),
): boolean {
  const normalized = normalizeCombo(combo);
  const bindings = resolveShortcutBindings(overrides);
  return SHORTCUT_DEFINITIONS.some(
    (def) => def.id !== 'sendMessage' && def.allowInInput && bindings[def.id] === normalized,
  );
}

// ─── Inline Mark Input Rule Helper ──────────────────────────────────────────

function createInlineMarkInputRule(options: {
  find: RegExp;
  type: MarkType;
  captureIndex: number;
  fullMatchIndex: number;
  openLen: number;
  closeLen: number;
}): InputRule {
  return new InputRule({
    find: options.find,
    handler: ({ state, range, match }) => {
      const fullText = match[options.fullMatchIndex];
      const innerText = match[options.captureIndex];
      if (!fullText || !innerText) return null;

      // Adjust start when regex includes a non-delimiter prefix char.
      const prefixLen = match[0].length - fullText.length;
      const from = range.from + prefixLen;
      const to = range.to;

      // Never convert inside a code block or existing inline code mark.
      const $from = state.doc.resolve(from);
      if ($from.parent.type.spec.code) return null;
      const codeMark = state.schema.marks.code;
      if (codeMark && state.doc.rangeHasMark(from, to, codeMark)) return null;

      // The final typed character is not in state.doc yet; only closeLen - 1 closing chars are present.
      const closeInDoc = Math.max(0, options.closeLen - 1);
      const innerStart = from + options.openLen;
      const innerEnd = to - closeInDoc;
      if (innerStart >= innerEnd) return null;

      // Delete delimiters and add the outer mark in place so existing inner marks (e.g. italic inside bold) survive.
      const { tr } = state;
      if (closeInDoc > 0) {
        tr.delete(innerEnd, to);
      }
      tr.addMark(innerStart, innerEnd, options.type.create());
      tr.delete(from, innerStart);
      // Immediately clear stored marks so typing after the closing delimiter is plain text.
      tr.removeStoredMark(options.type);
    },
  });
}

// ─── Custom Marks ───────────────────────────────────────────────────────────

export const ComposerCodeMark = Mark.create({
  name: 'code',
  excludes: '_',
  code: true,
  inclusive: false,
  parseHTML() {
    return [
      {
        tag: 'code',
        getAttrs: (node) =>
          node instanceof HTMLElement && node.parentElement?.tagName === 'PRE' ? false : null,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ['code', mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    return {
      'Mod-e': () =>
        isClaimedByGlobalInputShortcut('Mod+E')
          ? false
          : this.editor.commands.toggleMark(this.name),
    };
  },
  addInputRules() {
    return [
      createInlineMarkInputRule({
        find: /(?:^|[^`])(`([^`\n]+)`)$/,
        type: this.type,
        fullMatchIndex: 1,
        captureIndex: 2,
        openLen: 1,
        closeLen: 1,
      }),
    ];
  },
});

export const ComposerBoldMark = Mark.create({
  name: 'bold',
  inclusive: false,
  parseHTML() {
    return [
      { tag: 'strong' },
      {
        tag: 'b',
        getAttrs: (node) =>
          node instanceof HTMLElement && node.style.fontWeight === 'normal' ? false : null,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ['strong', mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    return {
      'Mod-b': () =>
        isClaimedByGlobalInputShortcut('Mod+B')
          ? false
          : this.editor.commands.toggleMark(this.name),
      'Mod-Shift-b': () =>
        isClaimedByGlobalInputShortcut('Mod+Shift+B')
          ? false
          : this.editor.commands.toggleMark(this.name),
    };
  },
  addInputRules() {
    return [
      createInlineMarkInputRule({
        find: /(?:^|[^*])(\*\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*\*)$/,
        type: this.type,
        fullMatchIndex: 1,
        captureIndex: 2,
        openLen: 2,
        closeLen: 2,
      }),
    ];
  },
});

export const ComposerItalicMark = Mark.create({
  name: 'italic',
  inclusive: false,
  parseHTML() {
    return [
      { tag: 'em' },
      {
        tag: 'i',
        getAttrs: (node) =>
          node instanceof HTMLElement && node.style.fontStyle === 'normal' ? false : null,
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ['em', mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    return {
      'Mod-i': () =>
        isClaimedByGlobalInputShortcut('Mod+I')
          ? false
          : this.editor.commands.toggleMark(this.name),
    };
  },
  addInputRules() {
    return [
      createInlineMarkInputRule({
        find: /(?:^|[^*a-zA-Z0-9/])(\*([^*\s\n](?:[^*\n]*[^*\s\n/])?)\*)$/,
        type: this.type,
        fullMatchIndex: 1,
        captureIndex: 2,
        openLen: 1,
        closeLen: 1,
      }),
    ];
  },
});

export const ComposerStrikeMark = Mark.create({
  name: 'strike',
  inclusive: false,
  parseHTML() {
    return [{ tag: 's' }, { tag: 'del' }, { tag: 'strike' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['s', mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    return {
      'Mod-Shift-x': () =>
        isClaimedByGlobalInputShortcut('Mod+Shift+X')
          ? false
          : this.editor.commands.toggleMark(this.name),
    };
  },
  addInputRules() {
    return [
      createInlineMarkInputRule({
        find: /(?:^|[^~])(~~([^\s~\n](?:[^~\n]*[^\s~\n])?)~~)$/,
        type: this.type,
        fullMatchIndex: 1,
        captureIndex: 2,
        openLen: 2,
        closeLen: 2,
      }),
    ];
  },
});

// ─── Custom Block Nodes ─────────────────────────────────────────────────────

export const ComposerHeading = Node.create({
  name: 'heading',
  group: 'block',
  content: 'inline*',
  defining: true,
  addAttributes() {
    return {
      level: {
        default: 1,
        parseHTML: (el) => {
          const match = /^H([1-6])$/.exec(el.tagName);
          if (!match) return 1;
          return Math.min(3, Math.max(1, Number(match[1])));
        },
      },
    };
  },
  parseHTML() {
    return [
      { tag: 'h1', attrs: { level: 1 } },
      { tag: 'h2', attrs: { level: 2 } },
      { tag: 'h3', attrs: { level: 3 } },
      { tag: 'h4', attrs: { level: 3 } },
      { tag: 'h5', attrs: { level: 3 } },
      { tag: 'h6', attrs: { level: 3 } },
    ];
  },
  renderHTML({ node, HTMLAttributes }) {
    const level = Math.min(3, Math.max(1, Number(node.attrs.level) || 1));
    return [`h${level}`, mergeAttributes(HTMLAttributes), 0];
  },
  addInputRules() {
    return [
      textblockTypeInputRule({
        find: /^(#{1,3})\s$/,
        type: this.type,
        getAttributes: (match) => ({ level: match[1]?.length ?? 1 }),
      }),
    ];
  },
  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type !== this.type || $from.parentOffset !== 0) {
          return false;
        }
        const paragraphType = state.schema.nodes.paragraph;
        if (!paragraphType) return false;
        view.dispatch(state.tr.setBlockType($from.before(), $from.after(), paragraphType));
        return true;
      },
    };
  },
});

export const ComposerCodeBlock = Node.create({
  name: 'codeBlock',
  group: 'block',
  content: 'text*',
  marks: '',
  code: true,
  defining: true,
  addAttributes() {
    return {
      language: {
        default: '',
        parseHTML: (el) => {
          const attr = el.getAttribute('data-language');
          if (attr) return attr;
          const codeEl = el.querySelector('code');
          const cls = codeEl?.getAttribute('class') ?? '';
          const match = /language-([a-zA-Z0-9_+#.-]+)/.exec(cls);
          return match?.[1] ?? '';
        },
        renderHTML: (attrs) => {
          const raw = typeof attrs.language === 'string' ? attrs.language.trim() : '';
          const badge = raw.split(/\s+/)[0] ?? '';
          return badge ? { 'data-language': badge } : {};
        },
      },
    };
  },
  parseHTML() {
    return [{ tag: 'pre', preserveWhitespace: 'full' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['pre', mergeAttributes(HTMLAttributes), ['code', {}, 0]];
  },
  addInputRules() {
    return [
      textblockTypeInputRule({
        find: /^```([a-zA-Z0-9_+#.-]*)\s$/,
        type: this.type,
        getAttributes: (match) => ({ language: match[1] ?? '' }),
      }),
    ];
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;

        // Typing any supported opening fence (```, ````, ~~~) and pressing Enter turns the paragraph into a code block.
        if (
          empty &&
          $from.parentOffset === $from.parent.content.size &&
          isParagraphOpeningCodeFence($from.parent)
        ) {
          const fenceMatch = matchFenceOpening($from.parent.textContent);
          const parentDepth = $from.depth - 1;
          const indexInParent = $from.index(parentDepth);
          if (
            fenceMatch &&
            $from.node(parentDepth).canReplaceWith(indexInParent, indexInParent + 1, this.type)
          ) {
            const blockStart = $from.before();
            const blockEnd = $from.after();
            const codeBlockNode = this.type.create({ language: fenceMatch.language });
            const tr = state.tr.replaceWith(blockStart, blockEnd, codeBlockNode);
            tr.setSelection(TextSelection.create(tr.doc, blockStart + 1));
            view.dispatch(tr.scrollIntoView());
            return true;
          }
        }

        if ($from.parent.type !== this.type) return false;

        const textBeforeCaret = $from.parent.textContent.slice(0, $from.parentOffset);
        const lastNewlineIdx = textBeforeCaret.lastIndexOf('\n');
        const currentLine = textBeforeCaret.slice(lastNewlineIdx + 1);
        const textAfterCaret = $from.parent.textContent.slice($from.parentOffset);

        // Typing a closing ``` or ~~~ fence on its own line and pressing Enter exits the code block.
        if (
          empty &&
          !textAfterCaret.includes('\n') &&
          /^ {0,3}(?:`{3,}|~{3,})[ \t]*$/.test(currentLine) &&
          textAfterCaret.trim() === ''
        ) {
          const paragraphType = state.schema.nodes.paragraph;
          if (!paragraphType) return false;
          const lineDeleteStart =
            lastNewlineIdx >= 0
              ? $from.start() + lastNewlineIdx
              : $from.start();
          const lineDeleteEnd = $from.end();
          const insertAfter = $from.after();
          const tr = state.tr.delete(lineDeleteStart, lineDeleteEnd);
          const mappedAfter = tr.mapping.map(insertAfter);
          tr.insert(mappedAfter, paragraphType.create());
          tr.setSelection(TextSelection.create(tr.doc, mappedAfter + 1));
          view.dispatch(tr.scrollIntoView());
          return true;
        }

        // Pressing Enter on an empty trailing line at the end of a code block exits to a paragraph.
        const text = $from.parent.textContent;
        if (empty && $from.parentOffset === $from.parent.content.size && text.endsWith('\n')) {
          const paragraphType = state.schema.nodes.paragraph;
          if (!paragraphType) return false;
          const deleteFrom = $from.pos - 1;
          const insertAfter = $from.after();
          const tr = state.tr.delete(deleteFrom, $from.pos);
          const mappedAfter = tr.mapping.map(insertAfter);
          tr.insert(mappedAfter, paragraphType.create());
          tr.setSelection(TextSelection.create(tr.doc, mappedAfter + 1));
          view.dispatch(tr.scrollIntoView());
          return true;
        }

        // Otherwise insert a literal newline inside the code block.
        view.dispatch(state.tr.insertText('\n').scrollIntoView());
        return true;
      },
      'Shift-Enter': () => {
        const { state, view } = this.editor;
        if (state.selection.$from.parent.type !== this.type) return false;
        view.dispatch(state.tr.insertText('\n').scrollIntoView());
        return true;
      },
      Tab: () => {
        const { state, view } = this.editor;
        if (state.selection.$from.parent.type !== this.type) return false;
        view.dispatch(state.tr.insertText('  ').scrollIntoView());
        return true;
      },
      ArrowDown: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type !== this.type) return false;
        const textAfter = $from.parent.textContent.slice($from.parentOffset);
        if (textAfter.includes('\n')) return false;
        // Let native navigation move down within soft-wrapped lines inside the code block.
        if (!view.endOfTextblock('down')) return false;
        // If this codeBlock is the last block in the doc, create a paragraph below so user isn't trapped.
        if ($from.depth === 1 && $from.after(1) === state.doc.content.size) {
          const paragraphType = state.schema.nodes.paragraph;
          if (!paragraphType) return false;
          const insertPos = $from.after(1);
          const tr = state.tr.insert(insertPos, paragraphType.create());
          tr.setSelection(TextSelection.create(tr.doc, insertPos + 1));
          view.dispatch(tr.scrollIntoView());
          return true;
        }
        return false;
      },
      Backspace: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type !== this.type || $from.parentOffset !== 0) {
          return false;
        }
        const paragraphType = state.schema.nodes.paragraph;
        if (!paragraphType) return false;
        view.dispatch(state.tr.setBlockType($from.before(), $from.after(), paragraphType));
        return true;
      },
    };
  },
});

export const ComposerBlockquote = Node.create({
  name: 'blockquote',
  group: 'block',
  content: 'block+',
  defining: true,
  parseHTML() {
    return [{ tag: 'blockquote' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['blockquote', mergeAttributes(HTMLAttributes), 0];
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: /^>\s$/,
        type: this.type,
      }),
    ];
  },
  addKeyboardShortcuts() {
    return {
      Enter: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) {
          return false;
        }
        // Check if directly inside a blockquote
        if ($from.depth >= 2 && $from.node($from.depth - 1).type === this.type) {
          return liftEmptyBlock(state, view.dispatch);
        }
        return false;
      },
      Backspace: () => {
        const { state, view } = this.editor;
        const { $from, empty } = state.selection;
        if (!empty || $from.parentOffset !== 0) return false;
        if (
          $from.depth >= 2 &&
          $from.node($from.depth - 1).type === this.type &&
          $from.index($from.depth - 1) === 0
        ) {
          return lift(state, view.dispatch);
        }
        return false;
      },
    };
  },
});

function isInsideListItem(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type.name === 'listItem') return true;
  }
  return false;
}

function isEmptyListItem(state: EditorState): boolean {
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

// Tracks the exact gap paragraph position created when `liftListItem` splits a list into two
// halves, keyed by the resulting immutable ProseMirror doc so removing that gap rejoins the
// original list without merging independent renumbered lists (e.g. `1. first\n\n1. restart`).
const splitListGapByDoc = new WeakMap<PMNode, number>();

function liftListItemWithSplitTracking(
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

function joinParagraphBackwardIntoList(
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
  // Never merge non-empty prose into a fenced code block, blockquote, or heading at the end
  // of the preceding list, while still consuming Backspace so `deleteBarrier` cannot re-wrap
  // it into a new `listItem`.
  if ($from.parent.content.size > 0 && !isDirectListItemParagraphEnd(prev)) {
    return true;
  }
  // ProseMirror's default `joinBackward` -> `deleteBarrier` wraps a trailing `paragraph`
  // back into a preceding `bulletList`/`orderedList` via `findWrapping`, resurrecting the
  // list marker right after `liftListItem`. Join directly into the list's last textblock,
  // and rejoin split halves if removing the gap puts two compatible lists back together.
  const listDepth = $from.depth;
  const isSplitGap = splitListGapByDoc.get(state.doc) === gapPos;
  if (joinTextblockBackward(state, dispatchWithListRejoin(dispatch, listDepth, isSplitGap))) {
    return true;
  }
  // If the list ends with a node that rejects this paragraph's inline content, consume
  // Backspace rather than letting `deleteBarrier` re-wrap the paragraph into a new `listItem`.
  return true;
}

function joinParagraphForwardIntoList(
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
          // Never pull non-empty prose into a fenced code block, blockquote, or heading at
          // the end of a list item (including lists nested inside a blockquote).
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

export const ComposerListItem = Node.create({
  name: 'listItem',
  content: 'paragraph block*',
  defining: true,
  parseHTML() {
    return [{ tag: 'li' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['li', mergeAttributes(HTMLAttributes), 0];
  },
  addKeyboardShortcuts() {
    const handleBackspace = () => {
      const { state, view } = this.editor;
      const { $from, empty } = state.selection;
      if (!empty || $from.parentOffset !== 0) return false;
      if (isInsideListItem(state)) {
        if ($from.parent.type.spec.code) return false;
        if (
          $from.depth >= 2 &&
          $from.node($from.depth - 1).type === this.type &&
          $from.index($from.depth - 1) === 0
        ) {
          return liftListItemWithSplitTracking(this.type, state, view.dispatch);
        }
      }
      return joinParagraphBackwardIntoList(state, view.dispatch);
    };
    const handleAfterListBackspace = () => {
      const { state, view } = this.editor;
      return joinParagraphBackwardIntoList(state, view.dispatch);
    };
    const handleAfterListDelete = () => {
      const { state, view } = this.editor;
      return joinParagraphForwardIntoList(state, view.dispatch);
    };
    const isMac = detectIsMac();

    return {
      Enter: () => {
        const { state, view } = this.editor;
        if (!isInsideListItem(state)) return false;
        if (state.selection.$from.parent.type.spec.code) return false;
        if (isEmptyListItem(state)) {
          return liftListItemWithSplitTracking(this.type, state, view.dispatch);
        }
        return splitListItem(this.type)(state, view.dispatch);
      },
      Tab: () => {
        const { state, view } = this.editor;
        if (!isInsideListItem(state)) return false;
        if (state.selection.$from.parent.type.spec.code) return false;
        return sinkListItem(this.type)(state, view.dispatch);
      },
      'Shift-Tab': () => {
        const { state, view } = this.editor;
        if (!isInsideListItem(state)) return false;
        if (state.selection.$from.parent.type.spec.code) return false;
        return liftListItemWithSplitTracking(this.type, state, view.dispatch);
      },
      Backspace: handleBackspace,
      'Shift-Backspace': () =>
        isClaimedByGlobalInputShortcut('Shift+Backspace') ? true : handleAfterListBackspace(),
      'Mod-Backspace': () =>
        isClaimedByGlobalInputShortcut('Mod+Backspace') ? true : handleAfterListBackspace(),
      Delete: handleAfterListDelete,
      'Mod-Delete': () =>
        isClaimedByGlobalInputShortcut('Mod+Delete') ? true : handleAfterListDelete(),
      ...(isMac
        ? {
            'Alt-Backspace': () =>
              isClaimedByGlobalInputShortcut('Alt+Backspace')
                ? true
                : handleAfterListBackspace(),
            'Alt-Delete': () =>
              isClaimedByGlobalInputShortcut('Alt+Delete') ? true : handleAfterListDelete(),
            'Ctrl-h': () =>
              isClaimedByGlobalInputShortcut('Ctrl+H') ? true : handleAfterListBackspace(),
            'Ctrl-d': () =>
              isClaimedByGlobalInputShortcut('Ctrl+D') ? true : handleAfterListDelete(),
            'Alt-d': () =>
              isClaimedByGlobalInputShortcut('Alt+D') ? true : handleAfterListDelete(),
            'Ctrl-Alt-Backspace': () =>
              isClaimedByGlobalInputShortcut('Ctrl+Alt+Backspace')
                ? true
                : handleAfterListDelete(),
          }
        : {}),
    };
  },
});

export const ComposerBulletList = Node.create({
  name: 'bulletList',
  group: 'block',
  content: 'listItem+',
  defining: true,
  addAttributes() {
    return {
      marker: {
        default: '-',
        parseHTML: (el) => {
          const m = el.getAttribute('data-marker');
          return m === '*' || m === '+' ? m : '-';
        },
        renderHTML: (attrs) => (attrs.marker && attrs.marker !== '-' ? { 'data-marker': attrs.marker } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'ul' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['ul', mergeAttributes(HTMLAttributes), 0];
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: /^([-*+])\s$/,
        type: this.type,
        getAttributes: (match) => ({ marker: match[1] ?? '-' }),
        joinPredicate: (_match, node) => node.type === this.type,
      }),
    ];
  },
});

export const ComposerOrderedList = Node.create({
  name: 'orderedList',
  group: 'block',
  content: 'listItem+',
  defining: true,
  addAttributes() {
    return {
      start: {
        default: 1,
        parseHTML: (el) => {
          const parsed = Number(el.getAttribute('start'));
          return Number.isInteger(parsed) && parsed > 0 ? parsed : 1;
        },
        renderHTML: (attrs) => (attrs.start && attrs.start !== 1 ? { start: attrs.start } : {}),
      },
    };
  },
  parseHTML() {
    return [{ tag: 'ol' }];
  },
  renderHTML({ HTMLAttributes }) {
    return ['ol', mergeAttributes(HTMLAttributes), 0];
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: /^(\d+)\.\s$/,
        type: this.type,
        getAttributes: (match) => ({ start: Math.max(1, Number(match[1]) || 1) }),
        joinPredicate: (match, node) =>
          node.type === this.type && node.childCount + (Number(node.attrs.start) || 1) === Number(match[1]),
      }),
    ];
  },
});

export const ComposerHardBreak = HardBreak.extend({
  addKeyboardShortcuts() {
    return {
      // Mod-Enter is reserved for sending messages in MarkdownComposer.
      'Shift-Enter': () => {
        const { state, view } = this.editor;
        if (state.selection.$from.parent.type.spec.code) {
          return false;
        }
        const activeMarks = (
          state.storedMarks ??
          (state.selection.$to.parentOffset > 0 ? state.selection.$from.marks() : [])
        ).filter((mark) => mark.type.name !== 'code');
        if (state.selection.$from.parent.type.name === 'paragraph' && !isInsideListItem(state)) {
          return splitBlock(state, (tr) => {
            tr.setStoredMarks(activeMarks);
            view.dispatch(tr.scrollIntoView());
          });
        }
        const tr = state.tr.replaceSelectionWith(this.type.create(), false);
        tr.setStoredMarks(activeMarks);
        view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },
});

export function createMarkdownComposerExtensions(
  placeholder: string | (() => string),
): Extensions {
  return [
    Document,
    Paragraph,
    Text,
    ComposerHardBreak,
    History,
    ComposerHeading,
    ComposerCodeBlock,
    ComposerBlockquote,
    ComposerBulletList,
    ComposerOrderedList,
    ComposerListItem,
    ComposerCodeMark,
    ComposerBoldMark,
    ComposerItalicMark,
    ComposerStrikeMark,
    Placeholder.configure({
      placeholder: typeof placeholder === 'function' ? () => placeholder() : placeholder,
      emptyEditorClass: 'is-editor-empty',
      showOnlyWhenEditable: false,
    }),
    SlashCommandDecoration,
  ];
}

// ─── Markdown → ProseMirror Parser ──────────────────────────────────────────

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) // a-z
  );
}

function addMarkUnique(marks: readonly PMMark[], mark: PMMark): PMMark[] {
  if (marks.some((m) => m.type === mark.type)) return [...marks];
  return [...marks, mark];
}

export interface ParseMarkdownOptions {
  /** Keep HTTP(S) URLs intact without splitting `*` or `~` inside destinations. */
  preserveUrls?: boolean;
}

const BARE_URL_CHARS =
  '[^\\s<>\'"\\u3000-\\u3002\\u3008-\\u3011\\u3014-\\u301f\\u2018-\\u201f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65]';
const BARE_URL_AT_START_RE = new RegExp(`^https?:\\/\\/${BARE_URL_CHARS}+`);
const MD_URL_AT_START_RE = /^https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*/;
const TRAILING_URL_PUNCT_RE = /[.,;:!?'"\}]$/;

export function trimBareUrl(raw: string): { url: string; trailing: string } {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(') openParen += 1;
    else if (ch === ')') closeParen += 1;
    else if (ch === '[') openBracket += 1;
    else if (ch === ']') closeBracket += 1;
  }

  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (TRAILING_URL_PUNCT_RE.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      continue;
    }
    if (ch === ']' && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

function matchUrlAt(text: string, idx: number): { length: number; isExplicitDestination: boolean } | null {
  if (!text.startsWith('https://', idx) && !text.startsWith('http://', idx)) return null;
  const isExplicitDestination = idx >= 2 && text[idx - 2] === ']' && text[idx - 1] === '(';
  if (isExplicitDestination) {
    const match = MD_URL_AT_START_RE.exec(text.slice(idx));
    return match ? { length: match[0].length, isExplicitDestination: true } : null;
  }
  const match = BARE_URL_AT_START_RE.exec(text.slice(idx));
  if (!match) return null;
  const { url } = trimBareUrl(match[0]);
  return url ? { length: url.length, isExplicitDestination: false } : null;
}

export function isRecursiveGlobDoubleStar(text: string, idx: number): boolean {
  const prev = text[idx - 1];
  if (text[idx + 2] !== '/') return false;
  // `/**/` (e.g. `src/**/*.ts`, `apps/**/index.ts`) is always a recursive glob segment.
  if (prev === '/') return true;
  // Start-of-line, whitespace, or delimiter-prefixed `**/...` (e.g. `**/*.ts`, `**/*.ts,**/*.tsx`)
  // is a recursive glob when the same path token contains a wildcard (`*` or `?`) outside a trailing `**` bold closer.
  if (
    prev === undefined ||
    prev === ' ' ||
    prev === '\t' ||
    prev === ',' ||
    prev === ';' ||
    prev === '(' ||
    prev === '[' ||
    prev === '{' ||
    prev === '='
  ) {
    // Stop at every delimiter that can also start a candidate (`whitespace , ; ( [ { =` plus closing brackets)
    // so consecutive candidates scan strictly disjoint slices in O(N) total time.
    let end = idx + 3;
    while (end < text.length && !/[\s,;()[\]{}=]/.test(text[end]!)) {
      end += 1;
    }
    const tokenBody = text
      .slice(idx + 3, end)
      .replace(/\*\*[.,:!?'"”’。，！？]*$/, '');
    return tokenBody.includes('*') || tokenBody.includes('?');
  }
  return false;
}

function countNonOverlapping(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count += 1;
    pos += needle.length;
  }
  return count;
}

function findMatchingDelimiter(
  text: string,
  from: number,
  delimiter: string,
  opts?: { singleStar?: boolean; preserveUrls?: boolean },
): number {
  let i = from;
  while (i < text.length) {
    // Skip inline code spans while searching for emphasis/strike closing delimiter.
    if (text[i] === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const closeIdx = findClosingBackticks(text, i + ticks, ticks);
      if (closeIdx >= 0) {
        i = closeIdx + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    // When preserving URLs, skip internal `*`/`~` inside URL destinations. Only expose a
    // trailing `delimiter` at the end of a bare URL when it is unpaired inside the URL itself
    // (so `**https://example.com**` closes bold while `**Search https://example.com/?q=**test** now**` keeps the URL intact).
    if (opts?.preserveUrls && text[i] === 'h') {
      const urlMatch = matchUrlAt(text, i);
      if (urlMatch) {
        let skipLen = urlMatch.length;
        if (!urlMatch.isExplicitDestination) {
          const rawUrl = text.slice(i, i + urlMatch.length);
          if (
            rawUrl.endsWith(delimiter) &&
            countNonOverlapping(rawUrl, delimiter) % 2 === 1
          ) {
            skipLen -= delimiter.length;
          }
        }
        if (skipLen > 0) {
          i += skipLen;
          continue;
        }
      }
    }

    if (text.startsWith(delimiter, i)) {
      const prev = text[i - 1];
      if (opts?.singleStar) {
        const next = text[i + 1];
        if (
          prev !== '*' &&
          next !== '*' &&
          prev !== ' ' &&
          prev !== '\t' &&
          prev !== '/' &&
          !isAsciiAlphaNum(next)
        ) {
          return i;
        }
      } else if (prev === ' ' || prev === '\t') {
        // CommonMark closing emphasis/strike delimiters cannot be preceded by whitespace.
        i += 1;
        continue;
      } else if (delimiter === '**') {
        if (isRecursiveGlobDoubleStar(text, i)) {
          i += 2;
          continue;
        }
        // If closing `**` is part of a 3+ star run (e.g. `**hello *world***`),
        // match the trailing `**` so the inner `*` closes italic first.
        let runEnd = i;
        while (runEnd < text.length && text[runEnd] === '*') runEnd += 1;
        return runEnd - 2;
      } else {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function findClosingBackticks(text: string, from: number, tickCount: number): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0;
      while (i + run < text.length && text[i + run] === '`') run += 1;
      if (run === tickCount) return i;
      i += run;
      continue;
    }
    i += 1;
  }
  return -1;
}

function parseInlineToNodes(
  text: string,
  schema: Schema,
  activeMarks: readonly PMMark[] = [],
  opts?: ParseMarkdownOptions,
): PMNode[] {
  if (!text) return [];
  const nodes: PMNode[] = [];
  let plainBuffer = '';
  // Track the earliest search offset where each delimiter failed to find a closer in `text`.
  // Any subsequent search starting at >= that offset is guaranteed to fail in O(1), while
  // earlier offsets (e.g. `***first* rest**` backtracking from `***a**b*` to `***a*b**`) still run.
  const failedFrom = { '***': Infinity, '**': Infinity, '~~': Infinity, '*': Infinity };
  const failedBacktickFrom = new Map<number, number>();
  const preserveUrls = Boolean(opts?.preserveUrls);

  const findDelim = (
    searchFrom: number,
    delim: '***' | '**' | '~~' | '*',
    singleStar = false,
  ): number => {
    if (searchFrom >= failedFrom[delim]) return -1;
    const found = findMatchingDelimiter(text, searchFrom, delim, {
      singleStar,
      preserveUrls,
    });
    if (found < 0 && searchFrom < failedFrom[delim]) {
      failedFrom[delim] = searchFrom;
    }
    return found;
  };

  const flushPlain = () => {
    if (!plainBuffer) return;
    nodes.push(schema.text(plainBuffer, activeMarks));
    plainBuffer = '';
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    // Inline code (`...` or ``...``)
    if (ch === '`') {
      let ticks = 0;
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1;
      const searchFrom = i + ticks;
      const minFailed = failedBacktickFrom.get(ticks) ?? Infinity;
      const closeIdx = searchFrom >= minFailed ? -1 : findClosingBackticks(text, searchFrom, ticks);
      if (closeIdx < 0 && searchFrom < minFailed) {
        failedBacktickFrom.set(ticks, searchFrom);
      }
      if (closeIdx > searchFrom && schema.marks.code) {
        let codeContent = text.slice(searchFrom, closeIdx);
        if (
          codeContent.length >= 2 &&
          codeContent.startsWith(' ') &&
          codeContent.endsWith(' ') &&
          /[^ ]/.test(codeContent)
        ) {
          codeContent = codeContent.slice(1, -1);
        }
        if (codeContent.length > 0) {
          flushPlain();
          nodes.push(schema.text(codeContent, [schema.marks.code.create()]));
          i = closeIdx + ticks;
          continue;
        }
      }
      plainBuffer += text.slice(i, searchFrom);
      i = searchFrom;
      continue;
    }

    // Preserve HTTP(S) URLs verbatim so `*` / `~` inside destinations never trigger emphasis/strike.
    if (preserveUrls && ch === 'h') {
      const urlMatch = matchUrlAt(text, i);
      if (urlMatch) {
        plainBuffer += text.slice(i, i + urlMatch.length);
        i += urlMatch.length;
        continue;
      }
    }

    // Bold + Italic (***...***, ***a**b*, or ***a*b**)
    if (
      text.startsWith('***', i) &&
      text[i + 3] !== '*' &&
      text[i + 3] !== ' ' &&
      text[i + 3] !== '\t' &&
      schema.marks.bold &&
      schema.marks.italic
    ) {
      const closeTriple = findDelim(i + 3, '***');
      if (closeTriple > i + 3) {
        flushPlain();
        const inner = text.slice(i + 3, closeTriple);
        const nextMarks = addMarkUnique(
          addMarkUnique(activeMarks, schema.marks.bold.create()),
          schema.marks.italic.create(),
        );
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeTriple + 3;
        continue;
      }
      // Check `***a**b*` (outer italic wrapping inner bold + trailing italic)
      const innerDoubleClose = findDelim(i + 3, '**');
      if (innerDoubleClose > i + 3) {
        const outerSingleClose = findDelim(innerDoubleClose + 2, '*', true);
        if (outerSingleClose > innerDoubleClose + 2) {
          flushPlain();
          const inner = text.slice(i + 1, outerSingleClose);
          const nextMarks = addMarkUnique(activeMarks, schema.marks.italic.create());
          nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
          i = outerSingleClose + 1;
          continue;
        }
      }
      // Check `***a*b**` (outer bold wrapping inner italic + trailing bold)
      const innerSingleClose = findDelim(i + 3, '*', true);
      if (innerSingleClose > i + 3) {
        const outerDoubleClose = findDelim(innerSingleClose + 1, '**');
        if (outerDoubleClose > innerSingleClose + 1) {
          flushPlain();
          const inner = text.slice(i + 2, outerDoubleClose);
          const nextMarks = addMarkUnique(activeMarks, schema.marks.bold.create());
          nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
          i = outerDoubleClose + 2;
          continue;
        }
      }
    }

    // Bold (**...**) — skip recursive glob openers like `/**/` or `**/*.ts`
    if (
      text.startsWith('**', i) &&
      !isRecursiveGlobDoubleStar(text, i) &&
      text[i + 2] !== '*' &&
      text[i + 2] !== ' ' &&
      text[i + 2] !== '\t' &&
      schema.marks.bold
    ) {
      const closeIdx = findDelim(i + 2, '**');
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = text.slice(i + 2, closeIdx);
        const nextMarks = addMarkUnique(activeMarks, schema.marks.bold.create());
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough (~~...~~)
    if (
      text.startsWith('~~', i) &&
      text[i + 2] !== '~' &&
      text[i + 2] !== ' ' &&
      text[i + 2] !== '\t' &&
      schema.marks.strike
    ) {
      const closeIdx = findDelim(i + 2, '~~');
      if (closeIdx > i + 2) {
        flushPlain();
        const inner = text.slice(i + 2, closeIdx);
        const nextMarks = addMarkUnique(activeMarks, schema.marks.strike.create());
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic (*...*) — avoid mid-identifier asterisks (a*b*c), glob paths (/*.ts), failed ** runs, and `* `
    if (
      ch === '*' &&
      text[i - 1] !== '*' &&
      text[i - 1] !== '/' &&
      text[i + 1] !== '*' &&
      text[i + 1] !== ' ' &&
      text[i + 1] !== '\t' &&
      !isAsciiAlphaNum(text[i - 1]) &&
      schema.marks.italic
    ) {
      const closeIdx = findDelim(i + 1, '*', true);
      if (closeIdx > i + 1) {
        flushPlain();
        const inner = text.slice(i + 1, closeIdx);
        const nextMarks = addMarkUnique(activeMarks, schema.marks.italic.create());
        nodes.push(...parseInlineToNodes(inner, schema, nextMarks, opts));
        i = closeIdx + 1;
        continue;
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

interface ParsedListLine {
  kind: 'bullet' | 'ordered';
  indent: number;
  markerWidth: number;
  marker: string;
  start: number;
  content: string;
}

function expandedIndent(prefix: string): number {
  let width = 0;
  for (const ch of prefix) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

function matchListLine(line: string): ParsedListLine | null {
  const bullet = /^([ \t]*)([-*+])([ \t]+)(.*)$/.exec(line);
  if (bullet) {
    const marker = bullet[2] ?? '-';
    const sep = bullet[3] ?? ' ';
    return {
      kind: 'bullet',
      indent: expandedIndent(bullet[1] ?? ''),
      markerWidth: marker.length + expandedIndent(sep),
      marker,
      start: 1,
      content: bullet[4] ?? '',
    };
  }
  const ordered = /^([ \t]*)(\d+)\.([ \t]+)(.*)$/.exec(line);
  if (ordered) {
    const digits = ordered[2] ?? '1';
    const sep = ordered[3] ?? ' ';
    return {
      kind: 'ordered',
      indent: expandedIndent(ordered[1] ?? ''),
      markerWidth: digits.length + 1 + expandedIndent(sep),
      marker: '.',
      start: Math.max(1, Number(digits) || 1),
      content: ordered[4] ?? '',
    };
  }
  return null;
}

function stripIndentWidth(line: string, width: number): string {
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < width) {
    const ch = line[idx];
    if (ch === ' ') {
      removed += 1;
      idx += 1;
    } else if (ch === '\t') {
      removed += 2;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function matchFenceOpening(line: string): { char: '`' | '~'; length: number; language: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const info = (match[2] ?? '').trim();
  if (fence[0] === '`' && info.includes('`')) return null;
  return {
    char: fence[0] as '`' | '~',
    length: fence.length,
    language: info,
  };
}

function isFenceClosingLine(line: string, char: '`' | '~', minLength: number): boolean {
  const trimmed = line.replace(/^ {0,3}/, '').replace(/[ \t]+$/, '');
  if (trimmed.length < minLength) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== char) return false;
  }
  return true;
}

function parseLinesToBlocks(
  lines: readonly string[],
  schema: Schema,
  opts?: ParseMarkdownOptions,
): PMNode[] {
  const blocks: PMNode[] = [];
  const paragraphType = schema.nodes.paragraph!;
  const headingType = schema.nodes.heading!;
  const codeBlockType = schema.nodes.codeBlock!;
  const blockquoteType = schema.nodes.blockquote!;
  const bulletListType = schema.nodes.bulletList!;
  const orderedListType = schema.nodes.orderedList!;
  const listItemType = schema.nodes.listItem!;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    // 1. Fenced code block (only convert when a matching closing fence exists)
    const fence = matchFenceOpening(line);
    if (fence) {
      let closeIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (isFenceClosingLine(lines[j]!, fence.char, fence.length)) {
          closeIdx = j;
          break;
        }
      }
      if (closeIdx >= 0) {
        const codeText = lines.slice(i + 1, closeIdx).join('\n');
        blocks.push(
          codeBlockType.create(
            { language: fence.language },
            codeText ? schema.text(codeText) : null,
          ),
        );
        i = closeIdx + 1;
        continue;
      }
    }

    // 2. Heading (#, ##, ###)
    const headingMatch = /^(#{1,3})[ \t]+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2] ?? '';
      blocks.push(headingType.create({ level }, parseInlineToNodes(content, schema, [], opts)));
      i += 1;
      continue;
    }

    // 3. Blockquote (> ...)
    if (/^>(?:[ \t]|$)/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>(?:[ \t]|$)/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>[ \t]?/, ''));
        i += 1;
      }
      const innerBlocks = parseLinesToBlocks(quoteLines, schema, opts);
      blocks.push(
        blockquoteType.create(null, innerBlocks.length > 0 ? innerBlocks : [paragraphType.create()]),
      );
      continue;
    }

    // 4. Bullet / Ordered List (CommonMark allows up to 3 leading spaces; 4+ stays literal/indented text)
    const firstList = matchListLine(line);
    if (firstList && firstList.indent <= 3) {
      const listKind = firstList.kind;
      const baseIndent = firstList.indent;
      const firstMarker = firstList.marker;
      const firstStart = firstList.start;
      const items: PMNode[] = [];

      while (i < lines.length) {
        const itemLine = matchListLine(lines[i]!);
        if (!itemLine || itemLine.kind !== listKind || itemLine.indent !== baseIndent) {
          break;
        }
        // Preserve explicit non-sequential numbers (e.g. `1.` followed by `37.`) as separate ordered lists.
        if (listKind === 'ordered' && itemLine.start !== firstStart + items.length) {
          break;
        }
        const itemParagraph = paragraphType.create(
          null,
          parseInlineToNodes(itemLine.content, schema, [], opts),
        );
        i += 1;

        // Collect indented continuation lines (nested lists, code blocks, continuation paragraphs)
        // belonging to this list item when they meet the parent item's full marker width.
        const requiredNestedIndent = baseIndent + itemLine.markerWidth;
        const nestedLines: string[] = [];
        let activeFence: { char: '`' | '~'; length: number } | null = null;
        while (i < lines.length) {
          const next = lines[i]!;
          if (activeFence) {
            const stripped = stripIndentWidth(next, requiredNestedIndent);
            nestedLines.push(stripped);
            if (isFenceClosingLine(stripped, activeFence.char, activeFence.length)) {
              activeFence = null;
            }
            i += 1;
            continue;
          }
          if (next === '') break;
          const leadingWs = /^[ \t]*/.exec(next)?.[0] ?? '';
          const nextIndent = expandedIndent(leadingWs);
          if (nextIndent >= requiredNestedIndent) {
            const stripped = stripIndentWidth(next, requiredNestedIndent);
            const openedFence = matchFenceOpening(stripped);
            if (openedFence) {
              // Only enter fence tracking if a matching closing fence exists ahead.
              for (let j = i + 1; j < lines.length; j += 1) {
                if (isFenceClosingLine(stripIndentWidth(lines[j]!, requiredNestedIndent), openedFence.char, openedFence.length)) {
                  activeFence = { char: openedFence.char, length: openedFence.length };
                  break;
                }
              }
            }
            nestedLines.push(stripped);
            i += 1;
            continue;
          }
          break;
        }

        const itemChildren: PMNode[] = [itemParagraph];
        if (nestedLines.length > 0) {
          itemChildren.push(...parseLinesToBlocks(nestedLines, schema, opts));
        }
        items.push(listItemType.create(null, itemChildren));
      }

      if (listKind === 'bullet') {
        blocks.push(bulletListType.create({ marker: firstMarker }, items));
      } else {
        blocks.push(orderedListType.create({ start: firstStart }, items));
      }
      continue;
    }

    // 5. Empty line → empty paragraph (preserves blank lines cleanly)
    if (line === '') {
      blocks.push(paragraphType.create());
      i += 1;
      continue;
    }

    // 6. Regular paragraph line
    blocks.push(paragraphType.create(null, parseInlineToNodes(line, schema, [], opts)));
    i += 1;
  }

  return blocks;
}

export function parseMarkdownToDoc(
  markdown: string,
  schema: Schema,
  opts?: ParseMarkdownOptions,
): PMNode {
  const normalized = markdown.replace(/\r\n?/g, '\n');
  if (!normalized) {
    return schema.nodes.doc!.create(null, [schema.nodes.paragraph!.create()]);
  }
  const lines = normalized.split('\n');
  const blocks = parseLinesToBlocks(lines, schema, opts);
  return schema.nodes.doc!.create(
    null,
    blocks.length > 0 ? blocks : [schema.nodes.paragraph!.create()],
  );
}

export function parseMarkdownToSlice(markdown: string, schema: Schema): Slice {
  const doc = parseMarkdownToDoc(markdown, schema);
  if (doc.childCount === 1 && doc.firstChild?.type.name === 'paragraph') {
    return new Slice(doc.firstChild.content, 0, 0);
  }
  const openStart = doc.firstChild?.type.name === 'paragraph' ? 1 : 0;
  const openEnd = doc.lastChild?.type.name === 'paragraph' ? 1 : 0;
  return new Slice(doc.content, openStart, openEnd);
}

export function isSelectionInsideInlineCode(state: EditorState): boolean {
  const codeMark = state.schema.marks.code;
  if (!codeMark) return false;
  const { $from, $to, empty } = state.selection;
  if (state.storedMarks && codeMark.isInSet(state.storedMarks)) return true;
  if (empty) {
    return Boolean(
      $from.nodeBefore &&
        $from.nodeAfter &&
        codeMark.isInSet($from.nodeBefore.marks) &&
        codeMark.isInSet($from.nodeAfter.marks),
    );
  }
  if ($from.parent !== $to.parent) return false;
  let hasText = false;
  let allCode = true;
  state.doc.nodesBetween($from.pos, $to.pos, (node) => {
    if (node.isText) {
      hasText = true;
      if (!codeMark.isInSet(node.marks)) allCode = false;
    }
  });
  return hasText && allCode;
}

export function looksLikeMarkdown(text: string): boolean {
  const normalized = text.replace(/\r\n?/g, '\n');
  // Fenced code block, inline code, list item, blockquote, heading, bold, or strikethrough.
  return (
    /(?:^|\n) {0,3}(?:`{3,}|~{3,})/.test(normalized) ||
    /(?:^|\n)[ \t]*(?:[-*+]|\d+\.)[ \t]+\S/.test(normalized) ||
    /(?:^|\n)>[ \t]?\S/.test(normalized) ||
    /(?:^|\n)#{1,3}[ \t]+\S/.test(normalized) ||
    /`[^`\n]+`/.test(normalized) ||
    /\*\*(?!\s)(?:[^*\n]*\S)\*\*/.test(normalized) ||
    /~~(?!\s)(?:[^~\n]*\S)~~/.test(normalized)
  );
}

// ─── ProseMirror → Markdown Serializer ──────────────────────────────────────

function formatInlineCode(text: string): string {
  let maxRun = 0;
  let current = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '`') {
      current += 1;
      if (current > maxRun) maxRun = current;
    } else {
      current = 0;
    }
  }
  const fence = '`'.repeat(maxRun + 1);
  const needsPadding =
    text.startsWith('`') ||
    text.endsWith('`') ||
    (text.startsWith(' ') && text.endsWith(' ') && /[^ ]/.test(text));
  return needsPadding ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`;
}

type EmphasisMark = 'strike' | 'bold' | 'italic';

const EMPHASIS_ORDER: readonly EmphasisMark[] = ['strike', 'bold', 'italic'];
const EMPHASIS_DELIMITER: Record<EmphasisMark, string> = {
  strike: '~~',
  bold: '**',
  italic: '*',
};

function serializeInlineFragment(fragment: Fragment): string {
  interface InlineSegment {
    kind: 'text' | 'break';
    text: string;
    code: boolean;
    bold: boolean;
    italic: boolean;
    strike: boolean;
  }

  const segments: InlineSegment[] = [];
  fragment.forEach((child) => {
    if (child.type.name === 'hardBreak') {
      segments.push({ kind: 'break', text: '\n', code: false, bold: false, italic: false, strike: false });
      return;
    }
    if (!child.isText || !child.text) return;
    const hasMark = (name: string) => child.marks.some((m) => m.type.name === name);
    const code = hasMark('code');
    segments.push({
      kind: 'text',
      text: child.text,
      code,
      bold: !code && hasMark('bold'),
      italic: !code && hasMark('italic'),
      strike: !code && hasMark('strike'),
    });
  });

  // Merge adjacent segments with identical marks so formatting delimiters aren't fragmented.
  const merged: InlineSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.kind === 'text' &&
      seg.kind === 'text' &&
      prev.code === seg.code &&
      prev.bold === seg.bold &&
      prev.italic === seg.italic &&
      prev.strike === seg.strike
    ) {
      prev.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }

  const hasEmphasis = (seg: InlineSegment, mark: EmphasisMark): boolean =>
    seg.kind === 'text' && !seg.code && seg[mark];

  const markRunLength = (startIdx: number, mark: EmphasisMark): number => {
    let len = 0;
    for (let j = startIdx; j < merged.length; j += 1) {
      if (!hasEmphasis(merged[j]!, mark)) break;
      len += 1;
    }
    return len;
  };

  let out = '';
  const openMarks: EmphasisMark[] = [];

  const closeTopMark = () => {
    const mark = openMarks.pop();
    if (!mark) return;
    const delim = EMPHASIS_DELIMITER[mark];
    // Hoist trailing whitespace outside closing emphasis markers for valid CommonMark.
    const trailMatch = /([ \t]+)$/.exec(out);
    if (trailMatch) {
      out = out.slice(0, -trailMatch[1]!.length) + delim + trailMatch[1]!;
    } else {
      out += delim;
    }
  };

  const closeDownTo = (targetLen: number) => {
    while (openMarks.length > targetLen) {
      closeTopMark();
    }
  };

  for (let i = 0; i < merged.length; i += 1) {
    const seg = merged[i]!;
    if (seg.kind === 'break') {
      closeDownTo(0);
      out += '\n';
      continue;
    }
    if (seg.code) {
      closeDownTo(0);
      out += formatInlineCode(seg.text);
      continue;
    }

    const activeSet = new Set<EmphasisMark>();
    for (const mark of EMPHASIS_ORDER) {
      if (seg[mark]) activeSet.add(mark);
    }

    // If a standalone whitespace-only segment has marks that don't span adjacent runs, emit plain spaces.
    if (!/\S/.test(seg.text) && openMarks.length === 0) {
      const anyContinues = [...activeSet].some((m) => markRunLength(i, m) > 1);
      if (!anyContinues) {
        out += seg.text;
        continue;
      }
    }

    // Close any open mark not active on this segment (and any inner marks above it).
    let keepCount = openMarks.length;
    for (let k = 0; k < openMarks.length; k += 1) {
      if (!activeSet.has(openMarks[k]!)) {
        keepCount = k;
        break;
      }
    }
    closeDownTo(keepCount);

    // Open newly active marks, placing marks that continue longer on the outside.
    const toOpen = EMPHASIS_ORDER.filter((m) => activeSet.has(m) && !openMarks.includes(m));
    toOpen.sort((a, b) => {
      const diff = markRunLength(i, b) - markRunLength(i, a);
      if (diff !== 0) return diff;
      return EMPHASIS_ORDER.indexOf(a) - EMPHASIS_ORDER.indexOf(b);
    });

    let text = seg.text;
    if (toOpen.length > 0 && openMarks.length === 0) {
      const leadMatch = /^([ \t]+)/.exec(text);
      if (leadMatch) {
        out += leadMatch[1]!;
        text = text.slice(leadMatch[1]!.length);
      }
    }

    for (const mark of toOpen) {
      openMarks.push(mark);
      out += EMPHASIS_DELIMITER[mark];
    }

    out += text;
  }

  closeDownTo(0);
  return out;
}

function serializeInlineContent(parent: PMNode): string {
  return serializeInlineFragment(parent.content);
}

function serializeCodeBlock(node: PMNode): string {
  const language = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
  const body = node.textContent;
  // Choose a fence longer than any backtick run on any line of the body.
  let maxBackticks = 2;
  for (const match of body.matchAll(/`+/g)) {
    if (match[0].length > maxBackticks) maxBackticks = match[0].length;
  }
  const fence = '`'.repeat(maxBackticks + 1);
  return `${fence}${language}\n${body}\n${fence}`;
}

function serializeBlockNode(node: PMNode, indent = ''): string {
  switch (node.type.name) {
    case 'paragraph': {
      const text = serializeInlineContent(node);
      return indent ? `${indent}${text}` : text;
    }
    case 'heading': {
      const level = Math.min(3, Math.max(1, Number(node.attrs.level) || 1));
      const prefix = `${'#'.repeat(level)} `;
      return `${indent}${prefix}${serializeInlineContent(node)}`;
    }
    case 'codeBlock': {
      const raw = serializeCodeBlock(node);
      if (!indent) return raw;
      return raw
        .split('\n')
        .map((line) => (line ? `${indent}${line}` : ''))
        .join('\n');
    }
    case 'blockquote': {
      const innerLines: string[] = [];
      node.forEach((child) => {
        innerLines.push(...serializeBlockNode(child).split('\n'));
      });
      return innerLines
        .map((line) => (line ? `${indent}> ${line}` : `${indent}>`))
        .join('\n');
    }
    case 'bulletList': {
      const marker = node.attrs.marker === '*' || node.attrs.marker === '+' ? node.attrs.marker : '-';
      const lines: string[] = [];
      node.forEach((item) => {
        lines.push(...serializeListItem(item, `${marker} `, indent));
      });
      return lines.join('\n');
    }
    case 'orderedList': {
      const start = Number.isInteger(Number(node.attrs.start)) && Number(node.attrs.start) > 0
        ? Number(node.attrs.start)
        : 1;
      const lines: string[] = [];
      let idx = 0;
      node.forEach((item) => {
        lines.push(...serializeListItem(item, `${start + idx}. `, indent));
        idx += 1;
      });
      return lines.join('\n');
    }
    default: {
      return `${indent}${node.textContent}`;
    }
  }
}

function serializeListItem(item: PMNode, markerPrefix: string, indent: string): string[] {
  const lines: string[] = [];
  const childIndent = `${indent}${' '.repeat(markerPrefix.length)}`;
  item.forEach((child, _offset, index) => {
    if (index === 0 && child.type.name === 'paragraph') {
      const text = serializeInlineContent(child);
      const subLines = text.split('\n');
      lines.push(`${indent}${markerPrefix}${subLines[0] ?? ''}`);
      for (let k = 1; k < subLines.length; k += 1) {
        lines.push(`${childIndent}${subLines[k]}`);
      }
      return;
    }
    lines.push(...serializeBlockNode(child, childIndent).split('\n'));
  });
  return lines;
}

export function serializeFragmentToMarkdown(fragment: Fragment): string {
  if (fragment.childCount === 0) return '';
  let allInline = true;
  fragment.forEach((child) => {
    if (!child.isInline) allInline = false;
  });
  if (allInline) {
    return serializeInlineFragment(fragment);
  }
  const lines: string[] = [];
  fragment.forEach((child) => {
    if (child.isInline) {
      lines.push(serializeInlineFragment(Fragment.from(child)));
    } else if (child.type.name === 'listItem') {
      lines.push(...serializeListItem(child, '- ', ''));
    } else {
      lines.push(serializeBlockNode(child));
    }
  });
  return lines.join('\n');
}

function docHasSendableText(doc: PMNode): boolean {
  let found = false;
  doc.descendants((node) => {
    if (found) return false;
    if (node.isText && node.text && /\S/.test(node.text)) {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

export function serializeSliceToMarkdown(slice: Slice): string {
  // Unwrap single open container selections (e.g. copying a partial slice from inside a codeBlock,
  // heading, blockquote, or single list item) so clipboard text omits enclosing block syntax.
  let fragment = slice.content;
  let openStart = slice.openStart;
  let openEnd = slice.openEnd;
  while (fragment.childCount === 1 && openStart > 0 && openEnd > 0) {
    const only = fragment.firstChild!;
    if (only.type.name === 'codeBlock') {
      return only.textContent;
    }
    if (only.type.name === 'paragraph' || only.type.name === 'heading') {
      return serializeInlineFragment(only.content);
    }
    if (
      only.type.name === 'blockquote' ||
      only.type.name === 'bulletList' ||
      only.type.name === 'orderedList' ||
      only.type.name === 'listItem'
    ) {
      fragment = only.content;
      openStart -= 1;
      openEnd -= 1;
      continue;
    }
    break;
  }
  return serializeFragmentToMarkdown(fragment);
}

export function serializeDocToMarkdown(doc: PMNode): string {
  if (!docHasSendableText(doc)) {
    return '';
  }
  return serializeFragmentToMarkdown(doc.content);
}

// ─── Smart Single-Line / Multiline Enter Resolution ─────────────────────────

export type ComposerEnterAction = 'submit' | 'ignore' | 'passthrough';

export interface ComposerEnterKeyEvent {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

export interface ComposerEnterOptions {
  sendMode?: ComposerSendMode;
  hasAttachments?: boolean;
  touchOnly?: boolean;
}

function isParagraphOpeningCodeFence(paragraph: PMNode): boolean {
  if (paragraph.type.name !== 'paragraph' || paragraph.childCount === 0) return false;
  // Exclude literal inline-code spans (e.g. `` `~~~` is a fence ``), while still recognizing
  // fence openers typed with non-code formatting like bold or italic.
  let hasInlineCode = false;
  paragraph.forEach((child) => {
    if (child.marks.some((mark) => mark.type.name === 'code')) {
      hasInlineCode = true;
    }
  });
  if (hasInlineCode) return false;
  return matchFenceOpening(paragraph.textContent) !== null;
}

export function isComposerDocMultiline(doc: PMNode): boolean {
  if (doc.childCount !== 1) {
    return true;
  }
  const only = doc.firstChild;
  if (!only || only.type.name !== 'paragraph') {
    // Structured blocks (code blocks, lists, blockquotes, headings) use Enter
    // for block editing rather than immediately submitting.
    return true;
  }
  let hasBreak = false;
  only.descendants((node) => {
    if (hasBreak) return false;
    if (node.type.name === 'hardBreak') {
      hasBreak = true;
      return false;
    }
    if (node.isText && node.text && node.text.includes('\n')) {
      hasBreak = true;
      return false;
    }
    return true;
  });
  return hasBreak;
}

export function canPlainEnterSendDoc(doc: PMNode): boolean {
  if (isComposerDocMultiline(doc)) return false;
  const only = doc.firstChild;
  return Boolean(only && !isParagraphOpeningCodeFence(only));
}

function isInsideUnclosedParagraphFence(state: EditorState): boolean {
  const { $from } = state.selection;
  const parentDepth = $from.depth - 1;
  if (parentDepth < 0) return false;
  const container = $from.node(parentDepth);
  const currentIdx = $from.index(parentDepth);
  let openFence: { char: '`' | '~'; length: number } | null = null;
  for (let i = 0; i <= currentIdx; i += 1) {
    const child = container.child(i);
    if (child.type.name !== 'paragraph') {
      openFence = null;
      continue;
    }
    if (openFence) {
      if (isFenceClosingLine(child.textContent, openFence.char, openFence.length)) {
        openFence = null;
      }
    } else if (isParagraphOpeningCodeFence(child)) {
      const opening = matchFenceOpening(child.textContent);
      if (opening) {
        openFence = { char: opening.char, length: opening.length };
      }
    }
  }
  return openFence !== null;
}

export function canPlainEnterSendState(
  state: EditorState,
  sendMode: ComposerSendMode = DEFAULT_COMPOSER_SEND_MODE,
): boolean {
  if (sendMode === 'mod-enter') return false;
  const parent = state.selection.$from.parent;
  // Inside a fenced code block, on an unfinished fence-opener paragraph, or inside an unclosed
  // raw fence block, plain Enter always stays on the editing path regardless of send mode.
  if (
    parent.type.spec.code ||
    isParagraphOpeningCodeFence(parent) ||
    isInsideUnclosedParagraphFence(state)
  ) {
    return false;
  }
  if (sendMode === 'enter') return true;
  return !isComposerDocMultiline(state.doc);
}

export function resolveComposerEnterAction(
  state: EditorState,
  event: ComposerEnterKeyEvent,
  options: ComposerEnterOptions = {},
): ComposerEnterAction {
  if (event.key !== 'Enter') return 'passthrough';
  if (event.isComposing) return 'passthrough';

  const isModifierEnter = (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey;
  if (isModifierEnter) {
    return event.repeat ? 'ignore' : 'submit';
  }

  // Shift+Enter, Alt+Enter, other modifier combos, and touch-only virtual keyboards insert newlines.
  if (event.shiftKey || event.altKey || event.metaKey || event.ctrlKey || options.touchOnly) {
    return 'passthrough';
  }

  const sendMode = options.sendMode ?? DEFAULT_COMPOSER_SEND_MODE;
  if (!canPlainEnterSendState(state, sendMode)) {
    return 'passthrough';
  }

  // Plain Enter sends when there is sendable text or attachments.
  if (event.repeat) {
    return 'ignore';
  }
  if (!docHasSendableText(state.doc) && !options.hasAttachments) {
    return 'ignore';
  }
  return 'submit';
}
