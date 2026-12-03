/**
 * Canonical URL router for RunCindy (Nara).
 *
 * Every top-level view, Buddy, thread/session, Status tab, and Settings section maps
 * to a clean, shareable pathname so browser reload, Back/Forward, and pasted links
 * all land on the exact screen and conversation.
 */
import { makeThreadKey, parseThreadKey } from './net/threads';
import { BUILTIN_CINDY_BUDDY_ID } from './net/buddies';
import { THREAD_CHAT_TAB_ID } from './threadTabs';
import type { BuddyProfile } from './types';

export type StatusTab = 'devices' | 'sync' | 'push' | 'logs';
export type SettingsSection = 'general' | 'appearance' | 'shortcuts' | 'usage';

export const STATUS_TABS: readonly StatusTab[] = ['devices', 'sync', 'push', 'logs'];
export const SETTINGS_SECTIONS: readonly SettingsSection[] = ['general', 'appearance', 'shortcuts', 'usage'];

export type NaraRoute =
  | { kind: 'root' }
  | { kind: 'buddy'; buddyId: string; threadId?: string; tabId?: string; workerId?: string }
  | { kind: 'threads'; statusMode: 'active' | 'archived'; threadId?: string; tabId?: string; workerId?: string }
  | { kind: 'automations'; scheduleId?: string }
  | { kind: 'status'; tab: StatusTab }
  | { kind: 'settings'; section: SettingsSection };

export type WorkspaceRoute = Extract<NaraRoute, { kind: 'buddy' | 'threads' | 'automations' }>;
export type OverlayRoute = Extract<NaraRoute, { kind: 'status' | 'settings' }>;

export function isOverlayRoute(route: NaraRoute): route is OverlayRoute {
  return route.kind === 'status' || route.kind === 'settings';
}

export function isWorkspaceRoute(route: NaraRoute): route is WorkspaceRoute {
  return route.kind === 'buddy' || route.kind === 'threads' || route.kind === 'automations';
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
  return lastWorkspace ?? resolveDefaultHomeRoute(statusMode);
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

function isSettingsSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(value);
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

  // /buddies/cindy
  // /buddies/cindy/threads/:executorId/:sessionId
  // /buddies/:buddyExecutorId/:botId
  // /buddies/:buddyExecutorId/:botId/threads/:executorId/:sessionId
  if (head === 'buddies' || head === 'buddy') {
    const params = new URLSearchParams(search);
    const tabId = parseTabQuery(params);
    const workerId = parseWorkerQuery(params);
    const rest = segments.slice(1);
    if (rest.length === 0) {
      return { kind: 'buddy', buddyId: BUILTIN_CINDY_BUDDY_ID };
    }
    if (rest[0] === 'cindy') {
      if (rest[1] === 'threads' && rest[2] && rest[3]) {
        return {
          kind: 'buddy',
          buddyId: BUILTIN_CINDY_BUDDY_ID,
          threadId: makeThreadKey(rest[2], rest[3]),
          ...(tabId ? { tabId } : {}),
          ...(workerId ? { workerId } : {}),
        };
      }
      return { kind: 'buddy', buddyId: BUILTIN_CINDY_BUDDY_ID };
    }
    if (rest.length >= 2) {
      const buddyId = `${rest[0]}::${rest[1]}`;
      if (rest[2] === 'threads' && rest[3] && rest[4]) {
        return {
          kind: 'buddy',
          buddyId,
          threadId: makeThreadKey(rest[3], rest[4]),
          ...(tabId ? { tabId } : {}),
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
        ...(workerId ? { workerId } : {}),
      };
    }
    return { kind: 'threads', statusMode: archivedFromQuery ? 'archived' : 'active' };
  }

  // /automations | /automations/:executorId/:scheduleId
  if (head === 'automations' || head === 'automation') {
    const rest = segments.slice(1);
    if (rest.length >= 2 && rest[0] && rest[1]) {
      return {
        kind: 'automations',
        scheduleId: makeThreadKey(rest[0], rest[1]),
      };
    }
    return { kind: 'automations' };
  }

  // /status | /status/:tab
  if (head === 'status') {
    const rawTab = (segments[1] ?? '').toLowerCase();
    return {
      kind: 'status',
      tab: isStatusTab(rawTab) ? rawTab : 'devices',
    };
  }

  // /settings | /settings/:section
  if (head === 'settings') {
    const rawSection = (segments[1] ?? '').toLowerCase();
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
  }

  switch (route.kind) {
    case 'root':
      pathname = '/';
      break;
    case 'buddy': {
      let base = '/buddies/cindy';
      if (route.buddyId !== BUILTIN_CINDY_BUDDY_ID && route.buddyId !== 'cindy') {
        const parsed = parseThreadKey(route.buddyId);
        if (parsed) {
          base = `/buddies/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}`;
        } else {
          base = `/buddies/${encodeSeg(route.buddyId)}`;
        }
      }
      if (route.threadId) {
        const parsedThread = parseThreadKey(route.threadId);
        if (parsedThread) {
          pathname = `${base}/threads/${encodeSeg(parsedThread.executorId)}/${encodeSeg(parsedThread.sessionId)}`;
          const normalizedTab = route.tabId?.trim();
          if (normalizedTab && normalizedTab !== THREAD_CHAT_TAB_ID) {
            outParams.set('tab', normalizedTab);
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
    case 'threads': {
      if (route.threadId) {
        const parsed = parseThreadKey(route.threadId);
        if (parsed) {
          pathname = `/threads/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}`;
          if (route.statusMode === 'archived') outParams.set('archived', '1');
          const normalizedTab = route.tabId?.trim();
          if (normalizedTab && normalizedTab !== THREAD_CHAT_TAB_ID) {
            outParams.set('tab', normalizedTab);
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
      if (route.scheduleId) {
        const parsed = parseThreadKey(route.scheduleId);
        if (parsed) {
          pathname = `/automations/${encodeSeg(parsed.executorId)}/${encodeSeg(parsed.sessionId)}`;
        } else {
          pathname = '/automations';
        }
      } else {
        pathname = '/automations';
      }
      break;
    }
    case 'status':
      pathname = `/status/${route.tab}`;
      break;
    case 'settings':
      pathname = `/settings/${route.section}`;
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
        (a.workerId ?? null) === (b.workerId ?? null)
      );
    case 'threads':
      return (
        b.kind === 'threads' &&
        a.statusMode === b.statusMode &&
        (a.threadId ?? null) === (b.threadId ?? null) &&
        (a.tabId ?? null) === (b.tabId ?? null) &&
        (a.workerId ?? null) === (b.workerId ?? null)
      );
    case 'automations':
      return b.kind === 'automations' && (a.scheduleId ?? null) === (b.scheduleId ?? null);
    case 'status':
      return b.kind === 'status' && a.tab === b.tab;
    case 'settings':
      return b.kind === 'settings' && a.section === b.section;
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
  opts?: { preserveHash?: boolean },
): void {
  if (typeof window === 'undefined') return;
  const baseTarget = formatNaraUrl(route, window.location.search);
  const hash = opts?.preserveHash ? window.location.hash : '';
  const target = hash ? `${baseTarget}${hash}` : baseTarget;
  const current = `${window.location.pathname}${window.location.search}${opts?.preserveHash ? window.location.hash : ''}`;
  const nextState = state ?? null;
  if (target === current) {
    if (state !== undefined) {
      window.history.replaceState(nextState, '', target);
    }
    return;
  }
  if (replace) {
    window.history.replaceState(nextState, '', target);
  } else {
    window.history.pushState(nextState, '', target);
  }
}

export function resolveBuddyFromRoute(
  buddyId: string,
  buddies: readonly BuddyProfile[],
): BuddyProfile | null {
  if (buddies.length === 0) return null;
  const exact = buddies.find((b) => b.id === buddyId);
  if (exact) return exact;
  if (buddyId === 'cindy' || buddyId === BUILTIN_CINDY_BUDDY_ID) {
    return (
      buddies.find((b) => b.id === BUILTIN_CINDY_BUDDY_ID || b.templateId === 'cindy') ?? null
    );
  }
  return (
    buddies.find((b) =>
      b.memberKeys?.some((m) => `${m.executorId}::${m.botId}` === buddyId),
    ) ?? null
  );
}
