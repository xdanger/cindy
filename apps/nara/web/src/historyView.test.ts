import { describe, expect, it } from 'vitest';
import {
  applyHistoryWorkPatchToMessages,
  flattenHistoryViewPage,
  HISTORY_VIEW_VERSION,
  HISTORY_WORK_ROLE,
  isBufferedPushCoveredByHistoryWork,
  isHistoryViewPermanentlyUnsupported,
  isHistoryViewUnavailable,
  isLiveToolCoveredByWorkLines,
  isMessageCoveredByHistoryWork,
  parseHistoryWorkMessage,
  type HistoryViewPage,
  type HistoryWorkSummary,
} from './historyView';
import {
  buildActivityHeaderLabel,
  buildActivityStepsFromWorkMessages,
  buildTranscriptItems,
  formatActivityTarget,
  resolveActivityGroupView,
} from './transcriptModel';
import { unwrapMessages } from './messageOrder';
import { loadLocaleCatalog } from './i18n';
import type { RawMessage } from './types';

function makeSummary(overrides: Partial<HistoryWorkSummary> = {}): HistoryWorkSummary {
  return {
    key: 'work-1',
    firstMessageId: 'm-10',
    lastMessageId: 'm-90',
    startedAtMs: 1_000_000,
    endedAtMs: 1_772_000,
    isStreaming: false,
    messageCount: 81,
    toolCount: 40,
    revision: 'rev-1',
    ...overrides,
  };
}

describe('historyView projection and patch handling', () => {
  // Basis: Nara Web uses `local-db:messages:view` to paginate by visible turns instead of raw tool rows.
  // Gap: Converting HistoryViewPage items into RawMessage/TranscriptItem, projecting running workLines,
  // applying in-place work patches, and hydrating work-details had no test coverage.
  // Minimal failing input: A HistoryViewPage with a completed 40-tool work group and a running work group with workLines.
  // Tier: fast unit
  it('flattens HistoryViewPage work items into expandable deferred ActivityGroups with live workLines', () => {
    const completedSummary = makeSummary({
      key: 'work-done',
      firstMessageId: 'm-2',
      lastMessageId: 'm-708',
      startedAtMs: 1_000_000,
      endedAtMs: 1_772_000,
      isStreaming: false,
      messageCount: 707,
      toolCount: 87,
      revision: 'rev-done',
    });
    const runningSummary = makeSummary({
      key: 'work-live',
      firstMessageId: 'm-710',
      lastMessageId: 'm-1110',
      startedAtMs: 2_000_000,
      endedAtMs: 2_535_000,
      isStreaming: true,
      messageCount: 400,
      toolCount: 186,
      revision: 'rev-live-1',
      lines: [
        {
          kind: 'tool',
          key: 'line-1',
          toolName: 'Edit',
          status: 'done',
          descriptor: {
            kind: 'file',
            toolName: 'Edit',
            action: 'edit',
            filePath: '/repo/shell.ts',
            fileName: 'shell.ts',
          },
        },
        {
          kind: 'tool',
          key: 'line-2',
          toolName: 'Bash',
          status: 'running',
          descriptor: {
            kind: 'command',
            toolName: 'Bash',
            command: 'pnpm --filter @cindy/nara test',
          },
        },
      ],
    });

    const page: HistoryViewPage<RawMessage & { id: string; clientId: string; createdAt: string }> = {
      version: HISTORY_VIEW_VERSION,
      hasMore: true,
      nextCursor: 'm-1',
      items: [
        {
          type: 'messages',
          key: 'msg-1',
          messages: [
            {
              id: 'm-1',
              clientId: 'c-1',
              role: 'user',
              content: 'Ship phase 2',
              createdAt: new Date(999_000).toISOString(),
            },
          ],
        },
        { type: 'work', key: 'work-done', summary: completedSummary },
        {
          type: 'messages',
          key: 'msg-709',
          messages: [
            {
              id: 'm-709',
              clientId: 'c-709',
              role: 'assistant',
              content: 'Phase 2 completed.',
              createdAt: new Date(1_773_000).toISOString(),
            },
          ],
        },
        { type: 'work', key: 'work-live', summary: runningSummary },
      ],
    };

    const flat = flattenHistoryViewPage(page);
    expect(flat.hasMoreOlder).toBe(true);
    expect(flat.nextCursor).toBe('m-1');
    expect(flat.messages).toHaveLength(4);
    expect(flat.messages[1]?.role).toBe(HISTORY_WORK_ROLE);
    expect(flat.messages[1]?.id).toBe('m-2');

    const transcript = buildTranscriptItems(flat.messages, null, true);
    expect(transcript).toHaveLength(4);

    const doneWork = transcript[1]!;
    expect(doneWork.kind).toBe('activity');
    if (doneWork.kind === 'activity') {
      expect(doneWork.running).toBe(false);
      // Duration extends through the closing assistant reply timestamp (1_773_000 - 1_000_000).
      expect(doneWork.durationMs).toBe(773_000);
      expect(doneWork.deferredWork?.summary.toolCount).toBe(87);
      expect(buildActivityHeaderLabel(doneWork.steps, false, 'en', doneWork.deferredWork?.summary)).toBe(
        'Used 87 tools',
      );
      expect(
        resolveActivityGroupView({
          steps: doneWork.steps,
          running: false,
          expanded: false,
          hasDeferredWork: true,
        }).canToggle,
      ).toBe(true);
    }

    const liveWork = transcript[3]!;
    expect(liveWork.kind).toBe('activity');
    if (liveWork.kind === 'activity') {
      expect(liveWork.running).toBe(true);
      expect(liveWork.steps).toHaveLength(2);
      expect(liveWork.steps[0]?.verb).toBe('Edited');
      expect(liveWork.steps[0]?.target).toBe('shell.ts');
      expect(liveWork.steps[1]?.verb).toBe('Ran');
      expect(liveWork.steps[1]?.running).toBe(true);
    }
  });

  // Basis: Running work updates arrive via `maker:history-work-patch`, and folded raw pushes must not duplicate.
  // Gap: Patch baseRevision validation, in-place replacement, and folded push deduplication need direct verification.
  // Minimal failing input: Matching vs stale baseRevision patches and a pushed tool_use inside the folded timestamp range.
  // Tier: fast unit
  it('applies matching history-work-patch in place, rejects stale baseRevision, and deduplicates covered pushes', () => {
    const t0 = 1_700_000_010_000;
    const baseSummary = makeSummary({
      key: 'work-live',
      firstMessageId: 'm-10',
      lastMessageId: 'm-20',
      startedAtMs: t0,
      endedAtMs: t0 + 10_000,
      isStreaming: true,
      revision: 'rev-1',
    });
    const baseMessages = flattenHistoryViewPage({
      version: HISTORY_VIEW_VERSION,
      hasMore: false,
      nextCursor: null,
      items: [{ type: 'work', key: 'work-live', summary: baseSummary }],
    }).messages;

    const updatedSummary = makeSummary({
      key: 'work-live',
      firstMessageId: 'm-10',
      lastMessageId: 'm-25',
      liveMessageIds: ['history-live:c-live-15'],
      startedAtMs: t0,
      endedAtMs: t0 + 15_000,
      isStreaming: true,
      toolCount: 45,
      revision: 'rev-2',
    });

    const applied = applyHistoryWorkPatchToMessages(baseMessages, {
      version: HISTORY_VIEW_VERSION,
      sessionId: 's-1',
      baseRevision: 'rev-1',
      item: { type: 'work', key: 'work-live', summary: updatedSummary },
    });
    expect(applied.matched).toBe(true);

    const stale = applyHistoryWorkPatchToMessages(applied.messages, {
      version: HISTORY_VIEW_VERSION,
      sessionId: 's-1',
      baseRevision: 'rev-1',
      item: { type: 'work', key: 'work-live', summary: updatedSummary },
    });
    expect(stale.matched).toBe(false);

    const settledMessages = flattenHistoryViewPage({
      version: HISTORY_VIEW_VERSION,
      hasMore: false,
      nextCursor: null,
      items: [
        {
          type: 'work',
          key: 'work-live',
          summary: { ...updatedSummary, revision: 'raw-1', contentRevision: 'c-1' },
        },
      ],
    }).messages;
    expect(parseHistoryWorkMessage(settledMessages[0]!)?.summary.contentRevision).toBe('c-1');
    for (const [baseRevision, matched] of [['c-1', false], ['raw-1', true]] as const) {
      expect(
        applyHistoryWorkPatchToMessages(settledMessages, {
          version: HISTORY_VIEW_VERSION,
          sessionId: 's-1',
          baseRevision,
          item: { type: 'work', key: 'work-live', summary: updatedSummary },
        }).matched,
      ).toBe(matched);
    }

    // Known member IDs (boundary IDs or liveMessageIds) are deduplicated.
    expect(
      isMessageCoveredByHistoryWork(
        { id: 'm-10', role: 'tool_use', content: {}, createdAt: t0 },
        applied.messages,
      ),
    ).toBe(true);
    expect(
      isMessageCoveredByHistoryWork(
        { id: 'db-15', clientId: 'c-live-15', role: 'tool_use', content: {}, createdAt: t0 + 5_000 },
        applied.messages,
      ),
    ).toBe(true);
    // An unrelated visible parent tool_result overlapping the timestamp window must NOT be dropped.
    expect(
      isMessageCoveredByHistoryWork(
        {
          id: 'm-parent-image-result',
          role: 'tool_result',
          content: { images: [{ url: 'cindy-media://img-1' }] },
          createdAt: t0 + 5_000,
        },
        applied.messages,
      ),
    ).toBe(false);
    // Buffered first-read pushes: foldable mid-range tool rows are deduplicated, while visible tool results survive.
    expect(
      isBufferedPushCoveredByHistoryWork(
        { id: 'm-mid-read', role: 'tool_use', content: { toolName: 'Read', input: {} }, createdAt: t0 + 5_000 },
        applied.messages,
      ),
    ).toBe(true);
    expect(
      isBufferedPushCoveredByHistoryWork(
        {
          id: 'm-mid-img',
          role: 'tool_result',
          content: 'cindy-media://img-mid',
          createdAt: t0 + 5_000,
        },
        applied.messages,
      ),
    ).toBe(false);
    expect(
      isMessageCoveredByHistoryWork(
        { id: 'm-26', role: 'assistant', content: 'Final answer', createdAt: t0 + 16_000 },
        applied.messages,
      ),
    ).toBe(false);
  });

  // Basis: Expanding a deferred work group hydrates raw work-details messages into ActivitySteps.
  // Gap: Verify buildActivityStepsFromWorkMessages pairs tool_use/tool_result and distinguishes permanent vs transient view errors.
  // Minimal failing input: Raw tool_use + tool_result rows plus CHANNEL_NOT_ALLOWED vs UNSUPPORTED_CAPABILITY errors.
  // Tier: fast unit
  it('hydrates raw work-details messages and distinguishes permanent vs transient history-view errors', () => {
    const hydrated = buildActivityStepsFromWorkMessages([
      {
        id: 'w-1',
        role: 'tool_use',
        toolUseId: 'call-1',
        content: { toolName: 'Read', input: { file_path: '/repo/src/index.ts' } },
        createdAt: 1000,
      },
      {
        id: 'w-2',
        role: 'tool_result',
        toolUseId: 'call-1',
        content: 'export const ok = true;',
        createdAt: 1200,
      },
    ]);
    expect(hydrated.steps).toHaveLength(1);
    expect(hydrated.steps[0]?.category).toBe('read');
    expect(hydrated.steps[0]?.outputText).toBe('export const ok = true;');

    expect(isHistoryViewPermanentlyUnsupported(new Error('[CHANNEL_NOT_ALLOWED] unavailable'))).toBe(true);
    expect(isHistoryViewUnavailable(new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded'))).toBe(
      true,
    );
    expect(
      isHistoryViewPermanentlyUnsupported(
        new Error('[UNSUPPORTED_CAPABILITY] History view scan budget exceeded'),
      ),
    ).toBe(false);
  });

  // Basis: Running history_work summaries with Host workLines already own the pre-text tool rows;
  // subagent messages items can carry deferred child work, and out-of-order startedAtMs must keep host order.
  // Gap: Previously live tool_use events duplicated Host workLines, item.deferred on messages was dropped,
  // and unwrapMessages re-sorted earlier startedAtMs ahead of preceding messages.
  // Minimal failing input: (1) trailing running history_work + live tool_use + live text;
  // (2) messages item with deferred subagent summary; (3) [workA(start=1000), msg(1500), workB(start=1000)].
  // Tier: fast unit
  it('deduplicates pre-text live tools against workLines, keeps subagent deferred work, and preserves host order', async () => {
    await loadLocaleCatalog('zh-CN');
    const t0 = 1_700_000_010_000;
    const runningPage: HistoryViewPage<RawMessage & { id: string; clientId: string; createdAt: string }> = {
      version: HISTORY_VIEW_VERSION,
      hasMore: false,
      nextCursor: null,
      items: [
        {
          type: 'work',
          key: 'work-live',
          summary: makeSummary({
            key: 'work-live',
            firstMessageId: 'm-10',
            lastMessageId: 'm-12',
            startedAtMs: t0,
            endedAtMs: t0 + 3_000,
            isStreaming: true,
            toolCount: 2,
            revision: 'rev-live',
            lines: [
              {
                kind: 'tool',
                key: 'line-1',
                toolName: 'Read',
                status: 'running',
                descriptor: {
                  kind: 'file',
                  toolName: 'Read',
                  action: 'read',
                  filePath: '/repo/a.ts',
                  fileName: 'a.ts',
                },
              },
            ],
          }),
        },
      ],
    };
    const runningFlat = flattenHistoryViewPage(runningPage).messages;
    const withPreTextLive = buildTranscriptItems(
      runningFlat,
      {
        text: '',
        thinking: 'Checking a.ts',
        tools: [{ id: 'live-1', name: 'Read', input: '{"file_path":"/repo/a.ts"}', status: 'running' }],
        events: [
          {
            kind: 'tool',
            tool: { id: 'live-1', name: 'Read', input: '{"file_path":"/repo/a.ts"}', status: 'running' },
            atMs: t0 + 1_000,
          },
        ],
        startedAtMs: t0 + 500,
      },
      true,
    );
    expect(withPreTextLive).toHaveLength(1);
    expect(withPreTextLive[0]?.kind).toBe('activity');
    if (withPreTextLive[0]?.kind === 'activity') {
      // Only the Host-projected workLine is shown, not a duplicate live tool row.
      expect(withPreTextLive[0].steps).toHaveLength(1);
      expect(withPreTextLive[0].steps[0]?.target).toBe('a.ts');
    }

    // Once live text streams in, text and any subsequent live tools render after the work group.
    const withLiveText = buildTranscriptItems(
      runningFlat,
      {
        text: 'Found the issue.',
        thinking: '',
        tools: [{ id: 'live-1', name: 'Read', input: '{}', status: 'done' }],
        events: [
          {
            kind: 'tool',
            tool: { id: 'live-1', name: 'Read', input: '{}', status: 'done' },
            atMs: t0 + 1_000,
          },
          { kind: 'text', text: 'Found the issue.', atMs: t0 + 2_000 },
        ],
        startedAtMs: t0 + 500,
      },
      true,
    );
    expect(withLiveText.map((item) => item.kind)).toEqual(['activity', 'assistant']);

    // Subagent `item.deferred` is emitted with parentToolUseId intact, and host order survives unwrapMessages.
    const orderedPage: HistoryViewPage<RawMessage & { id: string; clientId: string; createdAt: string }> = {
      version: HISTORY_VIEW_VERSION,
      hasMore: false,
      nextCursor: null,
      items: [
        {
          type: 'work',
          key: 'work-a',
          summary: makeSummary({
            key: 'work-a',
            firstMessageId: 'm-1',
            lastMessageId: 'm-2',
            startedAtMs: t0,
            endedAtMs: t0 + 500,
            revision: 'rev-a',
          }),
        },
        {
          type: 'messages',
          key: 'msg-subagent',
          messages: [
            {
              id: 'm-3',
              clientId: 'c-3',
              role: 'assistant',
              content: 'Subagent spawned',
              createdAt: new Date(t0 + 1_500).toISOString(),
            },
          ],
          deferred: makeSummary({
            key: 'subagent-work',
            firstMessageId: 'm-4',
            lastMessageId: 'm-9',
            parentToolUseId: 'tool-sub-1',
            startedAtMs: t0 + 1_000,
            endedAtMs: t0 + 1_200,
            revision: 'rev-sub',
          }),
        },
        {
          type: 'work',
          key: 'work-b',
          summary: makeSummary({
            key: 'work-b',
            firstMessageId: 'm-10',
            lastMessageId: 'm-11',
            // Intentionally earlier startedAtMs than m-3 to test monotonic host-order clamping.
            startedAtMs: t0,
            endedAtMs: t0 + 400,
            revision: 'rev-b',
          }),
        },
      ],
    };

    const flattened = flattenHistoryViewPage(orderedPage).messages;
    expect(flattened.map((m) => m.id)).toEqual(['m-1', 'm-3', 'm-4', 'm-10']);
    const sorted = unwrapMessages(flattened);
    expect(sorted.map((m) => m.id)).toEqual(['m-1', 'm-3', 'm-4', 'm-10']);
    expect(parseHistoryWorkMessage(sorted[2]!)?.summary.parentToolUseId).toBe('tool-sub-1');

    // Multi-file `fileChange` workLine formats its count through locale-aware i18n.
    const multiFilePage = flattenHistoryViewPage({
      version: HISTORY_VIEW_VERSION,
      hasMore: false,
      nextCursor: null,
      items: [
        {
          type: 'work',
          key: 'work-mf',
          summary: makeSummary({
            key: 'work-mf',
            isStreaming: true,
            lines: [
              {
                kind: 'tool',
                key: 'mf-1',
                toolName: 'apply_patch',
                status: 'done',
                descriptor: {
                  kind: 'fileChange',
                  toolName: 'apply_patch',
                  changes: [
                    { path: '/repo/a.ts', fileName: 'a.ts', action: 'edit' },
                    { path: '/repo/b.ts', fileName: 'b.ts', action: 'edit' },
                  ],
                },
              },
            ],
          }),
        },
      ],
    });
    const mfTranscript = buildTranscriptItems(multiFilePage.messages, null, true);
    expect(mfTranscript[0]?.kind).toBe('activity');
    if (mfTranscript[0]?.kind === 'activity') {
      const step = mfTranscript[0].steps[0]!;
      expect(formatActivityTarget(step, 'en')).toBe('2 files');
      expect(formatActivityTarget(step, 'zh-CN')).toBe('2 个文件');
    }

    // Live tool suppression matches detail tools / projected lines, while preserving unrepresented `Agent` calls.
    const summaryWithRead = makeSummary({
      isStreaming: true,
      lines: [
        {
          kind: 'tool',
          key: 'l-read',
          toolName: 'Read',
          status: 'running',
          descriptor: { kind: 'file', toolName: 'Read', action: 'read', filePath: '/a.ts', fileName: 'a.ts' },
        },
      ],
    });
    expect(isLiveToolCoveredByWorkLines('Read', 'a.ts', summaryWithRead)).toBe(true);
    expect(isLiveToolCoveredByWorkLines('Agent', 'Explore repo', summaryWithRead)).toBe(false);
  });
});
