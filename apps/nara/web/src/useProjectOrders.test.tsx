// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

const clock = vi.hoisted(() => ({ minute: 0 }));
vi.mock('./useMinuteClock', () => ({ useMinuteClock: () => clock.minute }));

import { api, type NaraRuntimeEvent } from './api';
import type { CustomProjectOrders } from './threadFilters';
import type { NaraProjectOrderSnapshot, RunnerDevice } from './types';
import { useProjectOrders } from './useProjectOrders';

function runner(deviceId: string, online: boolean): RunnerDevice {
  return {
    deviceId,
    name: deviceId,
    online,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.20.0',
    lastSeenAt: 1000,
    transport: 'agent-net',
    path: 'p2p-direct',
    rttMs: 5,
    linked: true,
    isSelf: false,
  };
}

const custom = (...keys: string[]): NaraProjectOrderSnapshot => ({
  projectOrder: 'custom',
  manualProjectOrder: keys,
});

describe('useProjectOrders', () => {
  let container: HTMLDivElement;
  let root: Root;
  let seen: CustomProjectOrders = new Map();
  let listener: ((event: NaraRuntimeEvent) => void) | null = null;
  const pending: Array<{ deviceId: string; resolve: (value: NaraProjectOrderSnapshot | null) => void }> = [];

  function Probe({ runners, scope }: { runners: RunnerDevice[]; scope: string }) {
    seen = useProjectOrders(runners, scope);
    return null;
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    root = createRoot(container);
    pending.length = 0;
    clock.minute = 0;
    vi.spyOn(api, 'getRunnerProjectOrder').mockImplementation(
      (deviceId) => new Promise((resolve) => pending.push({ deviceId, resolve })),
    );
    vi.spyOn(api, 'subscribeEvents').mockImplementation((fn) => {
      listener = fn;
      return () => {
        listener = null;
      };
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
  });

  const render = (runners: RunnerDevice[], scope = 'acct-1') =>
    act(() => root.render(<Probe runners={runners} scope={scope} />));

  it('starts from the cached order, keeps an away device, and drops answers a newer read replaced', async () => {
    vi.spyOn(api, 'peekCachedRunnerMeta').mockImplementation((deviceId) =>
      deviceId === 'away' ? { workdirs: [], agents: [], providers: [], projectOrder: custom('local:/w/away') } : null,
    );
    render([runner('mac', true), runner('away', false)]);
    expect(seen.get('away')).toEqual(['local:/w/away']);
    expect(pending.map((p) => p.deviceId)).toEqual(['mac']);

    act(() => listener?.({ type: 'device-config', data: { deviceId: 'mac', domains: ['projectOrder'] } }));
    expect(pending.map((p) => p.deviceId)).toEqual(['mac', 'mac']);
    await act(async () => pending[1]!.resolve(custom('local:/w/new')));
    await act(async () => pending[0]!.resolve(custom('local:/w/old')));
    expect(seen.get('mac')).toEqual(['local:/w/new']);
    expect(seen.get('away')).toEqual(['local:/w/away']);
  });

  it('reads a device again when it comes back and forgets orders from another account', async () => {
    vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    render([runner('mac', true)]);
    await act(async () => pending[0]!.resolve(custom('local:/w/a')));
    render([runner('mac', false)]);
    expect(seen.get('mac')).toEqual(['local:/w/a']);
    render([runner('mac', true)]);
    expect(pending).toHaveLength(2);
    await act(async () => pending[1]!.resolve(custom('local:/w/b')));
    expect(seen.get('mac')).toEqual(['local:/w/b']);

    render([runner('mac', true)], 'acct-2');
    expect(seen.size).toBe(0);
  });

  it('asks again on the next minute after a read that taught nothing', async () => {
    vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    const runners = [runner('mac', true)];
    render(runners);
    await act(async () => pending[0]!.resolve(null));
    expect(seen.size).toBe(0);
    clock.minute = 1;
    render(runners);
    expect(pending).toHaveLength(2);
    await act(async () => pending[1]!.resolve(custom('local:/w/a')));
    expect(seen.get('mac')).toEqual(['local:/w/a']);
  });

  it('picks up an away device order once the saved cache has loaded', () => {
    const peek = vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    render([runner('away', false)]);
    expect(seen.size).toBe(0);
    peek.mockReturnValue({ workdirs: [], agents: [], providers: [], projectOrder: custom('local:/w/away') });
    act(() => listener?.({ type: 'cache-hydrated', data: { scope: 'acct-1' } }));
    expect(seen.get('away')).toEqual(['local:/w/away']);
  });
});
