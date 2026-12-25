import { describe, expect, it, vi } from 'vitest';

vi.mock('../api', () => ({
  api: {
    peekCachedRunnerProjectAliases: () => null,
  },
}));

import { synthesizeDeepLinkThread } from '../app/lazyViews';
import type { BuddyProfile, RunnerDevice, UnifiedThread } from '../types';
import { BrowserThreadAggregator } from './threads';
import {
  buildDispatchedTasksByBuddy,
  createBuddyOwnerResolver,
  isBuddyPersonalThread,
  nextBuddyTaskSnoozeExpiryMs,
} from './buddyTasks';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function makeBuddy(overrides: Partial<BuddyProfile> = {}): BuddyProfile {
  return {
    id: 'dev-a::bot-clara',
    botId: 'bot-clara',
    executorId: 'dev-a',
    executorName: 'Studio Mac',
    executorOnline: true,
    name: 'Clara',
    description: 'Ops',
    avatar: null,
    avatarColor: null,
    status: 'active',
    canonicalSessionId: 's-clara-main',
    canonicalThreadId: 'dev-a::s-clara-main',
    sessionIds: ['s-clara-main'],
    lastActivityAt: NOW - 60_000,
    running: false,
    needsYou: false,
    ...overrides,
  };
}

function makeThread(overrides: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-a::s-task-1',
    sessionId: 's-task-1',
    executorId: 'dev-a',
    executorName: 'Studio Mac',
    executorOnline: true,
    title: 'Dispatched task',
    preview: null,
    workingDir: '/repo/app',
    projectDir: '/repo/app',
    projectName: 'app',
    agentKind: 'claude-code',
    model: 'claude-opus-5-5',
    source: 'desktop',
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: NOW - 120_000,
    updatedAt: NOW - 30_000,
    ...overrides,
  };
}

describe('buddyTasks', () => {
  it('excludes buddy personal chats across devices while listing dispatched tasks', () => {
    const cindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'cindy-default',
      templateId: 'cindy',
      executorId: 'siena',
      executorName: 'siena (+2)',
      name: 'cindy',
      canonicalSessionId: 's-cindy-siena',
      canonicalThreadId: 'siena::s-cindy-siena',
      canonicalThreadIds: ['siena::s-cindy-siena', 'evora::s-cindy-evora'],
      memberKeys: [
        { executorId: 'siena', botId: 'cindy-default' },
        { executorId: 'evora', botId: 'cindy-default' },
      ],
      memberThreadIds: ['siena::s-cindy-siena', 'evora::s-cindy-evora'],
      sessionIds: ['s-cindy-siena', 's-cindy-evora'],
    });

    const threads: UnifiedThread[] = [
      makeThread({
        id: 'siena::s-cindy-siena',
        sessionId: 's-cindy-siena',
        executorId: 'siena',
        companionId: 'cindy-default',
        companionRole: 'canonical',
        isBuddyThread: true,
        source: 'bot',
        title: 'Cindy',
      }),
      makeThread({
        id: 'evora::s-cindy-evora',
        sessionId: 's-cindy-evora',
        executorId: 'evora',
        companionId: 'cindy-default',
        companionRole: 'canonical',
        isBuddyThread: true,
        source: 'bot',
        title: 'Cindy',
      }),
      makeThread({
        id: 'siena::s-same-device',
        sessionId: 's-same-device',
        executorId: 'siena',
        title: 'Siena Codex settings',
        running: true,
        createdBySession: { sessionId: 's-cindy-siena', botId: 'cindy-default' },
        updatedAt: NOW - 10_000,
      }),
      makeThread({
        id: 'evora::s-cross-device',
        sessionId: 's-cross-device',
        executorId: 'evora',
        title: 'Cross-device build',
        needsYou: true,
        createdBySession: {
          sessionId: 'siena::s-cindy-siena',
          deviceId: 'siena',
          botId: 'cindy-default',
        },
        updatedAt: NOW - 60_000,
      }),
    ];

    const byBuddy = buildDispatchedTasksByBuddy([cindy], threads, NOW);
    const items = byBuddy.get('buddy:cindy') ?? [];
    expect(items.map((item) => [item.thread.id, item.status])).toEqual([
      ['evora::s-cross-device', 'awaiting'],
      ['siena::s-same-device', 'running'],
    ]);
  });

  it('orders awaiting/error before running, unread done, and pending tasks', () => {
    const clara = makeBuddy();
    const threads: UnifiedThread[] = [
      makeThread({
        id: 'dev-a::s-idle',
        sessionId: 's-idle',
        title: 'Idle',
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        updatedAt: NOW - 1_000,
      }),
      makeThread({
        id: 'dev-a::s-unread',
        sessionId: 's-unread',
        title: 'Unread done',
        needsYou: true,
        unreadAttention: true,
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        updatedAt: NOW - 20_000,
      }),
      makeThread({
        id: 'dev-a::s-running',
        sessionId: 's-running',
        title: 'Running',
        running: true,
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        updatedAt: NOW - 30_000,
      }),
      makeThread({
        id: 'dev-a::s-awaiting',
        sessionId: 's-awaiting',
        title: 'Awaiting',
        needsYou: true,
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        updatedAt: NOW - 40_000,
      }),
      makeThread({
        id: 'dev-a::s-error',
        sessionId: 's-error',
        title: 'Interrupted',
        interruptedTurnStartedAt: NOW - 5_000,
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        updatedAt: NOW - 5_000,
      }),
    ];

    const items = buildDispatchedTasksByBuddy([clara], threads, NOW).get(clara.id) ?? [];
    expect(items.map((item) => [item.thread.title, item.status, item.unreadDone])).toEqual([
      ['Interrupted', 'error', false],
      ['Awaiting', 'awaiting', false],
      ['Running', 'running', false],
      ['Unread done', 'pending', true],
      ['Idle', 'pending', false],
    ]);
  });

  it('excludes archived tasks, snoozed tasks, orca workers, and idle routines while surfacing active routines and workspace-folder tasks', () => {
    const clara = makeBuddy();
    const threads: UnifiedThread[] = [
      makeThread({
        id: 'dev-a::s-archived',
        sessionId: 's-archived',
        status: 'archived',
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
      }),
      makeThread({
        id: 'dev-a::s-worker',
        sessionId: 's-worker',
        orcaRole: 'worker',
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
      }),
      makeThread({
        id: 'dev-a::s-snoozed',
        sessionId: 's-snoozed',
        snoozedUntil: new Date(NOW + 60_000).toISOString(),
        snoozedAt: new Date(NOW - 5_000).toISOString(),
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
      }),
      makeThread({
        id: 'dev-a::s-routine-idle',
        sessionId: 's-routine-idle',
        source: 'bot',
        companionId: 'bot-clara',
        companionRole: 'routine',
        isBuddyThread: true,
      }),
      makeThread({
        id: 'dev-a::s-routine-running',
        sessionId: 's-routine-running',
        source: 'bot',
        companionId: 'bot-clara',
        companionRole: 'routine',
        isBuddyThread: true,
        running: true,
        updatedAt: NOW - 2_000,
      }),
      makeThread({
        id: 'dev-a::s-folder',
        sessionId: 's-folder',
        projectDir: '/Users/me/Cindy/owners/u1/bots/bot-clara/workspace',
        workingDir: '/Users/me/Cindy/owners/u1/bots/bot-clara/workspace',
        updatedAt: NOW - 10_000,
      }),
      makeThread({
        id: 'dev-a::s-collab',
        sessionId: 's-collab',
        source: 'desktop',
        companionId: 'bot-clara',
        companionRole: 'collab',
        updatedAt: NOW - 15_000,
      }),
    ];

    const items = buildDispatchedTasksByBuddy([clara], threads, NOW).get(clara.id) ?? [];
    expect(items.map((item) => item.thread.id)).toEqual([
      'dev-a::s-routine-running',
      'dev-a::s-folder',
      'dev-a::s-collab',
    ]);
    expect(nextBuddyTaskSnoozeExpiryMs(threads, NOW)).toBe(NOW + 60_000);
  });

  it('distinguishes personal buddy threads from teammate task threads', () => {
    expect(isBuddyPersonalThread({ source: 'bot', companionRole: 'canonical', isBuddyThread: true })).toBe(true);
    expect(isBuddyPersonalThread({ source: 'bot', companionRole: null, isBuddyThread: true })).toBe(true);
    expect(isBuddyPersonalThread({ source: 'bot', companionRole: 'routine', isBuddyThread: true })).toBe(false);
    expect(isBuddyPersonalThread({ source: 'desktop', companionRole: 'collab', isBuddyThread: false })).toBe(false);
    expect(isBuddyPersonalThread({ source: 'desktop', companionRole: null, isBuddyThread: false })).toBe(false);
  });

  it('projects createdBySession, companionRole, and interruption metadata through BrowserThreadAggregator', async () => {
    const runner: RunnerDevice = {
      deviceId: 'siena',
      name: 'siena',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.20.0',
      lastSeenAt: NOW,
      transport: 'agent-net',
      path: 'p2p-direct',
      rttMs: 10,
      linked: true,
      isSelf: false,
    };
    const agg = new BrowserThreadAggregator(
      {
        listDevices: vi.fn(async () => [runner]),
        ensureLink: vi.fn(async () => undefined),
        subscribe: vi.fn(async () => undefined),
        invoke: vi.fn(async (_deviceId, channel) => {
          if (channel === 'local-db:bots:list') {
            return [
              {
                id: 'cindy-default',
                templateId: 'cindy',
                name: 'cindy',
                status: 'active',
                canonicalSessionId: 's-cindy-main',
                sessions: [{ id: 's-cindy-main', status: 'active' }],
              },
            ];
          }
          if (channel === 'local-db:sessions:list') {
            return [
              {
                id: 's-cindy-main',
                title: 'cindy',
                source: 'bot',
                companion: { id: 'cindy-default', role: 'canonical' },
                status: 'active',
                createdAt: NOW - 60_000,
                updatedAt: NOW - 5_000,
              },
              {
                id: 's-dispatched',
                title: 'Dispatched via createdBySession',
                source: 'desktop',
                createdBySession: {
                  kind: 'session',
                  sessionId: 's-cindy-main',
                  botId: 'cindy-default',
                },
                interruptedTurnStartedAt: NOW - 3_000,
                status: 'active',
                createdAt: NOW - 50_000,
                updatedAt: NOW - 3_000,
              },
              {
                id: 's-collab',
                title: 'Collab lead',
                source: 'desktop',
                companion: { id: 'cindy-default', role: 'collab' },
                status: 'active',
                createdAt: NOW - 40_000,
                updatedAt: NOW - 10_000,
              },
            ];
          }
          if (channel === 'maker:list-active') return [];
          return [];
        }),
      },
      () => NOW,
    );

    const synced = await agg.syncAll({ status: 'active' });
    const collab = synced.threads.find((item) => item.sessionId === 's-collab');
    expect(collab?.isBuddyThread).toBe(false);
    expect(collab?.companionRole).toBe('collab');

    const cindy = synced.buddies?.find((b) => b.id === 'buddy:cindy');
    expect(cindy).toBeDefined();
    expect(cindy?.sessionIds).toEqual(['s-cindy-main']);

    const byBuddy = buildDispatchedTasksByBuddy(synced.buddies ?? [], synced.threads, NOW);
    expect((byBuddy.get('buddy:cindy') ?? []).map((item) => [item.thread.sessionId, item.status])).toEqual([
      ['s-dispatched', 'error'],
      ['s-collab', 'pending'],
    ]);
  });

  it('excludes bound cross-device Orca workers and bubbles worker running state to the dispatched lead', () => {
    const clara = makeBuddy();
    const lead = makeThread({
      id: 'dev-a::s-lead',
      sessionId: 's-lead',
      executorId: 'dev-a',
      title: 'Orca lead',
      orcaRole: 'lead',
      running: false,
      createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
      updatedAt: NOW - 20_000,
    });
    const remoteWorker = makeThread({
      id: 'dev-b::s-remote-worker',
      sessionId: 's-remote-worker',
      executorId: 'dev-b',
      executorName: 'Build Mac',
      title: 'Worker task',
      running: true,
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadSessionId: 's-lead',
        workerLabel: 'worker-1',
        releasedAt: null,
      },
      createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
      updatedAt: NOW - 5_000,
    });

    const items = buildDispatchedTasksByBuddy([clara], [lead, remoteWorker], NOW).get(clara.id) ?? [];
    expect(items.map((item) => [item.thread.id, item.status, item.isRunning])).toEqual([
      ['dev-a::s-lead', 'running', true],
    ]);

    const awaitingWorker = { ...remoteWorker, running: false, needsYou: true };
    const awaitingItems =
      buildDispatchedTasksByBuddy([clara], [lead, awaitingWorker], NOW).get(clara.id) ?? [];
    expect(awaitingItems.map((item) => [item.thread.id, item.status])).toEqual([
      ['dev-a::s-lead', 'awaiting'],
    ]);
  });

  it('tracks error attention separately from unread completion and clears omitted autoContinue/interrupted flags', async () => {
    let now = NOW;
    let syncStep = 0;
    const runner: RunnerDevice = {
      deviceId: 'siena',
      name: 'siena',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.20.0',
      lastSeenAt: NOW,
      transport: 'agent-net',
      path: 'p2p-direct',
      rttMs: 10,
      linked: true,
      isSelf: false,
    };
    const agg = new BrowserThreadAggregator(
      {
        listDevices: vi.fn(async () => [runner]),
        ensureLink: vi.fn(async () => undefined),
        subscribe: vi.fn(async () => undefined),
        invoke: vi.fn(async (_deviceId, channel) => {
          if (channel === 'local-db:bots:list') {
            return [
              {
                id: 'cindy-default',
                templateId: 'cindy',
                name: 'cindy',
                status: 'active',
                canonicalSessionId: 's-cindy-main',
                sessions: [{ id: 's-cindy-main', status: 'active' }],
              },
            ];
          }
          if (channel === 'local-db:sessions:list') {
            return [
              {
                id: 's-cindy-main',
                title: 'cindy',
                source: 'bot',
                companion: { id: 'cindy-default', role: 'canonical' },
                status: 'active',
                createdAt: NOW - 60_000,
                updatedAt: NOW - 10_000,
              },
              {
                id: 's-failed-routine',
                title: 'Failed routine',
                source: 'bot',
                companion: { id: 'cindy-default', role: 'routine' },
                status: 'active',
                createdAt: NOW - 50_000,
                updatedAt: NOW - 4_000,
              },
              {
                id: 's-auto',
                title: 'Auto continue task',
                source: 'desktop',
                createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' },
                ...(syncStep === 0
                  ? { autoContinuePending: true, interruptedTurnStartedAt: NOW - 2_000 }
                  : {}),
                status: 'active',
                createdAt: NOW - 40_000,
                updatedAt: NOW - 2_000,
              },
            ];
          }
          if (channel === 'maker:list-active') {
            return [
              {
                sessionId: 's-failed-routine',
                activityPhase: 'error',
                isTurnRunning: false,
                activityAttention: true,
                activityLastActivityAtMs: NOW - 1_000,
              },
            ];
          }
          return [];
        }),
      },
      () => now,
    );

    const first = await agg.syncAll({ status: 'active' });
    const firstTasks = buildDispatchedTasksByBuddy(first.buddies ?? [], first.threads, now).get(
      'buddy:cindy',
    );
    expect(firstTasks?.map((item) => [item.thread.sessionId, item.status, item.unreadDone])).toEqual(
      [
        ['s-failed-routine', 'error', false],
        ['s-auto', 'running', false],
      ],
    );

    syncStep = 1;
    now += 1_000;
    const second = await agg.syncAll({ status: 'active' });
    const secondTasks = buildDispatchedTasksByBuddy(second.buddies ?? [], second.threads, now).get(
      'buddy:cindy',
    );
    expect(secondTasks?.map((item) => [item.thread.sessionId, item.status])).toEqual([
      ['s-failed-routine', 'error'],
      ['s-auto', 'pending'],
    ]);
    const clearedAuto = second.threads.find((t) => t.sessionId === 's-auto');
    expect(clearedAuto?.autoContinuePending).toBe(false);
    expect(clearedAuto?.interruptedTurnStartedAt).toBeNull();

    agg.applyRemotePush('siena', 'local-db:sessions:activity', {
      sessionId: 's-auto',
      phase: 'error',
      attention: true,
    });
    const afterPushError = buildDispatchedTasksByBuddy(
      agg.getCachedBuddies(),
      agg.getCachedSnapshot('active'),
      now,
    ).get('buddy:cindy');
    expect(afterPushError?.find((item) => item.thread.sessionId === 's-auto')?.status).toBe(
      'error',
    );

    agg.applyRemotePush('siena', 'local-db:sessions:patched', {
      sessionId: 's-auto',
      patch: { autoContinuePending: true },
    });
    expect(
      agg.getCachedSnapshot('active').find((t) => t.sessionId === 's-auto')?.autoContinuePending,
    ).toBe(true);

    agg.applyRemotePush('siena', 'local-db:sessions:patched', {
      sessionId: 's-auto',
      patch: { autoContinuePending: false },
    });
    expect(
      agg.getCachedSnapshot('active').find((t) => t.sessionId === 's-auto')?.autoContinuePending,
    ).toBe(false);
  });

  it('clears omitted imInboxBound on sync, resets transient signals on offline hydration, and preserves deep-link classification fields', async () => {
    let imBound = true;
    const runner: RunnerDevice = {
      deviceId: 'siena',
      name: 'siena',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.20.0',
      lastSeenAt: NOW,
      transport: 'agent-net',
      path: 'p2p-direct',
      rttMs: 10,
      linked: true,
      isSelf: false,
    };
    const agg = new BrowserThreadAggregator(
      {
        listDevices: vi.fn(async () => [runner]),
        ensureLink: vi.fn(async () => undefined),
        subscribe: vi.fn(async () => undefined),
        invoke: vi.fn(async (_deviceId, channel) => {
          if (channel === 'local-db:bots:list') {
            return [
              {
                id: 'cindy-default',
                templateId: 'cindy',
                name: 'cindy',
                status: 'active',
                canonicalSessionId: 's-cindy-main',
                sessions: [{ id: 's-cindy-main', status: 'active' }],
              },
            ];
          }
          if (channel === 'local-db:sessions:list') {
            return [
              {
                id: 's-cindy-main',
                title: 'cindy',
                source: 'bot',
                companion: { id: 'cindy-default', role: 'canonical' },
                status: 'active',
                createdAt: NOW - 60_000,
                updatedAt: NOW - 10_000,
              },
              {
                id: 's-im',
                title: 'IM task',
                source: 'desktop',
                createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' },
                inboxHandledAt: new Date(NOW - 5_000).toISOString(),
                ...(imBound ? { imInboxBound: true } : {}),
                status: 'active',
                createdAt: NOW - 40_000,
                updatedAt: NOW - 5_000,
              },
            ];
          }
          return [];
        }),
      },
      () => NOW,
    );

    const boundSnap = await agg.syncAll({ status: 'active' });
    expect(buildDispatchedTasksByBuddy(boundSnap.buddies ?? [], boundSnap.threads, NOW).get('buddy:cindy')).toBeUndefined();

    imBound = false;
    const unboundSnap = await agg.syncAll({ status: 'active' });
    expect(
      buildDispatchedTasksByBuddy(unboundSnap.buddies ?? [], unboundSnap.threads, NOW)
        .get('buddy:cindy')
        ?.map((item) => item.thread.sessionId),
    ).toEqual(['s-im']);

    const offlineAgg = new BrowserThreadAggregator(
      {
        listDevices: vi.fn(async () => []),
        ensureLink: vi.fn(async () => undefined),
        subscribe: vi.fn(async () => undefined),
        invoke: vi.fn(async () => []),
      },
      () => NOW,
    );
    const clara = makeBuddy();
    offlineAgg.hydrateFromCache({
      threads: [
        makeThread({
          id: 'dev-a::s-cached',
          sessionId: 's-cached',
          executorOnline: true,
          hasError: true,
          autoContinuePending: true,
          createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        }),
      ],
      buddies: [clara],
    });
    const hydrated = offlineAgg.getCachedThread('dev-a::s-cached');
    expect(hydrated?.hasError).toBeUndefined();
    expect(hydrated?.autoContinuePending).toBeUndefined();
    const offlineTasks = buildDispatchedTasksByBuddy(
      [clara],
      [
        makeThread({
          id: 'dev-a::s-offline-auto',
          sessionId: 's-offline-auto',
          executorOnline: false,
          autoContinuePending: true,
          createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        }),
      ],
      NOW,
    ).get(clara.id);
    expect(offlineTasks?.[0]?.isRunning).toBe(false);
    expect(offlineTasks?.[0]?.status).toBe('pending');

    const snoozedDeepLink = synthesizeDeepLinkThread(
      'dev-a::s-deep-snoozed',
      {
        id: 's-deep-snoozed',
        title: 'Snoozed deep link',
        status: 'active',
        createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' },
        snoozedUntil: new Date(NOW + 60_000).toISOString(),
        snoozedAt: new Date(NOW - 5_000).toISOString(),
        autoContinuePending: false,
      },
      [runner],
    );
    expect(snoozedDeepLink).not.toBeNull();
    expect(
      buildDispatchedTasksByBuddy([clara], snoozedDeepLink ? [snoozedDeepLink] : [], NOW).get(
        clara.id,
      ),
    ).toBeUndefined();

    const runningDeepRoutine = synthesizeDeepLinkThread(
      'siena::s-deep-routine',
      {
        id: 's-deep-routine',
        title: 'Running deep routine',
        source: 'bot',
        companion: { id: 'cindy-default', role: 'routine' },
        status: 'active',
      },
      [runner],
      { inTurn: true, pendingInteractions: [] },
    );
    expect(runningDeepRoutine?.running).toBe(true);
    expect(runningDeepRoutine?.needsYou).toBe(false);
    const awaitingDeepTask = synthesizeDeepLinkThread(
      'siena::s-deep-awaiting',
      {
        id: 's-deep-awaiting',
        title: 'Awaiting deep task',
        status: 'active',
      },
      [runner],
      { inTurn: false, pendingInteractions: [{ id: 'req-1' }] },
    );
    expect(awaitingDeepTask?.needsYou).toBe(true);
    expect(awaitingDeepTask?.pendingInteractionCount).toBe(1);
  });

  it('clears redacted createdBySession on refresh, bubbles routine attention to buddy without joining sessionIds, and preserves awaiting over error', async () => {
    let includeOrigin = true;
    const runner: RunnerDevice = {
      deviceId: 'siena',
      name: 'siena',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.20.0',
      lastSeenAt: NOW,
      transport: 'agent-net',
      path: 'p2p-direct',
      rttMs: 10,
      linked: true,
      isSelf: false,
    };
    const agg = new BrowserThreadAggregator(
      {
        listDevices: vi.fn(async () => [runner]),
        ensureLink: vi.fn(async () => undefined),
        subscribe: vi.fn(async () => undefined),
        invoke: vi.fn(async (_deviceId, channel) => {
          if (channel === 'local-db:bots:list') {
            return [
              {
                id: 'cindy-default',
                templateId: 'cindy',
                name: 'cindy',
                status: 'active',
                canonicalSessionId: 's-cindy-main',
                sessions: [{ id: 's-cindy-main', status: 'active' }],
              },
            ];
          }
          if (channel === 'local-db:sessions:list') {
            return [
              {
                id: 's-cindy-main',
                title: 'cindy',
                source: 'bot',
                companion: { id: 'cindy-default', role: 'canonical' },
                status: 'active',
                createdAt: NOW - 60_000,
                updatedAt: NOW - 10_000,
              },
              {
                id: 's-redacted',
                title: 'Dispatched task',
                source: 'desktop',
                ...(includeOrigin
                  ? { createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' } }
                  : {}),
                status: 'active',
                createdAt: NOW - 50_000,
                updatedAt: NOW - 5_000,
              },
              {
                id: 's-routine-approval',
                title: 'Routine awaiting approval',
                source: 'bot',
                companion: { id: 'cindy-default', role: 'routine' },
                status: 'active',
                createdAt: NOW - 40_000,
                updatedAt: NOW - 2_000,
              },
            ];
          }
          if (channel === 'maker:list-active') {
            return [
              {
                sessionId: 's-routine-approval',
                activityPhase: 'error',
                isTurnRunning: false,
                activityAttention: true,
                pendingInteractionCount: 1,
              },
            ];
          }
          return [];
        }),
      },
      () => NOW,
    );

    const first = await agg.syncAll({ status: 'active' });
    const cindyFirst = first.buddies?.find((b) => b.id === 'buddy:cindy');
    expect(cindyFirst?.needsYou).toBe(true);
    expect(cindyFirst?.sessionIds).toEqual(['s-cindy-main']);
    const firstItems = buildDispatchedTasksByBuddy(first.buddies ?? [], first.threads, NOW).get(
      'buddy:cindy',
    );
    expect(firstItems?.map((item) => [item.thread.sessionId, item.status])).toEqual([
      ['s-routine-approval', 'awaiting'],
      ['s-redacted', 'pending'],
    ]);

    includeOrigin = false;
    const second = await agg.syncAll({ status: 'active' });
    const secondItems = buildDispatchedTasksByBuddy(second.buddies ?? [], second.threads, NOW).get(
      'buddy:cindy',
    );
    expect(secondItems?.map((item) => item.thread.sessionId)).toEqual(['s-routine-approval']);
  });
});

describe('createBuddyOwnerResolver', () => {
  it('resolves creator Buddy for active and archived tasks across origin, folder, and bot-owned roles', () => {
    const cindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'cindy-default',
      name: 'Cindy',
      canonicalSessionId: 's-cindy-main',
      canonicalThreadId: 'dev-a::s-cindy-main',
      sessionIds: ['s-cindy-main'],
      memberKeys: [
        { executorId: 'dev-a', botId: 'cindy-default' },
        { executorId: 'dev-b', botId: 'cindy-default' },
      ],
    });
    const clara = makeBuddy({
      id: 'dev-a::bot-clara',
      botId: 'bot-clara',
      name: 'Clara',
    });
    const resolver = createBuddyOwnerResolver([cindy, clara]);

    const activeByOrigin = makeThread({
      id: 'dev-a::t-origin',
      sessionId: 't-origin',
      createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' },
    });
    const crossDeviceArchived = makeThread({
      id: 'dev-b::t-archived',
      sessionId: 't-archived',
      executorId: 'dev-b',
      status: 'archived',
      createdBySession: { sessionId: 'dev-a::s-clara-main', deviceId: 'dev-a', botId: 'bot-clara' },
    });
    const byFolder = makeThread({
      id: 'dev-a::t-folder',
      sessionId: 't-folder',
      projectDir: '/Users/me/Cindy/owners/u1/bots/bot-clara/workspace',
      workingDir: '/Users/me/Cindy/owners/u1/bots/bot-clara/workspace',
    });
    const archivedRoutine = makeThread({
      id: 'dev-a::t-routine',
      sessionId: 't-routine',
      status: 'archived',
      source: 'bot',
      companionId: 'cindy-default',
      companionRole: 'routine',
      isBuddyThread: true,
    });
    const collabLead = makeThread({
      id: 'dev-a::t-collab',
      sessionId: 't-collab',
      companionId: 'bot-clara',
      companionRole: 'collab',
      orcaRole: 'lead',
    });
    const createdByCindyInClaraWorkspace = makeThread({
      id: 'dev-a::t-cross-workspace',
      sessionId: 't-cross-workspace',
      projectDir: '/Users/me/Cindy/owners/u1/bots/bot-clara/workspace',
      workingDir: '/Users/me/Cindy/owners/u1/bots/bot-clara/workspace',
      createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' },
    });

    expect(resolver.resolveBuddy(activeByOrigin)).toBe(cindy);
    expect(resolver.resolveBuddy(crossDeviceArchived)).toBe(clara);
    expect(resolver.resolveBuddy(byFolder)).toBe(clara);
    expect(resolver.resolveBuddy(archivedRoutine)).toBe(cindy);
    expect(resolver.resolveBuddy(collabLead)).toBe(clara);
    expect(resolver.resolveBuddy(createdByCindyInClaraWorkspace)).toBe(clara);
    expect(resolver.resolveCreatorBuddy(createdByCindyInClaraWorkspace)).toBe(cindy);
    expect(resolver.resolveCreatorBuddy(byFolder)).toBe(clara);
  });

  it('returns null for non-Buddy tasks, Orca workers, personal Buddy threads, and unknown bots', () => {
    const cindy = makeBuddy({
      id: 'buddy:cindy',
      botId: 'cindy-default',
      name: 'Cindy',
      canonicalSessionId: 's-cindy-main',
      canonicalThreadId: 'dev-a::s-cindy-main',
      sessionIds: ['s-cindy-main'],
    });
    const resolver = createBuddyOwnerResolver([cindy]);

    const plain = makeThread({ id: 'dev-a::t-plain', sessionId: 't-plain' });
    const worker = makeThread({
      id: 'dev-a::t-worker',
      sessionId: 't-worker',
      orcaRole: 'worker',
      createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' },
    });
    const remoteWorker = makeThread({
      id: 'dev-b::t-remote-worker',
      sessionId: 't-remote-worker',
      executorId: 'dev-b',
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadSessionId: 's-lead',
        releasedAt: null,
      },
      createdBySession: { sessionId: 'dev-a::s-cindy-main', deviceId: 'dev-a', botId: 'cindy-default' },
    });
    const releasedRemoteWorker = makeThread({
      id: 'dev-b::t-released-worker',
      sessionId: 't-released-worker',
      executorId: 'dev-b',
      orcaRemoteLead: {
        leadDeviceId: 'dev-a',
        leadSessionId: 's-lead',
        releasedAt: NOW - 1_000,
      },
      createdBySession: { sessionId: 'dev-a::s-cindy-main', deviceId: 'dev-a', botId: 'cindy-default' },
    });
    const unresolvedCreatorInKnownWorkspace = makeThread({
      id: 'dev-a::t-unresolved-creator',
      sessionId: 't-unresolved-creator',
      projectDir: '/Users/me/Cindy/owners/u1/bots/cindy-default/workspace',
      workingDir: '/Users/me/Cindy/owners/u1/bots/cindy-default/workspace',
      createdBySession: { sessionId: 's-deleted', botId: 'bot-deleted' },
    });
    const unresolvedCompanionInKnownWorkspace = makeThread({
      id: 'dev-a::t-unresolved-companion',
      sessionId: 't-unresolved-companion',
      source: 'bot',
      companionId: 'bot-deleted',
      companionRole: 'routine',
      isBuddyThread: true,
      projectDir: '/Users/me/Cindy/owners/u1/bots/cindy-default/workspace',
      workingDir: '/Users/me/Cindy/owners/u1/bots/cindy-default/workspace',
      createdBySession: { sessionId: 's-cindy-main', botId: 'cindy-default' },
    });
    const groupOriginatedInKnownWorkspace = makeThread({
      id: 'dev-a::t-group-origin',
      sessionId: 't-group-origin',
      projectDir: '/Users/me/Cindy/owners/u1/bots/cindy-default/workspace',
      workingDir: '/Users/me/Cindy/owners/u1/bots/cindy-default/workspace',
      createdBySession: { sessionId: 's-group-1', groupId: 'group-1' },
    });
    const personal = makeThread({
      id: 'dev-a::s-cindy-main',
      sessionId: 's-cindy-main',
      source: 'bot',
      companionId: 'cindy-default',
      companionRole: 'canonical',
      isBuddyThread: true,
    });
    const unknownBot = makeThread({
      id: 'dev-a::t-unknown',
      sessionId: 't-unknown',
      createdBySession: { sessionId: 's-other', botId: 'bot-deleted' },
    });

    expect(resolver.resolveBuddy(plain)).toBeNull();
    expect(resolver.resolveBuddy(worker)).toBeNull();
    expect(resolver.resolveBuddy(remoteWorker)).toBe(cindy);
    expect(resolver.resolveCreatorBuddy(remoteWorker)).toBeNull();
    expect(resolver.resolveCreatorBuddy(releasedRemoteWorker)).toBe(cindy);
    expect(resolver.resolveCreatorBuddy(unresolvedCreatorInKnownWorkspace)).toBeNull();
    expect(resolver.resolveCreatorBuddy(groupOriginatedInKnownWorkspace)).toBeNull();
    expect(resolver.resolveBuddy(unresolvedCompanionInKnownWorkspace)).toBeNull();
    expect(resolver.resolveCreatorBuddy(unresolvedCompanionInKnownWorkspace)).toBeNull();
    expect(resolver.resolveBuddy(personal)).toBeNull();
    expect(resolver.resolveBuddy(unknownBot)).toBeNull();
    expect(createBuddyOwnerResolver([]).resolveBuddy(plain)).toBeNull();
  });

  it('keeps a task in place and running while an automatic run works in the background', () => {
    const created = { createdBySession: { sessionId: 's-clara-main', botId: 'bot-clara' } };
    const HOUR = 3_600_000;
    const older = makeThread({ ...created, updatedAt: NOW - 3 * HOUR });
    const newer = makeThread({ ...created, id: 'dev-a::s-task-2', sessionId: 's-task-2', updatedAt: NOW - HOUR });
    const running = { ...older, running: true, runningActivityAt: NOW };
    const rows = (thread: UnifiedThread) =>
      buildDispatchedTasksByBuddy([makeBuddy()], [thread, newer], NOW)
        .get('dev-a::bot-clara')
        ?.map((item) => [item.thread.sessionId, item.isRunning]);
    expect(rows(older)).toEqual([['s-task-2', false], ['s-task-1', false]]);
    expect(rows({ ...running, autoRunStartedAtMs: NOW - 60_000 })).toEqual([
      ['s-task-2', false],
      ['s-task-1', true],
    ]);
    expect(rows(running)).toEqual([['s-task-1', true], ['s-task-2', false]]);
    expect(rows({ ...running, executorOnline: false, autoRunStartedAtMs: NOW - 60_000 })).toEqual([
      ['s-task-2', false],
      ['s-task-1', false],
    ]);
  });

  it('dates a deep-linked silent task by its creation instead of later record updates', () => {
    const iso = (at: number) => new Date(at).toISOString();
    const row = { id: 's-1', title: 'Silent', status: 'active', createdAt: iso(NOW - 7_200_000), updatedAt: iso(NOW) };
    expect(synthesizeDeepLinkThread('dev-a::s-1', { ...row, lastActivityAt: null }, [])?.updatedAt).toBe(
      NOW - 7_200_000,
    );
    expect(synthesizeDeepLinkThread('dev-a::s-1', row, [])?.updatedAt).toBe(NOW);
  });
});
