/**
 * Canonical URL router for RunCindy (Nara).
 *
 * Every top-level view, Buddy, thread/session, Status tab, and Settings section maps
 * to a clean, shareable pathname so browser reload, Back/Forward, and pasted links
 * all land on the exact screen and conversation.
 */
import { backLayers } from './app/backLayers';
import { makeThreadKey, parseThreadKey } from './threadKey';
import {
  BUILTIN_CINDY_BUDDY_ID,
  comparePreferredBuddy,
  isBuiltinCindyBot,
  makeBuddyKey,
} from './net/buddies';
import { THREAD_CHAT_TAB_ID } from './threadTabs';
import type { BuddyProfile } from './types';

export type StatusTab = 'devices' | 'sync' | 'push' | 'logs';
export type SettingsSection = 'general' | 'appearance' | 'plugins' | 'mcp' | 'shortcuts';
export type BuddySettingsSection = 'profile' | 'model' | 'memory' | 'permissions' | 'lifecycle';
export type PluginPageRouteSurface = 'mainView' | 'panel' | 'taskView' | 'settings';

export const STATUS_TABS: readonly StatusTab[] = ['devices', 'sync', 'push', 'logs'];
export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  'general',
  'appearance',
  'plugins',
  'mcp',
  'shortcuts',
];
export const PLUGIN_PAGE_SURFACES: readonly PluginPageRouteSurface[] = [
  'mainView',
  'panel',
  'taskView',
  'settings',
];
export const BUDDY_SETTINGS_SECTIONS: readonly BuddySettingsSection[] = [
  'profile',
  'model',
  'memory',
  'permissions',
  'lifecycle',
];

export const NARA_HASH_ANCHOR_JUMP_EVENT = 'nara:hash-anchor-jump';

export interface InternalNaraLink {
  route: NaraRoute;
  /** URL hash including leading `#`, or empty string. */
  hash: string;
  /** Canonical same-origin relative path (`pathname + search + hash`). */
  href: string;
  /**
   * True when the link activates or changes a startup-only query mode
   * (`?preview-update=`, `?demo=`), so same-tab native navigation should run.
   */
  requiresReload?: boolean;
}

export interface ThreadUrlAnchorContext {
  /** For embedded Orca worker ThreadViews: the owning Lead thread ID (`executorId::sessionId`). */
  leadThreadId?: string;
  /** For embedded Orca worker ThreadViews: accepted `?worker=` session IDs (roster + remote). */
  workerRouteIds?: readonly string[];
  /** For primary ThreadViews on Buddy home routes (`/buddies/cindy` or `/buddies/:exec/:bot`): matching route buddy IDs. */
  buddyRouteIds?: readonly string[];
}

export function isHashOnlyHref(rawHref: string | undefined | null): boolean {
  return (rawHref?.trim() ?? '').startsWith('#');
}

/**
 * Scrolls to an ordinary DOM fragment (`#element-id`, excluding `#msg=` thread
 * anchors handled by `ThreadView`) after an in-app SPA route transition.
 * Watches briefly for lazy-loaded views (e.g. `/status/devices#...`) to mount.
 */
export function scrollToDomFragment(rawHash: string | undefined | null): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => {};
  const trimmed = rawHash?.trim() ?? '';
  if (!trimmed.startsWith('#') || trimmed.length <= 1 || trimmed.startsWith('#msg=')) {
    return () => {};
  }
  const targetId = safeDecode(trimmed.slice(1));
  if (!targetId) return () => {};

  const findTarget = (): { scrollIntoView: (arg?: ScrollIntoViewOptions) => void } | null => {
    const byId = document.getElementById(targetId);
    if (byId) return byId;
    const byName = document.getElementsByName(targetId)[0];
    return byName && typeof byName.scrollIntoView === 'function' ? byName : null;
  };

  const expectedPath = `${window.location?.pathname ?? ''}${window.location?.search ?? ''}`;
  const expectedHash = trimmed;

  let cancelled = false;
  let rafId: number | null = null;
  let timeoutId: number | null = null;
  let observer: MutationObserver | null = null;
  let listeningUrlChange = false;

  const cleanup = () => {
    cancelled = true;
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (listeningUrlChange && typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', onUrlChanged);
      window.removeEventListener('hashchange', onUrlChanged);
      listeningUrlChange = false;
    }
  };

  const isStillAtTargetUrl = (): boolean => {
    if (!window.location) return true;
    return (
      `${window.location.pathname ?? ''}${window.location.search ?? ''}` === expectedPath &&
      (window.location.hash ?? expectedHash) === expectedHash
    );
  };

  const onUrlChanged = () => {
    if (!isStillAtTargetUrl()) {
      cleanup();
    }
  };

  const tryScroll = (): boolean => {
    if (cancelled) return true;
    if (!isStillAtTargetUrl()) {
      cleanup();
      return true;
    }
    const el = findTarget();
    if (!el) return false;
    el.scrollIntoView({ behavior: 'auto', block: 'start' });
    cleanup();
    return true;
  };

  if (typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', onUrlChanged);
    window.addEventListener('hashchange', onUrlChanged);
    listeningUrlChange = true;
  }

  rafId = window.requestAnimationFrame(() => {
    rafId = null;
    if (tryScroll()) return;
    if (typeof MutationObserver !== 'undefined' && document.body) {
      observer = new MutationObserver(() => {
        tryScroll();
      });
      observer.observe(document.body, { childList: true, subtree: true });
      timeoutId = window.setTimeout(cleanup, 2000);
    }
  });

  return cleanup;
}

function isValidInternalNaraPathSegments(segments: readonly string[]): boolean {
  if (segments.length === 0) return true;
  const head = segments[0]!.toLowerCase();
  if (head === 'status') {
    return (
      segments.length === 1 || (segments.length === 2 && isStatusTab(segments[1]!.toLowerCase()))
    );
  }
  if (head === 'settings') {
    return (
      segments.length === 1 ||
      (segments.length === 2 &&
        (isSettingsSection(segments[1]!.toLowerCase()) || isLegacyUsagePath(segments))) ||
      (segments.length === 4 &&
        segments[1]!.toLowerCase() === 'plugins' &&
        Boolean(segments[2]) &&
        Boolean(segments[3]))
    );
  }
  if (head === 'plugins' || head === 'plugin') {
    return (
      segments.length === 4 &&
      Boolean(segments[1]) &&
      Boolean(segments[2]) &&
      parsePluginPageSurface(segments[3]!) !== null
    );
  }
  if (head === 'usage') {
    return segments.length === 1;
  }
  if (head === 'threads' || head === 'thread') {
    return (
      segments.length === 1 ||
      (segments.length === 2 && segments[1]!.toLowerCase() === 'archived') ||
      segments.length === 3
    );
  }
  if (head === 'automations' || head === 'automation') {
    return (
      segments.length === 1 ||
      (segments.length === 2 && segments[1] === 'new') ||
      segments.length === 3 ||
      (segments.length === 4 && segments[3] === 'edit')
    );
  }
  if (head === 'projects' || head === 'project') {
    return segments.length === 1 || segments.length === 3;
  }
  if (head === 'buddies' || head === 'buddy') {
    if (segments.length === 1) return true;
    if (segments[1] === 'cindy' || segments[1] === BUILTIN_CINDY_BUDDY_ID) {
      if (segments.length === 2) return true;
      if (segments.length === 5 && segments[2] === 'threads') return true;
      if (segments[2] === 'settings') {
        return (
          segments.length === 3 ||
          (segments.length === 4 && isBuddySettingsSection(segments[3]!.toLowerCase()))
        );
      }
      return false;
    }
    if (segments[1] === 'groups') {
      return segments.length === 3 && Boolean(segments[2]);
    }
    if (segments.length === 3) return true;
    if (segments.length === 6 && segments[3] === 'threads') return true;
    if (segments[3] === 'settings') {
      return (
        segments.length === 4 ||
        (segments.length === 5 && isBuddySettingsSection(segments[4]!.toLowerCase()))
      );
    }
    return false;
  }
  return false;
}

/**
 * Returns whether the given URL (`pathname` + `search`) targets `thread` in the
 * primary (`embedded = false`) or Orca worker (`embedded = true`) `ThreadView`.
 *
 * Used to bind `#msg=` fragment lookups strictly to the destination thread so
 * navigating from thread A to `threadB#msg=...` never triggers anchor pagination
 * on thread A before React swaps the active thread.
 */
export function doesUrlTargetThread(
  pathname: string,
  search: string,
  thread: {
    id: string;
    executorId: string;
    sessionId: string;
    orcaLeadSessionId?: string | null;
    orcaRemoteLead?: { leadDeviceId: string; leadSessionId: string } | null;
  },
  embedded = false,
  context?: ThreadUrlAnchorContext,
): boolean {
  const route = parseNaraUrl(pathname, search);
  if (route.kind === 'root') {
    return !embedded;
  }
  if (route.kind !== 'threads' && route.kind !== 'buddy') {
    return false;
  }
  if (!route.threadId) {
    if (embedded || route.kind !== 'buddy') return false;
    return Boolean(context?.buddyRouteIds?.includes(route.buddyId));
  }
  if (embedded) {
    if (!route.workerId) return false;
    if (context?.leadThreadId) {
      if (route.threadId !== context.leadThreadId) return false;
      const acceptedWorkerIds = context.workerRouteIds?.length
        ? context.workerRouteIds
        : [thread.sessionId];
      return acceptedWorkerIds.includes(route.workerId);
    }
    if (route.workerId !== thread.sessionId) return false;
    if (thread.orcaRemoteLead) {
      return (
        route.threadId ===
        makeThreadKey(thread.orcaRemoteLead.leadDeviceId, thread.orcaRemoteLead.leadSessionId)
      );
    }
    if (thread.orcaLeadSessionId) {
      return route.threadId === makeThreadKey(thread.executorId, thread.orcaLeadSessionId);
    }
    const parsedLead = parseThreadKey(route.threadId);
    return parsedLead?.executorId === thread.executorId;
  }
  if (route.workerId) {
    return false;
  }
  return route.threadId === thread.id;
}

/**
 * Resolves `rawHref` as an internal Nara SPA route when it points to the current
 * web app origin and matches a known SPA route shape (`/` or `/threads`, `/buddies`,
 * `/automations`, `/projects`, `/status`, `/settings`).
 *
 * Returns `null` for cross-origin URLs, non-HTTP(S) schemes, hash-only fragments,
 * bare relative paths, invalid route suffixes (e.g. `/settings/config.json`), and
 * same-origin non-SPA endpoints (e.g. `/proxy/*`, `/api/*`, `/assets/*`).
 */
export function resolveInternalNaraLink(
  rawHref: string | undefined | null,
  currentLocationHref?: string,
): InternalNaraLink | null {
  const trimmed = rawHref?.trim() ?? '';
  if (!trimmed) return null;
  if (!/^https?:\/\//i.test(trimmed) && !trimmed.startsWith('//') && !trimmed.startsWith('/')) {
    return null;
  }

  const baseHref =
    currentLocationHref ?? (typeof window !== 'undefined' ? window.location.href : '');
  if (!baseHref) return null;

  let baseUrl: URL;
  let parsed: URL;
  try {
    baseUrl = new URL(baseHref);
    if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') return null;
    if (!baseUrl.origin || baseUrl.origin === 'null') return null;
    parsed = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.origin !== baseUrl.origin) return null;

  const segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(safeDecode);

  if (!isValidInternalNaraPathSegments(segments)) {
    return null;
  }

  const route = parseNaraUrl(parsed.pathname, parsed.search);
  const normalizedPathname = parsed.pathname.replace(/^\/+/, '/');
  const changesDemoMode =
    (parsed.searchParams.get('demo') ?? '') !== (baseUrl.searchParams.get('demo') ?? '');
  const hasPreviewUpdate = parsed.searchParams.has('preview-update');
  const hasTextFragment = parsed.hash.includes(':~:');
  return {
    route,
    hash: parsed.hash,
    href: `${normalizedPathname}${parsed.search}${parsed.hash}`,
    ...(changesDemoMode || hasPreviewUpdate || hasTextFragment ? { requiresReload: true } : {}),
  };
}

export type NaraRoute =
  | { kind: 'root' }
  | {
      kind: 'buddy';
      buddyId: string;
      implicit?: boolean;
      threadId?: string;
      tabId?: string;
      line?: number;
      workerId?: string;
    }
  | {
      kind: 'buddy-settings';
      buddyId: string;
      section: BuddySettingsSection;
      deviceId?: string;
    }
  | {
      kind: 'bot-group';
      groupId: string;
      deviceId?: string;
    }
  | {
      kind: 'threads';
      statusMode: 'active' | 'archived';
      threadId?: string;
      tabId?: string;
      line?: number;
      workerId?: string;
    }
  | {
      kind: 'automations';
      scheduleId?: string;
      view?: 'new' | 'edit';
      templateId?: string;
      deviceId?: string;
      copyId?: string;
      threadId?: string;
    }
  | { kind: 'projects'; projectId?: string }
  | {
      kind: 'plugin-page';
      runnerId: string;
      pluginId: string;
      surface: PluginPageRouteSurface;
    }
  | { kind: 'status'; tab: StatusTab }
  | { kind: 'settings'; section: SettingsSection; runnerId?: string; pluginId?: string }
  | { kind: 'usage' };

export type WorkspaceRoute = Extract<
  NaraRoute,
  { kind: 'buddy' | 'bot-group' | 'threads' | 'automations' | 'projects' | 'plugin-page' }
>;
export type OverlayRoute = Extract<
  NaraRoute,
  { kind: 'status' | 'settings' | 'usage' | 'buddy-settings' }
>;

export function isOverlayRoute(route: NaraRoute): route is OverlayRoute {
  return (
    route.kind === 'status' ||
    route.kind === 'settings' ||
    route.kind === 'usage' ||
    route.kind === 'buddy-settings'
  );
}

export function isWorkspaceRoute(route: NaraRoute): route is WorkspaceRoute {
  return (
    route.kind === 'buddy' ||
    route.kind === 'bot-group' ||
    route.kind === 'threads' ||
    route.kind === 'automations' ||
    route.kind === 'projects' ||
    route.kind === 'plugin-page'
  );
}

/**
 * Resolves the workspace route rendered behind a floating Status/Settings overlay.
 * Preserves the last active buddy/thread route when opening an overlay, and falls back
 * to the default Threads home route when landing directly on `/status/*` or `/settings/*`.
 */
export function resolveBackgroundWorkspaceRoute(
  route: NaraRoute,
  lastWorkspace: WorkspaceRoute | null,
  statusMode: 'active' | 'archived' = 'active',
): WorkspaceRoute {
  if (isWorkspaceRoute(route)) return route;
  if (lastWorkspace) return lastWorkspace;
  if (route.kind === 'buddy-settings') {
    return { kind: 'buddy', buddyId: route.buddyId };
  }
  return resolveDefaultHomeRoute(statusMode);
}

/**
 * Default landing route for authenticated sessions visiting `/` (or unknown paths).
 * Always lands on the Threads list view rather than auto-opening a Buddy conversation.
 */
export function resolveDefaultHomeRoute(
  statusMode: 'active' | 'archived' = 'active',
): Extract<NaraRoute, { kind: 'threads' }> {
  return { kind: 'threads', statusMode };
}

function parseTabQuery(params: URLSearchParams): string | undefined {
  const raw = params.get('tab')?.trim();
  if (!raw || raw === THREAD_CHAT_TAB_ID) return undefined;
  return raw;
}

function parseFileLineQuery(params: URLSearchParams, tabId: string | undefined): number | undefined {
  const raw = params.get('line')?.trim();
  return tabId?.startsWith('file:') && raw && /^[1-9]\d{0,6}$/.test(raw) ? Number(raw) : undefined;
}

function parseWorkerQuery(params: URLSearchParams): string | undefined {
  const raw = params.get('worker')?.trim();
  return raw || undefined;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function encodeSeg(value: string): string {
  return encodeURIComponent(value);
}

function isStatusTab(value: string): value is StatusTab {
  return (STATUS_TABS as readonly string[]).includes(value);
}

/** Usage used to be a Settings section; links to `/settings/usage` still open it. */
function isLegacyUsagePath(segments: readonly string[]): boolean {
  return (
    segments.length === 2 &&
    segments[0]!.toLowerCase() === 'settings' &&
    segments[1]!.toLowerCase() === 'usage'
  );
}

function isSettingsSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

function isBuddySettingsSection(value: string): value is BuddySettingsSection {
  return (BUDDY_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

function parsePluginPageSurface(value: string): PluginPageRouteSurface | null {
  const lower = value.toLowerCase();
  if (lower === 'mainview') return 'mainView';
  if (lower === 'panel') return 'panel';
  if (lower === 'taskview') return 'taskView';
  if (lower === 'settings') return 'settings';
  return null;
}

function parseDeviceQuery(params: URLSearchParams): string | undefined {
  const raw = params.get('device')?.trim();
  return raw || undefined;
}

function formatBuddyBasePath(buddyId: string): string {
  if (buddyId === BUILTIN_CINDY_BUDDY_ID || buddyId === 'cindy') {
    return '/buddies/cindy';
  }
  const parsed = parseThreadKey(buddyId);
  if (parsed) {
    return `/buddies/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}`;
  }
  return `/buddies/${encodeSeg(buddyId)}`;
}

/**
 * Parses a URL pathname (+ optional search string) into a typed `NaraRoute`.
 */
export function parseNaraUrl(pathname: string, search = ''): NaraRoute {
  const segments = pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(safeDecode);

  if (segments.length === 0) {
    return { kind: 'root' };
  }

  const head = segments[0]!.toLowerCase();

  if (head === 'buddies' || head === 'buddy') {
    const params = new URLSearchParams(search);
    const tabId = parseTabQuery(params);
    const line = parseFileLineQuery(params, tabId);
    const workerId = parseWorkerQuery(params);
    const deviceId = parseDeviceQuery(params);
    const rest = segments.slice(1);
    if (rest.length === 0) {
      return { kind: 'buddy', buddyId: BUILTIN_CINDY_BUDDY_ID, implicit: true };
    }
    if (rest[0] === 'cindy' || rest[0] === BUILTIN_CINDY_BUDDY_ID) {
      if (rest[1] === 'settings') {
        const rawSection = (rest[2] ?? '').toLowerCase();
        return {
          kind: 'buddy-settings',
          buddyId: BUILTIN_CINDY_BUDDY_ID,
          section: isBuddySettingsSection(rawSection) ? rawSection : 'profile',
          ...(deviceId ? { deviceId } : {}),
        };
      }
      if (rest[1] === 'threads' && rest[2] && rest[3]) {
        return {
          kind: 'buddy',
          buddyId: BUILTIN_CINDY_BUDDY_ID,
          threadId: makeThreadKey(rest[2], rest[3]),
          ...(tabId ? { tabId } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(workerId ? { workerId } : {}),
        };
      }
      return { kind: 'buddy', buddyId: BUILTIN_CINDY_BUDDY_ID };
    }
    if (rest[0] === 'groups' && rest[1]) {
      return {
        kind: 'bot-group',
        groupId: rest[1],
        ...(deviceId ? { deviceId } : {}),
      };
    }
    if (rest.length >= 2) {
      const buddyId = `${rest[0]}::${rest[1]}`;
      if (rest[2] === 'settings') {
        const rawSection = (rest[3] ?? '').toLowerCase();
        return {
          kind: 'buddy-settings',
          buddyId,
          section: isBuddySettingsSection(rawSection) ? rawSection : 'profile',
          ...(deviceId ? { deviceId } : {}),
        };
      }
      if (rest[2] === 'threads' && rest[3] && rest[4]) {
        return {
          kind: 'buddy',
          buddyId,
          threadId: makeThreadKey(rest[3], rest[4]),
          ...(tabId ? { tabId } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(workerId ? { workerId } : {}),
        };
      }
      return { kind: 'buddy', buddyId };
    }
    return { kind: 'buddy', buddyId: rest[0]! };
  }

  // /threads
  // /threads/archived
  // /threads/:executorId/:sessionId
  if (head === 'threads' || head === 'thread') {
    const params = new URLSearchParams(search);
    const archivedFromQuery = params.get('archived') === '1' || params.get('status') === 'archived';
    const tabId = parseTabQuery(params);
    const line = parseFileLineQuery(params, tabId);
    const workerId = parseWorkerQuery(params);
    const rest = segments.slice(1);
    if (rest.length === 0) {
      return { kind: 'threads', statusMode: archivedFromQuery ? 'archived' : 'active' };
    }
    if (rest.length === 1 && rest[0] === 'archived') {
      return { kind: 'threads', statusMode: 'archived' };
    }
    if (rest.length >= 2 && rest[0] && rest[1]) {
      return {
        kind: 'threads',
        statusMode: archivedFromQuery ? 'archived' : 'active',
        threadId: makeThreadKey(rest[0], rest[1]),
        ...(tabId ? { tabId } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(workerId ? { workerId } : {}),
      };
    }
    return { kind: 'threads', statusMode: archivedFromQuery ? 'archived' : 'active' };
  }

  if (head === 'automations' || head === 'automation') {
    const rest = segments.slice(1);
    if (rest.length === 1 && rest[0] === 'new') {
      const params = new URLSearchParams(search);
      const templateId = params.get('template')?.trim();
      const deviceId = params.get('device')?.trim();
      const copyId = params.get('copy')?.trim();
      const threadId = params.get('thread')?.trim();
      return {
        kind: 'automations',
        view: 'new',
        ...(templateId ? { templateId, ...(deviceId ? { deviceId } : {}) } : {}),
        ...(copyId && parseThreadKey(copyId) ? { copyId } : {}),
        ...(threadId && parseThreadKey(threadId) ? { threadId } : {}),
      };
    }
    if (rest.length >= 2 && rest[0] && rest[1]) {
      return {
        kind: 'automations',
        scheduleId: makeThreadKey(rest[0], rest[1]),
        ...(rest[2] === 'edit' ? { view: 'edit' as const } : {}),
      };
    }
    return { kind: 'automations' };
  }

  // /projects | /projects/:executorId/:projectSlug
  if (head === 'projects' || head === 'project') {
    const rest = segments.slice(1);
    if (rest.length >= 2 && rest[0] && rest[1]) {
      return { kind: 'projects', projectId: makeThreadKey(rest[0], rest[1]) };
    }
    return { kind: 'projects' };
  }

  // /status | /status/:tab
  if (head === 'status') {
    const rawTab = (segments[1] ?? '').toLowerCase();
    return {
      kind: 'status',
      tab: isStatusTab(rawTab) ? rawTab : 'devices',
    };
  }

  // /usage (and the former /settings/usage)
  if (head === 'usage' || isLegacyUsagePath(segments)) {
    return { kind: 'usage' };
  }

  if (head === 'plugins' || head === 'plugin') {
    if (segments.length >= 4 && segments[1] && segments[2] && segments[3]) {
      const surface = parsePluginPageSurface(segments[3]!);
      if (surface) {
        return {
          kind: 'plugin-page',
          runnerId: segments[1]!,
          pluginId: segments[2]!,
          surface,
        };
      }
    }
    return { kind: 'settings', section: 'plugins' };
  }

  if (head === 'settings') {
    const rawSection = (segments[1] ?? '').toLowerCase();
    if (rawSection === 'plugins' && segments.length >= 4 && segments[2] && segments[3]) {
      return {
        kind: 'settings',
        section: 'plugins',
        runnerId: segments[2]!,
        pluginId: segments[3]!,
      };
    }
    return {
      kind: 'settings',
      section: isSettingsSection(rawSection) ? rawSection : 'general',
    };
  }

  return { kind: 'root' };
}

/**
 * Formats a `NaraRoute` back into its canonical pathname (+ preserved dev `?demo=` query).
 */
export function formatNaraUrl(route: NaraRoute, currentSearch = ''): string {
  let pathname = '/';
  const outParams = new URLSearchParams();

  // Preserve dev demo query parameter across route navigations
  if (currentSearch) {
    const existing = new URLSearchParams(currentSearch);
    const demo = existing.get('demo');
    if (demo) outParams.set('demo', demo);
    const count = existing.get('buddies');
    if (demo && count && ['1','3','10'].includes(count)) outParams.set('buddies', count);
  }

  switch (route.kind) {
    case 'root':
      pathname = '/';
      break;
    case 'buddy': {
      const base = formatBuddyBasePath(route.buddyId);
      if (route.threadId) {
        const parsedThread = parseThreadKey(route.threadId);
        if (parsedThread) {
          pathname = `${base}/threads/${encodeSeg(parsedThread.executorId)}/${encodeSeg(parsedThread.sessionId)}`;
          const normalizedTab = route.tabId?.trim();
          if (normalizedTab && normalizedTab !== THREAD_CHAT_TAB_ID) {
            outParams.set('tab', normalizedTab);
            if (route.line !== undefined && normalizedTab.startsWith('file:')) {
              outParams.set('line', String(route.line));
            }
          }
          const normalizedWorker = route.workerId?.trim();
          if (normalizedWorker) {
            outParams.set('worker', normalizedWorker);
          }
        } else {
          pathname = base;
        }
      } else {
        pathname = base;
      }
      break;
    }
    case 'buddy-settings': {
      pathname = `${formatBuddyBasePath(route.buddyId)}/settings/${route.section}`;
      const normalizedDevice = route.deviceId?.trim();
      if (normalizedDevice) {
        outParams.set('device', normalizedDevice);
      }
      break;
    }
    case 'bot-group': {
      pathname = `/buddies/groups/${encodeSeg(route.groupId)}`;
      break;
    }
    case 'threads': {
      if (route.threadId) {
        const parsed = parseThreadKey(route.threadId);
        if (parsed) {
          pathname = `/threads/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}`;
          if (route.statusMode === 'archived') outParams.set('archived', '1');
          const normalizedTab = route.tabId?.trim();
          if (normalizedTab && normalizedTab !== THREAD_CHAT_TAB_ID) {
            outParams.set('tab', normalizedTab);
            if (route.line !== undefined && normalizedTab.startsWith('file:')) {
              outParams.set('line', String(route.line));
            }
          }
          const normalizedWorker = route.workerId?.trim();
          if (normalizedWorker) {
            outParams.set('worker', normalizedWorker);
          }
        } else {
          pathname = route.statusMode === 'archived' ? '/threads/archived' : '/threads';
        }
      } else {
        pathname = route.statusMode === 'archived' ? '/threads/archived' : '/threads';
      }
      break;
    }
    case 'automations': {
      if (route.view === 'new') {
        pathname = '/automations/new';
        if (route.templateId) outParams.set('template', route.templateId);
        if (route.templateId && route.deviceId) outParams.set('device', route.deviceId);
        if (route.copyId) outParams.set('copy', route.copyId);
        if (route.threadId) outParams.set('thread', route.threadId);
      } else if (route.scheduleId) {
        const parsed = parseThreadKey(route.scheduleId);
        if (parsed) {
          pathname = `/automations/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}${
            route.view === 'edit' ? '/edit' : ''
          }`;
        } else {
          pathname = '/automations';
        }
      } else {
        pathname = '/automations';
      }
      break;
    }
    case 'projects': {
      const parsed = route.projectId ? parseThreadKey(route.projectId) : null;
      if (parsed) {
        pathname = `/projects/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}`;
      } else {
        pathname = '/projects';
      }
      break;
    }
    case 'plugin-page':
      pathname = `/plugins/${encodeSeg(route.runnerId)}/${encodeSeg(route.pluginId)}/${encodeSeg(route.surface)}`;
      break;
    case 'status':
      pathname = `/status/${route.tab}`;
      break;
    case 'settings':
      pathname =
        route.section === 'plugins' && route.runnerId && route.pluginId
          ? `/settings/plugins/${encodeSeg(route.runnerId)}/${encodeSeg(route.pluginId)}`
          : `/settings/${route.section}`;
      break;
    case 'usage':
      pathname = '/usage';
      break;
  }

  const qs = outParams.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

export function routesEqual(a: NaraRoute, b: NaraRoute): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'root':
      return true;
    case 'buddy':
      return (
        b.kind === 'buddy' &&
        a.buddyId === b.buddyId &&
        (a.threadId ?? null) === (b.threadId ?? null) &&
        (a.tabId ?? null) === (b.tabId ?? null) &&
        (a.line ?? null) === (b.line ?? null) &&
        (a.workerId ?? null) === (b.workerId ?? null)
      );
    case 'buddy-settings':
      return (
        b.kind === 'buddy-settings' &&
        a.buddyId === b.buddyId &&
        a.section === b.section &&
        (a.deviceId ?? null) === (b.deviceId ?? null)
      );
    case 'bot-group':
      return (
        b.kind === 'bot-group' &&
        a.groupId === b.groupId &&
        (a.deviceId ?? null) === (b.deviceId ?? null)
      );
    case 'threads':
      return (
        b.kind === 'threads' &&
        a.statusMode === b.statusMode &&
        (a.threadId ?? null) === (b.threadId ?? null) &&
        (a.tabId ?? null) === (b.tabId ?? null) &&
        (a.line ?? null) === (b.line ?? null) &&
        (a.workerId ?? null) === (b.workerId ?? null)
      );
    case 'automations':
      return (
        b.kind === 'automations' &&
        (a.scheduleId ?? null) === (b.scheduleId ?? null) &&
        (a.view ?? null) === (b.view ?? null) &&
        (a.templateId ?? null) === (b.templateId ?? null) &&
        (a.deviceId ?? null) === (b.deviceId ?? null) &&
        (a.copyId ?? null) === (b.copyId ?? null) &&
        (a.threadId ?? null) === (b.threadId ?? null)
      );
    case 'projects':
      return b.kind === 'projects' && (a.projectId ?? null) === (b.projectId ?? null);
    case 'plugin-page':
      return (
        b.kind === 'plugin-page' &&
        a.runnerId === b.runnerId &&
        a.pluginId === b.pluginId &&
        a.surface === b.surface
      );
    case 'status':
      return b.kind === 'status' && a.tab === b.tab;
    case 'settings':
      return (
        b.kind === 'settings' &&
        a.section === b.section &&
        (a.runnerId ?? null) === (b.runnerId ?? null) &&
        (a.pluginId ?? null) === (b.pluginId ?? null)
      );
    case 'usage':
      return true;
  }
}

export interface NaraOverlayHistoryMeta {
  openedInApp: boolean;
  backgroundUrl: string;
}

export interface NaraHistoryState {
  naraOverlay?: NaraOverlayHistoryMeta;
}

export function readOverlayHistoryMeta(state: unknown): NaraOverlayHistoryMeta | null {
  if (!state || typeof state !== 'object') return null;
  const raw = (state as { naraOverlay?: unknown }).naraOverlay;
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { openedInApp?: unknown; backgroundUrl?: unknown };
  if (typeof obj.openedInApp !== 'boolean' || typeof obj.backgroundUrl !== 'string') {
    return null;
  }
  return {
    openedInApp: obj.openedInApp,
    backgroundUrl: obj.backgroundUrl,
  };
}

export function parseBackgroundWorkspaceUrl(url: string): WorkspaceRoute | null {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url, 'https://runcindy.local');
    const route = parseNaraUrl(parsed.pathname, parsed.search);
    return isWorkspaceRoute(route) ? route : null;
  } catch {
    return null;
  }
}

export function readCurrentRoute(): NaraRoute {
  if (typeof window === 'undefined') return { kind: 'root' };
  return parseNaraUrl(window.location.pathname, window.location.search);
}

export function writeRouteToHistory(
  route: NaraRoute,
  replace = false,
  state?: NaraHistoryState | null,
  opts?: { preserveHash?: boolean; hash?: string },
): void {
  if (typeof window === 'undefined') return;
  const layers = backLayers();
  if (
    layers.defer(replace ? 'replace' : 'push', () =>
      writeRouteToHistory(route, replace, state, opts),
    )
  ) {
    return;
  }
  const baseTarget = formatNaraUrl(route, window.location.search);
  const prevHash = window.location.hash;
  const hasExplicitHash = opts?.hash !== undefined;
  const normalizedExplicitHash =
    opts?.hash && !opts.hash.startsWith('#') ? `#${opts.hash}` : (opts?.hash ?? '');
  const hash = hasExplicitHash
    ? normalizedExplicitHash
    : opts?.preserveHash
      ? prevHash
      : '';
  const target = hash ? `${baseTarget}${hash}` : baseTarget;
  const current = `${window.location.pathname}${window.location.search}${hasExplicitHash || opts?.preserveHash ? prevHash : ''}`;
  const nextState = state ?? null;
  if (target === current) {
    if (state !== undefined) {
      layers.write('replace', nextState, target);
    }
    if (hasExplicitHash && hash !== '') {
      window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
    }
    return;
  }
  layers.write(replace ? 'replace' : 'push', nextState, target);
  if (hasExplicitHash) {
    if (prevHash !== hash) {
      window.dispatchEvent(new Event('hashchange'));
    } else if (hash !== '') {
      window.dispatchEvent(new Event(NARA_HASH_ANCHOR_JUMP_EVENT));
    }
  }
}

export function resolveBuddyFromRoute(
  buddyId: string,
  buddies: readonly BuddyProfile[],
): BuddyProfile | null {
  if (buddies.length === 0) return null;
  if (buddyId === 'cindy' || buddyId === BUILTIN_CINDY_BUDDY_ID) {
    const mergedCindy = buddies.find((b) => b.id === BUILTIN_CINDY_BUDDY_ID);
    if (mergedCindy) return mergedCindy;
    const builtins = buddies.filter((b) => isBuiltinCindyBot(b));
    return builtins.length > 0 ? [...builtins].sort(comparePreferredBuddy)[0]! : null;
  }
  const exact = buddies.find((b) => b.id === buddyId);
  if (exact) {
    if (!exact.executorOnline && !isBuiltinCindyBot(exact)) {
      const onlineSiblings = buddies.filter(
        (b) =>
          !isBuiltinCindyBot(b) &&
          b.botId === exact.botId &&
          b.executorId !== exact.executorId &&
          b.executorOnline,
      );
      if (onlineSiblings.length > 0) {
        return [...onlineSiblings].sort(comparePreferredBuddy)[0]!;
      }
    }
    return exact;
  }
  const byMember = buddies.filter((b) =>
    b.memberKeys?.some((m) => makeBuddyKey(m.executorId, m.botId) === buddyId),
  );
  if (byMember.length > 0) {
    return [...byMember].sort(comparePreferredBuddy)[0]!;
  }
  const byMigrated = buddies.filter((b) =>
    b.migratedMemberKeys?.some((m) => makeBuddyKey(m.executorId, m.botId) === buddyId),
  );
  if (byMigrated.length > 0) {
    return [...byMigrated].sort(comparePreferredBuddy)[0]!;
  }
  const parsedRouteBuddy = parseThreadKey(buddyId);
  if (parsedRouteBuddy) {
    const byCustomBotId = buddies.filter(
      (b) => !isBuiltinCindyBot(b) && b.botId === parsedRouteBuddy.sessionId,
    );
    if (byCustomBotId.length > 0) {
      return [...byCustomBotId].sort(comparePreferredBuddy)[0]!;
    }
  }
  return null;
}

export function resolveBuddyRouteThreadId(
  routeBuddyId: string,
  routeThreadId: string,
  resolvedBuddy: Pick<
    BuddyProfile,
    | 'id'
    | 'botId'
    | 'templateId'
    | 'executorId'
    | 'canonicalSessionId'
    | 'canonicalThreadId'
    | 'memberKeys'
    | 'migratedMemberKeys'
    | 'migratedCanonicalThreadIds'
  >,
): string {
  if (isBuiltinCindyBot(resolvedBuddy) || resolvedBuddy.id === BUILTIN_CINDY_BUDDY_ID) {
    return routeThreadId;
  }
  if (!resolvedBuddy.canonicalSessionId || !resolvedBuddy.canonicalThreadId) return routeThreadId;
  const parsedThread = parseThreadKey(routeThreadId);
  if (!parsedThread) return routeThreadId;
  const matchesSameCanonicalSession = parsedThread.sessionId === resolvedBuddy.canonicalSessionId;
  const matchesMigratedCanonicalThread =
    resolvedBuddy.migratedCanonicalThreadIds?.includes(routeThreadId) ?? false;
  if (!matchesSameCanonicalSession && !matchesMigratedCanonicalThread) return routeThreadId;
  if (matchesMigratedCanonicalThread) return resolvedBuddy.canonicalThreadId;
  if (parsedThread.executorId === resolvedBuddy.executorId) return routeThreadId;
  if (
    resolvedBuddy.memberKeys?.some(
      (m) => m.executorId === parsedThread.executorId && m.botId === resolvedBuddy.botId,
    )
  ) {
    return routeThreadId;
  }
  const parsedRouteBuddy = parseThreadKey(routeBuddyId);
  const matchesRemappedBuddyHost =
    routeBuddyId !== resolvedBuddy.id &&
    parsedRouteBuddy?.executorId === parsedThread.executorId &&
    parsedRouteBuddy.sessionId === resolvedBuddy.botId;
  const matchesMigratedMember =
    resolvedBuddy.migratedMemberKeys?.some(
      (m) => m.executorId === parsedThread.executorId && m.botId === resolvedBuddy.botId,
    ) ?? false;
  return matchesMigratedCanonicalThread || matchesRemappedBuddyHost || matchesMigratedMember
    ? resolvedBuddy.canonicalThreadId
    : routeThreadId;
}
