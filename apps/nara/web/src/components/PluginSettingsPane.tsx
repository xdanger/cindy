import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, RotateCcw } from 'lucide-react';
import type {
  PluginDirectoryRequest,
  PluginModelPickerRequest,
  PluginModelSelection,
  PluginOauthCallback,
  PluginPageConfirm,
  PluginPageEvent,
} from '@cindy/device-link';
import { api } from '../api';
import { useI18n } from '../i18n';
import { observeNaraHostTheme } from '../mcpApps/hostTheme';
import {
  canRunPluginCleanup,
  capturePluginCleanupEpoch,
  formatPluginAuthScopeKey,
  syncPluginCleanupRunner,
} from '../plugins/pluginCleanupScope';
import {
  isModelPickerResultRejected,
  isPluginLeaseInvalidatedError,
  type NaraInstalledPlugin,
} from '../plugins/pluginClient';
import {
  openNaraPluginOauthSession,
  runNaraPluginAuthorization,
  type NaraPluginAuthorizationPrompt,
} from '../plugins/pluginOauthCrypto';
import {
  mountPluginSandbox,
  normalizePluginExternalUrl,
  openPluginExternalWindow,
  type PluginSandboxController,
} from '../plugins/pluginSandboxFrame';
import { preparePluginSettingsSrcdoc } from '../plugins/pluginSandboxHtml';
import {
  loadPluginSettingsAssets,
  openPluginSettingsClient,
  type PluginSettingsClient,
} from '../plugins/pluginSettingsClient';
import { readPluginSandboxTheme } from '../plugins/pluginTheme';
import type { AuthState, RunnerDevice } from '../types';
import {
  PluginAuthorizationDialog,
  PluginConfirmDialog,
  PluginDirectoryModal,
  PluginExternalLinkDialog,
  PluginModelPickerModal,
} from './PluginDialogs';

const SETTINGS_HEIGHT_MIN = 140;
const SETTINGS_HEIGHT_MAX = 960;
const SETTINGS_HEIGHT_INITIAL = 220;
const SETTINGS_POLL_INTERVAL_MS = 900;

interface SettingsPollPayload {
  events?: PluginPageEvent[];
  confirms?: PluginPageConfirm[];
  notifications?: Array<{ id: string; text: string }>;
  directories?: PluginDirectoryRequest[];
  modelPickers?: PluginModelPickerRequest[];
}

interface PendingAuthorizationUi {
  prompt: NaraPluginAuthorizationPrompt;
  onConfirmExternal?: () => void;
  onSubmitLoopback?: (callback: PluginOauthCallback) => void;
  onCancel: () => void;
}

export function PluginSettingsPane({
  runner,
  plugin,
  auth,
  onToast,
}: {
  runner: RunnerDevice;
  plugin: NaraInstalledPlugin;
  auth: AuthState;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t, locale } = useI18n();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const sandboxRef = useRef<PluginSandboxController | null>(null);
  const clientRef = useRef<PluginSettingsClient | null>(null);
  const authAbortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const afterSeqRef = useRef(0);
  const pollInFlightGenRef = useRef<number | null>(null);
  const consecutivePollFailuresRef = useRef(0);
  const autoRecoverCountRef = useRef(0);
  const guestReadyRef = useRef(false);
  const seenNoticesRef = useRef(new Set<string>());
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const [phase, setPhase] = useState<'loading' | 'ready' | 'offline' | 'disabled' | 'error'>('loading');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [height, setHeight] = useState(SETTINGS_HEIGHT_INITIAL);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [activeConfirm, setActiveConfirm] = useState<PluginPageConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [activeDirectory, setActiveDirectory] = useState<PluginDirectoryRequest | null>(null);
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const [activeModelPicker, setActiveModelPicker] = useState<PluginModelPickerRequest | null>(null);
  const [modelPickerBusy, setModelPickerBusy] = useState(false);
  const [modelPickerError, setModelPickerError] = useState<string | null>(null);
  const [pendingLinkUrl, setPendingLinkUrl] = useState<string | null>(null);
  const [pendingAuth, setPendingAuth] = useState<PendingAuthorizationUi | null>(null);
  const hasNestedDialogRef = useRef(false);
  hasNestedDialogRef.current = Boolean(
    activeConfirm || activeDirectory || activeModelPicker || pendingLinkUrl || pendingAuth,
  );

  const runnerOnline = Boolean(runner.online && runner.remoteControlEnabled);
  const runnerOnlineRef = useRef(runnerOnline);
  runnerOnlineRef.current = runnerOnline;
  const accountId = auth.authenticated ? (auth.user?.id ?? '') : '';
  const localDeviceId = auth.deviceId ?? '';
  const region = auth.region;
  const authScopeKey = formatPluginAuthScopeKey(auth);
  syncPluginCleanupRunner(authScopeKey, runner.deviceId, runnerOnline);

  const clearDialogs = useCallback(() => {
    setActiveConfirm(null);
    setConfirmBusy(false);
    setActiveDirectory(null);
    setDirectoryBusy(false);
    setActiveModelPicker(null);
    setModelPickerBusy(false);
    setModelPickerError(null);
    setPendingLinkUrl(null);
    setPendingAuth(null);
  }, []);

  const disposeActive = useCallback(() => {
    authAbortRef.current?.abort();
    authAbortRef.current = null;
    sandboxRef.current?.dispose();
    sandboxRef.current = null;
    const prevClient = clientRef.current;
    clientRef.current = null;
    if (prevClient) {
      void prevClient.close().catch(() => undefined);
    }
  }, []);

  const handleLeaseInvalidated = useCallback(
    (gen: number, code: string) => {
      if (generationRef.current !== gen || !runnerOnlineRef.current) return;
      guestReadyRef.current = false;
      disposeActive();
      clearDialogs();
      if (autoRecoverCountRef.current < 1) {
        autoRecoverCountRef.current += 1;
        setReloadNonce((n) => n + 1);
        return;
      }
      setErrorCode(code);
      setPhase('error');
    },
    [clearDialogs, disposeActive],
  );

  const runPollOnce = useCallback(
    async (gen: number) => {
      if (
        generationRef.current !== gen ||
        !guestReadyRef.current ||
        pollInFlightGenRef.current === gen
      ) {
        return;
      }
      const client = clientRef.current;
      const sandbox = sandboxRef.current;
      if (!client || !sandbox) return;
      pollInFlightGenRef.current = gen;
      try {
        const raw = (await client.send({ kind: 'poll', after: afterSeqRef.current })) as
          | SettingsPollPayload
          | null
          | undefined;
        if (generationRef.current !== gen || !raw || typeof raw !== 'object') return;
        consecutivePollFailuresRef.current = 0;
        autoRecoverCountRef.current = 0;
        const events = Array.isArray(raw.events) ? raw.events : [];
        if (events.length > 0) {
          let maxSeq = afterSeqRef.current;
          for (const ev of events) {
            if (Number.isSafeInteger(ev.sequence) && ev.sequence > maxSeq) maxSeq = ev.sequence;
          }
          afterSeqRef.current = maxSeq;
          sandbox.send({ kind: 'events', events });
        }
        const notices = Array.isArray(raw.notifications) ? raw.notifications : [];
        for (const notice of notices) {
          if (notice?.id && notice.text && !seenNoticesRef.current.has(notice.id)) {
            seenNoticesRef.current.add(notice.id);
            onToastRef.current?.(notice.text, 'info');
          }
        }
        const confirms = Array.isArray(raw.confirms) ? raw.confirms : [];
        setActiveConfirm((prev) => {
          if (confirms.length === 0) return null;
          if (prev && confirms.some((c) => c.id === prev.id)) return prev;
          return confirms[0] ?? null;
        });
        const directories = Array.isArray(raw.directories) ? raw.directories : [];
        setActiveDirectory((prev) => {
          if (directories.length === 0) return null;
          if (prev && directories.some((d) => d.id === prev.id)) return prev;
          return directories[0] ?? null;
        });
        const pickers = Array.isArray(raw.modelPickers) ? raw.modelPickers : [];
        setActiveModelPicker((prev) => {
          if (pickers.length === 0) {
            setModelPickerError(null);
            return null;
          }
          if (prev && pickers.some((m) => m.requestId === prev.requestId)) return prev;
          setModelPickerError(null);
          return pickers[0] ?? null;
        });
      } catch (err) {
        if (generationRef.current !== gen || !runnerOnlineRef.current) return;
        consecutivePollFailuresRef.current += 1;
        if (isPluginLeaseInvalidatedError(err) || consecutivePollFailuresRef.current >= 3) {
          handleLeaseInvalidated(
            gen,
            err instanceof Error ? err.message : 'PLUGIN_SETTINGS_UNAVAILABLE',
          );
        }
      } finally {
        if (pollInFlightGenRef.current === gen) {
          pollInFlightGenRef.current = null;
        }
      }
    },
    [handleLeaseInvalidated],
  );

  useEffect(() => {
    disposeActive();
    const gen = ++generationRef.current;
    guestReadyRef.current = false;
    afterSeqRef.current = 0;
    pollInFlightGenRef.current = null;
    consecutivePollFailuresRef.current = 0;
    seenNoticesRef.current.clear();
    clearDialogs();
    setErrorCode(null);

    if (!plugin.enabled) {
      setPhase('disabled');
      return;
    }
    if (!runnerOnline) {
      setPhase('offline');
      return;
    }
    if (!accountId || !localDeviceId) {
      setPhase('error');
      setErrorCode('AUTH_UNAVAILABLE');
      return;
    }

    setPhase('loading');
    let pollTimer: number | null = null;
    let stopThemeObserver: (() => void) | null = null;

    const expectedAuthScopeKey = authScopeKey;
    const expectedCleanupEpoch = capturePluginCleanupEpoch();
    const targetRunnerId = runner.deviceId;
    const assertCurrent = () => {
      if (generationRef.current !== gen) {
        throw new Error('PLUGIN_SETTINGS_STALE');
      }
    };
    const assertCleanupCurrent = () => {
      if (!canRunPluginCleanup(expectedAuthScopeKey, targetRunnerId, expectedCleanupEpoch)) {
        throw new Error('PLUGIN_SETTINGS_CLEANUP_SKIPPED');
      }
    };

    const startPolling = () => {
      if (pollTimer !== null) return;
      void runPollOnce(gen);
      pollTimer = window.setInterval(() => {
        if (document.visibilityState === 'visible') {
          void runPollOnce(gen);
        }
      }, SETTINGS_POLL_INTERVAL_MS);
    };

    const handleVisibilityOrFocus = () => {
      if (generationRef.current !== gen || !guestReadyRef.current) return;
      if (document.visibilityState === 'visible') {
        void runPollOnce(gen);
      }
    };
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    const open = async () => {
      try {
        const client = await openPluginSettingsClient({
          identity: {
            deviceId: runner.deviceId,
            instanceId: plugin.id,
            expectedInstalledApproval: plugin.approvalToken,
          },
          locale,
          invokeSettingsOpen: (req) => api.remoteResourceInvoke(runner.deviceId, req),
          openSession: (action, sessionOpts) =>
            openNaraPluginOauthSession({
              deviceId: runner.deviceId,
              localDeviceId,
              accountId,
              region,
              ghostId: plugin.id,
              action,
              invoke: (raw) => api.pluginOauthRequest(runner.deviceId, raw),
              assertCurrent: sessionOpts?.forCleanup ? assertCleanupCurrent : assertCurrent,
              onStaleSession: sessionOpts?.onStaleSession,
            }),
          onAuthorize: async (action) => {
            assertCurrent();
            authAbortRef.current?.abort();
            const authAbort = new AbortController();
            authAbortRef.current = authAbort;
            const oauthSession = await openNaraPluginOauthSession({
              deviceId: runner.deviceId,
              localDeviceId,
              accountId,
              region,
              ghostId: plugin.id,
              action,
              invoke: (raw) => api.pluginOauthRequest(runner.deviceId, raw),
              assertCurrent,
            });
            try {
              await runNaraPluginAuthorization({
                action,
                invoke: (req) => oauthSession.request(req),
                assertCurrent,
                signal: authAbort.signal,
                showExternalAuthorization: (prompt, signal) =>
                  new Promise<void>((resolve, reject) => {
                    assertCurrent();
                    if (signal.aborted) {
                      reject(new Error('PLUGIN_OAUTH_CANCELLED'));
                      return;
                    }
                    let settled = false;
                    const ttlMs = Math.max(0, prompt.expiresAt - Date.now());
                    const expiryTimer = window.setTimeout(() => {
                      authAbort.abort();
                    }, ttlMs);
                    const onAbort = () => {
                      window.clearTimeout(expiryTimer);
                      if (generationRef.current === gen && authAbortRef.current === authAbort) {
                        setPendingAuth(null);
                      }
                      if (!settled) {
                        settled = true;
                        reject(new Error('PLUGIN_OAUTH_CANCELLED'));
                      }
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                    setPendingAuth({
                      prompt,
                      onConfirmExternal: () => {
                        if (!settled && !signal.aborted) {
                          settled = true;
                          resolve();
                        }
                      },
                      onCancel: () => {
                        authAbort.abort();
                      },
                    });
                  }),
                receiveLoopbackCallback: (prompt, signal) =>
                  new Promise<PluginOauthCallback | null>((resolve) => {
                    if (signal.aborted) {
                      resolve(null);
                      return;
                    }
                    let settled = false;
                    const ttlMs = Math.max(0, prompt.expiresAt - Date.now());
                    const expiryTimer = window.setTimeout(() => {
                      authAbort.abort();
                    }, ttlMs);
                    const finish = (cb: PluginOauthCallback | null) => {
                      if (settled) return;
                      settled = true;
                      window.clearTimeout(expiryTimer);
                      signal.removeEventListener('abort', onAbort);
                      if (generationRef.current === gen && authAbortRef.current === authAbort) {
                        setPendingAuth(null);
                      }
                      resolve(cb);
                    };
                    const onAbort = () => finish(null);
                    signal.addEventListener('abort', onAbort, { once: true });
                    setPendingAuth({
                      prompt,
                      onSubmitLoopback: (cb) => finish(cb),
                      onCancel: () => {
                        authAbort.abort();
                        finish(null);
                      },
                    });
                  }),
              });
              if (generationRef.current === gen) {
                sandboxRef.current?.send({ kind: 'refresh' });
              }
            } finally {
              if (authAbortRef.current === authAbort) {
                authAbortRef.current = null;
                if (generationRef.current === gen) {
                  setPendingAuth(null);
                }
              }
              oauthSession.dispose();
            }
          },
          assertCurrent,
          assertCleanupCurrent,
        });

        if (generationRef.current !== gen) {
          void client.close().catch(() => undefined);
          return;
        }
        clientRef.current = client;

        if (client.document.documentIsolation === true) {
          await client.send({ kind: 'document', epoch: 1 });
          assertCurrent();
        }

        const assets = await loadPluginSettingsAssets(client, assertCurrent);
        assertCurrent();

        const theme = readPluginSandboxTheme();
        const html = preparePluginSettingsSrcdoc(client.document, assets, theme);
        const iframe = iframeRef.current;
        if (!iframe) throw new Error('PLUGIN_SETTINGS_FRAME_MISSING');

        const sandbox = mountPluginSandbox({
          iframe,
          html,
          colorScheme: theme.theme,
          onEscape: () => {
            if (generationRef.current !== gen || hasNestedDialogRef.current) return;
            iframeRef.current?.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            );
          },
          onError: (code) => {
            if (generationRef.current !== gen) return;
            if (pollTimer !== null) {
              window.clearInterval(pollTimer);
              pollTimer = null;
            }
            stopThemeObserver?.();
            stopThemeObserver = null;
            guestReadyRef.current = false;
            disposeActive();
            clearDialogs();
            setErrorCode(code);
            setPhase('error');
          },
          onMessage: (payload) => {
            if (generationRef.current !== gen) return;
            if (payload.settings !== client.document.pageId) return;

            if (payload.kind === 'ready') {
              guestReadyRef.current = true;
              setPhase('ready');
              startPolling();
              return;
            }
            if (payload.kind === 'resize' && typeof payload.height === 'number') {
              const clamped = Math.max(
                SETTINGS_HEIGHT_MIN,
                Math.min(SETTINGS_HEIGHT_MAX, Math.ceil(payload.height)),
              );
              setHeight(clamped);
              return;
            }
            if (payload.kind === 'link' && typeof payload.url === 'string') {
              const safeUrl = normalizePluginExternalUrl(payload.url, {
                allowLoopback: false,
                allowHttp: false,
              });
              if (!safeUrl) {
                onToastRef.current?.(t('plugins.link.blocked'), 'error');
                return;
              }
              setPendingLinkUrl(safeUrl);
              return;
            }

            if (typeof payload.id === 'number' && payload.command && typeof payload.command === 'object') {
              const id = payload.id;
              const command = payload.command as Record<string, unknown>;
              const reply = (ok: boolean, value?: unknown, error?: string) => {
                if (generationRef.current !== gen) return;
                sandboxRef.current?.send({
                  kind: 'reply',
                  id,
                  ok,
                  ...(ok ? { value } : { error }),
                });
              };

              void (async () => {
                try {
                  if (command.kind === 'fetch') {
                    const value = await client.fetch(
                      String(command.path ?? ''),
                      String(command.method ?? 'GET'),
                      typeof command.body === 'string' ? command.body : undefined,
                    );
                    reply(true, value);
                  } else if (
                    command.kind === 'subscribe' ||
                    command.kind === 'unsubscribe' ||
                    command.kind === 'post'
                  ) {
                    const value = await client.send(command as never);
                    reply(true, value);
                  } else {
                    reply(false, undefined, 'PLUGIN_SETTINGS_UNSUPPORTED_COMMAND');
                  }
                } catch (err) {
                  reply(false, undefined, err instanceof Error ? err.message : 'PLUGIN_SETTINGS_REQUEST_FAILED');
                }
              })();
            }
          },
        });
        sandboxRef.current = sandbox;

        stopThemeObserver = observeNaraHostTheme(() => {
          if (generationRef.current !== gen) return;
          const nextTheme = readPluginSandboxTheme();
          sandbox.setColorScheme(nextTheme.theme);
          sandbox.send({ kind: 'theme', theme: nextTheme });
        });
      } catch (err) {
        if (generationRef.current !== gen) return;
        disposeActive();
        setErrorCode(err instanceof Error ? err.message : 'PLUGIN_SETTINGS_UNAVAILABLE');
        setPhase('error');
      }
    };

    void open();

    return () => {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      stopThemeObserver?.();
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      disposeActive();
      generationRef.current += 1;
    };
  }, [
    accountId,
    authScopeKey,
    clearDialogs,
    disposeActive,
    localDeviceId,
    locale,
    plugin.approvalToken,
    plugin.enabled,
    plugin.id,
    region,
    reloadNonce,
    runPollOnce,
    runner.deviceId,
    runnerOnline,
    t,
  ]);

  const handleConfirmDecision = async (accepted: boolean) => {
    const confirm = activeConfirm;
    const client = clientRef.current;
    if (!confirm || !client || confirmBusy) return;
    const gen = generationRef.current;
    setConfirmBusy(true);
    try {
      await client.send({ kind: 'confirm', requestId: confirm.id, accepted });
      if (generationRef.current === gen) {
        setActiveConfirm(null);
      }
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
    const client = clientRef.current;
    if (!req || !client || directoryBusy) return;
    const gen = generationRef.current;
    setDirectoryBusy(true);
    try {
      await client.send({ kind: 'answer-directory', requestId: req.id, path });
      if (generationRef.current === gen) {
        setActiveDirectory(null);
      }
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
    const client = clientRef.current;
    if (!req || !client || modelPickerBusy) return;
    const gen = generationRef.current;
    setModelPickerBusy(true);
    setModelPickerError(null);
    try {
      const result = await client.send({
        kind: 'answer-model-picker',
        requestId: req.requestId,
        route,
      });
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

  const handleOpenConfirmedLink = (url: string) => {
    setPendingLinkUrl(null);
    if (!openPluginExternalWindow(url)) {
      onToastRef.current?.(t('plugins.link.blocked'), 'error');
    }
  };

  return (
    <div className="nara-plugin-settings-pane" data-testid="nara-plugin-settings-pane">
      {phase === 'disabled' && (
        <div className="nara-plugin-state-note">{t('plugins.settings.disabledHint')}</div>
      )}

      {phase === 'offline' && (
        <div className="nara-plugin-state-note">{t('plugins.runnerOffline')}</div>
      )}

      {phase === 'error' && (
        <div className="nara-plugin-error-card" role="alert">
          <div className="nara-plugin-error-row">
            <AlertCircle size={15} aria-hidden="true" />
            <span>
              {errorCode === 'PLUGIN_AUTHORIZATION_IDENTITY_CHANGED'
                ? t('plugins.error.identityChanged')
                : errorCode === 'PLUGIN_SANDBOX_UNAVAILABLE'
                  ? t('plugins.error.sandboxUnavailable')
                  : t('plugins.error.settingsLoadFailed')}
            </span>
          </div>
          <button
            type="button"
            className="nara-btn-secondary nara-plugin-retry-btn"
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
        <div
          className="nara-plugin-frame-shell"
          style={{ minHeight: height }}
          data-plugin-sandbox-active="true"
        >
          {phase === 'loading' && (
            <div className="nara-plugin-loading-overlay" role="status" aria-live="polite">
              <span className="nara-working-light" aria-hidden="true" />
              <span>{t('plugins.loading')}</span>
            </div>
          )}
          <iframe
            key={`${region}:${accountId}:${localDeviceId}:${runner.deviceId}:${plugin.id}:${plugin.approvalToken}:${plugin.enabled ? 1 : 0}:${locale}:${runnerOnline ? 1 : 0}:${reloadNonce}`}
            ref={iframeRef}
            title={plugin.name}
            className={`nara-plugin-sandbox-iframe${phase === 'ready' ? ' is-ready' : ''}`}
            style={{ height }}
            referrerPolicy="no-referrer"
            sandbox="allow-scripts allow-same-origin allow-forms"
            allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'"
          />
        </div>
      )}

      {activeConfirm && (
        <PluginConfirmDialog
          confirm={activeConfirm}
          busy={confirmBusy}
          onDecision={(accepted) => void handleConfirmDecision(accepted)}
        />
      )}

      {activeDirectory && (
        <PluginDirectoryModal
          deviceId={runner.deviceId}
          platform={runner.platform}
          request={activeDirectory}
          busy={directoryBusy}
          onSubmit={(path) => void handleDirectorySubmit(path)}
        />
      )}

      {activeModelPicker && (
        <PluginModelPickerModal
          deviceId={runner.deviceId}
          request={activeModelPicker}
          busy={modelPickerBusy}
          error={modelPickerError}
          onSubmit={(route) => void handleModelPickerSubmit(route)}
        />
      )}

      {pendingLinkUrl && (
        <PluginExternalLinkDialog
          url={pendingLinkUrl}
          onClose={() => setPendingLinkUrl(null)}
          onConfirm={handleOpenConfirmedLink}
        />
      )}

      {pendingAuth && (
        <PluginAuthorizationDialog
          prompt={pendingAuth.prompt}
          onConfirmExternal={pendingAuth.onConfirmExternal}
          onSubmitLoopback={pendingAuth.onSubmitLoopback}
          onCancel={pendingAuth.onCancel}
        />
      )}
    </div>
  );
}
