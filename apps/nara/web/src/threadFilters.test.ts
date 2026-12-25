// Basis: Amp-style Filters (Time Range, Project, Waiting On, Group by Project) organize threads across all runners without runner buckets, always in reverse chronological order.
// Coverage gap: verifies project facet sorting, cross-runner project merging, time-range & waiting-on filtering, flat recency sorting, and recency-ordered project grouping (both across groups and within each group, ignoring pinned).
// Minimal failing input: unsorted threads across runners sharing a project name plus an older pinned thread, a projectless thread, and stale/scheduled threads.
// Tier: unit
import { describe, expect, it } from 'vitest';
import { resolveWaitingOn } from './net/threadAggregator/normalize';
import { buildHomeDesk } from './homeDesk';
import { attachOrcaWorkers } from './orca';
import type { UnifiedThread } from './types';
import {
  applyThreadFilterStorageEvent,
  areThreadFiltersEqual,
  clearScopedThreadProjectFilters,
  countWaitingOnFacets,
  customProjectOrders,
  DEFAULT_THREAD_FILTERS,
  diffThreadFilters,
  filterThreads,
  getActiveFilterBadge,
  getThreadLatestActivityAt,
  getThreadRecencyTimestamp,
  GROUP_BY_PROJECT_STORAGE_KEY,
  groupThreadsByProject,
  listProjectFacets,
  loadThreadFilters,
  matchesWaitingOn,
  NO_PROJECT_KEY,
  resolveEffectiveWaitingOn,
  saveThreadFilters,
  saveThreadFiltersPatch,
  threadProjectFilterStorageKey,
  TIME_RANGE_STORAGE_KEY,
  WAITING_ON_STORAGE_KEY,
  type ThreadFiltersState,
} from './threadFilters';

const NOW = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;

function makeThread(overrides: Partial<UnifiedThread> & { id: string; title: string }): UnifiedThread {
  const updatedAt = overrides.updatedAt ?? NOW - 2 * HOUR;
  return {
    sessionId: overrides.id,
    executorId: 'dev-a',
    executorName: 'Siena',
    executorOnline: true,
    preview: null,
    workingDir: null,
    projectDir: null,
    projectName: null,
    agentKind: 'claude-code',
    model: null,
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: overrides.createdAt ?? updatedAt,
    updatedAt,
    ...overrides,
  };
}

describe('threadFilters (Amp-style Filters & Group by Project)', () => {
  const sampleThreads: UnifiedThread[] = [
    makeThread({
      id: 'dev-a::t1',
      title: 'Siena cindy work',
      executorId: 'dev-a',
      executorName: 'Siena',
      projectDir: '/Users/x/cindy',
      projectName: 'cindy',
      needsYou: true,
      waitingOn: 'user',
      updatedAt: NOW - 1 * HOUR,
    }),
    makeThread({
      id: 'dev-b::t2',
      title: 'Lucca cindy work',
      executorId: 'dev-b',
      executorName: 'Lucca',
      projectDir: '/home/x/cindy',
      projectName: 'cindy',
      running: true,
      updatedAt: NOW - 8 * HOUR,
    }),
    makeThread({
      id: 'dev-a::t3',
      title: 'TapTap probe',
      projectDir: '/Users/x/@taptap',
      projectName: '@taptap',
      waitingOn: 'schedule',
      updatedAt: NOW - 20 * HOUR,
    }),
    makeThread({
      id: 'dev-b::t4',
      title: 'Quick question without project',
      updatedAt: NOW - 48 * HOUR,
    }),
  ];

  it('merges same-named projects across runners and orders both groups and intra-group threads by latest update descending', () => {
    // Pass input out of order with an older pinned thread to ensure recency always wins.
    const unsorted = [
      { ...sampleThreads[3]! },
      { ...sampleThreads[2]! },
      { ...sampleThreads[1]!, pinned: true },
      { ...sampleThreads[0]! },
    ];
    const groups = groupThreadsByProject(unsorted);
    expect(groups.map((g) => [g.label, g.threads.map((t) => t.id)])).toEqual([
      ['cindy', ['dev-a::t1', 'dev-b::t2']],
      ['@taptap', ['dev-a::t3']],
      ['No Project', ['dev-b::t4']],
    ]);

    // When another project (or No Project) gets the newest thread, that group floats to the top.
    const withNewerTapTap = unsorted.map((t) =>
      t.id === 'dev-a::t3' ? { ...t, updatedAt: NOW } : t,
    );
    expect(groupThreadsByProject(withNewerTapTap).map((g) => g.label)).toEqual([
      '@taptap',
      'cindy',
      'No Project',
    ]);

    const withNewestNoProject = withNewerTapTap.map((t) =>
      t.id === 'dev-b::t4' ? { ...t, updatedAt: NOW + 1_000 } : t,
    );
    expect(groupThreadsByProject(withNewestNoProject).map((g) => g.label)).toEqual([
      'No Project',
      '@taptap',
      'cindy',
    ]);
  });

  it('keeps flat filterThreads output in reverse chronological order and breaks equal-timestamp group ties deterministically', () => {
    const unsortedFlat = [
      makeThread({ id: 'dev-a::old-pinned', title: 'Old Pinned', projectName: 'beta', pinned: true, updatedAt: NOW - 10 * HOUR }),
      makeThread({ id: 'dev-a::no-proj-tie', title: 'No Proj Tie', updatedAt: NOW - 1 * HOUR, createdAt: NOW - 30 * 60 * 1000 }),
      makeThread({ id: 'dev-a::beta-tie', title: 'Beta Tie', projectName: 'beta', updatedAt: NOW - 1 * HOUR, createdAt: NOW - 45 * 60 * 1000 }),
      makeThread({ id: 'dev-a::alpha-tie', title: 'Alpha Tie', projectName: 'alpha', updatedAt: NOW - 1 * HOUR, createdAt: NOW - 2 * HOUR }),
      makeThread({ id: 'dev-a::newest', title: 'Newest', projectName: 'zeta', updatedAt: NOW }),
    ];

    expect(
      filterThreads(unsortedFlat, {
        statusFilter: 'all',
        filters: DEFAULT_THREAD_FILTERS,
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual([
      'dev-a::newest',
      'dev-a::no-proj-tie',
      'dev-a::beta-tie',
      'dev-a::alpha-tie',
      'dev-a::old-pinned',
    ]);

    expect(groupThreadsByProject(unsortedFlat).map((g) => [g.label, g.threads.map((t) => t.id)])).toEqual([
      ['zeta', ['dev-a::newest']],
      ['alpha', ['dev-a::alpha-tie']],
      ['beta', ['dev-a::beta-tie', 'dev-a::old-pinned']],
      ['No Project', ['dev-a::no-proj-tie']],
    ]);
  });

  it('sorts Project submenu facets by count descending then alphabetically, with No Project last', () => {
    const facets = listProjectFacets(sampleThreads);
    expect(facets.map((f) => [f.key, f.count])).toEqual([
      ['cindy', 2],
      ['@taptap', 1],
      [NO_PROJECT_KEY, 1],
    ]);
  });

  it('filters by Time Range, Project, and Waiting On independently and composably', () => {
    expect(
      filterThreads(sampleThreads, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::t1']);

    expect(
      filterThreads(sampleThreads, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h', project: 'cindy' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::t1', 'dev-b::t2']);

    expect(countWaitingOnFacets(sampleThreads)).toEqual({ anything: 2, user: 1, schedule: 1 });

    expect(
      filterThreads(sampleThreads, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, waitingOn: 'anything' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::t1', 'dev-a::t3']);

    expect(
      filterThreads(sampleThreads, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, waitingOn: 'schedule' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::t3']);
  });

  it('produces Amp-style active filter pill badges', () => {
    expect(getActiveFilterBadge(DEFAULT_THREAD_FILTERS)).toEqual({ active: false, kind: 'none', label: '' });
    expect(getActiveFilterBadge({ ...DEFAULT_THREAD_FILTERS, project: 'dotfiles' })).toEqual({
      active: true,
      kind: 'project',
      label: 'dotfiles',
    });
    expect(getActiveFilterBadge({ ...DEFAULT_THREAD_FILTERS, project: 'dotfiles', timeRange: '24h' })).toEqual({
      active: true,
      kind: 'multiple',
      label: '2 Filters',
    });
  });

  it('groups dialogue threads under No Project even when workingDir is non-empty', () => {
    const dialogue = makeThread({
      id: 'dev-a::dlg',
      title: 'Moved to chat',
      workspaceKind: 'dialogue',
      workingDir: '/Users/x/.cindy/dialogue/2026-12-01',
      projectDir: '/Users/x/.cindy/dialogue/2026-12-01',
      projectName: '2026-12-01',
    });
    const groups = groupThreadsByProject([dialogue]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: NO_PROJECT_KEY, hasProject: false });
  });

  // Test value:
  // - Production entry & observable result: `filterThreads` with `resolveTitle` matching localized untitled thread titles.
  // - Rule basis: Sidebar search must match the localized title displayed to the user, not only raw stored text.
  // - Coverage gap: Previously `filterThreads` searched only raw `thread.title`, so searching `未命名任务` missed untitled threads.
  // - Minimal failing input: An untitled thread (`title: ''`) searched with `'未命名任务'` when `resolveTitle` returns `'未命名任务'`.
  // - Tier: unit
  it('matches localized display titles when resolveTitle is provided', () => {
    const untitled = makeThread({ id: 'dev-a::untitled', title: '' });
    const named = makeThread({ id: 'dev-a::named', title: 'Release notes' });
    const results = filterThreads([untitled, named], {
      statusFilter: 'all',
      filters: DEFAULT_THREAD_FILTERS,
      searchQuery: '未命名任务',
      now: NOW,
      resolveTitle: (th) => th.title.trim() || '未命名任务',
    });
    expect(results.map((th) => th.id)).toEqual(['dev-a::untitled']);
  });
});

function createMemoryStorage(
  initial: Record<string, string> = {},
): Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'> & {
  map: Map<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    map,
    get length() {
      return map.size;
    },
    key: (index: number) => [...map.keys()][index] ?? null,
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

// Test value:
// - Production entry & observable result: `saveThreadFilters`, `saveThreadFiltersPatch`, `loadThreadFilters`, and `applyThreadFilterStorageEvent` persist and restore all sidebar filter fields (`timeRange`, `project`, `waitingOn`, `groupByProject`) independently, isolate `project` per signed-in account scope, and keep `nara_group_by_project` authoritative across mixed-version tabs.
// - Rule basis: Bug fix for Nara web sidebar filters resetting `timeRange`, `project`, and `waitingOn` back to defaults on page refresh, plus owner-isolation (`docs/dev-rules/engineering-conventions.md` §8.4) and concurrent-write safety (§8.2).
// - Coverage gap: Prior tests only covered pure filtering/grouping functions and never verified localStorage serialization, account-scoped project isolation, independent per-key writes across concurrent tabs, explicit reset patches, or invalid-value sanitization.
// - Minimal failing input: Saving `{ timeRange: '24h', project: 'cindy', waitingOn: 'user', groupByProject: false }` and reloading previously discarded `timeRange`, `project`, and `waitingOn`; shared JSON keys could also overwrite concurrent changes or leave stale fields on Clear filters.
// - Tier: unit
describe('threadFilters persistence', () => {
  const ACCOUNT_A = 'global:user-a:org-1';
  const ACCOUNT_B = 'global:user-b:org-2';

  it('persists and restores timeRange, project, waitingOn, and groupByProject across reloads', () => {
    const storage = createMemoryStorage();
    const cases: ThreadFiltersState[] = [
      { timeRange: '24h', project: 'cindy', waitingOn: 'user', groupByProject: false },
      { timeRange: '6h', project: NO_PROJECT_KEY, waitingOn: 'schedule', groupByProject: true },
      { timeRange: '72h', project: 'all', waitingOn: 'anything', groupByProject: false },
      { ...DEFAULT_THREAD_FILTERS },
    ];

    for (const next of cases) {
      saveThreadFilters(next, ACCOUNT_A, storage);
      const restored = loadThreadFilters(ACCOUNT_A, storage);
      expect(restored).toEqual(next);
      expect(storage.getItem(GROUP_BY_PROJECT_STORAGE_KEY)).toBe(String(next.groupByProject));
      expect(areThreadFiltersEqual(restored, next)).toBe(true);
    }

    // Resetting back to defaults removes the non-grouping filter keys cleanly.
    expect(storage.getItem(TIME_RANGE_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(WAITING_ON_STORAGE_KEY)).toBeNull();
    expect(storage.getItem(threadProjectFilterStorageKey(ACCOUNT_A)!)).toBeNull();
  });

  it('isolates saved project filters by account scope so switching accounts never leaks projects', () => {
    const storage = createMemoryStorage();
    saveThreadFilters(
      { timeRange: '24h', project: 'secret-repo', waitingOn: 'user', groupByProject: false },
      ACCOUNT_A,
      storage,
    );

    // Another signed-in account (or signed-out state) keeps global prefs but never inherits Account A's project.
    expect(loadThreadFilters(ACCOUNT_B, storage)).toEqual({
      timeRange: '24h',
      project: 'all',
      waitingOn: 'user',
      groupByProject: false,
    });
    expect(loadThreadFilters('', storage)).toEqual({
      timeRange: '24h',
      project: 'all',
      waitingOn: 'user',
      groupByProject: false,
    });

    // Account B can store its own project without clobbering Account A.
    saveThreadFilters(
      { timeRange: '24h', project: 'other-repo', waitingOn: 'user', groupByProject: false },
      ACCOUNT_B,
      storage,
    );
    const ACCOUNT_A_PREFIX_COLLISION = 'global:user-a2:org-1';
    saveThreadFiltersPatch({ project: 'sibling-repo' }, ACCOUNT_A_PREFIX_COLLISION, storage);
    expect(loadThreadFilters(ACCOUNT_A, storage).project).toBe('secret-repo');
    expect(loadThreadFilters(ACCOUNT_B, storage).project).toBe('other-repo');

    // Signing out Account A (`region:userId` scope from BrowserRuntime) purges Account A's saved project
    // while keeping browser-wide preferences and other accounts (including prefix-similar IDs) intact.
    clearScopedThreadProjectFilters('global:user-a', storage);
    expect(storage.getItem(threadProjectFilterStorageKey(ACCOUNT_A)!)).toBeNull();
    expect(loadThreadFilters(ACCOUNT_A, storage)).toEqual({
      timeRange: '24h',
      project: 'all',
      waitingOn: 'user',
      groupByProject: false,
    });
    expect(loadThreadFilters(ACCOUNT_B, storage).project).toBe('other-repo');
    expect(loadThreadFilters(ACCOUNT_A_PREFIX_COLLISION, storage).project).toBe('sibling-repo');

    // Older-tab sign-out bumps `nara_local_cache_invalidation_v1` without knowing about the project key;
    // restoring filters on next sign-in discards the stale pre-logout project without mutating storage during reads.
    storage.setItem(
      'nara_local_cache_invalidation_v1',
      JSON.stringify({ 'global:user-b': 1 }),
    );
    expect(loadThreadFilters(ACCOUNT_B, storage).project).toBe('all');
    expect(storage.getItem(threadProjectFilterStorageKey(ACCOUNT_B)!)).not.toBeNull();
    // Stale cleanup happens in the invalidation path, not the read path.
    clearScopedThreadProjectFilters('global:user-b', storage, { onlyIfStale: true });
    expect(storage.getItem(threadProjectFilterStorageKey(ACCOUNT_B)!)).toBeNull();
    // Saving after the sign-out stamps the new generation so it survives reload.
    saveThreadFiltersPatch({ project: 'post-logout-repo' }, ACCOUNT_B, storage);
    expect(loadThreadFilters(ACCOUNT_B, storage).project).toBe('post-logout-repo');
    // A stale tab holding the pre-logout generation (scopeGen: 0) cannot write back a project filter.
    saveThreadFiltersPatch(
      { project: 'stale-tab-write' },
      ACCOUNT_B,
      storage,
      { scopeGen: 0, globalGen: 0 },
    );
    expect(loadThreadFilters(ACCOUNT_B, storage).project).toBe('post-logout-repo');
    expect(loadThreadFilters(ACCOUNT_A_PREFIX_COLLISION, storage).project).toBe('sibling-repo');
  });

  it('keeps independent keys across concurrent/mixed-version tabs and clears all active filters on explicit reset patch', () => {
    const storage = createMemoryStorage({ [GROUP_BY_PROJECT_STORAGE_KEY]: 'false' });
    expect(loadThreadFilters(ACCOUNT_A, storage)).toEqual({
      ...DEFAULT_THREAD_FILTERS,
      groupByProject: false,
    });

    // Tab 1 writes timeRange and Tab 2 writes waitingOn without reading each other's key (no RMW race).
    saveThreadFiltersPatch({ timeRange: '24h' }, ACCOUNT_A, storage);
    saveThreadFiltersPatch({ waitingOn: 'user' }, ACCOUNT_A, storage);
    expect(loadThreadFilters(ACCOUNT_A, storage)).toEqual({
      timeRange: '24h',
      project: 'all',
      waitingOn: 'user',
      groupByProject: false,
    });

    // Older tab toggling only nara_group_by_project stays authoritative on reload.
    storage.setItem(GROUP_BY_PROJECT_STORAGE_KEY, 'true');
    expect(loadThreadFilters(ACCOUNT_A, storage)).toEqual({
      timeRange: '24h',
      project: 'all',
      waitingOn: 'user',
      groupByProject: true,
    });

    // Explicit Clear filters patch clears timeRange, project, and waitingOn even if the caller's tab was stale.
    saveThreadFiltersPatch(
      {
        timeRange: DEFAULT_THREAD_FILTERS.timeRange,
        project: DEFAULT_THREAD_FILTERS.project,
        waitingOn: DEFAULT_THREAD_FILTERS.waitingOn,
      },
      ACCOUNT_A,
      storage,
    );
    expect(loadThreadFilters(ACCOUNT_A, storage)).toEqual({
      timeRange: 'all',
      project: 'all',
      waitingOn: 'all',
      groupByProject: true,
    });

    // Cross-tab storage events read the live value from storage so a queued stale event
    // cannot revert a newer local write (e.g. Tab A wrote 6h, then Tab B wrote 24h before
    // processing Tab A's event), and ignore unrelated accounts/keys.
    saveThreadFiltersPatch({ timeRange: '24h' }, ACCOUNT_A, storage);
    const current: ThreadFiltersState = {
      timeRange: '24h',
      project: 'in-memory-project',
      waitingOn: 'all',
      groupByProject: true,
    };
    expect(
      applyThreadFilterStorageEvent(current, TIME_RANGE_STORAGE_KEY, ACCOUNT_A, storage),
    ).toEqual({ ...current, timeRange: '24h' });
    expect(
      applyThreadFilterStorageEvent(
        current,
        threadProjectFilterStorageKey(ACCOUNT_B)!,
        ACCOUNT_A,
        storage,
      ),
    ).toBeNull();
    expect(
      diffThreadFilters(current, { ...current, waitingOn: 'schedule' }),
    ).toEqual({ waitingOn: 'schedule' });
  });

  it('sanitizes invalid stored field values and degrades cleanly when storage throws or is unavailable', () => {
    const projectKeyA = threadProjectFilterStorageKey(ACCOUNT_A)!;
    const invalidStorage = createMemoryStorage({
      [TIME_RANGE_STORAGE_KEY]: '999h',
      [WAITING_ON_STORAGE_KEY]: 'robot',
      [projectKeyA]: '   ',
      [GROUP_BY_PROJECT_STORAGE_KEY]: 'nope',
    });
    expect(loadThreadFilters(ACCOUNT_A, invalidStorage)).toEqual(DEFAULT_THREAD_FILTERS);

    const partialStorage = createMemoryStorage({
      [TIME_RANGE_STORAGE_KEY]: '12h',
      [WAITING_ON_STORAGE_KEY]: 'invalid',
      [projectKeyA]: '@taptap',
      [GROUP_BY_PROJECT_STORAGE_KEY]: 'false',
    });
    expect(loadThreadFilters(ACCOUNT_A, partialStorage)).toEqual({
      timeRange: '12h',
      project: '@taptap',
      waitingOn: 'all',
      groupByProject: false,
    });

    const throwingStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota exceeded');
      },
      removeItem: () => {
        throw new Error('denied');
      },
    };
    expect(loadThreadFilters(ACCOUNT_A, null)).toEqual(DEFAULT_THREAD_FILTERS);
    expect(loadThreadFilters(ACCOUNT_A, throwingStorage)).toEqual(DEFAULT_THREAD_FILTERS);
    expect(() =>
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, timeRange: '24h' }, ACCOUNT_A, throwingStorage),
    ).not.toThrow();
  });
});

describe('groupThreadsByProject with a hand-set project order', () => {
  const inProject = (id: string, dir: string, updatedAt: number, extra: Partial<UnifiedThread> = {}) =>
    makeThread({
      id,
      title: id,
      workingDir: dir,
      projectDir: dir,
      projectName: dir.split('/').filter(Boolean).pop()!.replace(/^\.worktrees$/, ''),
      updatedAt,
      ...extra,
    });

  it('puts ordered projects first in the device order, the rest by recency', () => {
    const threads = [
      inProject('dev-a::fresh', '/w/fresh', NOW),
      inProject('dev-a::docs', '/w/docs', NOW - 3 * HOUR),
      inProject('dev-a::app', '/w/app/.worktrees/fix', NOW - 2 * HOUR, { projectName: 'app' }),
      makeThread({ id: 'dev-a::chat', title: 'chat', updatedAt: NOW - HOUR }),
    ];
    const orders = customProjectOrders(
      new Map([['dev-a', { projectOrder: 'custom', manualProjectOrder: ['local:/w/docs/', 'local:/w/app'] }]]),
    );
    expect(groupThreadsByProject(threads, orders).map((g) => g.label)).toEqual([
      'docs',
      'app',
      'fresh',
      'No Project',
    ]);
    expect(groupThreadsByProject(threads).map((g) => g.label)).toEqual(['fresh', 'No Project', 'app', 'docs']);
  });

  it('ignores devices left on activity order, SSH projects and other devices keys', () => {
    const threads = [
      inProject('dev-a::fresh', '/w/fresh', NOW),
      inProject('dev-a::docs', '/w/docs', NOW - 3 * HOUR, { remoteHostId: 'box' }),
      inProject('dev-b::app', '/w/app', NOW - 2 * HOUR, { executorId: 'dev-b' }),
    ];
    const orders = customProjectOrders(
      new Map([
        ['dev-a', { projectOrder: 'custom', manualProjectOrder: ['local:/w/docs', 'local:/w/app'] }],
        ['dev-b', { projectOrder: 'activity', manualProjectOrder: ['local:/w/app'] }],
      ]),
    );
    expect(groupThreadsByProject(threads, orders).map((g) => g.label)).toEqual(['fresh', 'app', 'docs']);
  });

  it('places a project ordered on two devices at its earliest place, ties by recency', () => {
    const threads = [
      inProject('dev-a::x', '/w/x', NOW),
      inProject('dev-a::z', '/w/z', NOW - 3 * HOUR),
      inProject('dev-a::y', '/w/y', NOW - 2 * HOUR),
      inProject('dev-b::y', '/w/y', NOW - HOUR, { executorId: 'dev-b' }),
    ];
    const devA = { projectOrder: 'custom', manualProjectOrder: ['local:/w/x', 'local:/w/z', 'local:/w/y'] };
    const onlyA = customProjectOrders(new Map([['dev-a', devA]]));
    expect(groupThreadsByProject(threads, onlyA).map((g) => g.label)).toEqual(['x', 'z', 'y']);
    const both = customProjectOrders(
      new Map([
        ['dev-a', devA],
        ['dev-b', { projectOrder: 'custom', manualProjectOrder: ['local:/w/y'] }],
      ]),
    );
    expect(groupThreadsByProject(threads, both).map((g) => [g.label, g.threads.length])).toEqual([
      ['x', 1],
      ['y', 2],
      ['z', 1],
    ]);
  });

  it('hides archived orca workers when browsing or grouping while keeping them searchable', () => {
    const regular = inProject('dev-a::t-1', '/w/app', NOW, { status: 'archived', title: 'Release fix' });
    const archivedWorker = inProject('dev-a::w-1', '/w/ghost', NOW + 100, {
      status: 'archived',
      orcaRole: 'worker',
      title: 'Audit worker secret',
    });
    const activeWorker = inProject('dev-a::w-2', '/w/ghost-active', NOW + 200, {
      status: 'active',
      orcaRole: 'worker',
      title: 'Active worker secret',
    });
    const all = [regular, archivedWorker, activeWorker];

    expect(
      filterThreads(all, { statusFilter: 'all', filters: DEFAULT_THREAD_FILTERS, searchQuery: '', now: NOW }).map(
        (t) => t.id,
      ),
    ).toEqual(['dev-a::t-1']);
    expect(
      filterThreads(all, { statusFilter: 'all', filters: DEFAULT_THREAD_FILTERS, searchQuery: 'secret', now: NOW }).map(
        (t) => t.id,
      ),
    ).toEqual(['dev-a::w-1']);
    expect(listProjectFacets(all).map((f) => f.key)).toEqual(['app']);
    expect(listProjectFacets(all, { includeArchivedWorkers: true }).map((f) => f.key)).toEqual([
      'app',
      'ghost',
    ]);
    expect(groupThreadsByProject(all).map((g) => g.key)).toEqual(['app']);
    expect(groupThreadsByProject(all, new Map(), { includeArchivedWorkers: true }).map((g) => g.key)).toEqual([
      'ghost',
      'app',
    ]);
  });

  it('evaluates snoozed waitingOn schedule status against now', () => {
    const snoozedUntil = new Date(NOW + 60_000).toISOString();
    const snoozed = inProject('dev-a::s-1', '/w/app', NOW, {
      waitingOn: 'schedule',
      snoozedUntil,
    });
    const automation = inProject('dev-a::s-2', '/w/app', NOW, {
      waitingOn: 'schedule',
      isAutomationThread: true,
      snoozedUntil,
    });

    expect(resolveWaitingOn({ snoozedUntil }, false, NOW)).toBe('schedule');
    expect(resolveWaitingOn({ snoozedUntil }, false, NOW + 60_000)).toBe('none');
    expect(resolveEffectiveWaitingOn(snoozed, NOW)).toBe('schedule');
    expect(resolveEffectiveWaitingOn(snoozed, NOW + 60_000)).toBe('none');
    expect(matchesWaitingOn(snoozed, 'schedule', NOW)).toBe(true);
    expect(matchesWaitingOn(snoozed, 'schedule', NOW + 60_000)).toBe(false);
    expect(matchesWaitingOn(automation, 'schedule', NOW + 60_000)).toBe(true);
    expect(countWaitingOnFacets([snoozed, automation], NOW)).toEqual({ anything: 2, user: 0, schedule: 2 });
    expect(countWaitingOnFacets([snoozed, automation], NOW + 60_000)).toEqual({ anything: 1, user: 0, schedule: 1 });
    const boundSchedule = inProject('dev-a::s-3', '/w/app', NOW, {
      waitingOn: 'schedule',
      hasActiveBoundSchedule: true,
      snoozedUntil,
    });
    expect(resolveEffectiveWaitingOn(boundSchedule, NOW + 60_000)).toBe('schedule');
    expect(matchesWaitingOn(boundSchedule, 'schedule', NOW + 60_000)).toBe(true);
    expect(
      filterThreads([snoozed, automation, boundSchedule], {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, waitingOn: 'schedule' },
        searchQuery: '',
        now: NOW + 60_000,
      }).map((t) => t.id),
    ).toEqual(['dev-a::s-2', 'dev-a::s-3']);
  });

  it('includes runningActivityAt for active running threads across 6h, 12h, 24h, and 72h boundaries while ignoring non-running or archived threads', () => {
    const longRunning = inProject('dev-a::long-run', '/w/long', NOW - 10 * HOUR, {
      running: true,
      runningActivityAt: NOW - 60_000,
    });
    const newerIdle = inProject('dev-a::idle-recent', '/w/recent', NOW - 5 * 60_000, {
      running: false,
    });
    const staleRunning = inProject('dev-a::stale-run', '/w/stale', NOW - 80 * HOUR, {
      running: true,
      runningActivityAt: NOW - 20 * HOUR,
    });
    const idleWithStaleField = inProject('dev-a::idle-old', '/w/old', NOW - 10 * HOUR, {
      running: false,
      runningActivityAt: NOW - 1_000,
    });
    const archivedWithField = inProject('dev-a::arch', '/w/arch', NOW - 10 * HOUR, {
      status: 'archived',
      running: true,
      runningActivityAt: NOW - 1_000,
    });

    expect(getThreadRecencyTimestamp(longRunning)).toBe(NOW - 60_000);
    expect(getThreadRecencyTimestamp(idleWithStaleField)).toBe(NOW - 10 * HOUR);
    expect(getThreadRecencyTimestamp(archivedWithField)).toBe(NOW - 10 * HOUR);
    expect(
      getThreadRecencyTimestamp(
        makeThread({ id: 'dev-a::older-progress', title: 'Older', running: true, updatedAt: NOW - 1_000, runningActivityAt: NOW - 10_000 }),
      ),
    ).toBe(NOW - 1_000);
    expect(
      getThreadRecencyTimestamp(
        makeThread({ id: 'dev-a::bad-progress', title: 'Bad', running: true, updatedAt: NOW - 2_000, runningActivityAt: Number.NaN }),
      ),
    ).toBe(NOW - 2_000);

    const pool = [newerIdle, longRunning, staleRunning, idleWithStaleField, archivedWithField];
    expect(
      filterThreads(pool, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::long-run', 'dev-a::idle-recent']);

    expect(
      filterThreads(pool, {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '24h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::long-run', 'dev-a::idle-recent', 'dev-a::arch', 'dev-a::idle-old', 'dev-a::stale-run']);

    expect(groupThreadsByProject([newerIdle, longRunning]).map((g) => g.label)).toEqual([
      'long',
      'recent',
    ]);

    const ranges: ReadonlyArray<readonly ['6h' | '12h' | '24h' | '72h', number]> = [
      ['6h', 6 * HOUR],
      ['12h', 12 * HOUR],
      ['24h', 24 * HOUR],
      ['72h', 72 * HOUR],
    ];
    for (const [timeRange, rangeMs] of ranges) {
      const atBoundary = makeThread({
        id: `dev-a::at-${timeRange}`,
        title: `At ${timeRange}`,
        running: true,
        updatedAt: NOW - 96 * HOUR,
        runningActivityAt: NOW - rangeMs,
      });
      const pastBoundary = makeThread({
        id: `dev-a::past-${timeRange}`,
        title: `Past ${timeRange}`,
        running: true,
        updatedAt: NOW - 96 * HOUR,
        runningActivityAt: NOW - rangeMs - 1,
      });
      expect(
        filterThreads([atBoundary, pastBoundary], {
          statusFilter: 'all',
          filters: { ...DEFAULT_THREAD_FILTERS, timeRange },
          searchQuery: '',
          now: NOW,
        }).map((t) => t.id),
      ).toEqual([`dev-a::at-${timeRange}`]);
    }
  });

  it('folds active online Orca worker running progress into Lead recency and ignores offline running threads', () => {
    const offlineRunning = inProject('dev-a::offline-run', '/w/offline', NOW - 10 * HOUR, {
      executorOnline: false,
      running: true,
      runningActivityAt: NOW - 5_000,
    });
    expect(getThreadRecencyTimestamp(offlineRunning)).toBe(NOW - 10 * HOUR);

    const idleLead = inProject('dev-a::lead-1', '/w/orca', NOW - 10 * HOUR, {
      orcaRole: 'lead',
      running: false,
    });
    const recentIdle = inProject('dev-a::recent-idle', '/w/recent', NOW - 5 * 60_000, {
      running: false,
    });
    const activeWorker = inProject('dev-a::worker-1', '/w/orca', NOW - 9 * HOUR, {
      orcaRole: 'worker',
      orcaLeadSessionId: 'lead-1',
      running: true,
      runningActivityAt: NOW - 30_000,
    });
    const offlineWorker = inProject('dev-b::worker-2', '/w/orca', NOW - 9 * HOUR, {
      executorId: 'dev-b',
      executorOnline: false,
      orcaRole: 'worker',
      running: true,
      runningActivityAt: NOW - 1_000,
    });
    const projectedLead = attachOrcaWorkers(idleLead, [activeWorker, offlineWorker]);
    expect(projectedLead.updatedAt).toBe(NOW - 10 * HOUR);
    expect(getThreadRecencyTimestamp(projectedLead)).toBe(NOW - 30_000);
    expect(
      filterThreads([recentIdle, projectedLead, offlineRunning], {
        statusFilter: 'all',
        filters: { ...DEFAULT_THREAD_FILTERS, timeRange: '6h' },
        searchQuery: '',
        now: NOW,
      }).map((t) => t.id),
    ).toEqual(['dev-a::lead-1', 'dev-a::recent-idle']);

    const leadWithIdleWorkers = attachOrcaWorkers(idleLead, [
      { ...activeWorker, running: false },
      offlineWorker,
    ]);
    expect(getThreadRecencyTimestamp(leadWithIdleWorkers)).toBe(NOW - 10 * HOUR);

    const archivedLeadWithRunningWorker = attachOrcaWorkers(
      { ...idleLead, status: 'archived' },
      [activeWorker],
    );
    expect(getThreadRecencyTimestamp(archivedLeadWithRunningWorker)).toBe(NOW - 10 * HOUR);
  });
});

describe('automatic runs in the background', () => {
  const autoRun = makeThread({
    id: 'dev-a::auto',
    title: 'Auto',
    workingDir: '/w/auto',
    projectDir: '/w/auto',
    updatedAt: NOW - 80 * HOUR,
    running: true,
    runningActivityAt: NOW - 1_000,
    autoRunStartedAtMs: NOW - 60_000,
  });
  const recent = makeThread({
    id: 'dev-a::recent',
    title: 'Recent',
    workingDir: '/w/recent',
    projectDir: '/w/recent',
    updatedAt: NOW - HOUR,
  });
  const idle = { ...autoRun, running: false };
  const list = (thread: UnifiedThread, statusFilter: 'all' | 'running' = 'all', timeRange: '6h' | 'all' = 'all') =>
    filterThreads([thread, recent], {
      statusFilter,
      filters: { ...DEFAULT_THREAD_FILTERS, timeRange },
      searchQuery: '',
      now: NOW,
    }).map((t) => t.id);

  it('keeps the row, its age and its project group in place while still listing it as running', () => {
    expect(getThreadRecencyTimestamp(autoRun)).toBe(getThreadRecencyTimestamp(idle));
    expect(list(autoRun)).toEqual(list(idle));
    expect(groupThreadsByProject([autoRun, recent]).map((g) => g.label)).toEqual(['recent', 'auto']);
    expect(list(autoRun, 'running')).toEqual(['dev-a::auto']);
    expect(buildHomeDesk([autoRun, recent]).running).toEqual([autoRun]);
  });

  it('keeps a running task inside a time range without moving it up', () => {
    expect(list(autoRun, 'all', '6h')).toEqual(['dev-a::recent', 'dev-a::auto']);
    expect(list(autoRun, 'running', '6h')).toEqual(['dev-a::auto']);
    expect(list(idle, 'all', '6h')).toEqual(['dev-a::recent']);
    expect(list({ ...autoRun, runningActivityAt: undefined }, 'running', '6h')).toEqual(['dev-a::auto']);
    expect(getThreadLatestActivityAt(autoRun)).toBe(NOW - 1_000);
  });

  it('floats user turns, older hosts, runs right after a delivery, and follow-ups sent during the run', () => {
    const floated = ['dev-a::auto', 'dev-a::recent'];
    expect(list({ ...autoRun, autoRunStartedAtMs: undefined })).toEqual(floated);
    expect(list({ ...autoRun, userSendAt: new Date(NOW - 30_000).toISOString() })).toEqual(floated);
    expect(list({ ...autoRun, updatedAt: NOW - 30_000 })).toEqual(floated);
    const minute = 60_000;
    const delivered = NOW - 2 * HOUR;
    expect(list({ ...autoRun, updatedAt: delivered, autoRunStartedAtMs: delivered + 11 * minute })).toEqual(floated);
    expect(list({ ...autoRun, updatedAt: delivered, autoRunStartedAtMs: delivered + 11 * minute + 1 })).toEqual([
      'dev-a::recent',
      'dev-a::auto',
    ]);
  });

  it('keeps an Orca lead up while it or one of its workers runs', () => {
    expect(list({ ...autoRun, orcaRole: 'lead' })).toEqual(['dev-a::auto', 'dev-a::recent']);
    const lead = attachOrcaWorkers({ ...idle, orcaRole: 'lead' }, [
      { ...autoRun, id: 'dev-a::worker', orcaRole: 'worker' },
    ]);
    expect(getThreadRecencyTimestamp(lead)).toBe(NOW - 1_000);
  });

  it('matches macOS NFD project paths with NFC, NFD, literal NFD prefix, and ASCII queries', () => {
    const nfdDir = '/Users/dev/café'.normalize('NFD');
    const nfdResume = 'résumé'.normalize('NFD');
    const nfdThread = makeThread({
      id: 'dev-a::nfd',
      title: `Notes ${nfdResume}`,
      workingDir: nfdDir,
      projectDir: nfdDir,
      projectName: 'café'.normalize('NFD'),
    });
    const search = (searchQuery: string) =>
      filterThreads([nfdThread, recent], {
        statusFilter: 'all',
        filters: DEFAULT_THREAD_FILTERS,
        searchQuery,
        now: NOW,
      }).map((t) => t.id);
    expect(search('café'.normalize('NFC'))).toEqual(['dev-a::nfd']);
    expect(search('cafe')).toEqual(['dev-a::nfd']);
    expect(search('café'.normalize('NFD'))).toEqual(['dev-a::nfd']);
    expect(search(nfdResume.slice(0, -1))).toEqual(['dev-a::nfd']);
  });
});
