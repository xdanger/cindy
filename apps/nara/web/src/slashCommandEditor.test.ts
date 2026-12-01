/**
 * 测试价值
 * - 生产入口与可观察结果：在真实 `createMarkdownComposerExtensions` schema 的 ProseMirror `EditorState` 上
 *   验证 `detectSlashTrigger`、`findSlashCommandMatches`、`resolveSlashCommandRunEnd` 与
 *   `replaceSlashCommandRunWithText`（`slashCommandEditor.ts`）。
 * - Bug／规则依据：对齐桌面端 `composerTrigger.ts`（含中文顿号 `、` 仅首字符触发契约 makecindy/cindy#11562）
 *   与 `SlashCommandDecoration.ts`（胶囊匹配、Pi `skill:` 前缀隐藏、光标后缀补全不重复）。
 * - 现有覆盖缺口：Nara 此前无 ProseMirror slash 触发与胶囊装饰测试。
 * - 最小失败输入：文档首字符 `、` 未触发面板、正文 `甲、乙` 误触发、或 `/compa|ct` 替换后残留 `ct`。
 * - tier: unit（纯 ProseMirror state，无 DOM / 无 IPC）。
 */
import { getSchema } from '@tiptap/core';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, it } from 'vitest';
import { createMarkdownComposerExtensions, parseMarkdownToDoc } from './markdownComposerSchema';
import {
  commandPaletteReplacementNames,
  detectSlashTrigger,
  findSlashCommandMatches,
  replaceSlashCommandRunWithText,
  resolveSlashCommandRunEnd,
} from './slashCommandEditor';
import type { NaraSlashCommand } from './slashCommands';

const schema = getSchema(createMarkdownComposerExtensions(''));

function stateFromMarkdownAtEnd(md: string): EditorState {
  const doc = parseMarkdownToDoc(md, schema);
  return EditorState.create({ doc, selection: TextSelection.atEnd(doc) });
}

describe('slashCommandEditor', () => {
  it('triggers `/` at paragraph start, after whitespace, and after hardBreak, but not mid-word or inside code', () => {
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('/com'))).toEqual({
      kind: 'slash',
      query: 'com',
      from: 1,
    });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('please /le'))).toEqual({
      kind: 'slash',
      query: 'le',
      from: 8,
    });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('a/b'))).toEqual({ kind: 'none' });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('/compact '))).toEqual({ kind: 'none' });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('```\n/com\n```'))).toEqual({ kind: 'none' });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('`/com`'))).toEqual({ kind: 'none' });

    // Trigger after hardBreak inside a paragraph
    const hbDoc = schema.nodes.doc.create(null, [
      schema.nodes.paragraph.create(null, [
        schema.text('line1'),
        schema.nodes.hardBreak.create(),
        schema.text('/git'),
      ]),
    ]);
    const hbState = EditorState.create({ doc: hbDoc, selection: TextSelection.atEnd(hbDoc) });
    expect(detectSlashTrigger(hbState)).toEqual({
      kind: 'slash',
      query: 'git',
      from: 7,
    });
  });

  it('supports Chinese IME alias `、` only at document position 1', () => {
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('、'))).toEqual({
      kind: 'slash',
      query: '',
      from: 1,
    });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('、lea'))).toEqual({
      kind: 'slash',
      query: 'lea',
      from: 1,
    });
    // Mid-text or second paragraph ideographic comma must never trigger
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('甲、乙'))).toEqual({ kind: 'none' });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('甲 、lea'))).toEqual({ kind: 'none' });
    expect(detectSlashTrigger(stateFromMarkdownAtEnd('第一段\n\n、lea'))).toEqual({ kind: 'none' });
  });

  it('matches slash command pills at word boundaries while ignoring code blocks and inline code', () => {
    const roster = [
      { name: 'compact', description: 'Compact context' },
      { name: 'git', description: 'Git helper', runtimeCommandName: 'skill:git' },
    ];
    const doc = parseMarkdownToDoc('/compact and /skill:git but not `/compact` or foo/git', schema);
    const matches = findSlashCommandMatches(doc, roster);
    expect(matches.map((m) => doc.textBetween(m.from, m.to))).toEqual(['/compact', '/skill:git']);
  });

  it('replaces active slash run cleanly without duplicating an existing command suffix or clobbering draft text', () => {
    const cmd: NaraSlashCommand = {
      kind: 'agent-builtin',
      name: 'compact',
      description: 'Compact',
    };
    // Caret in the middle of `/compa|ct rest`
    const doc = parseMarkdownToDoc('/compact rest', schema);
    const from = 1;
    const query = 'compa';
    const runEnd = resolveSlashCommandRunEnd(doc, from, query, commandPaletteReplacementNames(cmd));
    const state = EditorState.create({ doc, selection: TextSelection.create(doc, from + 1 + query.length) });
    const nextDoc = replaceSlashCommandRunWithText(state.tr, schema, from, runEnd, cmd.name).doc;
    expect(nextDoc.textContent).toBe('/compact rest');

    // Leading `、lea` replaced with ASCII `/learn `
    const imeDoc = parseMarkdownToDoc('、lea', schema);
    const imeState = EditorState.create({ doc: imeDoc, selection: TextSelection.atEnd(imeDoc) });
    const imeEnd = resolveSlashCommandRunEnd(imeDoc, 1, 'lea', ['learn']);
    const imeNext = replaceSlashCommandRunWithText(imeState.tr, schema, 1, imeEnd, 'learn').doc;
    expect(imeNext.textContent).toBe('/learn ');
  });
});
