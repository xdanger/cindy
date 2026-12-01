import { getSchema } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, it } from 'vitest';
import {
  ComposerBoldMark,
  ComposerCodeBlock,
  ComposerHardBreak,
  canPlainEnterSendDoc,
  canPlainEnterSendState,
  createMarkdownComposerExtensions,
  isClaimedByGlobalInputShortcut,
  isComposerDocMultiline,
  isSelectionInsideInlineCode,
  looksLikeMarkdown,
  parseMarkdownToDoc,
  parseMarkdownToSlice,
  resolveComposerEnterAction,
  serializeDocToMarkdown,
  serializeFragmentToMarkdown,
  serializeSliceToMarkdown,
} from './markdownComposerSchema';

const schema = getSchema(createMarkdownComposerExtensions(''));

describe('markdownComposerSchema codec', () => {
  it('parses and round-trips mixed CJK prose, bullet lists, inline code, fenced code blocks, and blockquotes', () => {
    const sample = [
      'Finkel，请帮忙支付 Becker Glynn 第 29 号账单：',
      '- USD `15,462.50`',
      '- 账单日期 `2026-11-18`，matter `2207.001`，收到即付。',
      '',
      '和 9 月第 27 号账单一样处理。账单 PDF（含电汇信息）附后。',
      '```',
      'block',
      'block',
      'block',
      '```',
      '',
      '> quote',
      '> quote',
    ].join('\n');

    const doc = parseMarkdownToDoc(sample, schema);
    expect(doc.child(0).type.name).toBe('paragraph');
    expect(doc.child(1).type.name).toBe('bulletList');
    expect(doc.child(1).childCount).toBe(2);
    expect(doc.child(2).type.name).toBe('paragraph');
    expect(doc.child(2).content.size).toBe(0);
    expect(doc.child(3).type.name).toBe('paragraph');
    expect(doc.child(4).type.name).toBe('codeBlock');
    expect(doc.child(4).textContent).toBe('block\nblock\nblock');
    expect(doc.child(5).type.name).toBe('paragraph');
    expect(doc.child(6).type.name).toBe('blockquote');
    expect(doc.child(6).childCount).toBe(2);

    // Inline code marks on the first bullet item
    const firstItemPara = doc.child(1).child(0).child(0);
    expect(firstItemPara.child(0).text).toBe('USD ');
    expect(firstItemPara.child(0).marks).toHaveLength(0);
    expect(firstItemPara.child(1).text).toBe('15,462.50');
    expect(firstItemPara.child(1).marks.map((m) => m.type.name)).toEqual(['code']);

    expect(serializeDocToMarkdown(doc)).toBe(sample);
  });

  it('handles empty document cleanly', () => {
    const doc = parseMarkdownToDoc('', schema);
    expect(doc.childCount).toBe(1);
    expect(doc.firstChild?.type.name).toBe('paragraph');
    expect(serializeDocToMarkdown(doc)).toBe('');
  });

  it('preserves ordered list start numbers and nested lists with marker-width indentation', () => {
    const input = [
      '3. First',
      '   - Nested A',
      '   - Nested B',
      '4. Second',
    ].join('\n');

    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.childCount).toBe(1);
    const ol = doc.child(0);
    expect(ol.type.name).toBe('orderedList');
    expect(ol.attrs.start).toBe(3);
    expect(ol.childCount).toBe(2);
    expect(ol.child(0).child(1).type.name).toBe('bulletList');
    expect(serializeDocToMarkdown(doc)).toBe(input);

    const multiDigit = [
      '10. Parent',
      '    - Child bullet',
      '11. Next',
    ].join('\n');
    const multiDoc = parseMarkdownToDoc(multiDigit, schema);
    expect(multiDoc.childCount).toBe(1);
    expect(multiDoc.child(0).child(0).child(1).type.name).toBe('bulletList');
    expect(serializeDocToMarkdown(multiDoc)).toBe(multiDigit);

    // Under-indented bullet after `10. item` stays a separate top-level list per CommonMark.
    const separateLists = ['10. item', '  - other'].join('\n');
    const separateDoc = parseMarkdownToDoc(separateLists, schema);
    expect(separateDoc.childCount).toBe(2);
    expect(separateDoc.child(0).type.name).toBe('orderedList');
    expect(separateDoc.child(1).type.name).toBe('bulletList');
    expect(serializeDocToMarkdown(separateDoc)).toBe('10. item\n- other');
  });

  it('preserves explicit non-sequential ordered list numbers on paste', () => {
    const input = ['1. Build failed', '37. Retry succeeded'].join('\n');
    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.childCount).toBe(2);
    expect(doc.child(0).attrs.start).toBe(1);
    expect(doc.child(1).attrs.start).toBe(37);
    expect(serializeDocToMarkdown(doc)).toBe(input);
  });

  it('does not turn 4-space indented lines into top-level lists', () => {
    const input = '    - example indented line';
    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.childCount).toBe(1);
    expect(doc.child(0).type.name).toBe('paragraph');
    expect(serializeDocToMarkdown(doc)).toBe(input);
  });

  it('treats empty formatting structures as having no sendable text', () => {
    const emptyBullet = schema.nodes.doc!.create(null, [
      schema.nodes.bulletList!.create(null, [
        schema.nodes.listItem!.create(null, [schema.nodes.paragraph!.create()]),
      ]),
    ]);
    const emptyQuote = schema.nodes.doc!.create(null, [
      schema.nodes.blockquote!.create(null, [schema.nodes.paragraph!.create()]),
    ]);
    const emptyCode = schema.nodes.doc!.create(null, [
      schema.nodes.codeBlock!.create({ language: 'ts' }),
    ]);

    expect(serializeDocToMarkdown(emptyBullet)).toBe('');
    expect(serializeDocToMarkdown(emptyQuote)).toBe('');
    expect(serializeDocToMarkdown(emptyCode)).toBe('');
  });

  it('serializes adjacent overlapping emphasis marks cleanly without literal asterisks', () => {
    const bold = schema.marks.bold!.create();
    const italic = schema.marks.italic!.create();
    const doc = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [
        schema.text('a', [bold, italic]),
        schema.text('b', [italic]),
      ]),
    ]);
    const serialized = serializeDocToMarkdown(doc);
    expect(serialized).toBe('***a**b*');

    const reparsed = parseMarkdownToDoc(serialized, schema);
    expect(serializeDocToMarkdown(reparsed)).toBe('***a**b*');
    const para = reparsed.child(0);
    expect(para.child(0).text).toBe('a');
    expect(para.child(0).marks.map((m) => m.type.name).sort()).toEqual(['bold', 'italic']);
    expect(para.child(1).text).toBe('b');
    expect(para.child(1).marks.map((m) => m.type.name)).toEqual(['italic']);
  });

  it('preserves fenced code block language and escapes inner triple backticks', () => {
    const input = [
      '````markdown',
      '```ts',
      'const x = 1;',
      '```',
      '````',
    ].join('\n');

    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.childCount).toBe(1);
    expect(doc.child(0).type.name).toBe('codeBlock');
    expect(doc.child(0).attrs.language).toBe('markdown');
    expect(doc.child(0).textContent).toBe('```ts\nconst x = 1;\n```');
    expect(serializeDocToMarkdown(doc)).toBe(input);

    // Full fence info metadata (e.g. filename) is preserved on round-trip.
    const withMeta = ['```python title="server.py"', 'print("hi")', '```'].join('\n');
    const metaDoc = parseMarkdownToDoc(withMeta, schema);
    expect(metaDoc.child(0).attrs.language).toBe('python title="server.py"');
    expect(serializeDocToMarkdown(metaDoc)).toBe(withMeta);
  });

  it('does not swallow document when a code fence is unclosed', () => {
    const input = '```\nnot closed yet';
    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.child(0).type.name).toBe('paragraph');
    expect(doc.child(1).type.name).toBe('paragraph');
    expect(serializeDocToMarkdown(doc)).toBe(input);
  });

  it('parses headings, bold, italic, strikethrough, and preserves code identifiers', () => {
    const input = [
      '## Release Notes',
      'Keep `snake_case_id` and foo_bar_baz and 2*3*4 intact.',
      'Check **bold**, *italic*, ~~old~~, and 这是*斜体*文字。',
    ].join('\n');

    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.child(0).type.name).toBe('heading');
    expect(doc.child(0).attrs.level).toBe(2);

    // Underscore identifiers & arithmetic asterisks stay plain text (no unintended italic marks)
    const line2 = doc.child(1);
    const line2Marks: string[] = [];
    line2.forEach((n) => {
      n.marks.forEach((m) => line2Marks.push(`${m.type.name}:${n.text}`));
    });
    expect(line2Marks).toEqual(['code:snake_case_id']);

    expect(serializeDocToMarkdown(doc)).toBe(input);
  });

  it('escapes backticks inside inline code spans cleanly', () => {
    const input = 'Use `` `backtick` `` in markdown';
    const doc = parseMarkdownToDoc(input, schema);
    const para = doc.child(0);
    expect(para.child(1).text).toBe('`backtick`');
    expect(para.child(1).marks.map((m) => m.type.name)).toEqual(['code']);
    expect(serializeDocToMarkdown(doc)).toBe(input);
  });

  it('serializes inline fragment slices without dropping marks or inserting newlines', () => {
    const slice = parseMarkdownToSlice('USD `15,462.50` **urgent**', schema);
    expect(slice.openStart).toBe(0);
    expect(slice.openEnd).toBe(0);
    expect(serializeFragmentToMarkdown(slice.content)).toBe('USD `15,462.50` **urgent**');
  });

  it('serializes partial selections inside a code block without wrapping fences', () => {
    const partialCodeSlice = new Slice(
      Fragment.from(schema.nodes.codeBlock!.create({ language: 'js' }, schema.text('const x = 1'))),
      1,
      1,
    );
    expect(serializeSliceToMarkdown(partialCodeSlice)).toBe('const x = 1');

    const fullCodeSlice = new Slice(
      Fragment.from(schema.nodes.codeBlock!.create({ language: 'js' }, schema.text('const x = 1'))),
      0,
      0,
    );
    expect(serializeSliceToMarkdown(fullCodeSlice)).toBe('```js\nconst x = 1\n```');
  });

  it('preserves list item continuation lines and fenced code blocks inside list items', () => {
    const input = [
      '- first',
      '  second',
      '  - child',
      '- code item',
      '  ```ts',
      '  const a = 1;',
      '',
      '  const b = 2;',
      '  ```',
    ].join('\n');

    const doc = parseMarkdownToDoc(input, schema);
    expect(doc.childCount).toBe(1);
    const list = doc.child(0);
    expect(list.type.name).toBe('bulletList');
    expect(list.childCount).toBe(2);
    expect(list.child(0).childCount).toBe(3);
    expect(list.child(0).child(1).type.name).toBe('paragraph');
    expect(list.child(0).child(1).textContent).toBe('second');
    expect(list.child(0).child(2).type.name).toBe('bulletList');
    expect(list.child(1).child(1).type.name).toBe('codeBlock');
    expect(list.child(1).child(1).textContent).toBe('const a = 1;\n\nconst b = 2;');
    expect(serializeDocToMarkdown(doc)).toBe(input);
  });

  it('yields formatting shortcuts when claimed by active global input shortcuts', () => {
    // Default bindings claim Mod+B for toggleSidebar, but not Mod+I.
    expect(isClaimedByGlobalInputShortcut('Mod+B', {})).toBe(true);
    expect(isClaimedByGlobalInputShortcut('Mod+I', {})).toBe(false);

    // Rebinding toggleSidebar to Mod+I makes Mod+I yield and frees Mod+B.
    expect(isClaimedByGlobalInputShortcut('Mod+I', { toggleSidebar: 'Mod+I' })).toBe(true);
    expect(isClaimedByGlobalInputShortcut('Mod+B', { toggleSidebar: 'Mod+I' })).toBe(false);
  });

  it('preserves inner marks when an outer inline mark input rule triggers', () => {
    const italic = schema.marks.italic!.create();
    const doc = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [
        schema.text('**bold '),
        schema.text('italic', [italic]),
        schema.text(' text*'),
      ]),
    ]);
    const state = EditorState.create({ doc, schema });
    const tr = state.tr;
    Object.defineProperty(state, 'tr', { get: () => tr });
    const rule = ComposerBoldMark.config.addInputRules!.call({
      name: 'bold',
      type: schema.marks.bold!,
      options: {},
      storage: {},
      editor: {} as never,
      parent: null,
    })[0]!;
    const fullText = '**bold italic text**';
    const match = (rule.find as RegExp).exec(fullText);
    expect(match).not.toBeNull();
    rule.handler({
      state,
      range: { from: 1, to: 1 + doc.firstChild!.content.size },
      match: match!,
      commands: {} as never,
      chain: {} as never,
      can: () => ({}) as never,
    });
    expect(serializeDocToMarkdown(tr.doc)).toBe('**bold *italic* text**');
  });

  it('detects markdown vs plain text for smart paste routing', () => {
    expect(looksLikeMarkdown('USD `15,462.50`')).toBe(true);
    expect(looksLikeMarkdown('- item 1\n- item 2')).toBe(true);
    expect(looksLikeMarkdown('1. first')).toBe(true);
    expect(looksLikeMarkdown('> quoted text')).toBe(true);
    expect(looksLikeMarkdown('```\ncode\n```')).toBe(true);
    expect(looksLikeMarkdown('**bold** text')).toBe(true);
    expect(looksLikeMarkdown('**/*.ts **/*.tsx')).toBe(false);
    expect(looksLikeMarkdown('Just a normal sentence with 2*3=6 and foo_bar.')).toBe(false);
  });

  it('keeps glob patterns like **/*.ts **/*.tsx literal instead of parsing them as bold', () => {
    const input = 'Check **/*.ts **/*.tsx files';
    const doc = parseMarkdownToDoc(input, schema);
    const para = doc.child(0);
    expect(para.childCount).toBe(1);
    expect(para.firstChild?.marks).toHaveLength(0);
    expect(serializeDocToMarkdown(doc)).toBe(input);

    // Live bold input rule also rejects whitespace-bounded globs like `**/src **`.
    const boldRule = ComposerBoldMark.config.addInputRules!.call({
      name: 'bold',
      type: schema.marks.bold!,
      options: {},
      storage: {},
      editor: {} as never,
      parent: null,
    })[0]!;
    expect((boldRule.find as RegExp).exec('**/src **')).toBeNull();
    expect((boldRule.find as RegExp).exec('** spaced **')).toBeNull();
    expect((boldRule.find as RegExp).exec('**bold**')).not.toBeNull();
  });

  it('detects selections strictly inside inline code so paste preserves the code mark', () => {
    const doc = parseMarkdownToDoc('run `git status` now', schema);
    // "run " occupies positions 1..5, "`git status`" text is at 5..15 ("git status"), " now" is at 15..19.
    const middleState = EditorState.create({
      doc,
      schema,
      selection: TextSelection.create(doc, 9), // between "git " and "status"
    });
    expect(isSelectionInsideInlineCode(middleState)).toBe(true);

    const rangeInsideState = EditorState.create({
      doc,
      schema,
      selection: TextSelection.create(doc, 9, 15), // "status"
    });
    expect(isSelectionInsideInlineCode(rangeInsideState)).toBe(true);

    const atEndBoundary = EditorState.create({
      doc,
      schema,
      selection: TextSelection.create(doc, 15), // immediately after code span
    });
    expect(isSelectionInsideInlineCode(atEndBoundary)).toBe(false);

    const inPlainText = EditorState.create({
      doc,
      schema,
      selection: TextSelection.create(doc, 2), // inside "run "
    });
    expect(isSelectionInsideInlineCode(inPlainText)).toBe(false);
  });

  it('classifies single-line vs multiline and structured composer documents accurately', () => {
    expect(isComposerDocMultiline(parseMarkdownToDoc('', schema))).toBe(false);
    expect(isComposerDocMultiline(parseMarkdownToDoc('你好世界', schema))).toBe(false);
    expect(isComposerDocMultiline(parseMarkdownToDoc('Check `config.ts` and **logs**', schema))).toBe(false);

    expect(isComposerDocMultiline(parseMarkdownToDoc('line 1\nline 2', schema))).toBe(true);
    expect(isComposerDocMultiline(parseMarkdownToDoc('- item 1', schema))).toBe(true);
    expect(isComposerDocMultiline(parseMarkdownToDoc('1. item 1', schema))).toBe(true);
    expect(isComposerDocMultiline(parseMarkdownToDoc('> quote', schema))).toBe(true);
    expect(isComposerDocMultiline(parseMarkdownToDoc('# Heading', schema))).toBe(true);
    expect(isComposerDocMultiline(parseMarkdownToDoc('```ts\nconst x = 1;\n```', schema))).toBe(true);

    const hardBreakDoc = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [
        schema.text('line 1'),
        schema.nodes.hardBreak!.create(),
        schema.text('line 2'),
      ]),
    ]);
    expect(isComposerDocMultiline(hardBreakDoc)).toBe(true);
  });

  it('resolves smart Enter send: single-line submits on Enter, multiline requires Cmd/Ctrl+Enter', () => {
    const plainEnter = { key: 'Enter', metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
    const shiftEnter = { ...plainEnter, shiftKey: true };
    const cmdEnter = { ...plainEnter, metaKey: true };
    const ctrlEnter = { ...plainEnter, ctrlKey: true };
    const stateAtEnd = (md: string) => {
      const doc = parseMarkdownToDoc(md, schema);
      return EditorState.create({ doc, schema, selection: TextSelection.atEnd(doc) });
    };

    // Single-line text sends on Enter, ignores key repeat, and allows Shift+Enter to break lines.
    const single = stateAtEnd('Check `app.ts` please');
    expect(resolveComposerEnterAction(single, plainEnter)).toBe('submit');
    expect(resolveComposerEnterAction(single, { ...plainEnter, repeat: true })).toBe('ignore');
    expect(resolveComposerEnterAction(single, shiftEnter)).toBe('passthrough');
    expect(resolveComposerEnterAction(single, cmdEnter)).toBe('submit');
    expect(resolveComposerEnterAction(single, ctrlEnter)).toBe('submit');
    expect(resolveComposerEnterAction(single, { ...cmdEnter, repeat: true })).toBe('ignore');
    expect(resolveComposerEnterAction(single, { ...plainEnter, isComposing: true })).toBe('passthrough');
    expect(resolveComposerEnterAction(single, plainEnter, { touchOnly: true })).toBe('passthrough');
    expect(resolveComposerEnterAction(single, cmdEnter, { touchOnly: true })).toBe('submit');

    // Empty composer consumes plain Enter without inserting blank lines unless attachments exist.
    const empty = stateAtEnd('');
    expect(resolveComposerEnterAction(empty, plainEnter)).toBe('ignore');
    expect(resolveComposerEnterAction(empty, plainEnter, { hasAttachments: true })).toBe('submit');
    expect(resolveComposerEnterAction(empty, cmdEnter)).toBe('submit');
    expect(resolveComposerEnterAction(stateAtEnd('   '), plainEnter)).toBe('ignore');

    // Typing any supported opening fence (```, ````, ~~~) on line 1 + Enter keeps editing instead of submitting.
    for (const opener of ['```', '```ts', '````ts', '~~~ts', '~~~']) {
      const openerState = stateAtEnd(opener);
      expect(canPlainEnterSendDoc(openerState.doc)).toBe(false);
      expect(resolveComposerEnterAction(openerState, plainEnter)).toBe('passthrough');
      expect(resolveComposerEnterAction(openerState, cmdEnter)).toBe('submit');
    }

    // Inline code containing fence characters on line 1 is NOT an unfinished fence opener and submits on Enter.
    const inlineFenceState = stateAtEnd('`~~~` is a fence delimiter');
    expect(canPlainEnterSendDoc(inlineFenceState.doc)).toBe(true);
    expect(resolveComposerEnterAction(inlineFenceState, plainEnter)).toBe('submit');

    // Fence openers typed with non-code marks (bold/italic) still stay on the edit path for ComposerCodeBlock.
    const boldFenceDoc = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [
        schema.text('```ts', [schema.marks.bold!.create()]),
      ]),
    ]);
    const boldFenceState = EditorState.create({
      doc: boldFenceDoc,
      schema,
      selection: TextSelection.atEnd(boldFenceDoc),
    });
    expect(canPlainEnterSendDoc(boldFenceDoc)).toBe(false);
    expect(resolveComposerEnterAction(boldFenceState, plainEnter)).toBe('passthrough');

    // Multiline prose and structured Markdown blocks insert newlines on Enter and submit on Cmd/Ctrl+Enter.
    for (const md of ['line 1\nline 2', '- item 1', '1. item 1', '> quote', '# Title', '```\ncode\n```']) {
      const state = stateAtEnd(md);
      expect(canPlainEnterSendDoc(state.doc)).toBe(false);
      expect(resolveComposerEnterAction(state, plainEnter)).toBe('passthrough');
      expect(resolveComposerEnterAction(state, cmdEnter)).toBe('submit');
      expect(resolveComposerEnterAction(state, ctrlEnter)).toBe('submit');
    }

    // HardBreak paragraph is also treated as multiline.
    const hardBreakDoc = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [
        schema.text('first'),
        schema.nodes.hardBreak!.create(),
        schema.text('second'),
      ]),
    ]);
    const hardBreakState = EditorState.create({
      doc: hardBreakDoc,
      schema,
      selection: TextSelection.atEnd(hardBreakDoc),
    });
    expect(canPlainEnterSendDoc(hardBreakDoc)).toBe(false);
    expect(resolveComposerEnterAction(hardBreakState, plainEnter)).toBe('passthrough');
    expect(resolveComposerEnterAction(hardBreakState, cmdEnter)).toBe('submit');

    // Mode 'enter': plain Enter submits both single-line and multiline drafts,
    // while fenced code blocks and unfinished fence openers stay on the edit path.
    const multi = stateAtEnd('line 1\nline 2');
    const codeBlockState = stateAtEnd('```ts\nconst x = 1;\n```');
    const fenceOpenerState = stateAtEnd('```ts');
    const multilineFenceOpenerState = stateAtEnd('intro line\n```ts');
    expect(canPlainEnterSendState(single, 'enter')).toBe(true);
    expect(canPlainEnterSendState(multi, 'enter')).toBe(true);
    expect(canPlainEnterSendState(codeBlockState, 'enter')).toBe(false);
    expect(canPlainEnterSendState(fenceOpenerState, 'enter')).toBe(false);
    expect(canPlainEnterSendState(multilineFenceOpenerState, 'enter')).toBe(false);
    expect(resolveComposerEnterAction(multi, plainEnter, { sendMode: 'enter' })).toBe('submit');
    expect(resolveComposerEnterAction(codeBlockState, plainEnter, { sendMode: 'enter' })).toBe('passthrough');
    expect(resolveComposerEnterAction(fenceOpenerState, plainEnter, { sendMode: 'enter' })).toBe('passthrough');
    expect(resolveComposerEnterAction(multilineFenceOpenerState, plainEnter, { sendMode: 'enter' })).toBe('passthrough');
    expect(resolveComposerEnterAction(codeBlockState, cmdEnter, { sendMode: 'enter' })).toBe('submit');

    // Unclosed raw tilde/backtick fences across paragraphs also stay on the edit path in 'enter' mode,
    // and ComposerCodeBlock's Enter converts ~~~ts / ````ts openers directly into code blocks.
    const unclosedRawTildeDoc = schema.nodes.doc!.create(null, [
      schema.nodes.paragraph!.create(null, [schema.text('~~~ts')]),
      schema.nodes.paragraph!.create(null, [schema.text('const x = 1;')]),
    ]);
    const unclosedRawTildeState = EditorState.create({
      doc: unclosedRawTildeDoc,
      schema,
      selection: TextSelection.atEnd(unclosedRawTildeDoc),
    });
    expect(canPlainEnterSendState(unclosedRawTildeState, 'enter')).toBe(false);
    expect(resolveComposerEnterAction(unclosedRawTildeState, plainEnter, { sendMode: 'enter' })).toBe('passthrough');

    for (const opener of ['~~~ts', '````ts']) {
      let openerState = stateAtEnd(opener);
      const shortcuts = ComposerCodeBlock.config.addKeyboardShortcuts!.call({
        name: 'codeBlock',
        type: schema.nodes.codeBlock!,
        options: {},
        storage: {},
        editor: {
          get state() {
            return openerState;
          },
          view: {
            dispatch(tr: Parameters<EditorState['apply']>[0]) {
              openerState = openerState.apply(tr);
            },
          },
        } as never,
        parent: null,
      });
      expect(shortcuts.Enter!({ editor: {} as never })).toBe(true);
      expect(openerState.doc.firstChild?.type.name).toBe('codeBlock');
      expect(openerState.doc.firstChild?.attrs.language).toBe('ts');
    }
    expect(resolveComposerEnterAction(multi, shiftEnter, { sendMode: 'enter' })).toBe('passthrough');
    expect(resolveComposerEnterAction(multi, plainEnter, { sendMode: 'enter', touchOnly: true })).toBe('passthrough');
    expect(resolveComposerEnterAction(empty, plainEnter, { sendMode: 'enter' })).toBe('ignore');
    expect(resolveComposerEnterAction(empty, plainEnter, { sendMode: 'enter', hasAttachments: true })).toBe('submit');

    // Mode 'mod-enter': plain Enter always stays on the edit path, even for single-line drafts; Cmd/Ctrl+Enter sends.
    expect(canPlainEnterSendState(single, 'mod-enter')).toBe(false);
    expect(canPlainEnterSendState(multi, 'mod-enter')).toBe(false);
    expect(resolveComposerEnterAction(single, plainEnter, { sendMode: 'mod-enter' })).toBe('passthrough');
    expect(resolveComposerEnterAction(single, cmdEnter, { sendMode: 'mod-enter' })).toBe('submit');
    expect(resolveComposerEnterAction(single, ctrlEnter, { sendMode: 'mod-enter' })).toBe('submit');
  });

  it('splits plain paragraphs on Shift+Enter while preserving headings and list items with hard breaks', () => {
    const runShiftEnter = (
      md: string,
      opts?: { offset?: number; storedMarks?: readonly ReturnType<NonNullable<typeof schema.marks.bold>['create']>[] },
    ) => {
      const doc = parseMarkdownToDoc(md, schema);
      const selection =
        opts?.offset === undefined
          ? TextSelection.atEnd(doc)
          : TextSelection.create(doc, opts.offset);
      let currentState = EditorState.create({
        doc,
        schema,
        selection,
        storedMarks: opts?.storedMarks ?? null,
      });
      const shortcuts = ComposerHardBreak.config.addKeyboardShortcuts!.call({
        name: 'hardBreak',
        type: schema.nodes.hardBreak!,
        options: {},
        storage: {},
        editor: {
          get state() {
            return currentState;
          },
          view: {
            dispatch(tr: Parameters<EditorState['apply']>[0]) {
              currentState = currentState.apply(tr);
            },
          },
        } as never,
        parent: null,
      });
      expect(shortcuts['Mod-Enter']).toBeUndefined();
      const handled = shortcuts['Shift-Enter']!({ editor: {} as never });
      return { handled, state: currentState };
    };

    // Plain paragraph splits into a second paragraph so block input rules work on line 2.
    const para = runShiftEnter('Hello world', { offset: 6 }); // after "Hello"
    expect(para.handled).toBe(true);
    expect(para.state.doc.childCount).toBe(2);
    expect(para.state.doc.child(0).type.name).toBe('paragraph');
    expect(para.state.doc.child(1).type.name).toBe('paragraph');
    expect(serializeDocToMarkdown(para.state.doc)).toBe('Hello\n world');
    expect(canPlainEnterSendDoc(para.state.doc)).toBe(false);

    // Active bold mark (toggled via storedMarks or mid-span) is preserved across Shift+Enter,
    // while inline code does not bleed onto the next line.
    const boldMark = schema.marks.bold!.create();
    const codeMark = schema.marks.code!.create();

    const toggledBoldPara = runShiftEnter('Hello', { storedMarks: [boldMark] });
    expect(toggledBoldPara.handled).toBe(true);
    const toggledBoldParaTyped = toggledBoldPara.state.apply(
      toggledBoldPara.state.tr.insertText('world'),
    );
    expect(serializeDocToMarkdown(toggledBoldParaTyped.doc)).toBe('Hello\n**world**');

    const midBoldPara = runShiftEnter('**Hello**', { offset: 3 }); // between "He" and "llo"
    expect(midBoldPara.handled).toBe(true);
    const midBoldParaTyped = midBoldPara.state.apply(midBoldPara.state.tr.insertText('X'));
    expect(serializeDocToMarkdown(midBoldParaTyped.doc)).toBe('**He**\n**Xllo**');

    const toggledBoldHeading = runShiftEnter('# Hello', { storedMarks: [boldMark] });
    expect(toggledBoldHeading.handled).toBe(true);
    const toggledBoldHeadingTyped = toggledBoldHeading.state.apply(
      toggledBoldHeading.state.tr.insertText('world'),
    );
    expect(serializeDocToMarkdown(toggledBoldHeadingTyped.doc)).toBe('# Hello\n**world**');

    const codePara = runShiftEnter('`code`', { storedMarks: [codeMark] });
    expect(codePara.handled).toBe(true);
    const codeParaTyped = codePara.state.apply(codePara.state.tr.insertText('plain'));
    expect(serializeDocToMarkdown(codeParaTyped.doc)).toBe('`code`\nplain');

    // Inside inline code within a heading or list item, Shift+Enter clears the code mark instead of inheriting it.
    const headingCode = runShiftEnter('# `foobar`', { offset: 4 }); // between "foo" and "bar"
    expect(headingCode.handled).toBe(true);
    const headingCodeTyped = headingCode.state.apply(headingCode.state.tr.insertText('plain'));
    expect(serializeDocToMarkdown(headingCodeTyped.doc)).toBe('# `foo`\nplain`bar`');

    // Heading keeps a single heading node with an inline hard break (does not split into two headings).
    const heading = runShiftEnter('# Hello world', { offset: 7 }); // after "Hello "
    expect(heading.handled).toBe(true);
    expect(heading.state.doc.childCount).toBe(1);
    expect(heading.state.doc.firstChild?.type.name).toBe('heading');
    expect(serializeDocToMarkdown(heading.state.doc)).toBe('# Hello \nworld');

    // List item inserts an inline hard break so continuation text stays inside the same item.
    const listItem = runShiftEnter('- Item 1', { offset: 8 }); // after "Item "
    expect(listItem.handled).toBe(true);
    expect(listItem.state.doc.firstChild?.childCount).toBe(1);
    expect(serializeDocToMarkdown(listItem.state.doc)).toBe('- Item \n  1');

    // Code block yields Shift+Enter to ComposerCodeBlock.
    const codeBlock = runShiftEnter('```ts\nconst x = 1;\n```');
    expect(codeBlock.handled).toBe(false);
    expect(serializeDocToMarkdown(codeBlock.state.doc)).toBe('```ts\nconst x = 1;\n```');
  });
});
