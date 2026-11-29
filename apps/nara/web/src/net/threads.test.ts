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
});
