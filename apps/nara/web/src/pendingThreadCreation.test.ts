// Basis: Instant navigation + optimistic user message rendering when creating a new thread in Nara Web.
// Coverage gap: verifies optimistic thread/message synthesis (including serialized attachment refs),
// deduplicated sidebar merging, transcript merging, and replacing optimistic placeholders with
// authoritative persisted rows carrying the same clientId.
// Minimal failing input: new thread with image + PDF attachments where local-db:messages:created
// arrives with matching clientId and materialized cindy-media:// URLs.
// Tier: unit
import { describe, expect, it, vi } from 'vitest';
import { buildUploadedAttachment } from './attachments';
import {
  buildOptimisticThread,
  buildOptimisticUserMessage,
  isPendingCreationConfirmedByMessage,
  mergeMessagesWithPendingCreation,
  mergeThreadsWithPendingCreations,
  replaceWithSettledRow,
  upsertPushedMessage,
  type PendingThreadCreation,
  resendFirstMessage,
} from './pendingThreadCreation';
import type { RawMessage, UnifiedThread } from './types';

describe('pendingThreadCreation helpers', () => {
  const sampleAttachment = buildUploadedAttachment({
    ossKey: 'agent-net-v3/11111111-1111-4111-8111-111111111111/account%3Au1/-/22222222-2222-4222-8222-222222222222/' + 'a'.repeat(64) + '/image%2Fpng',
    name: 'screenshot.png',
    size: 4096,
    sha256: 'b'.repeat(64),
    mimeType: 'image/png',
  });

  it('builds optimistic thread and persisted-format user message for immediate rendering', () => {
    const thread = buildOptimisticThread({
      threadId: 'dev-1::sess-1',
      sessionId: 'sess-1',
      executorId: 'dev-1',
      executorName: 'siena',
      workingDir: '/Users/demo/project',
      agentKind: 'codex',
      model: 'gpt-6.2-sol',
      prompt: 'Check screenshot and PDF',
      attachments: [sampleAttachment],
      fallbackTitle: 'New thread',
      now: 1700000000000,
    });
    expect(thread).toMatchObject({
      id: 'dev-1::sess-1',
      executorName: 'siena',
      projectName: 'project',
      title: 'Check screenshot and PDF',
      running: true,
      executorOnline: true,
    });

    const aliasedThread = buildOptimisticThread({
      threadId: 'dev-1::sess-2',
      sessionId: 'sess-2',
      executorId: 'dev-1',
      executorName: 'siena',
      workingDir: '/Users/demo/Work/xdanger/cindy',
      projectName: 'Cindy Custom Name',
      prompt: 'Check alias',
      fallbackTitle: 'New thread',
      now: 1700000000000,
    });
    expect(aliasedThread.projectName).toBe('Cindy Custom Name');

    const msg = buildOptimisticUserMessage({
      clientId: 'cid-1',
      prompt: 'Check screenshot and PDF',
      attachments: [sampleAttachment],
      now: 1700000000000,
    });
    expect(msg).not.toBeNull();
    expect(msg?.clientId).toBe('cid-1');
    expect(msg?.id).toBeUndefined();
    const parsed = JSON.parse(String(msg?.content));
    expect(parsed.text).toBe('Check screenshot and PDF');
    expect(parsed.images).toHaveLength(1);
    expect(parsed.images[0].originalName).toBe('screenshot.png');

    // Empty prompt & no attachments produces no optimistic user message
    expect(buildOptimisticUserMessage({ clientId: 'cid-2', prompt: '   ', attachments: [] })).toBeNull();
  });

  it('merges pending threads into active list without duplicating synced threads', () => {
    const optimisticThread = buildOptimisticThread({
      threadId: 'dev-1::sess-1',
      sessionId: 'sess-1',
      executorId: 'dev-1',
      executorName: 'siena',
      prompt: 'Pending',
      fallbackTitle: 'New thread',
      now: 2000,
    });
    const optimisticMessage = buildOptimisticUserMessage({
      clientId: 'cid-1',
      prompt: 'Pending',
      now: 2000,
    });
    const pending: PendingThreadCreation = {
      threadId: 'dev-1::sess-1',
      executorId: 'dev-1',
      sessionId: 'sess-1',
      clientId: 'cid-1',
      payload: { executorId: 'dev-1', prompt: 'Pending' },
      optimisticThread,
      optimisticMessage,
      status: 'creating',
      sessionCreated: false,
      uncertainTimeout: false,
      error: null,
      createdAt: 2000,
    };
    const existing: UnifiedThread = {
      ...optimisticThread,
      id: 'dev-1::sess-old',
      sessionId: 'sess-old',
      title: 'Existing',
      createdAt: 1000,
      updatedAt: 1000,
    };

    const merged = mergeThreadsWithPendingCreations([existing], { [pending.threadId]: pending }, 'active');
    expect(merged.map((t) => t.id)).toEqual(['dev-1::sess-1', 'dev-1::sess-old']);
    // Archived view does not include pending active creations
    expect(mergeThreadsWithPendingCreations([existing], { [pending.threadId]: pending }, 'archived')).toEqual([
      existing,
    ]);
    // Once authoritative thread appears, no duplicate is added
    const deduped = mergeThreadsWithPendingCreations(
      [optimisticThread, existing],
      { [pending.threadId]: pending },
      'active',
    );
    expect(deduped.map((t) => t.id)).toEqual(['dev-1::sess-1', 'dev-1::sess-old']);
  });

  it('replaces optimistic placeholder with authoritative pushed message on matching clientId', () => {
    const optimistic: RawMessage = {
      clientId: 'cid-1',
      role: 'user',
      content: '{"text":"hi","images":[{"url":"xdt-oss-attach://m/abc","originalName":"a.png"}]}',
    };
    const authoritative: RawMessage = {
      id: 'msg-server-1',
      clientId: 'cid-1',
      role: 'user',
      content: '{"text":"hi","images":[{"url":"cindy-media://blobs/xyz","originalName":"a.png"}]}',
    };

    const replaced = upsertPushedMessage([optimistic], authoritative);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]).toEqual(authoritative);

    // Duplicate push of same authoritative message is a no-op
    expect(upsertPushedMessage(replaced, authoritative)).toBe(replaced);

    // Transcript merger does not re-append optimistic message once authoritative copy exists
    const pending = {
      clientId: 'cid-1',
      optimisticMessage: optimistic,
    } as PendingThreadCreation;
    expect(mergeMessagesWithPendingCreation(replaced, pending)).toBe(replaced);
    expect(mergeMessagesWithPendingCreation([], pending)).toEqual([optimistic]);

    // Late push reconciliation matches only authoritative persisted rows with the same clientId
    expect(isPendingCreationConfirmedByMessage(pending, authoritative)).toBe(true);
    expect(isPendingCreationConfirmedByMessage(pending, optimistic)).toBe(false);
    expect(
      isPendingCreationConfirmedByMessage(pending, { ...authoritative, clientId: 'other-cid' }),
    ).toBe(false);
  });

  it('applies how a held background command ended and ignores older repeats', () => {
    const call = (agentMeta?: Record<string, unknown>): RawMessage => ({
      id: 'row-bg',
      clientId: 'row-bg',
      toolUseId: 'c1',
      role: 'tool_use',
      content: { toolName: 'Bash', input: { command: 'make', run_in_background: true } },
      ...(agentMeta ? { agentMeta } : {}),
    });
    const ended = call({
      agentTaskStatus: 'failed',
      backgroundBashResult: { taskId: 'b1', summary: 'exit code 1' },
    });
    const settled = upsertPushedMessage([call({ model: 'm' })], ended);
    expect(settled).toHaveLength(1);
    expect(settled[0]!.agentMeta).toEqual({ model: 'm', ...ended.agentMeta });
    expect(upsertPushedMessage(settled, ended)).toBe(settled);
    expect(upsertPushedMessage(settled, call())).toBe(settled);
    const replayed = upsertPushedMessage(
      settled,
      call({ agentTaskStatus: 'failed', backgroundBashResult: { taskId: 'b1' } }),
    );
    expect(replayed).toBe(settled);
    expect(replayed[0]!.agentMeta).toEqual(settled[0]!.agentMeta);
    expect(
      upsertPushedMessage(
        settled,
        call({ agentTaskStatus: 'failed', backgroundBashResult: { taskId: 'b1', summary: undefined } }),
      ),
    ).toBe(settled);
    expect(
      upsertPushedMessage(
        settled,
        call({ agentTaskStatus: 'failed', backgroundBashResult: { taskId: 'b1', summary: '' } }),
      ),
    ).toBe(settled);

    const updated = upsertPushedMessage(
      settled,
      call({ agentTaskStatus: 'failed', backgroundBashResult: { taskId: 'b1', summary: 'exit code 2' } }),
    );
    expect(updated[0]!.agentMeta).toEqual({
      model: 'm',
      agentTaskStatus: 'failed',
      backgroundBashResult: { taskId: 'b1', summary: 'exit code 2' },
    });

    const noTaskIdHeld = [
      call({ agentTaskStatus: 'failed', backgroundBashResult: { summary: 'exit code 1' } }),
    ];
    const noTaskIdIncoming = upsertPushedMessage(
      noTaskIdHeld,
      call({ agentTaskStatus: 'failed', backgroundBashResult: { exitCode: 2 } }),
    );
    expect(noTaskIdIncoming[0]!.agentMeta).toEqual({
      agentTaskStatus: 'failed',
      backgroundBashResult: { exitCode: 2 },
    });
    expect(
      Object.prototype.hasOwnProperty.call(
        noTaskIdIncoming[0]!.agentMeta!.backgroundBashResult as Record<string, unknown>,
        'summary',
      ),
    ).toBe(false);

    expect(
      upsertPushedMessage(
        settled,
        call({ agentTaskStatus: 'failed', backgroundBashResult: 'not-a-record' }),
      ),
    ).toBe(settled);
  });

  // Basis: the host re-sends a Codex plan row under its existing id when the turn ends. Dropping
  //   it as a duplicate left the finished plan pinned above the composer as if still running.
  // Minimal failing input: a held `update_plan` row, then the same id with `terminalPlanSnapshot`.
  it('applies the closing version of a held plan row, and still ignores other repeats', () => {
    const plan = (extra?: Record<string, unknown>): RawMessage => ({
      id: 'row-1',
      clientId: 'row-1',
      rowid: 7,
      toolUseId: 'plan:turn-1',
      role: 'tool_use',
      content: { toolName: 'update_plan', input: { plan: [{ step: 'a', status: 'in_progress' }] }, ...extra },
    });
    const held = [plan()];

    const { rowid: _rowid, ...pushedSealed } = plan({ terminalPlanSnapshot: true });
    const sealed = upsertPushedMessage(held, pushedSealed);
    expect(sealed).toHaveLength(1);
    expect((sealed[0]!.content as Record<string, unknown>).terminalPlanSnapshot).toBe(true);
    expect(sealed[0]!.rowid).toBe(7);

    const failed = upsertPushedMessage(held, {
      ...plan(),
      content: JSON.stringify({ toolName: 'update_plan', input: { plan: [] }, turnCompleted: false }),
    });
    expect(failed[0]!.content).toContain('"turnCompleted":false');

    // An ordinary repeat may be older than the row a history read already brought in.
    expect(upsertPushedMessage(sealed, plan())).toBe(sealed);
  });

  it('applies a failed-attempt settlement to a reply already shown, and never takes it back', () => {
    const reply: RawMessage = {
      id: 'm1',
      clientId: 'c1',
      role: 'assistant',
      content: 'Half an answer',
      agentMeta: { turnCostUsd: 0.1 },
    };
    const marker = { threadId: 't', turnId: 'turn', attempt: 1, itemId: 'i1' };
    const settled = upsertPushedMessage([reply], {
      ...reply,
      agentMeta: { failedSamplingAttempt: marker, turnCompleted: false },
    });
    expect(settled[0]!.agentMeta).toEqual({ turnCostUsd: 0.1, failedSamplingAttempt: marker, turnCompleted: false });
    expect(upsertPushedMessage(settled, reply)).toBe(settled);
    expect(upsertPushedMessage(settled, { ...settled[0]! })).toBe(settled);
  });

  it('applies an MCP App result to the card already shown, and keeps it over an older repeat', () => {
    const record = {
      version: 1,
      serverId: 's',
      serverRevision: 'r',
      resourceUri: 'ui://x/card',
      tool: { name: 'show', inputSchema: { type: 'object' } },
      arguments: {},
    };
    const pending: RawMessage = {
      id: 'm1',
      clientId: 'c1',
      role: 'assistant',
      content: JSON.stringify({ mcpApp: record }),
      agentMeta: { mcpApp: true },
    };
    const done: RawMessage = {
      ...pending,
      content: JSON.stringify({ mcpApp: { ...record, result: { content: [{ type: 'text', text: 'Sunny' }] } } }),
    };
    const updated = upsertPushedMessage([pending], done);
    expect(updated[0]!.content).toBe(done.content);
    expect(upsertPushedMessage(updated, pending)).toBe(updated);
    expect(upsertPushedMessage(updated, done)).toBe(updated);
  });

  it('applies a projected MCP App result to the card already shown', () => {
    const card = (text: string): RawMessage => ({
      id: 'm2',
      clientId: 'c2',
      role: 'assistant',
      content: JSON.stringify({ mcpAppHistory: { version: 1, title: 'Weather', text } }),
      agentMeta: { mcpApp: true },
    });
    const updated = upsertPushedMessage([card('')], card('Sunny'));
    expect(updated[0]!.content).toBe(card('Sunny').content);
    expect(upsertPushedMessage(updated, card('Sunny'))).toBe(updated);
    expect(upsertPushedMessage(updated, card(''))[0]!.content).toBe(card('').content);
  });

  it('never lets a settlement push replace a folded history group that shares its id', () => {
    const group: RawMessage = { id: 'm3', role: 'nara_history_work', content: { kind: 'history_work' } };
    const settled: RawMessage = {
      id: 'm3',
      clientId: 'c3',
      role: 'assistant',
      content: JSON.stringify({ mcpAppHistory: { version: 1, title: 'Weather', text: 'Sunny' } }),
      agentMeta: { mcpApp: true, failedSamplingAttempt: { attempt: 1 } },
    };
    const prev = [group];
    expect(upsertPushedMessage(prev, settled)).toBe(prev);
  });

  it('follows an MCP App card the host rewrites with newer results', () => {
    const card = (text: string): RawMessage => ({
      id: 'm4',
      clientId: 'c4',
      role: 'assistant',
      content: JSON.stringify({ mcpAppHistory: { version: 1, title: 'PR', text } }),
      agentMeta: { mcpApp: true },
    });
    let held = [card('Processing')];
    for (const text of ['https://github.com/a/b/pull/1', 'https://github.com/a/b/pull/2', 'Saved']) {
      held = upsertPushedMessage(held, card(text));
      expect(held[0]!.content).toBe(card(text).content);
    }
  });

  it('lets a pushed MCP App card version win over the read it raced', () => {
    const card = (text: string): RawMessage => ({
      id: 'm5',
      clientId: 'c5',
      role: 'assistant',
      content: JSON.stringify({ mcpAppHistory: { version: 1, title: 'PR', text } }),
      agentMeta: { mcpApp: true },
    });
    expect(replaceWithSettledRow([card('Processing')], card('Saved'))?.[0]!.content).toBe(card('Saved').content);
    expect(replaceWithSettledRow([card('Saved')], card(''))?.[0]!.content).toBe(card('').content);
  });

  it('takes a corrected engine switch boundary pushed under the same id', () => {
    const boundary = (resumed: boolean, handoff: string): RawMessage => ({
      id: 'sw1',
      clientId: 'switch-1',
      role: 'agent_switch',
      content: JSON.stringify({ fromAgentKind: 'codex', toAgentKind: 'pi', toModel: 'qwen', resumed, handoff }),
    });
    const user: RawMessage = { id: 'u1', clientId: 'cu1', role: 'user', content: 'Go' };
    const updated = upsertPushedMessage([boundary(true, ''), user], boundary(false, 'Summary'));
    expect(updated.map((m) => m.id)).toEqual(['sw1', 'u1']);
    expect(updated[0]!.content).toBe(boundary(false, 'Summary').content);
    expect(upsertPushedMessage(updated, boundary(false, 'Summary'))).toBe(updated);
    expect(upsertPushedMessage(updated, boundary(true, ''))).toBe(updated);
    const settledFirst = [boundary(false, 'Summary'), user];
    expect(replaceWithSettledRow(settledFirst, boundary(true, ''))).toBeNull();
    expect(upsertPushedMessage([user], { ...user, content: 'Edited' })).toEqual([user]);
    const compacted: RawMessage = {
      ...boundary(false, ''),
      content: '[remote content truncated: payload too large]',
      agentMeta: { remoteContentTruncated: true },
    };
    const full = { ...boundary(true, ''), agentMeta: {} };
    expect(upsertPushedMessage([compacted], full)[0]!.content).toBe(full.content);
    expect(replaceWithSettledRow([full], compacted)).toBeNull();
  });

});


describe('sending the first message again', () => {
  it('keeps plan mode for that message only', async () => {
    const client = {
      sendMessage: vi.fn(async () => null),
      setThreadPlanMode: vi.fn(async () => undefined),
    };
    const entry = { threadId: 'dev::s1', clientId: 'c1', payload: { executorId: 'dev', prompt: 'go' } };
    await resendFirstMessage(client, entry);
    expect(client.sendMessage).toHaveBeenLastCalledWith('dev::s1', 'go', 'send', [], { clientId: 'c1' });
    expect(client.setThreadPlanMode).not.toHaveBeenCalled();
    await resendFirstMessage(client, { ...entry, payload: { ...entry.payload, planMode: true } });
    expect(client.sendMessage).toHaveBeenLastCalledWith('dev::s1', 'go', 'send', [], {
      clientId: 'c1',
      planMode: true,
    });
    expect(client.setThreadPlanMode).toHaveBeenCalledWith('dev::s1', false);
  });
});
