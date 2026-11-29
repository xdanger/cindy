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

  it('hands off leadership cleanly when a second visible tab opens and reclaims on close or explicit claim', () => {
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

    // Tab B opens in foreground -> claims leadership, Tab A gracefully yields to standby
    now = 2000;
    expect(tabB.start()).toBe('leader');
    expect(tabA.getState()).toBe('standby');
    expect(statesA).toEqual(['leader', 'standby']);
    expect(statesB).toEqual(['leader']);

    // User switches to Tab A and clicks "Use here" -> Tab A reclaims, Tab B yields
    now = 3000;
    tabA.claim();
    expect(tabA.getState()).toBe('leader');
    expect(tabB.getState()).toBe('standby');

    // Tab A closes -> releases lease, visible Tab B automatically takes over
    now = 4000;
    tabA.dispose();
    expect(tabB.getState()).toBe('leader');

    tabB.dispose();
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

  it('promotes a visible standby tab once a crashed leader lease expires without release', () => {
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
    expect(tabB.start()).toBe('leader');
    expect(tabA.getState()).toBe('standby');

    // Simulate Tab B crashing abruptly without calling release() or clearing its lease:
    // stop Tab B's internal heartbeat while leaving its stale lease in localStorage.
    (tabB as unknown as { stopHeartbeat: () => void }).stopHeartbeat();

    // Advance past lease TTL (8000ms) and trigger Tab A's standby lease check
    now = 11_000;
    vi.advanceTimersByTime(2500);
    expect(tabA.getState()).toBe('leader');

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
});
