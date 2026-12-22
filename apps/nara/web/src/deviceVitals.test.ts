import type { MachineStatus } from '@cindy/device-link';
import { describe, expect, it, vi } from 'vitest';
import {
  createVitalsStore,
  formatVitalBytes,
  vitalMeters,
  VITALS_COOLDOWN_MS,
  VITALS_STALE_MS,
} from './deviceVitals';

const GB = 1024 ** 3;
const status: MachineStatus = {
  capturedAt: '2026-12-22T00:00:00.000Z',
  cpu: { logicalCores: 8, busyPercent: 92, loadAverage1m: null },
  memory: { totalBytes: 16 * GB, availableBytes: 12 * GB },
  disk: { freeBytes: 50 * GB, totalBytes: 100 * GB },
  idleSeconds: 0,
  onBattery: null,
  runningTasks: 1,
};
const device = (deviceId: string, patch = {}) => ({
  deviceId,
  online: true,
  remoteControlEnabled: true,
  platform: 'darwin',
  appVersion: '1.0.0',
  ...patch,
});

function setup() {
  let now = 1_000_000;
  const readStatus = vi.fn<(deviceId: string) => Promise<MachineStatus | null>>(async () => status);
  const readUpdate = vi.fn(async () => null);
  const store = createVitalsStore({ readStatus, readUpdate, now: () => now });
  return { store, readStatus, readUpdate, advance: (ms: number) => (now += ms) };
}

describe('device vitals store', () => {
  it('asks only devices that are online, controllable and computers', async () => {
    const { store, readStatus } = setup();
    await store.refresh([
      device('a'),
      device('b', { online: false }),
      device('c', { remoteControlEnabled: false }),
      device('d', { platform: 'ios' }),
    ]);
    expect(readStatus.mock.calls).toEqual([['a']]);
  });

  it('does not ask again within the cooldown', async () => {
    const { store, readStatus, advance } = setup();
    await store.refresh([device('a')]);
    await store.refresh([device('a')]);
    expect(readStatus).toHaveBeenCalledTimes(1);
    advance(VITALS_COOLDOWN_MS);
    await store.refresh([device('a')]);
    expect(readStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps the last reading through a failure, but not once it is old', async () => {
    const { store, readStatus, advance } = setup();
    await store.refresh([device('a')]);
    readStatus.mockRejectedValueOnce(new Error('timeout'));
    advance(VITALS_COOLDOWN_MS);
    await store.refresh([device('a')]);
    expect(store.snapshot().get('a')?.status).toBe(status);
    readStatus.mockRejectedValueOnce(new Error('timeout'));
    advance(VITALS_STALE_MS);
    await store.refresh([device('a')]);
    expect(store.snapshot().get('a')?.status).toBeNull();
  });

  it('stops asking a device without the channel until its app version changes', async () => {
    const { store, readStatus, advance } = setup();
    readStatus.mockRejectedValueOnce(
      Object.assign(new Error('[CHANNEL_NOT_ALLOWED]'), { code: 'CHANNEL_NOT_ALLOWED' }),
    );
    await store.refresh([device('a')]);
    advance(VITALS_COOLDOWN_MS);
    await store.refresh([device('a')]);
    expect(readStatus).toHaveBeenCalledTimes(1);
    await store.refresh([device('a', { appVersion: '1.1.0' })]);
    expect(readStatus).toHaveBeenCalledTimes(2);
  });

  it('reads the update state only where it is shown', async () => {
    const { store, readUpdate } = setup();
    await store.refresh([device('a')]);
    expect(readUpdate).not.toHaveBeenCalled();
    await store.refresh([device('a')], { withUpdate: true });
    await store.refresh([device('a')], { withUpdate: true });
    expect(readUpdate).toHaveBeenCalledTimes(1);
  });
});

describe('vital meters', () => {
  it('shows what is used and drops what the device did not report', () => {
    expect(vitalMeters(status).map(({ kind, percent, high }) => [kind, percent, high])).toEqual([
      ['cpu', 92, true],
      ['memory', 25, false],
      ['disk', 50, false],
    ]);
    expect(
      vitalMeters({ ...status, cpu: { ...status.cpu, busyPercent: null }, disk: null }),
    ).toHaveLength(1);
  });

  it('writes sizes the way people read them', () => {
    expect(formatVitalBytes(1.5 * 1024 * GB)).toBe('1.5 TB');
    expect(formatVitalBytes(15.2 * GB)).toBe('15 GB');
  });
});
