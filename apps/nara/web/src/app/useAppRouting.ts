import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { api } from '../api';
import { fileTabLine, withFileTabLine, withRememberedFileLine } from '../filePreview';
import { LAST_BUDDY_STORAGE_KEY, pickPrimaryThreadForBuddy } from '../net/buddies';
import {
  formatNaraUrl,
  isOverlayRoute,
  isWorkspaceRoute,
  parseBackgroundWorkspaceUrl,
  parseNaraUrl,
  readCurrentRoute,
  readOverlayHistoryMeta,
  resolveBackgroundWorkspaceRoute,
  resolveBuddyFromRoute,
  resolveDefaultHomeRoute,
  routesEqual,
  scrollToDomFragment,
  writeRouteToHistory,
  type NaraHistoryState,
  type NaraRoute,
  type SettingsSection,
  type StatusTab,
  type WorkspaceRoute,
} from '../router';
import {
  THREAD_CHAT_TAB_ID,
  closeThreadFeatureTab,
  getThreadTabsState,
  loadThreadTabsMap,
  openThreadFeatureTab,
  parseFeatureTabFromId,
  persistThreadTabsEntry,
  resolveActiveThreadTabId,
  selectThreadTab,
  type ThreadFeatureTab,
  type ThreadTabsMap,
} from '../threadTabs';
import type { BuddyProfile, RunnerDevice, UnifiedThread } from '../types';
import { buildBuddyCanonicalStub, synthesizeDeepLinkThread } from './lazyViews';
import type { NavSection } from './types';

export interface UseAppRoutingParams {
  authScopeKey: string;
  authScopeKeyRef: MutableRefObject<string>;
  deepLinkFailedKeyRef: MutableRefObject<Map<string, string>>;
  deepLinkCacheCheckedRef: MutableRefObject<Set<string>>;
  setActiveThreadIdDirect: (threadId: string | null) => void;
  setDeepLinkUnavailableId: Dispatch<SetStateAction<string | null>>;
  setStatusMode: Dispatch<SetStateAction<'active' | 'archived'>>;
  setActiveBuddyId: Dispatch<SetStateAction<string | null>>;
}

export function useAppRouting({
  authScopeKey,
  authScopeKeyRef,
  deepLinkFailedKeyRef,
  deepLinkCacheCheckedRef,
  setActiveThreadIdDirect,
  setDeepLinkUnavailableId,
  setStatusMode,
  setActiveBuddyId,
}: UseAppRoutingParams) {
  const [route, setRoute] = useState<NaraRoute>(readCurrentRoute);
  const routeRef = useRef<NaraRoute>(route);
  routeRef.current = route;
  const [backgroundRoute, setBackgroundRoute] = useState<WorkspaceRoute>(() => {
    const initial = readCurrentRoute();
    const initialMeta =
      typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
    const restoredBg = initialMeta ? parseBackgroundWorkspaceUrl(initialMeta.backgroundUrl) : null;
    return resolveBackgroundWorkspaceRoute(initial, restoredBg);
  });
  const backgroundRouteRef = useRef<WorkspaceRoute>(backgroundRoute);
  backgroundRouteRef.current = backgroundRoute;

  const [threadTabsByThread, setThreadTabsByThread] = useState<ThreadTabsMap>({});
  const threadTabsRef = useRef<ThreadTabsMap>(threadTabsByThread);
  threadTabsRef.current = threadTabsByThread;

  const isOverlayOpen = isOverlayRoute(route);
  const navSection: NavSection =
    route.kind === 'buddy'
      ? 'buddy'
      : route.kind === 'automations'
        ? 'automations'
        : route.kind === 'projects'
          ? 'projects'
          : route.kind === 'status'
            ? 'status'
            : route.kind === 'settings'
              ? 'settings'
              : route.kind === 'usage'
                ? 'usage'
                : 'threads';
  const statusTab: StatusTab = route.kind === 'status' ? route.tab : 'devices';
  const settingsSection: SettingsSection = route.kind === 'settings' ? route.section : 'general';

  const updateThreadTabs = useCallback(
    (threadId: string, updater: (prev: ThreadTabsMap) => ThreadTabsMap) => {
      const prev = threadTabsRef.current;
      const next = updater(prev);
      if (next === prev) return next;
      threadTabsRef.current = next;
      setThreadTabsByThread(next);
      const scope = authScopeKeyRef.current;
      if (scope) {
        persistThreadTabsEntry(scope, threadId, next[threadId]);
      }
      return next;
    },
    [authScopeKeyRef],
  );

  useEffect(() => {
    const loaded = authScopeKey ? loadThreadTabsMap(authScopeKey) : {};
    setThreadTabsByThread(loaded);
  }, [authScopeKey]);

  const navigate = useCallback(
    (
      requested: NaraRoute,
      replace = false,
      opts?: { preserveHash?: boolean; hash?: string; exactLine?: boolean },
    ) => {
      const next = opts?.exactLine
        ? requested
        : withRememberedFileLine(requested, threadTabsRef.current);
      const prevRoute = routeRef.current;
      routeRef.current = next;
      let effectiveReplace = replace;
      let historyState: NaraHistoryState | null | undefined;
      if (isWorkspaceRoute(next)) {
        backgroundRouteRef.current = next;
        setBackgroundRoute((prev) => (routesEqual(prev, next) ? prev : next));
        historyState = null;
      } else if (isOverlayRoute(next)) {
        const existingMeta =
          typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
        const alreadyInOverlay = isOverlayRoute(prevRoute);
        if (alreadyInOverlay) {
          effectiveReplace = true;
        }
        const openedInApp = alreadyInOverlay
          ? existingMeta?.openedInApp ?? false
          : isWorkspaceRoute(prevRoute);
        const search = typeof window !== 'undefined' ? window.location.search : '';
        const backgroundUrl =
          alreadyInOverlay && existingMeta?.backgroundUrl
            ? existingMeta.backgroundUrl
            : formatNaraUrl(backgroundRouteRef.current, search);
        historyState = { naraOverlay: { openedInApp, backgroundUrl } };
      }
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      setRoute((prev) => (routesEqual(prev, next) ? prev : next));
      writeRouteToHistory(next, effectiveReplace, historyState, opts);
    },
    [deepLinkCacheCheckedRef, deepLinkFailedKeyRef],
  );

  const closeOverlayPanel = useCallback(() => {
    if (!isOverlayRoute(routeRef.current)) return;
    const meta =
      typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
    if (meta?.openedInApp && typeof window !== 'undefined' && window.history.length > 1) {
      window.history.back();
      return;
    }
    navigate(backgroundRouteRef.current, true);
  }, [navigate]);

  const syncActiveThreadTabInUrl = useCallback(
    (threadId: string, nextTabId: string, replace = false) => {
      const cur = routeRef.current;
      const tabId = nextTabId !== THREAD_CHAT_TAB_ID ? nextTabId : undefined;
      if (cur.kind === 'threads' && cur.threadId === threadId) {
        navigate(
          {
            kind: 'threads',
            statusMode: cur.statusMode,
            threadId: cur.threadId,
            ...(tabId ? { tabId } : {}),
          },
          replace,
        );
      } else if (cur.kind === 'buddy' && (!cur.threadId || cur.threadId === threadId)) {
        navigate(
          {
            kind: 'buddy',
            buddyId: cur.buddyId,
            threadId,
            ...(tabId ? { tabId } : {}),
          },
          replace,
        );
      }
    },
    [navigate],
  );

  const syncActiveThreadWorkerInUrl = useCallback(
    (workerSessionId: string | null) => {
      const curRoute = routeRef.current;
      const sameWorker =
        (curRoute.kind === 'threads' || curRoute.kind === 'buddy') &&
        curRoute.workerId === (workerSessionId ?? undefined);
      if (curRoute.kind === 'threads' && curRoute.threadId) {
        navigate(
          {
            ...curRoute,
            ...(workerSessionId ? { workerId: workerSessionId } : { workerId: undefined }),
          },
          true,
          { preserveHash: sameWorker },
        );
      } else if (curRoute.kind === 'buddy' && curRoute.threadId) {
        navigate(
          {
            ...curRoute,
            ...(workerSessionId ? { workerId: workerSessionId } : { workerId: undefined }),
          },
          true,
          { preserveHash: sameWorker },
        );
      }
    },
    [navigate],
  );

  const fragmentScrollCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    return () => {
      fragmentScrollCleanupRef.current?.();
      fragmentScrollCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      fragmentScrollCleanupRef.current?.();
      fragmentScrollCleanupRef.current = null;
      const next = parseNaraUrl(window.location.pathname, window.location.search);
      routeRef.current = next;
      let workspaceTarget: WorkspaceRoute | null = null;
      if (isWorkspaceRoute(next)) {
        workspaceTarget = next;
      } else if (isOverlayRoute(next)) {
        const meta = readOverlayHistoryMeta(event.state ?? window.history.state);
        const restoredBg = meta ? parseBackgroundWorkspaceUrl(meta.backgroundUrl) : null;
        if (restoredBg) {
          workspaceTarget = restoredBg;
        }
      }
      if (workspaceTarget) {
        backgroundRouteRef.current = workspaceTarget;
        setBackgroundRoute((prev) =>
          routesEqual(prev, workspaceTarget!) ? prev : workspaceTarget!,
        );
      }
      deepLinkFailedKeyRef.current.clear();
      deepLinkCacheCheckedRef.current.clear();
      setRoute(next);
      if (next.kind === 'root') {
        setActiveThreadIdDirect(null);
        setDeepLinkUnavailableId(null);
      } else if (workspaceTarget?.kind === 'threads') {
        setStatusMode(workspaceTarget.statusMode);
        if (!workspaceTarget.threadId) {
          setActiveThreadIdDirect(null);
          setDeepLinkUnavailableId(null);
        } else {
          updateThreadTabs(workspaceTarget.threadId, (prev) =>
            selectThreadTab(
              prev,
              workspaceTarget!.threadId!,
              workspaceTarget!.tabId ?? THREAD_CHAT_TAB_ID,
            ),
          );
        }
      } else if (workspaceTarget?.kind === 'buddy') {
        setActiveBuddyId(workspaceTarget.buddyId);
        if (workspaceTarget.threadId) {
          updateThreadTabs(workspaceTarget.threadId, (prev) =>
            selectThreadTab(
              prev,
              workspaceTarget!.threadId!,
              workspaceTarget!.tabId ?? THREAD_CHAT_TAB_ID,
            ),
          );
        }
      }
      if (window.location.hash && !window.location.hash.startsWith('#msg=')) {
        fragmentScrollCleanupRef.current = scrollToDomFragment(window.location.hash);
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [
    deepLinkCacheCheckedRef,
    deepLinkFailedKeyRef,
    setActiveBuddyId,
    setActiveThreadIdDirect,
    setDeepLinkUnavailableId,
    setStatusMode,
    updateThreadTabs,
  ]);

  return {
    route,
    routeRef,
    backgroundRoute,
    backgroundRouteRef,
    isOverlayOpen,
    navSection,
    statusTab,
    settingsSection,
    threadTabsByThread,
    setThreadTabsByThread,
    threadTabsRef,
    updateThreadTabs,
    navigate,
    closeOverlayPanel,
    syncActiveThreadTabInUrl,
    syncActiveThreadWorkerInUrl,
    fragmentScrollCleanupRef,
  };
}

export interface UseRouteThreadReconciliationParams {
  authenticated: boolean;
  authScopeKeyRef: MutableRefObject<string>;
  route: NaraRoute;
  routeRef: MutableRefObject<NaraRoute>;
  backgroundRouteRef: MutableRefObject<WorkspaceRoute>;
  effectiveBackgroundRoute: WorkspaceRoute;
  buddies: BuddyProfile[];
  threads: UnifiedThread[];
  runners: RunnerDevice[];
  onlineRunnerSignature: string;
  threadById: Map<string, UnifiedThread>;
  activeBuddyId: string | null;
  setActiveBuddyId: Dispatch<SetStateAction<string | null>>;
  statusMode: 'active' | 'archived';
  statusModeRef: MutableRefObject<'active' | 'archived'>;
  setStatusMode: Dispatch<SetStateAction<'active' | 'archived'>>;
  isMobile: boolean;
  setMobileDrawerOpen: Dispatch<SetStateAction<boolean>>;
  lastThreadsSyncAt: number | null;
  threadTabsRef: MutableRefObject<ThreadTabsMap>;
  updateThreadTabs: (
    threadId: string,
    updater: (prev: ThreadTabsMap) => ThreadTabsMap,
  ) => ThreadTabsMap;
  navigate: (
    requested: NaraRoute,
    replace?: boolean,
    opts?: { preserveHash?: boolean; hash?: string; exactLine?: boolean },
  ) => void;
  syncActiveThreadTabInUrl: (threadId: string, nextTabId: string, replace?: boolean) => void;
  getActiveThreadId: () => string | null;
  setActiveThreadIdDirect: (threadId: string | null) => void;
  clearActiveThreadView: () => void;
  setLoadingMessages: (loading: boolean) => void;
  getSessionModelPatchRev: (threadId: string) => number;
  applySessionModelFieldsToThread: (
    targetThreadId: string,
    rawPatch: Record<string, unknown> | null | undefined,
    opts?: { authoritative?: boolean; readStartedAtRev?: number; freshRead?: true },
  ) => void;
  subscribedThreadIdRef: MutableRefObject<string | null>;
  pendingSubscribeThreadIdRef: MutableRefObject<string | null>;
  deepLinkThreadRef: MutableRefObject<UnifiedThread | null>;
  setDeepLinkThread: Dispatch<SetStateAction<UnifiedThread | null>>;
  setDeepLinkUnavailableId: Dispatch<SetStateAction<string | null>>;
  deepLinkInFlightRef: MutableRefObject<Set<string>>;
  deepLinkCacheCheckedRef: MutableRefObject<Set<string>>;
  deepLinkFailedKeyRef: MutableRefObject<Map<string, string>>;
  openThread: (
    thread: UnifiedThread,
    targetNav?: 'buddy' | 'threads',
    opts?: {
      syncUrl?: boolean;
      replaceHistory?: boolean;
      hash?: string;
      buddyId?: string;
      prefetchedData?: Awaited<ReturnType<typeof api.getThreadMessages>>;
      prefetchedModelPatchRev?: number;
    },
  ) => Promise<void>;
}

export function useRouteThreadReconciliation({
  authenticated,
  authScopeKeyRef,
  route,
  routeRef,
  backgroundRouteRef,
  effectiveBackgroundRoute,
  buddies,
  threads,
  runners,
  onlineRunnerSignature,
  threadById,
  activeBuddyId,
  setActiveBuddyId,
  statusMode,
  statusModeRef,
  setStatusMode,
  isMobile,
  setMobileDrawerOpen,
  lastThreadsSyncAt,
  threadTabsRef,
  updateThreadTabs,
  navigate,
  syncActiveThreadTabInUrl,
  getActiveThreadId,
  setActiveThreadIdDirect,
  clearActiveThreadView,
  setLoadingMessages,
  getSessionModelPatchRev,
  applySessionModelFieldsToThread,
  subscribedThreadIdRef,
  pendingSubscribeThreadIdRef,
  deepLinkThreadRef,
  setDeepLinkThread,
  setDeepLinkUnavailableId,
  deepLinkInFlightRef,
  deepLinkCacheCheckedRef,
  deepLinkFailedKeyRef,
  openThread,
}: UseRouteThreadReconciliationParams) {
  useEffect(() => {
    if (!authenticated) return;
    if (route.kind === 'threads' && route.threadId) {
      void api.saveScopePrefs({
        lastViewedRoute: {
          kind: 'threads',
          statusMode: route.statusMode,
          threadId: route.threadId,
          ...(route.tabId ? { tabId: route.tabId } : {}),
          ...(route.workerId ? { workerId: route.workerId } : {}),
        },
      });
    } else if (route.kind === 'buddy') {
      void api.saveScopePrefs({
        lastViewedRoute: {
          kind: 'buddy',
          buddyId: route.buddyId,
          ...(route.threadId ? { threadId: route.threadId } : {}),
          ...(route.tabId ? { tabId: route.tabId } : {}),
          ...(route.workerId ? { workerId: route.workerId } : {}),
        },
      });
    }
  }, [authenticated, route]);

  useEffect(() => {
    if (!authenticated) return;
    if (route.kind === 'root') {
      const savedRoute = api.getLastScopePrefs()?.lastViewedRoute;
      if (savedRoute?.kind === 'threads' && savedRoute.threadId) {
        const targetStatus = savedRoute.statusMode === 'archived' ? 'archived' : 'active';
        if (isMobile) setMobileDrawerOpen(false);
        navigate(
          {
            kind: 'threads',
            statusMode: targetStatus,
            threadId: savedRoute.threadId,
            ...(savedRoute.tabId ? { tabId: savedRoute.tabId } : {}),
            ...(savedRoute.workerId ? { workerId: savedRoute.workerId } : {}),
          },
          true,
        );
        return;
      }
      if (savedRoute?.kind === 'buddy' && savedRoute.buddyId) {
        if (isMobile) setMobileDrawerOpen(false);
        navigate(
          {
            kind: 'buddy',
            buddyId: savedRoute.buddyId,
            ...(savedRoute.threadId ? { threadId: savedRoute.threadId } : {}),
            ...(savedRoute.tabId ? { tabId: savedRoute.tabId } : {}),
            ...(savedRoute.workerId ? { workerId: savedRoute.workerId } : {}),
          },
          true,
        );
        return;
      }
      navigate(resolveDefaultHomeRoute(statusModeRef.current), true);
      return;
    }

    const reconcileUrlTabForResolvedThread = (
      threadId: string,
      urlTabId?: string,
      urlLine?: number,
    ) => {
      const existing = getThreadTabsState(threadTabsRef.current, threadId);
      if (!urlTabId) {
        if (existing.tabs.length > 0 && existing.activeTabId !== THREAD_CHAT_TAB_ID) {
          updateThreadTabs(threadId, (prev) =>
            selectThreadTab(prev, threadId, THREAD_CHAT_TAB_ID),
          );
        }
        return;
      }
      const urlTab = existing.tabs.find((t) => t.id === urlTabId);
      if (urlTab) {
        if (fileTabLine(urlTab) !== urlLine) {
          updateThreadTabs(threadId, (prev) =>
            openThreadFeatureTab(prev, threadId, withFileTabLine(urlTab, urlLine)),
          );
        } else if (existing.activeTabId !== urlTabId) {
          updateThreadTabs(threadId, (prev) => selectThreadTab(prev, threadId, urlTabId));
        }
      } else {
        const parsedTab = parseFeatureTabFromId(urlTabId);
        if (parsedTab) {
          updateThreadTabs(threadId, (prev) => openThreadFeatureTab(prev, threadId, parsedTab));
        }
      }
    };
    const attemptEpochKey = `${lastThreadsSyncAt ?? 0}|${onlineRunnerSignature}`;

    const tryHydrateDeepLink = (targetId: string, navKind: 'buddy' | 'threads') => {
      if (deepLinkInFlightRef.current.has(targetId)) return;

      const otherStatus: 'active' | 'archived' =
        statusModeRef.current === 'archived' ? 'active' : 'archived';
      const cachedInOtherSnapshot = api
        .getCachedThreads(otherStatus)
        ?.threads.find((t) => t.id === targetId);
      if (cachedInOtherSnapshot) {
        deepLinkFailedKeyRef.current.delete(targetId);
        setDeepLinkThread(cachedInOtherSnapshot);
        const cur = routeRef.current;
        if (cur.kind === navKind && cur.threadId === targetId) {
          reconcileUrlTabForResolvedThread(targetId, cur.tabId, cur.line);
        }
        void openThread(cachedInOtherSnapshot, navKind, { syncUrl: false });
        return;
      }

      if (!deepLinkCacheCheckedRef.current.has(targetId)) {
        const startAuthScope = authScopeKeyRef.current;
        const startModelPatchRev = getSessionModelPatchRev(targetId);
        deepLinkCacheCheckedRef.current.add(targetId);
        deepLinkInFlightRef.current.add(targetId);
        void api
          .getCachedThreadMessages(targetId)
          .then((cached) => {
            deepLinkInFlightRef.current.delete(targetId);
            if (authScopeKeyRef.current !== startAuthScope) return;
            const cur = routeRef.current;
            if (cur.kind !== navKind || cur.threadId !== targetId) return;
            if (cached) {
              const synth = synthesizeDeepLinkThread(targetId, cached.session, runners);
              if (synth) {
                deepLinkFailedKeyRef.current.delete(targetId);
                if (navKind === 'buddy') synth.isBuddyThread = true;
                deepLinkThreadRef.current = synth;
                setDeepLinkThread(synth);
                if (cached.session) {
                  applySessionModelFieldsToThread(targetId, cached.session, {
                    readStartedAtRev: startModelPatchRev,
                  });
                }
                reconcileUrlTabForResolvedThread(targetId, cur.tabId, cur.line);
                void openThread(deepLinkThreadRef.current ?? synth, navKind, { syncUrl: false });
                return;
              }
            }
            if (lastThreadsSyncAt !== null) {
              tryHydrateDeepLink(targetId, navKind);
            }
          })
          .catch(() => {
            deepLinkInFlightRef.current.delete(targetId);
            if (authScopeKeyRef.current !== startAuthScope) return;
            if (lastThreadsSyncAt !== null) {
              const cur = routeRef.current;
              if (cur.kind === navKind && cur.threadId === targetId) {
                tryHydrateDeepLink(targetId, navKind);
              }
            }
          });
        return;
      }

      if (lastThreadsSyncAt === null) return;
      if (deepLinkFailedKeyRef.current.get(targetId) === attemptEpochKey) return;

      const startAuthScope = authScopeKeyRef.current;
      deepLinkInFlightRef.current.add(targetId);
      setDeepLinkUnavailableId(null);
      setLoadingMessages(true);
      const startModelPatchRev = getSessionModelPatchRev(targetId);
      void api
        .getThreadMessages(targetId, 80)
        .then((data) => {
          deepLinkInFlightRef.current.delete(targetId);
          if (authScopeKeyRef.current !== startAuthScope) return;
          const cur = resolveBackgroundWorkspaceRoute(
            routeRef.current,
            backgroundRouteRef.current,
            statusModeRef.current,
          );
          if (cur.kind !== navKind || cur.threadId !== targetId) return;
          const synth = synthesizeDeepLinkThread(targetId, data.session, runners);
          if (!synth) {
            deepLinkFailedKeyRef.current.set(targetId, attemptEpochKey);
            setDeepLinkUnavailableId(targetId);
            setLoadingMessages(false);
            return;
          }
          deepLinkFailedKeyRef.current.delete(targetId);
          if (navKind === 'buddy') synth.isBuddyThread = true;
          setDeepLinkThread(synth);
          reconcileUrlTabForResolvedThread(targetId, cur.tabId, cur.line);
          void openThread(synth, navKind, {
            syncUrl: false,
            prefetchedData: data,
            prefetchedModelPatchRev: startModelPatchRev,
          });
        })
        .catch(() => {
          deepLinkInFlightRef.current.delete(targetId);
          if (authScopeKeyRef.current !== startAuthScope) return;
          const cur = resolveBackgroundWorkspaceRoute(
            routeRef.current,
            backgroundRouteRef.current,
            statusModeRef.current,
          );
          if (cur.kind === navKind && cur.threadId === targetId) {
            deepLinkFailedKeyRef.current.set(targetId, attemptEpochKey);
            setDeepLinkUnavailableId(targetId);
            setLoadingMessages(false);
          }
        });
    };

    const workspace = effectiveBackgroundRoute;

    if (workspace.kind === 'buddy') {
      const targetBuddy = resolveBuddyFromRoute(workspace.buddyId, buddies);
      if (targetBuddy && activeBuddyId !== targetBuddy.id) {
        setActiveBuddyId(targetBuddy.id);
        try {
          localStorage.setItem(LAST_BUDDY_STORAGE_KEY, targetBuddy.id);
        } catch {
          undefined;
        }
      }
      if (workspace.threadId) {
        if (getActiveThreadId() !== workspace.threadId) {
          const found = threadById.get(workspace.threadId);
          if (found) {
            deepLinkFailedKeyRef.current.delete(workspace.threadId);
            reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
            void openThread(found, 'buddy', { syncUrl: false });
          } else {
            if (getActiveThreadId() !== null) {
              setActiveThreadIdDirect(null);
            }
            tryHydrateDeepLink(workspace.threadId, 'buddy');
          }
        } else {
          reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
        }
      } else if (targetBuddy) {
        const primary =
          pickPrimaryThreadForBuddy(threads, targetBuddy) ?? buildBuddyCanonicalStub(targetBuddy);
        if (primary) {
          if (getActiveThreadId() !== primary.id) {
            void openThread(primary, 'buddy', { syncUrl: false });
          }
        } else if (getActiveThreadId() !== null) {
          clearActiveThreadView();
        }
      } else if (getActiveThreadId() !== null) {
        clearActiveThreadView();
      }
      return;
    }

    if (workspace.kind === 'threads') {
      if (workspace.statusMode !== statusMode) {
        setStatusMode(workspace.statusMode);
      }
      if (!workspace.threadId) {
        if (getActiveThreadId() !== null) {
          setActiveThreadIdDirect(null);
        }
        setDeepLinkUnavailableId(null);
        return;
      }
      if (getActiveThreadId() === workspace.threadId) {
        reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
        return;
      }
      const found = threadById.get(workspace.threadId);
      if (found) {
        deepLinkFailedKeyRef.current.delete(workspace.threadId);
        reconcileUrlTabForResolvedThread(workspace.threadId, workspace.tabId, workspace.line);
        void openThread(found, 'threads', { syncUrl: false });
      } else {
        if (getActiveThreadId() !== null) {
          setActiveThreadIdDirect(null);
        }
        tryHydrateDeepLink(workspace.threadId, 'threads');
      }
    }
  }, [
    authenticated,
    authScopeKeyRef,
    route,
    routeRef,
    backgroundRouteRef,
    effectiveBackgroundRoute,
    buddies,
    threads,
    runners,
    onlineRunnerSignature,
    threadById,
    activeBuddyId,
    setActiveBuddyId,
    statusMode,
    statusModeRef,
    setStatusMode,
    isMobile,
    setMobileDrawerOpen,
    lastThreadsSyncAt,
    threadTabsRef,
    updateThreadTabs,
    navigate,
    getActiveThreadId,
    setActiveThreadIdDirect,
    clearActiveThreadView,
    setLoadingMessages,
    getSessionModelPatchRev,
    applySessionModelFieldsToThread,
    deepLinkThreadRef,
    setDeepLinkThread,
    setDeepLinkUnavailableId,
    deepLinkInFlightRef,
    deepLinkCacheCheckedRef,
    deepLinkFailedKeyRef,
    openThread,
  ]);

  const handleSelectThreadTab = useCallback(
    (tabId: string) => {
      const threadId = getActiveThreadId();
      if (!threadId) return;
      const nextMap = updateThreadTabs(threadId, (prev) => selectThreadTab(prev, threadId, tabId));
      const resolved = resolveActiveThreadTabId(getThreadTabsState(nextMap, threadId), tabId);
      syncActiveThreadTabInUrl(threadId, resolved);
    },
    [getActiveThreadId, syncActiveThreadTabInUrl, updateThreadTabs],
  );

  const handleOpenFeatureTab = useCallback(
    (tab: ThreadFeatureTab) => {
      const threadId = getActiveThreadId();
      if (!threadId) return;
      updateThreadTabs(threadId, (prev) => openThreadFeatureTab(prev, threadId, tab));
      syncActiveThreadTabInUrl(threadId, tab.id);
    },
    [getActiveThreadId, syncActiveThreadTabInUrl, updateThreadTabs],
  );

  const handleCloseFeatureTab = useCallback(
    (tabId: string) => {
      const threadId = getActiveThreadId();
      if (!threadId || tabId === THREAD_CHAT_TAB_ID) return;
      const curRoute = routeRef.current;
      const displayedTabId =
        (curRoute.kind === 'threads' || curRoute.kind === 'buddy') && curRoute.threadId === threadId
          ? curRoute.tabId ?? THREAD_CHAT_TAB_ID
          : undefined;
      const nextMap = updateThreadTabs(threadId, (prev) =>
        closeThreadFeatureTab(prev, threadId, tabId, Date.now(), displayedTabId),
      );
      const nextActiveTabId = resolveActiveThreadTabId(getThreadTabsState(nextMap, threadId));
      syncActiveThreadTabInUrl(threadId, nextActiveTabId);
    },
    [getActiveThreadId, routeRef, syncActiveThreadTabInUrl, updateThreadTabs],
  );

  const leaveActiveThread = useCallback(
    (targetThreadId: string, buddyFallback?: UnifiedThread | null) => {
      if (getActiveThreadId() !== targetThreadId) return;
      const cur = routeRef.current;
      if (cur.kind === 'buddy' && buddyFallback) {
        void openThread(buddyFallback, 'buddy', { buddyId: cur.buddyId });
        return;
      }
      if (subscribedThreadIdRef.current === targetThreadId) {
        subscribedThreadIdRef.current = null;
        void api.unsubscribeThread(targetThreadId).catch(() => undefined);
      }
      if (pendingSubscribeThreadIdRef.current === targetThreadId) {
        pendingSubscribeThreadIdRef.current = null;
      }
      clearActiveThreadView();
      if (cur.kind === 'buddy' || cur.kind === 'threads') {
        void api.saveScopePrefs({ lastViewedRoute: null });
        navigate({ kind: 'threads', statusMode: statusModeRef.current });
      }
    },
    [
      clearActiveThreadView,
      getActiveThreadId,
      navigate,
      openThread,
      pendingSubscribeThreadIdRef,
      routeRef,
      statusModeRef,
      subscribedThreadIdRef,
    ],
  );

  return {
    handleSelectThreadTab,
    handleOpenFeatureTab,
    handleCloseFeatureTab,
    leaveActiveThread,
  };
}
