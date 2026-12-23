import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { GitReviewError, unwrapGitReviewRemoteResponse } from '../net/gitReview';
import {
  classifyChangesError,
  parseBranchChanges,
  parseCommitList,
  parseUncommittedChanges,
} from './changes';
import { joinWorkdir, parseContentSearch, parseDirectory, parseFileIndex, rankFiles } from './files';
import { resolveToolStepView, stripAnsi } from './toolStepView';
import { classifyTurnChangeFailure } from './turnChangeAction';

const diff = (path: string, extra = {}) => ({
  id: path,
  path,
  oldPath: null,
  status: 'modified',
  kind: 'text',
  additions: 1,
  deletions: 0,
  hunks: [],
  ...extra,
});

describe('git review replies', () => {
  it('keeps the message and code the device sent', async () => {
    await expect(
      unwrapGitReviewRemoteResponse({ ok: false, message: 'bad revision', code: 'GIT_FAILED' }),
    ).rejects.toMatchObject({ message: 'bad revision', code: 'GIT_FAILED' });
    await expect(unwrapGitReviewRemoteResponse({ ok: false, code: 'OVERSIZE' })).rejects.toMatchObject({
      message: 'OVERSIZE',
      code: 'OVERSIZE',
    });
  });

  it('reads a compressed result', async () => {
    const resultGz = gzipSync(JSON.stringify({ totalFiles: 3 })).toString('base64');
    await expect(unwrapGitReviewRemoteResponse({ ok: true, resultGz })).resolves.toEqual({ totalFiles: 3 });
  });

  it('separates an oversize reply, an old device and a plain failure', () => {
    expect(classifyChangesError(new GitReviewError('OVERSIZE', 'OVERSIZE'))).toBe('oversize');
    expect(classifyChangesError(new GitReviewError('unknown op: commits', null))).toBe('unsupported');
    expect(classifyChangesError(new GitReviewError('bad revision', null))).toBe('failed');
  });
});

describe('uncommitted changes', () => {
  it('merges full diffs over capped summaries and marks conflicts', () => {
    const result = parseUncommittedChanges({
      scope: {
        repoRoot: '/repo',
        branch: 'topic',
        aheadBehind: { ahead: 2, behind: 1, upstream: 'origin/main' },
      },
      status: { files: [{ path: 'b.ts', isUnmerged: true }] },
      diffs: {
        unstaged: [diff('b.ts')],
        staged: [diff('c.ts', { status: 'renamed', oldPath: 'old.ts' })],
        capped: {
          unstaged: {
            files: [
              { path: 'a.ts', status: 'modified', additions: 900, deletions: 2 },
              { path: 'b.ts', status: 'modified', additions: 1, deletions: 0 },
            ],
          },
        },
      },
    });
    expect(result.root).toBe('/repo');
    expect(result.branch).toMatchObject({ name: 'topic', ahead: 2, behind: 1 });
    expect(result.files.map((file) => [file.key, file.diff !== null, file.conflicted])).toEqual([
      ['unstaged:a.ts', false, false],
      ['unstaged:b.ts', true, true],
      ['staged:c.ts', true, false],
    ]);
    expect(result.files[2]?.oldPath).toBe('old.ts');
  });

  it('says when the folder is not a repository or has no base', () => {
    expect(parseUncommittedChanges({ scope: { disabledReason: 'non-git' } }).unavailable).toBe('non-git');
    expect(
      parseBranchChanges({ scope: { branch: 'x' }, diffs: [], warning: { code: 'base-missing' } }).unavailable,
    ).toBe('no-base');
  });

  it('reads commit times sent in seconds', () => {
    const list = parseCommitList({
      scope: { branch: 'x' },
      commits: [{ oid: 'abcdef1234', title: 'One', authorTime: 1_790_000_000 }],
    });
    expect(list.commits[0]).toMatchObject({ shortOid: 'abcdef1', authorTime: 1_790_000_000_000 });
  });
});

describe('files', () => {
  it('lists folders first in natural order', () => {
    const entry = (name: string, type: string) => ({ name, relPath: name, type });
    expect(
      parseDirectory([entry('b10.ts', 'file'), entry('b2.ts', 'file'), entry('src', 'directory')]).map(
        (row) => row.name,
      ),
    ).toEqual(['src', 'b2.ts', 'b10.ts']);
    expect(() => parseDirectory(null)).toThrow();
    expect(() => parseFileIndex({ files: [], error: 'rg missing' })).toThrow('rg missing');
  });

  it('ranks file name matches above folder matches', () => {
    const files = ['side/index.ts', 'src/ThreadSide.tsx', 'src/side.css', 'src/other.ts'];
    expect(rankFiles(files, 'side')).toEqual(['src/side.css', 'src/ThreadSide.tsx', 'side/index.ts']);
    expect(rankFiles(files, 'side css')).toEqual(['src/side.css']);
  });

  it('groups content matches per file and joins paths for each platform', () => {
    const result = parseContentSearch({
      matches: Array.from({ length: 9 }, (_, index) => ({
        relPath: 'a.ts',
        lineNumber: index + 1,
        lineText: 'x\n',
      })),
      totalMatches: 9,
      truncated: true,
    });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.matches).toHaveLength(6);
    expect(result).toMatchObject({ totalMatches: 9, truncated: true });
    expect(joinWorkdir('C:\\work\\', 'a/b.ts')).toBe('C:\\work\\a\\b.ts');
    expect(joinWorkdir('/work/', 'a/b.ts')).toBe('/work/a/b.ts');
  });
});

describe('tool steps', () => {
  const edits = (input: unknown) => {
    const view = resolveToolStepView({ category: 'edit', inputText: JSON.stringify(input) });
    return view?.kind === 'edits' ? view.files : [];
  };

  it('diffs a replacement and keeps the shared lines as context', () => {
    const [file] = edits({ file_path: 'a.ts', old_string: 'a\nb\nc', new_string: 'a\nB\nc' });
    expect(file).toMatchObject({ path: 'a.ts', additions: 1, deletions: 1 });
    expect(file?.hunks[0]?.lines.map((line) => `${line.type}:${line.content}`)).toEqual([
      'context:a',
      'delete:b',
      'add:B',
      'context:c',
    ]);
  });

  it('reads several edits, a new file and a patch', () => {
    expect(
      edits({
        file_path: 'a.ts',
        edits: [
          { old_string: 'x', new_string: 'y' },
          { old_string: 'm', new_string: '' },
        ],
      })[0],
    ).toMatchObject({ additions: 1, deletions: 2 });
    expect(edits({ file_path: 'n.ts', content: 'one\ntwo\n' })[0]).toMatchObject({ additions: 2 });
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '*** Move to: b.ts',
      '@@',
      '-old',
      '+new',
      '*** Delete File: gone.ts',
      '*** End Patch',
    ].join('\n');
    expect(edits({ input: patch }).map((file) => [file.path, file.movedTo, file.status])).toEqual([
      ['a.ts', 'b.ts', 'renamed'],
      ['gone.ts', null, 'deleted'],
    ]);
  });

  it('leaves unreadable input to the plain view', () => {
    expect(resolveToolStepView({ category: 'edit', inputText: '{"file_path":"a.ts"}' })).toBeNull();
    expect(resolveToolStepView({ category: 'edit', inputText: '{broken' })).toBeNull();
    expect(resolveToolStepView({ category: 'read', inputText: '{"command":"ls"}' })).toBeNull();
  });

  it('shows a command and strips colour codes from its output', () => {
    expect(
      resolveToolStepView({ category: 'command', inputText: '{"command":" ls -la ","cwd":"/w"}' }),
    ).toEqual({ kind: 'command', command: 'ls -la', cwd: '/w' });
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red');
  });
});

describe('undo failures', () => {
  it.each([
    ['[SESSION_RUNNING] busy', 'running'],
    ['[STALE_DIFF] moved on', 'conflict'],
    ['[PRECONDITION_FAILED] moved on', 'conflict'],
    ['[UNSUPPORTED_CAPABILITY] ssh', 'unsupported'],
    ['TURN_CHANGE_GIT_UNAVAILABLE', 'git'],
    ['socket closed', 'failed'],
  ])('%s', (message, expected) => {
    expect(classifyTurnChangeFailure(new Error(message))).toBe(expected);
  });
});
