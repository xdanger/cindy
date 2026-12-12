import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  LayoutDashboard,
  ListChecks,
  Monitor,
  PanelRight,
  RotateCcw,
  Settings2,
} from 'lucide-react';
import {
  PLUGIN_COLLECTION,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  type PluginDirectoryRequest,
  type PluginModelPickerRequest,
  type PluginModelSelection,
  type PluginNativeIntent,
  type PluginPageConfirm,
  type PluginPageDocument,
  type PluginPageFetchResult,
  type PluginPagePoll,
} from '@cindy/device-link';
import { api } from '../api';
import { useI18n } from '../i18n';
import { observeNaraHostTheme } from '../mcpApps/hostTheme';
import {
  invokePluginAction,
  isHostOpenableSurface,
  isModelPickerResultRejected,
  isPluginLeaseInvalidatedError,
  isRemotePluginActionUnsupportedError,
  listRunnerPlugins,
  loadPluginPageAssets,
  parsePluginPageDocument,
  type NaraInstalledPlugin,
  type NaraPluginPageSurface,
} from '../plugins/pluginClient';
import {
  mountPluginSandbox,
  normalizePluginExternalUrl,
  openPluginExternalWindow,
  type PluginSandboxController,
} from '../plugins/pluginSandboxFrame';
import { preparePluginPageSrcdoc } from '../plugins/pluginSandboxHtml';
import { readPluginSandboxTheme } from '../plugins/pluginTheme';
import {
  ArchivedThreadLookupContext,
  BuddyLookupContext,
  parseSessionDeepLink,
  sessionDeepLinkHref,
  type SessionDeepLink,
} from '../messageLinks';
import {
  resolveInternalNaraLink,
  type PluginPageRouteSurface,
} from '../router';
import {
  getDefaultLocalStorage,
  readStorageItem,
  registerAccountStorePrefix,
  removeStorageItem,
  writeStorageItem,
} from '../scopedStorage';
import { makeThreadKey } from '../threadKey';
import type { RunnerDevice } from '../types';
import { useInternalLinkNavigator } from './NaraLink';
import {
  PluginConfirmDialog,
  PluginDirectoryModal,
  PluginExternalLinkDialog,
  PluginModelPickerModal,
} from './PluginDialogs';

const PLUGIN_DRAFT_PREFIX = 'nara.pluginDraft.v1:';
registerAccountStorePrefix(PLUGIN_DRAFT_PREFIX);

const PAGE_POLL_INTERVAL_MS = 900;

function draftStorageKey(
  authScopeKey: string,
  runnerId: string,
  pluginId: string,
  surface: PluginPageRouteSurface,
  key: string,
): string | null {
  if (!authScopeKey || !key || key.length > 128) return null;
  return `${PLUGIN_DRAFT_PREFIX}${authScopeKey}:${encodeURIComponent(runnerId)}:${encodeURIComponent(pluginId)}:${encodeURIComponent(surface)}:${encodeURIComponent(key)}`;
}

function readPluginDraft(
  authScopeKey: string,
  runnerId: string,
  pluginId: string,
  surface: PluginPageRouteSurface,
  key: string,
): { ok: true; value: unknown } | { ok: false } {
  const fullKey = draftStorageKey(authScopeKey, runnerId, pluginId, surface, key);
  if (!fullKey) return { ok: false };
  const raw = readStorageItem(getDefaultLocalStorage(), fullKey);
  if (raw === null) return { ok: true, value: null };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: true, value: null };
  }
}

function writePluginDraft(
  authScopeKey: string,
  runnerId: string,
  pluginId: string,
  surface: PluginPageRouteSurface,
  key: string,
  value: unknown,
): void {
  const fullKey = draftStorageKey(authScopeKey, runnerId, pluginId, surface, key);
  if (!fullKey) throw new Error('PLUGIN_DRAFT_INVALID_KEY');
  const storage = getDefaultLocalStorage();
  if (value === undefined || value === null) {
    if (!removeStorageItem(storage, fullKey)) {
      throw new Error('PLUGIN_DRAFT_WRITE_FAILED');
    }
    return;
  }
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string' || serialized.length > 64 * 1024) {
    throw new Error('PLUGIN_DRAFT_TOO_LARGE');
  }
  if (!writeStorageItem(storage, fullKey, serialized)) {
    throw new Error('PLUGIN_DRAFT_WRITE_FAILED');
  }
}

function parsePluginSessionLink(rawUrl: string): SessionDeepLink | null {
  const trimmed = rawUrl.trim();
  const direct = parseSessionDeepLink(trimmed);
  if (direct) return direct;
  if (/^cindy:\/\/sessions\//i.test(trimmed)) {
    return parseSessionDeepLink(trimmed.replace(/^cindy:\/\/sessions\//i, 'cindy://session/'));
  }
  return null;
}

function SurfaceIcon({ surface }: { surface: PluginPageRouteSurface }) {
  if (surface === 'panel') return <PanelRight size={14} aria-hidden="true" />;
  if (surface === 'taskView') return <ListChecks size={14} aria-hidden="true" />;
  if (surface === 'settings') return <Settings2 size={14} aria-hidden="true" />;
  return <LayoutDashboard size={14} aria-hidden="true" />;
}

export function PluginPageView({
  runnerId,
  pluginId,
  surface,
  runners,
  authScopeKey,
  covered = false,
  leadingControl,
  onOpenPluginSettings,
  onSwitchSurface,
  onOpenTask,
  onBackToPlugins,
  onToast,
}: {
  runnerId: string;
  pluginId: string;
  surface: PluginPageRouteSurface;
  runners: readonly RunnerDevice[];
  authScopeKey: string;
  covered?: boolean;
  leadingControl?: ReactNode;
  onOpenPluginSettings: (runnerId: string, pluginId: string) => void;
  onSwitchSurface: (runnerId: string, pluginId: string, surface: PluginPageRouteSurface) => void;
  onOpenTask: (threadId: string) => void;
  onBackToPlugins: () => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t, locale } = useI18n();
  const navigateInternal = useInternalLinkNavigator();
  const isArchivedThread = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);
  const navigateInternalRef = useRef(navigateInternal);
  navigateInternalRef.current = navigateInternal;
  const isArchivedThreadRef = useRef(isArchivedThread);
  isArchivedThreadRef.current = isArchivedThread;
  const buddiesRef = useRef(buddies);
  buddiesRef.current = buddies;

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const sandboxRef = useRef<PluginSandboxController | null>(null);
  const pageIdRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const afterSeqRef = useRef(0);
  const deliverySeqRef = useRef(0);
  const guestReadyRef = useRef(false);
  const pollInFlightGenRef = useRef<number | null>(null);
  const consecutivePollFailuresRef = useRef(0);
  const autoRecoverCountRef = useRef(0);
  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );
  const hiddenOrCovered = covered || !docVisible;
  const hiddenOrCoveredRef = useRef(hiddenOrCovered);
  hiddenOrCoveredRef.current = hiddenOrCovered;
  const seenNoticesRef = useRef(new Set<string>());
  const acknowledgedIntentIdsRef = useRef(new Set<string>());
  const intentQueueRef = useRef<PluginNativeIntent[]>([]);
  const activeIntentRef = useRef<PluginNativeIntent | null>(null);
  const deferredActionsRef = useRef<
    Array<
      | { kind: 'session'; link: SessionDeepLink }
      | { kind: 'link'; url: string }
      | { kind: 'notice'; id: string; text: string }
    >
  >([]);
  const hostCoveredRef = useRef(false);
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onOpenTaskRef = useRef(onOpenTask);
  onOpenTaskRef.current = onOpenTask;

  const runner = useMemo(
    () => runners.find((r) => r.deviceId === runnerId) ?? null,
    [runners, runnerId],
  );
  const runnerOnline = Boolean(runner?.online && runner?.remoteControlEnabled);
  const runnerOnlineRef = useRef(runnerOnline);
  runnerOnlineRef.current = runnerOnline;

  const [phase, setPhase] = useState<'loading' | 'ready' | 'offline' | 'unsupported' | 'error'>(
    'loading',
  );
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const wasHiddenOrCoveredRef = useRef(hiddenOrCovered);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [doc, setDoc] = useState<PluginPageDocument | null>(null);
  const pluginMetaScopeKey = `${authScopeKey}:${runnerId}:${pluginId}`;
  const [pluginMetaState, setPluginMetaState] = useState<{
    scopeKey: string;
    plugin: NaraInstalledPlugin;
  } | null>(null);
  const pluginMeta =
    pluginMetaState && pluginMetaState.scopeKey === pluginMetaScopeKey
      ? pluginMetaState.plugin
      : null;
  const [navCanGoBack, setNavCanGoBack] = useState(false);
  const [navTitle, setNavTitle] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [activeConfirm, setActiveConfirm] = useState<PluginPageConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [activeDirectory, setActiveDirectory] = useState<PluginDirectoryRequest | null>(null);
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [activeModelPicker, setActiveModelPicker] = useState<PluginModelPickerRequest | null>(null);
  const [modelPickerBusy, setModelPickerBusy] = useState(false);
  const [modelPickerError, setModelPickerError] = useState<string | null>(null);
  const [pendingLink, setPendingLink] = useState<{
    url: string;
    intentId?: string;
    pageId?: string;
    gen?: number;
  } | null>(null);
  const pendingLinkRef = useRef(pendingLink);
  pendingLinkRef.current = pendingLink;

  useEffect(() => {
    const syncVisibility = () => {
      setDocVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', syncVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncVisibility);
    };
  }, []);

  const navigateToSessionLink = useCallback(
    (link: SessionDeepLink) => {
      const search = typeof window !== 'undefined' ? window.location.search : '';
      const href = sessionDeepLinkHref(
        link,
        runnerId,
        isArchivedThreadRef.current,
        search,
        buddiesRef.current,
      );
      if (href && navigateInternalRef.current) {
        const resolved = resolveInternalNaraLink(href);
        if (resolved && !resolved.requiresReload) {
          navigateInternalRef.current(resolved);
          return;
        }
      }
      onOpenTaskRef.current(makeThreadKey(link.deviceId || runnerId, link.sessionId));
    },
    [runnerId],
  );

  const closeActive = useCallback(() => {
    sandboxRef.current?.dispose();
    sandboxRef.current = null;
    const prevId = pageIdRef.current;
    pageIdRef.current = null;
    if (prevId) {
      void invokePluginAction(
        runnerId,
        pluginId,
        'close',
        { pageId: prevId },
        { locale },
      ).catch(() => undefined);
    }
  }, [locale, pluginId, runnerId]);

  const setPendingLinkState = useCallback(
    (
      next: {
        url: string;
        intentId?: string;
        pageId?: string;
        gen?: number;
      } | null,
    ) => {
      pendingLinkRef.current = next;
      setPendingLink(next);
    },
    [],
  );

  const clearDialogs = useCallback(() => {
    setActiveConfirm(null);
    setConfirmBusy(false);
    setActiveDirectory(null);
    setDirectoryBusy(false);
    setActiveModelPicker(null);
    setModelPickerBusy(false);
    setModelPickerError(null);
    setPendingLinkState(null);
  }, [setPendingLinkState]);

  const handleLeaseInvalidated = useCallback(
    (gen: number, code: string) => {
      if (generationRef.current !== gen || !runnerOnlineRef.current) return;
      guestReadyRef.current = false;
      hostCoveredRef.current = false;
      closeActive();
      clearDialogs();
      intentQueueRef.current = [];
      activeIntentRef.current = null;
      deferredActionsRef.current = [];
      if (autoRecoverCountRef.current < 1) {
        autoRecoverCountRef.current += 1;
        setReloadNonce((n) => n + 1);
        return;
      }
      setErrorCode(code);
      setPhase('error');
    },
    [clearDialogs, closeActive],
  );

  const isForegroundInteractive = useCallback(
    () => !hiddenOrCoveredRef.current && !hostCoveredRef.current,
    [],
  );

  const acknowledgeIntent = useCallback(
    async (activePageId: string, intentId: string): Promise<boolean> => {
      try {
        await invokePluginAction(
          runnerId,
          pluginId,
          'intent:ack',
          { pageId: activePageId, intentId },
          { locale },
        );
        acknowledgedIntentIdsRef.current.add(intentId);
        return true;
      } catch {
        return false;
      }
    },
    [locale, pluginId, runnerId],
  );

  const processNextIntent = useCallback(
    (gen: number) => {
      if (generationRef.current !== gen || !isForegroundInteractive()) return;
      if (activeIntentRef.current || pendingLinkRef.current) return;
      const activePageId = pageIdRef.current;
      if (!activePageId) return;

      while (intentQueueRef.current.length > 0) {
        const next = intentQueueRef.current.shift()!;
        if (acknowledgedIntentIdsRef.current.has(next.id)) continue;
        activeIntentRef.current = next;

        if (next.kind === 'preview' && next.url) {
          const safeUrl = normalizePluginExternalUrl(next.url, {
            allowLoopback: false,
            allowHttp: true,
          });
          if (safeUrl) {
            setPendingLinkState({ url: safeUrl, intentId: next.id, pageId: activePageId, gen });
            return;
          }
          onToastRef.current?.(t('plugins.link.blocked'), 'error');
          void acknowledgeIntent(activePageId, next.id).finally(() => {
            if (activeIntentRef.current?.id === next.id) {
              activeIntentRef.current = null;
            }
            if (generationRef.current === gen) {
              processNextIntent(gen);
            }
          });
          return;
        }

        if (next.kind === 'task' && next.taskId) {
          const taskId = next.taskId;
          void acknowledgeIntent(activePageId, next.id).then((acked) => {
            if (activeIntentRef.current?.id === next.id) {
              activeIntentRef.current = null;
            }
            if (generationRef.current !== gen) return;
            if (!acked) {
              processNextIntent(gen);
              return;
            }
            if (isForegroundInteractive()) {
              navigateToSessionLink({
                sessionId: taskId,
                deviceId: null,
                messageClientId: null,
              });
            } else {
              deferredActionsRef.current.push({
                kind: 'session',
                link: { sessionId: taskId, deviceId: null, messageClientId: null },
              });
            }
          });
          return;
        }

        onToastRef.current?.(t('plugins.intent.desktopOnly'), 'info');
        void acknowledgeIntent(activePageId, next.id).finally(() => {
          if (activeIntentRef.current?.id === next.id) {
            activeIntentRef.current = null;
          }
          if (generationRef.current === gen) {
            processNextIntent(gen);
          }
        });
        return;
      }
    },
    [acknowledgeIntent, isForegroundInteractive, navigateToSessionLink, setPendingLinkState, t],
  );

  const flushDeferredWork = useCallback(
    (gen: number) => {
      if (generationRef.current !== gen || !isForegroundInteractive()) return;
      if (deferredActionsRef.current.length > 0) {
        const remaining: typeof deferredActionsRef.current = [];
        for (const action of deferredActionsRef.current) {
          if (action.kind === 'notice') {
            onToastRef.current?.(action.text, 'info');
          } else {
            remaining.push(action);
          }
        }
        deferredActionsRef.current = remaining;
      }
      if (activeIntentRef.current || pendingLinkRef.current) return;
      while (deferredActionsRef.current.length > 0) {
        if (!isForegroundInteractive()) break;
        const action = deferredActionsRef.current.shift()!;
        if (action.kind === 'session') {
          navigateToSessionLink(action.link);
          return;
        }
        if (action.kind === 'link') {
          setPendingLinkState({ url: action.url });
          return;
        }
      }
      processNextIntent(gen);
    },
    [isForegroundInteractive, navigateToSessionLink, processNextIntent, setPendingLinkState],
  );

  const runPollOnce = useCallback(
    async (gen: number) => {
      if (
        generationRef.current !== gen ||
        !guestReadyRef.current ||
        pollInFlightGenRef.current === gen ||
        hiddenOrCoveredRef.current ||
        hostCoveredRef.current
      ) {
        return;
      }
      const activePageId = pageIdRef.current;
      const sandbox = sandboxRef.current;
      if (!activePageId || !sandbox) return;
      pollInFlightGenRef.current = gen;
      try {
        const poll = await invokePluginAction<PluginPagePoll>(
          runnerId,
          pluginId,
          'poll',
          { pageId: activePageId, after: afterSeqRef.current },
          { locale },
        );
        if (generationRef.current !== gen || !poll || typeof poll !== 'object') return;
        consecutivePollFailuresRef.current = 0;
        autoRecoverCountRef.current = 0;
        const events = Array.isArray(poll.events) ? poll.events : [];
        if (events.length > 0 || poll.unreadAt !== undefined) {
          sandbox.send({
            type: 'events',
            deliveryId: ++deliverySeqRef.current,
            events,
            ...(poll.unreadAt !== undefined ? { unreadAt: poll.unreadAt } : {}),
          });
        }
        const freshNotices: Array<{ id: string; text: string }> = [];
        for (const notice of Array.isArray(poll.notifications) ? poll.notifications : []) {
          if (notice?.id && notice.text && !seenNoticesRef.current.has(notice.id)) {
            seenNoticesRef.current.add(notice.id);
            freshNotices.push({ id: notice.id, text: notice.text });
          }
        }
        if (!isForegroundInteractive()) {
          for (const notice of freshNotices) {
            deferredActionsRef.current.push({ kind: 'notice', id: notice.id, text: notice.text });
          }
          return;
        }
        for (const notice of freshNotices) {
          onToastRef.current?.(notice.text, 'info');
        }
        const confirms = Array.isArray(poll.confirms) ? poll.confirms : [];
        setActiveConfirm((prev) => {
          if (confirms.length === 0) return null;
          if (prev && confirms.some((c) => c.id === prev.id)) return prev;
          return confirms[0] ?? null;
        });
        const directories = Array.isArray(poll.directories) ? poll.directories : [];
        setActiveDirectory((prev) => {
          if (directories.length === 0) return null;
          if (prev && directories.some((d) => d.id === prev.id)) return prev;
          return directories[0] ?? null;
        });
        const pickers = Array.isArray(poll.modelPickers) ? poll.modelPickers : [];
        setActiveModelPicker((prev) => {
          if (pickers.length === 0) {
            setModelPickerError(null);
            return null;
          }
          if (prev && pickers.some((m) => m.requestId === prev.requestId)) return prev;
          setModelPickerError(null);
          return pickers[0] ?? null;
        });
        if (isForegroundInteractive()) {
          for (const intent of Array.isArray(poll.intents) ? poll.intents : []) {
            if (
              intent?.id &&
              !acknowledgedIntentIdsRef.current.has(intent.id) &&
              activeIntentRef.current?.id !== intent.id &&
              !intentQueueRef.current.some((queued) => queued.id === intent.id)
            ) {
              intentQueueRef.current.push(intent);
            }
          }
          processNextIntent(gen);
        }
      } catch (err) {
        if (generationRef.current !== gen || !runnerOnlineRef.current) return;
        consecutivePollFailuresRef.current += 1;
        if (isPluginLeaseInvalidatedError(err) || consecutivePollFailuresRef.current >= 3) {
          handleLeaseInvalidated(
            gen,
            err instanceof Error ? err.message : 'PLUGIN_PAGE_CLOSED',
          );
        }
      } finally {
        if (pollInFlightGenRef.current === gen) {
          pollInFlightGenRef.current = null;
        }
      }
    },
    [handleLeaseInvalidated, isForegroundInteractive, locale, pluginId, processNextIntent, runnerId],
  );

  useEffect(() => {
    const prevHidden = wasHiddenOrCoveredRef.current;
    wasHiddenOrCoveredRef.current = hiddenOrCovered;
    if (prevHidden && !hiddenOrCovered && runnerOnline && phaseRef.current === 'unsupported') {
      autoRecoverCountRef.current = 0;
      setPhase('loading');
      setReloadNonce((n) => n + 1);
    }
  }, [hiddenOrCovered, runnerOnline]);

  useEffect(() => {
    const unsub = api.subscribeEvents((event) => {
      if (event.type !== 'remote-push') return;
      const data = event.data as { deviceId?: unknown; channel?: unknown; payload?: unknown } | null;
      if (data?.deviceId !== runnerId || data?.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL) return;
      const payload = data.payload as { collectionId?: unknown } | null;
      if (payload?.collectionId !== PLUGIN_COLLECTION) return;
      if (phaseRef.current === 'unsupported' && runnerOnlineRef.current) {
        autoRecoverCountRef.current = 0;
        setPhase('loading');
        setReloadNonce((n) => n + 1);
      }
    });
    return () => {
      unsub();
    };
  }, [runnerId]);

  useEffect(() => {
    const activePageId = pageIdRef.current;
    if (!activePageId || !guestReadyRef.current) return;
    const gen = generationRef.current;
    let cancelled = false;

    if (hiddenOrCovered) {
      hostCoveredRef.current = true;
      const suspendedLink = pendingLinkRef.current;
      if (suspendedLink) {
        if (
          suspendedLink.intentId &&
          activeIntentRef.current?.id === suspendedLink.intentId
        ) {
          const suspendedIntent = activeIntentRef.current;
          activeIntentRef.current = null;
          if (!intentQueueRef.current.some((queued) => queued.id === suspendedIntent.id)) {
            intentQueueRef.current.unshift(suspendedIntent);
          }
        } else if (!suspendedLink.intentId) {
          deferredActionsRef.current.unshift({ kind: 'link', url: suspendedLink.url });
        }
      }
      clearDialogs();
      sandboxRef.current?.send({ type: 'lifecycle', active: false });
      void invokePluginAction(
        runnerId,
        pluginId,
        'cover',
        { pageId: activePageId, hidden: true },
        { locale },
      ).catch(() => undefined);
      return () => {
        cancelled = true;
      };
    }

    const uncoverWithRetry = async () => {
      const delays = [0, 400, 900];
      let lastError: unknown;
      for (const delay of delays) {
        if (delay > 0) {
          await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
        }
        if (cancelled || generationRef.current !== gen || hiddenOrCoveredRef.current) return;
        try {
          await invokePluginAction(
            runnerId,
            pluginId,
            'cover',
            { pageId: activePageId, hidden: false },
            { locale },
          );
          if (cancelled || generationRef.current !== gen || hiddenOrCoveredRef.current) return;
          hostCoveredRef.current = false;
          sandboxRef.current?.send({ type: 'lifecycle', active: true });
          flushDeferredWork(gen);
          void runPollOnce(gen);
          return;
        } catch (err) {
          lastError = err;
          if (isPluginLeaseInvalidatedError(err)) break;
        }
      }
      if (!cancelled && generationRef.current === gen && !hiddenOrCoveredRef.current) {
        handleLeaseInvalidated(
          gen,
          lastError instanceof Error ? lastError.message : 'PLUGIN_PAGE_CLOSED',
        );
      }
    };

    void uncoverWithRetry();
    return () => {
      cancelled = true;
    };
  }, [
    clearDialogs,
    flushDeferredWork,
    handleLeaseInvalidated,
    hiddenOrCovered,
    locale,
    pluginId,
    runPollOnce,
    runnerId,
  ]);

  useEffect(() => {
    closeActive();
    const gen = ++generationRef.current;
    guestReadyRef.current = false;
    hostCoveredRef.current = false;
    afterSeqRef.current = 0;
    deliverySeqRef.current = 0;
    pollInFlightGenRef.current = null;
    consecutivePollFailuresRef.current = 0;
    seenNoticesRef.current.clear();
    acknowledgedIntentIdsRef.current.clear();
    intentQueueRef.current = [];
    activeIntentRef.current = null;
    deferredActionsRef.current = [];
    setDoc(null);
    setPluginMetaState(null);
    setNavCanGoBack(false);
    setNavTitle(null);
    setErrorCode(null);
    clearDialogs();

    if (!runnerOnline) {
      setPhase('offline');
      return;
    }

    setPhase('loading');
    let pollTimer: number | null = null;
    let stopThemeObserver: (() => void) | null = null;

    const assertCurrent = () => {
      if (generationRef.current !== gen) {
        throw new Error('PLUGIN_PAGE_STALE');
      }
    };

    const startPolling = () => {
      if (pollTimer !== null) return;
      void runPollOnce(gen);
      pollTimer = window.setInterval(() => {
        if (isForegroundInteractive()) {
          void runPollOnce(gen);
        }
      }, PAGE_POLL_INTERVAL_MS);
    };

    const handleWindowFocus = () => {
      if (generationRef.current !== gen || !guestReadyRef.current) return;
      if (isForegroundInteractive()) {
        flushDeferredWork(gen);
        void runPollOnce(gen);
      }
    };
    window.addEventListener('focus', handleWindowFocus);

    const open = async () => {
      let openedPageId: string | null = null;
      try {
        const catalog = await listRunnerPlugins(runnerId, { locale }).catch(() => null);
        assertCurrent();
        const foundPlugin = catalog?.plugins.find((p) => p.id === pluginId) ?? null;
        setPluginMetaState(
          foundPlugin ? { scopeKey: pluginMetaScopeKey, plugin: foundPlugin } : null,
        );

        if (catalog?.status === 'unsupported') {
          setPhase('unsupported');
          return;
        }
        if (foundPlugin && !foundPlugin.enabled) {
          setPhase('unsupported');
          return;
        }
        const surfaceAdvertised =
          surface === 'settings'
            ? foundPlugin?.hasMobileSettingsPage === true
            : foundPlugin?.surfaces.includes(surface) === true;
        if (!isHostOpenableSurface(surface) && !surfaceAdvertised) {
          setPhase('unsupported');
          return;
        }

        const rawDoc = await invokePluginAction(
          runnerId,
          pluginId,
          `open:${surface}`,
          { modelPickerRemoteSources: true },
          { locale },
        );
        const parsedDoc = parsePluginPageDocument(rawDoc);
        openedPageId = parsedDoc.pageId;
        if (generationRef.current !== gen) {
          void invokePluginAction(
            runnerId,
            pluginId,
            'close',
            { pageId: parsedDoc.pageId },
            { locale },
          ).catch(() => undefined);
          return;
        }
        pageIdRef.current = parsedDoc.pageId;
        setDoc(parsedDoc);

        const assets = await loadPluginPageAssets(
          runnerId,
          pluginId,
          parsedDoc,
          assertCurrent,
          { locale },
        );
        assertCurrent();

        const theme = readPluginSandboxTheme();
        const html = preparePluginPageSrcdoc(parsedDoc, assets, theme, {
          manifestId: foundPlugin?.manifestId,
        });
        const iframe = iframeRef.current;
        if (!iframe) throw new Error('PLUGIN_PAGE_FRAME_MISSING');

        const sandbox = mountPluginSandbox({
          iframe,
          html,
          colorScheme: theme.theme,
          onError: (code) => {
            if (generationRef.current !== gen) return;
            if (pollTimer !== null) {
              window.clearInterval(pollTimer);
              pollTimer = null;
            }
            stopThemeObserver?.();
            stopThemeObserver = null;
            guestReadyRef.current = false;
            hostCoveredRef.current = false;
            closeActive();
            clearDialogs();
            setErrorCode(code);
            setPhase('error');
          },
          onMessage: (payload) => {
            if (generationRef.current !== gen) return;
            if (payload.pageId !== parsedDoc.pageId) return;

            if (payload.type === 'ready') {
              guestReadyRef.current = true;
              hostCoveredRef.current = hiddenOrCoveredRef.current;
              setPhase('ready');
              sandbox.send({ type: 'lifecycle', active: !hiddenOrCoveredRef.current });
              if (hiddenOrCoveredRef.current) {
                void invokePluginAction(
                  runnerId,
                  pluginId,
                  'cover',
                  { pageId: parsedDoc.pageId, hidden: true },
                  { locale },
                ).catch(() => undefined);
              }
              startPolling();
              return;
            }
            if (payload.type === 'navigation') {
              setNavCanGoBack(payload.canGoBack === true);
              setNavTitle(
                typeof payload.title === 'string' && payload.title.trim()
                  ? payload.title.trim()
                  : null,
              );
              return;
            }
            if (payload.type === 'events-ack' && typeof payload.sequence === 'number') {
              if (payload.sequence > afterSeqRef.current) {
                afterSeqRef.current = payload.sequence;
              }
              return;
            }
            if (payload.type === 'content-rendered' && typeof payload.seenAt === 'number') {
              void invokePluginAction(
                runnerId,
                pluginId,
                'seen',
                { pageId: parsedDoc.pageId, seenAt: payload.seenAt },
                { locale },
              ).catch(() => undefined);
              return;
            }
            if (payload.type === 'post' && typeof payload.channel === 'string') {
              void invokePluginAction(
                runnerId,
                pluginId,
                'post',
                { pageId: parsedDoc.pageId, channel: payload.channel, data: payload.data },
                { locale },
              ).catch(() => undefined);
              return;
            }
            if (payload.type === 'draft:get' && typeof payload.id === 'string') {
              const result = readPluginDraft(
                authScopeKey,
                runnerId,
                pluginId,
                surface,
                String(payload.key ?? ''),
              );
              if (result.ok) {
                sandbox.send({ type: 'draft:reply', id: payload.id, value: result.value });
              } else {
                sandbox.send({ type: 'draft:reply', id: payload.id, error: true });
              }
              return;
            }
            if (payload.type === 'draft:set' && typeof payload.id === 'string') {
              try {
                writePluginDraft(
                  authScopeKey,
                  runnerId,
                  pluginId,
                  surface,
                  String(payload.key ?? ''),
                  payload.value,
                );
                sandbox.send({ type: 'draft:reply', id: payload.id, value: true });
              } catch {
                sandbox.send({ type: 'draft:reply', id: payload.id, error: true });
              }
              return;
            }
            if (payload.type === 'link' && typeof payload.url === 'string') {
              const sessionLink = parsePluginSessionLink(payload.url);
              if (sessionLink) {
                if (isForegroundInteractive() && !activeIntentRef.current && !pendingLinkRef.current) {
                  navigateToSessionLink(sessionLink);
                } else {
                  deferredActionsRef.current.push({ kind: 'session', link: sessionLink });
                }
                return;
              }
              const safeUrl = normalizePluginExternalUrl(payload.url, {
                allowLoopback: false,
                allowHttp: true,
              });
              if (!safeUrl) {
                onToastRef.current?.(t('plugins.link.blocked'), 'error');
                return;
              }
              if (isForegroundInteractive() && !activeIntentRef.current && !pendingLinkRef.current) {
                setPendingLinkState({ url: safeUrl });
              } else {
                deferredActionsRef.current.push({ kind: 'link', url: safeUrl });
              }
              return;
            }
            if (payload.type === 'resource-error') {
              onToastRef.current?.(t('plugins.error.resourceFailed'), 'error');
              return;
            }
            if (payload.type === 'fetch' && typeof payload.id === 'string') {
              const reqId = payload.id;
              void invokePluginAction<PluginPageFetchResult>(
                runnerId,
                pluginId,
                'fetch',
                {
                  pageId: parsedDoc.pageId,
                  path: String(payload.path ?? '/'),
                  method: String(payload.method ?? 'GET'),
                  ...(typeof payload.body === 'string' ? { body: payload.body } : {}),
                  ...(typeof payload.offset === 'number' ? { offset: payload.offset } : {}),
                  ...(typeof payload.revision === 'string' ? { revision: payload.revision } : {}),
                },
                { locale },
              ).then(
                (result) => {
                  if (generationRef.current !== gen) return;
                  sandboxRef.current?.send({ type: 'reply', id: reqId, result });
                },
                () => {
                  if (generationRef.current !== gen) return;
                  sandboxRef.current?.send({ type: 'reply', id: reqId, error: true });
                },
              );
            }
          },
        });
        sandboxRef.current = sandbox;

        stopThemeObserver = observeNaraHostTheme(() => {
          if (generationRef.current !== gen) return;
          const nextTheme = readPluginSandboxTheme();
          sandbox.setColorScheme(nextTheme.theme);
          sandbox.send({ type: 'theme', theme: nextTheme.theme, colors: nextTheme.colors });
        });
      } catch (err) {
        if (generationRef.current !== gen) {
          if (openedPageId && pageIdRef.current !== openedPageId) {
            void invokePluginAction(
              runnerId,
              pluginId,
              'close',
              { pageId: openedPageId },
              { locale },
            ).catch(() => undefined);
          }
          return;
        }
        closeActive();
        const msg = err instanceof Error ? err.message : String(err ?? '');
        if (isRemotePluginActionUnsupportedError(err) || /no mobile page/i.test(msg)) {
          setPhase('unsupported');
          return;
        }
        setErrorCode(msg || 'PLUGIN_PAGE_UNAVAILABLE');
        setPhase('error');
      }
    };

    void open();

    return () => {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      stopThemeObserver?.();
      window.removeEventListener('focus', handleWindowFocus);
      closeActive();
      generationRef.current += 1;
    };
  }, [
    authScopeKey,
    clearDialogs,
    closeActive,
    flushDeferredWork,
    isForegroundInteractive,
    locale,
    navigateToSessionLink,
    pluginId,
    pluginMetaScopeKey,
    reloadNonce,
    runPollOnce,
    runnerId,
    runnerOnline,
    setPendingLinkState,
    surface,
    t,
  ]);

  const handleConfirmDecision = async (confirmed: boolean) => {
    const confirm = activeConfirm;
    const activePageId = pageIdRef.current;
    if (!confirm || !activePageId || confirmBusy) return;
    const gen = generationRef.current;
    setConfirmBusy(true);
    try {
      await invokePluginAction(
        runnerId,
        pluginId,
        'answer',
        { pageId: activePageId, confirmId: confirm.id, confirmed },
        { locale },
      );
      if (generationRef.current === gen) setActiveConfirm(null);
    } catch {
      if (generationRef.current === gen) {
        onToastRef.current?.(t('plugins.error.actionFailed'), 'error');
        setActiveConfirm(null);
      }
    } finally {
      if (generationRef.current === gen) setConfirmBusy(false);
    }
  };

  const handleDirectorySubmit = async (path: string | null) => {
    const req = activeDirectory;
    const activePageId = pageIdRef.current;
    if (!req || !activePageId || directoryBusy) return;
    const gen = generationRef.current;
    setDirectoryBusy(true);
    try {
      await invokePluginAction(
        runnerId,
        pluginId,
        'answer-directory',
        { pageId: activePageId, requestId: req.id, path },
        { locale },
      );
      if (generationRef.current === gen) setActiveDirectory(null);
    } catch {
      if (generationRef.current === gen) {
        onToastRef.current?.(t('plugins.error.actionFailed'), 'error');
        setActiveDirectory(null);
      }
    } finally {
      if (generationRef.current === gen) setDirectoryBusy(false);
    }
  };

  const handleModelPickerSubmit = async (route: PluginModelSelection | null) => {
    const req = activeModelPicker;
    const activePageId = pageIdRef.current;
    if (!req || !activePageId || modelPickerBusy) return;
    const gen = generationRef.current;
    setModelPickerBusy(true);
    setModelPickerError(null);
    try {
      const result = await invokePluginAction(
        runnerId,
        pluginId,
        'answer-model-picker',
        { pageId: activePageId, requestId: req.requestId, route },
        { locale },
      );
      if (generationRef.current !== gen) return;
      if (route !== null && isModelPickerResultRejected(result)) {
        setModelPickerError(t('plugins.modelPicker.rejected'));
        return;
      }
      setActiveModelPicker(null);
      setModelPickerError(null);
    } catch {
      if (generationRef.current === gen) {
        onToastRef.current?.(t('plugins.error.actionFailed'), 'error');
        setActiveModelPicker(null);
        setModelPickerError(null);
      }
    } finally {
      if (generationRef.current === gen) setModelPickerBusy(false);
    }
  };

  const handleBack = () => {
    if (navCanGoBack && sandboxRef.current) {
      sandboxRef.current.send({ type: 'back' });
      return;
    }
    onBackToPlugins();
  };

  const surfaceLabel = (s: PluginPageRouteSurface): string => {
    if (s === 'panel') return t('plugins.surface.panel');
    if (s === 'taskView') return t('plugins.surface.taskView');
    if (s === 'settings') return t('plugins.surface.settings');
    return t('plugins.surface.mainView');
  };

  const displayTitle = navTitle || doc?.title || pluginMeta?.name || pluginId;
  const alternateSurfaces = (pluginMeta?.surfaces ?? []).filter((s) => s !== surface);

  return (
    <div className="nara-plugin-page-shell" data-testid="nara-plugin-page-view">
      <header className="nara-plugin-page-topbar">
        <div className="nara-plugin-page-topbar-left">
          {leadingControl}
          <button
            type="button"
            className="nara-icon-btn"
            aria-label={navCanGoBack ? t('plugins.page.back') : t('plugins.backToList')}
            title={navCanGoBack ? t('plugins.page.back') : t('plugins.backToList')}
            onClick={handleBack}
          >
            <ArrowLeft size={16} aria-hidden="true" />
          </button>
          <div className="nara-plugin-page-titles">
            <span className="nara-plugin-page-title">{displayTitle}</span>
            <span className="nara-plugin-page-meta">
              <Monitor size={11} aria-hidden="true" />
              <span>{runner?.name ?? runnerId}</span>
              <span aria-hidden="true">·</span>
              <span>{surfaceLabel(surface)}</span>
            </span>
          </div>
        </div>

        <div className="nara-plugin-page-topbar-actions">
          {alternateSurfaces.map((alt) => (
            <button
              key={alt}
              type="button"
              className="nara-icon-btn"
              title={surfaceLabel(alt)}
              aria-label={surfaceLabel(alt)}
              onClick={() => onSwitchSurface(runnerId, pluginId, alt)}
            >
              <SurfaceIcon surface={alt} />
            </button>
          ))}
          <button
            type="button"
            className="nara-icon-btn"
            title={t('plugins.openSettings')}
            aria-label={t('plugins.openSettings')}
            onClick={() => onOpenPluginSettings(runnerId, pluginId)}
          >
            <Settings2 size={15} aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="nara-plugin-page-body">
        {phase === 'offline' && (
          <div className="nara-plugin-page-fallback">
            <div className="nara-plugin-fallback-title">{t('plugins.runnerOffline')}</div>
            <button
              type="button"
              className="nara-btn-secondary"
              onClick={onBackToPlugins}
            >
              {t('plugins.backToList')}
            </button>
          </div>
        )}

        {phase === 'unsupported' && (
          <div className="nara-plugin-page-fallback">
            <div className="nara-plugin-fallback-title">{t('plugins.page.unsupported')}</div>
            <div className="nara-plugin-fallback-actions">
              {alternateSurfaces.map((alt) => (
                <button
                  key={alt}
                  type="button"
                  className="nara-btn-secondary"
                  onClick={() => onSwitchSurface(runnerId, pluginId, alt)}
                >
                  <SurfaceIcon surface={alt} />
                  <span>{surfaceLabel(alt)}</span>
                </button>
              ))}
              <button
                type="button"
                className="nara-btn-secondary"
                onClick={() => onOpenPluginSettings(runnerId, pluginId)}
              >
                {t('plugins.openSettings')}
              </button>
            </div>
          </div>
        )}

        {phase === 'error' && (
          <div className="nara-plugin-page-fallback" role="alert">
            <AlertCircle size={18} className="nara-plugin-fallback-icon" aria-hidden="true" />
            <div className="nara-plugin-fallback-title">
              {errorCode === 'PLUGIN_SANDBOX_UNAVAILABLE'
                ? t('plugins.error.sandboxUnavailable')
                : t('plugins.error.pageLoadFailed')}
            </div>
            <button
              type="button"
              className="nara-btn-secondary"
              onClick={() => {
                autoRecoverCountRef.current = 0;
                setPhase('loading');
                setReloadNonce((n) => n + 1);
              }}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{t('plugins.retry')}</span>
            </button>
          </div>
        )}

        {(phase === 'loading' || phase === 'ready') && (
          <div className="nara-plugin-page-frame-wrap" data-plugin-sandbox-active="true">
            {phase === 'loading' && (
              <div className="nara-plugin-loading-overlay" role="status" aria-live="polite">
                <span className="nara-working-light" aria-hidden="true" />
                <span>{t('plugins.loading')}</span>
              </div>
            )}
            <iframe
              key={`${authScopeKey}:${runnerId}:${pluginId}:${surface}:${locale}:${runnerOnline ? 1 : 0}:${reloadNonce}`}
              ref={iframeRef}
              title={displayTitle}
              className={`nara-plugin-sandbox-iframe is-full${phase === 'ready' ? ' is-ready' : ''}`}
              referrerPolicy="no-referrer"
              sandbox="allow-scripts allow-same-origin allow-forms"
              allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'"
            />
          </div>
        )}
      </div>

      {activeConfirm && (
        <PluginConfirmDialog
          confirm={activeConfirm}
          busy={confirmBusy}
          onDecision={(accepted) => void handleConfirmDecision(accepted)}
        />
      )}

      {activeDirectory && (
        <PluginDirectoryModal
          deviceId={runnerId}
          platform={runner?.platform}
          request={activeDirectory}
          busy={directoryBusy}
          onSubmit={(path) => void handleDirectorySubmit(path)}
        />
      )}

      {activeModelPicker && (
        <PluginModelPickerModal
          deviceId={runnerId}
          request={activeModelPicker}
          busy={modelPickerBusy}
          error={modelPickerError}
          onSubmit={(route) => void handleModelPickerSubmit(route)}
        />
      )}

      {pendingLink && (
        <PluginExternalLinkDialog
          url={pendingLink.url}
          onClose={() => {
            const current = pendingLink;
            setPendingLinkState(null);
            if (current.intentId && current.pageId) {
              void acknowledgeIntent(current.pageId, current.intentId).finally(() => {
                if (activeIntentRef.current?.id === current.intentId) {
                  activeIntentRef.current = null;
                }
                if (current.gen !== undefined && generationRef.current === current.gen) {
                  flushDeferredWork(current.gen);
                }
              });
            } else {
              flushDeferredWork(generationRef.current);
            }
          }}
          onConfirm={(url) => {
            const current = pendingLink;
            setPendingLinkState(null);
            if (!openPluginExternalWindow(url)) {
              onToastRef.current?.(t('plugins.link.blocked'), 'error');
            }
            if (current.intentId && current.pageId) {
              void acknowledgeIntent(current.pageId, current.intentId).finally(() => {
                if (activeIntentRef.current?.id === current.intentId) {
                  activeIntentRef.current = null;
                }
                if (current.gen !== undefined && generationRef.current === current.gen) {
                  flushDeferredWork(current.gen);
                }
              });
            } else {
              flushDeferredWork(generationRef.current);
            }
          }}
        />
      )}
    </div>
  );
}
