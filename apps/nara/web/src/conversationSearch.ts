import {
  conversationSearchTitle,
  emptyConversationSearchResponse,
  enforceExplicitConversationSearchResponse,
  filterResultsByRequestFilters,
  matchExplicitConversationSearchText,
  mergeConversationSearchFanout,
  parseConversationSearchQuery,
  remoteConversationSearchRequest,
  remoteIndexedSearchIgnoredWorkingDirs,
  setConversationSearchAll,
  stampRemoteSearchResponse,
  type ConversationSearchAgentKind,
  type ConversationSearchContentHit,
  type ConversationSearchLastActivityFilter,
  type ConversationSearchRequest,
  type ConversationSearchResponse,
  type ConversationSearchResultItem,
  type ConversationSearchSortBy,
  type ConversationSearchStatusFilter,
} from '@cindy/maker-shared/conversation-search';
import { normalizeSearchText } from '@cindy/maker-shared/search-text';
import { collapseWorktreeDir, extractProjectBasename } from './net/projectNaming';
import { isOrcaWorkerThread } from './orca';
import { createScopedStore } from './scopedStorage';
import { NO_PROJECT_KEY, deriveThreadProject } from './threadFilters';
import type { RunnerDevice, UnifiedThread } from './types';

export type {
  ConversationSearchContentHit,
  ConversationSearchLastActivityFilter,
  ConversationSearchRequest,
  ConversationSearchResponse,
  ConversationSearchResultItem,
  ConversationSearchSortBy,
  ConversationSearchStatusFilter,
};

export interface SnippetSegment {
  text: string;
  matched: boolean;
}

export interface HighlightSegment {
  text: string;
  matched: boolean;
}

export interface ConversationSearchFiltersState {
  matchAll: boolean;
  status: ConversationSearchStatusFilter;
  lastActivity: ConversationSearchLastActivityFilter;
  project: string;
  sortBy: ConversationSearchSortBy;
}

export interface ConversationSearchFanoutResult {
  response: ConversationSearchResponse;
  fallbackRunnerCount: number;
  totalRunnerCount: number;
  hasOnlineRunner: boolean;
}

export const DEFAULT_CONVERSATION_SEARCH_LIMIT = 24;
export const CONVERSATION_SEARCH_SORT_STORAGE_KEY = 'nara_conversation_search_sort_v1';

const VALID_SORT_BY: ReadonlySet<ConversationSearchSortBy> = new Set([
  'relevance',
  'activityDesc',
  'activityAsc',
]);

function normalizeSortBy(value: unknown): ConversationSearchSortBy {
  return typeof value === 'string' && VALID_SORT_BY.has(value as ConversationSearchSortBy)
    ? (value as ConversationSearchSortBy)
    : 'relevance';
}

const sortByStore = createScopedStore<ConversationSearchSortBy>({
  key: CONVERSATION_SEARCH_SORT_STORAGE_KEY,
  defaultValue: 'relevance',
  decode: normalizeSortBy,
  encode: (value) => (value === 'relevance' ? null : value),
});

export function loadConversationSearchSortBy(): ConversationSearchSortBy {
  return sortByStore.get();
}

export function saveConversationSearchSortBy(sortBy: ConversationSearchSortBy): void {
  sortByStore.set(normalizeSortBy(sortBy));
}

export function buildConversationSearchRequestQuery(rawQuery: string, matchAll: boolean): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) return '';
  const effectiveAll = matchAll || parseConversationSearchQuery(trimmed).all;
  return effectiveAll ? setConversationSearchAll(trimmed, true) : trimmed;
}

export function parseSnippetMarkup(snippet: string | null | undefined): SnippetSegment[] | null {
  if (!snippet) return null;
  const segments: SnippetSegment[] = [];
  const pattern = /<mark>([\s\S]*?)<\/mark>/g;
  let lastIndex = 0;
  let matchedAny = false;
  for (let match = pattern.exec(snippet); match !== null; match = pattern.exec(snippet)) {
    matchedAny = true;
    if (match.index > lastIndex) {
      segments.push({ text: snippet.slice(lastIndex, match.index), matched: false });
    }
    if (match[1]) {
      segments.push({ text: match[1], matched: true });
    }
    lastIndex = match.index + match[0].length;
  }
  if (!matchedAny) return null;
  if (lastIndex < snippet.length) {
    segments.push({ text: snippet.slice(lastIndex), matched: false });
  }
  return segments;
}

export function findTermMatchIndices(text: string, terms: readonly string[]): number[] {
  if (!text || terms.length === 0) return [];
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [];
  const marked = new Set<number>();
  for (const rawTerm of terms) {
    const term = rawTerm.trim().toLowerCase();
    if (!term) continue;
    for (let at = lower.indexOf(term); at !== -1; at = lower.indexOf(term, at + term.length)) {
      for (let i = at; i < at + term.length; i += 1) {
        marked.add(i);
      }
    }
  }
  return [...marked].sort((a, b) => a - b);
}

export function findQueryMatchIndices(text: string, query: string): number[] {
  const parsed = parseConversationSearchQuery(query);
  return findTermMatchIndices(
    text,
    parsed.terms.map((term) => term.text),
  );
}

export function buildHighlightSegments(
  text: string,
  indices: readonly number[],
): HighlightSegment[] {
  if (!text) return [];
  if (indices.length === 0) return [{ text, matched: false }];
  const indexSet = new Set<number>();
  for (const idx of indices) {
    if (idx >= 0 && idx < text.length) indexSet.add(idx);
  }
  if (indexSet.size === 0) return [{ text, matched: false }];
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const matched = indexSet.has(cursor);
    let end = cursor + 1;
    while (end < text.length && indexSet.has(end) === matched) {
      end += 1;
    }
    segments.push({ text: text.slice(cursor, end), matched });
    cursor = end;
  }
  return segments;
}

function toSearchAgentKind(agentKind: UnifiedThread['agentKind']): ConversationSearchAgentKind {
  if (agentKind === 'codex') return 'codex';
  if (agentKind === 'pi') return 'pi';
  if (agentKind === 'acp') return 'acp';
  return 'cc';
}

function normalizeProjectDirKey(dir: string): string {
  const trimmed = dir.trim();
  const collapsed = collapseWorktreeDir(trimmed) ?? trimmed;
  return collapsed.replace(/[\\/]+$/, '').toLowerCase();
}

export interface SearchProjectResolver {
  bySessionKey: Map<string, { key: string; label: string | null }>;
  byRunnerDir: Map<string, { key: string; label: string | null }>;
}

export function buildSearchProjectResolver(
  threads: readonly UnifiedThread[],
): SearchProjectResolver {
  const bySessionKey = new Map<string, { key: string; label: string | null }>();
  const byRunnerDir = new Map<string, { key: string; label: string | null }>();
  for (const th of threads) {
    const project = deriveThreadProject(th);
    const resolved = { key: project.key, label: project.hasProject ? project.label : null };
    bySessionKey.set(`${th.executorId}::${th.sessionId}`, resolved);
    for (const rawDir of [th.projectDir, th.workingDir]) {
      if (!rawDir || !rawDir.trim()) continue;
      const dirKey = `${th.executorId}::${normalizeProjectDirKey(rawDir)}`;
      if (!byRunnerDir.has(dirKey)) {
        byRunnerDir.set(dirKey, resolved);
      }
    }
  }
  return { bySessionKey, byRunnerDir };
}

export function resolveSearchSessionProject(
  session: ConversationSearchResultItem['session'],
  resolver?: SearchProjectResolver,
): { key: string; label: string | null } {
  if (session.workspaceKind === 'dialogue') {
    return { key: NO_PROJECT_KEY, label: null };
  }
  const deviceId = session.deviceLinkDeviceId;
  if (resolver && deviceId) {
    const fromSession = resolver.bySessionKey.get(`${deviceId}::${session.id}`);
    if (fromSession) return fromSession;
    const rawDir = session.taskProjectDir ?? session.projectDir ?? session.workingDir ?? null;
    if (rawDir && rawDir.trim()) {
      const fromDir = resolver.byRunnerDir.get(`${deviceId}::${normalizeProjectDirKey(rawDir)}`);
      if (fromDir) return fromDir;
    }
  }
  const rawDir = session.taskProjectDir ?? session.projectDir ?? session.workingDir ?? null;
  if (!rawDir) return { key: NO_PROJECT_KEY, label: null };
  const collapsed = collapseWorktreeDir(rawDir);
  const base = extractProjectBasename(collapsed) ?? null;
  return base ? { key: base, label: base } : { key: NO_PROJECT_KEY, label: null };
}

export function deriveSearchSessionProjectLabel(
  session: ConversationSearchResultItem['session'],
  resolver?: SearchProjectResolver,
): string | null {
  return resolveSearchSessionProject(session, resolver).label;
}

function filterResultsByProjectKey(
  response: ConversationSearchResponse,
  project: string,
  resolver?: SearchProjectResolver,
  matchedWorkingDirs?: readonly string[] | null,
): ConversationSearchResponse {
  if (!project || project === 'all') return response;
  const normalizedDirs =
    matchedWorkingDirs && matchedWorkingDirs.length > 0
      ? new Set(matchedWorkingDirs.map((dir) => normalizeProjectDirKey(dir)))
      : null;
  return {
    ...response,
    results: response.results.filter((item) => {
      const resolved = resolveSearchSessionProject(item.session, resolver);
      if (resolved.key === project) return true;
      if (normalizedDirs && item.session.workspaceKind !== 'dialogue') {
        const rawDir =
          item.session.taskProjectDir ?? item.session.projectDir ?? item.session.workingDir ?? null;
        if (rawDir && normalizedDirs.has(normalizeProjectDirKey(rawDir))) return true;
      }
      return false;
    }),
  };
}

function collectWorkingDirsForRunnerProject(
  runnerId: string,
  project: string,
  threads: readonly UnifiedThread[],
): string[] | null {
  if (!project || project === 'all' || project === NO_PROJECT_KEY) return null;
  const dirs = new Set<string>();
  for (const th of threads) {
    if (th.executorId !== runnerId) continue;
    if (deriveThreadProject(th).key !== project) continue;
    for (const raw of [th.projectDir, th.workingDir]) {
      if (raw && raw.trim()) dirs.add(raw.trim());
    }
  }
  return dirs.size > 0 ? [...dirs] : null;
}

export function searchCachedThreadsAsConversationResults(
  threads: readonly UnifiedThread[],
  request: ConversationSearchRequest,
  projectFilter?: string,
): ConversationSearchResponse {
  const query = request.query.trim();
  if (!query) return emptyConversationSearchResponse('');
  const parsed = parseConversationSearchQuery(query);
  if (parsed.terms.length === 0) return emptyConversationSearchResponse(query);
  const terms = parsed.terms.map((term) => {
    const rawLower = term.text.toLowerCase();
    return {
      raw: term.text,
      rawLower,
      normalized: normalizeSearchText(rawLower),
    };
  });
  const matchTermsInText = (text: string) => {
    const lower = text.toLowerCase();
    const normalized = normalizeSearchText(lower);
    const sameText = normalized === lower;
    return terms.filter(
      (term) =>
        normalized.includes(term.normalized) ||
        (!sameText && lower.includes(term.normalized)) ||
        (term.rawLower !== term.normalized && lower.includes(term.rawLower)),
    );
  };
  const results: ConversationSearchResultItem[] = [];

  for (const th of threads) {
    if ((isOrcaWorkerThread(th) && th.status !== 'archived') || th.isBuddyThread) continue;
    const project = deriveThreadProject(th);
    if (projectFilter && projectFilter !== 'all' && project.key !== projectFilter) continue;
    const title = conversationSearchTitle(th.title ?? '', request.unnamedLabel);
    const preview = th.preview ?? '';
    const explicitTitleMatch = parsed.explicit
      ? matchExplicitConversationSearchText(title, parsed)
      : null;
    const matchedTitleTerms = matchTermsInText(title);
    const unicodeTitleMatch =
      matchedTitleTerms.length > 0 && (!parsed.all || matchedTitleTerms.length === terms.length)
        ? {
            score: matchedTitleTerms.length,
            indices: findTermMatchIndices(
              title,
              matchedTitleTerms.map((term) => term.raw),
            ),
          }
        : null;
    const titleMatch =
      explicitTitleMatch && (!unicodeTitleMatch || explicitTitleMatch.score >= unicodeTitleMatch.score)
        ? explicitTitleMatch
        : unicodeTitleMatch;

    const secondaryHaystack = `${preview} ${project.hasProject ? project.label : ''} ${th.workingDir ?? ''}`;
    const secondaryMatched =
      (parsed.explicit && Boolean(matchExplicitConversationSearchText(secondaryHaystack, parsed))) ||
      (() => {
        const matched = matchTermsInText(secondaryHaystack);
        return parsed.all ? matched.length === terms.length : matched.length > 0;
      })();

    if (!titleMatch && !secondaryMatched) continue;

    const updatedIso = new Date(th.updatedAt || Date.now()).toISOString();
    const createdIso = new Date(th.createdAt || th.updatedAt || Date.now()).toISOString();
    const userSendIso = th.userSendAt ? new Date(th.userSendAt).toISOString() : null;
    const titleScore = titleMatch ? titleMatch.score * 10 : null;
    const rankScore = (titleScore ?? 0) + (secondaryMatched ? 2 : 0);

    results.push({
      session: {
        id: th.sessionId,
        title: th.title ?? '',
        workingDir: th.workingDir ?? null,
        projectDir: th.projectDir ?? null,
        workspaceKind: th.workspaceKind === 'dialogue' ? 'dialogue' : 'project',
        agentKind: toSearchAgentKind(th.agentKind),
        status: th.status,
        source: th.source ?? null,
        orcaRole: th.orcaRole === 'lead' || th.orcaRole === 'worker' ? th.orcaRole : null,
        parentSessionId: null,
        tags: th.tags,
        userSendAt: userSendIso,
        updatedAt: updatedIso,
        createdAt: createdIso,
        _count: { messages: 0 },
        deviceLinkDeviceId: th.executorId,
        deviceLinkDeviceName: th.executorName,
      },
      matchKind: 'title',
      titleMatchIndices: titleMatch?.indices ?? [],
      titleScore,
      contentHit: null,
      contentHits: [],
      rankScore,
    });
  }

  const filtered = filterResultsByRequestFilters(
    {
      querySyntaxVersion: 1,
      query,
      results,
      vectorUsed: false,
      vectorSkipReason: null,
      poolCapped: false,
    },
    request,
  );
  return mergeConversationSearchFanout(
    [filtered],
    request.limit ?? DEFAULT_CONVERSATION_SEARCH_LIMIT,
    request.sortBy ?? 'relevance',
  );
}

export async function searchConversationsAcrossRunners(params: {
  query: string;
  matchAll: boolean;
  status: ConversationSearchStatusFilter;
  lastActivity: ConversationSearchLastActivityFilter;
  project: string;
  sortBy: ConversationSearchSortBy;
  limit?: number;
  unnamedLabel: string;
  runners: readonly RunnerDevice[];
  cachedThreads: readonly UnifiedThread[];
  searchRunner: (
    deviceId: string,
    request: ConversationSearchRequest,
  ) => Promise<ConversationSearchResponse>;
}): Promise<ConversationSearchFanoutResult> {
  const requestQuery = buildConversationSearchRequestQuery(params.query, params.matchAll);
  const limit = params.limit ?? DEFAULT_CONVERSATION_SEARCH_LIMIT;
  if (!requestQuery) {
    return {
      response: emptyConversationSearchResponse(''),
      fallbackRunnerCount: 0,
      totalRunnerCount: params.runners.length,
      hasOnlineRunner: params.runners.some((r) => r.online && r.remoteControlEnabled),
    };
  }

  const searchRunner = params.searchRunner;
  const cachedByRunner = new Map<string, UnifiedThread[]>();
  for (const th of params.cachedThreads) {
    const list = cachedByRunner.get(th.executorId);
    if (list) list.push(th);
    else cachedByRunner.set(th.executorId, [th]);
  }

  const runnerMap = new Map<string, { deviceId: string; name: string; online: boolean }>();
  for (const runner of params.runners) {
    runnerMap.set(runner.deviceId, {
      deviceId: runner.deviceId,
      name: runner.name,
      online: Boolean(runner.online && runner.remoteControlEnabled),
    });
  }
  for (const [executorId, list] of cachedByRunner) {
    if (!runnerMap.has(executorId)) {
      runnerMap.set(executorId, {
        deviceId: executorId,
        name: list[0]?.executorName ?? executorId,
        online: false,
      });
    }
  }

  const targets = [...runnerMap.values()];
  const hasOnlineRunner = targets.some((target) => target.online);
  const projectResolver = buildSearchProjectResolver(params.cachedThreads);
  let fallbackRunnerCount = 0;

  const pages = await Promise.all(
    targets.map(async (target): Promise<ConversationSearchResponse> => {
      const workingDirs = collectWorkingDirsForRunnerProject(
        target.deviceId,
        params.project,
        params.cachedThreads,
      );
      const baseRequest: ConversationSearchRequest = {
        query: requestQuery,
        limit,
        sortBy: params.sortBy,
        semanticMode: 'keyword',
        unnamedLabel: params.unnamedLabel,
        filters: {
          status: params.status,
          lastActivity: params.lastActivity,
          ...(workingDirs ? { workingDirs } : {}),
        },
      };

      const runCachedFallback = (): ConversationSearchResponse => {
        fallbackRunnerCount += 1;
        return searchCachedThreadsAsConversationResults(
          cachedByRunner.get(target.deviceId) ?? [],
          baseRequest,
          params.project,
        );
      };

      if (!target.online) {
        return runCachedFallback();
      }

      try {
        const remoteReq = remoteConversationSearchRequest(baseRequest);
        const raw = await searchRunner(target.deviceId, remoteReq);
        const enforced = enforceExplicitConversationSearchResponse(raw, baseRequest);
        const stamped = stampRemoteSearchResponse(enforced, {
          deviceId: target.deviceId,
          deviceName: target.name,
        });
        const ignoredWorkingDirs = remoteIndexedSearchIgnoredWorkingDirs(stamped, workingDirs);
        const afterRequestFilters = filterResultsByRequestFilters(stamped, baseRequest);
        const filtered = filterResultsByProjectKey(
          afterRequestFilters,
          params.project,
          projectResolver,
          workingDirs,
        );
        const visibleResults: ConversationSearchResponse = {
          ...filtered,
          results: filtered.results.filter(
            (item) =>
              item.session.status !== 'deleted' &&
              !(item.session.orcaRole === 'worker' && item.session.status !== 'archived'),
          ),
        };
        if (ignoredWorkingDirs && visibleResults.results.length === 0) {
          return runCachedFallback();
        }
        const remoteCap = remoteReq.limit ?? 50;
        const truncatedByNoProjectPostFilter =
          params.project === NO_PROJECT_KEY &&
          (stamped.poolCapped || stamped.results.length >= remoteCap) &&
          filtered.results.length < afterRequestFilters.results.length;
        if (truncatedByNoProjectPostFilter) {
          const cachedNoProject = searchCachedThreadsAsConversationResults(
            cachedByRunner.get(target.deviceId) ?? [],
            baseRequest,
            NO_PROJECT_KEY,
          );
          const combined = mergeConversationSearchFanout(
            [visibleResults, cachedNoProject],
            limit,
            params.sortBy,
          );
          return {
            ...combined,
            poolCapped: true,
          };
        }
        return visibleResults;
      } catch {
        return runCachedFallback();
      }
    }),
  );

  const merged = mergeConversationSearchFanout(pages, limit, params.sortBy);
  return {
    response: { ...merged, query: requestQuery },
    fallbackRunnerCount,
    totalRunnerCount: targets.length,
    hasOnlineRunner,
  };
}
