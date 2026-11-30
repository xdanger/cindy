import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Loader2,
  Pencil,
  Play,
  ShieldCheck,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { StatusTab } from '../router';
import { getActiveSyncErrorCount, type SyncDiagnosticsState } from '../syncDiagnostics';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';

type LogLevelFilter = 'all' | 'warn' | 'error';

function formatClock(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function LatencyBars({ rttMs, online }: { rttMs: number | null; online: boolean }) {
  const quality = !online
    ? 'off'
    : rttMs == null
      ? 'good'
      : rttMs < 80
        ? 'good'
        : rttMs < 250
          ? 'fair'
          : 'poor';
  const activeCount = quality === 'off' ? 0 : quality === 'good' ? 3 : quality === 'fair' ? 2 : 1;
  return (
    <span
      className={`nara-signal-bars ${quality}`}
      title={rttMs != null ? `${Math.round(rttMs)} ms` : undefined}
      aria-hidden="true"
    >
      <span className={`nara-signal-bar b1 ${activeCount >= 1 ? 'on' : ''}`} />
      <span className={`nara-signal-bar b2 ${activeCount >= 2 ? 'on' : ''}`} />
      <span className={`nara-signal-bar b3 ${activeCount >= 3 ? 'on' : ''}`} />
    </span>
  );
}

function mapRenameErrorKey(error: unknown): string {
  if (error && typeof error === 'object') {
    const err = error as { code?: unknown; status?: unknown };
    if (err.code === 'DEVICE_NAME_TOO_LONG') return 'status.devices.renameErrTooLong';
    if (err.code === 'DEVICE_NAME_INVALID') return 'status.devices.renameErrInvalid';
    if (err.code === 'STANDBY_TAB') return 'status.devices.renameErrStandby';
    if (err.code === 'SESSION_CHANGED') return 'status.devices.renameErrSessionChanged';
    if (err.code === 'RENAME_PARTIAL') return 'status.devices.renameErrPartial';
    if (err.code === 'RENAME_UNCERTAIN') return 'status.devices.renameErrUncertain';
    if (err.code === 'RENAME_IN_PROGRESS') return 'status.devices.renameErrInProgress';
    if (err.code === 'AGENT_NET_UNAVAILABLE') return 'status.devices.renameErrAgentNetUnavailable';
    if (err.code === 'NOT_FOUND' || err.status === 404) return 'status.devices.renameErrNotFound';
    if (err.code === 'UNAUTHORIZED' || err.status === 401) return 'status.devices.renameErrUnauthorized';
  }
  return 'status.devices.renameFailed';
}

export function StatusView({
  tab,
  onTabChange,
  runners,
  controller,
  credentialStorageMode,
  logs,
  diag,
  canRename = true,
  onRenameRunner,
  onForceSync,
  onClearSyncDiag,
}: {
  tab: StatusTab;
  onTabChange: (next: StatusTab) => void;
  runners: RunnerDevice[];
  controller: ControllerStatus | null;
  credentialStorageMode: string;
  logs: LogEntry[];
  diag: SyncDiagnosticsState;
  canRename?: boolean;
  onRenameRunner: (deviceId: string, name: string) => Promise<void>;
  onForceSync: () => void;
  onClearSyncDiag: () => void;
}) {
  const { t } = useI18n();
  const [logLevel, setLogLevel] = useState<LogLevelFilter>('all');
  const [pushFilter, setPushFilter] = useState('');
  const [editingDeviceId, setEditingDeviceId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const imeComposingRef = useRef(false);
  const renameButtonRefs = useRef(new Map<string, HTMLButtonElement>());
  const pendingFocusDeviceIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!canRename && !renaming && editingDeviceId && !renameError) {
      setEditingDeviceId(null);
      setEditingName('');
      imeComposingRef.current = false;
    }
  }, [canRename, renaming, editingDeviceId, renameError]);

  useEffect(() => {
    if (editingDeviceId !== null) return;
    const focusId = pendingFocusDeviceIdRef.current;
    if (!focusId) return;
    pendingFocusDeviceIdRef.current = null;
    renameButtonRefs.current.get(focusId)?.focus();
  }, [editingDeviceId]);

  const startRename = (runner: RunnerDevice) => {
    if (renaming || !canRename) return;
    imeComposingRef.current = false;
    pendingFocusDeviceIdRef.current = null;
    setEditingDeviceId(runner.deviceId);
    setEditingName(runner.name);
    setRenameError(null);
  };

  const cancelRename = (restoreFocusForDeviceId?: string) => {
    if (renaming) return;
    imeComposingRef.current = false;
    if (restoreFocusForDeviceId) {
      pendingFocusDeviceIdRef.current = restoreFocusForDeviceId;
    }
    setEditingDeviceId(null);
    setEditingName('');
    setRenameError(null);
  };

  const commitRename = async (runner: RunnerDevice) => {
    if (renaming || !canRename) return;
    const trimmed = editingName.trim();
    if (!trimmed) return;
    setRenaming(true);
    setRenameError(null);
    try {
      await onRenameRunner(runner.deviceId, trimmed);
      imeComposingRef.current = false;
      pendingFocusDeviceIdRef.current = runner.deviceId;
      setEditingDeviceId(null);
      setEditingName('');
    } catch (error) {
      setRenameError(t(mapRenameErrorKey(error) as Parameters<typeof t>[0]));
    } finally {
      setRenaming(false);
    }
  };

  const onlineRunnerCount = useMemo(
    () => runners.filter((r) => r.online && r.remoteControlEnabled).length,
    [runners],
  );
  const activeErrorCount = getActiveSyncErrorCount(diag);
  const isSyncing = diag.inFlightThreads || diag.inFlightMessages;

  const syncStateLabel = diag.inFlightThreads
    ? diag.queuedThreadsReason
      ? t('status.sync.syncingQueued', { reason: diag.queuedThreadsReason })
      : t('status.sync.syncing')
    : diag.queuedThreadsReason
      ? t('status.sync.debouncing', { reason: diag.queuedThreadsReason })
      : t('status.sync.idle');

  const sparklineRuns = useMemo(() => [...diag.runs].slice(0, 28).reverse(), [diag.runs]);

  const filteredLogs = useMemo(() => {
    const rev = [...logs].reverse();
    if (logLevel === 'all') return rev;
    if (logLevel === 'error') return rev.filter((l) => l.level === 'error');
    return rev.filter((l) => l.level === 'warn' || l.level === 'error');
  }, [logs, logLevel]);

  const filteredPushes = useMemo(() => {
    const q = pushFilter.trim().toLowerCase();
    if (!q) return diag.pushes;
    return diag.pushes.filter(
      (p) =>
        p.channel.toLowerCase().includes(q) ||
        p.detail.toLowerCase().includes(q) ||
        p.deviceId.toLowerCase().includes(q),
    );
  }, [diag.pushes, pushFilter]);

  const keyStorageLabel =
    credentialStorageMode === 'browser' ? t('status.keyStorage.browser') : credentialStorageMode;

  const logLevelLabels: Record<LogLevelFilter, string> = {
    all: t('status.logs.all'),
    warn: t('status.logs.warn'),
    error: t('status.logs.error'),
  };

  return (
    <div className="nara-page-scroll">
      <div className="nara-page-inner">
        <div className="nara-page-head">
          <h1 className="nara-page-title">{t('status.kicker')}</h1>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span
              className={`nara-badge ${controller?.status === 'online' ? 'ok' : ''}`}
            >
              <ShieldCheck size={12} />
              <span>
                {controller?.status === 'online'
                  ? controller.primaryEncrypted
                    ? t('status.transport.e2ee')
                    : t('status.transport.relay')
                  : controller?.status ?? t('status.transport.offline')}
              </span>
            </span>
            <span className="nara-badge" title={t('status.keyStorage', { mode: keyStorageLabel })}>
              {keyStorageLabel}
            </span>
          </div>
        </div>

        {/* Top-level module tabs (synced to /status/:tab URL) */}
        <div className="nara-status-tabs" role="tablist" aria-label={t('status.sectionsAria')}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'devices'}
            className={`nara-status-tab ${tab === 'devices' ? 'active' : ''}`}
            onClick={() => onTabChange('devices')}
          >
            <span>{t('status.tab.devices')}</span>
            <span className="nara-status-tab-count">
              {onlineRunnerCount}/{runners.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sync'}
            className={`nara-status-tab ${tab === 'sync' ? 'active' : ''}`}
            title={
              activeErrorCount > 0
                ? t('status.tab.errCount', { count: activeErrorCount })
                : undefined
            }
            onClick={() => onTabChange('sync')}
          >
            <span>{t('status.tab.sync')}</span>
            <span className={`nara-status-tab-count ${activeErrorCount > 0 ? 'err' : ''}`}>
              {activeErrorCount > 0 ? activeErrorCount : diag.runs.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'push'}
            className={`nara-status-tab ${tab === 'push' ? 'active' : ''}`}
            onClick={() => onTabChange('push')}
          >
            <span>{t('status.tab.push')}</span>
            <span className="nara-status-tab-count">{diag.pushes.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'logs'}
            className={`nara-status-tab ${tab === 'logs' ? 'active' : ''}`}
            onClick={() => onTabChange('logs')}
          >
            <span>{t('status.tab.logs')}</span>
            <span className="nara-status-tab-count">{logs.length}</span>
          </button>
        </div>

        {/* Tab 1: Devices */}
        {tab === 'devices' && (
          <div className="nara-runner-grid">
            {runners.length === 0 ? (
              <div className="nara-empty-muted">{t('status.devices.empty')}</div>
            ) : (
              runners.map((r) => {
                const isEditing = editingDeviceId === r.deviceId;
                const routeTag =
                  r.transport === 'agent-net'
                    ? `E2EE${r.path ? ` · ${r.path}` : ''}`
                    : r.transport;
                const detailTooltip = [
                  r.deviceId,
                  r.appVersion ? `v${r.appVersion}` : null,
                  r.platform,
                ]
                  .filter(Boolean)
                  .join(' · ');
                return (
                  <div key={r.deviceId} className={`nara-runner-row ${isEditing ? 'is-editing' : ''}`}>
                    <div className="nara-runner-info" title={isEditing ? undefined : detailTooltip}>
                      <div className="nara-runner-name">
                        <span className={`nara-dot ${r.online ? (r.busy ? 'busy' : 'online') : ''}`} />
                        {isEditing ? (
                          <input
                            type="text"
                            className="nara-runner-rename-input"
                            value={editingName}
                            maxLength={64}
                            autoFocus
                            disabled={renaming}
                            placeholder={t('status.devices.renamePlaceholder')}
                            aria-label={t('status.devices.rename')}
                            onFocus={(e) => e.currentTarget.select()}
                            onCompositionStart={() => {
                              imeComposingRef.current = true;
                            }}
                            onCompositionEnd={() => {
                              imeComposingRef.current = false;
                            }}
                            onChange={(e) => {
                              setEditingName(e.target.value);
                              if (renameError) setRenameError(null);
                            }}
                            onKeyDown={(e) => {
                              if (imeComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                                return;
                              }
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                e.stopPropagation();
                                void commitRename(r);
                              } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                cancelRename(r.deviceId);
                              }
                            }}
                          />
                        ) : (
                          <span>{r.name}</span>
                        )}
                      </div>
                      {isEditing && renameError && (
                        <div className="nara-runner-rename-error" role="alert">
                          {renameError}
                        </div>
                      )}
                      <div className="nara-runner-meta">
                        <LatencyBars rttMs={r.rttMs} online={r.online} />
                        <span>{routeTag}</span>
                        {r.online && r.rttMs != null && (
                          <span className="nara-latency-ms">{Math.round(r.rttMs)} ms</span>
                        )}
                        <span>{r.platform}</span>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                      {r.online ? (
                        <span
                          className={`nara-badge ${r.remoteControlEnabled ? 'ok' : 'warn'}`}
                          title={
                            r.remoteControlEnabled
                              ? r.linked
                                ? t('status.devices.linked')
                                : t('status.devices.ready')
                              : t('status.devices.remoteOff')
                          }
                        >
                          <Wifi size={11} />
                          <span>
                            {r.remoteControlEnabled
                              ? r.linked
                                ? t('status.devices.linked')
                                : t('status.devices.ready')
                              : t('status.devices.remoteOff')}
                          </span>
                        </span>
                      ) : (
                        <span className="nara-badge" title={t('status.devices.offline')}>
                          <WifiOff size={11} />
                        </span>
                      )}
                      {isEditing ? (
                        <>
                          <button
                            type="button"
                            className="nara-icon-btn"
                            disabled={renaming || !editingName.trim()}
                            aria-busy={renaming}
                            onClick={() => void commitRename(r)}
                            title={t('status.devices.renameConfirm')}
                            aria-label={t('status.devices.renameConfirm')}
                          >
                            {renaming ? (
                              <span className="nara-spin" aria-hidden="true">
                                <Loader2 size={14} />
                              </span>
                            ) : (
                              <Check size={14} />
                            )}
                          </button>
                          <button
                            type="button"
                            className="nara-icon-btn"
                            disabled={renaming}
                            onClick={() => cancelRename(r.deviceId)}
                            title={t('status.devices.renameCancel')}
                            aria-label={t('status.devices.renameCancel')}
                          >
                            <X size={14} />
                          </button>
                        </>
                      ) : (
                        <button
                          ref={(el) => {
                            if (el) renameButtonRefs.current.set(r.deviceId, el);
                            else renameButtonRefs.current.delete(r.deviceId);
                          }}
                          type="button"
                          className="nara-icon-btn"
                          disabled={renaming || !canRename}
                          onClick={() => startRename(r)}
                          title={canRename ? t('status.devices.rename') : t('status.devices.renameStandby')}
                          aria-label={canRename ? t('status.devices.rename') : t('status.devices.renameStandby')}
                        >
                          <Pencil size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Tab 2: Sync */}
        {tab === 'sync' && (
          <div className={`nara-diag-panel ${isSyncing ? 'is-syncing' : ''}`}>
            {isSyncing && <div className="nara-sync-progress" aria-hidden="true" />}

            <div className="nara-diag-head">
              <div className="nara-diag-status-row">
                <span
                  className={`nara-dot ${
                    activeErrorCount > 0 ? 'err' : isSyncing ? 'busy pulsing' : 'online'
                  }`}
                />
                <span className="nara-diag-title">{t('status.sync.title')}</span>
                <span className="nara-diag-pill">{syncStateLabel}</span>
                {diag.inFlightMessages && (
                  <span className="nara-diag-pill">{t('status.sync.messagesInFlight')}</span>
                )}
              </div>
              <div className="nara-diag-actions">
                <button
                  type="button"
                  className="nara-icon-btn"
                  style={{ width: 26, height: 26 }}
                  onClick={onForceSync}
                  title={t('status.sync.syncNow')}
                  aria-label={t('status.sync.syncNow')}
                >
                  <Play size={12} />
                </button>
                <button
                  type="button"
                  className="nara-icon-btn"
                  style={{ width: 26, height: 26 }}
                  onClick={onClearSyncDiag}
                  title={t('status.sync.clear')}
                  aria-label={t('status.sync.clear')}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>

            {/* Visual sync health sparkline (last 28 runs) */}
            {sparklineRuns.length > 0 && (
              <div className="nara-sync-sparkline" aria-hidden="true">
                {sparklineRuns.map((run) => {
                  const hasRunnerErr = (run.runnerErrors?.length ?? 0) > 0;
                  const cls =
                    run.outcome === 'error' || hasRunnerErr
                      ? 'err'
                      : run.outcome === 'running'
                        ? 'busy'
                        : run.outcome === 'coalesced' || run.outcome === 'stale-dropped'
                          ? 'muted'
                          : 'ok';
                  const dur = run.durationMs ?? 0;
                  const heightPct =
                    run.outcome === 'running'
                      ? 65
                      : dur <= 0
                        ? 22
                        : Math.min(100, Math.max(24, Math.round((Math.log10(dur + 10) / 4.2) * 100)));
                  const tip = `${formatClock(run.startedAt)} · ${run.outcome} · ${run.reason}${
                    run.durationMs != null ? ` (${run.durationMs}ms)` : ''
                  }`;
                  return (
                    <span
                      key={run.id}
                      className={`nara-spark-bar ${cls}`}
                      style={{ height: `${heightPct}%` }}
                      title={tip}
                    />
                  );
                })}
              </div>
            )}

            <div className="nara-diag-stats">
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.lastSync')}</span>
                <span className="nara-diag-stat-v">
                  {formatClock(diag.lastThreadsSyncAt)}
                  {diag.lastThreadsDurationMs != null ? ` (${diag.lastThreadsDurationMs}ms)` : ''}
                </span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.runs')}</span>
                <span className="nara-diag-stat-v">{diag.totalRuns}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.coalesced')}</span>
                <span className="nara-diag-stat-v">{diag.coalescedCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.staleDrop')}</span>
                <span className="nara-diag-stat-v">{diag.staleDroppedCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.activeErr')}</span>
                <span className={`nara-diag-stat-v ${activeErrorCount > 0 ? 'err' : ''}`}>
                  {activeErrorCount}
                </span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">{t('status.sync.historyErr')}</span>
                <span className="nara-diag-stat-v">{diag.errorCount}</span>
              </div>
            </div>

            {(diag.lastThreadsError || diag.lastRunnerErrors.length > 0) && (
              <div className="nara-diag-errors">
                <div className="nara-diag-errors-head">
                  <AlertTriangle size={12} />
                  <span>{t('status.sync.activeErrorsTitle', { count: activeErrorCount })}</span>
                </div>
                {diag.lastThreadsError && (
                  <div className="nara-diag-error-line">
                    <strong>{t('status.sync.threadsSyncLabel')}</strong>: {diag.lastThreadsError}
                  </div>
                )}
                {diag.lastRunnerErrors.map((err) => {
                  const retryLabel =
                    err.retryAt && err.retryAt > Date.now()
                      ? ` · ${t('status.sync.retryAt', { time: formatClock(err.retryAt) })}`
                      : '';
                  return (
                    <div key={`${err.executorId}-${err.error}`} className="nara-diag-error-line">
                      <strong>{err.executorName}</strong> ({err.executorId.slice(0, 8)}): {err.error}
                      {retryLabel}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="nara-diag-list">
              {diag.runs.length === 0 ? (
                <div className="nara-diag-empty">{t('status.sync.empty')}</div>
              ) : (
                diag.runs.map((run) => {
                  const hasRunnerErr = (run.runnerErrors?.length ?? 0) > 0;
                  const badgeCls =
                    run.outcome === 'error' || hasRunnerErr
                      ? 'err'
                      : run.outcome === 'running'
                        ? 'busy'
                        : run.outcome === 'coalesced' || run.outcome === 'stale-dropped'
                          ? 'muted'
                          : 'ok';
                  return (
                    <div key={run.id} className="nara-diag-row">
                      <span className="nara-diag-time">{formatClock(run.startedAt)}</span>
                      <span className={`nara-diag-badge ${badgeCls}`}>{run.outcome}</span>
                      <span className="nara-diag-target">{run.target}</span>
                      <span className="nara-diag-reason" title={run.reason}>
                        {run.reason}
                      </span>
                      <span className="nara-diag-meta">
                        {run.durationMs != null ? `${run.durationMs}ms` : '…'}
                        {run.threadCount != null ? ` · ${run.threadCount}t` : ''}
                        {run.onlineRunnerCount != null ? ` · ${run.onlineRunnerCount}/${run.runnerCount ?? 0}r` : ''}
                        {run.messageCount != null ? ` · ${run.messageCount}m` : ''}
                        {hasRunnerErr ? ` · ${run.runnerErrors!.length} err` : ''}
                      </span>
                      {run.error && <div className="nara-diag-row-err">{run.error}</div>}
                      {hasRunnerErr && (
                        <div className="nara-diag-row-err">
                          {run.runnerErrors!.map((e) => `${e.executorName}: ${e.error}`).join(' | ')}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* Tab 3: Push */}
        {tab === 'push' && (
          <div className="nara-diag-panel">
            <div className="nara-diag-head">
              <span className="nara-diag-title">
                {t('status.push.title', { count: filteredPushes.length })}
              </span>
              <input
                type="text"
                className="nara-diag-filter-input"
                placeholder={t('status.push.filterPlaceholder')}
                value={pushFilter}
                onChange={(e) => setPushFilter(e.target.value)}
              />
            </div>
            <div className="nara-diag-list">
              {filteredPushes.length === 0 ? (
                <div className="nara-diag-empty">{t('status.push.empty')}</div>
              ) : (
                filteredPushes.map((p) => (
                  <div key={p.id} className="nara-diag-row">
                    <span className="nara-diag-time">{formatClock(p.at)}</span>
                    <span className="nara-diag-target">{p.channel}</span>
                    <span className="nara-diag-reason" title={p.detail}>
                      {p.detail}
                    </span>
                    <span className="nara-diag-meta">{p.deviceId.slice(0, 8)}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Tab 4: Logs */}
        {tab === 'logs' && (
          <div className="nara-diag-panel">
            <div className="nara-diag-head">
              <span className="nara-diag-title">
                {t('status.logs.title', { count: filteredLogs.length })}
              </span>
              <div className="nara-diag-level-group">
                {(['all', 'warn', 'error'] as const).map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    className={`nara-diag-level-btn ${logLevel === lv ? 'active' : ''}`}
                    onClick={() => setLogLevel(lv)}
                  >
                    {logLevelLabels[lv]}
                  </button>
                ))}
              </div>
            </div>
            <div className="nara-diag-list">
              {filteredLogs.length === 0 ? (
                <div className="nara-diag-empty">{t('status.logs.empty')}</div>
              ) : (
                filteredLogs.map((entry, idx) => (
                  <div key={`${entry.at}-${idx}`} className="nara-diag-row">
                    <span className="nara-diag-time">{formatClock(entry.at)}</span>
                    <span
                      className={`nara-diag-badge ${
                        entry.level === 'error' ? 'err' : entry.level === 'warn' ? 'busy' : 'muted'
                      }`}
                    >
                      {entry.level}
                    </span>
                    <span className="nara-diag-reason" style={{ whiteSpace: 'pre-wrap' }}>
                      {entry.message}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
