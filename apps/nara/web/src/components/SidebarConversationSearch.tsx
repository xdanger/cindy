import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  Archive,
  ChevronRight,
  SlidersHorizontal,
} from 'lucide-react';
import {
  conversationSearchResultKey,
  conversationSearchTitle,
  parseConversationSearchQuery,
  type ConversationSearchContentHit,
  type ConversationSearchLastActivityFilter,
  type ConversationSearchResultItem,
  type ConversationSearchSortBy,
  type ConversationSearchStatusFilter,
} from '@cindy/maker-shared/conversation-search';
import { api } from '../api';
import {
  buildHighlightSegments,
  buildSearchProjectResolver,
  deriveSearchSessionProjectLabel,
  findQueryMatchIndices,
  loadConversationSearchSortBy,
  parseSnippetMarkup,
  saveConversationSearchSortBy,
  searchConversationsAcrossRunners,
  type ConversationSearchFanoutResult,
} from '../conversationSearch';
import { useI18n, type MessageKey } from '../i18n';
import { isImeComposing } from '../ime';
import { formatNaraUrl } from '../router';
import { formatRelativeScheduleTime } from '../schedules';
import { NO_PROJECT_KEY, listProjectFacets } from '../threadFilters';
import { makeThreadKey } from '../threadKey';
import type { RunnerDevice, UnifiedThread } from '../types';
import { ThreadCrystal } from './ThreadCrystal';
import { useDismissableLayer } from './useDismissableLayer';

export interface SearchResultNavigationTarget {
  threadId: string;
  statusMode: 'active' | 'archived';
  hash?: string;
}

export interface SidebarConversationSearchProps {
  query: string;
  authScopeKey?: string;
  runners: readonly RunnerDevice[];
  threads: readonly UnifiedThread[];
  statusMode: 'active' | 'archived';
  selectedThreadId: string | null;
  onSelectResult: (target: SearchResultNavigationTarget) => void;
  onEscapeFromList?: () => void;
  resultsListRef?: RefObject<HTMLDivElement | null>;
  onFirstResultChange?: (first: SearchResultNavigationTarget | null) => void;
}

const SEARCH_DEBOUNCE_MS = 250;
const INITIAL_VISIBLE_HITS = 2;

const SORT_OPTIONS: readonly { value: ConversationSearchSortBy; labelKey: MessageKey }[] = [
  { value: 'relevance', labelKey: 'search.sort.relevance' },
  { value: 'activityDesc', labelKey: 'search.sort.activityDesc' },
  { value: 'activityAsc', labelKey: 'search.sort.activityAsc' },
];

const STATUS_OPTIONS: readonly { value: ConversationSearchStatusFilter; labelKey: MessageKey }[] = [
  { value: 'all', labelKey: 'search.statusAll' },
  { value: 'active', labelKey: 'search.statusActive' },
  { value: 'archived', labelKey: 'search.statusArchived' },
];

const LAST_ACTIVITY_OPTIONS: readonly {
  value: ConversationSearchLastActivityFilter;
  labelKey: MessageKey;
}[] = [
  { value: 'all', labelKey: 'search.lastActivity.all' },
  { value: '1d', labelKey: 'search.lastActivity.1d' },
  { value: '3d', labelKey: 'search.lastActivity.3d' },
  { value: '7d', labelKey: 'search.lastActivity.7d' },
  { value: '30d', labelKey: 'search.lastActivity.30d' },
];

function isModifiedLinkClick(event: ReactMouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

function renderHighlightedTitle(
  title: string,
  indices: readonly number[],
  query: string,
): ReactNode {
  const resolvedIndices = indices.length > 0 ? indices : findQueryMatchIndices(title, query);
  const segments = buildHighlightSegments(title, resolvedIndices);
  if (segments.length <= 1 && !segments[0]?.matched) return title;
  return segments.map((seg, idx) =>
    seg.matched ? (
      <mark key={idx} className="nara-search-mark">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

function renderHitSnippet(hit: ConversationSearchContentHit, query: string): ReactNode {
  const marked = parseSnippetMarkup(hit.snippet);
  if (marked && marked.length > 0) {
    return marked.map((seg, idx) =>
      seg.matched ? (
        <mark key={idx} className="nara-search-mark">
          {seg.text}
        </mark>
      ) : (
        <span key={idx}>{seg.text}</span>
      ),
    );
  }
  const preview = hit.preview || hit.snippet || '';
  const segments = buildHighlightSegments(preview, findQueryMatchIndices(preview, query));
  return segments.map((seg, idx) =>
    seg.matched ? (
      <mark key={idx} className="nara-search-mark">
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

function buildResultTarget(
  item: ConversationSearchResultItem,
  hit?: ConversationSearchContentHit | null,
): SearchResultNavigationTarget | null {
  const deviceId = item.session.deviceLinkDeviceId;
  if (!deviceId) return null;
  const threadId = makeThreadKey(deviceId, item.session.id);
  const statusMode: 'active' | 'archived' =
    item.session.status === 'archived' ? 'archived' : 'active';
  const anchorId = hit?.messageClientId || hit?.messageId;
  return {
    threadId,
    statusMode,
    ...(anchorId ? { hash: `#msg=${encodeURIComponent(anchorId)}` } : {}),
  };
}

function buildTargetHref(target: SearchResultNavigationTarget): string {
  const path = formatNaraUrl({
    kind: 'threads',
    statusMode: target.statusMode,
    threadId: target.threadId,
  });
  return target.hash ? `${path}${target.hash}` : path;
}

export function focusFirstConversationSearchItem(container: HTMLElement | null): boolean {
  if (!container) return false;
  const first = container.querySelector<HTMLElement>('[data-search-nav-item="true"]');
  if (!first) return false;
  first.focus();
  return true;
}

export function SidebarConversationSearch({
  query,
  authScopeKey = '',
  runners,
  threads,
  statusMode,
  selectedThreadId,
  onSelectResult,
  onEscapeFromList,
  resultsListRef,
  onFirstResultChange,
}: SidebarConversationSearchProps) {
  const { t, tp } = useI18n();
  const translateTime = useCallback(
    (key: string, params?: Record<string, string | number>) => t(key as MessageKey, params),
    [t],
  );
  const [sortBy, setSortByState] = useState<ConversationSearchSortBy>(loadConversationSearchSortBy);
  const [matchAll, setMatchAll] = useState(false);
  const [statusFilter, setStatusFilter] = useState<ConversationSearchStatusFilter>('all');
  const [lastActivityFilter, setLastActivityFilter] =
    useState<ConversationSearchLastActivityFilter>('all');
  const [projectFilter, setProjectFilter] = useState<string>('all');
  const [menuOpen, setMenuOpen] = useState(false);
  const [openSubmenu, setOpenSubmenu] = useState<
    'sort' | 'match' | 'status' | 'project' | 'activity' | null
  >(null);
  const [expandedHitsByKey, setExpandedHitsByKey] = useState<Record<string, boolean>>({});
  const [searchStatus, setSearchStatus] = useState<'idle' | 'searching' | 'done' | 'error'>('idle');
  const [fanout, setFanout] = useState<ConversationSearchFanoutResult | null>(null);

  const filterWrapRef = useRef<HTMLDivElement | null>(null);
  const requestSeqRef = useRef(0);

  const setSortBy = useCallback((next: ConversationSearchSortBy) => {
    setSortByState(next);
    saveConversationSearchSortBy(next);
  }, []);

  useDismissableLayer({
    enabled: menuOpen,
    refs: [filterWrapRef],
    ignoreDefaultPrevented: true,
    onDismiss: () => {
      setMenuOpen(false);
      setOpenSubmenu(null);
    },
  });

  const mergedCachedThreads = useMemo(() => {
    const otherMode: 'active' | 'archived' = statusMode === 'active' ? 'archived' : 'active';
    const otherThreads = api.getCachedThreads(otherMode)?.threads ?? [];
    const byId = new Map<string, UnifiedThread>();
    for (const th of threads) byId.set(th.id, th);
    for (const th of otherThreads) {
      if (!byId.has(th.id)) byId.set(th.id, th);
    }
    return [...byId.values()];
  }, [statusMode, threads]);

  const projectFacets = useMemo(
    () => listProjectFacets(mergedCachedThreads, { includeArchivedWorkers: true }),
    [mergedCachedThreads],
  );
  const projectResolver = useMemo(
    () => buildSearchProjectResolver(mergedCachedThreads),
    [mergedCachedThreads],
  );

  const trimmed = query.trim();
  const effectiveMatchAll = matchAll || parseConversationSearchQuery(trimmed).all;
  const unnamedLabel = t('thread.untitled');
  const hasOnlineRunner = useMemo(
    () => runners.some((r) => r.online && r.remoteControlEnabled),
    [runners],
  );

  const runnersRef = useRef(runners);
  runnersRef.current = runners;
  const cachedThreadsRef = useRef(mergedCachedThreads);
  cachedThreadsRef.current = mergedCachedThreads;

  const runnerOnlineKey = useMemo(
    () =>
      runners
        .map((r) => `${r.deviceId}:${r.online && r.remoteControlEnabled ? 1 : 0}`)
        .sort()
        .join('|'),
    [runners],
  );

  const runnerStructuralKeys = useMemo(() => {
    const byRunner = new Map<string, string[]>();
    for (const th of mergedCachedThreads) {
      const entry = `${th.id}\0${th.title}\0${th.status}\0${th.projectName ?? ''}\0${th.projectDir ?? ''}\0${th.workingDir ?? ''}\0${th.orcaRole ?? ''}`;
      const list = byRunner.get(th.executorId);
      if (list) list.push(entry);
      else byRunner.set(th.executorId, [entry]);
    }
    const keys = new Map<string, string>();
    for (const [deviceId, entries] of byRunner) {
      keys.set(deviceId, entries.sort().join('\n'));
    }
    return keys;
  }, [mergedCachedThreads]);

  const structuralMutationKey = useMemo(
    () =>
      [...runnerStructuralKeys.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([deviceId, val]) => `${deviceId}\u0001${val}`)
        .join('\u0002'),
    [runnerStructuralKeys],
  );

  const cachedSnapshotKey = useMemo(
    () =>
      mergedCachedThreads
        .map(
          (th) =>
            `${th.id}\0${th.title}\0${th.status}\0${th.projectName ?? ''}\0${th.projectDir ?? ''}\0${th.workingDir ?? ''}\0${th.preview ?? ''}\0${th.orcaRole ?? ''}\0${th.updatedAt}`,
        )
        .sort()
        .join('\n'),
    [mergedCachedThreads],
  );

  const querySignature = `${authScopeKey}\0${trimmed}\0${effectiveMatchAll ? 1 : 0}\0${statusFilter}\0${lastActivityFilter}\0${projectFilter}\0${sortBy}\0${unnamedLabel}\0${runnerOnlineKey}`;
  const lastQuerySignatureRef = useRef<string | null>(null);
  const prevRunnerStructuralKeysRef = useRef<Map<string, string>>(new Map());
  const remoteCacheRef = useRef<{
    signature: string;
    responses: Map<string, Promise<Awaited<ReturnType<typeof api.searchRunnerConversations>>>>;
  }>({ signature: '', responses: new Map() });
  const hasFallbackCandidate =
    !hasOnlineRunner ||
    runners.some((r) => !(r.online && r.remoteControlEnabled)) ||
    (fanout?.fallbackRunnerCount ?? 0) > 0;
  const effectiveCachedKey = hasFallbackCandidate ? cachedSnapshotKey : '';

  useEffect(() => {
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    const queryChanged = lastQuerySignatureRef.current !== querySignature;
    lastQuerySignatureRef.current = querySignature;

    const prevStructural = prevRunnerStructuralKeysRef.current;
    prevRunnerStructuralKeysRef.current = runnerStructuralKeys;

    if (remoteCacheRef.current.signature !== querySignature) {
      remoteCacheRef.current = { signature: querySignature, responses: new Map() };
    } else {
      const allDeviceIds = new Set([...prevStructural.keys(), ...runnerStructuralKeys.keys()]);
      for (const deviceId of allDeviceIds) {
        if (prevStructural.get(deviceId) !== runnerStructuralKeys.get(deviceId)) {
          remoteCacheRef.current.responses.delete(deviceId);
        }
      }
    }

    if (!trimmed) {
      setFanout(null);
      onFirstResultChange?.(null);
      setSearchStatus('idle');
      return;
    }

    if (queryChanged) {
      setFanout(null);
      onFirstResultChange?.(null);
      setSearchStatus('searching');
    }

    const delayMs = queryChanged && hasOnlineRunner ? SEARCH_DEBOUNCE_MS : 0;
    const activeCache = remoteCacheRef.current.responses;
    const cachedSearchRunner: typeof api.searchRunnerConversations = (deviceId, req) => {
      const existing = activeCache.get(deviceId);
      if (existing) return existing;
      const promise = api.searchRunnerConversations(deviceId, req);
      activeCache.set(deviceId, promise);
      return promise;
    };

    const timer = window.setTimeout(() => {
      if (seq !== requestSeqRef.current) return;
      void searchConversationsAcrossRunners({
        query: trimmed,
        matchAll: effectiveMatchAll,
        status: statusFilter,
        lastActivity: lastActivityFilter,
        project: projectFilter,
        sortBy,
        unnamedLabel,
        runners: runnersRef.current,
        cachedThreads: cachedThreadsRef.current,
        searchRunner: cachedSearchRunner,
      })
        .then((next) => {
          if (seq !== requestSeqRef.current) return;
          setFanout(next);
          setSearchStatus('done');
        })
        .catch(() => {
          if (seq !== requestSeqRef.current) return;
          setFanout(null);
          setSearchStatus('error');
        });
    }, delayMs);

    return () => {
      requestSeqRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [
    querySignature,
    structuralMutationKey,
    effectiveCachedKey,
    runnerStructuralKeys,
    trimmed,
    effectiveMatchAll,
    statusFilter,
    lastActivityFilter,
    projectFilter,
    sortBy,
    unnamedLabel,
    hasOnlineRunner,
    onFirstResultChange,
  ]);

  const results = searchStatus === 'done' ? (fanout?.response.results ?? []) : [];

  useEffect(() => {
    if (!onFirstResultChange) return;
    if (searchStatus !== 'done') {
      onFirstResultChange(null);
      return;
    }
    const first = results[0];
    if (!first) {
      onFirstResultChange(null);
      return;
    }
    const target = buildResultTarget(first, first.contentHit);
    onFirstResultChange(target);
  }, [onFirstResultChange, results, searchStatus]);

  const activeFilterCount =
    Number(matchAll) +
    Number(statusFilter !== 'all') +
    Number(lastActivityFilter !== 'all') +
    Number(projectFilter !== 'all') +
    Number(sortBy !== 'relevance');

  const resetFilters = useCallback(() => {
    setMatchAll(false);
    setStatusFilter('all');
    setLastActivityFilter('all');
    setProjectFilter('all');
    setSortBy('relevance');
    setMenuOpen(false);
    setOpenSubmenu(null);
  }, [setSortBy]);

  const currentSortLabel = t(
    SORT_OPTIONS.find((opt) => opt.value === sortBy)?.labelKey ?? 'search.sort.relevance',
  );
  const currentStatusLabel = t(
    STATUS_OPTIONS.find((opt) => opt.value === statusFilter)?.labelKey ?? 'search.statusAll',
  );
  const currentActivityLabel = t(
    LAST_ACTIVITY_OPTIONS.find((opt) => opt.value === lastActivityFilter)?.labelKey ??
      'search.lastActivity.all',
  );
  const currentProjectLabel =
    projectFilter === 'all'
      ? t('threads.filter.allProjects')
      : projectFilter === NO_PROJECT_KEY
        ? t('threads.filter.noProject')
        : (projectFacets.find((p) => p.key === projectFilter)?.label ?? projectFilter);

  const handleListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onEscapeFromList?.();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const container = event.currentTarget;
    const items = Array.from(
      container.querySelectorAll<HTMLElement>('[data-search-nav-item="true"]'),
    );
    if (items.length === 0) return;
    const activeEl = document.activeElement as HTMLElement | null;
    const curIndex = activeEl ? items.indexOf(activeEl) : -1;
    const dir = event.key === 'ArrowDown' ? 1 : -1;
    const nextIndex =
      curIndex < 0 ? (dir > 0 ? 0 : items.length - 1) : (curIndex + dir + items.length) % items.length;
    event.preventDefault();
    items[nextIndex]?.focus();
  };

  return (
    <>
      <div className="nara-status-strip nara-search-controls-strip">
        <div className="nara-search-controls-meta">
          {searchStatus === 'searching' ? (
            <span className="nara-search-status-text">
              <span className="nara-search-pulse" aria-hidden="true" />
              <span>{t('search.searching')}</span>
            </span>
          ) : searchStatus === 'done' ? (
            <>
              <span className="nara-search-status-text">
                {tp(results.length, 'search.resultCountOne', 'search.resultCount', {
                  count: results.length,
                })}
              </span>
              {(fanout?.fallbackRunnerCount ?? 0) > 0 && (
                <span
                  className="nara-search-fallback-pill"
                  title={t('search.offlineFallbackTitle')}
                >
                  {t('search.offlineFallback')}
                </span>
              )}
            </>
          ) : null}
        </div>

        <div ref={filterWrapRef} className="nara-filter-wrap">
          <button
            type="button"
            className={`nara-filter-trigger ${menuOpen ? 'open' : ''} ${activeFilterCount > 0 ? 'has-active' : ''}`}
            onClick={() => {
              setMenuOpen((prev) => !prev);
              setOpenSubmenu(null);
            }}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            title={t('search.filterTitle')}
            aria-label={t('search.filterTitle')}
          >
            <SlidersHorizontal size={14} />
            {activeFilterCount > 0 && <span className="nara-filter-badge">{activeFilterCount}</span>}
          </button>

          {menuOpen && (
            <div className="nara-filter-menu" role="menu" aria-label={t('search.filterTitle')}>
              <div className="nara-filter-row-wrap" onMouseEnter={() => setOpenSubmenu('sort')}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSubmenu === 'sort'}
                  className={`nara-filter-row ${openSubmenu === 'sort' ? 'active' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'sort' ? null : 'sort'))}
                >
                  <span className="nara-filter-row-label">{t('search.sort')}</span>
                  <span className="nara-filter-row-value">
                    <span>{currentSortLabel}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>
                {openSubmenu === 'sort' && (
                  <div className="nara-filter-submenu" role="menu" aria-label={t('search.sort')}>
                    {SORT_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={sortBy === opt.value}
                        className="nara-filter-sub-row"
                        onClick={() => {
                          setSortBy(opt.value);
                          setMenuOpen(false);
                          setOpenSubmenu(null);
                        }}
                      >
                        <span className="nara-filter-radio-slot">
                          {sortBy === opt.value && <span className="nara-filter-radio-dot" />}
                        </span>
                        <span className="nara-filter-sub-text">{t(opt.labelKey)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="nara-filter-row-wrap" onMouseEnter={() => setOpenSubmenu('match')}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSubmenu === 'match'}
                  className={`nara-filter-row ${openSubmenu === 'match' ? 'active' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'match' ? null : 'match'))}
                >
                  <span className="nara-filter-row-label">{t('search.match')}</span>
                  <span className="nara-filter-row-value">
                    <span>{effectiveMatchAll ? t('search.matchAll') : t('search.matchAny')}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>
                {openSubmenu === 'match' && (
                  <div className="nara-filter-submenu" role="menu" aria-label={t('search.match')}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={!effectiveMatchAll}
                      className="nara-filter-sub-row"
                      onClick={() => {
                        setMatchAll(false);
                        setMenuOpen(false);
                        setOpenSubmenu(null);
                      }}
                    >
                      <span className="nara-filter-radio-slot">
                        {!effectiveMatchAll && <span className="nara-filter-radio-dot" />}
                      </span>
                      <span className="nara-filter-sub-text">{t('search.matchAny')}</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={effectiveMatchAll}
                      className="nara-filter-sub-row"
                      onClick={() => {
                        setMatchAll(true);
                        setMenuOpen(false);
                        setOpenSubmenu(null);
                      }}
                    >
                      <span className="nara-filter-radio-slot">
                        {effectiveMatchAll && <span className="nara-filter-radio-dot" />}
                      </span>
                      <span className="nara-filter-sub-text">{t('search.matchAll')}</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="nara-filter-row-wrap" onMouseEnter={() => setOpenSubmenu('status')}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSubmenu === 'status'}
                  className={`nara-filter-row ${openSubmenu === 'status' ? 'active' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'status' ? null : 'status'))}
                >
                  <span className="nara-filter-row-label">{t('search.status')}</span>
                  <span className="nara-filter-row-value">
                    <span>{currentStatusLabel}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>
                {openSubmenu === 'status' && (
                  <div className="nara-filter-submenu" role="menu" aria-label={t('search.status')}>
                    {STATUS_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={statusFilter === opt.value}
                        className="nara-filter-sub-row"
                        onClick={() => {
                          setStatusFilter(opt.value);
                          setMenuOpen(false);
                          setOpenSubmenu(null);
                        }}
                      >
                        <span className="nara-filter-radio-slot">
                          {statusFilter === opt.value && <span className="nara-filter-radio-dot" />}
                        </span>
                        <span className="nara-filter-sub-text">{t(opt.labelKey)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="nara-filter-row-wrap" onMouseEnter={() => setOpenSubmenu('project')}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSubmenu === 'project'}
                  className={`nara-filter-row ${openSubmenu === 'project' ? 'active' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'project' ? null : 'project'))}
                >
                  <span className="nara-filter-row-label">{t('threads.filter.project')}</span>
                  <span className="nara-filter-row-value">
                    <span>{currentProjectLabel}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>
                {openSubmenu === 'project' && (
                  <div
                    className="nara-filter-submenu nara-filter-submenu-scroll"
                    role="menu"
                    aria-label={t('threads.filter.project')}
                  >
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={projectFilter === 'all'}
                      className="nara-filter-sub-row"
                      onClick={() => {
                        setProjectFilter('all');
                        setMenuOpen(false);
                        setOpenSubmenu(null);
                      }}
                    >
                      <span className="nara-filter-radio-slot">
                        {projectFilter === 'all' && <span className="nara-filter-radio-dot" />}
                      </span>
                      <span className="nara-filter-sub-text">{t('threads.filter.allProjects')}</span>
                    </button>
                    {projectFacets.length > 0 && <div className="nara-filter-divider" />}
                    {projectFacets.map((proj) => (
                      <button
                        key={proj.key}
                        type="button"
                        role="menuitemradio"
                        aria-checked={projectFilter === proj.key}
                        className="nara-filter-sub-row"
                        onClick={() => {
                          setProjectFilter(proj.key);
                          setMenuOpen(false);
                          setOpenSubmenu(null);
                        }}
                      >
                        <span className="nara-filter-radio-slot">
                          {projectFilter === proj.key && <span className="nara-filter-radio-dot" />}
                        </span>
                        <span className="nara-filter-sub-text">
                          {proj.key === NO_PROJECT_KEY ? t('threads.filter.noProject') : proj.label}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="nara-filter-row-wrap" onMouseEnter={() => setOpenSubmenu('activity')}>
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={openSubmenu === 'activity'}
                  className={`nara-filter-row ${openSubmenu === 'activity' ? 'active' : ''}`}
                  onClick={() => setOpenSubmenu((cur) => (cur === 'activity' ? null : 'activity'))}
                >
                  <span className="nara-filter-row-label">{t('search.lastActivity')}</span>
                  <span className="nara-filter-row-value">
                    <span>{currentActivityLabel}</span>
                    <ChevronRight size={13} />
                  </span>
                </button>
                {openSubmenu === 'activity' && (
                  <div
                    className="nara-filter-submenu"
                    role="menu"
                    aria-label={t('search.lastActivity')}
                  >
                    {LAST_ACTIVITY_OPTIONS.map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        role="menuitemradio"
                        aria-checked={lastActivityFilter === opt.value}
                        className="nara-filter-sub-row"
                        onClick={() => {
                          setLastActivityFilter(opt.value);
                          setMenuOpen(false);
                          setOpenSubmenu(null);
                        }}
                      >
                        <span className="nara-filter-radio-slot">
                          {lastActivityFilter === opt.value && (
                            <span className="nara-filter-radio-dot" />
                          )}
                        </span>
                        <span className="nara-filter-sub-text">{t(opt.labelKey)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {activeFilterCount > 0 && (
                <>
                  <div className="nara-filter-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className="nara-filter-row nara-filter-clear-row"
                    onMouseEnter={() => setOpenSubmenu(null)}
                    onClick={resetFilters}
                  >
                    <span className="nara-filter-row-label">{t('search.resetFilters')}</span>
                  </button>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div
        ref={resultsListRef}
        className="nara-thread-list nara-search-results-list"
        role="list"
        data-testid="sidebar-conversation-search-results"
        onKeyDown={handleListKeyDown}
      >
        {searchStatus === 'searching' && !fanout ? (
          <div className="nara-empty-muted nara-search-empty-state">
            <span className="nara-search-pulse" aria-hidden="true" />
            <span>{t('search.searching')}</span>
          </div>
        ) : searchStatus === 'error' ? (
          <div className="nara-empty-muted">{t('search.failed')}</div>
        ) : results.length === 0 ? (
          <div className="nara-empty-muted">
            {fanout?.response.poolCapped ? t('search.partial') : t('search.noResults')}
          </div>
        ) : (
          <>
            {fanout?.response.poolCapped && (
              <div className="nara-search-partial-banner">{t('search.partial')}</div>
            )}
            {results.map((item) => {
              const key = conversationSearchResultKey(item);
              const headerTarget = buildResultTarget(item);
              if (!headerTarget) return null;
              const headerHref = buildTargetHref(headerTarget);
              const displayTitle = conversationSearchTitle(item.session.title, unnamedLabel);
              const isArchived = item.session.status === 'archived';
              const isSelected = selectedThreadId === headerTarget.threadId;
              const projectLabel = deriveSearchSessionProjectLabel(item.session, projectResolver);
              const updatedMs = Date.parse(item.session.updatedAt);
              const timeLabel = Number.isFinite(updatedMs)
                ? (formatRelativeScheduleTime(updatedMs, translateTime) ?? '')
                : '';
              const kindKey: MessageKey =
                item.matchKind === 'both'
                  ? 'search.kind.both'
                  : item.matchKind === 'content'
                    ? 'search.kind.content'
                    : 'search.kind.title';
              const allHits = item.contentHits?.length
                ? item.contentHits
                : item.contentHit
                  ? [item.contentHit]
                  : [];
              const expanded = Boolean(expandedHitsByKey[key]);
              const visibleHits = expanded ? allHits : allHits.slice(0, INITIAL_VISIBLE_HITS);
              const hiddenHitCount = Math.max(0, allHits.length - visibleHits.length);

              return (
                <div
                  key={key}
                  role="listitem"
                  className={`nara-search-card ${isSelected ? 'selected' : ''}`}
                >
                  <a
                    href={headerHref}
                    data-search-nav-item="true"
                    className="nara-search-card-head"
                    onClick={(event) => {
                      if (isModifiedLinkClick(event)) return;
                      event.preventDefault();
                      onSelectResult(headerTarget);
                    }}
                  >
                    <span className="nara-search-card-icon" aria-hidden="true">
                      {isArchived ? <Archive size={14} /> : <ThreadCrystal size={14} />}
                    </span>
                    <span className="nara-search-card-main">
                      <span className="nara-search-card-title">
                        {renderHighlightedTitle(displayTitle, item.titleMatchIndices, trimmed)}
                      </span>
                      <span className="nara-search-card-meta">
                        <span className="nara-search-kind-badge">{t(kindKey)}</span>
                        {projectLabel && <span className="nara-search-meta-part">{projectLabel}</span>}
                        {timeLabel && <span className="nara-search-meta-part">{timeLabel}</span>}
                      </span>
                    </span>
                  </a>

                  {visibleHits.length > 0 && (
                    <div className="nara-search-hits">
                      {visibleHits.map((hit) => {
                        const hitTarget = buildResultTarget(item, hit);
                        if (!hitTarget) return null;
                        const hitHref = buildTargetHref(hitTarget);
                        const hitMs = Date.parse(hit.createdAt);
                        const hitTime = Number.isFinite(hitMs)
                          ? (formatRelativeScheduleTime(hitMs, translateTime) ?? '')
                          : '';
                        return (
                          <a
                            key={hit.messageClientId || hit.messageId}
                            href={hitHref}
                            data-search-nav-item="true"
                            className="nara-search-hit-row"
                            onClick={(event) => {
                              if (isModifiedLinkClick(event)) return;
                              event.preventDefault();
                              onSelectResult(hitTarget);
                            }}
                          >
                            <span className="nara-search-hit-snippet">
                              {renderHitSnippet(hit, trimmed)}
                            </span>
                            {hitTime && <span className="nara-search-hit-time">{hitTime}</span>}
                          </a>
                        );
                      })}
                      {hiddenHitCount > 0 && (
                        <button
                          type="button"
                          className="nara-search-more-hits"
                          onClick={() =>
                            setExpandedHitsByKey((prev) => ({ ...prev, [key]: true }))
                          }
                        >
                          {tp(hiddenHitCount, 'search.moreHitsOne', 'search.moreHits', {
                            count: hiddenHitCount,
                          })}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
    </>
  );
}
