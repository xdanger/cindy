/**
 * Stable runtime-to-UI host bridge for Nara's Thin Shell + hot-swappable UI architecture.
 *
 * The persistent Shell owns all long-lived network/state singletons (`browserRuntime`,
 * `draftCloudSocket`, media caches, draft stores, diagnostics) and exposes them through
 * `globalThis.__NARA_SHELL__`. Hot-swapped UI bundles reuse these exact instances so UI-only
 * deployments update HTML/CSS/JS with zero WebSocket / Agent-Net / WebRTC disconnects.
 */

import type { ShellRuntimeModuleKey } from '../shellRuntimeExports';
import { SingleFlight } from './asyncPrimitives';
import type { CloudAuthContext, NaraRuntime } from './net/runtimeContract';
import type { ListSlashCommandsResult } from './slashCommandTypes';

export const SHELL_CONTRACT_VERSION = 1;

export interface NaraUiBundleManifest {
  entry: string;
  css: string[];
}

export interface NaraBootConfig {
  version: string;
  runtimeVersion: string;
  uiVersion?: string;
  ui?: NaraUiBundleManifest;
}

export interface UiHandoverSnapshot {
  capturedAt: number;
  unattended: boolean;
  scrollPositions: Record<string, number>;
}

export interface NaraUiMountHandle {
  unmount(): void;
}

export interface NaraUiModule {
  /** Optional pre-mount preparation (e.g. loading the active locale catalog) while the old UI stays visible. */
  prepare?: () => Promise<void>;
  mount(
    rootEl: HTMLElement,
    options?: {
      handover?: UiHandoverSnapshot | null;
    },
  ): NaraUiMountHandle;
}

export type CloudAuthProvider = (opts?: {
  forceRefresh?: boolean;
}) => Promise<CloudAuthContext | null>;

export interface DraftCloudSocketSingleton {
  setAuthProvider(provider: CloudAuthProvider): void;
  start(): void;
  disconnect(): void;
  setSession(
    session: {
      scope: string;
      threadScope?: string;
      region: 'cn' | 'global';
      isLeader: boolean;
    } | null,
  ): void;
  isConnected(accountScope: string | null | undefined): boolean;
}

export interface NewThreadDraftStoreSingleton {
  setAuthProvider(provider: CloudAuthProvider): void;
  pullFromCloud(accountScope: string): Promise<unknown>;
  flushCloudSync(accountScope: string): Promise<unknown>;
}

export interface ThreadDraftSyncSingleton {
  clearScope(scope: string): void;
}

export interface DiagnosticsReporterSingleton {
  setAuthProvider(provider: CloudAuthProvider): void;
  installGlobalListeners(): void;
}

export interface SentMediaPreviewCacheSingleton {
  lookup(url: string, sha256?: string): { url: string; mimeType: string; size: number } | null;
  clear(): void;
}

export interface RemoteMediaCacheSingleton {
  peek?(key: string): { url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number } | null;
  get(key: string): { url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number } | null;
  acquire(key: string): {
    entry: { url: string; mimeType: string; size: number; revoke?: () => void; expiresAt?: number };
    release: () => void;
  } | null;
  delete(key: string): void;
  clear(): void;
}

export interface RichAnswerStoreSingleton {
  memory: object;
  submissions: object;
  calls: object;
  callReceipts: object;
}

export interface SlashCommandCacheSingleton {
  cache: Map<string, ListSlashCommandsResult>;
  fetchedAt?: Map<string, number>;
  deviceGenerations?: Map<string, number>;
  listeners?: Set<
    (event: {
      kind: 'global' | 'device';
      deviceId?: string;
      generationBumped: boolean;
      shouldRefetch: boolean;
    }) => void
  >;
  generation: number;
}

export interface NaraShellSingletons {
  browserRuntime?: NaraRuntime;
  draftCloudSocket?: DraftCloudSocketSingleton;
  newThreadDraftStore?: NewThreadDraftStoreSingleton;
  threadDraftSync?: ThreadDraftSyncSingleton;
  diagnosticsReporter?: DiagnosticsReporterSingleton;
  sentMediaPreviewCache?: SentMediaPreviewCacheSingleton;
  remoteMediaCache?: RemoteMediaCacheSingleton;
  remoteVideoCache?: RemoteMediaCacheSingleton;
  buddyAvatarCache?: object;
  richAnswerStore?: RichAnswerStoreSingleton;
  slashCommandCache?: SlashCommandCacheSingleton;
  threadUsageCache?: object;
  versionManifestLookup?: Promise<unknown> | null;
}

export interface ObservedVersionBus {
  listeners: Set<(version: string, manifest?: unknown) => void>;
  lastObserved: string | null;
  lastManifest?: unknown;
}

export type UiSwapOutcome = 'swapped' | 'aborted' | 'failed';

export interface NaraShellHost {
  contractVersion: number;
  runtimeVersion: string;
  currentUiVersion: string;
  currentUiHash: string | null;
  uiMounted: boolean;
  singletons: NaraShellSingletons;
  modules?: Partial<Record<ShellRuntimeModuleKey, Record<string, unknown>>>;
  observedVersionBus: ObservedVersionBus;
  pendingHandover: UiHandoverSnapshot | null;
  unattendedSwapPending: boolean;
  swapUi(target: {
    version: string;
    uiVersion?: string;
    ui: NaraUiBundleManifest;
    auto?: boolean;
    shouldCommit?: () => boolean;
  }): Promise<UiSwapOutcome>;
  onUserInteractionAfterUnattendedSwap(listener: () => void): () => void;
}

interface ShellGlobalScope {
  __NARA_SHELL__?: NaraShellHost;
  __NARA_BOOT__?: NaraBootConfig;
}

const fallbackObservedVersionBus: ObservedVersionBus = {
  listeners: new Set(),
  lastObserved: null,
};

export function getNaraShellHost(
  target: unknown = globalThis,
): NaraShellHost | null {
  const host = (target as ShellGlobalScope | null | undefined)?.__NARA_SHELL__;
  if (!host || typeof host !== 'object') return null;
  return host;
}

export function setNaraShellHost(
  host: NaraShellHost | null,
  target: unknown = globalThis,
): void {
  const scope = target as ShellGlobalScope | null | undefined;
  if (!scope || typeof scope !== 'object') return;
  if (host === null) {
    delete scope.__NARA_SHELL__;
  } else {
    scope.__NARA_SHELL__ = host;
  }
}

export function getNaraBootConfig(
  target: unknown = globalThis,
): NaraBootConfig | null {
  const cfg = (target as ShellGlobalScope | null | undefined)?.__NARA_BOOT__;
  if (!cfg || typeof cfg !== 'object' || typeof cfg.version !== 'string') return null;
  return cfg;
}

export function getObservedVersionBus(
  target: unknown = globalThis,
): ObservedVersionBus {
  return getNaraShellHost(target)?.observedVersionBus ?? fallbackObservedVersionBus;
}

/**
 * Resolves a persistent runtime singleton from the active Thin Shell when running inside
 * Nara's dual-bundle shell, or creates a fresh instance directly in tests / standalone mode.
 */
export function getOrCreateShellSingleton<
  K extends keyof NaraShellSingletons,
  T extends NonNullable<NaraShellSingletons[K]>,
>(key: K, factory: () => T): T {
  const host = getNaraShellHost();
  if (!host) {
    return factory();
  }
  const existing = host.singletons[key];
  if (existing !== undefined) {
    return existing as T;
  }
  const created = factory();
  host.singletons[key] = created;
  return created;
}

export function isUnattendedSwapPending(target: unknown = globalThis): boolean {
  return getNaraShellHost(target)?.unattendedSwapPending === true;
}

export function onUserInteractionAfterUnattendedSwap(
  listener: () => void,
  target: unknown = globalThis,
): () => void {
  const host = getNaraShellHost(target);
  if (!host) return () => undefined;
  return host.onUserInteractionAfterUnattendedSwap(listener);
}

const SAFE_UI_JS_RE = /^\/assets\/[^"'?#\s]+\.js(?:\?[^"'\s]*)?$/i;
const SAFE_UI_CSS_RE = /^\/assets\/[^"'?#\s]+\.css(?:\?[^"'\s]*)?$/i;

export function isSafeUiBundleManifest(value: unknown): value is NaraUiBundleManifest {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as { entry?: unknown; css?: unknown };
  if (
    typeof candidate.entry !== 'string' ||
    !SAFE_UI_JS_RE.test(candidate.entry) ||
    candidate.entry.includes('..') ||
    candidate.entry.startsWith('//')
  ) {
    return false;
  }
  if (!Array.isArray(candidate.css)) return false;
  for (const href of candidate.css) {
    if (
      typeof href !== 'string' ||
      !SAFE_UI_CSS_RE.test(href) ||
      href.includes('..') ||
      href.startsWith('//')
    ) {
      return false;
    }
  }
  return true;
}

const HANDOVER_SCROLL_SELECTORS: ReadonlyArray<[key: string, selector: string]> = [
  ['thread-scroll', '.nara-thread-primary-pane .nara-thread-scroll, .nara-thread-scroll'],
  ['thread-list', '.nara-thread-list'],
];

/**
 * Captures lightweight in-memory scroll positions right before unmounting the old UI tree
 * during a hot swap so the newly mounted UI resumes in place without visual jumping.
 */
export function captureUiHandover(
  doc: Pick<Document, 'querySelector'> | null | undefined,
  unattended = false,
  now = Date.now(),
): UiHandoverSnapshot {
  const scrollPositions: Record<string, number> = {};
  if (doc) {
    for (const [key, selector] of HANDOVER_SCROLL_SELECTORS) {
      try {
        const el = doc.querySelector<HTMLElement>(selector);
        if (el && Number.isFinite(el.scrollTop) && el.scrollTop >= 0) {
          scrollPositions[key] = el.scrollTop;
        }
      } catch {
        // Ignore selector errors in non-DOM environments
      }
    }
  }
  return {
    capturedAt: now,
    unattended,
    scrollPositions,
  };
}

export const HANDOVER_MAX_AGE_MS = 5_000;

/**
 * Restores any remaining scroll positions whose target container is mounted and actually
 * scrollable (hydrated), deleting consumed keys so late-hydrating transcripts can still
 * restore once messages arrive. Returns `true` when all keys have been restored or expired.
 */
export function restoreUiHandover(
  doc: Pick<Document, 'querySelector'> | null | undefined,
  handover: UiHandoverSnapshot | null | undefined,
  now = Date.now(),
): boolean {
  if (!handover) return true;
  if (now - handover.capturedAt > HANDOVER_MAX_AGE_MS) {
    for (const key of Object.keys(handover.scrollPositions)) {
      delete handover.scrollPositions[key];
    }
    return true;
  }
  if (!doc) return false;
  let remaining = 0;
  for (const [key, selector] of HANDOVER_SCROLL_SELECTORS) {
    const top = handover.scrollPositions[key];
    if (typeof top !== 'number' || !Number.isFinite(top) || top < 0) {
      delete handover.scrollPositions[key];
      continue;
    }
    try {
      const el = doc.querySelector<HTMLElement>(selector);
      const scrollable =
        el !== null &&
        (typeof el.scrollHeight !== 'number' ||
          typeof el.clientHeight !== 'number' ||
          el.scrollHeight > el.clientHeight);
      if (el && scrollable) {
        el.scrollTop = top;
        delete handover.scrollPositions[key];
      } else {
        remaining += 1;
      }
    } catch {
      remaining += 1;
    }
  }
  return remaining === 0;
}

const UNATTENDED_WAKE_EVENTS = ['pointerdown', 'keydown', 'touchstart', 'wheel'] as const;
const CSS_PRELOAD_TIMEOUT_MS = 8_000;
export const SWAP_STAGING_TIMEOUT_MS = 12_000;

export interface CreateShellHostOptions {
  runtimeVersion: string;
  initialVersion: string;
  initialUiHash?: string | null;
  rootEl: HTMLElement;
  doc?: Document;
  win?: Pick<Window, 'addEventListener' | 'removeEventListener'> & {
    location?: { reload?: () => void };
  };
  importModule?: (url: string) => Promise<unknown>;
  loadStylesheet?: (href: string, doc: Document) => Promise<HTMLLinkElement>;
  stagingTimeoutMs?: number;
  reloadFn?: () => void;
  now?: () => number;
}

function defaultLoadStylesheet(href: string, doc: Document): Promise<HTMLLinkElement> {
  return new Promise<HTMLLinkElement>((resolve, reject) => {
    const link = doc.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    // Keep staged stylesheet inert (`media="not all"`) while downloading so it never styles
    // the currently mounted UI before atomic swap commit or flickers on rollback.
    link.media = 'not all';
    link.dataset.naraUiCss = 'staging';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      link.onload = null;
      link.onerror = null;
      if (err) {
        link.remove();
        reject(err);
      } else {
        resolve(link);
      }
    };
    timer = setTimeout(() => finish(new Error(`Timed out loading stylesheet ${href}`)), CSS_PRELOAD_TIMEOUT_MS);
    link.onload = () => finish();
    link.onerror = () => finish(new Error(`Failed to load stylesheet ${href}`));
    doc.head.appendChild(link);
  });
}

export function createNaraShellHost(options: CreateShellHostOptions): {
  host: NaraShellHost;
  mountInitial: (mod: NaraUiModule) => void;
  dispose: () => void;
} {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const importModule =
    options.importModule ??
    ((url: string) => import(/* @vite-ignore */ url) as Promise<unknown>);
  const loadStylesheet = options.loadStylesheet ?? defaultLoadStylesheet;
  const stagingTimeoutMs = options.stagingTimeoutMs ?? SWAP_STAGING_TIMEOUT_MS;
  const reloadFn =
    options.reloadFn ??
    (() => {
      win.location?.reload?.();
    });
  const now = options.now ?? (() => Date.now());

  let activeMount: NaraUiMountHandle | null = null;
  let activeModule: Pick<NaraUiModule, 'mount'> | null = null;
  let heldHandover: UiHandoverSnapshot | null = null;
  const swapFlight = new SingleFlight<string, UiSwapOutcome>();
  const unattendedListeners = new Set<() => void>();
  let wakeCleanup: (() => void) | null = null;

  const clearUnattendedGuard = (notify: boolean) => {
    wakeCleanup?.();
    wakeCleanup = null;
    if (!host.unattendedSwapPending) return;
    host.unattendedSwapPending = false;
    if (notify) {
      for (const listener of [...unattendedListeners]) {
        try {
          listener();
        } catch {
          // Ignore listener errors
        }
      }
    }
  };

  const armUnattendedGuard = () => {
    clearUnattendedGuard(false);
    host.unattendedSwapPending = true;
    const onWake = () => {
      clearUnattendedGuard(true);
    };
    for (const evt of UNATTENDED_WAKE_EVENTS) {
      win.addEventListener(evt, onWake, { capture: true, passive: true });
    }
    wakeCleanup = () => {
      for (const evt of UNATTENDED_WAKE_EVENTS) {
        win.removeEventListener(evt, onWake, { capture: true });
      }
    };
  };

  // Frames do not run in a background tab, so the new UI cannot restore scroll until the user is
  // back. Start the snapshot's freshness window at that moment instead of at the swap.
  const holdHandoverUntilVisible = (handover: UiHandoverSnapshot) => {
    if (doc.visibilityState !== 'hidden' || typeof doc.addEventListener !== 'function') return;
    heldHandover = handover;
    const onVisible = () => {
      if (doc.visibilityState === 'hidden') return;
      doc.removeEventListener('visibilitychange', onVisible);
      if (heldHandover !== handover) return;
      heldHandover = null;
      if (host.pendingHandover === handover) {
        handover.capturedAt = now();
      }
    };
    doc.addEventListener('visibilitychange', onVisible);
  };

  const swapUi = (target: {
    version: string;
    uiVersion?: string;
    ui: NaraUiBundleManifest;
    auto?: boolean;
    shouldCommit?: () => boolean;
  }): Promise<UiSwapOutcome> => {
    if (!isSafeUiBundleManifest(target.ui)) return Promise.resolve('failed');
    return swapFlight.run('swap', async (): Promise<UiSwapOutcome> => {
      const stagedLinks: HTMLLinkElement[] = [];
      let aborted = false;
      const cleanupStaged = () => {
        aborted = true;
        for (const link of stagedLinks) {
          try {
            link.remove();
          } catch {
            // Ignore cleanup errors
          }
        }
        stagedLinks.length = 0;
      };

      try {
        // 1. Pre-load new stylesheets, ESM module, and optional locale preparation BEFORE
        // touching the live UI, bounded by `stagingTimeoutMs` so a stalled import never wedges
        // the shell or disables future retries.
        const stageNextUi = async (): Promise<Partial<NaraUiModule> | null> => {
          const [, imported] = await Promise.all([
            Promise.all(
              target.ui.css.map((href) =>
                loadStylesheet(href, doc).then((link) => {
                  if (aborted) {
                    try {
                      link.remove();
                    } catch {
                      // Ignore cleanup errors
                    }
                  } else {
                    stagedLinks.push(link);
                  }
                  return link;
                }),
              ),
            ),
            importModule(target.ui.entry),
          ]);
          const candidate = imported as Partial<NaraUiModule> | null;
          if (!candidate || typeof candidate.mount !== 'function') {
            return null;
          }
          if (typeof candidate.prepare === 'function') {
            await candidate.prepare();
          }
          return candidate;
        };

        let stagingTimer: ReturnType<typeof setTimeout> | null = null;
        const nextUi = await (stagingTimeoutMs > 0
          ? Promise.race([
              stageNextUi().finally(() => {
                if (stagingTimer !== null) {
                  clearTimeout(stagingTimer);
                  stagingTimer = null;
                }
              }),
              new Promise<never>((_resolve, reject) => {
                stagingTimer = setTimeout(() => {
                  stagingTimer = null;
                  reject(new Error(`Timed out staging UI bundle ${target.ui.entry}`));
                }, stagingTimeoutMs);
              }),
            ])
          : stageNextUi());

        if (!nextUi || typeof nextUi.mount !== 'function') {
          cleanupStaged();
          return 'failed';
        }

        // Recheck caller's commit guard right before unmounting (e.g. if the user resumed typing
        // or disabled auto-update while CSS/ESM was loading).
        if (target.shouldCommit && !target.shouldCommit()) {
          cleanupStaged();
          return 'aborted';
        }

        // 2. Capture scroll positions and commit atomic DOM + CSS swap.
        const handover = captureUiHandover(doc, Boolean(target.auto), now());
        if (heldHandover && heldHandover === host.pendingHandover) {
          // The UI being replaced was itself swapped in while hidden and never got to restore;
          // what it still holds is where the user actually was.
          Object.assign(handover.scrollPositions, heldHandover.scrollPositions);
        }
        host.pendingHandover = handover;
        holdHandoverUntilVisible(handover);
        if (target.auto) {
          armUnattendedGuard();
        } else {
          clearUnattendedGuard(true);
        }

        const oldCssLinks = Array.from(doc.querySelectorAll('link[data-nara-ui-css="active"]'));
        const previousModule = activeModule;
        const previousVersion = host.currentUiVersion;
        const previousUiHash = host.currentUiHash;
        let previousUnmounted = false;
        try {
          activeMount?.unmount();
          activeMount = null;
          previousUnmounted = true;
          for (const link of stagedLinks) {
            link.media = 'all';
            link.dataset.naraUiCss = 'active';
          }
          host.currentUiVersion = target.version;
          host.currentUiHash = target.uiVersion ?? null;
          // Clear any pre-swap observed version/manifest so the newly mounted UI never replays
          // an older intermediate deploy cached before this swap committed.
          host.observedVersionBus.lastObserved = null;
          host.observedVersionBus.lastManifest = undefined;
          activeMount = nextUi.mount(options.rootEl, { handover });
          activeModule = nextUi as Pick<NaraUiModule, 'mount'>;
          for (const oldLink of oldCssLinks) {
            oldLink.remove();
          }
          host.uiMounted = true;
          return 'swapped';
        } catch {
          // Nobody asked for an unattended swap, so its failure must not cost the user their
          // connections: put the previous UI back. A swap the user clicked, or a previous UI that
          // cannot be restored, still reloads so the page never stays blank.
          if (target.auto && previousUnmounted && previousModule) {
            try {
              cleanupStaged();
              host.currentUiVersion = previousVersion;
              host.currentUiHash = previousUiHash;
              activeMount = previousModule.mount(options.rootEl, { handover });
              host.uiMounted = true;
              return 'failed';
            } catch {
              // Fall through to the reload below.
            }
          }
          reloadFn();
          return 'failed';
        }
      } catch {
        cleanupStaged();
        return 'failed';
      }
    });
  };

  const host: NaraShellHost = {
    contractVersion: SHELL_CONTRACT_VERSION,
    runtimeVersion: options.runtimeVersion,
    currentUiVersion: options.initialVersion,
    currentUiHash: options.initialUiHash ?? null,
    uiMounted: false,
    singletons: {},
    observedVersionBus: {
      listeners: new Set(),
      lastObserved: null,
    },
    pendingHandover: null,
    unattendedSwapPending: false,
    swapUi,
    onUserInteractionAfterUnattendedSwap(listener: () => void) {
      unattendedListeners.add(listener);
      return () => {
        unattendedListeners.delete(listener);
      };
    },
  };

  return {
    host,
    mountInitial(mod: NaraUiModule) {
      activeMount = mod.mount(options.rootEl, { handover: null });
      activeModule = mod;
      host.uiMounted = true;
    },
    dispose() {
      clearUnattendedGuard(false);
      unattendedListeners.clear();
      activeMount?.unmount();
      activeMount = null;
      host.uiMounted = false;
    },
  };
}

