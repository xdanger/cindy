/**
 * Per-thread top tab bar state & persistence for Nara.
 *
 * The top tab bar belongs exclusively to the active thread: its pinned primary
 * tab (`chat`) is always shown first, followed by feature tabs tied to that
 * thread (portal, terminal, files, remote desktop, artifacts, ...). Switching
 * threads swaps the tab bar to the target thread's own tabs while remembering
 * each thread's opened feature tabs and active tab across switches and reloads.
 *
 * Each thread with open feature tabs is stored under its own `localStorage` key
 * (`nara_thread_tabs_v2:<encodedScope>:<encodedThreadId>`) so concurrent browser
 * tabs modifying different threads never overwrite each other.
 */

import {
  createScopedStore,
  extractCacheScope,
  getDefaultLocalStorage,
  listStorageKeys,
  matchesEncodedScopeKey,
} from './scopedStorage';

export const THREAD_CHAT_TAB_ID = 'chat' as const;

export const THREAD_FEATURE_TAB_KINDS = [
  'portal',
  'terminal',
  'files',
  'changes',
  'remote-desktop',
  'artifacts',
  'subagent',
  'file',
] as const;

export type ThreadFeatureTabKind = (typeof THREAD_FEATURE_TAB_KINDS)[number];
export type ThreadTabKind = 'chat' | ThreadFeatureTabKind;

export interface ThreadFeatureTab {
  /**
   * Stable per-thread unique tab ID (e.g. 'terminal', 'terminal:2', 'files', 'portal:3000').
   * A `file` tab is `file:<hash>`; where its file is on the device is kept in `params`, out of the URL.
   */
  id: string;
  kind: ThreadFeatureTabKind;
  /** Optional custom label; falls back to the localized label for `kind`. */
  title?: string;
  /** Optional serializable kind-specific metadata (e.g. path, port, artifactId). */
  params?: Record<string, string>;
}

export interface ThreadTabsState {
  tabs: readonly ThreadFeatureTab[];
  activeTabId: string;
  updatedAt: number;
}

export type ThreadTabsMap = Readonly<Record<string, ThreadTabsState>>;

export const EMPTY_THREAD_TABS_STATE: ThreadTabsState = Object.freeze({
  tabs: Object.freeze([]),
  activeTabId: THREAD_CHAT_TAB_ID,
  updatedAt: 0,
});

const STORAGE_PREFIX = 'nara_thread_tabs_v2:';
const MAX_PERSISTED_THREADS = 200;
const REMOTE_DESKTOP_HANDOFF_TAB_PREFIX = 'remote-desktop:handoff:';
const HANDOFF_REQUEST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function parseRemoteDesktopHandoffTabId(tabId: string): string | null {
  if (!tabId.startsWith(REMOTE_DESKTOP_HANDOFF_TAB_PREFIX)) return null;
  const handoff = tabId.slice(REMOTE_DESKTOP_HANDOFF_TAB_PREFIX.length);
  return HANDOFF_REQUEST_ID_RE.test(handoff) ? handoff : null;
}

export function createRemoteDesktopHandoffTab(
  requestId: string,
  title?: string,
): ThreadFeatureTab | null {
  if (!HANDOFF_REQUEST_ID_RE.test(requestId)) return null;
  const cleanTitle = title?.trim();
  return {
    id: `${REMOTE_DESKTOP_HANDOFF_TAB_PREFIX}${requestId}`,
    kind: 'remote-desktop',
    ...(cleanTitle ? { title: cleanTitle } : {}),
    params: { handoff: requestId },
  };
}

export function resolveRemoteDesktopHandoffScope(
  tab: ThreadFeatureTab,
): { scoped: boolean; handoff?: string; valid: boolean } {
  if (tab.kind !== 'remote-desktop') return { scoped: false, valid: true };
  if (tab.id === 'remote-desktop') {
    const paramHandoff = tab.params?.handoff;
    if (paramHandoff === undefined) return { scoped: false, valid: true };
    return HANDOFF_REQUEST_ID_RE.test(paramHandoff)
      ? { scoped: true, handoff: paramHandoff, valid: true }
      : { scoped: true, valid: false };
  }
  const fromId = parseRemoteDesktopHandoffTabId(tab.id);
  if (!fromId) return { scoped: true, valid: false };
  const fromParam = tab.params?.handoff;
  if (fromParam !== undefined && fromParam !== fromId) {
    return { scoped: true, valid: false };
  }
  return { scoped: true, handoff: fromId, valid: true };
}

export function isThreadFeatureTabKind(value: unknown): value is ThreadFeatureTabKind {
  return (
    typeof value === 'string' &&
    (THREAD_FEATURE_TAB_KINDS as readonly string[]).includes(value)
  );
}

/**
 * Parses a URL/route `tabId` into a `ThreadFeatureTab` descriptor when it matches a
 * supported feature tab kind (`<kind>` or `<kind>:<instance>`), so shareable feature-tab
 * URLs (e.g. `?tab=files`, `?tab=terminal:2`) work in a fresh browser with no localStorage.
 */
export function parseFeatureTabFromId(rawTabId: string): ThreadFeatureTab | null {
  const id = rawTabId.trim();
  if (!id || id === THREAD_CHAT_TAB_ID) return null;
  if (isThreadFeatureTabKind(id)) {
    return id === 'file' || id === 'subagent' ? null : { id, kind: id };
  }
  const sep = id.indexOf(':');
  if (sep > 0 && sep < id.length - 1) {
    const kind = id.slice(0, sep);
    const suffix = id.slice(sep + 1).trim();
    // A file tab's id does not say where its file is (see `fileTabForTarget`), so it cannot be
    // opened from the id alone: only a browser that already has the tab can show it.
    if (suffix && isThreadFeatureTabKind(kind) && kind !== 'file') {
      if (kind === 'remote-desktop') {
        const handoff = parseRemoteDesktopHandoffTabId(id);
        return handoff ? { id, kind, params: { handoff } } : null;
      }
      return { id, kind };
    }
  }
  return null;
}

export function threadTabsAccountPrefix(accountScope: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(accountScope)}:`;
}

export function threadTabsStorageKey(accountScope: string, threadId: string): string {
  return `${threadTabsAccountPrefix(accountScope)}${encodeURIComponent(threadId)}`;
}

export function parseThreadIdFromStorageKey(accountScope: string, key: string): string | null {
  if (!accountScope) return null;
  const prefix = threadTabsAccountPrefix(accountScope);
  if (!key.startsWith(prefix)) return null;
  const encoded = key.slice(prefix.length);
  if (!encoded) return null;
  try {
    const decoded = decodeURIComponent(encoded);
    return decoded.trim() ? decoded : null;
  } catch {
    return null;
  }
}

function sanitizeParams(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && typeof v === 'string') {
      out[k] = v;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function normalizeFeatureTab(raw: unknown): ThreadFeatureTab | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  if (!id || id === THREAD_CHAT_TAB_ID) return null;
  if (!isThreadFeatureTabKind(candidate.kind)) return null;

  const title =
    typeof candidate.title === 'string' && candidate.title.trim()
      ? candidate.title.trim()
      : undefined;
  let params = sanitizeParams(candidate.params);

  if (candidate.kind === 'remote-desktop' && id !== 'remote-desktop') {
    const handoff = parseRemoteDesktopHandoffTabId(id);
    if (!handoff) return null;
    if (params?.handoff !== undefined && params.handoff !== handoff) return null;
    params = { ...(params ?? {}), handoff };
  }

  const tab: ThreadFeatureTab = { id, kind: candidate.kind };
  if (title !== undefined) tab.title = title;
  if (params !== undefined) tab.params = params;
  return tab;
}

function normalizeThreadTabsState(raw: unknown): ThreadTabsState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (!Array.isArray(candidate.tabs)) return null;

  const seenIds = new Set<string>();
  const tabs: ThreadFeatureTab[] = [];
  for (const item of candidate.tabs) {
    const normalized = normalizeFeatureTab(item);
    if (!normalized || seenIds.has(normalized.id)) continue;
    seenIds.add(normalized.id);
    tabs.push(normalized);
  }
  if (tabs.length === 0) return null;

  const rawActive =
    typeof candidate.activeTabId === 'string' ? candidate.activeTabId.trim() : '';
  const activeTabId =
    rawActive && (rawActive === THREAD_CHAT_TAB_ID || seenIds.has(rawActive))
      ? rawActive
      : THREAD_CHAT_TAB_ID;
  const updatedAt =
    typeof candidate.updatedAt === 'number' &&
    Number.isFinite(candidate.updatedAt) &&
    candidate.updatedAt > 0
      ? candidate.updatedAt
      : 0;

  return { tabs, activeTabId, updatedAt };
}

export function getThreadTabsState(map: ThreadTabsMap, threadId: string): ThreadTabsState {
  return map[threadId] ?? EMPTY_THREAD_TABS_STATE;
}

/**
 * Resolves the effective active tab ID for a thread.
 * - When `requestedTabId` is omitted (`undefined`), returns the thread's remembered `activeTabId`
 *   (falling back to `chat` if that tab is no longer open).
 * - When `requestedTabId` is explicitly specified (e.g. from URL), returns it if it is `chat` or
 *   matches an open feature tab in `state.tabs`; otherwise falls back to `chat`.
 */
export function resolveActiveThreadTabId(
  state: ThreadTabsState,
  requestedTabId?: string | null,
): string {
  if (requestedTabId !== undefined && requestedTabId !== null) {
    const trimmed = requestedTabId.trim();
    if (!trimmed || trimmed === THREAD_CHAT_TAB_ID) return THREAD_CHAT_TAB_ID;
    return state.tabs.some((t) => t.id === trimmed) ? trimmed : THREAD_CHAT_TAB_ID;
  }
  if (
    state.activeTabId !== THREAD_CHAT_TAB_ID &&
    state.tabs.some((t) => t.id === state.activeTabId)
  ) {
    return state.activeTabId;
  }
  return THREAD_CHAT_TAB_ID;
}

/**
 * Opens (or focuses & updates) a feature tab scoped to `threadId`.
 * Other threads' remembered tabs remain completely isolated and untouched.
 */
export function openThreadFeatureTab(
  map: ThreadTabsMap,
  threadId: string,
  rawTab: ThreadFeatureTab,
  now = Date.now(),
): ThreadTabsMap {
  if (!threadId) return map;
  const tab = normalizeFeatureTab(rawTab);
  if (!tab) return map;

  const current = map[threadId];
  const existingIndex = current ? current.tabs.findIndex((t) => t.id === tab.id) : -1;
  let nextTabs: ThreadFeatureTab[];
  if (existingIndex >= 0 && current) {
    nextTabs = current.tabs.map((existing, idx) =>
      idx === existingIndex
        ? {
            id: existing.id,
            kind: tab.kind,
            ...(tab.title !== undefined
              ? { title: tab.title }
              : existing.title !== undefined
                ? { title: existing.title }
                : {}),
            ...(tab.params !== undefined
              ? { params: tab.params }
              : existing.params !== undefined
                ? { params: existing.params }
                : {}),
          }
        : existing,
    );
  } else {
    nextTabs = [...(current?.tabs ?? []), tab];
  }

  return {
    ...map,
    [threadId]: {
      tabs: nextTabs,
      activeTabId: tab.id,
      updatedAt: now,
    },
  };
}

/**
 * Selects an open tab (`chat` or an existing feature tab) within `threadId`.
 */
export function selectThreadTab(
  map: ThreadTabsMap,
  threadId: string,
  tabId: string,
  now = Date.now(),
): ThreadTabsMap {
  if (!threadId) return map;
  const current = map[threadId];
  if (!current || current.tabs.length === 0) return map;

  const target = tabId.trim();
  if (target !== THREAD_CHAT_TAB_ID && !current.tabs.some((t) => t.id === target)) {
    return map;
  }
  if (current.activeTabId === target) return map;

  return {
    ...map,
    [threadId]: {
      tabs: current.tabs,
      activeTabId: target,
      updatedAt: now,
    },
  };
}

/**
 * Closes a feature tab within `threadId`. The primary `chat` tab is pinned and cannot be closed.
 * If the closed tab was active (using `currentActiveTabId` when provided, e.g. from the URL),
 * falls back to its immediate left neighbor (`chat` when index 0).
 */
export function closeThreadFeatureTab(
  map: ThreadTabsMap,
  threadId: string,
  tabId: string,
  now = Date.now(),
  currentActiveTabId?: string,
): ThreadTabsMap {
  if (!threadId || tabId === THREAD_CHAT_TAB_ID) return map;
  const current = map[threadId];
  if (!current) return map;

  const closedIdx = current.tabs.findIndex((t) => t.id === tabId);
  if (closedIdx < 0) return map;

  const nextTabs = current.tabs.filter((t) => t.id !== tabId);
  if (nextTabs.length === 0) {
    const rest = { ...map };
    delete rest[threadId];
    return rest;
  }

  const effectiveActive = resolveActiveThreadTabId(current, currentActiveTabId);
  const nextActiveTabId =
    effectiveActive === tabId
      ? closedIdx > 0
        ? nextTabs[closedIdx - 1]!.id
        : THREAD_CHAT_TAB_ID
      : effectiveActive;

  return {
    ...map,
    [threadId]: {
      tabs: nextTabs,
      activeTabId: nextActiveTabId,
      updatedAt: now,
    },
  };
}

const threadTabsStore = createScopedStore<
  ThreadTabsState | null,
  { accountScope: string; threadId: string }
>({
  key: ({ accountScope, threadId }) =>
    accountScope && threadId ? threadTabsStorageKey(accountScope, threadId) : null,
  prefix: STORAGE_PREFIX,
  scopeOf: ({ accountScope }) => extractCacheScope(accountScope),
  keyMatchesScope: (storageKey, scope) => matchesEncodedScopeKey(STORAGE_PREFIX, storageKey, scope, true),
  accountScoped: true,
  defaultValue: null,
  decode: (raw) => normalizeThreadTabsState(JSON.parse(raw)),
  encode: (value) => (value && value.tabs.length > 0 ? JSON.stringify(value) : null),
});

function listAccountStorageKeys(accountScope: string, storage: Storage | null): string[] {
  if (!accountScope) return [];
  const prefix = threadTabsAccountPrefix(accountScope);
  return listStorageKeys(storage, (key) => key.startsWith(prefix));
}

export function loadThreadTabsEntry(
  accountScope: string,
  threadId: string,
): ThreadTabsState | null {
  return threadTabsStore.get({ accountScope, threadId });
}

export function loadThreadTabsMap(accountScope: string): ThreadTabsMap {
  const storage = getDefaultLocalStorage();
  if (!accountScope || !storage) return {};
  const out: Record<string, ThreadTabsState> = {};
  for (const key of listAccountStorageKeys(accountScope, storage)) {
    const threadId = parseThreadIdFromStorageKey(accountScope, key);
    if (!threadId) continue;
    const normalized = threadTabsStore.get({ accountScope, threadId }, { storage });
    if (normalized) out[threadId] = normalized;
  }
  return out;
}

function pruneAccountStorage(accountScope: string, protectedKey: string, storage: Storage): void {
  const keys = listAccountStorageKeys(accountScope, storage);
  if (keys.length <= MAX_PERSISTED_THREADS) return;
  const ranked: Array<{ key: string; threadId: string; updatedAt: number }> = [];
  for (const key of keys) {
    if (key === protectedKey) continue;
    const threadId = parseThreadIdFromStorageKey(accountScope, key);
    if (!threadId) continue;
    const parsed = threadTabsStore.get({ accountScope, threadId }, { storage });
    ranked.push({ key, threadId, updatedAt: parsed?.updatedAt ?? 0 });
  }
  ranked.sort((a, b) => a.updatedAt - b.updatedAt);
  const excess = keys.length - MAX_PERSISTED_THREADS;
  for (let i = 0; i < excess && i < ranked.length; i += 1) {
    threadTabsStore.remove({ accountScope, threadId: ranked[i]!.threadId }, { storage });
  }
}

export function persistThreadTabsEntry(
  accountScope: string,
  threadId: string,
  nextState: ThreadTabsState | undefined,
): boolean {
  const storage = getDefaultLocalStorage();
  if (!accountScope || !threadId || !storage) return false;
  if (!nextState || nextState.tabs.length === 0) {
    try {
      storage.removeItem(threadTabsStorageKey(accountScope, threadId));
      threadTabsStore.remove({ accountScope, threadId }, { storage });
      return true;
    } catch {
      return false;
    }
  }
  const key = threadTabsStorageKey(accountScope, threadId);
  const current = threadTabsStore.get({ accountScope, threadId }, { storage });
  if (current && JSON.stringify(current) === JSON.stringify(nextState)) return true;
  if (!threadTabsStore.set({ accountScope, threadId }, nextState, { storage })) return false;
  pruneAccountStorage(accountScope, key, storage);
  return true;
}

export function saveThreadTabsMap(accountScope: string, map: ThreadTabsMap): boolean {
  const storage = getDefaultLocalStorage();
  if (!accountScope || !storage) return false;
  const entries = Object.entries(map)
    .filter(([, state]) => state.tabs.length > 0)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_PERSISTED_THREADS);
  const nextKeys = new Set<string>();
  for (const [threadId, state] of entries) {
    nextKeys.add(threadTabsStorageKey(accountScope, threadId));
    const current = threadTabsStore.get({ accountScope, threadId }, { storage });
    if (current && JSON.stringify(current) === JSON.stringify(state)) continue;
    if (!threadTabsStore.set({ accountScope, threadId }, state, { storage })) return false;
  }
  for (const existingKey of listAccountStorageKeys(accountScope, storage)) {
    if (!nextKeys.has(existingKey)) {
      const threadId = parseThreadIdFromStorageKey(accountScope, existingKey);
      if (threadId) threadTabsStore.remove({ accountScope, threadId }, { storage });
    }
  }
  return true;
}
