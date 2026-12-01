import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabConnectionLeader } from './tabLeader';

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
});
