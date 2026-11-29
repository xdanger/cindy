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
import { getActiveSyncErrorCount, type SyncDiagnosticsState } from '../syncDiagnostics';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';

type StatusTab = 'devices' | 'sync' | 'push' | 'logs';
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

export function StatusView({
  runners,
  controller,
  credentialStorageMode,
  logs,
  diag,
  onNewThreadOnRunner,
  onForceSync,
  onClearSyncDiag,
}: {
  runners: RunnerDevice[];
  controller: ControllerStatus | null;
  credentialStorageMode: string;
  logs: LogEntry[];
  diag: SyncDiagnosticsState;
  onNewThreadOnRunner: (deviceId: string) => void;
  onForceSync: () => void;
  onClearSyncDiag: () => void;
}) {
  const [tab, setTab] = useState<StatusTab>('devices');
  const [logLevel, setLogLevel] = useState<LogLevelFilter>('all');
  const [pushFilter, setPushFilter] = useState('');

  const onlineRunnerCount = useMemo(
    () => runners.filter((r) => r.online && r.remoteControlEnabled).length,
    [runners],
  );
  const activeErrorCount = getActiveSyncErrorCount(diag);

  const syncStateLabel = diag.inFlightThreads
    ? diag.queuedThreadsReason
      ? `syncing (queued: ${diag.queuedThreadsReason})`
      : 'syncing…'
    : diag.queuedThreadsReason
      ? `debouncing (${diag.queuedThreadsReason})`
      : 'idle';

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

  return (
    <div className="nara-page-scroll">
      <div className="nara-page-inner">
        <div className="nara-page-head">
          <div>
            <div className="nara-page-kicker">Status</div>
            <h1 className="nara-page-title">设备与连接状态</h1>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className={`nara-badge ${controller?.primaryEncrypted ? 'ok' : ''}`}>
              <ShieldCheck size={12} />
              <span>
                {controller?.primaryEncrypted
                  ? 'Agent-Net E2EE'
                  : controller?.status === 'online'
                    ? 'Device Link Relay'
                    : controller?.status ?? 'offline'}
              </span>
            </span>
            <span className="nara-badge">
              密钥：{credentialStorageMode === 'browser' ? '仅本地浏览器' : credentialStorageMode}
            </span>
          </div>
        </div>

        {/* Top-level module tabs */}
        <div className="nara-status-tabs" role="tablist" aria-label="Status sections">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'devices'}
            className={`nara-status-tab ${tab === 'devices' ? 'active' : ''}`}
            onClick={() => setTab('devices')}
          >
            <span>Devices</span>
            <span className="nara-status-tab-count">
              {onlineRunnerCount}/{runners.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'sync'}
            className={`nara-status-tab ${tab === 'sync' ? 'active' : ''}`}
            onClick={() => setTab('sync')}
          >
            <span>Sync</span>
            <span className={`nara-status-tab-count ${activeErrorCount > 0 ? 'err' : ''}`}>
              {activeErrorCount > 0 ? `${activeErrorCount} err` : diag.runs.length}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'push'}
            className={`nara-status-tab ${tab === 'push' ? 'active' : ''}`}
            onClick={() => setTab('push')}
          >
            <span>Push</span>
            <span className="nara-status-tab-count">{diag.pushes.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === 'logs'}
            className={`nara-status-tab ${tab === 'logs' ? 'active' : ''}`}
            onClick={() => setTab('logs')}
          >
            <span>Logs</span>
            <span className="nara-status-tab-count">{logs.length}</span>
          </button>
        </div>

        {/* Tab 1: Devices */}
        {tab === 'devices' && (
          <div className="nara-runner-grid">
            {runners.length === 0 ? (
              <div className="nara-empty-muted">
                暂无发现其他设备。请确认 Cindy Desktop / Host 已登录同一账号并开启远程控制。
              </div>
            ) : (
              runners.map((r) => {
                const canConnect = r.online && r.remoteControlEnabled;
                const routeLabel =
                  r.transport === 'agent-net'
                    ? `Agent-Net${r.path ? ` · ${r.path}` : ''}${r.rttMs != null ? ` (${Math.round(r.rttMs)} ms)` : ''}`
                    : r.transport;
                return (
                  <div key={r.deviceId} className="nara-runner-row">
                    <div style={{ minWidth: 0 }}>
                      <div className="nara-runner-name">
                        <span className={`nara-dot ${r.online ? (r.busy ? 'busy' : 'online') : ''}`} />
                        <span>{r.name}</span>
                        {r.appVersion && (
                          <span style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--nara-fg-muted)' }}>
                            v{r.appVersion}
                          </span>
                        )}
                      </div>
                      <div className="nara-runner-meta">
                        <span>{routeLabel}</span>
                        <span>{r.platform}</span>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 11 }}>
                          {r.deviceId.slice(0, 12)}…
                        </span>
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                      {r.online ? (
                        <span className={`nara-badge ${r.remoteControlEnabled ? 'ok' : 'warn'}`}>
                          <Wifi size={11} />
                          <span>{r.remoteControlEnabled ? (r.linked ? '已连接' : '可远控') : '未开远控'}</span>
                        </span>
                      ) : (
                        <span className="nara-badge">
                          <WifiOff size={11} />
                          <span>离线</span>
                        </span>
                      )}
                      {canConnect && (
                        <button
                          type="button"
                          className="nara-btn-secondary"
                          style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                          onClick={() => onNewThreadOnRunner(r.deviceId)}
                        >
                          <SquarePen size={12} />
                          <span>新建对话</span>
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
          <div className="nara-diag-panel">
            <div className="nara-diag-head">
              <div className="nara-diag-status-row">
                <span
                  className={`nara-dot ${
                    activeErrorCount > 0
                      ? 'err'
                      : diag.inFlightThreads || diag.inFlightMessages
                        ? 'busy'
                        : 'online'
                  }`}
                />
                <span className="nara-diag-title">Background Sync</span>
                <span className="nara-diag-pill">{syncStateLabel}</span>
                {diag.inFlightMessages && <span className="nara-diag-pill">messages…</span>}
              </div>
              <div className="nara-diag-actions">
                <button type="button" className="nara-diag-btn" onClick={onForceSync}>
                  <Play size={11} />
                  <span>Sync Now</span>
                </button>
                <button type="button" className="nara-diag-btn" onClick={onClearSyncDiag}>
                  <Trash2 size={11} />
                  <span>Clear</span>
                </button>
              </div>
            </div>

            <div className="nara-diag-stats">
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">Last Sync</span>
                <span className="nara-diag-stat-v">
                  {formatClock(diag.lastThreadsSyncAt)}
                  {diag.lastThreadsDurationMs != null ? ` (${diag.lastThreadsDurationMs}ms)` : ''}
                </span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">Runs</span>
                <span className="nara-diag-stat-v">{diag.totalRuns}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">Coalesced</span>
                <span className="nara-diag-stat-v">{diag.coalescedCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">Stale Drop</span>
                <span className="nara-diag-stat-v">{diag.staleDroppedCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">Active Err</span>
                <span className={`nara-diag-stat-v ${activeErrorCount > 0 ? 'err' : ''}`}>{activeErrorCount}</span>
              </div>
              <div className="nara-diag-stat">
                <span className="nara-diag-stat-k">History Err</span>
                <span className="nara-diag-stat-v">{diag.errorCount}</span>
              </div>
            </div>

            {(diag.lastThreadsError || diag.lastRunnerErrors.length > 0) && (
              <div className="nara-diag-errors">
                <div className="nara-diag-errors-head">
                  <AlertTriangle size={12} />
                  <span>Active Sync Errors ({activeErrorCount})</span>
                </div>
                {diag.lastThreadsError && (
                  <div className="nara-diag-error-line">
                    <strong>Threads Sync</strong>: {diag.lastThreadsError}
                  </div>
                )}
                {diag.lastRunnerErrors.map((err) => {
                  const retryLabel =
                    err.retryAt && err.retryAt > Date.now()
                      ? ` · retry ${formatClock(err.retryAt)}`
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
                <div className="nara-diag-empty">No sync runs recorded yet.</div>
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
              <span className="nara-diag-title">Inbound Push Events ({filteredPushes.length})</span>
              <input
                type="text"
                className="nara-diag-filter-input"
                placeholder="Filter channel…"
                value={pushFilter}
                onChange={(e) => setPushFilter(e.target.value)}
              />
            </div>
            <div className="nara-diag-list">
              {filteredPushes.length === 0 ? (
                <div className="nara-diag-empty">No matching inbound push events.</div>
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
              <span className="nara-diag-title">Connection Logs ({filteredLogs.length})</span>
              <div className="nara-diag-level-group">
                {(['all', 'warn', 'error'] as const).map((lv) => (
                  <button
                    key={lv}
                    type="button"
                    className={`nara-diag-level-btn ${logLevel === lv ? 'active' : ''}`}
                    onClick={() => setLogLevel(lv)}
                  >
                    {lv}
                  </button>
                ))}
              </div>
            </div>
            <div className="nara-diag-list">
              {filteredLogs.length === 0 ? (
                <div className="nara-diag-empty">No matching connection logs.</div>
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
                    <span className="nara-diag-log-msg">{entry.message}</span>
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
