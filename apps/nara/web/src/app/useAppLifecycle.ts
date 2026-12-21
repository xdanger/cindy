import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import {
  ANNOUNCEMENTS_SEEN_KEY,
  fetchAnnouncementsManifest,
  loadSeenAnnouncementSlugs,
  persistSeenAnnouncementSlug,
  type NaraAnnouncement,
} from '../announcements';
import type { SupportedLocale } from '../i18n';
import { resolveNumberTarget, splitNumberTargetKey } from '../numberShortcutTargets';
import { supportsStandaloneWindowShortcuts, type PwaEnvironment } from '../pwa';
import { isOverlayRoute } from '../router';
import {
  formatShortcutForDisplay,
  isEditableEventTarget,
  matchGlobalShortcutAction,
  matchNumberShortcut,
  matchesShortcut,
} from '../shortcuts';
import type { ThreadSessionStore } from '../threadSessionStore';
import {
  THREAD_CHAT_TAB_ID,
  getThreadTabsState,
  resolveActiveThreadTabId,
} from '../threadTabs';
import type { BuddyProfile, UnifiedThread } from '../types';
import {
  createVersionUpdateController,
  getCurrentBuildVersion,
  readAutoReloadOnUpdate,
  writeAutoReloadOnUpdate,
  type VersionUpdateController,
  type VersionUpdateState,
} from '../versionUpdate';
import type { AppSharedState } from './types';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppPreferences } from './useAppPreferences';
import type { useAppRouting, useRouteThreadReconciliation } from './useAppRouting';
import type { usePendingCreationsState } from './usePendingThreadCreations';

function hasUnsentFormOrModal(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('[data-composer-busy="true"]')) return true;
  if (document.querySelector('[data-plugin-sandbox-active="true"]')) return true;
  if (document.querySelector('[role="dialog"][aria-modal="true"]')) return true;
  for (const el of document.querySelectorAll<HTMLTextAreaElement>('textarea')) {
    if (el.value.trim().length > 0) return true;
  }
  for (const el of document.querySelectorAll<HTMLElement>('[contenteditable="true"]')) {
    if ((el.textContent ?? '').trim().length > 0) return true;
  }
  for (const el of document.querySelectorAll<HTMLInputElement>('input')) {
    if (
      el.disabled ||
      el.type === 'hidden' ||
      el.type === 'checkbox' ||
      el.type === 'radio' ||
      el.type === 'search' ||
      el.type === 'file' ||
      el.classList.contains('nara-search-input') ||
      el.classList.contains('nara-mobile-search-input') ||
      el.classList.contains('nara-diag-filter-input')
    ) {
      continue;
    }
    if (el.value.trim().length > 0) return true;
  }
  return false;
}

export interface UseAppLifecycleParams {
  shared: AppSharedState;
  store: ThreadSessionStore;
  prefs: ReturnType<typeof useAppPreferences>;
  routing: ReturnType<typeof useAppRouting>;
  routeActions: ReturnType<typeof useRouteThreadReconciliation>;
  session: ReturnType<typeof useActiveThreadSession>;
  pendingState: ReturnType<typeof usePendingCreationsState>;
  authenticated: boolean;
  locale: SupportedLocale;
  isMac: boolean;
  pwaEnv: PwaEnvironment;
  syncStatusKnownRef: MutableRefObject<boolean>;
  activeBuddy: BuddyProfile | null;
  activeBuddyId: string | null;
  buddies: BuddyProfile[];
  threadById: Map<string, UnifiedThread>;
}

export function useAppLifecycle({
  shared,
  store,
  prefs,
  routing,
  routeActions,
  session,
  pendingState,
  authenticated,
  locale,
  isMac,
  pwaEnv,
  syncStatusKnownRef,
  activeBuddy,
  activeBuddyId,
  buddies,
  threadById,
}: UseAppLifecycleParams) {
  const {
    authRef,
    buddiesRef,
    threadsRef,
    statusModeRef,
    activeThreadRef,
    setAccountOpen,
    setCommandPaletteOpen,
    setSearchOpen,
  } = shared;
  const {
    isMobile,
    isRecordingShortcutRef,
    themeRef,
    shortcutBindings,
    setSidebarOpen,
    setMobileDrawerOpen,
    setRightSidebarOpen,
    setMobileRightDrawerOpen,
    handleThemeChange,
  } = prefs;
  const { routeRef, threadTabsRef, navigate, closeOverlayPanel } = routing;
  const { handleCloseFeatureTab } = routeActions;
  const { olderPagesLoadedRef, selectBuddy, openThread } = session;
  const {
    newThreadOpenRef,
    pendingCreationsRef,
    setNewThreadOpen,
    setNewThreadExecutorId,
    setNewThreadWorkingDir,
  } = pendingState;
  const [versionUpdate, setVersionUpdate] = useState<VersionUpdateState>(() => ({
    currentVersion: getCurrentBuildVersion(),
    latestVersion: null,
    updateAvailable: false,
    noticeVisible: false,
    updating: false,
    prewarmed: false,
    lastCheckedAt: null,
    autoReloadEnabled: readAutoReloadOnUpdate(
      typeof window !== 'undefined' ? window.localStorage : null,
    ),
  }));
  const versionControllerRef = useRef<VersionUpdateController | null>(null);
  const [announcementsReloadTick, setAnnouncementsReloadTick] = useState(0);
  const [announcementsByLocale, setAnnouncementsByLocale] = useState<
    Partial<Record<SupportedLocale, NaraAnnouncement[]>>
  >({});
  const allAnnouncements = useMemo(
    () => announcementsByLocale[locale] ?? [],
    [announcementsByLocale, locale],
  );
  const [seenAnnouncementSlugs, setSeenAnnouncementSlugs] = useState<Set<string>>(() =>
    loadSeenAnnouncementSlugs(typeof window !== 'undefined' ? window.localStorage : null),
  );
  const [activeAnnouncementSlug, setActiveAnnouncementSlug] = useState<string | null>(null);
  const activeAnnouncement = useMemo(
    () =>
      activeAnnouncementSlug
        ? (allAnnouncements.find((item) => item.slug === activeAnnouncementSlug) ?? null)
        : null,
    [activeAnnouncementSlug, allAnnouncements],
  );
  const activeAnnouncementRef = useRef(activeAnnouncement);
  activeAnnouncementRef.current = activeAnnouncement;
  const newThreadDraftBusyRef = useRef(false);

  useEffect(() => {
    const params =
      typeof window !== 'undefined' ? new URLSearchParams(window.location.search) : null;
    const previewUpdate = params?.get('preview-update') === '1';

    const hasLiveStream = () => {
      const s = store.getSnapshot().streaming;
      return Boolean(s.text || s.thinking || s.tools.length > 0);
    };

    const hasViewStateToLose = () => {
      if (olderPagesLoadedRef.current) return true;
      if (typeof document === 'undefined') return false;
      if (
        document.querySelector(
          '.nara-fold-header[aria-expanded="true"], .nara-relay-fold-head[aria-expanded="true"], .nara-news-panel',
        )
      ) {
        return true;
      }
      const fields = document.querySelectorAll<HTMLInputElement>(
        'input[type="search"], .nara-search-input, .nara-mobile-search-input, .nara-diag-filter-input',
      );
      for (const el of fields) {
        if (el.value.trim().length > 0) return true;
      }
      return false;
    };

    const controller = createVersionUpdateController({
      previewUpdate,
      wouldLoseUiState: hasViewStateToLose,
      onContentOnlyDeploy: () => setAnnouncementsReloadTick((n) => n + 1),
      isBusy: () => {
        const snap = store.getSnapshot();
        return (
          !authRef.current?.authenticated ||
          !syncStatusKnownRef.current ||
          isRecordingShortcutRef.current ||
          newThreadOpenRef.current ||
          newThreadDraftBusyRef.current ||
          Object.keys(pendingCreationsRef.current).length > 0 ||
          activeAnnouncementRef.current !== null ||
          snap.inTurn ||
          snap.awaitingTurnStart ||
          hasLiveStream() ||
          snap.pendingInteractions.length > 0 ||
          buddiesRef.current.some((buddy) => buddy.running) ||
          threadsRef.current.some((thread) => thread.running) ||
          hasUnsentFormOrModal()
        );
      },
      onStateChange: (next) => setVersionUpdate(next),
    });
    versionControllerRef.current = controller;
    setVersionUpdate(controller.getState());
    return () => {
      controller.dispose();
      if (versionControllerRef.current === controller) {
        versionControllerRef.current = null;
      }
    };
  }, [
    authRef,
    buddiesRef,
    isRecordingShortcutRef,
    newThreadOpenRef,
    olderPagesLoadedRef,
    pendingCreationsRef,
    store,
    syncStatusKnownRef,
    threadsRef,
  ]);

  useEffect(() => {
    if (!authenticated) return;
    let cancelled = false;
    void fetchAnnouncementsManifest(fetch, { locale }).then((items) => {
      if (!cancelled) {
        setAnnouncementsByLocale((prev) => ({ ...prev, [locale]: items }));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [authenticated, locale, announcementsReloadTick]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === ANNOUNCEMENTS_SEEN_KEY) {
        setSeenAnnouncementSlugs(loadSeenAnnouncementSlugs(window.localStorage));
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const handleSeenAnnouncement = useCallback((slug: string) => {
    const next = persistSeenAnnouncementSlug(
      typeof window !== 'undefined' ? window.localStorage : null,
      slug,
    );
    setSeenAnnouncementSlugs(next);
  }, []);

  const handleOpenAnnouncement = useCallback(
    (card: NaraAnnouncement) => {
      if (isMobile) {
        setMobileDrawerOpen(false);
        setMobileRightDrawerOpen(false);
      }
      setActiveAnnouncementSlug(card.slug);
    },
    [isMobile, setMobileDrawerOpen, setMobileRightDrawerOpen],
  );

  const handleCloseAnnouncement = useCallback(() => {
    setActiveAnnouncementSlug(null);
  }, []);

  const handleNewThreadDraftBusyChange = useCallback((busy: boolean) => {
    newThreadDraftBusyRef.current = busy;
  }, []);

  const reloadShortcutLabel = useMemo(() => {
    const modRClaimed = Object.values(shortcutBindings).some((combo) => combo === 'Mod+R');
    return modRClaimed ? '' : formatShortcutForDisplay('Mod+R', isMac);
  }, [shortcutBindings, isMac]);

  const handleTriggerReload = useCallback(() => {
    void versionControllerRef.current?.triggerReload();
  }, []);

  const handleToggleAutoReload = useCallback((next: boolean) => {
    if (versionControllerRef.current) {
      versionControllerRef.current.setAutoReloadEnabled(next);
      return;
    }
    writeAutoReloadOnUpdate(next, typeof window !== 'undefined' ? window.localStorage : null);
    setVersionUpdate((prev) => ({ ...prev, autoReloadEnabled: next }));
  }, []);

  const allowPwaShortcutAliases = supportsStandaloneWindowShortcuts(pwaEnv);
  const standaloneWindow = pwaEnv.isStandalone;

  const shortcutsCtxRef = useRef({
    activeBuddy,
    activeBuddyId,
    buddies,
    threadById,
    selectBuddy,
    openThread,
    navigate,
    closeOverlayPanel,
    handleCloseFeatureTab,
    handleThemeChange,
    setSidebarOpen,
    setMobileDrawerOpen,
    setRightSidebarOpen,
    setMobileRightDrawerOpen,
    setAccountOpen,
    setCommandPaletteOpen,
    setSearchOpen,
    setNewThreadOpen,
    setNewThreadExecutorId,
    setNewThreadWorkingDir,
  });
  shortcutsCtxRef.current = {
    activeBuddy,
    activeBuddyId,
    buddies,
    threadById,
    selectBuddy,
    openThread,
    navigate,
    closeOverlayPanel,
    handleCloseFeatureTab,
    handleThemeChange,
    setSidebarOpen,
    setMobileDrawerOpen,
    setRightSidebarOpen,
    setMobileRightDrawerOpen,
    setAccountOpen,
    setCommandPaletteOpen,
    setSearchOpen,
    setNewThreadOpen,
    setNewThreadExecutorId,
    setNewThreadWorkingDir,
  };

  useEffect(() => {
    if (!authenticated) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isRecordingShortcutRef.current || activeAnnouncementRef.current !== null) return;
      if (e.target instanceof Element && e.target.closest('.nara-rd-content')) return;
      const inInput = isEditableEventTarget(e.target);
      const ctx = shortcutsCtxRef.current;
      const numberMatch = matchNumberShortcut(e, isMac, {
        inInput,
        standalone: standaloneWindow,
      });
      if (numberMatch) {
        e.preventDefault();
        ctx.setAccountOpen(false);
        ctx.setCommandPaletteOpen(false);
        ctx.setNewThreadOpen(false);
        ctx.setNewThreadExecutorId(null);
        ctx.setNewThreadWorkingDir(null);
        const revealSidebar = () => {
          if (!['buddy', 'bot-group', 'threads'].includes(routeRef.current.kind)) {
            ctx.navigate({ kind: 'threads', statusMode: statusModeRef.current });
          }
          ctx.setSidebarOpen(true);
          if (isMobile) ctx.setMobileDrawerOpen(true);
        };
        if (numberMatch.target === 'buddy') {
          const target = resolveNumberTarget('buddy', numberMatch.index);
          if (target.state === 'live') target.run();
          else if (target.state === 'unknown') revealSidebar();
          else if (target.state === 'remembered') {
            const [kind, id] = splitNumberTargetKey(target.item.key);
            const buddy = kind === 'buddy' ? ctx.buddies.find((item) => item.id === id) : null;
            if (buddy) ctx.selectBuddy(buddy, { openChat: true });
            else if (kind === 'group') ctx.navigate({ kind: 'bot-group', groupId: id });
          }
        } else {
          const target = resolveNumberTarget('task', numberMatch.index);
          if (target.state === 'live') target.run();
          else if (target.state === 'unknown') revealSidebar();
          else if (target.state === 'remembered') {
            const thread = ctx.threadById.get(target.item.threadId);
            const buddyId = target.item.buddyId;
            if (thread) {
              void ctx.openThread(thread, buddyId ? 'buddy' : 'threads', buddyId ? { buddyId } : undefined);
            }
          }
        }
        return;
      }
      const actionId = matchGlobalShortcutAction(e, shortcutBindings, isMac, {
        inInput,
        allowPwaAliases: allowPwaShortcutAliases,
      });
      if (actionId) {
        if (actionId === 'toggleRightSidebar') {
          const curRoute = routeRef.current;
          const currentThread = activeThreadRef.current;
          if (
            (curRoute.kind === 'threads' || curRoute.kind === 'buddy') &&
            !isOverlayRoute(curRoute) &&
            currentThread &&
            currentThread.source !== 'plugin-page'
          ) {
            e.preventDefault();
            ctx.setRightSidebarOpen((v) => !v);
          }
          return;
        }
        e.preventDefault();
        switch (actionId) {
          case 'commandPalette':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen((v) => !v);
            break;
          case 'toggleSidebar':
            ctx.setSidebarOpen((v) => !v);
            break;
          case 'newThread':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen(false);
            if (isMobile) {
              ctx.setMobileDrawerOpen(false);
              ctx.setMobileRightDrawerOpen(false);
            }
            if (isOverlayRoute(routeRef.current)) {
              ctx.closeOverlayPanel();
            }
            ctx.setNewThreadExecutorId(null);
            ctx.setNewThreadWorkingDir(null);
            ctx.setNewThreadOpen((v) => !v);
            break;
          case 'searchThreads':
            ctx.setCommandPaletteOpen(false);
            if (!['buddy', 'bot-group', 'threads'].includes(routeRef.current.kind)) {
              ctx.navigate({ kind: 'threads', statusMode: statusModeRef.current });
            }
            ctx.setSidebarOpen(true);
            if (isMobile) ctx.setMobileDrawerOpen(true);
            ctx.setSearchOpen(true);
            window.requestAnimationFrame(() => {
              document
                .querySelector<HTMLInputElement>('.nara-mobile-search-input, .nara-search-input')
                ?.focus();
            });
            break;
          case 'goThreads': {
            ctx.setCommandPaletteOpen(false);
            if (['buddy','bot-group'].includes(routeRef.current.kind)) {
              ctx.setSidebarOpen(true);
              if (isMobile) ctx.setMobileDrawerOpen(true);
              requestAnimationFrame(() => (document.querySelector<HTMLElement>('.nara-thread-list .nara-thread-row') ?? document.querySelector<HTMLElement>('.nara-thread-list'))?.focus());
              break;
            }
            const activeId = store.getTargetThreadId();
            const currentNonBuddyId =
              activeId && !ctx.threadById.get(activeId)?.isBuddyThread ? activeId : undefined;
            const rememberedTabId = currentNonBuddyId
              ? resolveActiveThreadTabId(
                  getThreadTabsState(threadTabsRef.current, currentNonBuddyId),
                )
              : THREAD_CHAT_TAB_ID;
            ctx.navigate({
              kind: 'threads',
              statusMode: statusModeRef.current,
              threadId: currentNonBuddyId,
              ...(currentNonBuddyId && rememberedTabId !== THREAD_CHAT_TAB_ID
                ? { tabId: rememberedTabId }
                : {}),
            });
            break;
          }
          case 'goStatus':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen(false);
            if (isMobile) ctx.setMobileDrawerOpen(false);
            if (routeRef.current.kind === 'status') {
              ctx.closeOverlayPanel();
            } else {
              ctx.setNewThreadOpen(false);
              ctx.setNewThreadExecutorId(null);
              ctx.setNewThreadWorkingDir(null);
              ctx.navigate({ kind: 'status', tab: 'devices' });
            }
            break;
          case 'goAutomations':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen(false);
            if (isMobile) ctx.setMobileDrawerOpen(false);
            ctx.navigate({ kind: 'automations' });
            break;
          case 'goProjects':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen(false);
            if (isMobile) ctx.setMobileDrawerOpen(false);
            ctx.navigate({ kind: 'projects' });
            break;
          case 'openPreferences':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen(false);
            if (isMobile) ctx.setMobileDrawerOpen(false);
            if (routeRef.current.kind === 'settings') {
              ctx.closeOverlayPanel();
            } else {
              ctx.setNewThreadOpen(false);
              ctx.setNewThreadExecutorId(null);
              ctx.setNewThreadWorkingDir(null);
              ctx.navigate({ kind: 'settings', section: 'general' });
            }
            break;
          case 'openShortcuts':
            ctx.setAccountOpen(false);
            ctx.setCommandPaletteOpen(false);
            if (isMobile) ctx.setMobileDrawerOpen(false);
            if (routeRef.current.kind === 'settings' && routeRef.current.section === 'shortcuts') {
              ctx.closeOverlayPanel();
            } else {
              ctx.setNewThreadOpen(false);
              ctx.setNewThreadExecutorId(null);
              ctx.setNewThreadWorkingDir(null);
              ctx.navigate({ kind: 'settings', section: 'shortcuts' });
            }
            break;
          case 'closeTab': {
            const curThreadId = store.getTargetThreadId();
            if (!curThreadId) break;
            const curRoute = routeRef.current;
            const requestedTabId =
              (curRoute.kind === 'threads' || curRoute.kind === 'buddy') &&
              curRoute.threadId === curThreadId
                ? curRoute.tabId ?? THREAD_CHAT_TAB_ID
                : undefined;
            const curTabId = resolveActiveThreadTabId(
              getThreadTabsState(threadTabsRef.current, curThreadId),
              requestedTabId,
            );
            if (curTabId !== THREAD_CHAT_TAB_ID) {
              ctx.handleCloseFeatureTab(curTabId);
            }
            break;
          }
          case 'cycleTheme': {
            const cur = themeRef.current;
            ctx.handleThemeChange(cur === 'system' ? 'light' : cur === 'light' ? 'dark' : 'system');
            break;
          }
        }
        return;
      }
      if (
        versionControllerRef.current?.getState().noticeVisible &&
        matchesShortcut(e, 'Mod+R', isMac)
      ) {
        versionControllerRef.current.notifyNativeReloadShortcut();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    authenticated,
    shortcutBindings,
    allowPwaShortcutAliases,
    standaloneWindow,
    isMac,
    isMobile,
    isRecordingShortcutRef,
    activeThreadRef,
    routeRef,
    statusModeRef,
    store,
    themeRef,
    threadTabsRef,
  ]);

  return {
    versionUpdate,
    allAnnouncements,
    seenAnnouncementSlugs,
    activeAnnouncement,
    activeAnnouncementRef,
    setActiveAnnouncementSlug,
    handleSeenAnnouncement,
    handleOpenAnnouncement,
    handleCloseAnnouncement,
    handleNewThreadDraftBusyChange,
    reloadShortcutLabel,
    handleTriggerReload,
    handleToggleAutoReload,
    allowPwaShortcutAliases,
    standaloneWindow,
  };
}
