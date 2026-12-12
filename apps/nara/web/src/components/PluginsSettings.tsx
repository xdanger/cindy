import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  LayoutDashboard,
  ListChecks,
  Monitor,
  PanelRight,
  Puzzle,
  RotateCcw,
  Settings2,
} from 'lucide-react';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, PLUGIN_COLLECTION } from '@cindy/device-link';
import { api } from '../api';
import { useI18n } from '../i18n';
import {
  formatPluginAuthScopeKey,
  syncPluginCleanupContext,
} from '../plugins/pluginCleanupScope';
import {
  listRunnerPlugins,
  setPluginEnabled,
  type NaraInstalledPlugin,
  type NaraPluginPageSurface,
  type RunnerPluginCatalogState,
} from '../plugins/pluginClient';
import type { PluginPageRouteSurface } from '../router';
import type { AuthState, RunnerDevice } from '../types';
import { PluginSettingsPane } from './PluginSettingsPane';

function PluginAvatar({ plugin, size = 28 }: { plugin: NaraInstalledPlugin; size?: number }) {
  if (plugin.iconDataUrl) {
    return (
      <img
        src={plugin.iconDataUrl}
        alt=""
        width={size}
        height={size}
        className="nara-plugin-avatar-img"
      />
    );
  }
  const fallback = plugin.avatar?.fallbackText?.trim() || plugin.name.trim().slice(0, 1).toUpperCase();
  if (plugin.avatar?.kind === 'emoji' && plugin.avatar.value) {
    return (
      <span
        className="nara-plugin-avatar-fallback"
        style={{
          width: size,
          height: size,
          ...(plugin.avatar.color ? { background: plugin.avatar.color } : {}),
        }}
        aria-hidden="true"
      >
        {plugin.avatar.value}
      </span>
    );
  }
  return (
    <span
      className="nara-plugin-avatar-fallback"
      style={{
        width: size,
        height: size,
        ...(plugin.avatar?.color ? { background: plugin.avatar.color } : {}),
      }}
      aria-hidden="true"
    >
      {fallback || <Puzzle size={14} />}
    </span>
  );
}

function resolveDisplayStatusLabel(statusLabel: string | null): string | null {
  if (!statusLabel) return null;
  const trimmed = statusLabel.trim();
  if (!trimmed || /^(?:enabled|disabled)$/i.test(trimmed)) return null;
  return trimmed;
}

function mergeSilentCatalogRefresh(
  previous: RunnerPluginCatalogState | null,
  next: RunnerPluginCatalogState,
): RunnerPluginCatalogState {
  if (!previous || previous.status !== 'supported') return next;
  if (next.status === 'error') return previous;
  if (next.status !== 'supported' || !next.partial) return next;

  const prevById = new Map(previous.plugins.map((plugin) => [plugin.id, plugin]));
  const preserveSnapshot = !next.snapshotAvailable && previous.snapshotAvailable;
  const preserveList = !next.listAvailable && previous.listAvailable;
  const supportsSettingsWebview = preserveSnapshot
    ? previous.supportsSettingsWebview
    : next.supportsSettingsWebview;

  const mergedPlugins = next.plugins.map((plugin) => {
    const prev = prevById.get(plugin.id);
    if (!prev) return plugin;
    const hasSettingsHtml = preserveSnapshot ? prev.hasSettingsHtml : plugin.hasSettingsHtml;
    const surfaces = preserveList ? (plugin.enabled ? prev.surfaces : []) : plugin.surfaces;
    const hasMobileSettingsPage = preserveList
      ? plugin.enabled && prev.hasMobileSettingsPage
      : plugin.hasMobileSettingsPage;
    return {
      ...plugin,
      manifestId: preserveSnapshot ? prev.manifestId : plugin.manifestId,
      version: preserveSnapshot ? prev.version : plugin.version,
      author: preserveSnapshot ? prev.author : plugin.author,
      description: plugin.description || (preserveSnapshot ? prev.description : ''),
      iconDataUrl: plugin.iconDataUrl ?? (preserveSnapshot ? prev.iconDataUrl : null),
      approval: preserveSnapshot ? prev.approval : plugin.approval,
      approvalToken: preserveSnapshot ? prev.approvalToken : plugin.approvalToken,
      hasSettingsHtml,
      hasSettingsPage: supportsSettingsWebview && hasSettingsHtml && plugin.enabled,
      hasMobileSettingsPage,
      surfaces,
      canToggle: preserveList ? (prev.enabled === plugin.enabled ? prev.canToggle : false) : plugin.canToggle,
      statusLabel: preserveList ? prev.statusLabel : plugin.statusLabel,
      statusTone: preserveList ? prev.statusTone : plugin.statusTone,
    };
  });

  return {
    ...next,
    supportsSettingsWebview,
    supportsPages: mergedPlugins.some((p) => p.surfaces.length > 0 || p.hasMobileSettingsPage),
    listAvailable: next.listAvailable || previous.listAvailable,
    snapshotAvailable: next.snapshotAvailable || previous.snapshotAvailable,
    plugins: mergedPlugins,
  };
}

function SurfaceIcon({ surface }: { surface: NaraPluginPageSurface }) {
  if (surface === 'panel') return <PanelRight size={14} aria-hidden="true" />;
  if (surface === 'taskView') return <ListChecks size={14} aria-hidden="true" />;
  return <LayoutDashboard size={14} aria-hidden="true" />;
}

export function PluginsSettings({
  runners,
  auth,
  selectedRunnerId,
  selectedPluginId,
  onSelectPlugin,
  onClearSelection,
  onOpenPluginSurface,
  onToast,
}: {
  runners: readonly RunnerDevice[];
  auth: AuthState;
  selectedRunnerId?: string;
  selectedPluginId?: string;
  onSelectPlugin: (runnerId: string, pluginId: string) => void;
  onClearSelection: () => void;
  onOpenPluginSurface: (runnerId: string, pluginId: string, surface: PluginPageRouteSurface) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t, locale } = useI18n();
  const authScopeKey = formatPluginAuthScopeKey(auth);
  syncPluginCleanupContext(authScopeKey, runners);
  const onlineRunners = useMemo(
    () => runners.filter((runner) => runner.online && runner.remoteControlEnabled),
    [runners],
  );
  const onlineRunnerIdsKey = useMemo(
    () => onlineRunners.map((r) => r.deviceId).sort().join(','),
    [onlineRunners],
  );

  const [catalogByRunner, setCatalogByRunner] = useState<
    Record<string, { loading: boolean; state: RunnerPluginCatalogState | null }>
  >({});
  const [reconcilingRunners, setReconcilingRunners] = useState<ReadonlySet<string>>(() => new Set());
  const [togglingKeys, setTogglingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const scopeGenRef = useRef(0);
  const prevAuthScopeKeyRef = useRef(authScopeKey);
  const loadGenByRunnerRef = useRef<Map<string, number>>(new Map());
  const toggleGenRef = useRef<Map<string, number>>(new Map());
  const loadedRunnersRef = useRef<Set<string>>(new Set());
  const conflictRetryTimersRef = useRef<Map<string, number>>(new Map());
  const conflictRetriesRef = useRef<Map<string, number>>(new Map());
  const pendingReconcileRunnersRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);

  const clearConflictRetryTimer = useCallback((deviceId: string) => {
    const timer = conflictRetryTimersRef.current.get(deviceId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      conflictRetryTimersRef.current.delete(deviceId);
    }
  }, []);

  const loadRunner = useCallback(
    async (
      deviceId: string,
      silent = false,
      opts?: { isConflictRetry?: boolean },
    ): Promise<RunnerPluginCatalogState | null> => {
      const isConflictRetry = opts?.isConflictRetry === true;
      const scopeGen = scopeGenRef.current;
      clearConflictRetryTimer(deviceId);
      if (!isConflictRetry && !pendingReconcileRunnersRef.current.has(deviceId)) {
        conflictRetriesRef.current.delete(deviceId);
      }
      const nextGen = (loadGenByRunnerRef.current.get(deviceId) ?? 0) + 1;
      loadGenByRunnerRef.current.set(deviceId, nextGen);
      if (!silent) {
        setCatalogByRunner((prev) => ({
          ...prev,
          [deviceId]: { loading: true, state: prev[deviceId]?.state ?? null },
        }));
      }
      const result = await listRunnerPlugins(deviceId, { locale });
      if (
        unmountedRef.current ||
        scopeGenRef.current !== scopeGen ||
        loadGenByRunnerRef.current.get(deviceId) !== nextGen
      ) {
        return null;
      }
      setCatalogByRunner((prev) => {
        const previousState = prev[deviceId]?.state ?? null;
        const merged = silent ? mergeSilentCatalogRefresh(previousState, result) : result;
        return {
          ...prev,
          [deviceId]: { loading: false, state: merged },
        };
      });
      const hasConflict =
        result.status === 'supported' && result.plugins.some((plugin) => plugin.sourceConflict);
      const hasTransientPartial =
        result.status === 'supported' &&
        (result.snapshotTransientError === true || result.listTransientError === true);
      if (hasTransientPartial) {
        pendingReconcileRunnersRef.current.add(deviceId);
      }
      const awaitingReconcile = pendingReconcileRunnersRef.current.has(deviceId);
      const needsReconcile =
        hasConflict ||
        hasTransientPartial ||
        (awaitingReconcile && (result.status === 'error' || (result.status === 'supported' && !result.listAvailable)));
      if (needsReconcile) {
        const retries = conflictRetriesRef.current.get(deviceId) ?? 0;
        if (retries < 2) {
          setReconcilingRunners((prev) => {
            if (prev.has(deviceId)) return prev;
            const next = new Set(prev);
            next.add(deviceId);
            return next;
          });
          const delayMs = retries === 0 ? 250 : 900;
          const timer = window.setTimeout(() => {
            conflictRetryTimersRef.current.delete(deviceId);
            if (
              unmountedRef.current ||
              scopeGenRef.current !== scopeGen ||
              loadGenByRunnerRef.current.get(deviceId) !== nextGen
            ) {
              return;
            }
            conflictRetriesRef.current.set(deviceId, retries + 1);
            void loadRunner(deviceId, true, { isConflictRetry: true });
          }, delayMs);
          conflictRetryTimersRef.current.set(deviceId, timer);
        } else {
          pendingReconcileRunnersRef.current.delete(deviceId);
          conflictRetriesRef.current.delete(deviceId);
          setReconcilingRunners((prev) => {
            if (!prev.has(deviceId)) return prev;
            const next = new Set(prev);
            next.delete(deviceId);
            return next;
          });
        }
      } else {
        pendingReconcileRunnersRef.current.delete(deviceId);
        conflictRetriesRef.current.delete(deviceId);
        setReconcilingRunners((prev) => {
          if (!prev.has(deviceId)) return prev;
          const next = new Set(prev);
          next.delete(deviceId);
          return next;
        });
      }
      return result;
    },
    [clearConflictRetryTimer, locale],
  );

  useEffect(() => {
    unmountedRef.current = false;
    const timers = conflictRetryTimersRef.current;
    return () => {
      unmountedRef.current = true;
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (prevAuthScopeKeyRef.current === authScopeKey) return;
    prevAuthScopeKeyRef.current = authScopeKey;
    scopeGenRef.current += 1;
    for (const timer of conflictRetryTimersRef.current.values()) {
      window.clearTimeout(timer);
    }
    conflictRetryTimersRef.current.clear();
    conflictRetriesRef.current.clear();
    pendingReconcileRunnersRef.current.clear();
    loadGenByRunnerRef.current.clear();
    toggleGenRef.current.clear();
    loadedRunnersRef.current.clear();
    setCatalogByRunner({});
    setReconcilingRunners(new Set());
    setTogglingKeys(new Set());
  }, [authScopeKey]);

  useEffect(() => {
    const ids = onlineRunnerIdsKey ? onlineRunnerIdsKey.split(',') : [];
    const onlineSet = new Set(ids);
    for (const prevId of [...loadedRunnersRef.current]) {
      if (!onlineSet.has(prevId)) {
        loadedRunnersRef.current.delete(prevId);
        clearConflictRetryTimer(prevId);
        conflictRetriesRef.current.delete(prevId);
        pendingReconcileRunnersRef.current.delete(prevId);
        setReconcilingRunners((prev) => {
          if (!prev.has(prevId)) return prev;
          const next = new Set(prev);
          next.delete(prevId);
          return next;
        });
      }
    }
    for (const id of ids) {
      const alreadyLoaded = loadedRunnersRef.current.has(id);
      loadedRunnersRef.current.add(id);
      void loadRunner(id, alreadyLoaded);
    }
    const onFocusOrVisible = () => {
      if (document.visibilityState !== 'visible') return;
      for (const id of ids) {
        void loadRunner(id, true);
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    const unsub = api.subscribeEvents((event) => {
      if (event.type !== 'remote-push') return;
      const data = event.data as { deviceId?: unknown; channel?: unknown; payload?: unknown } | null;
      if (data?.channel !== REMOTE_RESOURCE_CHANGED_CHANNEL) return;
      const payload = data.payload as { collectionId?: unknown } | null;
      if (payload?.collectionId !== PLUGIN_COLLECTION) return;
      if (typeof data.deviceId === 'string' && ids.includes(data.deviceId)) {
        void loadRunner(data.deviceId, true);
      }
    });
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
      unsub();
    };
  }, [authScopeKey, clearConflictRetryTimer, loadRunner, onlineRunnerIdsKey]);

  const handleToggleEnabled = useCallback(
    async (runnerId: string, plugin: NaraInstalledPlugin) => {
      const key = `${runnerId}::${plugin.id}`;
      const scopeGen = scopeGenRef.current;
      const nextEnabled = !plugin.enabled;
      const gen = (toggleGenRef.current.get(key) ?? 0) + 1;
      toggleGenRef.current.set(key, gen);
      setTogglingKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
      try {
        await setPluginEnabled(runnerId, plugin.id, nextEnabled, { locale });
        if (
          unmountedRef.current ||
          scopeGenRef.current !== scopeGen ||
          toggleGenRef.current.get(key) !== gen
        ) {
          return;
        }
        setCatalogByRunner((prev) => {
          const current = prev[runnerId];
          const state = current?.state;
          if (!state || state.status !== 'supported') return prev;
          return {
            ...prev,
            [runnerId]: {
              loading: current.loading,
              state: {
                ...state,
                plugins: state.plugins.map((item) =>
                  item.id === plugin.id
                    ? {
                        ...item,
                        enabled: nextEnabled,
                        hasSettingsPage: state.supportsSettingsWebview && item.hasSettingsHtml && nextEnabled,
                        hasMobileSettingsPage: nextEnabled ? item.hasMobileSettingsPage : false,
                        surfaces: nextEnabled ? item.surfaces : [],
                        canToggle: false,
                        sourceConflict: true,
                      }
                    : item,
                ),
              },
            },
          };
        });
        pendingReconcileRunnersRef.current.add(runnerId);
        conflictRetriesRef.current.delete(runnerId);
        await loadRunner(runnerId, true);
      } catch {
        if (
          !unmountedRef.current &&
          scopeGenRef.current === scopeGen &&
          toggleGenRef.current.get(key) === gen
        ) {
          onToast?.(t('plugins.error.toggleFailed'), 'error');
        }
      } finally {
        if (
          !unmountedRef.current &&
          scopeGenRef.current === scopeGen &&
          toggleGenRef.current.get(key) === gen
        ) {
          setTogglingKeys((prev) => {
            if (!prev.has(key)) return prev;
            const next = new Set(prev);
            next.delete(key);
            return next;
          });
        }
      }
    },
    [loadRunner, locale, onToast, t],
  );

  const surfaceLabel = (surface: NaraPluginPageSurface): string => {
    if (surface === 'panel') return t('plugins.surface.panel');
    if (surface === 'taskView') return t('plugins.surface.taskView');
    return t('plugins.surface.mainView');
  };

  if (selectedRunnerId && selectedPluginId) {
    const runner = runners.find((r) => r.deviceId === selectedRunnerId) ?? null;
    const runnerOnline = Boolean(runner?.online && runner?.remoteControlEnabled);
    const entry = runner ? catalogByRunner[selectedRunnerId] : undefined;
    const catalog = entry?.state ?? null;
    const plugin = catalog?.plugins.find((p) => p.id === selectedPluginId) ?? null;
    const toggleKey = `${selectedRunnerId}::${selectedPluginId}`;

    return (
      <div className="nara-settings-stack nara-plugin-detail" data-testid="nara-plugin-detail">
        <div className="nara-plugin-detail-bar">
          <button
            type="button"
            className="nara-icon-btn"
            aria-label={t('plugins.backToList')}
            title={t('plugins.backToList')}
            onClick={onClearSelection}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>

          {plugin ? (
            <div className="nara-plugin-detail-identity">
              <PluginAvatar plugin={plugin} size={28} />
              <div className="nara-plugin-detail-titles">
                <div className="nara-plugin-detail-name-row">
                  <span className="nara-plugin-detail-name">{plugin.name}</span>
                  {plugin.version && <span className="nara-plugin-version">v{plugin.version}</span>}
                </div>
                {runner && (
                  <div className="nara-plugin-detail-sub">
                    <Monitor size={11} aria-hidden="true" />
                    <span>{runner.name}</span>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="nara-plugin-detail-identity">
              <span className="nara-plugin-detail-name">{selectedPluginId}</span>
            </div>
          )}

          {plugin && (
            <div className="nara-plugin-detail-actions">
              {plugin.enabled &&
                plugin.surfaces.map((surface) => (
                  <button
                    key={surface}
                    type="button"
                    className="nara-icon-btn"
                    title={surfaceLabel(surface)}
                    aria-label={surfaceLabel(surface)}
                    onClick={() => onOpenPluginSurface(selectedRunnerId, plugin.id, surface)}
                  >
                    <SurfaceIcon surface={surface} />
                  </button>
                ))}
              {plugin.canToggle && runnerOnline && (
                <>
                  {togglingKeys.has(toggleKey) && (
                    <span className="nara-working-light" aria-hidden="true" />
                  )}
                  <button
                    type="button"
                    role="switch"
                    aria-checked={plugin.enabled}
                    aria-busy={togglingKeys.has(toggleKey)}
                    aria-label={plugin.enabled ? t('plugins.disable') : t('plugins.enable')}
                    title={plugin.enabled ? t('plugins.disable') : t('plugins.enable')}
                    className={`nara-switch${plugin.enabled ? ' on' : ''}`}
                    disabled={togglingKeys.has(toggleKey)}
                    onClick={() => void handleToggleEnabled(selectedRunnerId, plugin)}
                  >
                    <span className="nara-switch-thumb" />
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <section className="nara-settings-card nara-plugin-detail-card">
          {!runner || !runnerOnline ? (
            <div className="nara-plugin-state-note">{t('plugins.runnerOffline')}</div>
          ) : entry?.loading && !plugin ? (
            <div className="nara-plugin-loading-row">
              <span className="nara-working-light" aria-hidden="true" />
              <span>{t('plugins.loading')}</span>
            </div>
          ) : catalog?.status === 'unsupported' ? (
            <div className="nara-plugin-state-note">{t('plugins.unsupportedRunner')}</div>
          ) : catalog?.status === 'error' ? (
            <div className="nara-plugin-error-card" role="alert">
              <div className="nara-plugin-error-row">
                <AlertCircle size={15} aria-hidden="true" />
                <span>{t('plugins.error.listFailed')}</span>
              </div>
              <button
                type="button"
                className="nara-btn-secondary nara-plugin-retry-btn"
                onClick={() => void loadRunner(selectedRunnerId, false)}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{t('plugins.retry')}</span>
              </button>
            </div>
          ) : !plugin ? (
            <div className="nara-plugin-state-note">{t('plugins.notFound')}</div>
          ) : (() => {
            const displayStatus = resolveDisplayStatusLabel(plugin.statusLabel);
            const showApprovalBadge =
              plugin.approval.state === 'invalid' || plugin.approval.state === 'legacy-unapproved';
            return (
              <>
                {(plugin.description || showApprovalBadge || displayStatus) && (
                  <div className="nara-plugin-detail-meta">
                    {plugin.description && (
                      <p className="nara-plugin-detail-desc">{plugin.description}</p>
                    )}
                    {(displayStatus || showApprovalBadge) && (
                      <div className="nara-plugin-badges">
                        {displayStatus && (
                          <span
                            className={`nara-settings-pill${plugin.statusTone === 'positive' ? ' ok' : ''}`}
                          >
                            {displayStatus}
                          </span>
                        )}
                        {plugin.approval.state === 'invalid' && (
                          <span className="nara-settings-pill nara-plugin-pill-warn">
                            {t('plugins.approval.invalid')}
                          </span>
                        )}
                        {plugin.approval.state === 'legacy-unapproved' && (
                          <span className="nara-settings-pill nara-plugin-pill-warn">
                            {t('plugins.approval.pending')}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {!plugin.enabled ? (
                  <div className="nara-plugin-state-note">{t('plugins.settings.disabledHint')}</div>
                ) : plugin.hasSettingsPage ? (
                  <PluginSettingsPane
                    runner={runner}
                    plugin={plugin}
                    auth={auth}
                    onToast={onToast}
                  />
                ) : plugin.hasMobileSettingsPage ? (
                  <div className="nara-plugin-state-action">
                    <button
                      type="button"
                      className="nara-btn-secondary"
                      onClick={() => onOpenPluginSurface(selectedRunnerId, plugin.id, 'settings')}
                    >
                      <Settings2 size={14} aria-hidden="true" />
                      <span>{t('plugins.settings.openPage')}</span>
                    </button>
                  </div>
                ) : !catalog?.supportsSettingsWebview && plugin.hasSettingsHtml ? (
                  <div className="nara-plugin-state-note">
                    {t('plugins.settings.headlessUnsupported')}
                  </div>
                ) : catalog?.snapshotTransientError &&
                  !catalog.snapshotAvailable &&
                  reconcilingRunners.has(selectedRunnerId) ? (
                  <div className="nara-plugin-loading-row">
                    <span className="nara-working-light" aria-hidden="true" />
                    <span>{t('plugins.loading')}</span>
                  </div>
                ) : (
                  <div className="nara-plugin-state-note">{t('plugins.settings.noSettingsUi')}</div>
                )}
              </>
            );
          })()}
        </section>
      </div>
    );
  }

  if (onlineRunners.length === 0) {
    return (
      <div className="nara-settings-stack">
        <section className="nara-settings-card">
          <div className="nara-plugin-state-note">{t('plugins.noOnlineRunner')}</div>
        </section>
      </div>
    );
  }

  return (
    <div className="nara-settings-stack" data-testid="nara-plugins-list">
      {onlineRunners.map((runner) => {
        const entry = catalogByRunner[runner.deviceId];
        const catalog = entry?.state ?? null;
        const loading = entry ? entry.loading : true;
        return (
          <section key={runner.deviceId} className="nara-settings-card nara-plugin-runner-card">
            <div className="nara-plugin-runner-head">
              <div className="nara-plugin-runner-title">
                <Monitor size={14} aria-hidden="true" />
                <span>{runner.name}</span>
              </div>
              {loading && <span className="nara-working-light" aria-hidden="true" />}
              {!loading && catalog?.status === 'supported' && (
                <span className="nara-plugin-runner-count">{catalog.plugins.length}</span>
              )}
            </div>

            {loading && !catalog ? (
              <div className="nara-plugin-loading-row">
                <span className="nara-working-light" aria-hidden="true" />
                <span>{t('plugins.loading')}</span>
              </div>
            ) : catalog?.status === 'unsupported' ? (
              <div className="nara-plugin-state-note">{t('plugins.unsupportedRunner')}</div>
            ) : catalog?.status === 'error' ? (
              <div className="nara-plugin-error-card" role="alert">
                <div className="nara-plugin-error-row">
                  <AlertCircle size={15} aria-hidden="true" />
                  <span>{t('plugins.error.listFailed')}</span>
                </div>
                <button
                  type="button"
                  className="nara-btn-secondary nara-plugin-retry-btn"
                  onClick={() => void loadRunner(runner.deviceId, false)}
                >
                  <RotateCcw size={13} aria-hidden="true" />
                  <span>{t('plugins.retry')}</span>
                </button>
              </div>
            ) : !catalog || catalog.plugins.length === 0 ? (
              <div className="nara-plugin-state-note">{t('plugins.empty')}</div>
            ) : (
              <div className="nara-plugin-list">
                {catalog.plugins.map((plugin) => {
                  const toggleKey = `${runner.deviceId}::${plugin.id}`;
                  return (
                    <div
                      key={plugin.id}
                      className={`nara-plugin-row${plugin.enabled ? '' : ' is-disabled'}`}
                      data-testid={`nara-plugin-row-${plugin.id}`}
                    >
                      <button
                        type="button"
                        className="nara-plugin-row-main"
                        onClick={() => onSelectPlugin(runner.deviceId, plugin.id)}
                      >
                        <PluginAvatar plugin={plugin} size={28} />
                        <span className="nara-plugin-row-copy">
                          <span className="nara-plugin-row-title-line">
                            <span className="nara-plugin-row-name">{plugin.name}</span>
                            {!plugin.enabled && (
                              <span className="nara-settings-pill">{t('plugins.disabled')}</span>
                            )}
                            {plugin.enabled &&
                              (plugin.approval.state === 'invalid' ||
                                plugin.approval.state === 'legacy-unapproved') && (
                                <span className="nara-settings-pill nara-plugin-pill-warn">
                                  {plugin.approval.state === 'invalid'
                                    ? t('plugins.approval.invalid')
                                    : t('plugins.approval.pending')}
                                </span>
                              )}
                            {plugin.enabled &&
                              plugin.statusLabel &&
                              plugin.statusTone === 'warning' && (
                                <span className="nara-settings-pill nara-plugin-pill-warn">
                                  {plugin.statusLabel}
                                </span>
                              )}
                          </span>
                          {plugin.description && (
                            <span className="nara-plugin-row-desc">{plugin.description}</span>
                          )}
                        </span>
                      </button>

                      <div className="nara-plugin-row-actions">
                        {plugin.enabled &&
                          plugin.surfaces.map((surface) => (
                            <button
                              key={surface}
                              type="button"
                              className="nara-icon-btn"
                              title={surfaceLabel(surface)}
                              aria-label={surfaceLabel(surface)}
                              onClick={() => onOpenPluginSurface(runner.deviceId, plugin.id, surface)}
                            >
                              <SurfaceIcon surface={surface} />
                            </button>
                          ))}
                        {plugin.canToggle && (
                          <>
                            {togglingKeys.has(toggleKey) && (
                              <span className="nara-working-light" aria-hidden="true" />
                            )}
                            <button
                              type="button"
                              role="switch"
                              aria-checked={plugin.enabled}
                              aria-busy={togglingKeys.has(toggleKey)}
                              aria-label={plugin.enabled ? t('plugins.disable') : t('plugins.enable')}
                              title={plugin.enabled ? t('plugins.disable') : t('plugins.enable')}
                              className={`nara-switch${plugin.enabled ? ' on' : ''}`}
                              disabled={togglingKeys.has(toggleKey)}
                              onClick={() => void handleToggleEnabled(runner.deviceId, plugin)}
                            >
                              <span className="nara-switch-thumb" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="nara-icon-btn"
                          title={t('plugins.openSettings')}
                          aria-label={t('plugins.openSettings')}
                          onClick={() => onSelectPlugin(runner.deviceId, plugin.id)}
                        >
                          <ChevronRight size={15} aria-hidden="true" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
