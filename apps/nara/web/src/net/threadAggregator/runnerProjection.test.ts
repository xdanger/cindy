import { describe, expect, it, vi } from 'vitest';
import type { RunnerDevice } from '../../types';
import { decodeRemotePush } from '../remoteEvents';
import { parseHostProjectAliases } from '../projectNaming';
import { applyRemotePush } from './remotePush';
import { indexActiveSessions, reconcileRunnerThreads } from './runnerProjection';
import {
  clearConfirmedManualUnread,
  clearRunnerCachedInteractionMeta,
  clearThreadAggregatorContext,
  createThreadAggregatorContext,
  MAX_CONFIRMED_MANUAL_UNREAD_ENTRIES,
  recordConfirmedManualUnread,
  setConfirmedManualUnread,
} from './state';
import type { ThreadControllerPort } from './types';

const runner: RunnerDevice = {
  deviceId: 'dev-a',
  name: 'Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '0.20.0',
  lastSeenAt: 1_000,
  transport: 'agent-net',
  path: 'direct',
  rttMs: 10,
  linked: true,
  isSelf: false,
};

const controller: ThreadControllerPort = {
  listDevices: vi.fn(async () => [runner]),
  ensureLink: vi.fn(async () => undefined),
  subscribe: vi.fn(async () => undefined),
  invoke: vi.fn(async () => undefined),
};

describe('reconcileRunnerThreads', () => {
  it('excludes orca worker rows when resolving runner project display names', () => {
    const ctx = createThreadAggregatorContext(controller, () => 10_000);
    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [
        {
          id: 'worker-1',
          title: 'Worker · reviewer',
          workingDir: '/tmp/scratch/app',
          orcaRole: 'worker',
          modelGroupRouteName: 'fast-route',
          createdAt: 1_000,
          updatedAt: 1_000,
        },
        {
          id: 'thread-1',
          title: 'Main task',
          workingDir: '/work/real/app',
          createdAt: 2_000,
          updatedAt: 2_000,
        },
      ],
      rawSessionCount: 2,
      activeBySession: new Map(),
      parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 1,
      effectiveLimit: 50,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 10_000,
      isSoleRunnerSync: true,
    });

    expect(ctx.cache.get('dev-a::thread-1')?.projectName).toBe('app');
    expect(ctx.cache.get('dev-a::worker-1')?.modelGroupRouteName).toBe('fast-route');
  });

  it('tracks activityCompletionToken from maker:list-active and remote pushes including in-flight overrides', () => {
    const ctx = createThreadAggregatorContext(controller, () => 10_000);
    const activeBySession = indexActiveSessions([
      {
        sessionId: 'thread-1',
        activityPhase: 'completed',
        activityAttention: true,
        activityCompletionToken: 'manual:tok-1',
      },
      {
        sessionId: 'thread-err',
        activityPhase: 'error',
        activityAttention: true,
        activityCompletionToken: 'ignored-error-token',
      },
    ]);
    expect(activeBySession.get('thread-1')?.activityCompletionToken).toBe('manual:tok-1');
    expect(activeBySession.get('thread-err')?.activityCompletionToken).toBeUndefined();

    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [
        {
          id: 'thread-1',
          title: 'Main task',
          _count: { messages: 2 },
          createdAt: 1_000,
          updatedAt: 2_000,
        },
        {
          id: 'thread-err',
          title: 'Error task',
          _count: { messages: 1 },
          createdAt: 1_000,
          updatedAt: 1_500,
        },
      ],
      rawSessionCount: 2,
      activeBySession,
      activeFetchOk: true,
      parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 1,
      effectiveLimit: 50,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 10_000,
      isSoleRunnerSync: true,
    });

    expect(ctx.cache.get('dev-a::thread-1')?.activityCompletionToken).toBe('manual:tok-1');
    expect(ctx.cache.get('dev-a::thread-1')?.messageCount).toBe(2);
    expect(ctx.cache.get('dev-a::thread-err')?.activityCompletionToken).toBeUndefined();

    applyRemotePush(
      ctx,
      decodeRemotePush('dev-a', 'local-db:sessions:activity', {
        sessionId: 'thread-1',
        phase: 'completed',
        attention: true,
      }),
    );
    expect(ctx.cache.get('dev-a::thread-1')?.activityCompletionToken).toBe('manual:tok-1');

    applyRemotePush(
      ctx,
      decodeRemotePush('dev-a', 'local-db:sessions:activity', {
        sessionId: 'thread-1',
        phase: 'completed',
        attention: true,
        completionToken: 'manual:tok-2',
      }),
    );
    expect(ctx.cache.get('dev-a::thread-1')?.activityCompletionToken).toBe('manual:tok-2');

    applyRemotePush(
      ctx,
      decodeRemotePush('dev-a', 'local-db:sessions:activity', {
        sessionId: 'thread-1',
        phase: 'completed',
        attention: false,
      }),
    );
    expect(ctx.cache.get('dev-a::thread-1')?.activityCompletionToken).toBeNull();

    ctx.inFlightRunnerSyncCounts.set('dev-a', 1);
    const seqBefore = ctx.activityPushSeq;
    applyRemotePush(
      ctx,
      decodeRemotePush('dev-a', 'local-db:sessions:activity', {
        sessionId: 'thread-1',
        phase: 'completed',
        attention: true,
        completionToken: 'manual:tok-live',
      }),
    );
    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [{ id: 'thread-1', title: 'Main task', createdAt: 1_000, updatedAt: 2_000 }],
      rawSessionCount: 1,
      activeBySession: indexActiveSessions([
        {
          sessionId: 'thread-1',
          activityPhase: 'completed',
          activityAttention: true,
          activityCompletionToken: 'stale:tok-old',
        },
      ]),
      activeFetchOk: true,
      parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 2,
      effectiveLimit: 50,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: seqBefore,
      hadPriorInFlightSync: false,
      reconcileNow: 10_000,
      isSoleRunnerSync: true,
    });
    expect(ctx.cache.get('dev-a::thread-1')?.activityCompletionToken).toBe('manual:tok-live');
  });

  it('clones cached thread entry on message-created push so shared snapshot references are not double-incremented', () => {
    const ctx = createThreadAggregatorContext(controller, () => 10_000);
    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [
        { id: 'thread-empty', title: 'New session', _count: { messages: 0 }, createdAt: 1_000, updatedAt: 2_000 },
      ],
      rawSessionCount: 1,
      activeBySession: new Map(),
      activeFetchOk: true,
      parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 1,
      effectiveLimit: 50,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 10_000,
      isSoleRunnerSync: true,
    });
    const beforeRef = ctx.cache.get('dev-a::thread-empty')!;
    expect(beforeRef.messageCount).toBe(0);

    const changed = applyRemotePush(
      ctx,
      decodeRemotePush('dev-a', 'local-db:messages:created', {
        sessionId: 'thread-empty',
        message: { id: 'm-1', role: 'user', content: 'Hello', createdAt: 10_500 },
      }),
    );
    expect(changed).toBe(true);
    expect(beforeRef.messageCount).toBe(0);
    expect(ctx.cache.get('dev-a::thread-empty')?.messageCount).toBe(1);
    expect(ctx.cache.get('dev-a::thread-empty')).not.toBe(beforeRef);
  });

  it('preserves confirmed manual unread for unloaded sessions across multiple syncs until cleared or loaded', () => {
    const ctx = createThreadAggregatorContext(controller, () => 10_000);
    const runSync = (seq: number, activeRows: unknown[] = []) => {
      const activitySeqBeforeFetch = ctx.activityPushSeq;
      reconcileRunnerThreads(ctx, {
        runner,
        status: 'active',
        syncKey: 'dev-a::active',
        sessionRows: [{ id: 'old-1', title: 'Older unloaded task', createdAt: 1_000, updatedAt: 2_000 }],
        rawSessionCount: 1,
        activeBySession: indexActiveSessions(activeRows),
        activeFetchOk: true,
        parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
        persistentDirs: [],
        botIdBySession: new Map(),
        fetchedBuddyRows: false,
        myRunnerSyncSeq: seq,
        effectiveLimit: 50,
        hasWiderConcurrentRead: false,
        patchSeqBeforeFetch: 0,
        activitySeqBeforeFetch,
        hadPriorInFlightSync: false,
        reconcileNow: 10_000 + seq * 1_000,
        isSoleRunnerSync: true,
      });
    };

    runSync(1);
    expect(ctx.cache.get('dev-a::old-1')?.unreadAttention).toBeUndefined();

    recordConfirmedManualUnread(ctx, 'dev-a::old-1', 'manual:unloaded-1', ctx.activityPushSeq);
    expect(ctx.cache.get('dev-a::old-1')).toMatchObject({
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'manual:unloaded-1',
    });

    runSync(2);
    expect(ctx.cache.get('dev-a::old-1')).toMatchObject({
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'manual:unloaded-1',
    });

    runSync(3);
    expect(ctx.cache.get('dev-a::old-1')).toMatchObject({
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'manual:unloaded-1',
    });

    clearConfirmedManualUnread(ctx, 'dev-a::old-1', undefined);
    runSync(4);
    expect(ctx.cache.get('dev-a::old-1')?.unreadAttention).toBe(true);

    clearConfirmedManualUnread(ctx, 'dev-a::old-1', 'manual:unloaded-1');
    runSync(5);
    expect(ctx.cache.get('dev-a::old-1')?.unreadAttention).toBeUndefined();
    expect(ctx.cache.get('dev-a::old-1')?.needsYou).toBe(false);

    applyRemotePush(
      ctx,
      decodeRemotePush('dev-a', 'local-db:sessions:activity', {
        sessionId: 'old-1',
        phase: 'completed',
        attention: true,
        completionToken: 'manual:unloaded-2',
        completionNotification: 'silent',
      }),
    );
    runSync(6);
    expect(ctx.cache.get('dev-a::old-1')?.activityCompletionToken).toBe('manual:unloaded-2');

    runSync(7, [
      { sessionId: 'old-1', activityPhase: 'idle', activityAttention: false },
    ]);
    expect(ctx.cache.get('dev-a::old-1')?.unreadAttention).toBeUndefined();
    expect(ctx.cache.get('dev-a::old-1')?.needsYou).toBe(false);
  });

  it('retains confirmed manual unread across pagination eviction with LRU bound, while clearing on deletion, runner removal, and reset', () => {
    const ctx = createThreadAggregatorContext(controller, () => 20_000);
    const syncRows = (
      seq: number,
      rows: Array<{ id: string; title: string; updatedAt: number }>,
      effectiveLimit: number,
      opts?: { hasWiderConcurrentRead?: boolean },
    ) => {
      reconcileRunnerThreads(ctx, {
        runner,
        status: 'active',
        syncKey: 'dev-a::active',
        sessionRows: rows.map((r) => ({ ...r, createdAt: 1_000 })),
        rawSessionCount: rows.length,
        activeBySession: new Map(),
        activeFetchOk: true,
        parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
        persistentDirs: [],
        botIdBySession: new Map(),
        fetchedBuddyRows: false,
        myRunnerSyncSeq: seq,
        effectiveLimit,
        hasWiderConcurrentRead: opts?.hasWiderConcurrentRead ?? false,
        patchSeqBeforeFetch: 0,
        activitySeqBeforeFetch: ctx.activityPushSeq,
        hadPriorInFlightSync: false,
        reconcileNow: 20_000 + seq * 1_000,
        isSoleRunnerSync: true,
      });
    };

    const rowNew1 = { id: 'new-1', title: 'Newest 1', updatedAt: 6_000 };
    const rowNew2 = { id: 'new-2', title: 'Newest 2', updatedAt: 5_000 };
    const rowNew3 = { id: 'new-3', title: 'Newest 3', updatedAt: 4_000 };
    const rowNew4 = { id: 'new-4', title: 'Newest 4', updatedAt: 7_000 };
    const rowOld = { id: 'old-page', title: 'Older page item', updatedAt: 2_000 };

    syncRows(1, [rowNew1, rowNew2, rowOld], 3);
    recordConfirmedManualUnread(ctx, 'dev-a::old-page', 'manual:paged-1', ctx.activityPushSeq);
    expect(ctx.cache.get('dev-a::old-page')?.activityCompletionToken).toBe('manual:paged-1');

    syncRows(2, [rowNew1, rowNew2, rowNew3], 3);
    expect(ctx.cache.has('dev-a::old-page')).toBe(false);
    expect(ctx.confirmedManualUnreadByThread.get('dev-a::old-page')).toBe('manual:paged-1');

    syncRows(3, [rowNew1, rowNew2, rowNew3, rowOld], 4);
    expect(ctx.cache.get('dev-a::old-page')).toMatchObject({
      unreadAttention: true,
      needsYou: true,
      waitingOn: 'user',
      activityCompletionToken: 'manual:paged-1',
    });

    syncRows(4, [rowNew4, rowNew1], 2, { hasWiderConcurrentRead: true });
    expect(ctx.cache.has('dev-a::old-page')).toBe(false);
    expect(ctx.confirmedManualUnreadByThread.get('dev-a::old-page')).toBe('manual:paged-1');

    syncRows(5, [rowNew4, rowNew1, rowNew2, rowNew3, rowOld], 5);
    expect(ctx.cache.get('dev-a::old-page')?.activityCompletionToken).toBe('manual:paged-1');

    syncRows(6, [rowNew4], 5);
    expect(ctx.cache.has('dev-a::old-page')).toBe(false);
    expect(ctx.confirmedManualUnreadByThread.has('dev-a::old-page')).toBe(false);

    for (let i = 0; i < MAX_CONFIRMED_MANUAL_UNREAD_ENTRIES + 4; i += 1) {
      setConfirmedManualUnread(ctx, `dev-a::cap-${i}`, `manual:cap-${i}`);
    }
    expect(ctx.confirmedManualUnreadByThread.size).toBe(MAX_CONFIRMED_MANUAL_UNREAD_ENTRIES);
    expect(ctx.confirmedManualUnreadByThread.has('dev-a::cap-0')).toBe(false);
    expect(ctx.confirmedManualUnreadByThread.has('dev-a::cap-3')).toBe(false);
    expect(ctx.confirmedManualUnreadByThread.has('dev-a::cap-4')).toBe(true);

    clearRunnerCachedInteractionMeta(ctx, 'dev-a');
    expect(ctx.confirmedManualUnreadByThread.size).toBe(0);

    setConfirmedManualUnread(ctx, 'dev-b::keep', 'manual:keep');
    clearThreadAggregatorContext(ctx);
    expect(ctx.confirmedManualUnreadByThread.size).toBe(0);
  });

  it('ignores confirmedManualUnreadByThread mutations from stale runner snapshots rejected by writeSeq', () => {
    const ctx = createThreadAggregatorContext(controller, () => 30_000);
    const row = { id: 's-race', title: 'Concurrent sync task', updatedAt: 10_000 };

    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [row],
      rawSessionCount: 1,
      activeBySession: new Map([
        [
          's-race',
          {
            running: false,
            pendingInteractionCount: 0,
            unreadAttention: true,
            activityCompletionToken: 'manual:newer-2',
          },
        ],
      ]),
      activeFetchOk: true,
      parsedAliases: { platform: 'darwin', aliases: [] },
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 20,
      effectiveLimit: 10,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 30_000,
      isSoleRunnerSync: true,
    });
    expect(ctx.confirmedManualUnreadByThread.get('dev-a::s-race')).toBe('manual:newer-2');

    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [row],
      rawSessionCount: 1,
      activeBySession: new Map([
        [
          's-race',
          {
            running: false,
            pendingInteractionCount: 0,
            unreadAttention: false,
          },
        ],
      ]),
      activeFetchOk: true,
      parsedAliases: { platform: 'darwin', aliases: [] },
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 10,
      effectiveLimit: 50,
      hasWiderConcurrentRead: true,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 30_000,
      isSoleRunnerSync: true,
    });
    expect(ctx.confirmedManualUnreadByThread.get('dev-a::s-race')).toBe('manual:newer-2');
    expect(ctx.cache.get('dev-a::s-race')?.activityCompletionToken).toBe('manual:newer-2');
  });
});
