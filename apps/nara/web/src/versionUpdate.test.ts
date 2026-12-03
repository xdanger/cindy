import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_RELOAD_MIN_INTERVAL_MS,
  AUTO_RELOAD_ON_UPDATE_KEY,
  AUTO_RELOAD_PREWARM_RETRY_BASE_MS,
  IDLE_AUTO_RELOAD_MS,
  NARA_VERSION_HEADER,
  PREWARM_STALL_TIMEOUT_MS,
  PREWARM_TIMEOUT_MS,
  UPDATE_LAST_AUTO_RELOAD_KEY,
  UPDATE_LAST_RELOAD_KEY,
  VERSION_POLL_INTERVAL_MS,
  createIdleReloadScheduler,
  createVersionUpdateController,
  extractAssetUrlsFromHtml,
  installVersionHeaderObserver,
  prewarmLatestAssets,
  readAutoReloadOnUpdate,
  resetObservedServerVersion,
  writeAutoReloadOnUpdate,
} from './versionUpdate';

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

describe('versionUpdate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('extracts only safe same-origin Vite /assets JS and CSS URLs from index HTML', () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <link rel="stylesheet" href="/assets/index-abc123.css" />
          <link rel="stylesheet" href="https://evil.example/assets/fake.css" />
          <script type="module" src="/assets/index-def456.js"></script>
          <script src="/assets/../secret.js"></script>
        </head>
      </html>
    `;
    expect(extractAssetUrlsFromHtml(html)).toEqual([
      '/assets/index-abc123.css',
      '/assets/index-def456.js',
    ]);
  });

  it('pre-warms index HTML and extracted assets into browser cache before reload', async () => {
    const calls: Array<{ url: string; cache?: RequestCache }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, cache: init?.cache });
      if (url === '/') {
        return new Response(
          '<link rel="stylesheet" href="/assets/app-1.css"><script type="module" src="/assets/app-1.js"></script>',
          { status: 200 },
        );
      }
      return new Response('', { status: 200 });
    }) as unknown as typeof fetch;

    const ok = await prewarmLatestAssets(fetchMock);
    expect(ok).toBe(true);
    expect(calls).toEqual([
      { url: '/', cache: 'no-cache' },
      { url: '/assets/app-1.css', cache: 'default' },
      { url: '/assets/app-1.js', cache: 'default' },
    ]);
  });

  it('auto-reloads after continuous idle only when update is pending, app is not busy, and minInterval allows', () => {
    let nowMs = 10_000_000;
    let busy = true;
    let pending = true;
    let lastReload: number | null = null;
    const reloads: string[] = [];

    const scheduler = createIdleReloadScheduler({
      idleMs: 15 * 60 * 1000,
      longAbsenceMs: 30 * 60 * 1000,
      minIntervalMs: 4 * 60 * 60 * 1000,
      now: () => nowMs,
      isVisible: () => true,
      isBusy: () => busy,
      isUpdatePending: () => pending,
      lastReloadAt: () => lastReload,
      checkForUpdate: async () => pending,
      onReload: (reason) => {
        reloads.push(reason);
        lastReload = nowMs;
      },
    });

    // Busy at 15m -> must NOT reload
    nowMs += 15 * 60 * 1000;
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(reloads).toEqual([]);

    // Become idle and wait another 15m -> reloads with reason 'idle'
    busy = false;
    nowMs += 15 * 60 * 1000;
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(reloads).toEqual(['idle']);

    // Activity + another 15m within 4h minInterval -> must NOT loop
    scheduler.activity();
    nowMs += 15 * 60 * 1000;
    vi.advanceTimersByTime(15 * 60 * 1000);
    expect(reloads).toEqual(['idle']);

    scheduler.dispose();
  });

  it('checks for updates and reloads when returning from a long background absence', async () => {
    let nowMs = 50_000_000;
    let visible = true;
    let pending = false;
    const reloads: string[] = [];
    const checkForUpdate = vi.fn(async () => {
      pending = true;
      return true;
    });

    const scheduler = createIdleReloadScheduler({
      idleMs: 15 * 60 * 1000,
      longAbsenceMs: 30 * 60 * 1000,
      minIntervalMs: 4 * 60 * 60 * 1000,
      now: () => nowMs,
      isVisible: () => visible,
      isBusy: () => false,
      isUpdatePending: () => pending,
      lastReloadAt: () => null,
      checkForUpdate,
      onReload: (reason) => reloads.push(reason),
    });

    visible = false;
    scheduler.visibilityChanged();

    nowMs += 31 * 60 * 1000;
    visible = true;
    scheduler.visibilityChanged();

    await vi.runAllTimersAsync();
    expect(checkForUpdate).toHaveBeenCalledTimes(1);
    expect(reloads).toEqual(['return']);
    scheduler.dispose();
  });

  it('shows update notice immediately without cooldown across consecutive releases, pre-warms assets, and waits 320ms visual delay before reload', async () => {
    let nowMs = 100_000_000;
    const storage = createMemoryStorage({
      // Legacy cooldown key and recent reload timestamp must never suppress the visible update notice.
      nara_update_notice_last_shown_at_v1: String(nowMs - 60_000),
      [UPDATE_LAST_RELOAD_KEY]: String(nowMs - 60_000),
    });

    let remoteVersion = 'build-v2';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: remoteVersion }), { status: 200 });
      }
      if (url === '/') {
        return new Response(`<script type="module" src="/assets/new-${remoteVersion}.js"></script>`, { status: 200 });
      }
      return new Response('console.log(2)', { status: 200 });
    }) as unknown as typeof fetch;

    const reloadFn = vi.fn();
    const states: Array<{ noticeVisible: boolean; updating: boolean; prewarmed: boolean }> = [];

    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage,
      reloadFn,
      now: () => nowMs,
      isBusy: () => true,
      onStateChange: (s) =>
        states.push({
          noticeVisible: s.noticeVisible,
          updating: s.updating,
          prewarmed: s.prewarmed,
        }),
    });

    const detected = await controller.checkNow();
    expect(detected).toBe(true);
    // Let background pre-warm microtasks settle.
    await vi.advanceTimersByTimeAsync(0);
    // Notice is visible immediately with zero cooldown wait.
    expect(controller.getState().updateAvailable).toBe(true);
    expect(controller.getState().noticeVisible).toBe(true);
    expect(controller.getState().prewarmed).toBe(true);
    expect(controller.getState().autoReloadEnabled).toBe(false);

    // Trigger manual reload -> enters updating state immediately, calls reloadFn after 320ms.
    const reloadPromise = controller.triggerReload();
    expect(controller.getState().updating).toBe(true);
    expect(reloadFn).not.toHaveBeenCalled();

    vi.advanceTimersByTime(320);
    await reloadPromise;
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(storage.getItem(UPDATE_LAST_RELOAD_KEY)).toBe(String(nowMs));
    expect(states.some((s) => s.updating)).toBe(true);
    controller.dispose();

    // A subsequent release arriving minutes later still shows the notice immediately.
    nowMs += 5 * 60 * 1000;
    remoteVersion = 'build-v3';
    const nextController = createVersionUpdateController({
      currentVersion: 'build-v2',
      fetchImpl: fetchMock,
      storage,
      reloadFn,
      now: () => nowMs,
      isBusy: () => true,
      onStateChange: () => {},
    });
    expect(await nextController.checkNow()).toBe(true);
    expect(nextController.getState().updateAvailable).toBe(true);
    expect(nextController.getState().noticeVisible).toBe(true);

    nextController.dispose();
  });

  it('returns false from prewarmLatestAssets when any asset fails HTTP download', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/') {
        return new Response(
          '<link rel="stylesheet" href="/assets/a.css"><script type="module" src="/assets/b.js"></script>',
          { status: 200 },
        );
      }
      if (url === '/assets/a.css') return new Response('body{}', { status: 200 });
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    expect(await prewarmLatestAssets(fetchMock)).toBe(false);
  });

  // Basis: Opt-in auto-reload setting must default to OFF so Nara never reloads unexpectedly without user consent.
  // Coverage gap: Previously unattended auto-reload was always enabled without an opt-in preference gate.
  // Minimal failing input: Fresh storage + new version + prolonged idle/long-absence return while not busy.
  // Tier: unit (pure in-memory scheduler & controller logic, zero DOM/network).
  it('defaults auto-reload to opt-out and never auto-reloads on idle or long-absence return until enabled', async () => {
    let nowMs = 150_000_000;
    const storage = createMemoryStorage();
    expect(readAutoReloadOnUpdate(storage)).toBe(false);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      if (url === '/') {
        return new Response('<script type="module" src="/assets/new-v2.js"></script>', { status: 200 });
      }
      return new Response('console.log(2)', { status: 200 });
    }) as unknown as typeof fetch;

    const reloadFn = vi.fn();
    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage,
      reloadFn,
      now: () => nowMs,
      isBusy: () => false,
      onStateChange: () => {},
    });

    expect(controller.getState().autoReloadEnabled).toBe(false);
    await controller.checkNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.getState().noticeVisible).toBe(true);
    expect(controller.getState().prewarmed).toBe(true);

    // Stay idle for 1 hour -> must NOT auto-reload while opted out.
    nowMs += 60 * 60 * 1000;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(reloadFn).not.toHaveBeenCalled();

    // Scheduler also suppresses long-absence return reload when disabled.
    let visible = true;
    const returnReloads: string[] = [];
    const scheduler = createIdleReloadScheduler({
      idleMs: IDLE_AUTO_RELOAD_MS,
      longAbsenceMs: 30 * 60 * 1000,
      minIntervalMs: null,
      now: () => nowMs,
      isEnabled: () => false,
      isVisible: () => visible,
      isBusy: () => false,
      isUpdatePending: () => true,
      lastReloadAt: () => null,
      checkForUpdate: async () => true,
      onReload: (reason) => returnReloads.push(reason),
    });
    visible = false;
    scheduler.visibilityChanged();
    nowMs += 45 * 60 * 1000;
    visible = true;
    scheduler.visibilityChanged();
    await vi.advanceTimersByTimeAsync(0);
    expect(returnReloads).toEqual([]);

    scheduler.dispose();
    controller.dispose();
  });

  // Basis: Toggling opt-in auto-reload in Settings persists the preference and immediately arms/disarms pending updates.
  // Coverage gap: Enabling auto-reload while an update is already pending and Settings modal is open (`isBusy: true`)
  // must wait until the modal closes, then reload cleanly; disabling mid-prewarm must cancel reload even when prewarm succeeds.
  // Minimal failing input: Update already detected -> toggle ON while busy -> close modal (busy=false) -> reload;
  // and update detected -> opt-in ON -> toggle OFF mid-prewarm -> prewarm completes with prewarmed=true -> no reload.
  // Tier: unit (in-memory storage + fake timers).
  it('persists opt-in toggle, waits until Settings/busy clears when enabled on a pending update, and aborts if disabled mid-prewarm', async () => {
    let nowMs = 180_000_000;
    let busy = true; // e.g., Settings modal is open
    const storage = createMemoryStorage();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      if (url === '/') {
        return new Response('<script type="module" src="/assets/v2.js"></script>', { status: 200 });
      }
      return new Response('console.log(2)', { status: 200 });
    }) as unknown as typeof fetch;

    const reloadFn = vi.fn();
    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage,
      reloadFn,
      now: () => nowMs,
      isBusy: () => busy,
      onStateChange: () => {},
    });

    await controller.checkNow();
    await vi.advanceTimersByTimeAsync(0);

    // User enables auto-reload in Settings while modal is open (busy === true)
    controller.setAutoReloadEnabled(true);
    expect(controller.getState().autoReloadEnabled).toBe(true);
    expect(storage.getItem(AUTO_RELOAD_ON_UPDATE_KEY)).toBe('1');
    expect(readAutoReloadOnUpdate(storage)).toBe(true);

    nowMs += IDLE_AUTO_RELOAD_MS;
    await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
    expect(reloadFn).not.toHaveBeenCalled();

    // User closes Settings (busy === false) -> auto-reloads after idle grace window
    busy = false;
    nowMs += IDLE_AUTO_RELOAD_MS;
    await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(storage.getItem(UPDATE_LAST_AUTO_RELOAD_KEY)).toContain('build-v2');
    controller.dispose();

    // Second controller: disabling mid-prewarm aborts the pending auto-reload even when prewarm succeeds
    let resolveIndex!: (res: Response) => void;
    const slowFetch = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return Promise.resolve(new Response(JSON.stringify({ version: 'build-v3' }), { status: 200 }));
      }
      if (url === '/') {
        return new Promise<Response>((resolve) => {
          resolveIndex = resolve;
        });
      }
      return Promise.resolve(new Response('console.log(3)', { status: 200 }));
    }) as unknown as typeof fetch;

    const reloadFn2 = vi.fn();
    const storage2 = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' });
    const controller2 = createVersionUpdateController({
      currentVersion: 'build-v2',
      fetchImpl: slowFetch,
      storage: storage2,
      reloadFn: reloadFn2,
      now: () => nowMs,
      isBusy: () => false,
      onStateChange: () => {},
    });

    nowMs += IDLE_AUTO_RELOAD_MS;
    vi.advanceTimersByTime(IDLE_AUTO_RELOAD_MS);
    await controller2.checkNow();
    vi.advanceTimersByTime(0);

    // User toggles OFF before prewarm finishes, then prewarm completes cleanly
    controller2.setAutoReloadEnabled(false);
    expect(storage2.getItem(AUTO_RELOAD_ON_UPDATE_KEY)).toBeNull();
    resolveIndex(new Response('<script type="module" src="/assets/v3.js"></script>', { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller2.getState().prewarmed).toBe(true);
    expect(reloadFn2).not.toHaveBeenCalled();
    expect(controller2.getState().updating).toBe(false);

    // writeAutoReloadOnUpdate fallback works even without removeItem
    const minimalStore = new Map<string, string>();
    const minimalStorage = {
      getItem: (k: string) => minimalStore.get(k) ?? null,
      setItem: (k: string, v: string) => {
        minimalStore.set(k, v);
      },
    };
    writeAutoReloadOnUpdate(true, minimalStorage);
    expect(readAutoReloadOnUpdate(minimalStorage)).toBe(true);
    writeAutoReloadOnUpdate(false, minimalStorage);
    expect(readAutoReloadOnUpdate(minimalStorage)).toBe(false);

    controller2.dispose();
  });

  it('re-arms an already-idle visible tab when opted in and aborts auto-reload if user becomes busy mid-prewarm', async () => {
    let nowMs = 200_000_000;
    let busy = false;
    let resolveIndex!: (res: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return Promise.resolve(new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 }));
      }
      if (url === '/') {
        return new Promise<Response>((resolve) => {
          resolveIndex = resolve;
        });
      }
      return Promise.resolve(new Response('console.log(2)', { status: 200 }));
    }) as unknown as typeof fetch;

    const reloadFn = vi.fn();
    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage: createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' }),
      reloadFn,
      now: () => nowMs,
      isBusy: () => busy,
      onStateChange: () => {},
    });

    // Tab stays visible and idle BEFORE any update ships.
    nowMs += IDLE_AUTO_RELOAD_MS * 2;
    vi.advanceTimersByTime(IDLE_AUTO_RELOAD_MS * 2);
    expect(reloadFn).not.toHaveBeenCalled();

    // Now an update is detected; the already-idle scheduler wakes up immediately.
    await controller.checkNow();
    vi.advanceTimersByTime(0);

    // User begins typing / attaching a file while prewarm is still slow, then prewarm succeeds!
    busy = true;
    resolveIndex(new Response('<script type="module" src="/assets/v2.js"></script>', { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);

    // Prewarm finished, yet auto-reload MUST abort instead of discarding the new draft.
    expect(controller.getState().prewarmed).toBe(true);
    expect(reloadFn).not.toHaveBeenCalled();
    expect(controller.getState().updating).toBe(false);

    controller.dispose();
  });

  // Basis: Prevent reload loops on stale HTML while allowing rapid consecutive valid deploys (and cross-tab v3 broadcasts) to auto-reload.
  // Coverage gap: A stale 4-hour timer for v2 must be recalculated if another tab broadcasts v3.
  // Minimal failing input: v2 blocked by 4h same-version cooldown, then sibling tab broadcasts v3 after minInterval.
  // Tier: unit (in-memory storage + fake BroadcastChannel + fake timers).
  it('blocks same-version auto-reload loops while recalculating deadline for newer releases', async () => {
    let nowMs = 250_000_000;
    const storage = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' });
    let remoteVersion = 'build-v2';

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: remoteVersion }), { status: 200 });
      }
      if (url === '/') {
        return new Response(`<script type="module" src="/assets/${remoteVersion}.js"></script>`, { status: 200 });
      }
      return new Response('console.log(1)', { status: 200 });
    }) as unknown as typeof fetch;

    // 1. First build (v1 -> v2) auto-reloads cleanly.
    const reload1 = vi.fn();
    const c1 = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage,
      reloadFn: reload1,
      now: () => nowMs,
      isBusy: () => false,
      onStateChange: () => {},
    });
    await c1.checkNow();
    nowMs += IDLE_AUTO_RELOAD_MS;
    await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
    expect(reload1).toHaveBeenCalledTimes(1);
    c1.dispose();

    // 2. Stale CDN HTML still boots build-v1 while /version.json returns build-v2 -> blocked by 4h cooldown.
    // Then a sibling tab broadcasts build-v3 -> controller MUST recalculate the timer and reload promptly!
    const channels: Array<{ onmessage: ((ev: MessageEvent) => void) | null }> = [];
    const origBC = globalThis.BroadcastChannel;
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor() {
        channels.push(this);
      }
      postMessage() {}
      close() {}
    }
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

    try {
      nowMs += AUTO_RELOAD_MIN_INTERVAL_MS * 2;
      const reload2 = vi.fn();
      const c2 = createVersionUpdateController({
        currentVersion: 'build-v1',
        fetchImpl: fetchMock,
        storage,
        reloadFn: reload2,
        now: () => nowMs,
        isBusy: () => false,
        onStateChange: () => {},
      });
      await c2.checkNow();
      nowMs += IDLE_AUTO_RELOAD_MS * 2;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS * 2);
      expect(c2.getState().noticeVisible).toBe(true);
      expect(reload2).not.toHaveBeenCalled();

      // Sibling tab announces distinct newer release build-v3 while v2's 4h cooldown timer is active
      remoteVersion = 'build-v3';
      channels[0]?.onmessage?.({ data: { type: 'update-available', version: 'build-v3' } } as MessageEvent);
      await vi.advanceTimersByTimeAsync(0);
      expect(c2.getState().latestVersion).toBe('build-v3');
      expect(reload2).toHaveBeenCalledTimes(1);
      c2.dispose();

      // 3. Even WITHOUT a sibling BroadcastChannel, regular manifest polling keeps running during
      // same-version cooldown so a solo tab discovers build-v4 on the next 5-minute poll.
      nowMs += AUTO_RELOAD_MIN_INTERVAL_MS * 2;
      const reload3 = vi.fn();
      const c3 = createVersionUpdateController({
        currentVersion: 'build-v2',
        fetchImpl: fetchMock,
        storage,
        reloadFn: reload3,
        now: () => nowMs,
        isBusy: () => false,
        onStateChange: () => {},
      });
      await c3.checkNow();
      nowMs += IDLE_AUTO_RELOAD_MS * 2;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS * 2);
      expect(reload3).not.toHaveBeenCalled();

      remoteVersion = 'build-v4';
      nowMs += VERSION_POLL_INTERVAL_MS;
      await vi.advanceTimersByTimeAsync(VERSION_POLL_INTERVAL_MS);
      expect(c3.getState().latestVersion).toBe('build-v4');
      expect(reload3).toHaveBeenCalledTimes(1);
      c3.dispose();
    } finally {
      vi.stubGlobal('BroadcastChannel', origBC);
    }
  });

  // Basis: Server-channel retry guidance — backoff must hold across tab switches and recover from stalled prewarm downloads.
  // Coverage gap: Hiding/showing a tab previously reset the backoff timer to 10s, and a stalled prewarm Promise blocked retries indefinitely.
  // Minimal failing input: (a) 503 prewarm failure -> hide & show tab -> must not retry before 60s backoff;
  // (b) first `/` fetch stalls -> aborts at PREWARM_ABORT_TIMEOUT_MS -> next retry makes fresh fetch and reloads.
  // Tier: unit (in-memory storage + fake timers).
  it('backs off failed prewarms across tab switches and recovers from stalled prewarm downloads', async () => {
    let nowMs = 300_000_000;
    const storage = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' });
    let indexFetches = 0;
    let mode: 'fail' | 'stall' | 'ok' = 'fail';

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      if (url === '/') {
        indexFetches += 1;
        if (mode === 'fail') return new Response('Service Unavailable', { status: 503 });
        if (mode === 'stall') return new Promise<Response>(() => {});
        return new Response('<script type="module" src="/assets/v2.js"></script>', { status: 200 });
      }
      return new Response('console.log(2)', { status: 200 });
    }) as unknown as typeof fetch;

    const reloadFn = vi.fn();
    const updatingSeen: boolean[] = [];
    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage,
      reloadFn,
      now: () => nowMs,
      isBusy: () => false,
      onStateChange: (s) => updatingSeen.push(s.updating),
    });

    await controller.checkNow();
    nowMs += IDLE_AUTO_RELOAD_MS;
    await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);

    expect(reloadFn).not.toHaveBeenCalled();
    expect(controller.getState().updating).toBe(false);
    expect(updatingSeen.every((v) => v === false)).toBe(true);
    expect(storage.getItem(UPDATE_LAST_RELOAD_KEY)).toBeNull();
    expect(storage.getItem(UPDATE_LAST_AUTO_RELOAD_KEY)).toBeNull();

    // Preserves backoff across tab hide/show switches
    let visible = true;
    const backoffReloads: string[] = [];
    const backoffUntil = nowMs + AUTO_RELOAD_PREWARM_RETRY_BASE_MS;
    const sched = createIdleReloadScheduler({
      idleMs: IDLE_AUTO_RELOAD_MS,
      longAbsenceMs: 30 * 60 * 1000,
      minIntervalMs: null,
      now: () => nowMs,
      isEnabled: () => true,
      isVisible: () => visible,
      isBusy: () => false,
      isUpdatePending: () => true,
      lastReloadAt: () => null,
      getCooldownRemainingMs: () => Math.max(0, backoffUntil - nowMs),
      checkForUpdate: async () => true,
      onReload: (reason) => backoffReloads.push(reason),
    });
    visible = false;
    sched.visibilityChanged();
    nowMs += 2_000;
    visible = true;
    sched.visibilityChanged();
    nowMs += IDLE_AUTO_RELOAD_MS * 2;
    vi.advanceTimersByTime(IDLE_AUTO_RELOAD_MS * 2);
    expect(backoffReloads).toEqual([]);
    sched.dispose();

    // Must back off for at least AUTO_RELOAD_PREWARM_RETRY_BASE_MS before retrying
    const fetchesAfterFirstAttempt = indexFetches;
    nowMs += IDLE_AUTO_RELOAD_MS;
    await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
    expect(indexFetches).toBe(fetchesAfterFirstAttempt);

    // Next attempt stalls forever -> must abort on PREWARM_STALL_TIMEOUT_MS so subsequent retry recovers
    mode = 'stall';
    nowMs += AUTO_RELOAD_PREWARM_RETRY_BASE_MS;
    await vi.advanceTimersByTimeAsync(AUTO_RELOAD_PREWARM_RETRY_BASE_MS);
    const fetchesAfterStall = indexFetches;
    expect(fetchesAfterStall).toBe(fetchesAfterFirstAttempt + 1);
    expect(reloadFn).not.toHaveBeenCalled();

    // Advance past stall deadline + 2x backoff -> fresh fetch succeeds and reloads!
    mode = 'ok';
    const recoveryAdvance = PREWARM_STALL_TIMEOUT_MS + AUTO_RELOAD_PREWARM_RETRY_BASE_MS * 2;
    nowMs += recoveryAdvance;
    await vi.advanceTimersByTimeAsync(recoveryAdvance);
    expect(indexFetches).toBeGreaterThan(fetchesAfterStall);
    expect(reloadFn).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  // Basis: Protect offline tabs from broken route reloads, preserve slow streaming prewarms, keep
  // stale storage events from overriding newer local toggles, and honor backoff on duplicate broadcasts
  // and online reconnects.
  // Coverage gap: Prior tests did not cover offline-after-prewarm, slow chunked transfers exceeding
  // stall timeout in total duration, stale StorageEvent ordering, or duplicate broadcasts during backoff.
  // Minimal failing input: (1) prewarmed + offline; (2) chunked asset streaming over 15s;
  // (3) stale storage event with newValue=null while storage='1'; (4) duplicate BC during 503 backoff + online recovery.
  // Tier: unit (in-memory fakes + fake timers).
  it('defers reload while offline, preserves slow streaming prewarms, re-reads storage on events, and honors backoff on duplicate broadcasts', async () => {
    // 1. Slow streaming asset that emits chunks every 4s for 12s (> 10s stall timeout total) completes cleanly
    const encoder = new TextEncoder();
    const slowStreamFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/') {
        return new Response('<script type="module" src="/assets/big.js"></script>', { status: 200 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          setTimeout(() => ctrl.enqueue(encoder.encode('a')), 4_000);
          setTimeout(() => ctrl.enqueue(encoder.encode('b')), 8_000);
          setTimeout(() => {
            ctrl.enqueue(encoder.encode('c'));
            ctrl.close();
          }, 12_000);
        },
      });
      return new Response(stream, { status: 200 });
    }) as unknown as typeof fetch;

    const ac = new AbortController();
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => ac.abort(), PREWARM_STALL_TIMEOUT_MS);
    };
    armStall();
    const slowPrewarmPromise = prewarmLatestAssets(slowStreamFetch, '/', {
      signal: ac.signal,
      onProgress: armStall,
    });
    await vi.advanceTimersByTimeAsync(12_000);
    if (stallTimer) clearTimeout(stallTimer);
    expect(await slowPrewarmPromise).toBe(true);

    // 2. Offline-after-prewarm defers reload until reconnect; stale storage event does not flip off local opt-in
    let nowMs = 400_000_000;
    let online = true;
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeWindow = {
      localStorage: createMemoryStorage(),
      addEventListener: (type: string, fn: (ev: Event) => void) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev: Event) => void) => {
        listeners.get(type)?.delete(fn);
      },
      location: { reload: vi.fn() },
    };
    const origWindow = globalThis.window;
    const origBC = globalThis.BroadcastChannel;
    const bcList: Array<{ onmessage: ((ev: MessageEvent) => void) | null }> = [];
    class FakeBC {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor() {
        bcList.push(this);
      }
      postMessage() {}
      close() {}
    }
    vi.stubGlobal('window', fakeWindow);
    vi.stubGlobal('BroadcastChannel', FakeBC);

    try {
      const storage = fakeWindow.localStorage;
      const fetchOk = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/version.json') return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
        if (url === '/') return new Response('<script type="module" src="/assets/v2.js"></script>', { status: 200 });
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const reloadFn = vi.fn();
      const c = createVersionUpdateController({
        currentVersion: 'build-v1',
        fetchImpl: fetchOk,
        storage,
        reloadFn,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => online,
        onStateChange: () => {},
      });

      await c.checkNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(c.getState().prewarmed).toBe(true);

      // Go offline, then enable auto-reload -> must NOT reload while offline
      online = false;
      c.setAutoReloadEnabled(true);
      nowMs += IDLE_AUTO_RELOAD_MS * 2;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS * 2);
      expect(reloadFn).not.toHaveBeenCalled();

      // Stale storage event with newValue=null arrives while storage actually has '1' -> stays enabled
      for (const fn of listeners.get('storage') ?? []) {
        fn({ key: AUTO_RELOAD_ON_UPDATE_KEY, newValue: null } as unknown as Event);
      }
      expect(c.getState().autoReloadEnabled).toBe(true);

      // Reconnect -> reloads cleanly
      online = true;
      for (const fn of listeners.get('online') ?? []) {
        fn({} as Event);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(reloadFn).toHaveBeenCalledTimes(1);
      c.dispose();

      // 3. Duplicate same-version broadcast during 503 backoff does not start another `/` fetch,
      // and online reconnect cancels an in-flight stalled prewarm without applying backoff.
      let indexCount = 0;
      let mode: '503' | 'stall' | 'ok' = '503';
      const fetchRetry = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/version.json') return new Response(JSON.stringify({ version: 'build-v3' }), { status: 200 });
        if (url === '/') {
          indexCount += 1;
          if (mode === '503') return new Response('err', { status: 503 });
          if (mode === 'stall') return new Promise<Response>(() => {});
          return new Response('<script type="module" src="/assets/v3.js"></script>', { status: 200 });
        }
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const reloadFn2 = vi.fn();
      const storage2 = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' });
      const c2 = createVersionUpdateController({
        currentVersion: 'build-v2',
        fetchImpl: fetchRetry,
        storage: storage2,
        reloadFn: reloadFn2,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });

      await c2.checkNow();
      nowMs += IDLE_AUTO_RELOAD_MS;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
      const countAfter503 = indexCount;

      // Duplicate broadcast of build-v3 during backoff must NOT trigger another `/` fetch
      bcList[bcList.length - 1]?.onmessage?.({
        data: { type: 'update-available', version: 'build-v3' },
      } as MessageEvent);
      await vi.advanceTimersByTimeAsync(0);
      expect(indexCount).toBe(countAfter503);

      // Move past backoff into a stalled attempt, then fire `online` -> superseded attempt must not
      // impose backoff and reconnect retry immediately reloads with fresh ok response!
      mode = 'stall';
      nowMs += AUTO_RELOAD_PREWARM_RETRY_BASE_MS;
      await vi.advanceTimersByTimeAsync(AUTO_RELOAD_PREWARM_RETRY_BASE_MS);
      expect(reloadFn2).not.toHaveBeenCalled();

      mode = 'ok';
      for (const fn of listeners.get('online') ?? []) {
        fn({} as Event);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(reloadFn2).toHaveBeenCalledTimes(1);
      c2.dispose();

      // 4. Slow prewarm (> PREWARM_TIMEOUT_MS) that completes shortly after timeout re-arms
      // immediately instead of waiting out the 60s retry timer.
      let resolveSlowAsset!: (res: Response) => void;
      const slowAssetFetch = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/version.json') {
          return Promise.resolve(new Response(JSON.stringify({ version: 'build-v4' }), { status: 200 }));
        }
        if (url === '/') {
          return Promise.resolve(new Response('<script type="module" src="/assets/v4.js"></script>', { status: 200 }));
        }
        return new Promise<Response>((resolve) => {
          resolveSlowAsset = resolve;
        });
      }) as unknown as typeof fetch;

      const reloadFn3 = vi.fn();
      const c3 = createVersionUpdateController({
        currentVersion: 'build-v3',
        fetchImpl: slowAssetFetch,
        storage: createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' }),
        reloadFn: reloadFn3,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });
      nowMs += IDLE_AUTO_RELOAD_MS;
      vi.advanceTimersByTime(IDLE_AUTO_RELOAD_MS);
      await c3.checkNow();
      // Let outer 1.5s prewarm race time out into backoff while asset download is still in flight
      nowMs += PREWARM_TIMEOUT_MS + 100;
      await vi.advanceTimersByTimeAsync(PREWARM_TIMEOUT_MS + 100);
      expect(reloadFn3).not.toHaveBeenCalled();

      // Asset finishes 500ms later -> must re-arm and reload immediately without waiting 60s
      resolveSlowAsset(new Response('ok', { status: 200 }));
      await vi.advanceTimersByTimeAsync(0);
      expect(c3.getState().prewarmed).toBe(true);
      expect(reloadFn3).toHaveBeenCalledTimes(1);
      c3.dispose();

      // 5. Existing tab that already paused polling on v2 resumes `/version.json` polling when a
      // sibling tab writes UPDATE_LAST_AUTO_RELOAD_KEY for v2, discovering v3 on the next poll.
      let sharedRemote = 'build-v2';
      let tabBBusy = true;
      const sharedFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/version.json') {
          return new Response(JSON.stringify({ version: sharedRemote }), { status: 200 });
        }
        if (url === '/') {
          return new Response(`<script type="module" src="/assets/${sharedRemote}.js"></script>`, { status: 200 });
        }
        return new Response('ok', { status: 200 });
      }) as unknown as typeof fetch;

      const tabBStorage = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' });
      const reloadTabB = vi.fn();
      const tabB = createVersionUpdateController({
        currentVersion: 'build-v1',
        fetchImpl: sharedFetch,
        storage: tabBStorage,
        reloadFn: reloadTabB,
        now: () => nowMs,
        isBusy: () => tabBBusy,
        isOnline: () => true,
        onStateChange: () => {},
      });

      // Tab B detects build-v2 while busy (manifest polling pauses)
      await tabB.checkNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(tabB.getState().latestVersion).toBe('build-v2');

      // Sibling Tab A auto-reloads for build-v2 and writes UPDATE_LAST_AUTO_RELOAD_KEY
      tabBStorage.setItem(
        UPDATE_LAST_AUTO_RELOAD_KEY,
        JSON.stringify({ version: 'build-v2', at: nowMs }),
      );
      for (const fn of listeners.get('storage') ?? []) {
        fn({ key: UPDATE_LAST_AUTO_RELOAD_KEY } as unknown as Event);
      }

      // Tab B becomes idle -> blocked by v2 same-version cooldown, but polling MUST have resumed
      tabBBusy = false;
      nowMs += IDLE_AUTO_RELOAD_MS * 2;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS * 2);
      expect(reloadTabB).not.toHaveBeenCalled();

      // Next build (build-v3) ships -> Tab B's resumed poll discovers it and reloads cleanly!
      sharedRemote = 'build-v3';
      nowMs += VERSION_POLL_INTERVAL_MS;
      await vi.advanceTimersByTimeAsync(VERSION_POLL_INTERVAL_MS);
      expect(tabB.getState().latestVersion).toBe('build-v3');
      expect(reloadTabB).toHaveBeenCalledTimes(1);
      tabB.dispose();
    } finally {
      vi.stubGlobal('window', origWindow);
      vi.stubGlobal('BroadcastChannel', origBC);
    }
  });

  // Production entry: installVersionHeaderObserver() + createVersionUpdateController() + extractAssetUrlsFromHtml().
  // Observable behavior: passive `x-nara-version` header on same-origin `/proxy/*` responses triggers immediate
  // `/version.json` verification (ignoring cross-origin or non-proxy responses), and hashed `.wasm` preloads are prewarmed.
  // Coverage gap: Prior tests only exercised timer/visibility polling and js/css prewarm extraction.
  // Minimal failing input: Same-origin `/proxy/health` returning a newer `x-nara-version` before the 5-min poll fires.
  // Tier: unit
  it('triggers immediate version check from x-nara-version header on /proxy/* responses and extracts hashed wasm preloads', async () => {
    resetObservedServerVersion();
    expect(
      extractAssetUrlsFromHtml(
        '<link rel="preload" href="/assets/core-92f1d0bfafc7.wasm" as="fetch" crossorigin="anonymous">' +
          '<script type="module" src="/assets/app-123.js"></script>' +
          '<link rel="preload" href="https://evil.example/assets/x.wasm" as="fetch">',
      ),
    ).toEqual(['/assets/core-92f1d0bfafc7.wasm', '/assets/app-123.js']);

    const observedHeaders = new Map<string, string | null>([
      ['https://runcindy.com/proxy/health', 'build-v2'],
      ['https://runcindy.com/other', 'build-v9'],
      ['https://other.example/proxy/health', 'build-v9'],
    ]);
    const fakeGlobal: {
      fetch: typeof fetch;
      location: { origin: string };
    } = {
      location: { origin: 'https://runcindy.com' },
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), 'https://runcindy.com').href;
        const ver = observedHeaders.get(url);
        return new Response('ok', {
          status: 200,
          headers: ver ? { [NARA_VERSION_HEADER]: ver } : {},
        });
      }) as unknown as typeof fetch,
    };

    const disposeObserver = installVersionHeaderObserver(fakeGlobal);
    const controllerFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      if (url === '/') {
        return new Response('<script type="module" src="/assets/v2.js"></script>', { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const states: Array<{ updateAvailable: boolean; latestVersion: string | null }> = [];
    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: controllerFetch,
      storage: createMemoryStorage(),
      isBusy: () => false,
      isOnline: () => true,
      onStateChange: (next) => {
        states.push({ updateAvailable: next.updateAvailable, latestVersion: next.latestVersion });
      },
    });

    try {
      // Cross-origin and non-/proxy/* responses must not trigger version checks
      await fakeGlobal.fetch('https://other.example/proxy/health');
      await fakeGlobal.fetch('/other');
      await vi.advanceTimersByTimeAsync(0);
      expect(controllerFetch).not.toHaveBeenCalled();

      // Repeated proxy responses advertising a version whose /version.json check fails are deduplicated
      observedHeaders.set('https://runcindy.com/proxy/health', 'build-v3-skewed');
      let v3ManifestCalls = 0;
      controllerFetch.mockImplementationOnce(async (input: RequestInfo | URL) => {
        if (String(input) === '/version.json') {
          v3ManifestCalls += 1;
          return new Response('unavailable', { status: 503 });
        }
        return new Response('ok', { status: 200 });
      });
      await fakeGlobal.fetch('/proxy/health');
      await vi.advanceTimersByTimeAsync(0);
      await fakeGlobal.fetch('/proxy/health');
      await vi.advanceTimersByTimeAsync(0);
      expect(v3ManifestCalls).toBe(1);
      expect(controller.getState().updateAvailable).toBe(false);

      // Same-origin /proxy/* response with newer x-nara-version triggers checkNow() immediately
      observedHeaders.set('https://runcindy.com/proxy/health', 'build-v2');
      await fakeGlobal.fetch('/proxy/health');
      await vi.advanceTimersByTimeAsync(0);
      expect(controller.getState().updateAvailable).toBe(true);
      expect(controller.getState().latestVersion).toBe('build-v2');
      expect(states.some((s) => s.updateAvailable && s.latestVersion === 'build-v2')).toBe(true);
    } finally {
      controller.dispose();
      disposeObserver();
      resetObservedServerVersion();
    }
  });
});
