import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Play,
  ShieldCheck,
  SquarePen,
  Trash2,
  Wifi,
  WifiOff,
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

export function StatusView({
  tab,
  onTabChange,
  runners,
  controller,
  credentialStorageMode,
  logs,
  diag,
  onNewThreadOnRunner,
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
  onNewThreadOnRunner: (deviceId: string) => void;
  onForceSync: () => void;
  onClearSyncDiag: () => void;
}) {
  const { t } = useI18n();
  const [logLevel, setLogLevel] = useState<LogLevelFilter>('all');
  const [pushFilter, setPushFilter] = useState('');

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
                const canConnect = r.online && r.remoteControlEnabled;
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
                  <div key={r.deviceId} className="nara-runner-row">
                    <div style={{ minWidth: 0 }} title={detailTooltip}>
                      <div className="nara-runner-name">
                        <span className={`nara-dot ${r.online ? (r.busy ? 'busy' : 'online') : ''}`} />
                        <span>{r.name}</span>
                      </div>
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
                      {canConnect && (
                        <button
                          type="button"
                          className="nara-icon-btn"
                          onClick={() => onNewThreadOnRunner(r.deviceId)}
                          title={t('status.devices.newThread')}
                          aria-label={t('status.devices.newThread')}
                        >
                          <SquarePen size={14} />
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
