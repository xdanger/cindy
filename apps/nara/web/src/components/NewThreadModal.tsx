import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Loader2, X } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import {
  buildModelPickerCatalog,
  reconcileModelSelection,
  resolveSelectedModel,
  type AgentOption,
  type ModelPickerCatalog,
  type ModelSelectionState,
} from '../modelPicker';
import { extractVisibleWorkdirs } from '../net/browserRuntime';
import type { RunnerDevice, RunnerMetaResponse } from '../types';
import { DevicePicker, WorkdirPicker, isImeComposing } from './ComposerPickers';
import { ModelPicker } from './ModelPicker';

type OpenComposerPicker = 'device' | 'workdir' | 'model' | null;

export type { AgentOption };

const LAST_MODEL_STORAGE_PREFIX = 'nara_last_model_selection_v2:';

const EMPTY_CATALOG: ModelPickerCatalog = {
  primaryItems: [],
  otherItems: [],
  allItems: [],
  hasPrimarySplit: false,
  availableAgents: [],
};

export function reconcileAgentSelection(
  currentAgentKind: string,
  roster: readonly AgentOption[],
): string {
  if (roster.length === 0) return '';
  if (roster.some((a) => a.id === currentAgentKind)) return currentAgentKind;
  return roster[0]!.id;
}

function modelStorageKey(accountScope: string, executorId: string): string {
  return `${LAST_MODEL_STORAGE_PREFIX}${accountScope}:${executorId}`;
}

function readSavedModelSelection(
  accountScope: string,
  executorId: string,
): ModelSelectionState | null {
  if (!accountScope || !executorId) return null;
  try {
    const raw = localStorage.getItem(modelStorageKey(accountScope, executorId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ModelSelectionState>;
    if (
      typeof parsed?.itemId === 'string' &&
      (parsed.harness === 'claude-code' ||
        parsed.harness === 'codex' ||
        parsed.harness === 'pi' ||
        parsed.harness === 'acp')
    ) {
      return {
        itemId: parsed.itemId,
        harness: parsed.harness,
        effort: typeof parsed.effort === 'string' ? parsed.effort : '',
        speed:
          parsed.speed === true || parsed.speed === 'ultrafast'
            ? parsed.speed
            : false,
      };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeSavedModelSelection(
  accountScope: string,
  executorId: string,
  selection: ModelSelectionState,
): void {
  if (!accountScope || !executorId) return;
  try {
    localStorage.setItem(
      modelStorageKey(accountScope, executorId),
      JSON.stringify(selection),
    );
  } catch {
    // ignore storage errors
  }
}

export function NewThreadModal({
  open,
  accountScope = '',
  runners,
  preferredExecutorId,
  sendShortcut,
  onRefreshRunners,
  onClose,
  onCreated,
}: {
  open: boolean;
  accountScope?: string;
  runners: RunnerDevice[];
  preferredExecutorId?: string | null;
  sendShortcut: string;
  onRefreshRunners?: () => void;
  onClose: () => void;
  onCreated: (result: { threadId: string; executorId: string; sessionId: string }) => void;
}) {
  const { t } = useI18n();
  const onlineRunners = runners.filter((r) => r.online && r.remoteControlEnabled);
  const [executorId, setExecutorId] = useState<string>(() => {
    const saved = localStorage.getItem('nara_last_executor_id');
    if (saved && onlineRunners.some((r) => r.deviceId === saved)) return saved;
    return onlineRunners[0]?.deviceId ?? '';
  });
  const [prompt, setPrompt] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [recentDirs, setRecentDirs] = useState<string[]>([]);
  const [loadingWorkdirs, setLoadingWorkdirs] = useState(false);
  const [runnerMeta, setRunnerMeta] = useState<RunnerMetaResponse | null>(null);
  const [modelSelection, setModelSelection] = useState<ModelSelectionState | null>(null);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [loadingRemoteCatalogs, setLoadingRemoteCatalogs] = useState(false);
  const [rosterLoadError, setRosterLoadError] = useState<string | null>(null);
  const [rosterReloadNonce, setRosterReloadNonce] = useState(0);
  const [openPicker, setOpenPicker] = useState<OpenComposerPicker>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevExecutorIdRef = useRef<string>(executorId);
  const activeExecutorIdRef = useRef<string>(executorId);
  const openPickerRef = useRef<OpenComposerPicker>(openPicker);
  const loadingRosterRef = useRef<boolean>(loadingRoster);
  const onRefreshRunnersRef = useRef(onRefreshRunners);
  // Preserves the user's saved or explicitly picked model across stale cached previews
  // and progressive live/remote catalog arrivals so an auto-fallback never overwrites user intent.
  const desiredSelectionRef = useRef<ModelSelectionState | null>(null);
  activeExecutorIdRef.current = executorId;
  openPickerRef.current = openPicker;
  loadingRosterRef.current = loadingRoster;
  onRefreshRunnersRef.current = onRefreshRunners;

  const selectedRunner = useMemo(
    () => onlineRunners.find((r) => r.deviceId === executorId) ?? null,
    [onlineRunners, executorId],
  );

  const catalog = useMemo(
    () => (runnerMeta ? buildModelPickerCatalog(runnerMeta) : EMPTY_CATALOG),
    [runnerMeta],
  );
  const resolvedModel = useMemo(
    () => resolveSelectedModel(modelSelection, catalog),
    [modelSelection, catalog],
  );

  const applyMetaState = useCallback(
    (meta: RunnerMetaResponse, targetExecutorId: string, opts: { isLive: boolean }) => {
      if (activeExecutorIdRef.current !== targetExecutorId) return;
      setRecentDirs(extractVisibleWorkdirs(meta.workdirs));

      if (meta.agentsLoadError) {
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.agentsLoadError }));
        return;
      }

      setRunnerMeta(meta);
      const nextCatalog = buildModelPickerCatalog(meta);
      const desired =
        desiredSelectionRef.current ?? readSavedModelSelection(accountScope, targetExecutorId);
      // Only auto-pick a default model when the user has no saved/explicit route yet.
      // Once a live draft acquires a usable default route, pin it in memory (without writing
      // to localStorage) so later background/remote discovery adds choices without changing
      // the route the open draft submits.
      const nextSelection = reconcileModelSelection(desired, nextCatalog, {
        allowFallback: desired === null,
      });
      if (opts.isLive && desired === null && nextSelection !== null) {
        desiredSelectionRef.current = nextSelection;
      }
      setModelSelection(nextSelection);
      if (nextCatalog.allItems.length === 0 && meta.providersLoadError) {
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.providersLoadError }));
      } else if (opts.isLive) {
        setRosterLoadError(null);
      }
    },
    [accountScope, t],
  );

  const triggerWorkdirRefresh = useCallback((targetExecutorId: string) => {
    if (!targetExecutorId) return;
    setLoadingWorkdirs(true);
    void api
      .getRunnerWorkdirs(targetExecutorId)
      .then((dirs) => {
        if (activeExecutorIdRef.current !== targetExecutorId) return;
        setRecentDirs(dirs);
      })
      .catch(() => {
        // Keep existing workdirs on transient error
      })
      .finally(() => {
        if (activeExecutorIdRef.current === targetExecutorId) {
          setLoadingWorkdirs(false);
        }
      });
  }, []);

  useEffect(() => {
    if (open) {
      onRefreshRunnersRef.current?.();
    }
  }, [open]);

  useEffect(() => {
    if (!open) {
      setOpenPicker(null);
      return;
    }
    setError(null);
    const saved = localStorage.getItem('nara_last_executor_id');
    const preferred = preferredExecutorId
      ? onlineRunners.find((r) => r.deviceId === preferredExecutorId)
      : undefined;
    const valid =
      preferred ??
      onlineRunners.find((r) => r.deviceId === executorId) ??
      onlineRunners.find((r) => r.deviceId === saved) ??
      onlineRunners[0];
    if (valid && valid.deviceId !== executorId) {
      setExecutorId(valid.deviceId);
    }
    setTimeout(() => textareaRef.current?.focus(), 20);
  }, [open, preferredExecutorId, runners.length]);

  useEffect(() => {
    if (!open || !executorId) return;
    let active = true;
    let liveSettled = false;
    const releaseDevice = api.retainDeviceConfig(executorId);

    if (prevExecutorIdRef.current && prevExecutorIdRef.current !== executorId) {
      setWorkingDir('');
    }
    prevExecutorIdRef.current = executorId;

    const savedSelection = readSavedModelSelection(accountScope, executorId);
    desiredSelectionRef.current = savedSelection;
    setRosterLoadError(null);
    setError(null);
    setRunnerMeta(null);
    setLoadingRemoteCatalogs(false);
    setRecentDirs(api.peekCachedRunnerWorkdirs(executorId) ?? []);
    setModelSelection(savedSelection);

    // If the persistent DeviceConfigSyncStore already holds a clean live primary snapshot for
    // this runner (and this is not an explicit Retry), reuse it with 0 duplicate primary RPCs
    // and independently refresh remote catalogs only if they are missing, stale, or expired.
    const existingSnap = api.getDeviceConfigSnapshot(executorId);
    const isExplicitRetry = rosterReloadNonce > 0;
    const hasCleanPrimary = Boolean(
      !isExplicitRetry &&
        existingSnap &&
        existingSnap.primaryLoaded &&
        !existingSnap.hasStalePrimary &&
        !existingSnap.meta.agentsLoadError,
    );

    if (hasCleanPrimary && existingSnap) {
      liveSettled = true;
      applyMetaState(existingSnap.meta, executorId, { isLive: true });
      setLoadingRoster(false);
      if (!existingSnap.remoteCatalogsFresh) {
        setLoadingRemoteCatalogs(true);
        void api
          .getRunnerRemoteCatalogs(executorId)
          .catch(() => undefined)
          .finally(() => {
            if (active) setLoadingRemoteCatalogs(false);
          });
      }
      return () => {
        active = false;
        releaseDevice();
      };
    }

    if (
      !isExplicitRetry &&
      existingSnap &&
      (existingSnap.primaryLoaded || existingSnap.coreReady) &&
      !existingSnap.meta.agentsLoadError
    ) {
      applyMetaState(existingSnap.meta, executorId, { isLive: true });
      setLoadingRoster(false);
    } else {
      setLoadingRoster(true);
      const memCached = api.peekCachedRunnerMeta(executorId);
      if (memCached && !memCached.agentsLoadError) {
        applyMetaState(memCached, executorId, { isLive: false });
      } else {
        void api.getCachedRunnerMeta(executorId).then((cached) => {
          if (!active || liveSettled || !cached || cached.agentsLoadError) return;
          applyMetaState(cached, executorId, { isLive: false });
        });
      }
    }

    // Load missing or invalidated primary domains via DeviceConfigSyncStore (single-flight).
    // Submission unlocks as soon as agents + providers answer; remote discovery runs only
    // when stale, expired, or explicitly retried.
    const needsRemote = isExplicitRetry || !existingSnap || !existingSnap.remoteCatalogsFresh;
    void api
      .getRunnerMeta(executorId, { onlyStale: !isExplicitRetry })
      .then((meta) => {
        if (!active) return;
        liveSettled = true;
        applyMetaState(meta, executorId, { isLive: true });
        if (!meta.agentsLoadError && needsRemote) {
          setLoadingRemoteCatalogs(true);
          void api
            .getRunnerRemoteCatalogs(executorId)
            .catch(() => undefined)
            .finally(() => {
              if (active) setLoadingRemoteCatalogs(false);
            });
        }
      })
      .catch((err) => {
        if (!active) return;
        liveSettled = true;
        setRosterLoadError(
          t('newThread.errLoadRoster', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => {
        if (active) {
          setLoadingRoster(false);
        }
      });

    return () => {
      active = false;
      releaseDevice();
    };
  }, [open, accountScope, executorId, rosterReloadNonce, applyMetaState, t]);

  // Refresh the matching list when opening a popover only when stale/expired or not yet fresh,
  // avoiding duplicate Device Link traffic while the store is already synced via live pushes.
  useEffect(() => {
    if (!open) return;
    let active = true;
    if (openPicker === 'device') {
      onRefreshRunnersRef.current?.();
    } else if (openPicker === 'workdir' && executorId) {
      triggerWorkdirRefresh(executorId);
    } else if (openPicker === 'model' && executorId && !loadingRosterRef.current) {
      const snap = api.getDeviceConfigSnapshot(executorId);
      const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
      const needsRemote = !snap || !snap.remoteCatalogsFresh;
      // Cindy Desktop does not forward `maker:plugin-engines-changed` over Device Link
      // (async `PUT /harnesses` model discovery and Settings → Model Providers toggles),
      // so always trigger a lightweight single-flight plugin check (+ cooldown-gated
      // `maker:refresh-plugin-engines`) when opening the model picker.
      void api.refreshRunnerPluginsForPicker(executorId).catch(() => undefined);
      if (needsPrimary) {
        void api
          .getRunnerMeta(executorId, { onlyStale: true })
          .then((meta) => {
            if (!active || meta.agentsLoadError || !needsRemote) return;
            void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
          })
          .catch(() => undefined);
      } else if (needsRemote) {
        void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
      }
    }
    return () => {
      active = false;
    };
  }, [open, openPicker, executorId, triggerWorkdirRefresh]);

  // Re-check plugin engines and any domains invalidated while backgrounded/link-closed
  // when the user returns to an already-open modal (e.g. after installing a plugin or
  // signing into an account in Cindy Desktop).
  useEffect(() => {
    if (!open || !executorId) return;
    let active = true;
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (loadingRosterRef.current) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
      const needsRemote = !snap || !snap.remoteCatalogsFresh;
      if (needsPrimary) {
        void api
          .getRunnerMeta(executorId, { onlyStale: true })
          .then((meta) => {
            if (!active || meta.agentsLoadError || !needsRemote) return;
            void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
          })
          .catch(() => undefined);
      } else {
        void api.refreshRunnerPluginsIfStale(executorId, 2_000).catch(() => undefined);
        if (openPickerRef.current === 'workdir' && (!snap || snap.hasStaleWorkdirs)) {
          triggerWorkdirRefresh(executorId);
        }
        if (needsRemote) {
          void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
        }
      }
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      active = false;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [open, executorId, triggerWorkdirRefresh]);

  // Subscribe to real-time DeviceConfigSyncStore updates (driven by persistent `sessions`
  // push channels: provider, agents, favorites, model-catalog, plugins, draft, workdirs).
  useEffect(() => {
    if (!open || !executorId) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'device-config' || event.data.deviceId !== executorId) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      if (!snap) return;
      const isLiveReady = snap.primaryLoaded || snap.coreReady;
      applyMetaState(snap.meta, executorId, { isLive: isLiveReady });
      // Unlock submission as soon as agents + providers have answered live; slow optional
      // reads (favorites/plugins/workdirs) continue in the background without blocking Send.
      if (isLiveReady) {
        setLoadingRoster(false);
      }
    });
  }, [open, executorId, applyMetaState]);

  if (!open) return null;

  const canSubmit =
    Boolean(executorId) &&
    !rosterLoadError &&
    !loadingRoster &&
    !submitting &&
    Boolean(resolvedModel);

  const handleSelectModel = (next: ModelSelectionState) => {
    desiredSelectionRef.current = next;
    setModelSelection(next);
    if (executorId) writeSavedModelSelection(accountScope, executorId, next);
  };

  const handleSubmit = async () => {
    if (!executorId || submitting || loadingRoster) return;
    if (rosterLoadError) {
      setError(t('newThread.errRetryRoster'));
      return;
    }
    if (!resolvedModel) {
      setError(t('newThread.errNoAgent'));
      return;
    }
    setSubmitting(true);
    setError(null);
    localStorage.setItem('nara_last_executor_id', executorId);
    try {
      const res = await api.createThread({
        executorId,
        workingDir: workingDir.trim() || undefined,
        agentKind: resolvedModel.harness.id,
        ...(resolvedModel.harness.wireModelId ? { model: resolvedModel.harness.wireModelId } : {}),
        ...(resolvedModel.item.providerId ? { providerId: resolvedModel.item.providerId } : {}),
        ...(resolvedModel.item.agentDeviceId
          ? { agentDeviceId: resolvedModel.item.agentDeviceId }
          : {}),
        effort: resolvedModel.effort || undefined,
        fastMode:
          resolvedModel.item.kind === 'plugin' ? false : resolvedModel.speed,
        ...(resolvedModel.item.kind === 'plugin' &&
        resolvedModel.item.defaultPermissionMode
          ? { permissionMode: resolvedModel.item.defaultPermissionMode }
          : {}),
        prompt: prompt.trim() || undefined,
      });
      setPrompt('');
      onClose();
      if (res.threadId) {
        onCreated({
          threadId: res.threadId,
          executorId: res.executorId,
          sessionId: res.sessionId,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="nara-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('newThread.title')}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Escape') {
          e.preventDefault();
          if (openPicker) {
            setOpenPicker(null);
          } else {
            onClose();
          }
        }
      }}
    >
      <div className="nara-command-card">
        <div className="nara-command-body">
          <div className="nara-command-head">
            <button
              type="button"
              className="nara-command-close"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
              <span>{t('newThread.close')}</span>
            </button>
            <span className="nara-command-shortcut">
              <span className="nara-kbd">{sendShortcut}</span> {t('newThread.submitHint')}
            </span>
          </div>

          <textarea
            ref={textareaRef}
            className="nara-command-textarea"
            placeholder={t('newThread.promptPlaceholder')}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />

          {rosterLoadError && (
            <div
              className="nara-msg-error"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
            >
              <span>{rosterLoadError}</span>
              <button
                type="button"
                className="nara-btn-secondary"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5, flexShrink: 0 }}
                disabled={loadingRoster}
                onClick={() => setRosterReloadNonce((n) => n + 1)}
              >
                {t('newThread.retry')}
              </button>
            </div>
          )}

          {error && <div className="nara-msg-error">{error}</div>}
        </div>

        <div className="nara-command-footer">
          <div className="nara-command-pills">
            <DevicePicker
              runners={onlineRunners}
              value={executorId}
              open={openPicker === 'device'}
              onOpenChange={(next) => setOpenPicker(next ? 'device' : null)}
              onSelect={(nextId) => {
                setExecutorId(nextId);
                localStorage.setItem('nara_last_executor_id', nextId);
              }}
            />

            <WorkdirPicker
              value={workingDir}
              recentDirs={recentDirs}
              deviceName={selectedRunner?.name}
              loading={loadingWorkdirs}
              disabled={!executorId}
              open={openPicker === 'workdir'}
              onOpenChange={(next) => setOpenPicker(next ? 'workdir' : null)}
              onSelect={setWorkingDir}
            />

            <ModelPicker
              catalog={catalog}
              selection={modelSelection}
              loading={loadingRoster || (loadingRemoteCatalogs && !resolvedModel)}
              disabled={!executorId}
              open={openPicker === 'model'}
              onOpenChange={(next) => setOpenPicker(next ? 'model' : null)}
              onSelect={handleSelectModel}
            />
          </div>

          <button
            type="button"
            className="nara-send-circle"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            title={t('newThread.createTitle', { shortcut: sendShortcut })}
            aria-label={t('newThread.submitHint')}
          >
            {submitting ? (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={14} />
              </span>
            ) : (
              <ArrowRight size={15} />
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
