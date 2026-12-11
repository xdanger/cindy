// @vitest-environment jsdom
// Basis: The avatar border encodes live desktop-host connectivity (rhythmic amber orbit while connecting or when no desktop host is online, punchy completion animation into green upon confirmed connection, and reverting to amber orbit when all hosts drop).
// Coverage gap: Existing Nara tests cover runner sync state and StatusView grouping separately, but no test verifies stale-runner gating across reconnects, independent sync-warning badges, or AccountAvatarButton's connecting/no-devices -> just-connected -> connected -> connecting lifecycle.
// Minimal failing input: Showing connected immediately upon relay online before a fresh runner sync completes (runnersFresh=false), or cancelling/leaking timers on mid-punch disconnect, would flash a false green ring when all desktop hosts went offline during the disconnect.
// Tier: unit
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

import { I18nProvider } from '../i18n';
import type { RunnerDevice } from '../types';
import { attachDeviceListSnapshotMeta } from '../net/browserController';
import { BrowserThreadAggregator, type ThreadControllerPort } from '../net/threads';
import {
  AVATAR_CONNECT_PUNCH_MS,
  AccountAvatarButton,
  reconcileRunnersWithNewerPresence,
  resolveServerConnectionState,
  type RecentPresenceSnapshot,
  type ServerConnectionState,
} from './AccountAvatarButton';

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

describe('resolveServerConnectionState', () => {
  it('waits for both an online controller and fresh runner status before reporting connected', () => {
    // Relay offline/connecting -> always connecting even with stale online runner counts
    expect(resolveServerConnectionState('connecting', 2, true)).toBe('connecting');
    expect(resolveServerConnectionState('reconnecting', 1, false)).toBe('connecting');
    expect(resolveServerConnectionState(null, 1, true)).toBe('connecting');

    // Relay just came back online, runner snapshot still stale -> stay connecting until refresh completes
    expect(resolveServerConnectionState('online', 1, false)).toBe('connecting');
    expect(resolveServerConnectionState('online', 0, false)).toBe('connecting');

    // Fresh runner snapshot confirmed online with 0 available hosts -> no-devices
    expect(resolveServerConnectionState('online', 0, true)).toBe('no-devices');

    // Fresh runner snapshot confirmed with >= 1 online host -> connected
    expect(resolveServerConnectionState('online', 1, true)).toBe('connected');
    expect(resolveServerConnectionState('online', 3, true)).toBe('connected');
  });

  it('preserves a mid-sync offline presence event when reconciling a completing sync snapshot', () => {
    const syncRunners = [
      makeRunner({ deviceId: 'mac-1', online: true, busy: true, lastSeenAt: 10_000 }),
      makeRunner({ deviceId: 'mac-2', online: true, lastSeenAt: 10_000 }),
    ];
    const recentPresence = new Map<string, RecentPresenceSnapshot>([
      // Older presence from before the sync started -> must not clobber fresh sync snapshot
      ['mac-2', { epoch: 2, online: false, lastSeenAt: 9_000 }],
      // Newer offline presence that arrived while the sync was in flight -> must win
      ['mac-1', { epoch: 5, online: false, lastSeenAt: 12_000 }],
    ]);

    const reconciled = reconcileRunnersWithNewerPresence(syncRunners, recentPresence, 3);
    expect(reconciled.find((r) => r.deviceId === 'mac-1')).toMatchObject({
      online: false,
      busy: false,
      lastSeenAt: 12_000,
    });
    expect(reconciled.find((r) => r.deviceId === 'mac-2')).toMatchObject({
      online: true,
      lastSeenAt: 10_000,
    });

    // When the sole online runner disconnects mid-sync, connection state stays no-devices instead of green
    const soleReconciled = reconcileRunnersWithNewerPresence(
      [makeRunner({ deviceId: 'mac-1', online: true })],
      recentPresence,
      3,
    );
    const onlineCount = soleReconciled.filter((r) => r.online && r.remoteControlEnabled).length;
    expect(resolveServerConnectionState('online', onlineCount, true)).toBe('no-devices');
  });

  it('propagates per-call directoryConfirmed=false and reconciles mid-sync offline presence before returning shared results', async () => {
    const failedController: ThreadControllerPort = {
      listDevices: async () =>
        attachDeviceListSnapshotMeta([], {
          directoryConfirmed: false,
          presenceEpoch: 1,
        }),
      ensureLink: async () => undefined,
      subscribe: async () => undefined,
      invoke: async <T,>() => [] as unknown as T,
    };
    const failedAgg = new BrowserThreadAggregator(failedController);
    const failedRes = await failedAgg.syncAllDetailed({ status: 'active' });
    expect(failedRes.response.runners).toEqual([]);
    expect(failedRes.response.directoryConfirmed).toBe(false);
    expect(
      resolveServerConnectionState('online', 0, failedRes.response.directoryConfirmed !== false),
    ).toBe('connecting');

    // Simulate a runner going offline while sessions:list is in flight; shared sync result must return offline
    let midSyncOffline = false;
    const racingController: ThreadControllerPort = {
      listDevices: async () =>
        attachDeviceListSnapshotMeta([makeRunner({ deviceId: 'mac-1', online: true })], {
          directoryConfirmed: true,
          presenceEpoch: 4,
        }),
      reconcileDevicesWithLivePresence: (devices, sinceEpoch) => {
        expect(sinceEpoch).toBe(4);
        if (!midSyncOffline) return [...devices];
        return devices.map((d) => (d.deviceId === 'mac-1' ? { ...d, online: false, busy: false } : d));
      },
      ensureLink: async () => undefined,
      subscribe: async () => undefined,
      invoke: async <T,>() => {
        midSyncOffline = true;
        return [] as unknown as T;
      },
    };
    const racingAgg = new BrowserThreadAggregator(racingController);
    const racingRes = await racingAgg.syncAllDetailed({ status: 'active' });
    expect(racingRes.response.directoryConfirmed).toBe(true);
    expect(racingRes.response.runners[0]?.online).toBe(false);
  });
});

describe('AccountAvatarButton connection ring lifecycle', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  function renderAvatar(props: {
    connectionState: ServerConnectionState;
    onlineRunnerCount: number;
    partialSyncWarning?: boolean;
  }): HTMLButtonElement {
    act(() => {
      root.render(
        <I18nProvider>
          <AccountAvatarButton
            initials="YU"
            displayName="Yu"
            accountOpen={false}
            connectionState={props.connectionState}
            onlineRunnerCount={props.onlineRunnerCount}
            partialSyncWarning={props.partialSyncWarning}
            onClick={() => undefined}
          />
        </I18nProvider>,
      );
    });
    const button = container.querySelector('button.nara-avatar-btn');
    if (!(button instanceof HTMLButtonElement)) {
      throw new Error('Expected AccountAvatarButton to render a button');
    }
    return button;
  }

  it('orbits while connecting or when no hosts are online, plays punch on connect, settles to green, and reverts on disconnect', () => {
    // 1. Initial connecting state: yellow orbiting light-band, "Connecting…" label, no warning dot
    let btn = renderAvatar({
      connectionState: 'connecting',
      onlineRunnerCount: 0,
      partialSyncWarning: true,
    });
    expect(btn.dataset.connectionStatus).toBe('connecting');
    expect(btn.dataset.connectionPhase).toBe('connecting');
    expect(btn.title).toContain('Connecting');
    expect(btn.querySelector('.nara-avatar-orbit-spinner')).not.toBeNull();
    expect(btn.querySelector('.nara-avatar-punch-wave')).toBeNull();
    expect(btn.querySelector('.nara-avatar-alert-dot')).toBeNull();

    // 2. Directory confirmed empty / all hosts offline: keeps orbiting yellow ring, accurate label
    btn = renderAvatar({
      connectionState: 'no-devices',
      onlineRunnerCount: 0,
      partialSyncWarning: false,
    });
    expect(btn.dataset.connectionStatus).toBe('no-devices');
    expect(btn.dataset.connectionPhase).toBe('connecting');
    expect(btn.title).toContain('No online devices');
    expect(btn.querySelector('.nara-avatar-orbit-spinner')).not.toBeNull();

    // 3. Connect -> plays just-connected punch animation
    btn = renderAvatar({
      connectionState: 'connected',
      onlineRunnerCount: 1,
      partialSyncWarning: false,
    });
    expect(btn.dataset.connectionStatus).toBe('connected');
    expect(btn.dataset.connectionPhase).toBe('just-connected');
    expect(btn.title).toContain('1 online');
    expect(btn.querySelector('.nara-avatar-punch-wave')).not.toBeNull();
    expect(btn.querySelector('.nara-avatar-punch-flash')).not.toBeNull();
    expect(btn.querySelector('.nara-avatar-orbit-spinner')).not.toBeNull();

    // 4. After punch duration -> settles into steady green ring without orbit/punch elements
    act(() => {
      vi.advanceTimersByTime(AVATAR_CONNECT_PUNCH_MS);
    });
    expect(btn.dataset.connectionPhase).toBe('connected');
    expect(btn.querySelector('.nara-avatar-orbit-spinner')).toBeNull();
    expect(btn.querySelector('.nara-avatar-punch-wave')).toBeNull();

    // Sync warning dot remains visible independently while connected
    btn = renderAvatar({
      connectionState: 'connected',
      onlineRunnerCount: 1,
      partialSyncWarning: true,
    });
    expect(btn.dataset.connectionPhase).toBe('connected');
    expect(btn.querySelector('.nara-avatar-alert-dot.warn')).not.toBeNull();

    // 5. All desktop hosts go offline -> immediately reverts to yellow orbiting ring
    btn = renderAvatar({
      connectionState: 'no-devices',
      onlineRunnerCount: 0,
      partialSyncWarning: true,
    });
    expect(btn.dataset.connectionStatus).toBe('no-devices');
    expect(btn.dataset.connectionPhase).toBe('connecting');
    expect(btn.querySelector('.nara-avatar-orbit-spinner')).not.toBeNull();
    expect(btn.querySelector('.nara-avatar-alert-dot')).toBeNull();
  });

  it('cancels an in-flight punch timer if all hosts disconnect mid-transition and replays on reconnect', () => {
    renderAvatar({ connectionState: 'connecting', onlineRunnerCount: 0 });

    // Start connect punch
    let btn = renderAvatar({ connectionState: 'connected', onlineRunnerCount: 1 });
    expect(btn.dataset.connectionPhase).toBe('just-connected');

    // Drop before the punch finishes
    act(() => {
      vi.advanceTimersByTime(Math.floor(AVATAR_CONNECT_PUNCH_MS / 2));
    });
    btn = renderAvatar({ connectionState: 'no-devices', onlineRunnerCount: 0 });
    expect(btn.dataset.connectionPhase).toBe('connecting');

    // Stale timer must not flip phase back to connected
    act(() => {
      vi.advanceTimersByTime(AVATAR_CONNECT_PUNCH_MS);
    });
    expect(btn.dataset.connectionPhase).toBe('connecting');

    // Reconnecting replays the punch animation cleanly
    btn = renderAvatar({ connectionState: 'connected', onlineRunnerCount: 2 });
    expect(btn.dataset.connectionPhase).toBe('just-connected');
    act(() => {
      vi.advanceTimersByTime(AVATAR_CONNECT_PUNCH_MS);
    });
    expect(btn.dataset.connectionPhase).toBe('connected');
  });

  it('mounts directly into steady connected state without replaying the punch animation', () => {
    const btn = renderAvatar({ connectionState: 'connected', onlineRunnerCount: 2 });
    expect(btn.dataset.connectionStatus).toBe('connected');
    expect(btn.dataset.connectionPhase).toBe('connected');
    expect(btn.querySelector('.nara-avatar-punch-wave')).toBeNull();
    expect(btn.querySelector('.nara-avatar-orbit-spinner')).toBeNull();
  });

  it('binds unique SVG gradient and sheen definitions per avatar instance without ID collisions', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <AccountAvatarButton
            initials="YD"
            displayName="Desktop"
            accountOpen={false}
            connectionState="connected"
            onlineRunnerCount={1}
            onClick={() => undefined}
          />
          <AccountAvatarButton
            initials="YD"
            displayName="Mobile"
            accountOpen={false}
            connectionState="connecting"
            onlineRunnerCount={0}
            onClick={() => undefined}
          />
        </I18nProvider>,
      );
    });

    const buttons = [...container.querySelectorAll('button.nara-avatar-btn')];
    expect(buttons).toHaveLength(2);

    const gradientIds = new Set<string>();
    for (const btn of buttons) {
      const arc = btn.querySelector('circle.nara-avatar-connected-arc');
      const sheen = btn.querySelector('circle.nara-avatar-connected-sheen');
      const arcStroke = arc?.getAttribute('stroke') ?? '';
      const sheenStroke = sheen?.getAttribute('stroke') ?? '';
      const arcMatch = /^url\(#([A-Za-z0-9_-]+)\)$/.exec(arcStroke);
      const sheenMatch = /^url\(#([A-Za-z0-9_-]+)\)$/.exec(sheenStroke);
      expect(arcMatch).not.toBeNull();
      expect(sheenMatch).not.toBeNull();

      const arcGradId = arcMatch![1];
      const sheenGradId = sheenMatch![1];
      expect(arcGradId).not.toBe(sheenGradId);
      expect(btn.querySelector(`linearGradient#${arcGradId} stop`)).not.toBeNull();
      expect(btn.querySelector(`linearGradient#${sheenGradId} stop`)).not.toBeNull();
      gradientIds.add(arcGradId);
      gradientIds.add(sheenGradId);
    }

    expect(gradientIds.size).toBe(4);
  });

  it('renders a safe avatar image with no-referrer, falls back to initials on error, and rejects unsafe schemes', () => {
    const renderAvatar = (avatarUrl: string | null | undefined) => {
      act(() => {
        root.render(
          <I18nProvider>
            <AccountAvatarButton
              initials="YJ"
              avatarUrl={avatarUrl}
              displayName="Yunjie"
              accountOpen={false}
              connectionState="connected"
              onlineRunnerCount={1}
              onClick={() => undefined}
            />
          </I18nProvider>,
        );
      });
    };

    renderAvatar('https://cdn.example.com/me.png');
    const img = container.querySelector('img.nara-avatar-img');
    expect(img?.getAttribute('src')).toBe('https://cdn.example.com/me.png');
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(container.querySelector('.nara-avatar-initials')?.classList.contains('has-image')).toBe(true);

    act(() => {
      img?.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('img.nara-avatar-img')).toBeNull();
    expect(container.querySelector('.nara-avatar-initials')?.textContent).toBe('YJ');

    renderAvatar('https://cdn.example.com/me-v2.png');
    expect(container.querySelector('img.nara-avatar-img')?.getAttribute('src')).toBe(
      'https://cdn.example.com/me-v2.png',
    );

    renderAvatar('data:image/png;base64,AAAA');
    expect(container.querySelector('img.nara-avatar-img')?.getAttribute('src')).toBe(
      'data:image/png;base64,AAAA',
    );

    for (const unsafe of ['http://cdn.example.com/me.png', 'javascript:alert(1)', 'data:text/html,x']) {
      renderAvatar(unsafe);
      expect(container.querySelector('img.nara-avatar-img')).toBeNull();
      expect(container.querySelector('.nara-avatar-initials')?.textContent).toBe('YJ');
    }
  });

  it('silently retries a failed account avatar once when server connectivity leaves connecting', () => {
    const renderState = (connectionState: ServerConnectionState) => {
      act(() => {
        root.render(
          <I18nProvider>
            <AccountAvatarButton
              initials="YJ"
              avatarUrl="https://cdn.example.com/me.png"
              displayName="Yunjie"
              accountOpen={false}
              connectionState={connectionState}
              onlineRunnerCount={0}
              onClick={() => undefined}
            />
          </I18nProvider>,
        );
      });
    };

    renderState('connecting');
    act(() => {
      container.querySelector('img.nara-avatar-img')?.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('img.nara-avatar-img')).toBeNull();

    renderState('no-devices');
    expect(container.querySelector('img.nara-avatar-img')?.getAttribute('src')).toBe(
      'https://cdn.example.com/me.png',
    );

    act(() => {
      container.querySelector('img.nara-avatar-img')?.dispatchEvent(new Event('error'));
    });
    renderState('connecting');
    renderState('connected');
    expect(container.querySelector('img.nara-avatar-img')).toBeNull();
  });
});
