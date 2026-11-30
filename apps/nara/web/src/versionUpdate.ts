/**
 * Client-side version update detector, asset pre-warmer, and guarded idle auto-reloader for Nara.
 *
 * Design notes (modeled after Amp's update flow, adapted for Nara's pure SPA + Cloudflare Assets):
 * - Polls `/version.json` (`cache: 'no-cache'`) every 5 minutes and on long-absence return.
 * - Pre-warms newly deployed `/assets/*` JS/CSS bundles into browser HTTP cache BEFORE calling
 *   `window.location.reload()`, pairing with `index.html`'s inline theme + static app shell
 *   and IndexedDB SWR hydration so reloads feel instantaneous with zero white flash.
 * - Throttles visible notice prompts with a 4-hour cooldown unless the user is still on a stale
 *   build; auto-reloads cleanly after 15 min continuous idle (or 30 min background return) ONLY
 *   when the app is not busy (no streaming threads, no unsent draft, no open modal).
 */

export const VERSION_POLL_INTERVAL_MS = 5 * 60 * 1000;
export const UPDATE_NOTICE_COOLDOWN_MS = 4 * 60 * 60 * 1000;
export const IDLE_AUTO_RELOAD_MS = 15 * 60 * 1000;
export const LONG_ABSENCE_RELOAD_MS = 30 * 60 * 1000;
export const AUTO_RELOAD_MIN_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const RELOAD_VISUAL_DELAY_MS = 320;
export const PREWARM_TIMEOUT_MS = 1_500;

export const UPDATE_NOTICE_LAST_SHOWN_KEY = 'nara_update_notice_last_shown_at_v1';
export const UPDATE_LAST_RELOAD_KEY = 'nara_update_last_reload_at_v1';
const UPDATE_SYNC_CHANNEL = 'nara_version_update_v1';

export type AutoReloadReason = 'idle' | 'return';

export interface VersionManifest {
  version: string;
  builtAt?: string;
}

export interface VersionUpdateState {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  noticeVisible: boolean;
  updating: boolean;
  prewarmed: boolean;
  lastCheckedAt: number | null;
}

export function getCurrentBuildVersion(): string {
  try {
    if (typeof __NARA_BUILD_VERSION__ === 'string' && __NARA_BUILD_VERSION__.trim()) {
      return __NARA_BUILD_VERSION__.trim();
    }
  } catch {
    // Fallback outside Vite define (e.g., vitest)
  }
  return 'dev';
}

export function getRemainingNoticeCooldownMs(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  now = Date.now(),
  cooldownMs = UPDATE_NOTICE_COOLDOWN_MS,
): number {
  if (!storage) return 0;
  try {
    const raw = storage.getItem(UPDATE_NOTICE_LAST_SHOWN_KEY);
    if (raw === null) return 0;
    const ts = Number(raw);
    if (!Number.isFinite(ts)) return 0;
    const elapsed = now - ts;
    if (elapsed < 0 || elapsed >= cooldownMs) return 0;
    return cooldownMs - elapsed;
  } catch {
    return 0;
  }
}

export function markNoticeShownAt(
  storage: Pick<Storage, 'setItem'> | null | undefined,
  now = Date.now(),
): void {
  if (!storage) return;
  try {
    storage.setItem(UPDATE_NOTICE_LAST_SHOWN_KEY, String(now));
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

/**
 * Extracts same-origin Vite hashed asset URLs (`/assets/*.js` and `/assets/*.css`) from index HTML.
 * Rejects any non-`/assets/` or cross-origin URLs so pre-warming is strictly scoped to Nara's own bundle.
 */
export function extractAssetUrlsFromHtml(html: string): string[] {
  const urls = new Set<string>();
  const attrRe = /(?:src|href)\s*=\s*["'](\/assets\/[^"'?#\s]+\.(?:js|css)(?:\?[^"'\s]*)?)["']/gi;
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
    const version = (data as { version?: unknown }).version;
    const builtAt = (data as { builtAt?: unknown }).builtAt;
    if (typeof version !== 'string' || !version.trim()) return null;
    return {
      version: version.trim(),
      ...(typeof builtAt === 'string' ? { builtAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Pre-warms the newly deployed index HTML and its hashed `/assets/*.js` / `.css` bundles into the
 * browser's HTTP cache so the subsequent `window.location.reload()` completes almost instantaneously.
 * Resolves to `true` only when every discovered asset responds `2xx` and finishes downloading its body.
 */
export async function prewarmLatestAssets(
  fetchImpl: typeof fetch = fetch,
  indexUrl = '/',
): Promise<boolean> {
  try {
    const htmlRes = await fetchImpl(indexUrl, {
      cache: 'no-cache',
      credentials: 'same-origin',
    });
    if (!htmlRes.ok) return false;
    const html = await htmlRes.text();
    const assets = extractAssetUrlsFromHtml(html);
    if (assets.length === 0) return false;
    const outcomes = await Promise.all(
      assets.map(async (assetUrl) => {
        try {
          const res = await fetchImpl(assetUrl, {
            cache: 'default',
            credentials: 'same-origin',
          });
          if (!res.ok) return false;
          await res.arrayBuffer();
          return true;
        } catch {
          return false;
        }
      }),
    );
    return outcomes.every(Boolean);
  } catch {
    return false;
  }
}

export interface IdleReloadSchedulerOptions {
  idleMs: number;
  longAbsenceMs: number | null;
  minIntervalMs: number | null;
  now?: () => number;
  isVisible: () => boolean;
  isBusy: () => boolean;
  isUpdatePending: () => boolean;
  lastReloadAt: () => number | null;
  checkForUpdate: () => Promise<boolean>;
  onReload: (reason: AutoReloadReason) => void;
}

export interface IdleReloadScheduler {
  activity(): void;
  notifyUpdateAvailable(): void;
  visibilityChanged(): void;
  dispose(): void;
}

/**
 * Schedules unattended reloads when a new version is pending and the user is idle or returns
 * after a long absence, while strictly respecting `isBusy()` and `minIntervalMs` guards.
 */
export function createIdleReloadScheduler(
  options: IdleReloadSchedulerOptions,
): IdleReloadScheduler {
  const now = options.now ?? (() => Date.now());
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

  const withinMinInterval = (): boolean => {
    if (options.minIntervalMs === null) return false;
    const last = options.lastReloadAt();
    if (last === null) return false;
    const elapsed = now() - last;
    return elapsed >= 0 && elapsed < options.minIntervalMs;
  };

  const scheduleCheck = (delayMs: number) => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      if (disposed || !options.isVisible()) return;
      const remaining = options.idleMs - (now() - lastActivityAt);
      if (remaining > 0) {
        scheduleCheck(Math.min(remaining, options.idleMs));
        return;
      }
      if (!options.isUpdatePending()) return;
      if (options.isBusy() || withinMinInterval()) {
        resetActivity();
        return;
      }
      options.onReload('idle');
    }, Math.max(0, delayMs));
  };

  const resetActivity = () => {
    if (disposed) return;
    lastActivityAt = now();
    if (options.isVisible()) {
      if (timer === null) {
        scheduleCheck(options.idleMs);
      }
    } else {
      clearTimer();
    }
  };

  const handleLongAbsenceReturn = async () => {
    if (disposed) return;
    if (options.isBusy() || withinMinInterval()) {
      resetActivity();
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
    if (disposed || !options.isVisible()) return;
    if (hasUpdate && !options.isBusy() && !withinMinInterval()) {
      options.onReload('return');
    } else {
      resetActivity();
    }
  };

  resetActivity();

  return {
    activity() {
      resetActivity();
    },
    notifyUpdateAvailable() {
      if (disposed || !options.isVisible()) return;
      if (timer === null) {
        const remaining = Math.max(0, options.idleMs - (now() - lastActivityAt));
        scheduleCheck(remaining);
      }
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
  pollIntervalMs?: number;
  noticeCooldownMs?: number;
  idleAutoReloadMs?: number;
  longAbsenceReloadMs?: number;
  autoReloadMinIntervalMs?: number;
  previewUpdate?: boolean;
  isBusy: () => boolean;
  fetchImpl?: typeof fetch;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  reloadFn?: () => void;
  now?: () => number;
  onStateChange: (state: VersionUpdateState) => void;
}

export interface VersionUpdateController {
  getState(): VersionUpdateState;
  checkNow(): Promise<boolean>;
  /** Triggers the 320ms visual feedback + pre-warmed seamless reload. */
  triggerReload(options?: { visualDelayMs?: number }): Promise<void>;
  /** Called when the user presses native Cmd/Ctrl+R while an update is visible (no preventDefault). */
  notifyNativeReloadShortcut(): void;
  dispose(): void;
}

const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel', 'input'] as const;

export function createVersionUpdateController(
  options: VersionUpdateControllerOptions,
): VersionUpdateController {
  const currentVersion = options.currentVersion ?? getCurrentBuildVersion();
  const pollIntervalMs = options.pollIntervalMs ?? VERSION_POLL_INTERVAL_MS;
  const noticeCooldownMs = options.noticeCooldownMs ?? UPDATE_NOTICE_COOLDOWN_MS;
  const idleAutoReloadMs = options.idleAutoReloadMs ?? IDLE_AUTO_RELOAD_MS;
  const longAbsenceReloadMs = options.longAbsenceReloadMs ?? LONG_ABSENCE_RELOAD_MS;
  const autoReloadMinIntervalMs = options.autoReloadMinIntervalMs ?? AUTO_RELOAD_MIN_INTERVAL_MS;
  const fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
  const storage =
    options.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined'
        ? window.localStorage
        : null;
  const now = options.now ?? (() => Date.now());
  const reloadFn =
    options.reloadFn ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });

  const isDev = currentVersion === 'dev' && !options.previewUpdate;

  let state: VersionUpdateState = {
    currentVersion,
    latestVersion: options.previewUpdate ? `${currentVersion}-preview` : null,
    updateAvailable: Boolean(options.previewUpdate),
    noticeVisible: Boolean(options.previewUpdate),
    updating: false,
    prewarmed: false,
    lastCheckedAt: null,
  };

  let disposed = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  let shortcutResetTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightCheck: Promise<boolean> | null = null;
  let prewarmPromise: Promise<boolean> | null = null;
  let channel: BroadcastChannel | null = null;
  let activitySeq = 0;

  const isDocumentVisible = () =>
    typeof document === 'undefined' ? true : document.visibilityState === 'visible';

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

  const clearCooldownTimer = () => {
    if (cooldownTimer !== null) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
  };

  const ensurePrewarm = (): Promise<boolean> => {
    if (state.prewarmed) return Promise.resolve(true);
    if (options.previewUpdate) return Promise.resolve(false);
    if (!prewarmPromise) {
      prewarmPromise = prewarmLatestAssets(fetchImpl)
        .then((ok) => {
          if (ok && !disposed) {
            state = { ...state, prewarmed: true };
            emit();
          }
          return ok;
        })
        .finally(() => {
          if (!state.prewarmed) {
            prewarmPromise = null;
          }
        });
    }
    return prewarmPromise;
  };

  const revealNoticeRespectingCooldown = () => {
    if (disposed || !state.updateAvailable || state.noticeVisible) return;
    clearCooldownTimer();
    const remaining = getRemainingNoticeCooldownMs(storage, now(), noticeCooldownMs);
    if (remaining === 0) {
      markNoticeShownAt(storage, now());
      state = { ...state, noticeVisible: true };
      emit();
    } else {
      cooldownTimer = setTimeout(() => {
        cooldownTimer = null;
        revealNoticeRespectingCooldown();
      }, remaining);
    }
  };

  const markUpdateDetected = (remoteVersion: string, broadcast = true) => {
    const alreadyDetected = state.updateAvailable && state.latestVersion === remoteVersion;
    state = {
      ...state,
      latestVersion: remoteVersion,
      updateAvailable: true,
    };
    if (!alreadyDetected) {
      emit();
    }
    void ensurePrewarm();
    revealNoticeRespectingCooldown();
    idleScheduler?.notifyUpdateAvailable();
    if (broadcast && channel) {
      try {
        channel.postMessage({ type: 'update-available', version: remoteVersion });
      } catch {
        // Ignore channel errors
      }
    }
  };

  const scheduleNextPoll = (delayMs = pollIntervalMs) => {
    clearPollTimer();
    if (disposed || isDev || state.updateAvailable || !isDocumentVisible()) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void checkNow();
    }, Math.max(0, delayMs));
  };

  const checkNow = async (): Promise<boolean> => {
    if (disposed || isDev) return state.updateAvailable;
    if (state.updateAvailable) return true;
    if (inFlightCheck) return inFlightCheck;

    clearPollTimer();
    inFlightCheck = (async () => {
      const manifest = await fetchVersionManifest(fetchImpl);
      if (disposed) return false;
      state = { ...state, lastCheckedAt: now() };
      if (manifest && manifest.version !== currentVersion) {
        markUpdateDetected(manifest.version, true);
        return true;
      }
      emit();
      return false;
    })().finally(() => {
      inFlightCheck = null;
      if (!state.updateAvailable) {
        scheduleNextPoll();
      }
    });

    return inFlightCheck;
  };

  const triggerReload = async (
    reloadOptions?: { visualDelayMs?: number; auto?: boolean },
  ): Promise<void> => {
    if (disposed || state.updating) return;
    const isAuto = Boolean(reloadOptions?.auto);
    const startActivitySeq = activitySeq;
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

    const [prewarmOk] = await Promise.all([prewarmWithCap, visualDelay]);
    if (disposed) return;

    // For automatic reloads, require a confirmed asset prewarm AND recheck busy state /
    // intervening user activity right before committing navigation so an offline reload
    // never breaks a working page and typing/attachments during prewarm are never lost.
    if (
      isAuto &&
      (!prewarmOk || options.isBusy() || activitySeq !== startActivitySeq || !isDocumentVisible())
    ) {
      state = { ...state, updating: false };
      emit();
      idleScheduler?.activity();
      return;
    }

    markNoticeShownAt(storage, now());
    markLastReloadAt(storage, now());
    reloadFn();
  };

  const notifyNativeReloadShortcut = () => {
    if (disposed || !state.noticeVisible || state.updating) return;
    state = { ...state, updating: true };
    emit();
    markNoticeShownAt(storage, now());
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

  // Cross-tab BroadcastChannel sync
  if (!isDev && typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(UPDATE_SYNC_CHANNEL);
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: unknown; version?: unknown } | null;
        if (
          data?.type === 'update-available' &&
          typeof data.version === 'string' &&
          data.version !== currentVersion
        ) {
          markUpdateDetected(data.version, false);
        }
      };
    } catch {
      channel = null;
    }
  }

  // Idle & background-return auto-reload scheduler
  const idleScheduler: IdleReloadScheduler | null = !isDev
    ? createIdleReloadScheduler({
        idleMs: idleAutoReloadMs,
        longAbsenceMs: longAbsenceReloadMs,
        minIntervalMs: autoReloadMinIntervalMs,
        now,
        isVisible: isDocumentVisible,
        isBusy: options.isBusy,
        isUpdatePending: () => state.updateAvailable && !options.previewUpdate,
        lastReloadAt: () => readLastReloadAt(storage),
        checkForUpdate: checkNow,
        onReload: () => {
          void triggerReload({ visualDelayMs: 0, auto: true });
        },
      })
    : null;

  const onActivity = () => {
    activitySeq += 1;
    idleScheduler?.activity();
  };
  const onVisibilityChange = () => {
    if (!isDocumentVisible()) {
      clearPollTimer();
    } else if (!isDev && !options.previewUpdate && !state.updateAvailable) {
      const elapsed = state.lastCheckedAt === null ? pollIntervalMs : now() - state.lastCheckedAt;
      if (elapsed >= pollIntervalMs) {
        void checkNow();
      } else {
        scheduleNextPoll(pollIntervalMs - elapsed);
      }
    }
    idleScheduler?.visibilityChanged();
  };

  if (typeof window !== 'undefined' && idleScheduler) {
    for (const eventName of ACTIVITY_EVENTS) {
      window.addEventListener(eventName, onActivity, { passive: true });
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
  }

  if (!isDev && !options.previewUpdate) {
    scheduleNextPoll();
  }

  return {
    getState: () => ({ ...state }),
    checkNow,
    triggerReload,
    notifyNativeReloadShortcut,
    dispose() {
      disposed = true;
      clearPollTimer();
      clearCooldownTimer();
      if (shortcutResetTimer !== null) {
        clearTimeout(shortcutResetTimer);
        shortcutResetTimer = null;
      }
      idleScheduler?.dispose();
      if (typeof window !== 'undefined' && idleScheduler) {
        for (const eventName of ACTIVITY_EVENTS) {
          window.removeEventListener(eventName, onActivity);
        }
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onVisibilityChange);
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
