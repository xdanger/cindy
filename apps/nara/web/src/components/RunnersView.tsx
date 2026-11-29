import { Check, Monitor, RefreshCw, ShieldCheck, Wifi, WifiOff } from 'lucide-react';
import type { ControllerStatus, LogEntry, RunnerDevice } from '../types';

export function RunnersView({
  runners,
  selectedExecutorId,
  controller,
  credentialStorageMode,
  logs,
  loading,
  onSelectExecutor,
  onRefresh,
  showLogsOnly = false,
}: {
  runners: RunnerDevice[];
  selectedExecutorId: string | null;
  controller: ControllerStatus | null;
  credentialStorageMode: string;
  logs: LogEntry[];
  loading: boolean;
  onSelectExecutor: (deviceId: string | null) => void;
  onRefresh: () => void;
  showLogsOnly?: boolean;
}) {
  return (
    <div className="nara-page-scroll">
      <div className="nara-page-inner">
        {!showLogsOnly && (
          <>
            <div className="nara-page-head">
              <div>
                <div className="nara-page-kicker">Devices</div>
                <h1 className="nara-page-title">选择要连接的 Cindy 设备</h1>
                <p className="nara-page-sub">
                  选择一台在线设备专注于该设备工作，或保持「全部在线设备」统一浏览所有对话。
                </p>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {selectedExecutorId && (
                  <button
                    type="button"
                    className="nara-btn-secondary"
                    onClick={() => onSelectExecutor(null)}
                  >
                    显示全部设备
                  </button>
                )}
                <button type="button" className="nara-btn-secondary" onClick={onRefresh} disabled={loading}>
                  <RefreshCw size={13} className={loading ? 'nara-spin' : ''} />
                  <span>刷新</span>
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <span className={`nara-badge ${controller?.primaryEncrypted ? 'ok' : ''}`}>
                <ShieldCheck size={12} />
                <span>
                  {controller?.primaryEncrypted
                    ? '浏览器 WASM Agent-Net E2EE 已激活'
                    : controller?.status === 'online'
                      ? 'Device Link Relay 已连接'
                      : `状态：${controller?.status ?? 'offline'}`}
                </span>
              </span>
              <span className="nara-badge">
                密钥位置：{credentialStorageMode === 'browser' ? '仅本地浏览器（零知识）' : credentialStorageMode}
              </span>
            </div>

            <div className="nara-runner-grid">
              {runners.length === 0 ? (
                <div className="nara-empty-muted">
                  暂无发现其他设备。请确认 Cindy Desktop / Host 已登录同一账号并开启远程控制。
                </div>
              ) : (
                runners.map((r) => {
                  const isSelected = selectedExecutorId === r.deviceId;
                  const canConnect = r.online && r.remoteControlEnabled;
                  const routeLabel =
                    r.transport === 'agent-net'
                      ? `Agent-Net${r.path ? ` · ${r.path}` : ''}${r.rttMs != null ? ` (${Math.round(r.rttMs)} ms)` : ''}`
                      : r.transport;
                  return (
                    <div
                      key={r.deviceId}
                      className="nara-runner-row"
                      style={
                        isSelected
                          ? { borderColor: 'var(--nara-accent)', background: 'var(--nara-subtle)' }
                          : undefined
                      }
                    >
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
                            className={isSelected ? 'nara-btn-primary' : 'nara-btn-secondary'}
                            style={{ height: 30, padding: '0 10px', fontSize: 12 }}
                            onClick={() => onSelectExecutor(isSelected ? null : r.deviceId)}
                          >
                            {isSelected ? <Check size={12} /> : <Monitor size={12} />}
                            <span>{isSelected ? '当前设备' : '在此设备工作'}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}

        <div>
          <div className="nara-page-kicker" style={{ marginBottom: 8 }}>
            Connection Logs ({logs.length})
          </div>
          <div className="nara-logs-box">
            {logs.length === 0 ? (
              <span style={{ color: 'var(--nara-fg-muted)' }}>暂无日志</span>
            ) : (
              logs.map((entry, idx) => (
                <div
                  key={`${entry.at}-${idx}`}
                  className={
                    entry.level === 'error'
                      ? 'nara-log-error'
                      : entry.level === 'warn'
                        ? 'nara-log-warn'
                        : undefined
                  }
                >
                  [{new Date(entry.at).toLocaleTimeString()}] [{entry.level.toUpperCase()}] {entry.message}
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
