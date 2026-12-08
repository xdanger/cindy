import { foldProjectOrderKey, hostLocalProjectKeysOnly } from '@cindy/maker-shared/project-order-sync';
import { collapseWorktreeDir } from './net/projectNaming';
import type { NaraProjectOrderSnapshot, UnifiedThread } from './types';

export type SidebarStatusFilter = 'all' | 'needs_you' | 'running';
export type TimeRangeFilter = 'all' | '6h' | '12h' | '24h' | '72h';
export type WaitingOnFilter = 'all' | 'anything' | 'user' | 'schedule';

export const NO_PROJECT_KEY = '__no_project__';

export interface ThreadFiltersState {
  timeRange: TimeRangeFilter;
  /** 'all' | NO_PROJECT_KEY | projectName */
  project: string;
  waitingOn: WaitingOnFilter;
  groupByProject: boolean;
}

export const DEFAULT_THREAD_FILTERS: ThreadFiltersState = {
  timeRange: 'all',
  project: 'all',
  waitingOn: 'all',
  groupByProject: true,
};

export const TIME_RANGE_STORAGE_KEY = 'nara_thread_time_range';
export const WAITING_ON_STORAGE_KEY = 'nara_thread_waiting_on';
export const THREAD_PROJECT_FILTER_STORAGE_PREFIX = 'nara_thread_project_filter_v1:';
export const GROUP_BY_PROJECT_STORAGE_KEY = 'nara_group_by_project';
const CACHE_INVALIDATION_STORAGE_KEY = 'nara_local_cache_invalidation_v1';
const GLOBAL_INVALIDATION_KEY = '*';

const VALID_TIME_RANGES: ReadonlySet<TimeRangeFilter> = new Set([
  'all',
  '6h',
  '12h',
  '24h',
  '72h',
]);

const VALID_WAITING_ON: ReadonlySet<WaitingOnFilter> = new Set([
  'all',
  'anything',
  'user',
  'schedule',
]);

export function isTimeRangeFilter(value: unknown): value is TimeRangeFilter {
  return typeof value === 'string' && VALID_TIME_RANGES.has(value as TimeRangeFilter);
}

export function isWaitingOnFilter(value: unknown): value is WaitingOnFilter {
  return typeof value === 'string' && VALID_WAITING_ON.has(value as WaitingOnFilter);
}

export function areThreadFiltersEqual(a: ThreadFiltersState, b: ThreadFiltersState): boolean {
  return (
    a.timeRange === b.timeRange &&
    a.project === b.project &&
    a.waitingOn === b.waitingOn &&
    a.groupByProject === b.groupByProject
  );
}

export function diffThreadFilters(
  prev: ThreadFiltersState,
  next: ThreadFiltersState,
): Partial<ThreadFiltersState> {
  const patch: Partial<ThreadFiltersState> = {};
  if (prev.timeRange !== next.timeRange) patch.timeRange = next.timeRange;
  if (prev.project !== next.project) patch.project = next.project;
  if (prev.waitingOn !== next.waitingOn) patch.waitingOn = next.waitingOn;
  if (prev.groupByProject !== next.groupByProject) patch.groupByProject = next.groupByProject;
  return patch;
}

export function threadProjectFilterStorageKey(
  accountScope: string | null | undefined,
): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  return trimmed ? `${THREAD_PROJECT_FILTER_STORAGE_PREFIX}${trimmed}` : null;
}

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

function normalizeTimeRangeFilter(value: unknown): TimeRangeFilter {
  return isTimeRangeFilter(value) ? value : DEFAULT_THREAD_FILTERS.timeRange;
}

function normalizeWaitingOnFilter(value: unknown): WaitingOnFilter {
  return isWaitingOnFilter(value) ? value : DEFAULT_THREAD_FILTERS.waitingOn;
}

function normalizeGroupByProject(value: unknown): boolean {
  if (value === 'true') return true;
  if (value === 'false') return false;
  return DEFAULT_THREAD_FILTERS.groupByProject;
}

function normalizeProjectFilter(value: unknown): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : DEFAULT_THREAD_FILTERS.project;
}

function readStorageValue(storage: Pick<Storage, 'getItem'>, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

function extractCacheScope(accountScope: string | null | undefined): string | null {
  const trimmed = typeof accountScope === 'string' ? accountScope.trim() : '';
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return `${parts[0]}:${parts[1]}`;
  }
  return trimmed;
}

export interface ThreadFilterInvalidationGenerations {
  scopeGen: number;
  globalGen: number;
}

export function readThreadFilterInvalidationGenerations(
  accountScope: string | null | undefined,
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): ThreadFilterInvalidationGenerations {
  if (!storage) return { scopeGen: 0, globalGen: 0 };
  return readInvalidationGenerations(extractCacheScope(accountScope), storage);
}

function readInvalidationGenerations(
  cacheScope: string | null,
  storage: Pick<Storage, 'getItem'>,
): ThreadFilterInvalidationGenerations {
  const raw = readStorageValue(storage, CACHE_INVALIDATION_STORAGE_KEY);
  if (!raw) return { scopeGen: 0, globalGen: 0 };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { scopeGen: 0, globalGen: 0 };
    }
    const record = parsed as Record<string, unknown>;
    const rawGlobal = record[GLOBAL_INVALIDATION_KEY];
    const rawScope = cacheScope ? record[cacheScope] : undefined;
    return {
      scopeGen:
        typeof rawScope === 'number' && Number.isFinite(rawScope) && rawScope >= 0 ? rawScope : 0,
      globalGen:
        typeof rawGlobal === 'number' && Number.isFinite(rawGlobal) && rawGlobal >= 0
          ? rawGlobal
          : 0,
    };
  } catch {
    return { scopeGen: 0, globalGen: 0 };
  }
}

function parseStoredProjectEntry(
  raw: string | null,
): { project: string; scopeGen: number; globalGen: number } | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).v === 1 &&
      typeof (parsed as Record<string, unknown>).project === 'string'
    ) {
      const rec = parsed as Record<string, unknown>;
      return {
        project: normalizeProjectFilter(rec.project),
        scopeGen:
          typeof rec.scopeGen === 'number' && Number.isFinite(rec.scopeGen) && rec.scopeGen >= 0
            ? rec.scopeGen
            : 0,
        globalGen:
          typeof rec.globalGen === 'number' && Number.isFinite(rec.globalGen) && rec.globalGen >= 0
            ? rec.globalGen
            : 0,
      };
    }
  } catch {
    // Plain-string fallback below
  }
  return {
    project: normalizeProjectFilter(raw),
    scopeGen: 0,
    globalGen: 0,
  };
}

function isStoredProjectEntryStale(
  raw: string | null,
  cacheScope: string | null,
  storage: Pick<Storage, 'getItem'>,
): boolean {
  const entry = parseStoredProjectEntry(raw);
  if (!entry) return false;
  const current = readInvalidationGenerations(cacheScope, storage);
  return current.scopeGen > entry.scopeGen || current.globalGen > entry.globalGen;
}

const signingOutCacheScopes = new Map<string, number>();

export function beginThreadProjectFilterSignOut(accountScope: string | null | undefined): void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return;
  signingOutCacheScopes.set(cacheScope, (signingOutCacheScopes.get(cacheScope) ?? 0) + 1);
}

export function endThreadProjectFilterSignOut(accountScope: string | null | undefined): void {
  const cacheScope = extractCacheScope(accountScope);
  if (!cacheScope) return;
  const count = signingOutCacheScopes.get(cacheScope) ?? 0;
  if (count <= 1) {
    signingOutCacheScopes.delete(cacheScope);
  } else {
    signingOutCacheScopes.set(cacheScope, count - 1);
  }
}

function isCacheScopeSigningOut(accountScope: string | null | undefined): boolean {
  const cacheScope = extractCacheScope(accountScope);
  return cacheScope !== null && (signingOutCacheScopes.get(cacheScope) ?? 0) > 0;
}

function readScopedProjectFilter(
  accountScope: string | null | undefined,
  storage: Pick<Storage, 'getItem'>,
): string {
  const projectKey = threadProjectFilterStorageKey(accountScope);
  if (!projectKey) return DEFAULT_THREAD_FILTERS.project;
  const raw = readStorageValue(storage, projectKey);
  const entry = parseStoredProjectEntry(raw);
  if (!entry) return DEFAULT_THREAD_FILTERS.project;
  const current = readInvalidationGenerations(extractCacheScope(accountScope), storage);
  if (current.scopeGen > entry.scopeGen || current.globalGen > entry.globalGen) {
    return DEFAULT_THREAD_FILTERS.project;
  }
  return entry.project;
}

export function loadThreadFilters(
  accountScope?: string | null,
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): ThreadFiltersState {
  if (!storage) return { ...DEFAULT_THREAD_FILTERS };
  return {
    timeRange: normalizeTimeRangeFilter(readStorageValue(storage, TIME_RANGE_STORAGE_KEY)),
    project: readScopedProjectFilter(accountScope, storage),
    waitingOn: normalizeWaitingOnFilter(readStorageValue(storage, WAITING_ON_STORAGE_KEY)),
    groupByProject: normalizeGroupByProject(readStorageValue(storage, GROUP_BY_PROJECT_STORAGE_KEY)),
  };
}

export function applyThreadFilterStorageEvent(
  prev: ThreadFiltersState,
  eventKey: string | null,
  accountScope?: string | null,
  storage: Pick<Storage, 'getItem'> | null = getDefaultStorage(),
): ThreadFiltersState | null {
  if (!storage) return null;
  if (eventKey === null) {
    return loadThreadFilters(accountScope, storage);
  }
  if (eventKey === TIME_RANGE_STORAGE_KEY) {
    return {
      ...prev,
      timeRange: normalizeTimeRangeFilter(readStorageValue(storage, TIME_RANGE_STORAGE_KEY)),
    };
  }
  if (eventKey === WAITING_ON_STORAGE_KEY) {
    return {
      ...prev,
      waitingOn: normalizeWaitingOnFilter(readStorageValue(storage, WAITING_ON_STORAGE_KEY)),
    };
  }
  if (eventKey === GROUP_BY_PROJECT_STORAGE_KEY) {
    return {
      ...prev,
      groupByProject: normalizeGroupByProject(
        readStorageValue(storage, GROUP_BY_PROJECT_STORAGE_KEY),
      ),
    };
  }
  const projectKey = threadProjectFilterStorageKey(accountScope);
  if (projectKey !== null && eventKey === projectKey) {
    return {
      ...prev,
      project: readScopedProjectFilter(accountScope, storage),
    };
  }
  return null;
}

/**
 * Purges saved account-scoped project filters for a signed-out account while keeping
 * browser-wide preferences (time range, waiting on, group by project) intact.
 * Accepts either `region:userId` (from `resolveAuthCacheScope`) or full `region:userId:orgId`.
 * When `onlyIfStale` is set, entries stamped with the current or newer invalidation generation
 * are preserved so delayed cross-tab logouts never erase a freshly re-logged-in session's filter.
 */
export function clearScopedThreadProjectFilters(
  accountScope: string | null | undefined,
  storage: Pick<Storage, 'getItem' | 'length' | 'key' | 'removeItem'> | null = getDefaultStorage(),
  opts?: { onlyIfStale?: boolean },
): void {
  const exactKey = threadProjectFilterStorageKey(accountScope);
  if (!exactKey || !storage) return;
  const orgPrefix = `${exactKey}:`;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k === exactKey || (k !== null && k.startsWith(orgPrefix))) {
        if (opts?.onlyIfStale) {
          const scopePart = k.slice(THREAD_PROJECT_FILTER_STORAGE_PREFIX.length);
          if (!isStoredProjectEntryStale(readStorageValue(storage, k), extractCacheScope(scopePart), storage)) {
            continue;
          }
        }
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage access errors
  }
}

export function clearAllScopedThreadProjectFilters(
  storage: Pick<Storage, 'getItem' | 'length' | 'key' | 'removeItem'> | null = getDefaultStorage(),
  opts?: { onlyIfStale?: boolean },
): void {
  if (!storage) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k !== null && k.startsWith(THREAD_PROJECT_FILTER_STORAGE_PREFIX)) {
        if (opts?.onlyIfStale) {
          const scopePart = k.slice(THREAD_PROJECT_FILTER_STORAGE_PREFIX.length);
          if (!isStoredProjectEntryStale(readStorageValue(storage, k), extractCacheScope(scopePart), storage)) {
            continue;
          }
        }
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Ignore storage access errors
  }
}

export function saveThreadFiltersPatch(
  patch: Partial<ThreadFiltersState>,
  accountScope?: string | null,
  storage: (Pick<Storage, 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'getItem'>>) | null = getDefaultStorage(),
  expectedGenerations?: ThreadFilterInvalidationGenerations,
): void {
  if (!storage) return;
  try {
    if (patch.timeRange !== undefined) {
      const timeRange = normalizeTimeRangeFilter(patch.timeRange);
      if (timeRange === DEFAULT_THREAD_FILTERS.timeRange) {
        storage.removeItem(TIME_RANGE_STORAGE_KEY);
      } else {
        storage.setItem(TIME_RANGE_STORAGE_KEY, timeRange);
      }
    }
    if (patch.waitingOn !== undefined) {
      const waitingOn = normalizeWaitingOnFilter(patch.waitingOn);
      if (waitingOn === DEFAULT_THREAD_FILTERS.waitingOn) {
        storage.removeItem(WAITING_ON_STORAGE_KEY);
      } else {
        storage.setItem(WAITING_ON_STORAGE_KEY, waitingOn);
      }
    }
    if (patch.groupByProject !== undefined) {
      storage.setItem(GROUP_BY_PROJECT_STORAGE_KEY, String(Boolean(patch.groupByProject)));
    }
    if (patch.project !== undefined) {
      const projectKey = threadProjectFilterStorageKey(accountScope);
      if (projectKey && !isCacheScopeSigningOut(accountScope)) {
        const currentGens = storage.getItem
          ? readInvalidationGenerations(
              extractCacheScope(accountScope),
              storage as Pick<Storage, 'getItem'>,
            )
          : { scopeGen: 0, globalGen: 0 };
        if (
          expectedGenerations &&
          (currentGens.scopeGen > expectedGenerations.scopeGen ||
            currentGens.globalGen > expectedGenerations.globalGen)
        ) {
          return;
        }
        const project = normalizeProjectFilter(patch.project);
        if (project === DEFAULT_THREAD_FILTERS.project) {
          storage.removeItem(projectKey);
        } else {
          const stampGens = expectedGenerations ?? currentGens;
          storage.setItem(
            projectKey,
            JSON.stringify({
              v: 1,
              project,
              scopeGen: stampGens.scopeGen,
              globalGen: stampGens.globalGen,
            }),
          );
        }
      }
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

export function saveThreadFilters(
  filters: ThreadFiltersState,
  accountScope?: string | null,
  storage: (Pick<Storage, 'setItem' | 'removeItem'> & Partial<Pick<Storage, 'getItem'>>) | null = getDefaultStorage(),
): void {
  saveThreadFiltersPatch(filters, accountScope, storage);
}

export const TIME_RANGE_OPTIONS: ReadonlyArray<{
  value: TimeRangeFilter;
  label: string;
  shortLabel: string;
  ms: number | null;
}> = [
  { value: 'all', label: 'All Time', shortLabel: 'All Time', ms: null },
  { value: '6h', label: 'Last 6 Hours', shortLabel: '6h', ms: 6 * 60 * 60 * 1000 },
  { value: '12h', label: 'Last 12 Hours', shortLabel: '12h', ms: 12 * 60 * 60 * 1000 },
  { value: '24h', label: 'Last 24 Hours', shortLabel: '24h', ms: 24 * 60 * 60 * 1000 },
  { value: '72h', label: 'Last 72 Hours', shortLabel: '72h', ms: 72 * 60 * 60 * 1000 },
];

export const WAITING_ON_LABELS: Record<WaitingOnFilter, string> = {
  all: 'All Threads',
  anything: 'Anything',
  user: 'Needs You',
  schedule: 'A Schedule',
};

export interface ProjectFacet {
  key: string;
  label: string;
  count: number;
  fullPath: string | null;
}

export interface ThreadProjectGroup {
  key: string;
  label: string;
  fullPath: string | null;
  hasProject: boolean;
  threads: UnifiedThread[];
}

export function deriveThreadProject(thread: UnifiedThread): {
  key: string;
  label: string;
  fullPath: string | null;
  hasProject: boolean;
} {
  if (thread.workspaceKind === 'dialogue') {
    return {
      key: NO_PROJECT_KEY,
      label: 'No Project',
      fullPath: null,
      hasProject: false,
    };
  }
  if (thread.projectName && thread.projectName.trim()) {
    const name = thread.projectName.trim();
    return {
      key: name,
      label: name,
      fullPath: thread.projectDir ?? thread.workingDir,
      hasProject: true,
    };
  }
  const rawPath = (thread.projectDir ?? thread.workingDir ?? '').trim();
  if (rawPath) {
    const cleaned = rawPath.replace(/[\\/]+$/, '');
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    const base = parts[parts.length - 1] ?? cleaned;
    if (base) {
      return {
        key: base,
        label: base,
        fullPath: cleaned,
        hasProject: true,
      };
    }
  }
  return {
    key: NO_PROJECT_KEY,
    label: 'No Project',
    fullPath: null,
    hasProject: false,
  };
}

export function hasActiveFilters(filters: ThreadFiltersState): boolean {
  return (
    filters.timeRange !== 'all' ||
    filters.project !== 'all' ||
    filters.waitingOn !== 'all'
  );
}

export function getTimeRangeLabel(value: TimeRangeFilter): string {
  return TIME_RANGE_OPTIONS.find((opt) => opt.value === value)?.label ?? 'All Time';
}

export function getActiveFilterBadge(filters: ThreadFiltersState): {
  active: boolean;
  kind: 'none' | 'project' | 'time' | 'waiting' | 'multiple';
  label: string;
} {
  const activeParts: Array<{ kind: 'project' | 'time' | 'waiting'; label: string }> = [];
  if (filters.project !== 'all') {
    activeParts.push({
      kind: 'project',
      label: filters.project === NO_PROJECT_KEY ? 'No Project' : filters.project,
    });
  }
  if (filters.timeRange !== 'all') {
    const opt = TIME_RANGE_OPTIONS.find((o) => o.value === filters.timeRange);
    activeParts.push({ kind: 'time', label: opt?.shortLabel ?? filters.timeRange });
  }
  if (filters.waitingOn !== 'all') {
    activeParts.push({ kind: 'waiting', label: WAITING_ON_LABELS[filters.waitingOn] });
  }
  if (activeParts.length === 0) {
    return { active: false, kind: 'none', label: '' };
  }
  if (activeParts.length === 1) {
    return { active: true, kind: activeParts[0].kind, label: activeParts[0].label };
  }
  return {
    active: true,
    kind: 'multiple',
    label: `${activeParts.length} Filters`,
  };
}

export function matchesWaitingOn(thread: UnifiedThread, waitingOn: WaitingOnFilter): boolean {
  if (waitingOn === 'all') return true;
  const effective = thread.needsYou ? 'user' : (thread.waitingOn ?? 'none');
  if (waitingOn === 'anything') return effective !== 'none';
  if (waitingOn === 'user') return effective === 'user';
  if (waitingOn === 'schedule') return effective === 'schedule';
  return true;
}

export function countWaitingOnFacets(threads: UnifiedThread[]): {
  anything: number;
  user: number;
  schedule: number;
} {
  let anything = 0;
  let user = 0;
  let schedule = 0;
  for (const t of threads) {
    const effective = t.needsYou ? 'user' : (t.waitingOn ?? 'none');
    if (effective !== 'none') anything += 1;
    if (effective === 'user') user += 1;
    if (effective === 'schedule') schedule += 1;
  }
  return { anything, user, schedule };
}

/**
 * Project facets for the Filters -> Project submenu.
 * Sorted by thread count descending, then alphabetically (matching Amp).
 * Merges threads across ALL runners sharing the same project name.
 */
export function listProjectFacets(threads: UnifiedThread[]): ProjectFacet[] {
  const byKey = new Map<string, ProjectFacet>();
  for (const thread of threads) {
    const proj = deriveThreadProject(thread);
    const existing = byKey.get(proj.key);
    if (existing) {
      existing.count += 1;
    } else {
      byKey.set(proj.key, {
        key: proj.key,
        label: proj.label,
        count: 1,
        fullPath: proj.fullPath,
      });
    }
  }
  return [...byKey.values()].sort((a, b) => {
    if (a.key === NO_PROJECT_KEY && b.key !== NO_PROJECT_KEY) return 1;
    if (b.key === NO_PROJECT_KEY && a.key !== NO_PROJECT_KEY) return -1;
    return (
      b.count - a.count ||
      a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
    );
  });
}

export function getThreadRecencyTimestamp(thread: UnifiedThread): number {
  return thread.updatedAt || thread.createdAt || 0;
}

export function compareThreadsByRecency(a: UnifiedThread, b: UnifiedThread): number {
  return (
    getThreadRecencyTimestamp(b) - getThreadRecencyTimestamp(a) ||
    (b.updatedAt || 0) - (a.updatedAt || 0) ||
    (b.createdAt || 0) - (a.createdAt || 0) ||
    a.id.localeCompare(b.id)
  );
}

export function sortThreadsByRecency(threads: readonly UnifiedThread[]): UnifiedThread[] {
  return [...threads].sort(compareThreadsByRecency);
}

export function filterThreads(
  threads: UnifiedThread[],
  opts: {
    statusFilter: SidebarStatusFilter;
    filters: ThreadFiltersState;
    searchQuery: string;
    now?: number;
    resolveTitle?: (thread: UnifiedThread) => string;
  },
): UnifiedThread[] {
  const now = opts.now ?? Date.now();
  const rangeMs = TIME_RANGE_OPTIONS.find((o) => o.value === opts.filters.timeRange)?.ms ?? null;
  const cutoff = rangeMs == null ? null : now - rangeMs;
  const q = opts.searchQuery.trim().toLowerCase();

  return threads
    .filter((t) => {
      if (opts.statusFilter === 'needs_you' && !t.needsYou) return false;
      if (opts.statusFilter === 'running' && !t.running) return false;

      if (cutoff != null) {
        const ts = getThreadRecencyTimestamp(t);
        if (ts < cutoff) return false;
      }

      if (opts.filters.project !== 'all') {
        const proj = deriveThreadProject(t);
        if (proj.key !== opts.filters.project) return false;
      }

      if (!matchesWaitingOn(t, opts.filters.waitingOn)) return false;

      if (q) {
        const proj = deriveThreadProject(t);
        const displayTitle = opts.resolveTitle ? opts.resolveTitle(t) : t.title;
        // A Lead's Workers are rows under it, so a search for one finds its Lead.
        const workersText = (t.orcaWorkers ?? []).map((w) => `${w.title} ${w.preview ?? ''}`).join(' ');
        const hay = `${displayTitle} ${t.title} ${t.preview ?? ''} ${proj.label} ${t.workingDir ?? ''} ${workersText}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    })
    .sort(compareThreadsByRecency);
}

export type CustomProjectOrders = ReadonlyMap<string, readonly string[]>;

export function customProjectOrders(
  snapshots: ReadonlyMap<string, NaraProjectOrderSnapshot>,
): CustomProjectOrders {
  const orders = new Map<string, string[]>();
  for (const [deviceId, snapshot] of snapshots) {
    if (snapshot.projectOrder !== 'custom') continue;
    const keys = hostLocalProjectKeysOnly(snapshot.manualProjectOrder).map(foldProjectOrderKey);
    if (keys.length > 0) orders.set(deviceId, keys);
  }
  return orders;
}

function projectOrderRank(thread: UnifiedThread, orders: CustomProjectOrders): number | null {
  if (thread.remoteHostId || thread.workspaceKind === 'dialogue') return null;
  const order = orders.get(thread.executorId);
  const dir = (thread.projectDir ?? thread.workingDir ?? '').trim();
  if (!order || !dir) return null;
  const index = order.indexOf(foldProjectOrderKey(`local:${dir}`));
  return index < 0 ? null : index;
}

/**
 * Group threads by project ("Group by Project" mode).
 * - Runner-agnostic: threads from different runners in the same project merge into one group.
 * - Threads within each group are always ordered newest-updated first.
 * - Groups are ordered by their most recently updated thread first, with named projects
 *   ahead of `No Project` and alphabetical label order as deterministic tie-breakers.
 */
export function groupThreadsByProject(
  threads: UnifiedThread[],
  orders: CustomProjectOrders = new Map(),
): ThreadProjectGroup[] {
  const map = new Map<string, ThreadProjectGroup>();
  const ranks = new Map<string, number>();
  for (const thread of sortThreadsByRecency(threads)) {
    const proj = deriveThreadProject(thread);
    let group = map.get(proj.key);
    if (!group) {
      group = {
        key: proj.key,
        label: proj.label,
        fullPath: proj.fullPath,
        hasProject: proj.hasProject,
        threads: [],
      };
      map.set(proj.key, group);
    }
    group.threads.push(thread);
    const rank = projectOrderRank(thread, orders);
    if (rank !== null && rank < (ranks.get(proj.key) ?? Infinity)) ranks.set(proj.key, rank);
  }

  return [...map.values()].sort((a, b) => {
    const rankDiff = (ranks.get(a.key) ?? Infinity) - (ranks.get(b.key) ?? Infinity);
    if (rankDiff !== 0 && !Number.isNaN(rankDiff)) return rankDiff;
    const aLatest = a.threads[0];
    const bLatest = b.threads[0];
    const recencyDiff =
      (bLatest ? getThreadRecencyTimestamp(bLatest) : 0) -
      (aLatest ? getThreadRecencyTimestamp(aLatest) : 0);
    if (recencyDiff !== 0) return recencyDiff;
    if (!a.hasProject && b.hasProject) return 1;
    if (a.hasProject && !b.hasProject) return -1;
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
  });
}

export interface ProjectGroupNewThreadTarget {
  executorId: string;
  executorName: string;
  workingDir: string;
  online: boolean;
}

function normalizeProjectPathIdentity(dir: string): string {
  const trimmed = dir.trim().replace(/[\\/]+$/, '');
  return trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed)
    ? trimmed.replace(/\//g, '\\').toLowerCase()
    : trimmed;
}

function extractLocalProjectTarget(
  thread: UnifiedThread,
  onlineRunnerIds?: ReadonlySet<string>,
): ProjectGroupNewThreadTarget | null {
  if (thread.remoteHostId || !thread.executorId) return null;
  const rawDir = (thread.projectDir ?? thread.workingDir ?? '').trim();
  if (!rawDir) return null;
  const workingDir = collapseWorktreeDir(rawDir) ?? rawDir;
  const online = onlineRunnerIds
    ? onlineRunnerIds.has(thread.executorId)
    : thread.executorOnline;
  return {
    executorId: thread.executorId,
    executorName: thread.executorName,
    workingDir,
    online,
  };
}

/**
 * Resolves the `(executorId, workingDir)` target for starting a new thread from a sidebar
 * project group header.
 *
 * - Runner-agnostic groups may merge threads from multiple devices: always prefer the most
 *   recently updated local thread on a live online Runner so we never pass an offline computer's
 *   path to another machine.
 * - Ignores SSH (`remoteHostId`) sessions because `NewThreadModal` only targets local Runner dirs.
 * - Only borrows a thread outside `group.threads` (for example, a pinned thread) when the group
 *   itself already contains local threads and the candidate matches one of those local project
 *   directory identities, so an SSH-only group or unrelated same-named directory can never be
 *   substituted by display label alone.
 */
export function resolveProjectGroupNewThreadTarget(
  group: Pick<ThreadProjectGroup, 'key' | 'hasProject' | 'threads'>,
  opts?: {
    allThreads?: readonly UnifiedThread[];
    onlineRunnerIds?: ReadonlySet<string>;
  },
): ProjectGroupNewThreadTarget | null {
  if (!group.hasProject) return null;

  const onlineRunnerIds = opts?.onlineRunnerIds;
  let firstOffline: ProjectGroupNewThreadTarget | null = null;
  const groupLocalPathKeys = new Set<string>();

  for (const thread of group.threads) {
    const candidate = extractLocalProjectTarget(thread, onlineRunnerIds);
    if (!candidate) continue;
    groupLocalPathKeys.add(normalizeProjectPathIdentity(candidate.workingDir));
    if (candidate.online) return candidate;
    if (!firstOffline) firstOffline = candidate;
  }

  // Never borrow a local target from outside the group when the group has no local threads
  // (e.g. an SSH-only group whose basename happens to collide with a pinned local project).
  if (!firstOffline) return null;

  const allThreads = opts?.allThreads;
  if (allThreads && allThreads.length > 0) {
    const seen = new Set(group.threads.map((th) => th.id));
    const extras = sortThreadsByRecency(
      allThreads.filter((th) => !seen.has(th.id) && deriveThreadProject(th).key === group.key),
    );
    for (const thread of extras) {
      const candidate = extractLocalProjectTarget(thread, onlineRunnerIds);
      if (!candidate || !candidate.online) continue;
      if (groupLocalPathKeys.has(normalizeProjectPathIdentity(candidate.workingDir))) {
        return candidate;
      }
    }
  }

  return firstOffline;
}
