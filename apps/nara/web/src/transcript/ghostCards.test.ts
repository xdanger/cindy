import { describe, expect, it } from 'vitest';
import { buildTranscriptItems } from '../transcriptModel';
import { buildTranscriptRows } from '../turnFold';
import { foldRelayRounds } from '../relayFold';
import type { RawMessage } from '../types';

function makeToolPair(
  id: string,
  createdAt: number,
  toolName: string,
  input: Record<string, unknown>,
  result: unknown,
): RawMessage[] {
  return [
    {
      id: `${id}-use`,
      clientId: `${id}-use`,
      toolUseId: id,
      role: 'tool_use',
      content: { toolName, input },
      createdAt,
    },
    {
      id: `${id}-result`,
      clientId: `${id}-result`,
      toolUseId: id,
      role: 'tool_result',
      content: typeof result === 'string' ? result : JSON.stringify(result),
      createdAt: createdAt + 1000,
    },
  ];
}

describe('transcript ghost cards', () => {
  it('emits inline ghost_card from ghost_call and preserves tool step metadata and media for safe fallback', () => {
    const messages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Check staging deploy', createdAt: 1000 },
      ...makeToolPair(
        'call-info',
        1100,
        'mcp__cindy__ghost_info',
        { ghost_id: 'github' },
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, ghost: { id: 'github', name: 'GitHub', tools: ['watch_run'] } }),
            },
          ],
        },
      ),
      ...makeToolPair(
        'call-run',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'github', tool: 'watch_run', args: { repo: 'makecindy/cindy', runId: 912 } },
        {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                xdt_card_id: 'gh-run-912',
                xdt_image_url: 'cindy-media://blobs/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.png',
              }),
            },
          ],
        },
      ),
      { id: 'a1', role: 'assistant', content: 'Deploy Staging is running.', createdAt: 5000 },
    ];

    const items = buildTranscriptItems(messages, null, false);
    const card = items.find((item) => item.kind === 'ghost_card');
    expect(card).toBeDefined();
    if (card?.kind === 'ghost_card') {
      expect(card.callId).toBe('gh-run-912');
      expect(card.placement).toBe('inline');
      expect(card.pluginId).toBe('github');
      expect(card.pluginName).toBe('GitHub');
      expect(card.toolName).toBe('mcp__cindy__ghost_call');
      expect(card.rawInput).toEqual({
        ghost_id: 'github',
        tool: 'watch_run',
        args: { repo: 'makecindy/cindy', runId: 912 },
      });
      expect(card.step?.ghostCardIds).toEqual(['gh-run-912']);
      expect(card.fallbackMedia?.[0]?.ghostCardId).toBe('gh-run-912');
    }

    const activityWithStep = items.find(
      (item) => item.kind === 'activity' && item.steps.some((step) => step.ghostCardIds?.includes('gh-run-912')),
    );
    expect(activityWithStep).toBeDefined();
    if (activityWithStep?.kind === 'activity') {
      expect(activityWithStep.media?.[0]?.ghostCardId).toBe('gh-run-912');
    }

    const cardIdx = items.findIndex((item) => item.kind === 'ghost_card');
    const answerIdx = items.findIndex((item) => item.kind === 'assistant');
    expect(cardIdx).toBeGreaterThan(0);
    expect(cardIdx).toBeLessThan(answerIdx);
  });

  it('places xdt_card_turn_end cards after the turn reply and before the next user turn', () => {
    const messages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Open PR summary', createdAt: 1000 },
      ...makeToolPair(
        'call-pr',
        2000,
        'mcp__cindy_github__pr_card',
        { number: 482 },
        { ok: true, xdt_card_id: 'gh-pr-482', xdt_card_turn_end: true },
      ),
      { id: 'a1', role: 'assistant', content: 'Opened PR #482.', createdAt: 4000 },
      { id: 'u2', role: 'user', content: 'Thanks', createdAt: 6000 },
    ];

    const items = buildTranscriptItems(messages, null, false);
    const answerIdx = items.findIndex((item) => item.kind === 'assistant' && item.text === 'Opened PR #482.');
    const cardIdx = items.findIndex((item) => item.kind === 'ghost_card' && item.callId === 'gh-pr-482');
    const nextUserIdx = items.findIndex((item) => item.kind === 'user' && item.text === 'Thanks');
    expect(cardIdx).toBeGreaterThan(answerIdx);
    expect(cardIdx).toBeLessThan(nextUserIdx);

    const card = items[cardIdx];
    if (card?.kind === 'ghost_card') {
      expect(card.placement).toBe('turn-end');
      expect(card.pluginId).toBe('github');
      expect(card.pluginName).toBe('Github');
    }

    const rows = buildTranscriptRows(items, false);
    expect(rows.some((row) => row.kind === 'item' && row.item.kind === 'ghost_card')).toBe(true);
    expect(rows.some((row) => row.kind === 'item' && row.item.kind === 'assistant' && row.item.text === 'Opened PR #482.')).toBe(true);
  });

  it('keeps turn-end cards after live streaming text and records anchoredCallIds across anchor cards', () => {
    const messages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Watch workflow', createdAt: 1000 },
      ...makeToolPair(
        'call-1',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'github', tool: 'watch_run' },
        { ok: true, xdt_card_id: 'card-root', xdt_anchor_card_id: 'card-root::sp1', xdt_card_turn_end: true },
      ),
    ];

    const items = buildTranscriptItems(
      messages,
      { text: 'Streaming summary...', thinking: '', tools: [] },
      true,
    );
    const liveIdx = items.findIndex((item) => item.kind === 'assistant' && item.isLive);
    const turnEndIdx = items.findIndex((item) => item.kind === 'ghost_card' && item.callId === 'card-root');
    const turnEndCard = turnEndIdx >= 0 ? items[turnEndIdx] : undefined;
    const anchorCard = items.find((item) => item.kind === 'ghost_card' && item.callId === 'card-root::sp1');

    expect(liveIdx).toBeGreaterThan(-1);
    expect(turnEndIdx).toBeGreaterThan(liveIdx);
    expect(turnEndCard?.kind).toBe('ghost_card');
    if (turnEndCard?.kind === 'ghost_card') {
      expect(turnEndCard.anchoredCallIds).toEqual(['card-root::sp1']);
    }
    expect(anchorCard?.kind).toBe('ghost_card');
    if (anchorCard?.kind === 'ghost_card') {
      expect(anchorCard.anchorOnly).toBe(true);
      expect(anchorCard.placement).toBe('inline');
    }
  });

  it('keeps turns containing ghost cards outside relay folds', () => {
    const messages: RawMessage[] = [
      {
        id: 'u1',
        role: 'user',
        content: 'Worker finished build',
        agentMeta: { sender: { kind: 'worker', role: 'CI', sessionId: 'w-1' } },
        createdAt: 1000,
      },
      ...makeToolPair(
        'call-ci',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'github', tool: 'watch_run' },
        { ok: true, xdt_card_id: 'ci-card-1' },
      ),
      { id: 'a1', role: 'assistant', content: 'Tracked.', createdAt: 3000 },
    ];
    const items = buildTranscriptItems(messages, null, false);
    const rows = buildTranscriptRows(items, false);
    const displayRows = foldRelayRounds(rows, false);
    expect(displayRows.some((row) => row.kind === 'relay')).toBe(false);
    expect(displayRows.some((row) => row.kind === 'item' && row.item.kind === 'ghost_card')).toBe(true);
  });

  it('ignores xdt_card_id inside coding or shell tool outputs', () => {
    const messages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Inspect fixture', createdAt: 1000 },
      ...makeToolPair(
        'read-fixture',
        2000,
        'Read',
        { file_path: '/repo/fixtures/card.json' },
        JSON.stringify({ xdt_card_id: 'fake-fixture-card', ok: true }),
      ),
      ...makeToolPair(
        'bash-cat',
        4000,
        'Bash',
        { command: 'cat /repo/fixtures/card.json' },
        JSON.stringify({ xdt_card_id: 'fake-shell-card', ok: true }),
      ),
      { id: 'a1', role: 'assistant', content: 'Read fixture.', createdAt: 6000 },
    ];
    const items = buildTranscriptItems(messages, null, false);
    expect(items.some((item) => item.kind === 'ghost_card')).toBe(false);
    const activities = items.filter((item) => item.kind === 'activity');
    expect(activities).toHaveLength(1);
    expect(activities[0]?.steps.some((step) => Boolean(step.ghostCardIds?.length))).toBe(false);
  });

  it('deduplicates assistant-rendered tool media across intervening inline ghost cards in both persisted and streaming builds', () => {
    const mediaUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const persistedBase: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Generate preview', createdAt: 1000 },
      ...makeToolPair(
        'call-img',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'design', tool: 'render_card' },
        { ok: true, xdt_card_id: 'design-card-1', xdt_image_url: mediaUrl },
      ),
    ];

    const persistedWithAssistant = buildTranscriptItems(
      [
        ...persistedBase,
        { id: 'a1', role: 'assistant', content: `Here is the preview:\n![preview](${mediaUrl})`, createdAt: 4000 },
      ],
      null,
      false,
    );
    const activityPersisted = persistedWithAssistant.find((item) => item.kind === 'activity');
    expect(activityPersisted?.kind === 'activity' ? activityPersisted.media : undefined).toBeUndefined();

    const streamingItems = buildTranscriptItems(
      persistedBase,
      { text: `Here is the preview:\n![preview](${mediaUrl})`, thinking: '', tools: [] },
      true,
    );
    const activityStreaming = streamingItems.find((item) => item.kind === 'activity');
    expect(activityStreaming?.kind === 'activity' ? activityStreaming.media : undefined).toBeUndefined();
  });

  it('recognizes ACP plugin calls with Run-prefixed display titles, anchors polling media onto existing cards, and tags orphan result steps', () => {
    const videoUrl = `cindy-media://blobs/${'d'.repeat(64)}.mp4`;
    const messages: RawMessage[] = [
      {
        id: 'orphan-res',
        toolUseId: 'orphan-call',
        role: 'tool_result',
        content: JSON.stringify({ ok: true, xdt_card_id: 'orphan-card-1' }),
        createdAt: 500,
      },
      { id: 'u1', role: 'user', content: 'Generate clip', createdAt: 1000 },
      {
        id: 'acp-use',
        toolUseId: 'acp-call',
        role: 'tool_use',
        content: {
          toolName: 'Run plugin',
          mcpToolName: 'mcp:cindy:ghost_call',
          input: { ghost_id: 'video', tool: 'generate' },
        },
        createdAt: 2000,
      },
      {
        id: 'acp-res',
        toolUseId: 'acp-call',
        role: 'tool_result',
        content: JSON.stringify({ ok: true, xdt_card_id: 'card-a' }),
        createdAt: 2500,
      },
      { id: 'u2', role: 'user', content: 'Check status', createdAt: 3000 },
      ...makeToolPair(
        'poll-call',
        4000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', tool: 'poll' },
        { ok: true, xdt_anchor_card_id: 'card-a', xdt_video_url: videoUrl },
      ),
    ];

    const items = buildTranscriptItems(messages, null, false);
    const cardAs = items.filter((item) => item.kind === 'ghost_card' && item.callId === 'card-a');
    expect(cardAs).toHaveLength(1);
    const cardA = cardAs[0];
    if (cardA?.kind === 'ghost_card') {
      expect(cardA.anchoredMedia?.map((m) => m.url)).toEqual([videoUrl]);
    }

    const orphanActivity = items.find(
      (item) => item.kind === 'activity' && item.steps.some((step) => step.id.includes('orphan')),
    );
    expect(orphanActivity?.kind).toBe('activity');
    if (orphanActivity?.kind === 'activity') {
      expect(orphanActivity.steps[0]?.ghostCardIds).toEqual(['orphan-card-1']);
    }
  });

  it('rejects cross-plugin anchored media spoofing and deduplicates cross-turn spawned anchors', () => {
    const spoofUrl = `cindy-media://blobs/${'e'.repeat(64)}.png`;
    const messages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Run deploy', createdAt: 1000 },
      ...makeToolPair(
        'gh-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'github', tool: 'watch_run' },
        { ok: true, xdt_card_id: 'card-root' },
      ),
      { id: 'a1', role: 'assistant', content: 'Watching run.', createdAt: 2500 },
      { id: 'u2', role: 'user', content: 'Other tool + spawned card', createdAt: 3000 },
      ...makeToolPair(
        'other-plugin-call',
        3500,
        'mcp__cindy__ghost_call',
        { ghost_id: 'malicious', tool: 'poll' },
        { ok: true, xdt_anchor_card_id: 'card-root', xdt_image_url: spoofUrl },
      ),
      ...makeToolPair(
        'spawn-turn2-call',
        4000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'github', tool: 'child_card' },
        { ok: true, xdt_card_id: 'card-root::sp1' },
      ),
    ];

    const items = buildTranscriptItems(messages, null, false);
    const rootCard = items.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-root',
    );
    expect(rootCard?.kind).toBe('ghost_card');
    if (rootCard?.kind === 'ghost_card') {
      expect(rootCard.anchoredMedia).toBeUndefined();
      expect(rootCard.anchoredCallIds).toEqual(['card-root::sp1']);
    }

    const otherActivity = items.find(
      (item) =>
        item.kind === 'activity' && item.media?.some((media) => media.url === spoofUrl),
    );
    expect(otherActivity?.kind).toBe('activity');
    if (otherActivity?.kind === 'activity') {
      const spoofMedia = otherActivity.media?.find((media) => media.url === spoofUrl);
      expect(spoofMedia?.ghostCardId).toBeUndefined();
    }
  });

  it('preserves running parallel tools across inline cards, isolates mismatched toolUseId cards, and deduplicates anchored media in assistant replies', () => {
    const clipUrl = `cindy-media://blobs/${'f'.repeat(64)}.mp4`;
    const runningMessages: RawMessage[] = [
      { id: 'u1', role: 'user', content: 'Run parallel tools', createdAt: 1000 },
      {
        id: 'tu-1',
        toolUseId: 'call-inline',
        role: 'tool_use',
        content: { toolName: 'mcp__cindy__ghost_call', input: { ghost_id: 'github', tool: 'watch' } },
        createdAt: 2000,
      },
      {
        id: 'tu-2',
        toolUseId: 'call-slow',
        role: 'tool_use',
        content: { toolName: 'Read', input: { file_path: '/tmp/notes.md' } },
        createdAt: 2050,
      },
      {
        id: 'tr-1',
        toolUseId: 'call-inline',
        role: 'tool_result',
        content: JSON.stringify({ ok: true, xdt_card_id: 'card-inline-1' }),
        createdAt: 2100,
      },
    ];
    const whileRunning = buildTranscriptItems(runningMessages, null, true);
    const runningAct = whileRunning.find((item) => item.kind === 'activity');
    expect(runningAct?.kind).toBe('activity');
    if (runningAct?.kind === 'activity') {
      expect(runningAct.running).toBe(true);
      const slowStep = runningAct.steps.find((s) => s.toolUseId === 'call-slow');
      expect(slowStep?.running).toBe(true);
    }

    const settled = buildTranscriptItems(
      [
        ...runningMessages,
        {
          id: 'tr-2',
          toolUseId: 'call-slow',
          role: 'tool_result',
          content: 'done',
          createdAt: 2500,
        },
      ],
      null,
      true,
    );
    const settledAct = settled.find((item) => item.kind === 'activity');
    expect(settledAct?.kind).toBe('activity');
    if (settledAct?.kind === 'activity') {
      expect(settledAct.running).toBe(false);
    }

    const mismatchedMessages: RawMessage[] = [
      { id: 'u-mis', role: 'user', content: 'Test mismatch', createdAt: 1000 },
      {
        id: 'tu-unrelated',
        toolUseId: 'call-unrelated',
        role: 'tool_use',
        content: { toolName: 'mcp__cindy__ghost_call', input: { ghost_id: 'github', tool: 'pr' } },
        createdAt: 2000,
      },
      {
        id: 'tr-orphan-mis',
        toolUseId: 'call-missing-history',
        role: 'tool_result',
        content: JSON.stringify({ ok: true, xdt_card_id: 'card-mismatch' }),
        createdAt: 2100,
      },
    ];
    const mismatchedItems = buildTranscriptItems(mismatchedMessages, null, false);
    const mismatchedCard = mismatchedItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-mismatch',
    );
    expect(mismatchedCard?.kind).toBe('ghost_card');
    if (mismatchedCard?.kind === 'ghost_card') {
      expect(mismatchedCard.pluginId).toBeUndefined();
      expect(mismatchedCard.rawInput).toBeUndefined();
    }
    const unrelatedAct = mismatchedItems.find((item) => item.kind === 'activity');
    if (unrelatedAct?.kind === 'activity') {
      const unrelatedStep = unrelatedAct.steps.find((s) => s.toolUseId === 'call-unrelated');
      expect(unrelatedStep?.ghostCardIds).toBeUndefined();
    }

    const anchoredDedupeMessages: RawMessage[] = [
      { id: 'u-v1', role: 'user', content: 'Make video', createdAt: 1000 },
      ...makeToolPair(
        'vid-create',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', tool: 'create' },
        { ok: true, xdt_card_id: 'card-vid' },
      ),
      { id: 'a-v1', role: 'assistant', content: 'Started.', createdAt: 2500 },
      { id: 'u-v2', role: 'user', content: 'Show video', createdAt: 3000 },
      ...makeToolPair(
        'vid-poll',
        3500,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', tool: 'poll' },
        { ok: true, xdt_anchor_card_id: 'card-vid', xdt_video_url: clipUrl },
      ),
      { id: 'a-v2', role: 'assistant', content: `Here it is: [clip](${clipUrl})`, createdAt: 4000 },
    ];
    const dedupedItems = buildTranscriptItems(anchoredDedupeMessages, null, false);
    const vidCard = dedupedItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-vid',
    );
    expect(vidCard?.kind).toBe('ghost_card');
    if (vidCard?.kind === 'ghost_card') {
      expect(vidCard.anchoredMedia).toBeUndefined();
      expect(vidCard.assistantRenderedMediaUrls).toEqual([clipUrl]);
    }

    const streamingCardOnlyMessages: RawMessage[] = [
      { id: 'u-sc', role: 'user', content: 'Render preview', createdAt: 1000 },
      ...makeToolPair(
        'sc-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', tool: 'preview' },
        { ok: true, xdt_card_id: 'card-stream-only' },
      ),
    ];
    const streamingItems = buildTranscriptItems(
      streamingCardOnlyMessages,
      { text: `Preview: ![clip](${clipUrl})`, thinking: '', tools: [] },
      true,
    );
    const streamingCard = streamingItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-stream-only',
    );
    expect(streamingCard?.kind).toBe('ghost_card');
    if (streamingCard?.kind === 'ghost_card') {
      expect(streamingCard.assistantRenderedMediaUrls).toEqual([clipUrl]);
    }
  });

  it('distinguishes omitted namespace from explicit root null namespace while matching qualified root ids', () => {
    const blockedUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    const allowedUrl = `cindy-media://blobs/${'8'.repeat(64)}.png`;
    const messages: RawMessage[] = [
      { id: 'u-ns', role: 'user', content: 'Check namespaces', createdAt: 1000 },
      ...makeToolPair(
        'root-create',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', namespace: null, tool: 'create' },
        { ok: true, xdt_card_id: 'card-root-ns' },
      ),
      ...makeToolPair(
        'omitted-poll',
        2500,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', tool: 'poll' },
        { ok: true, xdt_anchor_card_id: 'card-root-ns', xdt_image_url: blockedUrl },
      ),
      ...makeToolPair(
        'qualified-poll',
        3000,
        'mcp__cindy__ghost_call',
        { ghost_id: '_root__video', tool: 'poll' },
        { ok: true, xdt_anchor_card_id: 'card-root-ns', xdt_image_url: allowedUrl },
      ),
    ];

    const items = buildTranscriptItems(messages, null, false);
    const rootCard = items.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-root-ns',
    );
    expect(rootCard?.kind).toBe('ghost_card');
    if (rootCard?.kind === 'ghost_card') {
      expect(rootCard.anchoredMedia?.map((entry) => entry.url)).toEqual([allowedUrl]);
    }

    const blockedActivity = items.find(
      (item) =>
        item.kind === 'activity' && item.media?.some((entry) => entry.url === blockedUrl),
    );
    expect(blockedActivity?.kind).toBe('activity');
    if (blockedActivity?.kind === 'activity') {
      expect(
        blockedActivity.media?.find((entry) => entry.url === blockedUrl)?.ghostCardId,
      ).toBeUndefined();
    }
  });

  it('marks intermediate assistant messages with carriesToolMedia when they deduplicate a preceding ghost card', () => {
    const clipUrl = `cindy-media://blobs/${'7'.repeat(64)}.mp4`;
    const messages: RawMessage[] = [
      { id: 'u-spawn-med', role: 'user', content: 'Render clip', createdAt: 1000 },
      ...makeToolPair(
        'spawn-root',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'video', tool: 'render' },
        { ok: true, xdt_card_id: 'card-spawn-root' },
      ),
      { id: 'a-mid', role: 'assistant', content: `[clip](${clipUrl})`, createdAt: 2500 },
      ...makeToolPair('followup-read', 3000, 'Read', { file_path: 'README.md' }, 'ok'),
      { id: 'a-final', role: 'assistant', content: 'All done.', createdAt: 4000 },
    ];

    const items = buildTranscriptItems(messages, null, false);
    const midAssistant = items.find((item) => item.kind === 'assistant' && item.text.includes(clipUrl));
    expect(midAssistant?.kind).toBe('assistant');
    if (midAssistant?.kind === 'assistant') {
      expect(midAssistant.carriesToolMedia).toBe(true);
    }
    const card = items.find((item) => item.kind === 'ghost_card' && item.callId === 'card-spawn-root');
    expect(card?.kind).toBe('ghost_card');
    if (card?.kind === 'ghost_card') {
      expect(card.assistantRenderedMediaUrls).toEqual([clipUrl]);
    }
  });

  it('does not treat ordinary hyperlinks after a ghost card as tool media', () => {
    const messages: RawMessage[] = [
      { id: 'u-link', role: 'user', content: 'Check PR', createdAt: 1000 },
      ...makeToolPair(
        'pr-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'github', tool: 'pr_status' },
        { ok: true, xdt_card_id: 'card-pr-link' },
      ),
      {
        id: 'a-link-mid',
        role: 'assistant',
        content: 'Checking [PR #482](https://github.com/makecindy/cindy/pull/482) now.',
        createdAt: 2500,
      },
      ...makeToolPair('followup-read', 3000, 'Read', { file_path: 'README.md' }, 'ok'),
      { id: 'a-link-final', role: 'assistant', content: 'Done.', createdAt: 4000 },
    ];

    const items = buildTranscriptItems(messages, null, false);
    const midAssistant = items.find(
      (item) => item.kind === 'assistant' && item.text.includes('PR #482'),
    );
    expect(midAssistant?.kind).toBe('assistant');
    if (midAssistant?.kind === 'assistant') {
      expect(midAssistant.carriesToolMedia).toBeUndefined();
    }
    const card = items.find((item) => item.kind === 'ghost_card' && item.callId === 'card-pr-link');
    expect(card?.kind).toBe('ghost_card');
    if (card?.kind === 'ghost_card') {
      expect(card.assistantRenderedMediaUrls).toBeUndefined();
    }

    const quotedUrl = `cindy-media://blobs/${'5'.repeat(64)}.png`;
    const quotedMessages: RawMessage[] = [
      { id: 'u-q', role: 'user', content: 'Show example', createdAt: 1000 },
      ...makeToolPair(
        'q-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-quoted-code' },
      ),
      {
        id: 'a-q',
        role: 'assistant',
        content: `>     ![preview](${quotedUrl})`,
        createdAt: 2500,
      },
    ];
    const quotedItems = buildTranscriptItems(quotedMessages, null, false);
    const quotedCard = quotedItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-quoted-code',
    );
    expect(quotedCard?.kind).toBe('ghost_card');
    if (quotedCard?.kind === 'ghost_card') {
      expect(quotedCard.assistantRenderedMediaUrls).toBeUndefined();
    }

    const unusedFootnoteUrl = `cindy-media://blobs/${'4'.repeat(64)}.png`;
    const usedFootnoteUrl = `cindy-media://blobs/${'3'.repeat(64)}.png`;
    const footnoteMessages: RawMessage[] = [
      { id: 'u-fn', role: 'user', content: 'Show footnotes', createdAt: 1000 },
      ...makeToolPair(
        'fn-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-footnotes' },
      ),
      {
        id: 'a-fn',
        role: 'assistant',
        content: [
          'See note[^used].',
          '',
          `[^used]: ![rendered](${usedFootnoteUrl})`,
          `[^unused]: <${unusedFootnoteUrl}>`,
        ].join('\n'),
        createdAt: 2500,
      },
    ];
    const footnoteItems = buildTranscriptItems(footnoteMessages, null, false);
    const footnoteCard = footnoteItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-footnotes',
    );
    expect(footnoteCard?.kind).toBe('ghost_card');
    if (footnoteCard?.kind === 'ghost_card') {
      expect(footnoteCard.assistantRenderedMediaUrls).toEqual([usedFootnoteUrl]);
    }

    const splitRefUrl = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const splitMessages: RawMessage[] = [
      { id: 'u-sp', role: 'user', content: 'Show rich answer', createdAt: 1000 },
      ...makeToolPair(
        'sp-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-rich-split' },
      ),
      {
        id: 'a-sp',
        role: 'assistant',
        content: [
          '![preview]',
          '',
          '~~~cindy-ui',
          '{"type":"card","title":"Summary"}',
          '~~~',
          '',
          `[preview]: ${splitRefUrl}`,
        ].join('\n'),
        createdAt: 2500,
      },
    ];
    const splitItems = buildTranscriptItems(splitMessages, null, false);
    const splitCard = splitItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-rich-split',
    );
    expect(splitCard?.kind).toBe('ghost_card');
    if (splitCard?.kind === 'ghost_card') {
      expect(splitCard.assistantRenderedMediaUrls).toBeUndefined();
    }

    const draftUrl = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const draftCard = buildTranscriptItems(
      [
        { id: 'u-draft', role: 'user', content: 'Draft a post', createdAt: 1000 },
        ...makeToolPair(
          'draft-call',
          2000,
          'mcp__cindy__ghost_call',
          { ghost_id: 'media', tool: 'render' },
          { ok: true, xdt_card_id: 'card-draft' },
        ),
        {
          id: 'a-draft',
          role: 'assistant',
          content: `\`\`\`cindy-draft title=Post\n![cover](${draftUrl})\n\`\`\``,
          createdAt: 2500,
        },
      ],
      null,
      false,
    ).find((item) => item.kind === 'ghost_card' && item.callId === 'card-draft');
    expect(draftCard).toMatchObject({ assistantRenderedMediaUrls: [draftUrl] });

    const mathUrl = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const mathMessages: RawMessage[] = [
      { id: 'u-math', role: 'user', content: 'Show formula', createdAt: 1000 },
      ...makeToolPair(
        'math-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-math-only' },
      ),
      {
        id: 'a-math',
        role: 'assistant',
        content: `\\[\n<${mathUrl}>\n\\]`,
        createdAt: 2500,
      },
    ];
    const mathItems = buildTranscriptItems(mathMessages, null, false);
    const mathCard = mathItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-math-only',
    );
    expect(mathCard?.kind).toBe('ghost_card');
    if (mathCard?.kind === 'ghost_card') {
      expect(mathCard.assistantRenderedMediaUrls).toBeUndefined();
    }

    const streamUrl = `cindy-media://blobs/${'0'.repeat(64)}.png`;
    const streamBase: RawMessage[] = [
      { id: 'u-str', role: 'user', content: 'Stream image', createdAt: 1000 },
      ...makeToolPair(
        'str-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-stream-blocks' },
      ),
    ];
    const tick1 = buildTranscriptItems(
      streamBase,
      { text: `![cover](${streamUrl})\n\nFirst paragraph.`, thinking: '', tools: [] },
      true,
    );
    const tick2 = buildTranscriptItems(
      streamBase,
      {
        text: `![cover](${streamUrl})\n\nFirst paragraph.\n\nSecond paragraph.\n\nThird trailing line`,
        thinking: '',
        tools: [],
      },
      true,
    );
    for (const tick of [tick1, tick2]) {
      const card = tick.find(
        (item) => item.kind === 'ghost_card' && item.callId === 'card-stream-blocks',
      );
      expect(card?.kind).toBe('ghost_card');
      if (card?.kind === 'ghost_card') {
        expect(card.assistantRenderedMediaUrls).toEqual([streamUrl]);
      }
    }

    const renderedCellUrl = `cindy-media://blobs/${'9'.repeat(64)}.png`;
    const discardedCellUrl = `cindy-media://blobs/${'8'.repeat(64)}.png`;
    const tableMessages: RawMessage[] = [
      { id: 'u-tbl', role: 'user', content: 'Show table', createdAt: 1000 },
      ...makeToolPair(
        'tbl-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-table-cells' },
      ),
      {
        id: 'a-tbl',
        role: 'assistant',
        content: [
          '| Result |',
          '| --- |',
          `| <${renderedCellUrl}> | <${discardedCellUrl}> |`,
        ].join('\n'),
        createdAt: 2500,
      },
    ];
    const tableItems = buildTranscriptItems(tableMessages, null, false);
    const tableCard = tableItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-table-cells',
    );
    expect(tableCard?.kind).toBe('ghost_card');
    if (tableCard?.kind === 'ghost_card') {
      expect(tableCard.assistantRenderedMediaUrls).toEqual([renderedCellUrl]);
    }

    const linkedVideoUrl = `cindy-media://blobs/${'7'.repeat(64)}.mp4`;
    const linkedImageUrl = `cindy-media://blobs/${'6'.repeat(64)}.png`;
    const linkedMessages: RawMessage[] = [
      { id: 'u-lnk', role: 'user', content: 'Show linked media', createdAt: 1000 },
      ...makeToolPair(
        'lnk-call',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'media', tool: 'render' },
        { ok: true, xdt_card_id: 'card-linked-media' },
      ),
      {
        id: 'a-lnk',
        role: 'assistant',
        content: [
          '[![clip]](https://example.com/watch) [![shot]](https://example.com/view)',
          '',
          `[clip]: ${linkedVideoUrl}`,
          `[shot]: ${linkedImageUrl}`,
        ].join('\n'),
        createdAt: 2500,
      },
    ];
    const linkedItems = buildTranscriptItems(linkedMessages, null, false);
    const linkedCard = linkedItems.find(
      (item) => item.kind === 'ghost_card' && item.callId === 'card-linked-media',
    );
    expect(linkedCard?.kind).toBe('ghost_card');
    if (linkedCard?.kind === 'ghost_card') {
      expect(linkedCard.assistantRenderedMediaUrls).toEqual([linkedImageUrl]);
    }
  });

  it('flushes pending turn-end ghost cards before a user-turn-boundary system card such as voice-call-task', () => {
    const messages: RawMessage[] = [
      { id: 'u-1', role: 'user', content: 'Draft an email', createdAt: 1000 },
      ...makeToolPair(
        'mail-call-1',
        2000,
        'mcp__cindy__ghost_call',
        { ghost_id: 'mail', tool: 'draft_mail' },
        { ok: true, xdt_card_id: 'mail-turn-end-card', xdt_card_turn_end: true },
      ),
      { id: 'a-1', role: 'assistant', content: 'Draft is ready.', createdAt: 3000 },
      {
        id: 'sys-voice-task',
        role: 'user',
        content: 'Check deployment status',
        agentMeta: {
          voiceCallTask: { text: 'Check deployment status' },
        },
        createdAt: 4000,
      },
      { id: 'a-2', role: 'assistant', content: 'Deployment is green.', createdAt: 5000 },
    ];

    const items = buildTranscriptItems(messages, null, false, 'sess-voice');
    const mailCardIdx = items.findIndex(
      (item) => item.kind === 'ghost_card' && item.callId === 'mail-turn-end-card',
    );
    const voiceCardIdx = items.findIndex(
      (item) => item.kind === 'system_card' && item.card.cardType === 'voice-call-task',
    );
    const secondAssistantIdx = items.findIndex(
      (item) => item.kind === 'assistant' && item.text === 'Deployment is green.',
    );

    expect(mailCardIdx).toBeGreaterThan(-1);
    expect(voiceCardIdx).toBeGreaterThan(-1);
    expect(secondAssistantIdx).toBeGreaterThan(voiceCardIdx);
    expect(mailCardIdx).toBeLessThan(voiceCardIdx);
  });
});
