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
import { unwrapMessages } from '../messageOrder';
import {
  isBuiltinCindyBot,
  LAST_BUDDY_STORAGE_KEY,
  pickDefaultBuddy,
  pickPrimaryThreadForBuddy,
} from '../net/buddies';
import { AUTHORITATIVE_DEEP_LINK_MISSING_KEY } from '../net/channelErrors';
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
  resolveBuddyRouteThreadId,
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
import type { BuddyProfile, RunnerDevice, ThreadMessagesResponse, UnifiedThread } from '../types';
import { backLayers } from './backLayers';
import { buildBuddyCanonicalStub, synthesizeDeepLinkThread } from './lazyViews';
import type { AppSharedState, NavSection } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppPreferences } from './useAppPreferences';

function resolveDeepLinkSession(
  data: Pick<ThreadMessagesResponse, 'session' | 'sessionKnown' | 'messages'>,
): { session: Record<string, unknown> | null; authoritative: boolean } {
  const authoritative = data.sessionKnown === true;
  if (!authoritative && !data.session && unwrapMessages(data.messages).length > 0) {
    return { session: { status: 'active' }, authoritative: false };
  }
  return { session: data.session, authoritative };
}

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
    route.kind === 'buddy' || route.kind === 'buddy-settings' || route.kind === 'bot-group'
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

  const updateOverlayBackgroundRoute = useCallback((nextBackground: WorkspaceRoute) => {
    backgroundRouteRef.current = nextBackground;
    setBackgroundRoute((prev) => (routesEqual(prev, nextBackground) ? prev : nextBackground));
    if (typeof window !== 'undefined' && isOverlayRoute(routeRef.current)) {
      const prevState =
        window.history.state && typeof window.history.state === 'object'
          ? (window.history.state as Record<string, unknown>)
          : {};
      const nextState: Record<string, unknown> & NaraHistoryState = {
        ...prevState,
        naraOverlay: {
          openedInApp: false,
          backgroundUrl: formatNaraUrl(nextBackground, window.location.search),
        },
      };
      const currentUrl = `${window.location.pathname}${window.location.search}${window.location.hash}`;
      backLayers().write('replace', nextState, currentUrl);
    }
  }, []);

  const closeOverlayPanel = useCallback(() => {
    if (!isOverlayRoute(routeRef.current)) return;
    const meta =
      typeof window !== 'undefined' ? readOverlayHistoryMeta(window.history.state) : null;
    if (
      meta?.openedInApp &&
      typeof window !== 'undefined' &&
      meta.backgroundUrl === formatNaraUrl(backgroundRouteRef.current, window.location.search) &&
      window.history.length > 1
    ) {
      backLayers().back();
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
    backLayers();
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
    updateOverlayBackgroundRoute,
    closeOverlayPanel,
    syncActiveThreadTabInUrl,
    syncActiveThreadWorkerInUrl,
    fragmentScrollCleanupRef,
  };
}

export interface UseRouteThreadReconciliationParams {
  shared: AppSharedState;
  routing: ReturnType<typeof useAppRouting>;
  prefs: ReturnType<typeof useAppPreferences>;
  session: ReturnType<typeof useActiveThreadSession>;
  authenticated: boolean;
  effectiveBackgroundRoute: WorkspaceRoute;
  buddies: BuddyProfile[];
  threads: UnifiedThread[];
  runners: RunnerDevice[];
  onlineRunnerSignature: string;
  threadById: Map<string, UnifiedThread>;
  activeBuddyId: string | null;
  statusMode: 'active' | 'archived';
  lastThreadsSyncAt: number | null;
  getActiveThreadId: () => string | null;
  setActiveThreadIdDirect: (threadId: string | null) => void;
  setLoadingMessages: (loading: boolean) => void;
}

export function useRouteThreadReconciliation({
  shared,
  routing,
  prefs,
  session,
  authenticated,
  effectiveBackgroundRoute,
  buddies,
  threads,
  runners,
  onlineRunnerSignature,
  threadById,
  activeBuddyId,
  statusMode,
  lastThreadsSyncAt,
  getActiveThreadId,
  setActiveThreadIdDirect,
  setLoadingMessages,
}: UseRouteThreadReconciliationParams) {
  const {
    authScopeKeyRef,
    setActiveBuddyId,
    statusModeRef,
    setStatusMode,
    deepLinkThreadRef,
    setDeepLinkThread,
    setDeepLinkUnavailableId,
    deepLinkInFlightRef,
    deepLinkCacheCheckedRef,
    deepLinkFailedKeyRef,
  } = shared;
  const {
    route,
    routeRef,
    backgroundRouteRef,
    threadTabsRef,
    updateThreadTabs,
    navigate,
    updateOverlayBackgroundRoute,
    syncActiveThreadTabInUrl,
  } = routing;
  const { isMobile, setMobileDrawerOpen } = prefs;
  const {
    clearActiveThreadView,
    flushDeferredThreadSessionForget,
    getSessionModelPatchRev,
    applySessionModelFieldsToThread,
    subscribedThreadIdRef,
    pendingSubscribeThreadIdRef,
    openThread,
  } = session;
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
    } else if (route.kind === 'bot-group') {
      void api.saveScopePrefs({
        lastViewedRoute: {
          kind: 'bot-group',
          groupId: route.groupId,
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
      if (savedRoute?.kind === 'bot-group' && savedRoute.groupId) {
        if (isMobile) setMobileDrawerOpen(false);
        navigate(
          {
            kind: 'bot-group',
            groupId: savedRoute.groupId,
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
      const failedKey = deepLinkFailedKeyRef.current.get(targetId);
      if (failedKey === attemptEpochKey || failedKey === AUTHORITATIVE_DEEP_LINK_MISSING_KEY) {
        return;
      }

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
              const resolvedCached = resolveDeepLinkSession(cached);
              const synth = synthesizeDeepLinkThread(targetId, resolvedCached.session, runners);
              if (synth) {
                deepLinkFailedKeyRef.current.delete(targetId);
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
          })
          .finally(() => {
            flushDeferredThreadSessionForget?.(targetId);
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
          const resolved = resolveDeepLinkSession(data);
          const synth = synthesizeDeepLinkThread(targetId, resolved.session, runners, {
            inTurn: data.inTurn,
            pendingInteractions: data.pendingInteractions,
          });
          if (!synth) {
            if (deepLinkThreadRef.current?.id === targetId) {
              deepLinkThreadRef.current = null;
            }
            setDeepLinkThread((prev) => (prev?.id === targetId ? null : prev));
            const permanentlyMissing = resolved.authoritative || data.session?.status === 'deleted';
            if (permanentlyMissing) {
              const savedRoute = api.getLastScopePrefs()?.lastViewedRoute;
              if (
                (savedRoute?.kind === 'threads' || savedRoute?.kind === 'buddy') &&
                savedRoute.threadId === targetId
              ) {
                void api.saveScopePrefs({ lastViewedRoute: null });
              }
            }
            deepLinkFailedKeyRef.current.set(
              targetId,
              permanentlyMissing ? AUTHORITATIVE_DEEP_LINK_MISSING_KEY : attemptEpochKey,
            );
            setDeepLinkUnavailableId(targetId);
            setLoadingMessages(false);
            return;
          }
          deepLinkFailedKeyRef.current.delete(targetId);
          deepLinkThreadRef.current = synth;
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
        })
        .finally(() => {
          flushDeferredThreadSessionForget?.(targetId);
        });
    };

    const workspace = effectiveBackgroundRoute;

    if (workspace.kind === 'bot-group') {
      if (getActiveThreadId() !== null) {
        clearActiveThreadView();
      }
      setDeepLinkUnavailableId(null);
      return;
    }

    if (workspace.kind === 'buddy') {
      const targetBuddy =
        resolveBuddyFromRoute(workspace.buddyId, buddies) ??
        (workspace.implicit && !workspace.threadId && buddies.length > 0
          ? pickDefaultBuddy(buddies, activeBuddyId)
          : null);
      if (targetBuddy && activeBuddyId !== targetBuddy.id) {
        setActiveBuddyId(targetBuddy.id);
        try {
          localStorage.setItem(LAST_BUDDY_STORAGE_KEY, targetBuddy.id);
        } catch {
          undefined;
        }
      }
      if (workspace.threadId) {
        const effectiveThreadId = targetBuddy
          ? resolveBuddyRouteThreadId(workspace.buddyId, workspace.threadId, targetBuddy)
          : workspace.threadId;
        if (targetBuddy && effectiveThreadId !== workspace.threadId) {
          const remappedRoute: WorkspaceRoute = {
            ...workspace,
            buddyId: targetBuddy.id,
            threadId: effectiveThreadId,
          };
          if (routeRef.current.kind === 'buddy') {
            navigate(remappedRoute, true, {
              preserveHash: true,
              ...(workspace.line !== undefined ? { exactLine: true } : {}),
            });
          } else {
            updateOverlayBackgroundRoute(remappedRoute);
          }
        }
        if (getActiveThreadId() !== effectiveThreadId) {
          const found = threadById.get(effectiveThreadId);
          if (found) {
            deepLinkFailedKeyRef.current.delete(effectiveThreadId);
            reconcileUrlTabForResolvedThread(effectiveThreadId, workspace.tabId, workspace.line);
            void openThread(found, 'buddy', { syncUrl: false });
          } else {
            if (getActiveThreadId() !== null) {
              setActiveThreadIdDirect(null);
            }
            tryHydrateDeepLink(effectiveThreadId, 'buddy');
          }
        } else {
          reconcileUrlTabForResolvedThread(effectiveThreadId, workspace.tabId, workspace.line);
        }
      } else if (targetBuddy) {
        const primary =
          pickPrimaryThreadForBuddy(threads, targetBuddy) ?? buildBuddyCanonicalStub(targetBuddy);
        if (
          targetBuddy.id !== workspace.buddyId &&
          (workspace.implicit || !isBuiltinCindyBot(targetBuddy))
        ) {
          const remappedRoute: WorkspaceRoute = workspace.implicit
            ? {
                kind: 'buddy',
                buddyId: targetBuddy.id,
                ...(primary ? { threadId: primary.id } : {}),
              }
            : {
                ...workspace,
                buddyId: targetBuddy.id,
              };
          if (routeRef.current.kind === 'buddy') {
            navigate(remappedRoute, true, { preserveHash: !workspace.implicit });
          } else {
            updateOverlayBackgroundRoute(remappedRoute);
          }
        }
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
    flushDeferredThreadSessionForget,
    setLoadingMessages,
    getSessionModelPatchRev,
    applySessionModelFieldsToThread,
    deepLinkThreadRef,
    setDeepLinkThread,
    setDeepLinkUnavailableId,
    deepLinkInFlightRef,
    deepLinkCacheCheckedRef,
    deepLinkFailedKeyRef,
    navigate,
    openThread,
    routeRef,
    updateOverlayBackgroundRoute,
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
    (
      targetThreadId: string,
      buddyFallback?: UnifiedThread | null,
      opts?: { replace?: boolean },
    ) => {
      const cur = routeRef.current;
      const bg = backgroundRouteRef.current;
      const isActive = getActiveThreadId() === targetThreadId;
      const isMatchingDirectRoute =
        (cur.kind === 'threads' || cur.kind === 'buddy') && cur.threadId === targetThreadId;
      const isMatchingBuddyRoot = isActive && cur.kind === 'buddy' && !cur.threadId;
      const isMatchingOverlayBg =
        isOverlayRoute(cur) &&
        (bg.kind === 'threads' || bg.kind === 'buddy') &&
        bg.threadId === targetThreadId;
      const replace = opts?.replace ?? false;
      if (!isActive && !isMatchingOverlayBg && !(replace && isMatchingDirectRoute)) return;
      if ((isMatchingDirectRoute || isMatchingBuddyRoot) && cur.kind === 'buddy' && buddyFallback) {
        void openThread(buddyFallback, 'buddy', {
          buddyId: cur.buddyId,
          replaceHistory: replace,
        });
        return;
      }
      if (subscribedThreadIdRef.current === targetThreadId) {
        subscribedThreadIdRef.current = null;
        void api.unsubscribeThread(targetThreadId).catch(() => undefined);
      }
      if (pendingSubscribeThreadIdRef.current === targetThreadId) {
        pendingSubscribeThreadIdRef.current = null;
      }
      if (isActive) {
        clearActiveThreadView();
      }
      setDeepLinkUnavailableId((prev) => (prev === targetThreadId ? null : prev));
      if (isMatchingDirectRoute || isMatchingBuddyRoot) {
        void api.saveScopePrefs({ lastViewedRoute: null });
        navigate({ kind: 'threads', statusMode: statusModeRef.current }, replace);
      } else if (isMatchingOverlayBg) {
        const nextBackground: WorkspaceRoute =
          bg.kind === 'buddy' && buddyFallback
            ? { kind: 'buddy', buddyId: bg.buddyId, threadId: buddyFallback.id }
            : { kind: 'threads', statusMode: statusModeRef.current };
        void api.saveScopePrefs({
          lastViewedRoute:
            nextBackground.kind === 'buddy'
              ? {
                  kind: 'buddy',
                  buddyId: nextBackground.buddyId,
                  ...(nextBackground.threadId ? { threadId: nextBackground.threadId } : {}),
                }
              : null,
        });
        updateOverlayBackgroundRoute(nextBackground);
      }
    },
    [
      backgroundRouteRef,
      clearActiveThreadView,
      getActiveThreadId,
      navigate,
      openThread,
      pendingSubscribeThreadIdRef,
      routeRef,
      setDeepLinkUnavailableId,
      statusModeRef,
      subscribedThreadIdRef,
      updateOverlayBackgroundRoute,
    ],
  );

  return {
    handleSelectThreadTab,
    handleOpenFeatureTab,
    handleCloseFeatureTab,
    leaveActiveThread,
  };
}
