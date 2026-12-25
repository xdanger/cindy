import { describe, expect, it, vi } from 'vitest';
import { SESSION_ERROR_ATTENTION_TTL_MS } from '@cindy/maker-shared/session-activity';
import { DEFAULT_THREAD_FILTERS, filterThreads, getThreadRecencyTimestamp } from '../threadFilters';
import type { RunnerDevice } from '../types';
import { attachDeviceListSnapshotMeta } from './browserController';
import { resolveRemotePush } from './remoteEvents';
import { bindControllerEvents } from './runtime/wiring';
import type { BrowserControllerEvent } from './runtimeContract';
import { applyLocalThreadPatch, markExecutorOnline, removeRunner } from './threadAggregator/hydration';
import { applyRemotePush } from './threadAggregator/remotePush';
import { cancelInFlightSyncs, clearThreadAggregatorContext, createThreadAggregatorContext } from './threadAggregator/state';
import { syncAllDetailed } from './threadAggregator/syncAll';
import { BrowserThreadAggregator, type ThreadControllerPort } from './threads';

function makeRunner(id: string, name: string, online = true): RunnerDevice {
  return {
    deviceId: id,
    name,
    online,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.9.0',
    lastSeenAt: 1000,
    transport: 'agent-net',
    path: 'relay',
    rttMs: 25,
    linked: false,
    isSelf: false,
  };
}

describe('BrowserThreadAggregator per-runner failure backoff', () => {
  it('cools down a failing runner without blocking healthy runners and recovers on expiry, force, or offline', async () => {
    let now = 10_000;
    let runners = [makeRunner('dev-ok', 'Mac Studio', true), makeRunner('dev-bad', 'Cloud Cindy', true)];
    let badShouldFail = true;
    const invokeCounts: Record<string, number> = { 'dev-ok': 0, 'dev-bad': 0 };

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          invokeCounts[deviceId] = (invokeCounts[deviceId] ?? 0) + 1;
          if (deviceId === 'dev-bad' && badShouldFail) {
            throw new Error('no invoke-result within 12000ms after first socket write');
          }
          return [{ id: `sess-${deviceId}`, title: `Hello from ${deviceId}`, updatedAt: now, createdAt: now }];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);

    // 1. First sync: dev-ok succeeds, dev-bad times out and enters 15s backoff.
    const r1 = await agg.syncAll({ status: 'active' });
    expect(r1.errors).toHaveLength(1);
    expect(r1.errors[0]!.executorId).toBe('dev-bad');
    expect(r1.unhealthyRunners).toHaveLength(1);
    expect(r1.unhealthyRunners![0]!.retryAt).toBe(25_000);
    expect(r1.threads.map((t) => t.executorId)).toEqual(['dev-ok']);
    expect(invokeCounts).toEqual({ 'dev-ok': 1, 'dev-bad': 1 });

    // 2. 5s later: background sync skips dev-bad (no new invoke/error), dev-ok still syncs cleanly.
    now = 15_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(r2.errors).toHaveLength(0);
    expect(r2.unhealthyRunners).toHaveLength(1);
    expect(r2.unhealthyRunners![0]!.executorId).toBe('dev-bad');
    expect(invokeCounts).toEqual({ 'dev-ok': 2, 'dev-bad': 1 });

    // 3. After 15s cooldown expires and dev-bad still fails: retries once and backs off 30s.
    now = 26_000;
    const r3 = await agg.syncAll({ status: 'active' });
    expect(r3.errors).toHaveLength(1);
    expect(r3.unhealthyRunners![0]!.retryAt).toBe(56_000);
    expect(invokeCounts).toEqual({ 'dev-ok': 3, 'dev-bad': 2 });

    // 4. Manual force sync bypasses backoff; once dev-bad succeeds, unhealthyRunners clears immediately.
    now = 30_000;
    badShouldFail = false;
    const r4 = await agg.syncAll({ status: 'active', force: true });
    expect(r4.errors).toHaveLength(0);
    expect(r4.unhealthyRunners).toEqual([]);
    expect(invokeCounts).toEqual({ 'dev-ok': 4, 'dev-bad': 3 });
    expect(r4.threads.map((t) => t.executorId).sort()).toEqual(['dev-bad', 'dev-ok']);

    // 5. If dev-bad fails again then goes offline, unhealthyRunners clears immediately.
    badShouldFail = true;
    now = 40_000;
    const r5 = await agg.syncAll({ status: 'active' });
    expect(r5.unhealthyRunners).toHaveLength(1);

    runners = [makeRunner('dev-ok', 'Mac Studio', true), makeRunner('dev-bad', 'Cloud Cindy', false)];
    now = 41_000;
    const r6 = await agg.syncAll({ status: 'active' });
    expect(r6.errors).toEqual([]);
    expect(r6.unhealthyRunners).toEqual([]);
  });

  it('hydrates Buddy sessions returned by local-db:bots:list via local-db:sessions:get-many', async () => {
    const now = 20_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const getManyCalls: string[][] = [];

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:list') {
          // Regular task list omits Buddy canonical/history/DM sessions
          return [{ id: 'sess-task', title: 'Normal Task', updatedAt: now, createdAt: now }];
        }
        if (channel === 'local-db:bots:list') {
          return [
            {
              id: 'cindy-default',
              name: 'Cindy',
              status: 'active',
              canonicalSessionId: 'sess-buddy-main',
              sessions: [
                { id: 'sess-buddy-main', role: 'canonical', status: 'active' },
                { id: 'sess-buddy-hist', role: 'history', status: 'archived' },
                { id: 'sess-buddy-dm', role: 'thread', status: 'active' },
              ],
            },
          ];
        }
        if (channel === 'local-db:sessions:get-many') {
          const ids = (args?.[0] ?? []) as string[];
          getManyCalls.push(ids);
          return [
            { id: 'sess-buddy-main', title: 'Cindy Main', status: 'active', updatedAt: now + 300, createdAt: now },
            { id: 'sess-buddy-hist', title: 'Cindy Earlier', status: 'archived', updatedAt: now + 100, createdAt: now },
            { id: 'sess-buddy-dm', title: 'Private Topic', status: 'active', updatedAt: now + 200, createdAt: now },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const res = await agg.syncAll({ status: 'active' });

    expect(getManyCalls).toEqual([['sess-buddy-main', 'sess-buddy-hist', 'sess-buddy-dm']]);
    expect(res.threads.map((t) => t.sessionId)).toContain('sess-buddy-main');
    expect(res.threads.map((t) => t.sessionId)).toContain('sess-buddy-hist');
    expect(res.threads.map((t) => t.sessionId)).toContain('sess-buddy-dm');
    const buddyThreads = res.threads.filter((t) => t.isBuddyThread);
    expect(buddyThreads.map((t) => t.sessionId).sort()).toEqual([
      'sess-buddy-dm',
      'sess-buddy-hist',
      'sess-buddy-main',
    ]);
    expect(res.buddies).toHaveLength(1);
    expect(res.buddies[0]!.sessionIds).toEqual(['sess-buddy-main', 'sess-buddy-hist', 'sess-buddy-dm']);
    expect(res.buddies[0]!.lastActivityAt).toBe(now + 300);
  });

  it('preserves backoff on busy-only presence, keeps cached aliases on transient failure, and prunes buddies on authoritative empty list', async () => {
    let now = 30_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let sessionsShouldFail = false;
    let aliasesShouldFail = false;
    let botsResponse: 'populated' | 'error' | 'empty' = 'populated';
    let aliasName = 'Cindy Custom Name';
    let buddyTitle = 'Clara Main';
    let aliasCalls = 0;
    let legacyAliasCalls = 0;
    let sessionCalls = 0;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          sessionCalls += 1;
          if (sessionsShouldFail) throw new Error('timeout');
          return [
            {
              id: 'sess-1',
              title: 'Task',
              workingDir: '/Users/dev/cindy',
              updatedAt: now,
              createdAt: now,
            },
          ];
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          aliasCalls += 1;
          if (aliasesShouldFail) throw new Error('network timeout');
          return {
            platform: 'darwin',
            aliases: [{ projectKey: 'local:/Users/dev/cindy', alias: aliasName }],
          };
        }
        if (channel === 'local-db:project-aliases:list') {
          legacyAliasCalls += 1;
          return {};
        }
        if (channel === 'local-db:bots:list') {
          if (botsResponse === 'error') throw new Error('transient error');
          if (botsResponse === 'empty') return [];
          return [
            {
              id: 'bot-a',
              name: 'Clara',
              avatar: 'sparkles',
              status: 'active',
              canonicalSessionId: 'sess-clara',
              sessions: [{ id: 'sess-clara', role: 'canonical', status: 'active' }],
            },
          ];
        }
        if (channel === 'local-db:sessions:get-many') {
          return [
            {
              id: 'sess-clara',
              title: buddyTitle,
              status: 'active',
              companion: { id: 'bot-a' },
              updatedAt: now,
              createdAt: now,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const r1 = await agg.syncAll({ status: 'active' });
    expect(r1.threads.find((t) => t.sessionId === 'sess-1')!.projectName).toBe('Cindy Custom Name');
    expect(r1.buddies).toHaveLength(1);
    expect(r1.buddies[0]).toMatchObject({
      name: 'Clara',
      avatar: 'sparkles',
      canonicalThreadId: 'dev-1::sess-clara',
    });
    expect(aliasCalls).toBe(1);
    expect(legacyAliasCalls).toBe(0);

    // Within metadata TTL (120s), normal background sync reuses cached aliases/bots while
    // still refreshing Buddy session rows in parallel via local-db:sessions:get-many.
    buddyTitle = 'Clara Renamed';
    now = 45_000;
    const rCached = await agg.syncAll({ status: 'active' });
    expect(rCached.threads.find((t) => t.sessionId === 'sess-1')!.projectName).toBe('Cindy Custom Name');
    expect(rCached.threads.find((t) => t.sessionId === 'sess-clara')!.title).toBe('Clara Renamed');
    expect(rCached.buddies[0]).toMatchObject({
      name: 'Clara',
      avatar: 'sparkles',
      canonicalThreadId: 'dev-1::sess-clara',
    });
    expect(aliasCalls).toBe(1);

    // Metadata change push immediately invalidates the TTL cache so aliases re-fetch right away.
    aliasName = 'Cindy Renamed';
    agg.applyRemotePush('dev-1', 'local-db:project-aliases:changed', {});
    now = 46_000;
    const rInvalidated = await agg.syncAll({ status: 'active' });
    expect(rInvalidated.threads.find((t) => t.sessionId === 'sess-1')!.projectName).toBe('Cindy Renamed');
    expect(aliasCalls).toBe(2);

    // Teammate resource change push (`maker:remote-resources:changed` with collectionId: 'teammates')
    // also immediately invalidates the TTL cache and re-fetches bots/metadata.
    agg.applyRemotePush('dev-1', 'maker:remote-resources:changed', { collectionId: 'teammates' });
    now = 47_000;
    await agg.syncAll({ status: 'active' });
    expect(aliasCalls).toBe(3);

    // After metadata TTL expires, transient alias & bot failure preserves last valid alias & full Buddy profile
    aliasesShouldFail = true;
    botsResponse = 'error';
    now = 180_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(r2.threads.find((t) => t.sessionId === 'sess-1')!.projectName).toBe('Cindy Renamed');
    expect(r2.buddies).toHaveLength(1);
    expect(r2.buddies[0]).toMatchObject({
      name: 'Clara',
      avatar: 'sparkles',
      canonicalThreadId: 'dev-1::sess-clara',
    });
    expect(aliasCalls).toBe(4);
    expect(legacyAliasCalls).toBe(0);

    // Next sync within metadata cooldown skips failing metadata RPCs and still keeps full Buddy profile
    now = 181_000;
    const r3 = await agg.syncAll({ status: 'active' });
    expect(aliasCalls).toBe(4);
    expect(r3.buddies[0]).toMatchObject({
      name: 'Clara',
      avatar: 'sparkles',
      canonicalThreadId: 'dev-1::sess-clara',
    });

    // After metadata cooldown expires and bots returns authoritative [], stale buddy is pruned
    aliasesShouldFail = false;
    botsResponse = 'empty';
    now = 200_000;
    const r4 = await agg.syncAll({ status: 'active' });
    expect(r4.buddies).toEqual([]);

    sessionsShouldFail = true;
    now = 210_000;
    await agg.syncAll({ status: 'active' });
    const callsAfterFail = sessionCalls;

    agg.markExecutorOnline('dev-1', true, { becameConnectable: false });
    now = 212_000;
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(callsAfterFail);

    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    now = 213_000;
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(callsAfterFail);

    sessionsShouldFail = false;
    now = 240_000;
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(callsAfterFail + 1);
  });

  it('does not lock a runner into 15s backoff on local not-connected-to-relay errors and runs subscribe concurrently with sessions:list', async () => {
    let now = 50_000;
    const runners = [makeRunner('dev-1', 'Siena', true)];
    let relayReady = false;
    let resolveSubscribe: (() => void) | null = null;
    let sessionsCalledWhileSubscribePending = false;
    let subscribePending = false;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => {
        if (!relayReady) throw new Error('not connected to relay');
      }),
      subscribe: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            subscribePending = true;
            resolveSubscribe = () => {
              subscribePending = false;
              resolve();
            };
          }),
      ),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          if (subscribePending) sessionsCalledWhileSubscribePending = true;
          resolveSubscribe?.();
          return [{ id: 'sess-1', title: 'Hello', updatedAt: now, createdAt: now }];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    // 1. Local relay not ready yet -> error reported, but NO 15s unhealthy backoff entry
    const r1 = await agg.syncAll({ status: 'active' });
    expect(r1.errors).toHaveLength(1);
    expect(r1.unhealthyRunners).toEqual([]);

    // 2. 1s later relay comes online -> sync succeeds immediately without waiting 15s,
    //    and `sessions:list` starts concurrently while `subscribe` is still in flight
    relayReady = true;
    now = 51_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(r2.errors).toEqual([]);
    expect(r2.threads).toHaveLength(1);
    expect(sessionsCalledWhileSubscribePending).toBe(true);
  });

  it('preserves metadata invalidation pushed while a metadata fetch is still in flight', async () => {
    let now = 10_000;
    const runners = [makeRunner('dev-1', 'Siena', true)];
    let aliasCalls = 0;
    let aliasName = 'Old Alias';
    let triggerMidFlightInvalidation = true;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'sidebar-settings:get-project-aliases') {
          aliasCalls += 1;
          const snapshot = aliasName;
          return {
            platform: 'darwin',
            aliases: [{ projectKey: 'local:/Users/dev/cindy', alias: snapshot }],
          };
        }
        if (channel === 'local-db:sessions:list') {
          // Wait one microtask so `get-project-aliases` has already captured the old snapshot
          // before the mid-flight invalidation arrives while `Promise.all` is still pending.
          await Promise.resolve();
          if (triggerMidFlightInvalidation) {
            triggerMidFlightInvalidation = false;
            aliasName = 'New Alias';
            agg.applyRemotePush('dev-1', 'local-db:project-aliases:changed', {});
          }
          return [
            {
              id: 'sess-1',
              title: 'Task',
              workingDir: '/Users/dev/cindy',
              updatedAt: now,
              createdAt: now,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const r1 = await agg.syncAll({ status: 'active' });
    expect(r1.threads[0]!.projectName).toBe('Old Alias');
    expect(aliasCalls).toBe(1);

    // Follow-up sync 1s later must NOT hit TTL cache because invalidation arrived mid-flight
    now = 11_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(r2.threads[0]!.projectName).toBe('New Alias');
    expect(aliasCalls).toBe(2);
  });

  it('removeRunner drops only the deleted device’s threads and buddies', () => {
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => []),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async () => []),
    };
    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    const thread = (executorId: string, sessionId: string) => ({
      id: `${executorId}::${sessionId}`,
      sessionId,
      executorId,
      executorName: executorId,
      executorOnline: false,
      title: sessionId,
      preview: '',
      workingDir: null,
      projectDir: null,
      projectName: null,
      agentKind: 'claude-code',
      model: null,
      status: 'active' as const,
      pinned: false,
      running: false,
      needsYou: false,
      waitingOn: 'none' as const,
      pendingInteractionCount: 0,
      createdAt: 1_000,
      updatedAt: 2_000,
    });
    const buddy = (executorId: string) => ({
      id: `${executorId}::cindy-default`,
      botId: 'cindy-default',
      templateId: 'cindy',
      executorId,
      executorName: executorId,
      executorOnline: false,
      name: `Cindy on ${executorId}`,
      description: null,
      avatar: null,
      avatarColor: null,
      status: 'active',
      canonicalSessionId: 'sess-cindy',
      canonicalThreadId: `${executorId}::sess-cindy`,
      sessionIds: ['sess-cindy'],
      lastActivityAt: 2_000,
      running: false,
      needsYou: false,
    });
    agg.hydrateFromCache({
      threads: [thread('old-mac', 's1'), thread('old-mac', 's2'), thread('siena', 's3')],
      runnerMeta: [
        { deviceId: 'old-mac', buddies: [buddy('old-mac')] },
        { deviceId: 'siena', buddies: [buddy('siena')] },
      ],
    } as never);
    expect(agg.getCachedSnapshot('active')).toHaveLength(3);
    expect(agg.getCachedBuddies('old-mac')).toHaveLength(1);

    agg.removeRunner('old-mac');

    expect(agg.getCachedSnapshot('active').map((t) => t.id)).toEqual(['siena::s3']);
    expect(agg.getCachedBuddies('old-mac')).toHaveLength(0);
    expect(agg.getCachedBuddies('siena')).toHaveLength(1);
  });

  // Basis: Phase 1 IndexedDB SWR cache hydration for BrowserThreadAggregator — instant display,
  // revalidation past 2-min TTL / push epochs, and non-clobbering of fresher live syncs or pushes.
  // Coverage gap: prior tests only exercised live syncAll(), not hydrateFromCache() / exportRunnerMeta().
  // Minimal failing input: hydrating cached aliases & threads, then running first live syncAll() (must still
  // revalidate metadata rather than treating IDB cache as TTL-fresh), or receiving late hydration after live sync.
  // Tier: unit
  it('hydrates cached threads, buddies, and aliases for instant display while revalidating metadata on first live sync and never clobbering live state', async () => {
    let now = 10_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let aliasCalls = 0;
    let aliasesShouldFail = true;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 'sess-1',
              title: 'Live Task Title',
              workingDir: '/Users/dev/cindy',
              updatedAt: now + 500,
              createdAt: now,
            },
          ];
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          aliasCalls += 1;
          if (aliasesShouldFail) throw new Error('transient timeout');
          return {
            platform: 'darwin',
            aliases: [{ projectKey: 'local:/Users/dev/cindy', alias: 'Fresh Alias' }],
          };
        }
        if (channel === 'local-db:bots:list') {
          if (aliasesShouldFail) throw new Error('transient timeout');
          return [
            {
              id: 'cindy-default',
              name: 'Cindy Live',
              templateId: 'cindy',
              status: 'active',
              canonicalSessionId: 'sess-cindy',
              sessions: [{ id: 'sess-cindy', role: 'canonical', status: 'active' }],
            },
          ];
        }
        if (channel === 'local-db:sessions:get-many') {
          return [
            {
              id: 'sess-cindy',
              title: 'Cindy Main',
              status: 'active',
              companion: { id: 'cindy-default' },
              updatedAt: now + 200,
              createdAt: now,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const didHydrate = agg.hydrateFromCache({
      threads: [
        {
          id: 'dev-1::sess-1',
          sessionId: 'sess-1',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: true,
          title: 'Cached Task Title',
          preview: 'Cached preview',
          workingDir: '/Users/dev/cindy',
          projectDir: '/Users/dev/cindy',
          projectName: 'Cached Alias',
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 1_000,
          updatedAt: 2_000,
        },
      ],
      runnerMeta: [
        {
          deviceId: 'dev-1',
          projectAliases: {
            platform: 'darwin',
            aliases: [['local:/Users/dev/cindy', 'Cached Alias']],
          },
          recentWorkdirs: ['/Users/dev/cindy'],
          buddies: [
            {
              id: 'dev-1::cindy-default',
              botId: 'cindy-default',
              templateId: 'cindy',
              executorId: 'dev-1',
              executorName: 'Mac Studio',
              executorOnline: true,
              name: 'Cindy Cached',
              description: null,
              avatar: null,
              avatarColor: null,
              status: 'active',
              canonicalSessionId: 'sess-cindy',
              canonicalThreadId: 'dev-1::sess-cindy',
              sessionIds: ['sess-cindy'],
              lastActivityAt: 2_000,
              running: false,
              needsYou: false,
            },
          ],
        },
      ],
    });

    expect(didHydrate).toBe(true);
    expect(agg.getCachedSnapshot('active')[0]?.title).toBe('Cached Task Title');
    expect(agg.getCachedBuddies()[0]?.name).toBe('Cindy Cached');

    // First live sync MUST attempt metadata revalidation (hydrated cache is NOT treated as TTL-fresh),
    // and on transient failure it preserves the hydrated alias & Buddy as fallback without flickering.
    const r1 = await agg.syncAll({ status: 'active' });
    expect(aliasCalls).toBe(1);
    expect(r1.threads.find((t) => t.sessionId === 'sess-1')?.title).toBe('Live Task Title');
    expect(r1.threads.find((t) => t.sessionId === 'sess-1')?.projectName).toBe('Cached Alias');
    expect(r1.buddies[0]?.name).toBe('Cindy Cached');

    // Once metadata succeeds (after cooldown), fresh aliases & buddies replace hydrated values
    aliasesShouldFail = false;
    now = 30_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(aliasCalls).toBe(2);
    expect(r2.threads.find((t) => t.sessionId === 'sess-1')?.projectName).toBe('Fresh Alias');
    expect(r2.buddies[0]?.name).toBe('Cindy Live');

    // exportRunnerMeta produces serializable aliases, recentWorkdirs, and per-runner unmerged buddies
    const exported = agg.exportRunnerMeta('dev-1');
    expect(exported.projectAliases?.aliases).toEqual([['local:/Users/dev/cindy', 'Fresh Alias']]);
    expect(exported.buddies.map((b) => b.id)).toEqual(['dev-1::cindy-default']);

    // Late/stale hydration after live sync MUST NOT overwrite fresher live data
    const lateHydrate = agg.hydrateFromCache({
      threads: [
        {
          id: 'dev-1::sess-1',
          sessionId: 'sess-1',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: true,
          title: 'Stale Overwrite Attempt',
          preview: null,
          workingDir: '/Users/dev/cindy',
          projectDir: '/Users/dev/cindy',
          projectName: 'Stale Alias',
          agentKind: null,
          model: null,
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      ],
      runnerMeta: [
        {
          deviceId: 'dev-1',
          projectAliases: {
            platform: 'darwin',
            aliases: [['local:/Users/dev/cindy', 'Stale Alias']],
          },
        },
      ],
    });
    expect(lateHydrate).toBe(false);
    expect(agg.getCachedThread('dev-1::sess-1')?.title).toBe('Live Task Title');
  });

  // Basis: Codex review fixes #2 (in-flight sync isolation across account clear), #8 (per-status live sync tracking),
  // and #9 (authoritative empty Buddy roster honored during hydration).
  // Coverage gap: prior tests did not clear() mid-sync, hydrate archived rows after an active sync, or pass
  // an authoritative empty runnerMeta.buddies alongside stale snapshot buddies.
  // Minimal failing input: clearing aggregator while syncAll() is awaiting metadata, hydrating archived threads
  // after active sync, or hydrating runnerMeta with buddies: [] while snapshot.buddies contains a deleted buddy.
  // Tier: unit
  it('drops in-flight syncAll mutations after clear(), tracks live sync per status, and honors authoritative empty Buddy rosters', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let resolveAliases!: (val: unknown) => void;
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 'sess-account-a', title: 'Account A Secret', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          return new Promise((resolve) => {
            resolveAliases = resolve;
          });
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    const inFlightSync = agg.syncAll({ status: 'active' });
    // Wait a tick for listDevices & invoke to start, then clear (simulating logout/account switch)
    await Promise.resolve();
    await Promise.resolve();
    agg.clear();

    resolveAliases({ platform: 'darwin', aliases: [] });
    const discarded = await inFlightSync;
    expect(discarded.threads).toEqual([]);
    expect(agg.getCachedSnapshot('active')).toEqual([]);

    // Per-status live tracking (#8): after live active sync completes, slow IDB hydration
    // skips active rows for dev-1 but STILL hydrates archived rows for dev-1.
    const fastController: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 'live-active', title: 'Live Active', updatedAt: 9000, createdAt: 8000 }];
        }
        return [];
      }),
    };
    const agg2 = new BrowserThreadAggregator(fastController, () => 20_000);
    await agg2.syncAll({ status: 'active' });

    agg2.hydrateFromCache({
      threads: [
        {
          id: 'dev-1::stale-active',
          sessionId: 'stale-active',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: true,
          title: 'Stale Active',
          preview: null,
          workingDir: null,
          projectDir: null,
          projectName: null,
          agentKind: null,
          model: null,
          status: 'active',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
        {
          id: 'dev-1::cached-archived',
          sessionId: 'cached-archived',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: true,
          title: 'Cached Archived',
          preview: null,
          workingDir: null,
          projectDir: null,
          projectName: null,
          agentKind: null,
          model: null,
          status: 'archived',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'none',
          pendingInteractionCount: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });
    expect(agg2.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['live-active']);
    expect(agg2.getCachedSnapshot('archived').map((t) => t.sessionId)).toEqual(['cached-archived']);

    // Authoritative empty Buddy roster (#9): runnerMeta.buddies=[] prevents stale snapshot buddies from resurrecting
    const agg3 = new BrowserThreadAggregator(fastController, () => 20_000);
    agg3.hydrateFromCache({
      runnerMeta: [{ deviceId: 'dev-1', buddies: [] }],
      buddies: [
        {
          id: 'dev-1::deleted-bot',
          botId: 'deleted-bot',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: false,
          name: 'Deleted Buddy',
          description: null,
          avatar: null,
          avatarColor: null,
          status: 'active',
          canonicalSessionId: null,
          canonicalThreadId: null,
          sessionIds: [],
          lastActivityAt: 1000,
          running: false,
          needsYou: false,
        },
      ],
    });
    expect(agg3.getCachedBuddies()).toEqual([]);
  });

  // Basis: Codex pass-3 fixes #5 (per-field metadata live-sync tracking when bots/aliases fail),
  // #6 (authoritative sync reporting when all runners fail), and #8 (clearing stale approval badges on hydration).
  // Coverage gap: prior tests did not check failed-bots exportRunnerMeta omission, failed syncAllDetailed flag,
  // or hydrated needsYou/pendingInteractionCount/waitingOn clearing.
  // Minimal failing input: sessions:list succeeding while bots:list throws before hydration, all runners failing
  // syncAllDetailed, or hydrating threads with needsYou=true/waitingOn='user' and waitingOn='schedule'.
  // Tier: unit
  it('preserves cached metadata when bots/aliases fail, flags non-authoritative failed syncs, and clears stale approval badges on hydration', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let sessionsFail = false;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          if (sessionsFail) throw new Error('runner timeout');
          return [{ id: 's1', title: 'Live Task', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'local-db:bots:list' || channel === 'sidebar-settings:get-project-aliases') {
          throw new Error('transient metadata timeout');
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    // Sync succeeds for sessions:list, but bots:list and aliases fail (#5)
    const detailedOk = await agg.syncAllDetailed({ status: 'active' });
    expect(detailedOk.hasAuthoritativeUpdate).toBe(true);
    expect(detailedOk.authoritativeRunnerIds).toEqual(['dev-1']);
    // exportRunnerMeta MUST omit failed buddies & aliases instead of exporting authoritative empty []
    const exportedPartial = agg.exportRunnerMeta('dev-1');
    expect(exportedPartial.buddies).toBeUndefined();
    expect(exportedPartial.projectAliases).toBeUndefined();

    // Slow IDB hydration arriving AFTER sessions:list succeeded must STILL hydrate persisted buddies & aliases,
    // and clear stale interaction badges (#8) while keeping waitingOn: 'schedule'.
    agg.hydrateFromCache({
      threads: [
        {
          id: 'dev-1::arch-user-wait',
          sessionId: 'arch-user-wait',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: true,
          title: 'Needs Approval Yesterday',
          preview: null,
          workingDir: null,
          projectDir: null,
          projectName: null,
          agentKind: null,
          model: null,
          status: 'archived',
          pinned: false,
          running: true,
          needsYou: true,
          waitingOn: 'user',
          pendingInteractionCount: 2,
          createdAt: 1000,
          updatedAt: 2000,
        },
        {
          id: 'dev-1::arch-sched',
          sessionId: 'arch-sched',
          executorId: 'dev-1',
          executorName: 'Mac Studio',
          executorOnline: true,
          title: 'Scheduled Routine',
          preview: null,
          workingDir: null,
          projectDir: null,
          projectName: null,
          agentKind: null,
          model: null,
          status: 'archived',
          pinned: false,
          running: false,
          needsYou: false,
          waitingOn: 'schedule',
          pendingInteractionCount: 0,
          createdAt: 1000,
          updatedAt: 1500,
        },
      ],
      runnerMeta: [
        {
          deviceId: 'dev-1',
          projectAliases: { platform: 'darwin', aliases: [['local:/work/cindy', 'Cached Cindy']] },
          buddies: [
            {
              id: 'dev-1::bot-cindy',
              botId: 'bot-cindy',
              executorId: 'dev-1',
              executorName: 'Mac Studio',
              executorOnline: true,
              name: 'Cindy',
              description: null,
              avatar: null,
              avatarColor: null,
              status: 'active',
              canonicalSessionId: 'sess-cindy',
              canonicalThreadId: 'dev-1::sess-cindy',
              sessionIds: ['sess-cindy'],
              lastActivityAt: 3000,
              running: true,
              needsYou: true,
            },
          ],
        },
      ],
    });

    expect(agg.getCachedBuddies()).toHaveLength(1);
    expect(agg.getCachedBuddies()[0]?.needsYou).toBe(false);
    expect(agg.getCachedBuddies()[0]?.running).toBe(false);
    const hydratedUserWait = agg.getCachedThread('dev-1::arch-user-wait');
    expect(hydratedUserWait?.needsYou).toBe(false);
    expect(hydratedUserWait?.pendingInteractionCount).toBe(0);
    expect(hydratedUserWait?.waitingOn).toBe('none');
    expect(agg.getCachedThread('dev-1::arch-sched')?.waitingOn).toBe('schedule');

    // When all online runners fail syncAllDetailed, hasAuthoritativeUpdate MUST be false (#6)
    sessionsFail = true;
    const detailedFail = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(detailedFail.hasAuthoritativeUpdate).toBe(false);
    expect(detailedFail.authoritativeRunnerIds).toEqual([]);
  });

  // Basis: Nara threads must always sort strictly by latest update time descending, even when remote hosts mark older sessions pinned,
  // and must not jump ahead when replayed activity clears or internal history rows (thinking/tool_use) arrive.
  // Coverage gap: prior BrowserThreadAggregator tests did not check pinned ordering, replayed activity clears, or internal message rows.
  // Minimal failing input: older pinned session receiving a replayed completed activity clear or thinking/tool_use message row.
  // Tier: unit
  it('orders synced threads strictly by most recently updated descending and ignores activity replays and internal history rows for recency', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 'older-pinned', title: 'Older Pinned', pinned: true, updatedAt: 1_000, createdAt: 1_000 },
            { id: 'newer-unpinned', title: 'Newer Unpinned', pinned: false, updatedAt: 5_000, createdAt: 2_000 },
            { id: 'middle-pinned', title: 'Middle Pinned', pinned: true, updatedAt: 3_000, createdAt: 1_500 },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    const res = await agg.syncAll({ status: 'active' });
    expect(res.threads.map((t) => t.sessionId)).toEqual([
      'newer-unpinned',
      'middle-pinned',
      'older-pinned',
    ]);

    // Replayed terminal clear on an older thread must NOT stamp Date.now() or float it to the top.
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 'older-pinned',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::older-pinned')?.updatedAt).toBe(1_000);
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual([
      'newer-unpinned',
      'middle-pinned',
      'older-pinned',
    ]);

    // Message pushes (internal thinking rows or intermediate assistant text blocks before tool calls)
    // must NOT advance recency; assistant text only refreshes preview while keeping host ordering.
    expect(
      agg.applyRemotePush('dev-1', 'local-db:messages:created', {
        sessionId: 'older-pinned',
        message: { role: 'thinking', content: 'Working...', createdAt: 9_000 },
      }),
    ).toBe(false);
    expect(
      agg.applyRemotePush('dev-1', 'local-db:messages:created', {
        sessionId: 'older-pinned',
        message: { role: 'assistant', content: 'Checking logs before tool call', createdAt: 9_200 },
      }),
    ).toBe(true);
    expect(agg.getCachedThread('dev-1::older-pinned')?.updatedAt).toBe(1_000);
    expect(agg.getCachedThread('dev-1::older-pinned')?.preview).toBe('Checking logs before tool call');
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual([
      'newer-unpinned',
      'middle-pinned',
      'older-pinned',
    ]);

    // An authoritative host activity patch (`local-db:sessions:patched` with `lastActivityAt`) DOES
    // advance recency and float the thread to the top, matching the next `sessions:list` sync.
    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 'older-pinned',
        patch: { lastActivityAt: new Date(9_500).toISOString(), updatedAt: new Date(9_500).toISOString() },
      }),
    ).toBe(true);
    expect(agg.getCachedThread('dev-1::older-pinned')?.updatedAt).toBe(9_500);
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual([
      'older-pinned',
      'newer-unpinned',
      'middle-pinned',
    ]);

    // Dismissing an interrupted turn publishes `lastTurnEndedAt` without `lastActivityAt` and must NOT reorder threads.
    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 'middle-pinned',
        patch: { lastTurnEndedAt: new Date(9_800).toISOString() },
      }),
    ).toBe(false);
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual([
      'older-pinned',
      'newer-unpinned',
      'middle-pinned',
    ]);
  });

  // Basis: Late `sessions:list` responses must not overwrite a newer `local-db:sessions:patched`
  // activity timestamp or evict a newly active cached thread that was omitted from a capped stale list.
  // Coverage gap: prior tests only sent patches between sequential syncs, not mid-flight during `sessions:list`.
  // Minimal failing input: `sessions:list` starts, a thread receives a `lastActivityAt` patch mid-flight,
  // and the stale list resolves with an older timestamp or omits the patched thread.
  // Tier: unit
  it('preserves live activity patches and avoids evicting newly active threads when a stale sessions:list sync finishes', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let resolveInFlightList!: (rows: unknown[]) => void;
    let callCount = 0;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          callCount += 1;
          if (callCount === 1) {
            return [
              { id: 'older', title: 'Older', lastActivityAt: 1_000, createdAt: 1_000 },
              { id: 'newer', title: 'Newer', lastActivityAt: 5_000, createdAt: 2_000 },
            ];
          }
          return new Promise((resolve) => {
            resolveInFlightList = resolve;
          });
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['newer', 'older']);
    expect((controller.invoke as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[1] === 'local-db:sessions:list')?.[2]).toEqual([
      80,
      'active',
      { includePinned: true },
    ]);

    // Start sync #2; while `sessions:list` is in flight, `older` gets a newer activity patch.
    const inFlightSync = agg.syncAll({ status: 'active' });
    await Promise.resolve();
    await Promise.resolve();
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'older',
      patch: { lastActivityAt: new Date(9_000).toISOString() },
    });
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['older', 'newer']);

    // Stale sync #2 resolves without `older` (e.g., omitted by a pre-patch capped list); must NOT evict `older`.
    resolveInFlightList([
      { id: 'newer', title: 'Newer', lastActivityAt: 5_000, createdAt: 2_000 },
    ]);
    const synced = await inFlightSync;
    expect(synced.threads.map((t) => [t.sessionId, t.updatedAt])).toEqual([
      ['older', 9_000],
      ['newer', 5_000],
    ]);

    // Overlapping syncs: sync #3 starts BEFORE the patch, and sync #4 starts AFTER the patch
    // while sync #3 is still in flight (simulating a transport-coalesced pre-patch response).
    // Both must preserve 9500 instead of regressing to 1000, and sync #4 requests `{ fresh: true }` without `includePinned`.
    const pendingResolvers: Array<(rows: unknown[]) => void> = [];
    const listArgCalls: unknown[][] = [];
    const invokeMock = controller.invoke as ReturnType<typeof vi.fn>;
    invokeMock.mockImplementation(async (_deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'local-db:sessions:list') {
        listArgCalls.push(args ?? []);
        return new Promise((resolve) => {
          pendingResolvers.push(resolve);
        });
      }
      return [];
    });

    const inFlightSync3 = agg.syncAll({ status: 'active' });
    await Promise.resolve();
    await Promise.resolve();
    // Prior patch from sync #2 was unconfirmed, so sync #3 requests `{ includePinned: true, fresh: true }`.
    expect(listArgCalls[0]).toEqual([80, 'active', { includePinned: true, fresh: true }]);
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'older',
      patch: { lastActivityAt: new Date(9_500).toISOString() },
    });
    const inFlightSync4 = agg.syncAll({ status: 'active' });
    await Promise.resolve();
    await Promise.resolve();
    expect(listArgCalls[1]).toEqual([80, 'active', { includePinned: true, fresh: true }]);

    const staleRows = [
      { id: 'older', title: 'Older', lastActivityAt: 1_000, createdAt: 1_000 },
      { id: 'newer', title: 'Newer', lastActivityAt: 5_000, createdAt: 2_000 },
    ];
    pendingResolvers.shift()!(staleRows);
    pendingResolvers.shift()!(staleRows);
    const [synced3, synced4] = await Promise.all([inFlightSync3, inFlightSync4]);
    expect(synced3.threads.map((t) => [t.sessionId, t.updatedAt])).toEqual([
      ['older', 9_500],
      ['newer', 5_000],
    ]);
    expect(synced4.threads.map((t) => [t.sessionId, t.updatedAt])).toEqual([
      ['older', 9_500],
      ['newer', 5_000],
    ]);

    // An in-flight active sync must NOT overwrite a newer archived status patch back to active.
    const inFlightBeforeArchive = agg.syncAll({ status: 'active' });
    await Promise.resolve();
    await Promise.resolve();
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'newer',
      patch: { status: 'archived' },
    });
    expect(agg.getCachedThread('dev-1::newer')?.status).toBe('archived');
    pendingResolvers.shift()!([
      { id: 'older', title: 'Older', status: 'active', lastActivityAt: 9_500, createdAt: 1_000 },
      { id: 'newer', title: 'Newer', status: 'active', lastActivityAt: 5_000, createdAt: 2_000 },
    ]);
    await inFlightBeforeArchive;
    expect(agg.getCachedThread('dev-1::newer')?.status).toBe('archived');
    expect(agg.getCachedSnapshot('archived').map((t) => t.sessionId)).toEqual(['newer']);

    // Re-archiving after an activity patch during an in-flight Archived sync must keep the newer updatedAt.
    const inFlightArchived = agg.syncAll({ status: 'archived' });
    await Promise.resolve();
    await Promise.resolve();
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'newer',
      patch: { status: 'active', lastActivityAt: new Date(9_600).toISOString() },
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'newer',
      patch: { status: 'archived' },
    });
    pendingResolvers.shift()!([
      { id: 'newer', title: 'Newer', status: 'archived', lastActivityAt: 5_000, createdAt: 2_000 },
    ]);
    const archivedReconciled = await inFlightArchived;
    expect(archivedReconciled.threads.map((t) => [t.sessionId, t.updatedAt])).toEqual([
      ['newer', 9_600],
    ]);

    // A fresh solo sync after reconnect (no earlier in-flight sync) MUST evict a thread removed
    // while disconnected even if an activity patch arrived earlier within the 60s window.
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'older',
      patch: { lastActivityAt: new Date(9_700).toISOString() },
    });
    agg.markExecutorOnline('dev-1', false);
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    const reconnectSync = agg.syncAll({ status: 'active' });
    await Promise.resolve();
    await Promise.resolve();
    pendingResolvers.shift()!([]);
    const reconnectResult = await reconnectSync;
    expect(reconnectResult.threads).toEqual([]);

    // When an archived thread receives activity (restored to active on host), an archived sync
    // that omits it must evict it from the Archived list instead of pinning it there.
    const restoreSeed = agg.syncAll({ status: 'archived' });
    await Promise.resolve();
    await Promise.resolve();
    pendingResolvers.shift()!([
      { id: 'arch-1', title: 'Archived', status: 'archived', lastActivityAt: 2_000, createdAt: 1_000 },
    ]);
    await restoreSeed;
    expect(agg.getCachedSnapshot('archived').map((t) => t.sessionId)).toEqual(['arch-1']);
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'arch-1',
      patch: { lastActivityAt: new Date(9_900).toISOString() },
    });
    const archivedSync = agg.syncAll({ status: 'archived' });
    await Promise.resolve();
    await Promise.resolve();
    pendingResolvers.shift()!([]);
    const archivedResult = await archivedSync;
    expect(archivedResult.threads).toEqual([]);
  });

  // Test value (§3.2):
  // - Entry & observable behavior: `BrowserThreadAggregator.syncAll()` surfaces structured `errorCode`
  //   on `RunnerSyncError` in both `errors` and `unhealthyRunners` (including cooldown ticks and
  //   local-not-ready errors), omitting blank/non-string codes.
  // - Bug basis: Production Nara diagnostics dropped `DeviceLinkError.code` (e.g. `INVOKE_TIMEOUT`,
  //   `BACKPRESSURE`, `NOT_CONNECTED`) in `threads.ts`, collapsing sync failures to `SYNC_FAILED`.
  // - Coverage gap: Prior backoff tests threw plain `new Error(...)` and never asserted `errorCode`.
  // - Minimal failing input: Throwing `Object.assign(new Error('no invoke-result within 12000ms after first socket write'), { code: 'INVOKE_TIMEOUT' })`.
  // - Tier: unit (in-memory controller fake, <10ms).
  it('preserves structured errorCode on RunnerSyncError across immediate failures, backoff cooldown, and local not-ready errors', async () => {
    let now = 100_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let nextFailure: unknown = Object.assign(
      new Error('no invoke-result within 12000ms after first socket write'),
      { code: 'INVOKE_TIMEOUT' },
    );

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => {
        if (nextFailure) throw nextFailure;
      }),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async () => []),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);

    // 1. Immediate backoff-eligible failure retains errorCode in both errors & unhealthyRunners.
    const r1 = await agg.syncAll({ status: 'active' });
    expect(r1.errors).toEqual([
      {
        executorId: 'dev-1',
        executorName: 'Mac Studio',
        error: 'no invoke-result within 12000ms after first socket write',
        errorCode: 'INVOKE_TIMEOUT',
        retryAt: 115_000,
      },
    ]);
    expect(r1.unhealthyRunners).toEqual(r1.errors);

    // 2. Subsequent sync during cooldown still exposes the saved errorCode on unhealthyRunners.
    now = 105_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(r2.errors).toEqual([]);
    expect(r2.unhealthyRunners).toEqual([
      {
        executorId: 'dev-1',
        executorName: 'Mac Studio',
        error: 'no invoke-result within 12000ms after first socket write',
        errorCode: 'INVOKE_TIMEOUT',
        retryAt: 115_000,
      },
    ]);

    // 3. Local controller not-ready failure preserves errorCode without entering unhealthy backoff.
    now = 120_000;
    nextFailure = Object.assign(new Error('not connected to relay'), { code: 'NOT_CONNECTED' });
    const r3 = await agg.syncAll({ status: 'active' });
    expect(r3.errors).toEqual([
      {
        executorId: 'dev-1',
        executorName: 'Mac Studio',
        error: 'not connected to relay',
        errorCode: 'NOT_CONNECTED',
      },
    ]);
    expect(r3.unhealthyRunners).toEqual([]);

    // 4. Blank or non-string code is omitted cleanly (no empty errorCode property).
    now = 125_000;
    nextFailure = Object.assign(new Error('plain failure'), { code: '   ' });
    const r4 = await agg.syncAll({ status: 'active' });
    expect(r4.errors).toHaveLength(1);
    expect(r4.errors[0]!.errorCode).toBeUndefined();
    expect('errorCode' in r4.errors[0]!).toBe(false);
  });

  // Basis: Production 2026-12-04T16:19Z-16:22Z (`fd0c3d2106`, iPhone Safari SG -> CN) emitted
  // `SYNC_NOT_CONNECTED` on every 30s `heartbeat:30s` because `isLocalControllerNotReadyError`
  // skipped `runnerBackoff` even when the primary controller was already `'online'` (e.g. Agent-Net
  // online while the compatibility legacy socket was permanently stopped or unreachable).
  // Coverage gap: prior backoff tests omitted `getStatusSnapshot()` on `ThreadControllerPort` and
  // never tested `NOT_CONNECTED` when the primary controller is already `'online'`.
  // Minimal failing input: `controller.getStatusSnapshot()` returns `{ status: 'online' }` and
  // `ensureLink()` throws `{ code: 'NOT_CONNECTED', message: 'not connected to relay' }` across two
  // consecutive sync passes within the 15s backoff window.
  // Tier: unit
  it('applies per-runner backoff to NOT_CONNECTED when primary controller is online, while still bypassing backoff while primary is reconnecting or unstarted', async () => {
    let now = 300_000;
    let status: string = 'online';
    let nextFailure: unknown = Object.assign(new Error('not connected to relay'), {
      code: 'NOT_CONNECTED',
    });
    const runners = [makeRunner('legacy-runner', 'Old Mac', true)];
    const ensureLink = vi.fn(async () => {
      throw nextFailure;
    });
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      getStatusSnapshot: () => ({ status }),
      ensureLink,
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async () => []),
    };
    const agg = new BrowserThreadAggregator(controller, () => now);

    // 1. Primary controller is online: NOT_CONNECTED enters 15s backoff so subsequent heartbeats
    // within cooldown do not hammer the runner or emit repeated SYNC_NOT_CONNECTED errors.
    const r1 = await agg.syncAll({ status: 'active' });
    expect(ensureLink).toHaveBeenCalledTimes(1);
    expect(r1.errors).toEqual([
      {
        executorId: 'legacy-runner',
        executorName: 'Old Mac',
        error: 'not connected to relay',
        errorCode: 'NOT_CONNECTED',
        retryAt: 315_000,
      },
    ]);
    expect(r1.unhealthyRunners).toEqual(r1.errors);

    // Within 15s cooldown: skipped without calling ensureLink again or emitting a duplicate error.
    now = 310_000;
    const r2 = await agg.syncAll({ status: 'active' });
    expect(ensureLink).toHaveBeenCalledTimes(1);
    expect(r2.errors).toEqual([]);
    expect(r2.unhealthyRunners).toEqual([
      {
        executorId: 'legacy-runner',
        executorName: 'Old Mac',
        error: 'not connected to relay',
        errorCode: 'NOT_CONNECTED',
        retryAt: 315_000,
      },
    ]);

    // After 15s cooldown expires: second failure doubles backoff to 30s.
    now = 316_000;
    const r3 = await agg.syncAll({ status: 'active' });
    expect(ensureLink).toHaveBeenCalledTimes(2);
    expect(r3.errors[0]!.retryAt).toBe(346_000);

    // 1b. When the compatibility relay recovers while primary stayed online, expiring
    // NOT_CONNECTED cooldown with a compatibility-route predicate makes only matching runners
    // immediately eligible, preserves unresolved errors during targeted syncs of other runners
    // until confirmed recovered, and leaves unrelated NOT_CONNECTED/DEVICE_OFFLINE cooldowns intact.
    const threeRunners = [
      makeRunner('legacy-runner', 'Old Mac', true),
      makeRunner('an-stalled-runner', 'Encrypted Mac', true),
      makeRunner('offline-runner', 'Sleeping Mac', true),
    ];
    (controller.listDevices as ReturnType<typeof vi.fn>).mockResolvedValue(threeRunners);
    ensureLink.mockImplementation(async (deviceId: string) => {
      if (deviceId === 'offline-runner') {
        throw Object.assign(new Error('Target device is offline'), { code: 'DEVICE_OFFLINE' });
      }
      if (deviceId === 'an-stalled-runner') {
        throw Object.assign(new Error('reliable link stalled; pending abandoned'), {
          code: 'NOT_CONNECTED',
        });
      }
      throw nextFailure;
    });
    now = 320_000;
    await agg.syncAll({ status: 'active' }); // puts an-stalled-runner & offline-runner into 15s backoff (until 335_000)
    const epochBeforeExpire = agg.getRunnerCooldownOverrideEpoch();
    const expiredIds = agg.expireBackoffCooldownForErrorCode(
      'NOT_CONNECTED',
      (id) => id === 'legacy-runner',
    );
    expect(expiredIds).toEqual(['legacy-runner']);
    expect(agg.getRunnerCooldownOverrideEpoch()).toBe(epochBeforeExpire + 1);
    // Calling again once cooldown is already expired must NOT bump the global cooldown epoch.
    expect(
      agg.expireBackoffCooldownForErrorCode('NOT_CONNECTED', (id) => id === 'legacy-runner'),
    ).toEqual([]);
    expect(agg.getRunnerCooldownOverrideEpoch()).toBe(epochBeforeExpire + 1);

    // Targeted sync for another runner still reports legacy-runner as unhealthy (without retryAt)
    // until a sync of legacy-runner actually confirms recovery.
    ensureLink.mockClear();
    now = 320_500;
    const targetedOther = await agg.syncAll({
      status: 'active',
      onlyRunnerIds: ['offline-runner'],
    });
    expect(targetedOther.unhealthyRunners).toContainEqual({
      executorId: 'legacy-runner',
      executorName: 'Old Mac',
      error: 'not connected to relay',
      errorCode: 'NOT_CONNECTED',
    });

    // Full sync immediately retries only legacy-runner while skipping both an-stalled-runner
    // (Agent-Net primary NOT_CONNECTED) and offline-runner (DEVICE_OFFLINE).
    ensureLink.mockClear();
    now = 321_000; // still within all cooldown windows
    await agg.syncAll({ status: 'active' });
    expect(ensureLink).toHaveBeenCalledTimes(1);
    expect(ensureLink).toHaveBeenCalledWith('legacy-runner');

    // Restore single-runner fixture for cases 2 & 3.
    (controller.listDevices as ReturnType<typeof vi.fn>).mockResolvedValue(runners);
    ensureLink.mockImplementation(async () => {
      throw nextFailure;
    });

    // 2. Primary controller is reconnecting: NOT_CONNECTED still bypasses runner backoff so the
    // upcoming `status:online` transition can sync immediately.
    agg.clear();
    ensureLink.mockClear();
    status = 'reconnecting';
    now = 400_000;
    const r4 = await agg.syncAll({ status: 'active' });
    expect(r4.errors).toEqual([
      {
        executorId: 'legacy-runner',
        executorName: 'Old Mac',
        error: 'not connected to relay',
        errorCode: 'NOT_CONNECTED',
      },
    ]);
    expect(r4.unhealthyRunners).toEqual([]);

    // 3. Explicit CONTROLLER_NOT_STARTED always bypasses runner backoff even if status reads online.
    status = 'online';
    nextFailure = Object.assign(new Error('controller not started'), {
      code: 'CONTROLLER_NOT_STARTED',
    });
    now = 405_000;
    const r5 = await agg.syncAll({ status: 'active' });
    expect(r5.errors).toEqual([
      {
        executorId: 'legacy-runner',
        executorName: 'Old Mac',
        error: 'controller not started',
        errorCode: 'CONTROLLER_NOT_STARTED',
      },
    ]);
    expect(r5.unhealthyRunners).toEqual([]);
  });

  // Basis: thread context menu mutations (pin, rename, snooze, tags, move project, delete) and push updates must keep BrowserThreadAggregator consistent without waiting for a full resync.
  // Coverage gap: prior tests did not cover title/pinnedAt/snoozedUntil/tags/workspaceKind patches, task-tags:changed reconciliation, or getRunnerProjectOptions deduplication.
  // Minimal failing input: a synced thread patched via local-db:sessions:patched and local-db:task-tags:changed, plus runner workdirs containing duplicates and a teammate project path.
  // Tier: unit
  it('syncs and live-patches pinnedAt, snoozedUntil, title, tags, project moves, and runner project options', async () => {
    const now = 200_000;
    const tagA = { id: 'tag-1', name: 'Urgent', color: 'red' as const, favoriteOrder: 0, revision: 1 };
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 's1',
              title: 'Initial',
              workingDir: '/Users/dev/cindy',
              projectDir: '/Users/dev/cindy',
              workspaceKind: 'project',
              tags: [tagA],
              updatedAt: now,
              createdAt: now,
            },
          ];
        }
        if (channel === 'local-db:recent-workdirs:list') {
          return [
            '/Users/dev/cindy',
            '/Users/dev/other',
            '/Users/dev/Library/Application Support/Cindy/owners/owner-1/bots/bot-1/workspace',
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const res = await agg.syncAll({ status: 'active' });
    expect(res.threads[0]?.tags).toEqual([tagA]);
    expect(res.threads[0]?.workspaceKind).toBe('project');

    // Live patch updates title, pinnedAt, snoozedUntil, and moves thread to dialogue.
    const snoozeIso = new Date(Date.now() + 3_600_000).toISOString();
    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 's1',
        patch: {
          title: 'Renamed Thread',
          pinnedAt: '2026-12-01T10:00:00.000Z',
          snoozedUntil: snoozeIso,
          workspaceKind: 'dialogue',
          workingDir: null,
        },
      }),
    ).toBe(true);

    const patched = agg.getCachedThread('dev-1::s1');
    expect(patched?.title).toBe('Renamed Thread');
    expect(patched?.pinned).toBe(true);
    expect(patched?.pinnedAt).toBe('2026-12-01T10:00:00.000Z');
    expect(patched?.snoozedUntil).toBe(snoozeIso);
    expect(patched?.waitingOn).toBe('schedule');
    expect(patched?.workspaceKind).toBe('dialogue');
    expect(patched?.projectDir).toBeNull();

    // Task tag catalog push reconciles renamed/removed tags across threads on that runner.
    const renamedTagA = { ...tagA, name: 'P0', revision: 2 };
    expect(
      agg.applyRemotePush('dev-1', 'local-db:task-tags:changed', { tags: [renamedTagA] }),
    ).toBe(true);
    expect(agg.getCachedThread('dev-1::s1')?.tags).toEqual([renamedTagA]);
    // Identical tag snapshot reports false so read-only tag fetches do not fan out syncs.
    expect(agg.applySessionTags('dev-1::s1', [renamedTagA])).toBe(false);

    // Dialogue threads keep their execution workingDir without being assigned to a project group.
    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 's1',
        patch: { workspaceKind: 'dialogue', workingDir: '/Users/dev/.cindy/dialogue/2026-12-01' },
      }),
    ).toBe(true);
    expect(agg.getCachedThread('dev-1::s1')?.workingDir).toBe('/Users/dev/.cindy/dialogue/2026-12-01');
    expect(agg.getCachedThread('dev-1::s1')?.projectDir).toBeNull();
    expect(agg.getCachedThread('dev-1::s1')?.projectName).toBeNull();

    // Runner project options deduplicate paths and exclude teammate paths.
    const projects = agg.getRunnerProjectOptions('dev-1', ['/Users/dev/cindy/']);
    expect(projects.map((p) => p.path)).toEqual(['/Users/dev/cindy', '/Users/dev/other']);

    // Local delete removes thread from cache immediately.
    agg.applyLocalThreadPatch('dev-1::s1', { status: 'deleted' });
    expect(agg.getCachedThread('dev-1::s1')).toBeUndefined();
  });

  // Basis: an in-flight `syncAll` that started before a local context-menu edit (rename, pin, snooze, tags, project move) must not clobber the newer values with stale row data.
  // Coverage gap: prior aggregator tests only verified `status`/`activityAt` preservation across in-flight `syncAll`, not metadata fields patched by `applyLocalThreadPatch` or `applySessionTags`.
  // Minimal failing input: start `syncAll`, pause its `sessions:list` response, apply local title/pin/snooze/tag/project mutations, then resolve `sessions:list` with the stale pre-edit row.
  // Tier: unit
  it('preserves local metadata edits when an earlier in-flight syncAll resolves with stale rows', async () => {
    let resolveList!: (rows: unknown[]) => void;
    let listCalls = 0;
    const staleRow = {
      id: 's1',
      title: 'Old Title',
      workingDir: '/Users/dev/old-proj',
      workspaceKind: 'project',
      status: 'active',
      pinnedAt: null,
      snoozedUntil: null,
      tags: [],
      createdAt: 1000,
      updatedAt: 2000,
    };

    const controller: ThreadControllerPort = {
      listDevices: async () => [makeRunner('dev-1', 'Mac')],
      ensureLink: async () => undefined,
      subscribe: async () => undefined,
      invoke: async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          listCalls += 1;
          if (listCalls === 1) return [staleRow];
          return new Promise((resolve) => {
            resolveList = resolve;
          });
        }
        return [];
      },
    };

    const agg = new BrowserThreadAggregator(controller);
    await agg.syncAll('active');

    // Start a second syncAll that pauses before returning the stale pre-edit row.
    const inFlightSync = agg.syncAll('active');
    await Promise.resolve();
    await Promise.resolve();

    const newTag = { id: 'tag-new', name: 'Urgent', color: 'red' as const, favoriteOrder: 0, revision: 1 };
    const snoozeIso = new Date(Date.now() + 3_600_000).toISOString();
    agg.applyLocalThreadPatch('dev-1::s1', {
      title: 'New Title',
      pinnedAt: '2026-12-01T12:00:00.000Z',
      snoozedUntil: snoozeIso,
      workspaceKind: 'dialogue',
      workingDir: '/Users/dev/.cindy/dialogue/1',
      projectDir: null,
    });
    agg.applySessionTags('dev-1::s1', [newTag]);

    // Now the earlier syncAll completes with the stale row.
    resolveList([staleRow]);
    await inFlightSync;

    const after = agg.getCachedThread('dev-1::s1');
    expect(after?.title).toBe('New Title');
    expect(after?.pinned).toBe(true);
    expect(after?.pinnedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(after?.snoozedUntil).toBe(snoozeIso);
    expect(after?.waitingOn).toBe('schedule');
    expect(after?.workspaceKind).toBe('dialogue');
    expect(after?.projectDir).toBeNull();
    expect(after?.tags).toEqual([newTag]);
  });

  // Basis: Desktop marks automation-generated sessions with `source: 'scheduler'` or a legacy
  // `[Schedule] ` title prefix; Nara must classify them as `waitingOn: 'schedule'` / `isAutomationThread`
  // and strip the legacy `[Schedule] ` prefix from display titles.
  // Coverage gap: Previously `resolveWaitingOn` only matched `source === 'schedule'`, missing `'scheduler'` and `[Schedule] `.
  // Minimal failing input: session rows with `source: 'scheduler'` and `title: '[Schedule] Nightly check'`.
  // Tier: unit
  it('recognizes scheduler sessions and strips legacy [Schedule] prefixes', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-new', title: 'Morning Digest', source: 'scheduler', updatedAt: 5_000, createdAt: 4_000 },
            { id: 's-legacy', title: '[Schedule] Nightly Check', source: 'desktop', updatedAt: 4_000, createdAt: 3_000 },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    const res = await agg.syncAll({ status: 'active' });
    const newThread = res.threads.find((t) => t.sessionId === 's-new');
    const legacyThread = res.threads.find((t) => t.sessionId === 's-legacy');
    expect(newThread).toMatchObject({
      title: 'Morning Digest',
      waitingOn: 'schedule',
      isAutomationThread: true,
    });
    expect(legacyThread).toMatchObject({
      title: 'Nightly Check',
      waitingOn: 'schedule',
      isAutomationThread: true,
    });
  });

  // Basis: Production 2026-12-03T00:15:02Z (`durationMs: 2521638`), 01:00:42Z (`1610473`),
  // 01:34:36Z (`2034021`), and 01:51:14Z (`981902`) on `4eeb1768fc` (`heartbeat:30s`): read-only
  // syncs already in flight when the client OS slept rejected on wake with `INVOKE_TIMEOUT` or
  // `LINK_NOT_OPEN`, poisoning `runnerBackoff` and emitting false-positive R2 sync errors.
  // Coverage gap: prior aggregator tests did not check `getSuspendWakeEpoch` / `checkSuspendWake`
  // mid-flight suspension interruption vs real post-wake timeouts vs non-interruptible errors.
  // Minimal failing input: `invoke` rejects with `INVOKE_TIMEOUT` while `checkSuspendWake()`
  // advances the suspend epoch -> `interruptedBySuspend: true`, zero errors, zero backoff so
  // immediate non-forced retry runs; real timeout with unchanged epoch still records errors &
  // backoff; `REMOTE_DISABLED` / `UNAUTHORIZED` are never suppressed even if epoch advances.
  // Tier: unit
  it('treats mid-flight OS sleep interruptions as non-error without backoff, while reporting real post-wake and auth/remote errors', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let suspendEpoch = 0;
    let pendingSleepJump = false;
    let mode:
      | 'sleep-timeout'
      | 'sleep-link-closed'
      | 'sleep-during-list-devices'
      | 'sleep-during-ensure-link'
      | 'ok'
      | 'real-timeout'
      | 'remote-disabled' = 'sleep-timeout';
    const invokeMock = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        if (mode === 'sleep-timeout') {
          pendingSleepJump = true;
          throw Object.assign(new Error('no invoke-result within 12000ms'), {
            code: 'INVOKE_TIMEOUT',
          });
        }
        if (mode === 'sleep-link-closed') {
          suspendEpoch += 1;
          throw Object.assign(new Error('Control link attempt superseded or closed'), {
            code: 'LINK_NOT_OPEN',
          });
        }
        if (
          mode === 'sleep-during-list-devices' ||
          mode === 'sleep-during-ensure-link' ||
          mode === 'real-timeout'
        ) {
          throw Object.assign(new Error('no invoke-result within 12000ms'), {
            code: 'INVOKE_TIMEOUT',
          });
        }
        if (mode === 'remote-disabled') {
          suspendEpoch += 1;
          throw Object.assign(new Error('Remote control is disabled'), {
            code: 'REMOTE_DISABLED',
          });
        }
        return [{ id: 's-1', title: 'Recovered', updatedAt: 5_000, createdAt: 4_000 }];
      }
      return [];
    });
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => {
        if (mode === 'sleep-during-list-devices') {
          suspendEpoch += 1;
        }
        return runners;
      }),
      getSuspendWakeEpoch: () => suspendEpoch,
      checkSuspendWake: () => {
        if (pendingSleepJump) {
          pendingSleepJump = false;
          suspendEpoch += 1;
        }
        return suspendEpoch;
      },
      ensureLink: vi.fn(async () => {
        if (mode === 'sleep-during-ensure-link') {
          suspendEpoch += 1;
        }
      }),
      subscribe: vi.fn(async () => undefined),
      invoke: invokeMock,
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);

    // 1. Pre-sleep INVOKE_TIMEOUT detected synchronously by checkSuspendWake() on wake tick:
    // no runner error, no backoff, marked interruptedBySuspend with the interrupted runner ID.
    const sleepTimeoutRes = await agg.syncAllDetailed({ status: 'active' });
    expect(sleepTimeoutRes.hasAuthoritativeUpdate).toBe(false);
    expect(sleepTimeoutRes.response.interruptedBySuspend).toBe(true);
    expect(sleepTimeoutRes.response.interruptedRunnerIds).toEqual(['dev-1']);
    expect(sleepTimeoutRes.response.errors).toEqual([]);
    expect(sleepTimeoutRes.response.unhealthyRunners).toEqual([]);

    // 2. Wake handler invalidated link first (LINK_NOT_OPEN after epoch already advanced):
    // also treated as suspend interruption without backoff.
    mode = 'sleep-link-closed';
    const sleepClosedRes = await agg.syncAllDetailed({ status: 'active' });
    expect(sleepClosedRes.response.interruptedBySuspend).toBe(true);
    expect(sleepClosedRes.response.interruptedRunnerIds).toEqual(['dev-1']);
    expect(sleepClosedRes.response.errors).toEqual([]);

    // 3. Immediate non-forced follow-up sync runs immediately (proving runnerBackoff was NOT poisoned).
    mode = 'ok';
    const recoveredRes = await agg.syncAllDetailed({ status: 'active' });
    expect(recoveredRes.hasAuthoritativeUpdate).toBe(true);
    expect(recoveredRes.response.interruptedBySuspend).toBeUndefined();
    expect(recoveredRes.response.interruptedRunnerIds).toBeUndefined();
    expect(recoveredRes.response.threads.map((t) => t.sessionId)).toEqual(['s-1']);

    // 4a. Sleep during `listDevices()` short-circuits cleanly as `interruptedBySuspend` instead
    // of polling runners into dying pre-sleep sockets; a fresh post-wake pass (4c below) still
    // reports genuine post-wake timeouts.
    mode = 'sleep-during-list-devices';
    invokeMock.mockClear();
    const listSleepRes = await agg.syncAllDetailed({ status: 'active' });
    expect(listSleepRes.response.interruptedBySuspend).toBe(true);
    expect(listSleepRes.response.errors).toEqual([]);
    expect(listSleepRes.response.unhealthyRunners).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();

    // 4b. Sleep during `ensureLink()` that still succeeds must re-baseline before `sessions:list`,
    // so a genuine post-wake timeout on `sessions:list` is still reported and backed off.
    mode = 'sleep-during-ensure-link';
    const postLinkFailRes = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(postLinkFailRes.response.interruptedBySuspend).toBeUndefined();
    expect(postLinkFailRes.response.errors).toHaveLength(1);
    expect(postLinkFailRes.response.errors[0]?.errorCode).toBe('INVOKE_TIMEOUT');
    expect(postLinkFailRes.response.unhealthyRunners).toHaveLength(1);

    // 4c. Real post-wake INVOKE_TIMEOUT (suspend epoch unchanged) MUST still report error and back off.
    mode = 'real-timeout';
    const realFailRes = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(realFailRes.response.interruptedBySuspend).toBeUndefined();
    expect(realFailRes.response.errors).toHaveLength(1);
    expect(realFailRes.response.errors[0]?.errorCode).toBe('INVOKE_TIMEOUT');
    expect(realFailRes.response.unhealthyRunners).toHaveLength(1);

    // 5. Non-interruptible errors (e.g. REMOTE_DISABLED) must NEVER be masked even if suspend occurred.
    mode = 'remote-disabled';
    const remoteDisabledRes = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(remoteDisabledRes.response.interruptedBySuspend).toBeUndefined();
    expect(remoteDisabledRes.response.errors).toHaveLength(1);
    expect(remoteDisabledRes.response.errors[0]?.errorCode).toBe('REMOTE_DISABLED');
  });

  // Basis: Production 2026-12-05T17:00:51.824Z (`ba1432be1a`, iPhone Safari `status:online`,
  // `SYNC_BACKPRESSURE`, `durationMs: 164571`): a pre-sleep queued invoke expired across a 164.5s
  // iOS sleep before socket write / session dispatch (`code: 'BACKPRESSURE'`), which was excluded
  // from suspend interruption even though `suspendWakeEpoch` advanced.
  // Coverage gap: prior suspend tests never exercised pre-write timer `BACKPRESSURE` vs real
  // send-queue saturation `BACKPRESSURE` (`backlog is full` / `buffer is full`) or non-sleep pre-write expiry.
  // Minimal failing input: `invoke` throws `BACKPRESSURE` (`request expired before socket write` /
  // `invoke expired before session dispatch`) while `suspendWakeEpoch` advances -> `interruptedBySuspend: true`,
  // zero errors, zero backoff; unchanged epoch still reports `BACKPRESSURE`; real queue saturation
  // (`Agent-Net session send backlog is full`) is never masked even when `suspendWakeEpoch` advances.
  // Tier: unit
  it('treats suspend-expired pre-write BACKPRESSURE as interrupted while still reporting non-sleep and queue-saturation BACKPRESSURE', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let suspendEpoch = 0;
    let mode:
      | 'sleep-expired-before-write'
      | 'sleep-expired-before-dispatch'
      | 'sleep-expired-before-session-dispatch'
      | 'sleep-auth-timeout-before-write'
      | 'no-sleep-expired-before-write'
      | 'sleep-real-backlog'
      | 'sleep-scheduler-queue-full'
      | 'sleep-wrapped-transport-backpressure' = 'sleep-expired-before-write';
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      getSuspendWakeEpoch: () => suspendEpoch,
      checkSuspendWake: () => suspendEpoch,
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel !== 'local-db:sessions:list') return [];
        if (mode === 'sleep-expired-before-write') {
          suspendEpoch += 1;
          throw Object.assign(new Error('request expired before socket write within 12000ms'), {
            code: 'BACKPRESSURE',
          });
        }
        if (mode === 'sleep-expired-before-dispatch') {
          suspendEpoch += 1;
          throw Object.assign(new Error('remote invoke expired before dispatch'), {
            code: 'BACKPRESSURE',
          });
        }
        if (mode === 'sleep-expired-before-session-dispatch') {
          suspendEpoch += 1;
          throw Object.assign(new Error('invoke expired before session dispatch'), {
            code: 'BACKPRESSURE',
          });
        }
        if (mode === 'sleep-auth-timeout-before-write') {
          suspendEpoch += 1;
          throw Object.assign(new Error('relay authentication timed out before socket write'), {
            code: 'BACKPRESSURE',
          });
        }
        if (mode === 'no-sleep-expired-before-write') {
          throw Object.assign(new Error('request expired before socket write within 12000ms'), {
            code: 'BACKPRESSURE',
          });
        }
        if (mode === 'sleep-scheduler-queue-full') {
          suspendEpoch += 1;
          throw Object.assign(new Error('local remote invoke queue is full'), {
            code: 'BACKPRESSURE',
          });
        }
        if (mode === 'sleep-wrapped-transport-backpressure') {
          suspendEpoch += 1;
          throw Object.assign(new Error('AGENT_NET_TRANSPORT_BACKPRESSURE'), {
            code: 'LINK_NOT_OPEN',
          });
        }
        suspendEpoch += 1;
        throw Object.assign(new Error('Agent-Net session send backlog is full'), {
          code: 'BACKPRESSURE',
        });
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);

    // 1. Pre-write timer expirations when suspendWakeEpoch advanced -> interrupted, zero errors, zero backoff.
    for (const nextMode of [
      'sleep-expired-before-write',
      'sleep-expired-before-dispatch',
      'sleep-expired-before-session-dispatch',
      'sleep-auth-timeout-before-write',
    ] as const) {
      mode = nextMode;
      const res = await agg.syncAllDetailed({ status: 'active' });
      expect(res.response.interruptedBySuspend).toBe(true);
      expect(res.response.interruptedRunnerIds).toEqual(['dev-1']);
      expect(res.response.errors).toEqual([]);
      expect(res.response.unhealthyRunners).toEqual([]);
    }

    // 2. Pre-write expiration WITHOUT a suspend epoch advance must still report BACKPRESSURE and back off.
    mode = 'no-sleep-expired-before-write';
    const nonSleepRes = await agg.syncAllDetailed({ status: 'active' });
    expect(nonSleepRes.response.interruptedBySuspend).toBeUndefined();
    expect(nonSleepRes.response.errors).toHaveLength(1);
    expect(nonSleepRes.response.errors[0]?.errorCode).toBe('BACKPRESSURE');
    expect(nonSleepRes.response.unhealthyRunners).toHaveLength(1);

    // 3. Real send-queue saturation BACKPRESSURE (including wrapped inside an outer transport code)
    // must NEVER be masked even if suspendWakeEpoch advanced.
    for (const [nextMode, expectedCode] of [
      ['sleep-real-backlog', 'BACKPRESSURE'],
      ['sleep-scheduler-queue-full', 'BACKPRESSURE'],
      ['sleep-wrapped-transport-backpressure', 'LINK_NOT_OPEN'],
    ] as const) {
      mode = nextMode;
      const backlogRes = await agg.syncAllDetailed({ status: 'active', force: true });
      expect(backlogRes.response.interruptedBySuspend).toBeUndefined();
      expect(backlogRes.response.errors).toHaveLength(1);
      expect(backlogRes.response.errors[0]?.errorCode).toBe(expectedCode);
    }
  });

  // Basis: when one runner is interrupted by suspend while sibling runners succeeded (or genuinely
  // failed into backoff), targeted retry via `onlyRunnerIds` must avoid re-fetching directories and
  // repeating `sessions:list` on already-healthy runners while returning the full merged snapshot
  // and preserving active unhealthy runner state.
  // Coverage gap: prior tests only exercised full syncAll() or single-runner filtered `executorId`.
  // Minimal failing input: 3 online runners (A ok, B interrupted by sleep, C real timeout); follow-up
  // `syncAllDetailed({ onlyRunnerIds: ['dev-b'] })` retries only B without calling `listDevices()` or
  // invoking A/C, returns A+B threads, and retains C in `unhealthyRunners`.
  // Tier: unit
  it('retries only interrupted runners via onlyRunnerIds without refetching directories or healthy runners', async () => {
    const runners: RunnerDevice[] = [
      {
        deviceId: 'dev-a',
        name: 'Mac A',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.151',
        lastSeenAt: 1000,
      },
      {
        deviceId: 'dev-b',
        name: 'Mac B',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.151',
        lastSeenAt: 1000,
      },
      {
        deviceId: 'dev-c',
        name: 'Mac C',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.151',
        lastSeenAt: 1000,
      },
    ];

    let suspendEpoch = 0;
    let bInterruptedOnce = true;
    const listDevicesMock = vi.fn(async () => runners);
    const invokeMock = vi.fn(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        if (deviceId === 'dev-a') {
          return [{ id: 's-a', title: 'From A', updatedAt: 6_000, createdAt: 5_000 }];
        }
        if (deviceId === 'dev-b') {
          if (bInterruptedOnce) {
            bInterruptedOnce = false;
            suspendEpoch += 1;
            throw Object.assign(new Error('Control link closed'), { code: 'LINK_NOT_OPEN' });
          }
          return [{ id: 's-b', title: 'From B', updatedAt: 7_000, createdAt: 6_000 }];
        }
        if (deviceId === 'dev-c') {
          throw Object.assign(new Error('Remote control disabled'), { code: 'REMOTE_DISABLED' });
        }
      }
      return [];
    });
    const controller: ThreadControllerPort = {
      listDevices: listDevicesMock,
      getSuspendWakeEpoch: () => suspendEpoch,
      checkSuspendWake: () => suspendEpoch,
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: invokeMock,
    };

    let nowMs = 10_000;
    const agg = new BrowserThreadAggregator(controller, () => nowMs);

    const first = await agg.syncAllDetailed({ status: 'active' });
    expect(listDevicesMock).toHaveBeenCalledTimes(1);
    expect(first.response.interruptedBySuspend).toBe(true);
    expect(first.response.interruptedRunnerIds).toEqual(['dev-b']);
    expect(first.response.errors.map((e) => e.executorId)).toEqual(['dev-c']);
    expect(first.response.threads.map((t) => t.sessionId)).toEqual(['s-a']);

    invokeMock.mockClear();
    // Advance past dev-c's backoff window (simulating a long OS sleep): skipping dev-c in the
    // targeted retry must STILL retain dev-c in unhealthyRunners without a stale retryAt.
    nowMs = 500_000;

    const retry = await agg.syncAllDetailed({
      status: 'active',
      onlyRunnerIds: first.response.interruptedRunnerIds,
    });
    expect(listDevicesMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls.every(([deviceId]) => deviceId === 'dev-b')).toBe(true);
    expect(retry.response.interruptedBySuspend).toBeUndefined();
    expect(retry.response.threads.map((t) => t.sessionId)).toEqual(['s-b', 's-a']);
    expect(retry.response.errors).toEqual([]);
    expect(retry.response.unhealthyRunners?.map((e) => e.executorId)).toEqual(['dev-c']);
    expect(retry.response.unhealthyRunners?.[0]?.retryAt).toBeUndefined();

    // Overlapping global syncs: a late-resolving older directory read must not overwrite a newer roster.
    let resolveStaleList!: (value: RunnerDevice[]) => void;
    const staleListPromise = new Promise<RunnerDevice[]>((resolve) => {
      resolveStaleList = resolve;
    });
    listDevicesMock.mockImplementationOnce(() => staleListPromise);
    const newerRunner: RunnerDevice = {
      deviceId: 'dev-d',
      name: 'Mac D',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.151',
      lastSeenAt: 2000,
    };
    listDevicesMock.mockImplementationOnce(async () => [...runners, newerRunner]);

    const olderSync = agg.syncAllDetailed({ status: 'active' });
    const newerSync = agg.syncAllDetailed({ status: 'active' });
    await newerSync;
    resolveStaleList([runners[0]!]);
    await olderSync;

    const afterOverlap = await agg.syncAllDetailed({
      status: 'active',
      onlyRunnerIds: ['dev-b'],
    });
    expect(afterOverlap.response.runners.map((r) => r.deviceId)).toEqual([
      'dev-a',
      'dev-b',
      'dev-c',
      'dev-d',
    ]);

    // If a targeted retry names a runner absent from the cached confirmed directory snapshot,
    // `syncAllDetailed()` MUST fall back to `listDevices()` instead of silently skipping it.
    const callsBeforeMissingTarget = listDevicesMock.mock.calls.length;
    const missingRunner: RunnerDevice = {
      deviceId: 'dev-e',
      name: 'Mac E',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.151',
      lastSeenAt: 3000,
    };
    listDevicesMock.mockImplementationOnce(async () => [...runners, newerRunner, missingRunner]);
    invokeMock.mockClear();
    await agg.syncAllDetailed({ status: 'active', onlyRunnerIds: ['dev-e'] });
    expect(listDevicesMock).toHaveBeenCalledTimes(callsBeforeMissingTarget + 1);
    expect(invokeMock.mock.calls.some(([deviceId]) => deviceId === 'dev-e')).toBe(true);

    // If a newer directory refresh fails outright (`directoryConfirmed: false`), a subsequent
    // targeted retry MUST refresh the directory instead of returning stale `directoryComplete: true`.
    const unconfirmedRoster = attachDeviceListSnapshotMeta([runners[0]!, runners[1]!], {
      directoryConfirmed: false,
      allDirectoriesConfirmed: false,
      presenceEpoch: 10,
    });
    const callsBeforeFailedDir = listDevicesMock.mock.calls.length;
    listDevicesMock.mockImplementationOnce(async () => unconfirmedRoster);
    const failedDirSync = await agg.syncAllDetailed({ status: 'active' });
    expect(failedDirSync.response.directoryConfirmed).toBe(false);
    expect(failedDirSync.response.directoryComplete).toBe(false);
    listDevicesMock.mockImplementationOnce(async () => runners);
    await agg.syncAllDetailed({ status: 'active', onlyRunnerIds: ['dev-b'] });
    expect(listDevicesMock).toHaveBeenCalledTimes(callsBeforeFailedDir + 2);

    // If a forced sync (`force: true`) is interrupted on a runner in cooldown, its cooldown is
    // expired while unrelated cooled-down runners keep theirs, so a non-forced follow-up retries it.
    let cMode: 'timeout' | 'interrupt' | 'ok' = 'timeout';
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        if (deviceId === 'dev-c') {
          if (cMode === 'timeout') {
            throw Object.assign(new Error('Real timeout'), { code: 'INVOKE_TIMEOUT' });
          }
          if (cMode === 'interrupt') {
            cMode = 'ok';
            suspendEpoch += 1;
            throw Object.assign(new Error('Control link closed'), { code: 'LINK_NOT_OPEN' });
          }
          return [{ id: 's-c-recovered', title: 'C Recovered', updatedAt: 9_000, createdAt: 8_000 }];
        }
        if (deviceId === 'dev-b') {
          throw Object.assign(new Error('Real timeout'), { code: 'INVOKE_TIMEOUT' });
        }
        return [{ id: 's-a', title: 'From A', updatedAt: 6_000, createdAt: 5_000 }];
      }
      return [];
    });
    // Put both dev-b and dev-c into fresh cooldown at nowMs = 600_000.
    nowMs = 600_000;
    const seedFail = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(seedFail.response.unhealthyRunners?.map((e) => e.executorId).sort()).toEqual([
      'dev-b',
      'dev-c',
    ]);
    // Interrupt a manual force sync targeting dev-c while dev-b remains in cooldown.
    cMode = 'interrupt';
    const forcedInterrupted = await agg.syncAllDetailed({
      status: 'active',
      onlyRunnerIds: ['dev-c'],
      force: true,
    });
    expect(forcedInterrupted.response.interruptedRunnerIds).toEqual(['dev-c']);
    invokeMock.mockClear();
    // Non-forced global follow-up retries dev-c with forced freshness (`fresh: true` + metadata)
    // while respecting dev-b's cooldown.
    const globalFollowUp = await agg.syncAllDetailed({ status: 'active' });
    const devCSessionsCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-c' && channel === 'local-db:sessions:list',
    );
    expect(devCSessionsCall?.[2]).toEqual([80, 'active', { includePinned: true, fresh: true }]);
    expect(
      invokeMock.mock.calls.some(
        ([deviceId, channel]) => deviceId === 'dev-c' && channel === 'local-db:bots:list',
      ),
    ).toBe(true);
    expect(invokeMock.mock.calls.some(([deviceId]) => deviceId === 'dev-b')).toBe(false);
    expect(globalFollowUp.response.threads.some((t) => t.sessionId === 's-c-recovered')).toBe(true);
    expect(globalFollowUp.response.unhealthyRunners?.map((e) => e.executorId)).toEqual(['dev-b']);

    // Late-resolving smaller wake retry must not prune a newer larger (e.g. Show Older 200-row)
    // sync's rows from the shared cache or mark hasAuthoritativeUpdate true.
    let resolveSlowRetry!: (rows: Array<Record<string, unknown>>) => void;
    const slowRetryPromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveSlowRetry = resolve;
    });
    invokeMock.mockImplementation(async (deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        if ((args?.[0] as number) === 80) {
          return slowRetryPromise;
        }
        return [
          { id: 's-a-1', title: 'Row 1', updatedAt: 10_000, createdAt: 9_000 },
          { id: 's-a-2', title: 'Older Row 2', updatedAt: 8_000, createdAt: 7_000 },
        ];
      }
      return [];
    });
    const slowRetry = agg.syncAllDetailed({
      status: 'active',
      limitPerRunner: 80,
      onlyRunnerIds: ['dev-a'],
    });
    const showOlder = await agg.syncAllDetailed({ status: 'active', limitPerRunner: 200 });
    expect(showOlder.response.threads.filter((t) => t.executorId === 'dev-a').map((t) => t.sessionId)).toEqual([
      's-a-1',
      's-a-2',
    ]);
    resolveSlowRetry([{ id: 's-a-1', title: 'Row 1', updatedAt: 10_000, createdAt: 9_000 }]);
    const lateRetryRes = await slowRetry;
    expect(lateRetryRes.hasAuthoritativeUpdate).toBe(false);
    expect(agg.getCachedSnapshot('active', 'dev-a').map((t) => t.sessionId)).toEqual([
      's-a-1',
      's-a-2',
    ]);

    // Reverse overlap (two tabs on fresh cache before 200-row finishes): 200-row Show Older starts
    // first and is still in flight when an 80-row wake retry starts -> the 80-row retry returns
    // fresh rows without pruning older cached rows or superseding Show Older.
    let resolveShowOlder!: (rows: Array<Record<string, unknown>>) => void;
    const showOlderPromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveShowOlder = resolve;
    });
    const aggOverlap = new BrowserThreadAggregator(controller, () => nowMs);
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        return [
          { id: 's-a-1', title: 'Row 1', updatedAt: 10_000, createdAt: 9_000 },
          { id: 's-a-2', title: 'Older Row 2', updatedAt: 8_000, createdAt: 7_000 },
        ];
      }
      return [];
    });
    await aggOverlap.syncAllDetailed({ status: 'active', limitPerRunner: 80 });
    let overlapCallCount = 0;
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        overlapCallCount += 1;
        if (overlapCallCount === 1) {
          return showOlderPromise;
        }
        return [
          { id: 's-a-1', title: 'Row 1 Updated', updatedAt: 11_000, createdAt: 9_000 },
          { id: 's-a-new', title: 'Brand New Task', updatedAt: 12_000, createdAt: 12_000 },
        ];
      }
      return [];
    });
    const wideInFlight = aggOverlap.syncAllDetailed({ status: 'active', limitPerRunner: 200 });
    await Promise.resolve();
    const narrowOverlap = await aggOverlap.syncAllDetailed({
      status: 'active',
      limitPerRunner: 2,
      onlyRunnerIds: ['dev-a'],
    });
    expect(narrowOverlap.hasAuthoritativeUpdate).toBe(true);
    expect(narrowOverlap.response.threads.find((t) => t.sessionId === 's-a-1')?.title).toBe(
      'Row 1 Updated',
    );
    // Older cached row `s-a-2` was NOT pruned by the narrower overlap!
    expect(aggOverlap.getCachedSnapshot('active', 'dev-a').map((t) => t.sessionId)).toEqual([
      's-a-new',
      's-a-1',
      's-a-2',
    ]);
    resolveShowOlder([
      { id: 's-a-1', title: 'Row 1', updatedAt: 10_000, createdAt: 9_000 },
      { id: 's-a-2', title: 'Older Row 2', updatedAt: 8_000, createdAt: 7_000 },
      { id: 's-a-3', title: 'Older Row 3', updatedAt: 6_000, createdAt: 5_000 },
    ]);
    const wideRes = await wideInFlight;
    expect(wideRes.hasAuthoritativeUpdate).toBe(true);
    // Older wider read merged extra older rows WITHOUT clobbering fresher fields OR deleting newer tasks!
    expect(aggOverlap.getCachedSnapshot('active', 'dev-a').map((t) => t.sessionId)).toEqual([
      's-a-new',
      's-a-1',
      's-a-2',
      's-a-3',
    ]);
    expect(
      aggOverlap.getCachedSnapshot('active', 'dev-a').find((t) => t.sessionId === 's-a-1')?.title,
    ).toBe('Row 1 Updated');

    // A narrower read (80 rows) must NOT discard an in-flight wider 200-row Show Older response,
    // and once a 200-row page is cached, subsequent 80-row retries reconcile at effectiveLimit 200
    // so deleted/unpinned tasks are pruned cleanly.
    let resolveInFlightWide!: (rows: Array<Record<string, unknown>>) => void;
    const inFlightWidePromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveInFlightWide = resolve;
    });
    const aggFresh = new BrowserThreadAggregator(controller, () => nowMs);
    invokeMock.mockImplementation(async () => []);
    await aggFresh.syncAllDetailed({ status: 'active', limitPerRunner: 80 });
    let wideCallCount = 0;
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        wideCallCount += 1;
        if (wideCallCount === 1) {
          return inFlightWidePromise;
        }
        return [{ id: 's-a-1', title: 'Row 1 Updated', updatedAt: 11_000, createdAt: 9_000 }];
      }
      return [];
    });
    const inFlightWide = aggFresh.syncAllDetailed({ status: 'active', limitPerRunner: 200 });
    await Promise.resolve();
    await aggFresh.syncAllDetailed({ status: 'active', limitPerRunner: 80, onlyRunnerIds: ['dev-a'] });
    resolveInFlightWide([
      { id: 's-a-1', title: 'Row 1 Old', updatedAt: 10_000, createdAt: 9_000 },
      { id: 's-a-older', title: 'Restored Older', updatedAt: 4_000, createdAt: 4_000 },
    ]);
    const inFlightWideRes = await inFlightWide;
    expect(inFlightWideRes.authoritativeRunnerIds).toContain('dev-a');
    expect(
      aggFresh.getCachedSnapshot('active', 'dev-a').some((t) => t.sessionId === 's-a-older'),
    ).toBe(true);

    // Completing an archived read while an active wide read is still in flight must NOT clear
    // deletion sequence records for an unpinned/removed active task.
    let resolvePinnedWide!: (rows: Array<Record<string, unknown>>) => void;
    const pinnedWidePromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolvePinnedWide = resolve;
    });
    const aggPinned = new BrowserThreadAggregator(controller, () => nowMs);
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        return [
          {
            id: 's-pin-removed',
            title: 'Pinned Then Deleted',
            pinnedAt: '2026-12-01T00:00:00Z',
            updatedAt: 9_000,
            createdAt: 8_000,
          },
        ];
      }
      return [];
    });
    await aggPinned.syncAllDetailed({ status: 'active', limitPerRunner: 80 });
    let pinnedCall = 0;
    invokeMock.mockImplementation(async (deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        if (args?.[1] === 'archived') return [];
        pinnedCall += 1;
        if (pinnedCall === 1) return pinnedWidePromise;
        return [{ id: 's-other', title: 'Other', updatedAt: 10_000, createdAt: 9_000 }];
      }
      return [];
    });
    const activeWide = aggPinned.syncAllDetailed({ status: 'active', limitPerRunner: 200 });
    await Promise.resolve();
    await aggPinned.syncAllDetailed({ status: 'active', limitPerRunner: 80, onlyRunnerIds: ['dev-a'] });
    await aggPinned.syncAllDetailed({ status: 'archived', limitPerRunner: 80, onlyRunnerIds: ['dev-a'] });
    resolvePinnedWide([
      {
        id: 's-pin-removed',
        title: 'Pinned Then Deleted',
        pinnedAt: '2026-12-01T00:00:00Z',
        updatedAt: 9_000,
        createdAt: 8_000,
      },
    ]);
    await activeWide;
    expect(aggPinned.getCachedSnapshot('active', 'dev-a').map((t) => t.sessionId)).toEqual([
      's-other',
    ]);

    // Re-seed 4 rows (including 1 pinned row) at limit 200, then verify that a subsequent 80-row
    // retry reconciles at the cached 200-row width (`effectiveLimit = 200`) so deleted/unpinned
    // tasks are pruned cleanly while keeping remaining rows intact.
    let seenRetryLimits: number[] = [];
    invokeMock.mockImplementation(async (deviceId: string, channel: string, args?: unknown[]) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        seenRetryLimits.push(args?.[0] as number);
        if (seenRetryLimits.length === 1) {
          return [
            { id: 's-a-new', title: 'Brand New Task', updatedAt: 12_000, createdAt: 12_000 },
            { id: 's-a-1', title: 'Row 1 Updated', updatedAt: 11_000, createdAt: 9_000 },
            { id: 's-a-2', title: 'Older Row 2', updatedAt: 8_000, createdAt: 7_000 },
            {
              id: 's-a-pin',
              title: 'Unpinned Later',
              pinnedAt: '2026-12-01T00:00:00Z',
              updatedAt: 5_000,
              createdAt: 4_000,
            },
          ];
        }
        return [
          { id: 's-a-new', title: 'Brand New Task', updatedAt: 12_000, createdAt: 12_000 },
          { id: 's-a-1', title: 'Row 1 Updated', updatedAt: 11_000, createdAt: 9_000 },
        ];
      }
      return [];
    });
    await agg.syncAllDetailed({ status: 'active', limitPerRunner: 200, onlyRunnerIds: ['dev-a'] });
    const afterWideRetry = await agg.syncAllDetailed({
      status: 'active',
      limitPerRunner: 80,
      onlyRunnerIds: ['dev-a'],
    });
    expect(afterWideRetry.hasAuthoritativeUpdate).toBe(true);
    expect(seenRetryLimits).toEqual([200, 200]);
    expect(agg.getCachedSnapshot('active', 'dev-a').map((t) => t.sessionId)).toEqual([
      's-a-new',
      's-a-1',
    ]);

    // If an older read succeeds while a newer wider read times out, the older valid response MUST
    // still commit instead of being discarded by a failed newer request.
    let resolveOlderOk!: (rows: Array<Record<string, unknown>>) => void;
    const olderOkPromise = new Promise<Array<Record<string, unknown>>>((resolve) => {
      resolveOlderOk = resolve;
    });
    let failNextCall = false;
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        if (!failNextCall) {
          failNextCall = true;
          return olderOkPromise;
        }
        throw Object.assign(new Error('no invoke-result within 12000ms'), { code: 'INVOKE_TIMEOUT' });
      }
      return [];
    });
    const olderPending = agg.syncAllDetailed({
      status: 'active',
      limitPerRunner: 80,
      onlyRunnerIds: ['dev-a'],
    });
    const newerFailed = await agg.syncAllDetailed({
      status: 'active',
      limitPerRunner: 200,
      onlyRunnerIds: ['dev-a'],
      force: true,
    });
    expect(newerFailed.response.errors).toHaveLength(1);
    resolveOlderOk([{ id: 's-a-valid', title: 'Valid Older', updatedAt: 14_000, createdAt: 14_000 }]);
    const olderResolved = await olderPending;
    expect(olderResolved.hasAuthoritativeUpdate).toBe(true);
    expect(agg.getCachedSnapshot('active', 'dev-a').map((t) => t.sessionId)).toEqual(['s-a-valid']);

    // Seed dev-c online in cache via complete directory, then let a partial directory refresh
    // invalidate cached completeness, and verify a targeted retry reloads the directory AND
    // preserves dev-c's cached online state even if the reloaded directory is still partial.
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-c') {
        return [{ id: 's-c-live', title: 'Live C', updatedAt: 12_000, createdAt: 11_000 }];
      }
      if (channel === 'local-db:sessions:list' && deviceId === 'dev-a') {
        return [{ id: 's-a-1', title: 'Row 1 Updated', updatedAt: 11_000, createdAt: 9_000 }];
      }
      return [];
    });
    const partialRoster = attachDeviceListSnapshotMeta([runners[0]!], {
      directoryConfirmed: true,
      allDirectoriesConfirmed: false,
      presenceEpoch: 20,
    });
    listDevicesMock.mockImplementationOnce(async () => runners);
    await agg.syncAllDetailed({ status: 'active' });
    expect(agg.getCachedSnapshot('active', 'dev-c')[0]?.executorOnline).toBe(true);
    const callsBeforePartialDir = listDevicesMock.mock.calls.length;
    // Retry targeting dev-a with a partial directory (e.g. missing from cache -> reloads partialRoster):
    // must reload listDevices() AND preserve sibling dev-c's online flag.
    listDevicesMock.mockImplementationOnce(async () => partialRoster);
    await agg.syncAllDetailed({ status: 'active', onlyRunnerIds: ['dev-a', 'dev-missing'] });
    expect(listDevicesMock).toHaveBeenCalledTimes(callsBeforePartialDir + 1);
    expect(agg.getCachedSnapshot('active', 'dev-c')[0]?.executorOnline).toBe(true);
    // Next targeted retry sees cached snapshot is partial (`directoryComplete: false`) so it reloads too.
    listDevicesMock.mockImplementationOnce(async () => runners);
    await agg.syncAllDetailed({ status: 'active', onlyRunnerIds: ['dev-a'] });
    expect(listDevicesMock).toHaveBeenCalledTimes(callsBeforePartialDir + 2);
  });

  // Test value:
  // - Production entry & observable result: `BrowserThreadAggregator.syncAll` + `applyRemotePush` preserve `orcaLeadSessionId`, `orcaRemoteLead`, and live `orcaRole` patches.
  // - Rule basis: Orca Lead/Worker sidebar hiding and instant UI updates when collaboration starts or stops.
  // - Coverage gap: `threads.ts` previously dropped `orcaLeadSessionId`/`orcaRemoteLead` and ignored `orcaRole` in `local-db:sessions:patched`.
  // - Minimal failing input: `sessions:list` row with `orcaRole: 'worker'`, `orcaLeadSessionId`, and `orcaRemoteLead`, followed by a `local-db:sessions:patched` `orcaRole: 'lead'` patch.
  // - Tier: unit
  it('parses orcaLeadSessionId / orcaRemoteLead and applies live orcaRole patches', async () => {
    const runners: RunnerDevice[] = [
      {
        deviceId: 'dev-1',
        name: 'Mac Studio',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.20.0',
        lastSeenAt: 10_000,
        transport: 'agent-net',
        path: 'p2p-direct',
        rttMs: 12,
        linked: true,
        isSelf: false,
      },
    ];
    const controller = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 'lead-1', title: 'Lead', updatedAt: 5_000, createdAt: 4_000, orcaRole: null },
            {
              id: 'w-local',
              title: 'Worker',
              updatedAt: 5_100,
              createdAt: 4_100,
              orcaRole: 'worker',
              orcaLeadSessionId: 'lead-1',
            },
            {
              id: 'w-remote',
              title: 'Remote Worker',
              updatedAt: 5_200,
              createdAt: 4_200,
              orcaRemoteLead: {
                leadDeviceId: 'dev-2',
                leadDeviceName: 'Linux Box',
                leadSessionId: 'lead-remote',
                workerLabel: 'dev',
              },
            },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller);
    const res = await agg.syncAll('active', 80);

    const localW = res.threads.find((t) => t.sessionId === 'w-local');
    const remoteW = res.threads.find((t) => t.sessionId === 'w-remote');
    expect(localW?.orcaRole).toBe('worker');
    expect(localW?.orcaLeadSessionId).toBe('lead-1');
    expect(remoteW?.orcaRemoteLead).toEqual({
      leadDeviceId: 'dev-2',
      leadDeviceName: 'Linux Box',
      leadSessionId: 'lead-remote',
      leadTitle: null,
      workerLabel: 'dev',
      releasedAt: null,
    });

    const changed = agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 'lead-1',
      patch: { orcaRole: 'lead' },
    });
    expect(changed).toBe(true);
    expect(agg.getCachedThread('dev-1::lead-1')?.orcaRole).toBe('lead');
  });

  it('records the follow-up history cutoff only from a host creation time', async () => {
    const controller = {
      listDevices: vi.fn(async () => [makeRunner('dev-1', 'Mac Studio')]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 'follow-up',
              title: 'Follow-up',
              source: 'desktop',
              sideChatPromoted: true,
              updatedAt: 9_000_000_000_000,
              createdAt: 8_000_000_000_000,
            },
            {
              id: 'follow-up-undated',
              title: 'Undated follow-up',
              source: 'desktop',
              sideChatPromoted: true,
              updatedAt: 9_000_000_000_000,
            },
            {
              id: 'ordinary',
              title: 'Ordinary',
              source: 'desktop',
              updatedAt: 9_000_000_000_000,
              createdAt: 8_000_000_000_000,
            },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller);
    const res = await agg.syncAll('active', 80);
    const byId = (id: string) => res.threads.find((t) => t.sessionId === id);
    expect(byId('follow-up')?.sideChatCreatedAt).toBe(8_000_000_000_000);
    expect(byId('follow-up-undated')?.createdAt).toBe(9_000_000_000_000);
    expect(byId('follow-up-undated')?.sideChatCreatedAt).toBeUndefined();
    expect(byId('ordinary')?.sideChatCreatedAt).toBeUndefined();
  });

  // Basis: Production 2026-12-05T21:23:34.740Z SYNC_LINK_CLOSED (93625b1dfa, hidden Chrome leader,
  // heartbeat:30s, durationMs=187763): when OS sleep occurs while `listDevices()` is in flight,
  // `suspendWakeEpoch` advances before the per-runner loop baselines `suspendEpochBeforeOp`,
  // causing subsequent `ensureLink`/`invoke` calls on dying pre-sleep links to report false-positive
  // `SYNC_LINK_CLOSED` and poison `runnerBackoff`.
  // Coverage gap: Prior suspend-interruption tests only advanced `suspendWakeEpoch` during
  // `ensureLink`/`invoke`, never while `listDevices()` itself was pending.
  it('short-circuits as interruptedBySuspend when suspendWakeEpoch advances during listDevices()', async () => {
    const devA: RunnerDevice = {
      deviceId: 'dev-a',
      name: 'Mac Studio',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.151',
      lastSeenAt: 1000,
    };
    const devB: RunnerDevice = {
      deviceId: 'dev-b',
      name: 'Mac Mini',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.151',
      lastSeenAt: 1000,
    };

    let suspendEpoch = 0;
    let pendingWakeOnCheck = false;
    let sleepDuringList = false;
    let listReturnsEmptyOnSleep = false;
    let devBShouldFail = true;
    let ensureLinkShouldFail = false;
    let nowMs = 10_000;
    let controllerDirSeq = 0;
    let controllerDirSnapshot: {
      seq: number;
      runners: RunnerDevice[];
      directoryConfirmed: boolean;
      directoryComplete: boolean;
      presenceEpoch: number;
      suspendWakeEpoch: number;
    } | null = null;
    const newerOnlinePresenceByDevice = new Map<string, number>();

    const listDevicesMock = vi.fn(async () => {
      const seq = ++controllerDirSeq;
      if (sleepDuringList) {
        sleepDuringList = false;
        suspendEpoch += 1;
        if (listReturnsEmptyOnSleep) {
          // Simulate controller clearing its directory cache on double-backend failure.
          controllerDirSnapshot = null;
          return attachDeviceListSnapshotMeta([], {
            seq,
            directoryConfirmed: false,
            allDirectoriesConfirmed: false,
            presenceEpoch: 2,
          });
        }
        // Simulate controller replacing its directory cache with a partial single-backend roster.
        controllerDirSnapshot = {
          seq,
          runners: [devA],
          directoryConfirmed: true,
          directoryComplete: false,
          presenceEpoch: 2,
          suspendWakeEpoch: suspendEpoch,
        };
        return attachDeviceListSnapshotMeta([devA], {
          seq,
          directoryConfirmed: true,
          allDirectoriesConfirmed: false,
          presenceEpoch: 2,
        });
      }
      controllerDirSnapshot = {
        seq,
        runners: [devA, devB],
        directoryConfirmed: true,
        directoryComplete: true,
        presenceEpoch: 1,
        suspendWakeEpoch: suspendEpoch,
      };
      return attachDeviceListSnapshotMeta([devA, devB], {
        seq,
        directoryConfirmed: true,
        allDirectoriesConfirmed: true,
        presenceEpoch: 1,
      });
    });

    const ensureLinkMock = vi.fn(async () => {
      if (ensureLinkShouldFail) {
        throw Object.assign(new Error('Control link closed'), { code: 'LINK_NOT_OPEN' });
      }
    });
    const invokeMock = vi.fn(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        if (deviceId === 'dev-b' && devBShouldFail) {
          throw Object.assign(new Error('Real timeout'), { code: 'INVOKE_TIMEOUT' });
        }
        return [{ id: `s-${deviceId}`, title: `From ${deviceId}`, updatedAt: 5_000, createdAt: 4_000 }];
      }
      return [];
    });

    const controller: ThreadControllerPort = {
      listDevices: listDevicesMock,
      hasNewerOnlinePresence: (deviceId, sinceEpoch) =>
        (newerOnlinePresenceByDevice.get(deviceId) ?? 0) > sinceEpoch,
      getLatestDirectorySnapshot: () =>
        controllerDirSnapshot
          ? {
              ...controllerDirSnapshot,
              runners: controllerDirSnapshot.runners.map((r) => ({ ...r })),
            }
          : null,
      getSuspendWakeEpoch: () => suspendEpoch,
      checkSuspendWake: () => {
        if (pendingWakeOnCheck) {
          pendingWakeOnCheck = false;
          suspendEpoch += 1;
        }
        return suspendEpoch;
      },
      ensureLink: ensureLinkMock,
      subscribe: vi.fn(async () => undefined),
      invoke: invokeMock,
    };

    const agg = new BrowserThreadAggregator(controller, () => nowMs);

    // 1. Cold-start forced full sync interrupted during `listDevices()` with an empty unconfirmed
    // roster and no prior cached roster/backoff must preserve global forced freshness until a
    // usable directory identifies online runners.
    sleepDuringList = true;
    listReturnsEmptyOnSleep = true;
    const coldForcedInterrupted = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(coldForcedInterrupted.response.interruptedBySuspend).toBe(true);
    expect(coldForcedInterrupted.response.errors).toEqual([]);
    expect(coldForcedInterrupted.response.runners).toEqual([]);
    expect(ensureLinkMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();

    // Non-forced follow-up discovers [dev-a, dev-b]: both receive forced freshness (`fresh: true`
    // + metadata fetch), dev-a succeeds, and dev-b records its real cooldown failure.
    const seeded = await agg.syncAllDetailed({ status: 'active' });
    expect(seeded.response.threads.map((t) => t.sessionId)).toEqual(['s-dev-a']);
    expect(seeded.response.errors.map((e) => e.executorId)).toEqual(['dev-b']);
    const devASeededCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-a' && channel === 'local-db:sessions:list',
    );
    expect(devASeededCall?.[2]).toEqual([80, 'active', { includePinned: true, fresh: true }]);
    expect(
      invokeMock.mock.calls.some(
        ([deviceId, channel]) => deviceId === 'dev-a' && channel === 'local-db:bots:list',
      ),
    ).toBe(true);
    ensureLinkMock.mockClear();
    invokeMock.mockClear();

    // 2. Non-forced heartbeat spans OS sleep inside `listDevices()` (controller replaces cache with
    // partial `[devA]`): must short-circuit before `ensureLink`/`invoke`, emit zero errors, and
    // preserve the pre-read `[devA, devB]` roster rather than adopting the interrupted partial list.
    sleepDuringList = true;
    listReturnsEmptyOnSleep = false;
    ensureLinkShouldFail = true;
    const interrupted = await agg.syncAllDetailed({ status: 'active' });
    expect(interrupted.response.interruptedBySuspend).toBe(true);
    expect(interrupted.response.interruptedRunnerIds).toBeUndefined();
    expect(interrupted.response.errors).toEqual([]);
    expect(interrupted.response.directoryConfirmed).toBe(false);
    expect(interrupted.response.directoryComplete).toBe(false);
    expect(interrupted.hasAuthoritativeUpdate).toBe(false);
    expect(interrupted.response.runners.map((r) => r.deviceId)).toEqual(['dev-a', 'dev-b']);
    expect(interrupted.response.threads.map((t) => t.sessionId)).toEqual(['s-dev-a']);
    expect(interrupted.response.unhealthyRunners?.map((e) => e.executorId)).toEqual(['dev-b']);
    expect(ensureLinkMock).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalled();

    // Also preserve the pre-read roster when the interrupted `listDevices()` cleared the controller
    // cache (double-backend failure), and adopt a strictly newer separate read if one superseded it.
    controllerDirSnapshot = {
      seq: ++controllerDirSeq,
      runners: [devA, devB],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 1,
      suspendWakeEpoch: suspendEpoch,
    };
    sleepDuringList = true;
    listReturnsEmptyOnSleep = true;
    const interruptedCleared = await agg.syncAllDetailed({ status: 'active' });
    expect(interruptedCleared.response.interruptedBySuspend).toBe(true);
    expect(interruptedCleared.response.runners.map((r) => r.deviceId)).toEqual(['dev-a', 'dev-b']);

    const devC: RunnerDevice = { ...devB, deviceId: 'dev-c', name: 'Mac Pro' };
    controllerDirSnapshot = {
      seq: ++controllerDirSeq,
      runners: [devA, devB],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 1,
      suspendWakeEpoch: suspendEpoch,
    };
    listDevicesMock.mockImplementationOnce(async () => {
      const olderSeq = ++controllerDirSeq;
      suspendEpoch += 1;
      // Separate newer post-wake directory read finishes before this interrupted read resolves.
      controllerDirSnapshot = {
        seq: ++controllerDirSeq,
        runners: [devA, devB, devC],
        directoryConfirmed: true,
        directoryComplete: true,
        presenceEpoch: 3,
        suspendWakeEpoch: suspendEpoch,
      };
      return attachDeviceListSnapshotMeta([devA], {
        seq: olderSeq,
        directoryConfirmed: false,
        allDirectoriesConfirmed: false,
        presenceEpoch: 2,
      });
    });
    const supersededInterrupted = await agg.syncAllDetailed({ status: 'active' });
    expect(supersededInterrupted.response.interruptedBySuspend).toBe(true);
    expect(supersededInterrupted.response.runners.map((r) => r.deviceId)).toEqual([
      'dev-a',
      'dev-b',
      'dev-c',
    ]);

    // Confirmed cached directory must still be intact for targeted retries (no extra listDevices).
    const callsBeforeTargeted = listDevicesMock.mock.calls.length;
    ensureLinkShouldFail = false;
    await agg.syncAllDetailed({ status: 'active', onlyRunnerIds: ['dev-a'] });
    expect(listDevicesMock).toHaveBeenCalledTimes(callsBeforeTargeted);

    // 3. Forced Active sync interrupted during `listDevices()` preserves forced freshness for
    // Active while leaving dev-b's shared cooldown intact for an ordinary Archived sync.
    sleepDuringList = true;
    listReturnsEmptyOnSleep = true;
    invokeMock.mockClear();
    const forcedInterrupted = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(forcedInterrupted.response.interruptedBySuspend).toBe(true);
    expect(forcedInterrupted.response.errors).toEqual([]);
    expect(invokeMock).not.toHaveBeenCalled();

    // Ordinary Archived sync before Active retries must still honor dev-b's cooldown.
    const archivedWhileActiveForcePending = await agg.syncAllDetailed({ status: 'archived' });
    expect(archivedWhileActiveForcePending.response.unhealthyRunners?.map((e) => e.executorId)).toEqual([
      'dev-b',
    ]);
    expect(invokeMock.mock.calls.some(([deviceId]) => deviceId === 'dev-b')).toBe(false);
    invokeMock.mockClear();

    // Follow-up non-forced Active sync retries dev-b immediately via its pending Active force
    // key with `fresh: true` + metadata.
    devBShouldFail = false;
    const followUp = await agg.syncAllDetailed({ status: 'active' });
    expect(followUp.response.interruptedBySuspend).toBeUndefined();
    expect(followUp.response.errors).toEqual([]);
    const devBListCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-b' && channel === 'local-db:sessions:list',
    );
    expect(devBListCall?.[2]).toEqual([80, 'active', { includePinned: true, fresh: true }]);
    expect(
      invokeMock.mock.calls.some(
        ([deviceId, channel]) => deviceId === 'dev-b' && channel === 'local-db:bots:list',
      ),
    ).toBe(true);

    // 4. Targeted `onlyRunnerIds` forced to call `listDevices()` (target missing from cached dir)
    // and interrupted during `listDevices()` carries scoped `interruptedRunnerIds`.
    sleepDuringList = true;
    listReturnsEmptyOnSleep = false;
    const targetedInterrupted = await agg.syncAllDetailed({
      status: 'active',
      onlyRunnerIds: ['dev-d'],
    });
    expect(targetedInterrupted.response.interruptedBySuspend).toBe(true);
    expect(targetedInterrupted.response.interruptedRunnerIds).toEqual(['dev-d']);

    // 5. Non-regression: when a wake was already pending BEFORE `syncAllDetailed()` started
    // (detected by initial `checkSuspendWake()`), the post-wake sync runs normally and reports
    // genuine post-wake `LINK_NOT_OPEN` failures.
    pendingWakeOnCheck = true;
    ensureLinkShouldFail = true;
    const postWakeSync = await agg.syncAllDetailed({ status: 'active', force: true });
    expect(postWakeSync.response.interruptedBySuspend).toBeUndefined();
    expect(postWakeSync.response.errors.map((e) => e.errorCode)).toEqual([
      'LINK_NOT_OPEN',
      'LINK_NOT_OPEN',
    ]);

    // 6a. Overlapping pre-wake read (`suspendWakeEpoch < postWakeEpoch`) confirming an empty roster
    // must NOT mark cached threads offline as post-wake absence.
    const preReadSeq = ++controllerDirSeq;
    const preSleepEpoch = suspendEpoch;
    controllerDirSnapshot = {
      seq: preReadSeq,
      runners: [devA],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 4,
      suspendWakeEpoch: preSleepEpoch,
    };
    const earlierOverlappingSeq = ++controllerDirSeq;
    listDevicesMock.mockImplementationOnce(async () => {
      const mySeq = ++controllerDirSeq;
      // Earlier read finished BEFORE sleep (preSleepEpoch), then sleep occurs.
      controllerDirSnapshot = {
        seq: earlierOverlappingSeq,
        runners: [],
        directoryConfirmed: true,
        directoryComplete: true,
        presenceEpoch: 5,
        suspendWakeEpoch: preSleepEpoch,
      };
      suspendEpoch += 1;
      return attachDeviceListSnapshotMeta([devA], {
        seq: mySeq,
        directoryConfirmed: false,
        allDirectoriesConfirmed: false,
        presenceEpoch: 4,
      });
    });
    const preWakeEmptySuperseded = await agg.syncAllDetailed({ status: 'active' });
    expect(preWakeEmptySuperseded.response.interruptedBySuspend).toBe(true);
    expect(preWakeEmptySuperseded.response.directoryConfirmed).toBe(false);
    expect(preWakeEmptySuperseded.response.threads.some((t) => t.executorOnline)).toBe(true);

    // 6b. Post-wake complete read (`suspendWakeEpoch === postWakeEpoch`) confirming an empty roster
    // DOES reconcile cached threads offline unless newer live presence arrived for that runner.
    controllerDirSnapshot = {
      seq: ++controllerDirSeq,
      runners: [devA],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 4,
      suspendWakeEpoch: suspendEpoch,
    };
    listDevicesMock.mockImplementationOnce(async () => {
      const mySeq = ++controllerDirSeq;
      suspendEpoch += 1;
      controllerDirSnapshot = {
        seq: ++controllerDirSeq,
        runners: [],
        directoryConfirmed: true,
        directoryComplete: true,
        presenceEpoch: 5,
        suspendWakeEpoch: suspendEpoch,
      };
      return attachDeviceListSnapshotMeta([devA], {
        seq: mySeq,
        directoryConfirmed: false,
        allDirectoriesConfirmed: false,
        presenceEpoch: 4,
      });
    });
    newerOnlinePresenceByDevice.set('dev-a', 6);
    const newerPresencePreserved = await agg.syncAllDetailed({ status: 'active' });
    expect(newerPresencePreserved.response.interruptedBySuspend).toBe(true);
    expect(newerPresencePreserved.response.runners.map((r) => r.deviceId)).toEqual(['dev-a']);
    expect(newerPresencePreserved.response.runners[0]?.online).toBe(true);
    expect(
      newerPresencePreserved.response.threads.find((t) => t.executorId === 'dev-a')?.executorOnline,
    ).toBe(true);
    newerOnlinePresenceByDevice.clear();

    controllerDirSnapshot = {
      seq: ++controllerDirSeq,
      runners: [devA],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 4,
      suspendWakeEpoch: suspendEpoch,
    };
    listDevicesMock.mockImplementationOnce(async () => {
      const mySeq = ++controllerDirSeq;
      suspendEpoch += 1;
      controllerDirSnapshot = {
        seq: ++controllerDirSeq,
        runners: [],
        directoryConfirmed: true,
        directoryComplete: true,
        presenceEpoch: 5,
        suspendWakeEpoch: suspendEpoch,
      };
      return attachDeviceListSnapshotMeta([devA], {
        seq: mySeq,
        directoryConfirmed: false,
        allDirectoriesConfirmed: false,
        presenceEpoch: 4,
      });
    });
    const emptySuperseded = await agg.syncAllDetailed({ status: 'active' });
    expect(emptySuperseded.response.interruptedBySuspend).toBe(true);
    expect(emptySuperseded.response.directoryConfirmed).toBe(true);
    expect(emptySuperseded.response.runners).toEqual([]);
    expect(emptySuperseded.response.threads.every((t) => !t.executorOnline && !t.running)).toBe(true);

    // 7. Partial directory after a cold-start interrupted global forced sync applies `fresh: true`
    // to discovered `dev-a`, keeps deferred force for omitted `dev-b`, honors `dev-a`'s cooldown
    // if `dev-a` genuinely fails on a targeted pass, and applies `fresh: true` to `dev-b` (without
    // re-forcing `dev-a`) once a complete directory arrives.
    agg.clear();
    controllerDirSnapshot = null;
    ensureLinkShouldFail = false;
    let failDevAOnce = false;
    invokeMock.mockImplementation(async (deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        if (deviceId === 'dev-a' && failDevAOnce) {
          throw Object.assign(new Error('Post-wake timeout'), { code: 'INVOKE_TIMEOUT' });
        }
        return [{ id: `s-${deviceId}`, title: `From ${deviceId}`, updatedAt: 5_000, createdAt: 4_000 }];
      }
      return [];
    });
    sleepDuringList = true;
    listReturnsEmptyOnSleep = true;
    await agg.syncAllDetailed({ status: 'active', force: true });

    // Partial directory (`directoryComplete: false`) exposes only `dev-a`; `dev-a` gets `fresh: true`
    // once and fails -> enters cooldown.
    failDevAOnce = true;
    listDevicesMock.mockImplementationOnce(async () => {
      const seq = ++controllerDirSeq;
      controllerDirSnapshot = {
        seq,
        runners: [devA],
        directoryConfirmed: true,
        directoryComplete: false,
        presenceEpoch: 6,
        suspendWakeEpoch: suspendEpoch,
      };
      return attachDeviceListSnapshotMeta([devA], {
        seq,
        directoryConfirmed: true,
        allDirectoriesConfirmed: false,
        presenceEpoch: 6,
      });
    });
    invokeMock.mockClear();
    const partialAfterGlobalForce = await agg.syncAllDetailed({ status: 'active' });
    expect(partialAfterGlobalForce.response.errors.map((e) => e.executorId)).toEqual(['dev-a']);
    const devAPartialCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-a' && channel === 'local-db:sessions:list',
    );
    expect(devAPartialCall?.[2]).toEqual([80, 'active', { includePinned: true, fresh: true }]);

    // Targeted retry for `dev-a` must honor `dev-a`'s new cooldown instead of reapplying the
    // still-pending wildcard force.
    invokeMock.mockClear();
    listDevicesMock.mockImplementationOnce(async () => {
      const seq = ++controllerDirSeq;
      return attachDeviceListSnapshotMeta([devA], {
        seq,
        directoryConfirmed: true,
        allDirectoriesConfirmed: false,
        presenceEpoch: 6,
      });
    });
    const cooldownRespected = await agg.syncAllDetailed({
      status: 'active',
      onlyRunnerIds: ['dev-a'],
    });
    expect(invokeMock).not.toHaveBeenCalled();
    expect(cooldownRespected.response.unhealthyRunners?.map((e) => e.executorId)).toEqual(['dev-a']);

    // Complete directory arrives with `[devA, devB]`: `dev-b` gets `fresh: true` + metadata while
    // `dev-a` remains in cooldown, and the wildcard force is now consumed.
    invokeMock.mockClear();
    const completeAfterPartial = await agg.syncAllDetailed({ status: 'active' });
    expect(completeAfterPartial.response.errors).toEqual([]);
    expect(invokeMock.mock.calls.some(([deviceId]) => deviceId === 'dev-a')).toBe(false);
    const devBCompleteCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-b' && channel === 'local-db:sessions:list',
    );
    expect(devBCompleteCall?.[2]).toEqual([80, 'active', { includePinned: true, fresh: true }]);

    // 8. Executor-scoped forced sync (`executorId: 'dev-b'`) interrupted before `dev-b` is
    // discovered is honored by a subsequent all-runner sync (`executorId: null`).
    agg.clear();
    controllerDirSnapshot = null;
    failDevAOnce = false;
    sleepDuringList = true;
    listReturnsEmptyOnSleep = true;
    const scopedForcedInterrupted = await agg.syncAllDetailed({
      status: 'active',
      executorId: 'dev-b',
      force: true,
    });
    expect(scopedForcedInterrupted.response.interruptedBySuspend).toBe(true);
    expect(scopedForcedInterrupted.response.interruptedRunnerIds).toEqual(['dev-b']);
    invokeMock.mockClear();
    const allRunnerFollowUp = await agg.syncAllDetailed({ status: 'active' });
    expect(allRunnerFollowUp.response.errors).toEqual([]);
    const devAPlainCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-a' && channel === 'local-db:sessions:list',
    );
    const devBScopedForcedCall = invokeMock.mock.calls.find(
      ([deviceId, channel]) => deviceId === 'dev-b' && channel === 'local-db:sessions:list',
    );
    expect(devAPlainCall?.[2]).toEqual([80, 'active', { includePinned: true }]);
    expect(devBScopedForcedCall?.[2]).toEqual([80, 'active', { includePinned: true, fresh: true }]);
  });

  it('cancels in-flight syncs on leader demotion without emitting LINK_NOT_OPEN, poisoning backoff, or wiping caches', async () => {
    const devA: RunnerDevice = {
      deviceId: 'dev-a',
      name: 'Mac Studio',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.167',
      lastSeenAt: 1000,
    };
    let now = 50_000;
    let rejectEnsureLink: ((err: Error) => void) | null = null;
    let rejectListDevices: ((err: Error) => void) | null = null;
    let mode: 'ok' | 'hang-link' | 'hang-list' = 'ok';

    const listDevicesMock = vi.fn(async () => {
      if (mode === 'hang-list') {
        return new Promise<RunnerDevice[]>((_resolve, reject) => {
          rejectListDevices = reject;
        });
      }
      return [devA];
    });
    const ensureLinkMock = vi.fn(async () => {
      if (mode === 'hang-link') {
        return new Promise<void>((_resolve, reject) => {
          rejectEnsureLink = reject;
        });
      }
    });
    const invokeMock = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        return [{ id: 'sess-1', title: 'Initial Thread', updatedAt: now, createdAt: now - 1000 }];
      }
      return [];
    });

    const controller: ThreadControllerPort = {
      listDevices: listDevicesMock,
      ensureLink: ensureLinkMock,
      subscribe: vi.fn(async () => undefined),
      invoke: invokeMock,
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const initial = await agg.syncAllDetailed({ status: 'active' });
    expect(initial.response.threads).toHaveLength(1);
    expect(initial.response.errors).toEqual([]);

    mode = 'hang-link';
    const demotedSync = agg.syncAllDetailed({ status: 'active', force: true });
    await vi.waitFor(() => {
      expect(rejectEnsureLink).not.toBeNull();
    });
    agg.cancelInFlightSyncs();
    rejectEnsureLink!(
      Object.assign(new Error('Control link attempt superseded or closed'), { code: 'LINK_NOT_OPEN' }),
    );
    const demotedResult = await demotedSync;
    expect(demotedResult.hasAuthoritativeUpdate).toBe(false);
    expect(demotedResult.authoritativeRunnerIds).toEqual([]);
    expect(demotedResult.response.cancelled).toBe(true);
    expect(demotedResult.response.runnersUnresolved).toBe(true);
    expect(demotedResult.response.errors).toEqual([]);
    expect(demotedResult.response.unhealthyRunners).toEqual([]);
    expect(demotedResult.response.threads.map((t) => t.sessionId)).toEqual(['sess-1']);
    expect(demotedResult.response.runners.map((r) => r.deviceId)).toEqual(['dev-a']);

    mode = 'ok';
    now += 1_000;
    invokeMock.mockClear();
    const afterRePromotion = await agg.syncAllDetailed({ status: 'active' });
    expect(afterRePromotion.response.cancelled).toBeUndefined();
    expect(afterRePromotion.response.errors).toEqual([]);
    expect(invokeMock).toHaveBeenCalledWith(
      'dev-a',
      'local-db:sessions:list',
      [80, 'active', { includePinned: true }],
    );

    mode = 'hang-list';
    const listDemotedSync = agg.syncAllDetailed({ status: 'active', force: true });
    await vi.waitFor(() => {
      expect(rejectListDevices).not.toBeNull();
    });
    agg.cancelInFlightSyncs();
    const listDemotedResult = await listDemotedSync;
    expect(listDemotedResult.response.cancelled).toBe(true);
    expect(listDemotedResult.response.runnersUnresolved).toBe(true);
    expect(listDemotedResult.response.errors).toEqual([]);
    expect(listDemotedResult.response.threads.map((t) => t.sessionId)).toEqual(['sess-1']);
    rejectListDevices!(Object.assign(new Error('Controller stopped'), { code: 'CONTROLLER_NOT_STARTED' }));
    await Promise.resolve();
  });

  it('returns an empty cancelled response after clear() even if another account hydrates before the old sync settles', async () => {
    const devA: RunnerDevice = {
      deviceId: 'dev-a',
      name: 'Account A Mac',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.167',
      lastSeenAt: 1000,
    };
    const devB: RunnerDevice = {
      deviceId: 'dev-b',
      name: 'Account B Mac',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.167',
      lastSeenAt: 2000,
    };
    let resolveListA: ((runners: RunnerDevice[]) => void) | null = null;
    let listCall = 0;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => {
        listCall += 1;
        if (listCall === 1) {
          return new Promise<RunnerDevice[]>((resolve) => {
            resolveListA = resolve;
          });
        }
        return [devB];
      }),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 'sess-b', title: 'Account B Secret', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'local-db:bots:list') {
          return [{ id: 'bot-b', name: 'Buddy B', canonicalSessionId: 'sess-b', sessionIds: ['sess-b'] }];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    const accountASync = agg.syncAllDetailed({ status: 'active' });
    await vi.waitFor(() => {
      expect(resolveListA).not.toBeNull();
    });

    agg.clear();
    const accountBSync = await agg.syncAllDetailed({ status: 'active' });
    expect(accountBSync.response.threads.map((t) => t.sessionId)).toEqual(['sess-b']);
    expect(accountBSync.response.runners.map((r) => r.deviceId)).toEqual(['dev-b']);
    expect(accountBSync.response.buddies.map((b) => b.botId)).toEqual(['bot-b']);

    resolveListA!([devA]);
    const staleAccountAResult = await accountASync;
    expect(staleAccountAResult.response.cancelled).toBe(true);
    expect(staleAccountAResult.response.cancelledByScopeReset).toBe(true);
    expect(staleAccountAResult.response.runnersUnresolved).toBe(true);
    expect(staleAccountAResult.response.threads).toEqual([]);
    expect(staleAccountAResult.response.buddies).toEqual([]);
    expect(staleAccountAResult.response.runners).toEqual([]);
    expect(staleAccountAResult.response.errors).toEqual([]);
  });

  it('does not mark runner metadata fresh when cancelled during Buddy session hydration', async () => {
    const devA: RunnerDevice = {
      deviceId: 'dev-a',
      name: 'Mac A',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '0.1.167',
      lastSeenAt: 1000,
    };
    let now = 10_000;
    let resolveBuddyGetMany: ((rows: unknown[]) => void) | null = null;
    let firstGetMany = true;
    const invokeMock = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:sessions:list') {
        return [{ id: 'sess-1', title: 'Ordinary Task', updatedAt: 5000, createdAt: 4000 }];
      }
      if (channel === 'local-db:bots:list') {
        return [
          {
            id: 'bot-1',
            name: 'Buddy One',
            canonicalSessionId: 'buddy-sess-1',
            sessionIds: ['buddy-sess-1'],
          },
        ];
      }
      if (channel === 'local-db:sessions:get-many') {
        if (firstGetMany) {
          firstGetMany = false;
          return new Promise<unknown[]>((resolve) => {
            resolveBuddyGetMany = resolve;
          });
        }
        return [
          {
            id: 'buddy-sess-1',
            title: 'Buddy Chat',
            source: 'bot',
            updatedAt: 6000,
            createdAt: 4000,
          },
        ];
      }
      return [];
    });

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [devA]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: invokeMock,
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const cancelledSync = agg.syncAllDetailed({ status: 'active' });
    await vi.waitFor(() => {
      expect(resolveBuddyGetMany).not.toBeNull();
    });

    agg.cancelInFlightSyncs();
    const cancelledRes = await cancelledSync;
    expect(cancelledRes.response.cancelled).toBe(true);
    expect(cancelledRes.response.cancelledByScopeReset).toBeUndefined();
    expect(cancelledRes.response.buddies).toEqual([]);

    resolveBuddyGetMany!([
      {
        id: 'buddy-sess-1',
        title: 'Buddy Chat',
        source: 'bot',
        updatedAt: 6000,
        createdAt: 4000,
      },
    ]);
    await Promise.resolve();

    now += 1_000;
    invokeMock.mockClear();
    const followUp = await agg.syncAllDetailed({ status: 'active' });
    expect(followUp.response.cancelled).toBeUndefined();
    expect(
      invokeMock.mock.calls.some(([, channel]) => channel === 'local-db:bots:list'),
    ).toBe(true);
    expect(followUp.response.buddies.map((b) => b.botId)).toEqual(['bot-1']);
  });
});

describe('BrowserThreadAggregator in-flight maker:list-active activity race', () => {
  function createDeferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  function createHarness(initialSessions: Record<string, unknown>[], initialActive: Record<string, unknown>[]) {
    let sessions = initialSessions;
    let active = initialActive;
    let runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const pendingActive: Array<ReturnType<typeof createDeferred<Record<string, unknown>[]>>> = [];
    let holdActive = false;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return sessions;
        }
        if (channel === 'maker:list-active') {
          if (holdActive) {
            const deferred = createDeferred<Record<string, unknown>[]>();
            pendingActive.push(deferred);
            return deferred.promise;
          }
          return active;
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => 10_000);
    return {
      agg,
      controller,
      pendingActive,
      setSessions: (next: Record<string, unknown>[]) => {
        sessions = next;
      },
      setActive: (next: Record<string, unknown>[]) => {
        active = next;
      },
      setRunners: (next: RunnerDevice[]) => {
        runners = next;
      },
      setHoldActive: (next: boolean) => {
        holdActive = next;
      },
    };
  }

  it('preserves mid-flight completion while applying fresh non-activity session metadata', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Old Title', model: 'model-a', updatedAt: 1000, createdAt: 500 }],
      [{ sessionId: 's1', isTurnRunning: true, activityPhase: 'running' }],
    );
    const seeded = await h.agg.syncAll({ status: 'active' });
    expect(seeded.threads[0]).toMatchObject({
      title: 'Old Title',
      model: 'model-a',
      running: true,
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });

    h.setSessions([
      { id: 's1', title: 'Updated Title', model: 'model-b', updatedAt: 2500, createdAt: 500 },
    ]);
    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'completed',
      attention: false,
    });

    h.pendingActive.shift()!
      .resolve([{ sessionId: 's1', isTurnRunning: true, activityPhase: 'running', pendingInteractionCount: 1 }]);
    const res = await inFlight;
    expect(res.threads[0]).toMatchObject({
      title: 'Updated Title',
      model: 'model-b',
      updatedAt: 2500,
      running: false,
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
  });

  it('preserves mid-flight error push and attention clear against stale maker:list-active', async () => {
    const h = createHarness(
      [
        { id: 's-err', title: 'Error Task', updatedAt: 1000, createdAt: 500 },
        { id: 's-clear-done', title: 'Done Task', updatedAt: 900, createdAt: 500 },
        { id: 's-clear-idle', title: 'Idle Task', updatedAt: 800, createdAt: 500 },
      ],
      [
        { sessionId: 's-err', isTurnRunning: true, activityPhase: 'running' },
        { sessionId: 's-clear-done', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
        { sessionId: 's-clear-idle', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
      ],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-err',
      phase: 'error',
      attention: true,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-clear-done',
      phase: 'completed',
      attention: false,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-clear-idle',
      phase: 'idle',
      attention: false,
    });

    h.pendingActive.shift()!.resolve([
      { sessionId: 's-err', isTurnRunning: true, activityPhase: 'running' },
      { sessionId: 's-clear-done', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
      { sessionId: 's-clear-idle', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
    ]);
    await inFlight;

    expect(h.agg.getCachedThread('dev-1::s-err')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: true,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-clear-done')).toMatchObject({
      running: false,
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
    expect(h.agg.getCachedThread('dev-1::s-clear-idle')).toMatchObject({
      running: false,
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
  });

  it('retains a tracked live interaction when an idle push clears attention mid-flight', async () => {
    const h = createHarness(
      [{ id: 's-idle-live', title: 'Idle With Live Req', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-idle-live',
      request: { requestId: 'req-live' },
    });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-idle-live',
      phase: 'idle',
      attention: false,
    });
    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's-idle-live',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await inFlight;

    expect(h.agg.getCachedThread('dev-1::s-idle-live')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
  });

  it('does not double-count a single approval when needs-interaction activity precedes interaction-request', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Single Approval', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'needs-interaction',
      attention: true,
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-single' },
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.pendingInteractionCount).toBe(1);

    h.pendingActive.shift()!.resolve([]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
  });

  it('preserves an unobserved pre-existing pending approval when a push-tracked approval is dismissed mid-flight', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Two Approvals', updatedAt: 1000, createdAt: 500 }],
      [
        {
          sessionId: 's1',
          isTurnRunning: false,
          activityPhase: 'needs-interaction',
          hasPendingInteraction: true,
          pendingInteractionCount: 1,
        },
      ],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-second' },
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.pendingInteractionCount).toBe(2);

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-second',
    });
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });

    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 2,
      },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('handles session-scoped interaction dismissals after reconnect without double-decrementing duplicates', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Reconnect Approvals', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-a' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-b' },
    });

    h.agg.markExecutorOnline('dev-1', false);
    h.agg.markExecutorOnline('dev-1', true, { becameConnectable: true });

    h.setHoldActive(true);
    const firstReconnectSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-a',
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-a',
    });
    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 2,
      },
    ]);
    await firstReconnectSync;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });

    const secondReconnectSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-b',
    });
    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await secondReconnectSync;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
  });

  it('discards pre-disconnect in-flight interaction overlay when runner goes offline before reconciliation', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Disconnect Race', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-stale' },
    });
    h.agg.markExecutorOnline('dev-1', false);

    h.pendingActive.shift()!.resolve([]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });
  });

  it('does not double-count an in-flight interaction request or under-count a dismissal already reflected in the snapshot', async () => {
    const h = createHarness(
      [
        { id: 's-req', title: 'Request Already Reflected', updatedAt: 1000, createdAt: 500 },
        { id: 's-dis', title: 'Dismissal Already Reflected', updatedAt: 900, createdAt: 500 },
      ],
      [
        {
          sessionId: 's-dis',
          isTurnRunning: false,
          activityPhase: 'needs-interaction',
          hasPendingInteraction: true,
          pendingInteractionCount: 2,
        },
      ],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-req',
      request: { requestId: 'req-1' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's-dis',
      requestId: 'req-untracked-1',
    });

    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's-req',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
      {
        sessionId: 's-dis',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await inFlight;

    expect(h.agg.getCachedThread('dev-1::s-req')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-dis')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('keeps phase-only needs-interaction rows as synthesized bounds across an intermediate sync', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Phase Only', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'needs-interaction',
      attention: true,
    });

    h.setActive([{ sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction' }]);
    await h.agg.syncAll({ status: 'active' });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-phase' },
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.pendingInteractionCount).toBe(1);

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-phase',
    });
    h.pendingActive.shift()!.resolve([
      { sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction' },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });
  });

  it('ignores an unrelated untracked dismissal when a thread holds an unread completion badge', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Unread Done', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'completed',
      attention: true,
    });
    const dismissed = h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-stale-prior',
    });
    expect(dismissed).toBe(false);

    h.pendingActive.shift()!.resolve([
      { sessionId: 's1', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: true,
      waitingOn: 'user',
    });
  });

  it('does not clear live interactions or in-flight overlays when a superseded directory read reports a runner offline', async () => {
    const dirCalls: Array<ReturnType<typeof createDeferred<RunnerDevice[]>>> = [];
    const activeCalls: Array<ReturnType<typeof createDeferred<Record<string, unknown>[]>>> = [];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(() => {
        const deferred = createDeferred<RunnerDevice[]>();
        dirCalls.push(deferred);
        return deferred.promise;
      }),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title: 'Task 1', updatedAt: 1000, createdAt: 500 }];
        }
        if (channel === 'maker:list-active') {
          const deferred = createDeferred<Record<string, unknown>[]>();
          activeCalls.push(deferred);
          return deferred.promise;
        }
        return [];
      }),
    };
    const ctx = createThreadAggregatorContext(controller, () => 10_000);

    const staleDirSync = syncAllDetailed(ctx, { status: 'active' });
    const freshDirSync = syncAllDetailed(ctx, { status: 'active' });
    await vi.waitFor(() => {
      expect(dirCalls).toHaveLength(2);
    });

    dirCalls[1]!.resolve([makeRunner('dev-1', 'Mac Studio', true)]);
    await vi.waitFor(() => {
      expect(activeCalls).toHaveLength(1);
    });
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'maker:interaction-request', {
        sessionId: 's1',
        request: { requestId: 'req-live' },
      }),
    );

    dirCalls[0]!.resolve([makeRunner('dev-1', 'Mac Studio', false)]);
    await vi.waitFor(() => {
      expect(activeCalls).toHaveLength(2);
    });
    expect(ctx.liveInteractions.has('dev-1::s1')).toBe(true);
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(true);

    activeCalls[0]!.resolve([]);
    activeCalls[1]!.resolve([]);
    const staleDirResult = await staleDirSync;
    await freshDirSync;
    expect(staleDirResult.response.cancelled).toBeUndefined();
    expect(staleDirResult.authoritativeRunnerIds).toEqual(['dev-1']);
    expect(ctx.cache.get('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('evicts pendingCountKind markers when cached threads are pruned', async () => {
    let sessions: Record<string, unknown>[] = [
      { id: 's1', title: 'Completed Task', updatedAt: 1000, createdAt: 500 },
    ];
    let active: Record<string, unknown>[] = [
      { sessionId: 's1', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
    ];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [makeRunner('dev-1', 'Mac Studio', true)]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') return sessions;
        if (channel === 'maker:list-active') return active;
        return [];
      }),
    };
    const ctx = createThreadAggregatorContext(controller, () => 10_000);

    await syncAllDetailed(ctx, { status: 'active' });
    expect(ctx.pendingCountKind.get('dev-1::s1')).toBe('attention');

    sessions = [];
    active = [];
    await syncAllDetailed(ctx, { status: 'active' });
    expect(ctx.cache.has('dev-1::s1')).toBe(false);
    expect(ctx.pendingCountKind.has('dev-1::s1')).toBe(false);
  });

  it('retires a tracked interaction dismissed during cold sync without dropping snapshot-reported approvals', async () => {
    const hEmpty = createHarness(
      [{ id: 's-empty', title: 'Cold Resolved', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    hEmpty.setHoldActive(true);
    const coldEmpty = hEmpty.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(hEmpty.pendingActive).toHaveLength(1);
    });
    hEmpty.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-empty',
      request: { requestId: 'req-cold' },
    });
    hEmpty.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's-empty',
      requestId: 'req-cold',
    });
    hEmpty.pendingActive.shift()!.resolve([]);
    await coldEmpty;
    expect(hEmpty.agg.getCachedThread('dev-1::s-empty')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });

    const hOther = createHarness(
      [{ id: 's-other', title: 'Cold Remaining', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    hOther.setHoldActive(true);
    const coldOther = hOther.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(hOther.pendingActive).toHaveLength(1);
    });
    hOther.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-other',
      request: { requestId: 'req-cold-2' },
    });
    hOther.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's-other',
      requestId: 'req-cold-2',
    });
    hOther.pendingActive.shift()!.resolve([
      {
        sessionId: 's-other',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await coldOther;
    expect(hOther.agg.getCachedThread('dev-1::s-other')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('preserves a phase-only synthesized approval badge on an unmatched session-scoped dismissal', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Phase Multi Approval', updatedAt: 1000, createdAt: 500 }],
      [{ sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction' }],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });
    const changed = h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-untracked-one-of-two',
    });
    expect(changed).toBe(false);
    h.pendingActive.shift()!.resolve([
      { sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction' },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('ignores an aggregator directory read superseded by a newer confirmed controller snapshot', async () => {
    const staleDir = createDeferred<RunnerDevice[]>();
    const activeCall = createDeferred<Record<string, unknown>[]>();
    const onlineRunner = makeRunner('dev-1', 'Mac Studio', true);
    const offlineRunner = makeRunner('dev-1', 'Mac Studio', false);
    const latestSnapshot = {
      seq: 2,
      runners: [onlineRunner],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 2,
    };
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(() => staleDir.promise),
      getLatestDirectorySnapshot: vi.fn(() => latestSnapshot),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title: 'Task 1', updatedAt: 1000, createdAt: 500 }];
        }
        if (channel === 'maker:list-active') {
          return activeCall.promise;
        }
        return [];
      }),
    };
    const ctx = createThreadAggregatorContext(controller, () => 10_000);

    const activeSync = syncAllDetailed(ctx, { status: 'active', onlyRunnerIds: ['dev-1'] });
    await vi.waitFor(() => {
      expect(ctx.inFlightRunnerSyncCounts.get('dev-1')).toBe(1);
    });
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'maker:interaction-request', {
        sessionId: 's1',
        request: { requestId: 'req-ctrl' },
      }),
    );

    const staleSync = syncAllDetailed(ctx, { status: 'active' });
    const staleList = [offlineRunner];
    attachDeviceListSnapshotMeta(staleList, {
      seq: 1,
      directoryConfirmed: true,
      allDirectoriesConfirmed: true,
      presenceEpoch: 1,
    });
    staleDir.resolve(staleList);
    activeCall.resolve([]);
    const staleCtrlResult = await staleSync;
    await activeSync;
    expect(staleCtrlResult.response.cancelled).toBeUndefined();
    expect(staleCtrlResult.authoritativeRunnerIds).toEqual(['dev-1']);
    expect(ctx.liveInteractions.has('dev-1::s1')).toBe(true);
    expect(ctx.cache.get('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('does not erase an unrelated snapshot approval when a request added mid-flight is dismissed before the read finishes', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Concurrent Approvals', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const firstSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-b' },
    });
    const secondSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(2);
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-b',
    });

    h.pendingActive[0]!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await firstSync;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });

    h.pendingActive[1]!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await secondSync;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });
  });

  it('keeps synthesized pending-count kind across disconnect and reconnect until the cached count updates', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Reconnect Phase Only', updatedAt: 1000, createdAt: 500 }],
      [{ sessionId: 's1', isTurnRunning: false, activityPhase: 'needs-interaction' }],
    );
    await h.agg.syncAll({ status: 'active' });

    h.agg.markExecutorOnline('dev-1', false);
    h.agg.markExecutorOnline('dev-1', true, { becameConnectable: true });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-after-reconnect' },
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.pendingInteractionCount).toBe(1);
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-after-reconnect',
    });
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'none',
    });
  });

  it('preserves untracked pending approvals when a nonterminal idle push clears unread attention', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Untracked Approvals', updatedAt: 1000, createdAt: 500 }],
      [
        {
          sessionId: 's1',
          isTurnRunning: false,
          activityPhase: 'needs-interaction',
          hasPendingInteraction: true,
          pendingInteractionCount: 2,
        },
      ],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });
    const idleChanged = h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'idle',
      attention: false,
    });
    expect(idleChanged).toBe(false);
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 2,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.unreadAttention).not.toBe(true);

    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 2,
      },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 2,
      unreadAttention: false,
      waitingOn: 'user',
    });
  });

  it('restores schedule waitingOn immediately when dismissing the last approval on a snoozed thread', async () => {
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();
    const h = createHarness(
      [
        {
          id: 's-snoozed',
          title: 'Snoozed Approval',
          snoozedUntil: futureIso,
          snoozedAt: nowIso,
          updatedAt: 1000,
          createdAt: 500,
        },
      ],
      [
        {
          sessionId: 's-snoozed',
          isTurnRunning: false,
          activityPhase: 'needs-interaction',
          hasPendingInteraction: true,
          pendingInteractionCount: 1,
        },
      ],
    );
    await h.agg.syncAll({ status: 'active' });
    expect(h.agg.getCachedThread('dev-1::s-snoozed')?.waitingOn).toBe('user');

    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's-snoozed',
      requestId: 'req-last',
    });
    expect(h.agg.getCachedThread('dev-1::s-snoozed')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'schedule',
    });
  });

  it('subtracts at most one snapshot approval per pre-existing dismissal during an in-flight sync', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Hidden Second Approval', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-a' },
    });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's1',
      requestId: 'req-a',
    });
    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 2,
      },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('does not let an idle attention clear on a cached completion hide a real approval returned by the fetch', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Completion To Approval', updatedAt: 1000, createdAt: 500 }],
      [{ sessionId: 's1', isTurnRunning: false, activityPhase: 'completed', activityAttention: true }],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'idle',
      attention: false,
    });
    expect(h.agg.getCachedThread('dev-1::s1')?.needsYou).toBe(false);

    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 1,
      },
    ]);
    await inFlight;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('deduplicates replayed requests and duplicate session-scoped dismissals across reconnect', async () => {
    const h = createHarness(
      [
        { id: 's-replay', title: 'Replayed Request', updatedAt: 1000, createdAt: 500 },
        { id: 's-dup-dismiss', title: 'Duplicate Dismiss', updatedAt: 900, createdAt: 500 },
      ],
      [],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-replay',
      request: { requestId: 'req-same' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-dup-dismiss',
      request: { requestId: 'req-1' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-dup-dismiss',
      request: { requestId: 'req-2' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's-dup-dismiss',
      requestId: 'req-1',
    });

    h.agg.markExecutorOnline('dev-1', false);
    h.agg.markExecutorOnline('dev-1', true, { becameConnectable: true });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-replay',
      request: { requestId: 'req-same' },
    });
    expect(h.agg.getCachedThread('dev-1::s-replay')?.pendingInteractionCount).toBe(1);

    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', {
      sessionId: 's-dup-dismiss',
      requestId: 'req-1',
    });
    expect(h.agg.getCachedThread('dev-1::s-dup-dismiss')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
  });

  it('preserves mid-flight interaction requests with and without requestId while keeping snapshot running flag', async () => {
    const h = createHarness(
      [
        { id: 's-id', title: 'With ID', updatedAt: 1000, createdAt: 500 },
        { id: 's-null', title: 'Without ID', updatedAt: 900, createdAt: 500 },
      ],
      [],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-id',
      request: { requestId: 'req-1' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's-null',
      request: {},
    });

    h.pendingActive.shift()!.resolve([
      { sessionId: 's-id', isTurnRunning: true, activityPhase: 'completed', activityAttention: true },
      { sessionId: 's-null', isTurnRunning: false, activityPhase: 'completed', activityAttention: true },
    ]);
    await inFlight;

    expect(h.agg.getCachedThread('dev-1::s-id')).toMatchObject({
      running: true,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-null')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
  });

  it('preserves decremented and cleared pending interaction counts when dismissed mid-flight', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Approval Task', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    await h.agg.syncAll({ status: 'active' });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-1' },
    });
    h.agg.applyRemotePush('dev-1', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-2' },
    });

    h.setHoldActive(true);
    const firstSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-2', 'maker:interaction-dismissed', { requestId: 'req-2' });
    expect(h.agg.getCachedThread('dev-1::s1')?.pendingInteractionCount).toBe(2);
    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', { requestId: 'req-1' });
    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'needs-interaction',
        hasPendingInteraction: true,
        pendingInteractionCount: 2,
      },
    ]);
    await firstSync;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });

    const secondSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'maker:interaction-dismissed', { requestId: 'req-2' });
    h.pendingActive.shift()!.resolve([
      {
        sessionId: 's1',
        isTurnRunning: false,
        activityPhase: 'completed',
        activityAttention: true,
        hasPendingInteraction: false,
        pendingInteractionCount: 1,
      },
    ]);
    await secondSync;
    expect(h.agg.getCachedThread('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
  });

  it('preserves mid-flight completion pushed before an uncached thread enters the cache', async () => {
    const h = createHarness(
      [{ id: 's-new', title: 'Fresh Task', updatedAt: 1000, createdAt: 500 }],
      [],
    );
    h.setHoldActive(true);
    const coldSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    expect(
      h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-new',
        phase: 'completed',
        attention: false,
      }),
    ).toBe(false);

    h.pendingActive.shift()!.resolve([
      { sessionId: 's-new', isTurnRunning: true, activityPhase: 'running' },
    ]);
    const res = await coldSync;
    expect(res.threads[0]).toMatchObject({
      sessionId: 's-new',
      running: false,
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
  });

  it('retains schedule waitingOn for snoozed threads and preserves failed worktree unread suppression', async () => {
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();
    const h = createHarness(
      [
        { id: 's-snooze', title: 'Snoozed', updatedAt: 1000, createdAt: 500 },
        { id: 's-wt', title: 'Worktree Failed', updatedAt: 900, createdAt: 500 },
      ],
      [
        { sessionId: 's-snooze', isTurnRunning: true, activityPhase: 'needs-interaction', pendingInteractionCount: 1 },
        { sessionId: 's-wt', isTurnRunning: false, activityPhase: 'error', activityAttention: true, worktreeProvisioningStatus: 'failed' },
      ],
    );
    await h.agg.syncAll({ status: 'active' });
    expect(h.agg.getCachedThread('dev-1::s-wt')?.unreadAttention).toBeUndefined();

    h.setSessions([
      { id: 's-snooze', title: 'Snoozed', snoozedUntil: futureIso, snoozedAt: nowIso, updatedAt: 2000, createdAt: 500 },
      { id: 's-wt', title: 'Worktree Failed', updatedAt: 900, createdAt: 500 },
    ]);
    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-snooze',
      phase: 'completed',
      attention: false,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-wt',
      phase: 'error',
      attention: true,
    });
    h.pendingActive.shift()!.resolve([
      { sessionId: 's-snooze', isTurnRunning: true, activityPhase: 'needs-interaction', pendingInteractionCount: 1 },
      { sessionId: 's-wt', isTurnRunning: false, activityPhase: 'error', activityAttention: true, worktreeProvisioningStatus: 'failed' },
    ]);
    await inFlight;

    expect(h.agg.getCachedThread('dev-1::s-snooze')).toMatchObject({
      running: false,
      needsYou: false,
      pendingInteractionCount: 0,
      waitingOn: 'schedule',
    });
    expect(h.agg.getCachedThread('dev-1::s-wt')).toMatchObject({
      running: false,
      needsYou: true,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-wt')?.unreadAttention).toBeUndefined();
  });

  it('preserves failed worktree waiting state across mid-flight completed and idle attention clears while allowing retry to clear it', async () => {
    const failedRow = (sessionId: string) => ({
      sessionId,
      isTurnRunning: false,
      activityPhase: 'error',
      activityAttention: true,
      worktreeProvisioningStatus: 'failed',
    });
    const h = createHarness(
      [
        { id: 's-wt-done', title: 'Failed Done Clear', updatedAt: 1000, createdAt: 500 },
        { id: 's-wt-idle', title: 'Failed Idle Clear', updatedAt: 900, createdAt: 500 },
        { id: 's-wt-retry', title: 'Failed Retried', updatedAt: 800, createdAt: 500 },
      ],
      [
        { ...failedRow('s-wt-done'), pendingInteractionCount: 3 },
        failedRow('s-wt-idle'),
        failedRow('s-wt-retry'),
      ],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const inFlight = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-wt-done',
      phase: 'completed',
      attention: false,
    });
    const idleChanged = h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-wt-idle',
      phase: 'idle',
      attention: false,
    });
    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-wt-retry',
      phase: 'running',
    });

    expect(idleChanged).toBe(false);
    expect(h.agg.getCachedThread('dev-1::s-wt-done')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-wt-idle')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-wt-idle')?.unreadAttention).not.toBe(true);
    expect(h.agg.getCachedThread('dev-1::s-wt-retry')).toMatchObject({
      running: true,
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });

    h.pendingActive.shift()!.resolve([
      { ...failedRow('s-wt-done'), pendingInteractionCount: 3 },
      failedRow('s-wt-idle'),
      failedRow('s-wt-retry'),
    ]);
    await inFlight;

    expect(h.agg.getCachedThread('dev-1::s-wt-done')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-wt-idle')).toMatchObject({
      running: false,
      needsYou: true,
      pendingInteractionCount: 1,
      unreadAttention: false,
      waitingOn: 'user',
    });
    expect(h.agg.getCachedThread('dev-1::s-wt-retry')).toMatchObject({
      running: true,
      needsYou: false,
      pendingInteractionCount: 0,
      unreadAttention: false,
      waitingOn: 'none',
    });
  });

  it('allows a subsequent or overlapping newer sync started after the push to reconcile normally', async () => {
    const h = createHarness(
      [{ id: 's1', title: 'Task 1', updatedAt: 1000, createdAt: 500 }],
      [{ sessionId: 's1', isTurnRunning: true, activityPhase: 'running' }],
    );
    await h.agg.syncAll({ status: 'active' });

    h.setHoldActive(true);
    const earlierSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(1);
    });

    h.agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'completed',
      attention: false,
    });

    const newerSync = h.agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(h.pendingActive).toHaveLength(2);
    });

    h.pendingActive[0]!.resolve([{ sessionId: 's1', isTurnRunning: true, activityPhase: 'running' }]);
    await earlierSync;
    expect(h.agg.getCachedThread('dev-1::s1')?.running).toBe(false);

    h.pendingActive[1]!.resolve([{ sessionId: 's1', isTurnRunning: true, activityPhase: 'running' }]);
    await newerSync;
    expect(h.agg.getCachedThread('dev-1::s1')?.running).toBe(true);
  });

  it('clears tracked in-flight activity and live interactions on completion, offline directory sync, delete, removeRunner, cancel, and reset', async () => {
    const pendingActive: Array<{
      deviceId: string;
      deferred: ReturnType<typeof createDeferred<Record<string, unknown>[]>>;
    }> = [];
    let runners = [makeRunner('dev-1', 'Mac Studio', true), makeRunner('dev-2', 'Mac Mini', true)];
    let activeSnapshot: Record<string, unknown>[] = [];
    let holdActive = true;
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title: `Task ${deviceId}`, updatedAt: 1000, createdAt: 500 }];
        }
        if (channel === 'maker:list-active') {
          if (holdActive) {
            const deferred = createDeferred<Record<string, unknown>[]>();
            pendingActive.push({ deviceId, deferred });
            return deferred.promise;
          }
          return activeSnapshot;
        }
        return [];
      }),
    };
    const ctx = createThreadAggregatorContext(controller, () => 10_000);

    const firstSync = syncAllDetailed(ctx, { status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(2);
    });
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'maker:interaction-request', {
        sessionId: 's1',
        request: { requestId: 'req-offline' },
      }),
    );
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(true);
    while (pendingActive.length > 0) {
      pendingActive.shift()!.deferred.resolve([]);
    }
    await firstSync;
    expect(ctx.inFlightThreadActivity.size).toBe(0);
    expect(ctx.cache.get('dev-1::s1')?.needsYou).toBe(true);

    markExecutorOnline(ctx, 'dev-1', false);
    markExecutorOnline(ctx, 'dev-1', true, { becameConnectable: true });
    expect(ctx.liveInteractions.size).toBe(0);
    holdActive = false;
    activeSnapshot = [];
    await syncAllDetailed(ctx, { status: 'active', onlyRunnerIds: ['dev-1'] });
    expect(ctx.cache.get('dev-1::s1')).toMatchObject({
      needsYou: false,
      pendingInteractionCount: 0,
    });

    holdActive = true;
    const offlineDirSync = syncAllDetailed(ctx, { status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(2);
    });
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'maker:interaction-request', {
        sessionId: 's1',
        request: { requestId: 'req-dir-offline' },
      }),
    );
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(true);
    expect(ctx.liveInteractions.has('dev-1::s1')).toBe(true);
    runners = [makeRunner('dev-1', 'Mac Studio', false), makeRunner('dev-2', 'Mac Mini', true)];
    holdActive = false;
    await syncAllDetailed(ctx, { status: 'active' });
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(false);
    expect(ctx.liveInteractions.has('dev-1::s1')).toBe(false);
    while (pendingActive.length > 0) {
      pendingActive.shift()!.deferred.resolve([]);
    }
    await offlineDirSync;

    runners = [makeRunner('dev-1', 'Mac Studio', true), makeRunner('dev-2', 'Mac Mini', true)];
    holdActive = true;
    const cancelledSync = syncAllDetailed(ctx, { status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(2);
    });
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's1',
        phase: 'running',
      }),
    );
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(true);
    cancelInFlightSyncs(ctx);
    await cancelledSync;
    expect(ctx.inFlightThreadActivity.size).toBe(0);
    pendingActive.length = 0;

    const scopedSync = syncAllDetailed(ctx, { status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(2);
    });
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'maker:interaction-request', {
        sessionId: 's1',
        request: { requestId: 'req-del' },
      }),
    );
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(true);
    expect(ctx.liveInteractions.has('dev-1::s1')).toBe(true);
    applyLocalThreadPatch(ctx, 'dev-1::s1', { status: 'deleted' });
    expect(ctx.inFlightThreadActivity.has('dev-1::s1')).toBe(false);
    expect(ctx.liveInteractions.has('dev-1::s1')).toBe(false);

    applyRemotePush(
      ctx,
      resolveRemotePush('dev-1', 'maker:interaction-request', {
        sessionId: 's2',
        request: { requestId: 'req-rm-1' },
      }),
    );
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-2', 'maker:interaction-request', {
        sessionId: 's2',
        request: { requestId: 'req-rm-2' },
      }),
    );
    expect(ctx.inFlightThreadActivity.has('dev-1::s2')).toBe(true);
    expect(ctx.inFlightThreadActivity.has('dev-2::s2')).toBe(true);
    expect(ctx.liveInteractions.has('dev-1::s2')).toBe(true);
    expect(ctx.liveInteractions.has('dev-2::s2')).toBe(true);
    removeRunner(ctx, 'dev-1');
    expect(ctx.inFlightThreadActivity.has('dev-1::s2')).toBe(false);
    expect(ctx.liveInteractions.has('dev-1::s2')).toBe(false);
    expect(ctx.inFlightThreadActivity.has('dev-2::s2')).toBe(true);
    expect(ctx.liveInteractions.has('dev-2::s2')).toBe(true);

    applyRemotePush(
      ctx,
      resolveRemotePush('dev-2', 'maker:interaction-dismissed', {
        sessionId: 's2',
        requestId: 'req-rm-2',
      }),
    );
    applyRemotePush(
      ctx,
      resolveRemotePush('dev-2', 'local-db:sessions:activity', {
        sessionId: 's1',
        phase: 'needs-interaction',
        attention: true,
      }),
    );
    expect(ctx.inFlightThreadActivity.has('dev-2::s2')).toBe(true);
    expect(ctx.recentDismissedInteractions.size).toBeGreaterThan(0);
    expect(ctx.pendingCountKind.get('dev-2::s1')).toBe('synthesized');
    expect(ctx.activityPushSeq).toBeGreaterThan(0);
    clearThreadAggregatorContext(ctx);
    await scopedSync;
    expect(ctx.inFlightThreadActivity.size).toBe(0);
    expect(ctx.liveInteractions.size).toBe(0);
    expect(ctx.recentDismissedInteractions.size).toBe(0);
    expect(ctx.pendingCountKind.size).toBe(0);
    expect(ctx.activityPushSeq).toBe(0);
  });
});

describe('BrowserThreadAggregator unpersisted running activity recency', () => {
  const HOUR = 60 * 60 * 1_000;
  const NOW = 1_750_000_000_000;

  it('tracks running activityLastActivityAtMs for filtering and sorting while excluding idle, completed, error, and worktree-failed sessions', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-long-running', title: 'Long Running', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-provisioning', title: 'Provisioning', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 11 * HOUR },
            { id: 's-idle-fresh', title: 'Idle Fresh', updatedAt: NOW - 5 * 60_000, createdAt: NOW - 1 * HOUR },
            { id: 's-error', title: 'Errored', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-completed', title: 'Completed', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-idle-active', title: 'Idle Active', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-wt-failed', title: 'Worktree Failed', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          return [
            {
              sessionId: 's-long-running',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 2 * 60_000,
            },
            {
              sessionId: 's-provisioning',
              isTurnRunning: false,
              activityPhase: 'running',
              worktreeProvisioningStatus: 'provisioning',
              worktreeProvisioningStartedAt: NOW - 3 * 60_000,
            },
            {
              sessionId: 's-error',
              isTurnRunning: false,
              activityPhase: 'error',
              activityAttention: true,
              activityLastActivityAtMs: NOW - 30_000,
            },
            {
              sessionId: 's-completed',
              isTurnRunning: false,
              activityPhase: 'completed',
              activityAttention: true,
              activityLastActivityAtMs: NOW - 20_000,
            },
            {
              sessionId: 's-idle-active',
              isTurnRunning: false,
              activityPhase: 'idle',
              activityLastActivityAtMs: NOW - 10_000,
            },
            {
              sessionId: 's-wt-failed',
              isTurnRunning: false,
              activityPhase: 'error',
              activityAttention: true,
              worktreeProvisioningStatus: 'failed',
              activityLastActivityAtMs: NOW - 5_000,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => NOW);
    const res = await agg.syncAll({ status: 'active' });

    expect(res.threads.slice(0, 3).map((t) => t.sessionId)).toEqual([
      's-long-running',
      's-provisioning',
      's-idle-fresh',
    ]);
    expect(agg.getCachedThread('dev-1::s-long-running')).toMatchObject({
      updatedAt: NOW - 10 * HOUR,
      running: true,
      runningActivityAt: NOW - 2 * 60_000,
    });
    expect(agg.getCachedThread('dev-1::s-provisioning')).toMatchObject({
      updatedAt: NOW - 10 * HOUR,
      running: true,
      runningActivityAt: NOW - 3 * 60_000,
    });
    for (const sid of ['s-error', 's-completed', 's-idle-active', 's-wt-failed']) {
      const th = agg.getCachedThread(`dev-1::${sid}`);
      expect(th?.updatedAt).toBe(NOW - 10 * HOUR);
      expect(th?.running).toBe(false);
      expect(th?.runningActivityAt).toBeUndefined();
      expect(getThreadRecencyTimestamp(th!)).toBe(NOW - 10 * HOUR);
    }

    expect(
      filterThreads(res.threads, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.sessionId),
    ).toEqual(['s-long-running', 's-provisioning', 's-idle-fresh']);
  });

  it('updates running recency on production and timestamped running pushes and restores persisted order on error, idle, dismiss, or finish', async () => {
    let clock = NOW - 2 * 60_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-old', title: 'Old Task', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-fresh', title: 'Fresh Idle', updatedAt: NOW - 5 * 60_000, createdAt: NOW - 1 * HOUR },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-fresh', 's-old']);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Running checks',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-old')).toMatchObject({
      updatedAt: NOW - 10 * HOUR,
      running: true,
      runningActivityAt: NOW - 2 * 60_000,
    });
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-old', 's-fresh']);

    clock = NOW - 60_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Editing files',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-old')?.runningActivityAt).toBe(NOW - 60_000);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'running',
      lastActivityAtMs: NOW - 3 * 60_000,
    });
    expect(agg.getCachedThread('dev-1::s-old')?.runningActivityAt).toBe(NOW - 60_000);

    clock = NOW;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'running',
      lastActivityAtMs: NOW - 30_000,
    });
    expect(agg.getCachedThread('dev-1::s-old')?.runningActivityAt).toBe(NOW - 30_000);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'error',
      attention: true,
      lastActivityAtMs: NOW,
    });
    expect(agg.getCachedThread('dev-1::s-old')).toMatchObject({
      updatedAt: NOW - 10 * HOUR,
      running: false,
    });
    expect(agg.getCachedThread('dev-1::s-old')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-fresh', 's-old']);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'idle',
      attention: false,
      lastActivityAtMs: NOW,
    });
    expect(agg.getCachedThread('dev-1::s-old')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-fresh', 's-old']);

    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 's-old',
        patch: { lastTurnEndedAt: new Date(NOW).toISOString() },
      }),
    ).toBe(false);
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-fresh', 's-old']);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'running',
      compactDetail: 'Final pass',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
      sessionId: 's-old',
      patch: { lastActivityAt: new Date(NOW - 10_000).toISOString() },
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-old',
      phase: 'completed',
      attention: true,
    });
    expect(agg.getCachedThread('dev-1::s-old')).toMatchObject({
      updatedAt: NOW - 10_000,
      running: false,
    });
    expect(agg.getCachedThread('dev-1::s-old')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-old', 's-fresh']);
  });

  it('clears runningActivityAt on offline, active-list failure, archive, and cache hydration, then recovers when back online', async () => {
    let runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let activeFail = false;
    let activeRows: Record<string, unknown>[] = [
      {
        sessionId: 's-long',
        isTurnRunning: true,
        activityPhase: 'running',
        activityLastActivityAtMs: NOW - 60_000,
      },
    ];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-long', title: 'Long', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-idle', title: 'Idle', updatedAt: NOW - 5 * 60_000, createdAt: NOW - 1 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          if (activeFail) throw new Error('active fetch failed');
          return activeRows;
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => NOW);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-long', 's-idle']);

    agg.markExecutorOnline('dev-1', false);
    expect(agg.getCachedThread('dev-1::s-long')?.running).toBe(false);
    expect(agg.getCachedThread('dev-1::s-long')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-idle', 's-long']);

    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    activeRows = [
      {
        sessionId: 's-long',
        isTurnRunning: true,
        activityPhase: 'running',
        activityLastActivityAtMs: NOW - 15_000,
      },
    ];
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-long')?.runningActivityAt).toBe(NOW - 15_000);
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-long', 's-idle']);

    runners = [makeRunner('dev-1', 'Mac Studio', false)];
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-long')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-idle', 's-long']);

    runners = [makeRunner('dev-1', 'Mac Studio', true)];
    activeFail = true;
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-long')?.running).toBe(false);
    expect(agg.getCachedThread('dev-1::s-long')?.runningActivityAt).toBeUndefined();

    activeFail = false;
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-long')?.runningActivityAt).toBe(NOW - 15_000);

    agg.applyLocalThreadPatch('dev-1::s-long', { status: 'archived' });
    expect(agg.getCachedThread('dev-1::s-long')?.runningActivityAt).toBeUndefined();

    const hydratedAgg = new BrowserThreadAggregator(controller, () => NOW);
    hydratedAgg.hydrateFromCache({
      threads: [
        {
          ...agg.getCachedThread('dev-1::s-idle')!,
          id: 'dev-1::s-hydrated',
          sessionId: 's-hydrated',
          running: true,
          runningActivityAt: NOW - 1_000,
        },
      ],
    });
    expect(hydratedAgg.getCachedThread('dev-1::s-hydrated')?.running).toBe(false);
    expect(hydratedAgg.getCachedThread('dev-1::s-hydrated')?.runningActivityAt).toBeUndefined();
  });

  it('carries the automatic run start through snapshots, pushes and in-flight merges and clears it with the run', async () => {
    const KEY = 'dev-1::s-auto';
    const runner = makeRunner('dev-1', 'Mac Studio', true);
    const iso = (at: number) => new Date(at).toISOString();
    const row = {
      id: 's-auto',
      title: 'Auto',
      createdAt: iso(NOW - 20 * HOUR),
      updatedAt: iso(NOW),
      lastActivityAt: iso(NOW - 10 * HOUR),
    };
    const silentRow = { ...row, id: 's-silent', lastActivityAt: null };
    const started = NOW - 60_000;
    const active = (id: string, extra: Record<string, unknown> = {}) => ({
      sessionId: id,
      isTurnRunning: true,
      activityPhase: 'running',
      activityLastActivityAtMs: NOW,
      ...extra,
    });
    let activeRows: Record<string, unknown>[] = [
      active('s-auto', { activityAutoRunStartedAtMs: started }),
      active('s-silent', { activityAutoRunStartedAtMs: started }),
    ];
    let gate: Promise<void> | null = null;
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => [runner]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') return [row, silentRow];
        if (channel === 'maker:list-active') {
          const rows = activeRows;
          await gate;
          return rows;
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => NOW);
    const thread = () => agg.getCachedThread(KEY)!;
    const push = (payload: Record<string, unknown>) =>
      agg.applyRemotePush('dev-1', 'local-db:sessions:activity', { sessionId: 's-auto', ...payload });
    const syncDuring = async (act: () => void) => {
      let open = () => {};
      gate = new Promise((resolve) => {
        open = resolve;
      });
      const calls = vi.mocked(controller.invoke).mock.calls;
      const reads = () => calls.filter(([, channel]) => channel === 'maker:list-active').length;
      const before = reads();
      const syncing = agg.syncAll({ status: 'active', force: true });
      await vi.waitFor(() => expect(reads()).toBe(before + 1));
      act();
      open();
      gate = null;
      await syncing;
    };

    await agg.syncAll({ status: 'active' });
    expect(thread()).toMatchObject({ running: true, autoRunStartedAtMs: started });
    expect(getThreadRecencyTimestamp(thread())).toBe(NOW - 10 * HOUR);
    expect(getThreadRecencyTimestamp(agg.getCachedThread('dev-1::s-silent')!)).toBe(NOW - 20 * HOUR);

    push({ phase: 'running', lastActivityAtMs: NOW, autoRunStartedAtMs: 'soon' });
    expect(thread()).not.toHaveProperty('autoRunStartedAtMs');
    expect(getThreadRecencyTimestamp(thread())).toBe(NOW);

    push({ phase: 'running', lastActivityAtMs: NOW, autoRunStartedAtMs: started });
    expect(getThreadRecencyTimestamp(thread())).toBe(NOW - 10 * HOUR);
    push({ phase: 'needs-interaction', attention: true, autoRunStartedAtMs: started });
    expect(thread()).toMatchObject({ needsYou: true, running: false });
    expect(thread()).not.toHaveProperty('autoRunStartedAtMs');

    activeRows = [active('s-auto')];
    await syncDuring(() => push({ phase: 'running', lastActivityAtMs: NOW, autoRunStartedAtMs: started }));
    expect(thread()).toMatchObject({ running: true, autoRunStartedAtMs: started });

    await agg.syncAll({ status: 'active', force: true });
    expect(thread()).toMatchObject({ running: true, autoRunStartedAtMs: started });
    expect(getThreadRecencyTimestamp(thread())).toBe(NOW - 10 * HOUR);
    push({ phase: 'completed', attention: false });
    await agg.syncAll({ status: 'active', force: true });
    expect(thread()).not.toHaveProperty('autoRunStartedAtMs');

    activeRows = [active('s-auto', { activityAutoRunStartedAtMs: started })];
    await syncDuring(() => push({ phase: 'running', lastActivityAtMs: NOW }));
    expect(thread().running).toBe(true);
    expect(thread()).not.toHaveProperty('autoRunStartedAtMs');

    await syncDuring(() => push({ phase: 'completed', attention: false }));
    expect(thread().running).toBe(false);
    expect(thread()).not.toHaveProperty('autoRunStartedAtMs');

    await syncDuring(() =>
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 's-auto',
        patch: { userSendAt: iso(NOW - 1_000) },
      }),
    );
    expect(thread()).toMatchObject({ running: true, autoRunStartedAtMs: started });
    expect(getThreadRecencyTimestamp(thread())).toBe(NOW);

    agg.markExecutorOnline('dev-1', false);
    expect(thread()).not.toHaveProperty('autoRunStartedAtMs');

    const hydrated = new BrowserThreadAggregator(controller, () => NOW);
    hydrated.hydrateFromCache({ threads: [{ ...thread(), running: true, autoRunStartedAtMs: started }] });
    expect(hydrated.getCachedThread(KEY)).not.toHaveProperty('autoRunStartedAtMs');
  });

  it('reconciles in-flight maker:list-active snapshots against concurrent session-activity pushes', async () => {
    let clock = NOW - 2_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const pendingActive: Array<{ resolve: (rows: Record<string, unknown>[]) => void }> = [];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-keep-snap', title: 'Keep Snap', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-newer-push', title: 'Newer Push', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-finished', title: 'Finished', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-restarted', title: 'Restarted', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
            { id: 's-from-error', title: 'From Error', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 10 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          return new Promise<Record<string, unknown>[]>((resolve) => {
            pendingActive.push({ resolve });
          });
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    const inFlight = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(1);
    });

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-keep-snap',
      phase: 'running',
      compactDetail: 'Tool call',
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-newer-push',
      phase: 'running',
      lastActivityAtMs: NOW - 5_000,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-finished',
      phase: 'completed',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-restarted',
      phase: 'completed',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-restarted',
      phase: 'running',
      compactDetail: 'New turn',
    });
    clock = NOW;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-restarted',
      phase: 'running',
      compactDetail: 'New turn',
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-restarted',
      phase: 'running',
      compactDetail: 'Older explicit frame',
      lastActivityAtMs: NOW - 10_000,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-from-error',
      phase: 'running',
      compactDetail: 'Retrying',
    });

    pendingActive.shift()!.resolve([
      { sessionId: 's-keep-snap', isTurnRunning: true, activityPhase: 'running', activityLastActivityAtMs: NOW - 20_000 },
      { sessionId: 's-newer-push', isTurnRunning: true, activityPhase: 'running', activityLastActivityAtMs: NOW - 20_000 },
      { sessionId: 's-finished', isTurnRunning: true, activityPhase: 'running', activityLastActivityAtMs: NOW - 20_000 },
      { sessionId: 's-restarted', isTurnRunning: true, activityPhase: 'running', activityLastActivityAtMs: NOW - 20_000 },
      { sessionId: 's-from-error', isTurnRunning: false, activityPhase: 'error', activityAttention: true, activityLastActivityAtMs: NOW - 20_000 },
    ]);

    await inFlight;
    expect(agg.getCachedThread('dev-1::s-keep-snap')?.runningActivityAt).toBe(NOW - 20_000);
    expect(agg.getCachedThread('dev-1::s-newer-push')?.runningActivityAt).toBe(NOW - 5_000);
    expect(agg.getCachedThread('dev-1::s-finished')?.running).toBe(false);
    expect(agg.getCachedThread('dev-1::s-finished')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedThread('dev-1::s-restarted')?.running).toBe(true);
    expect(agg.getCachedThread('dev-1::s-restarted')?.runningActivityAt).toBe(NOW - 2_000);
    expect(agg.getCachedThread('dev-1::s-from-error')?.running).toBe(true);
    expect(agg.getCachedThread('dev-1::s-from-error')?.runningActivityAt).toBe(NOW);
  });

  it('preserves live running progress across host syncs omitting activityLastActivityAtMs and rejects pre-disconnect snapshots', async () => {
    let clock = NOW - 60_000;
    const runners = [makeRunner('dev-host', 'Cloud Host', true)];
    const pendingActive: Array<{ resolve: (rows: Record<string, unknown>[]) => void }> = [];
    let holdActive = false;
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 's-host-run',
              title: 'Host Long Run',
              updatedAt: NOW - 10 * HOUR,
              createdAt: NOW - 12 * HOUR,
              activeTurnStartedAt: NOW - 30 * 60_000,
            },
            { id: 's-host-idle', title: 'Host Idle', updatedAt: NOW - 5 * 60_000, createdAt: NOW - 1 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          const rows = [
            {
              sessionId: 's-host-run',
              isTurnRunning: true,
              activityPhase: 'running',
              activityAttention: false,
              activityCurrentActionSummary: 'Running test suite',
            },
          ];
          if (holdActive) {
            return new Promise<Record<string, unknown>[]>((resolve) => {
              pendingActive.push({ resolve });
            });
          }
          return rows;
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    const first = await agg.syncAll({ status: 'active' });
    expect(first.threads.find((t) => t.sessionId === 's-host-run')?.runningActivityAt).toBe(NOW - 30 * 60_000);

    clock = NOW - 45_000;
    agg.applyRemotePush('dev-host', 'local-db:sessions:activity', {
      sessionId: 's-host-run',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Initial replay',
      attention: false,
    });
    expect(agg.getCachedThread('dev-host::s-host-run')?.runningActivityAt).toBe(NOW - 30 * 60_000);

    clock = NOW - 30_000;
    agg.applyRemotePush('dev-host', 'local-db:sessions:activity', {
      sessionId: 's-host-run',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Running test suite',
      attention: false,
    });
    expect(agg.getCachedSnapshot('active').map((t) => t.sessionId)).toEqual(['s-host-run', 's-host-idle']);
    expect(agg.getCachedThread('dev-host::s-host-run')?.runningActivityAt).toBe(NOW - 30_000);

    clock = NOW;
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-host::s-host-run')?.runningActivityAt).toBe(NOW - 30_000);

    holdActive = true;
    const preDisconnectSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(1);
    });

    agg.markExecutorOnline('dev-host', false);
    expect(agg.getCachedThread('dev-host::s-host-run')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(agg.getCachedThread('dev-host::s-host-run')?.runningActivityAt).toBeUndefined();

    pendingActive.shift()!.resolve([
      {
        sessionId: 's-host-run',
        isTurnRunning: true,
        activityPhase: 'running',
        activityLastActivityAtMs: NOW - 5_000,
      },
    ]);
    const res = await preDisconnectSync;
    expect(agg.getCachedThread('dev-host::s-host-run')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(agg.getCachedThread('dev-host::s-host-run')?.runningActivityAt).toBeUndefined();
    expect(
      filterThreads(res.threads, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.sessionId),
    ).toEqual(['s-host-idle']);
  });

  it('does not treat reconnect or duplicate subscription replays as fresh running progress', async () => {
    let clock = NOW - 60_000;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-stalled', title: 'Stalled Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-recent', title: 'Recent Idle', updatedAt: NOW - 5 * 60_000, createdAt: NOW - 1 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          return [
            {
              sessionId: 's-stalled',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 10 * HOUR,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    agg.markExecutorOnline('dev-1', false);
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });

    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    clock = NOW - 20_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-stalled',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Waiting on build',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    agg.markExecutorOnline('dev-1', false);
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });

    clock = NOW - 30_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-stalled',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Waiting on build',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-stalled')?.running).toBe(true);
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBeUndefined();

    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    clock = NOW - 15_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-stalled',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Waiting on build',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);
    expect(
      filterThreads(agg.getCachedSnapshot('active'), {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: clock,
      }).map((t) => t.sessionId),
    ).toEqual(['s-recent']);

    clock = NOW;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-stalled',
      phase: 'running',
      compactDetail: 'Compiling next target',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW);
    expect(
      filterThreads(agg.getCachedSnapshot('active'), {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: clock,
      }).map((t) => t.sessionId),
    ).toEqual(['s-stalled', 's-recent']);
  });

  it('preserves post-reconnect snapshots fetched after ensureLink while blocking delayed offline running pushes', async () => {
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let resolveLink: (() => void) | null = null;
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(
        async () =>
          new Promise<void>((resolve) => {
            resolveLink = resolve;
          }),
      ),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-run', title: 'Long Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          return [
            {
              sessionId: 's-run',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 10_000,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => NOW);
    const firstSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(resolveLink).not.toBeNull();
    });
    resolveLink!();
    resolveLink = null;
    await firstSync;

    agg.markExecutorOnline('dev-1', false);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-run',
      phase: 'running',
      compactDetail: 'Delayed frame',
      lastActivityAtMs: NOW + 5_000,
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-run')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(agg.getCachedThread('dev-1::s-run')?.runningActivityAt).toBeUndefined();

    const reconnectSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(resolveLink).not.toBeNull();
    });
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    resolveLink!();
    resolveLink = null;
    await reconnectSync;

    expect(agg.getCachedThread('dev-1::s-run')).toMatchObject({
      executorOnline: true,
      running: true,
      runningActivityAt: NOW - 10_000,
    });

    const disconnectDuringLinkSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(resolveLink).not.toBeNull();
    });
    agg.markExecutorOnline('dev-1', false);
    resolveLink!();
    resolveLink = null;
    await disconnectDuringLinkSync;

    expect(agg.getCachedThread('dev-1::s-run')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(agg.getCachedThread('dev-1::s-run')?.runningActivityAt).toBeUndefined();
  });

  it('invalidates live active baseline when maker:list-active fails so replays do not stamp now', async () => {
    let clock = NOW - 60_000;
    let failActive = false;
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-stalled', title: 'Stalled Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          if (failActive) throw new Error('active fetch failed');
          return [
            {
              sessionId: 's-stalled',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 10 * HOUR,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    failActive = true;
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-stalled')?.running).toBe(false);
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBeUndefined();

    clock = NOW;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-stalled',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Waiting on build',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-stalled')?.running).toBe(true);
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBeUndefined();

    failActive = false;
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-stalled')?.runningActivityAt).toBe(NOW - 10 * HOUR);
  });

  it('tracks workingPhase changes without compactDetail changes and preserves confirmed in-flight unstamped progress over older snapshots', async () => {
    let clock = NOW - 60_000;
    let holdActive = false;
    const pendingActive: Array<{ resolve: (rows: Record<string, unknown>[]) => void }> = [];
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-live', title: 'Live Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          const rows = [
            {
              sessionId: 's-live',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 20_000,
            },
          ];
          if (holdActive) {
            return new Promise<Record<string, unknown>[]>((resolve) => {
              pendingActive.push({ resolve });
            });
          }
          return rows;
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 20_000);

    clock = NOW - 18_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-live',
      phase: 'running',
      workingPhase: 'starting',
      compactDetail: '',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 20_000);

    clock = NOW - 15_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-live',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: '',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 15_000);

    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 15_000);

    clock = NOW - 12_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-live',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: '',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 15_000);

    holdActive = true;
    const inFlightSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(1);
    });

    clock = NOW - 5_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-live',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: '',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 5_000);

    pendingActive.shift()!.resolve([
      {
        sessionId: 's-live',
        isTurnRunning: true,
        activityPhase: 'running',
        activityLastActivityAtMs: NOW - 20_000,
      },
    ]);
    await inFlightSync;
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 5_000);

    clock = NOW;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-live',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: '',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-live')?.runningActivityAt).toBe(NOW - 5_000);
  });

  it('syncs lastConnectable and presence epochs across authoritative device catalog online and offline transitions', async () => {
    let runners = [makeRunner('dev-1', 'Mac Studio', true)];
    let holdActive = false;
    const pendingActive: Array<{ resolve: (rows: Record<string, unknown>[]) => void }> = [];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-cat', title: 'Catalog Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
        }
        if (channel === 'maker:list-active') {
          const rows = [
            {
              sessionId: 's-cat',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 30_000,
            },
          ];
          if (holdActive) {
            return new Promise<Record<string, unknown>[]>((resolve) => {
              pendingActive.push({ resolve });
            });
          }
          return rows;
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => NOW);
    await agg.syncAll({ status: 'active' });
    expect(agg.getCachedThread('dev-1::s-cat')?.runningActivityAt).toBe(NOW - 30_000);

    agg.markExecutorOnline('dev-1', false);
    expect(agg.getCachedThread('dev-1::s-cat')).toMatchObject({
      executorOnline: false,
      running: false,
    });

    runners = [makeRunner('dev-1', 'Mac Studio', true)];
    await agg.syncAll({ status: 'active' });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-cat',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Initial catalog replay',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-cat')?.runningActivityAt).toBe(NOW - 30_000);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-cat',
      phase: 'running',
      workingPhase: 'responding',
      compactDetail: 'Recovered via catalog',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-cat')).toMatchObject({
      executorOnline: true,
      running: true,
      runningActivityAt: NOW,
    });

    holdActive = true;
    const inFlightSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(1);
    });

    runners = [makeRunner('dev-1', 'Mac Studio', false)];
    agg.applyDirectoryRunners(runners, true);
    expect(agg.getCachedThread('dev-1::s-cat')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(agg.getCachedThread('dev-1::s-cat')?.runningActivityAt).toBeUndefined();

    pendingActive.shift()!.resolve([
      {
        sessionId: 's-cat',
        isTurnRunning: true,
        activityPhase: 'running',
        activityLastActivityAtMs: NOW - 5_000,
      },
    ]);
    await inFlightSync;
    expect(agg.getCachedThread('dev-1::s-cat')).toMatchObject({
      executorOnline: false,
      running: false,
    });
    expect(agg.getCachedThread('dev-1::s-cat')?.runningActivityAt).toBeUndefined();
  });

  it('excludes waiting and terminal activityPhase snapshots from running recency while retaining distinct progress during initial fetch', async () => {
    let clock = NOW - 60_000;
    const pendingActive: Array<{ resolve: (rows: Record<string, unknown>[]) => void }> = [];
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's-wait', title: 'Waiting', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-done', title: 'Done Flag', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-err', title: 'Err Flag', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            { id: 's-legacy', title: 'Legacy', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
            {
              id: 's-init-prog',
              title: 'Initial Progress',
              updatedAt: NOW - 10 * HOUR,
              createdAt: NOW - 12 * HOUR,
              activeTurnStartedAt: NOW - 8 * HOUR,
            },
            {
              id: 's-init-replay',
              title: 'Initial Replay Only',
              updatedAt: NOW - 10 * HOUR,
              createdAt: NOW - 12 * HOUR,
              activeTurnStartedAt: NOW - 8 * HOUR,
            },
            {
              id: 's-cold-from-idle',
              title: 'Cold From Idle',
              updatedAt: NOW - 10 * HOUR,
              createdAt: NOW - 12 * HOUR,
            },
          ];
        }
        if (channel === 'maker:list-active') {
          return new Promise<Record<string, unknown>[]>((resolve) => {
            pendingActive.push({ resolve });
          });
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    const coldSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingActive).toHaveLength(1);
    });

    clock = NOW - 30_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-init-prog',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Step 1',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-init-replay',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Stalled step',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-cold-from-idle',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Cold start 1',
      attention: false,
    });

    clock = NOW - 5_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-init-prog',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Step 2',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-init-replay',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Stalled step',
      attention: false,
    });
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-cold-from-idle',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Cold start 2',
      attention: false,
    });

    pendingActive.shift()!.resolve([
      {
        sessionId: 's-wait',
        isTurnRunning: true,
        activityPhase: 'needs-interaction',
        activityAttention: true,
        activityLastActivityAtMs: NOW - 1_000,
      },
      {
        sessionId: 's-done',
        isTurnRunning: true,
        activityPhase: 'completed',
        activityLastActivityAtMs: NOW - 1_000,
      },
      {
        sessionId: 's-err',
        isTurnRunning: true,
        activityPhase: 'error',
        activityAttention: true,
        activityLastActivityAtMs: NOW - 1_000,
      },
      {
        sessionId: 's-legacy',
        isTurnRunning: true,
        activityLastActivityAtMs: NOW - 2_000,
      },
      {
        sessionId: 's-init-prog',
        isTurnRunning: true,
        activityPhase: 'running',
      },
      {
        sessionId: 's-init-replay',
        isTurnRunning: true,
        activityPhase: 'running',
      },
    ]);
    await coldSync;

    expect(agg.getCachedThread('dev-1::s-wait')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedThread('dev-1::s-done')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedThread('dev-1::s-err')?.runningActivityAt).toBeUndefined();
    expect(agg.getCachedThread('dev-1::s-legacy')?.runningActivityAt).toBe(NOW - 2_000);
    expect(agg.getCachedThread('dev-1::s-init-prog')?.runningActivityAt).toBe(NOW - 5_000);
    expect(agg.getCachedThread('dev-1::s-init-replay')?.runningActivityAt).toBe(NOW - 8 * HOUR);
    expect(agg.getCachedThread('dev-1::s-cold-from-idle')?.runningActivityAt).toBe(NOW - 5_000);
  });

  it('fences in-flight syncs from re-establishing running progress baseline after device or global baseline invalidation', async () => {
    let clock = NOW - 60_000;
    let holdSessions = false;
    const pendingSessions: Array<{ resolve: (rows: Record<string, unknown>[]) => void }> = [];
    const runners = [makeRunner('dev-1', 'Mac Studio', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          const rows = [
            { id: 's-fence', title: 'Fence Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
          ];
          if (holdSessions) {
            return new Promise<Record<string, unknown>[]>((resolve) => {
              pendingSessions.push({ resolve });
            });
          }
          return rows;
        }
        if (channel === 'maker:list-active') {
          return [
            {
              sessionId: 's-fence',
              isTurnRunning: true,
              activityPhase: 'running',
              activityLastActivityAtMs: NOW - 10 * HOUR,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => clock);
    await agg.syncAll({ status: 'active' });

    holdSessions = true;
    const syncDeviceInvalidated = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingSessions).toHaveLength(1);
    });
    agg.invalidateRunningProgressBaseline('dev-1');
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Pre-close state',
      attention: false,
    });
    pendingSessions.shift()!.resolve([
      { id: 's-fence', title: 'Fence Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
    ]);
    await syncDeviceInvalidated;

    clock = NOW - 30_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Replay after in-flight link-closed',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-fence')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    const syncGlobalInvalidated = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(pendingSessions).toHaveLength(1);
    });
    agg.invalidateRunningProgressBaseline();
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Pre-status-drop state',
      attention: false,
    });
    pendingSessions.shift()!.resolve([
      { id: 's-fence', title: 'Fence Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
    ]);
    await syncGlobalInvalidated;

    clock = NOW - 15_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'responding',
      compactDetail: 'Replay after in-flight status drop',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-fence')?.runningActivityAt).toBe(NOW - 10 * HOUR);

    holdSessions = false;
    await agg.syncAll({ status: 'active' });
    clock = NOW;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Fresh post-sync progress',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-fence')?.runningActivityAt).toBe(NOW);

    holdSessions = true;
    const staleWiderSync = agg.syncAll({ status: 'active', limitPerRunner: 200 });
    await vi.waitFor(() => {
      expect(pendingSessions).toHaveLength(1);
    });
    agg.invalidateRunningProgressBaseline('dev-1');
    holdSessions = false;
    await agg.syncAll({ status: 'active', limitPerRunner: 80 });
    pendingSessions.shift()!.resolve([
      { id: 's-fence', title: 'Fence Run', updatedAt: NOW - 10 * HOUR, createdAt: NOW - 12 * HOUR },
    ]);
    await staleWiderSync;

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'thinking',
      compactDetail: 'Seed baseline after narrower sync',
      attention: false,
    });
    clock = NOW + 10_000;
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's-fence',
      phase: 'running',
      workingPhase: 'tool',
      compactDetail: 'Live progress preserved after stale wider sync',
      attention: false,
    });
    expect(agg.getCachedThread('dev-1::s-fence')?.runningActivityAt).toBe(NOW + 10_000);
  });

  it('short-circuits no-op session activity pushes without allocating a new thread object', async () => {
    const now = SESSION_ERROR_ATTENTION_TTL_MS + 500_000;
    const runners = [makeRunner('dev-1', 'Siena', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's-idle', title: 'Idle Task', updatedAt: now - 60_000, createdAt: now - 120_000 }];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => now);
    await agg.syncAll({ status: 'active' });

    const initialRef = agg.getCachedThread('dev-1::s-idle');
    expect(initialRef).toBeDefined();

    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-idle',
        phase: 'completed',
        attention: false,
      }),
    ).toBe(false);
    expect(agg.getCachedThread('dev-1::s-idle')).toBe(initialRef);

    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-idle',
        phase: 'error',
        attention: true,
        lastActivityAtMs: now - SESSION_ERROR_ATTENTION_TTL_MS - 1_000,
      }),
    ).toBe(false);
    expect(agg.getCachedThread('dev-1::s-idle')).toBe(initialRef);

    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-idle',
        phase: 'running',
        lastActivityAtMs: now,
        attention: false,
      }),
    ).toBe(true);
    const runningRef = agg.getCachedThread('dev-1::s-idle');
    expect(runningRef).not.toBe(initialRef);
    expect(runningRef?.running).toBe(true);

    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
        sessionId: 's-idle',
        phase: 'running',
        lastActivityAtMs: now,
        attention: false,
      }),
    ).toBe(false);
    expect(agg.getCachedThread('dev-1::s-idle')).toBe(runningRef);
  });

  it('preserves exponential backoff across transient presence flaps while clearing on explicit remoteControlDisabled or success', async () => {
    let now = 100_000;
    let runners = [makeRunner('dev-1', 'Siena', true)];
    let shouldFail = true;
    let sessionCalls = 0;

    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          sessionCalls += 1;
          if (shouldFail) throw new Error('no invoke-result within 12000ms');
          return [{ id: 's-1', title: 'Task', updatedAt: now, createdAt: now }];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller, () => now);

    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(1);
    now = 116_000;
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(2);
    now = 147_000;
    const thirdFail = await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(3);
    expect(thirdFail.unhealthyRunners?.[0]?.retryAt).toBe(207_000);

    agg.markExecutorOnline('dev-1', false);
    now = 150_000;
    runners = [makeRunner('dev-1', 'Siena', false)];
    const offlineSnap = await agg.syncAll({ status: 'active' });
    expect(offlineSnap.unhealthyRunners).toEqual([]);
    expect(sessionCalls).toBe(3);

    now = 152_000;
    runners = [makeRunner('dev-1', 'Siena', true)];
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(3);

    now = 178_000;
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    const expeditedFail = await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(4);
    expect(expeditedFail.unhealthyRunners?.[0]?.retryAt).toBe(298_000);

    now = 180_000;
    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      aggregator: agg,
      applyRemotePushToLocalCache: vi.fn(),
      clearConfirmedSubscriptionsForDevice: vi.fn(),
      clearValidatedAnchorsForDevice: vi.fn(),
      dropLiveGenerations: vi.fn(),
      flushPendingOfflineRevalidationsForDevice: vi.fn(),
      prewarmedPrRefs: new Set(),
      inFlightPrRefsPrewarm: new Set(),
      cachedRunners: runners,
      deviceConfigs: { handleRemotePush: vi.fn(), handleDevicePresence: vi.fn(), handleLinkClosed: vi.fn() },
      invalidateUsageProviderList: vi.fn(),
      liveThreads: { applyRemotePushResult: () => ({ snapshot: null, stale: false }) },
      emitLocal: vi.fn(),
      emit: vi.fn(),
    } as never);

    controllerListener?.({
      type: 'presence',
      data: { deviceId: 'dev-1', online: false, remoteControlEnabled: false },
    });
    now = 181_000;
    controllerListener?.({
      type: 'presence',
      data: { deviceId: 'dev-1', online: true, remoteControlEnabled: true, becameConnectable: true },
    });
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(4);

    now = 182_000;
    controllerListener?.({
      type: 'presence',
      data: { deviceId: 'dev-1', online: true, remoteControlEnabled: false },
    });
    shouldFail = false;
    now = 183_000;
    controllerListener?.({
      type: 'presence',
      data: { deviceId: 'dev-1', online: true, remoteControlEnabled: true, becameConnectable: true },
    });
    const recovered = await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(5);
    expect(recovered.unhealthyRunners).toEqual([]);

    shouldFail = true;
    now = 200_000;
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(6);

    runners = [{ ...makeRunner('dev-1', 'Siena', true), remoteControlEnabled: false }];
    now = 201_000;
    await agg.syncAll({ status: 'active' });
    runners = [makeRunner('dev-1', 'Siena', true)];
    shouldFail = false;
    now = 202_000;
    const afterControlReenable = await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(7);
    expect(afterControlReenable.unhealthyRunners).toEqual([]);
  });

  it('prevents an in-flight sync rejection from reinstating backoff after remote control is disabled', async () => {
    let now = 500_000;
    let rejectInFlightLink: ((err: Error) => void) | null = null;
    let ensureLinkCalls = 0;
    const runners = [makeRunner('dev-1', 'Siena', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => {
        ensureLinkCalls += 1;
        if (ensureLinkCalls === 1) {
          await new Promise<void>((_resolve, reject) => {
            rejectInFlightLink = reject;
          });
        }
      }),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's-1', title: 'Task', updatedAt: now, createdAt: now - 1000 }];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const inFlightSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(rejectInFlightLink).not.toBeNull();
    });

    agg.markExecutorOnline('dev-1', false, { remoteControlDisabled: true });
    rejectInFlightLink!(new Error('[REMOTE_DISABLED] remote control disabled'));
    const failedResult = await inFlightSync;
    expect(failedResult.unhealthyRunners).toEqual([]);

    now += 5_000;
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    const recovered = await agg.syncAll({ status: 'active' });
    expect(ensureLinkCalls).toBe(2);
    expect(recovered.unhealthyRunners).toEqual([]);
    expect(recovered.threads.map((t) => t.id)).toEqual(['dev-1::s-1']);
  });

  it('preserves confirmed active updatedAt in live patch against an in-flight stale sessions list', async () => {
    const now = 600_000;
    let holdActiveList = false;
    let resolveActiveList: ((rows: unknown[]) => void) | null = null;
    const runners = [makeRunner('dev-1', 'Siena', true)];
    const controller: ThreadControllerPort = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:list') {
          const status = Array.isArray(args) ? args[1] : undefined;
          if (status === 'archived') {
            return [
              {
                id: 's-restored',
                title: 'Restored',
                status: 'archived',
                archivedAt: '2026-01-01T00:00:00.000Z',
                updatedAt: 2000,
                createdAt: 1000,
              },
            ];
          }
          if (holdActiveList) {
            return new Promise<unknown[]>((resolve) => {
              resolveActiveList = resolve;
            });
          }
          return [
            { id: 's-other', title: 'Other', status: 'active', updatedAt: 3500, createdAt: 1000 },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    await agg.syncAll({ status: 'archived' });
    await agg.syncAll({ status: 'active' });

    holdActiveList = true;
    const inFlightActiveSync = agg.syncAll({ status: 'active' });
    await vi.waitFor(() => {
      expect(resolveActiveList).not.toBeNull();
    });

    agg.applyLocalThreadPatch('dev-1::s-restored', {
      status: 'active',
      archivedAt: null,
      updatedAt: 5000,
    });

    resolveActiveList!([
      { id: 's-restored', title: 'Restored', status: 'active', updatedAt: 2000, createdAt: 1000 },
      { id: 's-other', title: 'Other', status: 'active', updatedAt: 3500, createdAt: 1000 },
    ]);

    const synced = await inFlightActiveSync;
    expect(agg.getCachedThread('dev-1::s-restored')?.updatedAt).toBe(5000);
    expect(synced.threads.map((t) => t.id)).toEqual(['dev-1::s-restored', 'dev-1::s-other']);
  });

  it('prefers maker:remote-resources:list teammates to drop shadowed migrated buddies and invalidates on empty session-created push', async () => {
    let now = 500_000;
    let evoraShadowed = false;
    const invokeCalls: Array<{ deviceId: string; channel: string }> = [];

    const controller = {
      listDevices: vi.fn(async () => [
        {
          deviceId: 'evora',
          name: 'evora',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.20.0',
          lastSeenAt: now,
          transport: 'agent-net' as const,
          path: 'p2p-direct',
          rttMs: 10,
          linked: true,
          isSelf: false,
        },
        {
          deviceId: 'siena',
          name: 'siena',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.20.0',
          lastSeenAt: now,
          transport: 'agent-net' as const,
          path: 'p2p-direct',
          rttMs: 12,
          linked: true,
          isSelf: false,
        },
      ]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
        invokeCalls.push({ deviceId, channel });
        if (channel === 'maker:remote-resources:list') {
          const req = args[0] as { collectionId?: string } | undefined;
          if (req?.collectionId === 'teammates') {
            if (deviceId === 'evora') {
              return {
                collectionId: 'teammates',
                revision: evoraShadowed ? 'evora-after' : 'evora-before',
                items: evoraShadowed
                  ? []
                  : [
                      {
                        ref: { collectionId: 'teammates', kind: 'bot', id: 'ruk' },
                        display: {
                          title: 'ruk',
                          preview: 'Old evora chat',
                          timestamp: 1000,
                          status: { label: { fallback: 'Available' }, tone: 'positive' },
                        },
                        links: [
                          { rel: 'conversation', target: { kind: 'session', sessionId: 'sess-evora' } },
                        ],
                        revision: 'r-evora',
                      },
                    ],
              };
            }
            return {
              collectionId: 'teammates',
              revision: 'siena-1',
              items: [
                {
                  ref: { collectionId: 'teammates', kind: 'bot', id: 'ruk' },
                  display: {
                    title: 'ruk',
                    preview: 'Migrated to siena',
                    timestamp: 2000,
                    pinned: true,
                    pinnedAt: 3000,
                    status: { label: { fallback: 'Available' }, tone: 'positive' },
                  },
                  links: [
                    { rel: 'conversation', target: { kind: 'session', sessionId: 'sess-siena' } },
                  ],
                  revision: 'r-siena',
                },
              ],
            };
          }
        }
        if (channel === 'local-db:bots:list') {
          return [
            {
              id: 'ruk',
              name: 'ruk',
              status: 'active',
              canonicalSessionId: deviceId === 'evora' ? 'sess-evora' : 'sess-siena',
              sessions:
                deviceId === 'evora'
                  ? [{ id: 'sess-evora' }]
                  : [{ id: 'sess-siena' }, { id: 'sess-siena-dm-topic' }],
            },
          ];
        }
        if (channel === 'local-db:sessions:get-many') {
          const ids = (args[0] as string[]) ?? [];
          return ids.map((id) => ({
            id,
            title: id === 'sess-siena-dm-topic' ? 'DM Topic' : 'ruk',
            status: 'active',
            source: 'bot',
            companion: { id: 'ruk', role: id === 'sess-siena-dm-topic' ? 'thread' : 'canonical' },
            updatedAt: id === 'sess-siena' ? 2000 : 1000,
            createdAt: 500,
          }));
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const initial = await agg.syncAll({ status: 'active' });
    expect(initial.buddies.map((b) => b.id)).toEqual(['siena::ruk']);
    expect(initial.buddies[0]).toMatchObject({
      executorId: 'siena',
      pinnedAt: 3000,
      lastMessagePreview: 'Migrated to siena',
      sessionIds: ['sess-siena', 'sess-siena-dm-topic'],
      migratedMemberKeys: [{ executorId: 'evora', botId: 'ruk' }],
      migratedCanonicalThreadIds: ['evora::sess-evora'],
    });
    expect(agg.getCachedThread('siena::sess-siena-dm-topic')).toBeDefined();

    evoraShadowed = true;
    now += 5_000;
    const evoraLegacyCallsBefore = invokeCalls.filter(
      (c) => c.deviceId === 'evora' && c.channel === 'local-db:bots:list',
    ).length;
    expect(agg.applyRemotePush('evora', 'local-db:sessions:created', {})).toBe(true);

    const afterMigration = await agg.syncAll({ status: 'active' });
    expect(afterMigration.buddies.map((b) => b.id)).toEqual(['siena::ruk']);
    expect(afterMigration.buddies[0]?.migratedMemberKeys).toEqual([{ executorId: 'evora', botId: 'ruk' }]);
    expect(afterMigration.buddies[0]?.migratedCanonicalThreadIds).toEqual(['evora::sess-evora']);
    expect(agg.getCachedThread('evora::sess-evora')).toBeUndefined();
    expect(
      invokeCalls.filter((c) => c.deviceId === 'evora' && c.channel === 'local-db:bots:list').length,
    ).toBe(evoraLegacyCallsBefore);

    now += 200_000;
    const afterResync = await agg.syncAll({ status: 'active', force: true });
    expect(afterResync.buddies[0]?.migratedMemberKeys).toEqual([{ executorId: 'evora', botId: 'ruk' }]);
    expect(afterResync.buddies[0]?.migratedCanonicalThreadIds).toEqual(['evora::sess-evora']);
  });

  it('falls back to local-db:bots:list only when teammates collection or handler is unsupported, not on transient or identity errors', async () => {
    let now = 600_000;
    let mode: 'missing' | 'no-handler' | 'transient' | 'identity' = 'missing';
    let legacyCalls = 0;

    const controller = {
      listDevices: vi.fn(async () => [
        {
          deviceId: 'legacy-mac',
          name: 'Legacy Mac',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.18.0',
          lastSeenAt: now,
          transport: 'agent-net' as const,
          path: 'p2p-direct',
          rttMs: 15,
          linked: true,
          isSelf: false,
        },
      ]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'maker:remote-resources:list') {
          if (mode === 'missing') {
            throw Object.assign(new Error("[NOT_FOUND] remote resource collection 'teammates' does not exist"), {
              code: 'NOT_FOUND',
            });
          }
          if (mode === 'no-handler') {
            throw new Error("[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'maker:remote-resources:list'");
          }
          if (mode === 'identity') {
            throw Object.assign(new Error('[NOT_FOUND] Companion identity is not available'), {
              code: 'NOT_FOUND',
            });
          }
          throw new Error('Request timed out');
        }
        if (channel === 'local-db:bots:list') {
          legacyCalls += 1;
          return [
            {
              id: 'bot-legacy',
              name: 'Legacy Buddy',
              status: 'active',
              canonicalSessionId: 'sess-legacy',
              sessions: [{ id: 'sess-legacy' }],
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    const first = await agg.syncAll({ status: 'active' });
    expect(legacyCalls).toBe(1);
    expect(first.buddies.map((b) => b.id)).toEqual(['legacy-mac::bot-legacy']);

    mode = 'no-handler';
    now += 200_000;
    await agg.syncAll({ status: 'active', force: true });
    expect(legacyCalls).toBe(2);

    mode = 'identity';
    now += 200_000;
    await agg.syncAll({ status: 'active', force: true });
    expect(legacyCalls).toBe(2);

    mode = 'transient';
    now += 200_000;
    await agg.syncAll({ status: 'active', force: true });
    expect(legacyCalls).toBe(2);
  });

  it('preserves pending migration aliases when old host drops buddy before new host syncs and keeps cached topics when legacy enrichment times out', async () => {
    let now = 700_000;
    let sienaHasRuk = false;
    let evoraHasRuk = true;
    let failSienaLegacy = false;

    const controller = {
      listDevices: vi.fn(async () => [
        {
          deviceId: 'evora',
          name: 'evora',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.20.0',
          lastSeenAt: now,
          transport: 'agent-net' as const,
          path: 'p2p-direct',
          rttMs: 10,
          linked: true,
          isSelf: false,
        },
        {
          deviceId: 'siena',
          name: 'siena',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.20.0',
          lastSeenAt: now,
          transport: 'agent-net' as const,
          path: 'p2p-direct',
          rttMs: 12,
          linked: true,
          isSelf: false,
        },
      ]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:remote-resources:list') {
          if (deviceId === 'evora') {
            return {
              collectionId: 'teammates',
              revision: evoraHasRuk ? 'e1' : 'e2',
              items: evoraHasRuk
                ? [
                    {
                      ref: { collectionId: 'teammates', kind: 'bot', id: 'ruk' },
                      display: { title: 'ruk', timestamp: 1000, status: { label: 'Available', tone: 'positive' } },
                      links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'sess-evora' } }],
                      revision: 'e1',
                    },
                  ]
                : [],
            };
          }
          return {
            collectionId: 'teammates',
            revision: sienaHasRuk ? 's1' : 's0',
            items: sienaHasRuk
              ? [
                  {
                    ref: { collectionId: 'teammates', kind: 'bot', id: 'ruk' },
                    display: { title: 'ruk', timestamp: 2000, status: { label: 'Available', tone: 'positive' } },
                    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'sess-siena' } }],
                    revision: 's1',
                  },
                ]
              : [],
          };
        }
        if (channel === 'local-db:bots:list') {
          if (deviceId === 'siena' && failSienaLegacy) {
            throw new Error('Request timed out');
          }
          return [
            {
              id: 'ruk',
              name: 'ruk',
              status: 'active',
              canonicalSessionId: deviceId === 'evora' ? 'sess-evora' : 'sess-siena',
              sessions:
                deviceId === 'evora'
                  ? [{ id: 'sess-evora' }]
                  : [{ id: 'sess-siena' }, { id: 'sess-siena-topic' }],
            },
          ];
        }
        if (channel === 'local-db:sessions:get-many') {
          const ids = (args[0] as string[]) ?? [];
          return ids.map((id) => ({
            id,
            title: id,
            status: 'active',
            source: 'bot',
            companion: { id: 'ruk', role: id.endsWith('topic') ? 'thread' : 'canonical' },
            updatedAt: 2000,
            createdAt: 1000,
          }));
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    await agg.syncAll({ status: 'active' });

    evoraHasRuk = false;
    now += 10_000;
    agg.applyRemotePush('evora', 'local-db:sessions:created', {});
    await agg.syncAll({ status: 'active', onlyRunnerIds: ['evora'] });

    sienaHasRuk = true;
    now += 10_000;
    const afterSiena = await agg.syncAll({ status: 'active', force: true });
    expect(afterSiena.buddies[0]).toMatchObject({
      id: 'siena::ruk',
      sessionIds: ['sess-siena', 'sess-siena-topic'],
      migratedMemberKeys: [{ executorId: 'evora', botId: 'ruk' }],
      migratedCanonicalThreadIds: ['evora::sess-evora'],
    });
    expect(agg.getCachedThread('siena::sess-siena-topic')).toBeDefined();

    failSienaLegacy = true;
    now += 200_000;
    const afterTransientLegacyFailure = await agg.syncAll({ status: 'active', force: true });
    expect(afterTransientLegacyFailure.buddies[0]?.sessionIds).toEqual([
      'sess-siena',
      'sess-siena-topic',
    ]);
    expect(agg.getCachedThread('siena::sess-siena-topic')).toBeDefined();
  });

  it('preserves cached buddies beyond 200 when teammates response is potentially truncated and follows nextCursor when provided', async () => {
    let now = 5_000;
    let useCursorPagination = false;
    const allBots = Array.from({ length: 201 }, (_, idx) => ({
      id: `bot-${idx + 1}`,
      name: `Bot ${idx + 1}`,
      status: 'active',
      canonicalSessionId: `sess-${idx + 1}`,
      sessions: [{ id: `sess-${idx + 1}` }],
    }));

    const controller = {
      listDevices: vi.fn(async () => [
        {
          deviceId: 'dev-many',
          name: 'dev-many',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.20.0',
          lastSeenAt: now,
          transport: 'agent-net' as const,
          path: 'p2p-direct',
          rttMs: 10,
          linked: true,
          isSelf: false,
        },
      ]),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
        if (channel === 'maker:remote-resources:list') {
          const req = (args[0] ?? {}) as { cursor?: string };
          if (!useCursorPagination) {
            return {
              collectionId: 'teammates',
              revision: 'capped-1',
              items: allBots.slice(0, 200).map((bot) => ({
                ref: { collectionId: 'teammates', kind: 'bot', id: bot.id },
                display: { title: bot.name, timestamp: 1000, status: { label: 'Available', tone: 'positive' } },
                links: [{ rel: 'conversation', target: { kind: 'session', sessionId: bot.canonicalSessionId } }],
                revision: bot.id,
              })),
            };
          }
          if (!req.cursor) {
            return {
              collectionId: 'teammates',
              revision: 'page-1',
              nextCursor: 'cursor-2',
              items: allBots.slice(0, 200).map((bot) => ({
                ref: { collectionId: 'teammates', kind: 'bot', id: bot.id },
                display: { title: bot.name, timestamp: 1000, status: { label: 'Available', tone: 'positive' } },
                links: [{ rel: 'conversation', target: { kind: 'session', sessionId: bot.canonicalSessionId } }],
                revision: bot.id,
              })),
            };
          }
          return {
            collectionId: 'teammates',
            revision: 'page-2',
            items: allBots.slice(200).map((bot) => ({
              ref: { collectionId: 'teammates', kind: 'bot', id: bot.id },
              display: { title: bot.name, timestamp: 1000, status: { label: 'Available', tone: 'positive' } },
              links: [{ rel: 'conversation', target: { kind: 'session', sessionId: bot.canonicalSessionId } }],
              revision: bot.id,
            })),
          };
        }
        if (channel === 'local-db:bots:list') {
          return allBots;
        }
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 'sess-201',
              title: 'Bot 201 chat',
              status: 'active',
              source: 'bot',
              companion: { id: 'bot-201', role: 'canonical' },
              updatedAt: 2000,
              createdAt: 1000,
            },
          ];
        }
        return [];
      }),
    };

    const agg = new BrowserThreadAggregator(controller, () => now);
    agg.hydrateFromCache({
      threads: [],
      buddies: [
        {
          id: 'dev-many::bot-201',
          botId: 'bot-201',
          executorId: 'dev-many',
          executorName: 'dev-many',
          executorOnline: true,
          name: 'Bot 201',
          description: null,
          avatar: null,
          avatarColor: null,
          status: 'active',
          canonicalSessionId: 'sess-201',
          canonicalThreadId: 'dev-many::sess-201',
          sessionIds: ['sess-201'],
          lastActivityAt: 1500,
          running: false,
          needsYou: false,
        },
        {
          id: 'dev-many::bot-removed',
          botId: 'bot-removed',
          executorId: 'dev-many',
          executorName: 'dev-many',
          executorOnline: true,
          name: 'Removed Bot',
          description: null,
          avatar: null,
          avatarColor: null,
          status: 'active',
          canonicalSessionId: 'sess-removed',
          canonicalThreadId: 'dev-many::sess-removed',
          sessionIds: ['sess-removed'],
          lastActivityAt: 900,
          running: false,
          needsYou: false,
        },
      ],
    });

    const cappedSync = await agg.syncAll({ status: 'active', force: true });
    expect(cappedSync.buddies.some((b) => b.botId === 'bot-201')).toBe(true);
    expect(cappedSync.buddies.some((b) => b.botId === 'bot-removed')).toBe(true);

    useCursorPagination = true;
    now += 200_000;
    const paginatedSync = await agg.syncAll({ status: 'active', force: true });
    expect(paginatedSync.buddies.some((b) => b.botId === 'bot-201')).toBe(true);
    expect(paginatedSync.buddies.some((b) => b.botId === 'bot-removed')).toBe(false);
  });
});
