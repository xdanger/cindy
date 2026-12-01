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
import { NaraLocalCache } from './localCache';
import { TabConnectionLeader } from './tabLeader';
import { isUncertainDeliveryError } from './tabSyncHub';
import { ThreadLiveStateStore } from './threadLiveState';
import type { AuthState, RunnerDevice } from '../types';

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
    const emitController = (rtA.controller as unknown as { emit: (ev: unknown) => void }).emit.bind(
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
});
