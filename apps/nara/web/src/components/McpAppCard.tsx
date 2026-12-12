import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  AppWindow,
  ExternalLink,
  Maximize2,
  Minimize2,
  Monitor,
  RotateCcw,
  WifiOff,
  X,
} from 'lucide-react';
import { isSharedTaskPeer } from '@cindy/device-link';
import {
  isExceptionalPluginSource,
  mcpAppInitialHeight,
  type McpAppHistory,
} from '@cindy/maker-shared/mcp-apps';
import type { SettingsNavigationTarget } from '@cindy/maker-shared/settings-navigation';
import { api } from '../api';
import { useI18n, type MessageKey } from '../i18n';
import { openMcpAppLink } from '../mcpApps/cindyLinks';
import {
  buildMcpAppHostContext,
  observeNaraHostTheme,
  readNaraColorScheme,
} from '../mcpApps/hostTheme';
import {
  MCP_APP_DEFAULT_HEIGHT,
  NaraMcpAppSession,
  getDeviceLinkAcceptEpoch,
  isRetryableMcpAppError,
  mcpAppErrorMessageKey,
  naraMcpAppHeights,
  subscribeDeviceLinkAccepted,
  type McpAppTransportPort,
  type McpAppViewSnapshot,
} from '../mcpApps/mcpAppRuntime';
import { ArchivedThreadLookupContext, BuddyLookupContext } from '../messageLinks';
import { MarkdownResizedContext } from './MarkdownProse';
import { useInternalLinkNavigator } from './NaraLink';

const SOURCE_KEYS: Readonly<Record<string, MessageKey>> = {
  'third-party': 'thread.mcpApp.source.third-party',
  local: 'thread.mcpApp.source.local',
  unknown: 'thread.mcpApp.source.unknown',
};

export interface McpAppCardProps {
  app?: McpAppHistory;
  pageSession?: true;
  title?: string;
  executorId?: string;
  executorOnline?: boolean;
  sessionId?: string | null;
  clientId?: string;
  visible?: boolean;
  surfaceCovered?: boolean;
  hasPendingInteraction?: boolean;
  onPageReady?: (ready: boolean) => void;
  onOpenSettingsLink?: (target: SettingsNavigationTarget) => Promise<boolean | void>;
  transport?: McpAppTransportPort;
}

function mcpAppIdentity(
  app?: McpAppHistory,
  fallbackTitle?: string,
): { name?: string; sourceKey?: MessageKey; warning: boolean } {
  if (!app) {
    return { name: fallbackTitle?.trim() || undefined, warning: false };
  }
  const custom = app.customMcp && app.customMcp !== true ? app.customMcp.name : undefined;
  const name = app.plugin?.name || custom || app.title || fallbackTitle || undefined;
  const source = app.plugin?.source;
  if (source && isExceptionalPluginSource(source)) {
    return { name, sourceKey: SOURCE_KEYS[source.kind] ?? 'thread.mcpApp.source.unknown', warning: true };
  }
  if (!app.plugin && app.customMcp) return { name, sourceKey: 'thread.mcpApp.customMcp', warning: false };
  return { name, warning: false };
}

function StaticMcpAppCard({
  app,
  hintKey,
  hintIcon = 'monitor',
}: {
  app: McpAppHistory;
  hintKey: MessageKey;
  hintIcon?: 'monitor' | 'offline' | 'none';
}) {
  const { t } = useI18n();
  const { name, sourceKey, warning } = mcpAppIdentity(app);
  const text = app.text.trim();
  return (
    <div className="nara-tcard nara-mcp-app">
      <div className="nara-tcard-header">
        <span className="nara-tcard-eyebrow">
          <AppWindow size={13} aria-hidden="true" />
          <span className="nara-mcp-app-name">{name ?? t('thread.mcpApp.name')}</span>
          {sourceKey && (
            <span className={`nara-mcp-app-source ${warning ? 'is-warning' : ''}`}>{t(sourceKey)}</span>
          )}
        </span>
        {hintIcon !== 'none' && (
          <span className="nara-mcp-app-hint">
            {hintIcon === 'offline' ? (
              <WifiOff size={13} aria-hidden="true" />
            ) : (
              <Monitor size={13} aria-hidden="true" />
            )}
            <span>{t(hintKey)}</span>
          </span>
        )}
      </div>
      {hintIcon === 'none' && <p className="nara-mcp-app-notice">{t(hintKey)}</p>}
      {text && <div className="nara-mcp-app-text">{text}</div>}
    </div>
  );
}

export function McpAppCard(props: McpAppCardProps) {
  const { app, pageSession, executorId, executorOnline, sessionId, clientId } = props;
  const { t } = useI18n();

  if (!pageSession && isSharedTaskPeer(executorId) && app) {
    return <StaticMcpAppCard app={app} hintKey="thread.mcpApp.sharedTaskReadOnly" hintIcon="none" />;
  }

  if (!pageSession && (!executorId || !sessionId || !clientId)) {
    if (!app) return null;
    return <StaticMcpAppCard app={app} hintKey="thread.mcpApp.openOnComputer" hintIcon="monitor" />;
  }

  if (executorOnline === false) {
    if (pageSession) {
      return (
        <div className="nara-mcp-app-page-status" role="status">
          <WifiOff size={18} aria-hidden="true" />
          <span>{t('thread.mcpApp.sessionOffline')}</span>
        </div>
      );
    }
    if (app) {
      return <StaticMcpAppCard app={app} hintKey="thread.mcpApp.sessionOffline" hintIcon="offline" />;
    }
    return null;
  }

  if (!executorId || !sessionId) return null;

  return (
    <InteractiveMcpAppCard
      {...props}
      executorId={executorId}
      sessionId={sessionId}
      clientId={clientId || 'session-page'}
    />
  );
}

function InteractiveMcpAppCard({
  app,
  pageSession,
  title,
  executorId,
  sessionId,
  clientId,
  visible = true,
  surfaceCovered = false,
  hasPendingInteraction = false,
  onPageReady,
  onOpenSettingsLink,
  transport,
}: McpAppCardProps & { executorId: string; sessionId: string; clientId: string }) {
  const { locale, t } = useI18n();
  const navigateInternal = useInternalLinkNavigator();
  const isArchived = useContext(ArchivedThreadLookupContext);
  const buddies = useContext(BuddyLookupContext);
  const onMarkdownResized = useContext(MarkdownResizedContext);
  const { name, sourceKey, warning } = mcpAppIdentity(app, title);
  const displayTitle = name ?? t('thread.mcpApp.name');
  const isPlugin = Boolean(app?.plugin || pageSession);
  const declaredInitialHeight = !pageSession ? mcpAppInitialHeight(app?.initialHeight) : undefined;
  const heightCacheKey = JSON.stringify([executorId, sessionId, clientId]);

  const dialogRef = useRef<HTMLDialogElement>(null);
  const frameHostRef = useRef<HTMLDivElement>(null);
  const sessionRef = useRef<NaraMcpAppSession | null>(null);
  const lastMeasuredCardHeightRef = useRef<number | null>(null);
  const displayTitleRef = useRef(displayTitle);
  displayTitleRef.current = displayTitle;
  const declaredInitialHeightRef = useRef(declaredInitialHeight);
  declaredInitialHeightRef.current = declaredInitialHeight;
  const [attempt, setAttempt] = useState(0);
  const [blockedExternalUrl, setBlockedExternalUrl] = useState<string | null>(null);
  const [onscreen, setOnscreen] = useState(Boolean(pageSession));
  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState !== 'hidden',
  );
  const [snapshot, setSnapshot] = useState<McpAppViewSnapshot>(() => ({
    loading: true,
    revealed: false,
    ready: false,
    height: pageSession ? undefined : (declaredInitialHeight ?? MCP_APP_DEFAULT_HEIGHT),
    prefersBorder: true,
    displayMode: 'inline',
    canFullscreen: false,
  }));

  const isActiveVisible = visible && onscreen && docVisible;
  const isFullscreen =
    isActiveVisible && !surfaceCovered && !hasPendingInteraction && snapshot.displayMode === 'fullscreen';
  const isActiveVisibleRef = useRef(isActiveVisible);
  isActiveVisibleRef.current = isActiveVisible;
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const fixedRef = useRef(Boolean(pageSession) || isFullscreen);
  fixedRef.current = Boolean(pageSession) || isFullscreen;
  const linkDepsRef = useRef({
    executionDeviceId: executorId,
    isArchived,
    buddies,
    navigateInternal,
    onOpenSettingsLink,
    navigateDeviceSettings: api.navigateDeviceSettings,
    onBlockedExternalLink: (url: string) => setBlockedExternalUrl(url),
  });
  linkDepsRef.current = {
    executionDeviceId: executorId,
    isArchived,
    buddies,
    navigateInternal,
    onOpenSettingsLink,
    navigateDeviceSettings: api.navigateDeviceSettings,
    onBlockedExternalLink: (url: string) => setBlockedExternalUrl(url),
  };

  const exitFullscreen = () => {
    setSnapshot((prev) => (prev.displayMode === 'inline' ? prev : { ...prev, displayMode: 'inline' }));
    sessionRef.current?.requestDisplayMode('inline');
  };
  const exitFullscreenRef = useRef(exitFullscreen);
  exitFullscreenRef.current = exitFullscreen;

  useEffect(() => {
    const onVisChange = () => {
      setDocVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', onVisChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisChange);
    };
  }, []);

  useEffect(() => {
    if (pageSession) {
      setOnscreen(true);
      return;
    }
    const element = dialogRef.current;
    if (!element || typeof IntersectionObserver === 'undefined') {
      setOnscreen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) setOnscreen(entry.isIntersecting);
      },
      { rootMargin: '80px 0px' },
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [pageSession]);

  useEffect(() => {
    if (!onPageReady) return;
    onPageReady(
      Boolean(pageSession && isActiveVisible && !surfaceCovered && snapshot.ready && !snapshot.error),
    );
    return () => {
      onPageReady(false);
    };
  }, [pageSession, sessionId, isActiveVisible, surfaceCovered, snapshot.ready, snapshot.error, onPageReady]);

  useEffect(() => {
    if (
      (!isActiveVisible || surfaceCovered || hasPendingInteraction) &&
      snapshot.displayMode === 'fullscreen'
    ) {
      exitFullscreenRef.current();
    }
  }, [isActiveVisible, surfaceCovered, hasPendingInteraction, snapshot.displayMode]);

  useEffect(() => {
    if (!snapshot.linkLost || !isActiveVisible) return;
    if (
      typeof snapshot.linkLostAtAcceptEpoch === 'number' &&
      getDeviceLinkAcceptEpoch(executorId) > snapshot.linkLostAtAcceptEpoch
    ) {
      setAttempt((value) => value + 1);
      return;
    }
    return subscribeDeviceLinkAccepted(executorId, () => {
      setAttempt((value) => value + 1);
    });
  }, [executorId, snapshot.linkLost, snapshot.linkLostAtAcceptEpoch, isActiveVisible]);

  useLayoutEffect(() => {
    const container = frameHostRef.current;
    if (!container || !isActiveVisible) return;

    setBlockedExternalUrl(null);
    const initialHeight = declaredInitialHeightRef.current;
    const width = container.clientWidth;
    const remembered = !pageSession && width > 0 ? naraMcpAppHeights.get(heightCacheKey, width) : undefined;
    setSnapshot({
      loading: true,
      revealed: false,
      ready: false,
      height: pageSession ? undefined : (remembered ?? initialHeight ?? MCP_APP_DEFAULT_HEIGHT),
      prefersBorder: true,
      displayMode: 'inline',
      canFullscreen: false,
    });

    const readContext = () => buildMcpAppHostContext(localeRef.current, container, fixedRef.current);
    const session = new NaraMcpAppSession({
      deviceId: executorId,
      sessionId,
      clientId,
      title: displayTitleRef.current,
      container,
      isPlugin,
      isPageSession: Boolean(pageSession),
      initialHeight,
      readHostContext: readContext,
      isVisible: () => isActiveVisibleRef.current,
      openLink: (url, isCurrent) => openMcpAppLink(url, linkDepsRef.current, isCurrent),
      onStateChange: (next) => setSnapshot(next),
      transport,
    });
    sessionRef.current = session;
    session.start();

    const stopTheme = observeNaraHostTheme(() => {
      const nextContext = readContext();
      session.syncColorScheme(readNaraColorScheme(), nextContext);
      session.updateContext(nextContext);
    });

    const resizeObserver =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            session.updateContext(readContext());
          })
        : null;
    resizeObserver?.observe(container);

    return () => {
      stopTheme();
      resizeObserver?.disconnect();
      if (sessionRef.current === session) sessionRef.current = null;
      void session.close();
    };
  }, [
    executorId,
    sessionId,
    clientId,
    pageSession,
    isPlugin,
    isActiveVisible,
    attempt,
    heightCacheKey,
    transport,
  ]);

  useEffect(() => {
    sessionRef.current?.setTitle(displayTitle);
  }, [displayTitle]);

  useEffect(() => {
    const container = frameHostRef.current;
    const session = sessionRef.current;
    if (!container || !session || !isActiveVisible) return;
    session.updateContext(buildMcpAppHostContext(locale, container, fixedRef.current));
  }, [locale, isFullscreen, isActiveVisible]);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || !isFullscreen) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (typeof dialog.close === 'function' && typeof dialog.showModal === 'function') {
      try {
        dialog.close();
        dialog.showModal();
      } catch {
        dialog.setAttribute('open', '');
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.shiftKey
      ) {
        event.preventDefault();
        exitFullscreenRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (typeof dialog.close === 'function') {
        try {
          dialog.close();
        } catch {
          dialog.removeAttribute('open');
        }
      }
      dialog.setAttribute('open', '');
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [isFullscreen]);

  const showLoading = isActiveVisible && snapshot.loading && !snapshot.revealed && !snapshot.error;
  const canRetry = isRetryableMcpAppError(snapshot.error);
  const showFullscreenToggle =
    !snapshot.error && (isFullscreen || (snapshot.revealed && snapshot.canFullscreen));
  const fallbackText = app?.text.trim() ?? '';
  const showHeader = !pageSession || isFullscreen;
  const frameHeight = snapshot.error
    ? 0
    : pageSession || isFullscreen
      ? undefined
      : (snapshot.height ?? declaredInitialHeight ?? MCP_APP_DEFAULT_HEIGHT);

  useLayoutEffect(() => {
    if (pageSession) {
      lastMeasuredCardHeightRef.current = null;
      return;
    }
    if (isFullscreen) return;
    const element = dialogRef.current;
    if (!element) return;
    const height = element.offsetHeight;
    const before = lastMeasuredCardHeightRef.current;
    lastMeasuredCardHeightRef.current = height;
    if (before !== null && height !== before) {
      onMarkdownResized?.(element, height - before);
    }
  }, [pageSession, isFullscreen, frameHeight, snapshot.error, blockedExternalUrl, onMarkdownResized]);

  const blockedLinkLabel = (() => {
    if (!blockedExternalUrl) return null;
    try {
      const parsed = new URL(blockedExternalUrl);
      const path = parsed.pathname === '/' ? '' : parsed.pathname;
      return `${parsed.host}${path}`;
    } catch {
      return blockedExternalUrl;
    }
  })();

  const handleToggleFullscreen = () => {
    if (isFullscreen) {
      exitFullscreen();
    } else {
      sessionRef.current?.requestDisplayMode('fullscreen');
    }
  };

  const dialogNode = (
    <dialog
      ref={dialogRef}
      open
      role={isFullscreen ? 'dialog' : 'region'}
      aria-modal={isFullscreen ? true : undefined}
      aria-label={displayTitle}
      className={[
        pageSession && !isFullscreen ? 'nara-mcp-app-page' : 'nara-tcard nara-mcp-app is-interactive',
        !snapshot.prefersBorder && !isFullscreen && !pageSession ? 'is-borderless' : '',
        isFullscreen ? 'is-fullscreen' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      onCancel={(event) => {
        event.preventDefault();
        exitFullscreen();
      }}
    >
      {showHeader && (
        <div className="nara-tcard-header nara-mcp-app-header">
          <span className="nara-tcard-eyebrow">
            <AppWindow
              size={13}
              aria-hidden="true"
              className={showLoading ? 'nara-mcp-app-icon is-loading' : 'nara-mcp-app-icon'}
            />
            <span className="nara-mcp-app-name">{displayTitle}</span>
            {sourceKey && (
              <span className={`nara-mcp-app-source ${warning ? 'is-warning' : ''}`}>
                {t(sourceKey)}
              </span>
            )}
          </span>
          <div className="nara-mcp-app-actions">
            {canRetry && (
              <button
                type="button"
                className="nara-mcp-app-action-btn"
                title={t('thread.mcpApp.retry')}
                aria-label={t('thread.mcpApp.retry')}
                onClick={() => setAttempt((value) => value + 1)}
              >
                <RotateCcw size={13} aria-hidden="true" />
              </button>
            )}
            {showFullscreenToggle && (
              <button
                type="button"
                className="nara-mcp-app-action-btn"
                data-exit-fullscreen={isFullscreen ? 'true' : undefined}
                title={t(isFullscreen ? 'thread.mcpApp.exitFullscreen' : 'thread.mcpApp.fullscreen')}
                aria-label={t(
                  isFullscreen ? 'thread.mcpApp.exitFullscreen' : 'thread.mcpApp.fullscreen',
                )}
                onClick={handleToggleFullscreen}
              >
                {isFullscreen ? (
                  <Minimize2 size={13} aria-hidden="true" />
                ) : (
                  <Maximize2 size={13} aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        </div>
      )}

      {pageSession && !isFullscreen && showLoading && (
        <div
          className="nara-mcp-app-page-loading"
          role="status"
          aria-label={t('thread.mcpApp.loading')}
        >
          <span className="nara-mcp-app-breathe-dot" aria-hidden="true" />
        </div>
      )}

      {snapshot.error && (
        <div className={pageSession && !isFullscreen ? 'nara-mcp-app-page-status' : 'nara-mcp-app-error-wrap'}>
          <p role="alert" className="nara-mcp-app-error">
            {t(mcpAppErrorMessageKey(snapshot.error))}
          </p>
          {pageSession && canRetry && (
            <button
              type="button"
              className="nara-mcp-app-retry-btn"
              onClick={() => setAttempt((value) => value + 1)}
            >
              <RotateCcw size={13} aria-hidden="true" />
              <span>{t('thread.mcpApp.retry')}</span>
            </button>
          )}
        </div>
      )}

      {blockedExternalUrl && blockedLinkLabel && (
        <div className="nara-mcp-app-link-fallback" role="status">
          <a
            href={blockedExternalUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="nara-mcp-app-link-anchor"
            onClick={() => setBlockedExternalUrl(null)}
          >
            <ExternalLink size={12} aria-hidden="true" />
            <span>{blockedLinkLabel}</span>
          </a>
          <button
            type="button"
            className="nara-mcp-app-action-btn"
            title={t('overlay.close')}
            aria-label={t('overlay.close')}
            onClick={() => setBlockedExternalUrl(null)}
          >
            <X size={12} aria-hidden="true" />
          </button>
        </div>
      )}

      {snapshot.error && fallbackText && (
        <div className="nara-mcp-app-text nara-mcp-app-fallback-text">{fallbackText}</div>
      )}

      <div
        ref={frameHostRef}
        className="nara-mcp-app-frame-host"
        aria-busy={showLoading ? true : undefined}
        style={{
          height: frameHeight,
          flex: !snapshot.error && (pageSession || isFullscreen) ? 1 : undefined,
        }}
      />
    </dialog>
  );

  if (pageSession) return dialogNode;

  const placeholderHeight =
    isFullscreen && lastMeasuredCardHeightRef.current && lastMeasuredCardHeightRef.current > 0
      ? lastMeasuredCardHeightRef.current
      : undefined;

  return (
    <div
      className="nara-mcp-app-slot"
      style={placeholderHeight ? { minHeight: `${placeholderHeight}px` } : undefined}
    >
      {dialogNode}
    </div>
  );
}
