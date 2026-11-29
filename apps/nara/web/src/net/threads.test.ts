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
});
