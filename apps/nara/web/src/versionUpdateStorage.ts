import { isRecord } from './record';
import { createScopedStore, type StorageReader, type StorageWriter } from './scopedStorage';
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
export const SILENT_SWAP_NOTICE_GRACE_MS = 2 * 60 * 1000;
export const SILENT_SWAP_FOREGROUND_IDLE_MS = 60 * 1000;

export const UPDATE_LAST_RELOAD_KEY = 'nara_update_last_reload_at_v1';
export const UPDATE_LAST_AUTO_RELOAD_KEY = 'nara_update_last_auto_reload_v1';
export const AUTO_RELOAD_ON_UPDATE_KEY = 'nara_auto_reload_on_update_v1';
export const UPDATE_LAST_AUTO_SWAP_KEY = 'nara_update_last_auto_swap_v1';
export const NARA_VERSION_HEADER = 'x-nara-version';
export const UPDATE_SYNC_CHANNEL = 'nara_version_update_v1';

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
  wouldLoseUiState?: () => boolean;
  onContentOnlyDeploy?: () => void;
  isOnline?: () => boolean;
  fetchImpl?: typeof fetch;
  storage?: VersionUpdateStorage | null;
  tabStorage?: VersionUpdateStorage | null;
  reloadFn?: () => void;
  now?: () => number;
  onStateChange: (state: VersionUpdateState) => void;
}

export interface VersionUpdateController {
  getState(): VersionUpdateState;
  setAutoReloadEnabled(enabled: boolean): void;
  checkNow(): Promise<boolean>;
  triggerReload(options?: { visualDelayMs?: number }): Promise<void>;
  notifyNativeReloadShortcut(): void;
  dispose(): void;
}

type ObservedVersionListener = (version: string, manifest?: VersionManifest) => void;

const VERSION_OBSERVER_WRAPPED = Symbol('nara.versionHeaderObserver');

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
      continue;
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

export function installVersionHeaderObserver(
  target: Pick<typeof globalThis, 'fetch'> & { location?: { origin?: string } } = globalThis,
): () => void {
  const originalFetch = target.fetch;
  if (typeof originalFetch !== 'function') return () => undefined;
  if ((originalFetch as unknown as Record<symbol, unknown>)[VERSION_OBSERVER_WRAPPED]) {
    return () => undefined;
  }
  const wrappedFetch: typeof fetch = function (
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ) {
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
        return response;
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
    return 'dev';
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

export function readDefaultTabStorage(): VersionUpdateStorage | null {
  try {
    return typeof window !== 'undefined' ? (window.sessionStorage ?? null) : null;
  } catch {
    return null;
  }
}

const autoReloadOnUpdateStore = createScopedStore<boolean>({
  key: AUTO_RELOAD_ON_UPDATE_KEY,
  defaultValue: true,
  decode: (raw) => raw !== '0',
  encode: (enabled) => (enabled ? '1' : '0'),
});

const lastReloadAtStore = createScopedStore<number | null>({
  key: UPDATE_LAST_RELOAD_KEY,
  defaultValue: null,
  decode: (raw) => {
    const ts = Number(raw);
    return Number.isFinite(ts) ? ts : null;
  },
  encode: (ts) => (ts === null ? null : String(ts)),
});

const lastAutoReloadStore = createScopedStore<LastAutoReloadRecord | null, string>({
  key: (key) => key,
  defaultValue: null,
  decode: (raw) => {
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return null;
    if (typeof parsed.version !== 'string' || !parsed.version.trim()) return null;
    if (typeof parsed.at !== 'number' || !Number.isFinite(parsed.at)) return null;
    return { version: parsed.version.trim(), at: parsed.at };
  },
  encode: (record) => (record ? JSON.stringify(record) : null),
});

export function readAutoReloadOnUpdate(storage: StorageReader | null | undefined): boolean {
  return autoReloadOnUpdateStore.get({ storage: storage ?? null });
}

export function writeAutoReloadOnUpdate(
  enabled: boolean,
  storage: StorageWriter | null | undefined,
): void {
  autoReloadOnUpdateStore.set(enabled, { storage: storage ?? null });
}

export function readLastReloadAt(storage: StorageReader | null | undefined): number | null {
  return lastReloadAtStore.get({ storage: storage ?? null });
}

export function markLastReloadAt(storage: StorageWriter | null | undefined, now = Date.now()): void {
  lastReloadAtStore.set(now, { storage: storage ?? null });
}

export function readLastAutoReload(
  storage: StorageReader | null | undefined,
  key: string = UPDATE_LAST_AUTO_RELOAD_KEY,
): LastAutoReloadRecord | null {
  return lastAutoReloadStore.get(key, { storage: storage ?? null });
}

export function markLastAutoReload(
  storage: StorageWriter | null | undefined,
  version: string,
  now = Date.now(),
  key: string = UPDATE_LAST_AUTO_RELOAD_KEY,
): void {
  const trimmed = version.trim();
  if (!trimmed) return;
  lastAutoReloadStore.set(key, { version: trimmed, at: now }, { storage: storage ?? null });
}

export function computeRecordCooldownRemainingMs(
  record: LastAutoReloadRecord | null,
  latestVersion: string | null,
  nowMs: number,
  sameVersionCooldownMs: number,
  minIntervalMs: number,
): number {
  if (!record) return 0;
  const elapsed = nowMs - record.at;
  if (elapsed < 0) return 0;
  let remaining = 0;
  if (latestVersion && record.version === latestVersion && elapsed < sameVersionCooldownMs) {
    remaining = Math.max(remaining, sameVersionCooldownMs - elapsed);
  }
  if (elapsed < minIntervalMs) {
    remaining = Math.max(remaining, minIntervalMs - elapsed);
  }
  return remaining;
}

export function canHotSwapManifest(
  shellHost: NaraShellHost | null,
  manifest: VersionManifest | null,
  latestVersion: string | null,
  currentRuntimeVersion: string,
): boolean {
  return Boolean(
    shellHost &&
      manifest &&
      manifest.version === latestVersion &&
      manifest.runtimeVersion &&
      currentRuntimeVersion &&
      currentRuntimeVersion !== 'dev' &&
      manifest.runtimeVersion === currentRuntimeVersion &&
      isSafeUiBundleManifest(manifest.ui),
  );
}

export function isManifestAlreadyRunning(
  shellHost: NaraShellHost | null,
  manifest: VersionManifest,
  currentRuntimeVersion: string,
): boolean {
  return Boolean(
    shellHost &&
      currentRuntimeVersion &&
      currentRuntimeVersion !== 'dev' &&
      manifest.runtimeVersion === currentRuntimeVersion &&
      manifest.uiVersion &&
      manifest.uiVersion === shellHost.currentUiHash,
  );
}

export function isEditableElementFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const el = document.activeElement as HTMLElement | null;
  if (!el || typeof el.tagName !== 'string') return false;
  const tag = el.tagName.toLowerCase();
  return (
    tag === 'input' ||
    tag === 'textarea' ||
    tag === 'select' ||
    tag === 'iframe' ||
    el.isContentEditable === true
  );
}
