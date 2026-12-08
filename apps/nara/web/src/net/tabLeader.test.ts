import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseNaraBuildTimestamp, TabConnectionLeader } from './tabLeader';

class MockBroadcastChannel {
  static channels = new Map<string, Set<MockBroadcastChannel>>();
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(readonly name: string) {
    let set = MockBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      MockBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown): void {
    const peers = MockBroadcastChannel.channels.get(this.name);
    if (!peers) return;
    for (const peer of peers) {
      if (peer !== this) {
        peer.onmessage?.({ data });
      }
    }
  }

  close(): void {
    MockBroadcastChannel.channels.get(this.name)?.delete(this);
  }
}

function createFakeLockManager(): LockManager {
  const held = new Map<string, { release: () => void }>();
  const queues = new Map<
    string,
    Array<{
      aborted: boolean;
      run: () => void;
    }>
  >();

  const drain = (name: string) => {
    if (held.has(name)) return;
    const q = queues.get(name);
    while (q && q.length > 0) {
      const next = q.shift()!;
      if (next.aborted) continue;
      next.run();
      return;
    }
  };

  return {
    request: (
      name: string,
      optionsOrCb: LockOptions | LockGrantedCallback,
      maybeCb?: LockGrantedCallback,
    ): Promise<unknown> => {
      const opts: LockOptions = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
      const cb: LockGrantedCallback =
        typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;

      return new Promise((resolve, reject) => {
        if (opts.signal?.aborted) {
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }

        const grant = () => {
          const entry = {
            release: () => {
              if (held.get(name) === entry) {
                held.delete(name);
                drain(name);
              }
            },
          };
          held.set(name, entry);
          Promise.resolve(cb({ name, mode: opts.mode ?? 'exclusive' }))
            .then((val) => {
              entry.release();
              resolve(val);
            })
            .catch((err) => {
              entry.release();
              reject(err);
            });
        };

        if (!held.has(name)) {
          queueMicrotask(() => {
            if (opts.signal?.aborted) {
              reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              return;
            }
            if (!held.has(name)) {
              grant();
            } else if (opts.ifAvailable) {
              Promise.resolve(cb(null)).then(resolve, reject);
            } else {
              enqueue();
            }
          });
          return;
        }

        if (opts.ifAvailable) {
          queueMicrotask(() => {
            Promise.resolve(cb(null)).then(resolve, reject);
          });
          return;
        }

        const enqueue = () => {
          let q = queues.get(name);
          if (!q) {
            q = [];
            queues.set(name, q);
          }
          const waiter = { aborted: false, run: grant };
          q.push(waiter);
          if (opts.signal) {
            opts.signal.addEventListener(
              'abort',
              () => {
                waiter.aborted = true;
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              },
              { once: true },
            );
          }
        };

        enqueue();
      });
    },
    query: async () => ({ held: [], pending: [] }),
  } as unknown as LockManager;
}

describe('TabConnectionLeader', () => {
  const store = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  const origBroadcastChannel = globalThis.BroadcastChannel;

  beforeEach(() => {
    vi.useFakeTimers();
    store.clear();
    MockBroadcastChannel.channels.clear();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    });
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: MockBroadcastChannel,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocalStorage });
    Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: origBroadcastChannel });
  });

  it('keeps the initial leader sticky when a second visible tab opens and hands off cleanly on close or explicit claim', () => {
    let now = 1000;
    const statesA: string[] = [];
    const statesB: string[] = [];

    const tabA = new TabConnectionLeader({ tabId: 'tab-a', now: () => now, isVisible: () => true });
    const tabB = new TabConnectionLeader({ tabId: 'tab-b', now: () => now, isVisible: () => true });
    tabA.onChange((s) => statesA.push(s));
    tabB.onChange((s) => statesB.push(s));

    // Tab A opens first -> becomes leader
    expect(tabA.start()).toBe('leader');
    expect(statesA).toEqual(['leader']);

    // Tab B opens in foreground -> stays follower (sticky leader avoids tearing down Tab A's connection)
    now = 2000;
    expect(tabB.start()).toBe('standby');
    expect(tabA.getState()).toBe('leader');
    expect(tabB.getLeaderTabId()).toBe('tab-a');
    expect(statesA).toEqual(['leader']);
    expect(statesB).toEqual([]);

    // Explicit claim still hands off cleanly in lease fallback mode
    now = 3000;
    tabB.claim();
    expect(tabB.getState()).toBe('leader');
    expect(tabA.getState()).toBe('standby');
    expect(statesA).toEqual(['leader', 'standby']);
    expect(statesB).toEqual(['leader']);

    // Tab B closes -> releases lease, visible Tab A automatically takes over
    now = 4000;
    tabB.dispose();
    expect(tabA.getState()).toBe('leader');

    tabA.dispose();
  });

  it('keeps a hidden background tab in standby when another tab holds a fresh lease', () => {
    let now = 1000;
    const tabA = new TabConnectionLeader({ tabId: 'tab-a', now: () => now, isVisible: () => true });
    const tabHidden = new TabConnectionLeader({ tabId: 'tab-hidden', now: () => now, isVisible: () => false });

    expect(tabA.start()).toBe('leader');
    now = 2000;
    expect(tabHidden.start()).toBe('standby');
    expect(tabA.getState()).toBe('leader');

    tabA.dispose();
    tabHidden.dispose();
  });

  it('re-elects leader cleanly when start() is called after release() in the same tab (logout -> re-login)', () => {
    let now = 1000;
    const tabA = new TabConnectionLeader({ tabId: 'tab-a', now: () => now, isVisible: () => true });

    expect(tabA.start()).toBe('leader');
    tabA.release();
    expect(tabA.getState()).toBe('standby');

    // Re-login in the same tab calls start() again -> must re-acquire leadership
    now = 2000;
    expect(tabA.start()).toBe('leader');
    expect(tabA.getState()).toBe('leader');

    tabA.dispose();
  });

  it('promotes a standby tab once a crashed leader lease expires without release', () => {
    let now = 1000;
    const tabA = new TabConnectionLeader({
      tabId: 'tab-a',
      now: () => now,
      isVisible: () => true,
      leaseTtlMs: 8000,
      heartbeatMs: 2500,
    });
    const tabB = new TabConnectionLeader({
      tabId: 'tab-b',
      now: () => now,
      isVisible: () => true,
      leaseTtlMs: 8000,
      heartbeatMs: 2500,
    });

    expect(tabA.start()).toBe('leader');
    now = 2000;
    expect(tabB.start()).toBe('standby');

    // Simulate Tab A crashing abruptly without calling release() or clearing its lease:
    // stop Tab A's internal heartbeat while leaving its stale lease in localStorage.
    (tabA as unknown as { stopHeartbeat: () => void }).stopHeartbeat();

    // Advance past lease TTL (8000ms) and trigger Tab B's standby lease check
    now = 11_000;
    vi.advanceTimersByTime(2500);
    expect(tabB.getState()).toBe('leader');

    tabA.dispose();
    tabB.dispose();
  });

  it('ignores a stale claim message when this tab holds the current lease in storage', () => {
    let now = 1000;
    const tabA = new TabConnectionLeader({ tabId: 'tab-a', now: () => now, isVisible: () => true });
    expect(tabA.start()).toBe('leader');

    // Simulate a delayed claim from another tab whose lease was already overwritten by tab-a
    (tabA as unknown as { handleMessage: (msg: { type: string; tabId: string; at: number }) => void }).handleMessage({
      type: 'claim',
      tabId: 'tab-stale',
      at: 900,
    });
    expect(tabA.getState()).toBe('leader');

    tabA.dispose();
  });

  it('re-elects leadership when restored from browser BFCache (pagehide -> pageshow persisted)', () => {
    const handlers = new Map<string, Set<(ev: unknown) => void>>();
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          let set = handlers.get(type);
          if (!set) {
            set = new Set();
            handlers.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener: (type: string, fn: (ev: unknown) => void) => {
          handlers.get(type)?.delete(fn);
        },
      },
    });

    try {
      const now = 1000;
      const tabA = new TabConnectionLeader({ tabId: 'tab-a', now: () => now, isVisible: () => true });
      expect(tabA.start()).toBe('leader');

      // Browser navigates away and freezes page into BFCache
      for (const fn of handlers.get('pagehide') ?? []) fn({});
      expect(tabA.getState()).toBe('standby');

      // Browser restores page via Back button (pageshow with persisted: true)
      for (const fn of handlers.get('pageshow') ?? []) fn({ persisted: true });
      expect(tabA.getState()).toBe('leader');

      tabA.dispose();
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }
  });

  it('uses Web Locks for sticky leadership and instant failover when available', async () => {
    vi.useRealTimers();
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const tabA = new TabConnectionLeader({
        tabId: 'lock-a',
        lockName: 'test-lock-1',
        useWebLocks: true,
      });
      const tabB = new TabConnectionLeader({
        tabId: 'lock-b',
        lockName: 'test-lock-1',
        useWebLocks: true,
      });

      tabA.start();
      expect(await tabA.waitForInitialElection()).toBe('leader');

      tabB.start();
      expect(await tabB.waitForInitialElection()).toBe('standby');
      expect(tabB.getLeaderTabId()).toBe('lock-a');

      // Closing leader releases the Web Lock and promotes Tab B immediately
      const promoted = new Promise<string>((resolve) => {
        tabB.onChange((state) => {
          if (state === 'leader') resolve(state);
        });
      });
      tabA.dispose();
      expect(await promoted).toBe('leader');
      expect(tabB.getLeaderTabId()).toBe('lock-b');

      tabB.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Rolling-deploy safety — a Web Lock leader keeps renewing the legacy v1 lease so older
  // tabs stay in standby, and yields cleanly if a legacy tab explicitly takes over the v1 lease.
  // Coverage gap: Pass-2 review P1 preventing split-brain connections between pre/post deploy tabs.
  // Minimal failing input: Web Lock leader running alongside a legacy v1 lease holder without `webLock`.
  // Tier: unit
  it('renews the v1 lease under Web Locks and yields cleanly to a legacy v1 lease takeover', async () => {
    let now = 1000;
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const storageKey = 'test_rolling_lease_v1';
      const tabNew = new TabConnectionLeader({
        tabId: 'new-tab',
        lockName: 'test-lock-rolling',
        storageKey,
        useWebLocks: true,
        leaseTtlMs: 8000,
        heartbeatMs: 2500,
        now: () => now,
      });

      tabNew.start();
      expect(await tabNew.waitForInitialElection()).toBe('leader');

      // Heartbeat renews the v1 lease past the 8s TTL so legacy tabs never steal leadership
      now = 4000;
      vi.advanceTimersByTime(2500);
      const renewed = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as {
        tabId?: string;
        updatedAt?: number;
        webLock?: boolean;
      };
      expect(renewed.tabId).toBe('new-tab');
      expect(renewed.updatedAt).toBe(4000);
      expect(renewed.webLock).toBe(true);

      // If a legacy tab explicitly claims the v1 lease (without `webLock: true`), new tab yields
      now = 5000;
      localStorage.setItem(storageKey, JSON.stringify({ tabId: 'legacy-tab', updatedAt: now }));
      vi.advanceTimersByTime(2500);
      expect(tabNew.getState()).toBe('standby');
      expect(tabNew.getLeaderTabId()).toBe('legacy-tab');
      expect(tabNew.isLegacyLeader()).toBe(true);

      // Reclaiming from a runtime legacy takeover restores a hub-capable leader cleanly
      expect(await tabNew.claimFromLegacy()).toBe('leader');
      expect(tabNew.getState()).toBe('leader');
      expect(tabNew.isLegacyLeader()).toBe(false);

      tabNew.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Rolling-deploy recovery — when a pre-update (non-hub) tab holds a v1 lease, a newly
  // opened hub-capable tab claims leadership immediately so it never deadlocks trying to proxy
  // RPCs to an older tab that lacks TabSyncHub.
  // Coverage gap: Pass-3 review P1 caught new tabs hanging behind a legacy lease on startup.
  // Minimal failing input: legacy lease `{ tabId: 'old-tab', updatedAt: now }` without `hub: true`.
  // Tier: unit
  it('takes over from a legacy pre-hub lease on startup so new tabs never deadlock', async () => {
    const now = 1000;
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const storageKey = 'test_legacy_takeover_v1';
      localStorage.setItem(storageKey, JSON.stringify({ tabId: 'legacy-tab', updatedAt: now }));

      const tabNew = new TabConnectionLeader({
        tabId: 'new-hub-tab',
        lockName: 'test-lock-legacy-takeover',
        storageKey,
        useWebLocks: true,
        now: () => now,
      });

      tabNew.start();
      expect(await tabNew.waitForInitialElection()).toBe('leader');
      const written = JSON.parse(localStorage.getItem(storageKey) ?? '{}') as {
        tabId?: string;
        hub?: boolean;
        webLock?: boolean;
      };
      expect(written.tabId).toBe('new-hub-tab');
      expect(written.hub).toBe(true);
      expect(written.webLock).toBe(true);

      tabNew.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Production diagnostics on 2026-12-02 showed a sticky older-build tab (`c8c066b280`)
  // keeping Web Lock leadership forever after a newer build (`a5d7fc2524`) opened, causing new
  // tabs to proxy RPCs through stale controller code and misattribute sync errors.
  // Coverage gap: Prior TabConnectionLeader tests only covered same-build stickiness and pre-hub
  // legacy leases, not monotonic build-version handoff or leader build provenance.
  // Minimal failing input: Leader on `c8c066b280-1796171874358` + new tab on `a5d7fc2524-1796221527919`.
  // Tier: unit
  it('hands off Web Lock leadership from older builds to newer builds while staying sticky for same/older builds and recovering on close', async () => {
    expect(parseNaraBuildTimestamp('a5d7fc2524-1796221527919')).toBe(1796221527919);
    expect(parseNaraBuildTimestamp('1796221527919')).toBe(1796221527919);
    expect(parseNaraBuildTimestamp('dev')).toBeNull();
    expect(parseNaraBuildTimestamp('v1.2.3')).toBeNull();
    expect(parseNaraBuildTimestamp(null)).toBeNull();

    let now = 10_000;
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const storageKey = 'test_build_upgrade_weblock_v1';
      const lockName = 'test-lock-build-upgrade';
      const channelName = 'test_build_upgrade_channel_v1';
      const buildOld = 'c8c066b280-1796171874358';
      const buildOlder = '0917eabd9f-1796170277824';
      const buildNew = 'a5d7fc2524-1796221527919';

      const tabOld = new TabConnectionLeader({
        tabId: 'tab-old',
        buildVersion: buildOld,
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      const tabOldQueued = new TabConnectionLeader({
        tabId: 'tab-old-queued',
        buildVersion: buildOld,
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      const tabNew = new TabConnectionLeader({
        tabId: 'tab-new',
        buildVersion: buildNew,
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });

      const oldQueuedStates: string[] = [];
      tabOldQueued.onChange((st) => oldQueuedStates.push(st));

      tabOld.start();
      expect(await tabOld.waitForInitialElection()).toBe('leader');
      expect(tabOld.getLeaderBuildVersion()).toBe(buildOld);

      // A second older-build tab queues ahead of the upcoming newer-build tab
      tabOldQueued.start();
      expect(await tabOldQueued.waitForInitialElection()).toBe('standby');
      expect(tabOldQueued.getLeaderBuildVersion()).toBe(buildOld);

      // Newer-build tab joins -> tabOld yields, tabOldQueued defers without flapping into leader,
      // and tabNew takes over leadership immediately.
      tabNew.start();
      await tabNew.waitForInitialElection();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(tabNew.getState()).toBe('leader');
      expect(tabOld.getState()).toBe('standby');
      expect(tabOldQueued.getState()).toBe('standby');
      expect(oldQueuedStates).not.toContain('leader');
      expect(tabNew.getLeaderBuildVersion()).toBe(buildNew);
      expect(tabOld.getLeaderBuildVersion()).toBe(buildNew);
      expect(tabOldQueued.getLeaderBuildVersion()).toBe(buildNew);

      // Same-build and older-build latecomers must NOT disrupt the newer-build leader
      const tabSame = new TabConnectionLeader({
        tabId: 'tab-same',
        buildVersion: buildNew,
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      const tabOlder = new TabConnectionLeader({
        tabId: 'tab-older',
        buildVersion: buildOlder,
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      tabSame.start();
      tabOlder.start();
      expect(await tabSame.waitForInitialElection()).toBe('standby');
      expect(await tabOlder.waitForInitialElection()).toBe('standby');
      await Promise.resolve();
      expect(tabNew.getState()).toBe('leader');
      expect(tabOlder.getLeaderBuildVersion()).toBe(buildNew);

      // Let yielding older tabs re-enter the Web Locks standby queue after 250ms, then close
      // tabNew and tabSame to verify failover back to an older surviving tab still works.
      now += 300;
      vi.advanceTimersByTime(300);
      await Promise.resolve();
      expect(tabNew.getState()).toBe('leader');

      tabSame.dispose();
      tabOlder.dispose();
      tabOldQueued.dispose();
      tabNew.dispose();
      await Promise.resolve();
      await Promise.resolve();

      expect(tabOld.getState()).toBe('leader');
      expect(tabOld.getLeaderBuildVersion()).toBe(buildOld);

      tabOld.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Resilience against a newer-build tab crashing or closing mid-handoff — an older Web Lock
  // leader that yielded for `upgrade-request` must not starve permanently if the challenger never
  // acquires the lock, and must reclaim immediately if the challenger broadcasts `release`.
  // Coverage gap: Upgrade deferral window timeout & early release recovery path.
  // Minimal failing input: Leader receives `upgrade-request` from a challenger that never claims lock.
  // Tier: unit
  it('reclaims Web Lock leadership if an upgrade challenger vanishes before taking over', async () => {
    let now = 20_000;
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const channelName = 'test_build_upgrade_vanish_v1';
      const tabOld = new TabConnectionLeader({
        tabId: 'tab-old-vanish',
        buildVersion: 'c8c066b280-1796171874358',
        lockName: 'test-lock-upgrade-vanish',
        storageKey: 'test_upgrade_vanish_v1',
        channelName,
        useWebLocks: true,
        now: () => now,
      });

      tabOld.start();
      expect(await tabOld.waitForInitialElection()).toBe('leader');

      // Simulate a newer tab requesting upgrade and then crashing before acquiring the lock
      const ghostChannel = new BroadcastChannel(channelName);
      ghostChannel.postMessage({
        type: 'upgrade-request',
        tabId: 'ghost-new-tab',
        at: now,
        buildVersion: 'a5d7fc2524-1796221527919',
        buildAt: 1796221527919,
        usingWebLocks: true,
      });
      expect(tabOld.getState()).toBe('standby');

      // At +250ms, deferral window is still active so tabOld stays standby
      now += 250;
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      expect(tabOld.getState()).toBe('standby');

      // Once the 3s yield window elapses, tabOld cleanly reclaims leadership
      now += 3_000;
      vi.advanceTimersByTime(3_000);
      await Promise.resolve();
      await Promise.resolve();
      expect(tabOld.getState()).toBe('leader');

      // A second upgrade challenge whose sender closes cleanly (`release`) recovers immediately
      ghostChannel.postMessage({
        type: 'upgrade-request',
        tabId: 'ghost-closing-tab',
        at: now,
        buildVersion: 'a5d7fc2524-1796221527919',
        buildAt: 1796221527919,
        usingWebLocks: true,
      });
      expect(tabOld.getState()).toBe('standby');
      ghostChannel.postMessage({
        type: 'release',
        tabId: 'ghost-closing-tab',
        at: now,
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(tabOld.getState()).toBe('leader');

      ghostChannel.close();
      tabOld.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Lease-fallback origins (non-Web-Locks) must cooperatively drain active work before
  // handing off leadership to strictly newer timestamped builds, preserve sticky leadership for
  // same/older/dev builds, and expose leader build provenance on standby tabs.
  // Coverage gap: Cooperative lease-mode upgrade drain, multi-build stickiness, and `dev` exclusion.
  // Minimal failing input: Active lease leader with pending `beforeUpgradeYield` + newer tab.
  // Tier: unit
  it('cooperatively drains and upgrades leadership in lease fallback for newer builds and excludes dev builds from takeovers', async () => {
    const now = 30_000;
    const storageKey = 'test_build_upgrade_lease_v1';
    const channelName = 'test_build_upgrade_lease_ch_v1';
    const buildOld = 'c8c066b280-1796171874358';
    const buildNew = 'a5d7fc2524-1796221527919';

    let resolveLeaseDrain!: (ok: boolean) => void;
    const tabOld = new TabConnectionLeader({
      tabId: 'lease-old',
      buildVersion: buildOld,
      storageKey,
      channelName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
      beforeUpgradeYield: () =>
        new Promise<boolean>((resolve) => {
          resolveLeaseDrain = resolve;
        }),
    });
    const tabNew = new TabConnectionLeader({
      tabId: 'lease-new',
      buildVersion: buildNew,
      storageKey,
      channelName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
    });
    const tabDev = new TabConnectionLeader({
      tabId: 'lease-dev',
      buildVersion: 'dev',
      storageKey,
      channelName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
    });

    expect(tabOld.start()).toBe('leader');
    // Newer tab joins standby and requests cooperative upgrade; tabOld stays leader while draining.
    expect(tabNew.start()).toBe('standby');
    expect(tabOld.getState()).toBe('leader');
    expect(tabNew.getLeaderBuildVersion()).toBe(buildOld);

    // Once active work drains, tabOld releases cleanly and tabNew takes over.
    resolveLeaseDrain(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(tabNew.getState()).toBe('leader');
    expect(tabOld.getState()).toBe('standby');
    expect(tabOld.getLeaderBuildVersion()).toBe(buildNew);

    // Dev tab joining an active production leader stays standby and does not steal leadership
    expect(tabDev.start()).toBe('standby');
    expect(tabNew.getState()).toBe('leader');
    expect(tabDev.getLeaderBuildVersion()).toBe(buildNew);

    tabOld.dispose();
    tabNew.dispose();
    tabDev.dispose();

    // Production-stamped tab joining an active 'dev' leader does not steal from 'dev'
    const devLeader = new TabConnectionLeader({
      tabId: 'dev-leader',
      buildVersion: 'dev',
      storageKey,
      channelName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
    });
    const prodTab = new TabConnectionLeader({
      tabId: 'prod-joiner',
      buildVersion: buildNew,
      storageKey,
      channelName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
    });
    expect(devLeader.start()).toBe('leader');
    expect(prodTab.start()).toBe('standby');
    expect(devLeader.getState()).toBe('leader');

    devLeader.dispose();
    prodTab.dispose();
  });

  // Basis: Staged-rollout safety (review P1) + multi-challenger survival & mode-isolation (P2) —
  // never forcibly disrupt a pre-rollout leader that cannot cooperatively drain active uploads;
  // never yield a Web Lock leader to a lease-fallback discovery/upgrade message; and keep an
  // upgrade pending when a second newer tab closes while the first newer tab is still queued.
  // Coverage gap: Staged rollout against pre-patch Web Lock leader, mixed-mode `who-is-leader`
  // isolation, and multiple concurrent upgrade challengers.
  // Minimal failing input: Pre-rollout Web Lock leader; lease-mode challenger vs Web Lock leader;
  // two newer Web Lock tabs where the second closes mid-drain.
  // Tier: unit
  it('leaves pre-rollout leaders undisturbed, ignores non-WebLock challengers, and keeps upgrades pending for surviving newer tabs', async () => {
    let now = 40_000;
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const storageKey = 'test_staged_rollout_v1';
      const lockName = 'test-lock-staged-rollout';
      const channelName = 'test_staged_rollout_ch_v1';
      const buildOld = 'c8c066b280-1796171874358';
      const buildNew = 'a5d7fc2524-1796221527919';

      // 1. Pre-rollout Web Lock leader ignores `upgrade-request`: patched tab stays standby
      // without impersonating a legacy lease or aborting in-flight uploads, and reports null
      // leader build version so diagnostics label `unknown`.
      let releasePreRolloutLock: (() => void) | null = null;
      let preRolloutDisrupted = false;
      void fakeLocks.request(lockName, { mode: 'exclusive' }, () => {
        localStorage.setItem(
          storageKey,
          JSON.stringify({ tabId: 'pre-rollout-old', updatedAt: now, hub: true, webLock: true }),
        );
        return new Promise<void>((resolve) => {
          releasePreRolloutLock = resolve;
        });
      });
      await Promise.resolve();

      const preRolloutChannel = new BroadcastChannel(channelName);
      preRolloutChannel.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { type?: string; tabId?: string };
        if (msg?.type === 'who-is-leader') {
          preRolloutChannel.postMessage({ type: 'leader-announce', tabId: 'pre-rollout-old', at: now });
        } else if (msg?.type === 'claim') {
          preRolloutDisrupted = true;
        }
      };

      const tabPatched = new TabConnectionLeader({
        tabId: 'patched-new',
        buildVersion: buildNew,
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      tabPatched.start();
      expect(await tabPatched.waitForInitialElection()).toBe('standby');
      now += 1_000;
      vi.advanceTimersByTime(1_000);
      await Promise.resolve();
      expect(preRolloutDisrupted).toBe(false);
      expect(tabPatched.getState()).toBe('standby');
      expect(tabPatched.getLeaderBuildVersion()).toBeNull();

      // Once the pre-rollout leader releases normally, tabPatched takes over cleanly.
      releasePreRolloutLock?.();
      await Promise.resolve();
      await Promise.resolve();
      expect(tabPatched.getState()).toBe('leader');
      preRolloutChannel.close();
      tabPatched.dispose();

      // 2. Web Lock leader ignores `who-is-leader` and lease-mode `upgrade-request`, and still
      // yields to a surviving newer Web Lock challenger if a second challenger closes mid-drain.
      const multiKey = 'test_multi_challenger_v1';
      const multiLock = 'test-lock-multi-challenger';
      const multiCh = 'test_multi_challenger_ch_v1';
      let resolveDrain!: (ok: boolean) => void;

      const tabLeader = new TabConnectionLeader({
        tabId: 'wl-old-leader',
        buildVersion: buildOld,
        lockName: multiLock,
        storageKey: multiKey,
        channelName: multiCh,
        useWebLocks: true,
        now: () => now,
        beforeUpgradeYield: () =>
          new Promise<boolean>((resolve) => {
            resolveDrain = resolve;
          }),
      });
      tabLeader.start();
      expect(await tabLeader.waitForInitialElection()).toBe('leader');

      // Lease-fallback newer tab sends `who-is-leader` (and never queues in Web Locks) ->
      // Web Lock leader must NOT yield.
      const leaseModeNew = new TabConnectionLeader({
        tabId: 'lease-only-new',
        buildVersion: buildNew,
        storageKey: multiKey,
        channelName: multiCh,
        useWebLocks: false,
        now: () => now,
        isVisible: () => true,
      });
      expect(leaseModeNew.start()).toBe('standby');
      await Promise.resolve();
      expect(tabLeader.getState()).toBe('leader');
      leaseModeNew.dispose();

      // Two newer Web Lock challengers join while tabLeader is draining; the second closes
      // mid-drain, yet tabLeader must still yield cleanly to the first surviving challenger.
      const tabNew1 = new TabConnectionLeader({
        tabId: 'wl-new-1',
        buildVersion: buildNew,
        lockName: multiLock,
        storageKey: multiKey,
        channelName: multiCh,
        useWebLocks: true,
        now: () => now,
      });
      const tabNew2 = new TabConnectionLeader({
        tabId: 'wl-new-2',
        buildVersion: buildNew,
        lockName: multiLock,
        storageKey: multiKey,
        channelName: multiCh,
        useWebLocks: true,
        now: () => now,
      });

      tabNew1.start();
      expect(await tabNew1.waitForInitialElection()).toBe('standby');
      tabNew2.start();
      expect(await tabNew2.waitForInitialElection()).toBe('standby');
      expect(tabLeader.getState()).toBe('leader');

      // Second challenger closes while drain is still in progress
      tabNew2.dispose();
      await Promise.resolve();

      // Drain finishes -> tabLeader yields and surviving tabNew1 becomes leader
      resolveDrain(true);
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }
      expect(tabLeader.getState()).toBe('standby');
      expect(tabNew1.getState()).toBe('leader');

      tabNew1.dispose();
      tabLeader.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Review P2 — lease fallback must never override a live Web Lock lease, delayed
  // `leader-announce` messages from superseded older tabs must not downgrade a newer lease,
  // voluntary upgrade must wait for `beforeUpgradeYield` to drain, and queued older tabs must
  // defer even when lock grants arrive before async BroadcastChannel delivery.
  // Coverage gap: Split-brain Web Lock vs lease fallback, async BroadcastChannel ordering,
  // cooperative drain, and delayed announcement validation.
  // Minimal failing input: Lease fallback against `webLock: true`; async broadcast with queued
  // older tab; leader with pending `beforeUpgradeYield`; stale `leader-announce` in lease mode.
  // Tier: unit
  it('guards live Web Locks, drains active work before yielding, defers under async broadcasts, and validates announcements against current lease', async () => {
    let now = 50_000;
    const buildOld = 'c8c066b280-1796171874358';
    const buildMid = 'd9e1234567-1796200000000';
    const buildNew = 'a5d7fc2524-1796221527919';

    // 1. Lease fallback never overrides a live Web Lock lease
    const wlStorageKey = 'test_guard_live_weblock_v1';
    const wlChannelName = 'test_guard_live_weblock_ch_v1';
    localStorage.setItem(
      wlStorageKey,
      JSON.stringify({
        tabId: 'live-weblock-leader',
        updatedAt: now,
        hub: true,
        webLock: true,
        buildVersion: buildOld,
        buildAt: 1796171874358,
      }),
    );
    const leaseFallbackNew = new TabConnectionLeader({
      tabId: 'fallback-new',
      buildVersion: buildNew,
      storageKey: wlStorageKey,
      channelName: wlChannelName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
    });
    expect(leaseFallbackNew.start()).toBe('standby');
    expect(leaseFallbackNew.getLeaderTabId()).toBe('live-weblock-leader');
    const wlCh = new BroadcastChannel(wlChannelName);
    wlCh.postMessage({
      type: 'leader-announce',
      tabId: 'live-weblock-leader',
      at: now,
      buildVersion: buildOld,
      buildAt: 1796171874358,
    });
    expect(leaseFallbackNew.getState()).toBe('standby');
    now += 2_500;
    vi.advanceTimersByTime(2_500);
    expect(leaseFallbackNew.getState()).toBe('standby');
    expect(JSON.parse(localStorage.getItem(wlStorageKey) ?? '{}').tabId).toBe('live-weblock-leader');
    wlCh.close();
    leaseFallbackNew.dispose();

    // 2. Delayed `leader-announce` from an older tab cannot make a middle tab overwrite a newer lease
    const staleKey = 'test_stale_announce_v1';
    const staleChName = 'test_stale_announce_ch_v1';
    localStorage.setItem(
      staleKey,
      JSON.stringify({
        tabId: 'newest-leader',
        updatedAt: now,
        hub: true,
        buildVersion: buildNew,
        buildAt: 1796221527919,
      }),
    );
    const tabMid = new TabConnectionLeader({
      tabId: 'mid-standby',
      buildVersion: buildMid,
      storageKey: staleKey,
      channelName: staleChName,
      useWebLocks: false,
      now: () => now,
      isVisible: () => true,
    });
    expect(tabMid.start()).toBe('standby');
    const staleCh = new BroadcastChannel(staleChName);
    staleCh.postMessage({
      type: 'leader-announce',
      tabId: 'superseded-old',
      at: now - 500,
      buildVersion: buildOld,
      buildAt: 1796171874358,
    });
    expect(tabMid.getState()).toBe('standby');
    expect(tabMid.getLeaderTabId()).toBe('newest-leader');
    expect(JSON.parse(localStorage.getItem(staleKey) ?? '{}').tabId).toBe('newest-leader');
    staleCh.close();
    tabMid.dispose();

    // 3. Cooperative drain (`beforeUpgradeYield`) + async BroadcastChannel lock-grant-first deferral
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    // Queued async BroadcastChannel: messages are only delivered when explicitly flushed,
    // reproducing real browser ordering where a queued lock grant runs before broadcast delivery.
    const pendingDeliveries: Array<{ target: AsyncMockChannel; data: unknown }> = [];
    class AsyncMockChannel {
      static channels = new Map<string, Set<AsyncMockChannel>>();
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      constructor(readonly name: string) {
        let set = AsyncMockChannel.channels.get(name);
        if (!set) {
          set = new Set();
          AsyncMockChannel.channels.set(name, set);
        }
        set.add(this);
      }
      postMessage(data: unknown): void {
        for (const peer of AsyncMockChannel.channels.get(this.name) ?? []) {
          if (peer !== this) pendingDeliveries.push({ target: peer, data });
        }
      }
      close(): void {
        AsyncMockChannel.channels.get(this.name)?.delete(this);
      }
    }
    const flushBroadcasts = (filterTarget?: (ch: AsyncMockChannel) => boolean) => {
      const rest: typeof pendingDeliveries = [];
      for (const item of pendingDeliveries.splice(0)) {
        if (!filterTarget || filterTarget(item.target)) {
          item.target.onmessage?.({ data: item.data });
        } else {
          rest.push(item);
        }
      }
      pendingDeliveries.push(...rest);
    };

    const prevBc = globalThis.BroadcastChannel;
    Object.defineProperty(globalThis, 'BroadcastChannel', {
      configurable: true,
      value: AsyncMockChannel,
    });

    try {
      let drainCalls = 0;
      let resolveFirstDrain!: (ready: boolean) => void;
      const asyncKey = 'test_async_drain_v1';
      const asyncLock = 'test-lock-async-drain';
      const asyncCh = 'test_async_drain_ch_v1';

      const tabOld = new TabConnectionLeader({
        tabId: 'async-old-leader',
        buildVersion: buildOld,
        lockName: asyncLock,
        storageKey: asyncKey,
        channelName: asyncCh,
        useWebLocks: true,
        now: () => now,
        beforeUpgradeYield: () => {
          drainCalls += 1;
          if (drainCalls === 1) {
            return new Promise<boolean>((resolve) => {
              resolveFirstDrain = resolve;
            });
          }
          return true;
        },
      });
      const tabQueuedOld = new TabConnectionLeader({
        tabId: 'async-old-queued',
        buildVersion: buildOld,
        lockName: asyncLock,
        storageKey: asyncKey,
        channelName: asyncCh,
        useWebLocks: true,
        now: () => now,
      });
      const tabNew = new TabConnectionLeader({
        tabId: 'async-new-challenger',
        buildVersion: buildNew,
        lockName: asyncLock,
        storageKey: asyncKey,
        channelName: asyncCh,
        useWebLocks: true,
        now: () => now,
      });

      const queuedOldStates: string[] = [];
      tabQueuedOld.onChange((st) => queuedOldStates.push(st));

      tabOld.start();
      expect(await tabOld.waitForInitialElection()).toBe('leader');

      tabQueuedOld.start();
      expect(await tabQueuedOld.waitForInitialElection()).toBe('standby');

      tabNew.start();
      expect(await tabNew.waitForInitialElection()).toBe('standby');

      // Deliver upgrade-request ONLY to tabOld (NOT to tabQueuedOld!) so tabQueuedOld has
      // received zero broadcasts when tabOld releases the lock.
      const tabQueuedOldCh = (tabQueuedOld as unknown as { channel: AsyncMockChannel }).channel;
      flushBroadcasts((ch) => ch !== tabQueuedOldCh);

      // While activeOp is still running (even past 4s), tabOld stays leader and tabNew does NOT
      // trigger pre-rollout handoff because tabOld sent `upgrade-ack`.
      now += 4_000;
      vi.advanceTimersByTime(4_000);
      await Promise.resolve();
      expect(tabOld.getState()).toBe('leader');
      expect(tabNew.getState()).toBe('standby');

      // First drain attempt returns `false` (progressing upload exceeded drain timeout):
      // tabOld postpones yielding instead of aborting the active transfer.
      resolveFirstDrain(false);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
      expect(tabOld.getState()).toBe('leader');
      expect(tabNew.getState()).toBe('standby');

      // On the 1s deferred retry, the upload has finished (`beforeUpgradeYield` returns `true`) ->
      // tabOld yields, tabQueuedOld's lock callback runs BEFORE any broadcast reaches it, reads
      // the synchronous upgrade intent from localStorage, defers without ever becoming leader,
      // and tabNew takes over immediately.
      now += 1_000;
      vi.advanceTimersByTime(1_000);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }

      expect(drainCalls).toBe(2);
      expect(tabOld.getState()).toBe('standby');
      expect(tabQueuedOld.getState()).toBe('standby');
      expect(queuedOldStates).not.toContain('leader');
      expect(tabNew.getState()).toBe('leader');

      tabOld.dispose();
      tabQueuedOld.dispose();
      tabNew.dispose();
    } finally {
      Object.defineProperty(globalThis, 'BroadcastChannel', { configurable: true, value: prevBc });
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  it('honors upgrade intent on storage removal, tightens deferral on yield, and retries after leader suspension', async () => {
    vi.useFakeTimers();
    let now = 1_700_000_200_000;
    const buildOld = 'c8c066b280-1796171874358';
    const buildNew = 'a5d7fc2524-1796221527919';

    // 1. Lease mode: visible older standby receiving `storage` removal event defers to upgrade intent
    const leaseKey = 'test_storage_upgrade_v1';
    const leaseChName = 'test_storage_upgrade_ch_v1';
    const storageHandlers = new Set<(ev: unknown) => void>();
    const origWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        addEventListener: (type: string, fn: (ev: unknown) => void) => {
          if (type === 'storage') storageHandlers.add(fn);
        },
        removeEventListener: (type: string, fn: (ev: unknown) => void) => {
          if (type === 'storage') storageHandlers.delete(fn);
        },
      },
    });
    try {
      localStorage.setItem(
        leaseKey,
        JSON.stringify({
          tabId: 'old-lease-leader',
          updatedAt: now,
          hub: true,
          buildVersion: buildOld,
          buildAt: 1796171874358,
        }),
      );
      const visibleOldStandby = new TabConnectionLeader({
        tabId: 'old-visible-standby',
        buildVersion: buildOld,
        storageKey: leaseKey,
        channelName: leaseChName,
        useWebLocks: false,
        now: () => now,
        isVisible: () => true,
      });
      expect(visibleOldStandby.start()).toBe('standby');

      // Newer challenger writes upgrade intent; incumbent clears its lease and storage event fires first
      localStorage.setItem(
        `${leaseKey}:upgrade`,
        JSON.stringify({
          tabId: 'new-lease-challenger',
          buildVersion: buildNew,
          buildAt: 1796221527919,
          expiresAt: now + 3_000,
        }),
      );
      localStorage.removeItem(leaseKey);
      for (const fn of storageHandlers) fn({ key: leaseKey, newValue: null });
      expect(visibleOldStandby.getState()).toBe('standby');

      // Initial lease election for another older tab (e.g. startup or BFCache restore) also honors
      // the live upgrade intent instead of stealing leadership while the lease is empty.
      const startingOldTab = new TabConnectionLeader({
        tabId: 'old-starting-tab',
        buildVersion: buildOld,
        storageKey: leaseKey,
        channelName: leaseChName,
        useWebLocks: false,
        now: () => now,
        isVisible: () => true,
      });
      expect(startingOldTab.start()).toBe('standby');
      startingOldTab.dispose();
      visibleOldStandby.dispose();
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow });
    }

    // 2. Shorten drain deferral from 20s to 3s once leader yields; recover within ~3.3s if challenger vanishes
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });
    try {
      const ghostKey = 'test_ghost_yield_v1';
      const ghostChName = 'test_ghost_yield_ch_v1';
      const ghostLock = 'test-lock-ghost-yield';
      const oldWithDrain = new TabConnectionLeader({
        tabId: 'old-drain-leader',
        buildVersion: buildOld,
        storageKey: ghostKey,
        channelName: ghostChName,
        lockName: ghostLock,
        useWebLocks: true,
        now: () => now,
        beforeUpgradeYield: () => true,
      });
      oldWithDrain.start();
      expect(await oldWithDrain.waitForInitialElection()).toBe('leader');

      // Challenger sends upgrade-request then disappears without broadcasting `release` or taking the lock
      const ghostCh = new BroadcastChannel(ghostChName);
      ghostCh.postMessage({
        type: 'upgrade-request',
        tabId: 'vanished-challenger',
        buildVersion: buildNew,
        buildAt: 1796221527919,
        at: now,
        usingWebLocks: true,
      });
      await Promise.resolve();
      expect(oldWithDrain.getState()).toBe('standby');
      const storedIntent = JSON.parse(localStorage.getItem(`${ghostKey}:upgrade`) ?? '{}') as {
        expiresAt?: number;
      };
      expect((storedIntent.expiresAt ?? 0) - now).toBeLessThanOrEqual(3_000);

      // Requeue after 250ms defers until the tightened 3s window expires (~3.01s), then recovers leadership
      now += 250;
      vi.advanceTimersByTime(250);
      await Promise.resolve();
      expect(oldWithDrain.getState()).toBe('standby');

      now += 2_800;
      vi.advanceTimersByTime(2_800);
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
      expect(oldWithDrain.getState()).toBe('leader');
      ghostCh.close();
      oldWithDrain.dispose();

      // 3. Suspended leader drops handoff when 20s drain window expires -> challenger retries and wins
      let drainCount = 0;
      let resolveSuspendedDrain!: (ready: boolean) => void;
      const retryKey = 'test_retry_upgrade_v1';
      const retryChName = 'test_retry_upgrade_ch_v1';
      const retryLock = 'test-lock-retry-upgrade';
      const suspendedOld = new TabConnectionLeader({
        tabId: 'suspended-old-leader',
        buildVersion: buildOld,
        storageKey: retryKey,
        channelName: retryChName,
        lockName: retryLock,
        useWebLocks: true,
        now: () => now,
        beforeUpgradeYield: () => {
          drainCount += 1;
          if (drainCount === 1) {
            return new Promise<boolean>((resolve) => {
              resolveSuspendedDrain = resolve;
            });
          }
          return true;
        },
      });
      const retryNew = new TabConnectionLeader({
        tabId: 'retry-new-challenger',
        buildVersion: buildNew,
        storageKey: retryKey,
        channelName: retryChName,
        lockName: retryLock,
        useWebLocks: true,
        now: () => now,
      });
      suspendedOld.start();
      expect(await suspendedOld.waitForInitialElection()).toBe('leader');
      retryNew.start();
      expect(await retryNew.waitForInitialElection()).toBe('standby');
      expect(drainCount).toBe(1);

      // Simulate leader suspension past the 20s challenger record expiry BEFORE its drain resolves
      now += 21_000;
      resolveSuspendedDrain(true);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
      // First finishYield saw expired challenger record and stayed leader
      expect(suspendedOld.getState()).toBe('leader');
      expect(retryNew.getState()).toBe('standby');

      // Challenger's 20s watchdog timer fires, re-sends upgrade-request, and leader hands off cleanly
      vi.advanceTimersByTime(20_000);
      for (let i = 0; i < 10; i += 1) {
        await Promise.resolve();
      }
      expect(drainCount).toBe(2);
      expect(suspendedOld.getState()).toBe('standby');
      expect(retryNew.getState()).toBe('leader');

      suspendedOld.dispose();
      retryNew.dispose();

      // 4. Vanished challenger during a long drain (>20s) expires naturally instead of renewing
      // itself on every failed drain retry, so the incumbent stays leader when work finishes.
      let busy = true;
      const expireKey = 'test_expire_vanished_drain_v1';
      const expireChName = 'test_expire_vanished_drain_ch_v1';
      const expireLock = 'test-lock-expire-vanished-drain';
      const busyLeader = new TabConnectionLeader({
        tabId: 'busy-old-leader',
        buildVersion: buildOld,
        storageKey: expireKey,
        channelName: expireChName,
        lockName: expireLock,
        useWebLocks: true,
        now: () => now,
        beforeUpgradeYield: () => !busy,
      });
      busyLeader.start();
      expect(await busyLeader.waitForInitialElection()).toBe('leader');

      const vanishedCh = new BroadcastChannel(expireChName);
      vanishedCh.postMessage({
        type: 'upgrade-request',
        tabId: 'crashed-newer-tab',
        buildVersion: buildNew,
        buildAt: 1796221527919,
        at: now,
        usingWebLocks: true,
      });
      // Advance 25 seconds (1s drain retries) with no renewal from the vanished challenger
      for (let sec = 0; sec < 25; sec += 1) {
        now += 1_000;
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
      }
      busy = false;
      now += 2_000;
      vi.advanceTimersByTime(2_000);
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
      }
      expect(busyLeader.getState()).toBe('leader');
      vanishedCh.close();
      busyLeader.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  // Basis: Under Nara's Thin Shell architecture, a UI-only deploy produces a newer timestamped
  // `buildVersion` with the exact same `runtimeVersion`. Yielding leadership in that case would
  // needlessly disconnect Agent-Net/WebSocket; leadership should only hand off when `runtimeVersion`
  // actually changes.
  // Coverage gap: Prior tests only compared `buildVersion` timestamps without `runtimeVersion`.
  // Minimal failing input: Leader on `(t1, rt-v1)` + newer tab on `(t2, rt-v1)` must stay sticky,
  // while a third tab on `(t3, rt-v2)` triggers cooperative upgrade.
  // Tier: unit
  it('skips leader handoff on UI-only deploys with identical runtimeVersion and yields when runtimeVersion changes', async () => {
    const now = 60_000;
    const fakeLocks = createFakeLockManager();
    const origLocks = (navigator as Navigator & { locks?: LockManager }).locks;
    Object.defineProperty(navigator, 'locks', { configurable: true, value: fakeLocks });

    try {
      const storageKey = 'test_runtime_version_sticky_v1';
      const lockName = 'test-lock-runtime-version-sticky';
      const channelName = 'test_runtime_version_sticky_ch_v1';

      const tabLeader = new TabConnectionLeader({
        tabId: 'rt-leader',
        buildVersion: 'aaaaaaaaaa-1796200000000',
        runtimeVersion: 'rt-hash-same',
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      const tabUiOnlyNewer = new TabConnectionLeader({
        tabId: 'rt-ui-only',
        buildVersion: 'bbbbbbbbbb-1796200050000',
        runtimeVersion: 'rt-hash-same',
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });
      const tabRuntimeNewer = new TabConnectionLeader({
        tabId: 'rt-runtime-new',
        buildVersion: 'cccccccccc-1796200100000',
        runtimeVersion: 'rt-hash-next',
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });

      tabLeader.start();
      expect(await tabLeader.waitForInitialElection()).toBe('leader');

      // UI-only newer tab has identical runtimeVersion -> leader stays sticky with zero disconnect
      tabUiOnlyNewer.start();
      expect(await tabUiOnlyNewer.waitForInitialElection()).toBe('standby');
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
      expect(tabLeader.getState()).toBe('leader');
      expect(tabUiOnlyNewer.getState()).toBe('standby');

      // Runtime-changed newer tab joins -> leader yields cleanly and tabRuntimeNewer takes over
      tabRuntimeNewer.start();
      await tabRuntimeNewer.waitForInitialElection();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(tabRuntimeNewer.getState()).toBe('leader');
      expect(tabLeader.getState()).toBe('standby');

      tabUiOnlyNewer.dispose();
      tabRuntimeNewer.dispose();
      tabLeader.dispose();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });

  it('triggers cooperative upgrade handoff on demand via requestUpgradeHandoff', async () => {
    vi.useFakeTimers();
    const origLocks = navigator.locks;
    let now = 1_796_200_500_000;
    const lockName = 'nara_test_req_handoff_lock';
    const storageKey = 'nara_test_req_handoff_lease';
    const channelName = 'nara_test_req_handoff_chan';
    let allowYield = false;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: createFakeLockManager(),
    });
    try {
      const tabOld = new TabConnectionLeader({
        tabId: 'handoff-old',
        buildVersion: 'aaaaaaaaaa-1796200000000',
        runtimeVersion: 'rt-old',
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
        beforeUpgradeYield: () => allowYield,
      });
      const tabNew = new TabConnectionLeader({
        tabId: 'handoff-new',
        buildVersion: 'bbbbbbbbbb-1796200100000',
        runtimeVersion: 'rt-new',
        lockName,
        storageKey,
        channelName,
        useWebLocks: true,
        now: () => now,
      });

      tabOld.start();
      expect(await tabOld.waitForInitialElection()).toBe('leader');

      tabNew.start();
      expect(await tabNew.waitForInitialElection()).toBe('standby');
      await vi.advanceTimersByTimeAsync(1_200);
      expect(tabOld.getState()).toBe('leader');

      allowYield = true;
      now += 25_000;
      await vi.advanceTimersByTimeAsync(1_200);
      tabNew.requestUpgradeHandoff();
      await vi.advanceTimersByTimeAsync(1_200);
      expect(tabNew.getState()).toBe('leader');
      expect(tabOld.getState()).toBe('standby');

      tabNew.dispose();
      tabOld.dispose();
    } finally {
      vi.useRealTimers();
      Object.defineProperty(navigator, 'locks', { configurable: true, value: origLocks });
    }
  });
});
