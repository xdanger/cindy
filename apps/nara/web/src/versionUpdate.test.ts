import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_RELOAD_MIN_INTERVAL_MS,
  AUTO_RELOAD_ON_UPDATE_KEY,
  AUTO_RELOAD_PREWARM_RETRY_BASE_MS,
  IDLE_AUTO_RELOAD_MS,
  NARA_VERSION_HEADER,
  PREWARM_STALL_TIMEOUT_MS,
  PREWARM_TIMEOUT_MS,
  SILENT_SWAP_FOREGROUND_IDLE_MS,
  SILENT_SWAP_NOTICE_GRACE_MS,
  UPDATE_LAST_AUTO_RELOAD_KEY,
  UPDATE_LAST_AUTO_SWAP_KEY,
  UPDATE_LAST_RELOAD_KEY,
  VERSION_POLL_INTERVAL_MS,
  createIdleReloadScheduler,
  createVersionUpdateController,
  extractAssetUrlsFromHtml,
  type VersionUpdateState,
  installVersionHeaderObserver,
  notifyObservedServerVersion,
  prewarmLatestAssets,
  readAutoReloadOnUpdate,
  resetObservedServerVersion,
  writeAutoReloadOnUpdate,
} from './versionUpdate';
import {
  createNaraShellHost,
  isSafeUiBundleManifest,
  isUnattendedSwapPending,
  restoreUiHandover,
  setNaraShellHost,
  type NaraShellHost,
  type UiHandoverSnapshot,
  type UiSwapOutcome,
} from './shellHost';
import {
  installModuleLoadRecovery,
  isModuleLoadError,
  nextModuleLoadReloadDelayMs,
} from './moduleLoadRecovery';

function bootHtmlResponse(version: string, tags: string): Response {
  return new Response(
    `<script>window.__NARA_BOOT__={"version":"${version}"};</script>${tags}`,
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
}

function assetResponse(url: string, body: BodyInit = ''): Response {
  const clean = url.split(/[?#]/, 1)[0] ?? url;
  const contentType = /\.css$/i.test(clean)
    ? 'text/css; charset=utf-8'
    : /\.wasm$/i.test(clean)
      ? 'application/wasm'
      : 'text/javascript; charset=utf-8';
  return new Response(body, { status: 200, headers: { 'content-type': contentType } });
}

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
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return assetResponse(url);
    }) as unknown as typeof fetch;

    const ok = await prewarmLatestAssets(fetchMock);
    expect(ok).toBe(true);
    expect(calls).toEqual([
      { url: '/', cache: 'no-cache' },
      { url: '/assets/app-1.css', cache: 'default' },
      { url: '/assets/app-1.js', cache: 'default' },
    ]);
  });

  // Production entry: prewarmLatestAssets() used before auto-reload.
  // Observable behavior: rejects non-executable asset responses (`text/html`, `text/plain`, missing
  // `content-type`), heals cacheable `200 text/html` via one `cache: 'reload'` retry (skipping
  // retries for `no-store`), and requires the HTML `__NARA_BOOT__.version` to match `expectedVersion`.
  // Coverage gap: prewarmAssetUrls previously accepted any `res.ok` (including `200 text/html` and
  // `text/plain`), and stale HTML for an older build after a hot-swap could still trigger reload.
  // Minimal failing input: `/` referencing `/assets/index-v2.js` returning `200 text/html` or
  // `200 text/plain`, or `/` serving `build-v1` when `expectedVersion` is `build-v3`.
  // Tier: unit
  it('rejects non-executable asset replies, heals cacheable HTML via reload once, and enforces expectedVersion', async () => {
    const htmlFallbackCalls: Array<{ url: string; cache?: RequestCache }> = [];
    const persistentHtmlFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      htmlFallbackCalls.push({ url, cache: init?.cache });
      if (url === '/') {
        return new Response(
          '<script>window.__NARA_BOOT__={"version":"build-v2"};</script><script type="module" src="/assets/index-v2.js"></script>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('<!doctype html><div id="root"></div>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    expect(await prewarmLatestAssets(persistentHtmlFetch, '/', { expectedVersion: 'build-v2' })).toBe(false);
    expect(htmlFallbackCalls).toEqual([
      { url: '/', cache: 'no-cache' },
      { url: '/assets/index-v2.js', cache: 'default' },
      { url: '/assets/index-v2.js', cache: 'reload' },
    ]);

    // `no-store` HTML responses (e.g. Node dev server) must not be retried a second time.
    const noStoreCalls: Array<{ url: string; cache?: RequestCache }> = [];
    const noStoreHtmlFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      noStoreCalls.push({ url, cache: init?.cache });
      if (url === '/') {
        return new Response(
          '<script>window.__NARA_BOOT__={"version":"build-v2"};</script><script type="module" src="/assets/index-v2.js"></script>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('<!doctype html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
      });
    }) as unknown as typeof fetch;
    expect(await prewarmLatestAssets(noStoreHtmlFetch, '/', { expectedVersion: 'build-v2' })).toBe(false);
    expect(noStoreCalls).toEqual([
      { url: '/', cache: 'no-cache' },
      { url: '/assets/index-v2.js', cache: 'default' },
    ]);

    // Non-executable `text/plain` or missing `content-type` must also fail prewarm.
    const plainTextFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/') {
        return new Response(
          '<script>window.__NARA_BOOT__={"version":"build-v2"};</script><script type="module" src="/assets/index-v2.js"></script>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      return new Response('console.log(1)', { status: 200, headers: { 'cache-control': 'no-store' } });
    }) as unknown as typeof fetch;
    expect(await prewarmLatestAssets(plainTextFetch, '/', { expectedVersion: 'build-v2' })).toBe(false);

    const healCalls: Array<{ url: string; cache?: RequestCache }> = [];
    const healingFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      healCalls.push({ url, cache: init?.cache });
      if (url === '/') {
        return new Response(
          '<script>window.__NARA_BOOT__={"version":"build-v2"};</script><script type="module" src="/assets/index-v2.js"></script>',
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (init?.cache === 'reload') {
        return assetResponse(url, 'console.log("ok")');
      }
      return new Response('<!doctype html><div id="root"></div>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }) as unknown as typeof fetch;

    expect(await prewarmLatestAssets(healingFetch, '/', { expectedVersion: 'build-v2' })).toBe(true);
    expect(healCalls).toEqual([
      { url: '/', cache: 'no-cache' },
      { url: '/assets/index-v2.js', cache: 'default' },
      { url: '/assets/index-v2.js', cache: 'reload' },
    ]);

    // Stale build A served by `/` when targeting build C (even after hot-swapping to B) is rejected.
    const staleHtmlFetch = vi.fn(async () =>
      new Response(
        '<script>window.__NARA_BOOT__={"version":"build-v1"};</script><script type="module" src="/assets/index-v1.js"></script>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      ),
    ) as unknown as typeof fetch;
    expect(await prewarmLatestAssets(staleHtmlFetch, '/', { expectedVersion: 'build-v3' })).toBe(false);
    expect(staleHtmlFetch).toHaveBeenCalledTimes(1);

    // HTML missing `__NARA_BOOT__.version` is also rejected whenever `expectedVersion` is specified.
    const unversionedHtmlFetch = vi.fn(async () =>
      new Response('<script type="module" src="/assets/index-v3.js"></script>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    ) as unknown as typeof fetch;
    expect(await prewarmLatestAssets(unversionedHtmlFetch, '/', { expectedVersion: 'build-v3' })).toBe(false);
    expect(unversionedHtmlFetch).toHaveBeenCalledTimes(1);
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
      [AUTO_RELOAD_ON_UPDATE_KEY]: '0',
    });

    let remoteVersion = 'build-v2';
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: remoteVersion }), { status: 200 });
      }
      if (url === '/') {
        return bootHtmlResponse(remoteVersion, `<script type="module" src="/assets/new-${remoteVersion}.js"></script>`);
      }
      return assetResponse(url, 'console.log(2)');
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
      if (url === '/assets/a.css') return assetResponse(url, 'body{}');
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    expect(await prewarmLatestAssets(fetchMock)).toBe(false);
  });

  // Basis: Auto-reload defaults to ON now that reloads are seamless, but turning it off in Settings must stop
  // every unattended page reload.
  // Coverage gap: A fresh profile must read as enabled while an explicit opt-out ('0') must keep Nara from
  // reloading on idle or long-absence return.
  // Minimal failing input: Fresh storage reads false, or opted-out storage + new version + prolonged idle reloads.
  // Tier: unit (pure in-memory scheduler & controller logic, zero DOM/network).
  it('defaults auto-reload to on and never auto-reloads on idle or long-absence return once opted out', async () => {
    let nowMs = 150_000_000;
    expect(readAutoReloadOnUpdate(createMemoryStorage())).toBe(true);
    const storage = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '0' });
    expect(readAutoReloadOnUpdate(storage)).toBe(false);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      if (url === '/') {
        return bootHtmlResponse('build-v2', '<script type="module" src="/assets/new-v2.js"></script>');
      }
      return assetResponse(url, 'console.log(2)');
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
    const storage = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '0' });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      if (url === '/') {
        return bootHtmlResponse('build-v2', '<script type="module" src="/assets/v2.js"></script>');
      }
      return assetResponse(url, 'console.log(2)');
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
      return Promise.resolve(assetResponse(url, 'console.log(3)'));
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
    expect(storage2.getItem(AUTO_RELOAD_ON_UPDATE_KEY)).toBe('0');
    resolveIndex(bootHtmlResponse('build-v3', '<script type="module" src="/assets/v3.js"></script>'));
    await vi.advanceTimersByTimeAsync(0);
    expect(controller2.getState().prewarmed).toBe(true);
    expect(reloadFn2).not.toHaveBeenCalled();
    expect(controller2.getState().updating).toBe(false);

    // writeAutoReloadOnUpdate round-trips through setItem-only storage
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
      return Promise.resolve(assetResponse(url, 'console.log(2)'));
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
    resolveIndex(bootHtmlResponse('build-v2', '<script type="module" src="/assets/v2.js"></script>'));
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
        return bootHtmlResponse(remoteVersion, `<script type="module" src="/assets/${remoteVersion}.js"></script>`);
      }
      return assetResponse(url, 'console.log(1)');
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
        return bootHtmlResponse('build-v2', '<script type="module" src="/assets/v2.js"></script>');
      }
      return assetResponse(url, 'console.log(2)');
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
      return assetResponse(url, stream);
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
        if (url === '/') return bootHtmlResponse('build-v2', '<script type="module" src="/assets/v2.js"></script>');
        return assetResponse(url, 'ok');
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
          return bootHtmlResponse('build-v3', '<script type="module" src="/assets/v3.js"></script>');
        }
        return assetResponse(url, 'ok');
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
          return Promise.resolve(bootHtmlResponse('build-v4', '<script type="module" src="/assets/v4.js"></script>'));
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
      resolveSlowAsset(assetResponse('/assets/v4.js', 'ok'));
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
          return bootHtmlResponse(sharedRemote, `<script type="module" src="/assets/${sharedRemote}.js"></script>`);
        }
        return assetResponse(url, 'ok');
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
        return bootHtmlResponse('build-v2', '<script type="module" src="/assets/v2.js"></script>');
      }
      return assetResponse(url, 'ok');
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

  // Basis: Thin Shell UI-only hot-swap must update UI bundles without full page reload when
  // `runtimeVersion` matches, defer without reloading if user resumes activity mid-swap, and
  // fall back to full reload when `runtimeVersion` changes or swap fails.
  // Coverage gap: Prior tests only exercised full-page `reloadFn()` updates.
  // Minimal failing input: `/version.json` with matching `runtimeVersion` + safe `ui` manifest vs aborted auto-swap vs mismatched `runtimeVersion`.
  // Tier: unit (in-memory fakes + fake timers).
  it('hot-swaps UI bundle via NaraShellHost when runtimeVersion matches, defers on mid-swap activity, and falls back to full reload on runtime change or swap failure', async () => {
    let nowMs = 500_000_000;
    const fetchedUrls: string[] = [];
    let remoteManifest: Record<string, unknown> = {
      version: 'build-ui-v2',
      runtimeVersion: 'rt-hash-1',
      uiVersion: 'ui-hash-2',
      ui: {
        entry: '/assets/ui-v2.js',
        css: ['/assets/ui-v2.css'],
      },
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === '/version.json') {
        return new Response(JSON.stringify(remoteManifest), { status: 200 });
      }
      if (url === '/') {
        return bootHtmlResponse(String(remoteManifest.version ?? 'build-v2'), '<script type="module" src="/assets/full.js"></script>');
      }
      return assetResponse(url, 'ok');
    }) as unknown as typeof fetch;

    const swapUi = vi.fn(async () => 'swapped' as 'swapped' | 'aborted' | 'failed');
    const fakeHost = {
      contractVersion: 1,
      runtimeVersion: 'rt-hash-1',
      currentUiVersion: 'build-ui-v1',
      currentUiHash: 'ui-hash-1',
      uiMounted: true,
      singletons: {},
      observedVersionBus: { listeners: new Set<(v: string) => void>(), lastObserved: null },
      pendingHandover: null,
      unattendedSwapPending: false,
      swapUi,
      onUserInteractionAfterUnattendedSwap: () => () => undefined,
    };
    setNaraShellHost(fakeHost);

    try {
      const reloadFn = vi.fn();
      const c1 = createVersionUpdateController({
        currentVersion: 'build-ui-v1',
        currentRuntimeVersion: 'rt-hash-1',
        fetchImpl: fetchMock,
        storage: createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' }),
        reloadFn,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });

      await c1.checkNow();
      nowMs += IDLE_AUTO_RELOAD_MS;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);

      // UI-only deploy pre-warms manifest assets directly (no `/` HTML fetch) and invokes swapUi without reloading.
      expect(fetchedUrls).toContain('/assets/ui-v2.js');
      expect(fetchedUrls).toContain('/assets/ui-v2.css');
      expect(fetchedUrls).not.toContain('/');
      expect(swapUi).toHaveBeenCalledTimes(1);
      expect(swapUi).toHaveBeenCalledWith(
        expect.objectContaining({
          version: 'build-ui-v2',
          uiVersion: 'ui-hash-2',
          ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
          auto: true,
        }),
      );
      expect(reloadFn).not.toHaveBeenCalled();
      c1.dispose();

      // If an automatic swap is aborted (e.g. user started typing while ESM/CSS was loading),
      // controller defers cleanly without falling back to full page reload or marking auto-reload done.
      let busyDuringSwap = false;
      swapUi.mockImplementationOnce(async (target?: { shouldCommit?: () => boolean }) => {
        busyDuringSwap = true;
        return target?.shouldCommit && !target.shouldCommit() ? 'aborted' : 'swapped';
      });
      const abortStorage = createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' });
      const reloadAborted = vi.fn();
      const cAbort = createVersionUpdateController({
        currentVersion: 'build-ui-v1',
        currentRuntimeVersion: 'rt-hash-1',
        fetchImpl: fetchMock,
        storage: abortStorage,
        reloadFn: reloadAborted,
        now: () => nowMs,
        isBusy: () => busyDuringSwap,
        isOnline: () => true,
        onStateChange: () => {},
      });
      await cAbort.checkNow();
      nowMs += IDLE_AUTO_RELOAD_MS;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
      expect(reloadAborted).not.toHaveBeenCalled();
      expect(cAbort.getState().updating).toBe(false);
      expect(abortStorage.getItem(UPDATE_LAST_AUTO_RELOAD_KEY)).toBeNull();
      cAbort.dispose();

      // If swapUi returns 'failed', controller falls back cleanly to full page reload.
      swapUi.mockResolvedValueOnce('failed');
      const reloadFallback = vi.fn();
      const c2 = createVersionUpdateController({
        currentVersion: 'build-ui-v1',
        currentRuntimeVersion: 'rt-hash-1',
        fetchImpl: fetchMock,
        storage: createMemoryStorage(),
        reloadFn: reloadFallback,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });
      await c2.checkNow();
      await vi.advanceTimersByTimeAsync(0);
      await c2.triggerReload({ visualDelayMs: 0 });
      expect(swapUi).toHaveBeenCalledTimes(3);
      expect(reloadFallback).toHaveBeenCalledTimes(1);
      c2.dispose();

      // When runtimeVersion changes, skip swapUi and do a normal full reload.
      remoteManifest = {
        version: 'build-rt-v2',
        runtimeVersion: 'rt-hash-2',
        uiVersion: 'ui-hash-3',
        ui: { entry: '/assets/ui-v3.js', css: ['/assets/ui-v3.css'] },
      };
      const reloadRuntime = vi.fn();
      const c3 = createVersionUpdateController({
        currentVersion: 'build-ui-v1',
        currentRuntimeVersion: 'rt-hash-1',
        fetchImpl: fetchMock,
        storage: createMemoryStorage(),
        reloadFn: reloadRuntime,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });
      await c3.checkNow();
      await vi.advanceTimersByTimeAsync(0);
      await c3.triggerReload({ visualDelayMs: 0 });
      expect(swapUi).toHaveBeenCalledTimes(3);
      expect(reloadRuntime).toHaveBeenCalledTimes(1);
      c3.dispose();

      // When build B's assets vanish (404) before prewarm finishes, retrying revalidates
      // `/version.json` and advances to build C instead of looping on B's dead URLs.
      let manifestForRetry: Record<string, unknown> = {
        version: 'build-ui-B',
        runtimeVersion: 'rt-hash-1',
        uiVersion: 'ui-hash-B',
        ui: { entry: '/assets/ui-B-gone.js', css: ['/assets/ui-B.css'] },
      };
      const retryFetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/version.json') {
          return new Response(JSON.stringify(manifestForRetry), { status: 200 });
        }
        if (url === '/assets/ui-B-gone.js') {
          return new Response('Not Found', { status: 404 });
        }
        return assetResponse(url, 'ok');
      }) as unknown as typeof fetch;

      swapUi.mockResolvedValueOnce('swapped');
      const reloadRetry = vi.fn();
      const cRetry = createVersionUpdateController({
        currentVersion: 'build-ui-v1',
        currentRuntimeVersion: 'rt-hash-1',
        fetchImpl: retryFetch,
        storage: createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: '1' }),
        reloadFn: reloadRetry,
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });
      await cRetry.checkNow();
      nowMs += IDLE_AUTO_RELOAD_MS;
      await vi.advanceTimersByTimeAsync(IDLE_AUTO_RELOAD_MS);
      expect(swapUi).toHaveBeenCalledTimes(3);

      // Build C replaces B; once backoff expires, controller revalidates `/version.json` and swaps to C!
      manifestForRetry = {
        version: 'build-ui-C',
        runtimeVersion: 'rt-hash-1',
        uiVersion: 'ui-hash-C',
        ui: { entry: '/assets/ui-C.js', css: ['/assets/ui-C.css'] },
      };
      nowMs += AUTO_RELOAD_PREWARM_RETRY_BASE_MS;
      await vi.advanceTimersByTimeAsync(AUTO_RELOAD_PREWARM_RETRY_BASE_MS);
      expect(cRetry.getState().latestVersion).toBe('build-ui-C');
      expect(swapUi).toHaveBeenCalledTimes(4);
      expect(reloadRetry).not.toHaveBeenCalled();
      cRetry.dispose();

      // Replaying a pre-populated observed manifest at controller creation must not throw TDZ on idleScheduler
      // and must adopt the manifest without issuing an extra `/version.json` request.
      fakeHost.observedVersionBus.lastObserved = 'build-ui-D';
      (fakeHost.observedVersionBus as { lastManifest?: unknown }).lastManifest = {
        version: 'build-ui-D',
        runtimeVersion: 'rt-hash-1',
        uiVersion: 'ui-hash-D',
        ui: { entry: '/assets/ui-D.js', css: ['/assets/ui-D.css'] },
      };
      const replayFetch = vi.fn(async (input: RequestInfo | URL) => assetResponse(String(input), 'ok')) as unknown as typeof fetch;
      const cReplay = createVersionUpdateController({
        currentVersion: 'build-ui-v1',
        currentRuntimeVersion: 'rt-hash-1',
        fetchImpl: replayFetch,
        storage: createMemoryStorage(),
        reloadFn: vi.fn(),
        now: () => nowMs,
        isBusy: () => false,
        isOnline: () => true,
        onStateChange: () => {},
      });
      expect(cReplay.getState().updateAvailable).toBe(true);
      expect(cReplay.getState().latestVersion).toBe('build-ui-D');
      expect(replayFetch).not.toHaveBeenCalledWith('/version.json', expect.anything());
      cReplay.dispose();
    } finally {
      setNaraShellHost(null);
    }
  });

  // Basis: Atomic UI hot-swap must validate asset URLs, keep staged CSS inert until commit,
  // rollback cleanly on preload failure or mid-load abort without touching the live UI, wait for
  // hydrated scroll containers before consuming handover, guard unattended read receipts until user
  // interaction, and fall back to full reload if mounting the new UI throws after unmount.
  // Coverage gap: New Thin Shell lifecycle (`createNaraShellHost`) had zero unit coverage.
  // Minimal failing input: (a) bad manifest/CSS load error; (b) `shouldCommit: () => false` abort;
  // (c) valid auto-swap with inert CSS -> active + deferred transcript hydration + pointerdown wake; (d) post-unmount mount() throw.
  // Tier: unit (lightweight DOM + window fakes).
  it('performs atomic CSS/ESM swap with inert staging, abort/error rollback, deferred scroll handover, unattended wake guard, and post-unmount fail-safe reload', async () => {
    expect(isSafeUiBundleManifest({ entry: '/assets/ui-1.js', css: ['/assets/ui-1.css'] })).toBe(true);
    expect(isSafeUiBundleManifest({ entry: 'https://evil.example/ui.js', css: [] })).toBe(false);
    expect(isSafeUiBundleManifest({ entry: '/assets/../x.js', css: [] })).toBe(false);
    expect(isSafeUiBundleManifest({ entry: '/assets/ui.js', css: ['//evil.example/a.css'] })).toBe(false);

    type FakeLink = { href: string; media: string; dataset: Record<string, string>; removed: boolean; remove: () => void };
    const links: FakeLink[] = [];
    const makeLink = (href: string, state: string): FakeLink => {
      const link: FakeLink = {
        href,
        media: state === 'staging' ? 'not all' : 'all',
        dataset: { naraUiCss: state },
        removed: false,
        remove: () => {
          link.removed = true;
          const idx = links.indexOf(link);
          if (idx >= 0) links.splice(idx, 1);
        },
      };
      links.push(link);
      return link;
    };
    const oldLink = makeLink('/assets/ui-v1.css', 'active');

    const scrollers: Record<string, { scrollTop: number; scrollHeight: number; clientHeight: number }> = {
      '.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll': {
        scrollTop: 420,
        scrollHeight: 2000,
        clientHeight: 600,
      },
      '.nara-thread-list': {
        scrollTop: 95,
        scrollHeight: 1200,
        clientHeight: 600,
      },
    };
    const fakeDoc = {
      querySelector: (sel: string) => scrollers[sel] ?? null,
      querySelectorAll: (sel: string) =>
        sel === 'link[data-nara-ui-css="active"]'
          ? links.filter((l) => l.dataset.naraUiCss === 'active')
          : [],
    } as unknown as Document;

    const winListeners = new Map<string, Set<() => void>>();
    const fakeWin = {
      addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn as () => void);
      },
      removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        winListeners.get(type)?.delete(fn as () => void);
      },
      location: { reload: vi.fn() },
    };

    const reloadFn = vi.fn();
    let v1Unmounted = false;
    let prepareRanBeforeUnmount = false;
    let v2Handover: UiHandoverSnapshot | null | undefined;
    let importMode: 'fail' | 'stall' | 'ok' = 'fail';
    let shouldThrowOnMount = false;

    const shell = createNaraShellHost({
      runtimeVersion: 'rt-1',
      initialVersion: 'v1',
      initialUiHash: 'ui-1',
      rootEl: {} as HTMLElement,
      doc: fakeDoc,
      win: fakeWin,
      stagingTimeoutMs: 500,
      reloadFn,
      now: () => 12345,
      loadStylesheet: async (href) => makeLink(href, 'staging') as unknown as HTMLLinkElement,
      importModule: async () => {
        if (importMode === 'fail') throw new Error('network error');
        if (importMode === 'stall') return new Promise(() => {});
        return {
          prepare: async () => {
            prepareRanBeforeUnmount = !v1Unmounted;
          },
          mount: (_root: HTMLElement, opts?: { handover?: UiHandoverSnapshot | null }) => {
            if (shouldThrowOnMount) throw new Error('render crash');
            v2Handover = opts?.handover;
            return { unmount: vi.fn() };
          },
        };
      },
    });

    expect(shell.host.uiMounted).toBe(false);
    shell.mountInitial({
      mount: () => ({
        unmount: () => {
          v1Unmounted = true;
        },
      }),
    });
    expect(shell.host.uiMounted).toBe(true);

    // 1. Failed preload rolls back cleanly without unmounting v1 or leaking staged CSS
    expect(
      await shell.host.swapUi({
        version: 'v2',
        uiVersion: 'ui-2',
        ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
      }),
    ).toBe('failed');
    expect(v1Unmounted).toBe(false);
    expect(oldLink.removed).toBe(false);
    expect(links).toEqual([oldLink]);
    expect(reloadFn).not.toHaveBeenCalled();

    // 1b. Stalled dynamic import settles on stagingTimeoutMs without wedging future swaps
    importMode = 'stall';
    const stalledSwap = shell.host.swapUi({
      version: 'v2',
      uiVersion: 'ui-2',
      ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(await stalledSwap).toBe('failed');
    expect(v1Unmounted).toBe(false);
    expect(links).toEqual([oldLink]);

    // 2. Pre-commit abort (e.g. user started typing during load) rolls back staged CSS and returns 'aborted'
    importMode = 'ok';
    expect(
      await shell.host.swapUi({
        version: 'v2',
        uiVersion: 'ui-2',
        ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
        auto: true,
        shouldCommit: () => false,
      }),
    ).toBe('aborted');
    expect(v1Unmounted).toBe(false);
    expect(links).toEqual([oldLink]);

    // 3. Successful auto-swap runs prepare() before unmount, unmounts v1, activates inert CSS (`media="all"`),
    // removes old CSS, passes scroll handover, and arms unattended guard until first user interaction.
    const woke = vi.fn();
    const unsubWake = shell.host.onUserInteractionAfterUnattendedSwap(woke);
    expect(
      await shell.host.swapUi({
        version: 'v2',
        uiVersion: 'ui-2',
        ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
        auto: true,
      }),
    ).toBe('swapped');

    expect(prepareRanBeforeUnmount).toBe(true);
    expect(v1Unmounted).toBe(true);
    expect(oldLink.removed).toBe(true);
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe('/assets/ui-v2.css');
    expect(links[0]!.media).toBe('all');
    expect(links[0]!.dataset.naraUiCss).toBe('active');
    expect(shell.host.currentUiVersion).toBe('v2');
    expect(shell.host.currentUiHash).toBe('ui-2');
    expect(v2Handover?.scrollPositions).toEqual({ 'thread-scroll': 420, 'thread-list': 95 });
    expect(shell.host.unattendedSwapPending).toBe(true);

    // Deferred handover: sidebar is scrollable immediately while transcript has not hydrated yet;
    // first pass restores sidebar only and preserves transcript key until messages hydrate.
    scrollers['.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll'] = {
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 600,
    };
    scrollers['.nara-thread-list'] = {
      scrollTop: 0,
      scrollHeight: 1200,
      clientHeight: 600,
    };
    expect(restoreUiHandover(fakeDoc, v2Handover, 12400)).toBe(false);
    expect(scrollers['.nara-thread-list']!.scrollTop).toBe(95);
    expect(scrollers['.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll']!.scrollTop).toBe(0);

    // Once transcript hydrates (`scrollHeight > clientHeight`), second pass restores it and completes.
    scrollers['.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll']!.scrollHeight = 2000;
    expect(restoreUiHandover(fakeDoc, v2Handover, 12500)).toBe(true);
    expect(scrollers['.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll']!.scrollTop).toBe(420);

    // Top-of-thread (`scrollTop === 0`) is preserved and restored even if the new ThreadView initially scrolled to bottom.
    const topHandover: UiHandoverSnapshot = {
      capturedAt: 12500,
      unattended: true,
      scrollPositions: { 'thread-scroll': 0 },
    };
    scrollers['.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll']!.scrollTop = 1400;
    expect(restoreUiHandover(fakeDoc, topHandover, 12600)).toBe(true);
    expect(scrollers['.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll']!.scrollTop).toBe(0);

    // First pointerdown clears unattended guard and wakes subscribers
    for (const fn of winListeners.get('pointerdown') ?? []) fn();
    expect(shell.host.unattendedSwapPending).toBe(false);
    expect(woke).toHaveBeenCalledTimes(1);
    unsubWake();

    // 4. Post-unmount mount() crash immediately falls back to full reload so UI never stays blank
    shouldThrowOnMount = true;
    expect(
      await shell.host.swapUi({
        version: 'v3',
        uiVersion: 'ui-3',
        ui: { entry: '/assets/ui-v3.js', css: ['/assets/ui-v3.css'] },
      }),
    ).toBe('failed');
    expect(reloadFn).toHaveBeenCalledTimes(1);
    shell.dispose();
  });

  // Basis: Boot-time module load failures must self-heal via UI hot-swap or 3s -> 10s -> 30s reload
  // backoff (pausing while offline), whereas already-mounted UI chunk failures (e.g. lazy locale
  // chunks) must NOT force-disconnect a working session — only surface an update notice when a new
  // build is actually live.
  // Coverage gap: New `moduleLoadRecovery.ts` had zero unit coverage.
  // Minimal failing input: `uiMounted: true` lazy chunk failure (no reload) vs `uiMounted: false` boot failure (hot-swap + offline/backoff reload).
  // Tier: unit (in-memory storage + fake EventTarget + fake timers).
  it('keeps mounted UI open on lazy chunk failures and self-heals boot failures via hot-swap or 3s -> 10s -> 30s reload backoff', async () => {
    expect(isModuleLoadError(new Error('Failed to fetch dynamically imported module: /assets/zh-CN-old.js'))).toBe(true);
    expect(isModuleLoadError(new Error('Unable to preload CSS for /assets/old.css'))).toBe(true);
    expect(isModuleLoadError(new Error('Unrelated network error'))).toBe(false);

    let nowMs = 600_000_000;
    let online = true;
    const listeners = new Map<string, Set<(ev: Event) => void>>();
    const fakeTarget = {
      addEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn as (ev: Event) => void);
      },
      removeEventListener: (type: string, fn: EventListenerOrEventListenerObject) => {
        listeners.get(type)?.delete(fn as (ev: Event) => void);
      },
    };
    const emit = (type: string, ev: Record<string, unknown> = {}) => {
      for (const fn of [...(listeners.get(type) ?? [])]) {
        fn(ev as unknown as Event);
      }
    };

    const storage = createMemoryStorage();
    const reloadFn = vi.fn();
    const swapUi = vi.fn(async () => 'swapped' as 'swapped' | 'aborted' | 'failed');
    let remoteManifest: Record<string, unknown> = {
      version: 'v1',
      runtimeVersion: 'rt-1',
      uiVersion: 'ui-1',
      ui: { entry: '/assets/ui-v1.js', css: ['/assets/ui-v1.css'] },
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(remoteManifest), { status: 200 })) as unknown as typeof fetch;

    const observedVersions: string[] = [];
    const fakeHost = {
      contractVersion: 1,
      runtimeVersion: 'rt-1',
      currentUiVersion: 'v1',
      currentUiHash: 'ui-1',
      uiMounted: true,
      singletons: {},
      observedVersionBus: {
        listeners: new Set<(v: string) => void>([(v) => observedVersions.push(v)]),
        lastObserved: null,
      },
      pendingHandover: null,
      unattendedSwapPending: false,
      swapUi,
      onUserInteractionAfterUnattendedSwap: () => () => undefined,
    };
    setNaraShellHost(fakeHost);

    const recovery = installModuleLoadRecovery({
      shellHost: fakeHost,
      fetchImpl,
      storage,
      isOnline: () => online,
      reloadFn,
      now: () => nowMs,
      target: fakeTarget,
    });

    try {
      // 1. Already-mounted UI: transient locale chunk failure on SAME version does NOT reload or swap
      await recovery.handleFailure(new Error('Failed to fetch dynamically imported module: /assets/ja.js'));
      vi.advanceTimersByTime(60_000);
      expect(swapUi).not.toHaveBeenCalled();
      expect(reloadFn).not.toHaveBeenCalled();
      expect(observedVersions).toEqual([]);

      // Already-mounted UI when a newer deploy IS live: announces via observed version bus without reloading
      remoteManifest = {
        version: 'v2',
        runtimeVersion: 'rt-1',
        uiVersion: 'ui-2',
        ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
      };
      await recovery.handleFailure(new Error('Failed to fetch dynamically imported module: /assets/ja.js'));
      vi.advanceTimersByTime(60_000);
      expect(observedVersions).toEqual(['v2']);
      expect(swapUi).not.toHaveBeenCalled();
      expect(reloadFn).not.toHaveBeenCalled();

      // 2. Boot-time failure (`uiMounted: false`): matching runtimeVersion heals via hot-swap with zero full reload
      fakeHost.uiMounted = false;
      const preventDefault = vi.fn();
      emit('vite:preloadError', {
        preventDefault,
        payload: new Error('Failed to fetch dynamically imported module'),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(swapUi).toHaveBeenCalledTimes(1);
      expect(reloadFn).not.toHaveBeenCalled();

      // 3. Boot-time failure with runtime change while offline -> defers until `online`, then reloads 3s -> 10s -> 30s
      remoteManifest = { version: 'v3', runtimeVersion: 'rt-2' };
      online = false;
      await recovery.handleFailure(new Error('Importing a module script failed'));
      vi.advanceTimersByTime(60_000);
      expect(reloadFn).not.toHaveBeenCalled();

      online = true;
      emit('online');
      await vi.advanceTimersByTimeAsync(0);
      expect(nextModuleLoadReloadDelayMs(storage, nowMs)).toBe(3_000);
      vi.advanceTimersByTime(2_999);
      expect(reloadFn).not.toHaveBeenCalled();
      nowMs += 3_000;
      vi.advanceTimersByTime(1);
      expect(reloadFn).toHaveBeenCalledTimes(1);

      // Subsequent retries escalate 10s -> 30s
      expect(nextModuleLoadReloadDelayMs(storage, nowMs)).toBe(10_000);
      await recovery.handleFailure(new Error('Importing a module script failed'));
      nowMs += 10_000;
      vi.advanceTimersByTime(10_000);
      expect(reloadFn).toHaveBeenCalledTimes(2);
      expect(nextModuleLoadReloadDelayMs(storage, nowMs)).toBe(30_000);
    } finally {
      recovery.dispose();
      setNaraShellHost(null);
    }
  });

  // Production entry: installModuleLoadRecovery() handling a boot-time UI module import failure.
  // Observable behavior: when `/version.json` matches the running build (so hot-swap cannot run),
  // fetches `/` and the boot UI assets with `cache: 'reload'` and drains their bodies before
  // scheduling the reload so poisoned HTTP cache entries on uncontrolled tabs are overwritten.
  // Coverage gap: prior boot-recovery tests mocked only `/version.json` and did not verify
  // `cache: 'reload'` HTTP-cache repair or body draining for `/assets/ui-*.js`.
  // Minimal failing input: `uiMounted: false`, same version on `/version.json`, dynamic import
  // failure for `/assets/ui-v1.js`.
  // Tier: unit
  it('repairs poisoned boot UI asset cache with cache: reload and full body drain before reloading', async () => {
    let nowMs = 700_000_000;
    const storage = createMemoryStorage();
    const reloadFn = vi.fn();
    const drainedUrls: string[] = [];
    const reloadFetches: Array<{ url: string; cache?: RequestCache }> = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(
          JSON.stringify({
            version: 'v1',
            runtimeVersion: 'rt-1',
            uiVersion: 'ui-1',
            ui: { entry: '/assets/ui-v1.js', css: ['/assets/ui-v1.css'] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      reloadFetches.push({ url, cache: init?.cache });
      if (url === '/') {
        return {
          ok: true,
          text: async () => {
            drainedUrls.push('/');
            return '<script type="module" src="/assets/index-v1.js"></script><link rel="modulepreload" href="/assets/ui-v1.js" />';
          },
        } as unknown as Response;
      }
      return {
        ok: true,
        arrayBuffer: async () => {
          drainedUrls.push(url);
          return new ArrayBuffer(8);
        },
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const fakeHost = {
      contractVersion: 1,
      runtimeVersion: 'rt-1',
      currentUiVersion: 'v1',
      currentUiHash: 'ui-1',
      uiMounted: false,
      singletons: {},
      observedVersionBus: { listeners: new Set<(v: string) => void>(), lastObserved: null },
      pendingHandover: null,
      unattendedSwapPending: false,
      swapUi: vi.fn(async () => 'failed' as const),
      onUserInteractionAfterUnattendedSwap: () => () => undefined,
    };
    const prevBoot = (globalThis as { __NARA_BOOT__?: unknown }).__NARA_BOOT__;
    (globalThis as { __NARA_BOOT__?: unknown }).__NARA_BOOT__ = {
      version: 'v1',
      runtimeVersion: 'rt-1',
      uiVersion: 'ui-1',
      ui: { entry: '/assets/ui-v1.js', css: ['/assets/ui-v1.css'] },
    };

    const recovery = installModuleLoadRecovery({
      shellHost: fakeHost,
      fetchImpl,
      storage,
      isOnline: () => true,
      reloadFn,
      now: () => nowMs,
      target: null,
    });

    try {
      await recovery.handleFailure(new Error('Failed to fetch dynamically imported module: /assets/ui-v1.js'));
      expect(reloadFetches).toEqual([
        { url: '/', cache: 'reload' },
        { url: '/assets/ui-v1.js', cache: 'reload' },
        { url: '/assets/ui-v1.css', cache: 'reload' },
        { url: '/assets/index-v1.js', cache: 'reload' },
      ]);
      expect(drainedUrls).toEqual(['/', '/assets/ui-v1.js', '/assets/ui-v1.css', '/assets/index-v1.js']);
      expect(reloadFn).not.toHaveBeenCalled();

      nowMs += 3_000;
      vi.advanceTimersByTime(3_000);
      expect(reloadFn).toHaveBeenCalledTimes(1);
    } finally {
      recovery.dispose();
      if (prevBoot === undefined) {
        delete (globalThis as { __NARA_BOOT__?: unknown }).__NARA_BOOT__;
      } else {
        (globalThis as { __NARA_BOOT__?: unknown }).__NARA_BOOT__ = prevBoot;
      }
    }
  });
});

// Production entry: createVersionUpdateController() driven through the real window/document events
// (`visibilitychange`, BroadcastChannel) and, for the read-receipt guard, the real createNaraShellHost().
// Observable results: whether `shellHost.swapUi` / `window.location.reload` run, and whether the
// update prompt (`noticeVisible`) is shown.
// Basis: update policy split by risk — UI-only builds hot swap silently by default, while a full page
// reload (5-10 s of dropped connections) stays behind the click or the opt-in toggle.
// Coverage gap: every earlier case either opts in first or asserts that nothing automatic happens
// without the opt-in; none covers a hidden tab, a focused input, or the swap-failed-without-opt-in branch.
// Tier: unit (in-memory storage, fake window/document, fake timers).
describe('versionUpdate silent UI hot swap policy', () => {
  type Listener = (ev?: unknown) => void;
  type SwapTarget = Parameters<NaraShellHost['swapUi']>[0];

  const UI_ONLY_MANIFEST = {
    version: 'build-ui-v2',
    runtimeVersion: 'rt-hash-1',
    uiVersion: 'ui-hash-2',
    ui: { entry: '/assets/ui-v2.js', css: ['/assets/ui-v2.css'] },
  };
  const TEXTAREA = { tagName: 'TEXTAREA' };

  function createEnv(initial: {
    optIn?: boolean;
    visible?: boolean;
    manifest?: Record<string, unknown>;
    failingAsset?: string;
  } = {}) {
    const env = {
      nowMs: 900_000_000,
      busy: false,
      searchText: '',
      scrollers: {} as Record<string, { scrollTop: number; scrollHeight: number; clientHeight: number }>,
      versionGate: null as Promise<void> | null,
      assetGate: null as Promise<void> | null,
      manifest: initial.manifest ?? UI_ONLY_MANIFEST,
      fetchedUrls: [] as string[],
      onNavFetch: null as (() => void) | null,
      storage: createMemoryStorage({ [AUTO_RELOAD_ON_UPDATE_KEY]: initial.optIn ? '1' : '0' }),
      tabStorage: createMemoryStorage(),
      reloadFn: vi.fn(),
      contentOnlyDeploys: 0,
      states: [] as VersionUpdateState[],
      winListeners: new Map<string, Set<Listener>>(),
      docListeners: new Map<string, Set<Listener>>(),
      channels: [] as Array<{ onmessage: ((ev: MessageEvent) => void) | null }>,
      doc: {
        visibilityState: initial.visible === false ? 'hidden' : 'visible',
        activeElement: null as { tagName: string } | null,
        addEventListener: (type: string, fn: Listener) => add(env.docListeners, type, fn),
        removeEventListener: (type: string, fn: Listener) => env.docListeners.get(type)?.delete(fn),
        querySelector: (selector: string) => env.scrollers[selector] ?? null,
        querySelectorAll: () => [],
      },
      swapUi: vi.fn(async (_target: SwapTarget): Promise<UiSwapOutcome> => 'swapped'),
      setVisible(visible: boolean) {
        env.doc.visibilityState = visible ? 'visible' : 'hidden';
        for (const fn of [...(env.docListeners.get('visibilitychange') ?? [])]) fn();
      },
      emitWindow(type: string) {
        for (const fn of [...(env.winListeners.get(type) ?? [])]) fn();
      },
      async advance(ms: number) {
        env.nowMs += ms;
        await vi.advanceTimersByTimeAsync(ms);
      },
      createController(options: { currentVersion?: string } = {}) {
        return createVersionUpdateController({
          ...(options.currentVersion ? { currentVersion: options.currentVersion } : {}),
          fetchImpl: env.fetchImpl,
          storage: env.storage,
          tabStorage: env.tabStorage,
          reloadFn: env.reloadFn,
          now: () => env.nowMs,
          isBusy: () => env.busy,
          wouldLoseUiState: () => env.searchText.length > 0,
          onContentOnlyDeploy: () => {
            env.contentOnlyDeploys += 1;
          },
          isOnline: () => true,
          onStateChange: (next) => env.states.push(next),
        });
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        env.fetchedUrls.push(url);
        if (url === '/version.json') {
          const body = JSON.stringify(env.manifest);
          await env.versionGate;
          return new Response(body, { status: 200 });
        }
        if (url === '/') {
          env.onNavFetch?.();
          return bootHtmlResponse(env.manifest.version, '<script type="module" src="/assets/shell.js"></script>');
        }
        if (url === initial.failingAsset) return new Response('Not Found', { status: 404 });
        await env.assetGate;
        return assetResponse(url, 'ok');
      }) as unknown as typeof fetch,
    };
    function add(map: Map<string, Set<Listener>>, type: string, fn: Listener) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type)!.add(fn);
    }
    const win = {
      addEventListener: (type: string, fn: Listener) => add(env.winListeners, type, fn),
      removeEventListener: (type: string, fn: Listener) => env.winListeners.get(type)?.delete(fn),
      location: { reload: env.reloadFn },
    };
    class FakeBroadcastChannel {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      constructor() {
        env.channels.push(this);
      }
      postMessage() {}
      close() {}
    }
    vi.stubGlobal('window', win);
    vi.stubGlobal('document', env.doc);
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    setNaraShellHost({
      contractVersion: 1,
      runtimeVersion: 'rt-hash-1',
      currentUiVersion: 'build-ui-v1',
      currentUiHash: 'ui-hash-1',
      uiMounted: true,
      singletons: {},
      observedVersionBus: { listeners: new Set(), lastObserved: null },
      pendingHandover: null,
      unattendedSwapPending: false,
      swapUi: env.swapUi,
      onUserInteractionAfterUnattendedSwap: () => () => undefined,
    });
    return { ...env, env, win };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    setNaraShellHost(null);
    resetObservedServerVersion();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Minimal failing input: no opt-in, UI-only build detected while the composer holds focus, then the
  // tab goes to the background with a thread still running.
  it('swaps a UI-only build in a background tab without the opt-in, once the app is no longer busy', async () => {
    const { env } = createEnv();
    env.doc.activeElement = TEXTAREA;
    const controller = env.createController();

    await controller.checkNow();
    await env.advance(IDLE_AUTO_RELOAD_MS * 2);
    // Visible with a focused input: nothing happens, and no prompt nags the user either.
    expect(env.swapUi).not.toHaveBeenCalled();

    env.busy = true;
    env.setVisible(false);
    await env.advance(IDLE_AUTO_RELOAD_MS * 2);
    expect(env.swapUi).not.toHaveBeenCalled();

    // The thread finished, but a remount would still wipe the search the user left open.
    env.busy = false;
    env.searchText = 'release notes';
    await env.advance(IDLE_AUTO_RELOAD_MS * 2);
    expect(env.swapUi).not.toHaveBeenCalled();

    env.searchText = '';
    await env.advance(IDLE_AUTO_RELOAD_MS);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    // `auto: true` is what makes the shell mark the swap unattended (read receipts stay held back).
    expect(env.swapUi).toHaveBeenCalledWith(
      expect.objectContaining({ version: 'build-ui-v2', ui: UI_ONLY_MANIFEST.ui, auto: true }),
    );
    expect(env.reloadFn).not.toHaveBeenCalled();
    expect(env.states.some((s) => s.noticeVisible)).toBe(false);
    // The swap is recorded for this tab only, so sibling tabs can still apply the same build.
    expect(env.tabStorage.getItem(UPDATE_LAST_AUTO_SWAP_KEY)).toContain('build-ui-v2');
    expect(env.storage.getItem(UPDATE_LAST_AUTO_RELOAD_KEY)).toBeNull();
    controller.dispose();
  });

  // Minimal failing input: no opt-in, visible tab, UI-only build pending; (a) focus sits in a textarea
  // past the idle threshold and then leaves it, (b) the user was active a moment ago.
  it('swaps a UI-only build in a foreground tab without the opt-in only after a long idle spell with no focused input', async () => {
    const { env } = createEnv();
    env.doc.activeElement = TEXTAREA;
    const controller = env.createController();

    await controller.checkNow();
    await env.advance(SILENT_SWAP_FOREGROUND_IDLE_MS + IDLE_AUTO_RELOAD_MS);
    expect(env.swapUi).not.toHaveBeenCalled();

    env.doc.activeElement = null;
    await env.advance(IDLE_AUTO_RELOAD_MS);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    expect(env.swapUi).toHaveBeenCalledWith(expect.objectContaining({ auto: true }));
    expect(env.reloadFn).not.toHaveBeenCalled();
    expect(env.states.some((s) => s.noticeVisible)).toBe(false);
    controller.dispose();

    // (b) A pause that would do for the opt-in is far too short for an update nobody asked for.
    const active = createEnv();
    const activeController = active.env.createController();
    await activeController.checkNow();
    await active.env.advance(IDLE_AUTO_RELOAD_MS * 2);
    active.env.emitWindow('keydown');
    await active.env.advance(SILENT_SWAP_FOREGROUND_IDLE_MS - IDLE_AUTO_RELOAD_MS);
    expect(active.env.swapUi).not.toHaveBeenCalled();
    await active.env.advance(IDLE_AUTO_RELOAD_MS * 2);
    expect(active.env.swapUi).toHaveBeenCalledTimes(1);
    activeController.dispose();

    // Auto-reload (now on by default) skips focus and the longer threshold, but never wipes an
    // open search.
    const optedIn = createEnv({ optIn: true });
    optedIn.env.doc.activeElement = TEXTAREA;
    optedIn.env.searchText = 'release notes';
    const optedInController = optedIn.env.createController();
    await optedInController.checkNow();
    await optedIn.env.advance(IDLE_AUTO_RELOAD_MS * 2);
    expect(optedIn.env.swapUi).not.toHaveBeenCalled();
    optedIn.env.searchText = '';
    await optedIn.env.advance(IDLE_AUTO_RELOAD_MS);
    expect(optedIn.env.swapUi).toHaveBeenCalledTimes(1);
    optedInController.dispose();
  });

  // Minimal failing input: a tab that has been idle for a while detects a UI-only build whose bundle
  // takes longer to download than the attempt is willing to wait.
  it('does not flash the prompt while the new bundle is still downloading', async () => {
    const { env } = createEnv();
    let releaseAssets: () => void = () => undefined;
    env.assetGate = new Promise<void>((resolve) => {
      releaseAssets = resolve;
    });
    const controller = env.createController();
    await env.advance(SILENT_SWAP_FOREGROUND_IDLE_MS);

    await controller.checkNow();
    await env.advance(PREWARM_TIMEOUT_MS);
    expect(env.swapUi).not.toHaveBeenCalled();
    expect(controller.getState().noticeVisible).toBe(false);

    releaseAssets();
    await env.advance(0);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    expect(env.states.some((s) => s.noticeVisible)).toBe(false);
    controller.dispose();
  });

  // Minimal failing input: each row is one way a silent swap can fall through. Before this policy the
  // only automatic path was opted in, where a failed swap legitimately falls back to a page reload;
  // the same fallback without the opt-in (or in a hidden tab) would drop the user's connections unasked.
  it.each([
    { name: 'swap fails, visible, no opt-in', optIn: false, visible: true, swap: 'failed', reloads: 0, notice: true },
    { name: 'swap fails, hidden, no opt-in', optIn: false, visible: false, swap: 'failed', reloads: 0, notice: true },
    { name: 'swap fails, hidden, opted in', optIn: true, visible: false, swap: 'failed', reloads: 0, notice: true },
    // The opt-in still gets its reload fallback; the page is leaving, so no prompt is needed.
    { name: 'swap fails, visible, opted in', optIn: true, visible: true, swap: 'failed', reloads: 1, notice: false },
    {
      name: 'opt-in switched off while the reload fallback is being verified',
      optIn: true,
      visible: true,
      swap: 'failed',
      toggleOffDuringFallback: true,
      reloads: 0,
      notice: true,
    },
    {
      name: 'UI bundle asset is gone, no opt-in',
      optIn: false,
      visible: true,
      failingAsset: '/assets/ui-v2.js',
      swaps: 0,
      reloads: 0,
      notice: true,
    },
    { name: 'swap aborted by activity, no opt-in', optIn: false, visible: true, swap: 'aborted', reloads: 0, notice: false },
  ] as Array<{
    name: string;
    optIn: boolean;
    visible: boolean;
    swap?: UiSwapOutcome;
    failingAsset?: string;
    toggleOffDuringFallback?: boolean;
    swaps?: number;
    reloads: number;
    notice: boolean;
  }>)('never turns a silent swap into an unrequested page reload: $name', async (row) => {
    const { env } = createEnv({
      optIn: row.optIn,
      visible: row.visible,
      failingAsset: row.failingAsset,
    });
    env.swapUi.mockImplementation(async (target) => {
      if (row.swap === 'aborted') {
        // The user started a turn while the new bundle was loading.
        env.busy = true;
        return target.shouldCommit?.() ? 'swapped' : 'aborted';
      }
      return row.swap ?? 'swapped';
    });
    const controller = env.createController();
    if (row.toggleOffDuringFallback) {
      env.onNavFetch = () => controller.setAutoReloadEnabled(false);
    }

    await controller.checkNow();
    await env.advance(row.visible && !row.optIn ? SILENT_SWAP_FOREGROUND_IDLE_MS : IDLE_AUTO_RELOAD_MS);
    await env.advance(PREWARM_TIMEOUT_MS);

    expect(env.swapUi).toHaveBeenCalledTimes(row.swaps ?? 1);
    expect(env.reloadFn).toHaveBeenCalledTimes(row.reloads);
    expect(controller.getState().noticeVisible).toBe(row.notice);
    expect(controller.getState().updating).toBe(row.reloads > 0);
    if (!row.optIn) {
      // Without the opt-in the reload fallback is not even prepared.
      expect(env.fetchedUrls).not.toContain('/');
    }
    if (row.swap === 'failed' && row.reloads === 0) {
      // A build that failed to swap is not staged again on its own, in view or not; the tab only
      // keeps looking for a newer build at the normal polling pace while visible.
      const versionChecks = () => env.fetchedUrls.filter((url) => url === '/version.json').length;
      const checksBefore = versionChecks();
      await env.advance(VERSION_POLL_INTERVAL_MS * 2);
      expect(env.swapUi).toHaveBeenCalledTimes(1);
      expect(versionChecks() - checksBefore).toBe(row.visible ? 2 : 0);
    }
    if (row.swap === 'aborted') {
      // Still pending after the grace period: hand the user the prompt.
      await env.advance(SILENT_SWAP_NOTICE_GRACE_MS);
      expect(controller.getState().noticeVisible).toBe(true);
      expect(env.reloadFn).not.toHaveBeenCalled();
    }
    controller.dispose();
  });

  // Minimal failing input: a build whose runtimeVersion differs from the running shell.
  it('keeps runtime updates behind the prompt: no automatic swap or reload without the opt-in, and never in a hidden tab', async () => {
    const runtimeManifest = { ...UI_ONLY_MANIFEST, version: 'build-rt-v2', runtimeVersion: 'rt-hash-2' };
    const { env } = createEnv({ manifest: runtimeManifest });
    const controller = env.createController();

    await controller.checkNow();
    expect(controller.getState().noticeVisible).toBe(true);
    await env.advance(60 * 60 * 1000);
    env.setVisible(false);
    await env.advance(60 * 60 * 1000);
    env.setVisible(true);
    await env.advance(60 * 60 * 1000);
    expect(env.swapUi).not.toHaveBeenCalled();
    expect(env.reloadFn).not.toHaveBeenCalled();
    controller.dispose();

    // With the opt-in the reload still waits for the tab to be in view.
    const optedIn = createEnv({ optIn: true, visible: false, manifest: runtimeManifest });
    const optedInController = optedIn.env.createController();
    await optedInController.checkNow();
    await optedIn.env.advance(60 * 60 * 1000);
    expect(optedIn.env.reloadFn).not.toHaveBeenCalled();
    optedIn.env.setVisible(true);
    await optedIn.env.advance(0);
    expect(optedIn.env.reloadFn).toHaveBeenCalledTimes(1);
    expect(optedIn.env.swapUi).not.toHaveBeenCalled();
    optedInController.dispose();
  });

  // Minimal failing input: (a) the build this tab just swapped to is offered again (edge skew);
  // (b) a second build lands seconds after a swap; (c) a sibling tab already applied the build.
  it('bounds repeated silent swaps per tab without letting a sibling tab block this one', async () => {
    const { env } = createEnv({ visible: false });
    const first = env.createController();
    await first.checkNow();
    await env.advance(IDLE_AUTO_RELOAD_MS);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    first.dispose();

    // (a) Same build offered again to this tab: no second swap inside the same-version cooldown.
    await env.advance(AUTO_RELOAD_MIN_INTERVAL_MS * 2);
    const again = env.createController();
    await again.checkNow();
    await env.advance(60 * 60 * 1000);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    expect(again.getState().noticeVisible).toBe(true);
    again.dispose();

    // (b) A different build right after a swap waits out the minimum interval, then applies.
    env.tabStorage.setItem(
      UPDATE_LAST_AUTO_SWAP_KEY,
      JSON.stringify({ version: 'build-ui-v2', at: env.nowMs }),
    );
    env.manifest = { ...UI_ONLY_MANIFEST, version: 'build-ui-v3' };
    const next = env.createController({ currentVersion: 'build-ui-v2' });
    await next.checkNow();
    await env.advance(AUTO_RELOAD_MIN_INTERVAL_MS - 1_000);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    await env.advance(1_000);
    expect(env.swapUi).toHaveBeenCalledTimes(2);
    expect(env.swapUi).toHaveBeenLastCalledWith(expect.objectContaining({ version: 'build-ui-v3' }));
    next.dispose();

    // (c) A sibling tab's shared record for the same build must not hold this tab back.
    const sibling = createEnv({ visible: false });
    sibling.env.storage.setItem(
      UPDATE_LAST_AUTO_RELOAD_KEY,
      JSON.stringify({ version: 'build-ui-v2', at: sibling.env.nowMs }),
    );
    const siblingController = sibling.env.createController();
    await siblingController.checkNow();
    await sibling.env.advance(IDLE_AUTO_RELOAD_MS);
    expect(sibling.env.swapUi).toHaveBeenCalledTimes(1);
    expect(env.reloadFn).not.toHaveBeenCalled();
    siblingController.dispose();
  });

  // Minimal failing input: a hidden tab hears about a UI-only build from a sibling tab and swaps through
  // the real shell host, twice in a row, while the user was reading mid-conversation. If the swap were
  // not flagged `auto`, returning to the tab would mark the open conversation read before the user
  // looked at it; if the scroll snapshot expired while hidden, they would come back to a jumped page.
  it('leaves a background swap unnoticeable on return: reading position kept, read receipts held until the user interacts', async () => {
    const { env, win } = createEnv({ visible: false });
    const THREAD_SCROLL = '.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll';
    env.scrollers[THREAD_SCROLL] = { scrollTop: 420, scrollHeight: 2000, clientHeight: 600 };
    let mountedHandover: UiHandoverSnapshot | null | undefined;
    // Each mounted UI owns a controller and disposes it on unmount, exactly as App's effect does.
    const uiModule = (onMount?: (handover?: UiHandoverSnapshot | null) => void) => ({
      mount: (_root: HTMLElement, opts?: { handover?: UiHandoverSnapshot | null }) => {
        onMount?.(opts?.handover);
        const controller = env.createController();
        return { unmount: () => controller.dispose() };
      },
    });
    const shell = createNaraShellHost({
      runtimeVersion: 'rt-hash-1',
      initialVersion: 'build-ui-v1',
      initialUiHash: 'ui-hash-1',
      rootEl: {} as HTMLElement,
      doc: env.doc as unknown as Document,
      win,
      reloadFn: env.reloadFn,
      now: () => env.nowMs,
      loadStylesheet: async () =>
        ({ media: 'not all', dataset: {}, remove: () => undefined }) as unknown as HTMLLinkElement,
      importModule: async () =>
        uiModule((handover) => {
          mountedHandover = handover;
          // A freshly mounted transcript starts at its default position.
          env.scrollers[THREAD_SCROLL]!.scrollTop = 0;
        }),
    });
    setNaraShellHost(shell.host);
    shell.mountInitial(uiModule());

    env.channels.at(-1)?.onmessage?.({
      data: { type: 'update-available', version: 'build-ui-v2' },
    } as MessageEvent);
    await env.advance(IDLE_AUTO_RELOAD_MS);

    expect(shell.host.currentUiVersion).toBe('build-ui-v2');
    expect(mountedHandover?.unattended).toBe(true);
    expect(isUnattendedSwapPending()).toBe(true);
    expect(env.states.some((s) => s.noticeVisible)).toBe(false);

    // A second build ships before the user is back; the position it must keep is the original one,
    // not the default the never-seen v2 transcript was sitting at.
    env.manifest = { ...UI_ONLY_MANIFEST, version: 'build-ui-v3', uiVersion: 'ui-hash-3' };
    env.channels.at(-1)?.onmessage?.({
      data: { type: 'update-available', version: 'build-ui-v3' },
    } as MessageEvent);
    await env.advance(AUTO_RELOAD_MIN_INTERVAL_MS + IDLE_AUTO_RELOAD_MS);
    expect(shell.host.currentUiVersion).toBe('build-ui-v3');
    expect(env.reloadFn).not.toHaveBeenCalled();

    await env.advance(60 * 60 * 1000);
    env.setVisible(true);
    expect(restoreUiHandover(env.doc as unknown as Document, shell.host.pendingHandover, env.nowMs)).toBe(true);
    expect(env.scrollers[THREAD_SCROLL]!.scrollTop).toBe(420);

    expect(isUnattendedSwapPending()).toBe(true);
    env.emitWindow('pointerdown');
    expect(isUnattendedSwapPending()).toBe(false);
    shell.dispose();
  });

  // Minimal failing input: the new UI bundle throws from mount() after the old UI was unmounted, during
  // an unattended swap. The shell used to reload the page right there, bypassing the opt-in.
  it('puts the previous UI back when an unattended swap cannot mount, and only reloads when the user asks', async () => {
    const { env, win } = createEnv({ visible: false });
    let v1Mounts = 0;
    const controllers: Array<ReturnType<typeof env.createController>> = [];
    const stagedLinks: Array<{ removed: boolean }> = [];
    const shell = createNaraShellHost({
      runtimeVersion: 'rt-hash-1',
      initialVersion: 'build-ui-v1',
      initialUiHash: 'ui-hash-1',
      rootEl: {} as HTMLElement,
      doc: env.doc as unknown as Document,
      win,
      reloadFn: env.reloadFn,
      now: () => env.nowMs,
      loadStylesheet: async () => {
        const link = { media: 'not all', dataset: {}, removed: false, remove: () => void (link.removed = true) };
        stagedLinks.push(link);
        return link as unknown as HTMLLinkElement;
      },
      importModule: async () => ({
        mount: () => {
          throw new Error('render crash');
        },
      }),
    });
    setNaraShellHost(shell.host);
    shell.mountInitial({
      mount: () => {
        v1Mounts += 1;
        const controller = env.createController();
        controllers.push(controller);
        return { unmount: () => controller.dispose() };
      },
    });
    env.channels.at(-1)?.onmessage?.({
      data: { type: 'update-available', version: 'build-ui-v2' },
    } as MessageEvent);
    await env.advance(IDLE_AUTO_RELOAD_MS);
    expect(env.reloadFn).not.toHaveBeenCalled();
    expect(v1Mounts).toBe(2);
    expect(shell.host.uiMounted).toBe(true);
    expect(shell.host.currentUiVersion).toBe('build-ui-v1');
    expect(stagedLinks.every((link) => link.removed)).toBe(true);

    // The restored UI is told about the build without any new signal: it offers the prompt at once
    // and does not stage the broken bundle a second time.
    expect(controllers).toHaveLength(2);
    expect(controllers[1]!.getState()).toMatchObject({
      latestVersion: 'build-ui-v2',
      noticeVisible: true,
    });
    await env.advance(60 * 60 * 1000);
    expect(v1Mounts).toBe(2);
    expect(env.reloadFn).not.toHaveBeenCalled();

    // Clicking the prompt is a request: a swap that fails now does reload.
    await controllers[1]!.triggerReload({ visualDelayMs: 0 });
    expect(env.reloadFn).toHaveBeenCalledTimes(1);
    shell.dispose();
  });

  // Minimal failing input: /version.json reports a new build id whose runtime and UI hashes equal the
  // running ones (a docs-, announcement- or worker-only deploy).
  it('treats a redeploy that changed neither bundle as new content only, then picks up the next real UI change', async () => {
    const { env } = createEnv({ manifest: { ...UI_ONLY_MANIFEST, uiVersion: 'ui-hash-1' } });
    const controller = env.createController();

    expect(await controller.checkNow()).toBe(false);
    env.channels[0]?.onmessage?.({
      data: { type: 'update-available', version: 'build-ui-v2' },
    } as MessageEvent);
    await env.advance(SILENT_SWAP_FOREGROUND_IDLE_MS);
    env.setVisible(false);
    await env.advance(IDLE_AUTO_RELOAD_MS * 2);
    expect(controller.getState().updateAvailable).toBe(false);
    expect(env.swapUi).not.toHaveBeenCalled();
    expect(env.fetchedUrls).not.toContain('/assets/ui-v2.js');

    // Announcements ship beside the bundles: the app is told once per such deploy, however many
    // times the same build is reported, so it can re-read them without a remount.
    env.setVisible(true);
    await env.advance(VERSION_POLL_INTERVAL_MS);
    expect(env.contentOnlyDeploys).toBe(1);

    env.manifest = { ...UI_ONLY_MANIFEST, version: 'build-ui-v3' };
    await env.advance(VERSION_POLL_INTERVAL_MS);
    expect(controller.getState().latestVersion).toBe('build-ui-v3');
    controller.dispose();
  });

  // Minimal failing input: a sibling announces build v2; while this tab is still looking v2 up, the
  // server version header reports v3.
  it('does not let a late answer about an older announcement replace a newer pending build', async () => {
    const { env } = createEnv({ visible: false });
    let releaseLookup: () => void = () => undefined;
    env.versionGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const controller = env.createController();

    env.channels[0]?.onmessage?.({
      data: { type: 'update-available', version: 'build-ui-v2' },
    } as MessageEvent);
    notifyObservedServerVersion('build-ui-v3', {
      ...UI_ONLY_MANIFEST,
      version: 'build-ui-v3',
      uiVersion: 'ui-hash-3',
      ui: { entry: '/assets/ui-v3.js', css: [] },
    });
    expect(controller.getState().latestVersion).toBe('build-ui-v3');

    releaseLookup();
    await env.advance(IDLE_AUTO_RELOAD_MS);
    expect(controller.getState().latestVersion).toBe('build-ui-v3');
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    expect(env.swapUi).toHaveBeenCalledWith(expect.objectContaining({ version: 'build-ui-v3' }));
    controller.dispose();
  });
  // Minimal failing input: two sibling announcements (v2, then v3) arrive before the one shared
  // /version.json lookup answers with v3.
  it('follows the server answer when overlapping announcements share one lookup', async () => {
    const { env } = createEnv({ visible: false });
    let releaseLookup: () => void = () => undefined;
    env.versionGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    env.manifest = { ...UI_ONLY_MANIFEST, version: 'build-ui-v3', uiVersion: 'ui-hash-3' };
    const controller = env.createController();

    for (const version of ['build-ui-v2', 'build-ui-v3']) {
      env.channels[0]?.onmessage?.({ data: { type: 'update-available', version } } as MessageEvent);
    }
    releaseLookup();
    await env.advance(IDLE_AUTO_RELOAD_MS);

    expect(controller.getState().latestVersion).toBe('build-ui-v3');
    expect(env.states.some((s) => s.noticeVisible)).toBe(false);
    expect(env.swapUi).toHaveBeenCalledTimes(1);
    expect(env.swapUi).toHaveBeenCalledWith(expect.objectContaining({ version: 'build-ui-v3' }));
    controller.dispose();
  });

  // Minimal failing input: build v3 is detected while v2's bundle is still being staged by the shell.
  it('drops a swap whose build was superseded while it was staging, then applies the newer one', async () => {
    const { env } = createEnv({ visible: false });
    const v3 = {
      ...UI_ONLY_MANIFEST,
      version: 'build-ui-v3',
      uiVersion: 'ui-hash-3',
      ui: { entry: '/assets/ui-v3.js', css: [] },
    };
    const committed: string[] = [];
    env.swapUi.mockImplementation(async (target) => {
      if (target.version === 'build-ui-v2') notifyObservedServerVersion(v3.version, v3);
      if (target.shouldCommit && !target.shouldCommit()) return 'aborted';
      committed.push(target.version);
      return 'swapped';
    });
    const controller = env.createController();

    await controller.checkNow();
    await env.advance(IDLE_AUTO_RELOAD_MS * 2);
    expect(committed).toEqual(['build-ui-v3']);
    controller.dispose();
  });

  // Minimal failing input: build v2 is pending (the app is busy), then the deploy is rolled back to
  // bundles identical to the running ones under a new build id. Each row is one way the tab learns of it.
  it.each([
    {
      route: 'version header',
      learn: () => notifyObservedServerVersion('build-ui-v1-redeploy'),
    },
    {
      route: 'verified manifest from chunk recovery',
      learn: () =>
        notifyObservedServerVersion('build-ui-v1-redeploy', {
          ...UI_ONLY_MANIFEST,
          version: 'build-ui-v1-redeploy',
          uiVersion: 'ui-hash-1',
        }),
    },
    {
      route: 'sibling tab announcement',
      learn: (env: ReturnType<typeof createEnv>['env']) =>
        env.channels[0]?.onmessage?.({
          data: { type: 'update-available', version: 'build-ui-v1-redeploy' },
        } as MessageEvent),
    },
  ])('forgets a pending build once the server is back on the running bundles: $route', async ({ learn }) => {
    const { env } = createEnv({ visible: false });
    env.busy = true;
    const controller = env.createController();
    await controller.checkNow();
    expect(controller.getState().updateAvailable).toBe(true);

    env.manifest = { ...UI_ONLY_MANIFEST, version: 'build-ui-v1-redeploy', uiVersion: 'ui-hash-1' };
    learn(env);
    await env.advance(0);
    expect(controller.getState()).toMatchObject({ updateAvailable: false, noticeVisible: false });

    env.busy = false;
    await env.advance(SILENT_SWAP_NOTICE_GRACE_MS);
    expect(env.swapUi).not.toHaveBeenCalled();
    expect(controller.getState().noticeVisible).toBe(false);
    controller.dispose();
  });
});
