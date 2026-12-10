import { InputRule, Mark, mergeAttributes } from '@tiptap/core';
import type { MarkType } from '@tiptap/pm/model';
import type { EditorState } from '@tiptap/pm/state';
import { isClaimedByGlobalInputShortcut } from './shared';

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

      const prefixLen = match[0].length - fullText.length;
      const from = range.from + prefixLen;
      const to = range.to;

      const $from = state.doc.resolve(from);
      if ($from.parent.type.spec.code) return null;
      const codeMark = state.schema.marks.code;
      if (codeMark && state.doc.rangeHasMark(from, to, codeMark)) return null;

      const closeInDoc = Math.max(0, options.closeLen - 1);
      const innerStart = from + options.openLen;
      const innerEnd = to - closeInDoc;
      if (innerStart >= innerEnd) return null;

      const { tr } = state;
      if (closeInDoc > 0) {
        tr.delete(innerEnd, to);
      }
      tr.addMark(innerStart, innerEnd, options.type.create());
      tr.delete(from, innerStart);
      tr.removeStoredMark(options.type);
    },
  });
}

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
