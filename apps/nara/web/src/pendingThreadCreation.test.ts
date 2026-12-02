// Basis: Instant navigation + optimistic user message rendering when creating a new thread in Nara Web.
// Coverage gap: verifies optimistic thread/message synthesis (including serialized attachment refs),
// deduplicated sidebar merging, transcript merging, and replacing optimistic placeholders with
// authoritative persisted rows carrying the same clientId.
// Minimal failing input: new thread with image + PDF attachments where local-db:messages:created
// arrives with matching clientId and materialized cindy-media:// URLs.
// Tier: unit
import { describe, expect, it } from 'vitest';
import { buildUploadedAttachment } from './attachments';
import {
  buildOptimisticThread,
  buildOptimisticUserMessage,
  isPendingCreationConfirmedByMessage,
  mergeMessagesWithPendingCreation,
  mergeThreadsWithPendingCreations,
  upsertPushedMessage,
  type PendingThreadCreation,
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

    // In-place update on same authoritative id/clientId (e.g. ACP acpInputPatch or plan/card status update)
    // updates the row while preserving existing rowid
    const persistedTool: RawMessage = {
      id: 'msg-tool-1',
      clientId: 'cid-tool-1',
      rowid: 42,
      role: 'tool_use',
      toolUseId: 'tu-1',
      content: { toolName: 'File', input: {} },
    };
    const patchedTool: RawMessage = {
      id: 'msg-tool-1',
      clientId: 'cid-tool-1',
      role: 'tool_use',
      toolUseId: 'tu-1',
      content: { toolName: 'File docs/vision.md', input: { Path: '/work/docs/vision.md' } },
    };
    const updatedTools = upsertPushedMessage([persistedTool], patchedTool);
    expect(updatedTools).toHaveLength(1);
    expect(updatedTools[0]).toEqual({ ...patchedTool, rowid: 42 });
    // Optimistic placeholder cannot downgrade an authoritative persisted row
    expect(
      upsertPushedMessage(updatedTools, { clientId: 'cid-tool-1', role: 'tool_use', content: {} }),
    ).toBe(updatedTools);

    // Mid-flight push merge (`preserveNewerExisting: true`) must not let an earlier buffered
    // `update_plan` create push roll back a newer DB snapshot row, while still accepting
    // monotonic upgrades such as a terminal plan seal or an ACP input patch.
    const newerDbPlan: RawMessage = {
      id: 'plan-row-1',
      clientId: 'plan-cid-1',
      role: 'tool_use',
      toolUseId: 'plan:t1',
      content: {
        toolName: 'update_plan',
        input: {
          plan: [
            { step: 'Step 1', status: 'completed' },
            { step: 'Step 2', status: 'in_progress' },
          ],
        },
      },
    };
    const staleBufferedPlan: RawMessage = {
      id: 'plan-row-1',
      clientId: 'plan-cid-1',
      role: 'tool_use',
      toolUseId: 'plan:t1',
      content: {
        toolName: 'update_plan',
        input: {
          plan: [
            { step: 'Step 1', status: 'in_progress' },
            { step: 'Step 2', status: 'pending' },
          ],
        },
      },
    };
    expect(
      upsertPushedMessage([newerDbPlan], staleBufferedPlan, { preserveNewerExisting: true }),
    ).toEqual([newerDbPlan]);

    const sealedBufferedPlan: RawMessage = {
      ...newerDbPlan,
      content: {
        toolName: 'update_plan',
        input: {
          plan: [
            { step: 'Step 1', status: 'completed' },
            { step: 'Step 2', status: 'completed' },
          ],
        },
        terminalPlanSnapshot: true,
        terminalPlanAtMs: 1_700_000_009_000,
      },
    };
    expect(
      upsertPushedMessage([newerDbPlan], sealedBufferedPlan, { preserveNewerExisting: true }),
    ).toEqual([sealedBufferedPlan]);

    // Mid-flight ACP input patch filling empty input still upgrades the DB snapshot row
    expect(
      upsertPushedMessage([persistedTool], patchedTool, { preserveNewerExisting: true }),
    ).toEqual([{ ...patchedTool, rowid: 42 }]);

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
});
