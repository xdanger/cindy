/**
 * Self-healing recovery for stale dynamic ESM / CSS chunk load failures after deploys
 * (inspired by Amp's `module-load.retry` backoff, enhanced to prefer zero-disconnect
 * Thin Shell UI hot-swap before falling back to a full page reload).
 */
import { getNaraBootConfig, isSafeUiBundleManifest, type NaraShellHost } from './shellHost';
import { diagnosticsReporter } from './diagnosticsReporter';
import {
  extractAssetUrlsFromHtml,
  fetchVersionManifest,
  notifyObservedServerVersion,
  type VersionManifest,
} from './versionUpdate';

export const MODULE_LOAD_RETRY_KEY = 'nara_module_load_retry_v1';
const RETRY_DELAYS_MS = [3_000, 10_000, 30_000] as const;
const RETRY_WINDOW_MS = 5 * 60 * 1000;
const BOOT_CACHE_REFRESH_TIMEOUT_MS = 4_000;

const MODULE_LOAD_ERROR_RE =
  /dynamically imported module|Importing a module script failed|Unable to preload CSS/i;

export function isModuleLoadError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === 'string') return MODULE_LOAD_ERROR_RE.test(error);
  if (error instanceof Error) return MODULE_LOAD_ERROR_RE.test(error.message);
  if (typeof error === 'object') {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string') return MODULE_LOAD_ERROR_RE.test(msg);
  }
  return false;
}

/**
 * Looks up the live version for chunk-failure recovery, one request at a time per tab. A failed
 * lazy chunk reaches both the Thin Shell's `vite:preloadError` listener and the view that asked
 * for it; they run separate copies of this module, so the lookup in flight is kept on the host.
 */
function fetchLiveVersionManifest(
  host: NaraShellHost,
  fetchImpl?: typeof fetch,
): Promise<VersionManifest | null> {
  const shared = host.singletons as NaraShellHost['singletons'] | undefined;
  if (!shared) return fetchVersionManifest(fetchImpl);
  const inFlight = shared.versionManifestLookup as Promise<VersionManifest | null> | undefined;
  if (inFlight) return inFlight;
  const lookup = fetchVersionManifest(fetchImpl).finally(() => {
    if (shared.versionManifestLookup === lookup) shared.versionManifestLookup = undefined;
  });
  shared.versionManifestLookup = lookup;
  return lookup;
}

/**
 * Replaces this tab's UI bundle with the live one when a UI-only deploy has superseded it, which
 * is what leaves its hashed chunks missing. Keeps every Thin Shell connection. Resolves true once
 * the new bundle is mounted; false when no such deploy is live or the Thin Shell itself changed.
 */
export async function swapToLiveUiBundle(
  host: NaraShellHost | null | undefined,
  options: {
    fetchImpl?: typeof fetch;
    /** Checked once the live version is known; true abandons the swap before anything loads. */
    isCancelled?: () => boolean;
    /** Checked right before the staged bundle replaces the mounted one. */
    shouldCommit?: () => boolean;
  } = {},
): Promise<boolean> {
  if (!host || !host.runtimeVersion || host.runtimeVersion === 'dev') return false;
  const manifest = await fetchLiveVersionManifest(host, options.fetchImpl);
  if (options.isCancelled?.()) return false;
  if (
    !manifest ||
    manifest.runtimeVersion !== host.runtimeVersion ||
    manifest.version === host.currentUiVersion ||
    !isSafeUiBundleManifest(manifest.ui)
  ) {
    return false;
  }
  const outcome = await host.swapUi({
    version: manifest.version,
    uiVersion: manifest.uiVersion,
    ui: manifest.ui,
    ...(options.shouldCommit ? { shouldCommit: options.shouldCommit } : {}),
  });
  return outcome === 'swapped';
}

function readRetryState(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  nowMs: number,
): { attemptCount: number; lastRetryAt: number } | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(MODULE_LOAD_RETRY_KEY);
    if (!raw) return null;
    const [countRaw, tsRaw] = raw.split(':');
    const attemptCount = Number(countRaw);
    const lastRetryAt = Number(tsRaw);
    const age = nowMs - lastRetryAt;
    if (
      !Number.isInteger(attemptCount) ||
      attemptCount < 1 ||
      !Number.isFinite(lastRetryAt) ||
      age < 0 ||
      age >= RETRY_WINDOW_MS
    ) {
      return null;
    }
    return { attemptCount, lastRetryAt };
  } catch {
    return null;
  }
}

export function nextModuleLoadReloadDelayMs(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  nowMs = Date.now(),
): number {
  const prev = readRetryState(storage, nowMs);
  const index = Math.min(prev?.attemptCount ?? 0, RETRY_DELAYS_MS.length - 1);
  return RETRY_DELAYS_MS[index]!;
}

function recordReloadAttempt(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  nowMs: number,
): void {
  if (!storage) return;
  try {
    const prev = readRetryState(storage, nowMs);
    const nextCount = (prev?.attemptCount ?? 0) + 1;
    storage.setItem(MODULE_LOAD_RETRY_KEY, `${nextCount}:${nowMs}`);
  } catch {
    // Ignore storage errors
  }
}

export interface ModuleLoadRecoveryOptions {
  shellHost?: NaraShellHost | null;
  fetchImpl?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  isOnline?: () => boolean;
  reloadFn?: () => void;
  now?: () => number;
  target?: Pick<Window, 'addEventListener' | 'removeEventListener'> | null;
}

export interface ModuleLoadRecoveryController {
  handleFailure(error: unknown): Promise<void>;
  dispose(): void;
}

async function drainReloadUrl(
  fetchImpl: typeof fetch,
  url: string,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await fetchImpl(url, {
      cache: 'reload',
      credentials: 'same-origin',
      ...(signal ? { signal } : {}),
    });
    if (res && typeof res.arrayBuffer === 'function') {
      await res.arrayBuffer();
    } else if (res && typeof res.text === 'function') {
      await res.text();
    }
  } catch {
    // Best-effort HTTP cache repair before reload.
  }
}

/**
 * Forces a `cache: 'reload'` fetch + full body drain of `/` and every boot asset referenced by
 * the live shell / `__NARA_BOOT__` before falling back to a page reload. On tabs not yet
 * controlled by the Service Worker, this overwrites any poisoned `immutable` `text/html` entry
 * for `/assets/ui-*.js` or its static imports so the reload does not land back on the skeleton.
 */
async function refreshBootAssetCache(fetchImpl: typeof fetch): Promise<void> {
  const urls = new Set<string>();
  const bootUi = getNaraBootConfig()?.ui;
  if (isSafeUiBundleManifest(bootUi)) {
    urls.add(bootUi.entry);
    for (const css of bootUi.css) urls.add(css);
  }
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const work = (async () => {
    try {
      const htmlRes = await fetchImpl('/', {
        cache: 'reload',
        credentials: 'same-origin',
        ...(ac ? { signal: ac.signal } : {}),
      });
      if (htmlRes?.ok && typeof htmlRes.text === 'function') {
        const html = await htmlRes.text();
        for (const assetUrl of extractAssetUrlsFromHtml(html)) {
          urls.add(assetUrl);
        }
      }
    } catch {
      // Fall through to refresh any URLs already known from `__NARA_BOOT__`.
    }
    if (urls.size === 0 || ac?.signal.aborted) return;
    await Promise.all([...urls].map((assetUrl) => drainReloadUrl(fetchImpl, assetUrl, ac?.signal)));
  })();
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timer = null;
          ac?.abort();
          resolve();
        }, BOOT_CACHE_REFRESH_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }
}

export function installModuleLoadRecovery(
  options: ModuleLoadRecoveryOptions = {},
): ModuleLoadRecoveryController {
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof sessionStorage !== 'undefined'
        ? sessionStorage
        : null;
  const isOnline =
    options.isOnline ??
    (() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false));
  const reloadFn =
    options.reloadFn ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });
  const now = options.now ?? (() => Date.now());
  const eventTarget =
    options.target !== undefined
      ? options.target
      : typeof window !== 'undefined'
        ? window
        : null;

  let disposed = false;
  let recoveryInFlight: Promise<void> | null = null;
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  let waitingForOnline = false;

  const clearScheduledReload = () => {
    if (reloadTimer !== null) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
  };

  const executeReload = () => {
    clearScheduledReload();
    waitingForOnline = false;
    if (disposed) return;
    recordReloadAttempt(storage, now());
    reloadFn();
  };

  const scheduleFallbackReload = () => {
    if (disposed || reloadTimer !== null) return;
    if (!isOnline()) {
      waitingForOnline = true;
      diagnosticsReporter.record({
        level: 'warn',
        category: 'runtime-error',
        code: 'MODULE_LOAD_RECOVERY',
        message: 'Deferred stale chunk recovery until network is back online',
        meta: { action: 'wait-online' },
      });
      return;
    }
    const delayMs = nextModuleLoadReloadDelayMs(storage, now());
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      executeReload();
    }, delayMs);
    diagnosticsReporter.record({
      level: 'warn',
      category: 'runtime-error',
      code: 'MODULE_LOAD_RECOVERY',
      message: 'Scheduled fallback reload after module load failure',
      meta: { action: 'fallback-reload' },
    });
  };

  const attemptRecovery = async (): Promise<void> => {
    if (disposed) return;
    const host = options.shellHost;
    const uiAlreadyMounted = Boolean(host?.uiMounted);

    // When a working UI is already mounted (e.g. a lazy locale chunk fails transiently while
    // `I18nProvider` keeps the active language intact), NEVER force-disconnect or reload the tab.
    // Instead, check `/version.json` and, if a newer deploy is live, surface the standard update
    // notice non-disruptively via the observed version bus.
    if (uiAlreadyMounted) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'runtime-error',
        code: 'MODULE_LOAD_RECOVERY',
        message: 'Skipped reload after module load failure because UI is mounted',
        meta: { action: 'mounted-skip' },
      });
      if (!isOnline() || !host || !host.runtimeVersion || host.runtimeVersion === 'dev') {
        return;
      }
      try {
        const manifest = await fetchLiveVersionManifest(host, fetchImpl);
        if (disposed) return;
        if (manifest && manifest.version !== host.currentUiVersion) {
          notifyObservedServerVersion(manifest.version, manifest);
        }
      } catch {
        // Keep the working UI undisturbed on transient network errors.
      }
      return;
    }

    // Boot-time failure (no UI mounted yet): recover automatically via zero-disconnect UI swap
    // when runtimeVersion matches, or fall back to backed-off reload (3s -> 10s -> 30s).
    if (!isOnline()) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'runtime-error',
        code: 'MODULE_LOAD_RECOVERY',
        message: 'Deferred stale chunk recovery until network is back online',
        meta: { action: 'wait-online' },
      });
      waitingForOnline = true;
      return;
    }
    const fromUiVersion = host?.currentUiVersion ?? null;
    try {
      const swapped = await swapToLiveUiBundle(host, { fetchImpl, isCancelled: () => disposed });
      if (disposed) return;
      if (swapped) {
        diagnosticsReporter.record({
          level: 'warn',
          category: 'runtime-error',
          code: 'MODULE_LOAD_RECOVERY',
          message: 'Recovered from module load failure via live UI bundle swap',
          meta: {
            action: 'bundle-swap',
            ...(fromUiVersion ? { fromUiVersion } : {}),
          },
        });
        clearScheduledReload();
        waitingForOnline = false;
        return;
      }
    } catch {
      // Fall through to HTTP cache repair + backed-off full reload
    }
    // Overwrite any poisoned HTTP cache entries for `/` and initial UI assets before reloading,
    // especially on uncontrolled tabs where the Service Worker has not registered yet.
    await refreshBootAssetCache(fetchImpl);
    if (disposed) return;
    scheduleFallbackReload();
  };

  const handleFailure = (error: unknown): Promise<void> => {
    if (disposed || !isModuleLoadError(error)) return Promise.resolve();
    if (recoveryInFlight) return recoveryInFlight;
    recoveryInFlight = attemptRecovery().finally(() => {
      recoveryInFlight = null;
    });
    return recoveryInFlight;
  };

  const onVitePreloadError = (event: Event) => {
    const ext = event as Event & { payload?: unknown; detail?: unknown };
    const payload = ext.payload ?? ext.detail;
    if (typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    void handleFailure(payload ?? new Error('Unable to preload CSS'));
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    if (isModuleLoadError(event.reason)) {
      void handleFailure(event.reason);
    }
  };

  const onOnline = () => {
    if (disposed || !waitingForOnline) return;
    waitingForOnline = false;
    void attemptRecovery();
  };

  const onOffline = () => {
    if (reloadTimer !== null) {
      clearScheduledReload();
      waitingForOnline = true;
    }
  };

  if (eventTarget) {
    eventTarget.addEventListener('vite:preloadError', onVitePreloadError as EventListener);
    eventTarget.addEventListener('unhandledrejection', onUnhandledRejection as EventListener);
    eventTarget.addEventListener('online', onOnline);
    eventTarget.addEventListener('offline', onOffline);
  }

  return {
    handleFailure,
    dispose() {
      disposed = true;
      clearScheduledReload();
      waitingForOnline = false;
      if (eventTarget) {
        eventTarget.removeEventListener('vite:preloadError', onVitePreloadError as EventListener);
        eventTarget.removeEventListener('unhandledrejection', onUnhandledRejection as EventListener);
        eventTarget.removeEventListener('online', onOnline);
        eventTarget.removeEventListener('offline', onOffline);
      }
    },
  };
}
