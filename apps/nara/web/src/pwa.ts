/**
 * PWA installation, Service Worker registration, theme-color synchronization,
 * app badging, and live browser/standalone notification helpers for RunCindy (Nara).
 */

export type ThemeMode = 'system' | 'light' | 'dark';

export type NotificationCapability =
  | 'unsupported'
  | 'ios-install-required'
  | 'default'
  | 'granted'
  | 'denied';

export type InstallHintKind =
  | 'installed'
  | 'prompt'
  | 'ios-safari'
  | 'macos-safari'
  | 'browser-menu';

export interface PwaEnvironment {
  isStandalone: boolean;
  isIos: boolean;
  isAndroid: boolean;
  isDesktop: boolean;
  isMac: boolean;
  isSafari: boolean;
  isSecureContext: boolean;
}

export interface BeforeInstallPromptEventLike extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface NotificationOpenPayload {
  url: string;
  threadId: string | null;
  accountScope: string | null;
}

export type ThreadNotificationKind = 'interaction' | 'completed' | 'error' | 'test';

export interface NaraNotificationDescriptor {
  kind: ThreadNotificationKind;
  threadId: string;
  url: string;
  title: string;
  body: string;
  tag: string;
  requireInteraction: boolean;
  accountScope?: string | null;
  requestId?: string | null;
}

export interface NotificationDispatchContext {
  enabled: boolean;
  permission: NotificationCapability;
  tabLeadership: 'leader' | 'standby';
  isVisible: boolean;
  hasFocus: boolean;
  viewedThreadId: string | null;
}

export type ClassifiedActivityPhase =
  | 'running'
  | 'interaction'
  | 'completed'
  | 'error'
  | 'other';

export interface ActivityNotificationOutcome {
  descriptor: NaraNotificationDescriptor | null;
  shouldCloseExisting: boolean;
}

export const LIGHT_THEME_COLOR = '#f3f3ed';
export const DARK_THEME_COLOR = '#090e14';
export const NOTIFICATIONS_ENABLED_KEY = 'nara_notifications_enabled_v1';
export const NOTIFICATION_ICON_URL = '/app-icon-192.png?v=2';
export const NOTIFICATION_BADGE_URL = '/app-icon-monochrome-512.png?v=1';

const INTERACTION_DEDUPE_WINDOW_MS = 10_000;
const COMPLETION_DEDUPE_WINDOW_MS = 5_000;
const COMPLETION_TOKEN_TTL_MS = 60_000;
const SW_READY_FALLBACK_TIMEOUT_MS = 1_500;
const MAX_TRACKED_THREAD_STATES = 512;

declare global {
  interface Window {
    __naraDeferredInstallPrompt?: BeforeInstallPromptEventLike | null;
  }
}

let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let installListenersAttached = false;
const installPromptListeners = new Set<() => void>();
const activeFallbackNotifications = new Set<{
  threadId: string;
  requestId: string | null;
  notification: Notification;
}>();
let globalNotificationEpoch = 0;
const threadNotificationEpochs = new Map<string, number>();
const dismissedRequestIds = new Set<string>();

function bumpThreadNotificationEpoch(threadId: string): void {
  const next = (threadNotificationEpochs.get(threadId) ?? 0) + 1;
  threadNotificationEpochs.set(threadId, next);
  if (threadNotificationEpochs.size > 256) {
    const oldest = threadNotificationEpochs.keys().next().value;
    if (oldest !== undefined) threadNotificationEpochs.delete(oldest);
  }
}

function markRequestIdDismissed(requestId: string): void {
  dismissedRequestIds.add(requestId);
  if (dismissedRequestIds.size > 256) {
    const oldest = dismissedRequestIds.values().next().value;
    if (oldest !== undefined) dismissedRequestIds.delete(oldest);
  }
}

function notifyInstallPromptListeners(): void {
  for (const listener of [...installPromptListeners]) {
    try {
      listener();
    } catch {
      // Isolate listener errors
    }
  }
}

function ensureInstallPromptListeners(): void {
  if (installListenersAttached || typeof window === 'undefined') return;
  installListenersAttached = true;

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    window.__naraDeferredInstallPrompt = event as BeforeInstallPromptEventLike;
    notifyInstallPromptListeners();
  });

  window.addEventListener('appinstalled', () => {
    window.__naraDeferredInstallPrompt = null;
    notifyInstallPromptListeners();
  });

  const media = window.matchMedia?.('(display-mode: standalone)');
  if (media && typeof media.addEventListener === 'function') {
    media.addEventListener('change', () => {
      notifyInstallPromptListeners();
    });
  }
}

export function getDeferredInstallPrompt(): BeforeInstallPromptEventLike | null {
  if (typeof window === 'undefined') return null;
  ensureInstallPromptListeners();
  return window.__naraDeferredInstallPrompt ?? null;
}

export function subscribeInstallPrompt(listener: () => void): () => void {
  ensureInstallPromptListeners();
  installPromptListeners.add(listener);
  return () => {
    installPromptListeners.delete(listener);
  };
}

export async function triggerPwaInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  const promptEvent = getDeferredInstallPrompt();
  if (!promptEvent || typeof promptEvent.prompt !== 'function') {
    return 'unavailable';
  }
  window.__naraDeferredInstallPrompt = null;
  notifyInstallPromptListeners();
  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    return choice?.outcome === 'accepted' ? 'accepted' : 'dismissed';
  } catch {
    return 'dismissed';
  }
}

export function detectPwaEnvironment(opts?: {
  userAgent?: string;
  platform?: string;
  maxTouchPoints?: number;
  standaloneMatch?: boolean;
  navigatorStandalone?: boolean;
  isSecureContext?: boolean;
}): PwaEnvironment {
  const ua = opts?.userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const platform = opts?.platform ?? (typeof navigator !== 'undefined' ? navigator.platform : '');
  const maxTouchPoints =
    opts?.maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints ?? 0 : 0);

  const standaloneMatch =
    opts?.standaloneMatch ??
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(display-mode: standalone)').matches
      : false);
  const navigatorStandalone =
    opts?.navigatorStandalone ??
    (typeof navigator !== 'undefined' &&
      Boolean((navigator as Navigator & { standalone?: boolean }).standalone));

  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && maxTouchPoints > 1) ||
    (platform === 'MacIntel' && maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isDesktop =
    !isIos &&
    !isAndroid &&
    !/Mobile|Tablet|Silk|Kindle/i.test(ua) &&
    (/Mac|Win|Linux|X11|CrOS/i.test(platform) || /Macintosh|Windows|Linux|CrOS/i.test(ua));
  const isMac = !isIos && (/Mac/i.test(platform) || /Macintosh/i.test(ua));
  const isSafari =
    /Safari/i.test(ua) &&
    !/Chrome|Chromium|CriOS|FxiOS|Edg|EdgiOS|OPR|Android/i.test(ua);
  const isSecureContext =
    opts?.isSecureContext ??
    (typeof window !== 'undefined'
      ? Boolean(
          window.isSecureContext ||
            window.location.hostname === 'localhost' ||
            window.location.hostname === '127.0.0.1',
        )
      : false);

  return {
    isStandalone: standaloneMatch || navigatorStandalone,
    isIos,
    isAndroid,
    isDesktop,
    isMac,
    isSafari,
    isSecureContext,
  };
}

export function resolveInstallHintKind(
  env: PwaEnvironment,
  hasInstallPrompt: boolean,
): InstallHintKind {
  if (env.isStandalone) return 'installed';
  if (hasInstallPrompt) return 'prompt';
  if (env.isIos) return 'ios-safari';
  if (env.isMac && env.isSafari) return 'macos-safari';
  return 'browser-menu';
}

/**
 * Whether the current runtime is a standalone desktop PWA whose host routes
 * browser-reserved window shortcuts (such as `Cmd+N` / `Ctrl+N`) to page
 * `keydown` listeners instead of intercepting them at the browser/menu layer.
 */
export function supportsStandaloneWindowShortcuts(env: PwaEnvironment): boolean {
  return env.isStandalone && env.isDesktop && !env.isSafari;
}

export function syncThemeColorMeta(
  theme: ThemeMode,
  colors?: { light: string; dark: string },
): void {
  if (typeof document === 'undefined') return;
  const lightMeta = document.querySelector<HTMLMetaElement>('meta[data-nara-theme-color="light"]');
  const darkMeta = document.querySelector<HTMLMetaElement>('meta[data-nara-theme-color="dark"]');
  if (!lightMeta && !darkMeta) return;

  const lightColor = colors?.light ?? LIGHT_THEME_COLOR;
  const darkColor = colors?.dark ?? DARK_THEME_COLOR;

  if (theme === 'system') {
    if (lightMeta) {
      lightMeta.setAttribute('content', lightColor);
      lightMeta.setAttribute('media', '(prefers-color-scheme: light)');
    }
    if (darkMeta) {
      darkMeta.setAttribute('content', darkColor);
      darkMeta.setAttribute('media', '(prefers-color-scheme: dark)');
    }
    return;
  }

  const color = theme === 'dark' ? darkColor : lightColor;
  for (const meta of [lightMeta, darkMeta]) {
    if (!meta) continue;
    meta.setAttribute('content', color);
    meta.removeAttribute('media');
  }
}

export function readNotificationsEnabled(
  storage: Pick<Storage, 'getItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(NOTIFICATIONS_ENABLED_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeNotificationsEnabled(
  enabled: boolean,
  storage: Pick<Storage, 'setItem'> | null = typeof window !== 'undefined' ? window.localStorage : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(NOTIFICATIONS_ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage quota errors
  }
}

export function getNotificationCapability(
  env: PwaEnvironment = detectPwaEnvironment(),
  notificationGlobal: Pick<typeof Notification, 'permission'> | undefined =
    typeof Notification !== 'undefined' ? Notification : undefined,
): NotificationCapability {
  if (!env.isSecureContext) return 'unsupported';
  if (env.isIos && !env.isStandalone) return 'ios-install-required';
  if (!notificationGlobal) return 'unsupported';
  const perm = notificationGlobal.permission;
  if (perm === 'granted' || perm === 'denied' || perm === 'default') return perm;
  return 'unsupported';
}

export async function requestAndEnableNotifications(
  env: PwaEnvironment = detectPwaEnvironment(),
): Promise<{ enabled: boolean; capability: NotificationCapability }> {
  const capability = getNotificationCapability(env);
  if (capability === 'unsupported' || capability === 'ios-install-required') {
    return { enabled: false, capability };
  }
  if (capability === 'denied') {
    writeNotificationsEnabled(false);
    return { enabled: false, capability: 'denied' };
  }
  if (capability === 'granted') {
    writeNotificationsEnabled(true);
    return { enabled: true, capability: 'granted' };
  }
  try {
    const result = await Notification.requestPermission();
    const granted = result === 'granted';
    writeNotificationsEnabled(granted);
    return {
      enabled: granted,
      capability: result === 'granted' || result === 'denied' ? result : 'default',
    };
  } catch {
    return { enabled: false, capability: getNotificationCapability(env) };
  }
}

export function sanitizeNotificationTargetUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '/';
  const trimmed = rawUrl.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return '/';
  return trimmed;
}

export function classifyActivityPhase(phase: string): ClassifiedActivityPhase {
  switch (phase) {
    case 'running':
      return 'running';
    case 'needs-interaction':
    case 'waiting_approval':
    case 'waiting_input':
    case 'needs_input':
      return 'interaction';
    case 'completed':
      return 'completed';
    case 'error':
      return 'error';
    default:
      return 'other';
  }
}

export function registerNaraServiceWorker(
  onOpenNotification?: (payload: NotificationOpenPayload) => void,
): () => void {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return () => {};
  }
  ensureInstallPromptListeners();

  const env = detectPwaEnvironment();
  if (!env.isSecureContext || !('serviceWorker' in navigator)) {
    return () => {};
  }

  if (!swRegistrationPromise) {
    swRegistrationPromise = navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .catch(() => null);
  }

  const handleMessage = (event: MessageEvent) => {
    const data = event.data as {
      type?: unknown;
      url?: unknown;
      threadId?: unknown;
      accountScope?: unknown;
    } | null;
    if (!data || typeof data !== 'object' || data.type !== 'nara:open-notification') return;
    const url = sanitizeNotificationTargetUrl(data.url);
    const threadId = typeof data.threadId === 'string' && data.threadId ? data.threadId : null;
    const accountScope =
      typeof data.accountScope === 'string' && data.accountScope ? data.accountScope : null;
    onOpenNotification?.({ url, threadId, accountScope });
  };

  navigator.serviceWorker.addEventListener('message', handleMessage);
  return () => {
    navigator.serviceWorker.removeEventListener('message', handleMessage);
  };
}

async function getActiveServiceWorkerRegistration(): Promise<ServiceWorkerRegistration | null> {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const registered = swRegistrationPromise ? await swRegistrationPromise : null;
    if (registered?.active) return registered;
    const ready = await Promise.race<ServiceWorkerRegistration | null>([
      navigator.serviceWorker.ready,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), SW_READY_FALLBACK_TIMEOUT_MS)),
    ]);
    return ready ?? registered;
  } catch {
    return null;
  }
}

export async function showNaraNotification(
  descriptor: NaraNotificationDescriptor,
  onFallbackClick?: (payload: NotificationOpenPayload) => void,
  isStillValid?: () => boolean,
): Promise<boolean> {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return false;
  if (Notification.permission !== 'granted') return false;

  const targetUrl = sanitizeNotificationTargetUrl(descriptor.url);
  const accountScope = descriptor.accountScope ?? null;
  const requestId = descriptor.requestId ?? null;
  const startGlobalEpoch = globalNotificationEpoch;
  const startThreadEpoch = threadNotificationEpochs.get(descriptor.threadId) ?? 0;

  const isDeliveryCurrent = () => {
    if (globalNotificationEpoch !== startGlobalEpoch) return false;
    if ((threadNotificationEpochs.get(descriptor.threadId) ?? 0) !== startThreadEpoch) return false;
    if (requestId && dismissedRequestIds.has(requestId)) return false;
    return !isStillValid || isStillValid();
  };

  if (!isDeliveryCurrent()) return false;

  const options: NotificationOptions & { renotify?: boolean } = {
    body: descriptor.body,
    icon: NOTIFICATION_ICON_URL,
    badge: NOTIFICATION_BADGE_URL,
    tag: descriptor.tag,
    ...(descriptor.tag ? { renotify: true } : {}),
    requireInteraction: descriptor.requireInteraction,
    data: {
      threadId: descriptor.threadId,
      url: targetUrl,
      kind: descriptor.kind,
      accountScope,
      requestId,
    },
  };

  const registration = await getActiveServiceWorkerRegistration();
  if (!isDeliveryCurrent()) return false;

  if (registration && typeof registration.showNotification === 'function') {
    try {
      // Close any existing notification for this thread so Chromium/Safari always re-alert cleanly.
      if (typeof registration.getNotifications === 'function' && descriptor.tag) {
        try {
          const existing = await registration.getNotifications({ tag: descriptor.tag });
          if (!isDeliveryCurrent()) return false;
          for (const item of existing) {
            item.close();
          }
        } catch {
          // Ignore getNotifications failures and rely on tag + renotify.
        }
      }
      await registration.showNotification(descriptor.title, options);
      return true;
    } catch {
      // Fall through to direct Notification API when SW notification fails.
    }
  }

  if (!isDeliveryCurrent()) return false;

  try {
    const notification = new Notification(descriptor.title, options);
    const tracked = { threadId: descriptor.threadId, requestId, notification };
    activeFallbackNotifications.add(tracked);
    notification.onclose = () => {
      activeFallbackNotifications.delete(tracked);
    };
    notification.onclick = () => {
      try {
        window.focus();
      } catch {
        // Ignore focus errors
      }
      notification.close();
      activeFallbackNotifications.delete(tracked);
      onFallbackClick?.({ url: targetUrl, threadId: descriptor.threadId || null, accountScope });
    };
    return true;
  } catch {
    return false;
  }
}

export async function closeThreadNotifications(
  threadId: string,
  requestId?: string | null,
): Promise<void> {
  if (!threadId) return;
  if (requestId) {
    markRequestIdDismissed(requestId);
  } else {
    bumpThreadNotificationEpoch(threadId);
  }
  for (const entry of [...activeFallbackNotifications]) {
    if (entry.threadId !== threadId) continue;
    if (requestId && entry.requestId !== requestId) continue;
    try {
      entry.notification.close();
    } catch {
      // Ignore close errors
    }
    activeFallbackNotifications.delete(entry);
  }
  const registration = await getActiveServiceWorkerRegistration();
  if (!registration) return;
  try {
    if (typeof registration.getNotifications === 'function') {
      const notifications = await registration.getNotifications();
      for (const item of notifications) {
        const data = item.data as { threadId?: unknown; requestId?: unknown } | undefined;
        const matchesThread = data?.threadId === threadId || item.tag === `nara-thread:${threadId}`;
        if (!matchesThread) continue;
        if (requestId && data?.requestId !== requestId) continue;
        item.close();
      }
      return;
    }
  } catch {
    // Fall back to posting a message to the active service worker
  }
  try {
    registration.active?.postMessage({
      type: 'nara:close-thread-notifications',
      threadId,
      ...(requestId ? { requestId } : {}),
    });
  } catch {
    // Ignore message errors
  }
}

/**
 * Closes direct `Notification` fallback instances owned by the current UI mount without
 * touching Service Worker notifications (which route clicks via the SW message channel).
 * Called when unmounting a UI bundle during Thin Shell hot-swaps so no stale `onclick`
 * callbacks or untracked fallback notifications survive across mounts.
 */
export function closeFallbackNotifications(): void {
  for (const entry of [...activeFallbackNotifications]) {
    try {
      entry.notification.close();
    } catch {
      // Ignore close errors
    }
    activeFallbackNotifications.delete(entry);
  }
}

export async function closeAllNotifications(): Promise<void> {
  globalNotificationEpoch += 1;
  threadNotificationEpochs.clear();
  dismissedRequestIds.clear();
  closeFallbackNotifications();
  const registration = await getActiveServiceWorkerRegistration();
  if (!registration) return;
  try {
    if (typeof registration.getNotifications === 'function') {
      const notifications = await registration.getNotifications();
      for (const item of notifications) {
        item.close();
      }
      return;
    }
  } catch {
    // Fall back to posting a message to the active service worker
  }
  try {
    registration.active?.postMessage({
      type: 'nara:close-all-notifications',
    });
  } catch {
    // Ignore message errors
  }
}

export function updateAppBadge(count: number): void {
  if (typeof navigator === 'undefined') return;
  const nav = navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  try {
    if (count > 0 && typeof nav.setAppBadge === 'function') {
      void nav.setAppBadge(Math.min(99, Math.floor(count))).catch(() => undefined);
    } else if (typeof nav.clearAppBadge === 'function') {
      void nav.clearAppBadge().catch(() => undefined);
    }
  } catch {
    // Ignore unsupported badge errors
  }
}

export function shouldDispatchNotificationForThread(
  ctx: NotificationDispatchContext,
  threadId: string,
): boolean {
  if (!ctx.enabled || ctx.permission !== 'granted') return false;
  if (ctx.tabLeadership !== 'leader') return false;
  if (ctx.isVisible && ctx.hasFocus && ctx.viewedThreadId === threadId) {
    return false;
  }
  return true;
}

export interface TrackedThreadSnapshot {
  id: string;
  running: boolean;
  needsYou: boolean;
}

export interface ThreadNotificationTrackerOptions {
  now?: () => number;
  maxTrackedThreads?: number;
}

interface TrackedThreadState {
  running: boolean;
  needsYou: boolean;
  /** True while we observed this turn running (preserved through interactions in case a fast terminal frame overtakes the throttled running frame). */
  observedActive: boolean;
  pendingCompletion: boolean;
  /** Last observed completion token for this thread; allows distinct short-turn tokens to alert even when the intermediate running frame was throttled away. */
  lastCompletionToken: string | null;
}

/**
 * Tracks per-thread running / needs-attention / pending-completion transitions and deduplicates
 * overlapping interaction/activity pushes so notifications fire cleanly once per real event.
 */
export class ThreadNotificationTracker {
  private readonly now: () => number;
  private readonly maxTrackedThreads: number;
  private readonly states = new Map<string, TrackedThreadState>();
  private readonly recentInteractionAt = new Map<string, number>();
  private readonly recentRequestIds = new Map<string, number>();
  private readonly recentTerminalAt = new Map<string, number>();
  private readonly seenCompletionTokens = new Map<string, number>();

  constructor(options: ThreadNotificationTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    const maxTracked = options.maxTrackedThreads;
    this.maxTrackedThreads =
      typeof maxTracked === 'number' && Number.isInteger(maxTracked) && maxTracked >= 1
        ? maxTracked
        : MAX_TRACKED_THREAD_STATES;
  }

  hasTrackedThread(threadId: string): boolean {
    return this.states.has(threadId);
  }

  get trackedThreadCount(): number {
    return this.states.size;
  }

  private setThreadState(threadId: string, state: TrackedThreadState): void {
    this.states.delete(threadId);
    this.states.set(threadId, state);
    this.pruneTrackedStates();
  }

  private pruneTrackedStates(): void {
    if (this.states.size <= this.maxTrackedThreads) return;
    for (const [id, entry] of this.states) {
      if (this.states.size <= this.maxTrackedThreads) return;
      if (
        !entry.running &&
        !entry.needsYou &&
        !entry.observedActive &&
        !entry.pendingCompletion &&
        entry.lastCompletionToken === null
      ) {
        this.states.delete(id);
      }
    }
    for (const [id, entry] of this.states) {
      if (this.states.size <= this.maxTrackedThreads) return;
      if (!entry.running && !entry.needsYou && !entry.observedActive && !entry.pendingCompletion) {
        this.states.delete(id);
      }
    }
    while (this.states.size > this.maxTrackedThreads) {
      const oldest = this.states.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
  }

  seedThreads(threads: readonly TrackedThreadSnapshot[]): void {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const thread of threads) {
      if (!seen.has(thread.id)) {
        seen.add(thread.id);
        uniqueIds.push(thread.id);
      }
      const existing = this.states.get(thread.id);
      if (!existing) {
        this.states.set(thread.id, {
          running: Boolean(thread.running),
          needsYou: Boolean(thread.needsYou),
          observedActive: Boolean(thread.running),
          pendingCompletion: false,
          lastCompletionToken: null,
        });
      } else {
        existing.running = Boolean(thread.running);
        existing.needsYou = Boolean(thread.needsYou);
        if (existing.running) {
          existing.observedActive = true;
          existing.pendingCompletion = false;
        }
      }
    }
    for (let i = uniqueIds.length - 1; i >= 0; i -= 1) {
      const id = uniqueIds[i]!;
      const entry = this.states.get(id);
      if (entry) {
        this.states.delete(id);
        this.states.set(id, entry);
      }
    }
    this.pruneTrackedStates();
  }

  markRunning(threadId: string): void {
    const prev = this.states.get(threadId);
    this.setThreadState(threadId, {
      running: true,
      needsYou: false,
      observedActive: true,
      pendingCompletion: false,
      lastCompletionToken: prev?.lastCompletionToken ?? null,
    });
    this.recentInteractionAt.delete(threadId);
  }

  recordInteractionDismissed(threadId: string, remainingCount = 0): void {
    const prev = this.states.get(threadId);
    if (prev && remainingCount <= 0) {
      prev.needsYou = false;
    }
    if (remainingCount <= 0) {
      this.recentInteractionAt.delete(threadId);
    }
  }

  clear(): void {
    this.states.clear();
    this.recentInteractionAt.clear();
    this.recentRequestIds.clear();
    this.recentTerminalAt.clear();
    this.seenCompletionTokens.clear();
  }

  private pruneOldEntries(map: Map<string, number>, maxAgeMs: number): void {
    if (map.size < 64 && map.size <= this.maxTrackedThreads) return;
    const cutoff = this.now() - maxAgeMs;
    for (const [key, ts] of map) {
      if (ts < cutoff) map.delete(key);
    }
    while (map.size > this.maxTrackedThreads) {
      const oldest = map.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  recordInteractionRequest(params: {
    threadId: string;
    requestId?: string | null;
    title: string;
    body: string;
    url: string;
    accountScope?: string | null;
    context: NotificationDispatchContext;
  }): NaraNotificationDescriptor | null {
    const t = this.now();
    const prev = this.states.get(params.threadId);
    this.setThreadState(params.threadId, {
      running: prev?.running ?? false,
      needsYou: true,
      observedActive: true,
      pendingCompletion: false,
      lastCompletionToken: prev?.lastCompletionToken ?? null,
    });

    if (params.requestId) {
      const prevReqAt = this.recentRequestIds.get(params.requestId);
      if (prevReqAt !== undefined && t - prevReqAt < INTERACTION_DEDUPE_WINDOW_MS) {
        return null;
      }
      this.recentRequestIds.set(params.requestId, t);
      this.pruneOldEntries(this.recentRequestIds, INTERACTION_DEDUPE_WINDOW_MS * 2);
    }

    this.recentInteractionAt.set(params.threadId, t);
    this.pruneOldEntries(this.recentInteractionAt, INTERACTION_DEDUPE_WINDOW_MS * 2);

    if (!shouldDispatchNotificationForThread(params.context, params.threadId)) {
      return null;
    }

    return {
      kind: 'interaction',
      threadId: params.threadId,
      url: sanitizeNotificationTargetUrl(params.url),
      title: params.title,
      body: params.body,
      tag: `nara-thread:${params.threadId}`,
      requireInteraction: true,
      accountScope: params.accountScope ?? null,
      requestId: params.requestId ?? null,
    };
  }

  recordActivityPhase(params: {
    threadId: string;
    phase: string;
    attention?: boolean;
    completionNotification?: string;
    completionToken?: string;
    title: string;
    completedBody: string;
    errorBody: string;
    interactionBody: string;
    url: string;
    accountScope?: string | null;
    context: NotificationDispatchContext;
  }): ActivityNotificationOutcome {
    const t = this.now();
    const prev = this.states.get(params.threadId) ?? {
      running: false,
      needsYou: false,
      observedActive: false,
      pendingCompletion: false,
      lastCompletionToken: null,
    };
    const classified = classifyActivityPhase(params.phase);

    if (classified === 'running') {
      this.setThreadState(params.threadId, {
        running: true,
        needsYou: false,
        observedActive: true,
        pendingCompletion: false,
        lastCompletionToken: prev.lastCompletionToken,
      });
      this.recentInteractionAt.delete(params.threadId);
      return {
        descriptor: null,
        shouldCloseExisting: prev.needsYou,
      };
    }

    if (classified === 'interaction') {
      this.setThreadState(params.threadId, {
        running: false,
        needsYou: true,
        observedActive: true,
        pendingCompletion: false,
        lastCompletionToken: prev.lastCompletionToken,
      });
      if (prev.needsYou) {
        return { descriptor: null, shouldCloseExisting: false };
      }
      const lastInteraction = this.recentInteractionAt.get(params.threadId);
      if (lastInteraction !== undefined && t - lastInteraction < INTERACTION_DEDUPE_WINDOW_MS) {
        return { descriptor: null, shouldCloseExisting: false };
      }
      this.recentInteractionAt.set(params.threadId, t);
      this.pruneOldEntries(this.recentInteractionAt, INTERACTION_DEDUPE_WINDOW_MS * 2);
      if (!shouldDispatchNotificationForThread(params.context, params.threadId)) {
        return { descriptor: null, shouldCloseExisting: false };
      }
      return {
        descriptor: {
          kind: 'interaction',
          threadId: params.threadId,
          url: sanitizeNotificationTargetUrl(params.url),
          title: params.title,
          body: params.interactionBody,
          tag: `nara-thread:${params.threadId}`,
          requireInteraction: true,
          accountScope: params.accountScope ?? null,
        },
        shouldCloseExisting: false,
      };
    }

    if (classified === 'completed' || classified === 'error') {
      this.recentInteractionAt.delete(params.threadId);
      const nextToken = params.completionToken ?? prev.lastCompletionToken;

      if (params.attention === false) {
        this.setThreadState(params.threadId, {
          running: false,
          needsYou: false,
          observedActive: false,
          pendingCompletion: false,
          lastCompletionToken: nextToken,
        });
        return {
          descriptor: null,
          shouldCloseExisting: true,
        };
      }

      const isDistinctFollowUpToken = Boolean(
        params.completionToken &&
          prev.lastCompletionToken !== null &&
          prev.lastCompletionToken !== params.completionToken,
      );

      if (classified === 'completed') {
        const policy = params.completionNotification;
        if (policy === 'pending') {
          this.setThreadState(params.threadId, {
            running: false,
            needsYou: false,
            observedActive: false,
            pendingCompletion:
              prev.observedActive || prev.pendingCompletion || isDistinctFollowUpToken,
            lastCompletionToken: prev.lastCompletionToken,
          });
          return {
            descriptor: null,
            shouldCloseExisting: prev.needsYou,
          };
        }
        if (policy === 'silent' || policy === 'teammate') {
          this.setThreadState(params.threadId, {
            running: false,
            needsYou: false,
            observedActive: false,
            pendingCompletion: false,
            lastCompletionToken: nextToken,
          });
          return {
            descriptor: null,
            shouldCloseExisting: prev.needsYou,
          };
        }
      }

      const eligibleForTerminalAlert =
        prev.observedActive || prev.pendingCompletion || isDistinctFollowUpToken;
      this.setThreadState(params.threadId, {
        running: false,
        needsYou: false,
        observedActive: false,
        pendingCompletion: false,
        lastCompletionToken: nextToken,
      });

      if (!eligibleForTerminalAlert) {
        return { descriptor: null, shouldCloseExisting: prev.needsYou };
      }

      if (!shouldDispatchNotificationForThread(params.context, params.threadId)) {
        return { descriptor: null, shouldCloseExisting: prev.needsYou };
      }

      if (params.completionToken) {
        const tokenKey = `${params.threadId}:${params.completionToken}`;
        const seenAt = this.seenCompletionTokens.get(tokenKey);
        if (seenAt !== undefined && t - seenAt < COMPLETION_TOKEN_TTL_MS) {
          return { descriptor: null, shouldCloseExisting: prev.needsYou };
        }
        this.seenCompletionTokens.set(tokenKey, t);
        this.pruneOldEntries(this.seenCompletionTokens, COMPLETION_TOKEN_TTL_MS * 2);
      } else {
        const terminalKey = `${params.threadId}:${classified}`;
        const lastTerminal = this.recentTerminalAt.get(terminalKey);
        if (lastTerminal !== undefined && t - lastTerminal < COMPLETION_DEDUPE_WINDOW_MS) {
          return { descriptor: null, shouldCloseExisting: prev.needsYou };
        }
        this.recentTerminalAt.set(terminalKey, t);
        this.pruneOldEntries(this.recentTerminalAt, COMPLETION_DEDUPE_WINDOW_MS * 2);
      }

      return {
        descriptor: {
          kind: classified === 'error' ? 'error' : 'completed',
          threadId: params.threadId,
          url: sanitizeNotificationTargetUrl(params.url),
          title: params.title,
          body: classified === 'error' ? params.errorBody : params.completedBody,
          tag: `nara-thread:${params.threadId}`,
          requireInteraction: false,
          accountScope: params.accountScope ?? null,
        },
        shouldCloseExisting: false,
      };
    }

    return { descriptor: null, shouldCloseExisting: false };
  }
}
