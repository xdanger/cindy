import { describe, expect, it, vi } from 'vitest';
import type { RunnerDevice } from '../types';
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

    // Runner failure backoff is preserved across busy-only presence updates, cleared on becameConnectable
    sessionsShouldFail = true;
    now = 210_000;
    await agg.syncAll({ status: 'active' });
    const callsAfterFail = sessionCalls;

    // Busy-only update (already online, becameConnectable: false) must NOT clear backoff
    agg.markExecutorOnline('dev-1', true, { becameConnectable: false });
    now = 212_000;
    await agg.syncAll({ status: 'active' });
    expect(sessionCalls).toBe(callsAfterFail);

    // True reconnect (becameConnectable: true) clears backoff immediately
    sessionsShouldFail = false;
    agg.markExecutorOnline('dev-1', true, { becameConnectable: true });
    now = 213_000;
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
});
