import { Node, mergeAttributes, textblockTypeInputRule, wrappingInputRule } from '@tiptap/core';
import HardBreak from '@tiptap/extension-hard-break';
import { lift, liftEmptyBlock, splitBlock } from '@tiptap/pm/commands';
import { sinkListItem, splitListItem } from '@tiptap/pm/schema-list';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { TextSelection } from '@tiptap/pm/state';
import { detectIsMac } from '../shortcuts';
import {
  isEmptyListItem,
  isInsideListItem,
  joinParagraphBackwardIntoList,
  joinParagraphForwardIntoList,
  liftListItemWithSplitTracking,
} from './listCommands';
import {
  isClaimedByGlobalInputShortcut,
  isParagraphOpeningCodeFence,
  matchFenceOpening,
} from './shared';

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
        if (!view.endOfTextblock('down')) return false;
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
        renderHTML: (attrs) =>
          attrs.marker && attrs.marker !== '-' ? { 'data-marker': attrs.marker } : {},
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
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement('ol');
      const sync = (list: ProseMirrorNode) => {
        const start = Number(list.attrs.start) || 1;
        if (start === 1) dom.removeAttribute('start');
        else dom.setAttribute('start', String(start));
        const digits = String(start + Math.max(list.childCount - 1, 0)).length;
        if (digits === 1) {
          delete dom.dataset.markerDigits;
          dom.style.removeProperty('--marker-digits');
          return;
        }
        dom.dataset.markerDigits = String(digits);
        dom.style.setProperty('--marker-digits', String(digits));
      };
      sync(node);
      return {
        dom,
        contentDOM: dom,
        update: (next) => {
          if (next.type !== node.type) return false;
          sync(next);
          return true;
        },
      };
    };
  },
  addInputRules() {
    return [
      wrappingInputRule({
        find: /^(\d+)\.\s$/,
        type: this.type,
        getAttributes: (match) => ({ start: Math.max(1, Number(match[1]) || 1) }),
        joinPredicate: (match, node) =>
          node.type === this.type &&
          node.childCount + (Number(node.attrs.start) || 1) === Number(match[1]),
      }),
    ];
  },
});

export const ComposerHardBreak = HardBreak.extend({
  addKeyboardShortcuts() {
    return {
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
