import { hydrateFromLocalCache } from './runtime/cacheSync';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { createMemoryStorage } = vi.hoisted(() => {
  const createMemoryStorage = (): Storage => {
    const map = new Map<string, string>();
    return {
      get length() {
        return map.size;
      },
      clear: () => map.clear(),
      getItem: (key: string) => map.get(key) ?? null,
      key: (index: number) => [...map.keys()][index] ?? null,
      removeItem: (key: string) => {
        map.delete(key);
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
  };
  if (typeof globalThis.localStorage === 'undefined' || typeof globalThis.localStorage.getItem !== 'function') {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      writable: true,
      value: createMemoryStorage(),
    });
  }
  if (typeof globalThis.window === 'undefined') {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { origin: 'https://runcindy.com', protocol: 'https:' },
        isSecureContext: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      },
    });
  }
  return { createMemoryStorage };
});

import { BrowserNaraRuntime, type NaraRuntimeEvent } from './browserRuntime';
import {
  REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS,
  REMOTE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS,
} from './runtime/constants';
import { NaraLocalCache } from './localCache';
import { TabConnectionLeader } from './tabLeader';
import {
  TabSyncHub,
  deserializeRpcError,
  isUncertainDeliveryError,
  serializeRpcError,
} from './tabSyncHub';
import { ThreadLiveStateStore } from './threadLiveState';
import type { AppStateResponse, AuthState, RunnerDevice, ThreadsResponse } from '../types';

class SharedBroadcastChannel {
  static channels = new Map<string, Set<SharedBroadcastChannel>>();
  onmessage: ((ev: MessageEvent) => void) | null = null;

  constructor(readonly name: string) {
    let set = SharedBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      SharedBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown): void {
    const peers = SharedBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    // Clone payload like a real browser BroadcastChannel (preserving File/Blob references)
    for (const peer of [...peers]) {
      if (peer !== this) {
        queueMicrotask(() => {
          peer.onmessage?.({ data } as MessageEvent);
        });
      }
    }
  }

  close(): void {
    SharedBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

function createStubbedRuntime(opts: {
  tabId: string;
  userId: string;
  channelPrefix: string;
}): BrowserNaraRuntime {
  const leader = new TabConnectionLeader({
    tabId: opts.tabId,
    channelName: `${opts.channelPrefix}_leader`,
    storageKey: `${opts.channelPrefix}_lease`,
    useWebLocks: false,
  });
  const rt = new BrowserNaraRuntime({
    localCache: new NaraLocalCache({ indexedDBFactory: null }),
    tabLeader: leader,
    hubChannelName: `${opts.channelPrefix}_hub`,
  });
  const authState: AuthState = {
    authenticated: true,
    region: 'cn',
    deviceId: rt.auth.deviceId,
    deviceName: rt.auth.deviceName,
    user: {
      id: opts.userId,
      displayName: opts.userId,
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
  return rt;
}

const runner: RunnerDevice = {
  deviceId: 'dev-1',
  name: 'Mac Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: 1000,
  transport: 'agent-net',
  path: 'direct',
  rttMs: 10,
  linked: true,
  isSelf: false,
};

describe('Multi-window Leader-Hub sync (BrowserNaraRuntime + TabSyncHub + ThreadLiveStateStore)', () => {
  const origLocalStorage = globalThis.localStorage;
  const origBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    SharedBroadcastChannel.channels.clear();
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('BroadcastChannel', SharedBroadcastChannel);
  });

  afterEach(() => {
    SharedBroadcastChannel.channels.clear();
    vi.unstubAllGlobals();
    if (origLocalStorage) globalThis.localStorage = origLocalStorage;
    if (origBroadcastChannel) globalThis.BroadcastChannel = origBroadcastChannel;
  });

  // Basis: Multi-window hub requirement — Follower proxies RPCs to Leader without triggering a
  // second `restoreSession()` or `controller.start()`, receives real-time streaming snapshots even
  // when joining mid-turn, and keeps independent thread subscriptions ref-counted across windows.
  // Coverage gap: prior tests only tested single-tab runtime or standby rejection.
  // Minimal failing input: two authenticated `BrowserNaraRuntime` instances sharing one origin.
  // Tier: unit
  it('proxies Follower RPCs through Leader, ref-counts subscriptions across windows, and aligns mid-stream progress', async () => {
    const rtA = createStubbedRuntime({ tabId: 'win-a', userId: 'u1', channelPrefix: 'hub_test_1' });
    const rtB = createStubbedRuntime({ tabId: 'win-b', userId: 'u1', channelPrefix: 'hub_test_1' });

    const subCalls: Array<[string, unknown]> = [];
    const unsubCalls: Array<[string, unknown]> = [];
    vi.spyOn(rtA.controller, 'listDevices').mockResolvedValue([runner]);
    vi.spyOn(rtA.controller, 'ensureLink').mockResolvedValue({} as never);
    vi.spyOn(rtA.controller, 'subscribe').mockImplementation(async (devId, topics) => {
      subCalls.push([devId, topics]);
    });
    vi.spyOn(rtA.controller, 'unsubscribe').mockImplementation(async (devId, topics) => {
      unsubCalls.push([devId, topics]);
    });
    vi.spyOn(rtA.controller, 'renameDevice').mockResolvedValue({
      deviceId: 'dev-1',
      name: 'Studio Pro',
    });
    vi.spyOn(rtA.controller, 'invoke').mockImplementation(async (_devId, channel) => {
      if (channel === 'local-db:sessions:list') {
        return [
          { id: 's1', title: 'Thread One', updatedAt: 5000, createdAt: 4000 },
          { id: 's2', title: 'Thread Two', updatedAt: 4500, createdAt: 3500 },
        ];
      }
      if (channel === 'local-db:bots:list') return [];
      if (channel === 'local-db:messages:list') {
        return [{ id: 'm1', role: 'user', content: 'Hello', createdAt: 4000 }];
      }
      if (channel === 'maker:get-pending-interactions') return [];
      if (channel === 'maker:session-in-turn') return true;
      if (channel === 'maker:input:enqueue') {
        return { pendingQueue: [], queuePaused: false, turnInProgress: true, error: null, errorRetryText: null };
      }
      return [];
    });

    const bEvents: NaraRuntimeEvent[] = [];
    rtB.onEvent((ev) => bEvents.push(ev));

    // Window A boots first -> becomes Leader
    await rtA.bootstrap();
    expect(rtA.getTabLeadership()).toBe('leader');

    // Window B boots second -> becomes Follower without calling restoreSession() or controller.start()
    await rtB.bootstrap();
    expect(rtB.getTabLeadership()).toBe('standby');
    expect(rtB.auth.restoreSession).not.toHaveBeenCalled();
    expect(rtB.controller.start).not.toHaveBeenCalled();

    // Follower lists threads and renames runner transparently via Leader RPC
    const listed = await rtB.listThreads('active');
    expect(listed.threads.map((t) => t.id)).toEqual(['dev-1::s1', 'dev-1::s2']);

    const renamed = await rtB.renameRunner('dev-1', 'Studio Pro');
    expect(renamed.name).toBe('Studio Pro');
    expect(bEvents.some((e) => e.type === 'runner-renamed' && e.data.name === 'Studio Pro')).toBe(true);

    // Window A subscribes to s1 and streams tokens BEFORE Window B opens s1
    await rtA.subscribeThread('dev-1::s1');
    const emitController = (rtA.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(
      rtA.controller,
    );
    emitController({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: { sessionId: 's1', persistId: 'p1', event: { type: 'thinking', data: { text: 'Plan...', isFullText: true } } },
      },
    });
    emitController({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: { sessionId: 's1', persistId: 'p1', event: { type: 'text', data: { text: 'Hello ' } } },
      },
    });
    emitController({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: { sessionId: 's1', persistId: 'p1', event: { type: 'text', data: { text: 'world' } } },
      },
    });

    // Window B joins s1 mid-stream -> immediately receives the full accumulated streaming state
    // AND reuses Window A's healthy Desktop subscription without sending a duplicate subscribe IPC!
    const subCountBeforeB = subCalls.filter(
      ([, topics]) => Array.isArray(topics) && topics.includes('session:s1'),
    ).length;
    await rtB.subscribeThread('dev-1::s1');
    const subCountAfterB = subCalls.filter(
      ([, topics]) => Array.isArray(topics) && topics.includes('session:s1'),
    ).length;
    expect(subCountAfterB).toBe(subCountBeforeB);
    const snapB = rtB.peekThreadLiveState('dev-1::s1');
    expect(snapB?.inTurn).toBe(true);
    expect(snapB?.streaming.thinking).toBe('Plan...');
    expect(snapB?.streaming.text).toBe('Hello world');

    // Window B now switches to s2 while Window A is still viewing s1 -> s1 MUST NOT be unsubscribed!
    await rtB.subscribeThread('dev-1::s2', 'dev-1::s1');
    // Allow peer-state microtasks to settle
    await new Promise((r) => setTimeout(r, 10));
    expect(unsubCalls.some(([, topics]) => Array.isArray(topics) && topics.includes('session:s1'))).toBe(false);

    // Once Window A also leaves s1, s1 IS unsubscribed on the runner
    await rtA.unsubscribeThread('dev-1::s1');
    expect(unsubCalls.some(([, topics]) => Array.isArray(topics) && topics.includes('session:s1'))).toBe(true);

    rtA.dispose();
    rtB.dispose();
  });

  // Basis: Leader failover — when the Leader window closes, a surviving Follower automatically
  // promotes to Leader, starts its controller, and re-subscribes threads open in that window.
  // Coverage gap: failover recovery with active thread subscriptions had no end-to-end test.
  // Minimal failing input: disposing Leader while Follower has an open thread subscription.
  // Tier: unit
  it('promotes Follower to Leader on Leader close and restores open thread subscriptions', async () => {
    const rtA = createStubbedRuntime({ tabId: 'win-a', userId: 'u1', channelPrefix: 'hub_failover' });
    const rtB = createStubbedRuntime({ tabId: 'win-b', userId: 'u1', channelPrefix: 'hub_failover' });

    vi.spyOn(rtA.controller, 'subscribe').mockResolvedValue(undefined);
    const subSpyB = vi.spyOn(rtB.controller, 'subscribe').mockResolvedValue(undefined);

    await rtA.bootstrap();
    await rtB.bootstrap();
    expect(rtA.getTabLeadership()).toBe('leader');
    expect(rtB.getTabLeadership()).toBe('standby');

    await rtB.subscribeThread('dev-1::s9');

    // Leader window closes -> Follower immediately promotes to Leader and re-subscribes `dev-1::s9`
    rtA.dispose();
    await new Promise((r) => setTimeout(r, 15));

    expect(rtB.getTabLeadership()).toBe('leader');
    expect(rtB.controller.start).toHaveBeenCalled();
    expect(subSpyB).toHaveBeenCalledWith('dev-1', ['sessions', 'session:s9'], { force: true });

    rtB.dispose();
  });

  // Basis: Cross-tab read coalescing & device-config ref-counting — concurrent `getThreadMessages`
  // from Leader and Follower share a single desktop invoke, while retaining a device config
  // locally after a follower already retained it still initializes the leader retainer cleanly.
  // Coverage gap: Pass-1 review fixes for read coalescing and `retainLocalConfigDevice`.
  // Minimal failing input: Leader + Follower call `getThreadMessages('dev-1::s1')` concurrently.
  // Tier: unit
  it('coalesces concurrent cross-tab getThreadMessages reads into one desktop invoke and ref-counts device config retainers', async () => {
    const rtA = createStubbedRuntime({ tabId: 'win-a', userId: 'u1', channelPrefix: 'hub_coalesce' });
    const rtB = createStubbedRuntime({ tabId: 'win-b', userId: 'u1', channelPrefix: 'hub_coalesce' });

    let listCalls = 0;
    let resolveList!: (val: unknown) => void;
    vi.spyOn(rtA.controller, 'invoke').mockImplementation(async (_devId, channel) => {
      if (channel === 'local-db:messages:list') {
        listCalls += 1;
        return new Promise((resolve) => {
          resolveList = resolve;
        });
      }
      if (channel === 'local-db:sessions:get') return { id: 's1', status: 'active' };
      if (channel === 'maker:get-pending-interactions') return [];
      if (channel === 'maker:session-in-turn') return false;
      return null;
    });
    vi.spyOn(rtA.controller, 'subscribe').mockResolvedValue(undefined);

    await rtA.bootstrap();
    await rtB.bootstrap();

    const pLeader = rtA.getThreadMessages('dev-1::s1', 80);
    const pFollower = rtB.getThreadMessages('dev-1::s1', 80);
    // Allow BroadcastChannel RPC microtask to reach Leader while pLeader is still in flight
    await new Promise((r) => setTimeout(r, 10));
    expect(listCalls).toBe(1);

    resolveList([{ id: 'm-shared', role: 'assistant', content: 'Coalesced', createdAt: 1000 }]);
    const [resA, resB] = await Promise.all([pLeader, pFollower]);
    expect((resA.messages as Array<{ id: string }>)[0]?.id).toBe('m-shared');
    expect((resB.messages as Array<{ id: string }>)[0]?.id).toBe('m-shared');

    // Follower retains device config first, then Leader retains the same device locally
    const releaseFollower = rtB.retainDeviceConfig('dev-1');
    await new Promise((r) => setTimeout(r, 10));
    const releaseLeader = rtA.retainDeviceConfig('dev-1');
    // Releasing follower alone must keep leader retainer active; releasing leader cleans up
    releaseFollower();
    await new Promise((r) => setTimeout(r, 10));
    releaseLeader();

    rtA.dispose();
    rtB.dispose();
  });

  it.each(['INVOKE_TIMEOUT', 'PEER_RESET', 'LINK_NOT_OPEN'])('uses the socket write state for %s', (code) => {
    expect(isUncertainDeliveryError({ code, inFlight: true })).toBe(true);
    expect(isUncertainDeliveryError(Object.assign(new Error('timed out'), { code, inFlight: false }))).toBe(false);
  });

  it('recognizes a timeout before opening the control link', () => {
    expect(isUncertainDeliveryError(Object.assign(new Error('Control link open timed out'), { code: 'INVOKE_TIMEOUT' }))).toBe(false);
  });

  // Basis: Review regressions — `isUncertainDeliveryError` distinguishes in-flight leader failover
  // from pre-dispatch rejection, and `ThreadLiveStateStore.hydrateAll` preserves newer live events
  // that arrived after `baselineSeqs`.
  // Coverage gap: Copilot PR #42 review findings on uncertain delivery and full-sync snapshot races.
  // Minimal failing input: `hydrateAll` called with older snapshot after a newer `maker:event` arrived.
  // Tier: unit
  it('classifies uncertain failover delivery errors and preserves newer live events across full-sync hydration', () => {
    expect(isUncertainDeliveryError(Object.assign(new Error('fail'), { code: 'LEADER_CHANGED', uncertainDelivery: true }))).toBe(true);
    expect(isUncertainDeliveryError(Object.assign(new Error('fail'), { code: 'RPC_TIMEOUT', uncertainDelivery: true }))).toBe(true);
    expect(isUncertainDeliveryError(Object.assign(new Error('fail'), { code: 'LEADER_CHANGED_BEFORE_DISPATCH', uncertainDelivery: false }))).toBe(false);

    const store = new ThreadLiveStateStore();
    const baseline = store.snapshotEventSeqs();
    // Newer live streaming text arrives while full-sync hydration is in flight
    store.applyRemotePush('dev-1', 'maker:event', {
      sessionId: 's1',
      event: { type: 'text', data: { text: 'Newer live delta' } },
    });
    // Older full-sync snapshot arrives with stale text for s1 and valid state for s2
    store.hydrateAll(
      [
        {
          threadId: 'dev-1::s1',
          streaming: { text: 'Stale snapshot', thinking: '', tools: [], persistId: null },
          inTurn: true,
          pendingInteractions: [{ requestId: 'stale-req' }],
          inputProjection: null,
          updatedAt: 1000,
        },
        {
          threadId: 'dev-1::s2',
          streaming: { text: 'Hydrated s2', thinking: '', tools: [], persistId: null },
          inTurn: true,
          pendingInteractions: [],
          inputProjection: null,
          updatedAt: 1000,
        },
      ],
      { baselineSeqs: baseline },
    );

    expect(store.getSnapshot('dev-1::s1')?.streaming.text).toBe('Newer live delta');
    expect(store.getSnapshot('dev-1::s1')?.pendingInteractions).toEqual([]);
    expect(store.getSnapshot('dev-1::s2')?.streaming.text).toBe('Hydrated s2');
  });

  // Basis: When a user returns to a standby tab while the sticky leader stays hidden (e.g. after
  // desktop sleep), TabSyncHub must forward the foreground-resume signal to the leader's controller
  // without starting a second connection on the standby tab.
  // Coverage gap: prior tabSyncHub tests did not cover standby visibility/pageshow forwarding.
  // Minimal failing input: standby tab dispatches visibilitychange(visible) and pageshow(persisted=true).
  // Tier: unit
  it('forwards standby tab foreground resume hints to the leader controller without starting a standby connection', async () => {
    const docTarget = new EventTarget();
    let visibilityState: DocumentVisibilityState = 'hidden';
    const prevDocument = globalThis.document;
    const winTarget = new EventTarget();
    const prevWindow = globalThis.window;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      writable: true,
      value: {
        get visibilityState() {
          return visibilityState;
        },
        addEventListener: docTarget.addEventListener.bind(docTarget),
        removeEventListener: docTarget.removeEventListener.bind(docTarget),
        dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
      },
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { origin: 'https://runcindy.com', protocol: 'https:' },
        isSecureContext: false,
        addEventListener: winTarget.addEventListener.bind(winTarget),
        removeEventListener: winTarget.removeEventListener.bind(winTarget),
        dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
      },
    });

    const channelPrefix = `nara_fg_forward_${Date.now()}`;
    const rtLeader = createStubbedRuntime({ tabId: 'tab-leader', userId: 'u1', channelPrefix });
    const rtStandby = createStubbedRuntime({ tabId: 'tab-standby', userId: 'u1', channelPrefix });
    const leaderNotifySpy = vi.spyOn(rtLeader.controller, 'notifyForegroundResume').mockImplementation(() => undefined);
    const standbyNotifySpy = vi.spyOn(rtStandby.controller, 'notifyForegroundResume').mockImplementation(() => undefined);

    try {
      await rtLeader.bootstrap();
      await new Promise((r) => setTimeout(r, 15));
      await rtStandby.bootstrap();
      await new Promise((r) => setTimeout(r, 15));

      expect(rtLeader.getTabLeadership()).toBe('leader');
      expect(rtStandby.getTabLeadership()).toBe('standby');
      expect(rtStandby.controller.start).not.toHaveBeenCalled();

      // Standby tab returns to foreground -> forwarded to leader controller as a non-persisted hint
      visibilityState = 'visible';
      docTarget.dispatchEvent(new Event('visibilitychange'));
      await new Promise((r) => setTimeout(r, 15));
      expect(leaderNotifySpy).toHaveBeenCalledTimes(1);
      expect(leaderNotifySpy).toHaveBeenLastCalledWith();
      expect(standbyNotifySpy).not.toHaveBeenCalled();
      expect(rtStandby.controller.start).not.toHaveBeenCalled();

      // Standby bfcache pageshow(persisted=true) -> forwarded as a probe hint (never forces leader restart without leader-side suspension evidence)
      winTarget.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      await new Promise((r) => setTimeout(r, 15));
      expect(leaderNotifySpy).toHaveBeenCalledTimes(2);
      expect(leaderNotifySpy).toHaveBeenLastCalledWith();
      expect(standbyNotifySpy).not.toHaveBeenCalled();
    } finally {
      rtLeader.dispose();
      rtStandby.dispose();
      if (prevDocument === undefined) {
        delete (globalThis as Record<string, unknown>).document;
      } else {
        Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: prevDocument });
      }
      Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
    }
  });

  // Basis: Review P2 — voluntary build-upgrade yield must drain in-flight leader RPCs (such as
  // sibling uploads) instead of aborting them, and `listThreads()` must preserve per-attempt
  // sync provenance even when leadership changes before the failure settles.
  // Coverage gap: `TabSyncHub.waitForActiveRpcsToDrain()` and `BrowserNaraRuntime.listThreads()`
  // provenance attribution across mid-flight leader demotion.
  // Minimal failing input: In-flight sibling RPC during drain + leader demoted before local
  // `listThreads()` rejection settles.
  // Tier: unit
  it('drains active sibling RPCs before upgrade yield and preserves per-attempt listThreads provenance across demotion', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-drain',
      userId: 'user-drain',
      channelPrefix: 'drain_prov_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-drain',
      userId: 'user-drain',
      channelPrefix: 'drain_prov_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();
      expect(rtA.getTabLeadership()).toBe('leader');
      expect(rtB.getTabLeadership()).toBe('standby');

      // 1. In-flight sibling upload/RPC finishes without abort while waitForActiveRpcsToDrain waits
      let resolveUpload!: (val: unknown) => void;
      let uploadStartedResolve!: () => void;
      const uploadStarted = new Promise<void>((resolve) => {
        uploadStartedResolve = resolve;
      });
      let uploadAborted = false;
      vi.spyOn(rtA.controller, 'uploadAttachment').mockImplementation(
        (_devId, _file, opts) => {
          uploadStartedResolve();
          return new Promise((resolve, reject) => {
            opts?.signal?.addEventListener('abort', () => {
              uploadAborted = true;
              reject(new Error('aborted'));
            });
            resolveUpload = resolve;
          }) as never;
        },
      );

      const file = new File(['hello'], 'test.txt', { type: 'text/plain' });
      const uploadPromise = rtB.uploadAttachment('dev-1', file);
      await uploadStarted;

      const tabHubA = (
        rtA.state as unknown as { tabHub: { waitForActiveRpcsToDrain: (ms?: number) => Promise<boolean> } }
      ).tabHub;
      let drainOutcome: boolean | null = null;
      const drainPromise = tabHubA.waitForActiveRpcsToDrain(5_000).then((ok) => {
        drainOutcome = ok;
      });
      await Promise.resolve();
      expect(drainOutcome).toBeNull();
      expect(uploadAborted).toBe(false);

      resolveUpload({ path: '/tmp/test.txt', name: 'test.txt', mimeType: 'text/plain', size: 5 });
      await expect(uploadPromise).resolves.toMatchObject({ path: '/tmp/test.txt' });
      await drainPromise;
      expect(drainOutcome).toBe(true);
      expect(uploadAborted).toBe(false);

      // 2. Pending sign-in defers voluntary upgrade drain (`false`), and leader-local renameDevice
      // keeps drain waiting until rename settles.
      const rtInternal = rtA.state as unknown as {
        waitForActiveLeaderWorkToDrain: (ms?: number) => Promise<boolean>;
      };
      const pendingLoginSpy = vi.spyOn(rtA.auth, 'hasActivePendingLogin').mockReturnValue(true);
      expect(await rtInternal.waitForActiveLeaderWorkToDrain(500)).toBe(false);
      pendingLoginSpy.mockRestore();

      const retryAfterSpy = vi.spyOn(rtA.auth, 'getRefreshRetryAfterMs').mockReturnValue(30_000);
      expect(await rtInternal.waitForActiveLeaderWorkToDrain(500)).toBe(false);
      retryAfterSpy.mockRestore();

      let resolveRename!: (val: { deviceId: string; name: string }) => void;
      vi.spyOn(rtA.controller, 'renameDevice').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRename = resolve;
          }),
      );
      const renamePromise = rtA.renameRunner('dev-1', 'Studio New');
      let renameDrainResult: boolean | null = null;
      const renameDrainPromise = rtInternal.waitForActiveLeaderWorkToDrain(5_000).then((ok) => {
        renameDrainResult = ok;
      });
      await Promise.resolve();
      expect(renameDrainResult).toBeNull();
      resolveRename({ deviceId: 'dev-1', name: 'Studio New' });
      await expect(renamePromise).resolves.toEqual({ deviceId: 'dev-1', name: 'Studio New' });
      await renameDrainPromise;
      expect(renameDrainResult).toBe(true);

      // 2b. In-flight session restore (background refresh) blocks drain until it settles, and a
      // superseded `select_account` login attempt does not keep `hasActivePendingLogin()` stuck true.
      let resolveRestore!: (val: unknown) => void;
      vi.spyOn(rtA.auth, 'restoreSession').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRestore = resolve;
          }) as never,
      );
      (
        rtA.state as unknown as {
          startBackgroundAuthRestore: (scope: string | null, snap: unknown) => void;
        }
      ).startBackgroundAuthRestore('user-drain', null);
      let restoreDrainResult: boolean | null = null;
      const restoreDrainPromise = rtInternal.waitForActiveLeaderWorkToDrain(5_000).then((ok) => {
        restoreDrainResult = ok;
      });
      await Promise.resolve();
      expect(restoreDrainResult).toBeNull();
      resolveRestore(rtA.auth.getState());
      await restoreDrainPromise;
      expect(restoreDrainResult).toBe(true);

      // Leader-local fetchRemoteMedia also keeps drain waiting until the fetch settles
      let resolveMedia!: (val: { url: string; mimeType: string; size: number }) => void;
      vi.spyOn(rtA.controller, 'fetchRemoteMedia').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveMedia = resolve;
          }),
      );
      const mediaPromise = rtA.fetchRemoteMedia('dev-1', 'cindy-media://img-1');
      let mediaDrainResult: boolean | null = null;
      const mediaDrainPromise = rtInternal.waitForActiveLeaderWorkToDrain(5_000).then((ok) => {
        mediaDrainResult = ok;
      });
      await Promise.resolve();
      expect(mediaDrainResult).toBeNull();
      resolveMedia({ url: 'blob:img-1', mimeType: 'image/png', size: 123 });
      await expect(mediaPromise).resolves.toMatchObject({ url: 'blob:img-1' });
      await mediaDrainPromise;
      expect(mediaDrainResult).toBe(true);

      const authClient = (
        rtA.auth as unknown as {
          client: { verifyCode: (...args: unknown[]) => Promise<unknown> };
        }
      ).client;
      vi.spyOn(authClient, 'verifyCode')
        .mockResolvedValueOnce({
          status: 'select_account',
          loginTicket: 'ticket-abandoned',
          accounts: [{ id: 'acc-1', displayName: 'Account 1', kind: 'personal' }],
        })
        .mockResolvedValueOnce({
          status: 'ok',
          accessToken: 'at-2',
          refreshToken: 'rt-2',
          membership: { id: 'acc-1', displayName: 'Account 1', kind: 'personal', role: 'owner' },
        });
      await rtA.auth.verifyLoginCode('email', 'user@example.com', '111111');
      expect(rtA.auth.hasActivePendingLogin()).toBe(true);
      await rtA.auth.verifyLoginCode('email', 'user@example.com', '222222');
      expect(rtA.auth.hasActivePendingLogin()).toBe(false);
      expect(await rtInternal.waitForActiveLeaderWorkToDrain(500)).toBe(true);

      // 3. Local leader starts listThreads(), gets demoted before the call rejects -> error still
      // carries `syncProvenance: { tabRole: 'leader' }` rather than the replacement leader's build.
      let rejectSync!: (err: Error) => void;
      vi.spyOn(rtA.aggregator, 'syncAllDetailed').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectSync = reject;
          }) as never,
      );

      const listPromise = rtA.listThreads('active', 80, null, true);
      await Promise.resolve();
      // Demote rtA to standby while its local sync is still in flight
      rtB.claimTabLeadership();
      await Promise.resolve();
      expect(rtA.getTabLeadership()).toBe('standby');

      // After demotion to standby, startBackgroundAuthRestore must not kick off a concurrent refresh
      const restoreAfterDemotionSpy = vi.spyOn(rtA.auth, 'restoreSession');
      restoreAfterDemotionSpy.mockClear();
      (
        rtA.state as unknown as {
          startBackgroundAuthRestore: (scope: string | null, snap: unknown) => void;
        }
      ).startBackgroundAuthRestore('user-drain', null);
      expect(restoreAfterDemotionSpy).not.toHaveBeenCalled();

      rejectSync(Object.assign(new Error('Request timed out'), { code: 'INVOKE_TIMEOUT' }));
      let caught: unknown;
      try {
        await listPromise;
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      expect((caught as { syncProvenance?: unknown }).syncProvenance).toEqual({
        tabRole: 'leader',
      });
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('cancels in-flight leader listThreads on demotion without LINK_NOT_OPEN and fails over follower listThreads cleanly', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-demote-sync',
      userId: 'user-demote-sync',
      channelPrefix: 'demote_sync_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-demote-sync',
      userId: 'user-demote-sync',
      channelPrefix: 'demote_sync_v1',
    });

    try {
      const onlineRunner = {
        deviceId: 'dev-1',
        name: 'Mac Studio',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      vi.spyOn(rtA.controller, 'listDevices').mockResolvedValue([onlineRunner]);
      vi.spyOn(rtB.controller, 'listDevices').mockResolvedValue([onlineRunner]);
      vi.spyOn(rtB.controller, 'ensureLink').mockResolvedValue({
        deviceId: 'dev-1',
        appVersion: '0.1.167',
        capabilities: [],
      } as never);
      vi.spyOn(rtB.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rtB.controller, 'invoke').mockImplementation(async (_devId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 'sess-failover', title: 'After Failover', updatedAt: 2000, createdAt: 1000 }];
        }
        return [];
      });

      await rtA.bootstrap();
      await rtB.bootstrap();
      expect(rtA.getTabLeadership()).toBe('leader');
      expect(rtB.getTabLeadership()).toBe('standby');

      let rejectEnsureLinkA: ((err: Error) => void) | null = null;
      vi.spyOn(rtA.controller, 'ensureLink').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectEnsureLinkA = reject;
          }) as never,
      );
      vi.spyOn(rtA.controller, 'stop').mockImplementation(async () => {
        rejectEnsureLinkA?.(
          Object.assign(new Error('Control link attempt superseded or closed'), {
            code: 'LINK_NOT_OPEN',
          }),
        );
      });

      const leaderSyncPromise = rtA.listThreads('active', 80, null, true);
      const followerSyncPromise = rtB.listThreads('active', 80, null, true);
      await vi.waitFor(() => {
        expect(rejectEnsureLinkA).not.toBeNull();
      });

      rtB.claimTabLeadership();

      const leaderResult = await leaderSyncPromise;
      expect(leaderResult.cancelled).toBe(true);
      expect(leaderResult.runnersUnresolved).toBe(true);
      expect(leaderResult.errors).toEqual([]);
      expect(leaderResult.unhealthyRunners).toEqual([]);

      const followerResult = await followerSyncPromise;
      expect(rtB.getTabLeadership()).toBe('leader');
      expect(followerResult.cancelled).toBeUndefined();
      expect(followerResult.errors).toEqual([]);
      expect(followerResult.threads.map((t) => t.sessionId)).toEqual(['sess-failover']);
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });
});

describe('cross-tab RPC errors', () => {
  it('tell a follower tab that the device answered with the refusal', () => {
    const refused = Object.assign(new Error('[IPC_ERROR] DESKTOP_VIDEO_BUSY'), { code: 'IPC_ERROR', deviceAnswered: true });
    expect(deserializeRpcError(serializeRpcError(refused))).toMatchObject({
      message: '[IPC_ERROR] DESKTOP_VIDEO_BUSY',
      code: 'IPC_ERROR',
      deviceAnswered: true,
    });
  });

  it('do not claim an answer the device never gave', () => {
    const lost = Object.assign(new Error('timeout'), { code: 'RPC_TIMEOUT', uncertainDelivery: true });
    expect(deserializeRpcError(serializeRpcError(lost))).not.toHaveProperty('deviceAnswered');
    const forged = Object.assign(new Error('odd'), { deviceAnswered: 'yes' });
    expect(deserializeRpcError(serializeRpcError(forged))).not.toHaveProperty('deviceAnswered');
  });


  it('rejects a queued listThreads RPC with LEADER_CHANGED when demoted during promotion wait', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-promo-wait',
      userId: 'user-promo-wait',
      channelPrefix: 'promo_wait_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-promo-wait',
      userId: 'user-promo-wait',
      channelPrefix: 'promo_wait_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();
      const listDevicesSpy = vi.spyOn(rtA.controller, 'listDevices');
      let resolvePromo!: () => void;
      (rtA.state as unknown as { promotionPromise: Promise<void> | null }).promotionPromise =
        new Promise<void>((resolve) => {
          resolvePromo = resolve;
        });

      const ac = new AbortController();
      const rpcPromise = (
        rtA.state as unknown as {
          handleHubRpc: (
            method: string,
            args: unknown[],
            ctx: { fromTabId: string; signal: AbortSignal; onProgress: () => void },
          ) => Promise<unknown>;
        }
      ).handleHubRpc('listThreads', ['active', 80, null, true, null], {
        fromTabId: 'follower-promo-wait',
        signal: ac.signal,
        onProgress: () => undefined,
      });

      rtB.claimTabLeadership();
      await vi.waitFor(() => {
        expect(rtA.getTabLeadership()).toBe('standby');
      });
      ac.abort();
      resolvePromo();

      await expect(rpcPromise).rejects.toMatchObject({
        code: 'LEADER_CHANGED_BEFORE_DISPATCH',
        uncertainDelivery: false,
      });
      expect(listDevicesSpy).not.toHaveBeenCalled();
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('does not leak next-account cachedRunners into a scope-reset cancelled listThreads response', async () => {
    const rt = createStubbedRuntime({
      tabId: 'leader-scope-iso',
      userId: 'user-a',
      channelPrefix: 'scope_iso_v1',
    });

    try {
      await rt.bootstrap();
      const devB: RunnerDevice = {
        deviceId: 'dev-b',
        name: 'Account B Host',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 2000,
      };
      let resolveListA!: (runners: RunnerDevice[]) => void;
      vi.spyOn(rt.controller, 'listDevices').mockImplementationOnce(
        () =>
          new Promise<RunnerDevice[]>((resolve) => {
            resolveListA = resolve;
          }),
      );

      const listAPromise = rt.listThreads('active', 80, null, true);
      await vi.waitFor(() => {
        expect(resolveListA).toBeDefined();
      });

      const rtInternal = rt.state as unknown as {
        scopeGeneration: number;
        cachedRunners: RunnerDevice[];
      };
      rtInternal.scopeGeneration += 1;
      rt.aggregator.clear();
      rtInternal.cachedRunners = [devB];
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValueOnce([devB]);
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValueOnce({
        deviceId: 'dev-b',
        appVersion: '0.1.167',
        capabilities: [],
      } as never);
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValueOnce(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementationOnce(async () => [
        { id: 'sess-b', title: 'Account B Secret', updatedAt: 5000, createdAt: 4000 },
      ]);
      await rt.aggregator.syncAllDetailed({ status: 'active' });

      resolveListA([]);
      const accountARes = await listAPromise;
      expect(accountARes.cancelled).toBe(true);
      expect(accountARes.threads).toEqual([]);
      expect(accountARes.buddies).toEqual([]);
      expect(accountARes.runners).toEqual([]);
    } finally {
      rt.dispose();
    }
  });

  it('clears account scope before resolving in-flight listThreads on definitive logout', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-def-logout',
      userId: 'user-a',
      channelPrefix: 'def_logout_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-def-logout',
      userId: 'user-a',
      channelPrefix: 'def_logout_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();

      const devA: RunnerDevice = {
        deviceId: 'dev-a',
        name: 'Account A Host',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      vi.spyOn(rtA.controller, 'listDevices').mockResolvedValueOnce([devA]);
      vi.spyOn(rtA.controller, 'ensureLink').mockResolvedValueOnce({
        deviceId: 'dev-a',
        appVersion: '0.1.167',
        capabilities: [],
      } as never);
      vi.spyOn(rtA.controller, 'subscribe').mockResolvedValueOnce(undefined);
      vi.spyOn(rtA.controller, 'invoke').mockImplementationOnce(async () => [
        { id: 'sess-a', title: 'Account A Secret', updatedAt: 5000, createdAt: 4000 },
      ]);
      const initial = await rtA.listThreads('active', 80, null, true);
      expect(initial.threads).toHaveLength(1);

      let resolveSlowList!: (runners: RunnerDevice[]) => void;
      vi.spyOn(rtA.controller, 'listDevices').mockImplementationOnce(
        () =>
          new Promise<RunnerDevice[]>((resolve) => {
            resolveSlowList = resolve;
          }),
      );

      const proxiedReadPromise = rtB.listThreads('active', 80, null, true);
      await vi.waitFor(() => {
        expect(resolveSlowList).toBeDefined();
      });

      vi.spyOn(rtA.auth, 'hasPersistedSession').mockReturnValue(false);
      (rtA.auth as unknown as { accessToken: string | null }).accessToken = 'tok-a';
      vi.spyOn(rtA.auth, 'getState').mockReturnValue({
        authenticated: false,
        region: 'cn',
        deviceId: rtA.auth.deviceId,
        deviceName: rtA.auth.deviceName,
        user: null,
        error: null,
      });
      expect(rtA.auth.clearLocalSession()).toBe(true);

      const res = await proxiedReadPromise;
      expect(res.cancelled).toBe(true);
      expect(res.cancelledByScopeReset).toBe(true);
      expect(res.threads).toEqual([]);
      expect(res.buddies).toEqual([]);
      expect(res.runners).toEqual([]);
      resolveSlowList([]);
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('waits past an excluded stale leader until replacement ready, same-leader re-ready, or local promotion', async () => {
    const channelName = 'wait_exclude_leader_v1';
    const fakeFollowerLeader = {
      tabId: 'tab-follower',
      getState: () => 'standby' as const,
      getLeaderTabId: () => 'leader-old',
      getOwnBuildVersion: () => 'build-1',
      getLeaderBuildVersion: () => 'build-1',
      onChange: () => () => undefined,
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;

    let staleEventReceived = false;
    let leaderReadyCount = 0;
    const hub = new TabSyncHub({
      leader: fakeFollowerLeader,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => {
        staleEventReceived = true;
      },
      onLeaderReady: () => {
        leaderReadyCount += 1;
      },
    });
    const peerChan = new BroadcastChannel(channelName);

    try {
      hub.start();
      let settledRole: string | null = null;
      const waitReplacement = hub
        .waitForLeader(5_000, { excludeLeaderTabId: 'leader-old' })
        .then((role) => {
          settledRole = role;
          return role;
        });

      peerChan.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-old',
        fromBuildVersion: 'build-1',
        event: { type: 'ping' },
      });
      await vi.waitFor(() => {
        expect(staleEventReceived).toBe(true);
      });
      expect(settledRole).toBeNull();

      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-new',
        fromBuildVersion: 'build-2',
        leaderTerm: 1,
      });
      await expect(waitReplacement).resolves.toBe('follower');

      let sameLeaderSettled: string | null = null;
      const waitReReady = hub
        .waitForLeader(5_000, { excludeLeaderTabId: 'leader-new', excludeLeaderTerm: 1 })
        .then((role) => {
          sameLeaderSettled = role;
          return role;
        });
      const readyBeforeSameTerm = leaderReadyCount;
      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-new',
        fromBuildVersion: 'build-2',
        leaderTerm: 1,
      });
      await vi.waitFor(() => {
        expect(leaderReadyCount).toBeGreaterThan(readyBeforeSameTerm);
      });
      expect(sameLeaderSettled).toBeNull();

      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-new',
        fromBuildVersion: 'build-2',
        leaderTerm: 2,
      });
      await expect(waitReReady).resolves.toBe('follower');
    } finally {
      peerChan.close();
      hub.dispose();
    }

    const promoLeaderA = new TabConnectionLeader({
      tabId: 'promo-old',
      storageKey: 'nara_test_wait_promo_lease',
      channelName: 'nara_test_wait_promo_leader_chan',
      useWebLocks: false,
    });
    const promoLeaderB = new TabConnectionLeader({
      tabId: 'promo-self',
      storageKey: 'nara_test_wait_promo_lease',
      channelName: 'nara_test_wait_promo_leader_chan',
      useWebLocks: false,
    });
    const promoHubB = new TabSyncHub({
      leader: promoLeaderB,
      channelName: 'nara_test_wait_promo_hub_chan',
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
    });

    try {
      promoLeaderA.start();
      promoLeaderB.start();
      promoHubB.start();
      expect(promoLeaderA.getState()).toBe('leader');
      expect(promoLeaderB.getState()).toBe('standby');

      const waitLocalPromotion = promoHubB.waitForLeader(5_000, {
        excludeLeaderTabId: 'promo-old',
      });
      promoLeaderB.claim();
      await expect(waitLocalPromotion).resolves.toBe('leader');
    } finally {
      promoHubB.dispose();
      promoLeaderB.dispose();
      promoLeaderA.dispose();
    }
  });

  it('retries follower listThreads against replacement leader across LEADER_CHANGED and LEADER_CHANGED_BEFORE_DISPATCH', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-a',
      userId: 'user-3tab',
      channelPrefix: 'three_tab_failover_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-b',
      userId: 'user-3tab',
      channelPrefix: 'three_tab_failover_v1',
    });
    const rtC = createStubbedRuntime({
      tabId: 'standby-c',
      userId: 'user-3tab',
      channelPrefix: 'three_tab_failover_v1',
    });

    try {
      const onlineRunner: RunnerDevice = {
        deviceId: 'dev-c',
        name: 'Mac Mini C',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      vi.spyOn(rtA.controller, 'listDevices').mockResolvedValue([onlineRunner]);
      vi.spyOn(rtC.controller, 'listDevices').mockResolvedValue([onlineRunner]);
      vi.spyOn(rtC.controller, 'ensureLink').mockResolvedValue({
        deviceId: 'dev-c',
        appVersion: '0.1.167',
        capabilities: [],
      } as never);
      vi.spyOn(rtC.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rtC.controller, 'invoke').mockImplementation(async (_devId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 'sess-c', title: 'Served By C', updatedAt: 3000, createdAt: 2000 }];
        }
        return [];
      });

      await rtA.bootstrap();
      await rtB.bootstrap();
      await rtC.bootstrap();

      let rejectEnsureLinkA: ((err: Error) => void) | null = null;
      vi.spyOn(rtA.controller, 'ensureLink').mockImplementation(
        () =>
          new Promise((_resolve, reject) => {
            rejectEnsureLinkA = reject;
          }) as never,
      );
      vi.spyOn(rtA.controller, 'stop').mockImplementation(async () => {
        rejectEnsureLinkA?.(
          Object.assign(new Error('Control link attempt superseded or closed'), {
            code: 'LINK_NOT_OPEN',
          }),
        );
      });

      const followerList = rtB.listThreads('active', 80, null, true);
      await vi.waitFor(() => {
        expect(rejectEnsureLinkA).not.toBeNull();
      });

      rtC.claimTabLeadership();

      const res = await followerList;
      expect(rtC.getTabLeadership()).toBe('leader');
      expect(rtB.getTabLeadership()).toBe('standby');
      expect(res.cancelled).toBeUndefined();
      expect(res.errors).toEqual([]);
      expect(res.threads.map((t) => t.sessionId)).toEqual(['sess-c']);

      const rtBHub = (rtB.state as unknown as { tabHub: TabSyncHub<NaraRuntimeEvent> }).tabHub;
      (rtBHub as unknown as { knownLeaderTabId: string | null }).knownLeaderTabId = 'leader-a';
      const mismatchRes = await rtB.listThreads('active', 80, null, true);
      expect(mismatchRes.cancelled).toBeUndefined();
      expect(mismatchRes.threads.map((t) => t.sessionId)).toEqual(['sess-c']);
    } finally {
      rtC.dispose();
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('distinguishes ordinary announceLeaderReady from re-promotion across RPC dispatch and LEADER_CHANGED', async () => {
    const channelName = 'repromoted_before_error_v1';
    let stateA: 'leader' | 'standby' = 'leader';
    const stateListenersA = new Set<(state: 'leader' | 'standby') => void>();
    const emitStateA = (next: 'leader' | 'standby') => {
      stateA = next;
      for (const fn of [...stateListenersA]) fn(next);
    };
    const fakeLeaderA = {
      tabId: 'leader-a',
      getState: () => stateA,
      getLeaderTabId: () => 'leader-a',
      getOwnBuildVersion: () => 'build-a',
      getLeaderBuildVersion: () => 'build-a',
      onChange: (fn: (state: 'leader' | 'standby') => void) => {
        stateListenersA.add(fn);
        return () => stateListenersA.delete(fn);
      },
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;
    const fakeFollowerB = {
      tabId: 'follower-b',
      getState: () => 'standby' as const,
      getLeaderTabId: () => 'leader-a',
      getOwnBuildVersion: () => 'build-b',
      getLeaderBuildVersion: () => 'build-a',
      onChange: () => () => undefined,
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;

    let rejectAttempt: ((err: Error) => void) | null = null;
    let callCount = 0;
    const hubA = new TabSyncHub({
      leader: fakeLeaderA,
      channelName,
      handleRpc: async () => {
        callCount += 1;
        if (callCount <= 2) {
          return new Promise((_resolve, reject) => {
            rejectAttempt = reject;
          });
        }
        return { ok: true };
      },
      onRemoteEvent: () => undefined,
    });
    let readyEventsOnB = 0;
    const hubB = new TabSyncHub({
      leader: fakeFollowerB,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      onLeaderReady: () => {
        readyEventsOnB += 1;
      },
    });

    try {
      hubA.start();
      hubB.start();

      const firstCall = hubB.callRpc('listThreads', []);
      await vi.waitFor(() => {
        expect(rejectAttempt).not.toBeNull();
      });

      const readyBeforeAnnounce = readyEventsOnB;
      hubA.announceLeaderReady();
      await vi.waitFor(() => {
        expect(readyEventsOnB).toBeGreaterThan(readyBeforeAnnounce);
      });

      const rejectFirst = rejectAttempt!;
      rejectAttempt = null;
      rejectFirst(
        Object.assign(new Error('Tab leader changed while request was in flight'), {
          code: 'LEADER_CHANGED',
          uncertainDelivery: false,
        }),
      );

      let firstErr: (Error & { attemptedLeaderTabId?: string; attemptedLeaderTerm?: number }) | null = null;
      try {
        await firstCall;
      } catch (err) {
        firstErr = err as Error & { attemptedLeaderTabId?: string; attemptedLeaderTerm?: number };
      }
      expect(firstErr?.attemptedLeaderTabId).toBe('leader-a');
      expect(firstErr?.attemptedLeaderTerm).toBe(1);

      let settledAfterRefresh: string | null = null;
      const waitPastRefresh = hubB
        .waitForLeader(5_000, {
          excludeLeaderTabId: firstErr?.attemptedLeaderTabId,
          excludeLeaderTerm: firstErr?.attemptedLeaderTerm,
        })
        .then((role) => {
          settledAfterRefresh = role;
          return role;
        });
      await Promise.resolve();
      expect(settledAfterRefresh).toBeNull();

      emitStateA('standby');
      emitStateA('leader');
      await expect(waitPastRefresh).resolves.toBe('follower');

      const secondCallResult = hubB
        .callRpc('listThreads', [])
        .then(
          () => null,
          (err) => err as Error & { attemptedLeaderTabId?: string; attemptedLeaderTerm?: number },
        );
      await vi.waitFor(() => {
        expect(rejectAttempt).not.toBeNull();
      });
      const rejectSecond = rejectAttempt!;
      rejectAttempt = null;

      const readyBeforeRepromote = readyEventsOnB;
      emitStateA('standby');
      emitStateA('leader');
      await vi.waitFor(() => {
        expect(readyEventsOnB).toBeGreaterThan(readyBeforeRepromote);
      });

      rejectSecond(
        Object.assign(new Error('Tab leader changed while request was in flight'), {
          code: 'LEADER_CHANGED',
          uncertainDelivery: false,
        }),
      );

      const secondErr = await secondCallResult;
      expect(secondErr?.attemptedLeaderTerm).toBe(2);
      const role = await hubB.waitForLeader(5_000, {
        excludeLeaderTabId: secondErr?.attemptedLeaderTabId,
        excludeLeaderTerm: secondErr?.attemptedLeaderTerm,
      });
      expect(role).toBe('follower');
      await expect(hubB.callRpc('listThreads', [])).resolves.toEqual({ ok: true });
    } finally {
      hubB.dispose();
      hubA.dispose();
    }
  });

  it('keeps scope-reset cancellation terminal on handleHubRpc even if the leader is also demoted', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-scope-demote',
      userId: 'user-a',
      channelPrefix: 'scope_demote_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-scope-demote',
      userId: 'user-a',
      channelPrefix: 'scope_demote_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();

      let resolveListA: ((runners: RunnerDevice[]) => void) | null = null;
      vi.spyOn(rtA.controller, 'listDevices').mockImplementationOnce(
        () =>
          new Promise<RunnerDevice[]>((resolve) => {
            resolveListA = resolve;
          }),
      );

      const ac = new AbortController();
      const rpcPromise = (
        rtA.state as unknown as {
          handleHubRpc: (
            method: string,
            args: unknown[],
            ctx: { fromTabId: string; signal: AbortSignal; onProgress: () => void },
          ) => Promise<unknown>;
        }
      ).handleHubRpc('listThreads', ['active', 80, null, true, null], {
        fromTabId: 'follower-scope-demote',
        signal: ac.signal,
        onProgress: () => undefined,
      });

      await vi.waitFor(() => {
        expect(resolveListA).not.toBeNull();
      });

      rtA.aggregator.clear();
      rtB.claimTabLeadership();
      ac.abort();

      const res = (await rpcPromise) as {
        cancelled?: boolean;
        cancelledByScopeReset?: boolean;
        threads: unknown[];
      };
      expect(res.cancelled).toBe(true);
      expect(res.cancelledByScopeReset).toBe(true);
      expect(res.threads).toEqual([]);
      resolveListA!([]);
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('preserves activeScope so invalidated background auth restore clears scoped local cache', async () => {
    const rt = createStubbedRuntime({
      tabId: 'leader-inv-restore',
      userId: 'user-inv',
      channelPrefix: 'inv_restore_v1',
    });

    try {
      await rt.bootstrap();
      const rtInternal = rt.state as unknown as {
        activeScope: string | null;
        localCache: NaraLocalCache;
        wasRestoredScopeInvalidated: (scope: string | null) => boolean;
        startBackgroundAuthRestore: (expectedScope: string | null, snapshot: unknown) => void;
        backgroundAuthRestorePromise: Promise<void> | null;
      };
      const expectedScope = rtInternal.activeScope;
      expect(expectedScope).toBeTruthy();

      const clearScopeSpy = vi.spyOn(rtInternal.localCache, 'clearScope').mockResolvedValue(undefined);
      let cleared = false;
      const loggedInState = rt.auth.getState();
      vi.spyOn(rt.auth, 'getState').mockImplementation(() =>
        cleared
          ? {
              authenticated: false,
              region: 'cn',
              deviceId: rt.auth.deviceId,
              deviceName: rt.auth.deviceName,
              user: null,
              error: null,
            }
          : loggedInState,
      );
      const origClear = rt.auth.clearLocalSession.bind(rt.auth);
      vi.spyOn(rt.auth, 'clearLocalSession').mockImplementation(() => {
        cleared = true;
        return origClear();
      });
      vi.spyOn(rt.auth, 'restoreSession').mockResolvedValue(loggedInState);
      vi.spyOn(rt.auth, 'hasPersistedSession').mockReturnValue(false);
      (rt.auth as unknown as { accessToken: string | null }).accessToken = 'tok-inv';
      vi.spyOn(rtInternal, 'wasRestoredScopeInvalidated').mockReturnValue(true);

      rtInternal.startBackgroundAuthRestore(expectedScope, null);
      await rtInternal.backgroundAuthRestorePromise;

      expect(clearScopeSpy).toHaveBeenCalledWith(expectedScope);
      expect(rtInternal.activeScope).toBeNull();
    } finally {
      rt.dispose();
    }
  });

  it('recognizes re-election via onLeaderChange when the failed leader term was never observed', async () => {
    const channelName = 'unknown_term_reelect_v1';
    let currentLeaderId: string | null = 'leader-a';
    const leaderChangeListeners = new Set<(id: string | null) => void>();
    const emitLeaderChange = (next: string | null) => {
      currentLeaderId = next;
      for (const fn of [...leaderChangeListeners]) fn(next);
    };
    const fakeFollowerLeader = {
      tabId: 'follower-b',
      getState: () => 'standby' as const,
      getLeaderTabId: () => currentLeaderId,
      getOwnBuildVersion: () => 'build-b',
      getLeaderBuildVersion: () => (currentLeaderId ? 'build-a' : null),
      onChange: () => () => undefined,
      onLeaderChange: (fn: (id: string | null) => void) => {
        leaderChangeListeners.add(fn);
        return () => leaderChangeListeners.delete(fn);
      },
    } as unknown as TabConnectionLeader;

    let readyCount = 0;
    const hub = new TabSyncHub({
      leader: fakeFollowerLeader,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      onLeaderReady: () => {
        readyCount += 1;
      },
    });
    const peerChan = new BroadcastChannel(channelName);
    let reqReceived = false;
    peerChan.onmessage = (ev: MessageEvent) => {
      if ((ev.data as { kind?: string } | null)?.kind === 'rpc-req') {
        reqReceived = true;
      }
    };

    try {
      hub.start();
      const pending = hub.callRpc('listThreads', []);
      await vi.waitFor(() => {
        expect(reqReceived).toBe(true);
      });
      emitLeaderChange(null);

      let caught: (Error & {
        attemptedLeaderTabId?: string;
        attemptedLeaderTerm?: number;
        attemptedElectionSeq?: number;
      }) | null = null;
      try {
        await pending;
      } catch (err) {
        caught = err as Error & {
          attemptedLeaderTabId?: string;
          attemptedLeaderTerm?: number;
          attemptedElectionSeq?: number;
        };
      }
      expect(caught?.attemptedLeaderTabId).toBe('leader-a');
      expect(caught?.attemptedLeaderTerm).toBeUndefined();
      expect(caught?.attemptedElectionSeq).toBe(0);

      let settledRole: string | null = null;
      const waitReelected = hub
        .waitForLeader(5_000, {
          excludeLeaderTabId: caught?.attemptedLeaderTabId,
          excludeElectionSeq: caught?.attemptedElectionSeq,
        })
        .then((role) => {
          settledRole = role;
          return role;
        });

      const readyBefore = readyCount;
      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-a',
        fromBuildVersion: 'build-a',
        leaderTerm: 1,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(readyCount).toBe(readyBefore);
      expect(settledRole).toBeNull();

      emitLeaderChange('leader-a');
      await expect(waitReelected).resolves.toBe('follower');
    } finally {
      peerChan.close();
      hub.dispose();
    }
  });

  it('clears previous account cached reads synchronously when activateScope switches accounts', async () => {
    const rt = createStubbedRuntime({
      tabId: 'leader-sync-scope-clear',
      userId: 'user-a',
      channelPrefix: 'sync_scope_clear_v1',
    });

    try {
      await rt.bootstrap();
      const devA: RunnerDevice = {
        deviceId: 'dev-a',
        name: 'Host A',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValueOnce([devA]);
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValueOnce({
        deviceId: 'dev-a',
        appVersion: '0.1.167',
        capabilities: [],
      } as never);
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValueOnce(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementationOnce(async () => [
        { id: 'sess-a', title: 'Secret A', updatedAt: 5000, createdAt: 4000 },
      ]);
      const initial = await rt.listThreads('active', 80, null, true);
      expect(initial.threads).toHaveLength(1);

      const rtInternal = rt.state as unknown as {
        activeScope: string | null;
        localCache: NaraLocalCache;
        activateScope: (scope: string | null) => Promise<boolean>;
      };
      let releaseFlush: (() => void) | null = null;
      vi.spyOn(rtInternal.localCache, 'flushPendingWrites').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFlush = resolve;
          }),
      );

      const switchPromise = rtInternal.activateScope('cn:user-b');
      expect(rtInternal.activeScope).toBe('cn:user-b');
      expect(rt.getCachedThreads('active')).toBeNull();
      expect(rt.aggregator.getCachedSnapshot('active')).toEqual([]);

      releaseFlush!();
      await switchPromise;
    } finally {
      rt.dispose();
    }
  });

  it('preserves a write dispatched between same-leader re-election and leader-ready', async () => {
    const channelName = 'write_between_reelect_and_ready_v1';
    let currentLeaderId: string | null = 'leader-a';
    const leaderChangeListeners = new Set<(id: string | null) => void>();
    const emitLeaderChange = (next: string | null) => {
      currentLeaderId = next;
      for (const fn of [...leaderChangeListeners]) fn(next);
    };
    const fakeFollowerLeader = {
      tabId: 'follower-b',
      getState: () => 'standby' as const,
      getLeaderTabId: () => currentLeaderId,
      getOwnBuildVersion: () => 'build-b',
      getLeaderBuildVersion: () => (currentLeaderId ? 'build-a' : null),
      onChange: () => () => undefined,
      onLeaderChange: (fn: (id: string | null) => void) => {
        leaderChangeListeners.add(fn);
        return () => leaderChangeListeners.delete(fn);
      },
    } as unknown as TabConnectionLeader;

    let readyCount = 0;
    const hubB = new TabSyncHub({
      leader: fakeFollowerLeader,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      onLeaderReady: () => {
        readyCount += 1;
      },
    });
    const peerChan = new BroadcastChannel(channelName);
    let replyToWrite: (() => void) | null = null;
    peerChan.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { kind?: string; reqId?: string; fromTabId?: string; method?: string } | null;
      if (msg?.kind === 'rpc-req' && msg.method === 'sendMessage') {
        replyToWrite = () => {
          peerChan.postMessage({
            kind: 'rpc-res',
            reqId: msg.reqId,
            fromTabId: 'leader-a',
            fromBuildVersion: 'build-a',
            fromLeaderTerm: 2,
            toTabId: msg.fromTabId,
            ok: true,
            result: { delivered: true },
          });
        };
      }
    };

    try {
      hubB.start();
      const readyBeforeInit = readyCount;
      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-a',
        fromBuildVersion: 'build-a',
        leaderTerm: 1,
      });
      await vi.waitFor(() => {
        expect(readyCount).toBeGreaterThan(readyBeforeInit);
      });

      emitLeaderChange(null);
      emitLeaderChange('leader-a');

      const readyBeforeDupTerm1 = readyCount;
      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-a',
        fromBuildVersion: 'build-a',
        leaderTerm: 1,
      });
      await vi.waitFor(() => {
        expect(readyCount).toBeGreaterThan(readyBeforeDupTerm1);
      });

      const writePromise = hubB.callRpc<{ delivered: boolean }>('sendMessage', ['t-1']);
      await vi.waitFor(() => {
        expect(replyToWrite).not.toBeNull();
      });

      const readyBeforeTerm2 = readyCount;
      peerChan.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-a',
        fromBuildVersion: 'build-a',
        leaderTerm: 2,
      });
      await vi.waitFor(() => {
        expect(readyCount).toBeGreaterThan(readyBeforeTerm2);
      });

      replyToWrite!();
      await expect(writePromise).resolves.toEqual({ delivered: true });
    } finally {
      peerChan.close();
      hubB.dispose();
    }
  });

  it('fences stale-term writes on a re-elected leader and lets the follower retry on the new term', async () => {
    const channelName = 'fenced_same_leader_term_v1';
    let stateA: 'leader' | 'standby' = 'leader';
    const stateListenersA = new Set<(state: 'leader' | 'standby') => void>();
    const emitStateA = (next: 'leader' | 'standby') => {
      stateA = next;
      for (const fn of [...stateListenersA]) fn(next);
    };
    const fakeLeaderA = {
      tabId: 'leader-a',
      getState: () => stateA,
      getLeaderTabId: () => (stateA === 'leader' ? 'leader-a' : null),
      getOwnBuildVersion: () => 'build-a',
      getLeaderBuildVersion: () => (stateA === 'leader' ? 'build-a' : null),
      onChange: (fn: (state: 'leader' | 'standby') => void) => {
        stateListenersA.add(fn);
        return () => stateListenersA.delete(fn);
      },
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;

    const fakeLeaderB = {
      tabId: 'follower-b',
      getState: () => 'standby' as const,
      getLeaderTabId: () => 'leader-a',
      getOwnBuildVersion: () => 'build-b',
      getLeaderBuildVersion: () => 'build-a',
      onChange: () => () => undefined,
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;

    const handleRpcA = vi.fn(async () => ({ delivered: true }));
    const hubA = new TabSyncHub({
      leader: fakeLeaderA,
      channelName,
      handleRpc: handleRpcA,
      onRemoteEvent: () => undefined,
    });
    let readyCountB = 0;
    const hubB = new TabSyncHub({
      leader: fakeLeaderB,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      onLeaderReady: () => {
        readyCountB += 1;
      },
    });

    try {
      hubB.start();
      hubA.start();
      await vi.waitFor(() => {
        expect(readyCountB).toBeGreaterThanOrEqual(1);
      });

      const originalPost = (hubA as unknown as { post: (msg: unknown) => void }).post.bind(hubA);
      vi.spyOn(hubA as unknown as { post: (msg: unknown) => void }, 'post').mockImplementation((msg: unknown) => {
        if ((msg as { kind?: string } | null)?.kind === 'leader-ready') return;
        originalPost(msg);
      });

      emitStateA('standby');
      emitStateA('leader');

      const staleErr = await hubB.callRpc('sendMessage', ['t-1']).then(
        () => null,
        (err) => err as { code?: string; uncertainDelivery?: boolean; attemptedLeaderTerm?: number },
      );
      expect(staleErr?.code).toBe('LEADER_CHANGED_BEFORE_DISPATCH');
      expect(staleErr?.uncertainDelivery).toBe(false);
      expect(staleErr?.attemptedLeaderTerm).toBe(1);
      expect(handleRpcA).not.toHaveBeenCalled();

      await expect(
        hubB.waitForLeader(1_000, { excludeLeaderTabId: 'leader-a', excludeLeaderTerm: 1 }),
      ).resolves.toBe('follower');
      await expect(hubB.callRpc('sendMessage', ['t-1'])).resolves.toEqual({ delivered: true });
      expect(handleRpcA).toHaveBeenCalledTimes(1);

      handleRpcA.mockClear();
      let flushTerm3Res: (() => void) | null = null;
      vi.spyOn(hubA as unknown as { post: (msg: unknown) => void }, 'post').mockImplementation((msg: unknown) => {
        const rec = msg as { kind?: string } | null;
        if (rec?.kind === 'leader-ready') return;
        if (rec?.kind === 'rpc-res') {
          flushTerm3Res = () => originalPost(msg);
          return;
        }
        originalPost(msg);
      });

      emitStateA('standby');
      emitStateA('leader');

      const racedWrite = hubB.callRpc('sendMessage', ['t-2']).then(
        () => null,
        (err) => err as { code?: string; uncertainDelivery?: boolean; attemptedLeaderTerm?: number },
      );
      await vi.waitFor(() => {
        expect(flushTerm3Res).not.toBeNull();
      });
      const readyBeforeTerm3 = readyCountB;
      originalPost({
        kind: 'leader-ready',
        leaderTabId: 'leader-a',
        fromBuildVersion: 'build-a',
        leaderTerm: 3,
      });
      await vi.waitFor(() => {
        expect(readyCountB).toBeGreaterThan(readyBeforeTerm3);
      });
      flushTerm3Res!();
      const racedErr = await racedWrite;
      expect(racedErr?.code).toBe('LEADER_CHANGED_BEFORE_DISPATCH');
      expect(racedErr?.uncertainDelivery).toBe(false);
      expect(racedErr?.attemptedLeaderTerm).toBe(2);
      expect(handleRpcA).not.toHaveBeenCalled();
    } finally {
      hubB.dispose();
      hubA.dispose();
    }
  });

  it('publishes the follower account switch before awaiting cache flush and blocks cross-account thread subscriptions', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-scope-switch',
      userId: 'user-a',
      channelPrefix: 'follower_sync_scope_boundary_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-scope-switch',
      userId: 'user-a',
      channelPrefix: 'follower_sync_scope_boundary_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();

      const rtAInternal = rtA.state as unknown as {
        activeScope: string | null;
        scopeGeneration: number;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        confirmedThreadSubscriptions: Set<string>;
        subscribeThreadRemoteDeduped: (threadId: string) => Promise<void>;
      };
      const rtBInternal = rtB.state as unknown as {
        activeScope: string | null;
        localCache: NaraLocalCache;
        syncFromLeader: (reason: string) => Promise<unknown>;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
      };

      let resolveGen1Sub: (() => void) | null = null;
      const subscribeSpyA = vi.spyOn(rtA.controller, 'subscribe').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveGen1Sub = resolve;
          }),
      );
      subscribeSpyA.mockResolvedValue(undefined);

      rtAInternal.tabHub.setLocalThreadSubscription('dev-a::sess-fence');
      const gen1Sub = rtAInternal.subscribeThreadRemoteDeduped('dev-a::sess-fence');
      await vi.waitFor(() => {
        expect(resolveGen1Sub).not.toBeNull();
      });

      rtAInternal.activeScope = 'cn:user-b';
      rtAInternal.scopeGeneration += 1;
      rtAInternal.tabHub.clearAccountScopedSubscriptions();

      const legacySubErr = await rtBInternal.tabHub
        .callRpc<{ liveSnapshot: unknown }>('subscribeThreadForPeer', ['dev-a::sess-a'])
        .then(
          () => null,
          (err) => err as { code?: string; uncertainDelivery?: boolean },
        );
      expect(legacySubErr?.code).toBe('ACCOUNT_SCOPE_CHANGED');
      expect(legacySubErr?.uncertainDelivery).toBe(false);

      const mismatchSubErr = await rtBInternal.tabHub
        .callRpc<{ liveSnapshot: unknown }>('subscribeThreadForPeer', ['dev-a::sess-a', 'cn:user-a'])
        .then(
          () => null,
          (err) => err as { code?: string; uncertainDelivery?: boolean },
        );
      expect(mismatchSubErr?.code).toBe('ACCOUNT_SCOPE_CHANGED');
      expect(mismatchSubErr?.uncertainDelivery).toBe(false);
      expect(subscribeSpyA).toHaveBeenCalledTimes(1);

      const legacyListErr = await rtBInternal.tabHub
        .callRpc<ThreadsResponse>('listThreads', ['active', 80, null, true, null])
        .then(
          () => null,
          (err) => err as { code?: string; uncertainDelivery?: boolean },
        );
      expect(legacyListErr?.code).toBe('ACCOUNT_SCOPE_CHANGED');
      expect(legacyListErr?.uncertainDelivery).toBe(false);

      rtAInternal.tabHub.setLocalThreadSubscription('dev-a::sess-fence');
      await rtAInternal.subscribeThreadRemoteDeduped('dev-a::sess-fence');
      expect(subscribeSpyA).toHaveBeenCalledTimes(2);
      rtAInternal.confirmedThreadSubscriptions.clear();
      resolveGen1Sub!();
      await gen1Sub;
      expect(rtAInternal.confirmedThreadSubscriptions.has('dev-a::sess-fence')).toBe(false);

      let releaseFlush: (() => void) | null = null;
      vi.spyOn(rtBInternal.localCache, 'flushPendingWrites').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFlush = resolve;
          }),
      );

      const staleRunner: RunnerDevice = {
        deviceId: 'dev-old',
        name: 'Old Runner',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      const freshRunner: RunnerDevice = {
        deviceId: 'dev-fresh',
        name: 'Fresh Runner',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 2000,
      };
      (rtA.state as unknown as { cachedRunners: RunnerDevice[] }).cachedRunners = [staleRunner];

      const baseStateA = rtA.getStateSnapshot();
      const rtBInternalState = rtB.state as unknown as {
        mirroredAppState: AppStateResponse | null;
        cachedRunners: RunnerDevice[];
      };
      rtBInternalState.mirroredAppState = {
        ...baseStateA,
        controller: {
          ...baseStateA.controller,
          issue: { kind: 'relay-disconnected', detail: 'account-a-issue' },
        },
        endpoints: {
          ...baseStateA.endpoints,
          region: 'cn',
          authApiBaseUrl: 'https://cn.example.com',
        },
      };
      vi.spyOn(rtA, 'getStateSnapshot').mockReturnValue({
        ...baseStateA,
        auth: {
          ...baseStateA.auth,
          authenticated: true,
          region: 'global',
          user: { id: 'user-b', displayName: 'User B', email: 'b@example.com' },
        },
        controller: {
          ...baseStateA.controller,
          status: 'online',
          issue: null,
        },
        endpoints: {
          ...baseStateA.endpoints,
          region: 'global',
          authApiBaseUrl: 'https://global.example.com',
        },
      });

      const observedAuthUsers: string[] = [];
      const observedStatuses: string[] = [];
      let pendingCreationSnapshotEmits = 0;
      const unsub = rtB.onEvent((ev) => {
        if (ev.type === 'auth') {
          observedAuthUsers.push((ev.data as { user?: { id?: string } })?.user?.id ?? '');
        }
        if (ev.type === 'status') {
          observedStatuses.push((ev.data as { status?: string })?.status ?? '');
        }
        if (ev.type === 'pending-creations' && ev.data.snapshot) {
          pendingCreationSnapshotEmits += 1;
        }
      });

      try {
        const syncPromise = rtBInternal.syncFromLeader('leader-ready');
        await vi.waitFor(() => {
          expect(releaseFlush).not.toBeNull();
        });
        expect(rtBInternal.activeScope).toBe('global:user-b');
        expect(observedAuthUsers).toEqual(['user-b']);
        expect(observedStatuses).toEqual(['online']);
        expect(pendingCreationSnapshotEmits).toBe(1);
        const snapBeforeFlush = rtB.getStateSnapshot();
        expect(snapBeforeFlush.auth.user?.id).toBe('user-b');
        expect(snapBeforeFlush.controller.status).toBe('online');
        expect(snapBeforeFlush.controller.issue).toBeNull();
        expect(snapBeforeFlush.endpoints.region).toBe('global');
        expect(snapBeforeFlush.endpoints.authApiBaseUrl).toBe('https://global.example.com');
        expect(rtBInternalState.cachedRunners.map((r) => r.deviceId)).toEqual(['dev-old']);

        rtB.publishPendingCreationsPatch({
          'temp-b-1': {
            tempId: 'temp-b-1',
            executorId: 'dev-fresh',
            title: 'New B Thread',
            prompt: 'Hello B',
            createdAt: 3000,
          },
        });
        (rtA.state as unknown as { activeScope: string | null }).activeScope = 'global:user-b';
        rtAInternal.tabHub.broadcastEvent({
          type: 'status',
          data: {
            ...baseStateA.controller,
            status: 'reconnecting',
            issue: null,
          },
        });
        rtAInternal.tabHub.broadcastEvent({
          type: 'devices',
          data: { runners: [freshRunner], directoryConfirmed: true },
        });
        await vi.waitFor(() => {
          expect(observedStatuses).toEqual(['online', 'reconnecting']);
          expect(rtBInternalState.cachedRunners.map((r) => r.deviceId)).toEqual(['dev-fresh']);
        });

        releaseFlush!();
        await syncPromise;
        expect(observedAuthUsers).toEqual(['user-b']);
        expect(observedStatuses).toEqual(['online', 'reconnecting']);
        expect(pendingCreationSnapshotEmits).toBe(1);
        expect(rtB.getStateSnapshot().controller.status).toBe('reconnecting');
        expect(rtBInternalState.cachedRunners.map((r) => r.deviceId)).toEqual(['dev-fresh']);
        expect(Object.keys(rtB.peekPendingCreations())).toEqual(['temp-b-1']);
      } finally {
        unsub();
      }
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('clears retained config devices on account reset and ignores pre-reset release handles', async () => {
    const channelName = 'clear_account_configs_v1';
    const leaderA = new TabConnectionLeader({
      tabId: 'leader-cfg',
      storageKey: 'nara_test_clear_cfg_lease',
      channelName: 'nara_test_clear_cfg_leader_chan',
      useWebLocks: false,
    });
    const followerB = new TabConnectionLeader({
      tabId: 'follower-cfg',
      storageKey: 'nara_test_clear_cfg_lease',
      channelName: 'nara_test_clear_cfg_leader_chan',
      useWebLocks: false,
    });

    let scopeA: string | null = 'cn:user-a';
    let scopeB: string | null = 'cn:user-a';
    const hubA = new TabSyncHub({
      leader: leaderA,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      getAccountScope: () => scopeA,
    });
    const hubB = new TabSyncHub({
      leader: followerB,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      getAccountScope: () => scopeB,
    });

    try {
      leaderA.start();
      hubA.start();
      followerB.start();
      hubB.start();

      const localA = hubA.retainLocalConfigDevice('dev-shared');
      const peerA = hubB.retainLocalConfigDevice('dev-peer-a');
      await vi.waitFor(() => {
        expect(hubA.isConfigDeviceRetained('dev-peer-a')).toBe(true);
      });
      expect(hubA.isConfigDeviceRetained('dev-shared')).toBe(true);

      scopeA = 'cn:user-b';
      hubA.clearAccountScopedSubscriptions();
      expect([...hubA.getAllRetainedConfigDevices()]).toEqual([]);

      const localB = hubA.retainLocalConfigDevice('dev-shared');
      expect(localB.added).toBe(true);
      expect(localA.release()).toEqual({ removed: false });
      expect(hubA.isConfigDeviceRetained('dev-shared')).toBe(true);

      scopeB = 'cn:user-b';
      hubB.clearAccountScopedSubscriptions();
      expect(peerA.release()).toEqual({ removed: false });

      expect(localB.release()).toEqual({ removed: true });
      expect(hubA.isConfigDeviceRetained('dev-shared')).toBe(false);

      hubA.setLocalThreadSubscription('dev-demoted::sess-1');
      hubA.retainLocalConfigDevice('dev-demoted');
      followerB.claim();
      await vi.waitFor(() => {
        expect(leaderA.getState()).toBe('standby');
      });
      hubA.clearAccountScopedSubscriptions();
      expect([...hubA.getAllSubscribedThreads()]).toEqual([]);
      expect([...hubA.getAllRetainedConfigDevices()]).toEqual([]);
    } finally {
      hubB.dispose();
      hubA.dispose();
      followerB.dispose();
      leaderA.dispose();
    }
  });

  it('learns leader term from successful RPC replies and preserves ready term across Web Locks announce order', async () => {
    const channelName = 'learn_term_ok_and_weblocks_v1';
    let stateA: 'leader' | 'standby' = 'leader';
    const stateListenersA = new Set<(state: 'leader' | 'standby') => void>();
    const emitStateA = (next: 'leader' | 'standby') => {
      stateA = next;
      for (const fn of [...stateListenersA]) fn(next);
    };
    const fakeLeaderA = {
      tabId: 'leader-a',
      getState: () => stateA,
      getLeaderTabId: () => (stateA === 'leader' ? 'leader-a' : null),
      getOwnBuildVersion: () => 'build-a',
      getLeaderBuildVersion: () => (stateA === 'leader' ? 'build-a' : null),
      onChange: (fn: (state: 'leader' | 'standby') => void) => {
        stateListenersA.add(fn);
        return () => stateListenersA.delete(fn);
      },
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;

    const handleRpcA = vi.fn(async (method: string) => ({ method, ok: true }));
    const hubA = new TabSyncHub({
      leader: fakeLeaderA,
      channelName,
      handleRpc: handleRpcA,
      onRemoteEvent: () => undefined,
    });
    hubA.start();

    const fakeLateFollowerLeader = {
      tabId: 'late-follower',
      getState: () => 'standby' as const,
      getLeaderTabId: () => 'leader-a',
      getOwnBuildVersion: () => 'build-b',
      getLeaderBuildVersion: () => 'build-a',
      onChange: () => () => undefined,
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;
    const lateHub = new TabSyncHub({
      leader: fakeLateFollowerLeader,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
    });

    let webLocksLeaderId: string | null = null;
    const webLocksListeners = new Set<(id: string | null) => void>();
    const emitWebLocksLeader = (id: string | null) => {
      webLocksLeaderId = id;
      for (const fn of [...webLocksListeners]) fn(id);
    };
    const fakeWebLocksFollower = {
      tabId: 'weblocks-follower',
      getState: () => 'standby' as const,
      getLeaderTabId: () => webLocksLeaderId,
      getOwnBuildVersion: () => 'build-c',
      getLeaderBuildVersion: () => (webLocksLeaderId ? 'build-a' : null),
      onChange: () => () => undefined,
      onLeaderChange: (fn: (id: string | null) => void) => {
        webLocksListeners.add(fn);
        return () => webLocksListeners.delete(fn);
      },
    } as unknown as TabConnectionLeader;
    let webLocksReadyCount = 0;
    const webLocksHub = new TabSyncHub({
      leader: fakeWebLocksFollower,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      onLeaderReady: () => {
        webLocksReadyCount += 1;
      },
    });

    try {
      lateHub.start();
      webLocksHub.start();

      await expect(lateHub.callRpc('getFullSyncState', [])).resolves.toEqual({
        method: 'getFullSyncState',
        ok: true,
      });

      const readyBefore = webLocksReadyCount;
      hubA.announceLeaderReady();
      await vi.waitFor(() => {
        expect(webLocksReadyCount).toBeGreaterThan(readyBefore);
      });
      emitWebLocksLeader('leader-a');

      const originalPost = (hubA as unknown as { post: (msg: unknown) => void }).post.bind(hubA);
      vi.spyOn(hubA as unknown as { post: (msg: unknown) => void }, 'post').mockImplementation((msg: unknown) => {
        if ((msg as { kind?: string } | null)?.kind === 'leader-ready') return;
        originalPost(msg);
      });
      handleRpcA.mockClear();

      emitStateA('standby');
      emitStateA('leader');

      const lateErr = await lateHub.callRpc('sendMessage', ['t-1']).then(
        () => null,
        (err) => err as { code?: string; uncertainDelivery?: boolean },
      );
      expect(lateErr?.code).toBe('LEADER_CHANGED_BEFORE_DISPATCH');
      expect(lateErr?.uncertainDelivery).toBe(false);

      const webLocksErr = await webLocksHub.callRpc('sendMessage', ['t-2']).then(
        () => null,
        (err) => err as { code?: string; uncertainDelivery?: boolean },
      );
      expect(webLocksErr?.code).toBe('LEADER_CHANGED_BEFORE_DISPATCH');
      expect(webLocksErr?.uncertainDelivery).toBe(false);
      expect(handleRpcA).not.toHaveBeenCalled();
    } finally {
      webLocksHub.dispose();
      lateHub.dispose();
      hubA.dispose();
    }
  });

  it('rejects unscoped legacy peer-state after an account boundary and clears hub subscriptions on cache invalidation', async () => {
    const channelName = 'legacy_peer_state_boundary_v1';
    const leader = new TabConnectionLeader({
      tabId: 'leader-legacy-guard',
      storageKey: 'nara_test_legacy_guard_lease',
      channelName: 'nara_test_legacy_guard_leader_chan',
      useWebLocks: false,
    });
    let scope: string | null = 'cn:user-a';
    const hub = new TabSyncHub({
      leader,
      channelName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
      getAccountScope: () => scope,
    });
    const peerChan = new BroadcastChannel(channelName);

    try {
      leader.start();
      hub.start();

      peerChan.postMessage({
        kind: 'peer-state',
        fromTabId: 'legacy-follower',
        subscribedThreads: ['dev-a::sess-1'],
        retainedConfigDevices: ['dev-a'],
        visible: true,
      });
      await vi.waitFor(() => {
        expect(hub.isThreadSubscribed('dev-a::sess-1')).toBe(true);
        expect(hub.isConfigDeviceRetained('dev-a')).toBe(true);
      });

      scope = 'cn:user-b';
      hub.clearAccountScopedSubscriptions();
      expect(hub.isThreadSubscribed('dev-a::sess-1')).toBe(false);
      expect(hub.isConfigDeviceRetained('dev-a')).toBe(false);

      peerChan.postMessage({
        kind: 'peer-state',
        fromTabId: 'legacy-follower',
        subscribedThreads: ['dev-a::sess-1'],
        retainedConfigDevices: ['dev-a'],
        visible: true,
      });
      peerChan.postMessage({
        kind: 'peer-state',
        fromTabId: 'modern-follower',
        subscribedThreads: ['dev-b::sess-2'],
        retainedConfigDevices: ['dev-b'],
        visible: true,
        accountScope: 'cn:user-b',
      });
      await vi.waitFor(() => {
        expect(hub.isThreadSubscribed('dev-b::sess-2')).toBe(true);
        expect(hub.isConfigDeviceRetained('dev-b')).toBe(true);
      });
      expect(hub.isThreadSubscribed('dev-a::sess-1')).toBe(false);
      expect(hub.isConfigDeviceRetained('dev-a')).toBe(false);

      peerChan.postMessage({
        kind: 'peer-state',
        fromTabId: 'modern-follower',
        subscribedThreads: [],
        retainedConfigDevices: [],
        visible: true,
        accountScope: 'cn:user-c',
      });
      await vi.waitFor(() => {
        expect(hub.isThreadSubscribed('dev-b::sess-2')).toBe(false);
        expect(hub.isConfigDeviceRetained('dev-b')).toBe(false);
      });
    } finally {
      peerChan.close();
      hub.dispose();
      leader.dispose();
    }

    const rtStandby = createStubbedRuntime({
      tabId: 'standby-invalidation-clear',
      userId: 'user-a',
      channelPrefix: 'standby_invalidation_clear_v1',
    });
    const rtLeader = createStubbedRuntime({
      tabId: 'leader-invalidation-clear',
      userId: 'user-a',
      channelPrefix: 'standby_invalidation_clear_v1',
    });
    try {
      await rtLeader.bootstrap();
      await rtStandby.bootstrap();
      const standbyInternal = rtStandby.state as unknown as {
        activeScope: string | null;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        localCache: NaraLocalCache;
      };
      const leaderInternal = rtLeader.state as unknown as {
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        localCache: NaraLocalCache;
      };
      standbyInternal.tabHub.setLocalThreadSubscription('dev-a::sess-a');
      standbyInternal.tabHub.retainLocalConfigDevice('dev-a');
      await vi.waitFor(() => {
        expect(leaderInternal.tabHub.isThreadSubscribed('dev-a::sess-a')).toBe(true);
        expect(leaderInternal.tabHub.isConfigDeviceRetained('dev-a')).toBe(true);
      });
      vi.spyOn(rtStandby.auth, 'clearLocalSession').mockReturnValue(false);

      await leaderInternal.localCache.clearScope('cn:user-a');
      await vi.waitFor(() => {
        expect([...standbyInternal.tabHub.getAllSubscribedThreads()]).toEqual([]);
        expect([...standbyInternal.tabHub.getAllRetainedConfigDevices()]).toEqual([]);
        expect(standbyInternal.activeScope).toBeNull();
      });
      expect([...leaderInternal.tabHub.getAllSubscribedThreads()]).toEqual([]);
      expect([...leaderInternal.tabHub.getAllRetainedConfigDevices()]).toEqual([]);
    } finally {
      rtStandby.dispose();
      rtLeader.dispose();
    }
  });

  it('merges intervening runner patches, pending creations, and ignores departed-leader status during full sync', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-merge-sync',
      userId: 'user-merge',
      channelPrefix: 'follower_merge_sync_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-merge-sync',
      userId: 'user-merge',
      channelPrefix: 'follower_merge_sync_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();

      const devA: RunnerDevice = {
        deviceId: 'dev-a',
        name: 'Host A',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      const devB: RunnerDevice = {
        deviceId: 'dev-b',
        name: 'Host B',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };

      const rtAInternal = rtA.state as unknown as {
        cachedRunners: RunnerDevice[];
        mirroredPendingCreations: Record<string, { tempId: string; executorId: string; title: string; prompt: string; createdAt: number }>;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
      };
      rtAInternal.cachedRunners = [devA, devB];
      rtAInternal.mirroredPendingCreations = {
        'temp-leader-a': {
          tempId: 'temp-leader-a',
          executorId: 'dev-a',
          title: 'Leader Creation',
          prompt: 'A',
          createdAt: 1000,
        },
      };

      const baseStateA = rtA.getStateSnapshot();
      vi.spyOn(rtA, 'getStateSnapshot').mockReturnValue({
        ...baseStateA,
        controller: {
          ...baseStateA.controller,
          status: 'online',
          issue: null,
        },
      });

      const rtBInternal = rtB.state as unknown as {
        cachedRunners: RunnerDevice[];
        pendingCreationOps: Map<string, unknown>;
        pendingRunnerPatches: Map<string, unknown>;
        syncFromLeader: (reason: string) => Promise<AppStateResponse | null>;
        handleRemoteHubEvent: (
          ev: NaraRuntimeEvent,
          meta?:
            | string
            | {
                fromLeaderTabId: string;
                hasAccountScope?: boolean;
                accountScope?: string | null;
                isReplay?: boolean;
              },
        ) => void;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
      };
      rtBInternal.cachedRunners = [];

      const observedStatuses: string[] = [];
      const unsub = rtB.onEvent((ev) => {
        if (ev.type === 'status') {
          observedStatuses.push((ev.data as { status?: string })?.status ?? '');
        }
      });

      let releaseFullSyncRpc: ((val: unknown) => void) | null = null;
      const origCallRpc = rtBInternal.tabHub.callRpc.bind(rtBInternal.tabHub);
      vi.spyOn(rtBInternal.tabHub, 'callRpc').mockImplementation(((method: string, args?: unknown[], opts?: unknown) => {
        if (method === 'getFullSyncState') {
          return origCallRpc(method, args, opts as never).then(
            (res) =>
              new Promise((resolve) => {
                releaseFullSyncRpc = () => resolve(res);
              }),
          );
        }
        return origCallRpc(method, args, opts as never);
      }) as typeof rtBInternal.tabHub.callRpc);

      try {
        const syncPromise = rtBInternal.syncFromLeader('merge-test');
        await vi.waitFor(() => {
          expect(releaseFullSyncRpc).not.toBeNull();
        });

        rtBInternal.handleRemoteHubEvent(
          {
            type: 'runner-removed',
            data: { deviceId: 'dev-a' },
          },
          'leader-merge-sync',
        );
        rtBInternal.handleRemoteHubEvent(
          {
            type: 'presence',
            data: { deviceId: 'dev-a', online: false },
          },
          'leader-merge-sync',
        );
        rtBInternal.handleRemoteHubEvent(
          {
            type: 'devices',
            data: {
              runners: [{ ...devA, name: 'Host A Partial', online: false }],
              directoryConfirmed: true,
              directoryComplete: false,
            },
          },
          'leader-merge-sync',
        );
        rtB.publishPendingCreationsPatch({
          'temp-follower-b': {
            tempId: 'temp-follower-b',
            executorId: 'dev-b',
            title: 'Follower Creation',
            prompt: 'B',
            createdAt: 2000,
          },
        });
        rtBInternal.handleRemoteHubEvent(
          {
            type: 'status',
            data: {
              ...baseStateA.controller,
              status: 'offline',
              issue: { kind: 'relay-disconnected', detail: 'departed' },
            },
          },
          'departed-leader',
        );

        releaseFullSyncRpc!(undefined);
        await syncPromise;

        const runnersById = new Map(rtBInternal.cachedRunners.map((r) => [r.deviceId, r]));
        expect(runnersById.get('dev-a')?.online).toBe(false);
        expect(runnersById.get('dev-a')?.name).toBe('Host A Partial');
        expect(runnersById.get('dev-b')?.online).toBe(true);
        expect(Object.keys(rtB.peekPendingCreations()).sort()).toEqual([
          'temp-follower-b',
          'temp-leader-a',
        ]);
        expect(rtB.getStateSnapshot().controller.status).toBe('online');
        expect(rtB.getStateSnapshot().controller.issue).toBeNull();
        expect(observedStatuses).toEqual(['online']);
        expect(rtBInternal.pendingCreationOps.size).toBe(0);
        expect(rtBInternal.pendingRunnerPatches.size).toBe(0);
      } finally {
        unsub();
      }
    } finally {
      rtB.dispose();
      rtA.dispose();
    }
  });

  it('requires accountScope acknowledgement on proxied reads and fences subscriptions by leadership term', async () => {
    const rtA = createStubbedRuntime({
      tabId: 'leader-ack-term',
      userId: 'user-a',
      channelPrefix: 'ack_term_fence_v1',
    });
    const rtB = createStubbedRuntime({
      tabId: 'follower-ack-term',
      userId: 'user-a',
      channelPrefix: 'ack_term_fence_v1',
    });

    try {
      await rtA.bootstrap();
      await rtB.bootstrap();

      const rtBInternal = rtB.state as unknown as {
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        cachedRunners: RunnerDevice[];
        handleRemoteHubEvent: (
          ev: NaraRuntimeEvent,
          meta?:
            | string
            | {
                fromLeaderTabId: string;
                hasAccountScope?: boolean;
                accountScope?: string | null;
                isReplay?: boolean;
              },
        ) => void;
        localCache: NaraLocalCache;
        hydrateFromLocalCache: (
          scope: string,
          gen: number,
          startRunnersReplaceSeq?: number,
        ) => Promise<void>;
        cachedRunnersReplaceSeq: number;
        scopeGeneration: number;
      };

      const upgradeHandoffSpy = vi
        .spyOn(rtB.tabLeader, 'requestUpgradeHandoff')
        .mockReturnValue(true);
      const origCallRpcB = rtBInternal.tabHub.callRpc.bind(rtBInternal.tabHub);
      const callRpcSpy = vi
        .spyOn(rtBInternal.tabHub, 'callRpc')
        .mockImplementationOnce(async () => ({
          threads: [{ id: 'dev-b::sess-untagged', sessionId: 'sess-untagged', title: 'Untagged' }],
          buddies: [],
          counts: { total: 1, running: 0, needsYou: 0 },
          runners: [],
          errors: [],
          unhealthyRunners: [],
        }));
      const bracketedUntaggedList = await rtB.listThreads('active', 80, null, true);
      expect(bracketedUntaggedList.cancelled).toBeUndefined();
      expect(bracketedUntaggedList.threads.map((t) => t.id)).toEqual(['dev-b::sess-untagged']);
      expect(upgradeHandoffSpy).toHaveBeenCalledTimes(1);

      rtBInternal.tabHub.clearAccountScopedSubscriptions({ markBoundary: true });
      callRpcSpy.mockImplementationOnce(async () => ({
        threads: [{ id: 'dev-b::sess-untagged', sessionId: 'sess-untagged', title: 'Untagged' }],
        buddies: [],
        counts: { total: 1, running: 0, needsYou: 0 },
        runners: [],
        errors: [],
        unhealthyRunners: [],
      }));
      const untaggedList = await rtB.listThreads('active', 80, null, true);
      expect(untaggedList.cancelled).toBe(true);
      expect(untaggedList.cancelledByScopeReset).toBeUndefined();
      expect(untaggedList.threads).toEqual([]);
      expect(upgradeHandoffSpy).toHaveBeenCalledTimes(2);

      callRpcSpy.mockImplementationOnce(async () => ({
        liveSnapshot: { threadId: 'dev-b::sess-untagged' },
      }));
      const untaggedSubErr = await rtB.subscribeThread('dev-b::sess-untagged').then(
        () => null,
        (err) => err as { code?: string },
      );
      expect(untaggedSubErr?.code).toBe('ACCOUNT_SCOPE_CHANGED');
      expect(upgradeHandoffSpy).toHaveBeenCalledTimes(3);
      upgradeHandoffSpy.mockRestore();

      const baseSnapA = rtA.getStateSnapshot();
      const snapSpyA = vi.spyOn(rtA, 'getStateSnapshot').mockReturnValue({
        ...baseSnapA,
        auth: {
          ...baseSnapA.auth,
          authenticated: true,
          region: 'cn',
          user: { id: 'user-b', displayName: 'User B', email: 'b@example.com' },
        },
      });
      callRpcSpy.mockImplementation(((method: string, args?: unknown[], opts?: unknown) => {
        if (method === 'listThreads') {
          return Promise.resolve({
            threads: [],
            buddies: [],
            counts: { total: 0, running: 0, needsYou: 0 },
            runners: [],
            errors: [],
            unhealthyRunners: [],
            cancelled: true,
            cancelledByScopeReset: true,
          });
        }
        return origCallRpcB(method, args, opts as never);
      }) as typeof rtBInternal.tabHub.callRpc);

      const mismatchList = await rtB.listThreads('active', 80, null, true);
      expect(mismatchList.cancelled).toBe(true);
      expect(mismatchList.cancelledByScopeReset).toBe(true);
      await vi.waitFor(() => {
        expect(rtB.getStateSnapshot().auth.user?.id).toBe('user-b');
      });
      callRpcSpy.mockRestore();
      snapSpyA.mockRestore();

      const diskRunner: RunnerDevice = {
        deviceId: 'dev-removed-disk',
        name: 'Disk Runner',
        online: false,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      let releaseDiskSnap: (() => void) | null = null;
      vi.spyOn(rtBInternal.localCache, 'getThreadsSnapshot').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseDiskSnap = () =>
              resolve({
                savedAt: 1000,
                data: {
                  threads: [],
                  buddies: [],
                  counts: { total: 0, running: 0, needsYou: 0 },
                  runners: [diskRunner],
                  errors: [],
                  unhealthyRunners: [],
                },
              });
          }),
      );
      rtBInternal.cachedRunners = [];
      const hydratePromise = hydrateFromLocalCache(rtB.state, 
        'cn:user-b',
        rtBInternal.scopeGeneration,
        rtBInternal.cachedRunnersReplaceSeq,
      );
      await vi.waitFor(() => {
        expect(releaseDiskSnap).not.toBeNull();
      });
      rtBInternal.handleRemoteHubEvent(
        { type: 'devices', data: { runners: [], directoryConfirmed: true } },
        {
          fromLeaderTabId: 'leader-ack-term',
          hasAccountScope: true,
          accountScope: 'cn:user-b',
        },
      );
      releaseDiskSnap!();
      await hydratePromise;
      expect(rtBInternal.cachedRunners).toEqual([]);

      let releaseRemovedDiskSnap: (() => void) | null = null;
      vi.spyOn(rtBInternal.localCache, 'getThreadsSnapshot').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseRemovedDiskSnap = () =>
              resolve({
                savedAt: 1000,
                data: {
                  threads: [
                    {
                      id: 'dev-removed-disk::sess-1',
                      sessionId: 'sess-1',
                      executorId: 'dev-removed-disk',
                      executorName: 'Disk Runner',
                      executorOnline: false,
                      title: 'Removed Disk Task',
                      preview: '',
                      status: 'active',
                      running: false,
                      needsYou: false,
                      updatedAt: 1000,
                    },
                  ],
                  buddies: [
                    {
                      id: 'buddy-removed',
                      name: 'Removed Buddy',
                      description: '',
                      executorId: 'dev-removed-disk',
                      executorName: 'Disk Runner',
                      executorOnline: false,
                      running: false,
                      needsYou: false,
                    },
                  ],
                  counts: { total: 1, running: 0, needsYou: 0 },
                  runners: [diskRunner],
                  errors: [],
                  unhealthyRunners: [],
                },
              });
          }),
      );
      vi.spyOn(rtBInternal.localCache, 'getAllRunnerMeta').mockResolvedValueOnce([
        {
          deviceId: 'dev-removed-disk',
          savedAt: 1000,
          meta: {
            deviceId: 'dev-removed-disk',
            agents: [],
            workdirs: ['/removed'],
            providers: [],
          },
          recentWorkdirs: ['/removed'],
        },
      ]);
      const hydrateRemovedPromise = hydrateFromLocalCache(rtB.state, 
        'cn:user-b',
        rtBInternal.scopeGeneration,
        rtBInternal.cachedRunnersReplaceSeq,
      );
      await vi.waitFor(() => {
        expect(releaseRemovedDiskSnap).not.toBeNull();
      });
      rtBInternal.handleRemoteHubEvent(
        { type: 'runner-removed', data: { deviceId: 'dev-removed-disk' } },
        {
          fromLeaderTabId: 'leader-ack-term',
          hasAccountScope: true,
          accountScope: 'cn:user-b',
        },
      );
      releaseRemovedDiskSnap!();
      await hydrateRemovedPromise;
      expect(rtBInternal.cachedRunners).toEqual([]);
      expect(rtB.getCachedThreads('active')?.threads ?? []).toEqual([]);
      expect(rtB.getCachedThreads('active')?.buddies ?? []).toEqual([]);
      expect(rtB.peekCachedRunnerMeta('dev-removed-disk')).toBeNull();

      const rtAInternal = rtA.state as unknown as {
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        confirmedThreadSubscriptions: Set<string>;
        subscribeThreadRemoteDeduped: (threadId: string) => Promise<void>;
      };
      let resolveTerm1Sub: (() => void) | null = null;
      const subSpyA = vi.spyOn(rtA.controller, 'subscribe').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveTerm1Sub = resolve;
          }),
      );
      subSpyA.mockResolvedValue(undefined);
      rtAInternal.tabHub.setLocalThreadSubscription('dev-a::sess-term');
      const term1Promise = rtAInternal.subscribeThreadRemoteDeduped('dev-a::sess-term');
      await vi.waitFor(() => {
        expect(resolveTerm1Sub).not.toBeNull();
      });
      rtB.claimTabLeadership();
      await vi.waitFor(() => {
        expect(rtA.getTabLeadership()).toBe('standby');
      });
      rtA.claimTabLeadership();
      await vi.waitFor(() => {
        expect(rtA.getTabLeadership()).toBe('leader');
      });
      await rtAInternal.subscribeThreadRemoteDeduped('dev-a::sess-term');
      expect(subSpyA).toHaveBeenCalledTimes(2);
      rtAInternal.confirmedThreadSubscriptions.clear();
      resolveTerm1Sub!();
      await term1Promise;
      expect(rtAInternal.confirmedThreadSubscriptions.has('dev-a::sess-term')).toBe(false);

      const acCallerAborted = new AbortController();
      acCallerAborted.abort();
      const rtAHub = rtA.state as unknown as {
        handleHubRpc: (
          method: string,
          args: unknown[],
          ctx: { fromTabId: string; signal: AbortSignal; onProgress: () => void },
        ) => Promise<unknown>;
      };
      const abortedSubErr = await rtAHub
        .handleHubRpc('subscribeThreadForPeer', ['dev-a::sess-term', 'cn:user-a'], {
          fromTabId: 'follower-ack-term',
          signal: acCallerAborted.signal,
          onProgress: () => undefined,
        })
        .then(
          () => null,
          (err) => err as { code?: string; uncertainDelivery?: boolean },
        );
      expect(abortedSubErr?.code).toBe('ABORTED');
      expect(abortedSubErr?.uncertainDelivery).toBe(false);

      let rejectSubMidFlight: ((err: Error) => void) | null = null;
      subSpyA.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectSubMidFlight = reject;
          }),
      );
      const midFlightSubPromise = rtAHub.handleHubRpc(
        'subscribeThreadForPeer',
        ['dev-a::sess-mid-demote', 'cn:user-a'],
        {
          fromTabId: 'follower-ack-term',
          signal: new AbortController().signal,
          onProgress: () => undefined,
        },
      );
      await vi.waitFor(() => {
        expect(rejectSubMidFlight).not.toBeNull();
      });
      rtB.claimTabLeadership();
      await vi.waitFor(() => {
        expect(rtA.getTabLeadership()).toBe('standby');
      });
      rejectSubMidFlight!(
        Object.assign(new Error('Link closed during stop'), { code: 'LINK_NOT_OPEN' }),
      );
      await expect(midFlightSubPromise).rejects.toMatchObject({
        code: 'LEADER_CHANGED',
        uncertainDelivery: false,
      });

      const demotedWriteErr = await rtAHub
        .handleHubRpc('createThread', [{ executorId: 'dev-a', prompt: 'hi' }], {
          fromTabId: 'follower-ack-term',
          signal: new AbortController().signal,
          onProgress: () => undefined,
        })
        .then(
          () => null,
          (err) => err as { code?: string; uncertainDelivery?: boolean },
        );
      expect(demotedWriteErr?.code).toBe('LEADER_CHANGED_BEFORE_DISPATCH');
      expect(demotedWriteErr?.uncertainDelivery).toBe(false);
    } finally {
      rtB.dispose();
      rtA.dispose();
    }

    const rtSignedOut = createStubbedRuntime({
      tabId: 'signed-out-region',
      userId: 'user-a',
      channelPrefix: 'signed_out_region_v1',
    });
    try {
      vi.spyOn(rtSignedOut.auth, 'getState').mockReturnValue({
        authenticated: false,
        region: 'cn',
        user: null,
        error: null,
      });
      vi.spyOn(rtSignedOut.auth, 'setRegion').mockResolvedValue({
        authenticated: false,
        region: 'global',
        user: null,
        error: null,
      });
      await rtSignedOut.bootstrap();
      await rtSignedOut.setRegion('global');
      expect(
        (rtSignedOut.state as unknown as { tabHub: TabSyncHub<NaraRuntimeEvent> }).tabHub.hasCrossedAccountBoundary(),
      ).toBe(false);
    } finally {
      rtSignedOut.dispose();
    }

    const wakeChanName = 'wake_waiter_on_reply_term_v1';
    const fakeWakeLeader = {
      tabId: 'follower-wake',
      getState: () => 'standby' as const,
      getLeaderTabId: () => 'leader-w',
      getOwnBuildVersion: () => 'build-w',
      getLeaderBuildVersion: () => 'build-w',
      onChange: () => () => undefined,
      onLeaderChange: () => () => undefined,
    } as unknown as TabConnectionLeader;
    const wakeHub = new TabSyncHub({
      leader: fakeWakeLeader,
      channelName: wakeChanName,
      handleRpc: async () => undefined,
      onRemoteEvent: () => undefined,
    });
    const wakePeer = new BroadcastChannel(wakeChanName);
    wakePeer.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { kind?: string; reqId?: string; fromTabId?: string } | null;
      if (msg?.kind === 'rpc-req') {
        wakePeer.postMessage({
          kind: 'rpc-res',
          reqId: msg.reqId,
          fromTabId: 'leader-w',
          fromLeaderTerm: 2,
          toTabId: msg.fromTabId,
          ok: true,
          result: { ok: true },
        });
      }
    };
    try {
      wakeHub.start();
      const waitTerm2 = wakeHub.waitForLeader(1_000, {
        excludeLeaderTabId: 'leader-w',
        excludeLeaderTerm: 1,
      });
      await expect(wakeHub.callRpc('ping', [])).resolves.toEqual({ ok: true });
      await expect(waitTerm2).resolves.toBe('follower');
    } finally {
      wakePeer.close();
      wakeHub.dispose();
    }
  });

  it('fences departed leader across replacement leader-ready, retries sync on election catch-up, and rejects locally retried subscribe after demotion', async () => {
    const gapChanName = 'gap_departed_fence_v1';
    let gapElectedLeader: string | null = 'leader-a';
    const gapLeaderListeners = new Set<(id: string | null) => void>();
    const fakeGapLeader = {
      tabId: 'follower-gap',
      getState: () => 'standby' as const,
      getLeaderTabId: () => gapElectedLeader,
      getOwnBuildVersion: () => 'build-gap',
      getLeaderBuildVersion: () => 'build-gap',
      onChange: () => () => undefined,
      onLeaderChange: (fn: (id: string | null) => void) => {
        gapLeaderListeners.add(fn);
        return () => gapLeaderListeners.delete(fn);
      },
    } as unknown as TabConnectionLeader;
    const receivedEvents: Array<{ from?: string; type: string }> = [];
    const confirmedLeaders: Array<{ id: string; overflowed?: boolean }> = [];
    const gapHub = new TabSyncHub<{ type: string }>({
      leader: fakeGapLeader,
      channelName: gapChanName,
      handleRpc: async () => undefined,
      onRemoteEvent: (ev, meta) => {
        receivedEvents.push({ from: meta?.fromLeaderTabId, type: ev.type });
      },
      onLeaderConfirmed: (id, info) => {
        confirmedLeaders.push({ id, overflowed: info?.bufferOverflowed });
      },
    });
    const gapPeer = new BroadcastChannel(gapChanName);
    try {
      gapHub.start();
      gapElectedLeader = null;
      for (const fn of gapLeaderListeners) fn(null);

      gapPeer.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-a',
        leaderTerm: 1,
        fromBuildVersion: 'build-gap',
      });
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-a',
        event: { type: 'stale-first-seen-term-a' },
      });
      gapPeer.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-b',
        leaderTerm: 1,
        fromBuildVersion: 'build-gap',
      });
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-a',
        event: { type: 'stale-from-a' },
      });
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-b',
        event: { type: 'fresh-from-b' },
      });
      await vi.waitFor(() => {
        expect(receivedEvents.length).toBe(1);
      });
      expect(receivedEvents).toEqual([{ from: 'leader-b', type: 'fresh-from-b' }]);

      const gapHubInternal = gapHub as unknown as {
        pendingReplacementEvents: {
          leaderTabId: string;
          events: unknown[];
          overflowed: boolean;
        } | null;
      };
      gapElectedLeader = 'leader-b';
      for (const fn of gapLeaderListeners) fn('leader-b');
      gapPeer.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-c',
        leaderTerm: 1,
        fromBuildVersion: 'build-gap',
      });
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-b',
        event: { type: 'intervening-from-b' },
      });
      gapPeer.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-b',
        leaderTerm: 1,
        fromBuildVersion: 'build-gap',
      });
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-c',
        event: { type: 'one-shot-from-c-1' },
      });
      await vi.waitFor(() => {
        expect(gapHubInternal.pendingReplacementEvents?.events.length).toBe(1);
      });
      gapElectedLeader = null;
      for (const fn of gapLeaderListeners) fn(null);
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-c',
        event: { type: 'one-shot-from-c-2' },
      });
      await vi.waitFor(() => {
        expect(gapHubInternal.pendingReplacementEvents?.events.length).toBe(2);
      });
      gapElectedLeader = 'leader-c';
      gapPeer.postMessage({
        kind: 'event',
        fromLeaderTabId: 'leader-c',
        event: { type: 'one-shot-from-c-3' },
      });
      await vi.waitFor(() => {
        expect(gapHubInternal.pendingReplacementEvents?.events.length).toBe(3);
      });
      expect(receivedEvents).toEqual([
        { from: 'leader-b', type: 'fresh-from-b' },
        { from: 'leader-b', type: 'intervening-from-b' },
      ]);

      for (const fn of gapLeaderListeners) fn('leader-c');
      expect(receivedEvents).toEqual([
        { from: 'leader-b', type: 'fresh-from-b' },
        { from: 'leader-b', type: 'intervening-from-b' },
        { from: 'leader-c', type: 'one-shot-from-c-1' },
        { from: 'leader-c', type: 'one-shot-from-c-2' },
        { from: 'leader-c', type: 'one-shot-from-c-3' },
      ]);

      const countBeforeBurst = receivedEvents.length;
      gapPeer.postMessage({
        kind: 'leader-ready',
        leaderTabId: 'leader-d',
        leaderTerm: 1,
        fromBuildVersion: 'build-gap',
      });
      for (let i = 0; i < 260; i += 1) {
        gapPeer.postMessage({
          kind: 'event',
          fromLeaderTabId: 'leader-d',
          event: { type: `burst-${i}` },
        });
      }
      await vi.waitFor(() => {
        expect(gapHubInternal.pendingReplacementEvents?.overflowed).toBe(true);
      });
      gapElectedLeader = 'leader-d';
      for (const fn of gapLeaderListeners) fn('leader-d');
      expect(receivedEvents.length).toBe(countBeforeBurst);
      expect(confirmedLeaders.at(-1)).toEqual({ id: 'leader-d', overflowed: true });
    } finally {
      gapPeer.close();
      gapHub.dispose();
    }

    const rtCatchA = createStubbedRuntime({
      tabId: 'leader-catch-a',
      userId: 'user-a',
      channelPrefix: 'catchup_sync_v1',
    });
    const rtCatchB = createStubbedRuntime({
      tabId: 'follower-catch-b',
      userId: 'user-a',
      channelPrefix: 'catchup_sync_v1',
    });
    try {
      await rtCatchA.bootstrap();
      await rtCatchB.bootstrap();

      const rtCatchBInternal = rtCatchB.state as unknown as {
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        tabLeader: TabConnectionLeader & {
          setLeaderTabId: (id: string | null) => void;
        };
        syncFromLeader: (reason: string, expectedLeaderTabId?: string | null) => Promise<unknown>;
      };
      const leaderSnap = rtCatchA.getStateSnapshot();
      const bSnapshot = {
        state: {
          ...leaderSnap,
          controller: { ...leaderSnap.controller, status: 'online' as const },
        },
        liveSnapshots: [],
        deviceConfigs: [],
        pendingCreations: {},
        cachedRunners: [],
        scopePrefs: null,
        executorPrefs: [],
      };
      let fullSyncCalls = 0;
      const callRpcSpy = vi.spyOn(rtCatchBInternal.tabHub, 'callRpc').mockImplementation(
        async (method: string, _args?: unknown[], opts?: { onLeaderResolved?: (info: { leaderTabId: string | null; leaderBuildVersion: string | null }) => void }) => {
          if (method === 'getFullSyncState') {
            fullSyncCalls += 1;
            opts?.onLeaderResolved?.({ leaderTabId: 'leader-catch-c', leaderBuildVersion: null });
            return bSnapshot;
          }
          return null;
        },
      );
      const discarded = await rtCatchBInternal.syncFromLeader('leader-ready', 'leader-catch-c');
      expect(discarded).toBeNull();
      expect(fullSyncCalls).toBe(1);

      rtCatchBInternal.tabLeader.setLeaderTabId('leader-catch-c');
      await vi.waitFor(() => {
        expect(fullSyncCalls).toBe(2);
        expect(rtCatchB.getStateSnapshot().controller.status).toBe('online');
      });
      callRpcSpy.mockRestore();

      rtCatchBInternal.tabLeader.setLeaderTabId('leader-catch-a');
      let resolvePromotedSub: (() => void) | null = null;
      vi.spyOn(rtCatchB.controller, 'subscribe').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePromotedSub = resolve;
          }),
      );
      vi.spyOn(rtCatchBInternal.tabHub, 'callRpc').mockRejectedValueOnce(
        Object.assign(new Error('Promoted to leader'), { code: 'PROMOTED_TO_LEADER' }),
      );
      rtCatchB.claimTabLeadership();
      await vi.waitFor(() => {
        expect(rtCatchB.getTabLeadership()).toBe('leader');
      });
      const isFollowerSpy = vi
        .spyOn(rtCatchB.state as unknown as { isFollowerProxy: () => boolean }, 'isFollowerProxy')
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(true)
        .mockReturnValue(false);
      const localRetryPromise = rtCatchB.subscribeThread('dev-a::sess-promoted-demote');
      await vi.waitFor(() => {
        expect(resolvePromotedSub).not.toBeNull();
      });
      rtCatchA.claimTabLeadership();
      await vi.waitFor(() => {
        expect(rtCatchB.getTabLeadership()).toBe('standby');
      });
      resolvePromotedSub!();
      await expect(localRetryPromise).rejects.toMatchObject({
        code: 'LEADER_CHANGED',
        uncertainDelivery: false,
      });

      rtCatchA.tabHub.setLocalThreadSubscription('dev-a::sess-old');
      let resolveUnsub: (() => void) | null = null;
      vi.spyOn(rtCatchA.controller, 'unsubscribe').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveUnsub = resolve;
          }),
      );
      const subAfterUnsubSpy = vi.spyOn(rtCatchA.controller, 'subscribe');
      const switchScopeSub = rtCatchA.subscribeThread('dev-a::sess-new', 'dev-a::sess-old');
      await vi.waitFor(() => {
        expect(resolveUnsub).not.toBeNull();
      });
      (rtCatchA.state as unknown as { scopeGeneration: number }).scopeGeneration += 1;
      resolveUnsub!();
      await expect(switchScopeSub).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(subAfterUnsubSpy).not.toHaveBeenCalled();

      isFollowerSpy.mockRestore();
      const origCallRpcCatchB = rtCatchBInternal.tabHub.callRpc.bind(rtCatchBInternal.tabHub);
      let fullSyncResolvedLeader = 'leader-catch-a';
      const mixedRpcSpy = vi
        .spyOn(rtCatchBInternal.tabHub, 'callRpc')
        .mockImplementation(((
          method: string,
          args?: unknown[],
          opts?: {
            onLeaderResolved?: (info: {
              leaderTabId: string | null;
              leaderBuildVersion: string | null;
            }) => void;
          },
        ) => {
          if (method === 'listThreads') {
            opts?.onLeaderResolved?.({
              leaderTabId: 'leader-catch-a',
              leaderBuildVersion: null,
            });
            return Promise.resolve({
              threads: [{ id: 'dev-a::sess-mixed', sessionId: 'sess-mixed', title: 'Mixed' }],
              buddies: [],
              counts: { total: 1, running: 0, needsYou: 0 },
              runners: [],
              errors: [],
              unhealthyRunners: [],
            });
          }
          if (method === 'getFullSyncState') {
            opts?.onLeaderResolved?.({
              leaderTabId: fullSyncResolvedLeader,
              leaderBuildVersion: null,
            });
            return Promise.resolve(bSnapshot);
          }
          return origCallRpcCatchB(method, args, opts as never);
        }) as typeof rtCatchBInternal.tabHub.callRpc);
      (rtCatchB.state as unknown as { mirroredAppStateLeaderTabId: string | null }).mirroredAppStateLeaderTabId =
        'leader-catch-other';
      const unbracketedMixed = await rtCatchB.listThreads('active', 80, null, true);
      expect(unbracketedMixed.cancelled).toBe(true);
      expect(unbracketedMixed.cancelledByScopeReset).toBeUndefined();
      await vi.waitFor(() => {
        expect(
          (rtCatchB.state as unknown as { mirroredAppStateLeaderTabId: string | null })
            .mirroredAppStateLeaderTabId,
        ).toBe('leader-catch-a');
      });
      const mixedRes = await rtCatchB.listThreads('active', 80, null, true);
      expect(mixedRes.cancelled).toBeUndefined();
      expect(mixedRes.threads.map((t) => t.id)).toEqual(['dev-a::sess-mixed']);

      fullSyncResolvedLeader = 'leader-catch-other';
      const mixedSwitchedRes = await rtCatchB.listThreads('active', 80, null, true);
      expect(mixedSwitchedRes.cancelled).toBe(true);
      expect(mixedSwitchedRes.cancelledByScopeReset).toBeUndefined();
      mixedRpcSpy.mockRestore();

      const rtCatchAInternal = rtCatchA.state as unknown as {
        cachedRunnersReplaceSeq: number;
        aggregator: {
          syncAllDetailed: () => Promise<{
            response: ThreadsResponse;
            hasAuthoritativeUpdate: boolean;
            authoritativeRunnerIds: string[];
          }>;
        };
      };
      const seqBeforeIncomplete = rtCatchAInternal.cachedRunnersReplaceSeq;
      vi.spyOn(rtCatchAInternal.aggregator, 'syncAllDetailed').mockResolvedValueOnce({
        response: {
          threads: [],
          buddies: [],
          counts: { total: 0, running: 0, needsYou: 0 },
          runners: [],
          errors: [],
          unhealthyRunners: [],
          directoryConfirmed: false,
          directoryComplete: false,
        },
        hasAuthoritativeUpdate: false,
        authoritativeRunnerIds: [],
      });
      await rtCatchA.listThreads('active', 80, null, true);
      expect(rtCatchAInternal.cachedRunnersReplaceSeq).toBe(seqBeforeIncomplete);

      let scopePrefsAtAuthEmit: unknown = null;
      const unsubAuthPrefs = rtCatchB.onEvent((ev) => {
        if (ev.type === 'auth' && ev.data.user?.id === 'user-pref-seed') {
          scopePrefsAtAuthEmit = rtCatchB.getLastScopePrefs();
        }
      });
      const prefSeedSpy = vi.spyOn(rtCatchBInternal.tabHub, 'callRpc').mockImplementationOnce(
        async (_method: string, _args?: unknown[], opts?: { onLeaderResolved?: (info: { leaderTabId: string | null; leaderBuildVersion: string | null }) => void }) => {
          opts?.onLeaderResolved?.({ leaderTabId: 'leader-catch-a', leaderBuildVersion: null });
          return {
            ...bSnapshot,
            state: {
              ...bSnapshot.state,
              auth: {
                ...bSnapshot.state.auth,
                authenticated: true,
                region: 'cn' as const,
                user: { id: 'user-pref-seed', displayName: 'Pref Seed', email: 'p@example.com' },
              },
            },
            scopePrefs: {
              lastViewedRoute: { kind: 'thread' as const, threadId: 'dev-a::sess-saved' },
              updatedAt: 1234,
            },
          };
        },
      );
      await rtCatchBInternal.syncFromLeader('leader-ready', 'leader-catch-a');
      expect(scopePrefsAtAuthEmit).toMatchObject({
        lastViewedRoute: { kind: 'thread', threadId: 'dev-a::sess-saved' },
      });
      prefSeedSpy.mockRestore();
      unsubAuthPrefs();
    } finally {
      rtCatchB.dispose();
      rtCatchA.dispose();
    }

    const rtBootA = createStubbedRuntime({
      tabId: 'leader-boot-a',
      userId: 'user-a',
      channelPrefix: 'boot_confirm_v1',
    });
    const rtBootB = createStubbedRuntime({
      tabId: 'follower-boot-b',
      userId: 'user-a',
      channelPrefix: 'boot_confirm_v1',
    });
    try {
      await rtBootA.bootstrap();
      const rtBootBInternal = rtBootB.state as unknown as {
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        tabLeader: TabConnectionLeader & { setLeaderTabId: (id: string | null) => void };
        syncFromLeader: (reason: string, expectedLeaderTabId?: string | null) => Promise<unknown>;
      };
      const bootSnap = rtBootA.getStateSnapshot();
      const confirmedSnap = {
        state: {
          ...bootSnap,
          controller: { ...bootSnap.controller, status: 'online' as const },
        },
        liveSnapshots: [],
        deviceConfigs: [],
        pendingCreations: {},
        cachedRunners: [],
        scopePrefs: null,
        executorPrefs: [],
      };
      let releaseInitialSync: (() => void) | null = null;
      let bootSyncCalls = 0;
      vi.spyOn(rtBootBInternal.tabHub, 'callRpc').mockImplementation(
        async (
          method: string,
          _args?: unknown[],
          opts?: {
            onLeaderResolved?: (info: {
              leaderTabId: string | null;
              leaderBuildVersion: string | null;
            }) => void;
          },
        ) => {
          if (method === 'getFullSyncState') {
            bootSyncCalls += 1;
            if (bootSyncCalls === 1) {
              return new Promise((_resolve, reject) => {
                releaseInitialSync = () =>
                  reject(Object.assign(new Error('Old leader gone'), { code: 'LEADER_CHANGED' }));
              });
            }
            opts?.onLeaderResolved?.({
              leaderTabId: 'leader-boot-c',
              leaderBuildVersion: null,
            });
            return confirmedSnap;
          }
          return null;
        },
      );
      const bootPromise = rtBootB.bootstrap();
      await vi.waitFor(() => {
        expect(releaseInitialSync).not.toBeNull();
      });
      await rtBootBInternal.syncFromLeader('leader-ready', 'leader-boot-c');
      rtBootBInternal.tabLeader.setLeaderTabId('leader-boot-c');
      releaseInitialSync!();
      const finalBootState = await bootPromise;
      expect(bootSyncCalls).toBe(3);
      expect(finalBootState.controller.status).toBe('online');

      const rtBootBFull = rtBootB.state as unknown as {
        overflowRecoveryLeaderTabId: string | null;
        cachedRunners: RunnerDevice[];
        handleRemoteHubEvent: (
          ev: NaraRuntimeEvent,
          meta?:
            | string
            | {
                fromLeaderTabId: string;
                hasAccountScope?: boolean;
                accountScope?: string | null;
                isReplay?: boolean;
              },
        ) => void;
        runOverflowRecoverySync: (leaderTabId: string) => Promise<void>;
      };
      rtBootBFull.overflowRecoveryLeaderTabId = 'leader-boot-c';
      const fencedRunner: RunnerDevice = {
        deviceId: 'dev-fenced',
        name: 'Fenced Runner',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.1.167',
        lastSeenAt: 1000,
      };
      rtBootBFull.handleRemoteHubEvent(
        { type: 'devices', data: { runners: [fencedRunner], directoryConfirmed: true } },
        'leader-boot-c',
      );
      expect(rtBootBFull.cachedRunners).toEqual([]);
      rtBootBFull.handleRemoteHubEvent({ type: 'auth', data: bootSnap.auth }, 'leader-boot-c');
      expect(rtBootBFull.overflowRecoveryLeaderTabId).toBe('leader-boot-c');
      rtBootBFull.handleRemoteHubEvent(
        {
          type: 'auth',
          data: { ...bootSnap.auth, authenticated: false, user: null },
        },
        'leader-boot-c',
      );
      expect(rtBootBFull.overflowRecoveryLeaderTabId).toBeNull();
      rtBootBFull.handleRemoteHubEvent({ type: 'auth', data: bootSnap.auth }, 'leader-boot-c');
      await vi.waitFor(() => {
        expect((rtBootB.state as unknown as { activeScope: string | null }).activeScope).toBe('cn:user-a');
      });
      const mismatchedRpcErr = await (
        rtBootA.state as unknown as {
          handleHubRpc: (
            method: string,
            args: unknown[],
            ctx: {
              fromTabId: string;
              signal: AbortSignal;
              onProgress: () => void;
              hasAccountScope?: boolean;
              accountScope?: string | null;
            },
          ) => Promise<unknown>;
        }
      )
        .handleHubRpc('listSchedules', [false, null], {
          fromTabId: 'follower-boot-b',
          signal: new AbortController().signal,
          onProgress: () => undefined,
          hasAccountScope: true,
          accountScope: 'cn:other-user',
        })
        .then(
          () => null,
          (err) => err as { code?: string; uncertainDelivery?: boolean },
        );
      expect(mismatchedRpcErr?.code).toBe('ACCOUNT_SCOPE_CHANGED');
      expect(mismatchedRpcErr?.uncertainDelivery).toBe(false);
      rtBootBFull.handleRemoteHubEvent(
        { type: 'devices', data: { runners: [fencedRunner], directoryConfirmed: true } },
        {
          fromLeaderTabId: 'leader-boot-c',
          hasAccountScope: true,
          accountScope: 'cn:other-account',
          isReplay: true,
        },
      );
      expect(rtBootBFull.cachedRunners).toEqual([]);
      const pendingMismatch = (
        rtBootB.state as unknown as { scopeMismatchSyncInFlight: Promise<unknown> | null }
      ).scopeMismatchSyncInFlight;
      if (pendingMismatch) {
        await pendingMismatch;
      }
      rtBootBFull.handleRemoteHubEvent(
        { type: 'devices', data: { runners: [fencedRunner], directoryConfirmed: true } },
        {
          fromLeaderTabId: 'leader-boot-c',
          hasAccountScope: true,
          accountScope: 'cn:user-a',
          isReplay: true,
        },
      );
      expect(rtBootBFull.cachedRunners.map((r) => r.deviceId)).toEqual(['dev-fenced']);

      vi.useFakeTimers();
      try {
        rtBootBFull.overflowRecoveryLeaderTabId = 'leader-boot-c';
        let retrySyncAttempt = 0;
        const retryRpcSpy = vi.spyOn(rtBootBInternal.tabHub, 'callRpc').mockImplementation(
          async (
            method: string,
            _args?: unknown[],
            opts?: {
              onLeaderResolved?: (info: {
                leaderTabId: string | null;
                leaderBuildVersion: string | null;
              }) => void;
            },
          ) => {
            if (method === 'getFullSyncState') {
              retrySyncAttempt += 1;
              if (retrySyncAttempt === 1) {
                throw Object.assign(new Error('RPC timeout'), { code: 'RPC_TIMEOUT' });
              }
              opts?.onLeaderResolved?.({
                leaderTabId: 'leader-boot-c',
                leaderBuildVersion: null,
              });
              return confirmedSnap;
            }
            return null;
          },
        );
        await rtBootBFull.runOverflowRecoverySync('leader-boot-c');
        expect(retrySyncAttempt).toBe(1);
        expect(rtBootBFull.overflowRecoveryLeaderTabId).toBe('leader-boot-c');
        await vi.advanceTimersByTimeAsync(1_100);
        expect(retrySyncAttempt).toBe(2);
        expect(rtBootBFull.overflowRecoveryLeaderTabId).toBeNull();
        retryRpcSpy.mockRestore();
      } finally {
        vi.useRealTimers();
      }

      rtBootBFull.overflowRecoveryLeaderTabId = 'leader-boot-c';
      const overflowRefreshReasons: string[] = [];
      const unsubOverflowRefresh = rtBootB.onEvent((ev) => {
        if (ev.type === 'threads-changed') {
          overflowRefreshReasons.push(ev.data.reason);
        }
      });
      const ordinaryRecoverySpy = vi
        .spyOn(rtBootBInternal.tabHub, 'callRpc')
        .mockImplementationOnce(
          async (
            _method: string,
            _args?: unknown[],
            opts?: {
              onLeaderResolved?: (info: {
                leaderTabId: string | null;
                leaderBuildVersion: string | null;
              }) => void;
            },
          ) => {
            opts?.onLeaderResolved?.({
              leaderTabId: 'leader-boot-c',
              leaderBuildVersion: null,
            });
            return confirmedSnap;
          },
        );
      await rtBootBInternal.syncFromLeader('leader-ready', 'leader-boot-c');
      expect(rtBootBFull.overflowRecoveryLeaderTabId).toBeNull();
      expect(overflowRefreshReasons).toContain('leader-buffer-overflow');
      ordinaryRecoverySpy.mockRestore();
      unsubOverflowRefresh();

      rtBootBFull.overflowRecoveryLeaderTabId = 'leader-boot-c';
      (rtBootB.state as unknown as { overflowRecoveryRetryAttempt: number }).overflowRecoveryRetryAttempt = 5;
      const resumeRpcSpy = vi.spyOn(rtBootBInternal.tabHub, 'callRpc').mockImplementationOnce(
        async (
          _method: string,
          _args?: unknown[],
          opts?: {
            onLeaderResolved?: (info: {
              leaderTabId: string | null;
              leaderBuildVersion: string | null;
            }) => void;
          },
        ) => {
          opts?.onLeaderResolved?.({
            leaderTabId: 'leader-boot-c',
            leaderBuildVersion: null,
          });
          return confirmedSnap;
        },
      );
      rtBootBFull.handleRemoteHubEvent(
        { type: 'devices', data: { runners: [fencedRunner], directoryConfirmed: true } },
        {
          fromLeaderTabId: 'leader-boot-c',
          hasAccountScope: true,
          accountScope: 'cn:user-a',
        },
      );
      await vi.waitFor(() => {
        expect(rtBootBFull.overflowRecoveryLeaderTabId).toBeNull();
      });
      expect(resumeRpcSpy).toHaveBeenCalledTimes(1);
      resumeRpcSpy.mockRestore();

      const runnerFromB: RunnerDevice = {
        ...fencedRunner,
        deviceId: 'dev-from-new-leader',
        name: 'New Leader Host',
      };
      let releaseNewLeaderSync: (() => void) | null = null;
      vi.spyOn(rtBootBInternal.tabHub, 'callRpc').mockImplementationOnce(
        async (_method: string, _args?: unknown[], opts?: { onLeaderResolved?: (info: { leaderTabId: string | null; leaderBuildVersion: string | null }) => void }) => {
          opts?.onLeaderResolved?.({
            leaderTabId: 'leader-boot-d',
            leaderBuildVersion: null,
          });
          return new Promise((resolve) => {
            releaseNewLeaderSync = () =>
              resolve({
                ...confirmedSnap,
                cachedRunners: [runnerFromB],
              });
          });
        },
      );
      const leaderSwitchSync = rtBootBInternal.syncFromLeader('leader-ready', 'leader-boot-d');
      await vi.waitFor(() => {
        expect(releaseNewLeaderSync).not.toBeNull();
      });
      rtBootBFull.handleRemoteHubEvent(
        { type: 'devices', data: { runners: [fencedRunner], directoryConfirmed: true } },
        'leader-boot-c',
      );
      rtBootBInternal.tabLeader.setLeaderTabId('leader-boot-d');
      releaseNewLeaderSync!();
      await leaderSwitchSync;
      expect(rtBootBFull.cachedRunners.map((r) => r.deviceId)).toEqual(['dev-from-new-leader']);
    } finally {
      rtBootB.dispose();
      rtBootA.dispose();
    }
  });

  it('rejects mismatched logout, unscoped legacy RPCs after an account boundary, and RPCs whose originating scope changes while awaiting leader election or retry', async () => {
    const prefix = `scope_rpc_guard_${Math.random().toString(36).slice(2)}`;
    const rtLeader = createStubbedRuntime({
      tabId: 'leader-scope-rpc-guard',
      userId: 'user-a',
      channelPrefix: prefix,
    });
    const rtFollower = createStubbedRuntime({
      tabId: 'follower-scope-rpc-guard',
      userId: 'user-a',
      channelPrefix: prefix,
    });
    try {
      await rtLeader.bootstrap();
      await rtFollower.bootstrap();
      const leaderInt = rtLeader.state as unknown as {
        activeScope: string | null;
        scopeGeneration: number;
        mirroredPendingCreations: Record<string, { id: string; prompt: string; createdAt: number }>;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        localCache: { clearScope: (scope: string) => Promise<void> };
        handleHubRpc: (
          method: string,
          args: unknown[],
          ctx: {
            fromTabId: string;
            signal: AbortSignal;
            onProgress: (loadedBytes: number, totalBytes: number) => void;
            hasAccountScope?: boolean;
            hasOriginAccountScope?: boolean;
            accountScope?: string | null;
          },
        ) => Promise<unknown>;
      };
      const followerInt = rtFollower.state as unknown as {
        activeScope: string | null;
        scopeGeneration: number;
        tabHub: TabSyncHub<NaraRuntimeEvent>;
        runOrProxy: <T>(
          method: string,
          args: unknown[],
          localFn: () => Promise<T>,
          opts?: { retryOnFailover?: boolean },
        ) => Promise<T>;
      };

      await vi.waitFor(() => {
        expect(rtLeader.getTabLeadership()).toBe('leader');
        expect(rtFollower.getTabLeadership()).toBe('standby');
      });
      await followerInt.tabHub.waitForLeader();

      leaderInt.activeScope = 'cn:user-b';
      followerInt.activeScope = 'cn:user-a';
      const authLogoutSpy = vi.spyOn(rtLeader.auth, 'logout').mockResolvedValue(undefined);
      const clearScopeSpy = vi.spyOn(leaderInt.localCache, 'clearScope').mockResolvedValue(undefined);

      await expect(rtFollower.logout()).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(authLogoutSpy).not.toHaveBeenCalled();
      expect(clearScopeSpy).not.toHaveBeenCalled();
      expect(leaderInt.activeScope).toBe('cn:user-b');

      leaderInt.tabHub.clearAccountScopedSubscriptions({ markBoundary: true });
      const ac = new AbortController();
      await expect(
        leaderInt.handleHubRpc(
          'publishPendingCreationsPatch',
          [
            {
              'pending-legacy-a': {
                id: 'pending-legacy-a',
                executorId: 'dev-a',
                executorName: 'Dev A',
                prompt: 'Secret prompt from A',
                attachments: [{ name: 'secret.txt', mimeType: 'text/plain', size: 12 }],
                createdAt: 1000,
              },
            },
            'legacy-follower',
          ],
          { fromTabId: 'legacy-follower', signal: ac.signal, onProgress: () => undefined },
        ),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      await expect(
        leaderInt.handleHubRpc(
          'publishPendingCreationsPatch',
          [
            {
              'pending-legacy-envelope-a': {
                id: 'pending-legacy-envelope-a',
                executorId: 'dev-a',
                executorName: 'Dev A',
                prompt: 'Dispatch-time envelope leak',
                createdAt: 1001,
              },
            },
            'legacy-envelope-follower',
          ],
          {
            fromTabId: 'legacy-envelope-follower',
            signal: ac.signal,
            onProgress: () => undefined,
            hasAccountScope: true,
            hasOriginAccountScope: false,
            accountScope: 'cn:user-b',
          },
        ),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(leaderInt.mirroredPendingCreations['pending-legacy-envelope-a']).toBeUndefined();
      await expect(
        leaderInt.handleHubRpc('logout', [], {
          fromTabId: 'legacy-follower',
          signal: ac.signal,
          onProgress: () => undefined,
        }),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      await expect(
        leaderInt.handleHubRpc(
          'publishPendingCreationsPatch',
          [
            {
              'pending-legacy-envelope-a': {
                id: 'pending-legacy-envelope-a',
                executorId: 'dev-a',
                executorName: 'Dev A',
                prompt: 'Dispatch-time envelope leak',
                createdAt: 1001,
              },
            },
            'legacy-envelope-follower',
          ],
          {
            fromTabId: 'legacy-envelope-follower',
            signal: ac.signal,
            onProgress: () => undefined,
            hasAccountScope: true,
            hasOriginAccountScope: false,
            accountScope: 'cn:user-b',
          },
        ),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(leaderInt.mirroredPendingCreations['pending-legacy-envelope-a']).toBeUndefined();
      await expect(
        leaderInt.handleHubRpc('logout', [], {
          fromTabId: 'legacy-envelope-follower',
          signal: ac.signal,
          onProgress: () => undefined,
          hasAccountScope: true,
          accountScope: 'cn:user-b',
        }),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(leaderInt.mirroredPendingCreations['pending-legacy-a']).toBeUndefined();
      await expect(
        leaderInt.handleHubRpc('getFullSyncState', [], {
          fromTabId: 'legacy-follower',
          signal: ac.signal,
          onProgress: () => undefined,
        }),
      ).resolves.toMatchObject({ state: expect.any(Object) });

      let resolveLeaderWait: ((role: 'leader' | 'follower') => void) | null = null;
      const waitSpy = vi.spyOn(followerInt.tabHub, 'waitForLeader').mockImplementation(
        () =>
          new Promise<'leader' | 'follower'>((resolve) => {
            resolveLeaderWait = resolve;
          }),
      );
      const postSpy = vi.spyOn(
        followerInt.tabHub as unknown as { post: (msg: unknown) => void },
        'post',
      );
      followerInt.activeScope = 'global:user-a';
      followerInt.scopeGeneration = 10;

      rtFollower.publishPendingCreationsPatch({
        'pending-wait-a': {
          id: 'pending-wait-a',
          executorId: 'dev-a',
          executorName: 'Dev A',
          prompt: 'Queued under A during leader wait',
          createdAt: 2000,
        },
      });
      await vi.waitFor(() => {
        expect(resolveLeaderWait).not.toBeNull();
      });
      const releasePatchWait = resolveLeaderWait!;
      resolveLeaderWait = null;

      followerInt.activeScope = 'global:user-b';
      followerInt.scopeGeneration = 11;
      releasePatchWait('follower');
      await Promise.resolve();
      await Promise.resolve();
      expect(
        postSpy.mock.calls.some(
          ([msg]) =>
            (msg as { kind?: string; method?: string })?.kind === 'rpc-req' &&
            (msg as { method?: string })?.method === 'publishPendingCreationsPatch',
        ),
      ).toBe(false);
      expect(leaderInt.mirroredPendingCreations['pending-wait-a']).toBeUndefined();

      waitSpy.mockRestore();
      postSpy.mockRestore();

      followerInt.activeScope = 'global:user-a';
      followerInt.scopeGeneration = 20;
      const localRetryFn = vi.fn(async () => 'should-not-run');
      const retryCallSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Leader changed'), {
            code: 'LEADER_CHANGED_BEFORE_DISPATCH',
            uncertainDelivery: false,
            attemptedLeaderTabId: rtLeader.tabLeader.tabId,
          }),
        );
      let resolveFailoverWait: ((role: 'leader' | 'follower') => void) | null = null;
      const failoverWaitSpy = vi.spyOn(followerInt.tabHub, 'waitForLeader').mockImplementation(
        () =>
          new Promise<'leader' | 'follower'>((resolve) => {
            resolveFailoverWait = resolve;
          }),
      );
      const failoverPromise = followerInt.runOrProxy('sendMessage', ['t-1', 'from-a'], localRetryFn, {
        retryOnFailover: true,
      });
      await vi.waitFor(() => {
        expect(resolveFailoverWait).not.toBeNull();
      });
      followerInt.scopeGeneration = 21;
      resolveFailoverWait!('follower');
      await expect(failoverPromise).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(retryCallSpy).toHaveBeenCalledTimes(1);
      expect(localRetryFn).not.toHaveBeenCalled();
      failoverWaitSpy.mockRestore();
      retryCallSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 30;
      const uncertainCallSpy = vi.spyOn(followerInt.tabHub, 'callRpc').mockRejectedValueOnce(
        Object.assign(new Error('Tab leader changed while request was in flight'), {
          code: 'LEADER_CHANGED',
          uncertainDelivery: true,
          attemptedLeaderTabId: rtLeader.tabLeader.tabId,
        }),
      );
      let resolveUncertainWait: ((role: 'leader' | 'follower') => void) | null = null;
      const uncertainWaitSpy = vi.spyOn(followerInt.tabHub, 'waitForLeader').mockImplementation(
        () =>
          new Promise<'leader' | 'follower'>((resolve) => {
            resolveUncertainWait = resolve;
          }),
      );
      const uncertainPromise = followerInt.runOrProxy(
        'saveScopePrefs',
        [{ lastExecutorId: 'dev-a' }, 'cn:user-a'],
        localRetryFn,
        { retryOnFailover: true },
      );
      await vi.waitFor(() => {
        expect(resolveUncertainWait).not.toBeNull();
      });
      followerInt.scopeGeneration = 31;
      resolveUncertainWait!('follower');
      await expect(uncertainPromise).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: true,
      });
      expect(uncertainCallSpy).toHaveBeenCalledTimes(1);
      uncertainWaitSpy.mockRestore();
      uncertainCallSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 40;
      const upgradeHandoffSpy = vi
        .spyOn(rtFollower.tabLeader, 'requestUpgradeHandoff')
        .mockReturnValue(true);
      const oldLeaderMethods: string[] = [];
      const oldLeaderRpcSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockImplementation(async (method: string) => {
          oldLeaderMethods.push(method);
          throw Object.assign(new Error(`Unknown cross-tab RPC method: ${method}`), {
            code: 'UNKNOWN_RPC',
          });
        });
      const handoffWaitSpy = vi
        .spyOn(followerInt.tabHub, 'waitForLeader')
        .mockImplementationOnce(async () => {
          followerInt.activeScope = 'cn:user-b';
          followerInt.scopeGeneration = 41;
          return 'leader';
        });
      const followerAuthLogoutSpy = vi
        .spyOn(rtFollower.auth, 'logout')
        .mockResolvedValue(undefined);
      await expect(rtFollower.logout()).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
      expect(oldLeaderMethods).toEqual(['logoutScoped']);
      expect(upgradeHandoffSpy).toHaveBeenCalledTimes(1);
      expect(followerAuthLogoutSpy).not.toHaveBeenCalled();
      expect(authLogoutSpy).not.toHaveBeenCalled();
      handoffWaitSpy.mockRestore();
      oldLeaderRpcSpy.mockRestore();
      upgradeHandoffSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 45;
      const unavailableHandoffSpy = vi
        .spyOn(rtFollower.tabLeader, 'requestUpgradeHandoff')
        .mockReturnValue(false);
      const unavailableRpcSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Unknown cross-tab RPC method: logoutScoped'), {
            code: 'UNKNOWN_RPC',
          }),
        );
      await expect(rtFollower.logout()).rejects.toMatchObject({
        code: 'LOGOUT_HANDOFF_UNAVAILABLE',
        uncertainDelivery: false,
      });
      unavailableRpcSpy.mockRestore();
      unavailableHandoffSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 47;
      const alreadyReplacedHandoffSpy = vi
        .spyOn(rtFollower.tabLeader, 'requestUpgradeHandoff')
        .mockReturnValue(false);
      const alreadyReplacedLeaderSpy = vi
        .spyOn(rtFollower.tabLeader, 'getLeaderTabId')
        .mockReturnValue('replacement-leader-tab');
      const alreadyReplacedRpcSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockImplementationOnce(
          async (
            _method: string,
            _args?: unknown[],
            opts?: {
              onLeaderResolved?: (info: {
                leaderTabId: string | null;
                leaderBuildVersion: string | null;
              }) => void;
            },
          ) => {
            opts?.onLeaderResolved?.({
              leaderTabId: 'old-leader-tab',
              leaderBuildVersion: null,
            });
            throw Object.assign(new Error('Unknown cross-tab RPC method: logoutScoped'), {
              code: 'UNKNOWN_RPC',
            });
          },
        )
        .mockResolvedValueOnce(undefined);
      await expect(rtFollower.logout()).resolves.toBeUndefined();
      expect(alreadyReplacedHandoffSpy).not.toHaveBeenCalled();
      expect(alreadyReplacedRpcSpy).toHaveBeenNthCalledWith(
        2,
        'logoutScoped',
        ['cn:user-a', expect.any(String)],
        undefined,
      );
      alreadyReplacedRpcSpy.mockRestore();
      alreadyReplacedLeaderSpy.mockRestore();
      alreadyReplacedHandoffSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 475;
      const repeatedOldHandoffSpy = vi
        .spyOn(rtFollower.tabLeader, 'requestUpgradeHandoff')
        .mockReturnValue(true);
      const repeatedOldWaitSpy = vi
        .spyOn(followerInt.tabHub, 'waitForLeader')
        .mockResolvedValueOnce('follower');
      const repeatedOldRpcSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Unknown cross-tab RPC method: logoutScoped'), {
            code: 'UNKNOWN_RPC',
          }),
        )
        .mockRejectedValueOnce(
          Object.assign(new Error('Unknown cross-tab RPC method: logoutScoped'), {
            code: 'UNKNOWN_RPC',
          }),
        );
      await expect(rtFollower.logout()).rejects.toMatchObject({
        code: 'LOGOUT_HANDOFF_UNAVAILABLE',
        uncertainDelivery: false,
      });
      repeatedOldRpcSpy.mockRestore();
      repeatedOldWaitSpy.mockRestore();
      repeatedOldHandoffSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 48;
      let releasePromotedDemote: (() => void) | null = null;
      (
        rtFollower.state as unknown as { promotionPromise: Promise<void> | null }
      ).promotionPromise = new Promise<void>((resolve) => {
        releasePromotedDemote = resolve;
      });
      const promoDemoteAuthSpy = vi.spyOn(rtFollower.auth, 'logout').mockResolvedValue(undefined);
      const promoDemoteRpcSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Promoted to leader'), { code: 'PROMOTED_TO_LEADER' }),
        )
        .mockResolvedValueOnce(undefined);
      const promoDemoteWaitSpy = vi
        .spyOn(followerInt.tabHub, 'waitForLeader')
        .mockResolvedValueOnce('follower');
      const promoDemoteLogout = rtFollower.logout();
      await vi.waitFor(() => {
        expect(promoDemoteRpcSpy).toHaveBeenCalledTimes(1);
      });
      releasePromotedDemote!();
      (rtFollower.state as unknown as { promotionPromise: Promise<void> | null }).promotionPromise = null;
      await expect(promoDemoteLogout).resolves.toBeUndefined();
      expect(promoDemoteAuthSpy).not.toHaveBeenCalled();
      expect(promoDemoteRpcSpy).toHaveBeenNthCalledWith(
        2,
        'logoutScoped',
        ['cn:user-a', expect.any(String)],
        undefined,
      );
      promoDemoteWaitSpy.mockRestore();
      promoDemoteRpcSpy.mockRestore();
      promoDemoteAuthSpy.mockRestore();

      leaderInt.activeScope = 'cn:user-b';
      await expect(
        leaderInt.handleHubRpc(
          'logoutScoped',
          ['cn:user-b', 'stale-invalidation-sig'],
          {
            fromTabId: 'follower-relogin',
            signal: ac.signal,
            onProgress: () => undefined,
            hasAccountScope: true,
            hasOriginAccountScope: true,
            accountScope: 'cn:user-b',
          },
        ),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 50;
      const retryMismatchSyncSpy = vi
        .spyOn(
          rtFollower.state as unknown as { triggerScopeMismatchSync: () => void },
          'triggerScopeMismatchSync',
        )
        .mockImplementation(() => undefined);
      const retryScopeSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Tab leader changed while request was in flight'), {
            code: 'LEADER_CHANGED',
            uncertainDelivery: true,
            attemptedLeaderTabId: rtLeader.tabLeader.tabId,
          }),
        )
        .mockRejectedValueOnce(
          Object.assign(new Error('Account scope changed before RPC dispatch'), {
            code: 'ACCOUNT_SCOPE_CHANGED',
            uncertainDelivery: false,
          }),
        );
      const retryWaitSpy = vi
        .spyOn(followerInt.tabHub, 'waitForLeader')
        .mockResolvedValueOnce('follower');
      await expect(
        followerInt.runOrProxy(
          'saveScopePrefs',
          [{ lastExecutorId: 'dev-a' }, 'cn:user-a'],
          localRetryFn,
          { retryOnFailover: true },
        ),
      ).rejects.toMatchObject({
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: true,
      });
      expect(retryMismatchSyncSpy).toHaveBeenCalledTimes(1);
      retryMismatchSyncSpy.mockRestore();
      retryWaitSpy.mockRestore();
      retryScopeSpy.mockRestore();

      followerInt.activeScope = 'cn:user-a';
      followerInt.scopeGeneration = 60;
      const demotedUpgradeSpy = vi
        .spyOn(rtFollower.tabLeader, 'requestUpgradeHandoff')
        .mockReturnValue(true);
      let resolvePromoGate: (() => void) | null = null;
      (
        rtFollower.state as unknown as { promotionPromise: Promise<void> | null }
      ).promotionPromise = new Promise<void>((resolve) => {
        resolvePromoGate = resolve;
      });
      const demotedRpcSpy = vi
        .spyOn(followerInt.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Unknown cross-tab RPC method: logoutScoped'), {
            code: 'UNKNOWN_RPC',
          }),
        )
        .mockResolvedValueOnce(undefined);
      const demotedWaitSpy = vi
        .spyOn(followerInt.tabHub, 'waitForLeader')
        .mockResolvedValueOnce('leader');
      const demotedLocalAuthSpy = vi
        .spyOn(rtFollower.auth, 'logout')
        .mockResolvedValue(undefined);
      const demotedLogoutPromise = rtFollower.logout();
      await vi.waitFor(() => {
        expect(demotedWaitSpy).toHaveBeenCalledWith(22_000, expect.anything());
      });
      resolvePromoGate!();
      (rtFollower.state as unknown as { promotionPromise: Promise<void> | null }).promotionPromise = null;
      await demotedLogoutPromise;
      expect(demotedLocalAuthSpy).not.toHaveBeenCalled();
      expect(demotedRpcSpy).toHaveBeenNthCalledWith(
        2,
        'logoutScoped',
        ['cn:user-a', expect.any(String)],
        undefined,
      );
      demotedLocalAuthSpy.mockRestore();
      demotedWaitSpy.mockRestore();
      demotedRpcSpy.mockRestore();
      demotedUpgradeSpy.mockRestore();

      leaderInt.activeScope = 'cn:user-a';
      const callOrder: string[] = [];
      let releaseClearScope: (() => void) | null = null;
      const clearOrderSpy = vi
        .spyOn(leaderInt.localCache, 'clearScope')
        .mockImplementationOnce(async () => {
          callOrder.push('clearScope:start');
          await new Promise<void>((resolve) => {
            releaseClearScope = resolve;
          });
          callOrder.push('clearScope:done');
        });
      authLogoutSpy.mockImplementationOnce(async () => {
        callOrder.push('authLogout:start');
      });
      const leaderLogoutPromise = rtLeader.logout();
      await vi.waitFor(() => {
        expect(releaseClearScope).not.toBeNull();
      });
      expect(callOrder).toEqual(['clearScope:start', 'authLogout:start']);
      releaseClearScope!();
      await leaderLogoutPromise;
      expect(callOrder).toEqual(['clearScope:start', 'authLogout:start', 'clearScope:done']);
      clearOrderSpy.mockRestore();
    } finally {
      rtFollower.dispose();
      rtLeader.dispose();
    }
  });

  it('keeps follower-tab remote media fetch alive across a 100s fallback upload and aborts leader past outer RPC timeout', async () => {
    vi.useFakeTimers();
    const origFetch = globalThis.fetch;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    let urlCounter = 0;
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => `blob:slow-fallback-${++urlCounter}`);
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });
    const payloadBytes = new Uint8Array([1, 2, 3, 4, 5]);
    globalThis.fetch = vi.fn(
      async () =>
        new Response(payloadBytes, {
          status: 200,
          headers: { 'content-type': 'application/octet-stream' },
        }),
    ) as typeof fetch;

    const rtLeader = createStubbedRuntime({
      tabId: 'win-media-leader',
      userId: 'u-media',
      channelPrefix: 'hub_media_timeout_test',
    });
    const rtFollower = createStubbedRuntime({
      tabId: 'win-media-follower',
      userId: 'u-media',
      channelPrefix: 'hub_media_timeout_test',
    });
    vi.spyOn(rtLeader.controller, 'listDevices').mockResolvedValue([runner]);
    vi.spyOn(rtLeader.controller, 'ensureLink').mockResolvedValue({} as never);
    vi.spyOn(rtLeader.controller, 'subscribe').mockResolvedValue(undefined);
    vi.spyOn(rtLeader.controller, 'unsubscribe').mockResolvedValue(undefined);

    try {
      const leaderBoot = rtLeader.bootstrap();
      await vi.advanceTimersByTimeAsync(1_000);
      await leaderBoot;
      expect(rtLeader.getTabLeadership()).toBe('leader');

      const followerBoot = rtFollower.bootstrap();
      await vi.advanceTimersByTimeAsync(1_000);
      await followerBoot;
      expect(rtFollower.getTabLeadership()).toBe('standby');

      const leaderSignals: Array<AbortSignal | undefined> = [];
      vi.spyOn(rtLeader.controller, 'fetchRemoteMedia')
        .mockImplementationOnce(
          (_devId, _url, opts) =>
            new Promise((resolve, reject) => {
              leaderSignals.push(opts?.signal);
              const timer = setTimeout(() => {
                resolve({
                  url: 'https://oss.example/signed/slow-upload.bin',
                  mimeType: 'application/octet-stream',
                  size: payloadBytes.byteLength,
                });
              }, 100_000);
              opts?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
                },
                { once: true },
              );
            }),
        )
        .mockImplementationOnce(
          (_devId, _url, opts) =>
            new Promise((_resolve, reject) => {
              leaderSignals.push(opts?.signal);
              opts?.signal?.addEventListener(
                'abort',
                () => {
                  reject(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
                },
                { once: true },
              );
            }),
        );

      const slowFetchPromise = rtFollower.fetchRemoteMedia(
        'dev-1',
        'cindy-media://blobs/slow-fallback.bin',
        { thumbnail: false },
      );
      await vi.advanceTimersByTimeAsync(90_000);
      expect(leaderSignals).toHaveLength(1);
      expect(leaderSignals[0]?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(10_000);
      const slowResult = await slowFetchPromise;
      expect(slowResult.url).toBe('blob:slow-fallback-1');
      expect(slowResult.mimeType).toBe('application/octet-stream');
      expect(slowResult.size).toBe(payloadBytes.byteLength);
      slowResult.revoke?.();
      expect(revokedUrls).toContain('blob:slow-fallback-1');

      expect(REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS).toBeGreaterThan(
        REMOTE_MEDIA_FETCH_TRANSFER_TIMEOUT_MS,
      );

      const hungFetchPromise = rtFollower.fetchRemoteMedia(
        'dev-1',
        'cindy-media://blobs/hung-fallback.bin',
        { thumbnail: false },
      );
      const hungRejection = expect(hungFetchPromise).rejects.toMatchObject({
        code: 'RPC_TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(REMOTE_MEDIA_FETCH_RPC_TIMEOUT_MS + 100);
      await hungRejection;
      expect(leaderSignals).toHaveLength(2);
      expect(leaderSignals[1]?.aborted).toBe(true);
    } finally {
      rtFollower.dispose();
      rtLeader.dispose();
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });
});
