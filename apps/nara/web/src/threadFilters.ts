import type { UnifiedThread } from './types';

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
        const hay = `${displayTitle} ${t.title} ${t.preview ?? ''} ${proj.label} ${t.workingDir ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    })
    .sort(compareThreadsByRecency);
}

/**
 * Group threads by project ("Group by Project" mode).
 * - Runner-agnostic: threads from different runners in the same project merge into one group.
 * - Threads within each group are always ordered newest-updated first.
 * - Groups are ordered by their most recently updated thread first, with named projects
 *   ahead of `No Project` and alphabetical label order as deterministic tie-breakers.
 */
export function groupThreadsByProject(threads: UnifiedThread[]): ThreadProjectGroup[] {
  const map = new Map<string, ThreadProjectGroup>();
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
  }

  return [...map.values()].sort((a, b) => {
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
