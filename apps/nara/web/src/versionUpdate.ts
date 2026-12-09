/**
 * Client-side version update detector, asset pre-warmer, and guarded auto-reloader for Nara.
 *
 * Design notes (modeled after Amp's update flow, adapted for Nara's pure SPA + Cloudflare Assets):
 * - Polls `/version.json` (`cache: 'no-cache'`) every 5 minutes and on tab return.
 * - Pre-warms newly deployed `/assets/*` JS/CSS bundles into browser HTTP cache BEFORE calling
 *   `window.location.reload()`, pairing with `index.html`'s inline theme + static app shell
 *   and IndexedDB SWR hydration so reloads feel instantaneous with zero white flash.
 * - Updates are applied by risk tier:
 *   - A redeploy that changed neither bundle is not an update for this tab and is ignored.
 *   - UI-only builds (same runtime, hot-swappable through the Thin Shell with zero disconnect) are
 *     applied silently by default: in a background tab, or in the foreground after a longer idle
 *     pause with no focused input. A silent swap that fails or aborts never becomes a page reload;
 *     the update prompt appears instead (immediately on failure, otherwise after a grace period),
 *     and the failed build is not retried automatically in that tab.
 *   - Builds that need a full page reload show the rail/sidebar update prompt immediately and
 *     reload automatically when auto-reload is on (the default; `AUTO_RELOAD_ON_UPDATE_KEY` = '0'
 *     opts out), the tab is visible, and the idle / long-absence conditions hold.
 * - Every automatic path requires being online, pre-warmed assets, a non-busy app (no running
 *   threads, no unsent draft, no open modal), and clear loop-protection / backoff cooldowns.
 */

import {
  getNaraBootConfig,
  getNaraShellHost,
  getObservedVersionBus,
  isSafeUiBundleManifest,
  type NaraShellHost,
  type NaraUiBundleManifest,
} from './shellHost';

export const VERSION_POLL_INTERVAL_MS = 5 * 60 * 1000;
export const IDLE_AUTO_RELOAD_MS = 10 * 1000;
export const LONG_ABSENCE_RELOAD_MS = 30 * 60 * 1000;
export const AUTO_RELOAD_MIN_INTERVAL_MS = 60 * 1000;
export const AUTO_RELOAD_SAME_VERSION_COOLDOWN_MS = 4 * 60 * 60 * 1000;
export const AUTO_RELOAD_PREWARM_RETRY_BASE_MS = 60 * 1000;
export const RELOAD_VISUAL_DELAY_MS = 320;
export const PREWARM_TIMEOUT_MS = 1_500;
export const PREWARM_STALL_TIMEOUT_MS = 10_000;
/** How long a UI-only update may stay pending before the update prompt is shown anyway. */
export const SILENT_SWAP_NOTICE_GRACE_MS = 2 * 60 * 1000;
/**
 * Idle time before a visible tab is swapped without the opt-in. Longer than the opt-in threshold:
 * the user never asked for this, so a short pause while reading must not remount the UI.
 */
export const SILENT_SWAP_FOREGROUND_IDLE_MS = 60 * 1000;

export const UPDATE_LAST_RELOAD_KEY = 'nara_update_last_reload_at_v1';
export const UPDATE_LAST_AUTO_RELOAD_KEY = 'nara_update_last_auto_reload_v1';
export const AUTO_RELOAD_ON_UPDATE_KEY = 'nara_auto_reload_on_update_v1';
/** Per-tab (`sessionStorage`) record of the last automatic hot swap, so sibling tabs each swap on their own. */
export const UPDATE_LAST_AUTO_SWAP_KEY = 'nara_update_last_auto_swap_v1';
export const NARA_VERSION_HEADER = 'x-nara-version';
const UPDATE_SYNC_CHANNEL = 'nara_version_update_v1';

type ObservedVersionListener = (version: string, manifest?: VersionManifest) => void;

/**
 * Reports a server build version observed passively on a same-origin response header
 * (`x-nara-version`) or verified during chunk recovery, allowing active version update
 * controllers to react immediately instead of waiting for the 5-minute poll timer.
 */
export function notifyObservedServerVersion(
  version: string | null | undefined,
  manifest?: VersionManifest,
): void {
  if (typeof version !== 'string') return;
  const trimmed = version.trim();
  if (!trimmed || trimmed === 'dev') return;
  const bus = getObservedVersionBus();
  bus.lastObserved = trimmed;
  bus.lastManifest = manifest && manifest.version === trimmed ? manifest : undefined;
  for (const listener of [...bus.listeners]) {
    try {
      listener(trimmed, bus.lastManifest as VersionManifest | undefined);
    } catch {
      // Ignore listener errors so fetch callers are never disrupted
    }
  }
}

export function resetObservedServerVersion(): void {
  const bus = getObservedVersionBus();
  bus.lastObserved = null;
  bus.lastManifest = undefined;
}

export function subscribeObservedServerVersion(listener: ObservedVersionListener): () => void {
  const bus = getObservedVersionBus();
  const wrapped = (version: string, manifest?: unknown) => {
    listener(version, manifest as VersionManifest | undefined);
  };
  bus.listeners.add(wrapped);
  return () => {
    bus.listeners.delete(wrapped);
  };
}

function isSameOriginProxyRequest(input: RequestInfo | URL, origin: string): boolean {
  try {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : typeof Request !== 'undefined' && input instanceof Request
            ? input.url
            : '';
    if (!rawUrl) return false;
    const parsed = new URL(rawUrl, origin);
    return parsed.origin === origin && parsed.pathname.startsWith('/proxy/');
  } catch {
    return false;
  }
}

const VERSION_OBSERVER_WRAPPED = Symbol('nara.versionHeaderObserver');

/**
 * Lightly wraps `target.fetch` to read `x-nara-version` from same-origin `/proxy/*`
 * responses without inspecting or buffering response bodies. Returns a `dispose` callback
 * that restores the original `fetch`.
 */
export function installVersionHeaderObserver(
  target: Pick<typeof globalThis, 'fetch'> & { location?: { origin?: string } } = globalThis,
): () => void {
  const originalFetch = target.fetch;
  if (typeof originalFetch !== 'function') return () => undefined;
  if ((originalFetch as unknown as Record<symbol, unknown>)[VERSION_OBSERVER_WRAPPED]) {
    return () => undefined;
  }
  const wrappedFetch: typeof fetch = function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const origin = target.location?.origin;
    const shouldInspect = Boolean(origin && isSameOriginProxyRequest(input, origin));
    const result = originalFetch.call(this, input, init);
    if (!shouldInspect) return result;
    return result.then((response) => {
      try {
        const headerVersion = response?.headers?.get?.(NARA_VERSION_HEADER);
        if (headerVersion) {
          notifyObservedServerVersion(headerVersion);
        }
      } catch {
        // Ignore header inspection errors
      }
      return response;
    });
  };
  (wrappedFetch as unknown as Record<symbol, unknown>)[VERSION_OBSERVER_WRAPPED] = true;
  target.fetch = wrappedFetch;
  return () => {
    if (target.fetch === wrappedFetch) {
      target.fetch = originalFetch;
    }
  };
}

export type AutoReloadReason = 'idle' | 'return';

export type VersionUpdateStorage = Pick<Storage, 'getItem' | 'setItem'> &
  Partial<Pick<Storage, 'removeItem'>>;

export interface VersionManifest {
  version: string;
  runtimeVersion?: string;
  uiVersion?: string;
  ui?: NaraUiBundleManifest;
  builtAt?: string;
}

export interface LastAutoReloadRecord {
  version: string;
  at: number;
}

export interface VersionUpdateState {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  noticeVisible: boolean;
  updating: boolean;
  prewarmed: boolean;
  lastCheckedAt: number | null;
  autoReloadEnabled: boolean;
}

export function getCurrentBuildVersion(): string {
  const shellVersion = getNaraShellHost()?.currentUiVersion?.trim();
  if (shellVersion) return shellVersion;
  const bootVersion = getNaraBootConfig()?.version?.trim();
  if (bootVersion) return bootVersion;
  try {
    if (typeof __NARA_BUILD_VERSION__ === 'string' && __NARA_BUILD_VERSION__.trim()) {
      return __NARA_BUILD_VERSION__.trim();
    }
  } catch {
    // Fallback outside Vite define (e.g., vitest)
  }
  return 'dev';
}

export function getCurrentRuntimeVersion(): string {
  const shellRuntime = getNaraShellHost()?.runtimeVersion?.trim();
  if (shellRuntime) return shellRuntime;
  const bootRuntime = getNaraBootConfig()?.runtimeVersion?.trim();
  if (bootRuntime) return bootRuntime;
  return 'dev';
}

export function readAutoReloadOnUpdate(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(AUTO_RELOAD_ON_UPDATE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function writeAutoReloadOnUpdate(
  enabled: boolean,
  storage: (Pick<Storage, 'setItem'> & Partial<Pick<Storage, 'removeItem'>>) | null | undefined,
): void {
  if (!storage) return;
  try {
    storage.setItem(AUTO_RELOAD_ON_UPDATE_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage quota errors
  }
}

export function readLastReloadAt(
  storage: Pick<Storage, 'getItem'> | null | undefined,
): number | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(UPDATE_LAST_RELOAD_KEY);
    if (raw === null) return null;
    const ts = Number(raw);
    return Number.isFinite(ts) ? ts : null;
  } catch {
    return null;
  }
}

export function markLastReloadAt(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  now = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(UPDATE_LAST_RELOAD_KEY, String(now));
  } catch {
    // Ignore storage quota errors
  }
}

export function readLastAutoReload(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  key: string = UPDATE_LAST_AUTO_RELOAD_KEY,
): LastAutoReloadRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const version = (parsed as { version?: unknown }).version;
    const at = (parsed as { at?: unknown }).at;
    if (typeof version !== 'string' || !version.trim()) return null;
    if (typeof at !== 'number' || !Number.isFinite(at)) return null;
    return { version: version.trim(), at };
  } catch {
    return null;
  }
}

export function markLastAutoReload(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  version: string,
  now = Date.now(),
  key: string = UPDATE_LAST_AUTO_RELOAD_KEY,
): void {
  if (!storage || !version.trim()) return;
  try {
    storage.setItem(key, JSON.stringify({ version: version.trim(), at: now }));
  } catch {
    // Ignore storage quota errors
  }
}

/**
 * Extracts same-origin Vite hashed asset URLs (`/assets/*.js`, `/assets/*.css`, `/assets/*.wasm`) from index HTML.
 * Rejects any non-`/assets/` or cross-origin URLs so pre-warming is strictly scoped to Nara's own bundle.
 */
export function extractAssetUrlsFromHtml(html: string): string[] {
  const urls = new Set<string>();
  const attrRe = /(?:src|href)\s*=\s*["'](\/assets\/[^"'?#\s]+\.(?:js|css|wasm)(?:\?[^"'\s]*)?)["']/gi;
  for (const match of html.matchAll(attrRe)) {
    const candidate = match[1];
    if (candidate && !candidate.includes('..') && !candidate.startsWith('//')) {
      urls.add(candidate);
    }
  }
  return [...urls];
}

export async function fetchVersionManifest(
  fetchImpl: typeof fetch = fetch,
  url = '/version.json',
): Promise<VersionManifest | null> {
  try {
    const res = await fetchImpl(url, {
      cache: 'no-cache',
      headers: { 'cache-control': 'no-cache' },
      credentials: 'same-origin',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== 'object') return null;
    const rec = data as {
      version?: unknown;
      runtimeVersion?: unknown;
      uiVersion?: unknown;
      ui?: unknown;
      builtAt?: unknown;
    };
    const version = rec.version;
    const builtAt = rec.builtAt;
    if (typeof version !== 'string' || !version.trim()) return null;
    const runtimeVersion =
      typeof rec.runtimeVersion === 'string' && rec.runtimeVersion.trim()
        ? rec.runtimeVersion.trim()
        : undefined;
    const uiVersion =
      typeof rec.uiVersion === 'string' && rec.uiVersion.trim()
        ? rec.uiVersion.trim()
        : undefined;
    const ui = isSafeUiBundleManifest(rec.ui)
      ? { entry: rec.ui.entry, css: [...rec.ui.css] }
      : undefined;
    return {
      version: version.trim(),
      ...(runtimeVersion ? { runtimeVersion } : {}),
      ...(uiVersion ? { uiVersion } : {}),
      ...(ui ? { ui } : {}),
      ...(typeof builtAt === 'string' ? { builtAt } : {}),
    };
  } catch {
    return null;
  }
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error('aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function readTextWithProgress(
  res: Response,
  signal: AbortSignal | undefined,
  onProgress?: () => void,
): Promise<string> {
  onProgress?.();
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await raceWithAbort(res.text(), signal);
    onProgress?.();
    return text;
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let html = '';
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        onProgress?.();
        html += decoder.decode(value, { stream: true });
      }
    }
    html += decoder.decode();
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
  return html;
}

async function drainBodyWithProgress(
  res: Response,
  signal: AbortSignal | undefined,
  onProgress?: () => void,
): Promise<void> {
  onProgress?.();
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    await raceWithAbort(res.arrayBuffer(), signal);
    onProgress?.();
    return;
  }
  const reader = body.getReader();
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal);
      if (done) break;
      if (value && value.byteLength > 0) {
        onProgress?.();
      }
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    throw err;
  }
}

export function extractBootVersionFromHtml(html: string): string | null {
  const match = /__NARA_BOOT__\s*=\s*\{[^<]*?"version"\s*:\s*"([^"]+)"/.exec(html);
  const version = match?.[1]?.trim();
  return version || null;
}

function isValidPrewarmAssetResponse(assetUrl: string, res: Response): boolean {
  if (!res.ok) return false;
  const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
  if (!contentType || contentType.includes('text/html')) return false;
  const cleanPath = assetUrl.split(/[?#]/, 1)[0] ?? assetUrl;
  if (/\.m?js$/i.test(cleanPath)) {
    return contentType.includes('javascript') || contentType.includes('ecmascript');
  }
  if (/\.css$/i.test(cleanPath)) return contentType.includes('text/css');
  if (/\.wasm$/i.test(cleanPath)) {
    return contentType.includes('application/wasm') || contentType.includes('application/octet-stream');
  }
  return true;
}

function shouldRetryPrewarmAssetWithReload(res: Response): boolean {
  if (!res.ok) return false;
  const cacheControl = (res.headers?.get?.('cache-control') ?? '').toLowerCase();
  if (cacheControl.includes('no-store')) return false;
  // When our Service Worker controls the page, `sw.js` already performs the single
  // `cache: 'reload'` recovery for cacheable `200 text/html` asset replies.
  if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) return false;
  return true;
}

export async function prewarmAssetUrls(
  urls: readonly string[],
  fetchImpl: typeof fetch = fetch,
  prewarmOptions?: { signal?: AbortSignal; onProgress?: () => void },
): Promise<boolean> {
  if (urls.length === 0) return false;
  const signal = prewarmOptions?.signal;
  const onProgress = prewarmOptions?.onProgress;
  try {
    const outcomes = await Promise.all(
      urls.map(async (assetUrl) => {
        try {
          let res = await raceWithAbort(
            fetchImpl(assetUrl, {
              cache: 'default',
              credentials: 'same-origin',
              ...(signal ? { signal } : {}),
            }),
            signal,
          );
          if (!isValidPrewarmAssetResponse(assetUrl, res) && shouldRetryPrewarmAssetWithReload(res)) {
            // Drain or cancel the bogus response (e.g. a poisoned `200 text/html` entry in the
            // browser's HTTP cache) and retry once with `cache: 'reload'` to overwrite it.
            void res.body?.cancel?.().catch(() => undefined);
            res = await raceWithAbort(
              fetchImpl(assetUrl, {
                cache: 'reload',
                credentials: 'same-origin',
                ...(signal ? { signal } : {}),
              }),
              signal,
            );
          }
          if (!isValidPrewarmAssetResponse(assetUrl, res)) {
            void res.body?.cancel?.().catch(() => undefined);
            return false;
          }
          await drainBodyWithProgress(res, signal, onProgress);
          return true;
        } catch {
          return false;
        }
      }),
    );
    return !signal?.aborted && outcomes.every(Boolean);
  } catch {
    return false;
  }
}

/**
 * Pre-warms the newly deployed index HTML and its hashed `/assets/*.js` / `.css` bundles into the
 * browser's HTTP cache so the subsequent `window.location.reload()` completes almost instantaneously.
 * Resolves to `true` only when every discovered asset responds `2xx` with an executable MIME type
 * and finishes downloading its body. When `expectedVersion` is provided and the fetched HTML embeds
 * `__NARA_BOOT__`, its version must match `expectedVersion` so an automatic reload never rolls back
 * to a stale shell.
 */
export async function prewarmLatestAssets(
  fetchImpl: typeof fetch = fetch,
  indexUrl = '/',
  prewarmOptions?: { signal?: AbortSignal; onProgress?: () => void; expectedVersion?: string },
): Promise<boolean> {
  const signal = prewarmOptions?.signal;
  const onProgress = prewarmOptions?.onProgress;
  try {
    const htmlRes = await raceWithAbort(
      fetchImpl(indexUrl, {
        cache: 'no-cache',
        credentials: 'same-origin',
        ...(signal ? { signal } : {}),
      }),
      signal,
    );
    if (!htmlRes.ok) return false;
    const html = await readTextWithProgress(htmlRes, signal, onProgress);
    const bootVersion = extractBootVersionFromHtml(html);
    if (prewarmOptions?.expectedVersion && bootVersion !== prewarmOptions.expectedVersion) {
      return false;
    }
    const assets = extractAssetUrlsFromHtml(html);
    return prewarmAssetUrls(assets, fetchImpl, prewarmOptions);
  } catch {
    return false;
  }
}

export interface IdleReloadSchedulerOptions {
  idleMs: number;
  longAbsenceMs: number | null;
  minIntervalMs: number | null;
  now?: () => number;
  isEnabled?: () => boolean;
  isVisible: () => boolean;
  isBusy: () => boolean;
  isUpdatePending: () => boolean;
  lastReloadAt: () => number | null;
  getCooldownRemainingMs?: () => number | null;
  checkForUpdate: () => Promise<boolean>;
  onReload: (reason: AutoReloadReason) => void;
}

export interface IdleReloadScheduler {
  activity(): void;
  notifyUpdateAvailable(options?: { forceReschedule?: boolean }): void;
  setEnabled(enabled: boolean): void;
  scheduleRetry(delayMs: number): void;
  visibilityChanged(): void;
  dispose(): void;
}

/**
 * Schedules unattended updates while enabled, a new version is pending, and the user is idle or
 * returns after a long absence, while strictly respecting `isBusy()` and cooldown guards.
 */
export function createIdleReloadScheduler(
  options: IdleReloadSchedulerOptions,
): IdleReloadScheduler {
  const now = options.now ?? (() => Date.now());
  const isEnabled = () => (options.isEnabled ? options.isEnabled() : true);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let hiddenAt: number | null = options.isVisible() ? null : now();
  let lastActivityAt = now();
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const getBlockDelayMs = (): number | null => {
    let remaining = 0;
    if (options.minIntervalMs !== null) {
      const last = options.lastReloadAt();
      if (last !== null) {
        const elapsed = now() - last;
        if (elapsed >= 0 && elapsed < options.minIntervalMs) {
          remaining = Math.max(remaining, options.minIntervalMs - elapsed);
        }
      }
    }
    const customRemaining = options.getCooldownRemainingMs?.() ?? 0;
    if (customRemaining > 0) {
      remaining = Math.max(remaining, customRemaining);
    }
    return remaining > 0 ? remaining : null;
  };

  const scheduleCheck = (delayMs: number) => {
    clearTimer();
    if (disposed || !isEnabled() || !options.isVisible() || !options.isUpdatePending()) return;
    timer = setTimeout(() => {
      timer = null;
      if (disposed || !isEnabled() || !options.isVisible() || !options.isUpdatePending()) return;
      const remaining = options.idleMs - (now() - lastActivityAt);
      if (remaining > 0) {
        scheduleCheck(Math.min(remaining, options.idleMs));
        return;
      }
      const blockDelay = getBlockDelayMs();
      if (blockDelay !== null) {
        scheduleCheck(blockDelay);
        return;
      }
      if (options.isBusy()) {
        lastActivityAt = now();
        scheduleCheck(options.idleMs);
        return;
      }
      options.onReload('idle');
    }, Math.max(0, delayMs));
  };

  const resetActivity = () => {
    if (disposed) return;
    lastActivityAt = now();
    if (isEnabled() && options.isVisible() && options.isUpdatePending()) {
      if (timer === null) {
        const blockDelay = getBlockDelayMs();
        scheduleCheck(blockDelay !== null ? Math.max(options.idleMs, blockDelay) : options.idleMs);
      }
    } else {
      clearTimer();
    }
  };

  const armFromCurrentIdle = (forceReschedule = false) => {
    if (disposed || !isEnabled() || !options.isVisible() || !options.isUpdatePending()) return;
    if (forceReschedule || timer === null) {
      const idleRemaining = Math.max(0, options.idleMs - (now() - lastActivityAt));
      const blockDelay = getBlockDelayMs() ?? 0;
      scheduleCheck(Math.max(idleRemaining, blockDelay));
    }
  };

  const handleLongAbsenceReturn = async () => {
    if (disposed || !isEnabled()) return;
    const initialBlock = getBlockDelayMs();
    if (options.isBusy() || initialBlock !== null) {
      lastActivityAt = now();
      if (options.isUpdatePending()) {
        scheduleCheck(initialBlock !== null ? Math.max(options.idleMs, initialBlock) : options.idleMs);
      }
      return;
    }
    if (options.isUpdatePending()) {
      options.onReload('return');
      return;
    }
    let hasUpdate = false;
    try {
      hasUpdate = await options.checkForUpdate();
    } catch {
      hasUpdate = false;
    }
    if (disposed || !isEnabled() || !options.isVisible()) return;
    const afterCheckBlock = getBlockDelayMs();
    if (hasUpdate && !options.isBusy() && afterCheckBlock === null) {
      options.onReload('return');
    } else if (options.isUpdatePending()) {
      lastActivityAt = now();
      scheduleCheck(
        afterCheckBlock !== null ? Math.max(options.idleMs, afterCheckBlock) : options.idleMs,
      );
    }
  };

  resetActivity();

  return {
    activity() {
      resetActivity();
    },
    notifyUpdateAvailable(notifyOptions) {
      armFromCurrentIdle(Boolean(notifyOptions?.forceReschedule));
    },
    setEnabled(enabled: boolean) {
      if (disposed) return;
      if (!enabled) {
        clearTimer();
        return;
      }
      armFromCurrentIdle(true);
    },
    scheduleRetry(delayMs: number) {
      if (disposed || !isEnabled() || !options.isVisible() || !options.isUpdatePending()) return;
      const blockDelay = getBlockDelayMs() ?? 0;
      scheduleCheck(Math.max(delayMs, blockDelay));
    },
    visibilityChanged() {
      if (disposed) return;
      if (!options.isVisible()) {
        clearTimer();
        hiddenAt = now();
        return;
      }
      const absentFor = hiddenAt === null ? 0 : now() - hiddenAt;
      hiddenAt = null;
      if (!isEnabled()) {
        lastActivityAt = now();
        clearTimer();
        return;
      }
      if (options.longAbsenceMs !== null && absentFor >= options.longAbsenceMs) {
        void handleLongAbsenceReturn();
      } else {
        resetActivity();
      }
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}

export interface VersionUpdateControllerOptions {
  currentVersion?: string;
  runtimeVersion?: string;
  shellHost?: NaraShellHost | null;
  pollIntervalMs?: number;
  idleAutoReloadMs?: number;
  longAbsenceReloadMs?: number;
  autoReloadMinIntervalMs?: number;
  autoReloadSameVersionCooldownMs?: number;
  prewarmStallTimeoutMs?: number;
  autoReloadEnabled?: boolean;
  previewUpdate?: boolean;
  isBusy: () => boolean;
  /**
   * View state a remount would discard and that `isBusy` tolerates for a requested reload (e.g. an
   * active search or an opened fold). Holds back silent swaps only.
   */
  wouldLoseUiState?: () => boolean;
  /**
   * A deploy changed neither bundle, so there is nothing to apply, but content served beside the
   * bundles (such as announcements) may be new. Called once per such deploy.
   */
  onContentOnlyDeploy?: () => void;
  isOnline?: () => boolean;
  fetchImpl?: typeof fetch;
  storage?: VersionUpdateStorage | null;
  /** Per-tab storage for hot-swap loop protection (defaults to `sessionStorage`). */
  tabStorage?: VersionUpdateStorage | null;
  reloadFn?: () => void;
  now?: () => number;
  onStateChange: (state: VersionUpdateState) => void;
}

export interface VersionUpdateController {
  getState(): VersionUpdateState;
  setAutoReloadEnabled(enabled: boolean): void;
  checkNow(): Promise<boolean>;
  /** Triggers the 320ms visual feedback + pre-warmed seamless reload. */
  triggerReload(options?: { visualDelayMs?: number }): Promise<void>;
  /** Called when the user presses native Cmd/Ctrl+R while an update is visible (no preventDefault). */
  notifyNativeReloadShortcut(): void;
  dispose(): void;
}

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'input'] as const;

function readDefaultTabStorage(): VersionUpdateStorage | null {
  try {
    return typeof window !== 'undefined' ? (window.sessionStorage ?? null) : null;
  } catch {
    return null;
  }
}

/** A swap remounts the UI, which would drop the focus (and caret) of whatever the user is in. */
function isEditableElementFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable === true;
}

export function createVersionUpdateController(
  options: VersionUpdateControllerOptions,
): VersionUpdateController {
  const currentVersion = options.currentVersion ?? getCurrentBuildVersion();
  const currentRuntimeVersion = options.runtimeVersion ?? getCurrentRuntimeVersion();
  const shellHost = options.shellHost !== undefined ? options.shellHost : getNaraShellHost();
  const pollIntervalMs = options.pollIntervalMs ?? VERSION_POLL_INTERVAL_MS;
  const idleAutoReloadMs = options.idleAutoReloadMs ?? IDLE_AUTO_RELOAD_MS;
  const longAbsenceReloadMs = options.longAbsenceReloadMs ?? LONG_ABSENCE_RELOAD_MS;
  const autoReloadMinIntervalMs = options.autoReloadMinIntervalMs ?? AUTO_RELOAD_MIN_INTERVAL_MS;
  const autoReloadSameVersionCooldownMs =
    options.autoReloadSameVersionCooldownMs ?? AUTO_RELOAD_SAME_VERSION_COOLDOWN_MS;
  const prewarmStallTimeoutMs = options.prewarmStallTimeoutMs ?? PREWARM_STALL_TIMEOUT_MS;
  const tabStorage =
    options.tabStorage !== undefined ? options.tabStorage : readDefaultTabStorage();
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  const now = options.now ?? (() => Date.now());
  const isOnline =
    options.isOnline ??
    (() => typeof navigator === 'undefined' || navigator.onLine !== false);
  const reloadFn =
    options.reloadFn ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });

  const isDev = currentVersion === 'dev' && !options.previewUpdate;
  const initialAutoReloadEnabled =
    options.autoReloadEnabled !== undefined
      ? Boolean(options.autoReloadEnabled)
      : readAutoReloadOnUpdate(storage);

  let state: VersionUpdateState = {
    currentVersion,
    latestVersion: options.previewUpdate ? `${currentVersion}-preview` : null,
    updateAvailable: Boolean(options.previewUpdate),
    noticeVisible: Boolean(options.previewUpdate),
    updating: false,
    prewarmed: false,
    lastCheckedAt: null,
    autoReloadEnabled: initialAutoReloadEnabled,
  };

  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let shortcutResetTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCheck: Promise<boolean> | null = null;
  let inFlightManifestFetch: Promise<VersionManifest | null> | null = null;
  let prewarmPromise: Promise<boolean> | null = null;
  let prewarmAbortController: AbortController | null = null;
  let prewarmStallTimer: ReturnType<typeof setTimeout> | null = null;
  let prewarmGen = 0;
  let autoReloadInFlight = false;
  let prewarmFailureCount = 0;
  let nextPrewarmRetryAt: number | null = null;
  let channel: BroadcastChannel | null = null;
  let activitySeq = 0;
  let latestManifest: VersionManifest | null = null;
  let noticeGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let backgroundSwapTimer: ReturnType<typeof setTimeout> | null = null;
  let lastUserActivityAt = now();
  let acknowledgedContentDeploy: string | null = null;

  const fetchManifestCoalesced = (): Promise<VersionManifest | null> => {
    if (!inFlightManifestFetch) {
      const work = fetchVersionManifest(fetchImpl).finally(() => {
        if (inFlightManifestFetch === work) {
          inFlightManifestFetch = null;
        }
      });
      inFlightManifestFetch = work;
    }
    return inFlightManifestFetch;
  };

  const canHotSwapLatest = (): boolean =>
    Boolean(
      shellHost &&
      latestManifest &&
      latestManifest.version === state.latestVersion &&
      latestManifest.runtimeVersion &&
      currentRuntimeVersion &&
      currentRuntimeVersion !== 'dev' &&
      latestManifest.runtimeVersion === currentRuntimeVersion &&
      isSafeUiBundleManifest(latestManifest.ui),
    );

  /** A redeploy that changed neither bundle has nothing to apply in this tab. */
  const isRunningBundles = (manifest: VersionManifest): boolean =>
    Boolean(
      shellHost &&
      currentRuntimeVersion &&
      currentRuntimeVersion !== 'dev' &&
      manifest.runtimeVersion === currentRuntimeVersion &&
      manifest.uiVersion &&
      manifest.uiVersion === shellHost.currentUiHash,
    );

  const isDocumentVisible = () =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible';

  let hiddenSince: number | null = isDocumentVisible() ? null : now();

  /** A full page reload drops live connections, so only auto-reload may trigger one, and only in view. */
  const mayAutoReloadPage = (): boolean => state.autoReloadEnabled && isDocumentVisible();

  /** UI-only hot swaps always apply on their own; anything that needs a reload requires auto-reload. */
  const isAutoApplyAllowed = (): boolean => canHotSwapLatest() || state.autoReloadEnabled;

  /**
   * An unattended update never wipes UI state. Without auto-reload it also has to go unnoticed: in
   * a visible tab only after a long quiet spell with no input focused.
   */
  const isAutoApplyBlocked = (): boolean => {
    if (options.isBusy()) return true;
    if (options.wouldLoseUiState?.()) return true;
    if (state.autoReloadEnabled) return false;
    return (
      isDocumentVisible() &&
      (isEditableElementFocused() || now() - lastUserActivityAt < SILENT_SWAP_FOREGROUND_IDLE_MS)
    );
  };

  const commitUpdate = async (
    isAuto: boolean,
    optionsCommit?: {
      shouldCommit?: () => boolean;
      mayReloadPage?: () => boolean;
      onSwapped?: () => void;
      onSwapFailed?: () => void;
      onBeforeReload?: () => void;
    },
  ): Promise<'committed' | 'aborted' | 'failed'> => {
    const mayReloadPage = optionsCommit?.mayReloadPage ?? (() => true);
    let swapFailed = false;
    // Every exit that leaves a failed swap without a reload reports it, so the caller can stop
    // retrying that build.
    const giveUp = <T extends 'aborted' | 'failed'>(result: T): T => {
      if (swapFailed) optionsCommit?.onSwapFailed?.();
      return result;
    };
    if (canHotSwapLatest() && shellHost && latestManifest?.ui) {
      const target = latestManifest;
      const outcome = await shellHost.swapUi({
        version: latestManifest.version,
        uiVersion: latestManifest.uiVersion,
        ui: latestManifest.ui,
        auto: isAuto,
        shouldCommit: optionsCommit?.shouldCommit,
      });
      if (outcome === 'swapped') {
        optionsCommit?.onSwapped?.();
        return 'committed';
      }
      if (outcome === 'aborted') {
        return 'aborted';
      }
      swapFailed = true;
      if (disposed) {
        giveUp('aborted');
        // The shell put the previous UI back, and with it a fresh controller that knows nothing
        // about this build: hand it over so the prompt is offered without waiting for a new signal.
        if (isAuto) notifyObservedServerVersion(target.version, target);
        return 'aborted';
      }
    }
    if (!mayReloadPage()) {
      return giveUp(swapFailed ? 'failed' : 'aborted');
    }
    if (isAuto && swapFailed) {
      // Auto-update only prewarmed UI bundle assets; before falling back to a full navigation
      // reload (which drops leader connections), verify navigation HTML + shell assets are reachable.
      const navPrewarmOk = await Promise.race([
        prewarmLatestAssets(fetchImpl, '/', {
          ...(state.latestVersion ? { expectedVersion: state.latestVersion } : {}),
        }),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PREWARM_TIMEOUT_MS)),
      ]);
      if (disposed) return giveUp('aborted');
      if (!navPrewarmOk) {
        return giveUp('failed');
      }
    }
    if (optionsCommit?.shouldCommit && !optionsCommit.shouldCommit()) {
      return giveUp('aborted');
    }
    // The opt-in may have been switched off while the fallback was being verified.
    if (!mayReloadPage()) {
      return giveUp('failed');
    }
    optionsCommit?.onBeforeReload?.();
    reloadFn();
    return 'committed';
  };

  const emit = () => {
    if (!disposed) {
      options.onStateChange({ ...state });
    }
  };

  const clearPollTimer = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const clearPrewarmStallTimer = () => {
    if (prewarmStallTimer !== null) {
      clearTimeout(prewarmStallTimer);
      prewarmStallTimer = null;
    }
  };

  const clearNoticeGraceTimer = () => {
    if (noticeGraceTimer !== null) {
      clearTimeout(noticeGraceTimer);
      noticeGraceTimer = null;
    }
  };

  const clearBackgroundSwapTimer = () => {
    if (backgroundSwapTimer !== null) {
      clearTimeout(backgroundSwapTimer);
      backgroundSwapTimer = null;
    }
  };

  /** Surfaces the update prompt for a pending update that was being held back for a silent swap. */
  const revealNotice = () => {
    clearNoticeGraceTimer();
    if (disposed || !state.updateAvailable || state.noticeVisible) return;
    state = { ...state, noticeVisible: true };
    emit();
  };

  const abortInFlightPrewarm = () => {
    clearPrewarmStallTimer();
    if (prewarmAbortController) {
      try {
        prewarmAbortController.abort();
      } catch {
        // Ignore abort errors
      }
      prewarmAbortController = null;
    }
    prewarmPromise = null;
    prewarmGen += 1;
  };

  // A full reload wipes memory and can loop on stale HTML across every tab, so its record is shared
  // (`localStorage`). A hot swap keeps the tab alive, so its record stays per tab and sibling tabs
  // are free to apply the same build.
  const readReloadRecord = () => readLastAutoReload(storage);
  const readApplicableAutoRecord = () =>
    canHotSwapLatest()
      ? readLastAutoReload(tabStorage, UPDATE_LAST_AUTO_SWAP_KEY)
      : readReloadRecord();

  const getRecordCooldownRemainingMs = (record: LastAutoReloadRecord | null): number => {
    if (!record) return 0;
    const elapsed = now() - record.at;
    if (elapsed < 0) return 0;
    let remaining = 0;
    if (
      state.latestVersion &&
      record.version === state.latestVersion &&
      elapsed < autoReloadSameVersionCooldownMs
    ) {
      remaining = Math.max(remaining, autoReloadSameVersionCooldownMs - elapsed);
    }
    if (elapsed < autoReloadMinIntervalMs) {
      remaining = Math.max(remaining, autoReloadMinIntervalMs - elapsed);
    }
    return remaining;
  };

  const isSameVersionCooldownActive = (): boolean => {
    if (!isAutoApplyAllowed() || !state.updateAvailable || !state.latestVersion) return false;
    const lastAuto = readApplicableAutoRecord();
    if (!lastAuto || lastAuto.version !== state.latestVersion) return false;
    const elapsed = now() - lastAuto.at;
    return elapsed >= 0 && elapsed < autoReloadSameVersionCooldownMs;
  };

  const shouldPollManifest = (): boolean =>
    !state.updateAvailable || isSameVersionCooldownActive();

  const getAutoReloadCooldownRemainingMs = (): number | null => {
    let remaining = 0;
    if (nextPrewarmRetryAt !== null) {
      const retryRemaining = nextPrewarmRetryAt - now();
      if (retryRemaining > 0) {
        remaining = Math.max(remaining, retryRemaining);
      } else {
        nextPrewarmRetryAt = null;
      }
    }
    remaining = Math.max(remaining, getRecordCooldownRemainingMs(readApplicableAutoRecord()));
    return remaining > 0 ? remaining : null;
  };

  const ensurePrewarm = (): Promise<boolean> => {
    if (state.prewarmed) return Promise.resolve(true);
    if (options.previewUpdate) return Promise.resolve(false);
    if (!prewarmPromise) {
      const gen = ++prewarmGen;
      const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
      prewarmAbortController = abortController;
      const armStallTimer = () => {
        if (!abortController || prewarmStallTimeoutMs <= 0) return;
        if (prewarmGen !== gen || prewarmAbortController !== abortController) return;
        clearPrewarmStallTimer();
        prewarmStallTimer = setTimeout(() => {
          if (prewarmGen === gen && prewarmAbortController === abortController) {
            abortController.abort();
          }
        }, prewarmStallTimeoutMs);
      };
      armStallTimer();
      const hotSwapUrls =
        canHotSwapLatest() && latestManifest?.ui
          ? [latestManifest.ui.entry, ...latestManifest.ui.css]
          : null;
      const prewarmWork = hotSwapUrls
        ? prewarmAssetUrls(hotSwapUrls, fetchImpl, {
            signal: abortController?.signal,
            onProgress: armStallTimer,
          })
        : prewarmLatestAssets(fetchImpl, '/', {
            signal: abortController?.signal,
            onProgress: armStallTimer,
            ...(state.latestVersion ? { expectedVersion: state.latestVersion } : {}),
          });
      prewarmPromise = prewarmWork
        .then((ok) => {
          if (ok && !disposed && prewarmGen === gen) {
            prewarmFailureCount = 0;
            nextPrewarmRetryAt = null;
            state = { ...state, prewarmed: true };
            emit();
            if (state.updateAvailable && !options.previewUpdate) {
              idleScheduler?.notifyUpdateAvailable({ forceReschedule: true });
            }
          }
          if (!disposed && prewarmGen === gen) {
            scheduleBackgroundSwap();
          }
          return ok && prewarmGen === gen;
        })
        .finally(() => {
          if (prewarmGen === gen) {
            clearPrewarmStallTimer();
            if (prewarmAbortController === abortController) {
              prewarmAbortController = null;
            }
            if (!state.prewarmed) {
              prewarmPromise = null;
            }
          }
        });
    }
    return prewarmPromise;
  };

  const markUpdateDetected = (remoteVersion: string, broadcast = true) => {
    const versionChanged = state.latestVersion !== remoteVersion;
    const previous = state;
    if (versionChanged) {
      abortInFlightPrewarm();
      prewarmFailureCount = 0;
      nextPrewarmRetryAt = null;
    }
    state = {
      ...state,
      latestVersion: remoteVersion,
      updateAvailable: true,
      ...(versionChanged ? { prewarmed: false } : {}),
    };
    // A UI-only build is expected to apply silently, so its prompt is held back for a grace period,
    // unless this tab is barred from applying it on its own. A prompt that is already showing
    // stays until the update lands.
    const noticeVisible =
      previous.noticeVisible || !canHotSwapLatest() || isSameVersionCooldownActive();
    state = { ...state, noticeVisible };
    if (noticeVisible) {
      clearNoticeGraceTimer();
    } else if (noticeGraceTimer === null) {
      noticeGraceTimer = setTimeout(() => {
        noticeGraceTimer = null;
        revealNotice();
      }, SILENT_SWAP_NOTICE_GRACE_MS);
    }
    if (!previous.updateAvailable || versionChanged || previous.noticeVisible !== noticeVisible) {
      emit();
    }
    const inBackoff = nextPrewarmRetryAt !== null && now() < nextPrewarmRetryAt;
    if (versionChanged || (!state.prewarmed && !inBackoff && isOnline())) {
      void ensurePrewarm();
    }
    idleScheduler?.notifyUpdateAvailable({ forceReschedule: versionChanged });
    scheduleBackgroundSwap();
    if (broadcast && channel) {
      try {
        channel.postMessage({ type: 'update-available', version: remoteVersion });
      } catch {
        // Ignore channel errors
      }
    }
  };

  /** The server is back on what this tab already runs: drop the build that was waiting to be applied. */
  const withdrawPendingUpdate = () => {
    if (!state.updateAvailable) return;
    if (shellHost && !options.previewUpdate && !isDev) {
      const bus = getObservedVersionBus();
      if (bus.lastObserved && bus.lastObserved !== currentVersion) {
        bus.lastObserved = null;
        bus.lastManifest = undefined;
      }
    }
    abortInFlightPrewarm();
    clearNoticeGraceTimer();
    clearBackgroundSwapTimer();
    prewarmFailureCount = 0;
    nextPrewarmRetryAt = null;
    latestManifest = null;
    state = {
      ...state,
      latestVersion: null,
      updateAvailable: false,
      noticeVisible: false,
      prewarmed: false,
    };
    emit();
    syncManifestPolling();
  };

  /** Nothing to apply, but let the app quietly re-read what ships beside the bundles. */
  const acknowledgeContentOnlyDeploy = (manifest: VersionManifest) => {
    withdrawPendingUpdate();
    if (acknowledgedContentDeploy === manifest.version) return;
    acknowledgedContentDeploy = manifest.version;
    try {
      options.onContentOnlyDeploy?.();
    } catch {
      // A listener error must not disturb update detection
    }
  };

  /**
   * Applies a pending UI-only build while the tab is in the background, so the user returns to the
   * new UI. Only local state is rechecked here: after a failed attempt nothing is retried until the
   * tab is visible again or the network comes back.
   */
  const scheduleBackgroundSwap = (delayMs?: number) => {
    clearBackgroundSwapTimer();
    if (
      disposed ||
      isDev ||
      options.previewUpdate ||
      isDocumentVisible() ||
      !state.updateAvailable ||
      !canHotSwapLatest()
    ) {
      return;
    }
    // Let a quick flip to another tab and back pass before touching the UI.
    const settleMs = Math.max(0, idleAutoReloadMs - (hiddenSince === null ? 0 : now() - hiddenSince));
    backgroundSwapTimer = setTimeout(() => {
      backgroundSwapTimer = null;
      if (disposed || isDocumentVisible() || !state.updateAvailable || !canHotSwapLatest()) return;
      // Prewarm completion re-arms this check.
      if (!state.prewarmed && prewarmPromise) return;
      if (prewarmFailureCount > 0 || !isOnline()) return;
      const cooldown = getAutoReloadCooldownRemainingMs();
      if (cooldown !== null) {
        scheduleBackgroundSwap(cooldown);
        return;
      }
      if (isAutoApplyBlocked()) {
        scheduleBackgroundSwap(idleAutoReloadMs);
        return;
      }
      void triggerReload({ visualDelayMs: 0, auto: true });
    }, Math.max(0, delayMs ?? settleMs));
  };

  const scheduleNextPoll = (delayMs = pollIntervalMs) => {
    clearPollTimer();
    if (disposed || isDev || !shouldPollManifest() || !isDocumentVisible()) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void checkNow();
    }, Math.max(0, delayMs));
  };

  const checkNow = async (force = false): Promise<boolean> => {
    if (disposed || isDev) return state.updateAvailable;
    if (!force && state.updateAvailable && !isSameVersionCooldownActive()) return true;
    if (inFlightCheck) return inFlightCheck;

    clearPollTimer();
    inFlightCheck = (async () => {
      const manifest = await fetchManifestCoalesced();
      if (disposed) return false;
      state = { ...state, lastCheckedAt: now() };
      if (manifest && manifest.version !== currentVersion && !isRunningBundles(manifest)) {
        latestManifest = manifest;
        markUpdateDetected(manifest.version, true);
        return true;
      }
      if (manifest && manifest.version !== currentVersion) {
        acknowledgeContentOnlyDeploy(manifest);
      } else if (manifest) {
        withdrawPendingUpdate();
      }
      emit();
      return false;
    })().finally(() => {
      inFlightCheck = null;
      if (shouldPollManifest()) {
        scheduleNextPoll();
      }
    });

    return inFlightCheck;
  };

  const syncManifestPolling = () => {
    if (shouldPollManifest()) {
      if (pollTimer === null && !options.previewUpdate) {
        scheduleNextPoll();
      }
    } else {
      clearPollTimer();
    }
  };

  const triggerReload = async (
    reloadOptions?: { visualDelayMs?: number; auto?: boolean },
  ): Promise<void> => {
    if (disposed || state.updating) return;
    const isAuto = Boolean(reloadOptions?.auto);

    if (isAuto) {
      if (
        autoReloadInFlight ||
        !state.updateAvailable ||
        options.previewUpdate ||
        !isOnline() ||
        !(canHotSwapLatest() || mayAutoReloadPage())
      ) {
        return;
      }
      if (getAutoReloadCooldownRemainingMs() !== null) {
        syncManifestPolling();
        return;
      }
      autoReloadInFlight = true;
      const startActivitySeq = activitySeq;
      const backOffAfterFailure = (revealPrompt: boolean) => {
        prewarmFailureCount += 1;
        const backoffMs = Math.min(
          pollIntervalMs,
          AUTO_RELOAD_PREWARM_RETRY_BASE_MS * 2 ** (prewarmFailureCount - 1),
        );
        nextPrewarmRetryAt = now() + backoffMs;
        idleScheduler?.scheduleRetry(backoffMs);
        // The silent path could not deliver: let the user apply the update by hand.
        if (revealPrompt) revealNotice();
      };
      try {
        // If a previous prewarm attempt failed (e.g. build B's hashed assets were replaced by
        // build C), revalidate `/version.json` first so the tab stops retrying vanished URLs.
        if (prewarmFailureCount > 0) {
          await checkNow(true);
          if (disposed || !state.updateAvailable) return;
          if (!(canHotSwapLatest() || mayAutoReloadPage())) return;
        }
        const targetVersion = state.latestVersion;
        let prewarmSettled = false;
        const prewarmAttempt = ensurePrewarm().then((ok) => {
          prewarmSettled = true;
          return ok;
        });
        const attemptGen = prewarmGen;
        const prewarmOk = await Promise.race([
          prewarmAttempt,
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PREWARM_TIMEOUT_MS)),
        ]);
        if (disposed) return;

        // If this attempt was superseded (e.g. reconnect or newer version arrived), do not apply backoff.
        if (prewarmGen !== attemptGen || state.latestVersion !== targetVersion) {
          return;
        }

        // Never reload while offline (route HTML may not be cached); wait for `online` event to retry.
        if (!isOnline()) {
          return;
        }

        // Require confirmed asset prewarm so offline/failing reloads never break a working session.
        if (!prewarmOk) {
          // A download that is merely slow re-arms the attempt when it lands; only a real failure
          // is worth showing the prompt for.
          backOffAfterFailure(prewarmSettled);
          return;
        }
        prewarmFailureCount = 0;
        nextPrewarmRetryAt = null;

        // Recheck the target build, policy, connectivity, busy state, intervening user activity or
        // tab switches, and cooldown right before committing (and again inside `swapUi` after CSS/ESM finish loading)
        // so typing/attachments or disabling the toggle are respected without interrupting work.
        const canStillCommitAuto = () =>
          !disposed &&
          state.latestVersion === targetVersion &&
          (canHotSwapLatest() || mayAutoReloadPage()) &&
          isOnline() &&
          !isAutoApplyBlocked() &&
          activitySeq === startActivitySeq &&
          getAutoReloadCooldownRemainingMs() === null;

        if (state.updating || !canStillCommitAuto()) {
          syncManifestPolling();
          idleScheduler?.activity();
          scheduleBackgroundSwap(idleAutoReloadMs);
          return;
        }

        const recordAutoSwap = () => {
          if (targetVersion) {
            markLastAutoReload(tabStorage, targetVersion, now(), UPDATE_LAST_AUTO_SWAP_KEY);
          }
        };
        state = { ...state, updating: true };
        emit();
        const outcome = await commitUpdate(true, {
          shouldCommit: canStillCommitAuto,
          mayReloadPage: () =>
            mayAutoReloadPage() && getRecordCooldownRemainingMs(readReloadRecord()) === 0,
          onSwapped: recordAutoSwap,
          // A build that failed to swap is not staged again in this tab until the cooldown passes
          // or a newer build ships; the prompt stays available for a manual update.
          onSwapFailed: () => {
            recordAutoSwap();
            revealNotice();
          },
          onBeforeReload: () => {
            const reloadAt = now();
            markLastReloadAt(storage, reloadAt);
            if (targetVersion) {
              markLastAutoReload(storage, targetVersion, reloadAt);
            }
          },
        });
        if (outcome === 'failed' && !disposed) {
          state = { ...state, updating: false };
          emit();
          backOffAfterFailure(true);
          // The failed build stays barred here, so keep looking for the one that replaces it.
          syncManifestPolling();
        } else if (outcome === 'aborted' && !disposed) {
          state = { ...state, updating: false };
          emit();
          syncManifestPolling();
          idleScheduler?.activity();
          scheduleBackgroundSwap(idleAutoReloadMs);
        }
      } finally {
        autoReloadInFlight = false;
      }
      return;
    }

    const delayMs = reloadOptions?.visualDelayMs ?? RELOAD_VISUAL_DELAY_MS;
    state = { ...state, updating: true };
    emit();

    const prewarmWithCap = Promise.race([
      ensurePrewarm(),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), PREWARM_TIMEOUT_MS)),
    ]);
    const visualDelay =
      delayMs > 0
        ? new Promise<void>((resolve) => setTimeout(resolve, delayMs))
        : Promise.resolve();

    await Promise.all([prewarmWithCap, visualDelay]);
    if (disposed) return;

    const markManualReload = () => {
      markLastReloadAt(storage, now());
    };
    await commitUpdate(false, { onSwapped: markManualReload, onBeforeReload: markManualReload });
  };

  const applyAutoReloadEnabled = (enabled: boolean, persist: boolean) => {
    if (disposed) return;
    const next = Boolean(enabled);
    if (persist) {
      writeAutoReloadOnUpdate(next, storage);
    }
    if (state.autoReloadEnabled === next) return;
    if (next) {
      prewarmFailureCount = 0;
      nextPrewarmRetryAt = null;
    }
    state = { ...state, autoReloadEnabled: next };
    emit();
    idleScheduler?.setEnabled(isAutoApplyAllowed());
    syncManifestPolling();
  };

  const setAutoReloadEnabled = (enabled: boolean) => {
    applyAutoReloadEnabled(enabled, true);
  };

  const notifyNativeReloadShortcut = () => {
    if (disposed || !state.noticeVisible || state.updating) return;
    state = { ...state, updating: true };
    emit();
    markLastReloadAt(storage, now());
    if (shortcutResetTimer !== null) clearTimeout(shortcutResetTimer);
    // Recover UI cleanly if the browser or a beforeunload prompt cancels the reload.
    shortcutResetTimer = setTimeout(() => {
      shortcutResetTimer = null;
      if (!disposed && state.updating) {
        state = { ...state, updating: false };
        emit();
      }
    }, 5_000);
  };

  // Passive version detection from `x-nara-version` headers on `/proxy/*` responses.
  // Deduplicate per advertised version so transient `/version.json` failures or skewed edge
  // responses cannot turn every subsequent `/proxy/*` response into a manifest fetch loop.
  const checkedObservedVersions = new Set<string>();
  const handleObservedServerVersion = (observed: string, manifest?: VersionManifest) => {
    if (
      disposed ||
      observed === currentVersion ||
      observed === state.latestVersion ||
      checkedObservedVersions.has(observed)
    ) {
      return;
    }
    if (checkedObservedVersions.size >= 16) {
      checkedObservedVersions.clear();
    }
    checkedObservedVersions.add(observed);
    if (manifest && manifest.version === observed) {
      if (isRunningBundles(manifest)) {
        acknowledgeContentOnlyDeploy(manifest);
        return;
      }
      latestManifest = manifest;
      markUpdateDetected(manifest.version, true);
      return;
    }
    void checkNow(true);
  };
  const unsubscribeObservedVersion =
    !isDev && !options.previewUpdate
      ? subscribeObservedServerVersion(handleObservedServerVersion)
      : null;

  // Cross-tab BroadcastChannel sync
  if (!isDev && typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(UPDATE_SYNC_CHANNEL);
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: unknown; version?: unknown } | null;
        if (
          data?.type !== 'update-available' ||
          typeof data.version !== 'string' ||
          data.version === currentVersion
        ) {
          return;
        }
        const announced = data.version;
        if (!shellHost || latestManifest?.version === announced) {
          markUpdateDetected(announced, false);
          return;
        }
        // Learn whether the announced build can hot swap before surfacing it, so a UI-only build
        // stays silent in this tab too.
        const pendingAtRequest = state.latestVersion;
        void fetchManifestCoalesced().then((manifest) => {
          // Another route may have detected a build while this lookup was in flight; a late answer
          // must not replace it.
          if (disposed || state.latestVersion !== pendingAtRequest) return;
          if (manifest && manifest.version !== currentVersion) {
            // The server's answer outranks the announcement: overlapping announcements share one
            // lookup, and it names the build that is live now.
            if (isRunningBundles(manifest)) {
              acknowledgeContentOnlyDeploy(manifest);
              return;
            }
            latestManifest = manifest;
            markUpdateDetected(manifest.version, false);
            return;
          }
          markUpdateDetected(announced, false);
        });
      };
    } catch {
      channel = null;
    }
  }

  // Foreground idle & background-return scheduler: silent UI hot swaps by default, page reloads
  // only with the opt-in.
  const idleScheduler: IdleReloadScheduler | null = !isDev
    ? createIdleReloadScheduler({
        idleMs: idleAutoReloadMs,
        longAbsenceMs: longAbsenceReloadMs,
        minIntervalMs: null,
        now,
        isEnabled: isAutoApplyAllowed,
        isVisible: isDocumentVisible,
        isBusy: isAutoApplyBlocked,
        isUpdatePending: () => state.updateAvailable && !options.previewUpdate,
        lastReloadAt: () => readLastReloadAt(storage),
        getCooldownRemainingMs: getAutoReloadCooldownRemainingMs,
        checkForUpdate: checkNow,
        onReload: (reason) => {
          if (reason === 'return' && !state.autoReloadEnabled) {
            // Without the opt-in, never swap the instant the user comes back; wait for a quiet moment.
            idleScheduler?.activity();
            return;
          }
          void triggerReload({ visualDelayMs: 0, auto: true });
        },
      })
    : null;

  // Replay any server version/manifest observed before this controller mounted (AFTER `channel`
  // and `idleScheduler` are initialized so synchronous `markUpdateDetected` never hits TDZ).
  const initialBus = getObservedVersionBus();
  if (!isDev && !options.previewUpdate && initialBus.lastObserved) {
    handleObservedServerVersion(
      initialBus.lastObserved,
      initialBus.lastManifest as VersionManifest | undefined,
    );
  }

  const onActivity = () => {
    activitySeq += 1;
    lastUserActivityAt = now();
    idleScheduler?.activity();
  };
  const onVisibilityChange = () => {
    // A tab switch invalidates any automatic attempt that started on the other side of it.
    activitySeq += 1;
    hiddenSince = isDocumentVisible() ? null : now();
    if (isDocumentVisible()) lastUserActivityAt = now();
    if (!isDocumentVisible()) {
      clearPollTimer();
    } else if (!isDev && !options.previewUpdate && shouldPollManifest()) {
      const elapsed = state.lastCheckedAt === null ? pollIntervalMs : now() - state.lastCheckedAt;
      if (elapsed >= pollIntervalMs) {
        void checkNow();
      } else {
        scheduleNextPoll(pollIntervalMs - elapsed);
      }
    }
    idleScheduler?.visibilityChanged();
    scheduleBackgroundSwap();
  };
  const onOnline = () => {
    if (disposed || !state.updateAvailable || !isAutoApplyAllowed()) return;
    if (!state.prewarmed) {
      abortInFlightPrewarm();
    }
    prewarmFailureCount = 0;
    nextPrewarmRetryAt = null;
    idleScheduler?.scheduleRetry(0);
    scheduleBackgroundSwap();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && typeof window !== 'undefined' && event.storageArea !== window.localStorage) {
      return;
    }
    if (event.key === null || event.key === AUTO_RELOAD_ON_UPDATE_KEY) {
      applyAutoReloadEnabled(readAutoReloadOnUpdate(storage), false);
    }
    if (event.key === null || event.key === UPDATE_LAST_AUTO_RELOAD_KEY) {
      syncManifestPolling();
      idleScheduler?.notifyUpdateAvailable({ forceReschedule: true });
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
    if (idleScheduler) {
      for (const eventName of ACTIVITY_EVENTS) {
        window.addEventListener(eventName, onActivity, { passive: true });
      }
      window.addEventListener('online', onOnline);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange);
      }
    }
  }

  if (!isDev && !options.previewUpdate) {
    scheduleNextPoll();
  }

  return {
    getState: () => ({ ...state }),
    setAutoReloadEnabled,
    checkNow,
    triggerReload,
    notifyNativeReloadShortcut,
    dispose() {
      disposed = true;
      unsubscribeObservedVersion?.();
      clearPollTimer();
      clearNoticeGraceTimer();
      clearBackgroundSwapTimer();
      abortInFlightPrewarm();
      if (shortcutResetTimer !== null) {
        clearTimeout(shortcutResetTimer);
        shortcutResetTimer = null;
      }
      idleScheduler?.dispose();
      if (typeof window !== 'undefined') {
        window.removeEventListener('storage', onStorage);
        if (idleScheduler) {
          for (const eventName of ACTIVITY_EVENTS) {
            window.removeEventListener(eventName, onActivity);
          }
          window.removeEventListener('online', onOnline);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange);
          }
        }
      }
      if (channel) {
        try {
          channel.close();
        } catch {
          // Ignore close errors
        }
        channel = null;
      }
    },
  };
}
