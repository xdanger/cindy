import { beforeAll, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ActivityGroup } from './components/ActivityGroup';
import { AgentPlanCard } from './components/AgentPlanCard';
import { I18nProvider, loadLocaleCatalog } from './i18n';
import { ThreadLiveStateStore } from './net/threadLiveState';
import {
  applyStreamingText,
  applyStreamingThinking,
  applyStreamingToolResult,
  applyStreamingToolUse,
  EMPTY_STREAMING,
  reconcileStreamingOnAssistantMessage,
  reconcileStreamingWithMessages,
} from './streamingReconcile';
import {
  buildActivityHeaderLabel,
  buildActivitySummary,
  buildTranscriptItems,
  describeToolCall,
  formatActivityDuration,
  formatActivityVerb,
  MAX_LIVE_ACTIVITY_STEPS,
  resolveActivityGroupView,
} from './transcriptModel';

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

  // Basis: Running activity groups must cap the live preview to the latest 5 steps while letting
  // users click to expand all, and completed groups must default to collapsed (0 visible rows).
  // Coverage gap: prior tests never covered rolling live-preview windowing or canToggle boundaries.
  // Minimal failing input: running group with 7 steps collapsed (would render all 7 instead of latest 5).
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
    expect(shortRunning.visibleSteps.map((s) => s.id)).toEqual([
      'step-1',
      'step-2',
      'step-3',
      'step-4',
      'step-5',
    ]);

    const longRunningPreview = resolveActivityGroupView({
      steps,
      running: true,
      expanded: false,
    });
    expect(longRunningPreview.canToggle).toBe(true);
    expect(longRunningPreview.isLivePreview).toBe(true);
    expect(longRunningPreview.hiddenCount).toBe(2);
    expect(longRunningPreview.visibleSteps.map((s) => s.id)).toEqual([
      'step-3',
      'step-4',
      'step-5',
      'step-6',
      'step-7',
    ]);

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

    // 2. Five tools -> resumed thinking -> sixth tool keeps thinking at index 5 (second-most-recent in 5-row preview)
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
        'file-3.ts',
        'file-4.ts',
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
  // non-toggleable running headers and avoid showing a success checkmark on unsettled tools.
  // Coverage gap: prior tests did not cover thinking-before-persisted-tool anchoring, late text snapshot
  // correction, ACP acpKind merge, or ActivityGroup rendered header/icon semantics.
  // Minimal failing input: live thinking + persisted tool_use, late text(msg-1), ACP edit tool without
  // persisted acpKind, or rendering ActivityGroup with 1 unsettled non-running tool.
  // Tier: unit
  it('anchors live thinking before persisted tools, applies late text corrections, preserves ACP categories, and renders readable headers/icons', () => {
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

    // 3. ActivityGroup: <=5 running steps render a non-disabled header div; unsettled non-running tool
    // renders neutral CircleDashed instead of a success checkmark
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
    expect(runningMarkup).toContain('lucide-circle-dashed');
    expect(runningMarkup).not.toContain('lucide-check');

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
    expect(settledMarkup).toContain('lucide-check');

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

  // Basis: Nara Web must render the Agent Task List (`update_plan` / `TodoWrite` / `Task*`) inline like
  // Desktop, suppress plan calls & paired results from ActivityGroup, update live mid-turn snapshots,
  // and format ACP `File <path>` reads cleanly without leaking raw relative paths as generic `Tool`.
  // Coverage gap: Prior transcript tests never asserted `agent_plan` items, AgentPlanCard rendering,
  // mid-turn live `update_plan` updates after history load, or ACP `File <path>` titles.
  // Minimal failing input: Assistant intro followed by 4-step ACP `update_plan` + `File ../../../../../.../vision.md`.
  // Tier: unit
  it('renders Agent Task Lists (update_plan / TodoWrite / Task*) inline, updates live, and formats ACP File reads', () => {
    const baseMessages = [
      { id: 'u1', role: 'user', content: 'Update bilingual docs', createdAt: 1_700_000_000_000 },
      { id: 'a1', role: 'assistant', content: 'Inspecting docs and starting plan.', createdAt: 1_700_000_001_000 },
      {
        id: 'plan-row-1',
        clientId: 'plan-cid-1',
        toolUseId: 'plan:acp-1',
        role: 'tool_use',
        content: {
          toolUseId: 'plan:acp-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Inspect vision, architecture, and roadmap sections', status: 'in_progress' },
              { step: 'Write bilingual retention, export, and quota specs', status: 'pending' },
              { step: 'Run subagent red-team review on logic and facts', status: 'pending' },
              { step: 'Apply review fixes, check, commit, and push', status: 'pending' },
            ],
          },
        },
        createdAt: 1_700_000_002_000,
      },
      {
        id: 'plan-res-1',
        toolUseId: 'plan:acp-1',
        role: 'tool_result',
        content: 'Plan updated',
        createdAt: 1_700_000_002_100,
      },
      {
        id: 'file-1',
        toolUseId: 'call-file-1',
        role: 'tool_use',
        content: {
          toolUseId: 'call-file-1',
          toolName: 'File ../../../../../workspace/demo-repo/docs/vision.md',
          input: {},
        },
        createdAt: 1_700_000_003_000,
      },
      {
        id: 'file-res-1',
        toolUseId: 'call-file-1',
        role: 'tool_result',
        content: '# Vision',
        createdAt: 1_700_000_003_500,
      },
    ];

    const items = buildTranscriptItems(baseMessages, null, true);
    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant', 'agent_plan', 'activity']);
    const planItem = items[2]!;
    expect(planItem.kind).toBe('agent_plan');
    if (planItem.kind === 'agent_plan') {
      expect(planItem.running).toBe(true);
      expect(planItem.todos).toHaveLength(4);
      expect(planItem.todos[0]).toEqual({
        content: 'Inspect vision, architecture, and roadmap sections',
        status: 'in_progress',
      });
      const runningHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(AgentPlanCard, { todos: planItem.todos, animated: true }),
        ),
      );
      expect(runningHtml).toContain('0/4');
      expect(runningHtml).toContain('Inspect vision, architecture, and roadmap sections');
      expect(runningHtml).toContain('nara-plan-step-icon nara-spin');
      expect(runningHtml).toContain('nara-sr-only');
      expect(runningHtml).toContain('In progress');
      expect(runningHtml).toContain('Pending');
      const idleHtml = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(AgentPlanCard, { todos: planItem.todos, animated: false }),
        ),
      );
      expect(idleHtml).not.toContain('nara-spin');
    }

    const actItem = items[3]!;
    expect(actItem.kind).toBe('activity');
    if (actItem.kind === 'activity') {
      expect(actItem.steps).toHaveLength(1);
      expect(actItem.steps[0]).toMatchObject({
        category: 'read',
        verb: 'Read',
        verbKey: 'read',
        target: 'vision.md',
        inputText: '../../../../../workspace/demo-repo/docs/vision.md',
        running: false,
      });
    }

    // Mid-turn live `update_plan` event arriving after history load updates the persisted plan card in place
    const livePlanUpdate = applyStreamingToolUse(EMPTY_STREAMING, {
      tool: {
        name: 'update_plan',
        toolUseId: 'plan:acp-1',
        input: {
          plan: [
            { step: 'Inspect vision, architecture, and roadmap sections', status: 'completed' },
            { step: 'Write bilingual retention, export, and quota specs', status: 'in_progress' },
            { step: 'Run subagent red-team review on logic and facts', status: 'pending' },
            { step: 'Apply review fixes, check, commit, and push', status: 'pending' },
          ],
        },
      },
      now: 1_700_000_010_000,
    });
    const updatedItems = buildTranscriptItems(baseMessages, livePlanUpdate, true);
    expect(updatedItems.map((item) => item.kind)).toEqual(['user', 'assistant', 'agent_plan', 'activity']);
    if (updatedItems[2]?.kind === 'agent_plan') {
      expect(updatedItems[2].todos[0]?.status).toBe('completed');
      expect(updatedItems[2].todos[1]?.status).toBe('in_progress');
    }

    // TodoWrite (>= 2 steps) renders an inline plan card; single-step & subagent TodoWrite stay excluded
    const todoItems = buildTranscriptItems(
      [
        {
          id: 'tw-1',
          clientId: 'tw-cid-1',
          toolUseId: 'tu-tw-1',
          role: 'tool_use',
          content: {
            toolName: 'TodoWrite',
            input: {
              todos: [
                { content: 'Check logs', status: 'completed' },
                { content: 'Patch bug', status: 'in_progress' },
              ],
            },
          },
        },
        { id: 'tw-res-1', toolUseId: 'tu-tw-1', role: 'tool_result', content: 'ok' },
        {
          id: 'tw-sub',
          clientId: 'tw-cid-sub',
          toolUseId: 'tu-tw-sub',
          role: 'tool_use',
          agentMeta: { parentUuid: 'toolu_subagent_1' },
          content: {
            toolName: 'TodoWrite',
            input: {
              todos: [
                { content: 'Sub step 1', status: 'pending' },
                { content: 'Sub step 2', status: 'pending' },
              ],
            },
          },
        },
      ],
      null,
      false,
    );
    expect(todoItems.filter((item) => item.kind === 'agent_plan')).toHaveLength(1);
    const todoPlan = todoItems.find((item) => item.kind === 'agent_plan');
    if (todoPlan?.kind === 'agent_plan') {
      expect(todoPlan.running).toBe(false);
      expect(todoPlan.todos.map((t) => t.content)).toEqual(['Check logs', 'Patch bug']);
    }

    // Sibling non-plan tool blocks inside the same multi-block assistant message must survive
    // plan consumption and pair with their own tool_result.
    const multiBlockItems = buildTranscriptItems(
      [
        {
          id: 'asst-multi',
          clientId: 'cid-multi',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'tu-plan-multi',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Step 1', status: 'in_progress' },
                  { content: 'Step 2', status: 'pending' },
                ],
              },
            },
            {
              type: 'tool_use',
              id: 'tu-read-multi',
              name: 'Read',
              input: { file_path: '/workspace/demo-repo/README.md' },
            },
          ],
        },
        { id: 'res-plan-multi', role: 'tool_result', toolUseId: 'tu-plan-multi', content: 'ok' },
        { id: 'res-read-multi', role: 'tool_result', toolUseId: 'tu-read-multi', content: '# Demo' },
      ],
      null,
      false,
    );
    expect(multiBlockItems.map((item) => item.kind)).toEqual(['agent_plan', 'activity']);
    if (multiBlockItems[1]?.kind === 'activity') {
      expect(multiBlockItems[1].steps).toHaveLength(1);
      expect(multiBlockItems[1].steps[0]).toMatchObject({
        category: 'read',
        target: 'README.md',
        outputText: '# Demo',
      });
    }

    // Incomplete Claude Task* page (`taskHistoryMayBeIncomplete: true`) starting mid-sequence must
    // not render a partial checklist until earlier history pages load.
    const partialTaskMessages = [
      {
        id: 'task-upd-1',
        clientId: 'task-upd-1',
        toolUseId: 'tu-task-upd-1',
        role: 'tool_use',
        content: { toolName: 'TaskUpdate', input: { taskId: '1', status: 'in_progress' } },
      },
      {
        id: 'task-create-3',
        clientId: 'task-create-3',
        toolUseId: 'tu-task-create-3',
        role: 'tool_use',
        content: { toolName: 'TaskCreate', input: { subject: 'Task 3' } },
      },
      {
        id: 'task-create-4',
        clientId: 'task-create-4',
        toolUseId: 'tu-task-create-4',
        role: 'tool_use',
        content: { toolName: 'TaskCreate', input: { subject: 'Task 4' } },
      },
    ];
    const incompleteTaskItems = buildTranscriptItems(partialTaskMessages, null, false, {
      taskHistoryMayBeIncomplete: true,
    });
    expect(incompleteTaskItems.filter((item) => item.kind === 'agent_plan')).toHaveLength(0);
    const completeTaskItems = buildTranscriptItems(partialTaskMessages, null, false, {
      taskHistoryMayBeIncomplete: false,
    });
    expect(completeTaskItems.filter((item) => item.kind === 'agent_plan')).toHaveLength(1);
  });

  // Basis: Persisting an intermediate assistant text block via `local-db:messages:created` must never
  // wipe subsequent live tool calls in `ThreadLiveStateStore` or `reconcileStreamingOnAssistantMessage`,
  // and live `tool_result` events must settle in-flight tool steps even when result text is omitted.
  // Coverage gap: Prior tests exercised `reconcileStreamingOnAssistantMessage` directly only with a
  // matching text entry, missing `ThreadLiveStateStore`'s full reset and empty-text tool preservation.
  // Minimal failing input: `maker:event` text -> `maker:event` tool_use -> `local-db:messages:created` assistant.
  // Tier: unit
  it('preserves trailing live tools across assistant persistence and settles live tools on tool_result events', () => {
    const store = new ThreadLiveStateStore();
    const threadId = 'dev-1::sess-1';

    store.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 'sess-1',
      persistId: 'asst-1',
      event: { type: 'text', data: { text: 'Checking docs now.' } },
    });
    store.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 'sess-1',
      event: {
        type: 'tool_use',
        data: {
          toolUseId: 'call-1',
          toolName: 'File ../../../../../workspace/demo-repo/docs/vision.md',
          input: {},
        },
      },
    });
    const afterAssistantPersist = store.applyRemotePush('dev-1', 'local-db:messages:created', {
      sessionId: 'sess-1',
      message: {
        id: 'db-asst-1',
        clientId: 'asst-1',
        role: 'assistant',
        content: 'Checking docs now.',
      },
    });
    expect(afterAssistantPersist?.streaming.text).toBe('');
    expect(afterAssistantPersist?.streaming.tools).toHaveLength(1);
    expect(afterAssistantPersist?.streaming.tools[0]?.toolUseId).toBe('call-1');

    // A second unrelated assistant push when no live text remains must also preserve live tools
    const preserved = reconcileStreamingOnAssistantMessage(afterAssistantPersist!.streaming, {
      id: 'db-asst-other',
      clientId: 'asst-other',
    });
    expect(preserved.tools).toHaveLength(1);

    // Live tool_result (even with omitted body under tool-result-event-text-optional-v1) settles the tool
    const afterToolResult = store.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 'sess-1',
      event: {
        type: 'tool_result',
        data: { toolUseIds: ['call-1'], isError: false },
      },
    });
    expect(afterToolResult?.streaming.tools[0]?.settled).toBe(true);
    const items = buildTranscriptItems(
      [{ id: 'db-asst-1', clientId: 'asst-1', role: 'assistant', content: 'Checking docs now.' }],
      afterToolResult!.streaming,
      true,
    );
    expect(items.map((item) => item.kind)).toEqual(['assistant', 'activity']);
    if (items[1]?.kind === 'activity') {
      expect(items[1].steps[0]?.running).toBe(false);
      expect(items[1].steps[0]?.settled).toBe(true);
      const html = renderToStaticMarkup(
        createElement(
          I18nProvider,
          null,
          createElement(ActivityGroup, { steps: items[1].steps, running: true }),
        ),
      );
      expect(html).toContain('lucide-check');
      expect(html).not.toContain('nara-activity-row is-running');
    }

    // Explicit direct applyStreamingToolResult check with outputText
    const withOutput = applyStreamingToolResult(afterAssistantPersist!.streaming, {
      toolUseIds: ['call-1'],
      outputText: 'done',
      isError: false,
    });
    expect(withOutput.tools[0]?.outputText).toBe('done');

    // A stale history read that started before a newer live `update_plan` arrived must not roll back
    // the live plan snapshot when `applyMessagesResponse` runs with `startedAtSeq`.
    const planSeqBeforeRead = store.getEventSeq(threadId);
    store.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 'sess-1',
      event: {
        type: 'tool_use',
        data: {
          toolUseId: 'plan:race-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Step 1', status: 'completed' },
              { step: 'Step 2', status: 'in_progress' },
            ],
          },
        },
      },
    });
    const stalePlanRows = [
      {
        id: 'db-plan-race',
        toolUseId: 'plan:race-1',
        role: 'tool_use',
        content: {
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'Step 1', status: 'in_progress' },
              { step: 'Step 2', status: 'pending' },
            ],
          },
        },
      },
    ];
    const snapAfterStaleRead = store.applyMessagesResponse(
      threadId,
      {
        threadId,
        executorId: 'dev-1',
        sessionId: 'sess-1',
        session: null,
        messages: stalePlanRows,
        pendingInteractions: [],
        inTurn: true,
      },
      { startedAtSeq: planSeqBeforeRead },
    );
    const raceItems = buildTranscriptItems(stalePlanRows, snapAfterStaleRead.streaming, true);
    const racePlan = raceItems.find((item) => item.kind === 'agent_plan');
    expect(racePlan?.kind).toBe('agent_plan');
    if (racePlan?.kind === 'agent_plan') {
      expect(racePlan.todos[0]?.status).toBe('completed');
      expect(racePlan.todos[1]?.status).toBe('in_progress');
    }

    // Plan card key stays stable when a live `update_plan` persists into a DB row,
    // so collapsing a live checklist is preserved across persistence.
    const keyStore = new ThreadLiveStateStore();
    const keySnap = keyStore.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 'sess-key',
      persistId: 'plan-cid-stable',
      event: {
        type: 'tool_use',
        data: {
          toolUseId: 'plan:stable-1',
          toolName: 'update_plan',
          input: {
            plan: [
              { step: 'First', status: 'in_progress' },
              { step: 'Second', status: 'pending' },
            ],
          },
        },
      },
    });
    const liveKeyItems = buildTranscriptItems([], keySnap!.streaming, true);
    const persistedKeyRow = {
      id: 'db-row-stable',
      clientId: 'plan-cid-stable',
      toolUseId: 'plan:stable-1',
      role: 'tool_use',
      content: {
        toolUseId: 'plan:stable-1',
        toolName: 'update_plan',
        input: {
          plan: [
            { step: 'First', status: 'in_progress' },
            { step: 'Second', status: 'pending' },
          ],
        },
      },
    };
    const persistedKeyItems = buildTranscriptItems([persistedKeyRow], keySnap!.streaming, true);
    expect(liveKeyItems[0]?.kind).toBe('agent_plan');
    expect(persistedKeyItems[0]?.kind).toBe('agent_plan');
    expect(persistedKeyItems[0]?.key).toBe(liveKeyItems[0]?.key);

    // Live subagent `TodoWrite` preserves `event.agentMeta.parentUuid` so it never replaces
    // the parent thread's checklist.
    const subStore = new ThreadLiveStateStore();
    const subSnap = subStore.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 'sess-sub',
      event: {
        type: 'tool_use',
        agentMeta: { parentUuid: 'toolu_subagent_1' },
        data: {
          toolUseId: 'sub-todo-1',
          toolName: 'TodoWrite',
          input: {
            todos: [
              { content: 'Subagent step 1', status: 'in_progress' },
              { content: 'Subagent step 2', status: 'pending' },
            ],
          },
        },
      },
    });
    const parentPlanRows = [
      {
        id: 'parent-todo-row',
        clientId: 'parent-todo-cid',
        toolUseId: 'parent-todo-1',
        role: 'tool_use',
        content: {
          toolName: 'TodoWrite',
          input: {
            todos: [
              { content: 'Parent step 1', status: 'in_progress' },
              { content: 'Parent step 2', status: 'pending' },
            ],
          },
        },
      },
    ];
    const subItems = buildTranscriptItems(parentPlanRows, subSnap!.streaming, true);
    const subPlanCards = subItems.filter((item) => item.kind === 'agent_plan');
    expect(subPlanCards).toHaveLength(1);
    if (subPlanCards[0]?.kind === 'agent_plan') {
      expect(subPlanCards[0].todos.map((t) => t.content)).toEqual(['Parent step 1', 'Parent step 2']);
    }

    // Explicit `TodoWrite({ todos: [] })` stops animating the prior multi-step plan card
    // even while the turn is still running.
    const clearedPlanItems = buildTranscriptItems(
      [
        ...parentPlanRows,
        {
          id: 'parent-todo-clear',
          clientId: 'parent-todo-clear-cid',
          toolUseId: 'parent-todo-2',
          role: 'tool_use',
          content: {
            toolName: 'TodoWrite',
            input: { todos: [] },
          },
        },
      ],
      null,
      true,
    );
    const clearedPlanCard = clearedPlanItems.find((item) => item.kind === 'agent_plan');
    expect(clearedPlanCard?.kind).toBe('agent_plan');
    if (clearedPlanCard?.kind === 'agent_plan') {
      expect(clearedPlanCard.running).toBe(false);
    }

    // An unsettled tool call preceding an inline plan card stays `running: true` while `inTurn`,
    // and settles cleanly once its `tool_result` arrives after the plan card.
    const prePlanTool = {
      id: 'pre-tool-1',
      toolUseId: 'bash-in-flight',
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: 'pnpm test' } },
      createdAt: 1_700_000_010_000,
    };
    const midTurnPlan = {
      id: 'mid-plan-1',
      toolUseId: 'plan:mid-1',
      role: 'tool_use',
      content: {
        toolName: 'update_plan',
        input: {
          plan: [
            { step: 'Run tests', status: 'in_progress' },
            { step: 'Commit', status: 'pending' },
          ],
        },
      },
      createdAt: 1_700_000_011_000,
    };
    const inFlightBeforePlan = buildTranscriptItems([prePlanTool, midTurnPlan], null, true);
    expect(inFlightBeforePlan.map((i) => i.kind)).toEqual(['activity', 'agent_plan']);
    if (inFlightBeforePlan[0]?.kind === 'activity') {
      expect(inFlightBeforePlan[0].running).toBe(true);
      expect(inFlightBeforePlan[0].steps[0]?.running).toBe(true);
    }
    const settledAfterPlan = buildTranscriptItems(
      [
        prePlanTool,
        midTurnPlan,
        {
          id: 'pre-tool-res-1',
          toolUseId: 'bash-in-flight',
          role: 'tool_result',
          content: 'ok',
          createdAt: 1_700_000_012_000,
        },
      ],
      null,
      true,
    );
    if (settledAfterPlan[0]?.kind === 'activity') {
      expect(settledAfterPlan[0].running).toBe(false);
      expect(settledAfterPlan[0].steps[0]?.running).toBe(false);
      expect(settledAfterPlan[0].steps[0]?.outputText).toBe('ok');
    }
  });
});
