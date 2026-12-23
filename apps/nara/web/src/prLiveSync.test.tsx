// @vitest-environment jsdom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PR_REFS_CHANGED_CHANNEL,
  PR_STATUS_CHANGED_CHANNEL,
  providerShareHostPeer,
  sharedTaskHostPeer,
  type RemoteCollectionListResponse,
  type RemoteResource,
  type RemoteResourceGetRequest,
} from '@cindy/device-link';
import type { PrStatusResult, SessionPrRef } from '@cindy/maker-shared';
import type { NaraRuntimeEvent } from './net/runtimeContract';
import { resolvePrAttentionTone } from './prSignal';
import { mergePrEntries, type ThreadPrEntry } from './prStatus';

const { getThreadPrStatus, runtimeListeners } = vi.hoisted(() => {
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
  return {
    getThreadPrStatus: vi.fn<
      (
        threadId: string,
        skip?: readonly string[],
        signal?: AbortSignal,
        options?: { bypassPrewarm?: boolean },
      ) => Promise<ThreadPrEntry[]>
    >(),
    runtimeListeners: new Set<(event: NaraRuntimeEvent) => void>(),
  };
});

vi.mock('./api', () => ({
  api: {
    getThreadPrStatus,
    subscribeEvents: (listener: (event: NaraRuntimeEvent) => void) => {
      runtimeListeners.add(listener);
      return () => runtimeListeners.delete(listener);
    },
  },
}));

import { createDemoRuntime } from './dev/demoRuntime';
import { DEMO_GHOST_CARDS_SESSION_ID } from './dev/demoGhostCards';
import { DEMO_WORK_FOLD_SESSION_ID } from './dev/demoWorkFold';
import {
  cardNeedsReloadForPrStatus,
  createGhostCardStore,
  type GhostCardStore,
  type GhostCardTransport,
} from './ghostCards/ghostCardCache';
import { usePluginResultCard } from './ghostCards/useGhostCard';
import { handleInboundPush } from './net/controller/lifecycle';
import type { ControllerContext } from './net/controller/types';
import { createSharedNaraRpcHandlers } from './net/rpcContract';
import type { NaraRuntime } from './net/runtimeContract';
import { createRuntimeState, type BrowserRuntimeContext } from './net/runtime/context';
import { handleRemoteHubEvent } from './net/runtime/followerSync';
import { getThreadPrStatus as runtimeGetThreadPrStatus, prewarmPrRefsForDevice } from './net/runtime/projects';
import { bindControllerEvents } from './net/runtime/wiring';
import {
  acceptPrPushOwnerStamp,
  applyDevicePrStatus,
  clearThreadPrStatusCache,
  observePrPushRuntimeEvent,
  observePrReadRuntimeEvent,
  readLatestAuthoritativeDevicePrStatus,
  readLatestDevicePrStatus,
  recordPolledPrStatus,
  resetPrPushOwnerFence,
  setPrPushAuthScope,
  subscribeDevicePrStatusChanges,
  subscribeThreadPrRefsInvalidation,
  syncGhostCardPrStatuses,
  threadPrCache,
} from './threadPrStatusCache';
import { useThreadPrStatus } from './useThreadPrStatus';
import type { RunnerDevice } from './types';

function makeRef(sessionId: string, prNumber: number, lastSeenAt = prNumber * 10): SessionPrRef {
  return {
    id: `${sessionId}-pr-${prNumber}`,
    sessionId,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    url: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    firstSeenAt: 1,
    lastSeenAt,
  };
}

function makeStatus(
  prNumber: number,
  status: 'open' | 'draft' | 'merged' | 'closed',
  patch: Partial<Extract<PrStatusResult, { ok: true }>> = {},
): Extract<PrStatusResult, { ok: true }> {
  return {
    ok: true,
    owner: 'makecindy',
    repo: 'cindy',
    prNumber,
    status,
    title: `PR ${prNumber}`,
    htmlUrl: `https://github.com/makecindy/cindy/pull/${prNumber}`,
    branch: `feat/pr-${prNumber}`,
    unresolvedCount: 0,
    ...patch,
  };
}

function makePrCardResource(
  sessionId: string,
  callId: string,
  revision: string,
  status: Record<string, unknown>,
  extraData: Record<string, unknown> = {},
): RemoteResource {
  const prNumber = typeof status.prNumber === 'number' ? status.prNumber : 136;
  const htmlUrl =
    typeof status.htmlUrl === 'string'
      ? status.htmlUrl
      : `https://github.com/makecindy/cindy/pull/${prNumber}`;
  const prState = typeof status.status === 'string' ? status.status : 'open';
  return {
    ref: {
      collectionId: 'plugin-results',
      kind: 'card',
      id: JSON.stringify([sessionId, callId]),
    },
    display: { title: 'GitHub' },
    links: [],
    revision,
    blocks: [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          pluginId: 'cindy-github',
          revision,
          items: [{ id: 'link:0', label: `#${prNumber}`, url: htmlUrl, prState }],
          prStatus: [{ key: `makecindy/cindy#${prNumber}`, fallback: [], status }],
          ...extraData,
        },
      },
    ],
  };
}

function makeRunner(deviceId: string): RunnerDevice {
  return {
    deviceId,
    name: deviceId,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.1.200',
    lastSeenAt: 1,
    transport: 'device-link',
    path: null,
    rttMs: 10,
    linked: true,
    isSelf: false,
  };
}

function createRuntimeHarness(opts: {
  scope?: string | null;
  follower?: boolean;
  invoke?: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>;
} = {}) {
  const controllerListeners = new Set<(ev: { type: string; data: unknown }) => void>();
  const broadcasted: NaraRuntimeEvent[] = [];
  const emittedLocal: NaraRuntimeEvent[] = [];
  const invoke = vi.fn(opts.invoke ?? (async () => []));
  const follower = opts.follower ?? false;
  const base = createRuntimeState({
    facade: {} as BrowserRuntimeContext['facade'],
    auth: {
      getState: () => ({
        authenticated: Boolean(opts.scope),
        region: 'global',
        deviceId: 'web-1',
        deviceName: 'Web',
        user: opts.scope ? { id: opts.scope.slice(opts.scope.indexOf(':') + 1), displayName: 'Alex' } : null,
        error: null,
      }),
    } as unknown as BrowserRuntimeContext['auth'],
    controller: {
      invoke,
      onEvent: (listener: (ev: { type: string; data: unknown }) => void) => {
        controllerListeners.add(listener);
        return () => controllerListeners.delete(listener);
      },
      isPeerUsingCompatibilityRelay: () => false,
    } as unknown as BrowserRuntimeContext['controller'],
    aggregator: {
      applyRemotePush: () => false,
      isErrorAttentionExpired: () => false,
      getCachedThread: () => undefined,
      markExecutorOnline: () => undefined,
      invalidateRunningProgressBaseline: () => undefined,
      expireBackoffCooldownForErrorCode: () => undefined,
    } as unknown as BrowserRuntimeContext['aggregator'],
    tabLeader: {
      getState: () => (follower ? 'standby' : 'leader'),
      getLeaderTabId: () => 'leader-1',
    } as unknown as BrowserRuntimeContext['tabLeader'],
    liveThreads: {
      applyRemotePushResult: () => ({ snapshot: null, stale: false }),
      dropGenerations: () => [],
      dropGeneration: () => false,
    } as unknown as BrowserRuntimeContext['liveThreads'],
    localCache: {} as BrowserRuntimeContext['localCache'],
    deviceConfigs: {
      handleRemotePush: () => undefined,
      handleDevicePresence: () => undefined,
      handleLinkClosed: () => undefined,
      handleLinkAccepted: () => undefined,
    } as unknown as BrowserRuntimeContext['deviceConfigs'],
  });
  base.tabHub = {
    broadcastEvent: (ev: NaraRuntimeEvent) => {
      broadcasted.push(ev);
    },
    hasCrossedAccountBoundary: () => false,
  } as unknown as BrowserRuntimeContext['tabHub'];
  base.cachedRunners = [makeRunner('dev-1')];
  base.activeScope = opts.scope ?? 'global:user-1';
  const runtime = Object.assign(base, {
    isFollowerProxy: () => follower,
    getCurrentScope: () => base.activeScope,
    applyRemotePushToLocalCache: () => undefined,
    invalidateUsageProviderList: () => undefined,
    clearConfirmedSubscriptionsForDevice: () => undefined,
    clearValidatedAnchorsForDevice: () => undefined,
    flushPendingOfflineRevalidationsForDevice: () => undefined,
    resubscribeAllHubPeers: () => undefined,
    discardUnopenedTranscriptOnHistoryRemoval: () => undefined,
    runOrProxy: async <T,>(_method: string, _args: unknown[], localFn: () => Promise<T>) => localFn(),
    usageInvoke: () => (deviceId: string, channel: string, args: unknown[]) =>
      invoke(deviceId, channel, args),
  }) as unknown as BrowserRuntimeContext;
  runtime.listeners.add((ev) => emittedLocal.push(ev));
  const unbindController = bindControllerEvents(runtime);
  const emitController = (ev: { type: string; data: unknown }) => {
    for (const listener of [...controllerListeners]) listener(ev);
  };
  return {
    runtime,
    invoke,
    broadcasted,
    emittedLocal,
    emitController,
    dispose: () => {
      runtime.disposed = true;
      unbindController();
    },
  };
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { value: hidden, configurable: true });
  Object.defineProperty(document, 'visibilityState', {
    value: hidden ? 'hidden' : 'visible',
    configurable: true,
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('handleInboundPush ownerStamp propagation', () => {
  it('preserves ownerStamp on emitted remote-push events and omits it when absent', () => {
    const emitted: Array<{ type: string; data: unknown }> = [];
    const ctx = {
      emit: (ev: { type: string; data: unknown }) => emitted.push(ev),
      peerSupportsCapability: () => false,
    } as unknown as ControllerContext;

    handleInboundPush(ctx, 'dev-1', {
      channel: PR_STATUS_CHANGED_CHANNEL,
      payload: makeStatus(42, 'merged'),
      ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 3 },
    });
    handleInboundPush(ctx, 'dev-1', {
      channel: PR_REFS_CHANGED_CHANNEL,
      payload: { sessionId: 's1' },
    });

    expect(emitted[0]).toEqual({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: makeStatus(42, 'merged'),
        ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 3 },
      },
    });
    expect(emitted[1]).toEqual({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
      },
    });
    expect('ownerStamp' in (emitted[1]!.data as Record<string, unknown>)).toBe(false);
  });
});

describe('ownerStamp fencing, scoped peer rejection, and reconnect/auth resets', () => {
  beforeEach(() => {
    clearThreadPrStatusCache();
  });

  it('enforces required ownerStamp, matching dataOwnerId, monotonic ownerGeneration, and rejects scoped peers', () => {
    expect(acceptPrPushOwnerStamp('mac', undefined, 'u1')).toBe(false);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1 }, null)).toBe(false);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u2', ownerGeneration: 1 }, 'u1')).toBe(false);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: -1 }, 'u1')).toBe(false);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1.5 }, 'u1')).toBe(false);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 2 }, 'u1')).toBe(true);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1 }, 'u1')).toBe(false);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 2 }, 'u1')).toBe(true);
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 3 }, 'u1')).toBe(true);

    resetPrPushOwnerFence('mac');
    expect(acceptPrPushOwnerStamp('mac', { dataOwnerId: 'u1', ownerGeneration: 1 }, 'u1')).toBe(true);

    const sharedPeer = sharedTaskHostPeer('task-1', 'dev-1');
    const providerPeer = providerShareHostPeer('share-1', 'dev-1');
    expect(
      observePrPushRuntimeEvent(
        {
          type: 'remote-push',
          data: {
            deviceId: sharedPeer,
            channel: PR_STATUS_CHANGED_CHANNEL,
            payload: makeStatus(10, 'merged'),
            ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
          },
        },
        'u1',
      ),
    ).toEqual({ handled: true, accepted: false });
    expect(
      observePrPushRuntimeEvent(
        {
          type: 'remote-push',
          data: {
            deviceId: providerPeer,
            channel: PR_REFS_CHANGED_CHANNEL,
            payload: { sessionId: 's1' },
            ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
          },
        },
        'u1',
      ),
    ).toEqual({ handled: true, accepted: false });
  });

  it('resets ownerGeneration fence on link-closed, link-accept, offline presence, controller status drop, and auth switch', () => {
    setPrPushAuthScope('global:u1');
    const pushAt = (gen: number, prNumber: number) =>
      observePrPushRuntimeEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: makeStatus(prNumber, 'open', { observedAt: 1000 }),
          ownerStamp: { dataOwnerId: 'u1', ownerGeneration: gen },
        },
      });

    expect(pushAt(5, 1).accepted).toBe(true);
    expect(pushAt(1, 2).accepted).toBe(false);

    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    expect(pushAt(1, 2).accepted).toBe(true);

    expect(pushAt(4, 3).accepted).toBe(true);
    expect(pushAt(2, 4).accepted).toBe(false);
    observePrReadRuntimeEvent({
      type: 'link-accept',
      data: { deviceId: 'dev-1', appVersion: '0.1.200', allowlistHash: 'same', capabilities: [] },
    });
    observePrReadRuntimeEvent({
      type: 'link-accept',
      data: { deviceId: 'dev-1', appVersion: '0.1.200', allowlistHash: 'same', capabilities: [] },
    });
    expect(pushAt(1, 4).accepted).toBe(true);

    expect(pushAt(6, 5).accepted).toBe(true);
    observePrReadRuntimeEvent({
      type: 'presence',
      data: { deviceId: 'dev-1', online: false, remoteControlEnabled: true },
    });
    expect(pushAt(1, 6).accepted).toBe(true);

    expect(pushAt(7, 7).accepted).toBe(true);
    observePrReadRuntimeEvent({ type: 'status', data: { status: 'reconnecting' } });
    expect(pushAt(1, 8).accepted).toBe(true);

    observePrReadRuntimeEvent({
      type: 'auth',
      data: {
        authenticated: true,
        region: 'global',
        deviceId: 'web-1',
        deviceName: 'Web',
        user: { id: 'u2', displayName: 'Bob' },
        error: null,
      },
    });
    expect(pushAt(1, 9).accepted).toBe(false);
    expect(
      observePrPushRuntimeEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: makeStatus(9, 'open'),
          ownerStamp: { dataOwnerId: 'u2', ownerGeneration: 1 },
        },
      }).accepted,
    ).toBe(true);
  });
});

describe('runtime prewarmedPrRefs invalidation and leader/follower forwarding', () => {
  beforeEach(() => {
    clearThreadPrStatusCache();
  });

  it('invalidates completed and in-flight prewarmedPrRefs for affected session only, drops rejected pushes, and forwards ownerStamp to follower', async () => {
    let resolveListAll!: (value: unknown) => void;
    let listAllCalls = 0;
    const { runtime, invoke, broadcasted, emitController, dispose } = createRuntimeHarness({
      scope: 'global:user-1',
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list-all') {
          listAllCalls += 1;
          if (listAllCalls === 1) {
            return [makeRef('s1', 10), makeRef('s2', 20)];
          }
          return new Promise((resolve) => {
            resolveListAll = resolve;
          });
        }
        if (channel === 'git-context:pr-refs:list') {
          return args?.[0] === 's1' ? [makeRef('s1', 10), makeRef('s1', 11)] : [makeRef('s2', 20)];
        }
        if (channel === 'git-context:pr-status') {
          return [makeStatus(10, 'open'), makeStatus(11, 'open'), makeStatus(20, 'open')];
        }
        return [];
      },
    });

    expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(true);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);

    emitController({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'wrong-user', ownerGeneration: 1 },
      },
    });
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(true);
    expect(broadcasted).toHaveLength(0);

    emitController({
      type: 'remote-push',
      data: {
        deviceId: sharedTaskHostPeer('t-1', 'dev-1'),
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 1 },
      },
    });
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(true);
    expect(broadcasted).toHaveLength(0);

    emitController({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 2 },
      },
    });
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);
    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]).toEqual({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 2 },
      },
    });

    const entriesS1 = await runtimeGetThreadPrStatus(runtime, 'dev-1::s1');
    expect(entriesS1.map((item) => item.ref.prNumber)).toEqual([11, 10]);
    expect(invoke.mock.calls.some((call) => call[1] === 'git-context:pr-refs:list' && (call[2] as unknown[])[0] === 's1')).toBe(true);

    const callsBeforeS2 = invoke.mock.calls.length;
    const entriesS2 = await runtimeGetThreadPrStatus(runtime, 'dev-1::s2');
    expect(entriesS2.map((item) => item.ref.prNumber)).toEqual([20]);
    expect(
      invoke.mock.calls
        .slice(callsBeforeS2)
        .some((call) => call[1] === 'git-context:pr-refs:list'),
    ).toBe(false);

    runtime.prewarmedPrRefs.clear();
    const inFlightPrewarm = prewarmPrRefsForDevice(runtime, 'dev-1');
    emitController({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 2 },
      },
    });
    resolveListAll([makeRef('s1', 10), makeRef('s2', 20)]);
    expect(await inFlightPrewarm).toBe(true);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);
    expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);

    const follower = createRuntimeHarness({ scope: 'global:user-1', follower: true });
    const followerInvalidated = vi.fn();
    const offInv = subscribeThreadPrRefsInvalidation('dev-1::s1', followerInvalidated);
    handleRemoteHubEvent(follower.runtime, broadcasted[0]!, {
      fromLeaderTabId: 'leader-1',
      hasAccountScope: true,
      accountScope: 'global:user-1',
    });
    expect(followerInvalidated).toHaveBeenCalledTimes(1);
    expect(follower.emittedLocal).toContainEqual(broadcasted[0]);

    handleRemoteHubEvent(
      follower.runtime,
      {
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: PR_REFS_CHANGED_CHANNEL,
          payload: { sessionId: 's1' },
          ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 1 },
        },
      },
      {
        fromLeaderTabId: 'leader-1',
        hasAccountScope: true,
        accountScope: 'global:user-1',
      },
    );
    expect(followerInvalidated).toHaveBeenCalledTimes(1);
    offInv();
    follower.dispose();
    dispose();
  });

  it('bypasses completed and in-flight prewarmedPrRefs when a Ghost Card reveals a missing PR', async () => {
    let resolveListAll!: (value: unknown) => void;
    let listAllCalls = 0;
    const { runtime, invoke, dispose } = createRuntimeHarness({
      scope: 'global:user-1',
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list-all') {
          listAllCalls += 1;
          if (listAllCalls === 1) {
            return [makeRef('s1', 10), makeRef('s2', 20)];
          }
          return new Promise((resolve) => {
            resolveListAll = resolve;
          });
        }
        if (channel === 'git-context:pr-refs:list') {
          return args?.[0] === 's1' ? [makeRef('s1', 10), makeRef('s1', 99)] : [makeRef('s2', 20)];
        }
        if (channel === 'git-context:pr-status') {
          return [makeStatus(10, 'open'), makeStatus(99, 'open'), makeStatus(20, 'open')];
        }
        return [];
      },
    });
    try {
      expect(await prewarmPrRefsForDevice(runtime, 'dev-1')).toBe(true);
      const invalidated = vi.fn();
      const off = subscribeThreadPrRefsInvalidation('dev-1::s1', invalidated);
      syncGhostCardPrStatuses('dev-1', 's1', makePrCardResource('s1', 'pr-99', 'r1', makeStatus(99, 'open')).blocks);
      expect(invalidated).toHaveBeenCalledTimes(1);
      expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);
      expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);
      const entries = await runtimeGetThreadPrStatus(runtime, 'dev-1::s1');
      expect(entries.map((entry) => entry.ref.prNumber)).toEqual([99, 10]);
      expect(
        invoke.mock.calls.some(
          (call) => call[1] === 'git-context:pr-refs:list' && (call[2] as unknown[])[0] === 's1',
        ),
      ).toBe(true);

      runtime.prewarmedPrRefs.clear();
      const inFlight = prewarmPrRefsForDevice(runtime, 'dev-1');
      syncGhostCardPrStatuses('dev-1', 's1', makePrCardResource('s1', 'pr-100', 'r1', makeStatus(100, 'open')).blocks);
      resolveListAll([makeRef('s1', 10), makeRef('s2', 20)]);
      expect(await inFlight).toBe(true);
      expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);
      expect(runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);
      off();
    } finally {
      dispose();
    }
  });

  it('bypasses leader completed and in-flight prewarmedPrRefs on follower card-triggered RPC refresh while keeping legacy callers compatible', async () => {
    let resolveListAll!: (value: unknown) => void;
    let listAllCalls = 0;
    const leader = createRuntimeHarness({
      scope: 'global:user-1',
      invoke: async (_deviceId, channel, args) => {
        if (channel === 'git-context:pr-refs:list-all') {
          listAllCalls += 1;
          if (listAllCalls === 1) {
            return [makeRef('s1', 10), makeRef('s2', 20)];
          }
          return new Promise((resolve) => {
            resolveListAll = resolve;
          });
        }
        if (channel === 'git-context:pr-refs:list') {
          return args?.[0] === 's1' ? [makeRef('s1', 10), makeRef('s1', 99)] : [makeRef('s2', 20)];
        }
        if (channel === 'git-context:pr-status') {
          return [makeStatus(10, 'open'), makeStatus(99, 'open'), makeStatus(20, 'open')];
        }
        return [];
      },
    });
    const leaderFacade = {
      getThreadPrStatus: vi.fn(
        (
          threadId: string,
          skipStatusFor?: readonly string[],
          signal?: AbortSignal,
          options?: { bypassPrewarm?: boolean },
        ) => runtimeGetThreadPrStatus(leader.runtime, threadId, skipStatusFor, signal, options),
      ),
    } as unknown as NaraRuntime;
    const rpcHandlers = createSharedNaraRpcHandlers(leaderFacade);
    const follower = createRuntimeHarness({ scope: 'global:user-1', follower: true });
    const proxiedCalls: unknown[][] = [];
    (follower.runtime as unknown as { runOrProxy: (method: string, args: unknown[]) => Promise<unknown> }).runOrProxy =
      async (method, args) => {
        proxiedCalls.push([method, ...args]);
        if (method === 'getThreadPrStatus') {
          return rpcHandlers.getThreadPrStatus(
            args as [string, readonly string[]?, { bypassPrewarm?: boolean }?],
            {
              callerTabId: 'follower-1',
              signal: new AbortController().signal,
              onProgress: () => undefined,
            },
          );
        }
        return [];
      };

    try {
      expect(await prewarmPrRefsForDevice(leader.runtime, 'dev-1')).toBe(true);
      expect(leader.runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(true);

      const bypassed = await runtimeGetThreadPrStatus(
        follower.runtime,
        'dev-1::s1',
        [],
        undefined,
        { bypassPrewarm: true },
      );
      expect(bypassed.map((entry) => entry.ref.prNumber)).toEqual([99, 10]);
      expect(proxiedCalls[0]).toEqual(['getThreadPrStatus', 'dev-1::s1', [], { bypassPrewarm: true }]);
      expect(leaderFacade.getThreadPrStatus).toHaveBeenLastCalledWith(
        'dev-1::s1',
        [],
        expect.any(AbortSignal),
        { bypassPrewarm: true },
      );
      expect(leader.runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);
      expect(leader.runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);

      const legacyCallsBefore = leader.invoke.mock.calls.length;
      const sibling = await runtimeGetThreadPrStatus(follower.runtime, 'dev-1::s2');
      expect(sibling.map((entry) => entry.ref.prNumber)).toEqual([20]);
      expect(proxiedCalls[1]).toEqual(['getThreadPrStatus', 'dev-1::s2', []]);
      expect(leaderFacade.getThreadPrStatus).toHaveBeenLastCalledWith(
        'dev-1::s2',
        [],
        expect.any(AbortSignal),
      );
      expect(
        leader.invoke.mock.calls
          .slice(legacyCallsBefore)
          .some((call) => call[1] === 'git-context:pr-refs:list'),
      ).toBe(false);

      leader.runtime.prewarmedPrRefs.clear();
      const inFlight = prewarmPrRefsForDevice(leader.runtime, 'dev-1');
      const bypassedDuringInFlight = await runtimeGetThreadPrStatus(
        follower.runtime,
        'dev-1::s1',
        [],
        undefined,
        { bypassPrewarm: true },
      );
      expect(bypassedDuringInFlight.map((entry) => entry.ref.prNumber)).toEqual([99, 10]);
      resolveListAll([makeRef('s1', 10), makeRef('s2', 20)]);
      expect(await inFlight).toBe(true);
      expect(leader.runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s1')).toBe(false);
      expect(leader.runtime.prewarmedPrRefs.get('dev-1')?.bySession?.has('s2')).toBe(true);
    } finally {
      follower.dispose();
      leader.dispose();
    }
  });

  it('clears follower PR status cache on region change even before any PR hook mounts', () => {
    const follower = createRuntimeHarness({ scope: 'global:user-1', follower: true });
    (follower.runtime.auth as unknown as {
      getRegion: () => string;
      syncRegionFromStorage: () => void;
      hasPersistedSession: () => boolean;
      clearLocalSession: () => void;
    }).getRegion = () => 'global';
    (follower.runtime.auth as unknown as { syncRegionFromStorage: () => void }).syncRegionFromStorage =
      () => undefined;
    (follower.runtime.auth as unknown as { hasPersistedSession: () => boolean }).hasPersistedSession =
      () => true;
    (follower.runtime.auth as unknown as { clearLocalSession: () => void }).clearLocalSession =
      () => undefined;
    (follower.runtime.aggregator as unknown as { clear: () => void }).clear = () => undefined;
    (follower.runtime as unknown as { clearMemoryCaches: () => void }).clearMemoryCaches =
      () => undefined;
    (
      follower.runtime.tabHub as unknown as {
        clearAccountScopedSubscriptions: () => void;
      }
    ).clearAccountScopedSubscriptions = () => undefined;

    try {
      handleRemoteHubEvent(
        follower.runtime,
        {
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: PR_STATUS_CHANGED_CHANNEL,
            payload: makeStatus(255, 'merged', { observedAt: 5_000 }),
            ownerStamp: { dataOwnerId: 'user-1', ownerGeneration: 2 },
          },
        },
        {
          fromLeaderTabId: 'leader-1',
          hasAccountScope: true,
          accountScope: 'global:user-1',
        },
      );
      expect(readLatestDevicePrStatus('dev-1', 'github:github.com/makecindy/cindy#255')).toMatchObject({
        status: 'merged',
      });

      handleRemoteHubEvent(
        follower.runtime,
        {
          type: 'auth',
          data: {
            authenticated: false,
            region: 'cn',
            deviceId: 'web-1',
            deviceName: 'Web',
            user: null,
            error: null,
          },
        },
        {
          fromLeaderTabId: 'leader-1',
          hasAccountScope: false,
        },
      );

      expect(readLatestDevicePrStatus('dev-1', 'github:github.com/makecindy/cindy#255')).toBeUndefined();
      expect(threadPrCache.entries.size).toBe(0);
    } finally {
      follower.dispose();
    }
  });
});

describe('useThreadPrStatus live push, fencing, and pr-refs-changed integration', () => {
  let container: HTMLDivElement;
  let root: Root;
  let seen: ThreadPrEntry[] = [];
  let setProps: (next: { threadId?: string; enabled?: boolean; signal?: string }) => void = () => {};

  function Probe({ initialThreadId = 'dev::s1' }: { initialThreadId?: string }) {
    const [props, set] = useState({ threadId: initialThreadId, enabled: true, signal: 'a' });
    setProps = (next) => set((prev) => ({ ...prev, ...next }));
    seen = useThreadPrStatus(props);
    return null;
  }

  const emitRuntime = (event: NaraRuntimeEvent) => {
    act(() => {
      for (const listener of [...runtimeListeners]) listener(event);
    });
  };

  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    clearThreadPrStatusCache();
    setPrPushAuthScope('global:u1');
    getThreadPrStatus.mockReset();
    setHidden(false);
    seen = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('applies live pr-status-changed pushes, updates attention tone, fences late in-flight polls, and drops out-of-order pushes', async () => {
    const entry135: ThreadPrEntry = {
      ref: makeRef('s1', 135, 10),
      status: makeStatus(135, 'open', { observedAt: 1_000 }),
    };
    const entry136: ThreadPrEntry = {
      ref: makeRef('s1', 136, 20),
      status: makeStatus(136, 'open', {
        observedAt: 2_000,
        checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 },
      }),
    };
    getThreadPrStatus.mockResolvedValueOnce([entry136, entry135]);
    await act(async () => root.render(<Probe />));
    await advance(0);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([136, 135]);
    expect(resolvePrAttentionTone(seen)).toBe('running');

    let resolveLatePoll!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus.mockReturnValueOnce(new Promise((resolve) => (resolveLatePoll = resolve)));
    await advance(90_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);

    const pushedMerged1800 = makeStatus(136, 'merged', { observedAt: 1_800 });
    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: pushedMerged1800,
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    expect(seen.map((e) => e.ref.prNumber)).toEqual([135, 136]);
    expect(seen[1]!.status).toEqual(pushedMerged1800);
    expect(resolvePrAttentionTone(seen)).toBeNull();

    await act(async () =>
      resolveLatePoll([
        {
          ref: makeRef('s1', 136, 20),
          status: makeStatus(136, 'open', { observedAt: 2_500 }),
        },
        entry135,
      ]),
    );
    await advance(0);
    expect(seen[1]!.status).toEqual(pushedMerged1800);

    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: makeStatus(136, 'open', { observedAt: 1_500 }),
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    expect(seen[1]!.status).toEqual(pushedMerged1800);
  });

  it('fills partial-load entries from live push and protects cold threads against stale initial poll', async () => {
    const merged2000 = makeStatus(50, 'merged', { observedAt: 2_000 });
    applyDevicePrStatus('dev', merged2000, { source: 'push' });

    getThreadPrStatus.mockResolvedValueOnce([
      { ref: makeRef('s1', 50, 20), status: makeStatus(50, 'open', { observedAt: 1_000 }) },
      { ref: makeRef('s1', 51, 10), status: null },
    ]);
    await act(async () => root.render(<Probe />));
    await advance(0);
    expect(seen.find((e) => e.ref.prNumber === 50)?.status).toEqual(merged2000);
    expect(seen.find((e) => e.ref.prNumber === 51)?.status).toBeNull();

    const failed51 = makeStatus(51, 'open', {
      observedAt: 2_100,
      checks: { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 },
    });
    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: failed51,
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    expect(seen.find((e) => e.ref.prNumber === 51)?.status).toEqual(failed51);
    expect(resolvePrAttentionTone(seen)).toBe('bad');
  });

  it('re-reads immediately on pr-refs-changed bypassing MIN_REREAD_MS, coalesces in-flight pushes, and catches up after hidden', async () => {
    getThreadPrStatus
      .mockResolvedValueOnce([{ ref: makeRef('s1', 10), status: makeStatus(10, 'merged') }])
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 10), status: makeStatus(10, 'merged') },
        { ref: makeRef('s1', 11), status: makeStatus(11, 'open') },
      ]);
    await act(async () => root.render(<Probe />));
    await advance(0);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([10]);

    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([11, 10]);

    let resolveInFlight!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveInFlight = resolve)))
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 12), status: makeStatus(12, 'open') },
        { ref: makeRef('s1', 11), status: makeStatus(11, 'open') },
      ]);
    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);

    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    await act(async () =>
      resolveInFlight([{ ref: makeRef('s1', 11), status: makeStatus(11, 'open') }]),
    );
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([12, 11]);

    getThreadPrStatus.mockResolvedValueOnce([
      { ref: makeRef('s1', 13), status: makeStatus(13, 'open') },
    ]);
    setHidden(true);
    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    await advance(5_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);

    setHidden(false);
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(5);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([13]);
  });

  it('expires cached thread PRs on offline presence so reconnect reads immediately and resumes polling when reopened via push', async () => {
    getThreadPrStatus
      .mockResolvedValueOnce([{ ref: makeRef('s1', 7), status: makeStatus(7, 'closed') }])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 7), status: makeStatus(7, 'closed') }])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 7), status: makeStatus(7, 'open') }])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 7), status: makeStatus(7, 'open') }]);
    await act(async () => root.render(<Probe />));
    await advance(0);
    await advance(65_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);

    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: makeStatus(7, 'open', { observedAt: 3_000 }),
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 2 },
      },
    });
    expect(seen[0]?.status).toMatchObject({ status: 'open' });
    await advance(90_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);

    emitRuntime({
      type: 'presence',
      data: { deviceId: 'dev', online: false, remoteControlEnabled: true },
    });
    await act(async () => setProps({ enabled: false }));
    emitRuntime({
      type: 'presence',
      data: { deviceId: 'dev', online: true, remoteControlEnabled: true, becameConnectable: true },
    });
    await act(async () => setProps({ enabled: true }));
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);
  });

  it('does not let a cached Ghost Card snapshot fence a fresher concurrent poll result while still rejecting older polls', async () => {
    let resolveInitialPoll!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus.mockReturnValueOnce(new Promise((resolve) => (resolveInitialPoll = resolve)));
    await act(async () => root.render(<Probe />));
    await advance(0);

    const cardClosed1500 = makeStatus(80, 'closed', { observedAt: 1_500 });
    act(() => {
      applyDevicePrStatus('dev', cardClosed1500, { source: 'card' });
    });

    const freshReopened2500 = makeStatus(80, 'open', { observedAt: 2_500 });
    await act(async () =>
      resolveInitialPoll([{ ref: makeRef('s1', 80), status: freshReopened2500 }]),
    );
    await advance(0);
    expect(seen[0]?.status).toEqual(freshReopened2500);

    let resolveOlderPoll!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus.mockReturnValueOnce(new Promise((resolve) => (resolveOlderPoll = resolve)));
    await advance(90_000);
    const cardApproved3000 = makeStatus(80, 'open', {
      reviewDecision: 'APPROVED',
      observedAt: 3_000,
    });
    act(() => {
      applyDevicePrStatus('dev', cardApproved3000, { source: 'card' });
    });
    const deviceStatusNotified = vi.fn();
    const offDeviceStatus = subscribeDevicePrStatusChanges('dev', deviceStatusNotified);
    await act(async () =>
      resolveOlderPoll([
        { ref: makeRef('s1', 80), status: makeStatus(80, 'open', { observedAt: 2_800 }) },
      ]),
    );
    await advance(0);
    expect(seen[0]?.status).toEqual(cardApproved3000);
    expect(readLatestAuthoritativeDevicePrStatus('dev', 'github:github.com/makecindy/cindy#80')).toBeUndefined();
    expect(deviceStatusNotified).not.toHaveBeenCalled();
    offDeviceStatus();
  });

  it('recovers via authoritative reread when a later Ghost Card disagrees with a pushed closed status after a missed reopen push', async () => {
    const closed1000 = makeStatus(81, 'closed', { observedAt: 1_000 });
    const reopened2000 = makeStatus(81, 'open', { observedAt: 2_000 });
    getThreadPrStatus
      .mockResolvedValueOnce([{ ref: makeRef('s1', 81), status: makeStatus(81, 'open', { observedAt: 500 }) }])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 81), status: reopened2000 }])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 81), status: reopened2000 }]);

    await act(async () => root.render(<Probe />));
    await advance(0);

    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_STATUS_CHANGED_CHANNEL,
        payload: closed1000,
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    expect(seen[0]?.status).toEqual(closed1000);

    const cardBlocks = makePrCardResource('s1', 'pr-81', 'r2', reopened2000).blocks;
    act(() => {
      syncGhostCardPrStatuses('dev', 's1', cardBlocks);
    });
    expect(seen[0]?.status).toEqual(closed1000);
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen[0]?.status).toEqual(reopened2000);

    await advance(90_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
  });

  it('retains ref invalidation across a late in-flight poll that resolves while hidden so returning rereads immediately', async () => {
    let resolveInFlight!: (entries: ThreadPrEntry[]) => void;
    getThreadPrStatus
      .mockReturnValueOnce(new Promise((resolve) => (resolveInFlight = resolve)))
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 82), status: makeStatus(82, 'open') },
        { ref: makeRef('s1', 83), status: makeStatus(83, 'open') },
      ]);
    await act(async () => root.render(<Probe />));
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);

    emitRuntime({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: PR_REFS_CHANGED_CHANNEL,
        payload: { sessionId: 's1' },
        ownerStamp: { dataOwnerId: 'u1', ownerGeneration: 1 },
      },
    });
    setHidden(true);

    await act(async () => {
      resolveInFlight([{ ref: makeRef('s1', 82), status: makeStatus(82, 'open') }]);
      await Promise.resolve();
    });
    await advance(0);
    expect(threadPrCache.entries.get('dev::s1')?.expired).toBe(true);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(1);

    setHidden(false);
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((entry) => entry.ref.prNumber)).toEqual([83, 82]);
  });

  it('passes bypassPrewarm to getThreadPrStatus after card-triggered invalidation and clears it after commit', async () => {
    getThreadPrStatus
      .mockResolvedValueOnce([{ ref: makeRef('s1', 84), status: makeStatus(84, 'open') }])
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 84), status: makeStatus(84, 'open') },
        { ref: makeRef('s1', 85), status: makeStatus(85, 'open') },
      ])
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 84), status: makeStatus(84, 'open') },
        { ref: makeRef('s1', 85), status: makeStatus(85, 'open') },
      ]);
    await act(async () => root.render(<Probe />));
    await advance(0);
    expect(getThreadPrStatus.mock.calls[0]?.[3]).toBeUndefined();

    act(() => {
      syncGhostCardPrStatuses(
        'dev',
        's1',
        makePrCardResource('s1', 'pr-85', 'r1', makeStatus(85, 'open')).blocks,
      );
    });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(getThreadPrStatus.mock.calls[1]?.[3]).toEqual({ bypassPrewarm: true });

    await advance(90_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
    expect(getThreadPrStatus.mock.calls[2]?.[3]).toBeUndefined();
  });

  it('preserves merged PR status against subsequent stale sibling polls without observedAt while allowing updated merged details and not-found', () => {
    const merged1000 = makeStatus(240, 'merged', { observedAt: 1_000, title: 'Original merged title' });
    const staleOpenNoTs = makeStatus(240, 'open');
    const updatedMerged = makeStatus(240, 'merged', {
      observedAt: 2_000,
      title: 'Updated merged title',
      commentCount: 7,
    });
    const notFound: PrStatusResult = {
      ok: false,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 240,
      reason: 'not-found',
    };

    threadPrCache.entries.set('dev::s1', {
      entries: [{ ref: makeRef('s1', 240), status: makeStatus(240, 'open') }],
      fetchedAt: 0,
    });
    applyDevicePrStatus('dev', merged1000, { source: 'push' });
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(merged1000);

    const siblingMerged = mergePrEntries(
      [],
      [{ ref: makeRef('s2', 240), status: staleOpenNoTs }],
      2_000,
      {
        isFenced: () => false,
        latestStatusFor: (key) => readLatestDevicePrStatus('dev', key) ?? null,
      },
    );
    expect(siblingMerged[0]?.status).toEqual(merged1000);

    recordPolledPrStatus('dev', 'dev::s2', staleOpenNoTs, null, 2_000);
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(merged1000);
    expect(readLatestDevicePrStatus('dev', 'github:github.com/makecindy/cindy#240')).toEqual(
      merged1000,
    );

    const siblingUpdated = mergePrEntries(
      siblingMerged,
      [{ ref: makeRef('s2', 240), status: updatedMerged }],
      3_000,
      {
        isFenced: () => false,
        latestStatusFor: (key) => readLatestDevicePrStatus('dev', key) ?? null,
      },
    );
    expect(siblingUpdated[0]?.status).toEqual(updatedMerged);
    recordPolledPrStatus('dev', 'dev::s2', updatedMerged, merged1000, 3_000);
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(updatedMerged);

    const siblingGone = mergePrEntries(
      siblingUpdated,
      [{ ref: makeRef('s2', 240), status: notFound }],
      4_000,
      {
        isFenced: () => false,
        latestStatusFor: (key) => readLatestDevicePrStatus('dev', key) ?? null,
      },
    );
    expect(siblingGone[0]?.status).toEqual(notFound);
    recordPolledPrStatus('dev', 'dev::s2', notFound, updatedMerged, 4_000);
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(notFound);
  });

  it('rejects delayed non-merged pushes after a poll establishes a merged PR while still accepting updated merged details and not-found', () => {
    const mergedFromPoll = makeStatus(260, 'merged', { observedAt: 1_000, title: 'Merged PR' });
    const delayedClosedPush = makeStatus(260, 'closed', { observedAt: 2_000 });
    const delayedOpenPush = makeStatus(260, 'open', { observedAt: 2_500 });
    const updatedMergedPush = makeStatus(260, 'merged', {
      observedAt: 3_000,
      title: 'Merged PR updated',
      commentCount: 5,
    });
    const notFoundPush: PrStatusResult = {
      ok: false,
      owner: 'makecindy',
      repo: 'cindy',
      prNumber: 260,
      reason: 'not-found',
    };

    threadPrCache.entries.set('dev::s1', {
      entries: [{ ref: makeRef('s1', 260), status: mergedFromPoll }],
      fetchedAt: Date.now(),
    });
    recordPolledPrStatus('dev', 'dev::s1', mergedFromPoll, null);

    expect(applyDevicePrStatus('dev', delayedClosedPush, { source: 'push' })).toEqual({
      accepted: false,
      changed: false,
    });
    expect(applyDevicePrStatus('dev', delayedOpenPush, { source: 'push' })).toEqual({
      accepted: false,
      changed: false,
    });
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(mergedFromPoll);

    expect(applyDevicePrStatus('dev', updatedMergedPush, { source: 'push' })).toEqual({
      accepted: true,
      changed: true,
    });
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(updatedMergedPush);

    expect(applyDevicePrStatus('dev', notFoundPush, { source: 'push' })).toEqual({
      accepted: true,
      changed: true,
    });
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(notFoundPush);
  });

  it('rejects delayed pushes older than an authoritative poll while still letting pushes override cached card snapshots', () => {
    const closed1000 = makeStatus(275, 'closed', { observedAt: 1_000 });
    const reopened3000 = makeStatus(275, 'open', { observedAt: 3_000 });
    const delayedClosed2000 = makeStatus(275, 'closed', { observedAt: 2_000 });
    const merged2500 = makeStatus(275, 'merged', { observedAt: 2_500 });

    threadPrCache.entries.set('dev::s1', {
      entries: [{ ref: makeRef('s1', 275), status: closed1000 }],
      fetchedAt: Date.now(),
    });
    expect(applyDevicePrStatus('dev', closed1000, { source: 'push' }).accepted).toBe(true);
    recordPolledPrStatus('dev', 'dev::s1', reopened3000, closed1000);
    threadPrCache.entries.get('dev::s1')!.entries[0]!.status = reopened3000;

    const deviceNotified = vi.fn();
    const off = subscribeDevicePrStatusChanges('dev', deviceNotified);
    expect(applyDevicePrStatus('dev', delayedClosed2000, { source: 'push' })).toEqual({
      accepted: false,
      changed: false,
    });
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(reopened3000);
    expect(deviceNotified).not.toHaveBeenCalled();

    expect(applyDevicePrStatus('dev', merged2500, { source: 'push' })).toEqual({
      accepted: true,
      changed: true,
    });
    expect(threadPrCache.entries.get('dev::s1')?.entries[0]?.status).toEqual(merged2500);
    expect(deviceNotified).toHaveBeenCalledTimes(1);

    const cardOpen3000 = makeStatus(276, 'open', { observedAt: 3_000 });
    const pushedClosed2000 = makeStatus(276, 'closed', { observedAt: 2_000 });
    threadPrCache.entries.set('dev::s2', {
      entries: [{ ref: makeRef('s2', 276), status: makeStatus(276, 'draft', { observedAt: 500 }) }],
      fetchedAt: Date.now(),
    });
    expect(applyDevicePrStatus('dev', cardOpen3000, { source: 'card' }).accepted).toBe(true);
    expect(applyDevicePrStatus('dev', pushedClosed2000, { source: 'push' })).toEqual({
      accepted: true,
      changed: true,
    });
    expect(threadPrCache.entries.get('dev::s2')?.entries[0]?.status).toEqual(pushedClosed2000);
    off();
  });

  it('rereads a mounted idle thread once on controller or link reconnect without storming fresh caches', async () => {
    const closed10 = makeStatus(10, 'closed', { observedAt: 1_000 });
    const reopened10 = makeStatus(10, 'open', { observedAt: 2_000 });
    const added11 = makeStatus(11, 'open', { observedAt: 2_100 });
    const added12 = makeStatus(12, 'open', { observedAt: 3_000 });
    const merged10 = makeStatus(10, 'merged', { observedAt: 4_000 });

    getThreadPrStatus
      .mockResolvedValueOnce([{ ref: makeRef('s1', 10), status: closed10 }])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 10), status: closed10 }])
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 10), status: reopened10 },
        { ref: makeRef('s1', 11), status: added11 },
      ])
      .mockResolvedValueOnce([{ ref: makeRef('s1', 10), status: merged10 }])
      .mockResolvedValueOnce([
        { ref: makeRef('s1', 10), status: merged10 },
        { ref: makeRef('s1', 12), status: added12 },
      ]);

    await act(async () => root.render(<Probe />));
    await advance(0);
    await advance(65_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([10]);
    expect(seen[0]?.status).toEqual(closed10);

    emitRuntime({ type: 'status', data: { status: 'online' } });
    emitRuntime({
      type: 'link-accept',
      data: { deviceId: 'dev', appVersion: '0.1.200', allowlistHash: 'offer-1', capabilities: [] },
    });
    await advance(10_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);

    emitRuntime({ type: 'status', data: { status: 'reconnecting' } });
    expect(threadPrCache.entries.get('dev::s1')?.expired).toBe(true);
    await advance(10_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(2);

    emitRuntime({ type: 'status', data: { status: 'online' } });
    emitRuntime({ type: 'status', data: { status: 'online' } });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(3);
    expect(getThreadPrStatus.mock.calls[2]?.[3]).toEqual({ bypassPrewarm: true });
    expect(seen.map((e) => e.ref.prNumber)).toEqual([10, 11]);
    expect(seen.find((e) => e.ref.prNumber === 10)?.status).toEqual(reopened10);

    await advance(90_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.status).toEqual(merged10);
    await advance(65_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);

    emitRuntime({ type: 'status', data: { status: 'reconnecting' } });
    emitRuntime({ type: 'link-closed', data: { deviceId: 'dev' } });
    emitRuntime({ type: 'status', data: { status: 'online' } });
    await advance(5_000);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(4);

    emitRuntime({
      type: 'link-accept',
      data: { deviceId: 'dev', appVersion: '0.1.200', allowlistHash: 'offer-1', capabilities: [] },
    });
    emitRuntime({
      type: 'presence',
      data: { deviceId: 'dev', online: true, remoteControlEnabled: true, becameConnectable: true },
    });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(5);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([12, 10]);

    const added13 = makeStatus(13, 'open', { observedAt: 5_000 });
    getThreadPrStatus.mockResolvedValueOnce([
      { ref: makeRef('s1', 10), status: merged10 },
      { ref: makeRef('s1', 12), status: added12 },
      { ref: makeRef('s1', 13), status: added13 },
    ]);
    emitRuntime({
      type: 'link-accept',
      data: { deviceId: 'dev', appVersion: '0.1.200', allowlistHash: 'offer-1', capabilities: [] },
    });
    await advance(0);
    expect(getThreadPrStatus).toHaveBeenCalledTimes(6);
    expect(seen.map((e) => e.ref.prNumber)).toEqual([13, 12, 10]);
  });

  it('preserves retained merged status on a cold sibling thread poll even after reconnect clears device status cache', async () => {
    const merged270 = makeStatus(270, 'merged', { observedAt: 1_000 });
    const staleOpen270 = makeStatus(270, 'open');

    threadPrCache.entries.set('dev::s-existing', {
      entries: [{ ref: makeRef('s-existing', 270), status: merged270 }],
      fetchedAt: Date.now(),
    });
    observePrReadRuntimeEvent({ type: 'link-closed', data: { deviceId: 'dev' } });
    observePrReadRuntimeEvent({
      type: 'link-accept',
      data: { deviceId: 'dev', appVersion: '0.1.200', allowlistHash: 'offer-1', capabilities: [] },
    });
    expect(readLatestDevicePrStatus('dev', 'github:github.com/makecindy/cindy#270')).toEqual(
      merged270,
    );

    getThreadPrStatus.mockResolvedValueOnce([{ ref: makeRef('s-cold-sib', 270), status: staleOpen270 }]);
    await act(async () => root.render(<Probe initialThreadId="dev::s-cold-sib" />));
    await advance(0);
    expect(seen[0]?.status).toEqual(merged270);
  });
});

describe('bidirectional PR Ghost Card <-> sidebar sync', () => {
  let container: HTMLDivElement;
  let root: Root;

  const advance = async (ms: number) => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  };

  function makeCardHarness() {
    const listeners = new Set<(event: NaraRuntimeEvent) => void>();
    const remoteResourceGet = vi.fn<
      (deviceId: string, request: RemoteResourceGetRequest) => Promise<RemoteResource | null>
    >();
    const remoteResourceList = vi.fn<() => Promise<RemoteCollectionListResponse | null>>(async () => ({
      collectionId: 'plugin-results',
      revision: '1',
      items: [],
    }));
    const transport: GhostCardTransport = {
      remoteResourceGet,
      remoteResourceList,
      subscribeEvents: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const store = createGhostCardStore(transport);
    return { store, remoteResourceGet, emit: (ev: NaraRuntimeEvent) => listeners.forEach((l) => l(ev)) };
  }

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    clearThreadPrStatusCache();
    setHidden(false);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
  });

  it('publishes card PR status to sidebar without self-reloading, dedups identical digests, and silently reloads on digest change', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const openStatus = makeStatus(136, 'open', { unresolvedCount: 1, observedAt: 1_000 });
    const mergedStatus = makeStatus(136, 'merged', { unresolvedCount: 0, observedAt: 2_000 });

    threadPrCache.entries.set('mac::s1', {
      entries: [{ ref: makeRef('s1', 136), status: makeStatus(136, 'draft', { observedAt: 500 }) }],
      fetchedAt: Date.now(),
    });

    const cardWithReorderedKeys = makePrCardResource('s1', 'pr-136', 'r1', {
      branch: openStatus.branch,
      htmlUrl: openStatus.htmlUrl,
      title: openStatus.title,
      status: 'open',
      prNumber: 136,
      repo: 'cindy',
      owner: 'makecindy',
      unresolvedCount: 1,
      ok: true,
      observedAt: 1_000,
      metadata: { internal: true },
    });
    remoteResourceGet.mockResolvedValueOnce(cardWithReorderedKeys);

    let snapshotRevision: string | undefined;
    let triggerRevalidate: (() => void) | null = null;
    function CardProbe({ visible = true }: { visible?: boolean }) {
      const card = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's1',
        callId: 'pr-136',
        online: true,
        visible,
        store,
      });
      snapshotRevision = card.revision;
      triggerRevalidate = card.revalidate;
      return null;
    }

    await act(async () => root.render(<CardProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(threadPrCache.entries.get('mac::s1')?.entries[0]?.status).toEqual(openStatus);

    await advance(500);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    remoteResourceGet.mockResolvedValueOnce(
      makePrCardResource('s1', 'pr-136', 'r2', makeStatus(136, 'open', { reviewDecision: 'APPROVED', observedAt: 1_200 })),
    );
    await act(async () => {
      triggerRevalidate?.();
      await Promise.resolve();
    });
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(threadPrCache.entries.get('mac::s1')?.entries[0]?.status).toMatchObject({
      reviewDecision: 'APPROVED',
      observedAt: 1_200,
    });

    await act(async () => {
      applyDevicePrStatus(
        'mac',
        makeStatus(136, 'open', { reviewDecision: 'APPROVED', observedAt: 1_500 }),
        { source: 'push' },
      );
    });
    await advance(500);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s1', 'pr-136', 'r3', mergedStatus));
    await act(async () => {
      applyDevicePrStatus('mac', mergedStatus, { source: 'push' });
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(3);
    expect(snapshotRevision).toBe('r3');
    expect(threadPrCache.entries.get('mac::s1')?.entries[0]?.status).toEqual(mergedStatus);

    await act(async () => {
      applyDevicePrStatus('mac', makeStatus(136, 'open', { observedAt: 900 }), { source: 'push' });
    });
    await advance(500);
    expect(remoteResourceGet).toHaveBeenCalledTimes(3);
    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('guards pushed PR status against in-flight card read and stale follow-up with higher observedAt without looping', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const open3000 = makeStatus(140, 'open', { unresolvedCount: 1, observedAt: 3_000 });
    const merged2000 = makeStatus(140, 'merged', { unresolvedCount: 0, observedAt: 2_000 });
    const staleOpen3500 = makeStatus(140, 'open', { unresolvedCount: 1, observedAt: 3_500 });
    const mergedCommented2500 = makeStatus(140, 'merged', {
      unresolvedCount: 0,
      commentCount: 4,
      observedAt: 2_500,
    });

    threadPrCache.entries.set('mac::s-flight', {
      entries: [{ ref: makeRef('s-flight', 140), status: makeStatus(140, 'open', { observedAt: 1_000 }) }],
      fetchedAt: Date.now(),
    });

    let resolveInitial!: (value: RemoteResource | null) => void;
    remoteResourceGet.mockImplementationOnce(() => new Promise((resolve) => (resolveInitial = resolve)));

    function CardProbe() {
      usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-flight',
        callId: 'pr-140',
        online: true,
        visible: true,
        store,
      });
      return null;
    }

    await act(async () => root.render(<CardProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      applyDevicePrStatus('mac', merged2000, { source: 'push' });
    });
    expect(threadPrCache.entries.get('mac::s-flight')?.entries[0]?.status).toEqual(merged2000);

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-flight', 'pr-140', 'r1-stale', staleOpen3500));
    await act(async () => {
      resolveInitial(makePrCardResource('s-flight', 'pr-140', 'r1', open3000));
      await Promise.resolve();
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(threadPrCache.entries.get('mac::s-flight')?.entries[0]?.status).toEqual(merged2000);

    await advance(500);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    remoteResourceGet.mockResolvedValueOnce(
      makePrCardResource('s-flight', 'pr-140', 'r2', mergedCommented2500),
    );
    await act(async () => {
      applyDevicePrStatus('mac', mergedCommented2500, { source: 'push' });
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(3);
    expect(threadPrCache.entries.get('mac::s-flight')?.entries[0]?.status).toEqual(mergedCommented2500);
    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('reloads a cached PR card on remount when a newer push arrived while unmounted, and ignores superseded cards', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const open138 = makeStatus(138, 'open', { observedAt: 1_000 });
    const merged138 = makeStatus(138, 'merged', { observedAt: 2_000 });

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-remount', 'pr-138', 'r1', open138));
    let currentRev: string | undefined;
    function CardProbe({ storeRef }: { storeRef: GhostCardStore }) {
      const card = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-remount',
        callId: 'pr-138',
        online: true,
        visible: true,
        store: storeRef,
      });
      currentRev = card.revision;
      return null;
    }

    await act(async () => root.render(<CardProbe storeRef={store} />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(currentRev).toBe('r1');

    act(() => root.unmount());
    root = createRoot(container);

    applyDevicePrStatus('mac', merged138, { source: 'push' });

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-remount', 'pr-138', 'r2', merged138));
    await act(async () => root.render(<CardProbe storeRef={store} />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(currentRev).toBe('r2');

    threadPrCache.entries.set('mac::s-sup', {
      entries: [{ ref: makeRef('s-sup', 139), status: makeStatus(139, 'open', { observedAt: 1_000 }) }],
      fetchedAt: Date.now(),
    });
    syncGhostCardPrStatuses('mac', 's-sup', [
      {
        id: 'actions',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          supersededBy: 'newer',
          prStatus: [{ key: 'makecindy/cindy#139', status: makeStatus(139, 'merged', { observedAt: 2_000 }) }],
        },
      },
    ]);
    expect(threadPrCache.entries.get('mac::s-sup')?.entries[0]?.status).toMatchObject({ status: 'open' });
    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('detects cold-mount PR staleness via checkResourcePrStatusStale when latest device status predates card mount', async () => {
    const open145 = makeStatus(145, 'open', { observedAt: 1_000 });
    const merged145 = makeStatus(145, 'merged', { observedAt: 2_000 });
    const remoteResourceGet = vi.fn<
      (deviceId: string, request: RemoteResourceGetRequest) => Promise<RemoteResource | null>
    >();
    const store = createGhostCardStore({
      remoteResourceGet,
      remoteResourceList: vi.fn(async () => ({ collectionId: 'plugin-results', revision: '1', items: [] })),
      subscribeEvents: () => () => undefined,
      prStatus: {
        syncCardPrStatuses: () => undefined,
        readLatestDevicePrStatus: (_deviceId, prKey) =>
          prKey === 'github:github.com/makecindy/cindy#145' ? merged145 : undefined,
        subscribeAllDevicePrStatusChanges: () => () => undefined,
      },
    });
    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-cold', 'pr-145', 'r1', open145));
    await store.fetchResource({
      accountScope: 'default',
      deviceId: 'mac',
      sessionId: 's-cold',
      resourceId: 'pr-145',
      collectionId: 'plugin-results',
      kind: 'card',
    });
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-cold', 'pr-145', 'r2', merged145));
    let rev: string | undefined;
    function ColdProbe() {
      const card = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-cold',
        callId: 'pr-145',
        online: true,
        visible: true,
        store,
      });
      rev = card.revision;
      return null;
    }
    await act(async () => root.render(<ColdProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(rev).toBe('r2');

    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('deduplicates item-only prState invalidations per PR across sibling untracked cards', () => {
    threadPrCache.entries.set('mac::s-items', {
      entries: [{ ref: makeRef('s-items', 136), status: makeStatus(136, 'open') }],
      fetchedAt: Date.now(),
    });
    const invalidated = vi.fn();
    const off = subscribeThreadPrRefsInvalidation('mac::s-items', invalidated);
    const cardA = [
      {
        id: 'actions-a',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          items: [{ id: 'a', label: '#201', url: 'https://github.com/makecindy/cindy/pull/201', prState: 'open' }],
        },
      },
    ];
    const cardB = [
      {
        id: 'actions-b',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          items: [{ id: 'b', label: '#202', url: 'https://github.com/makecindy/cindy/pull/202', prState: 'open' }],
        },
      },
    ];
    syncGhostCardPrStatuses('mac', 's-items', cardA);
    syncGhostCardPrStatuses('mac', 's-items', cardB);
    syncGhostCardPrStatuses('mac', 's-items', cardA);
    syncGhostCardPrStatuses('mac', 's-items', cardB);
    expect(invalidated).toHaveBeenCalledTimes(2);
    off();
  });

  it('re-arms item-only prState invalidation after card and sidebar agree on an intervening state', () => {
    threadPrCache.entries.set('mac::s-rearm', {
      entries: [{ ref: makeRef('s-rearm', 210), status: makeStatus(210, 'closed') }],
      fetchedAt: Date.now(),
    });
    const invalidated = vi.fn();
    const off = subscribeThreadPrRefsInvalidation('mac::s-rearm', invalidated);
    const makeItemCard = (prState: string) => [
      {
        id: 'actions-rearm',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          items: [{ id: 'a', label: '#210', url: 'https://github.com/makecindy/cindy/pull/210', prState }],
        },
      },
    ];

    syncGhostCardPrStatuses('mac', 's-rearm', makeItemCard('open'));
    expect(invalidated).toHaveBeenCalledTimes(1);
    syncGhostCardPrStatuses('mac', 's-rearm', makeItemCard('open'));
    expect(invalidated).toHaveBeenCalledTimes(1);

    syncGhostCardPrStatuses('mac', 's-rearm', makeItemCard('closed'));
    expect(invalidated).toHaveBeenCalledTimes(1);

    syncGhostCardPrStatuses('mac', 's-rearm', makeItemCard('open'));
    expect(invalidated).toHaveBeenCalledTimes(2);
    off();
  });

  it('resets reload digest deduplication after convergence so returning to an earlier digest reloads again', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const running = makeStatus(146, 'open', {
      checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 },
      observedAt: 1_000,
    });
    const failed = makeStatus(146, 'open', {
      checks: { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 },
      observedAt: 2_000,
    });
    const runningAgain = makeStatus(146, 'open', {
      checks: { total: 2, passed: 1, failed: 0, pending: 1, skipped: 0 },
      observedAt: 3_000,
    });
    const failedAgain = makeStatus(146, 'open', {
      checks: { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 },
      observedAt: 4_000,
    });

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-conv', 'pr-146', 'r1', running));
    let rev: string | undefined;
    let triggerRevalidate: (() => void) | null = null;
    function ConvProbe() {
      const card = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-conv',
        callId: 'pr-146',
        online: true,
        visible: true,
        store,
      });
      rev = card.revision;
      triggerRevalidate = card.revalidate;
      return null;
    }

    await act(async () => root.render(<ConvProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    remoteResourceGet.mockResolvedValueOnce(makePrCardResource('s-conv', 'pr-146', 'r2', failed));
    await act(async () => {
      applyDevicePrStatus('mac', failed, { source: 'push' });
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(rev).toBe('r2');

    remoteResourceGet.mockResolvedValueOnce(
      makePrCardResource('s-conv', 'pr-146', 'r3', runningAgain),
    );
    await act(async () => {
      triggerRevalidate?.();
      await Promise.resolve();
    });
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(3);
    expect(rev).toBe('r3');

    await act(async () => {
      applyDevicePrStatus('mac', runningAgain, { source: 'push' });
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(3);

    remoteResourceGet.mockResolvedValueOnce(
      makePrCardResource('s-conv', 'pr-146', 'r4', failedAgain),
    );
    await act(async () => {
      applyDevicePrStatus('mac', failedAgain, { source: 'push' });
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(4);
    expect(rev).toBe('r4');

    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('prevents stale Ghost Cards without observedAt from reopening or downgrading poll-established merged PRs', () => {
    const mergedWithoutTimestamp = makeStatus(220, 'merged');
    const staleOpenWithoutTimestamp = makeStatus(220, 'open');
    const staleClosedWithoutTimestamp = makeStatus(220, 'closed');
    threadPrCache.entries.set('mac::s-merged', {
      entries: [{ ref: makeRef('s-merged', 220), status: mergedWithoutTimestamp }],
      fetchedAt: Date.now(),
    });
    const invalidated = vi.fn();
    const off = subscribeThreadPrRefsInvalidation('mac::s-merged', invalidated);

    syncGhostCardPrStatuses(
      'mac',
      's-merged',
      makePrCardResource('s-merged', 'pr-220', 'r1', staleOpenWithoutTimestamp).blocks,
    );
    syncGhostCardPrStatuses(
      'mac',
      's-merged',
      makePrCardResource('s-merged', 'pr-220', 'r1', staleClosedWithoutTimestamp).blocks,
    );
    syncGhostCardPrStatuses('mac', 's-merged', [
      {
        id: 'actions-closed-item',
        primitive: 'plugin-card-actions',
        fallbackMarkdown: '',
        data: {
          items: [
            {
              id: 'a',
              label: '#220',
              url: 'https://github.com/makecindy/cindy/pull/220',
              prState: 'closed',
            },
          ],
        },
      },
    ]);
    expect(threadPrCache.entries.get('mac::s-merged')?.entries[0]?.status).toEqual(
      mergedWithoutTimestamp,
    );
    expect(invalidated).not.toHaveBeenCalled();
    off();
  });

  it('keeps push-source protection across same-content polls with newer observedAt or revision', () => {
    const pushedPassed1000 = makeStatus(230, 'open', {
      checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
      observedAt: 1_000,
      revision: 'r1',
    });
    const sameContentPoll2000 = makeStatus(230, 'open', {
      checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
      observedAt: 2_000,
      revision: 'r2',
    });
    const staleCardPending = makeStatus(230, 'open', {
      checks: { total: 2, passed: 0, failed: 0, pending: 2, skipped: 0 },
    });
    const changedPoll3000 = makeStatus(230, 'open', {
      checks: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 },
      reviewDecision: 'APPROVED',
      observedAt: 3_000,
    });
    const freshCardDraft = makeStatus(230, 'draft', { observedAt: 4_000 });

    threadPrCache.entries.set('mac::s-push-poll', {
      entries: [{ ref: makeRef('s-push-poll', 230), status: pushedPassed1000 }],
      fetchedAt: Date.now(),
    });
    applyDevicePrStatus('mac', pushedPassed1000, { source: 'push' });
    recordPolledPrStatus('mac', 'mac::s-push-poll', sameContentPoll2000, pushedPassed1000);

    const rejected = applyDevicePrStatus('mac', staleCardPending, { source: 'card' });
    expect(rejected).toEqual({ accepted: false, changed: false });
    expect(readLatestDevicePrStatus('mac', 'github:github.com/makecindy/cindy#230')).toEqual(
      sameContentPoll2000,
    );
    expect(threadPrCache.entries.get('mac::s-push-poll')?.entries[0]?.status).toEqual(
      pushedPassed1000,
    );

    recordPolledPrStatus('mac', 'mac::s-push-poll', changedPoll3000, pushedPassed1000);
    const acceptedAfterContentChange = applyDevicePrStatus('mac', freshCardDraft, { source: 'card' });
    expect(acceptedAfterContentChange.accepted).toBe(true);
    expect(readLatestDevicePrStatus('mac', 'github:github.com/makecindy/cindy#230')).toEqual(
      freshCardDraft,
    );
  });

  it('reloads a non-merged PR card against a known merged push even when card observedAt is greater', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const merged2000 = makeStatus(231, 'merged', { observedAt: 2_000 });
    const staleOpen3000 = makeStatus(231, 'open', { observedAt: 3_000 });
    const staleClosed3000 = makeStatus(231, 'closed', { observedAt: 3_000 });

    expect(
      cardNeedsReloadForPrStatus(
        makePrCardResource('s-mconflict', 'pr-231', 'r1', staleOpen3000).blocks,
        merged2000,
      ),
    ).toBe(true);
    expect(
      cardNeedsReloadForPrStatus(
        makePrCardResource('s-mconflict', 'pr-231', 'r1', staleClosed3000).blocks,
        merged2000,
      ),
    ).toBe(true);

    applyDevicePrStatus('mac', merged2000, { source: 'push' });
    remoteResourceGet
      .mockResolvedValueOnce(makePrCardResource('s-mconflict', 'pr-231', 'r1-open', staleOpen3000))
      .mockResolvedValueOnce(makePrCardResource('s-mconflict', 'pr-231', 'r2-merged', merged2000));

    let rev: string | undefined;
    function MergedConflictProbe() {
      const card = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-mconflict',
        callId: 'pr-231',
        online: true,
        visible: true,
        store,
      });
      rev = card.revision;
      return null;
    }

    await act(async () => root.render(<MergedConflictProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(rev).toBe('r1-open');

    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(rev).toBe('r2-merged');

    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('still emits missing-ref invalidation when a status push arrives during an in-flight card load', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const open221 = makeStatus(221, 'open', { observedAt: 2_000 });
    let resolveCard!: (value: RemoteResource | null) => void;
    remoteResourceGet.mockImplementationOnce(() => new Promise((resolve) => (resolveCard = resolve)));

    const invalidated = vi.fn();
    const off = subscribeThreadPrRefsInvalidation('mac::s-missing', invalidated);

    function MissingProbe() {
      usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-missing',
        callId: 'pr-221',
        online: true,
        visible: true,
        store,
      });
      return null;
    }

    await act(async () => root.render(<MissingProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);

    await act(async () => {
      applyDevicePrStatus('mac', open221, { source: 'push' });
    });

    await act(async () => {
      resolveCard(makePrCardResource('s-missing', 'pr-221', 'r1', open221));
      await Promise.resolve();
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(invalidated).toHaveBeenCalledTimes(1);

    off();
    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('fences Ghost Card PR cache writes when account switches directly before the card read resolves', async () => {
    const { store, remoteResourceGet, emit } = makeCardHarness();
    const accountAStatus = makeStatus(250, 'merged', { observedAt: 1_000 });
    let resolveCard!: (value: RemoteResource | null) => void;
    remoteResourceGet.mockImplementationOnce(() => new Promise((resolve) => (resolveCard = resolve)));

    const readPromise = store.fetchResource({
      accountScope: 'global:user-a',
      deviceId: 'mac',
      sessionId: 's-acct',
      resourceId: 'pr-250',
      collectionId: 'plugin-results',
      kind: 'card',
    });

    clearThreadPrStatusCache();
    threadPrCache.entries.set('mac::s-acct', {
      entries: [{ ref: makeRef('s-acct', 250), status: makeStatus(250, 'open', { observedAt: 500 }) }],
      fetchedAt: Date.now(),
    });
    emit({
      type: 'auth',
      data: {
        authenticated: true,
        region: 'global',
        deviceId: 'web-1',
        deviceName: 'Web',
        user: { id: 'user-b', displayName: 'Account B' },
        error: null,
      },
    });

    resolveCard(makePrCardResource('s-acct', 'pr-250', 'r1', accountAStatus));
    await readPromise;

    expect(threadPrCache.entries.get('mac::s-acct')?.entries[0]?.status).toMatchObject({
      status: 'open',
      observedAt: 500,
    });
    expect(readLatestDevicePrStatus('mac', 'github:github.com/makecindy/cindy#250')).toBeUndefined();
    store.dispose();
  });

  it('does not loop reloads when two mounted Ghost Cards for the same PR return conflicting statuses without observedAt', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const openNoTs = makeStatus(251, 'open');
    const closedNoTs = makeStatus(251, 'closed');

    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      return callId === 'pr-251-a'
        ? makePrCardResource('s-dual', 'pr-251-a', 'r-a', openNoTs)
        : makePrCardResource('s-dual', 'pr-251-b', 'r-b', closedNoTs);
    });

    function DualCardsProbe() {
      usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-dual',
        callId: 'pr-251-a',
        online: true,
        visible: true,
        store,
      });
      usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-dual',
        callId: 'pr-251-b',
        online: true,
        visible: true,
        store,
      });
      return null;
    }

    await act(async () => root.render(<DualCardsProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    await advance(2_000);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);

    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('preserves poll authority when one Ghost Card confirms it so a second cold-mounted stale card still refreshes', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const mergedFromPoll = makeStatus(261, 'merged', { observedAt: 1_500 });
    const staleOpen = makeStatus(261, 'open', { observedAt: 1_000 });

    threadPrCache.entries.set('mac::s-poll-auth', {
      entries: [{ ref: makeRef('s-poll-auth', 261), status: mergedFromPoll }],
      fetchedAt: Date.now(),
    });
    recordPolledPrStatus('mac', 'mac::s-poll-auth', mergedFromPoll, null);
    syncGhostCardPrStatuses(
      'mac',
      's-poll-auth',
      makePrCardResource('s-poll-auth', 'pr-261-a', 'r1', mergedFromPoll).blocks,
    );
    expect(readLatestAuthoritativeDevicePrStatus('mac', 'github:github.com/makecindy/cindy#261')).toEqual(
      mergedFromPoll,
    );

    remoteResourceGet
      .mockResolvedValueOnce(makePrCardResource('s-poll-auth', 'pr-261-b', 'r1-open', staleOpen))
      .mockResolvedValueOnce(makePrCardResource('s-poll-auth', 'pr-261-b', 'r2-merged', mergedFromPoll));

    let rev: string | undefined;
    function SecondCardProbe() {
      const card = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-poll-auth',
        callId: 'pr-261-b',
        online: true,
        visible: true,
        store,
      });
      rev = card.revision;
      return null;
    }

    await act(async () => root.render(<SecondCardProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(1);
    expect(rev).toBe('r1-open');

    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(rev).toBe('r2-merged');

    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });

  it('notifies sibling PR Ghost Cards when a poll promotes a card-only observation to authoritative status', async () => {
    const { store, remoteResourceGet } = makeCardHarness();
    const initialPending = makeStatus(271, 'open', {
      checks: { total: 2, passed: 0, failed: 0, pending: 2, skipped: 0 },
      observedAt: 1_000,
    });
    const updatedFailed = makeStatus(271, 'open', {
      checks: { total: 2, passed: 1, failed: 1, pending: 0, skipped: 0 },
      observedAt: 2_000,
    });

    threadPrCache.entries.set('mac::s-promote', {
      entries: [{ ref: makeRef('s-promote', 271), status: initialPending }],
      fetchedAt: Date.now(),
    });

    let revB: string | undefined;
    let revalidateA: (() => void) | null = null;
    remoteResourceGet.mockImplementation(async (_deviceId, req) => {
      const [, callId] = JSON.parse(req.ref.id) as [string, string];
      return callId === 'pr-271-a'
        ? makePrCardResource('s-promote', 'pr-271-a', 'r1-a', initialPending)
        : makePrCardResource('s-promote', 'pr-271-b', 'r1-b', initialPending);
    });

    function SiblingCardsProbe() {
      const cardA = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-promote',
        callId: 'pr-271-a',
        online: true,
        visible: true,
        store,
      });
      const cardB = usePluginResultCard({
        deviceId: 'mac',
        sessionId: 's-promote',
        callId: 'pr-271-b',
        online: true,
        visible: true,
        store,
      });
      revalidateA = cardA.revalidate;
      revB = cardB.revision;
      return null;
    }

    await act(async () => root.render(<SiblingCardsProbe />));
    await advance(0);
    expect(remoteResourceGet).toHaveBeenCalledTimes(2);
    expect(revB).toBe('r1-b');

    remoteResourceGet.mockResolvedValueOnce(
      makePrCardResource('s-promote', 'pr-271-a', 'r2-a', updatedFailed),
    );
    await act(async () => {
      revalidateA?.();
      await Promise.resolve();
    });
    await advance(300);
    expect(remoteResourceGet).toHaveBeenCalledTimes(3);
    expect(revB).toBe('r1-b');

    remoteResourceGet.mockResolvedValueOnce(
      makePrCardResource('s-promote', 'pr-271-b', 'r2-b', updatedFailed),
    );
    await act(async () => {
      recordPolledPrStatus('mac', 'mac::s-promote', updatedFailed, updatedFailed);
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(4);
    expect(revB).toBe('r2-b');

    await act(async () => {
      recordPolledPrStatus('mac', 'mac::s-promote', updatedFailed, updatedFailed);
    });
    await advance(250);
    expect(remoteResourceGet).toHaveBeenCalledTimes(4);

    act(() => {
      root.unmount();
      store.dispose();
    });
    root = createRoot(container);
  });
});

describe('demoRuntime live PR status and refs pushes', () => {
  beforeEach(() => {
    clearThreadPrStatusCache();
  });

  it('applies demo git-context:pr-status-changed and pr-refs-changed via demo.emit and rejects invalid ownerStamp', async () => {
    const demo = createDemoRuntime('default');
    try {
      await demo.bootstrap();
      const ghostThreadId = `runner-studio::${DEMO_GHOST_CARDS_SESSION_ID}`;
      const workFoldId = `runner-studio::${DEMO_WORK_FOLD_SESSION_ID}`;
      const initialGhost = await demo.getThreadPrStatus(ghostThreadId);
      expect(initialGhost).toHaveLength(1);
      expect(initialGhost[0]?.ref.prNumber).toBe(482);
      expect(initialGhost[0]?.status).toMatchObject({ status: 'open' });

      const merged482: PrStatusResult = {
        ok: true,
        owner: 'makecindy',
        repo: 'cindy',
        prNumber: 482,
        status: 'merged',
        title: '#482 Native structured ghost tool cards',
        htmlUrl: 'https://github.com/makecindy/cindy/pull/482',
        branch: 'feat/nara-ghost-cards-core',
        unresolvedCount: 0,
        checks: { total: 4, passed: 4, failed: 0, pending: 0, skipped: 0 },
        mergeState: 'CLEAN',
        reviewDecision: 'APPROVED',
        observedAt: Date.now() + 1_000,
      };
      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: merged482,
          ownerStamp: { dataOwnerId: 'other-user', ownerGeneration: 1 },
        },
      });
      expect(readLatestDevicePrStatus('runner-studio', 'github:github.com/makecindy/cindy#482')).toBeUndefined();

      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: merged482,
        },
      });
      expect(readLatestDevicePrStatus('runner-studio', 'github:github.com/makecindy/cindy#482')).toMatchObject({
        status: 'merged',
      });
      const updatedCard = await demo.remoteResourceGet('runner-studio', {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify([DEMO_GHOST_CARDS_SESSION_ID, 'gh-pr-482']),
        },
        client: { protocolVersion: 1, primitives: ['plugin-card-actions'] },
      });
      const actionsBlock = updatedCard?.blocks?.find((b) => b.primitive === 'plugin-card-actions');
      expect((actionsBlock?.data as { prStatus?: Array<{ status?: { status?: string } }> })?.prStatus?.[0]?.status?.status).toBe('merged');

      const refsInvalidated = vi.fn();
      const off = subscribeThreadPrRefsInvalidation(workFoldId, refsInvalidated);
      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: PR_REFS_CHANGED_CHANNEL,
          payload: { sessionId: DEMO_WORK_FOLD_SESSION_ID },
        },
      });
      expect(refsInvalidated).toHaveBeenCalledTimes(1);
      off();

      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...merged482, status: 'merged', observedAt: Date.now() + 2_000 },
          ownerStamp: { dataOwnerId: 'demo-user-01', ownerGeneration: 5 },
        },
      });
      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...merged482, status: 'closed', observedAt: Date.now() + 3_000 },
          ownerStamp: { dataOwnerId: 'demo-user-01', ownerGeneration: 2 },
        },
      });
      const afterLowerGen = await demo.getThreadPrStatus(ghostThreadId);
      expect(afterLowerGen[0]?.status).toMatchObject({ status: 'merged' });
      const cardAfterLowerGen = await demo.remoteResourceGet('runner-studio', {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify([DEMO_GHOST_CARDS_SESSION_ID, 'gh-pr-482']),
        },
        client: { protocolVersion: 1, primitives: ['plugin-card-actions'] },
      });
      const actionsAfterLowerGen = cardAfterLowerGen?.blocks?.find(
        (b) => b.primitive === 'plugin-card-actions',
      );
      expect(
        (actionsAfterLowerGen?.data as { prStatus?: Array<{ status?: { status?: string } }> })
          ?.prStatus?.[0]?.status?.status,
      ).toBe('merged');

      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-linux',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: { ...merged482, status: 'closed', observedAt: Date.now() + 4_000 },
          ownerStamp: { dataOwnerId: 'demo-user-01', ownerGeneration: 1 },
        },
      });
      const studioCardAfterOtherRunner = await demo.remoteResourceGet('runner-studio', {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify([DEMO_GHOST_CARDS_SESSION_ID, 'gh-pr-482']),
        },
        client: { protocolVersion: 1, primitives: ['plugin-card-actions'] },
      });
      const actionsAfterOtherRunner = studioCardAfterOtherRunner?.blocks?.find(
        (b) => b.primitive === 'plugin-card-actions',
      );
      expect(
        (actionsAfterOtherRunner?.data as { prStatus?: Array<{ status?: { status?: string } }> })
          ?.prStatus?.[0]?.status?.status,
      ).toBe('merged');

      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: PR_STATUS_CHANGED_CHANNEL,
          payload: {
            ok: false,
            owner: 'makecindy',
            repo: 'cindy',
            prNumber: 482,
            reason: 'not-found',
          },
          ownerStamp: { dataOwnerId: 'demo-user-01', ownerGeneration: 6 },
        },
      });
      const cardAfterNotFound = await demo.remoteResourceGet('runner-studio', {
        ref: {
          collectionId: 'plugin-results',
          kind: 'card',
          id: JSON.stringify([DEMO_GHOST_CARDS_SESSION_ID, 'gh-pr-482']),
        },
        client: { protocolVersion: 1, primitives: ['plugin-card-actions'] },
      });
      const actionsAfterNotFound = cardAfterNotFound?.blocks?.find(
        (b) => b.primitive === 'plugin-card-actions',
      );
      const item0 = (
        actionsAfterNotFound?.data as { items?: Array<{ prState?: string }> }
      )?.items?.[0];
      expect(item0?.prState).toBeUndefined();
    } finally {
      demo.dispose();
    }
  });
});
