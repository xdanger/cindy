import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { enrichWorkLineStep } from '../components/ActivityGroup';
import { GitReviewError, unwrapGitReviewRemoteResponse } from '../net/gitReview';
import { sameToolStepInput } from '../toolStepInput';
import { buildTranscriptItems, describeToolCall } from '../transcriptModel';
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

  it('keeps a plain query matching an accented file name above a folder', () => {
    const accented = 'café.md'.normalize('NFD');
    expect(rankFiles(['cafe/x', accented], 'cafe')).toEqual([accented, 'cafe/x']);
    const composed = accented.normalize('NFC');
    expect(rankFiles([composed, accented], accented)).toEqual([accented, composed]);
    expect(rankFiles([accented, composed], composed)).toEqual([composed, accented]);
    const partial = '각.md'.normalize('NFD');
    expect(rankFiles([partial], partial.slice(0, 2))).toEqual([partial]);
  });

  it.each(['보고서.pdf', 'ガイド.md', 'Résumé.md'])('finds %s however the name is stored or typed', (name) => {
    const [composed, stored] = [name.normalize('NFC'), name.normalize('NFD')];
    expect(stored).not.toBe(composed);
    for (const file of [composed, stored]) {
      for (const query of [composed.slice(0, 2), name.slice(0, 2).normalize('NFD'), composed.toUpperCase()]) {
        expect(rankFiles([`docs/${file}`, 'docs/other.txt'], query)).toEqual([`docs/${file}`]);
      }
    }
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
  const edits = (input: unknown, toolName = 'Edit') => {
    const step = describeToolCall({ id: 'edit-1', toolName, input });
    const view = resolveToolStepView(step);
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

  it('reads several edits, a new file and apply_patch across all patch keys', () => {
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
    for (const payload of [
      { input: patch },
      { patch },
      { patchText: patch },
      { command: patch },
      { cmd: patch },
      { CommandLine: patch },
      patch,
    ]) {
      const step = describeToolCall({ id: 'patch-1', toolName: 'apply_patch', input: payload });
      expect(step.category).toBe('edit');
      expect(step.target).toBe('a.ts (+1)');
      expect(step.changedFiles).toEqual(['b.ts']);
      const view = resolveToolStepView(step);
      expect(view?.kind).toBe('edits');
      if (view?.kind === 'edits') {
        expect(view.files.map((file) => [file.path, file.movedTo, file.status])).toEqual([
          ['a.ts', 'b.ts', 'renamed'],
          ['gone.ts', null, 'deleted'],
        ]);
      }
    }

    const singleRenamePatch = [
      '*** Begin Patch',
      '*** Update File: old.ts',
      '*** Move to: new.ts',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n');
    const renameStep = describeToolCall({
      id: 'patch-rename',
      toolName: 'apply_patch',
      input: { path: 'old.ts', command: singleRenamePatch, cwd: '/repo/app' },
    });
    expect(renameStep.filePath).toBe('/repo/app/new.ts');

    const acpPatchStep = describeToolCall({
      id: 'acp-patch-1',
      toolName: 'Patch files',
      acpKind: 'edit',
      input: { command: singleRenamePatch },
    });
    expect(acpPatchStep.category).toBe('edit');
    expect(acpPatchStep.filePath).toBe('new.ts');
    expect(resolveToolStepView(acpPatchStep)?.kind).toBe('edits');
  });

  it('retains structured edit view when persisted ACP arguments are promoted without adopting stale live input', () => {
    const items = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Update file' },
        {
          id: 'tu1',
          toolUseId: 'acp-edit-1',
          role: 'tool_use',
          content: {
            toolName: 'CustomPatch',
            input: { file_path: 'a.ts', old_string: 'before', new_string: 'after' },
          },
        },
      ],
      {
        text: '',
        thinking: '',
        tools: [
          {
            name: 'CustomPatch',
            toolUseId: 'acp-edit-1',
            acpKind: 'edit',
            input: { file_path: 'a.ts', old_string: 'stale', new_string: 'stale-new' },
          },
        ],
        timeline: [
          {
            kind: 'tool_use',
            key: 'live-1',
            tool: {
              name: 'CustomPatch',
              toolUseId: 'acp-edit-1',
              acpKind: 'edit',
              input: { file_path: 'a.ts', old_string: 'stale', new_string: 'stale-new' },
            },
          },
        ],
      },
    );
    const activity = items.find((item) => item.kind === 'activity');
    expect(activity?.kind).toBe('activity');
    if (activity?.kind === 'activity') {
      const step = activity.steps[0]!;
      expect(step.category).toBe('edit');
      const view = resolveToolStepView(step);
      expect(view?.kind).toBe('edits');
      if (view?.kind === 'edits') {
        expect(view.files[0]?.hunks[0]?.lines.map((line) => `${line.type}:${line.content}`)).toEqual([
          'delete:before',
          'add:after',
        ]);
      }
    }
  });

  it('clears stale changedFiles when a live update replaces a multi-file patch with a single-file patch', () => {
    const multiPatch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '@@',
      '-a1',
      '+a2',
      '*** Update File: b.ts',
      '@@',
      '-b1',
      '+b2',
      '*** End Patch',
    ].join('\n');
    const singlePatch = [
      '*** Begin Patch',
      '*** Update File: c.ts',
      '@@',
      '-c1',
      '+c2',
      '*** End Patch',
    ].join('\n');
    const items = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Patch' },
        {
          id: 'tu1',
          toolUseId: 'patch-live-1',
          role: 'tool_use',
          content: { toolName: 'apply_patch', input: { patch: multiPatch } },
        },
      ],
      {
        text: '',
        thinking: '',
        tools: [{ name: 'apply_patch', toolUseId: 'patch-live-1', input: { patch: singlePatch } }],
        timeline: [
          {
            kind: 'tool_use',
            key: 'live-patch',
            updatedLive: true,
            tool: { name: 'apply_patch', toolUseId: 'patch-live-1', input: { patch: singlePatch } },
          },
        ],
      },
    );
    const activity = items.find((item) => item.kind === 'activity');
    expect(activity?.kind === 'activity').toBe(true);
    if (activity?.kind === 'activity') {
      const step = activity.steps[0]!;
      expect(step.filePath).toBe('c.ts');
      expect(step.changedFiles).toBeUndefined();
      const view = resolveToolStepView(step);
      expect(view?.kind).toBe('edits');
      if (view?.kind === 'edits') {
        expect(view.files.map((file) => file.path)).toEqual(['c.ts']);
      }
    }
  });

  it('clears stale toolInput and changedFiles when hydrating replacement input without structured edits', () => {
    const initial = describeToolCall({
      id: 'edit-hydrate-1',
      toolName: 'Edit',
      input: { file_path: 'a.ts', old_string: 'old', new_string: 'new' },
    });
    expect(resolveToolStepView(initial)?.kind).toBe('edits');
    const pathOnly = describeToolCall({
      id: 'edit-hydrate-1',
      toolName: 'Edit',
      input: { file_path: 'a.ts' },
    });
    const hydrated = enrichWorkLineStep(
      { ...initial, changedFiles: ['a.ts', 'b.ts'] },
      pathOnly,
    );
    expect(hydrated.inputText).toBe(pathOnly.inputText);
    expect(hydrated.toolInput).toBeUndefined();
    expect(hydrated.changedFiles).toBeUndefined();
    expect(resolveToolStepView(hydrated)).toBeNull();
  });

  it('stops showing a command as running once its details say how it failed', () => {
    const line = describeToolCall({ id: 'bg', toolName: 'Bash', input: { command: 'make' } });
    const step = enrichWorkLineStep(
      { ...line, running: true, outputText: 'Command running in background with ID: b1' },
      { ...line, isError: true, backgroundFailure: { exitCode: '1' } },
    );
    expect(step).toMatchObject({
      isError: true,
      backgroundFailure: { exitCode: '1' },
      outputText: 'Command running in background with ID: b1',
    });
    expect(step.running).toBeUndefined();
  });

  it('reconciles category when a live ACP edit replaces a command-guessed persisted call even after updatedLive clears', () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.ts',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n');
    for (const updatedLive of [true, false]) {
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          {
            id: 'tu1',
            toolUseId: 'acp-reclassify-1',
            role: 'tool_use',
            content: { toolName: 'Patch files', input: { command: patch } },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'Patch files', toolUseId: 'acp-reclassify-1', acpKind: 'edit', input: { command: patch } }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-reclassify',
              updatedLive,
              tool: { name: 'Patch files', toolUseId: 'acp-reclassify-1', acpKind: 'edit', input: { command: patch } },
            },
          ],
        },
      );
      const activity = items.find((item) => item.kind === 'activity');
      expect(activity?.kind === 'activity').toBe(true);
      if (activity?.kind === 'activity') {
        const step = activity.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        const view = resolveToolStepView(step);
        expect(view?.kind).toBe('edits');
        if (view?.kind === 'edits') {
          expect(view.files.map((file) => file.path)).toEqual(['a.ts']);
        }
      }
    }
  });

  it('keeps command exit-code failure detection on command-backed apply_patch edits', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Patch' },
      {
        id: 'tu1',
        toolUseId: 'patch-fail-1',
        role: 'tool_use',
        content: {
          toolName: 'apply_patch',
          input: {
            command: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\nPATCH",
          },
        },
      },
      {
        id: 'tr1',
        toolUseId: 'patch-fail-1',
        role: 'tool_result',
        content: 'Invalid context\nCommand exited with code 1',
      },
    ]);
    const activity = items.find((item) => item.kind === 'activity');
    expect(activity?.kind === 'activity').toBe(true);
    if (activity?.kind === 'activity') {
      expect(activity.steps[0]?.category).toBe('edit');
      expect(activity.steps[0]?.isError).toBe(true);
    }

    const rawPatchFail = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Patch' },
      {
        id: 'tu1',
        toolUseId: 'raw-patch-fail-1',
        role: 'tool_use',
        content: {
          toolName: 'apply_patch',
          input: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\nPATCH",
        },
      },
      {
        id: 'tr1',
        toolUseId: 'raw-patch-fail-1',
        role: 'tool_result',
        content: 'Invalid context\nCommand exited with code 1',
      },
    ]);
    const rawPatchAct = rawPatchFail.find((item) => item.kind === 'activity');
    expect(rawPatchAct?.kind === 'activity').toBe(true);
    if (rawPatchAct?.kind === 'activity') {
      expect(rawPatchAct.steps[0]?.category).toBe('edit');
      expect(rawPatchAct.steps[0]?.isError).toBe(true);
    }

    const searchItems = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Search' },
      {
        id: 'tu1',
        toolUseId: 'search-fail-1',
        role: 'tool_use',
        content: { toolName: 'rg abc', acpKind: 'search', input: {} },
      },
      {
        id: 'tr1',
        toolUseId: 'search-fail-1',
        role: 'tool_result',
        content: 'Command exited with code 2',
      },
      {
        id: 'tu2',
        toolUseId: 'read-ok-1',
        role: 'tool_use',
        content: { toolName: 'Read', input: { command: 'view', file_path: 'log.txt' } },
      },
      {
        id: 'tr2',
        toolUseId: 'read-ok-1',
        role: 'tool_result',
        content: 'Command exited with code 2',
      },
    ]);
    const searchActivity = searchItems.find((item) => item.kind === 'activity');
    expect(searchActivity?.kind === 'activity').toBe(true);
    if (searchActivity?.kind === 'activity') {
      expect(searchActivity.steps[0]?.category).toBe('command');
      expect(searchActivity.steps[0]?.isError).toBe(true);
      expect(searchActivity.steps[1]?.category).toBe('read');
      expect(searchActivity.steps[1]?.isError).toBe(false);
    }
  });

  describe('persisted and live ACP tool reconciliation', () => {
    const livePatchInput = {
      command: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n*** End Patch\nPATCH",
    };

    it('preserves explicit persisted ACP edit kind over stale live execute metadata', () => {
      const input = { file_path: 'test.ts', old_string: 'a', new_string: 'b' };
      const staleTool = { name: 'Update file', toolUseId: 't-acp', acpKind: 'execute', input: {} };
      const preserved = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Update' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-acp',
            content: { toolName: staleTool.name, acpKind: 'edit', input },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [staleTool],
          timeline: [{ kind: 'tool_use', key: 'live-stale', tool: staleTool, updatedLive: false }],
        },
      );
      const preservedAct = preserved.find((item) => item.kind === 'activity');
      expect(preservedAct?.kind === 'activity').toBe(true);
      if (preservedAct?.kind === 'activity') {
        const step = preservedAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('test.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('adopts live apply_patch input and preserves tool_result error state', () => {
      const adoptedFail = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          { id: 'tu1', role: 'tool_use', toolUseId: 't-adopt', content: { toolName: 'apply_patch', input: {} } },
          { id: 'tr1', role: 'tool_result', toolUseId: 't-adopt', content: 'Invalid context\nCommand exited with code 2' },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'apply_patch', toolUseId: 't-adopt', input: livePatchInput }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-adopt',
              updatedLive: true,
              tool: { name: 'apply_patch', toolUseId: 't-adopt', input: livePatchInput },
            },
          ],
        },
      );
      const adoptedAct = adoptedFail.find((item) => item.kind === 'activity');
      expect(adoptedAct?.kind === 'activity').toBe(true);
      if (adoptedAct?.kind === 'activity') {
        expect(adoptedAct.steps[0]?.category).toBe('edit');
        expect(adoptedAct.steps[0]?.isError).toBe(true);
      }
    });

    it('keeps persisted ACP edit kind when adopting live apply_patch input with stale execute kind', () => {
      const emptyEditWithStaleExec = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-empty-edit',
            content: { toolName: 'Patch files', acpKind: 'edit', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'Patch files', toolUseId: 't-empty-edit', acpKind: 'execute', input: livePatchInput }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-empty-edit',
              updatedLive: false,
              tool: { name: 'Patch files', toolUseId: 't-empty-edit', acpKind: 'execute', input: livePatchInput },
            },
          ],
        },
      );
      const emptyEditAct = emptyEditWithStaleExec.find((item) => item.kind === 'activity');
      expect(emptyEditAct?.kind === 'activity').toBe(true);
      if (emptyEditAct?.kind === 'activity') {
        const step = emptyEditAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('adopts live MCP plugin tool identity over placeholder persisted tool name', () => {
      const pluginAdopted = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Plugin' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-plugin',
            content: { toolName: 'tool', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [
            {
              name: 'mcp:cindy:ghost_call',
              toolUseId: 't-plugin',
              acpKind: 'execute',
              input: { ghost_id: 'cindy-art', tool: 'generate', args: { prompt: 'cat' } },
            },
          ],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-plugin',
              updatedLive: true,
              tool: {
                name: 'mcp:cindy:ghost_call',
                toolUseId: 't-plugin',
                acpKind: 'execute',
                input: { ghost_id: 'cindy-art', tool: 'generate', args: { prompt: 'cat' } },
              },
            },
          ],
        },
      );
      const pluginAct = pluginAdopted.find((item) => item.kind === 'activity');
      expect(pluginAct?.kind === 'activity').toBe(true);
      if (pluginAct?.kind === 'activity') {
        const step = pluginAct.steps[0]!;
        expect(step.category).toBe('other');
        expect(step.target).toContain('generate');
      }
    });

    it('adopts an updated long command title on a live execute tool', () => {
      const updatedTitleCmd = `git status --short && echo "${'z'.repeat(85)}"`;
      const updatedCommandTitle = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Run' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-title-cmd',
            content: { toolName: 'execute', acpKind: 'execute', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: updatedTitleCmd, toolUseId: 't-title-cmd', acpKind: 'execute', input: {} }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-title-cmd',
              updatedLive: true,
              tool: { name: updatedTitleCmd, toolUseId: 't-title-cmd', acpKind: 'execute', input: {} },
            },
          ],
        },
      );
      const updatedTitleAct = updatedCommandTitle.find((item) => item.kind === 'activity');
      expect(updatedTitleAct?.kind === 'activity').toBe(true);
      if (updatedTitleAct?.kind === 'activity') {
        const step = updatedTitleAct.steps[0]!;
        expect(step.category).toBe('command');
        expect(resolveToolStepView(step)).toEqual({ kind: 'command', command: updatedTitleCmd, cwd: null });
      }
    });

    it('keeps persisted Edit tool name when live update carries a placeholder tool name', () => {
      const unnamedLiveEdit = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Edit' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-unnamed-edit',
            content: {
              toolName: 'Edit',
              input: { file_path: 'old.ts', old_string: 'a', new_string: 'b' },
            },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [
            {
              name: 'tool',
              toolUseId: 't-unnamed-edit',
              input: { file_path: 'new.ts', old_string: 'c', new_string: 'd' },
            },
          ],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-unnamed-edit',
              updatedLive: true,
              tool: {
                name: 'tool',
                toolUseId: 't-unnamed-edit',
                input: { file_path: 'new.ts', old_string: 'c', new_string: 'd' },
              },
            },
          ],
        },
      );
      const unnamedEditAct = unnamedLiveEdit.find((item) => item.kind === 'activity');
      expect(unnamedEditAct?.kind === 'activity').toBe(true);
      if (unnamedEditAct?.kind === 'activity') {
        const step = unnamedEditAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('new.ts');
        const view = resolveToolStepView(step);
        expect(view?.kind).toBe('edits');
        if (view?.kind === 'edits') {
          expect(view.files[0]?.path).toBe('new.ts');
        }
      }
    });

    it('adopts structured live apply_patch input when live update uses a placeholder tool name', () => {
      const unnamedLivePatch = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-unnamed-patch',
            content: { toolName: 'apply_patch', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'tool', toolUseId: 't-unnamed-patch', input: livePatchInput }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-unnamed-patch',
              updatedLive: true,
              tool: { name: 'tool', toolUseId: 't-unnamed-patch', input: livePatchInput },
            },
          ],
        },
      );
      const unnamedPatchAct = unnamedLivePatch.find((item) => item.kind === 'activity');
      expect(unnamedPatchAct?.kind === 'activity').toBe(true);
      if (unnamedPatchAct?.kind === 'activity') {
        const step = unnamedPatchAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('adopts raw string live apply_patch input when live update uses a placeholder tool name', () => {
      const unnamedRawPatch = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-unnamed-raw-patch',
            content: { toolName: 'apply_patch', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'tool', toolUseId: 't-unnamed-raw-patch', input: livePatchInput.command }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-unnamed-raw-patch',
              updatedLive: true,
              tool: { name: 'tool', toolUseId: 't-unnamed-raw-patch', input: livePatchInput.command },
            },
          ],
        },
      );
      const unnamedRawPatchAct = unnamedRawPatch.find((item) => item.kind === 'activity');
      expect(unnamedRawPatchAct?.kind === 'activity').toBe(true);
      if (unnamedRawPatchAct?.kind === 'activity') {
        const step = unnamedRawPatchAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('preserves saved apply_patch input over stale live execute metadata with empty input', () => {
      const savedPatchWithStaleExec = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-saved-patch',
            content: { toolName: 'apply_patch', input: livePatchInput },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'apply_patch', toolUseId: 't-saved-patch', acpKind: 'execute', input: {} }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-saved-patch',
              updatedLive: false,
              tool: { name: 'apply_patch', toolUseId: 't-saved-patch', acpKind: 'execute', input: {} },
            },
          ],
        },
      );
      const savedPatchAct = savedPatchWithStaleExec.find((item) => item.kind === 'activity');
      expect(savedPatchAct?.kind === 'activity').toBe(true);
      if (savedPatchAct?.kind === 'activity') {
        const step = savedPatchAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('adopts live apply_patch input tagged as execute when persisted apply_patch has empty input', () => {
      const emptyPatchWithExecLive = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Patch' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-empty-patch',
            content: { toolName: 'apply_patch', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'apply_patch', toolUseId: 't-empty-patch', acpKind: 'execute', input: livePatchInput }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-empty-patch',
              updatedLive: false,
              tool: { name: 'apply_patch', toolUseId: 't-empty-patch', acpKind: 'execute', input: livePatchInput },
            },
          ],
        },
      );
      const emptyPatchAct = emptyPatchWithExecLive.find((item) => item.kind === 'activity');
      expect(emptyPatchAct?.kind === 'activity').toBe(true);
      if (emptyPatchAct?.kind === 'activity') {
        const step = emptyPatchAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('preserves persisted ACP other kind and verb over stale live execute metadata', () => {
      const savedOtherWithStaleExec = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Draw' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-gen-img',
            content: { toolName: 'generate_image', acpKind: 'other', input: { prompt: 'poster' } },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'execute', toolUseId: 't-gen-img', acpKind: 'execute', input: {} }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-gen-img',
              updatedLive: false,
              tool: { name: 'execute', toolUseId: 't-gen-img', acpKind: 'execute', input: {} },
            },
          ],
        },
      );
      const savedOtherAct = savedOtherWithStaleExec.find((item) => item.kind === 'activity');
      expect(savedOtherAct?.kind === 'activity').toBe(true);
      if (savedOtherAct?.kind === 'activity') {
        const step = savedOtherAct.steps[0]!;
        expect(step.category).toBe('other');
        expect(step.verb).toBe('generate_image');
      }
    });

    it('adopts live ACP edit input for a same-category persisted Edit with empty input', () => {
      const sameCategoryAcpEdit = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Edit' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-same-cat-acp',
            content: { toolName: 'Edit', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [
            {
              name: 'Update a.ts',
              toolUseId: 't-same-cat-acp',
              acpKind: 'edit',
              input: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
            },
          ],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-same-cat-acp',
              updatedLive: true,
              tool: {
                name: 'Update a.ts',
                toolUseId: 't-same-cat-acp',
                acpKind: 'edit',
                input: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
              },
            },
          ],
        },
      );
      const sameCatAct = sameCategoryAcpEdit.find((item) => item.kind === 'activity');
      expect(sameCatAct?.kind === 'activity').toBe(true);
      if (sameCatAct?.kind === 'activity') {
        const step = sameCatAct.steps[0]!;
        expect(step.category).toBe('edit');
        expect(step.filePath).toBe('a.ts');
        expect(resolveToolStepView(step)?.kind).toBe('edits');
      }
    });

    it('promotes a placeholder persisted tool to a command when live execute metadata names it', () => {
      const promotedPlaceholder = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Status' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-placeholder-cmd',
            content: { toolName: 'tool', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'git status', toolUseId: 't-placeholder-cmd', acpKind: 'execute', input: {} }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-placeholder-cmd',
              updatedLive: false,
              tool: { name: 'git status', toolUseId: 't-placeholder-cmd', acpKind: 'execute', input: {} },
            },
          ],
        },
      );
      const promotedAct = promotedPlaceholder.find((item) => item.kind === 'activity');
      expect(promotedAct?.kind === 'activity').toBe(true);
      if (promotedAct?.kind === 'activity') {
        const step = promotedAct.steps[0]!;
        expect(step.category).toBe('command');
        expect(step.target).toBe('git status');
      }
    });

    it('updates a short command title when live execute tool refines from execute', () => {
      const updatedShortTitle = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Status' },
          {
            id: 'tu1',
            role: 'tool_use',
            toolUseId: 't-short-exec',
            content: { toolName: 'execute', input: {} },
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [{ name: 'git status', toolUseId: 't-short-exec', acpKind: 'execute', input: {} }],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-short-exec',
              updatedLive: true,
              tool: { name: 'git status', toolUseId: 't-short-exec', acpKind: 'execute', input: {} },
            },
          ],
        },
      );
      const shortTitleAct = updatedShortTitle.find((item) => item.kind === 'activity');
      expect(shortTitleAct?.kind === 'activity').toBe(true);
      if (shortTitleAct?.kind === 'activity') {
        const step = shortTitleAct.steps[0]!;
        expect(step.category).toBe('command');
        expect(step.target).toBe('git status');
      }
    });
  });

  it('leaves unreadable or non-matching input to the plain view', () => {
    const noDiffEdit = describeToolCall({ id: 'e1', toolName: 'Edit', input: { file_path: 'a.ts' } });
    expect(resolveToolStepView(noDiffEdit)).toBeNull();
    expect(resolveToolStepView({ category: 'edit' })).toBeNull();
    const readStep = describeToolCall({ id: 'r1', toolName: 'Read', input: { file_path: 'a.ts' } });
    expect(resolveToolStepView(readStep)).toBeNull();
  });

  it('shows commands with cwd across short, multiline, long, and brace-prefixed shell inputs', () => {
    const shortStep = describeToolCall({
      id: 'c1',
      toolName: 'Bash',
      input: { command: ' ls -la ', cwd: '/w' },
    });
    expect(resolveToolStepView(shortStep)).toEqual({ kind: 'command', command: 'ls -la', cwd: '/w' });

    const multilineCmd = 'echo first\necho second';
    const multilineStep = describeToolCall({
      id: 'c2',
      toolName: 'Bash',
      input: { command: multilineCmd, cwd: '/repo/sub' },
    });
    expect(multilineStep.inputText).toBe(multilineCmd);
    expect(resolveToolStepView(multilineStep)).toEqual({
      kind: 'command',
      command: multilineCmd,
      cwd: '/repo/sub',
    });

    const longBraceCmd = `{ echo "${'a'.repeat(95)}"; echo done; }`;
    const longBraceStep = describeToolCall({
      id: 'c3',
      toolName: 'Bash',
      input: { command: longBraceCmd, workdir: '/work' },
    });
    expect(longBraceStep.inputText).toBe(longBraceCmd);
    expect(resolveToolStepView(longBraceStep)).toEqual({
      kind: 'command',
      command: longBraceCmd,
      cwd: '/work',
    });

    const jsonLookingCmd = '{"command":"spoofed","cwd":"/wrong"}\necho ok';
    const jsonLookingStep = describeToolCall({
      id: 'c4',
      toolName: 'Bash',
      input: { command: jsonLookingCmd, cwd: '/real' },
    });
    expect(resolveToolStepView(jsonLookingStep)).toEqual({
      kind: 'command',
      command: jsonLookingCmd,
      cwd: '/real',
    });

    const acpTitleCmd = `git worktree list --porcelain && echo "${'x'.repeat(80)}"`;
    const acpTitleStep = describeToolCall({
      id: 'c5',
      toolName: acpTitleCmd,
      acpKind: 'execute',
      input: {},
    });
    expect(acpTitleStep.inputText).toBe(acpTitleCmd);
    expect(resolveToolStepView(acpTitleStep)).toEqual({
      kind: 'command',
      command: acpTitleCmd,
      cwd: null,
    });

    const updatedCwdStep = describeToolCall({
      id: 'c2',
      toolName: 'Bash',
      input: { command: multilineCmd, cwd: '/repo/other' },
    });
    expect(sameToolStepInput(multilineStep.toolInput, updatedCwdStep.toolInput)).toBe(false);
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red');
  });

  it('resolves relative apply_patch paths against root cwd "/"', () => {
    const singleRootStep = describeToolCall({
      id: 'p-root-1',
      toolName: 'apply_patch',
      input: {
        cwd: '/',
        patch: ['*** Begin Patch', '*** Update File: etc/example.conf', '@@', '-a', '+b', '*** End Patch'].join('\n'),
      },
    });
    expect(singleRootStep.filePath).toBe('/etc/example.conf');

    const dotRelRootStep = describeToolCall({
      id: 'p-root-2',
      toolName: 'apply_patch',
      input: {
        cwd: '/',
        patch: [
          '*** Begin Patch',
          '*** Update File: ./etc/a.conf',
          '@@',
          '-a',
          '+b',
          '*** Update File: etc/b.conf',
          '@@',
          '-c',
          '+d',
          '*** End Patch',
        ].join('\n'),
      },
    });
    expect(dotRelRootStep.changedFiles).toEqual(['/etc/a.conf', '/etc/b.conf']);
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
