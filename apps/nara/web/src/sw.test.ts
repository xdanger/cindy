/**
 * Test value
 * - Production entry and observable result: the real `web/public/sw.js` is executed in a fresh VM
 *   context per test and driven through its `fetch` / `install` / `activate` / `push` /
 *   `notificationclick` / `message` listeners. Assertions cover what the page and the user see:
 *   which requests the worker answers, the bytes it answers with, whether the network is hit again,
 *   and which notifications are shown, closed or routed.
 * - Rule basis: the worker must never answer `/proxy/*`, `/version.json` or `/sw.js` (a cached
 *   version probe would stop the Thin Shell from ever hot-swapping), must never pin an error page
 *   under an immutable asset URL, and must keep the cache within its byte budget on phones.
 * - Coverage gap: `sw.js` had no test; `pwa.test.ts` only exercises the page side of the
 *   notification protocol.
 * - Minimal failing input: one `GET /version.json`; one `200 text/html` reply for `/assets/a.js`;
 *   a fifth 8 MB asset; a navigation while offline; new HTML whose bundles were never downloaded;
 *   an HTML body that stalls after its headers; an install with no prior navigation.
 * - Tier: unit (in-memory Cache Storage and fetch fakes, fully faked clock).
 */
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORIGIN = 'https://runcindy.com';
const MB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;

const workerSource = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8');

type Listener = (event: unknown) => void;

interface RequestLike {
  method: string;
  url: string;
  mode: string;
  cache: string;
  headers: Headers;
}

function request(
  path: string,
  init: { method?: string; mode?: string; cache?: string; headers?: Record<string, string> } = {},
): RequestLike {
  return {
    method: init.method ?? 'GET',
    url: new URL(path, ORIGIN).href,
    mode: init.mode ?? 'cors',
    cache: init.cache ?? 'default',
    headers: new Headers(init.headers),
  };
}

/** A network reply as the browser would hand it to the worker (same-origin replies are `basic`). */
function reply(
  body: BodyInit | null,
  init: {
    status?: number;
    contentType?: string;
    cacheControl?: string;
    type?: string;
    redirected?: boolean;
  } = {},
): Response {
  const headers = new Headers();
  if (init.contentType) headers.set('content-type', init.contentType);
  if (init.cacheControl) headers.set('cache-control', init.cacheControl);
  const status = init.status ?? 200;
  // The Response constructor rejects status 0, which is what an opaque redirect carries.
  const response = new Response(body, { status: status === 0 ? 200 : status, headers });
  Object.defineProperty(response, 'status', { value: status });
  Object.defineProperty(response, 'type', { value: init.type ?? 'basic' });
  Object.defineProperty(response, 'redirected', { value: init.redirected ?? false });
  return response;
}

const js = (body: BodyInit) => reply(body, { contentType: 'text/javascript; charset=utf-8' });
const html = (body: string) => reply(body, { contentType: 'text/html; charset=utf-8' });
/** Minimal production app HTML: the build marks it with the inline `__NARA_BOOT__` manifest. */
const page = (label: string) => `<title>${label}</title><script>window.__NARA_BOOT__={}</script>`;

class FakeCache {
  readonly entries = new Map<string, Response>();

  private static key(target: string | { url: string }): string {
    return typeof target === 'string' ? new URL(target, ORIGIN).href : target.url;
  }

  async match(target: string | { url: string }): Promise<Response | undefined> {
    return this.entries.get(FakeCache.key(target))?.clone();
  }

  async put(target: string | { url: string }, response: Response): Promise<void> {
    this.entries.set(FakeCache.key(target), response);
  }

  async delete(target: string | { url: string }): Promise<boolean> {
    return this.entries.delete(FakeCache.key(target));
  }

  async keys(): Promise<Array<{ url: string }>> {
    return [...this.entries.keys()].map((url) => ({ url }));
  }
}

class FakeCacheStorage {
  readonly buckets = new Map<string, FakeCache>();
  failing = false;

  async open(name: string): Promise<FakeCache> {
    if (this.failing) throw new Error('Cache Storage unavailable');
    let cache = this.buckets.get(name);
    if (!cache) {
      cache = new FakeCache();
      this.buckets.set(name, cache);
    }
    return cache;
  }

  async keys(): Promise<string[]> {
    if (this.failing) throw new Error('Cache Storage unavailable');
    return [...this.buckets.keys()];
  }

  async delete(name: string): Promise<boolean> {
    return this.buckets.delete(name);
  }

  paths(name: string): string[] {
    return [...(this.buckets.get(name)?.entries.keys() ?? [])].map((url) => new URL(url).pathname);
  }
}

interface FakeNotification {
  data: Record<string, unknown>;
  close: ReturnType<typeof vi.fn>;
}

/** Boots one service worker instance; pass the same storage again to model a worker restart. */
function startWorker(storage = new FakeCacheStorage()) {
  const listeners = new Map<string, Listener>();
  const scope = {
    location: { origin: ORIGIN },
    caches: storage,
    fetch: vi.fn<(input: RequestLike | string, init?: { signal?: AbortSignal }) => Promise<Response>>(),
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: vi.fn(async (): Promise<unknown[]> => []),
      openWindow: vi.fn(async () => null),
    },
    registration: {
      navigationPreload: { enable: vi.fn(async () => undefined) },
      showNotification: vi.fn(async () => undefined),
      getNotifications: vi.fn(async (): Promise<FakeNotification[]> => []),
    },
    addEventListener(type: string, listener: Listener) {
      listeners.set(type, listener);
    },
  };
  vm.runInContext(
    workerSource,
    vm.createContext({
      self: scope,
      URL,
      Response,
      Headers,
      AbortController,
      TextDecoder,
      // Share the faked clock with the worker realm.
      Date,
      setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
      clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    }),
    { filename: 'sw.js' },
  );

  /** Dispatches a lifecycle-style event and waits for everything it kept the worker alive for. */
  async function emit(type: string, fields: Record<string, unknown> = {}): Promise<void> {
    const lifetimes: Array<Promise<unknown>> = [];
    listeners.get(type)?.({
      ...fields,
      waitUntil: (work: Promise<unknown>) => void lifetimes.push(Promise.resolve(work)),
    });
    for (let i = 0; i < lifetimes.length; i += 1) await lifetimes[i];
  }

  function dispatchFetch(req: RequestLike, preloadResponse?: Response | Promise<Response>) {
    const lifetimes: Array<Promise<unknown>> = [];
    let response: Promise<Response> | undefined;
    listeners.get('fetch')?.({
      request: req,
      preloadResponse: Promise.resolve(preloadResponse),
      respondWith: (work: Promise<Response>) => {
        response = Promise.resolve(work);
      },
      waitUntil: (work: Promise<unknown>) => void lifetimes.push(Promise.resolve(work)),
    });
    return {
      response,
      /** Background work the worker asked the browser to wait for (cache writes, eviction). */
      async idle() {
        for (let i = 0; i < lifetimes.length; i += 1) await lifetimes[i];
      },
    };
  }

  /** Fetches through the worker and returns the body the page would read, or null if untouched. */
  async function load(req: RequestLike, preloadResponse?: Response | Promise<Response>): Promise<string | null> {
    const dispatched = dispatchFetch(req, preloadResponse);
    if (!dispatched.response) return null;
    const body = await (await dispatched.response).text();
    await dispatched.idle();
    return body;
  }

  return { scope, storage, emit, dispatchFetch, load };
}

const navigate = (path: string) => request(path, { mode: 'navigate' });

/** The worker fetches page requests as given and its own seeding requests by path. */
const pathOf = (input: RequestLike | string) =>
  new URL(typeof input === 'string' ? input : input.url, ORIGIN).pathname;

/** App HTML as the build emits it: a module entry plus the UI bundle named in `__NARA_BOOT__`. */
const buildHtml = (id: number) =>
  `<script>window.__NARA_BOOT__={"ui":{"entry":"/assets/ui-${id}.js"}}</script>` +
  `<script type="module" src="/assets/index-${id}.js"></script>`;

type Worker = ReturnType<typeof startWorker>;

function goOnline(worker: Worker, deployed: number, bundle: () => Response = () => js('export {};')) {
  worker.scope.fetch.mockImplementation(async (input) =>
    pathOf(input).startsWith('/assets/') ? bundle() : html(buildHtml(deployed)),
  );
}

function openOffline(worker: Worker, path = '/threads') {
  worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
  return worker.load(navigate(path));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('service worker fetch routing', () => {
  it.each([
    ['API proxy call', request('/proxy/cn/device-link/api/threads')],
    ['proxy health probe', request('/proxy/health')],
    ['page navigation under /proxy', navigate('/proxy/auth/callback')],
    ['version probe', request('/version.json', { cache: 'no-cache' })],
    ['version probe opened as a page', navigate('/version.json')],
    ['the worker script itself', request('/sw.js')],
    ['non-GET to an asset URL', request('/assets/ui-a1b2c3d4.js', { method: 'POST' })],
    ['non-GET navigation', request('/threads', { method: 'POST', mode: 'navigate' })],
    ['cross-origin asset', request('https://cdn.example.com/assets/ui-a1b2c3d4.js')],
    ['cross-origin navigation', navigate('https://example.com/')],
    ['Range request for an asset', request('/assets/core-92f1d0bfafc7.wasm', { headers: { range: 'bytes=0-99' } })],
    ['asset URL with a query string', request('/assets/ui-a1b2c3d4.js?v=2')],
    ['only-if-cached probe', request('/assets/ui-a1b2c3d4.js', { cache: 'only-if-cached', mode: 'no-cors' })],
    ['other same-origin static file', request('/announcements.json')],
  ])('leaves %s to the network without touching fetch or Cache Storage', async (_label, req) => {
    const worker = startWorker();

    expect(await worker.load(req)).toBeNull();
    expect(worker.scope.fetch).not.toHaveBeenCalled();
    expect(worker.storage.buckets.size).toBe(0);
  });
});

describe('service worker /assets/* cache', () => {
  it('fetches a hashed asset once, then serves it from cache even when offline', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(js('export const ui = 1;'));

    expect(await worker.load(request('/assets/ui-a1b2c3d4.js'))).toBe('export const ui = 1;');

    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    const cached = worker.dispatchFetch(request('/assets/ui-a1b2c3d4.js'));
    const response = await cached.response!;
    expect(await response.text()).toBe('export const ui = 1;');
    // Module scripts and WebAssembly streaming both reject a reply without the right MIME type.
    expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(worker.scope.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['404', '/assets/gone-a1b2c3d4.js', () => reply('Not found', { status: 404, contentType: 'text/javascript' }), 2],
    ['SPA fallback HTML', '/assets/gone-a1b2c3d4.js', () => html('<!doctype html><div id="root"></div>'), 4],
    ['no-store SPA fallback HTML', '/assets/gone-a1b2c3d4.js', () => reply('<!doctype html>', { contentType: 'text/html', cacheControl: 'no-store' }), 2],
    ['HTML error page for a font', '/assets/KaTeX_Main-a1b2c3d4.woff2', () => html('<h1>Bad gateway</h1>'), 4],
    ['wasm with the wrong MIME type', '/assets/core-92f1d0bfafc7.wasm', () => reply('\0asm', { contentType: 'text/plain' }), 2],
    ['stylesheet with the wrong MIME type', '/assets/ui-a1b2c3d4.css', () => reply('{}', { contentType: 'application/json' }), 2],
    ['partial content', '/assets/ui-a1b2c3d4.js', () => reply('export', { status: 206, contentType: 'text/javascript' }), 2],
    ['redirected reply', '/assets/ui-a1b2c3d4.js', () => reply('x', { contentType: 'text/javascript', redirected: true }), 2],
    ['opaque reply', '/assets/ui-a1b2c3d4.js', () => reply('x', { contentType: 'text/javascript', type: 'opaque' }), 2],
    ['no-store reply', '/assets/ui-a1b2c3d4.js', () => reply('x', { contentType: 'text/javascript', cacheControl: 'no-store' }), 2],
  ])('passes a %s through but asks the network again next time', async (_label, path, makeReply, expectedFetches) => {
    const worker = startWorker();
    worker.scope.fetch.mockImplementation(async () => makeReply());
    const expected = await makeReply().text();

    expect(await worker.load(request(path))).toBe(expected);
    expect(await worker.load(request(path))).toBe(expected);

    expect(worker.scope.fetch).toHaveBeenCalledTimes(expectedFetches);
    expect(worker.storage.paths('nara-sw-v1-assets')).toEqual([]);
  });

  // Production entry: sw.js `fetch` listener for `/assets/*` and navigation/shell caching.
  // Observable behavior: retries once with `cache: 'reload'` when an asset initially returns
  // `200 text/html` (healing a poisoned immutable HTTP cache entry), strips `content-encoding`
  // and `content-length` on decoded cached bodies, and drops an orphaned offline shell if
  // `asset-index.json` reconciliation empties its required assets.
  // Coverage gap: prior sw.test.ts did not test HTTP-cache poison self-healing, decoded header
  // hygiene, or orphaned shell eviction after index loss.
  // Minimal failing input: `/assets/index-new.js` returning `200 text/html` on default fetch and
  // `200 text/javascript` on `cache: 'reload'`; encoded response with `content-encoding: zstd`;
  // missing `asset-index.json` after worker restart.
  // Tier: unit
  it('heals a poisoned 200 text/html asset via cache: reload and strips compression headers on cached replies', async () => {
    const worker = startWorker();
    const seenCaches: Array<string | undefined> = [];
    worker.scope.fetch.mockImplementation(async (_input, init?: { cache?: string }) => {
      seenCaches.push(init?.cache);
      if (init?.cache === 'reload') {
        const res = new Response('export const healed = true;', {
          status: 200,
          headers: {
            'content-type': 'text/javascript; charset=utf-8',
            'content-encoding': 'zstd',
            'content-length': '12',
          },
        });
        Object.defineProperty(res, 'type', { value: 'basic' });
        return res;
      }
      return html('<!doctype html><div id="root"></div>');
    });

    expect(await worker.load(request('/assets/index-new.js'))).toBe('export const healed = true;');
    expect(seenCaches).toEqual([undefined, 'reload']);
    expect(worker.storage.paths('nara-sw-v1-assets')).toEqual(['/assets/index-new.js']);

    const cached = worker.dispatchFetch(request('/assets/index-new.js'));
    const cachedRes = await cached.response!;
    expect(await cachedRes.text()).toBe('export const healed = true;');
    expect(cachedRes.headers.get('content-encoding')).toBeNull();
    expect(cachedRes.headers.get('content-length')).toBeNull();
  });

  it('drops an orphaned offline shell when asset-index reconciliation clears its assets', async () => {
    const storage = new FakeCacheStorage();
    const first = startWorker(storage);
    goOnline(first, 1);
    await first.load(navigate('/'));
    await first.load(request('/assets/index-1.js'));
    await first.load(request('/assets/ui-1.js'));
    expect(storage.paths('nara-sw-v1-shell')).toContain('/');

    // Simulate missing/corrupted asset-index.json across a worker restart.
    const shellCache = await storage.open('nara-sw-v1-shell');
    await shellCache.delete(new URL('/__nara_sw__/asset-index.json', ORIGIN).href);

    const restarted = startWorker(storage);
    restarted.scope.fetch.mockResolvedValueOnce(js('export const fresh = 2;'));
    await restarted.load(request('/assets/index-2.js'));

    // Reconciling the missing index cleared index-1/ui-1 and must also drop the now-broken shell.
    expect(storage.paths('nara-sw-v1-shell')).not.toContain('/');
  });

  it('surfaces a network failure for an asset that was never cached', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(worker.dispatchFetch(request('/assets/ui-a1b2c3d4.js')).response).rejects.toThrow('Failed to fetch');
  });

  it('still serves assets from the network when Cache Storage is unavailable', async () => {
    const worker = startWorker();
    worker.storage.failing = true;
    worker.scope.fetch.mockImplementation(async () => js('export const ui = 1;'));

    expect(await worker.load(request('/assets/ui-a1b2c3d4.js'))).toBe('export const ui = 1;');
  });

  it('evicts the least recently used assets once the 32 MB budget is exceeded', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockImplementation(async () => js(new Uint8Array(8 * MB)));
    const open = async (name: string) => {
      await worker.load(request(`/assets/${name}.js`));
      vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    };

    // Four 8 MB bundles fill the budget exactly; using `gen1` again makes `gen2` the oldest.
    for (const name of ['gen1', 'gen2', 'gen3', 'gen4', 'gen1']) await open(name);
    expect(worker.storage.paths('nara-sw-v1-assets')).toHaveLength(4);

    await open('gen5');

    expect(worker.storage.paths('nara-sw-v1-assets').sort()).toEqual([
      '/assets/gen1.js',
      '/assets/gen3.js',
      '/assets/gen4.js',
      '/assets/gen5.js',
    ]);
  });

  it('keeps at most 300 entries regardless of size', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockImplementation(async () => js('x'));

    for (let i = 0; i <= 300; i += 1) {
      await worker.load(request(`/assets/chunk-${i}.js`));
      vi.setSystemTime(Date.now() + 1000);
    }

    const stored = worker.storage.paths('nara-sw-v1-assets');
    expect(stored).toHaveLength(300);
    expect(stored).not.toContain('/assets/chunk-0.js');
    expect(stored).toContain('/assets/chunk-300.js');
  });

  it('keeps its usage accounting across a worker restart and drops entries it cannot account for', async () => {
    const storage = new FakeCacheStorage();
    const first = startWorker(storage);
    first.scope.fetch.mockImplementation(async () => js(new Uint8Array(8 * MB)));
    for (const name of ['old', 'recent']) {
      await first.load(request(`/assets/${name}.js`));
      vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    }
    // Written without the index, e.g. the worker was killed between the two writes.
    await (await storage.open('nara-sw-v1-assets')).put('/assets/unaccounted.js', js(new Uint8Array(8 * MB)));

    const restarted = startWorker(storage);
    restarted.scope.fetch.mockImplementation(async () => js(new Uint8Array(8 * MB)));
    for (const name of ['new1', 'new2', 'new3']) {
      await restarted.load(request(`/assets/${name}.js`));
      vi.setSystemTime(Date.now() + 2 * HOUR_MS);
    }

    expect(storage.paths('nara-sw-v1-assets').sort()).toEqual([
      '/assets/new1.js',
      '/assets/new2.js',
      '/assets/new3.js',
      '/assets/recent.js',
    ]);
  });

  it('never evicts a bundle the offline shell boots from, however long ago it was used', async () => {
    const worker = startWorker();
    goOnline(worker, 1, () => js(new Uint8Array(8 * MB)));
    await worker.load(navigate('/'));
    await worker.load(request('/assets/ui-1.js'));
    await worker.load(request('/assets/index-1.js'));

    // A tab left open for days hot-swaps through newer UI bundles without reloading the shell.
    for (const name of ['swap-a', 'swap-b', 'swap-c']) {
      vi.setSystemTime(Date.now() + 24 * HOUR_MS);
      await worker.load(request(`/assets/${name}.js`));
    }

    expect(worker.storage.paths('nara-sw-v1-assets').sort()).toEqual([
      '/assets/index-1.js',
      '/assets/swap-b.js',
      '/assets/swap-c.js',
      '/assets/ui-1.js',
    ]);
    expect(await openOffline(worker)).toBe(buildHtml(1));
  });
});

describe('service worker page navigations', () => {
  it('prefers the network, and offline serves the last good shell for any route', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    expect(await worker.load(navigate('/threads/mac/session-1'))).toBe(page('build 1'));

    worker.scope.fetch.mockResolvedValueOnce(html(page('build 2')));
    expect(await worker.load(navigate('/'))).toBe(page('build 2'));

    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await worker.load(navigate('/settings/notifications'))).toBe(page('build 2'));
    // One shell covers every route instead of one copy per visited URL.
    expect(worker.storage.paths('nara-sw-v1-shell').filter((path) => !path.startsWith('/__nara_sw__/'))).toEqual(['/']);
  });

  it('keeps the previous shell until every asset the newer build boots from is cached', async () => {
    const storage = new FakeCacheStorage();
    const worker = startWorker(storage);
    goOnline(worker, 1);
    await worker.load(navigate('/'));
    await worker.load(request('/assets/index-1.js'));
    await worker.load(request('/assets/ui-1.js'));

    // Build 2 ships; its HTML reaches the device but the connection drops before its bundles do.
    goOnline(worker, 2);
    expect(await worker.load(navigate('/'))).toBe(buildHtml(2));
    expect(await openOffline(worker)).toBe(buildHtml(1));

    // The pending shell survives a worker restart and takes over once its last bundle is cached.
    const restarted = startWorker(storage);
    goOnline(restarted, 2);
    await restarted.load(request('/assets/index-2.js'));
    expect(await openOffline(restarted)).toBe(buildHtml(1));
    goOnline(restarted, 2);
    await restarted.load(request('/assets/ui-2.js'));
    expect(await openOffline(restarted)).toBe(buildHtml(2));
  });

  it('falls back to the cached shell after 3 s and still stores the late reply for next time', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    await worker.load(navigate('/'));

    let arrive!: (response: Response) => void;
    worker.scope.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => (arrive = resolve)));
    const slow = worker.dispatchFetch(navigate('/threads'));
    const served = vi.fn();
    void slow.response!.then((response) => response.text()).then(served);

    await vi.advanceTimersByTimeAsync(2999);
    expect(served).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(served).toHaveBeenCalledWith(page('build 1'));

    arrive(html(page('build 2')));
    await slow.idle();
    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await worker.load(navigate('/threads'))).toBe(page('build 2'));
  });

  it('abandons a reply that is still missing 30 s after the cached shell answered', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    await worker.load(navigate('/'));

    let signal!: AbortSignal;
    worker.scope.fetch.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          signal = init!.signal!;
          signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }),
    );
    const dead = worker.dispatchFetch(navigate('/threads'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(await (await dead.response!).text()).toBe(page('build 1'));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    // The worker is no longer kept alive for it.
    await dead.idle();
  });

  // Navigation preload replies are handed over by the browser, so no fetch() abort signal reaches them.
  it.each([
    ['headers', () => ({ preload: new Promise<Response>(() => undefined), cancelled: null })],
    [
      'body',
      () => {
        const cancelled = vi.fn();
        const body = new ReadableStream<Uint8Array>({ cancel: cancelled });
        return { preload: reply(body, { contentType: 'text/html' }), cancelled };
      },
    ],
  ])('lets go of a navigation preload whose %s are still stalled 30 s after the cached shell answered', async (_label, stall) => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    await worker.load(navigate('/'));
    worker.scope.fetch.mockImplementation(async (_input, init) => {
      if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      return html(page('unexpected second request'));
    });

    const { preload, cancelled } = stall();
    const dead = worker.dispatchFetch(navigate('/threads'), preload);
    const released = vi.fn();
    void dead.idle().then(released);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await (await dead.response!).text()).toBe(page('build 1'));

    await vi.advanceTimersByTimeAsync(29_999);
    expect(released).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(released).toHaveBeenCalledTimes(1);
    if (cancelled) expect(cancelled).toHaveBeenCalledTimes(1);
    expect(await openOffline(worker)).toBe(page('build 1'));
  });

  it('does not let a reply that started earlier replace the shell of a later request', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    await worker.load(navigate('/'));

    // A navigation times out; while its reply is still in flight the page pre-warms build 2.
    let arrive!: (response: Response) => void;
    worker.scope.fetch.mockReturnValueOnce(new Promise<Response>((resolve) => (arrive = resolve)));
    const slow = worker.dispatchFetch(navigate('/'));
    await vi.advanceTimersByTimeAsync(3000);
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 2')));
    await worker.load(request('/', { cache: 'no-cache' }));

    arrive(html(page('build 1')));
    await slow.idle();
    expect(await openOffline(worker)).toBe(page('build 2'));
  });

  it('waits for a slow network and reports its failure when no shell has been cached yet', async () => {
    const worker = startWorker();
    let fail!: (error: Error) => void;
    worker.scope.fetch.mockReturnValueOnce(new Promise<Response>((_resolve, reject) => (fail = reject)));
    const first = worker.dispatchFetch(navigate('/'));
    const outcome = vi.fn();
    void first.response!.then(outcome, (error: Error) => outcome(error.message));

    await vi.advanceTimersByTimeAsync(10_000);
    expect(outcome).not.toHaveBeenCalled();

    fail(new TypeError('Failed to fetch'));
    await first.idle();
    expect(outcome).toHaveBeenCalledWith('Failed to fetch');
  });

  it('falls back when the HTML body stalls after the headers arrived in time', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    await worker.load(navigate('/'));

    let body!: ReadableStreamDefaultController<Uint8Array>;
    const stalled = reply(new ReadableStream<Uint8Array>({ start: (controller) => void (body = controller) }), {
      contentType: 'text/html',
    });
    worker.scope.fetch.mockResolvedValueOnce(stalled);
    const slow = worker.dispatchFetch(navigate('/threads'));
    const served = vi.fn();
    void slow.response!.then((response) => response.text()).then(served);

    body.enqueue(new TextEncoder().encode('<title>bui'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(served).toHaveBeenCalledWith(page('build 1'));

    body.close();
    await slow.idle();
  });

  it.each([
    ['server error', () => reply('<h1>502</h1>', { status: 502, contentType: 'text/html' }), page('good')],
    ['client error page', () => reply('<h1>403</h1>', { status: 403, contentType: 'text/html' }), '<h1>403</h1>'],
    ['non-HTML document', () => reply('{"ok":true}', { contentType: 'application/json' }), '{"ok":true}'],
    ['page that is not the built app', () => html('<h2>Nara UI not built yet</h2>'), '<h2>Nara UI not built yet</h2>'],
    ['redirected page', () => reply(page('login'), { contentType: 'text/html', redirected: true }), page('login')],
    ['opaque redirect', () => reply(null, { status: 0, type: 'opaqueredirect' }), ''],
  ])('never stores a %s as the offline shell', async (_label, makeReply, served) => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('good')));
    await worker.load(navigate('/'));

    worker.scope.fetch.mockResolvedValueOnce(makeReply());
    expect(await worker.load(navigate('/threads'))).toBe(served);

    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await worker.load(navigate('/threads'))).toBe(page('good'));
  });

  it('uses the navigation preload outcome instead of fetching the page a second time', async () => {
    const worker = startWorker();

    expect(await worker.load(navigate('/threads'), html(page('preloaded')))).toBe(page('preloaded'));
    expect(worker.scope.fetch).not.toHaveBeenCalled();

    // A failed preload was the network attempt: the shell answers without a second request.
    const failedPreload = Promise.reject<Response>(new TypeError('Connection reset'));
    expect(await worker.load(navigate('/'), failedPreload)).toBe(page('preloaded'));
    expect(worker.scope.fetch).not.toHaveBeenCalled();

    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await worker.load(navigate('/'))).toBe(page('preloaded'));
  });

  it('refreshes the shell from the update pre-warm of `/` without ever answering it from cache', async () => {
    const worker = startWorker();
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 1')));
    await worker.load(navigate('/'));

    // versionUpdate.ts pre-warms the new build with a plain `fetch('/')` before reloading.
    worker.scope.fetch.mockResolvedValueOnce(html(page('build 2')));
    expect(await worker.load(request('/', { cache: 'no-cache' }))).toBe(page('build 2'));

    worker.scope.fetch.mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(worker.dispatchFetch(request('/', { cache: 'no-cache' })).response).rejects.toThrow('Failed to fetch');
    expect(await worker.load(navigate('/'))).toBe(page('build 2'));
  });
});

describe('service worker lifecycle', () => {
  it('activates immediately, drops only its own outdated cache buckets and claims open pages', async () => {
    const storage = new FakeCacheStorage();
    for (const name of ['nara-sw-v0-assets', 'nara-sw-v1-assets', 'nara-sw-v1-shell', 'another-feature']) {
      await storage.open(name);
    }
    const worker = startWorker(storage);

    await worker.emit('install');
    await worker.emit('activate');

    expect(worker.scope.skipWaiting).toHaveBeenCalledTimes(1);
    expect([...storage.buckets.keys()]).toEqual(['nara-sw-v1-assets', 'nara-sw-v1-shell', 'another-feature']);
    expect(worker.scope.registration.navigationPreload.enable).toHaveBeenCalledTimes(1);
    expect(worker.scope.clients.claim).toHaveBeenCalledTimes(1);
    // No page is open (e.g. an update check woken by a push): nothing is downloaded.
    expect(worker.scope.fetch).not.toHaveBeenCalled();
  });

  it('seeds the shell and its boot assets on install so the very next open works offline', async () => {
    const storage = new FakeCacheStorage();
    const worker = startWorker(storage);
    worker.scope.clients.matchAll.mockResolvedValue([{ url: `${ORIGIN}/threads` }]);
    goOnline(worker, 1);

    await worker.emit('install');

    expect(await openOffline(worker, '/settings/appearance')).toBe(buildHtml(1));
    expect(await worker.load(request('/assets/index-1.js'))).toBe('export {};');
    expect(await worker.load(request('/assets/ui-1.js'))).toBe('export {};');

    // A later worker version finds the shell in place and downloads nothing again.
    const updated = startWorker(storage);
    updated.scope.clients.matchAll.mockResolvedValue([{ url: `${ORIGIN}/threads` }]);
    await updated.emit('install');
    expect(updated.scope.fetch).not.toHaveBeenCalled();
  });

  it('stops waiting for the seed after 10 s so a stalled network cannot hold up activation', async () => {
    const worker = startWorker();
    worker.scope.clients.matchAll.mockResolvedValue([{ url: `${ORIGIN}/` }]);
    worker.scope.fetch.mockReturnValue(new Promise<Response>(() => undefined));
    const installed = vi.fn();
    void worker.emit('install').then(installed);

    await vi.advanceTimersByTimeAsync(9999);
    expect(installed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(installed).toHaveBeenCalledTimes(1);
  });

  it('still claims open pages when Cache Storage and navigation preload both fail', async () => {
    const worker = startWorker();
    worker.storage.failing = true;
    worker.scope.registration.navigationPreload.enable.mockRejectedValue(new Error('InvalidStateError'));

    await worker.emit('activate');

    expect(worker.scope.clients.claim).toHaveBeenCalledTimes(1);
  });
});

// The page side of this protocol lives in pwa.ts (`nara:open-notification`,
// `nara:close-thread-notifications`); these pin the worker side so adding fetch handling cannot
// silently break notification delivery or routing.
describe('service worker notifications', () => {
  function notification(threadId: string, requestId?: string): FakeNotification {
    return { data: { threadId, requestId }, close: vi.fn() };
  }

  it('replaces the thread notification on push and never targets another origin', async () => {
    const worker = startWorker();
    const stale = notification('thread-1');
    const other = notification('thread-2');
    worker.scope.registration.getNotifications.mockResolvedValue([stale, other]);

    await worker.emit('push', {
      data: {
        json: () => ({
          title: 'Done',
          body: 'Build finished',
          threadId: 'thread-1',
          url: 'https://evil.example/x',
          icon: '/\\evil.example/icon.png',
          badge: '/\t/evil.example/badge.png',
        }),
      },
    });
    await worker.emit('push', { data: { json: () => ({ title: '   ', body: 'ignored' }) } });

    expect(stale.close).toHaveBeenCalledTimes(1);
    expect(other.close).not.toHaveBeenCalled();
    expect(worker.scope.registration.showNotification).toHaveBeenCalledTimes(1);
    expect(worker.scope.registration.showNotification).toHaveBeenCalledWith(
      'Done',
      expect.objectContaining({
        body: 'Build finished',
        icon: '/app-icon-192.png?v=2',
        badge: '/app-icon-monochrome-512.png?v=1',
        tag: 'nara-thread:thread-1',
        renotify: true,
        data: { threadId: 'thread-1', url: '/', kind: 'push' },
      }),
    );
  });

  it('routes a notification click to the open page, or opens a window when there is none', async () => {
    const worker = startWorker();
    const postMessage = vi.fn();
    const page = { url: `${ORIGIN}/threads`, focus: vi.fn(async () => page), postMessage };
    const click = () => ({
      notification: {
        close: vi.fn(),
        data: { url: '/threads/mac/session-1', threadId: 'mac:session-1', accountScope: 'acct-1' },
      },
    });

    worker.scope.clients.matchAll.mockResolvedValueOnce([page]);
    await worker.emit('notificationclick', click());
    expect(page.focus).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({
      type: 'nara:open-notification',
      url: '/threads/mac/session-1',
      threadId: 'mac:session-1',
      accountScope: 'acct-1',
    });
    expect(worker.scope.clients.openWindow).not.toHaveBeenCalled();

    worker.scope.clients.matchAll.mockResolvedValueOnce([]);
    await worker.emit('notificationclick', click());
    expect(worker.scope.clients.openWindow).toHaveBeenCalledWith('/threads/mac/session-1');
  });

  it('closes notifications on request from the page, scoped by thread and request id', async () => {
    const worker = startWorker();
    const approval = notification('thread-1', 'req-1');
    const nextApproval = notification('thread-1', 'req-2');
    const other = notification('thread-2');
    worker.scope.registration.getNotifications.mockResolvedValue([approval, nextApproval, other]);

    await worker.emit('message', {
      data: { type: 'nara:close-thread-notifications', threadId: 'thread-1', requestId: 'req-1' },
    });
    expect(approval.close).toHaveBeenCalledTimes(1);
    expect(nextApproval.close).not.toHaveBeenCalled();
    expect(other.close).not.toHaveBeenCalled();

    await worker.emit('message', { data: { type: 'nara:close-all-notifications' } });
    expect(nextApproval.close).toHaveBeenCalledTimes(1);
    expect(other.close).toHaveBeenCalledTimes(1);
  });
});
