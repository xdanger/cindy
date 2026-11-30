import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  UPDATE_LAST_RELOAD_KEY,
  UPDATE_NOTICE_LAST_SHOWN_KEY,
  createIdleReloadScheduler,
  createVersionUpdateController,
  extractAssetUrlsFromHtml,
  getRemainingNoticeCooldownMs,
  prewarmLatestAssets,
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

  it('respects 4h notice cooldown, pre-warms assets, and waits 320ms visual delay before reload', async () => {
    let nowMs = 100_000_000;
    const storage = createMemoryStorage({
      [UPDATE_NOTICE_LAST_SHOWN_KEY]: String(nowMs - 3 * 60 * 60 * 1000), // 1h remaining
    });
    expect(getRemainingNoticeCooldownMs(storage, nowMs)).toBe(60 * 60 * 1000);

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
    const states: Array<{ noticeVisible: boolean; updating: boolean; prewarmed: boolean }> = [];

    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage,
      reloadFn,
      now: () => nowMs,
      isBusy: () => true, // prevent idle auto-reload during this test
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
    // Update is detected & pre-warmed, but notice is still gated by the remaining 1h cooldown.
    expect(controller.getState().updateAvailable).toBe(true);
    expect(controller.getState().noticeVisible).toBe(false);
    expect(controller.getState().prewarmed).toBe(true);

    // Advance past remaining 1h cooldown -> notice becomes visible.
    nowMs += 60 * 60 * 1000;
    vi.advanceTimersByTime(60 * 60 * 1000);
    expect(controller.getState().noticeVisible).toBe(true);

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

  it('re-arms an already-idle visible tab when a build arrives and aborts auto-reload if user becomes busy mid-prewarm', async () => {
    let nowMs = 200_000_000;
    let busy = false;
    let resolvePrewarm!: (res: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return Promise.resolve(new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 }));
      }
      return new Promise<Response>((resolve) => {
        resolvePrewarm = resolve;
      });
    }) as unknown as typeof fetch;

    const reloadFn = vi.fn();
    const controller = createVersionUpdateController({
      currentVersion: 'build-v1',
      fetchImpl: fetchMock,
      storage: createMemoryStorage(),
      reloadFn,
      now: () => nowMs,
      isBusy: () => busy,
      onStateChange: () => {},
    });

    // Tab stays visible and idle for 20 minutes BEFORE any update ships.
    nowMs += 20 * 60 * 1000;
    vi.advanceTimersByTime(20 * 60 * 1000);
    expect(reloadFn).not.toHaveBeenCalled();

    // Now an update is detected; the already-idle scheduler wakes up immediately.
    await controller.checkNow();
    vi.advanceTimersByTime(0);
    expect(controller.getState().updating).toBe(true);

    // User begins typing / attaching a file while prewarm is still slow!
    busy = true;
    resolvePrewarm(new Response('<html></html>', { status: 200 }));
    await vi.advanceTimersByTimeAsync(0);

    // Auto-reload MUST abort instead of discarding the new draft.
    expect(reloadFn).not.toHaveBeenCalled();
    expect(controller.getState().updating).toBe(false);

    controller.dispose();
  });

  it('aborts automatic reload when asset prewarm fails so offline sessions stay usable', async () => {
    let nowMs = 300_000_000;
    const storage = createMemoryStorage();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/version.json') {
        return new Response(JSON.stringify({ version: 'build-v2' }), { status: 200 });
      }
      throw new Error('offline');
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

    await controller.checkNow();
    nowMs += 15 * 60 * 1000;
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000);

    expect(reloadFn).not.toHaveBeenCalled();
    expect(controller.getState().updating).toBe(false);
    expect(storage.getItem(UPDATE_LAST_RELOAD_KEY)).toBeNull();

    controller.dispose();
  });
});
