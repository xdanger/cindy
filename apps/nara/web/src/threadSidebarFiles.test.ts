import { describe, expect, it } from 'vitest';
import type { TurnChangeSetDetail, TurnChangeSetSummary } from './net/gitReview';
import {
  collectThreadGeneratedFiles,
  collectTrimmedPrefixGeneratedFiles,
  type GeneratedFileEntry,
} from './transcriptModel';
import type { RawMessage } from './types';
import { aggregateThreadFiles } from './threadSidebarFiles';

function makeSummary(overrides: Partial<TurnChangeSetSummary>): TurnChangeSetSummary {
  return {
    id: 'cs-1',
    sessionId: 's1',
    turnId: 't1',
    cwd: '/repo',
    state: 'ready',
    workspaceState: 'applied',
    fileCount: 1,
    additions: 1,
    deletions: 0,
    files: [],
    createdAt: 100,
    completedAt: 100,
    ...overrides,
  };
}

describe('aggregateThreadFiles', () => {
  it('folds git turn summaries chronologically, accumulates churn, handles renames, and ignores undone turns', () => {
    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-2',
        createdAt: 200,
        completedAt: 200,
        fileCount: 2,
        files: [
          { id: 'f2', path: 'src/a.ts', status: 'modified', additions: 5, deletions: 2 },
          {
            id: 'f3',
            path: 'src/renamed.ts',
            oldPath: 'src/old.ts',
            status: 'renamed',
            additions: 1,
            deletions: 1,
          },
        ],
      }),
      makeSummary({
        id: 'cs-1',
        createdAt: 100,
        completedAt: 100,
        fileCount: 2,
        files: [
          { id: 'f1', path: 'src/a.ts', status: 'added', additions: 10, deletions: 0 },
          { id: 'f0', path: 'src/old.ts', status: 'modified', additions: 4, deletions: 1 },
        ],
      }),
      makeSummary({
        id: 'cs-undone',
        createdAt: 300,
        completedAt: 300,
        workspaceState: 'undone',
        files: [{ id: 'f4', path: 'src/reverted.ts', status: 'added', additions: 99, deletions: 0 }],
      }),
    ];

    const { files, omittedCount } = aggregateThreadFiles(summaries, {}, [], '/repo');
    expect(omittedCount).toBe(0);
    expect(files.map((item) => [item.displayPath, item.status, item.additions, item.deletions])).toEqual([
      ['src/renamed.ts', 'renamed', 5, 2],
      ['src/a.ts', 'added', 15, 2],
    ]);
    expect(files[0]).toMatchObject({ fileName: 'renamed.ts', dirPath: 'src', source: 'git' });
  });

  it('merges generated files without duplicating git-tracked paths and incorporates cached detail diffs', () => {
    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-1',
        fileCount: 2,
        files: [{ id: 'f1', path: 'docs/report.md', status: 'modified', additions: 3, deletions: 1 }],
      }),
    ];
    const detailsById: Record<string, TurnChangeSetDetail> = {
      'cs-1': {
        ...summaries[0]!,
        diffs: [
          {
            id: 'f2',
            path: 'src/extra.ts',
            status: 'added',
            additions: 12,
            deletions: 0,
            isBinary: false,
            isTooLarge: false,
            rawPatch: '',
            hunks: [],
          },
        ],
      },
    };
    const generated: GeneratedFileEntry[] = [
      { path: '/repo/docs/report.md', name: 'report.md', ext: 'md', category: 'document' },
      { path: 'out/chart.png', name: 'chart.png', ext: 'png', category: 'image' },
    ];

    const { files, omittedCount } = aggregateThreadFiles(summaries, detailsById, generated, '/repo');
    expect(omittedCount).toBe(0);
    expect(files.map((item) => [item.displayPath, item.source])).toEqual([
      ['out/chart.png', 'generated'],
      ['src/extra.ts', 'git'],
      ['docs/report.md', 'git'],
    ]);
  });

  it('tracks omitted files when a turn summary is truncated without loaded details', () => {
    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-big',
        fileCount: 55,
        files: [{ id: 'f1', path: 'src/one.ts', status: 'modified', additions: 2, deletions: 1 }],
      }),
    ];
    const { files, omittedCount } = aggregateThreadFiles(summaries, {}, [], '/repo');
    expect(files).toHaveLength(1);
    expect(omittedCount).toBe(54);
  });

  it('preserves home-relative paths and prevents generated entries from reviving renamed or undone files', () => {
    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-1',
        cwd: '/Users/alice/repo',
        createdAt: 100,
        completedAt: 100,
        files: [{ id: 'f1', path: 'src/old.ts', status: 'added', additions: 4, deletions: 0 }],
      }),
      makeSummary({
        id: 'cs-2',
        cwd: '/Users/alice/repo',
        createdAt: 200,
        completedAt: 200,
        files: [
          {
            id: 'f2',
            path: 'src/new.ts',
            oldPath: 'src/old.ts',
            status: 'renamed',
            additions: 1,
            deletions: 0,
          },
        ],
      }),
      makeSummary({
        id: 'cs-3',
        cwd: '/Users/alice/repo',
        createdAt: 300,
        completedAt: 300,
        workspaceState: 'undone',
        files: [{ id: 'f3', path: 'src/reverted.ts', status: 'added', additions: 7, deletions: 0 }],
      }),
    ];
    const generated: GeneratedFileEntry[] = [
      { path: 'src/old.ts', name: 'old.ts', ext: 'ts', category: 'document' },
      { path: 'src/reverted.ts', name: 'reverted.ts', ext: 'ts', category: 'document' },
      { path: '~/Downloads/report.pdf', name: 'report.pdf', ext: 'pdf', category: 'document' },
    ];

    const { files } = aggregateThreadFiles(summaries, {}, generated, '/Users/alice/repo');
    expect(files.map((item) => [item.openPath, item.displayPath])).toEqual([
      ['~/Downloads/report.pdf', '~/Downloads/report.pdf'],
      ['/Users/alice/repo/src/new.ts', 'src/new.ts'],
    ]);
  });

  it('reconciles generated file deletions and moves across separate turns', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Create temp and draft' },
      {
        id: 'tu1',
        role: 'tool_use',
        toolUseId: 'c1',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: '/repo/temp.txt', content: 'tmp' },
        }),
      },
      { id: 'tr1', role: 'tool_result', toolUseId: 'c1', content: JSON.stringify({ ok: true }) },
      {
        id: 'tu2',
        role: 'tool_use',
        toolUseId: 'c2',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: 'draft.md', content: '# Draft' },
        }),
      },
      { id: 'tr2', role: 'tool_result', toolUseId: 'c2', content: JSON.stringify({ ok: true }) },
      { id: 'a1', role: 'assistant', content: 'Created temp.txt and draft.md' },
      { id: 'u2', clientId: 'u2', role: 'user', content: 'Delete temp and rename draft' },
      {
        id: 'tu3',
        role: 'tool_use',
        toolUseId: 'c3',
        content: JSON.stringify({
          toolName: 'file_change',
          input: {
            changes: [
              { path: 'temp.txt', kind: { type: 'delete' }, diff: '-tmp' },
              {
                path: '/repo/draft.md',
                kind: { type: 'update', move_path: '/repo/final.md' },
                diff: '',
              },
            ],
          },
        }),
      },
      { id: 'tr3', role: 'tool_result', toolUseId: 'c3', content: JSON.stringify({ ok: true }) },
      { id: 'a2', role: 'assistant', content: 'Cleaned up.' },
    ];
    const generated = collectThreadGeneratedFiles(messages, '/repo');
    expect(generated.map((entry) => entry.path)).toEqual(['/repo/final.md']);
  });

  it('canonicalizes dot segments across git summaries, generated files, and cross-turn deletes', () => {
    const messages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Create nested files' },
      {
        id: 'tu1',
        role: 'tool_use',
        toolUseId: 'c1',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: 'out/../report.md', content: '# Report' },
        }),
      },
      { id: 'tr1', role: 'tool_result', toolUseId: 'c1', content: JSON.stringify({ ok: true }) },
      {
        id: 'tu2',
        role: 'tool_use',
        toolUseId: 'c2',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: './sub/./temp.txt', content: 'tmp' },
        }),
      },
      { id: 'tr2', role: 'tool_result', toolUseId: 'c2', content: JSON.stringify({ ok: true }) },
      { id: 'a1', role: 'assistant', content: 'Created.' },
      { id: 'u2', clientId: 'u2', role: 'user', content: 'Remove temp' },
      {
        id: 'tu3',
        role: 'tool_use',
        toolUseId: 'c3',
        content: JSON.stringify({
          toolName: 'file_change',
          input: { changes: [{ path: 'sub/nested/../temp.txt', kind: { type: 'delete' }, diff: '-tmp' }] },
        }),
      },
      { id: 'tr3', role: 'tool_result', toolUseId: 'c3', content: JSON.stringify({ ok: true }) },
      { id: 'a2', role: 'assistant', content: 'Removed.' },
    ];
    const generated = collectThreadGeneratedFiles(messages, '/repo');
    expect(generated.map((entry) => entry.path)).toEqual(['out/../report.md']);

    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-1',
        cwd: '/repo',
        files: [{ id: 'f1', path: 'report.md', status: 'added', additions: 5, deletions: 0 }],
      }),
    ];
    const { files } = aggregateThreadFiles(summaries, {}, generated, '/repo');
    expect(files.map((item) => [item.openPath, item.displayPath, item.source])).toEqual([
      ['/repo/report.md', 'report.md', 'git'],
    ]);
  });

  it('retains earlier generated files across trimmed message windows while honoring later deletes and moves', () => {
    const retained: GeneratedFileEntry[] = [
      { path: '/repo/early-keep.pdf', name: 'early-keep.pdf', ext: 'pdf', category: 'document' },
      { path: '/repo/early-drop.txt', name: 'early-drop.txt', ext: 'txt', category: 'document' },
      { path: '/repo/draft.md', name: 'draft.md', ext: 'md', category: 'document' },
    ];
    const recentMessages: RawMessage[] = [
      { id: 'u20', clientId: 'u20', role: 'user', content: 'Delete early drop, rename draft, write new file' },
      {
        id: 'tu20',
        role: 'tool_use',
        toolUseId: 'c20',
        content: JSON.stringify({
          toolName: 'file_change',
          input: {
            changes: [
              { path: 'early-drop.txt', kind: { type: 'delete' }, diff: '-x' },
              { path: 'draft.md', kind: { type: 'update', move_path: '/repo/final.md' }, diff: '' },
            ],
          },
        }),
      },
      { id: 'tr20', role: 'tool_result', toolUseId: 'c20', content: JSON.stringify({ ok: true }) },
      {
        id: 'tu21',
        role: 'tool_use',
        toolUseId: 'c21',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: 'recent.md', content: '# Hi' },
        }),
      },
      { id: 'tr21', role: 'tool_result', toolUseId: 'c21', content: JSON.stringify({ ok: true }) },
      { id: 'a20', role: 'assistant', content: 'Done.' },
    ];
    const merged = collectThreadGeneratedFiles(recentMessages, '/repo', retained);
    expect(merged.map((entry) => entry.path)).toEqual([
      '/repo/early-keep.pdf',
      '/repo/final.md',
      'recent.md',
    ]);
  });

  it('normalizes Windows MSYS drive aliases against Windows working directories', () => {
    const generated: GeneratedFileEntry[] = [
      { path: '/e/AIWork/docs/notes.md', name: 'notes.md', ext: 'md', category: 'document' },
    ];
    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-win',
        cwd: 'E:\\AIWork',
        files: [{ id: 'f1', path: 'docs/notes.md', status: 'deleted', additions: 0, deletions: 4 }],
      }),
    ];
    const { files } = aggregateThreadFiles(summaries, {}, generated, 'E:\\AIWork');
    expect(files.map((item) => [item.openPath, item.displayPath, item.status, item.source])).toEqual([
      ['E:/AIWork/docs/notes.md', 'docs/notes.md', 'deleted', 'git'],
    ]);
  });

  it('deduplicates home-relative generated paths against matching workingDir git files', () => {
    const generated: GeneratedFileEntry[] = [
      { path: '~/repo/report.md', name: 'report.md', ext: 'md', category: 'document' },
      { path: '~/Downloads/summary.pdf', name: 'summary.pdf', ext: 'pdf', category: 'document' },
    ];
    const summaries: TurnChangeSetSummary[] = [
      makeSummary({
        id: 'cs-home',
        cwd: '/Users/alice/repo',
        files: [{ id: 'f1', path: 'report.md', status: 'deleted', additions: 0, deletions: 12 }],
      }),
    ];
    const { files } = aggregateThreadFiles(summaries, {}, generated, '/Users/alice/repo');
    expect(files.map((item) => [item.openPath, item.displayPath, item.status, item.source])).toEqual([
      ['~/Downloads/summary.pdf', '~/Downloads/summary.pdf', 'added', 'generated'],
      ['/Users/alice/repo/report.md', 'report.md', 'deleted', 'git'],
    ]);
  });

  it('retains generated files when a trim splits a tool_use from its tool_result', () => {
    const fullMessages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Create split file' },
      {
        id: 'tu1',
        role: 'tool_use',
        toolUseId: 'c1',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: '/repo/split.md', content: '# Split' },
        }),
      },
      { id: 'tr1', role: 'tool_result', toolUseId: 'c1', content: JSON.stringify({ ok: true }) },
      { id: 'a1', role: 'assistant', content: 'Done.' },
    ];
    const prefixFiles = collectTrimmedPrefixGeneratedFiles(fullMessages, 2, '/repo');
    const merged = collectThreadGeneratedFiles(fullMessages.slice(2), '/repo', prefixFiles);
    expect(merged.map((entry) => entry.path)).toEqual(['/repo/split.md']);
  });

  it('preserves same-turn source filtering when a trim splits intermediate creation from final render', () => {
    const fullMessages: RawMessage[] = [
      { id: 'u1', clientId: 'u1', role: 'user', content: 'Render report PDF' },
      {
        id: 'tu1',
        role: 'tool_use',
        toolUseId: 'c1',
        content: JSON.stringify({
          toolName: 'Write',
          input: { file_path: 'tmp/design.html', content: '<html/>' },
        }),
      },
      { id: 'tr1', role: 'tool_result', toolUseId: 'c1', content: JSON.stringify({ ok: true }) },
      {
        id: 'tu2',
        role: 'tool_use',
        toolUseId: 'c2',
        content: JSON.stringify({
          toolName: 'mcp__cindy_docs__render_pdf',
          input: { htmlPath: 'tmp/design.html', outPath: 'documents/report.pdf' },
        }),
      },
      { id: 'tr2', role: 'tool_result', toolUseId: 'c2', content: JSON.stringify({ ok: true }) },
      { id: 'a1', role: 'assistant', content: 'Rendered.' },
    ];
    const prefixFiles = collectTrimmedPrefixGeneratedFiles(fullMessages, 2, '/repo');
    const merged = collectThreadGeneratedFiles(fullMessages.slice(2), '/repo', prefixFiles);
    expect(merged.map((entry) => entry.path)).toEqual(['documents/report.pdf']);
  });
});
