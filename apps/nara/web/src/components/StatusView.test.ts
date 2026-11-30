import { describe, expect, it } from 'vitest';
import type { RunnerDevice } from '../types';
import { formatLastSeenKey, groupRunnersByOnline, latencyQuality } from './StatusView';

function makeRunner(overrides: Partial<RunnerDevice> & { deviceId: string }): RunnerDevice {
  return {
    name: 'siena',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.1.151',
    lastSeenAt: 10_000,
    transport: 'agent-net',
    path: 'direct',
    rttMs: 8,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

describe('StatusView device card helpers', () => {
  it('groups runners into online and offline buckets while preserving input order', () => {
    const runners: RunnerDevice[] = [
      makeRunner({ deviceId: 'a', name: 'siena', online: true }),
      makeRunner({ deviceId: 'b', name: 'web-old', online: false }),
      makeRunner({ deviceId: 'c', name: 'evora', online: true, remoteControlEnabled: false }),
      makeRunner({ deviceId: 'd', name: 'cloud', online: false }),
    ];

    const grouped = groupRunnersByOnline(runners);
    expect(grouped.online.map((r) => r.deviceId)).toEqual(['a', 'c']);
    expect(grouped.offline.map((r) => r.deviceId)).toEqual(['b', 'd']);

    // Pinning an actively edited card keeps it in its starting group even if online status flips
    const pinned = groupRunnersByOnline(runners, { deviceId: 'b', group: 'online' });
    expect(pinned.online.map((r) => r.deviceId)).toEqual(['a', 'b', 'c']);
    expect(pinned.offline.map((r) => r.deviceId)).toEqual(['d']);
  });

  it('classifies latency quality bands accurately', () => {
    expect(latencyQuality(8, false)).toBe('off');
    expect(latencyQuality(null, true)).toBe('good');
    expect(latencyQuality(79, true)).toBe('good');
    expect(latencyQuality(80, true)).toBe('fair');
    expect(latencyQuality(249, true)).toBe('fair');
    expect(latencyQuality(250, true)).toBe('poor');
  });

  it('formats offline last-seen intervals cleanly across units', () => {
    const now = 1_700_000_000_000;
    expect(formatLastSeenKey(0, now)).toBeNull();
    expect(formatLastSeenKey(-1, now)).toBeNull();
    expect(formatLastSeenKey(now - 20_000, now)).toEqual({ key: 'status.devices.lastSeenJustNow' });
    expect(formatLastSeenKey(now - 5 * 60_000, now)).toEqual({ key: 'status.devices.lastSeenMinutes', n: 5 });
    expect(formatLastSeenKey(now - 3 * 3_600_000, now)).toEqual({ key: 'status.devices.lastSeenHours', n: 3 });
    expect(formatLastSeenKey(now - 4 * 86_400_000, now)).toEqual({ key: 'status.devices.lastSeenDays', n: 4 });
    expect(formatLastSeenKey(new Date(now - 2 * 3_600_000).toISOString(), now)).toEqual({
      key: 'status.devices.lastSeenHours',
      n: 2,
    });
  });
});
