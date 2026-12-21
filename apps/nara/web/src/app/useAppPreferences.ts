import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type KeyboardEvent as ReactKeyboardEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type SetStateAction,
  type TouchEvent as ReactTouchEvent,
} from 'react';
import {
  dismissAgentNetPromptDevice,
  isAgentNetPromptStorageEvent,
  readDismissedAgentNetPromptDevices,
} from '../agentNetPrompt';
import {
  COLOR_BLIND_STORAGE_KEY,
  PALETTE_STORAGE_KEY,
  TEXT_SIZE_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyAppleDeviceToRoot,
  applyColorBlindToRoot,
  applyPaletteToRoot,
  applyTextSizeToRoot,
  getColorPalette,
  persistColorBlind,
  persistColorPalette,
  persistTextSize,
  persistThemeMode,
  readColorBlind,
  readColorPalette,
  readTextSize,
  readThemeMode,
  type ColorPaletteId,
  type TextSize,
} from '../appearance';
import {
  DEFAULT_PERMISSION_MODE,
  defaultPermissionModeStorageKey,
  loadDefaultPermissionMode,
  normalizeDefaultPermissionMode,
  saveDefaultPermissionMode,
  type DefaultPermissionMode,
} from '../permissionMode';
import {
  detectPwaEnvironment,
  supportsStandaloneWindowShortcuts,
  syncThemeColorMeta,
  type ThemeMode,
} from '../pwa';
import {
  RIGHT_SIDEBAR_DEFAULT_WIDTH,
  RIGHT_SIDEBAR_WIDTH_STORAGE_KEY,
  SIDEBAR_DEFAULT_WIDTH,
  clampRightSidebarWidth,
  clampSidebarWidth,
  classifyDrawerSwipe,
  computeNextRightSidebarWidthForKey,
  computeNextSidebarWidthForKey,
  isInsideHorizontalScroller,
  loadRightSidebarWidth,
  loadSidebarWidth,
  saveRightSidebarWidth,
  saveSidebarWidth,
  shouldAutoOpenMobileDrawer,
  useIsMobileViewport,
  useMobileViewportLock,
} from '../responsive';
import { readCurrentRoute, type NaraRoute } from '../router';
import {
  SEND_MODE_STORAGE_KEY,
  formatShortcutForDisplay,
  getActivePwaAliasCombos,
  isComposerSendMode,
  loadComposerSendMode,
  loadShortcutOverrides,
  resolveShortcutBindings,
  saveComposerSendMode,
  saveShortcutOverrides,
  type ComposerSendMode,
  type ShortcutActionId,
  type ShortcutOverrides,
} from '../shortcuts';
import {
  GROUP_BY_PROJECT_STORAGE_KEY,
  TIME_RANGE_STORAGE_KEY,
  WAITING_ON_STORAGE_KEY,
  applyThreadFilterStorageEvent,
  areThreadFiltersEqual,
  diffThreadFilters,
  loadThreadFilters,
  readThreadFilterInvalidationGenerations,
  saveThreadFiltersPatch,
  threadProjectFilterStorageKey,
  type ThreadFilterInvalidationGenerations,
  type ThreadFiltersState,
} from '../threadFilters';
import type { DisplayShortcuts } from './types';

export interface UseAppPreferencesParams {
  authScopeKey: string;
  authScopeKeyRef: MutableRefObject<string>;
  isMac: boolean;
  routeRef: MutableRefObject<NaraRoute>;
  signingOutScopeRef: MutableRefObject<string | null>;
  shellSwipeBlockedRef: MutableRefObject<boolean>;
  setAccountOpen: Dispatch<SetStateAction<boolean>>;
}

export function useAppPreferences({
  authScopeKey,
  authScopeKeyRef,
  isMac,
  routeRef,
  signingOutScopeRef,
  shellSwipeBlockedRef,
  setAccountOpen,
}: UseAppPreferencesParams) {
  const isMobile = useIsMobileViewport();
  useMobileViewportLock();
  const [desktopSidebarOpen, setDesktopSidebarOpen] = useState(true);
  const [mobileDrawerOpen, setMobileDrawerOpenRaw] = useState(() =>
    shouldAutoOpenMobileDrawer(readCurrentRoute()),
  );
  const [desktopRightSidebarOpen, setDesktopRightSidebarOpen] = useState(false);
  const [mobileRightDrawerOpen, setMobileRightDrawerOpenRaw] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState<number>(loadSidebarWidth);
  const [resizingSidebar, setResizingSidebar] = useState(false);
  const [rightSidebarWidth, setRightSidebarWidth] = useState<number>(loadRightSidebarWidth);
  const [resizingRightSidebar, setResizingRightSidebar] = useState(false);
  const prevIsMobileRef = useRef<boolean>(isMobile);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const setMobileDrawerOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setMobileDrawerOpenRaw((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next;
      if (resolved) setMobileRightDrawerOpenRaw(false);
      return resolved;
    });
  }, []);

  const setMobileRightDrawerOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      setMobileRightDrawerOpenRaw((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (resolved) {
          setMobileDrawerOpenRaw(false);
          setAccountOpen(false);
        }
        return resolved;
      });
    },
    [setAccountOpen],
  );

  const sidebarOpen = isMobile ? mobileDrawerOpen : desktopSidebarOpen;
  const setSidebarOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (isMobile) {
        setMobileDrawerOpen(next);
      } else {
        setDesktopSidebarOpen(next);
      }
    },
    [isMobile, setMobileDrawerOpen],
  );

  const rightSidebarOpen = isMobile ? mobileRightDrawerOpen : desktopRightSidebarOpen;
  const setRightSidebarOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      if (isMobile) {
        setMobileRightDrawerOpen(next);
      } else {
        setDesktopRightSidebarOpen(next);
      }
    },
    [isMobile, setMobileRightDrawerOpen],
  );

  useEffect(() => {
    const prev = prevIsMobileRef.current;
    prevIsMobileRef.current = isMobile;
    if (!prev && isMobile) {
      setMobileDrawerOpenRaw(shouldAutoOpenMobileDrawer(routeRef.current));
      setMobileRightDrawerOpenRaw(false);
      setAccountOpen(false);
    } else if (prev && !isMobile) {
      setMobileRightDrawerOpenRaw(false);
    }
  }, [isMobile, routeRef, setAccountOpen]);

  const [filtersState, setFiltersState] = useState<{
    scope: string;
    filters: ThreadFiltersState;
  }>(() => ({
    scope: authScopeKey,
    filters: loadThreadFilters(authScopeKey),
  }));
  const filters =
    filtersState.scope === authScopeKey
      ? filtersState.filters
      : loadThreadFilters(authScopeKey);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const filterSessionGenRef = useRef<{
    scope: string;
    gens: ThreadFilterInvalidationGenerations;
  }>({
    scope: authScopeKey,
    gens: readThreadFilterInvalidationGenerations(authScopeKey),
  });
  if (filterSessionGenRef.current.scope !== authScopeKey) {
    filterSessionGenRef.current = {
      scope: authScopeKey,
      gens: readThreadFilterInvalidationGenerations(authScopeKey),
    };
  }

  useEffect(() => {
    const loaded = loadThreadFilters(authScopeKey);
    setFiltersState((prev) =>
      prev.scope === authScopeKey && areThreadFiltersEqual(prev.filters, loaded)
        ? prev
        : { scope: authScopeKey, filters: loaded },
    );
  }, [authScopeKey]);

  const handleFiltersChange = useCallback(
    (next: ThreadFiltersState, patch?: Partial<ThreadFiltersState>) => {
      const effectivePatch = patch ?? diffThreadFilters(filtersRef.current, next);
      const storageScope =
        signingOutScopeRef.current && signingOutScopeRef.current === authScopeKey
          ? null
          : authScopeKey;
      saveThreadFiltersPatch(
        effectivePatch,
        storageScope,
        undefined,
        storageScope ? filterSessionGenRef.current.gens : undefined,
      );
      setFiltersState((prev) => {
        const base = prev.scope === authScopeKey ? prev.filters : loadThreadFilters(authScopeKey);
        const updated = { ...base, ...effectivePatch };
        return prev.scope === authScopeKey && areThreadFiltersEqual(prev.filters, updated)
          ? prev
          : { scope: authScopeKey, filters: updated };
      });
    },
    [authScopeKey, signingOutScopeRef],
  );

  const [dismissedAgentNetDevices, setDismissedAgentNetDevices] = useState<Set<string>>(() =>
    readDismissedAgentNetPromptDevices(authScopeKey),
  );
  useEffect(() => {
    setDismissedAgentNetDevices(readDismissedAgentNetPromptDevices(authScopeKey));
    if (!authScopeKey || typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      if (!isAgentNetPromptStorageEvent(event, authScopeKey)) return;
      setDismissedAgentNetDevices(readDismissedAgentNetPromptDevices(authScopeKey));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [authScopeKey]);

  const handleDismissAgentNetPrompt = useCallback(
    (deviceId: string) => {
      setDismissedAgentNetDevices((prev) =>
        dismissAgentNetPromptDevice(authScopeKeyRef.current, deviceId, prev),
      );
    },
    [authScopeKeyRef],
  );

  const [theme, setTheme] = useState<ThemeMode>(() => readThemeMode());
  const themeRef = useRef(theme);
  themeRef.current = theme;
  const [palette, setPalette] = useState<ColorPaletteId>(() => readColorPalette());
  const [textSize, setTextSize] = useState<TextSize>(() => readTextSize());
  const [colorBlind, setColorBlind] = useState<boolean>(() => readColorBlind());
  const [shortcutOverrides, setShortcutOverrides] = useState<ShortcutOverrides>(
    loadShortcutOverrides,
  );
  const shortcutBindings = useMemo(
    () => resolveShortcutBindings(shortcutOverrides),
    [shortcutOverrides],
  );
  const [sendMode, setSendMode] = useState<ComposerSendMode>(loadComposerSendMode);
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<DefaultPermissionMode>(
    DEFAULT_PERMISSION_MODE,
  );
  const isRecordingShortcutRef = useRef(false);

  const handleChangeSendMode = useCallback((next: ComposerSendMode) => {
    setSendMode(next);
    saveComposerSendMode(next);
  }, []);

  useEffect(() => {
    setDefaultPermissionMode(loadDefaultPermissionMode(authScopeKey));
  }, [authScopeKey]);

  const handleChangeDefaultPermissionMode = useCallback(
    (next: DefaultPermissionMode) => {
      setDefaultPermissionMode(next);
      saveDefaultPermissionMode(authScopeKey, next);
    },
    [authScopeKey],
  );

  useEffect(() => {
    const permKey = defaultPermissionModeStorageKey(authScopeKey);
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SEND_MODE_STORAGE_KEY) {
        setSendMode(isComposerSendMode(event.newValue) ? event.newValue : loadComposerSendMode());
      }
      if (permKey && (event.key === null || event.key === permKey)) {
        setDefaultPermissionMode(
          event.key === permKey
            ? normalizeDefaultPermissionMode(event.newValue)
            : loadDefaultPermissionMode(authScopeKey),
        );
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [authScopeKey]);

  const handleUpdateShortcut = useCallback((actionId: ShortcutActionId, combo: string) => {
    setShortcutOverrides((prev) => {
      const next: ShortcutOverrides = { ...prev, [actionId]: combo };
      saveShortcutOverrides(next);
      return next;
    });
  }, []);

  const handleResetShortcut = useCallback((actionId: ShortcutActionId) => {
    setShortcutOverrides((prev) => {
      const next: ShortcutOverrides = { ...prev };
      delete next[actionId];
      saveShortcutOverrides(next);
      return next;
    });
  }, []);

  const handleResetAllShortcuts = useCallback(() => {
    setShortcutOverrides({});
    saveShortcutOverrides({});
  }, []);

  const handleRecordingChange = useCallback((recording: boolean) => {
    isRecordingShortcutRef.current = recording;
  }, []);

  const startSidebarResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (isMobile) return;
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      let latestWidth = startWidth;
      setResizingSidebar(true);

      const onMove = (ev: PointerEvent) => {
        latestWidth = clampSidebarWidth(startWidth + (ev.clientX - startX));
        setSidebarWidth(latestWidth);
      };
      const onUp = () => {
        setResizingSidebar(false);
        saveSidebarWidth(latestWidth);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [isMobile, sidebarWidth],
  );

  const resetSidebarWidth = useCallback(() => {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    saveSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const handleSidebarResizerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (isMobile) return;
      const next = computeNextSidebarWidthForKey(sidebarWidth, e.key, e.shiftKey);
      if (next === null) return;
      e.preventDefault();
      setSidebarWidth(next);
      saveSidebarWidth(next);
    },
    [isMobile, sidebarWidth],
  );

  const startRightSidebarResize = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>, maxWidth?: number) => {
      if (isMobile) return;
      e.preventDefault();
      const target = e.currentTarget;
      const pointerId = e.pointerId;
      if (typeof target.setPointerCapture === 'function') {
        try {
          target.setPointerCapture(pointerId);
        } catch {
          void 0;
        }
      }
      const startX = e.clientX;
      const startWidth = clampRightSidebarWidth(rightSidebarWidth, maxWidth);
      let latestWidth = startWidth;
      setResizingRightSidebar(true);

      const onMove = (ev: PointerEvent) => {
        latestWidth = clampRightSidebarWidth(startWidth - (ev.clientX - startX), maxWidth);
        setRightSidebarWidth(latestWidth);
      };
      const onUp = () => {
        setResizingRightSidebar(false);
        saveRightSidebarWidth(latestWidth);
        if (typeof target.releasePointerCapture === 'function') {
          try {
            target.releasePointerCapture(pointerId);
          } catch {
            void 0;
          }
        }
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    },
    [isMobile, rightSidebarWidth],
  );

  const resetRightSidebarWidth = useCallback(() => {
    setRightSidebarWidth(RIGHT_SIDEBAR_DEFAULT_WIDTH);
    saveRightSidebarWidth(RIGHT_SIDEBAR_DEFAULT_WIDTH);
  }, []);

  const handleRightSidebarResizerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLDivElement>, maxWidth?: number) => {
      if (isMobile) return;
      const next = computeNextRightSidebarWidthForKey(
        rightSidebarWidth,
        e.key,
        e.shiftKey,
        maxWidth,
      );
      if (next === null) return;
      e.preventDefault();
      setRightSidebarWidth(next);
      saveRightSidebarWidth(next);
    },
    [isMobile, rightSidebarWidth],
  );

  const handleShellTouchStart = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      if (
        !isMobile ||
        shellSwipeBlockedRef.current ||
        e.touches.length !== 1 ||
        isInsideHorizontalScroller(e.target, e.currentTarget)
      ) {
        touchStartRef.current = null;
        return;
      }
      const touch = e.touches[0]!;
      touchStartRef.current = { x: touch.clientX, y: touch.clientY };
    },
    [isMobile, shellSwipeBlockedRef],
  );

  const handleShellTouchEnd = useCallback(
    (e: ReactTouchEvent<HTMLDivElement>) => {
      const start = touchStartRef.current;
      touchStartRef.current = null;
      if (!isMobile || !start || e.changedTouches.length === 0) return;
      const touch = e.changedTouches[0]!;
      const action = classifyDrawerSwipe({
        startX: start.x,
        startY: start.y,
        endX: touch.clientX,
        endY: touch.clientY,
        drawerOpen: mobileDrawerOpen,
      });
      if (action === 'open') {
        setMobileDrawerOpen(true);
      } else if (action === 'close') {
        setMobileDrawerOpen(false);
      }
    },
    [isMobile, mobileDrawerOpen],
  );

  const handleThemeChange = useCallback((next: ThemeMode) => {
    setTheme(next);
    persistThemeMode(next);
  }, []);

  const handlePaletteChange = useCallback((next: ColorPaletteId) => {
    setPalette(next);
    persistColorPalette(next);
  }, []);

  const handleTextSizeChange = useCallback((next: TextSize) => {
    setTextSize(next);
    persistTextSize(next);
  }, []);

  const handleColorBlindChange = useCallback((next: boolean) => {
    setColorBlind(next);
    persistColorBlind(next);
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === 'system') {
      root.removeAttribute('data-theme');
    } else {
      root.setAttribute('data-theme', theme);
    }
    const pal = getColorPalette(palette);
    syncThemeColorMeta(theme, {
      light: isMobile ? pal.lightSurface : pal.lightShell,
      dark: isMobile ? pal.darkSurface : pal.darkShell,
    });
  }, [theme, palette, isMobile]);

  useEffect(() => {
    applyPaletteToRoot(document.documentElement, palette);
  }, [palette]);

  useEffect(() => {
    applyAppleDeviceToRoot(document.documentElement, isMac);
  }, [isMac]);

  useEffect(() => {
    applyTextSizeToRoot(document.documentElement, textSize);
  }, [textSize]);

  useEffect(() => {
    applyColorBlindToRoot(document.documentElement, colorBlind);
  }, [colorBlind]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === THEME_STORAGE_KEY) {
        setTheme(readThemeMode());
      }
      if (event.key === null || event.key === PALETTE_STORAGE_KEY) {
        setPalette(readColorPalette());
      }
      if (event.key === null || event.key === TEXT_SIZE_STORAGE_KEY) {
        setTextSize(readTextSize());
      }
      if (event.key === null || event.key === COLOR_BLIND_STORAGE_KEY) {
        setColorBlind(readColorBlind());
      }
      if (event.key === 'nara_shortcuts_v1') {
        setShortcutOverrides(loadShortcutOverrides());
      } else if (event.key === 'nara_sidebar_width') {
        setSidebarWidth(loadSidebarWidth());
      } else if (event.key === RIGHT_SIDEBAR_WIDTH_STORAGE_KEY) {
        setRightSidebarWidth(loadRightSidebarWidth());
      }
      const currentScope = authScopeKeyRef.current;
      const projectFilterKey = threadProjectFilterStorageKey(currentScope);
      if (
        event.key === null ||
        event.key === TIME_RANGE_STORAGE_KEY ||
        event.key === WAITING_ON_STORAGE_KEY ||
        event.key === GROUP_BY_PROJECT_STORAGE_KEY ||
        (projectFilterKey !== null && event.key === projectFilterKey)
      ) {
        setFiltersState((prev) => {
          const base = prev.scope === currentScope ? prev.filters : loadThreadFilters(currentScope);
          const nextFilters = applyThreadFilterStorageEvent(base, event.key, currentScope);
          if (!nextFilters) return prev;
          return prev.scope === currentScope && areThreadFiltersEqual(prev.filters, nextFilters)
            ? prev
            : { scope: currentScope, filters: nextFilters };
        });
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [authScopeKeyRef]);

  const [allowPwaAliases, setAllowPwaAliases] = useState(() =>
    supportsStandaloneWindowShortcuts(detectPwaEnvironment()),
  );
  useEffect(() => {
    const refresh = () =>
      setAllowPwaAliases(supportsStandaloneWindowShortcuts(detectPwaEnvironment()));
    const displayMode = window.matchMedia?.('(display-mode: standalone)');
    displayMode?.addEventListener?.('change', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      displayMode?.removeEventListener?.('change', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const displayShortcuts = useMemo<DisplayShortcuts>(() => {
    const show = (id: keyof DisplayShortcuts) =>
      formatShortcutForDisplay(
        shortcutBindings[id] || getActivePwaAliasCombos(id, shortcutBindings, allowPwaAliases)[0] || '',
        isMac,
      );
    return {
      commandPalette: show('commandPalette'),
      toggleSidebar: show('toggleSidebar'),
      toggleRightSidebar: show('toggleRightSidebar'),
      searchThreads: show('searchThreads'),
      newThread: show('newThread'),
      goThreads: show('goThreads'),
      goAutomations: show('goAutomations'),
      goProjects: show('goProjects'),
      goStatus: show('goStatus'),
      openPreferences: show('openPreferences'),
      openShortcuts: show('openShortcuts'),
      closeTab: show('closeTab'),
      cycleTheme: show('cycleTheme'),
      sendMessage: show('sendMessage'),
    };
  }, [shortcutBindings, isMac, allowPwaAliases]);

  return {
    isMobile,
    desktopSidebarOpen,
    mobileDrawerOpen,
    setMobileDrawerOpen,
    sidebarOpen,
    setSidebarOpen,
    sidebarWidth,
    resizingSidebar,
    startSidebarResize,
    resetSidebarWidth,
    handleSidebarResizerKeyDown,
    desktopRightSidebarOpen,
    mobileRightDrawerOpen,
    setMobileRightDrawerOpen,
    rightSidebarOpen,
    setRightSidebarOpen,
    rightSidebarWidth,
    resizingRightSidebar,
    startRightSidebarResize,
    resetRightSidebarWidth,
    handleRightSidebarResizerKeyDown,
    handleShellTouchStart,
    handleShellTouchEnd,
    filters,
    handleFiltersChange,
    dismissedAgentNetDevices,
    handleDismissAgentNetPrompt,
    theme,
    themeRef,
    palette,
    textSize,
    colorBlind,
    handleThemeChange,
    handlePaletteChange,
    handleTextSizeChange,
    handleColorBlindChange,
    shortcutOverrides,
    shortcutBindings,
    displayShortcuts,
    isRecordingShortcutRef,
    handleUpdateShortcut,
    handleResetShortcut,
    handleResetAllShortcuts,
    handleRecordingChange,
    sendMode,
    handleChangeSendMode,
    defaultPermissionMode,
    handleChangeDefaultPermissionMode,
  };
}
