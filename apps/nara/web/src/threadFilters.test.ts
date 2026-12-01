// Basis: Amp-style Filters (Time Range, Project, Waiting On, Group by Project) organize threads across all runners without runner buckets, always in reverse chronological order.
// Coverage gap: verifies project facet sorting, cross-runner project merging, time-range & waiting-on filtering, flat recency sorting, and recency-ordered project grouping (both across groups and within each group, ignoring pinned).
// Minimal failing input: unsorted threads across runners sharing a project name plus an older pinned thread, a projectless thread, and stale/scheduled threads.
// Tier: unit
import { describe, expect, it } from 'vitest';
import type { UnifiedThread } from './types';
import {
  countWaitingOnFacets,
  DEFAULT_THREAD_FILTERS,
  filterThreads,
  getActiveFilterBadge,
  groupThreadsByProject,
  listProjectFacets,
  NO_PROJECT_KEY,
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
