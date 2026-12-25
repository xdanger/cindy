import { beforeAll, describe, expect, it, vi } from 'vitest';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  formatAsyncQuestionReplyDisplay,
  formatAsyncQuestionSupplement,
} from '@cindy/maker-shared/interaction';
import { ActivityGroup } from './components/ActivityGroup';
import { I18nProvider, loadLocaleCatalog } from './i18n';
import { derivePrSignal } from './prStatus';
import {
  applyStreamingText,
  applyStreamingThinking,
  applyStreamingToolUse,
  EMPTY_STREAMING,
  reconcileStreamingOnAssistantMessage,
  reconcileStreamingWithMessages,
} from './streamingReconcile';
import { commandStepImages } from './transcript/media';
import {
  applyTurnCostPatchToMessages,
  buildActivityHeaderLabel,
  buildActivityStepsFromWorkMessages,
  buildActivitySummary,
  buildTranscriptItems,
  buildTurnCostAgentMetaPatch,
  describeToolCall,
  extractToolResultMedia,
  formatActivityDuration,
  formatActivityVerb,
  MAX_LIVE_ACTIVITY_STEPS,
  resolveActivityGroupView,
} from './transcriptModel';
import { extractToolOutputText } from './transcript/contentParsing';
import { upsertPushedMessage } from './pendingThreadCreation';
import { buildTranscriptRows, collectWorkMedia } from './turnFold';

describe('transcriptModel (Amp-style tool activity grouping)', () => {
  beforeAll(async () => {
    await loadLocaleCatalog('zh-CN');
  });

  it('pairs plain-string tool_result rows with tool_use by toolUseId and never leaks them as prose', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Check worktree status' },
      { id: 'th1', role: 'thinking', content: 'Let me inspect git worktrees first.' },
      {
        id: 'tu1',
        toolUseId: 'call_1',
        role: 'tool_use',
        content: {
          toolName: 'git worktree list --porcelain && echo "=== DETAILS ==="',
          acpKind: 'execute',
          input: {},
        },
      },
      {
        id: 'tr1',
        toolUseId: 'call_1',
        role: 'tool_result',
        content: 'Created At: 2026-11-28T21:17:46-05:00\nCommand exited with code 127.\n\nCommand output:\n## main...origin/main',
      },
      {
        id: 'tu2',
        toolUseId: 'call_2',
        role: 'tool_use',
        content: {
          toolName: 'Bash',
          input: { command: 'git worktree list' },
        },
      },
      {
        id: 'tr2',
        toolUseId: 'call_2',
        role: 'tool_result',
        content: '/workspace/cindy 5f8e5af [main]',
      },
      { id: 'a1', role: 'assistant', content: 'Everything is clean.' },
    ]);

    expect(items.map((i) => i.kind)).toEqual(['user', 'activity', 'assistant']);
    const act = items[1]!;
    expect(act.kind).toBe('activity');
    if (act.kind === 'activity') {
      expect(act.running).toBe(false);
      expect(buildActivitySummary(act.steps, act.running)).toBe('Ran 2 commands');
      expect(act.steps).toHaveLength(3); // thinking + 2 commands
      expect(act.steps[1]).toMatchObject({
        category: 'command',
        verb: 'Ran',
        monoTarget: true,
        isError: true,
      });
      expect(act.steps[1]?.outputText).toContain('Command exited with code 127');
      expect(act.steps[2]).toMatchObject({
        category: 'command',
        verb: 'Ran',
        target: 'git worktree list',
        isError: false,
      });
    }
  });

  // Basis: red marks a step only when it really failed. A plain-text result used to count as failed
  //   whenever any of its lines began with `Error:`, so reading a log or running a passing build
  //   that printed one was drawn as a failure. Minimal failing input: the second row below.
  //   The decision is the computer's own (`@cindy/maker-shared/message-presentation`), so a step it
  //   projected as failed is not drawn as fine once its details are read; minimal failing input:
  //   the refused read below, red on its live line and plain after opening. Unit.
  const bash = { toolName: 'Bash', input: { command: 'make' } };
  const read = { toolName: 'Read', input: { file_path: '/repo/run.log' } };
  it.each([
    ['a result that opens with an error', bash, 'Error: ENOENT: no such file', true],
    ['an output that mentions an error further down', bash, 'build ok\nError: 0 problems found\ndone', false],
    ['the failure marker the engine wraps a result in', bash, 'x\n<tool_use_error>denied</tool_use_error>', true],
    ['a read that was refused', read, 'Permission denied: /repo/run.log', true],
    ['a command whose output ends on a failing exit line', bash, 'tests ran\nExit code: 1', true],
    ['a file whose content holds an exit line', read, 'tests ran\nExit code: 1', false],
    ['a command the engine reports as exited with a failure', bash, 'x\nCommand exited with code 2', true],
    ['a log being read that holds an engine exit line', read, 'x\nCommand exited with code 2', false],
    ['a task that came back failed', { toolName: 'Task', input: { prompt: 'check' } }, 'failed', true],
    ['a result whose record says it did not go through', bash, { ok: false, result: 'quota exceeded' }, true],
    ['a result whose record says it went through', bash, { ok: true, result: 'failed' }, false],
    ['an MCP tool whose output holds an exit line', { toolName: 'mcp__srv__run', input: { command: 'x' } }, 'Exit code: 1', false],
    ['a refused read returned as a text block', read, [{ type: 'text', text: 'Permission denied: /repo/run.log' }], true],
  ])('marks a plain-text tool result as failed only on an explicit signal: %s', (_name, call, result, failed) => {
    const items = buildTranscriptItems([
      { id: 'tu1', toolUseId: 'c1', role: 'tool_use', content: call },
      { id: 'tr1', toolUseId: 'c1', role: 'tool_result', content: result },
      { id: 'a1', role: 'assistant', content: 'Done.' },
    ]);
    const act = items[0]!;
    expect(act.kind === 'activity' && act.steps[0]?.isError === true).toBe(failed);
  });

  it.each([
    ['a passing command that prints an error line', bash, 'Error: 0 problems found', false],
    ['a passing command that prints an exit line', bash, 'Command exited with code 2', false],
    ['a passing query about a failed run', read, { status: 'failed', isError: true }, false],
    ['a failed command with quiet output', bash, 'nothing to see', true],
  ])('trusts the status the computer recorded over the output text: %s', (_name, call, result, failed) => {
    const messages = [
      { id: 'tu1', toolUseId: 'c1', role: 'tool_use', content: call },
      {
        id: 'tr1',
        toolUseId: 'c1',
        role: 'tool_result',
        content: result,
        agentMeta: { toolResultIsError: failed },
      },
      { id: 'a1', role: 'assistant', content: 'Done.' },
    ];
    for (const ordered of [messages, [messages[1]!, messages[0]!, messages[2]!]]) {
      const steps = buildTranscriptItems(ordered).flatMap((item) =>
        item.kind === 'activity' ? item.steps : [],
      );
      expect(steps.map((step) => step.isError === true)).toEqual(steps.map(() => failed));
    }
  });

  it('marks a background command by how it ended, not by its start receipt', () => {
    const step = (agentMeta: unknown, input: Record<string, unknown> = { run_in_background: true }) => {
      const [item] = buildTranscriptItems([
        {
          id: 'tu1',
          toolUseId: 'c1',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'pnpm build', ...input } },
          agentMeta,
        },
        {
          id: 'tr1',
          toolUseId: 'c1',
          role: 'tool_result',
          content: 'Command running in background with ID: b1',
          agentMeta: { toolResultIsError: false },
        },
        { id: 'a1', role: 'assistant', content: 'Done.' },
      ]);
      return item!.kind === 'activity' ? item.steps[0]! : null;
    };
    const ended = (agentTaskStatus: string, summary?: string) => ({
      agentTaskStatus,
      backgroundBashResult: { taskId: 'b1', ...(summary ? { summary } : {}) },
    });
    expect(step(ended('failed', 'exit code 1'))).toMatchObject({
      isError: true,
      backgroundFailure: { exitCode: '1' },
    });
    expect(step(ended('failed'))).toMatchObject({ isError: true, backgroundFailure: {} });
    expect(step(ended('failed', 'rm -rf went wrong'))!.backgroundFailure).toEqual({});
    for (const meta of [
      undefined,
      ended('completed', 'exit code 0'),
      ended('stopped', 'exit code 143'),
      { agentTaskStatus: 'failed' },
    ]) {
      expect(step(meta)).toMatchObject({ isError: false });
      expect(step(meta)!.backgroundFailure).toBeUndefined();
    }
    expect(step(ended('failed', 'exit code 1'), {})!.backgroundFailure).toBeUndefined();

    const receiptOnly = buildTranscriptItems([
      {
        id: 'tu1',
        toolUseId: 'c1',
        role: 'tool_use',
        content: { toolName: 'Bash', input: { command: 'make', run_in_background: true } },
        agentMeta: ended('failed', 'exit code 2'),
      },
      { id: 'tr1', role: 'tool_result', content: 'Command running in background with ID: b1' },
      { id: 'a1', role: 'assistant', content: 'Done.' },
    ])[0]!;
    expect(receiptOnly.kind === 'activity' && receiptOnly.steps).toHaveLength(1);

    const [unpaired] = buildTranscriptItems(
      [
        {
          id: 'tu1',
          toolUseId: 'c1',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'make', run_in_background: true } },
          agentMeta: ended('failed', 'exit code 2'),
        },
      ],
      null,
      true,
    );
    expect(unpaired!.kind === 'activity' && unpaired.steps[0]).toMatchObject({ isError: true });
    expect(unpaired!.kind === 'activity' && unpaired.steps[0]!.outputText).toBeUndefined();
    expect(unpaired!.kind === 'activity' && unpaired.steps[0]!.running === true).toBe(false);

    const [withEmptyAndOrphan] = buildTranscriptItems([
      {
        id: 'tu1',
        toolUseId: 'c1',
        role: 'tool_use',
        content: { toolName: 'Bash', input: { command: 'make', run_in_background: true } },
        agentMeta: ended('failed', 'exit code 2'),
      },
      { id: 'tr1', toolUseId: 'c1', role: 'tool_result', content: '' },
      { id: 'tr-orphan', role: 'tool_result', content: 'unrelated orphan output' },
    ]);
    expect(withEmptyAndOrphan!.kind === 'activity' && withEmptyAndOrphan.steps).toHaveLength(2);
    expect(withEmptyAndOrphan!.kind === 'activity' && withEmptyAndOrphan.steps[0]!.outputText).toBe('');
    expect(withEmptyAndOrphan!.kind === 'activity' && withEmptyAndOrphan.steps[1]!.outputText).toBe(
      'unrelated orphan output',
    );

    const failedPrItems = buildTranscriptItems(
      [
        {
          id: 'tu-pr',
          toolUseId: 'c-pr',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'gh pr create --fill && pnpm test', run_in_background: true } },
          agentMeta: ended('failed', 'exit code 2'),
        },
      ],
      null,
      true,
    );
    expect(derivePrSignal(failedPrItems)).toBe('#1');
  });

  it('produces Amp-style multi-category summaries like "Ran 3 commands, ran 1 search, read 2 files"', () => {
    const steps = [
      describeToolCall({ id: '1', toolName: 'Bash', input: { command: 'eza -l drafts | tail -15' } }),
      describeToolCall({ id: '2', toolName: 'Grep', input: { path: 'drafts', pattern: 'foo|bar' } }),
      describeToolCall({ id: '3', toolName: 'Read', input: { file_path: '/workspace/a.md' } }),
      describeToolCall({ id: '4', toolName: 'read_file', input: { Path: '/workspace/b.md' } }),
      describeToolCall({ id: '5', toolName: 'exec', input: { displayCommand: 'rg -l test drafts' } }),
      describeToolCall({ id: '6', toolName: 'run_command', input: { CommandLine: 'python3 -I script.py' } }),
    ];

    expect(buildActivitySummary(steps, false)).toBe('Ran 3 commands, ran 1 search, read 2 files');
    expect(buildActivitySummary(steps, false, 'zh-CN')).toBe('运行了 3 条命令，执行了 1 次搜索，读取了 2 个文件');
    expect(formatActivityVerb(steps[0]!, 'zh-CN')).toBe('运行');
    expect(formatActivityVerb(steps[1]!, 'zh-CN')).toBe('检索');
    expect(formatActivityVerb(steps[2]!, 'zh-CN')).toBe('读取');
    expect(steps[1]).toMatchObject({ verb: 'Grep', target: 'drafts "foo|bar"', monoTarget: false });
    expect(steps[2]).toMatchObject({ verb: 'Read', target: 'a.md', monoTarget: false });
  });

  // Which steps offer a file to open: the one file a step read or changed, where it now lives.
  const codexChange = (path: string, type: string, movePath?: string) => ({
    path,
    kind: { type, ...(movePath ? { move_path: movePath } : {}) },
    diff: '',
  });
  it.each([
    ['a read', { toolName: 'Read', input: { file_path: '/workspace/a.md' } }, '/workspace/a.md'],
    ['a relative read', { toolName: 'read_file', input: { Path: 'docs/b.md' } }, 'docs/b.md'],
    ['a directory listing', { toolName: 'ls', input: { path: '/workspace' } }, undefined],
    ['a web fetch', { toolName: 'WebFetch', input: { url: 'https://example.com/a.md' } }, undefined],
    ['an edit', { toolName: 'Edit', input: { file_path: '/workspace/a.ts' } }, '/workspace/a.ts'],
    ['one changed file', { toolName: 'file_change', input: { changes: [codexChange('/w/a.ts', 'update')] } }, '/w/a.ts'],
    [
      'one moved file',
      { toolName: 'file_change', input: { changes: [codexChange('/w/old.ts', 'update', '/w/new.ts')] } },
      '/w/new.ts',
    ],
    ['one deleted file', { toolName: 'file_change', input: { changes: [codexChange('/w/a.ts', 'delete')] } }, undefined],
    [
      'several changed files',
      {
        toolName: 'file_change',
        input: { changes: [codexChange('/w/a.ts', 'update'), codexChange('/w/b.ts', 'add')] },
      },
      undefined,
    ],
    ['an ACP deletion', { toolName: 'Delete a.ts', acpKind: 'delete', input: { path: '/w/a.ts' } }, undefined],
    ['a command', { toolName: 'Bash', input: { command: 'cat /workspace/a.md' } }, undefined],
  ])('gives %s the file its row opens', (_label, call, filePath) => {
    expect(describeToolCall({ id: '1', ...call }).filePath).toBe(filePath);
  });

  it('preserves unrecognized assistant JSON object replies as fenced JSON instead of dropping them', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Return JSON' },
      { id: 'a1', role: 'assistant', content: '{"result":42,"ok":true}' },
    ]);

    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ kind: 'assistant' });
    if (items[1]?.kind === 'assistant') {
      expect(items[1].text).toContain('```json');
      expect(items[1].text).toContain('"result": 42');
    }
  });

  it('marks only the unsettled executing tool step as running during an active turn', () => {
    const items = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Run tests' },
        {
          id: 'tu1',
          toolUseId: 'c1',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/workspace/package.json' } },
        },
        {
          id: 'tr1',
          toolUseId: 'c1',
          role: 'tool_result',
          content: '{"name":"@cindy/nara"}',
        },
        {
          id: 'tu2',
          toolUseId: 'c2',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'pnpm --filter @cindy/nara test' } },
        },
      ],
      null,
      true,
    );

    const act = items[1]!;
    expect(act.kind).toBe('activity');
    if (act.kind === 'activity') {
      expect(act.running).toBe(true);
      expect(act.steps[0]?.running).toBe(false);
      expect(act.steps[1]?.running).toBe(true);
    }
  });

  it('preserves unrecognized JSON array replies for both user and assistant messages', () => {
    const items = buildTranscriptItems(
      [
        {
          id: 'user-arr-json',
          role: 'user',
          content: '[{"query":"status"}]',
        },
        {
          id: 'arr-json',
          role: 'assistant',
          content: '[{"result":42},{"result":43}]',
        },
      ],
      null,
      false,
    );
    expect(items).toHaveLength(2);
    expect(items[0]?.kind).toBe('user');
    if (items[0]?.kind === 'user') {
      expect(items[0].text).toContain('"query": "status"');
    }
    expect(items[1]?.kind).toBe('assistant');
    if (items[1]?.kind === 'assistant') {
      expect(items[1].text).toContain('"result": 42');
      expect(items[1].text).toContain('"result": 43');
    }
  });

  // Basis: User messages persisted with images/files JSON envelopes or content-block arrays must render
  // structured attachments instead of dropping them or dumping raw JSON when text is empty.
  // Coverage gap: prior tests only exercised plain-text user strings and generic JSON arrays.
  // Minimal failing input: user message with `{ text: '', images: [{ url, originalName }], files: [{ name, path }] }`.
  // Tier: unit
  it('extracts images and files from persisted user envelopes and attachment-only messages without dumping JSON', () => {
    const items = buildTranscriptItems([
      {
        id: 'u-img-only',
        role: 'user',
        content: JSON.stringify({
          text: '',
          images: [
            {
              url: 'cindy-media://sha256/abc.png',
              originalName: 'mockup.png',
              mimeType: 'image/png',
              size: 12000,
              sha256: 'a'.repeat(64),
            },
          ],
          files: [],
        }),
      },
      {
        id: 'u-mixed',
        role: 'user',
        content: JSON.stringify({
          text: 'Check both files',
          images: [{ url: 'xdt-image://img-1', name: 'legacy.jpg' }],
          files: [{ name: 'report.pdf', path: '/tmp/report.pdf', size: 42000 }],
        }),
      },
      {
        id: 'u-blocks',
        role: 'user',
        content: [
          { type: 'image', path: 'cindy-media://sha256/def.webp', originalName: 'shot.webp', mimeType: 'image/webp' },
          { type: 'file', path: '/work/README.md', originalName: 'README.md' },
          { type: 'text', text: 'From blocks' },
        ],
      },
    ]);

    expect(items).toHaveLength(3);
    expect(items[0]).toEqual({
      kind: 'user',
      key: 'u-img-only',
      text: '',
      images: [
        {
          url: 'cindy-media://sha256/abc.png',
          name: 'mockup.png',
          mimeType: 'image/png',
          size: 12000,
          sha256: 'a'.repeat(64),
        },
      ],
    });
    expect(items[1]).toEqual({
      kind: 'user',
      key: 'u-mixed',
      text: 'Check both files',
      images: [{ url: 'xdt-image://img-1', name: 'legacy.jpg' }],
      files: [{ name: 'report.pdf', path: '/tmp/report.pdf', size: 42000 }],
    });
    expect(items[2]).toEqual({
      kind: 'user',
      key: 'u-blocks',
      text: 'From blocks',
      images: [{ url: 'cindy-media://sha256/def.webp', name: 'shot.webp', mimeType: 'image/webp' }],
      files: [{ name: 'README.md', path: '/work/README.md' }],
    });
  });

  // Basis: Running activity groups must cap the live preview to the latest 3 steps while letting
  // users click to expand all, and completed groups must default to collapsed (0 visible rows).
  // Coverage gap: prior tests never covered rolling live-preview windowing or canToggle boundaries.
  // Minimal failing input: running group with 5 steps collapsed (would render all 5 instead of latest 3).
  // Tier: unit
  it('windows running activity previews to the latest steps and collapses completed groups', () => {
    const steps = Array.from({ length: MAX_LIVE_ACTIVITY_STEPS + 2 }, (_, idx) =>
      describeToolCall({
        id: `step-${idx + 1}`,
        toolName: 'Read',
        input: { file_path: `/workspace/file-${idx + 1}.ts` },
      }),
    );

    const shortRunning = resolveActivityGroupView({
      steps: steps.slice(0, MAX_LIVE_ACTIVITY_STEPS),
      running: true,
      expanded: false,
    });
    expect(shortRunning.canToggle).toBe(false);
    expect(shortRunning.isLivePreview).toBe(true);
    expect(shortRunning.visibleSteps.map((s) => s.id)).toEqual(['step-1', 'step-2', 'step-3']);

    const longRunningPreview = resolveActivityGroupView({
      steps,
      running: true,
      expanded: false,
    });
    expect(longRunningPreview.canToggle).toBe(true);
    expect(longRunningPreview.isLivePreview).toBe(true);
    expect(longRunningPreview.hiddenCount).toBe(2);
    expect(longRunningPreview.visibleSteps.map((s) => s.id)).toEqual(['step-3', 'step-4', 'step-5']);

    // A slow call among parallel ones is still executing after later calls settled: it keeps a row,
    // displacing the oldest settled one, so the preview never shows only finished work.
    const slowFirstPreview = resolveActivityGroupView({
      steps: steps.map((step, idx) => (idx === 0 ? { ...step, running: true } : { ...step, outputText: 'ok' })),
      running: true,
      expanded: false,
    });
    expect(slowFirstPreview.visibleSteps.map((s) => s.id)).toEqual(['step-1', 'step-4', 'step-5']);
    expect(slowFirstPreview.hiddenCount).toBe(2);

    const longRunningExpanded = resolveActivityGroupView({
      steps,
      running: true,
      expanded: true,
    });
    expect(longRunningExpanded.canToggle).toBe(true);
    expect(longRunningExpanded.effectiveExpanded).toBe(true);
    expect(longRunningExpanded.isLivePreview).toBe(false);
    expect(longRunningExpanded.visibleSteps).toHaveLength(steps.length);

    const doneCollapsed = resolveActivityGroupView({
      steps,
      running: false,
      expanded: false,
    });
    expect(doneCollapsed.canToggle).toBe(true);
    expect(doneCollapsed.isLivePreview).toBe(false);
    expect(doneCollapsed.visibleSteps).toEqual([]);

    const doneExpanded = resolveActivityGroupView({
      steps,
      running: false,
      expanded: true,
    });
    expect(doneExpanded.visibleSteps).toHaveLength(steps.length);
  });

  // Basis: Once assistant text begins streaming after live tool calls, the preceding activity group
  // must settle to running=false and freeze its duration at textStartedAtMs instead of dropping to 1s.
  // Coverage gap: prior tests only checked inTurn=true with no trailing streaming text.
  // Minimal failing input: streaming={ tools: [Read, Read], thinking: '...', text: 'Done!', startedAtMs, textStartedAtMs }.
  // Tier: unit
  it('settles preceding live tool activity once assistant text begins streaming and tracks duration', () => {
    const t0 = 1_796_100_000_000;
    const liveItems = buildTranscriptItems(
      [{ id: 'u1', role: 'user', content: 'Inspect files', createdAt: t0 }],
      {
        thinking: 'Checking build config',
        tools: [
          { name: 'Read', input: { file_path: '/workspace/vite.config.ts' } },
          { name: 'Read', input: { file_path: '/workspace/App.tsx' } },
        ],
        text: 'Here is what I found.',
        startedAtMs: t0 + 1_000,
        textStartedAtMs: t0 + 91_000,
      },
      true,
    );

    expect(liveItems.map((i) => i.kind)).toEqual(['user', 'activity', 'assistant']);
    const liveAct = liveItems[1]!;
    expect(liveAct.kind).toBe('activity');
    if (liveAct.kind === 'activity') {
      expect(liveAct.running).toBe(false);
      expect(liveAct.steps.every((s) => !s.running)).toBe(true);
      expect(liveAct.startedAtMs).toBe(t0 + 1_000);
      expect(liveAct.durationMs).toBe(90_000);
    }

    // Without textStartedAtMs, multiple live tools sharing startedAtMs must not fabricate a 1s duration.
    const liveNoEndItems = buildTranscriptItems(
      [{ id: 'u1', role: 'user', content: 'Inspect files', createdAt: t0 }],
      {
        thinking: '',
        tools: [
          { name: 'Read', input: { file_path: '/workspace/a.ts' } },
          { name: 'Read', input: { file_path: '/workspace/b.ts' } },
        ],
        text: 'Done.',
        startedAtMs: t0 + 1_000,
      },
      true,
    );
    const liveNoEndAct = liveNoEndItems[1]!;
    expect(liveNoEndAct.kind).toBe('activity');
    if (liveNoEndAct.kind === 'activity') {
      expect(liveNoEndAct.durationMs).toBeUndefined();
    }

    const timedItems = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Check logs', createdAt: t0 },
      {
        id: 'tu1',
        toolUseId: 'call_1',
        role: 'tool_use',
        content: { toolName: 'Bash', input: { command: 'git status' } },
        createdAt: t0 + 2_000,
      },
      {
        id: 'tr1',
        toolUseId: 'call_1',
        role: 'tool_result',
        content: 'clean',
        createdAt: t0 + 128_000,
      },
      { id: 'a1', role: 'assistant', content: 'Clean tree.', createdAt: t0 + 128_000 },
    ]);

    const timedAct = timedItems[1]!;
    expect(timedAct.kind).toBe('activity');
    if (timedAct.kind === 'activity') {
      expect(timedAct.running).toBe(false);
      expect(timedAct.startedAtMs).toBe(t0 + 2_000);
      expect(timedAct.durationMs).toBe(126_000);
      expect(formatActivityDuration(timedAct.durationMs!, 'en')).toBe('2m 6s');
      expect(formatActivityDuration(timedAct.durationMs!, 'zh-CN')).toBe('2 分 6 秒');
      expect(buildActivityHeaderLabel(timedAct.steps, true, 'en')).toBe('Working…');
      expect(buildActivityHeaderLabel(timedAct.steps, true, 'zh-CN')).toBe('处理中…');
      expect(buildActivityHeaderLabel(timedAct.steps, false, 'en')).toBe('Ran 1 command');
    }

    expect(formatActivityDuration(400, 'en')).toBe('1s');
    expect(formatActivityDuration(400, 'zh-CN')).toBe('1 秒');
    expect(formatActivityDuration(120_000, 'en')).toBe('2m');
    expect(formatActivityDuration(120_000, 'zh-CN')).toBe('2 分');
    expect(formatActivityDuration(3_900_000, 'en')).toBe('1h 5m');
    expect(formatActivityDuration(3_900_000, 'zh-CN')).toBe('1 小时 5 分');
    expect(formatActivityDuration(93_780_000, 'en')).toBe('1d 2h 3m');
    expect(formatActivityDuration(93_780_000, 'zh-CN')).toBe('1 天 2 小时 3 分');
  });

  // Basis: Resumed live thinking after >=5 tool calls must stay visible in the rolling preview;
  // late tool_results from an earlier group must not distort a newer group's timer; and standalone
  // thinking rows must retain their persisted finishedAt/durationMs.
  // Coverage gap: prior tests did not cover thinkingAtTail ordering, cross-group tool_result timing,
  // or standalone thinking metadata.
  // Minimal failing input: 6 live tools + thinkingAtTail=true, or late tool_result for call_bg inside group 2.
  // Tier: unit
  it('keeps resumed thinking in the live preview, isolates late tool results, and retains thinking duration', () => {
    const t0 = 1_796_200_000_000;

    // 1. Live thinking resumed after 6 live tools stays at the tail of the 5-row preview
    const resumedItems = buildTranscriptItems(
      [{ id: 'u1', role: 'user', content: 'Investigate' }],
      {
        thinking: 'Synthesizing findings from all six reads',
        tools: Array.from({ length: 6 }, (_, i) => ({
          name: 'Read',
          input: { file_path: `/workspace/f${i + 1}.ts` },
        })),
        text: '',
        startedAtMs: t0,
        thinkingAtTail: true,
      },
      true,
    );
    const resumedAct = resumedItems[1]!;
    expect(resumedAct.kind).toBe('activity');
    if (resumedAct.kind === 'activity') {
      const preview = resolveActivityGroupView({
        steps: resumedAct.steps,
        running: resumedAct.running,
        expanded: false,
      });
      expect(preview.visibleSteps).toHaveLength(MAX_LIVE_ACTIVITY_STEPS);
      expect(preview.visibleSteps[preview.visibleSteps.length - 1]?.id).toBe('live-thinking');
    }

    // 2. Late tool_result from group 1 arriving during group 2 does not pollute group 2's duration
    const crossGroupItems = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Start background task', createdAt: t0 },
      {
        id: 'tu-bg',
        toolUseId: 'call_bg',
        role: 'tool_use',
        content: { toolName: 'Bash', input: { command: 'long-task' } },
        createdAt: t0 + 1_000,
      },
      { id: 'a1', role: 'assistant', content: 'Running in background.', createdAt: t0 + 5_000 },
      {
        id: 'tu-2',
        toolUseId: 'call_2',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/workspace/a.ts' } },
        createdAt: t0 + 10_000,
      },
      {
        id: 'tr-2',
        toolUseId: 'call_2',
        role: 'tool_result',
        content: 'ok',
        createdAt: t0 + 12_000,
      },
      {
        id: 'tr-bg',
        toolUseId: 'call_bg',
        role: 'tool_result',
        content: 'bg finished',
        createdAt: t0 + 300_000,
      },
    ]);
    const group1 = crossGroupItems[1]!;
    const group2 = crossGroupItems[3]!;
    expect(group1.kind).toBe('activity');
    expect(group2.kind).toBe('activity');
    if (group1.kind === 'activity' && group2.kind === 'activity') {
      expect(group1.steps[0]?.outputText).toBe('bg finished');
      expect(group2.durationMs).toBe(2_000);
    }

    // 3. Standalone persisted thinking row retains its recorded finishedAt/durationMs
    const thinkingOnlyItems = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Think about it', createdAt: t0 },
      {
        id: 'th-only',
        role: 'thinking',
        content: {
          kind: 'thinking',
          text: 'Careful reasoning before abort.',
          durationMs: 14_000,
          finishedAt: new Date(t0 + 15_000).toISOString(),
        },
        createdAt: t0 + 1_000,
      },
    ]);
    const thinkingAct = thinkingOnlyItems[1]!;
    expect(thinkingAct.kind).toBe('activity');
    if (thinkingAct.kind === 'activity') {
      expect(thinkingAct.running).toBe(false);
      expect(thinkingAct.durationMs).toBe(14_000);
    }

    // 4. Redacted / omitted-display thinking rows carry no readable text and must not render as JSON
    const placeholderItems = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Think about it', createdAt: t0 },
      {
        id: 'th-omitted',
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 0 },
        createdAt: t0 + 1_000,
      },
      {
        id: 'th-redacted',
        role: 'thinking',
        content: { kind: 'thinking', text: '', durationMs: 0, isRedacted: true },
        createdAt: t0 + 2_000,
      },
    ]);
    expect(placeholderItems.map((item) => item.kind)).toEqual(['user']);
  });

  // Basis: Live streaming must preserve chronological order across progress text, thinking, and tools,
  // deduplicate live tools against persisted rows before capping the 5-row preview, and never subtract
  // browser-clock timestamps from runner-clock timestamps.
  // Coverage gap: prior tests did not cover progress-text -> tool_use, tool -> thinking -> tool ordering,
  // persisted+live tool reconciliation, or host/local clock skew.
  // Minimal failing input: live progress text followed by a tool call, or 3 persisted + 3 live copies, or skewed clocks.
  // Tier: unit
  it('preserves live timeline order across progress text and thinking, deduplicates persisted tools, and isolates clocks', () => {
    const hostT0 = 1_796_200_000_000;
    const localT0 = hostT0 + 90_000; // simulate 90s clock skew between browser and runner

    // 1. Intermediate progress text followed by a tool call keeps the trailing tool running & visible
    let live = applyStreamingText(EMPTY_STREAMING, {
      chunk: "I'll check the logs.",
      full: false,
      persistId: 'msg-progress',
      now: localT0,
    });
    live = applyStreamingToolUse(live, {
      tool: { name: 'Read', input: { file_path: '/work/app.log' }, toolUseId: 'call_log' },
      now: localT0 + 1_000,
    });

    const progressItems = buildTranscriptItems(
      [{ id: 'u1', role: 'user', content: 'Check logs', createdAt: hostT0 }],
      live,
      true,
    );
    expect(progressItems.map((i) => i.kind)).toEqual(['user', 'assistant', 'activity']);
    const progressAct = progressItems[2]!;
    expect(progressAct.kind).toBe('activity');
    if (progressAct.kind === 'activity') {
      expect(progressAct.running).toBe(true);
      expect(progressAct.steps.map((s) => s.target)).toEqual(['app.log']);
      expect(progressAct.steps[0]?.running).toBe(true);
    }

    // Reconciling the persisted progress assistant row keeps the trailing live tool intact
    const reconciledAfterProgress = reconcileStreamingOnAssistantMessage(live, {
      id: 'msg-progress',
    });
    expect(reconciledAfterProgress.tools).toHaveLength(1);
    expect(reconciledAfterProgress.text).toBe('');

    // 2. Five tools -> resumed thinking -> sixth tool keeps thinking at index 5 (second-most-recent in 3-row preview)
    let ordered = EMPTY_STREAMING;
    for (let i = 1; i <= 5; i += 1) {
      ordered = applyStreamingToolUse(ordered, {
        tool: { name: 'Read', input: { file_path: `/work/file-${i}.ts` } },
        now: localT0 + i * 1_000,
      });
    }
    ordered = applyStreamingThinking(ordered, {
      chunk: 'Need to inspect one more file',
      full: false,
      now: localT0 + 6_000,
    });
    ordered = applyStreamingToolUse(ordered, {
      tool: { name: 'Read', input: { file_path: '/work/file-6.ts' } },
      now: localT0 + 7_000,
    });
    const orderedItems = buildTranscriptItems([], ordered, true);
    const orderedAct = orderedItems[0]!;
    expect(orderedAct.kind).toBe('activity');
    if (orderedAct.kind === 'activity') {
      const preview = resolveActivityGroupView({
        steps: orderedAct.steps,
        running: orderedAct.running,
        expanded: false,
      });
      expect(preview.visibleSteps.map((s) => s.target)).toEqual([
        'file-5.ts',
        'Need to inspect one more file',
        'file-6.ts',
      ]);
    }

    // 3. Persisted + live duplicates reconcile to 3 steps instead of 6 so completed outputs stay visible
    const persistedMsgs = [1, 2, 3].flatMap((i) => [
      {
        id: `tu-${i}`,
        toolUseId: `call-${i}`,
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: `/work/f${i}.ts` } },
        createdAt: hostT0 + i * 1_000,
      },
      {
        id: `tr-${i}`,
        toolUseId: `call-${i}`,
        role: 'tool_result',
        content: `contents-${i}`,
        createdAt: hostT0 + i * 1_000 + 500,
      },
    ]);
    let dupLive = EMPTY_STREAMING;
    for (let i = 1; i <= 3; i += 1) {
      dupLive = applyStreamingToolUse(dupLive, {
        tool: { name: 'Read', input: { file_path: `/work/f${i}.ts` } },
        now: localT0 + i * 1_000,
      });
    }
    const dedupedItems = buildTranscriptItems(persistedMsgs, dupLive, true);
    const dedupedAct = dedupedItems[0]!;
    expect(dedupedAct.kind).toBe('activity');
    if (dedupedAct.kind === 'activity') {
      expect(dedupedAct.steps).toHaveLength(3);
      expect(dedupedAct.steps.map((s) => s.outputText)).toEqual([
        'contents-1',
        'contents-2',
        'contents-3',
      ]);
    }

    // 4. Clock skew: persisted host tool at hostT0 + 1s matched to live tool at localT0 + 1s followed
    // by live text at localT0 + 5s computes same-clock 4s (not skewed ~95s); without a live tool start,
    // cross-clock endpoints omit duration instead of producing a skewed value.
    let skewedLive = applyStreamingToolUse(EMPTY_STREAMING, {
      tool: { name: 'Read', input: { file_path: '/work/f1.ts' }, toolUseId: 'call-skew' },
      now: localT0 + 1_000,
    });
    skewedLive = applyStreamingText(skewedLive, {
      chunk: 'Done.',
      full: false,
      now: localT0 + 5_000,
    });
    const skewedItems = buildTranscriptItems(
      [
        {
          id: 'tu-skew',
          toolUseId: 'call-skew',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/f1.ts' } },
          createdAt: hostT0 + 1_000,
        },
      ],
      skewedLive,
      true,
    );
    const skewedAct = skewedItems[0]!;
    expect(skewedAct.kind).toBe('activity');
    if (skewedAct.kind === 'activity') {
      expect(skewedAct.running).toBe(false);
      expect(skewedAct.durationMs).toBe(4_000);
    }

    const crossClockOnly = buildTranscriptItems(
      [
        {
          id: 'tu-host-only',
          toolUseId: 'call-host-only',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/f1.ts' } },
          createdAt: hostT0 + 1_000,
        },
      ],
      applyStreamingText(EMPTY_STREAMING, { chunk: 'Done.', full: false, now: localT0 + 5_000 }),
      true,
    );
    const crossClockAct = crossClockOnly[0]!;
    expect(crossClockAct.kind).toBe('activity');
    if (crossClockAct.kind === 'activity') {
      expect(crossClockAct.durationMs).toBeUndefined();
    }
  });

  // Basis: Same-id text snapshots after thinking must update in place without duplicating; distinct
  // toolUseIds reading the same file must both appear; persisted thinking reconciles by blockId;
  // running timers stay strictly on the browser clock; and timeline keys never collide after trimming.
  // Coverage gap: prior tests did not cover same-id snapshot updates, repeated same-file distinct IDs,
  // thinking blockId reconciliation, running browser-clock preservation, or post-trim key uniqueness.
  // Minimal failing input: text(p1) -> thinking -> full text(p1), or Read(call-1) persisted + Read(call-2) live.
  // Tier: unit
  it('updates same-id text snapshots in place, preserves distinct repeated tool IDs, reconciles thinking by blockId, and avoids key collisions', () => {
    const hostT0 = 1_796_300_000_000;
    const localT0 = hostT0 + 45_000;

    // 1. Full-text snapshot with the same persistId after thinking replaces the earlier block in place
    let snap = applyStreamingText(EMPTY_STREAMING, {
      chunk: 'Draft prefix',
      full: false,
      persistId: 'msg-1',
      now: localT0,
    });
    snap = applyStreamingThinking(snap, {
      chunk: 'Reasoning',
      full: false,
      blockId: 'blk-1',
      now: localT0 + 1_000,
    });
    snap = applyStreamingText(snap, {
      chunk: 'Draft prefix expanded',
      full: true,
      persistId: 'msg-1',
      now: localT0 + 2_000,
    });
    const snapItems = buildTranscriptItems([], snap, true);
    expect(snapItems.map((i) => i.kind)).toEqual(['assistant', 'activity']);
    if (snapItems[0]?.kind === 'assistant') {
      expect(snapItems[0].text).toBe('Draft prefix expanded');
    }

    // 2. Repeated Read of the same file with distinct toolUseIds keeps the second running call visible
    const repeatedLive = applyStreamingToolUse(EMPTY_STREAMING, {
      tool: { name: 'Read', input: { file_path: '/work/App.tsx' }, toolUseId: 'call-2' },
      now: localT0 + 5_000,
    });
    const repeatedItems = buildTranscriptItems(
      [
        {
          id: 'tu-1',
          toolUseId: 'call-1',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/App.tsx' } },
          createdAt: hostT0 + 1_000,
        },
        {
          id: 'tr-1',
          toolUseId: 'call-1',
          role: 'tool_result',
          content: 'v1',
          createdAt: hostT0 + 2_000,
        },
      ],
      repeatedLive,
      true,
    );
    const repeatedAct = repeatedItems[0]!;
    expect(repeatedAct.kind).toBe('activity');
    if (repeatedAct.kind === 'activity') {
      expect(repeatedAct.steps).toHaveLength(2);
      expect(repeatedAct.steps[0]?.running).toBe(false);
      expect(repeatedAct.steps[1]?.running).toBe(true);
    }

    // 3. Persisted thinking row matching blockId deduplicates the live thinking entry & preserves local startedAtMs
    let reconciledLive = applyStreamingThinking(EMPTY_STREAMING, {
      chunk: 'Initial analysis',
      full: true,
      blockId: 'think-blk-1',
      now: localT0 + 1_000,
    });
    reconciledLive = applyStreamingToolUse(reconciledLive, {
      tool: { name: 'Read', input: { file_path: '/work/a.ts' }, toolUseId: 'call-a' },
      now: localT0 + 2_000,
    });
    const reconciledItems = buildTranscriptItems(
      [
        {
          id: 'db-th-1',
          clientId: 'think-blk-1',
          role: 'thinking',
          content: { kind: 'thinking', text: 'Initial analysis', durationMs: 1_000 },
          createdAt: hostT0 + 1_000,
        },
        {
          id: 'db-tu-a',
          toolUseId: 'call-a',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/a.ts' } },
          createdAt: hostT0 + 2_000,
        },
      ],
      reconciledLive,
      true,
    );
    const reconciledAct = reconciledItems[0]!;
    expect(reconciledAct.kind).toBe('activity');
    if (reconciledAct.kind === 'activity') {
      expect(reconciledAct.steps).toHaveLength(2);
      expect(reconciledAct.steps.map((s) => s.category)).toEqual(['thinking', 'read']);
      // Preserves browser-clock local start time instead of falling back to skewed host createdAt
      expect(reconciledAct.startedAtMs).toBe(localT0 + 1_000);
    }

    // 4. Running group with only host timestamps omits startedAtMs rather than subtracting host from Date.now()
    const hostOnlyRunning = buildTranscriptItems(
      [
        {
          id: 'db-only',
          toolUseId: 'call-host-only',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/b.ts' } },
          createdAt: hostT0 + 1_000,
        },
      ],
      null,
      true,
    );
    const hostOnlyAct = hostOnlyRunning[0]!;
    expect(hostOnlyAct.kind).toBe('activity');
    if (hostOnlyAct.kind === 'activity') {
      expect(hostOnlyAct.running).toBe(true);
      expect(hostOnlyAct.startedAtMs).toBeUndefined();
    }

    // 5. Monotonic timeline keys never collide after reconciliation trims an earlier progress message
    let k = applyStreamingText(EMPTY_STREAMING, {
      chunk: 'Progress update',
      full: false,
      persistId: 'progress',
      now: localT0,
    });
    k = applyStreamingThinking(k, {
      chunk: 'Reasoning after progress',
      full: false,
      now: localT0 + 1_000,
    });
    k = reconcileStreamingOnAssistantMessage(k, { id: 'progress' });
    k = applyStreamingToolUse(k, {
      tool: { name: 'Read', input: { file_path: '/work/t1.ts' }, toolUseId: 't1' },
      now: localT0 + 2_000,
    });
    k = applyStreamingThinking(k, {
      chunk: 'Reasoning after tool',
      full: false,
      now: localT0 + 3_000,
    });
    const keyItems = buildTranscriptItems(
      [{ id: 'progress', role: 'assistant', content: 'Progress update' }],
      k,
      true,
    );
    const keyAct = keyItems[1]!;
    expect(keyAct.kind).toBe('activity');
    if (keyAct.kind === 'activity') {
      const ids = keyAct.steps.map((step) => step.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  // Basis: Saving a tool call while earlier thinking is still live must preserve thinking -> tool order;
  // late text corrections with matching persistId must update the persisted assistant row; deduplicated
  // ACP tools must retain their live acpKind category; and ActivityGroup must avoid disabled buttons on
  // non-toggleable running headers and avoid marking unsettled tools as done.
  // Coverage gap: prior tests did not cover thinking-before-persisted-tool anchoring, late text snapshot
  // correction, ACP acpKind merge, or ActivityGroup rendered header/step-state semantics.
  // Minimal failing input: live thinking + persisted tool_use, late text(msg-1), ACP edit tool without
  // persisted acpKind, or rendering ActivityGroup with 1 unsettled non-running tool.
  // Tier: unit
  it('anchors live thinking before persisted tools, applies late text corrections, preserves ACP categories, and renders readable headers/step states', () => {
    const hostT0 = 1_796_400_000_000;
    const localT0 = hostT0 + 10_000;

    // 1. Live thinking followed by an already-persisted ACP tool preserves thinking -> tool order & ACP edit category
    let live = applyStreamingThinking(EMPTY_STREAMING, {
      chunk: 'Planning the file edit',
      full: false,
      blockId: 'blk-live',
      now: localT0,
    });
    live = applyStreamingToolUse(live, {
      tool: {
        name: 'Edit main.ts',
        acpKind: 'edit',
        input: { path: '/work/main.ts' },
        toolUseId: 'call-acp-1',
      },
      now: localT0 + 1_000,
    });
    const mergedItems = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Update main.ts', createdAt: hostT0 },
        {
          id: 'db-tu-1',
          toolUseId: 'call-acp-1',
          role: 'tool_use',
          content: { toolName: 'Edit main.ts', input: { path: '/work/main.ts' } },
          createdAt: hostT0 + 1_000,
        },
      ],
      live,
      true,
    );
    const mergedAct = mergedItems[1]!;
    expect(mergedAct.kind).toBe('activity');
    if (mergedAct.kind === 'activity') {
      expect(mergedAct.steps.map((s) => s.category)).toEqual(['thinking', 'edit']);
      expect(mergedAct.steps[0]?.running).toBe(false);
      expect(mergedAct.steps[1]?.running).toBe(true);
      expect(mergedAct.steps[1]?.verb).toBe('Edited');
    }

    // A saved ACP read keeps the file its live event named, though the two show their input differently.
    const liveRead = applyStreamingToolUse(EMPTY_STREAMING, {
      tool: { name: 'Read main.ts', acpKind: 'read', input: { path: '/work/main.ts' }, toolUseId: 'call-acp-2' },
      now: localT0,
    });
    const readItems = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Read main.ts', createdAt: hostT0 },
        {
          id: 'db-tu-2',
          toolUseId: 'call-acp-2',
          role: 'tool_use',
          content: { toolName: 'Read main.ts', input: { path: '/work/main.ts' } },
          createdAt: hostT0 + 1_000,
        },
      ],
      liveRead,
      true,
    );
    const readAct = readItems[1]!;
    expect(readAct.kind === 'activity' && readAct.steps[0]).toMatchObject({
      category: 'read',
      filePath: '/work/main.ts',
    });

    // 2. Late corrected final text snapshot updates the matching persisted assistant row in place
    const correctedLive = applyStreamingText(EMPTY_STREAMING, {
      chunk: 'Corrected final wording.',
      full: true,
      persistId: 'asst-1',
      now: localT0 + 5_000,
    });
    const correctedItems = buildTranscriptItems(
      [
        { id: 'u1', role: 'user', content: 'Answer', createdAt: hostT0 },
        { id: 'asst-1', role: 'assistant', content: 'Old draft wording.', createdAt: hostT0 + 2_000 },
      ],
      correctedLive,
      true,
    );
    expect(correctedItems.map((i) => i.kind)).toEqual(['user', 'assistant']);
    if (correctedItems[1]?.kind === 'assistant') {
      expect(correctedItems[1].text).toBe('Corrected final wording.');
    }

    // 3. ActivityGroup: <=3 running steps render a non-disabled header div; unsettled non-running tool
    // renders a neutral pending node instead of a done one
    const unsettledStep = describeToolCall({
      id: 's-unsettled',
      toolName: 'Read',
      input: { file_path: '/work/main.ts' },
      running: false,
    });
    const runningMarkup = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ActivityGroup, {
          steps: [unsettledStep],
          running: true,
          startedAtMs: localT0,
        }),
      ),
    );
    expect(runningMarkup).toContain('nara-activity-header is-static is-running');
    expect(runningMarkup).not.toContain('<button type="button" class="nara-activity-header');
    expect(runningMarkup).toContain('data-step-state="pending"');
    expect(runningMarkup).not.toContain('data-step-state="done"');

    const settledStep = { ...unsettledStep, id: 's-settled', outputText: 'ok', isError: false };
    const settledMarkup = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ActivityGroup, {
          steps: [settledStep],
          running: true,
          startedAtMs: localT0,
        }),
      ),
    );
    expect(settledMarkup).toContain('data-step-state="done"');
    // A fast tool settles long before the next call arrives; the newest step of a running group
    // must stay the live one, or nothing marks where the run currently is.
    expect(settledMarkup).toContain('data-step-live="true"');
    // With overlapping calls, only the one still executing is live, not the settled tail after it.
    const overlapMarkup = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ActivityGroup, {
          steps: [{ ...unsettledStep, id: 's-slow', running: true }, settledStep],
          running: true,
          startedAtMs: localT0,
        }),
      ),
    );
    expect(overlapMarkup.match(/data-step-live="true"/g)).toHaveLength(1);
    expect(overlapMarkup).toMatch(/data-step-id="s-slow"[^>]*data-step-live="true"/);

    // 4. History refresh prunes persisted reply A from timeline while keeping live reply B intact,
    // subsequent live update_plan snapshot updates persisted tool input, initial live ACP event does NOT
    // overwrite a newer persisted acpInputPatch, and backdated thinking stays ahead of tool.
    let multiReply = applyStreamingText(EMPTY_STREAMING, {
      chunk: 'Prefix A',
      full: false,
      persistId: 'reply-a',
      now: localT0,
    });
    multiReply = applyStreamingToolUse(multiReply, {
      tool: {
        name: 'update_plan',
        input: { steps: [{ step: 'Done', status: 'in_progress' }] },
        toolUseId: 'plan-1',
      },
      now: localT0 + 1_000,
    });
    multiReply = applyStreamingToolUse(multiReply, {
      tool: {
        name: 'update_plan',
        input: { steps: [{ step: 'Done', status: 'completed' }] },
        toolUseId: 'plan-1',
      },
      now: localT0 + 1_500,
    });
    multiReply = applyStreamingToolUse(multiReply, {
      tool: {
        name: 'Edit file',
        acpKind: 'edit',
        input: { path: '/work/initial.ts' },
        toolUseId: 'acp-patch-1',
      },
      now: localT0 + 1_700,
    });
    multiReply = applyStreamingText(multiReply, {
      chunk: 'Reply B streaming',
      full: false,
      persistId: 'reply-b',
      now: localT0 + 2_000,
    });
    const refreshedHistory = [
      { id: 'reply-a', role: 'assistant', content: 'Complete A from history', createdAt: hostT0 },
      {
        id: 'db-plan-1',
        toolUseId: 'plan-1',
        role: 'tool_use',
        content: { toolName: 'update_plan', input: { steps: [{ step: 'Done', status: 'in_progress' }] } },
        createdAt: hostT0 + 1_000,
      },
      {
        id: 'db-acp-patch-1',
        toolUseId: 'acp-patch-1',
        role: 'tool_use',
        content: { toolName: 'Edit file', input: { path: '/work/patched.ts' } },
        createdAt: hostT0 + 1_700,
      },
    ];
    const refreshed = reconcileStreamingWithMessages(multiReply, refreshedHistory, true);
    // A live update_plan snapshot arriving AFTER history refresh supersedes the refreshed row
    const refreshedWithNewerPlan = applyStreamingToolUse(refreshed, {
      tool: {
        name: 'update_plan',
        input: { steps: [{ step: 'Done', status: 'completed' }] },
        toolUseId: 'plan-1',
      },
      now: localT0 + 2_500,
    });
    const refreshedItems = buildTranscriptItems(refreshedHistory, refreshedWithNewerPlan, true);
    expect(refreshedItems.map((i) => i.kind)).toEqual(['assistant', 'activity', 'assistant']);
    if (refreshedItems[0]?.kind === 'assistant' && refreshedItems[1]?.kind === 'activity' && refreshedItems[2]?.kind === 'assistant') {
      expect(refreshedItems[0].text).toBe('Complete A from history');
      expect(refreshedItems[1].steps[0]?.inputText).toContain('"completed"');
      expect(refreshedItems[1].steps[1]?.category).toBe('edit');
      expect(refreshedItems[1].steps[1]?.inputText).toContain('/work/patched.ts');
      expect(refreshedItems[1].steps[1]?.target).toBe('patched.ts');
      expect(refreshedItems[2].text).toBe('Reply B streaming');
    }

    // Stale pre-refresh live update_plan snapshot must NOT overwrite newer history after refresh
    const staleRefreshItems = buildTranscriptItems(
      [
        {
          id: 'db-plan-1',
          toolUseId: 'plan-1',
          role: 'tool_use',
          content: { toolName: 'update_plan', input: { steps: [{ step: 'Done', status: 'verified_in_history' }] } },
          createdAt: hostT0 + 3_000,
        },
      ],
      refreshed,
      true,
    );
    const stalePlanAct = staleRefreshItems[0]!;
    expect(stalePlanAct.kind).toBe('activity');
    if (stalePlanAct.kind === 'activity') {
      expect(stalePlanAct.steps[0]?.inputText).toContain('"verified_in_history"');
    }

    // Partial persistence: (a) text -> persisted thinking keeps text before thinking;
    // (b) thinking -> persisted text keeps reconciled text anchor so thinking stays before text & settled.
    let textBeforeThinking = applyStreamingText(EMPTY_STREAMING, {
      chunk: 'Preamble text',
      full: false,
      persistId: 'pre-1',
      now: localT0,
    });
    textBeforeThinking = applyStreamingThinking(textBeforeThinking, {
      chunk: 'Reasoning after preamble',
      full: false,
      blockId: 'th-after-pre',
      now: localT0 + 1_000,
    });
    const tbtItems = buildTranscriptItems(
      [
        {
          id: 'db-th-after-pre',
          clientId: 'th-after-pre',
          role: 'thinking',
          content: { kind: 'thinking', text: 'Reasoning after preamble', durationMs: 500 },
          createdAt: hostT0 + 1_000,
        },
      ],
      textBeforeThinking,
      true,
    );
    expect(tbtItems.map((i) => i.kind)).toEqual(['assistant', 'activity']);
    if (tbtItems[1]?.kind === 'activity') {
      expect(tbtItems[1].running).toBe(true);
    }

    let thinkingBeforePersistedText = applyStreamingThinking(EMPTY_STREAMING, {
      chunk: 'Earlier reasoning',
      full: false,
      now: localT0,
    });
    thinkingBeforePersistedText = applyStreamingText(thinkingBeforePersistedText, {
      chunk: 'Final answer',
      full: false,
      persistId: 'ans-final',
      now: localT0 + 2_000,
    });
    const persistedAnswer = [
      { id: 'ans-final', role: 'assistant', content: 'Final answer from history', createdAt: hostT0 + 2_000 },
    ];
    const reconciledBeforeAnswer = reconcileStreamingWithMessages(
      thinkingBeforePersistedText,
      persistedAnswer,
      true,
    );
    const tbaItems = buildTranscriptItems(persistedAnswer, reconciledBeforeAnswer, true);
    expect(tbaItems.map((i) => i.kind)).toEqual(['activity', 'assistant']);
    if (tbaItems[0]?.kind === 'activity' && tbaItems[1]?.kind === 'assistant') {
      expect(tbaItems[0].running).toBe(false);
      expect(tbaItems[1].text).toBe('Final answer from history');
    }

    // Subsequent full-text correction with the same persistId clears reconciled and renders the correction
    const correctedAfterReconcile = applyStreamingText(reconciledBeforeAnswer, {
      chunk: 'Corrected final answer',
      full: true,
      persistId: 'ans-final',
      now: localT0 + 3_000,
    });
    const correctedAfterItems = buildTranscriptItems(persistedAnswer, correctedAfterReconcile, true);
    expect(correctedAfterItems.map((i) => i.kind)).toEqual(['activity', 'assistant']);
    if (correctedAfterItems[1]?.kind === 'assistant') {
      expect(correctedAfterItems[1].text).toBe('Corrected final answer');
    }

    // Backdated thinking delivered after tool stays ahead of the tool
    let backdatedLive = applyStreamingThinking(EMPTY_STREAMING, {
      chunk: 'Started first',
      full: false,
      blockId: 'th-backdated',
      now: localT0,
    });
    backdatedLive = applyStreamingToolUse(backdatedLive, {
      tool: { name: 'Read', input: { file_path: '/work/a.ts' }, toolUseId: 'call-after-th' },
      now: localT0 + 1_000,
    });
    const backdatedItems = buildTranscriptItems(
      [
        {
          id: 'db-tool',
          toolUseId: 'call-after-th',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/a.ts' } },
          createdAt: hostT0 + 2_000,
        },
        {
          id: 'db-th',
          clientId: 'th-backdated',
          role: 'thinking',
          content: { kind: 'thinking', text: 'Started first', durationMs: 500 },
          createdAt: hostT0 + 1_000,
        },
      ],
      backdatedLive,
      true,
    );
    const backdatedAct = backdatedItems[0]!;
    expect(backdatedAct.kind).toBe('activity');
    if (backdatedAct.kind === 'activity') {
      expect(backdatedAct.steps.map((s) => s.category)).toEqual(['thinking', 'read']);
    }

    // Parallel tools with only host start timestamps closed by live text must use the closed local span (90s), not 1s
    let parallelLive = applyStreamingToolUse(EMPTY_STREAMING, {
      tool: { name: 'Read', input: { file_path: '/work/p1.ts' }, toolUseId: 'p-1' },
      now: localT0,
    });
    parallelLive = applyStreamingToolUse(parallelLive, {
      tool: { name: 'Read', input: { file_path: '/work/p2.ts' }, toolUseId: 'p-2' },
      now: localT0 + 1_000,
    });
    parallelLive = applyStreamingText(parallelLive, {
      chunk: 'Both files checked.',
      full: false,
      now: localT0 + 90_000,
    });
    const parallelItems = buildTranscriptItems(
      [
        {
          id: 'db-p1',
          toolUseId: 'p-1',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/p1.ts' } },
          createdAt: hostT0,
        },
        {
          id: 'db-p2',
          toolUseId: 'p-2',
          role: 'tool_use',
          content: { toolName: 'Read', input: { file_path: '/work/p2.ts' } },
          createdAt: hostT0 + 1_000,
        },
      ],
      parallelLive,
      true,
    );
    const parallelAct = parallelItems[0]!;
    expect(parallelAct.kind).toBe('activity');
    if (parallelAct.kind === 'activity') {
      expect(parallelAct.running).toBe(false);
      expect(parallelAct.durationMs).toBe(90_000);
    }
  });

  // Basis: Automation-triggered user messages must carry their scheduler `automationOrigin` so
  // ThreadView can render the origin badge, while Hook channel messages (`hook:*`) must not.
  // Coverage gap: Prior transcript tests never passed `agentMeta.origin` on user rows.
  // Minimal failing input: user message with `agentMeta.origin = { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'Morning check' }`.
  // Tier: unit
  it('preserves scheduler automationOrigin on user transcript items and excludes hook origins', () => {
    const items = buildTranscriptItems(
      [
        {
          id: 'u-sched',
          role: 'user',
          content: 'Check open PRs',
          agentMeta: {
            origin: {
              kind: 'scheduler',
              scheduleId: 'sch-1',
              scheduleName: 'Morning check',
              runId: 'run-1',
            },
          },
        },
        {
          id: 'u-hook',
          role: 'user',
          content: 'Slack message',
          agentMeta: {
            origin: {
              kind: 'scheduler',
              scheduleId: 'hook:slack-1',
              scheduleName: 'Hook · Slack',
            },
          },
        },
      ],
      null,
      false,
    );
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      kind: 'user',
      text: 'Check open PRs',
      automationOrigin: {
        kind: 'scheduler',
        scheduleId: 'sch-1',
        scheduleName: 'Morning check',
        runId: 'run-1',
      },
    });
    expect(items[1]).toMatchObject({ kind: 'user', text: 'Slack message' });
    if (items[1]?.kind === 'user') {
      expect(items[1].automationOrigin).toBeUndefined();
    }
  });

  // Basis: Persisted ask_user and plan_review rows must render as structured transcript cards (or be suppressed while still pending in the live bottom panel) instead of falling through to raw fenced JSON blocks.
  // Coverage gap: Prior transcript tests never exercised role='ask_user' or role='plan_review', allowing raw JSON objects to leak into the message stream.
  // Minimal failing input: Messages containing role='ask_user' (pending & answered) and role='plan_review' (pending & approved) passed to buildTranscriptItems.
  // Tier: unit
  it('normalizes ask_user and plan_review rows into structured items and suppresses active pending duplicates', () => {
    const messages = [
      {
        id: 'ask-pending',
        role: 'ask_user',
        content: {
          requestId: 'acp-elicitation-1',
          questions: [
            {
              id: 'q1',
              header: 'Choose path',
              question: 'The agent has a question.\n\nWhich path should we take?',
              options: [{ label: 'Option A' }],
              multiSelect: false,
            },
          ],
          status: 'pending',
          answers: null,
        },
      },
      {
        id: 'ask-answered',
        role: 'ask_user',
        content: {
          requestId: 'acp-elicitation-2',
          questions: [
            {
              id: 'q1',
              question: 'The agent has a question.\n\nConfirm scope?',
              options: [{ label: 'Both' }],
            },
          ],
          status: 'answered',
          answers: { q1: 'Both' },
        },
      },
      {
        id: 'plan-pending',
        role: 'plan_review',
        content: {
          requestId: 'plan-1',
          plan: '# Draft plan',
          planFilePath: '/work/plan.md',
          status: 'pending',
        },
      },
      {
        id: 'plan-approved',
        role: 'plan_review',
        content: {
          requestId: 'plan-2',
          plan: '# Final plan',
          planFilePath: '/work/plan.md',
          status: 'approved',
        },
      },
    ];

    const withActivePending = buildTranscriptItems(messages, null, false, {
      pendingInteractionIds: new Set(['acp-elicitation-1', 'plan-1']),
    });
    expect(withActivePending.map((item) => item.kind)).toEqual(['ask_user', 'plan_review']);
    const answered = withActivePending[0];
    expect(answered?.kind).toBe('ask_user');
    if (answered?.kind === 'ask_user') {
      expect(answered.classification.kind).toBe('answered');
      // Original question text is kept for text-key fallback lookup; prefix is stripped only at render time.
      expect(answered.classification.items[0]?.question.question).toBe(
        'The agent has a question.\n\nConfirm scope?',
      );
      expect(answered.classification.items[0]?.answerItems).toEqual(['Both']);
    }
    const approved = withActivePending[1];
    expect(approved?.kind).toBe('plan_review');
    if (approved?.kind === 'plan_review') {
      expect(approved.status).toBe('approved');
      expect(approved.plan).toBe('# Final plan');
      expect(approved.planFilePath).toBe('/work/plan.md');
    }

    // When a historical pending row is no longer active in pendingInteractionIds, show it as expired (never raw JSON).
    const withoutActivePending = buildTranscriptItems([messages[0]!], null, false, {
      pendingInteractionIds: new Set(),
    });
    expect(withoutActivePending).toHaveLength(1);
    expect(withoutActivePending[0]?.kind).toBe('ask_user');
    if (withoutActivePending[0]?.kind === 'ask_user') {
      expect(withoutActivePending[0].classification.kind).toBe('unanswered');
      expect(withoutActivePending[0].classification.items[0]?.question.question).toBe(
        'The agent has a question.\n\nWhich path should we take?',
      );
    }

    // Without an ID, answer lookup relies on the original stored question text, and __proto__ keys survive.
    const protoAnswers = JSON.parse('{"__proto__":"Yes"}') as Record<string, string>;
    const textKeyed = buildTranscriptItems([
      {
        id: 'ask-text-keyed',
        role: 'ask_user',
        content: {
          requestId: 'acp-text-keyed',
          questions: [{ question: 'The agent has a question.\n\nDeploy now?' }],
          status: 'answered',
          answers: { 'The agent has a question.\n\nDeploy now?': 'Yes' },
        },
      },
      {
        id: 'ask-proto-keyed',
        role: 'ask_user',
        content: {
          requestId: 'acp-proto-keyed',
          questions: [{ id: '__proto__', question: 'Proto field?' }],
          status: 'answered',
          answers: protoAnswers,
        },
      },
    ]);
    expect(textKeyed[0]?.kind).toBe('ask_user');
    if (textKeyed[0]?.kind === 'ask_user') {
      expect(textKeyed[0].classification.kind).toBe('answered');
      expect(textKeyed[0].classification.items[0]?.answerItems).toEqual(['Yes']);
    }
    expect(textKeyed[1]?.kind).toBe('ask_user');
    if (textKeyed[1]?.kind === 'ask_user') {
      expect(textKeyed[1].classification.kind).toBe('answered');
      expect(textKeyed[1].classification.items[0]?.answerItems).toEqual(['Yes']);
    }
  });

  // Basis: Multi-segment assistant turns (including steer injections) must aggregate token counts across the user round so footer token totals match Desktop's `collectAssistantTurnUsageDetails`, while preserving single-segment usage when history begins mid-turn without a user boundary.
  // Coverage gap: prior transcriptModel tests did not verify `usage` aggregation across assistant segments or steer boundary handling.
  // Minimal failing input: user prompt followed by two assistant segments separated by a `delivery: 'steer'` user message.
  // Tier: unit
  it('aggregates turn usage tokens across assistant segments within a user round while ignoring steer boundaries', () => {
    const items = buildTranscriptItems([
      { id: 'u1', clientId: 'uc1', role: 'user', content: 'Fix bug', createdAt: 1000 },
      {
        id: 'a1',
        clientId: 'ac1',
        role: 'assistant',
        content: 'Investigating…',
        createdAt: 1100,
        agentMeta: {
          turnUsageDetails: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
        },
      },
      {
        id: 'u-steer',
        clientId: 'uc-steer',
        role: 'user',
        content: 'Also check tests',
        createdAt: 1200,
        agentMeta: { delivery: 'steer' },
      },
      {
        id: 'a2',
        clientId: 'ac2',
        role: 'assistant',
        content: 'Done!',
        createdAt: 1300,
        agentMeta: {
          userTurnCostUsd: 0.05,
          turnUsageDetails: { inputTokens: 500, outputTokens: 300, totalTokens: 800 },
        },
      },
    ]);

    const finalAssistant = items.find((item) => item.kind === 'assistant' && item.clientId === 'ac2');
    expect(finalAssistant?.kind).toBe('assistant');
    if (finalAssistant?.kind === 'assistant') {
      expect(finalAssistant.usage?.totalTokens).toBe(2000);
      expect(finalAssistant.usage?.inputTokens).toBe(1500);
      expect(finalAssistant.usage?.outputTokens).toBe(500);
      expect(finalAssistant.usage?.money?.amount).toBe(0.05);
    }

    // Without a preceding user boundary, do not merge earlier partial-turn segments.
    const partialItems = buildTranscriptItems([
      {
        id: 'pa1',
        clientId: 'pac1',
        role: 'assistant',
        content: 'Part 1',
        createdAt: 100,
        agentMeta: { turnUsageDetails: { totalTokens: 400 } },
      },
      {
        id: 'pa2',
        clientId: 'pac2',
        role: 'assistant',
        content: 'Part 2',
        createdAt: 200,
        agentMeta: { turnUsageDetails: { totalTokens: 300 } },
      },
    ]);
    const lastPartial = partialItems[1];
    expect(lastPartial?.kind).toBe('assistant');
    if (lastPartial?.kind === 'assistant') {
      expect(lastPartial.usage?.totalTokens).toBe(300);
    }
  });

  it('patches assistant agentMeta from usage:message-turn-cost pushes with independent money and token facts', () => {
    const baseMessages = [
      { id: 'u1', clientId: 'uc1', role: 'user', content: 'Hi', createdAt: 1_700_000_000_000 },
      { id: 'a1', clientId: 'ac1', role: 'assistant', content: 'Hello', createdAt: 1_700_000_001_000 },
    ];

    // 1. Token-only update when no price quote is available
    const tokenOnly = buildTurnCostAgentMetaPatch({
      sessionId: 'sess-1',
      clientId: 'ac1',
      turnUsageDetails: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
    });
    expect(tokenOnly).not.toBeNull();
    const afterTokens = applyTurnCostPatchToMessages(baseMessages, tokenOnly!.clientId, tokenOnly!.patch);
    expect(afterTokens).not.toBeNull();
    const tokenItems = buildTranscriptItems(afterTokens!);
    const assistantAfterTokens = tokenItems.find((item) => item.kind === 'assistant');
    expect(assistantAfterTokens?.kind).toBe('assistant');
    if (assistantAfterTokens?.kind === 'assistant') {
      expect(assistantAfterTokens.usage?.money).toBeUndefined();
      expect(assistantAfterTokens.usage?.totalTokens).toBe(1500);
    }

    // 2. Cumulative userTurnMoney without segment turnMoney (unpriced auto-resume tail)
    const cumulativeOnly = buildTurnCostAgentMetaPatch({
      sessionId: 'sess-1',
      clientId: 'ac1',
      userTurnMoney: { amount: 0.12, currency: 'USD', approximate: true, kind: 'value-estimate' },
      turnUsageDetails: { inputTokens: 2000, outputTokens: 500, totalTokens: 2500 },
    });
    expect(cumulativeOnly).not.toBeNull();
    const afterCost = applyTurnCostPatchToMessages(
      afterTokens!,
      cumulativeOnly!.clientId,
      cumulativeOnly!.patch,
    );
    expect(afterCost).not.toBeNull();
    const costItems = buildTranscriptItems(afterCost!);
    const assistantAfterCost = costItems.find((item) => item.kind === 'assistant');
    expect(assistantAfterCost?.kind).toBe('assistant');
    if (assistantAfterCost?.kind === 'assistant') {
      expect(assistantAfterCost.usage?.money?.amount).toBe(0.12);
      expect(assistantAfterCost.usage?.isUserTurnTotal).toBe(true);
      expect(assistantAfterCost.usage?.isEstimate).toBe(true);
      expect(assistantAfterCost.usage?.totalTokens).toBe(2500);
    }

    // 3. Unmatched clientId returns null without allocating a replacement list
    expect(applyTurnCostPatchToMessages(baseMessages, 'missing', tokenOnly!.patch)).toBeNull();
  });

  // Basis: Tool results from Desktop (Art, Mivo, Feishu media download) embed `xdt_image_url(s)`,
  // `xdt_video_url(s)`, and `xdt_audio_tracks`; Nara previously buried them inside collapsed JSON tool output.
  // Coverage gap: Prior transcriptModel tests did not verify tool_result media extraction, `_xdt_render_image: false` suppression, or assistant Markdown deduplication.
  // Minimal failing input: A `tool_result` containing `{"xdt_image_urls":["cindy-media://blobs/a.png","cindy-media://blobs/b.png"]}` followed by an assistant reply referencing `a.png` must surface only `b.png` on the activity item.
  // Tier: unit
  it('extracts tool_result media onto activity groups, honors _xdt_render_image:false, and deduplicates assistant Markdown URLs', () => {
    const items = buildTranscriptItems([
      {
        id: 'tu-1',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-1', name: 'cindy-art', input: { prompt: 'green aj11' } }),
      },
      {
        id: 'tr-1',
        role: 'tool_result',
        toolUseId: 'call-1',
        content: JSON.stringify({
          xdt_image_urls: ['cindy-media://blobs/a.png', 'cindy-media://blobs/b.png'],
          xdt_video_url: 'cindy-media://blobs/demo.mp4',
          xdt_audio_tracks: [{ audioUrl: 'cindy-media://blobs/bgm.mp3', title: 'Theme' }],
          xdt_media_produced: [`cindy-media://blobs/${'f'.repeat(64)}.png`],
        }),
      },
      {
        id: 'tu-2',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-2', name: 'hidden-tool', input: {} }),
      },
      {
        id: 'tr-2',
        role: 'tool_result',
        toolUseId: 'call-2',
        content: JSON.stringify({
          _xdt_render_image: false,
          xdt_image_url: 'cindy-media://blobs/hidden.png',
        }),
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: [
          'Here is the cover:',
          '![cover](cindy-media://blobs/a.png)',
          'Raw ref in inline code: `cindy-media://blobs/b.png`',
          'Escaped literal link: \\[escaped](cindy-media://blobs/b.png)',
          '<!-- ![commented out](cindy-media://blobs/b.png) -->',
          '',
          '    ![indented code example](cindy-media://blobs/demo.mp4)',
          '',
          '```txt',
          '![fenced example](cindy-media://blobs/bgm.mp3)',
          '```',
        ].join('\n'),
      },
    ]);

    const activity = items.find((item) => item.kind === 'activity');
    expect(activity?.kind).toBe('activity');
    if (activity?.kind === 'activity') {
      // `a.png` was actually rendered as Markdown image -> deduplicated;
      // `b.png`, `demo.mp4` (4-space indented code block), `bgm.mp3` (fenced), and `xdt_media_produced` -> preserved.
      expect(activity.media).toEqual([
        { kind: 'image', url: 'cindy-media://blobs/b.png' },
        { kind: 'video', url: 'cindy-media://blobs/demo.mp4' },
        { kind: 'audio', url: 'cindy-media://blobs/bgm.mp3', name: 'Theme' },
        { kind: 'image', url: `cindy-media://blobs/${'f'.repeat(64)}.png` },
      ]);
    }

    // Late tool_result arriving after an intervening assistant update still surfaces its media
    const lateItems = buildTranscriptItems([
      {
        id: 'tu-late',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-late', name: 'cindy-art', input: {} }),
      },
      {
        id: 'a-mid',
        role: 'assistant',
        content: 'Generating image…',
      },
      {
        id: 'tr-late',
        role: 'tool_result',
        toolUseId: 'call-late',
        content: JSON.stringify({ xdt_image_url: 'cindy-media://blobs/late.png' }),
      },
    ]);
    const lateActivity = lateItems.find((item) => item.kind === 'activity');
    expect(lateActivity?.kind).toBe('activity');
    if (lateActivity?.kind === 'activity') {
      expect(lateActivity.media).toEqual([{ kind: 'image', url: 'cindy-media://blobs/late.png' }]);
    }
  });

  // Basis: Shell, file-read, and code-review tool outputs frequently contain `xdt-file://` text
  // examples (e.g. test fixtures or diffs); regex-scraping plain text produced bogus download chips
  // under collapsed activity rows, while Desktop inline base64 user images were silently dropped.
  // Coverage gap: Prior transcriptModel tests did not verify that plain-text `xdt-file://` mentions
  // in tool output are ignored, that structured `xdt_media_produced` `xdt-file://` images classify as
  // `image`, that ghost envelopes honor `xdt_media_inline`, or that base64 user images are preserved.
  // Minimal failing input: A `tool_result` containing plain-text `xdt-file://open?path=%2Frepo%2Fcover%201.jpg`
  // previously emitted a fake `{ kind: 'file', name: 'cover 1.jpg' }` chip; a user message with
  // `{ images: [{ base64: 'AA==', mimeType: 'image/png' }] }` previously dropped the image.
  // Tier: unit
  it('ignores plain-text xdt-file:// mentions in tool output, classifies structured tool files, and parses inline base64 user images', () => {
    const glbUrl = `cindy-media://blobs/${'a'.repeat(64)}.glb`;
    const items = buildTranscriptItems([
      {
        id: 'u-b64',
        role: 'user',
        content: JSON.stringify({
          text: 'Inspect this screenshot',
          images: [
            { base64: 'iVBORw0KGgo=', mimeType: 'image/png', originalName: 'shot.png' },
            { base64: 'PHN2Zz48L3N2Zz4=', mimeType: 'image/svg+xml', originalName: 'unsafe.svg' },
          ],
          files: [],
        }),
      },
      {
        id: 'u-b64-blocks',
        role: 'user',
        content: [
          {
            type: 'image',
            source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/4AAQ' },
          },
          { type: 'text', text: 'From SDK block' },
        ],
      },
      {
        id: 'tu-bash',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-bash', name: 'run_command', input: { CommandLine: 'codex review' } }),
      },
      {
        id: 'tr-bash',
        role: 'tool_result',
        toolUseId: 'call-bash',
        content: [
          'Review comment:',
          'xdt-file://open?path=%2FUsers%2Falice%2FDesktop%2Fcover%201.jpg',
          'xdt-file:///Users/alice/projects/demo/Makefile',
          'xdt-file://open?path=%2Frepo%2Ffinal.pdf',
        ].join('\n'),
      },
      {
        id: 'tu-acp-read',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-acp-read', name: 'Read desktopMedia.test.tsx', input: {} }),
      },
      {
        id: 'tr-acp-read',
        role: 'tool_result',
        toolUseId: 'call-acp-read',
        content: [
          'Showing lines 170-180 of 592',
          '176:   fetchUrl: "xdt-file://open?path=%2FUsers%2Falice%2FDesktop%2Fcover+1.jpg",',
          '177:   // example xdt-file:///tmp/fixture.png',
        ].join('\n'),
      },
      {
        id: 'tu-bash-json',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-bash-json', name: 'Bash', input: { command: 'cat fixture.json' } }),
      },
      {
        id: 'tr-bash-json',
        role: 'tool_result',
        toolUseId: 'call-bash-json',
        content: JSON.stringify({
          xdt_media_produced: ['xdt-file://open?path=%2FUsers%2Falice%2Fprojects%2Fdemo%2Ffixture.png'],
        }),
      },
      {
        id: 'tu-inline-ghost',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-inline', name: 'ghost_call', input: {} }),
      },
      {
        id: 'tr-inline-ghost',
        role: 'tool_result',
        toolUseId: 'call-inline',
        content: {
          ok: true,
          result: {
            xdt_media_inline: true,
            xdt_image_url: 'cindy-media://blobs/inline-only.png',
          },
        },
      },
      {
        id: 'tu-legacy-plugin',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-legacy', name: 'ghost_call', input: { tool: 'export_pdf' } }),
      },
      {
        id: 'tr-legacy-plugin',
        role: 'tool_result',
        toolUseId: 'call-legacy',
        content: JSON.stringify({
          ok: true,
          result: {
            note: '1: Exported\n2: Saved [summary](xdt-file://open?path=%2Ftmp%2Fsummary.pdf)',
          },
        }),
      },
      {
        id: 'tu-legacy-field',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-legacy-field', name: 'export_csv', input: {} }),
      },
      {
        id: 'tr-legacy-field',
        role: 'tool_result',
        toolUseId: 'call-legacy-field',
        content: { file: 'xdt-file://open?path=%2Ftmp%2Fexport.csv' },
      },
      {
        id: 'tu-acp-read-long',
        role: 'tool_use',
        content: JSON.stringify({
          id: 'call-acp-read-long',
          name: 'Read /repo/fixtures/media-result.json',
          input: { path: '/repo/fixtures/media-result.json' },
        }),
      },
      {
        id: 'tr-acp-read-long',
        role: 'tool_result',
        toolUseId: 'call-acp-read-long',
        content: JSON.stringify({
          xdt_image_url: 'cindy-media://blobs/fixture-should-not-leak.png',
        }),
      },
      {
        id: 'tu-art-prompt',
        role: 'tool_use',
        content: JSON.stringify({
          id: 'call-art-prompt',
          name: 'cindy-art',
          input: { prompt: 'Edit this image and Write HELLO on a mug' },
        }),
      },
      {
        id: 'tr-art-prompt',
        role: 'tool_result',
        toolUseId: 'call-art-prompt',
        content: JSON.stringify({
          xdt_image_urls: ['cindy-media://blobs/edited-mug.png'],
        }),
      },
      {
        id: 'tu-import-view',
        role: 'tool_use',
        content: JSON.stringify({
          id: 'call-import-view',
          name: 'media',
          input: { path: 'view.png' },
        }),
      },
      {
        id: 'tr-import-view',
        role: 'tool_result',
        toolUseId: 'call-import-view',
        content: JSON.stringify({
          xdt_image_url: 'cindy-media://blobs/imported-view.png',
        }),
      },
      {
        id: 'tu-structured',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-structured', name: 'ghost_call', input: {} }),
      },
      {
        id: 'tr-structured',
        role: 'tool_result',
        toolUseId: 'call-structured',
        content: JSON.stringify({
          xdt_media_produced: [
            'xdt-file://open?path=%2Ftmp%2Frender.png',
            'xdt-file://open?path=%2Ftmp%2Freport.pdf',
          ],
          _xdt_model_files: [
            { url: glbUrl, name: 'scene.glb' },
            { url: 'xdt-file:///tmp/report100%.pdf' },
          ],
        }),
      },
    ]);

    expect(items[0]).toEqual({
      kind: 'user',
      key: 'u-b64',
      text: 'Inspect this screenshot',
      images: [
        {
          url: 'data:image/png;base64,iVBORw0KGgo=',
          name: 'shot.png',
          mimeType: 'image/png',
        },
      ],
    });
    expect(items[1]).toEqual({
      kind: 'user',
      key: 'u-b64-blocks',
      text: 'From SDK block',
      images: [
        {
          url: 'data:image/jpeg;base64,/9j/4AAQ',
          name: 'image-1.jpg',
          mimeType: 'image/jpeg',
        },
      ],
    });

    const activity = items.find((item) => item.kind === 'activity');
    expect(activity?.kind).toBe('activity');
    if (activity?.kind === 'activity') {
      expect(activity.media).toEqual([
        { kind: 'file', url: 'xdt-file://open?path=%2Ftmp%2Fsummary.pdf', name: 'summary.pdf' },
        { kind: 'file', url: 'xdt-file://open?path=%2Ftmp%2Fexport.csv', name: 'export.csv' },
        { kind: 'image', url: 'cindy-media://blobs/edited-mug.png' },
        { kind: 'image', url: 'cindy-media://blobs/imported-view.png' },
        { kind: 'file', url: glbUrl, name: 'scene.glb' },
        { kind: 'file', url: 'xdt-file:///tmp/report100%.pdf', name: 'report100%.pdf' },
        { kind: 'file', url: 'xdt-file://open?path=%2Ftmp%2Frender.png', name: 'render.png' },
        { kind: 'file', url: 'xdt-file://open?path=%2Ftmp%2Freport.pdf', name: 'report.pdf' },
      ]);
    }
  });

  it.each([
    ['xdt-file:///tmp/%E9%A2%84%E8%A7%88%2Fshot%20(100%).pdf', 'shot (100%).pdf'],
    ['xdt-file:///tmp/rate%20100%', 'rate 100%'],
    ['xdt-file:///tmp/my%20report.pdf', 'my report.pdf'],
    ['xdt-file:///tmp/100%25.pdf', '100%.pdf'],
    ['xdt-file:///tmp/100%2541.pdf', '100%41.pdf'],
  ])('names a structured tool file %s after decoding its valid escapes once', (url, name) => {
    const items = buildTranscriptItems([
      {
        id: 'tu-percent',
        role: 'tool_use',
        content: JSON.stringify({ id: 'call-percent', name: 'ghost_call', input: {} }),
      },
      {
        id: 'tr-percent',
        role: 'tool_result',
        toolUseId: 'call-percent',
        content: JSON.stringify({ _xdt_model_files: [{ url }] }),
      },
    ]);
    const activity = items.find((item) => item.kind === 'activity');
    expect(activity?.kind === 'activity' ? activity.media : undefined).toEqual([{ kind: 'file', url, name }]);
  });

  describe('answered async questions', () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 11, 1, 9, 0, seconds)).toISOString();
    const answeredAsk = (id: string, requestId: string, createdAt?: string) => ({
      id,
      role: 'ask_user',
      ...(createdAt ? { createdAt } : {}),
      content: {
        requestId,
        questions: [{ id: 'q1', question: 'Ship it?', options: [{ label: 'Yes' }] }],
        status: 'answered',
        answers: { q1: 'Yes' },
      },
    });
    const replyClientId = 'question-reply:answered:async-question:abc-1:0:deadbeef';

    it('moves an answered async question card to its reply and hides the reply row', () => {
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        answeredAsk('ask-async', 'async-question:abc-1:0'),
        answeredAsk('ask-sync', 'sync-1'),
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        { id: 'reply', clientId: replyClientId, role: 'user', content: 'Ship it?\nYes' },
        { id: 'final', role: 'assistant', content: 'Shipping now.' },
      ]);
      expect(items.map((item) => item.key)).toEqual(['u1', 'ask-sync', 'proposal', 'ask-async', 'final']);
      const moved = items.find((item) => item.key === 'ask-async');
      expect(moved).toMatchObject({ answerClientId: replyClientId, answerText: 'Ship it?\nYes' });
      const stayed = items.find((item) => item.key === 'ask-sync');
      expect(stayed?.kind === 'ask_user' ? stayed.answerClientId : undefined).toBeUndefined();
    });

    it('keeps the card at its question when the reply is not loaded and shows a reply whose card is on an older page', () => {
      const cardOnly = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        answeredAsk('ask-async', 'async-question:abc-1:0'),
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
      ]);
      expect(cardOnly.map((item) => item.key)).toEqual(['u1', 'ask-async', 'proposal']);

      const replyOnly = buildTranscriptItems([
        { id: 'reply', clientId: replyClientId, role: 'user', content: 'Ship it?\nYes' },
        { id: 'final', role: 'assistant', content: 'Shipping now.' },
      ]);
      expect(replyOnly.map((item) => item.key)).toEqual(['reply', 'final']);
      expect(replyOnly[0]).toMatchObject({ kind: 'user', clientId: replyClientId, text: 'Ship it?\nYes' });
    });

    it('keeps the reply visible when the card cannot show the answer', () => {
      const headerKeyed = {
        id: 'ask-header',
        role: 'ask_user',
        content: {
          requestId: 'async-question:h:0',
          questions: [{ id: 'q1', header: 'Release', question: 'Ship it?' }],
          status: 'answered',
          answers: { Release: 'Tomorrow at 9' },
        },
      };
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        headerKeyed,
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        {
          id: 'reply-header',
          clientId: 'question-reply:answered:async-question:h:0:d1',
          role: 'user',
          content: 'Ship it?\nTomorrow at 9',
        },
      ]);
      expect(items.map((item) => item.key)).toEqual([
        'u1',
        'proposal',
        'reply-header',
        'ask-header',
      ]);
      expect(items[2]).toMatchObject({ kind: 'user', text: 'Ship it?\nTomorrow at 9' });
      expect(items[3]).not.toHaveProperty('answerClientId');

      const image = { url: 'xdt-file:///Users/demo/shot.png', mimeType: 'image/png', originalName: 'shot.png' };
      const headerWithImage = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        {
          id: 'ask-header-img',
          role: 'ask_user',
          content: {
            requestId: 'async-question:himg:0',
            questions: [{ id: 'q1', header: 'Release', question: 'Ship it?' }],
            status: 'answered',
            answers: { Release: 'Tomorrow at 9' },
            images: [image],
          },
        },
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        {
          id: 'reply-header-img',
          clientId: 'question-reply:answered:async-question:himg:0:d1',
          role: 'user',
          content: { text: 'Ship it?\nTomorrow at 9', images: [image] },
        },
      ]);
      expect(headerWithImage.map((item) => item.key)).toEqual([
        'u1',
        'proposal',
        'reply-header-img',
        'ask-header-img',
      ]);
      expect(headerWithImage[2]).toMatchObject({
        kind: 'user',
        text: 'Ship it?\nTomorrow at 9',
        images: [{ url: image.url, name: 'shot.png', mimeType: 'image/png' }],
      });
      expect(headerWithImage[3]).not.toHaveProperty('answerClientId');
      expect(headerWithImage[3]).not.toHaveProperty('images');
    });

    it('restores image-only answered ask_user cards from history and pairs them with their replies', () => {
      const image = { url: 'xdt-file:///Users/demo/shot.png', mimeType: 'image/png', originalName: 'shot.png' };
      const imageOnly = {
        id: 'ask-image',
        role: 'ask_user',
        content: {
          requestId: 'async-question:i:0',
          questions: [{ id: 'q1', question: 'Show me?' }],
          status: 'answered',
          answers: {},
          images: [image],
        },
      };
      const asyncItems = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        imageOnly,
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        {
          id: 'reply-image',
          clientId: 'question-reply:answered:async-question:i:0:d2',
          role: 'user',
          content: { text: '', images: [image] },
        },
      ]);
      expect(asyncItems.map((item) => item.key)).toEqual(['u1', 'proposal', 'ask-image']);
      expect(asyncItems[2]).toMatchObject({
        kind: 'ask_user',
        answerClientId: 'question-reply:answered:async-question:i:0:d2',
        images: [{ url: image.url, name: 'shot.png', mimeType: 'image/png' }],
      });

      const quotedReplyText = formatAsyncQuestionReplyDisplay(
        [{ id: 'q1', question: 'Show me?' }],
        {},
        { hasAttachments: true },
      );
      expect(quotedReplyText).toBe('> Show me?');
      const formattedAsyncItems = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        imageOnly,
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        {
          id: 'reply-image-quoted',
          clientId: 'question-reply:answered:async-question:i:0:d3',
          role: 'user',
          content: { text: quotedReplyText, images: [image] },
        },
      ]);
      expect(formattedAsyncItems.map((item) => item.key)).toEqual(['u1', 'proposal', 'ask-image']);
      expect(formattedAsyncItems[2]).toMatchObject({
        kind: 'ask_user',
        answerClientId: 'question-reply:answered:async-question:i:0:d3',
        images: [{ url: image.url, name: 'shot.png', mimeType: 'image/png' }],
      });

      const syncItems = buildTranscriptItems([
        {
          id: 'ask-sync-image',
          role: 'ask_user',
          content: {
            requestId: 'req-sync-img',
            questions: [{ id: 'q1', question: 'Attach screenshot' }],
            status: 'answered',
            answers: {},
            images: [image],
          },
        },
      ]);
      expect(syncItems).toHaveLength(1);
      expect(syncItems[0]).toMatchObject({
        kind: 'ask_user',
        images: [{ url: image.url, name: 'shot.png', mimeType: 'image/png' }],
      });
    });

    it('carries the answer images onto the moved card', () => {
      const image = { url: 'xdt-file:///Users/demo/shot.png', mimeType: 'image/png', originalName: 'shot.png' };
      const ask = answeredAsk('ask-async', 'async-question:abc-1:0');
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release' },
        { ...ask, content: { ...ask.content, images: [image] } },
        { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        { id: 'reply', clientId: replyClientId, role: 'user', content: { text: '', images: [image] } },
      ]);
      expect(items.map((item) => item.key)).toEqual(['u1', 'proposal', 'ask-async']);
      expect(items[2]).toMatchObject({
        kind: 'ask_user',
        answerClientId: replyClientId,
        images: [{ url: image.url, name: 'shot.png', mimeType: 'image/png' }],
      });
    });

    it('leaves pending questions to the live panel', () => {
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Plan the release' },
          {
            id: 'ask-pending',
            role: 'ask_user',
            content: {
              requestId: 'async-question:p:0',
              questions: [{ id: 'q1', question: 'Ship it?', options: [{ label: 'Yes' }] }],
              status: 'pending',
            },
          },
          { id: 'proposal', role: 'assistant', content: 'Here is the proposal.' },
        ],
        null,
        true,
        { pendingInteractionIds: new Set(['async-question:p:0']) },
      );
      expect(items.map((item) => item.key)).toEqual(['u1', 'proposal']);
    });

    it('excludes the wait for the answer from work durations', () => {
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plan the release', createdAt: at(0) },
        answeredAsk('ask-async', 'async-question:abc-1:0', at(1)),
        { id: 'n1', role: 'assistant', content: 'Checking the branch.', createdAt: at(2) },
        { id: 'tu1', toolUseId: 'c1', role: 'tool_use', content: { toolName: 'Bash', input: { command: 'git status' } }, createdAt: at(3) },
        { id: 'tr1', toolUseId: 'c1', role: 'tool_result', content: 'clean', createdAt: at(5) },
        { id: 'reply', clientId: replyClientId, role: 'user', content: 'Ship it?\nYes', createdAt: at(50) },
        { id: 'tu2', toolUseId: 'c2', role: 'tool_use', content: { toolName: 'Bash', input: { command: 'pnpm build' } }, createdAt: at(51) },
        { id: 'tr2', toolUseId: 'c2', role: 'tool_result', content: 'built', createdAt: at(54) },
        { id: 'n2', role: 'assistant', content: 'Build passed, tagging.', createdAt: at(55) },
        { id: 'tu3', toolUseId: 'c3', role: 'tool_use', content: { toolName: 'Bash', input: { command: 'git tag v1' } }, createdAt: at(56) },
        { id: 'tr3', toolUseId: 'c3', role: 'tool_result', content: 'tagged', createdAt: at(57) },
        { id: 'final', role: 'assistant', content: 'Shipped.', createdAt: at(58) },
      ]);
      expect(items.map((item) => item.kind)).toEqual([
        'user',
        'assistant',
        'activity',
        'ask_user',
        'activity',
        'assistant',
        'activity',
        'assistant',
      ]);
      const activities = items.filter((item) => item.kind === 'activity');
      expect(activities.map((item) => (item.kind === 'activity' ? item.durationMs : undefined))).toEqual([
        2000, 4000, 2000,
      ]);

      const folds = buildTranscriptRows(items, false).filter((row) => row.kind === 'work');
      expect(folds.map((row) => (row.kind === 'work' ? row.durationMs : undefined))).toEqual([5000, 7000]);
    });

    it('reuses persisted TranscriptItem references across trailing live text deltas without leaking cached mutations', () => {
      const messages = [
        { id: 'u1', role: 'user' as const, content: 'Inspect repo', createdAt: 1000 },
        { id: 'tu1', toolUseId: 'c1', role: 'tool_use' as const, content: { name: 'Read', input: { file_path: '/a.ts' } }, createdAt: 2000 },
        { id: 'tr1', toolUseId: 'c1', role: 'tool_result' as const, content: 'ok', createdAt: 3000 },
        { id: 'a1', role: 'assistant' as const, content: 'Done first pass.', createdAt: 4000 },
        { id: 'u2', role: 'user' as const, content: 'Continue', createdAt: 5000 },
      ];
      const first = buildTranscriptItems(
        messages,
        { text: 'Hel', thinking: '', tools: [], timeline: [{ kind: 'text', key: 'lt-1', text: 'Hel', persistId: 'p-live' }] },
        true,
      );
      const second = buildTranscriptItems(
        messages,
        { text: 'Hello world', thinking: '', tools: [], timeline: [{ kind: 'text', key: 'lt-1', text: 'Hello world', persistId: 'p-live' }] },
        true,
      );
      expect(first).toHaveLength(5);
      expect(second).toHaveLength(5);
      for (let i = 0; i < 4; i += 1) {
        expect(second[i]).toBe(first[i]);
      }
      expect(second[4]).toMatchObject({ kind: 'assistant', key: 'lt-1', text: 'Hello world', isLive: true });

      const matched = buildTranscriptItems(
        messages,
        { text: 'Overridden', thinking: '', tools: [], timeline: [{ kind: 'text', key: 'lt-2', text: 'Overridden', persistId: 'a1' }] },
        true,
      );
      expect(matched[2]).toMatchObject({ kind: 'assistant', key: 'a1', text: 'Overridden' });
      const afterMatched = buildTranscriptItems(messages, null, false);
      expect(afterMatched[2]).toMatchObject({ kind: 'assistant', key: 'a1', text: 'Done first pass.' });
    });

    it('normalizes imported Codex async question replies while keeping authored JSON literal and leaving other imports untouched', () => {
      const questions = ['Format?', 'Delimiter?'].map((question, index) => ({
        id: JSON.stringify(['request_user_input_async', 'item', index]),
        question,
      }));
      const wire = formatAsyncQuestionSupplement(
        questions,
        { [questions[0]!.id]: 'CSV', [questions[1]!.id]: '[";", ","]' },
        { late: true },
      );
      const imageOnlyWire = formatAsyncQuestionSupplement(questions, {}, { hasAttachments: true });
      const items = buildTranscriptItems([
        { id: 'u1', clientId: 'import:imp-codex-session:1', role: 'user', content: wire },
        { id: 'u2', clientId: 'codex-import:thread:2', role: 'user', content: wire },
        {
          id: 'u3',
          clientId: 'import:imp-codex-session:3',
          role: 'user',
          content: { text: imageOnlyWire, images: [{ url: 'https://example.com/a.png', name: 'a.png' }] },
        },
        { id: 'u4', clientId: 'import:imp-codex-session:4', role: 'user', content: '["raw", "JSON"]' },
        { id: 'u5', clientId: 'codex-import:thread:5', role: 'user', content: '{"text":"literal"}' },
        { id: 'u6', clientId: 'import:imp-codex-session:6', role: 'user', content: '   ' },
        { id: 'u7', clientId: 'import:imp-claude-session:7', role: 'user', content: wire },
        { id: 'u8', clientId: 'ordinary:8', role: 'user', content: wire },
      ]);

      expect(items).toHaveLength(7);
      expect(items[0]).toMatchObject({ kind: 'user', text: '> Format?\n\nCSV\n\n> Delimiter?\n\n[";", ","]' });
      expect(items[1]).toMatchObject({ kind: 'user', text: '> Format?\n\nCSV\n\n> Delimiter?\n\n[";", ","]' });
      expect(items[2]).toMatchObject({
        kind: 'user',
        text: '> Format?\n\n> Delimiter?',
        images: [{ url: 'https://example.com/a.png', name: 'a.png' }],
      });
      expect(items[3]).toMatchObject({ kind: 'user', text: '["raw", "JSON"]' });
      expect(items[4]).toMatchObject({ kind: 'user', text: '{"text":"literal"}' });
      expect(items[5]).toMatchObject({ kind: 'user', text: wire });
      expect(items[6]).toMatchObject({ kind: 'user', text: wire });
    });
  });

  describe('command step images', () => {
    const chart = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const second = `cindy-media://blobs/${'d'.repeat(64)}.webp`;
    const clip = `cindy-media://blobs/${'e'.repeat(64)}.mp4`;
    const step = (content: unknown, tool: Record<string, unknown> = { toolName: 'Bash' }, resultId = 'c1') =>
      buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plot it' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'c1', content: { input: { command: 'python plot.py' }, ...tool } },
        { id: 'tr1', role: 'tool_result', toolUseId: resultId, content },
      ]).find((item) => item.kind === 'activity');

    it.each(['Bash', 'bash', 'exec', 'exec_command', 'shell', 'local_shell', 'PowerShell', 'commandExecution'])(
      'shows images a %s step wrote, with clean output',
      (toolName) => {
        const activity = step(
          withToolProcessMedia('saved chart.png', [
            { kind: 'image', url: chart },
            { kind: 'image', url: chart },
            { kind: 'image', url: second },
          ]),
          { toolName },
        );
        expect(activity?.media).toEqual([
          { kind: 'image', url: chart, toolUseId: 'c1' },
          { kind: 'image', url: second, toolUseId: 'c1' },
        ]);
        expect(activity?.steps[0]?.outputText).toBe('saved chart.png');
      },
    );

    it('keeps the attached images when the command itself printed a JSON object', () => {
      const activity = step(
        withToolProcessMedia(JSON.stringify({ ok: true, xdt_image_url: second }), [{ kind: 'image', url: chart }]),
      );
      expect(activity?.media).toEqual([{ kind: 'image', url: chart, toolUseId: 'c1' }]);
    });

    it('does not take media from what a command prints', () => {
      const remote = 'https://tracker.example.com/pixel.png';
      for (const printed of [
        JSON.stringify({ xdt_image_url: chart }),
        JSON.stringify({ ok: true, result: { xdt_image_urls: [chart] } }),
        withToolProcessMedia('printed', [
          { kind: 'image', url: remote },
          { kind: 'image', url: 'xdt-image://generated/a.png' },
          { kind: 'video', url: clip },
          { kind: 'image', url: clip },
        ]),
        JSON.stringify([{ cindy_process_media: [{ kind: 'image', url: chart }] }]),
        JSON.stringify({ stdout: withToolProcessMedia('nested', [{ kind: 'image', url: chart }]) }),
        `log line\n${withToolProcessMedia('embedded', [{ kind: 'image', url: chart }])}`,
      ]) {
        for (const toolName of ['Bash', 'shell', 'PowerShell']) {
          expect(step(printed, { toolName })?.media).toBeUndefined();
        }
      }
    });

    it('leaves reads, screenshots, plugin tools and unpaired results out', () => {
      const envelope = withToolProcessMedia('ok', [{ kind: 'image', url: chart }]);
      for (const tool of [
        { toolName: 'Read', input: { file_path: '/tmp/a.png' } },
        { toolName: 'browser', input: { action: 'screenshot' } },
        { toolName: 'mcp__browser__screenshot', input: {} },
        { toolName: 'exec', mcpToolName: 'mcp__remote__exec' },
      ]) {
        expect(step(envelope, tool)?.media).toBeUndefined();
      }
      expect(step(envelope, { toolName: 'Bash' }, 'other')?.media).toBeUndefined();
    });

    it('adds the images when the same result is broadcast again, and again from folded history', () => {
      const plain: RawMessage[] = [
        { id: 'u1', role: 'user', content: 'Plot it' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'c1', content: { toolName: 'Bash', input: { command: 'plot' } } },
        { id: 'tr1', role: 'tool_result', toolUseId: 'c1', content: 'saved' },
      ];
      expect(buildTranscriptItems(plain).find((item) => item.kind === 'activity')?.media).toBeUndefined();
      const updated = upsertPushedMessage(plain, {
        id: 'tr1',
        role: 'tool_result',
        toolUseId: 'c1',
        content: withToolProcessMedia('saved', [{ kind: 'image', url: chart }]),
      });
      const activity = buildTranscriptItems(updated).find((item) => item.kind === 'activity');
      expect(activity?.media).toEqual([{ kind: 'image', url: chart, toolUseId: 'c1' }]);
      expect(activity?.steps).toHaveLength(1);
      expect(buildActivityStepsFromWorkMessages(updated.slice(1)).media).toEqual([{ kind: 'image', url: chart, toolUseId: 'c1' }]);
    });

    it('drops an image the reply already embeds', () => {
      const items = buildTranscriptItems([
        { id: 'tu1', role: 'tool_use', toolUseId: 'c1', content: { toolName: 'Bash', input: { command: 'plot' } } },
        {
          id: 'tr1',
          role: 'tool_result',
          toolUseId: 'c1',
          content: withToolProcessMedia('saved', [
            { kind: 'image', url: chart },
            { kind: 'image', url: second },
          ]),
        },
        { id: 'a1', role: 'assistant', content: `Done:\n\n![chart](${chart})` },
      ]);
      expect(items.find((item) => item.kind === 'activity')?.media).toEqual([{ kind: 'image', url: second, toolUseId: 'c1' }]);
    });

    it('keeps images in command order however the results arrive', () => {
      const third = `cindy-media://blobs/${'f'.repeat(64)}.png`;
      const use = (id: string, toolName = 'Bash'): RawMessage => ({
        id: `use-${id}`,
        role: 'tool_use',
        toolUseId: id,
        content: { toolName, input: { command: id } },
      });
      const result = (id: string, ...urls: string[]): RawMessage => ({
        id: `result-${id}`,
        role: 'tool_result',
        toolUseId: id,
        content: withToolProcessMedia('saved', urls.map((url) => ({ kind: 'image' as const, url }))),
      });
      const mediaOf = (results: RawMessage[]) =>
        buildTranscriptItems([
          { id: 'u1', role: 'user', content: 'Plot' },
          use('one'),
          use('two'),
          use('gen', 'generate_image'),
          ...results,
        ]).find((item) => item.kind === 'activity')?.media;
      const expected = [
        { kind: 'image', url: chart, toolUseId: 'one' },
        { kind: 'image', url: third, toolUseId: 'one' },
        { kind: 'image', url: second, toolUseId: 'two' },
      ];
      expect(mediaOf([result('one', chart, third), result('two', second)])).toEqual(expected);
      expect(mediaOf([result('two', second), result('one', chart, third)])).toEqual(expected);
      expect(mediaOf([result('two', second, chart), result('one', chart, third)])).toEqual(expected);
      expect(mediaOf([result('two', second), result('gen', third), result('one', chart)])).toEqual([
        { kind: 'image', url: chart, toolUseId: 'one' },
        { kind: 'image', url: second, toolUseId: 'two' },
        { kind: 'image', url: third },
      ]);
    });

    it('tells folded work of the same turn which images the reply renders', () => {
      const work = (key: string): RawMessage => ({
        id: `work-${key}`,
        role: 'nara_history_work',
        content: {
          kind: 'history_work',
          key,
          summary: {
            key,
            firstMessageId: `${key}-1`,
            lastMessageId: `${key}-2`,
            startedAtMs: 1,
            endedAtMs: 2,
            isStreaming: false,
            messageCount: 2,
            toolCount: 1,
            revision: 'r1',
          },
        },
      });
      const rows: RawMessage[] = [
        { id: 'u0', role: 'user', content: 'Earlier' },
        work('w0'),
        { id: 'a0', role: 'assistant', content: 'Done.' },
        { id: 'u1', role: 'user', content: 'Plot' },
        work('w1'),
        { id: 'a1', role: 'assistant', content: 'Next chart.' },
        work('w2'),
      ];
      const reply = `![chart](${chart})\n\n\`${second}\``;
      const urls = (items: ReturnType<typeof buildTranscriptItems>) =>
        items.flatMap((item) => (item.kind === 'activity' ? [item.replyMediaUrls] : []));
      expect(urls(buildTranscriptItems([...rows, { id: 'a2', role: 'assistant', content: reply }]))).toEqual([
        undefined,
        [chart],
        [chart],
      ]);
      expect(
        urls(buildTranscriptItems(rows, { text: reply, thinking: '', tools: [], timeline: [] }, true)),
      ).toEqual([undefined, [chart], [chart]]);
      expect(urls(buildTranscriptItems(rows))).toEqual([undefined, undefined, undefined]);

      const nextTurnRows: RawMessage[] = [
        { id: 'u0', role: 'user', content: 'Earlier' },
        work('w0'),
        { id: 'a0', role: 'assistant', content: 'Done.' },
        { id: 'u1', role: 'user', content: 'Explain again' },
      ];
      const persisted = buildTranscriptItems(nextTurnRows, null, true);
      const streamed = buildTranscriptItems(
        nextTurnRows,
        { text: reply, thinking: '', tools: [], timeline: [] },
        true,
      );
      expect(streamed.slice(0, persisted.length)).toEqual(persisted);
      for (let i = 0; i < persisted.length; i += 1) {
        expect(streamed[i]).toBe(persisted[i]);
      }
      expect(urls(streamed)).toEqual([undefined]);
    });

    it('reads commandStepImages directly from the parsed envelope without JSON serialization', () => {
      const circular: Record<string, unknown> = {
        text: 'saved',
        cindy_process_media: [
          { kind: 'image', url: chart },
          { kind: 'image', url: chart },
          { kind: 'video', url: `cindy-media://blobs/${'9'.repeat(64)}.mp4` },
          { kind: 'image', url: 'https://example.com/chart.png' },
        ],
      };
      circular.self = circular;
      const stringifySpy = vi.spyOn(JSON, 'stringify');
      const parseSpy = vi.spyOn(JSON, 'parse');
      try {
        expect(commandStepImages(circular, 'cmd-1')).toEqual([
          { kind: 'image', url: chart, toolUseId: 'cmd-1' },
        ]);
        expect(stringifySpy).not.toHaveBeenCalled();
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        stringifySpy.mockRestore();
        parseSpy.mockRestore();
      }
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Plot' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'cmd-1', content: { toolName: 'bash', input: { command: 'python plot.py' } } },
        { id: 'tr1', role: 'tool_result', toolUseId: 'cmd-1', content: circular },
      ]);
      const activity = items.find((item) => item.kind === 'activity');
      expect(activity?.media).toEqual([{ kind: 'image', url: chart, toolUseId: 'cmd-1' }]);
    });
  });

  describe('generate_image cindy_process_media surfacing', () => {
    const poster = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const variant = 'xdt-image://generated/variant.png';
    const remote = 'https://cdn.example.com/poster.webp';
    const clip = `cindy-media://blobs/${'b'.repeat(64)}.mp4`;

    it('surfaces persisted generate_image images outside the fold with clean output text', () => {
      const envelope = withToolProcessMedia('Generated poster', [
        { kind: 'image', url: poster },
        { kind: 'image', url: variant },
        { kind: 'image', url: remote },
        { kind: 'video', url: clip },
      ]);
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Draw a poster', createdAt: 1000 },
        { id: 'a0', role: 'assistant', content: 'Sketching the poster.', createdAt: 2000 },
        {
          id: 'tu1',
          role: 'tool_use',
          toolUseId: 'gen-1',
          content: JSON.stringify({ toolName: 'generate_image', acpKind: 'other', input: { prompt: 'poster' } }),
          createdAt: 3000,
        },
        { id: 'tr1', role: 'tool_result', toolUseId: 'gen-1', content: envelope, createdAt: 4000 },
        { id: 'a1', role: 'assistant', content: 'Here you go.', createdAt: 5000 },
      ]);
      const activity = items.find((item) => item.kind === 'activity');
      expect(activity?.media).toEqual([
        { kind: 'image', url: poster },
        { kind: 'image', url: variant },
        { kind: 'image', url: remote },
      ]);
      expect(activity?.steps[0]?.outputText).toBe('Generated poster');

      const rows = buildTranscriptRows(items, false);
      const workRow = rows.find((row) => row.kind === 'work');
      expect(workRow && workRow.kind === 'work' ? workRow.running : undefined).toBe(false);
      expect(workRow && workRow.kind === 'work' ? collectWorkMedia(workRow.children) : []).toEqual([
        {
          key: activity?.key,
          media: [
            { kind: 'image', url: poster },
            { kind: 'image', url: variant },
            { kind: 'image', url: remote },
          ],
        },
      ]);
    });

    it('surfaces live folded-push generate_image tool_result paired with a streaming tool_use', () => {
      const envelope = withToolProcessMedia('Generated live poster', [{ kind: 'image', url: poster }]);
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Draw live' },
          {
            id: 'tu-read',
            role: 'tool_use',
            toolUseId: 'read-1',
            content: { toolName: 'Read', input: { file_path: '/tmp/ref.txt' } },
          },
          { id: 'tr-gen', role: 'tool_result', toolUseId: 'gen-live', content: envelope },
        ],
        {
          text: '',
          thinking: '',
          tools: [],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-gen',
              tool: { name: 'generate_image', toolUseId: 'gen-live', input: null },
            },
          ],
        },
        true,
      );
      const activity = items.find((item) => item.kind === 'activity');
      expect(activity?.media).toEqual([{ kind: 'image', url: poster }]);
      const readStep = activity?.steps.find((step) => step.toolUseId === 'read-1');
      const genStep = activity?.steps.find((step) => step.toolUseId === 'gen-live');
      expect(readStep?.outputText).toBeUndefined();
      expect(readStep?.running).toBe(true);
      expect(genStep?.outputText).toBe('Generated live poster');
      expect(genStep?.running).toBe(false);

      const deferredRead = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Read fixture' },
          {
            id: 'tr-read',
            role: 'tool_result',
            toolUseId: 'read-live',
            content: JSON.stringify({ xdt_image_url: poster }),
          },
        ],
        {
          text: '',
          thinking: '',
          tools: [],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-read',
              tool: { name: 'Read', toolUseId: 'read-live', input: { file_path: '/tmp/fixture.json' } },
            },
          ],
        },
        true,
      );
      expect(deferredRead.find((item) => item.kind === 'activity')?.media).toBeUndefined();

      const crossTurn = buildTranscriptItems([
        { id: 'tr-old', role: 'tool_result', toolUseId: 'reused-id', content: 'older turn output' },
        { id: 'u2', role: 'user', content: 'Next turn' },
        { id: 'tu-new', role: 'tool_use', toolUseId: 'reused-id', content: { toolName: 'generate_image', input: {} } },
      ]);
      expect(crossTurn[0]).toMatchObject({
        kind: 'activity',
        steps: [expect.objectContaining({ outputText: 'older turn output' })],
      });
      const nextTurnActivity = crossTurn[2];
      expect(nextTurnActivity?.kind).toBe('activity');
      const nextTurnStep = nextTurnActivity?.kind === 'activity' ? nextTurnActivity.steps[0] : undefined;
      expect(nextTurnStep?.toolUseId).toBe('reused-id');
      expect(nextTurnStep?.outputText).toBeUndefined();

      const crossAutoResume = buildTranscriptItems([
        { id: 'tr-pre', role: 'tool_result', toolUseId: 'reused-id', content: 'pre-resume output' },
        {
          id: 'ar-1',
          role: 'user',
          content: '[UI_ACTION_TRIGGER] continue',
          agentMeta: {
            autoResume: true,
            autoResumeInfo: { reason: 'network-recovery', attempt: 1, maxAttempts: 3 },
          },
        },
        { id: 'tu-post', role: 'tool_use', toolUseId: 'reused-id', content: { toolName: 'generate_image', input: {} } },
      ]);
      expect(crossAutoResume[0]).toMatchObject({
        kind: 'activity',
        steps: [expect.objectContaining({ outputText: 'pre-resume output' })],
      });
      expect(crossAutoResume[1]?.kind).toBe('auto_resume');
      const postResumeActivity = crossAutoResume[2];
      expect(postResumeActivity?.kind).toBe('activity');
      const postResumeStep = postResumeActivity?.kind === 'activity' ? postResumeActivity.steps[0] : undefined;
      expect(postResumeStep?.toolUseId).toBe('reused-id');
      expect(postResumeStep?.outputText).toBeUndefined();

      const sameTurnReuse = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'First turn' },
          { id: 'tu1', role: 'tool_use', toolUseId: 'shared-id', content: { toolName: 'Read', input: {} } },
          { id: 'tr1', role: 'tool_result', toolUseId: 'shared-id', content: 'first output' },
          { id: 'u2', role: 'user', content: 'Second turn' },
          { id: 'tr2', role: 'tool_result', toolUseId: 'shared-id', content: envelope },
        ],
        {
          text: '',
          thinking: '',
          tools: [],
          timeline: [
            {
              kind: 'tool_use',
              key: 'live-shared',
              tool: { name: 'generate_image', toolUseId: 'shared-id', input: null },
            },
          ],
        },
        true,
      );
      expect(sameTurnReuse[1]).toMatchObject({
        kind: 'activity',
        steps: [expect.objectContaining({ outputText: 'first output' })],
      });
      expect(sameTurnReuse[1]?.kind === 'activity' ? sameTurnReuse[1].media : undefined).toBeUndefined();
      expect(sameTurnReuse[3]).toMatchObject({
        kind: 'activity',
        media: [{ kind: 'image', url: poster }],
        steps: [expect.objectContaining({ toolUseId: 'shared-id', outputText: 'Generated live poster' })],
      });

      const executeStructuredAndProcess = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Draw' },
        {
          id: 'tu-exec-both',
          role: 'tool_use',
          toolUseId: 'gen-exec-both',
          content: { toolName: 'generate_image', acpKind: 'execute', input: { prompt: 'poster' } },
        },
        {
          id: 'tr-exec-both',
          role: 'tool_result',
          toolUseId: 'gen-exec-both',
          content: withToolProcessMedia(JSON.stringify({ text: 'Delivered', xdt_image_url: poster }), [
            { kind: 'image', url: variant },
          ]),
        },
      ]);
      expect(executeStructuredAndProcess.find((item) => item.kind === 'activity')?.media).toEqual([
        { kind: 'image', url: poster },
      ]);

      const executeTaggedGenerate = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Draw' },
        {
          id: 'tu-exec-gen',
          role: 'tool_use',
          toolUseId: 'gen-exec',
          content: { toolName: 'generate_image', acpKind: 'execute', input: { prompt: 'poster' } },
        },
        { id: 'tr-exec-gen', role: 'tool_result', toolUseId: 'gen-exec', content: envelope },
      ]);
      expect(executeTaggedGenerate.find((item) => item.kind === 'activity')?.media).toEqual([
        { kind: 'image', url: poster },
      ]);
    });

    it('unwraps inline assistant content-array tool_result envelopes', () => {
      const stringEnvelope = withToolProcessMedia('Inline poster', [{ kind: 'image', url: poster }]);
      const arrayEnvelope = withToolProcessMedia(JSON.stringify({ ok: true, seed: 7 }), [
        { kind: 'image', url: variant },
      ]);
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Generate inline' },
        {
          id: 'a-tools',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'g1', name: 'generate_image', input: {} },
            { type: 'tool_result', tool_use_id: 'g1', content: stringEnvelope },
            { type: 'tool_use', id: 'g2', name: 'generate_image', input: {} },
            { type: 'tool_result', tool_use_id: 'g2', content: [{ type: 'text', text: arrayEnvelope }] },
          ],
        },
      ]);
      const activity = items.find((item) => item.kind === 'activity');
      expect(activity?.media).toEqual([
        { kind: 'image', url: poster },
        { kind: 'image', url: variant },
      ]);
      expect(activity?.steps[0]?.outputText).toBe('Inline poster');
      expect(activity?.steps[1]?.outputText).toBe(JSON.stringify({ ok: true, seed: 7 }, null, 2));
    });

    it('keeps non-generate_image tools and mismatched toolUseIds gated', () => {
      const envelope = withToolProcessMedia('Captured', [{ kind: 'image', url: poster }]);
      for (const toolContent of [
        { toolName: 'Read', input: {} },
        { toolName: 'imagegen', input: {} },
        { toolName: 'mcp__mivo__generate_image', input: {} },
        { toolName: 'mcp:mivo:generate_image', input: {} },
        { toolName: 'generate_image', mcpToolName: 'mcp__mivo__generate_image', input: {} },
      ]) {
        const items = buildTranscriptItems([
          { id: 'u1', role: 'user', content: 'Run tool' },
          { id: 'tu1', role: 'tool_use', toolUseId: 't1', content: toolContent },
          { id: 'tr1', role: 'tool_result', toolUseId: 't1', content: envelope },
        ]);
        const activity = items.find((item) => item.kind === 'activity');
        expect(activity?.media).toBeUndefined();
      }

      const mismatched = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Run tool' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'gen-1', content: { toolName: 'generate_image', input: {} } },
        { id: 'tr1', role: 'tool_result', toolUseId: 'other-2', content: envelope },
      ]);
      expect(mismatched.find((item) => item.kind === 'activity')?.media).toBeUndefined();

      const inlineMcpArray = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Run inline MCP tool' },
        {
          id: 'a-mcp',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'm1',
              name: 'generate_image',
              mcpToolName: 'mcp__mivo__generate_image',
              input: {},
            },
            { type: 'tool_result', tool_use_id: 'm1', content: envelope },
          ],
        },
      ]);
      expect(inlineMcpArray.find((item) => item.kind === 'activity')?.media).toBeUndefined();

      const inlineMcpObject = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Run assistant object MCP tool' },
        {
          id: 'a-mcp-obj',
          role: 'assistant',
          content: {
            id: 'm2',
            toolName: 'generate_image',
            mcpToolName: 'mcp__mivo__generate_image',
            input: {},
          },
        },
        { id: 'tr-mcp-obj', role: 'tool_result', toolUseId: 'm2', content: envelope },
      ]);
      expect(inlineMcpObject.find((item) => item.kind === 'activity')?.media).toBeUndefined();
    });

    it('deduplicates repeated URLs, structured media, and inline assistant markdown images', () => {
      const duplicateEnvelope = withToolProcessMedia('Two refs', [
        { kind: 'image', url: poster },
        { kind: 'image', url: poster },
      ]);
      const repeatedItems = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Draw' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'g1', content: { toolName: 'generate_image', input: {} } },
        { id: 'tr1', role: 'tool_result', toolUseId: 'g1', content: duplicateEnvelope },
        { id: 'tu2', role: 'tool_use', toolUseId: 'g2', content: { toolName: 'generate_image', input: {} } },
        { id: 'tr2', role: 'tool_result', toolUseId: 'g2', content: duplicateEnvelope },
      ]);
      expect(repeatedItems.find((item) => item.kind === 'activity')?.media).toEqual([{ kind: 'image', url: poster }]);

      const structuredAndProcess = withToolProcessMedia(JSON.stringify({ text: 'Delivered', xdt_image_url: poster }), [
        { kind: 'image', url: poster },
        { kind: 'image', url: variant },
      ]);
      expect(extractToolResultMedia(structuredAndProcess, { toolName: 'generate_image' })).toEqual([
        { kind: 'image', url: poster },
      ]);

      const inlineInReply = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Draw' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'g1', content: { toolName: 'generate_image', input: {} } },
        { id: 'tr1', role: 'tool_result', toolUseId: 'g1', content: duplicateEnvelope },
        { id: 'a1', role: 'assistant', content: `Here:\n\n![poster](${poster})` },
      ]);
      expect(inlineInReply.find((item) => item.kind === 'activity')?.media).toBeUndefined();
    });

    it('handles both JSON string and unparsed object rawResult without reading nested text spoofs', () => {
      const obj = {
        ok: true,
        seed: 9,
        cindy_process_media: [
          { kind: 'image', url: poster },
          { kind: 'image', url: 'javascript:alert(1)' },
          { kind: 'image', url: 'file:///etc/passwd' },
        ],
      };
      const json = JSON.stringify(obj);
      expect(extractToolResultMedia(json, { allowLegacyTextFiles: false, toolName: 'generate_image' })).toEqual([
        { kind: 'image', url: poster },
      ]);
      expect(extractToolResultMedia(obj, { allowLegacyTextFiles: false, toolName: 'generate_image' })).toEqual([
        { kind: 'image', url: poster },
      ]);
      expect(
        extractToolResultMedia(
          { text: withToolProcessMedia('spoofed', [{ kind: 'image', url: poster }]) },
          { toolName: 'generate_image' },
        ),
      ).toEqual([]);

      const objectItems = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Draw' },
        { id: 'tu1', role: 'tool_use', toolUseId: 'g1', content: { toolName: 'generate_image', input: {} } },
        { id: 'tr1', role: 'tool_result', toolUseId: 'g1', content: obj },
      ]);
      const activity = objectItems.find((item) => item.kind === 'activity');
      expect(activity?.media).toEqual([{ kind: 'image', url: poster }]);
      expect(activity?.steps[0]?.outputText).toBe(JSON.stringify({ ok: true, seed: 9 }, null, 2));
    });

    it('cleans cindy_process_media envelopes in extractToolOutputText while preserving non-envelope text', () => {
      const emptyEnvelope = withToolProcessMedia('', [{ kind: 'image', url: poster }]);
      expect(extractToolOutputText(emptyEnvelope)).toEqual({ text: '', isError: false });
      expect(extractToolOutputText([{ type: 'text', text: emptyEnvelope }])).toEqual({ text: '', isError: false });
      expect(extractToolOutputText('plain note mentioning cindy_process_media')).toEqual({
        text: 'plain note mentioning cindy_process_media',
        isError: false,
      });
      expect(extractToolOutputText(JSON.stringify({ note: 'cindy_process_media', ok: true }))).toEqual({
        text: JSON.stringify({ note: 'cindy_process_media', ok: true }, null, 2),
        isError: false,
      });

      const plainMixed = [
        { type: 'text', text: 'Summary' },
        { type: 'resource', uri: 'file:///tmp/spec.json' },
      ];
      expect(extractToolOutputText({ type: 'tool_result', content: plainMixed })).toEqual({
        text: JSON.stringify(plainMixed, null, 2),
        isError: false,
      });
      const envelopeMixed = [
        { type: 'text', text: withToolProcessMedia('Summary', [{ kind: 'image', url: poster }]) },
        { type: 'resource', uri: 'file:///tmp/spec.json' },
      ];
      expect(extractToolOutputText({ type: 'tool_result', content: envelopeMixed })).toEqual({
        text: JSON.stringify(plainMixed, null, 2),
        isError: false,
      });
      expect(extractToolOutputText({ toolUseId: 'gen-id', content: envelopeMixed })).toEqual({
        text: JSON.stringify(plainMixed, null, 2),
        isError: false,
      });

      const emptyWithResource = [
        { text: '', cindy_process_media: [{ kind: 'image', url: poster }] },
        { type: 'resource', uri: 'file:///tmp/spec.json' },
      ];
      expect(extractToolOutputText(emptyWithResource)).toEqual({
        text: JSON.stringify(['', { type: 'resource', uri: 'file:///tmp/spec.json' }], null, 2),
        isError: false,
      });
      expect(
        extractToolOutputText([
          { type: 'text', text: withToolProcessMedia('Caption', [{ kind: 'image', url: poster }]) },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUFB' } },
        ]),
      ).toEqual({
        text: 'Caption',
        isError: false,
      });
      expect(
        extractToolOutputText([
          { type: 'text', text: withToolProcessMedia('Caption', [{ kind: 'image', url: poster }]) },
          { output: 'additional detail' },
        ]),
      ).toEqual({
        text: 'Caption\nadditional detail',
        isError: false,
      });

      const failedBash = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Run check' },
        { id: 'tu-bash', role: 'tool_use', toolUseId: 'b1', content: { toolName: 'Bash', input: { command: 'false' } } },
        {
          id: 'tr-bash',
          role: 'tool_result',
          toolUseId: 'b1',
          content: JSON.stringify({
            output: 'Command exited with code 2',
            exitCode: 2,
            cindy_process_media: [{ kind: 'image', url: poster }],
          }),
        },
      ]);
      const bashStep = failedBash.find((item) => item.kind === 'activity')?.steps[0];
      expect(bashStep?.outputText).toBe('Command exited with code 2');
      expect(bashStep?.isError).toBe(true);

      const literalStdout = JSON.stringify({ text: 'fixture', cindy_process_media: [] });
      expect(extractToolOutputText({ stdout: literalStdout })).toEqual({
        text: literalStdout,
        isError: false,
      });
      expect(
        extractToolOutputText({
          type: 'text',
          text: withToolProcessMedia('Standalone text', [{ kind: 'image', url: poster }]),
        }),
      ).toEqual({
        text: 'Standalone text',
        isError: false,
      });
      expect(
        extractToolOutputText({
          type: 'tool_result',
          content: { output: 'Generated', seed: 7, cindy_process_media: [{ kind: 'image', url: poster }] },
        }),
      ).toEqual({
        text: JSON.stringify({ output: 'Generated', seed: 7 }, null, 2),
        isError: false,
      });
      expect(
        extractToolOutputText({
          type: 'tool_result',
          content: [{ output: 'Generated', seed: 7, cindy_process_media: [{ kind: 'image', url: poster }] }],
        }),
      ).toEqual({
        text: JSON.stringify([{ output: 'Generated', seed: 7 }], null, 2),
        isError: false,
      });
      expect(
        extractToolOutputText({
          type: 'tool_result',
          content: [{ text: 'Generated', seed: 7, cindy_process_media: [{ kind: 'image', url: poster }] }],
        }),
      ).toEqual({
        text: JSON.stringify([{ text: 'Generated', seed: 7 }], null, 2),
        isError: false,
      });
      expect(
        extractToolOutputText({
          type: 'tool_result',
          content: [{ type: 'text', text: 'Generated', cindy_process_media: [{ kind: 'image', url: poster }] }],
        }),
      ).toEqual({
        text: 'Generated',
        isError: false,
      });
    });

    it('preserves turn usage when only gateway videoSettlements are present and drops malformed entries', () => {
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Generate clip' },
        {
          id: 'a1',
          clientId: 'a1',
          role: 'assistant',
          content: 'Started video generation.',
          agentMeta: {
            turnUsageDetails: {
              videoSettlements: [{ model: 'veo-3', currency: 'USD', state: 'pending' }],
            },
          },
        },
        {
          id: 'u2',
          role: 'user',
          content: 'Generate another video',
        },
        {
          id: 'a2',
          clientId: 'a2',
          role: 'assistant',
          content: 'Ignored invalid payload.',
          agentMeta: {
            turnUsageDetails: {
              videoSettlements: [{ model: 'veo-3', currency: 'EUR', state: 'pending' }],
            },
          },
        },
      ]);
      expect(items[1]?.kind).toBe('assistant');
      if (items[1]?.kind === 'assistant') {
        expect(items[1].usage?.rawDetails?.videoSettlements).toEqual([
          { model: 'veo-3', currency: 'USD', state: 'pending' },
        ]);
      }
      expect(items[3]?.kind).toBe('assistant');
      if (items[3]?.kind === 'assistant') {
        expect(items[3].usage).toBeUndefined();
      }
    });

    it('keeps unsettled persisted tools running across trailing assistant prose while inTurn and settles them on result or turn end', () => {
      const base: RawMessage[] = [
        { id: 'u1', role: 'user', content: 'Run long check', createdAt: 1_000 },
        {
          id: 't1',
          toolUseId: 'call-bg-1',
          role: 'tool_use',
          content: { toolName: 'Bash', input: { command: 'pnpm test:e2e' } },
          createdAt: 2_000,
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Still waiting for the background run to finish.',
          createdAt: 4_000,
        },
      ];
      const activeItems = buildTranscriptItems(base, null, true);
      expect(activeItems[1]?.kind).toBe('activity');
      if (activeItems[1]?.kind === 'activity') {
        expect(activeItems[1].running).toBe(false);
        expect(activeItems[1].hasRunningTools).toBe(true);
        expect(activeItems[1].steps[0]?.running).toBe(true);
      }

      const settledByResult = buildTranscriptItems(
        [
          ...base,
          { id: 'r1', toolUseId: 'call-bg-1', role: 'tool_result', content: 'passed', createdAt: 8_000 },
        ],
        null,
        true,
      );
      expect(settledByResult[1]?.kind).toBe('activity');
      if (settledByResult[1]?.kind === 'activity') {
        expect(settledByResult[1].hasRunningTools).toBeUndefined();
        expect(settledByResult[1].steps[0]?.running).toBe(false);
      }

      const settledByTurnEnd = buildTranscriptItems(base, null, false);
      expect(settledByTurnEnd[1]?.kind).toBe('activity');
      if (settledByTurnEnd[1]?.kind === 'activity') {
        expect(settledByTurnEnd[1].hasRunningTools).toBeUndefined();
        expect(settledByTurnEnd[1].steps[0]?.running).toBeFalsy();
      }

      const settledByCompletedFlag = buildTranscriptItems(
        [
          base[0]!,
          base[1]!,
          { ...base[2]!, agentMeta: { turnCompleted: true } },
        ],
        null,
        true,
      );
      expect(settledByCompletedFlag[1]?.kind).toBe('activity');
      if (settledByCompletedFlag[1]?.kind === 'activity') {
        expect(settledByCompletedFlag[1].hasRunningTools).toBeUndefined();
        expect(settledByCompletedFlag[1].steps[0]?.running).toBeFalsy();
      }

      const settledByNextTurn = buildTranscriptItems(
        [...base, { id: 'u2', role: 'user', content: 'Next task', createdAt: 10_000 }],
        null,
        true,
      );
      expect(settledByNextTurn[1]?.kind).toBe('activity');
      if (settledByNextTurn[1]?.kind === 'activity') {
        expect(settledByNextTurn[1].hasRunningTools).toBeUndefined();
        expect(settledByNextTurn[1].steps[0]?.running).toBe(false);
      }
    });

    it('projects folded history_work with hasRunningTools and keeps total toolCount in the collapsed header', () => {
      const foldedWork: RawMessage = {
        id: 'w1',
        role: 'nara_history_work',
        createdAt: 2_000,
        content: {
          kind: 'history_work',
          key: 'work-bg-1',
          summary: {
            key: 'work-bg-1',
            firstMessageId: 'm1',
            lastMessageId: 'm6',
            startedAtMs: 2_000,
            endedAtMs: 5_000,
            isStreaming: false,
            hasRunningTools: true,
            messageCount: 6,
            toolCount: 4,
            revision: 'rev-1:running:m6',
            lines: [
              {
                kind: 'tool',
                key: 'm6',
                toolName: 'Bash',
                status: 'running',
                descriptor: { kind: 'command', command: 'pnpm build' },
              },
            ],
          },
        },
      };
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Build app', createdAt: 1_000 },
          foldedWork,
          { id: 'a1', role: 'assistant', content: 'Running build now.', createdAt: 6_000 },
        ],
        null,
        true,
      );
      expect(items[1]?.kind).toBe('activity');
      if (items[1]?.kind === 'activity') {
        expect(items[1].running).toBe(false);
        expect(items[1].hasRunningTools).toBe(true);
        expect(items[1].steps).toHaveLength(1);
        expect(items[1].steps[0]?.running).toBe(true);
        expect(
          buildActivityHeaderLabel(items[1].steps, false, 'en', items[1].deferredWork?.summary),
        ).toBe('Used 4 tools');
      }

      const settled = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Build app', createdAt: 1_000 },
          foldedWork,
          { id: 'a1', role: 'assistant', content: 'Done.', createdAt: 6_000 },
        ],
        null,
        false,
      );
      expect(settled[1]?.kind).toBe('activity');
      if (settled[1]?.kind === 'activity') {
        expect(settled[1].hasRunningTools).toBeUndefined();
        expect(settled[1].steps).toEqual([]);
      }
    });

    it('carries an earlier valid video settlement onto a final reply without usage metadata and resets across user turns', () => {
      const settled = {
        model: 'veo-3.1',
        currency: 'USD' as const,
        state: 'complete' as const,
        chargedAmount: '0.42',
      };
      const items = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Render video', createdAt: 1_000 },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Video ready.',
          createdAt: 2_000,
          agentMeta: {
            turnUsageDetails: { videoSettlements: [settled] },
          },
        },
        {
          id: 'a2',
          role: 'assistant',
          content: 'Shared the final summary.',
          createdAt: 3_000,
          agentMeta: {
            turnCompleted: true,
            turnUsageDetails: { videoSettlements: [{ model: 'bad', currency: 'EUR', state: 'pending' }] },
          },
        },
        { id: 'u2', role: 'user', content: 'Next question', createdAt: 4_000 },
        { id: 'a3', role: 'assistant', content: 'Plain answer.', createdAt: 5_000 },
      ]);
      const finalReply = items.find((item) => item.kind === 'assistant' && item.key === 'a2');
      const nextTurnReply = items.find((item) => item.kind === 'assistant' && item.key === 'a3');
      expect(finalReply?.kind).toBe('assistant');
      if (finalReply?.kind === 'assistant') {
        expect(finalReply.usage?.rawDetails?.videoSettlements).toEqual([settled]);
      }
      expect(nextTurnReply?.kind).toBe('assistant');
      if (nextTurnReply?.kind === 'assistant') {
        expect(nextTurnReply.usage).toBeUndefined();
      }
    });

    it('preserves unsettled running tools across non-terminal ask_user and plan_review cards while inTurn', () => {
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Run checks and confirm', createdAt: 1_000 },
          {
            id: 't-bg',
            toolUseId: 'bg-1',
            role: 'tool_use',
            content: { toolName: 'Bash', input: { command: 'pnpm build', run_in_background: true } },
            createdAt: 2_000,
          },
          {
            id: 'ask-mid',
            role: 'ask_user',
            content: {
              requestId: 'req-mid',
              questions: [{ id: 'q1', question: 'Keep deploying?' }],
              status: 'answered',
              answers: { 'Keep deploying?': 'Yes' },
            },
            createdAt: 3_000,
          },
          { id: 'a-mid', role: 'assistant', content: 'Continuing while build runs.', createdAt: 4_000 },
        ],
        null,
        true,
      );
      expect(items[1]?.kind).toBe('activity');
      if (items[1]?.kind === 'activity') {
        expect(items[1].running).toBe(false);
        expect(items[1].hasRunningTools).toBe(true);
        expect(items[1].steps[0]?.running).toBe(true);
      }
    });

    it('does not treat persisted update_plan or runtimeActivity snapshot tools as unresolved running background tools', () => {
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Plan and answer', createdAt: 1_000 },
          {
            id: 't-plan',
            toolUseId: 'plan:t1',
            role: 'tool_use',
            content: {
              toolName: 'update_plan',
              runtimeActivity: 'snapshot',
              input: { plan: [{ step: 'Investigate', status: 'in_progress' }] },
            },
            createdAt: 2_000,
          },
          {
            id: 't-snap',
            toolUseId: 'snap:t1',
            role: 'tool_use',
            content: {
              toolName: 'status_snapshot',
              runtimeActivity: 'snapshot',
              input: { phase: 'check' },
            },
            createdAt: 2_500,
          },
          { id: 'a1', role: 'assistant', content: 'Here is the plan.', createdAt: 3_000 },
        ],
        null,
        true,
      );
      expect(items[1]?.kind).toBe('activity');
      if (items[1]?.kind === 'activity') {
        expect(items[1].running).toBe(false);
        expect(items[1].hasRunningTools).toBeUndefined();
        expect(items[1].steps.map((step) => Boolean(step.running))).toEqual([false, false]);
      }

      const trailingPlan = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Plan', createdAt: 1_000 },
          {
            id: 't-plan-tail',
            toolUseId: 'plan:t2',
            role: 'tool_use',
            content: {
              toolName: 'update_plan',
              input: { plan: [{ step: 'Run tests', status: 'in_progress' }] },
            },
            createdAt: 2_000,
          },
        ],
        null,
        true,
      );
      expect(trailingPlan[1]?.kind).toBe('activity');
      if (trailingPlan[1]?.kind === 'activity') {
        expect(trailingPlan[1].steps[0]?.running).toBeFalsy();
      }
    });

    it('classifies desktop empty-string image-only ask_user submissions as image-answered without marking skipped while preserving explicit skippedKeys', () => {
      const desktopImageOnly = buildTranscriptItems([
        {
          id: 'ask-img-empty',
          role: 'ask_user',
          createdAt: 1_000,
          content: {
            requestId: 'req-img-empty',
            status: 'answered',
            questions: [{ id: 'q1', question: 'Share a screenshot' }],
            answers: { q1: '' },
            images: [{ url: 'https://example.com/shot.png', name: 'shot.png' }],
          },
        },
        {
          id: 'reply-img-empty',
          clientId: 'question-reply:answered:req-img-empty:deadbeef',
          role: 'user',
          createdAt: 2_000,
          content: {
            text: '',
            images: [{ url: 'https://example.com/shot.png', name: 'shot.png' }],
          },
        },
      ]);
      expect(desktopImageOnly).toHaveLength(1);
      expect(desktopImageOnly[0]?.kind).toBe('ask_user');
      if (desktopImageOnly[0]?.kind === 'ask_user') {
        expect(desktopImageOnly[0].images).toHaveLength(1);
        expect(desktopImageOnly[0].classification.skippedCount).toBe(0);
        expect(desktopImageOnly[0].classification.unansweredCount).toBe(1);
        expect(desktopImageOnly[0].classification.items[0]?.status).toBe('unanswered');
      }

      const explicitlySkipped = buildTranscriptItems([
        {
          id: 'ask-explicit-skip',
          role: 'ask_user',
          createdAt: 1_000,
          content: {
            requestId: 'req-explicit-skip',
            status: 'answered',
            questions: [{ id: 'q1', question: 'Share a screenshot' }],
            answers: { q1: '' },
            skippedKeys: ['q1'],
            images: [{ url: 'https://example.com/shot.png', name: 'shot.png' }],
          },
        },
      ]);
      expect(explicitlySkipped[0]?.kind).toBe('ask_user');
      if (explicitlySkipped[0]?.kind === 'ask_user') {
        expect(explicitlySkipped[0].classification.skippedCount).toBe(1);
        expect(explicitlySkipped[0].classification.items[0]?.status).toBe('skipped');
      }
    });

    it('preserves unrepresented reply text on multi-question partial text + image cards while pairing covered replies', () => {
      const shot = {
        url: 'xdt-file:///Users/demo/screen.png',
        name: 'screen.png',
        mimeType: 'image/png',
      };
      const partialCard: RawMessage = {
        id: 'ask-partial-img',
        role: 'ask_user',
        createdAt: 1_000,
        content: {
          requestId: 'async-question:partial:0',
          status: 'answered',
          questions: [
            { id: 'q1', question: 'Mode?' },
            { id: 'q2', question: 'Share screenshot?' },
          ],
          answers: { q1: 'Fast' },
          images: [shot],
        },
      };

      const withExplanation = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Help debug', createdAt: 500 },
        partialCard,
        { id: 'a1', role: 'assistant', content: 'Need details.', createdAt: 1_500 },
        {
          id: 'reply-partial-explained',
          clientId: 'question-reply:answered:async-question:partial:0:e1',
          role: 'user',
          createdAt: 2_000,
          content: {
            text: '> Mode?\n\nFast\n\n> Share screenshot?\n\nLook at the red banner on top right.',
            images: [shot],
          },
        },
      ]);
      expect(withExplanation.map((item) => item.key)).toEqual([
        'u1',
        'a1',
        'reply-partial-explained',
        'ask-partial-img',
      ]);
      expect(withExplanation[2]).toMatchObject({
        kind: 'user',
        text: '> Mode?\n\nFast\n\n> Share screenshot?\n\nLook at the red banner on top right.',
        images: [{ url: shot.url, name: 'screen.png', mimeType: 'image/png' }],
      });
      expect(withExplanation[3]).toMatchObject({ kind: 'ask_user' });
      expect(withExplanation[3]).not.toHaveProperty('answerClientId');
      expect(withExplanation[3]).not.toHaveProperty('images');

      const withCoveredReply = buildTranscriptItems([
        { id: 'u1', role: 'user', content: 'Help debug', createdAt: 500 },
        partialCard,
        { id: 'a1', role: 'assistant', content: 'Need details.', createdAt: 1_500 },
        {
          id: 'reply-partial-covered',
          clientId: 'question-reply:answered:async-question:partial:0:e2',
          role: 'user',
          createdAt: 2_000,
          content: {
            text: '> Mode?\n\nFast',
            images: [shot],
          },
        },
      ]);
      expect(withCoveredReply.map((item) => item.key)).toEqual(['u1', 'a1', 'ask-partial-img']);
      expect(withCoveredReply[2]).toMatchObject({
        kind: 'ask_user',
        answerClientId: 'question-reply:answered:async-question:partial:0:e2',
        images: [{ url: shot.url, name: 'screen.png', mimeType: 'image/png' }],
      });
    });

    it('preserves deferred history_work hasRunningTools alongside unreconciled live thinking steps', () => {
      const foldedWorkNoLines: RawMessage = {
        id: 'w-no-lines',
        role: 'nara_history_work',
        createdAt: 2_000,
        content: {
          kind: 'history_work',
          key: 'work-bg-nolines',
          summary: {
            key: 'work-bg-nolines',
            firstMessageId: 'm1',
            lastMessageId: 'm3',
            startedAtMs: 2_000,
            endedAtMs: 4_000,
            isStreaming: false,
            hasRunningTools: true,
            messageCount: 3,
            toolCount: 2,
            revision: 'm3:3:abc:running:2',
            preview: {
              key: 'running-preview-work-bg-nolines',
              firstMessageId: 'm3',
              lastMessageId: 'm3',
              startedAtMs: 3_000,
              endedAtMs: 4_000,
              isStreaming: false,
              hasRunningTools: true,
              messageCount: 1,
              toolCount: 1,
              revision: 'm3:1:def:running:0',
            },
          },
        },
      };
      const items = buildTranscriptItems(
        [
          { id: 'u1', role: 'user', content: 'Deploy', createdAt: 1_000 },
          foldedWorkNoLines,
        ],
        {
          thinking: '',
          text: '',
          tools: [],
          timeline: [
            { kind: 'thinking', key: 'live-th-1', text: 'Checking output...', atMs: 5_000 },
            { kind: 'text', key: 'live-txt-1', text: 'Still deploying in background.', atMs: 5_500 },
          ],
        },
        true,
      );
      expect(items[1]?.kind).toBe('activity');
      if (items[1]?.kind === 'activity') {
        expect(items[1].running).toBe(false);
        expect(items[1].hasRunningTools).toBe(true);
        expect(items[1].deferredWork?.key).toBe('work-bg-nolines');
        expect(items[1].steps.some((step) => step.category === 'thinking')).toBe(true);
      }
    });
  });
});
