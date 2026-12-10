/*
 * RunCindy (Nara) Service Worker: lifecycle, offline-capable static caching, notification routing.
 *
 * Fetch routing (anything not listed goes straight to the network, untouched):
 * - `/assets/*` (content-hashed, immutable): cache-first, bounded by bytes and entry count (LRU).
 * - Same-origin page navigations: network-first; the offline shell (the newest app HTML whose
 *   assets are all cached) answers when the network fails, errors (5xx) or stalls past
 *   NAVIGATION_TIMEOUT_MS.
 * - `GET /` from the page (the update pre-warm in versionUpdate.ts): network only, but a good
 *   response becomes the next shell so the reload that follows does not fall back to an old one.
 * Never intercepted: `/proxy/*`, `/version.json`, `/sw.js`, non-GET, cross-origin, Range requests.
 * `/version.json` staying on the network is what lets a shell opened from cache hot-swap or
 * prompt for an update as soon as the device is back online.
 *
 * The page that first registers this worker loaded before anything could be cached, so `install`
 * seeds the shell and the assets it boots from; the next open works offline straight away.
 */
'use strict';

const CACHE_PREFIX = 'nara-sw-';
const ASSET_CACHE = `${CACHE_PREFIX}v1-assets`;
const SHELL_CACHE = `${CACHE_PREFIX}v1-shell`;
// One HTML document serves every route, so a single entry covers `/threads/...`, `/settings/...`.
const SHELL_KEY = '/';
const PENDING_SHELL_KEY = '/__nara_sw__/pending-shell';
const ASSET_INDEX_KEY = '/__nara_sw__/asset-index.json';
// Every asset the HTML boots from: script/style/preload tags and the inline `__NARA_BOOT__` manifest.
const SHELL_ASSET_RE = /["'](\/assets\/[^"'?#\s<>]+)["']/g;
// A full build is ~140 files / ~11 MB and each deploy replaces several multi-MB bundles, so the
// byte budget (not the entry count) is what keeps superseded bundles from piling up on phones.
const MAX_ASSET_BYTES = 32 * 1024 * 1024;
const MAX_ASSET_ENTRIES = 300;
const ASSET_TOUCH_INTERVAL_MS = 60 * 60 * 1000;
const NAVIGATION_TIMEOUT_MS = 3000;
const SEED_TIMEOUT_MS = 10000;
// After the cached shell has answered, how long a late reply may still arrive before it is abandoned.
const LATE_REPLY_GRACE_MS = 30000;
// Injected by scripts/build-web.mjs into production HTML only; a dev server page, a "not built
// yet" page or any other same-origin HTML must never become the offline shell.
const APP_SHELL_MARKER = '__NARA_BOOT__';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  // Runs while the previous worker (or none) still serves the page, so it delays nothing the
  // user is waiting for; the deadline keeps a stalled network from holding up activation.
  event.waitUntil(withDeadline(seedOfflineShell(), SEED_TIMEOUT_MS));
});

// Resolves with null once `ms` have passed; `work` keeps running but is no longer waited for.
function withDeadline(work, ms) {
  let timer;
  const expired = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function decodedHeaders(headers) {
  const copy = new Headers(headers);
  // Once body bytes are read via `.text()` / `.arrayBuffer()`, the payload is decoded;
  // keeping wire `content-encoding` or compressed `content-length` corrupts cached replies.
  copy.delete('content-encoding');
  copy.delete('content-length');
  return copy;
}

async function seedOfflineShell() {
  try {
    if (await readShell()) return;
    // No open page (e.g. an update triggered by a push): nothing to speed up, skip the download.
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (!pages.length) return;
    const order = ++shellRequests;
    const response = await self.fetch(SHELL_KEY);
    if (!isCacheableShell(response)) return;
    const html = await response.text();
    if (!html.includes(APP_SHELL_MARKER)) return;
    await rememberShell(html, decodedHeaders(response.headers), order);
    const cache = await self.caches.open(ASSET_CACHE);
    await Promise.all(
      [...assetPathsIn(html)].map(async (path) => {
        if (await cache.match(path, { ignoreVary: true })) return;
        // The page has just loaded these immutable files, so this is normally an HTTP cache read.
        const asset = await self.fetch(path);
        if (isCacheableAsset(path, asset)) await storeAsset(cache, path, path, asset);
      }),
    );
  } catch {
    // Seeding is an optimisation; the caches fill on the next online open instead.
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await Promise.all([deleteStaleCaches(), enableNavigationPreload()]);
      await self.clients.claim();
    })(),
  );
});

async function deleteStaleCaches() {
  try {
    const names = await self.caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(CACHE_PREFIX) && name !== ASSET_CACHE && name !== SHELL_CACHE)
        .map((name) => self.caches.delete(name)),
    );
  } catch {
    // Cache Storage can be unavailable (private mode, storage pressure); caching is best-effort.
  }
}

// Lets the browser start the navigation request while this worker is still booting.
async function enableNavigationPreload() {
  try {
    if (self.registration.navigationPreload) {
      await self.registration.navigationPreload.enable();
    }
  } catch {
    // Unsupported or disallowed: navigations fall back to a plain fetch.
  }
}

function routeRequest(request) {
  if (request.method !== 'GET' || request.headers.has('range')) return null;
  // DevTools can issue this combination, which fetch() rejects inside a worker.
  if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') return null;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }
  if (url.origin !== self.location.origin) return null;
  const path = url.pathname;
  if (path === '/sw.js' || path === '/version.json' || path === '/proxy' || path.startsWith('/proxy/')) {
    return null;
  }
  // A query string is not part of a hashed asset's identity; do not let it mint cache entries.
  if (path.startsWith('/assets/')) return url.search ? null : 'asset';
  if (request.mode === 'navigate') return 'navigation';
  if (path === '/') return 'shell-refresh';
  return null;
}

self.addEventListener('fetch', (event) => {
  const route = routeRequest(event.request);
  if (route === 'asset') {
    event.respondWith(respondWithAsset(event));
  } else if (route === 'navigation') {
    event.respondWith(respondWithNavigation(event));
  } else if (route === 'shell-refresh') {
    event.respondWith(fetchShellReply(event, self.fetch(event.request)));
  }
});

function contentTypeOf(response) {
  return (response.headers.get('content-type') || '').toLowerCase();
}

function isSameOriginOk(response) {
  return response.status === 200 && response.type === 'basic' && !response.redirected;
}

// Guards against pinning an error page or SPA fallback HTML under an asset URL forever.
function isCacheableAsset(path, response) {
  if (!isSameOriginOk(response)) return false;
  if ((response.headers.get('cache-control') || '').toLowerCase().includes('no-store')) return false;
  const contentType = contentTypeOf(response);
  if (/\.m?js$/i.test(path)) return contentType.includes('javascript');
  if (/\.css$/i.test(path)) return contentType.includes('text/css');
  if (/\.wasm$/i.test(path)) return contentType.includes('application/wasm');
  return !contentType.includes('text/html');
}

function isCacheableShell(response) {
  return isSameOriginOk(response) && contentTypeOf(response).includes('text/html');
}

async function respondWithAsset(event) {
  const request = event.request;
  const path = new URL(request.url).pathname;
  let cache = null;
  try {
    cache = await self.caches.open(ASSET_CACHE);
    const cached = await cache.match(request, { ignoreVary: true });
    if (cached) {
      event.waitUntil(touchAsset(path));
      return cached;
    }
  } catch {
    cache = null;
  }
  let response = await self.fetch(request);
  if (
    isSameOriginOk(response) &&
    contentTypeOf(response).includes('text/html') &&
    !(response.headers.get('cache-control') || '').toLowerCase().includes('no-store') &&
    request.cache !== 'reload' &&
    request.cache !== 'no-store'
  ) {
    // A cacheable `200 text/html` reply for `/assets/*` can linger in the browser's HTTP cache
    // if an earlier SPA fallback was stamped `immutable`; force one network reload to overwrite
    // it (skipping `no-store` replies, which already came fresh from the server).
    try {
      response = await self.fetch(request.url, { cache: 'reload', credentials: 'same-origin' });
    } catch {
      // Keep the initial response if the revalidation attempt fails.
    }
  }
  if (cache && isCacheableAsset(path, response)) {
    event.waitUntil(storeAsset(cache, request, path, response.clone()));
  }
  return response;
}

// The index (path -> size and last use) lives beside the shell so eviction never has to read
// asset bodies. It is loaded once per worker start and reconciled with what is actually stored.
let assetIndexPromise = null;

function loadAssetIndex() {
  if (!assetIndexPromise) {
    assetIndexPromise = readAssetIndex().catch((error) => {
      assetIndexPromise = null;
      throw error;
    });
  }
  return assetIndexPromise;
}

async function readAssetIndex() {
  const index = new Map();
  try {
    const saved = await (await self.caches.open(SHELL_CACHE)).match(ASSET_INDEX_KEY);
    const rows = saved ? await saved.json() : [];
    for (const row of Array.isArray(rows) ? rows : []) {
      const [path, bytes, usedAt] = Array.isArray(row) ? row : [];
      if (typeof path === 'string' && Number.isFinite(bytes) && Number.isFinite(usedAt)) {
        index.set(path, { bytes, usedAt });
      }
    }
  } catch {
    // A missing or unreadable index means nothing is accounted for; the pass below clears it.
  }
  const cache = await self.caches.open(ASSET_CACHE);
  const stored = new Set();
  for (const request of await cache.keys()) {
    const path = new URL(request.url).pathname;
    if (index.has(path)) {
      stored.add(path);
    } else {
      // Unaccounted bytes would escape the budget; the asset is re-fetched on next use.
      await cache.delete(request);
    }
  }
  for (const path of [...index.keys()]) {
    if (!stored.has(path)) index.delete(path);
  }
  // Never keep an offline shell whose boot assets are missing from the reconciled asset cache.
  const shell = await readShell();
  if (shell) {
    const shellHtml = await shell.clone().text();
    for (const path of assetPathsIn(shellHtml)) {
      if (!index.has(path)) {
        await (await self.caches.open(SHELL_CACHE)).delete(SHELL_KEY, { ignoreVary: true });
        break;
      }
    }
  }
  return index;
}

async function storeAsset(cache, request, path, response) {
  try {
    const body = await response.arrayBuffer();
    if (body.byteLength > MAX_ASSET_BYTES) return;
    const index = await loadAssetIndex();
    await cache.put(
      request,
      new Response(body, {
        status: 200,
        statusText: response.statusText,
        headers: decodedHeaders(response.headers),
      }),
    );
    index.set(path, { bytes: body.byteLength, usedAt: Date.now() });
    await persistAssetIndex();
    if (shellPending) await queueShellWork(promotePendingShell);
  } catch {
    // Quota or storage errors only cost a later re-fetch.
  }
}

async function touchAsset(path) {
  try {
    const entry = (await loadAssetIndex()).get(path);
    const now = Date.now();
    if (!entry || now - entry.usedAt < ASSET_TOUCH_INTERVAL_MS) return;
    entry.usedAt = now;
    await persistAssetIndex();
  } catch {
    // Recency is advisory; a failed update only makes eviction order less precise.
  }
}

let assetIndexWrite = null;
let assetIndexDirty = false;

// Coalesces bursts (a cold open touches dozens of assets) into one eviction pass and one write.
function persistAssetIndex() {
  assetIndexDirty = true;
  if (!assetIndexWrite) {
    assetIndexWrite = (async () => {
      try {
        while (assetIndexDirty) {
          assetIndexDirty = false;
          // Shares the shell queue so the pinned set cannot go stale mid-pass.
          await queueShellWork(evictAndWriteAssetIndex);
        }
      } finally {
        assetIndexWrite = null;
      }
    })();
  }
  return assetIndexWrite;
}

async function evictAndWriteAssetIndex() {
  const index = await loadAssetIndex();
  let bytes = 0;
  for (const entry of index.values()) bytes += entry.bytes;
  if (index.size > MAX_ASSET_ENTRIES || bytes > MAX_ASSET_BYTES) {
    const cache = await self.caches.open(ASSET_CACHE);
    // A long-lived tab can hot-swap through many builds without ever touching the bundles the
    // offline shell boots from; evicting those would turn the next offline open into a blank page.
    const shellCache = await self.caches.open(SHELL_CACHE);
    const [shell, pending] = await Promise.all([
      shellCache.match(SHELL_KEY, { ignoreVary: true }),
      shellCache.match(PENDING_SHELL_KEY, { ignoreVary: true }),
    ]);
    const pinned = new Set();
    if (shell) {
      for (const path of assetPathsIn(await shell.text())) pinned.add(path);
    }
    if (pending) {
      for (const path of assetPathsIn(await pending.text())) pinned.add(path);
    }
    const leastRecentFirst = [...index].sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [path, entry] of leastRecentFirst) {
      if (index.size <= MAX_ASSET_ENTRIES && bytes <= MAX_ASSET_BYTES) break;
      if (pinned.has(path)) continue;
      await cache.delete(new URL(path, self.location.origin).href, { ignoreVary: true });
      index.delete(path);
      bytes -= entry.bytes;
    }
  }
  const rows = [...index].map(([path, entry]) => [path, entry.bytes, entry.usedAt]);
  await (await self.caches.open(SHELL_CACHE)).put(
    ASSET_INDEX_KEY,
    new Response(JSON.stringify(rows), { headers: { 'content-type': 'application/json' } }),
  );
}

async function readShell() {
  try {
    return (await (await self.caches.open(SHELL_CACHE)).match(SHELL_KEY, { ignoreVary: true })) || null;
  } catch {
    return null;
  }
}

// A new build's HTML is held as "pending" and only becomes the offline shell once every asset it
// boots from is cached. Otherwise a shell stored just before the network dropped (or one that
// arrived after the timeout, which no page ever loaded) would open offline to a blank page while
// the previous, fully cached build could still have started.
let shellPending = true; // A restarted worker cannot know; the first check settles it.
let shellWork = Promise.resolve();
// Shell fetches are numbered in start order so one that finishes late (a reply arriving long
// after the timeout) cannot replace the HTML of a request that started after it.
let shellRequests = 0;
let newestRememberedRequest = 0;

function queueShellWork(work) {
  shellWork = shellWork.then(work, work).catch(() => undefined);
  return shellWork;
}

function assetPathsIn(html) {
  return new Set([...html.matchAll(SHELL_ASSET_RE)].map((match) => match[1]));
}

function rememberShell(html, headers, order) {
  return queueShellWork(async () => {
    if (order < newestRememberedRequest) return;
    newestRememberedRequest = order;
    await (await self.caches.open(SHELL_CACHE)).put(PENDING_SHELL_KEY, new Response(html, { headers }));
    shellPending = true;
    await promotePendingShell();
  });
}

async function promotePendingShell() {
  const cache = await self.caches.open(SHELL_CACHE);
  const pending = await cache.match(PENDING_SHELL_KEY);
  if (pending) {
    const index = await loadAssetIndex();
    for (const path of assetPathsIn(await pending.clone().text())) {
      if (!index.has(path)) return;
    }
    await cache.put(SHELL_KEY, pending);
    await cache.delete(PENDING_SHELL_KEY);
  }
  shellPending = false;
}

// Reads app HTML in full before answering, so a deadline set by the caller also covers a body
// that stalls after the headers arrived, and remembers it as the next offline shell. The
// lifetime is registered synchronously so a reply that lands after the deadline is still kept.
function fetchShellReply(event, network, signal) {
  const order = ++shellRequests;
  let remembered;
  const reply = network.then(async (response) => {
    if (!isCacheableShell(response)) return response;
    const html = await readText(response, signal);
    const headers = decodedHeaders(response.headers);
    if (html.includes(APP_SHELL_MARKER)) remembered = rememberShell(html, headers, order);
    return new Response(html, { status: 200, statusText: response.statusText, headers });
  });
  event.waitUntil(reply.then(() => remembered, () => undefined));
  return reply;
}

// `response.text()` cannot be interrupted. Reading through a reader lets `signal` cancel the body
// itself, which also covers a navigation preload reply that no fetch() signal can reach.
async function readText(response, signal) {
  if (!signal || !response.body) return response.text();
  const reader = response.body.getReader();
  const cancel = () => reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) throw new Error('Shell reply abandoned');
    return text + decoder.decode();
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

async function fetchNavigation(event, signal) {
  // A preload whose headers never arrive must not outlive the signal either.
  const preloaded = await new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Shell reply abandoned')), { once: true });
    Promise.resolve(event.preloadResponse).then(resolve, reject);
  });
  // `undefined` means preload is unsupported or off. A preload that failed was already a network
  // attempt; fetching again would send a second request down the same bad connection.
  return preloaded || self.fetch(event.request, { signal });
}

async function respondWithNavigation(event) {
  const abandon = new AbortController();
  // Passing our own signal replaces the request's, so keep honouring a navigation the user cancels.
  const pageSignal = event.request.signal;
  if (pageSignal) pageSignal.addEventListener('abort', () => abandon.abort(), { once: true });
  const reply = fetchShellReply(event, fetchNavigation(event, abandon.signal), abandon.signal);
  const shell = await readShell();
  if (!shell) return reply;
  let response;
  try {
    response = await withDeadline(reply, NAVIGATION_TIMEOUT_MS);
  } catch {
    return shell;
  }
  if (response && response.status < 500) return response;
  if (!response) {
    // Still worth keeping if it lands soon, but repeated reloads on a dead connection must not
    // leave a growing pile of requests waiting forever.
    const giveUp = setTimeout(() => abandon.abort(), LATE_REPLY_GRACE_MS);
    const settle = () => clearTimeout(giveUp);
    reply.then(settle, settle);
  }
  return shell;
}

function sanitizeSameOriginUrl(rawUrl, fallback) {
  if (typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;
  try {
    const resolved = new URL(trimmed, self.location.origin);
    if (
      resolved.origin !== self.location.origin ||
      !resolved.pathname.startsWith('/') ||
      resolved.pathname.startsWith('//')
    ) {
      return fallback;
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return fallback;
  }
}

function sanitizeTargetUrl(rawUrl) {
  return sanitizeSameOriginUrl(rawUrl, '/');
}

function isSameOriginClient(client) {
  try {
    return new URL(client.url).origin === self.location.origin;
  } catch {
    return false;
  }
}

function matchesTargetPath(client, targetUrl) {
  try {
    const clientUrl = new URL(client.url);
    const target = new URL(targetUrl, self.location.origin);
    return clientUrl.origin === target.origin && clientUrl.pathname === target.pathname;
  } catch {
    return false;
  }
}

async function focusAndNavigateClient(client, targetUrl, threadId, accountScope) {
  let activeClient = client;
  try {
    if (typeof client.focus === 'function') {
      activeClient = (await client.focus()) || client;
    }
  } catch {
    // Some browsers disallow focus() in certain contexts; still post navigation message.
  }
  try {
    activeClient.postMessage({
      type: 'nara:open-notification',
      url: targetUrl,
      threadId: typeof threadId === 'string' ? threadId : null,
      accountScope: typeof accountScope === 'string' ? accountScope : null,
    });
  } catch {
    // Ignore message delivery errors if client closed during focus.
  }
}

async function closeNotificationsForThread(threadId, requestId) {
  if (typeof threadId !== 'string' || !threadId) return;
  try {
    const list = await self.registration.getNotifications();
    for (const notification of list) {
      if (!notification.data || notification.data.threadId !== threadId) continue;
      if (typeof requestId === 'string' && requestId && notification.data.requestId !== requestId) {
        continue;
      }
      notification.close();
    }
  } catch {
    // Ignore getNotifications failures on unsupported platforms.
  }
}

async function closeAllNotifications() {
  try {
    const list = await self.registration.getNotifications();
    for (const notification of list) {
      notification.close();
    }
  } catch {
    // Ignore getNotifications failures on unsupported platforms.
  }
}

function isValidPushPayload(payload) {
  return (
    Boolean(payload) &&
    typeof payload === 'object' &&
    typeof payload.title === 'string' &&
    payload.title.trim().length > 0 &&
    typeof payload.body === 'string'
  );
}

self.addEventListener('push', (event) => {
  let payload = null;
  try {
    payload = event.data ? event.data.json() : null;
  } catch {
    payload = null;
  }
  if (!isValidPushPayload(payload)) return;

  const targetUrl = sanitizeTargetUrl(payload.url || payload.threadURL || '/');
  const threadId = typeof payload.threadId === 'string' ? payload.threadId : null;

  event.waitUntil(
    (async () => {
      if (threadId) {
        await closeNotificationsForThread(threadId);
      }
      const tag =
        typeof payload.tag === 'string' && payload.tag
          ? payload.tag
          : threadId
            ? `nara-thread:${threadId}`
            : undefined;
      const options = {
        body: payload.body,
        icon: sanitizeSameOriginUrl(payload.icon, '/app-icon-192.png?v=2'),
        badge: sanitizeSameOriginUrl(payload.badge, '/app-icon-monochrome-512.png?v=1'),
        tag,
        ...(tag ? { renotify: true } : {}),
        requireInteraction: Boolean(payload.requireInteraction),
        data: {
          threadId,
          url: targetUrl,
          kind: typeof payload.kind === 'string' ? payload.kind : 'push',
        },
      };
      await self.registration.showNotification(payload.title, options);
    })(),
  );
});

self.addEventListener('notificationclick', (event) => {
  const data = event.notification && event.notification.data && typeof event.notification.data === 'object'
    ? event.notification.data
    : {};
  const targetUrl = sanitizeTargetUrl(data.url || data.threadURL || '/');
  const threadId = typeof data.threadId === 'string' ? data.threadId : null;
  const accountScope = typeof data.accountScope === 'string' ? data.accountScope : null;

  event.notification.close();
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const existing =
        clients.find((client) => matchesTargetPath(client, targetUrl)) ||
        clients.find((client) => isSameOriginClient(client));
      if (existing) {
        await focusAndNavigateClient(existing, targetUrl, threadId, accountScope);
      } else if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'nara:close-thread-notifications' && typeof data.threadId === 'string') {
    const reqId = typeof data.requestId === 'string' ? data.requestId : null;
    const promise = closeNotificationsForThread(data.threadId, reqId);
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(promise);
    }
  } else if (data.type === 'nara:close-all-notifications') {
    const promise = closeAllNotifications();
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(promise);
    }
  }
});
