import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

vi.hoisted(() => {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { location: { origin: 'https://runcindy.com', protocol: 'https:' } },
    configurable: true,
    writable: true,
  });
});

import { createDemoRuntime } from '../../dev/demoRuntime';
import { attachDeviceListSnapshotMeta } from '../browserController';
import { BrowserNaraRuntime } from '../browserRuntime';
import { NaraLocalCache } from '../localCache';
import { TabConnectionLeader } from '../tabLeader';
import type { BrowserControllerEvent } from '../runtimeContract';
import type { AuthState } from '../../types';
import {
  MODEL_AUTO_REFRESH_ERROR_BACKOFF_MS,
  MODEL_AUTO_REFRESH_MIN_INTERVAL_MS,
} from './runners';

class MemoryBroadcastChannel {
  private static bus = new Map<string, Set<MemoryBroadcastChannel>>();
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private readonly listeners = new Set<(ev: MessageEvent) => void>();

  constructor(name: string) {
    this.name = name;
    let peers = MemoryBroadcastChannel.bus.get(name);
    if (!peers) {
      peers = new Set();
      MemoryBroadcastChannel.bus.set(name, peers);
    }
    peers.add(this);
  }

  postMessage(data: unknown): void {
    const peers = MemoryBroadcastChannel.bus.get(this.name);
    if (!peers) return;
    for (const peer of [...peers]) {
      if (peer === this) continue;
      const ev = { data } as MessageEvent;
      queueMicrotask(() => {
        peer.onmessage?.(ev);
        for (const l of [...peer.listeners]) l(ev);
      });
    }
  }

  addEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    if (type === 'message') this.listeners.add(cb);
  }

  removeEventListener(type: string, cb: (ev: MessageEvent) => void): void {
    if (type === 'message') this.listeners.delete(cb);
  }

  close(): void {
    MemoryBroadcastChannel.bus.get(this.name)?.delete(this);
    this.listeners.clear();
  }

  static reset(): void {
    MemoryBroadcastChannel.bus.clear();
  }
}

function makeRunner(deviceId: string, overrides: Partial<import('../../types').RunnerDevice> = {}) {
  return {
    deviceId,
    name: deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: Date.now(),
    transport: 'device-link' as const,
    path: null,
    rttMs: 10,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

describe('autoRefreshRunnerModels', () => {
  const disposables: Array<{ dispose(): void }> = [];
  const originalBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', {
      location: { origin: 'https://runcindy.com', protocol: 'https:' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    while (disposables.length > 0) {
      disposables.pop()!.dispose();
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    MemoryBroadcastChannel.reset();
    globalThis.BroadcastChannel = originalBroadcastChannel;
  });

  function makeRuntime(): {
    rt: BrowserNaraRuntime;
    emitControllerEvent: (ev: BrowserControllerEvent) => void;
  } {
    const rt = new BrowserNaraRuntime();
    disposables.push(rt);
    const emitControllerEvent = (ev: BrowserControllerEvent) => {
      const listeners = (
        rt.controller as unknown as {
          state: { listeners: Set<(event: BrowserControllerEvent) => void> };
        }
      ).state.listeners;
      for (const listener of [...listeners]) listener(ev);
    };
    return { rt, emitControllerEvent };
  }

  it('throttles per device for 5 minutes, applies 30s error backoff, and skips scoped/share peers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'));

    const { rt } = makeRuntime();
    const invokeSpy = vi.spyOn(rt.controller, 'invoke').mockResolvedValue({ ok: true });

    await rt.autoRefreshRunnerModels('', 'model-selector-open');
    await rt.autoRefreshRunnerModels('share:s-1', 'model-selector-open');
    await rt.autoRefreshRunnerModels(sharedTaskHostPeer('task-1', 'dev-1'), 'model-selector-open');
    await rt.autoRefreshRunnerModels(providerShareHostPeer('share-1', 'dev-1'), 'model-selector-open');
    expect(invokeSpy).not.toHaveBeenCalled();

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);
    expect(invokeSpy).toHaveBeenLastCalledWith('dev-1', 'maker:provider:models-auto-refresh', [
      'model-selector-open',
    ]);

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    await rt.autoRefreshRunnerModels('dev-2', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(MODEL_AUTO_REFRESH_MIN_INTERVAL_MS - 1);
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(1);
    invokeSpy.mockRejectedValueOnce(new Error('Request timed out'));
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(MODEL_AUTO_REFRESH_ERROR_BACKOFF_MS - 1);
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(1);
    invokeSpy.mockResolvedValueOnce({ ok: true });
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(4);
  });

  it('caches CHANNEL_NOT_ALLOWED until reconnect, appVersion upgrade, or auth-scope reset', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    rt.state.cachedRunners = [makeRunner('dev-1', { appVersion: '1.0.0' })];

    const invokeSpy = vi
      .spyOn(rt.controller, 'invoke')
      .mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] channel not allowed'));

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    emitControllerEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    invokeSpy.mockRejectedValueOnce(
      Object.assign(new Error('unsupported'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
    );
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { appVersion: '1.1.0' })],
      },
    });
    rt.state.cachedRunners = [makeRunner('dev-1', { appVersion: '1.1.0' })];
    invokeSpy.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] still old'));
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(3);

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(3);

    rt.state.clearMemoryCaches();
    invokeSpy.mockResolvedValueOnce({ ok: true });
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(4);
  });

  it('fences stale in-flight CHANNEL_NOT_ALLOWED across disconnect and reconnect', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    let rejectFirst!: (err: Error) => void;
    const invokeSpy = vi
      .spyOn(rt.controller, 'invoke')
      .mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            rejectFirst = rej;
          }),
      )
      .mockResolvedValueOnce({ ok: true });

    const first = rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    await Promise.resolve();
    emitControllerEvent({
      type: 'presence',
      data: { deviceId: 'dev-1', online: false, remoteControlEnabled: true },
    });
    emitControllerEvent({
      type: 'presence',
      data: { deviceId: 'dev-1', online: true, remoteControlEnabled: true, becameConnectable: true },
    });

    rejectFirst(new Error('[CHANNEL_NOT_ALLOWED] old connection'));
    await first;

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);
  });

  it('invalidates cached unsupported status and fences in-flight errors on presence appVersion upgrade', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    emitControllerEvent({
      type: 'presence',
      data: {
        deviceId: 'dev-1',
        online: true,
        remoteControlEnabled: true,
        becameConnectable: false,
        appVersion: '1.0.0',
      },
    });
    const invokeSpy = vi
      .spyOn(rt.controller, 'invoke')
      .mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] old host'));

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    emitControllerEvent({
      type: 'presence',
      data: {
        deviceId: 'dev-1',
        online: true,
        remoteControlEnabled: true,
        becameConnectable: false,
        appVersion: '1.1.0',
      },
    });

    let rejectOld!: (err: Error) => void;
    invokeSpy.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectOld = rej;
        }),
    );
    const inFlight = rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    await Promise.resolve();
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    emitControllerEvent({
      type: 'presence',
      data: {
        deviceId: 'dev-1',
        online: true,
        remoteControlEnabled: true,
        becameConnectable: false,
        appVersion: '1.2.0',
      },
    });
    rejectOld(new Error('[CHANNEL_NOT_ALLOWED] stale 1.1.0'));
    await inFlight;

    invokeSpy.mockResolvedValueOnce({ ok: true });
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(3);
  });

  it('does not invalidate an in-flight refresh when link-accept fires during ensureLink', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T12:00:00Z'));

    const { rt, emitControllerEvent } = makeRuntime();
    let resolveFirst!: (val: unknown) => void;
    const invokeSpy = vi.spyOn(rt.controller, 'invoke').mockImplementationOnce(
      () =>
        new Promise((res) => {
          emitControllerEvent({ type: 'link-accept', data: { deviceId: 'dev-1' } });
          resolveFirst = res;
        }),
    );

    const first = rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    await Promise.resolve();
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    resolveFirst({ ok: true });
    await first;

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);
  });

  it('does not stamp an upgraded appVersion as unsupported from a stale in-flight rejection', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    rt.state.cachedRunners = [makeRunner('dev-1', { appVersion: '1.0.0' })];
    let rejectOld!: (err: Error) => void;
    const invokeSpy = vi
      .spyOn(rt.controller, 'invoke')
      .mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            rejectOld = rej;
          }),
      )
      .mockResolvedValueOnce({ ok: true });

    const first = rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    await Promise.resolve();

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { appVersion: '1.1.0' })],
      },
    });
    rt.state.cachedRunners = [makeRunner('dev-1', { appVersion: '1.1.0' })];

    rejectOld(new Error('[CHANNEL_NOT_ALLOWED] old host'));
    await first;

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);
  });

  it('uses fresh confirmed devices/presence connectivity even when hydrated cachedRunners is still offline', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    rt.state.cachedRunners = [makeRunner('dev-1', { online: false, remoteControlEnabled: true })];
    const invokeSpy = vi.spyOn(rt.controller, 'invoke').mockResolvedValue({ ok: true });

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).not.toHaveBeenCalled();

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { online: true, remoteControlEnabled: true })],
      },
    });
    expect(rt.state.cachedRunners[0]?.online).toBe(false);

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);
  });

  it('prefers observed appVersion over stale cachedRunners when caching CHANNEL_NOT_ALLOWED', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    rt.state.cachedRunners = [makeRunner('dev-1', { appVersion: '1.0.0' })];

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { appVersion: '1.1.0' })],
      },
    });
    expect(rt.state.cachedRunners[0]?.appVersion).toBe('1.0.0');

    const invokeSpy = vi
      .spyOn(rt.controller, 'invoke')
      .mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] unsupported on 1.1.0'))
      .mockResolvedValueOnce({ ok: true });

    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { appVersion: '1.1.0' })],
      },
    });
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { appVersion: '1.2.0' })],
      },
    });
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(2);
  });

  it('ignores superseded or suspend-interrupted listRunners results when updating refresh connectivity', async () => {
    const { rt, emitControllerEvent } = makeRuntime();
    rt.state.cachedRunners = [makeRunner('dev-1', { online: false, remoteControlEnabled: true })];

    emitControllerEvent({
      type: 'devices',
      data: {
        directoryConfirmed: true,
        directoryComplete: true,
        runners: [makeRunner('dev-1', { online: true, remoteControlEnabled: true })],
      },
    });

    vi.spyOn(rt.controller, 'getLatestDirectorySnapshot').mockReturnValue({
      seq: 2,
      presenceEpoch: 2,
      directoryConfirmed: true,
      directoryComplete: true,
      runners: [makeRunner('dev-1', { online: true, remoteControlEnabled: true })],
    });
    vi.spyOn(rt.controller, 'listDevices')
      .mockResolvedValueOnce(
        attachDeviceListSnapshotMeta(
          [makeRunner('dev-1', { online: false, remoteControlEnabled: true })],
          { seq: 1, directoryConfirmed: true, allDirectoriesConfirmed: true, presenceEpoch: 1 },
        ),
      )
      .mockResolvedValueOnce(
        attachDeviceListSnapshotMeta([], {
          seq: 3,
          directoryConfirmed: false,
          allDirectoriesConfirmed: false,
          interruptedBySuspend: true,
        }),
      );

    await rt.listRunners();
    await rt.listRunners();

    const invokeSpy = vi.spyOn(rt.controller, 'invoke').mockResolvedValue({ ok: true });
    await rt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(invokeSpy).toHaveBeenCalledTimes(1);
  });

  it('proxies follower autoRefreshRunnerModels to the leader tab and shares throttle', async () => {
    vi.stubGlobal('BroadcastChannel', MemoryBroadcastChannel as unknown as typeof BroadcastChannel);
    const prefix = `test_auto_refresh_${Math.random()}`;
    const createTabRuntime = (tabId: string) => {
      const rt = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: null }),
        tabLeader: new TabConnectionLeader({
          tabId,
          channelName: `${prefix}_leader`,
          storageKey: `${prefix}_lease`,
          useWebLocks: false,
        }),
        hubChannelName: `${prefix}_hub`,
      });
      const authState: AuthState = {
        authenticated: true,
        region: 'cn',
        deviceId: rt.auth.deviceId,
        deviceName: rt.auth.deviceName,
        user: {
          id: 'u-auto-refresh',
          displayName: 'User',
          email: null,
          kind: 'personal',
          orgId: null,
          orgName: null,
          role: 'member',
        },
        error: null,
      };
      vi.spyOn(rt.auth, 'restoreSession').mockResolvedValue(authState);
      vi.spyOn(rt.auth, 'getState').mockReturnValue(authState);
      vi.spyOn(rt.auth, 'getRegion').mockReturnValue('cn');
      vi.spyOn(rt.controller, 'start').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'stop').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValue([makeRunner('dev-1')]);
      disposables.push(rt);
      return rt;
    };

    const leaderRt = createTabRuntime('win-leader');
    const followerRt = createTabRuntime('win-follower');
    const leaderInvoke = vi.spyOn(leaderRt.controller, 'invoke').mockResolvedValue({ ok: true });
    const followerInvoke = vi.spyOn(followerRt.controller, 'invoke').mockResolvedValue({ ok: true });

    await leaderRt.bootstrap();
    expect(leaderRt.getTabLeadership()).toBe('leader');
    await followerRt.bootstrap();
    expect(followerRt.getTabLeadership()).toBe('standby');

    await followerRt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(followerInvoke).not.toHaveBeenCalled();
    expect(leaderInvoke).toHaveBeenCalledTimes(1);
    expect(leaderInvoke).toHaveBeenCalledWith('dev-1', 'maker:provider:models-auto-refresh', [
      'model-selector-open',
    ]);

    await followerRt.autoRefreshRunnerModels('dev-1', 'model-selector-open');
    expect(leaderInvoke).toHaveBeenCalledTimes(1);
  });

  it('handles maker:provider:models-auto-refresh in demoRuntime', async () => {
    const demo = createDemoRuntime('default');
    disposables.push(demo);
    await expect(demo.autoRefreshRunnerModels('runner-studio', 'model-selector-open')).resolves.toBeUndefined();
  });
});
