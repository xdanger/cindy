// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import { SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import { withToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import {
  HISTORY_VIEW_CHANGED_CHANNEL,
  HISTORY_VIEW_VERSION,
  HISTORY_WORK_PATCH_CHANNEL,
  HISTORY_WORK_ROLE,
} from './historyView';
import { ReadReceiptGate } from './readReceipt';
import { decodeRemotePush, markHostTurnPushAccepted } from './net/remoteEvents';
import { EMPTY_STREAMING, sameStructuredValue } from './streamingReconcile';
import {
  SessionModelFieldRevisions,
  ThreadSessionStore,
  classifyThreadActivityPhase,
  dismissPendingInteraction,
  observeActivityReadReceipt,
  shouldOptimisticallyDropInteraction,
  upsertPendingInteraction,
  type ThreadSessionRemotePushCallbacks,
} from './threadSessionStore';
import type { InteractionRequest, PendingInteractionEntry, RawMessage, UnifiedThread } from './types';

function makeCallbacks(
  overrides: Partial<ThreadSessionRemotePushCallbacks> = {},
): ThreadSessionRemotePushCallbacks & {
  onReloadMessages: ReturnType<typeof vi.fn>;
  onScheduleCoalescedRefresh: ReturnType<typeof vi.fn>;
  onClearAwaitingTurnStart: ReturnType<typeof vi.fn>;
} {
  return {
    onReloadMessages: vi.fn(),
    onScheduleCoalescedRefresh: vi.fn(),
    onClearAwaitingTurnStart: vi.fn(),
    ...overrides,
  };
}

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s-1',
    sessionId: 's-1',
    executorId: 'dev-1',
    executorName: 'Mac',
    executorOnline: true,
    title: 'Task',
    preview: null,
    workingDir: '/work/cindy',
    projectDir: '/work/cindy',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5',
    providerId: null,
    effort: 'medium',
    fastMode: false,
    permissionMode: 'default',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

describe('ThreadSessionStore', () => {
  it('batches multi-field mutations into a single subscriber emission', () => {
    const store = new ThreadSessionStore(false);
    const listener = vi.fn();
    store.subscribe(listener);

    store.batch(() => {
      store.setThreadId('dev-1::s-1');
      store.patch({ inTurn: true, awaitingTurnStart: true });
      store.patch({ inTurn: true });
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().threadId).toBe('dev-1::s-1');
    expect(store.getSnapshot().inTurn).toBe(true);
    expect(store.getSnapshot().awaitingTurnStart).toBe(true);
  });

  it('ignores pushes for non-matching threads', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const cb = makeCallbacks();

    const handled = store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:activity',
        payload: { sessionId: 's-other', phase: 'running' },
      },
      cb,
    );

    expect(handled).toBe(false);
    expect(store.getSnapshot().inTurn).toBe(false);
    expect(cb.onClearAwaitingTurnStart).not.toHaveBeenCalled();
  });

  it('handles activity pushes, canonical phases, idle projection flip, and activity callback', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    store.applyInputProjection('dev-1::s-1', {
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: true,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'h1', sequence: 1 },
    });
    const onActivity = vi.fn();
    const cb = makeCallbacks({ markIdleOnTurnStop: true, onActivity });

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:activity',
        payload: {
          sessionId: 's-1',
          phase: 'waiting_approval',
          attention: true,
          completionToken: 'tok-1',
        },
      },
      cb,
    );

    expect(store.getSnapshot().inTurn).toBe(false);
    expect(store.getSnapshot().inputProjection?.turnInProgress).toBe(false);
    expect(cb.onClearAwaitingTurnStart).toHaveBeenCalledTimes(1);
    expect(onActivity).toHaveBeenCalledWith('dev-1::s-1', {
      classified: 'interaction',
      running: false,
      attention: true,
      completionToken: 'tok-1',
    });
  });

  it('preserves worker activity phase aliases when enabled while keeping canonical mode strict', () => {
    expect(classifyThreadActivityPhase('thinking')).toBe('other');
    expect(classifyThreadActivityPhase('thinking', true)).toBe('running');
    expect(classifyThreadActivityPhase('tool', true)).toBe('running');
    expect(classifyThreadActivityPhase('Streaming', true)).toBe('running');
    expect(classifyThreadActivityPhase('awaiting_interaction', true)).toBe('interaction');
    expect(classifyThreadActivityPhase('done', true)).toBe('completed');
    expect(classifyThreadActivityPhase('idle', true)).toBe('completed');
    expect(classifyThreadActivityPhase('failed', true)).toBe('error');

    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const cb = makeCallbacks({ acceptActivityPhaseAliases: true });
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:activity',
        payload: { sessionId: 's-1', phase: 'thinking' },
      },
      cb,
    );
    expect(store.getSnapshot().inTurn).toBe(true);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:activity',
        payload: { sessionId: 's-1', phase: 'tool' },
      },
      cb,
    );
    expect(store.getSnapshot().inTurn).toBe(true);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:activity',
        payload: { sessionId: 's-1', phase: 'done' },
      },
      cb,
    );
    expect(store.getSnapshot().inTurn).toBe(false);
  });

  it('handles SESSION_SYNC_CHANNEL text snapshots and history-only resync', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const cb = makeCallbacks({ markIdleOnTurnStop: true });

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: SESSION_SYNC_CHANNEL,
        payload: {
          sessionId: 's-1',
          persistId: 'p-1',
          event: { type: 'text', data: { text: 'hello world', isFinal: false } },
        },
      },
      cb,
    );
    expect(store.getSnapshot().streaming.text).toBe('hello world');
    expect(store.getSnapshot().inTurn).toBe(true);
    expect(cb.onReloadMessages).not.toHaveBeenCalled();

    const revAfterText = store.liveRevision;
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: SESSION_SYNC_CHANNEL,
        payload: { sessionId: 's-1', event: { type: 'noop' } },
      },
      cb,
    );
    expect(store.liveRevision).toBe(revAfterText);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: SESSION_SYNC_CHANNEL,
        payload: { sessionId: 's-1', resyncRequired: true },
      },
      cb,
    );
    expect(store.getSnapshot().streaming).toEqual(EMPTY_STREAMING);
    expect(cb.onReloadMessages).toHaveBeenCalledWith('dev-1::s-1', 'session-sync:resync', {
      silent: true,
    });
  });

  it('handles sessions:patched for agentSwitchIntent and clearedAt', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    store.setMessages([
      { id: 'm1', role: 'user', content: 'old', createdAt: 1_700_000_001_000 },
      { id: 'm2', role: 'assistant', content: 'new', createdAt: 1_700_000_003_000 },
    ]);
    store.patch({ hasMoreOlder: true });
    const onSessionCleared = vi.fn();
    const cb = makeCallbacks({ onSessionCleared });

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: 's-1',
          patch: {
            agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-5.4' },
            clearedAt: 1_700_000_002_000,
          },
        },
      },
      cb,
    );

    expect(store.getSnapshot().modelSwitchIntent?.model).toBe('gpt-5.4');
    expect(store.clearedAt).toBe(1_700_000_002_000);
    expect(store.getSnapshot().hasMoreOlder).toBe(false);
    expect(store.getSnapshot().messages.map((m) => m.id)).toEqual(['m2']);
    expect(onSessionCleared).toHaveBeenCalledWith('dev-1::s-1', 1_700_000_002_000);
    expect(cb.onReloadMessages).toHaveBeenCalledWith('dev-1::s-1', 'sessions:cleared', {
      silent: true,
      forceReplace: true,
    });
  });

  it('clears modelSwitchIntent when sessions:patched carries agentSwitchIntentCanceled and ignores malformed values', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const cbDirect = makeCallbacks();

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: 's-1',
          patch: {
            agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-6.3-astra' },
          },
        },
      },
      cbDirect,
    );
    expect(store.getSnapshot().modelSwitchIntent?.model).toBe('gpt-6.3-astra');

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: 's-1',
          patch: {
            agentSwitchIntent: 'malformed-string',
          },
        },
      },
      cbDirect,
    );
    expect(store.getSnapshot().modelSwitchIntent?.model).toBe('gpt-6.3-astra');

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: 's-1',
          patch: {
            agentSwitchIntentCanceled: true,
          },
        },
      },
      cbDirect,
    );
    expect(store.getSnapshot().modelSwitchIntent).toBeNull();

    const onIntentPatch = vi.fn();
    const cbDelegated = makeCallbacks({ onModelSwitchIntent: onIntentPatch });
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: 's-1',
          patch: {
            agentSwitchIntent: { targetAgentKind: 'codex', model: 'gpt-6.3-astra' },
          },
        },
      },
      cbDelegated,
    );
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:sessions:patched',
        payload: {
          sessionId: 's-1',
          patch: {
            agentSwitchIntentCanceled: true,
          },
        },
      },
      cbDelegated,
    );
    expect(onIntentPatch).toHaveBeenCalledTimes(2);
    expect(onIntentPatch).toHaveBeenNthCalledWith(
      1,
      'dev-1::s-1',
      expect.objectContaining({ targetAgentKind: 'codex', model: 'gpt-6.3-astra' }),
    );
    expect(onIntentPatch).toHaveBeenNthCalledWith(2, 'dev-1::s-1', null);
  });

  it('guards interaction upsert revisions and honors matchMissingThreadKeyOnDismiss', () => {
    const reqV2 = { requestId: 'r-1', revision: 2, kind: 'plugin_setup' } as unknown as InteractionRequest;
    const reqV1 = { requestId: 'r-1', revision: 1, kind: 'plugin_setup' } as unknown as InteractionRequest;
    const reqV3 = { requestId: 'r-1', revision: 3, kind: 'plugin_setup' } as unknown as InteractionRequest;

    const initial = upsertPendingInteraction([], reqV2);
    expect(upsertPendingInteraction(initial, reqV1)).toBe(initial);
    expect(upsertPendingInteraction(initial, reqV3)[0]?.request).toBe(reqV3);
    expect(dismissPendingInteraction(initial, 'missing')).toBe(initial);
    expect(shouldOptimisticallyDropInteraction({ kind: 'plugin_setup' })).toBe(false);
    expect(shouldOptimisticallyDropInteraction({ kind: 'approve' })).toBe(true);

    const store = new ThreadSessionStore(false);
    store.setThreadId('dev-1::s-1');
    const strictCb = makeCallbacks({ bumpInteractionLiveRev: true });
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'maker:interaction-request',
        payload: { sessionId: 's-1', request: reqV2 },
      },
      strictCb,
    );
    expect(store.getSnapshot().pendingInteractions).toHaveLength(1);
    expect(store.getSnapshot().pendingInteractionsKnown).toBe(true);
    expect(store.liveRevision).toBe(1);

    expect(
      store.applyRemotePush(
        {
          deviceId: 'dev-1',
          channel: 'maker:interaction-dismissed',
          payload: { requestId: 'r-1' },
        },
        strictCb,
      ),
    ).toBe(false);
    expect(store.getSnapshot().pendingInteractions).toHaveLength(1);

    expect(
      store.applyRemotePush(
        { deviceId: 'dev-2', channel: 'maker:interaction-dismissed', payload: { requestId: 'r-1' } },
        makeCallbacks({ matchMissingThreadKeyOnDismiss: true }),
      ),
    ).toBe(false);
    expect(store.getSnapshot().pendingInteractions).toHaveLength(1);

    expect(
      store.applyRemotePush(
        {
          deviceId: 'dev-1',
          channel: 'maker:interaction-dismissed',
          payload: { requestId: 'r-1' },
        },
        makeCallbacks({ matchMissingThreadKeyOnDismiss: true }),
      ),
    ).toBe(true);
    expect(store.getSnapshot().pendingInteractions).toHaveLength(0);
  });

  it('handles messages:deleted with and without folded history work rows', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const cb = makeCallbacks();
    store.setMessages([
      { id: 'm1', clientId: 'c1', role: 'user', content: 'one', createdAt: 1_000 },
      { id: 'm2', clientId: 'c2', role: 'assistant', content: 'two', createdAt: 2_000 },
    ]);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:messages:deleted',
        payload: { sessionId: 's-1', clientIds: ['c1'] },
      },
      cb,
    );
    expect(store.getSnapshot().messages.map((m) => m.clientId)).toEqual(['c2']);
    expect(store.getSnapshot().workDetailsInvalidationRev).toBe(0);
    expect(cb.onReloadMessages).toHaveBeenLastCalledWith('dev-1::s-1', 'messages:deleted', {
      silent: true,
      forceReplace: false,
    });

    store.setMessages([
      { id: 'w1', role: HISTORY_WORK_ROLE, content: '', createdAt: 1_500 } as RawMessage,
      { id: 'm2', clientId: 'c2', role: 'assistant', content: 'two', createdAt: 2_000 },
    ]);
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:messages:deleted',
        payload: { sessionId: 's-1', clientIds: ['c2'] },
      },
      cb,
    );
    expect(store.getSnapshot().workDetailsInvalidationRev).toBe(1);
    expect(cb.onReloadMessages).toHaveBeenLastCalledWith('dev-1::s-1', 'messages:deleted', {
      silent: true,
      forceReplace: true,
    });
  });

  it('handles messages:created, turn-cost patch, history view refresh, and maker:event turn settle', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const onTurnSettled = vi.fn();
    const cb = makeCallbacks({ markIdleOnTurnStop: true, onTurnSettled });

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'local-db:messages:created',
        payload: {
          sessionId: 's-1',
          message: { id: 'm1', clientId: 'a-1', role: 'assistant', content: 'done', createdAt: 10 },
        },
      },
      cb,
    );
    expect(store.getSnapshot().messages).toHaveLength(1);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'usage:message-turn-cost',
        payload: {
          sessionId: 's-1',
          clientId: 'a-1',
          userTurnCostUsd: 0.12,
        },
      },
      cb,
    );
    expect(
      (store.getSnapshot().messages[0]?.agentMeta as { userTurnCostUsd?: number } | undefined)
        ?.userTurnCostUsd,
    ).toBe(0.12);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: HISTORY_WORK_PATCH_CHANNEL,
        payload: {
          version: HISTORY_VIEW_VERSION,
          sessionId: 's-1',
          baseRevision: 'rev-0',
          item: {
            type: 'work',
            key: 'work-missing',
            summary: {
              firstMessageId: 'm-a',
              lastMessageId: 'm-b',
              revision: 'rev-1',
            },
          },
        },
      },
      cb,
    );
    expect(cb.onScheduleCoalescedRefresh).toHaveBeenCalledWith(
      'dev-1::s-1',
      'history-work-patch-resync',
    );

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: HISTORY_VIEW_CHANGED_CHANNEL,
        payload: { sessionId: 's-1' },
      },
      cb,
    );
    expect(cb.onScheduleCoalescedRefresh).toHaveBeenCalledWith('dev-1::s-1', 'history-view-changed');

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: {
          sessionId: 's-1',
          event: {
            type: 'tool_use',
            data: { name: 'update_plan', toolUseId: 'plan-1', input: { plan: [] } },
          },
        },
      },
      cb,
    );
    expect(store.livePlanRewrites).toHaveLength(1);

    store.applyInputProjection('dev-1::s-1', {
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: true,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'h1', sequence: 2 },
    });
    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: {
          sessionId: 's-1',
          event: { type: 'status', data: { isRunning: false } },
        },
      },
      cb,
    );
    expect(store.livePlanRewrites).toHaveLength(0);
    expect(store.getSnapshot().inputProjection?.turnInProgress).toBe(false);
    expect(onTurnSettled).toHaveBeenCalledWith('dev-1::s-1', 'maker:status-idle');
  });

  it('rejects stale non-sequence input projections and clears inTurn when accepted idle projection arrives', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    store.patch({ inTurn: true });
    const cb = makeCallbacks({ bumpInputProjectionLiveRev: true });

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'maker:input:projection',
        payload: {
          sessionId: 's-1',
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: true,
          queueSnapshot: { host: 'h1', sequence: 5 },
        },
      },
      cb,
    );
    expect(store.getSnapshot().inTurn).toBe(true);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'maker:input:projection',
        payload: {
          sessionId: 's-1',
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: false,
          queueSnapshot: { host: 'h1', sequence: 4 },
        },
      },
      cb,
    );
    expect(store.getSnapshot().inTurn).toBe(true);

    store.applyRemotePush(
      {
        deviceId: 'dev-1',
        channel: 'maker:input:projection',
        payload: {
          sessionId: 's-1',
          pendingQueue: [],
          queuePaused: false,
          turnInProgress: false,
          queueSnapshot: { host: 'h1', sequence: 6 },
        },
      },
      cb,
    );
    expect(store.getSnapshot().inTurn).toBe(false);
    expect(cb.onClearAwaitingTurnStart).toHaveBeenCalledTimes(1);
  });

  it('tracks authoritative session model field revisions against stale reads', () => {
    const revisions = new SessionModelFieldRevisions();
    const base = makeThread({
      taskMove: { phase: 'moving', targetWorkingDir: '/work/next', targetName: 'next' } as UnifiedThread['taskMove'],
    });
    const readRev = revisions.getPatchRev(base.id);

    const authPatch = revisions.preparePatch(
      base.id,
      { model: 'gpt-5.4', effort: 'high' },
      { authoritative: true },
    );
    const updated = authPatch!(base);
    expect(updated.model).toBe('gpt-5.4');
    expect(updated.effort).toBe('high');

    const staleReadPatch = revisions.preparePatch(
      base.id,
      { model: 'gpt-4.1', permissionMode: 'plan' },
      { readStartedAtRev: readRev, freshRead: true },
    );
    const merged = staleReadPatch!(updated);
    expect(merged.model).toBe('gpt-5.4');
    expect(merged.permissionMode).toBe('plan');
    expect(merged.taskMove).toBeNull();
  });

  it('takes a plugin page phase from fresh reads only, unless a newer patch arrived', () => {
    const revisions = new SessionModelFieldRevisions();
    const base = makeThread({ source: 'plugin-page' });
    const row = { pluginPageActivityPhase: 'needs-interaction' };
    const readRev = revisions.getPatchRev(base.id);

    expect(revisions.preparePatch(base.id, row)!(base).pluginPageActivityPhase).toBeUndefined();
    const fresh = { readStartedAtRev: readRev, freshRead: true } as const;
    expect(revisions.preparePatch(base.id, row, fresh)!(base).pluginPageActivityPhase).toBe(
      'needs-interaction',
    );

    expect(
      revisions.preparePatch(base.id, row, { ...fresh, sessionKnown: false })!(base)
        .pluginPageActivityPhase,
    ).toBeUndefined();

    const idle = revisions.preparePatch(
      base.id,
      { pluginPageActivityPhase: 'idle' },
      { authoritative: true },
    )!(base);
    expect(revisions.preparePatch(base.id, row, fresh)!(idle).pluginPageActivityPhase).toBe('idle');
    expect(revisions.preparePatch(base.id, row, fresh)!(base).pluginPageActivityPhase).toBe('idle');
  });

  it('clears session model revisions and plugin page phases by thread, device, or scope', () => {
    const revisions = new SessionModelFieldRevisions();
    const t1 = makeThread({ id: 'dev-1::s-1', sessionId: 's-1', executorId: 'dev-1', source: 'plugin-page' });
    const t2 = makeThread({ id: 'dev-1::s-2', sessionId: 's-2', executorId: 'dev-1', source: 'plugin-page' });
    const t3 = makeThread({ id: 'dev-2::s-3', sessionId: 's-3', executorId: 'dev-2', source: 'plugin-page' });
    for (const thread of [t1, t2, t3]) {
      revisions.preparePatch(
        thread.id,
        { model: 'gpt-5.4', pluginPageActivityPhase: 'running' },
        { authoritative: true },
      );
    }

    revisions.delete(t1.id);
    expect(revisions.getPatchRev(t1.id)).toBe(0);
    expect(revisions.getFieldRev(t1.id, 'model')).toBe(0);
    expect(revisions.getFieldRev(t1.id, 'pluginPageActivityPhase')).toBe(0);
    expect(
      revisions.preparePatch(
        t1.id,
        { pluginPageActivityPhase: 'needs-interaction' },
        { readStartedAtRev: 0, freshRead: true },
      )!(t1).pluginPageActivityPhase,
    ).toBe('needs-interaction');
    const t2Rev = revisions.getPatchRev(t2.id);
    const t3Rev = revisions.getPatchRev(t3.id);
    expect(t2Rev).toBeGreaterThan(0);
    expect(t3Rev).toBeGreaterThan(t2Rev);

    revisions.deleteDevice('dev-1');
    expect(revisions.getPatchRev(t2.id)).toBe(0);
    expect(revisions.getFieldRev(t2.id, 'pluginPageActivityPhase')).toBe(0);
    expect(revisions.getPatchRev(t3.id)).toBe(t3Rev);
    expect(revisions.getFieldRev(t3.id, 'model')).toBe(t3Rev);

    revisions.clear();
    expect(revisions.getPatchRev(t3.id)).toBe(0);
    expect(revisions.getFieldRev(t3.id, 'model')).toBe(0);
    revisions.preparePatch(t3.id, { model: 'gpt-5.4-mini' }, { authoritative: true });
    expect(revisions.getPatchRev(t3.id)).toBeGreaterThan(t3Rev);
    expect(
      revisions.preparePatch(
        t3.id,
        { model: 'stale-model' },
        { readStartedAtRev: t3Rev, freshRead: true },
      )!(t3).model,
    ).toBe(t3.model);
    expect(
      revisions.preparePatch(
        t3.id,
        { pluginPageActivityPhase: 'idle' },
        { readStartedAtRev: 0, freshRead: true },
      )!(t3).pluginPageActivityPhase,
    ).toBe('idle');
  });

  it('observes read-receipt attention and completion tokens consistently', () => {
    const gate = new ReadReceiptGate();
    gate.next({
      threadId: 'dev-1::s-1',
      visible: true,
      focused: true,
      contentReady: true,
      needsAttention: false,
    });
    gate.begin('dev-1::s-1');
    gate.settle('dev-1::s-1', true);
    expect(observeActivityReadReceipt(gate, 'dev-1::s-1', 'interaction', true, undefined)).toBe(true);
    gate.begin('dev-1::s-1');
    gate.settle('dev-1::s-1', true);
    expect(observeActivityReadReceipt(gate, 'dev-1::s-1', 'completed', false, 'tok-2')).toBe(true);
  });

  it('applies live snapshots, clears targeted live generation, and trims message window', () => {
    const store = new ThreadSessionStore(false);
    store.setThreadId('dev-1::s-1');
    const clearAwaiting = vi.fn();
    store.applyLiveStateSnapshot(
      {
        threadId: 'dev-1::s-1',
        streaming: { active: true, text: 'hi', thinking: '', tools: [], persistId: null },
        inTurn: true,
        pendingInteractions: [],
        inputProjection: null,
        generation: {
          startedAt: 1,
          receivedAt: 2,
          tokenUsage: 10,
          outputTokens: 5,
          generationDurationMs: 100,
          generationReliable: true,
        },
        updatedAt: 2,
      },
      { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
    );
    expect(clearAwaiting).toHaveBeenCalledTimes(1);
    expect(store.getTelemetrySnapshot()?.threadId).toBe('dev-1::s-1');

    store.clearLiveGenerationFor(['dev-1::other']);
    expect(store.getTelemetrySnapshot()).not.toBeNull();
    store.clearLiveGenerationFor(['dev-1::s-1']);
    expect(store.getTelemetrySnapshot()).toBeNull();

    const rows: RawMessage[] = Array.from({ length: 130 }, (_, idx) => ({
      id: `m-${idx}`,
      role: 'user',
      content: String(idx),
      createdAt: idx,
    }));
    store.setMessages(rows);
    expect(store.trimMessages(120, 80)).toBe(true);
    expect(store.getSnapshot().messages).toHaveLength(80);
    expect(store.getSnapshot().hasMoreOlder).toBe(true);
  });

  it('coalesces mid-stream snapshot emits per animation frame while preserving structural snapshot identity and flushing immediately on settle', () => {
    const rafQueue: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame').mockImplementation((cb) => {
      return rafQueue.push(cb);
    });
    const cancelSpy = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {
      rafQueue.length = 0;
    });
    try {
      const store = new ThreadSessionStore(true);
      store.setThreadId('dev-1::s-1');
      const listener = vi.fn();
      store.subscribe(listener);
      const clearAwaiting = vi.fn();

      const pushText = (text: string, inTurn = true) => {
        store.applyLiveStateSnapshot(
          {
            threadId: 'dev-1::s-1',
            streaming: text
              ? { active: true, text, thinking: '', tools: [], persistId: 'p-1' }
              : EMPTY_STREAMING,
            inTurn,
            pendingInteractions: [],
            inputProjection: null,
            updatedAt: Date.now(),
          },
          { setInteractionsKnown: false, onClearAwaitingTurnStart: clearAwaiting },
        );
      };

      pushText('a', true);
      expect(listener).toHaveBeenCalledTimes(1);
      const structuralDuringTurn = store.getStructuralSnapshot();
      const pendingDuringTurn = structuralDuringTurn.pendingInteractions;

      pushText('ab', true);
      pushText('abc', true);
      pushText('abcd', true);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(store.getSnapshot().streaming.text).toBe('abcd');
      expect(store.getStructuralSnapshot()).toBe(structuralDuringTurn);
      expect(store.getSnapshot().pendingInteractions).toBe(pendingDuringTurn);

      const frame = rafQueue.shift()!;
      frame(16);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(store.getStructuralSnapshot()).toBe(structuralDuringTurn);

      pushText('abcde', true);
      expect(listener).toHaveBeenCalledTimes(2);
      pushText('', false);
      expect(cancelSpy).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledTimes(3);
      expect(store.getSnapshot().inTurn).toBe(false);
      expect(store.getStructuralSnapshot()).not.toBe(structuralDuringTurn);

      const flatV1 = { requestId: 'flat-1', kind: 'approve', revision: 1 } as unknown as PendingInteractionEntry;
      const flatV2 = { requestId: 'flat-1', kind: 'approve', revision: 2 } as unknown as PendingInteractionEntry;
      store.applyLiveStateSnapshot(
        {
          threadId: 'dev-1::s-1',
          streaming: EMPTY_STREAMING,
          inTurn: false,
          pendingInteractions: [flatV1],
          inputProjection: null,
          updatedAt: 10,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
      store.applyLiveStateSnapshot(
        {
          threadId: 'dev-1::s-1',
          streaming: EMPTY_STREAMING,
          inTurn: false,
          pendingInteractions: [flatV2],
          inputProjection: null,
          updatedAt: 11,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
      expect(store.getSnapshot().pendingInteractions).toEqual([flatV2]);
      expect(store.getSnapshot().pendingInteractions[0]).toBe(flatV2);
    } finally {
      rafSpy.mockRestore();
      cancelSpy.mockRestore();
    }
  });

  it('replaces a held tool_result when a same-id process-media rebroadcast arrives and refreshes when folded', () => {
    const posterA = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const posterB = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const enrichedOne = withToolProcessMedia('Generated poster', [{ kind: 'image', url: posterA }]);
    const enrichedTwo = withToolProcessMedia('Generated poster', [
      { kind: 'image', url: posterA },
      { kind: 'image', url: posterB },
    ]);
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const cb = makeCallbacks();

    const pushResult = (message: RawMessage) =>
      store.applyRemotePush(
        {
          deviceId: 'dev-1',
          channel: 'local-db:messages:created',
          payload: { sessionId: 's-1', message },
        },
        cb,
      );

    pushResult({ id: 'tr-1', clientId: 'c-tr-1', role: 'tool_result', toolUseId: 'g1', content: 'Generated poster' });
    pushResult({ id: 'tr-1', clientId: 'c-tr-1', role: 'tool_result', toolUseId: 'g1', content: enrichedOne });
    expect(store.getSnapshot().messages).toHaveLength(1);
    expect(store.getSnapshot().messages[0]?.content).toBe(enrichedOne);

    pushResult({ id: 'tr-1', clientId: 'c-tr-1', role: 'tool_result', toolUseId: 'g1', content: 'Generated poster' });
    expect(store.getSnapshot().messages[0]?.content).toBe(enrichedOne);

    const sameCountSummary = withToolProcessMedia('Short summary', [{ kind: 'image', url: posterA }]);
    pushResult({ id: 'tr-1', clientId: 'c-tr-1', role: 'tool_result', toolUseId: 'g1', content: sameCountSummary });
    expect(store.getSnapshot().messages[0]?.content).toBe(enrichedOne);

    pushResult({ id: 'tr-1', clientId: 'c-tr-1', role: 'tool_result', toolUseId: 'g1', content: enrichedTwo });
    expect(store.getSnapshot().messages[0]?.content).toBe(enrichedTwo);
    expect(cb.onScheduleCoalescedRefresh).not.toHaveBeenCalled();

    store.setMessages([
      {
        id: 'hw-1',
        role: HISTORY_WORK_ROLE,
        content: {
          kind: 'history_work',
          key: 'w-1',
          summary: {
            firstMessageId: 'tr-folded',
            lastMessageId: 'tr-folded',
            revision: 'r-1',
            messageCount: 1,
            toolCount: 1,
            startedAtMs: 1_700_000_001_000,
            endedAtMs: 1_700_000_002_000,
          },
        },
      } as RawMessage,
    ]);
    pushResult({ id: 'tr-folded', role: 'tool_result', toolUseId: 'g2', content: enrichedOne });
    expect(cb.onScheduleCoalescedRefresh).toHaveBeenCalledWith('dev-1::s-1', 'tool-process-media');

    cb.onScheduleCoalescedRefresh.mockClear();
    pushResult({
      id: 'tr-interior',
      role: 'tool_result',
      toolUseId: 'g3',
      content: enrichedOne,
      createdAt: 1_700_000_001_500,
    });
    expect(store.getSnapshot().messages).toHaveLength(1);
    expect(cb.onScheduleCoalescedRefresh).toHaveBeenCalledWith('dev-1::s-1', 'tool-process-media');

    cb.onScheduleCoalescedRefresh.mockClear();
    pushResult({
      id: 'tr-after-fold',
      role: 'tool_result',
      toolUseId: 'g4',
      content: enrichedOne,
      createdAt: 1_700_000_003_000,
    });
    expect(store.getSnapshot().messages).toHaveLength(2);
    expect(cb.onScheduleCoalescedRefresh).toHaveBeenCalledWith('dev-1::s-1', 'tool-process-media');
  });

  it('ignores stale maker:event turn transitions without clearing plan rewrites or settling', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const onTurnSettled = vi.fn();
    const cb = makeCallbacks({ markIdleOnTurnStop: true, onTurnSettled });
    const send = (event: Record<string, unknown>) =>
      store.applyRemotePush({ deviceId: 'dev-1', channel: 'maker:event', payload: { sessionId: 's-1', event } }, cb);

    expect(send({ type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 2 } })).toBe(true);
    expect(send({ type: 'tool_use', data: { name: 'update_plan', toolUseId: 'plan-1', input: { plan: [] } } })).toBe(true);
    store.applyInputProjection('dev-1::s-1', {
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: true,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'h1', sequence: 1 },
    });
    const liveRev = store.liveRevision;
    const freshRev = store.freshRevision;

    expect(send({ type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(false);
    expect(send({ type: 'status', data: { isRunning: false }, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(false);
    expect(send({ type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(false);
    expect(send({ type: 'error', data: { message: 'old', isTerminal: true }, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(false);
    expect(store.liveRevision).toBe(liveRev);
    expect(store.freshRevision).toBe(freshRev);
    expect(store.livePlanRewrites).toHaveLength(1);
    expect(store.getSnapshot().inputProjection?.turnInProgress).toBe(true);
    expect(cb.onClearAwaitingTurnStart).not.toHaveBeenCalled();
    expect(onTurnSettled).not.toHaveBeenCalled();
    expect(cb.onReloadMessages).not.toHaveBeenCalled();

    expect(send({ type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-2', seq: 1 } })).toBe(true);
    expect(send({ type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 2 } })).toBe(false);
    expect(onTurnSettled).not.toHaveBeenCalled();

    expect(send({ type: 'done', data: {}, hostTurn: { runtime: 'rt-2', seq: 1 } })).toBe(true);
    expect(store.livePlanRewrites).toHaveLength(0);
    expect(store.getSnapshot().inputProjection?.turnInProgress).toBe(false);
    expect(cb.onClearAwaitingTurnStart).toHaveBeenCalledTimes(1);
    expect(onTurnSettled).toHaveBeenCalledWith('dev-1::s-1', 'maker:done');
  });

  it('forgets host turn state on thread change or deletion and honors runtime-accepted pushes', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const onTurnSettled = vi.fn();
    const cb = makeCallbacks({ onTurnSettled });
    const send = (event: Record<string, unknown>) =>
      store.applyRemotePush({ deviceId: 'dev-1', channel: 'maker:event', payload: { sessionId: 's-1', event } }, cb);

    send({ type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 3 } });
    store.setTargetThreadIdSilently('dev-1::s-1');
    expect(send({ type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(false);

    const acceptedPush = decodeRemotePush('dev-1', 'maker:event', {
      sessionId: 's-1',
      event: { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } },
    });
    markHostTurnPushAccepted(acceptedPush);
    expect(store.applyRemotePush(acceptedPush, cb)).toBe(true);
    expect(onTurnSettled).toHaveBeenCalledTimes(1);

    store.setThreadId('dev-1::s-2');
    store.setThreadId('dev-1::s-1');
    expect(send({ type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(true);
    expect(onTurnSettled).toHaveBeenCalledTimes(2);

    send({ type: 'status', data: { isRunning: true }, hostTurn: { runtime: 'rt-1', seq: 4 } });
    store.applyRemotePush(
      { deviceId: 'dev-1', channel: 'local-db:sessions:patched', payload: { sessionId: 's-1', patch: { status: 'deleted' } } },
      cb,
    );
    expect(send({ type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } })).toBe(true);
    expect(onTurnSettled).toHaveBeenCalledTimes(3);
  });

  it('isolates 250ms telemetry-only live snapshots from main listeners while preserving streaming reference stability', () => {
    const rafSpy = vi.spyOn(globalThis, 'requestAnimationFrame');
    try {
      const store = new ThreadSessionStore(true);
      store.setThreadId('dev-1::s-1');
      const mainListener = vi.fn();
      const telemetryListener = vi.fn();
      store.subscribe(mainListener);
      store.subscribeTelemetry(telemetryListener);
      const clearAwaiting = vi.fn();

      const makeStreaming = (text: string, toolPath = 'src/app.ts') => ({
        text,
        thinking: 'Checking layout',
        tools: [
          {
            name: 'read_file',
            input: { path: toolPath, range: [1, 20] },
            detail: JSON.stringify({ path: toolPath, range: [1, 20] }, null, 2),
            toolUseId: 'tool-1',
            agentMeta: { source: 'local' },
          },
        ],
        timeline: [
          { kind: 'thinking' as const, key: 'live-thinking-0', text: 'Checking layout', atMs: 100 },
          {
            kind: 'tool_use' as const,
            key: 'live-tool-tool-1',
            tool: {
              name: 'read_file',
              input: { path: toolPath, range: [1, 20] },
              detail: JSON.stringify({ path: toolPath, range: [1, 20] }, null, 2),
              toolUseId: 'tool-1',
              agentMeta: { source: 'local' },
            },
            atMs: 120,
          },
          { kind: 'text' as const, key: 'live-text-1', text, persistId: 'p-1', atMs: 150 },
        ],
        nextTimelineSeq: 2,
        persistId: 'p-1',
        startedAtMs: 100,
        textStartedAtMs: 150,
        thinkingAtTail: false,
      });

      const makeGeneration = (tick: number) => ({
        startedAt: 1_000,
        receivedAt: 1_000 + tick * 250,
        speedReceivedAt: 1_000 + tick * 250,
        tokenUsage: 500 + tick * 100,
        outputTokens: 50 + tick * 25,
        generationDurationMs: tick * 250,
        generationReliable: true,
        streaming: true,
        tokenSpeed: {
          rate: 40 + tick,
          average: 38 + tick,
          tokens: 50 + tick * 25,
          elapsedMs: tick * 250,
          streaming: true,
        },
      });

      const legacyProjection = {
        pendingQueue: [{ clientId: 'q-1', text: 'queued' }],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      };
      const interaction = {
        request: { requestId: 'req-1', kind: 'approve', title: 'Run' },
      } as unknown as PendingInteractionEntry;

      store.applyLiveStateSnapshot(
        {
          threadId: 'dev-1::s-1',
          streaming: makeStreaming('Hello'),
          inTurn: true,
          pendingInteractions: [interaction],
          inputProjection: legacyProjection,
          generation: makeGeneration(1),
          updatedAt: 1_250,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );

      expect(mainListener).toHaveBeenCalledTimes(1);
      expect(telemetryListener).toHaveBeenCalledTimes(1);
      expect(store.getTelemetrySnapshot()?.generation.tokenUsage).toBe(600);

      const stableSnapshot = store.getSnapshot();
      const stableStructural = store.getStructuralSnapshot();
      const stableStreaming = stableSnapshot.streaming;
      const stableInteractions = stableSnapshot.pendingInteractions;
      const stableProjection = stableSnapshot.inputProjection;
      rafSpy.mockClear();

      for (let tick = 2; tick <= 6; tick += 1) {
        store.applyLiveStateSnapshot(
          {
            threadId: 'dev-1::s-1',
            streaming: makeStreaming('Hello'),
            inTurn: true,
            pendingInteractions: [structuredClone(interaction)],
            inputProjection: structuredClone(legacyProjection),
            generation: makeGeneration(tick),
            updatedAt: 1_000 + tick * 250,
          },
          { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
        );
      }

      expect(mainListener).toHaveBeenCalledTimes(1);
      expect(rafSpy).not.toHaveBeenCalled();
      expect(store.getSnapshot()).toBe(stableSnapshot);
      expect(store.getStructuralSnapshot()).toBe(stableStructural);
      expect(store.getSnapshot().streaming).toBe(stableStreaming);
      expect(store.getSnapshot().pendingInteractions).toBe(stableInteractions);
      expect(store.getSnapshot().inputProjection).toBe(stableProjection);
      expect(telemetryListener).toHaveBeenCalledTimes(6);
      expect(store.getTelemetrySnapshot()?.generation.tokenUsage).toBe(1_100);

      store.applyLiveStateSnapshot(
        {
          threadId: 'dev-1::s-1',
          streaming: makeStreaming('Hello world'),
          inTurn: true,
          pendingInteractions: [structuredClone(interaction)],
          inputProjection: structuredClone(legacyProjection),
          generation: makeGeneration(6),
          updatedAt: 2_600,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
      store.flush();

      expect(mainListener).toHaveBeenCalledTimes(2);
      expect(store.getSnapshot().streaming).not.toBe(stableStreaming);
      expect(store.getSnapshot().streaming.text).toBe('Hello world');
      expect(telemetryListener).toHaveBeenCalledTimes(6);

      const beforeToolUpdate = store.getSnapshot().streaming;
      store.applyLiveStateSnapshot(
        {
          threadId: 'dev-1::s-1',
          streaming: makeStreaming('Hello world', 'src/other.ts'),
          inTurn: true,
          pendingInteractions: [structuredClone(interaction)],
          inputProjection: structuredClone(legacyProjection),
          generation: makeGeneration(6),
          updatedAt: 2_650,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
      store.flush();

      expect(mainListener).toHaveBeenCalledTimes(3);
      expect(store.getSnapshot().streaming).not.toBe(beforeToolUpdate);
      expect(store.getSnapshot().streaming.tools[0]?.input).toEqual({
        path: 'src/other.ts',
        range: [1, 20],
      });
      expect(telemetryListener).toHaveBeenCalledTimes(6);
    } finally {
      rafSpy.mockRestore();
    }
  });

  it('updates telemetry subscribers on thread switch and clearLiveGenerationFor without leaking across threads or notifying main listeners on clear', () => {
    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const mainListener = vi.fn();
    const telemetryEvents: Array<string | null> = [];
    store.subscribe(mainListener);
    store.subscribeTelemetry(() => {
      telemetryEvents.push(store.getTelemetrySnapshot()?.threadId ?? null);
    });

    const gen1 = {
      startedAt: 100,
      receivedAt: 200,
      tokenUsage: 250,
      outputTokens: 40,
      generationDurationMs: 500,
      generationReliable: true,
    };
    const gen2 = {
      startedAt: 300,
      receivedAt: 400,
      tokenUsage: 500,
      outputTokens: 80,
      generationDurationMs: 600,
      generationReliable: true,
    };

    store.patch({ liveGeneration: { threadId: 'dev-1::s-1', generation: gen1 } });
    expect(mainListener).toHaveBeenCalledTimes(0);
    expect(telemetryEvents).toEqual(['dev-1::s-1']);

    store.clearLiveGenerationFor(['dev-1::other']);
    expect(mainListener).toHaveBeenCalledTimes(0);
    expect(telemetryEvents).toEqual(['dev-1::s-1']);

    store.clearLiveGenerationFor(['dev-1::s-1']);
    expect(mainListener).toHaveBeenCalledTimes(0);
    expect(store.getTelemetrySnapshot()).toBeNull();
    expect(telemetryEvents).toEqual(['dev-1::s-1', null]);

    store.patch({ liveGeneration: { threadId: 'dev-1::s-1', generation: gen1 } });
    expect(telemetryEvents).toEqual(['dev-1::s-1', null, 'dev-1::s-1']);

    store.setThreadId('dev-1::s-2');
    expect(store.getTelemetrySnapshot()).toBeNull();
    expect(telemetryEvents).toEqual(['dev-1::s-1', null, 'dev-1::s-1', null]);

    store.batch(() => {
      store.setThreadId('dev-1::s-3');
      store.patch({ liveGeneration: { threadId: 'dev-1::s-3', generation: gen2 } });
    });
    expect(store.getTelemetrySnapshot()).toEqual({ threadId: 'dev-1::s-3', generation: gen2 });
    expect(telemetryEvents).toEqual(['dev-1::s-1', null, 'dev-1::s-1', null, 'dev-1::s-3']);

    store.setThreadId(null);
    expect(store.getTelemetrySnapshot()).toBeNull();
    expect(telemetryEvents).toEqual(['dev-1::s-1', null, 'dev-1::s-1', null, 'dev-1::s-3', null]);
  });

  it('keeps streaming stable across cloned >10-level nested tool payloads and compares cyclic objects safely', () => {
    const buildDeepObject = (depth: number, leaf: string): Record<string, unknown> => {
      let node: Record<string, unknown> = { leaf };
      for (let level = depth; level > 0; level -= 1) {
        node = { level, nested: [node] };
      }
      return node;
    };

    const store = new ThreadSessionStore(true);
    store.setThreadId('dev-1::s-1');
    const mainListener = vi.fn();
    const telemetryListener = vi.fn();
    store.subscribe(mainListener);
    store.subscribeTelemetry(telemetryListener);
    const clearAwaiting = vi.fn();

    const makeDeepStreaming = (leaf: string) => {
      const deepInput = buildDeepObject(14, leaf);
      const deepMeta = buildDeepObject(12, `meta-${leaf}`);
      const tool = {
        name: 'deep_tool',
        input: deepInput,
        detail: JSON.stringify(deepInput),
        toolUseId: 'deep-1',
        agentMeta: deepMeta,
      };
      return {
        text: 'Running deep tool',
        thinking: '',
        tools: [tool],
        timeline: [
          { kind: 'tool_use' as const, key: 'live-tool-deep-1', tool, atMs: 100 },
          { kind: 'text' as const, key: 'live-text-1', text: 'Running deep tool', persistId: 'p-1', atMs: 120 },
        ],
        nextTimelineSeq: 2,
        persistId: 'p-1',
        startedAtMs: 100,
        textStartedAtMs: 120,
        thinkingAtTail: false,
      };
    };

    const makeGeneration = (tick: number) => ({
      startedAt: 1_000,
      receivedAt: 1_000 + tick * 250,
      tokenUsage: tick * 200,
      outputTokens: tick * 30,
      generationDurationMs: tick * 250,
      generationReliable: true,
    });

    store.applyLiveStateSnapshot(
      {
        threadId: 'dev-1::s-1',
        streaming: makeDeepStreaming('v1'),
        inTurn: true,
        pendingInteractions: [],
        inputProjection: null,
        generation: makeGeneration(1),
        updatedAt: 1_250,
      },
      { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
    );

    const stableStreaming = store.getSnapshot().streaming;
    expect(mainListener).toHaveBeenCalledTimes(1);
    expect(telemetryListener).toHaveBeenCalledTimes(1);

    for (let tick = 2; tick <= 4; tick += 1) {
      store.applyLiveStateSnapshot(
        {
          threadId: 'dev-1::s-1',
          streaming: makeDeepStreaming('v1'),
          inTurn: true,
          pendingInteractions: [],
          inputProjection: null,
          generation: makeGeneration(tick),
          updatedAt: 1_000 + tick * 250,
        },
        { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
      );
    }

    expect(mainListener).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().streaming).toBe(stableStreaming);
    expect(telemetryListener).toHaveBeenCalledTimes(4);

    store.applyLiveStateSnapshot(
      {
        threadId: 'dev-1::s-1',
        streaming: makeDeepStreaming('v2'),
        inTurn: true,
        pendingInteractions: [],
        inputProjection: null,
        generation: makeGeneration(4),
        updatedAt: 2_100,
      },
      { setInteractionsKnown: true, onClearAwaitingTurnStart: clearAwaiting },
    );
    store.flush();

    expect(mainListener).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().streaming).not.toBe(stableStreaming);

    const cyclicA: Record<string, unknown> = { label: 'loop', nested: { count: 1 } };
    cyclicA.self = cyclicA;
    const cyclicB: Record<string, unknown> = { label: 'loop', nested: { count: 1 } };
    cyclicB.self = cyclicB;
    const cyclicC: Record<string, unknown> = { label: 'loop', nested: { count: 2 } };
    cyclicC.self = cyclicC;

    expect(sameStructuredValue(cyclicA, cyclicB)).toBe(true);
    expect(sameStructuredValue(cyclicA, cyclicC)).toBe(false);
  });
});
