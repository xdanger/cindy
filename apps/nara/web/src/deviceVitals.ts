import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { MachineStatus, PeerAppUpdateStatus } from '@cindy/device-link';
import { api } from './api';
import { isDesktopPlatform } from './components/thread/types';
import { isDeviceMissingChannelError } from './net/channelErrors';
import type { RunnerDevice } from './types';

export const VITALS_POLL_MS = 20_000;
export const VITALS_COOLDOWN_MS = 15_000;
export const UPDATE_COOLDOWN_MS = 10 * 60_000;
export const VITALS_STALE_MS = 90_000;
const MAX_CONCURRENT_READS = 4;

export interface DeviceVitals {
  status: MachineStatus | null;
  readAt: number;
  update: PeerAppUpdateStatus | null;
}

type VitalsDevice = Pick<
  RunnerDevice,
  'deviceId' | 'online' | 'remoteControlEnabled' | 'platform' | 'appVersion'
>;

export interface VitalsReader {
  readStatus: (deviceId: string) => Promise<MachineStatus | null>;
  readUpdate: (deviceId: string) => Promise<PeerAppUpdateStatus | null>;
  now: () => number;
}

export function canReadVitals(device: VitalsDevice): boolean {
  return device.online && device.remoteControlEnabled && isDesktopPlatform(device.platform);
}

export function createVitalsStore(reader: VitalsReader) {
  let entries: ReadonlyMap<string, DeviceVitals> = new Map();
  const listeners = new Set<() => void>();
  const attemptedAt = new Map<string, number>();
  const updateAttemptedAt = new Map<string, number>();
  const unsupported = new Set<string>();
  const inflight = new Set<string>();

  const patch = (deviceId: string, next: Partial<DeviceVitals>) => {
    const prior = entries.get(deviceId) ?? { status: null, readAt: 0, update: null };
    entries = new Map(entries).set(deviceId, { ...prior, ...next });
    for (const listener of listeners) listener();
  };

  const readOne = async (device: VitalsDevice, withUpdate: boolean) => {
    const { deviceId } = device;
    const versionKey = `${deviceId}\u0000${device.appVersion ?? ''}`;
    if (inflight.has(deviceId)) return;
    inflight.add(deviceId);
    try {
      const now = reader.now();
      const due = now - (attemptedAt.get(deviceId) ?? -Infinity) >= VITALS_COOLDOWN_MS;
      if (due && !unsupported.has(versionKey)) {
        attemptedAt.set(deviceId, now);
        try {
          const status = await reader.readStatus(deviceId);
          if (status) patch(deviceId, { status, readAt: reader.now() });
        } catch (error) {
          if (isDeviceMissingChannelError(error)) unsupported.add(versionKey);
          const prior = entries.get(deviceId);
          if (prior?.status && reader.now() - prior.readAt >= VITALS_STALE_MS) {
            patch(deviceId, { status: null });
          }
        }
      }
      const updateDue = now - (updateAttemptedAt.get(versionKey) ?? -Infinity) >= UPDATE_COOLDOWN_MS;
      if (withUpdate && updateDue) {
        updateAttemptedAt.set(versionKey, now);
        const update = await reader.readUpdate(deviceId).catch(() => null);
        patch(deviceId, { update });
      }
    } finally {
      inflight.delete(deviceId);
    }
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => entries,
    async refresh(devices: readonly VitalsDevice[], options: { withUpdate?: boolean } = {}) {
      const queue = devices.filter(canReadVitals);
      const workers = Array.from({ length: Math.min(MAX_CONCURRENT_READS, queue.length) }, async () => {
        for (let device = queue.shift(); device; device = queue.shift()) {
          await readOne(device, options.withUpdate === true);
        }
      });
      await Promise.all(workers);
    },
  };
}

const vitalsStore = createVitalsStore({
  readStatus: (deviceId) => api.readMachineStatus(deviceId),
  readUpdate: (deviceId) => api.readDesktopUpdateStatus(deviceId),
  now: () => Date.now(),
});

export function useDeviceVitals(
  devices: readonly RunnerDevice[],
  options: { active: boolean; withUpdate?: boolean },
): ReadonlyMap<string, DeviceVitals> {
  const { active, withUpdate = false } = options;
  const entries = useSyncExternalStore(vitalsStore.subscribe, vitalsStore.snapshot);
  const readable = devices.filter(canReadVitals);
  const key = readable.map((device) => `${device.deviceId}@${device.appVersion ?? ''}`).join('|');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const targets = useMemo(() => readable, [key]);

  useEffect(() => {
    if (!active || targets.length === 0) return;
    const read = () => {
      if (document.visibilityState === 'visible') void vitalsStore.refresh(targets, { withUpdate });
    };
    read();
    const timer = window.setInterval(read, VITALS_POLL_MS);
    document.addEventListener('visibilitychange', read);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [active, targets, withUpdate]);

  return useMemo(() => {
    const ids = new Set(targets.map((device) => device.deviceId));
    return new Map([...entries].filter(([deviceId]) => ids.has(deviceId)));
  }, [entries, targets]);
}

export interface VitalMeter {
  kind: 'cpu' | 'memory' | 'disk';
  percent: number;
  high: boolean;
  free: number | null;
}

const percentOf = (used: number, total: number) =>
  Math.max(0, Math.min(100, Math.round((used / total) * 100)));

export function vitalMeters(status: MachineStatus): VitalMeter[] {
  const meters: VitalMeter[] = [];
  const { cpu, memory, disk } = status;
  if (cpu.busyPercent !== null) {
    const percent = percentOf(cpu.busyPercent, 100);
    meters.push({ kind: 'cpu', percent, high: percent >= 85, free: null });
  }
  if (memory.availableBytes !== null && memory.totalBytes > 0) {
    const percent = percentOf(memory.totalBytes - memory.availableBytes, memory.totalBytes);
    meters.push({ kind: 'memory', percent, high: percent >= 85, free: memory.availableBytes });
  }
  if (disk && disk.totalBytes > 0) {
    const percent = percentOf(disk.totalBytes - disk.freeBytes, disk.totalBytes);
    meters.push({ kind: 'disk', percent, high: percent >= 90, free: disk.freeBytes });
  }
  return meters;
}

export function formatVitalBytes(bytes: number): string {
  const units = ['MB', 'GB', 'TB'];
  let value = Math.max(0, bytes) / 1024 ** 2;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
