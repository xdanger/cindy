import { useState } from 'react';
import { Activity, AlertTriangle, ChevronDown, ChevronUp, Play, Trash2 } from 'lucide-react';
import type { SyncDiagnosticsState } from '../syncDiagnostics';

function formatClock(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function SyncDiagnosticsPanel({
  diag,
  compact = false,
  onForceSync,
  onClear,
}: {
  diag: SyncDiagnosticsState;
  compact?: boolean;
  onForceSync: () => void;
  onClear: () => void;
}) {
  const [tab, setTab] = useState<'runs' | 'pushes'>('runs');
  const syncStateLabel = diag.inFlightThreads
    ? diag.queuedThreadsReason
      ? `syncing (queued: ${diag.queuedThreadsReason})`
      : 'syncing…'
    : diag.queuedThreadsReason
      ? `debouncing (${diag.queuedThreadsReason})`
      : 'idle';

  return (
    <div className={`nara-diag-panel ${compact ? 'compact' : ''}`}>
      <div className="nara-diag-head">
        <div className="nara-diag-status-row">
          <span
            className={`nara-dot ${
              diag.lastRunnerErrors.length > 0 || diag.errorCount > 0
                ? 'err'
                : diag.inFlightThreads || diag.inFlightMessages
                  ? 'busy'
                  : 'online'
            }`}
          />
          <span className="nara-diag-title">Sync Diagnostics</span>
          <span className="nara-diag-pill">{syncStateLabel}</span>
          {diag.inFlightMessages && <span className="nara-diag-pill">messages…</span>}
        </div>
        <div className="nara-diag-actions">
          <button type="button" className="nara-diag-btn" onClick={onForceSync} title="仅调试用：触发一次后台同步">
            <Play size={11} />
            <span>Sync Now</span>
          </button>
          <button type="button" className="nara-diag-btn" onClick={onClear} title="清空同步追踪记录">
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
          <span className="nara-diag-stat-k">Errors</span>
          <span className={`nara-diag-stat-v ${diag.errorCount > 0 ? 'err' : ''}`}>{diag.errorCount}</span>
        </div>
      </div>

      {diag.lastRunnerErrors.length > 0 && (
        <div className="nara-diag-errors">
          <div className="nara-diag-errors-head">
            <AlertTriangle size={12} />
            <span>Runner Sync Errors ({diag.lastRunnerErrors.length})</span>
          </div>
          {diag.lastRunnerErrors.map((err) => (
            <div key={`${err.executorId}-${err.error}`} className="nara-diag-error-line">
              <strong>{err.executorName}</strong> ({err.executorId.slice(0, 8)}): {err.error}
            </div>
          ))}
        </div>
      )}

      <div className="nara-diag-tabs">
        <button
          type="button"
          className={`nara-diag-tab ${tab === 'runs' ? 'active' : ''}`}
          onClick={() => setTab('runs')}
        >
          Refresh Runs ({diag.runs.length})
        </button>
        <button
          type="button"
          className={`nara-diag-tab ${tab === 'pushes' ? 'active' : ''}`}
          onClick={() => setTab('pushes')}
        >
          Push Events ({diag.pushes.length})
        </button>
      </div>

      <div className="nara-diag-list">
        {tab === 'runs' ? (
          diag.runs.length === 0 ? (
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
          )
        ) : diag.pushes.length === 0 ? (
          <div className="nara-diag-empty">No inbound push events recorded yet.</div>
        ) : (
          diag.pushes.map((p) => (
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
  );
}

/**
 * Dev-only floating live sync inspector HUD (tree-shaken in production builds).
 * Lets developers observe silent background refreshes in real time without leaving Threads.
 */
export function DevSyncDebugHud({
  diag,
  onForceSync,
  onClear,
}: {
  diag: SyncDiagnosticsState;
  onForceSync: () => void;
  onClear: () => void;
}) {
  const [open, setOpen] = useState(false);
  const busy = diag.inFlightThreads || diag.inFlightMessages;
  const hasErr = diag.errorCount > 0 || diag.lastRunnerErrors.length > 0;

  return (
    <div className={`nara-dev-hud ${open ? 'open' : ''}`}>
      {open && (
        <div className="nara-dev-hud-drawer">
          <SyncDiagnosticsPanel diag={diag} compact onForceSync={onForceSync} onClear={onClear} />
        </div>
      )}
      <button
        type="button"
        className={`nara-dev-hud-pill ${busy ? 'busy' : ''} ${hasErr ? 'err' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title="开发同步诊断浮窗（仅 DEV 环境可见）"
      >
        <Activity size={12} />
        <span>
          Sync:{' '}
          {busy
            ? 'syncing…'
            : diag.queuedThreadsReason
              ? 'queued'
              : diag.lastThreadsDurationMs != null
                ? `${diag.lastThreadsDurationMs}ms`
                : 'idle'}
        </span>
        <span className="nara-dev-hud-sep">·</span>
        <span>{diag.totalRuns}r</span>
        {diag.coalescedCount > 0 && <span>/{diag.coalescedCount}c</span>}
        {hasErr && <span className="nara-dev-hud-err">· {diag.errorCount} err</span>}
        {open ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
      </button>
    </div>
  );
}
