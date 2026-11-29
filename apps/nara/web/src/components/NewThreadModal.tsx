import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Folder, Loader2, Monitor, Sparkles, X } from 'lucide-react';
import { api } from '../api';
import type { RunnerDevice } from '../types';

export interface AgentOption {
  id: string;
  label: string;
}

const AGENT_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
  acp: 'ACP',
};

const DEFAULT_AGENT_OPTIONS: AgentOption[] = [
  { id: 'claude-code', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'pi', label: 'Pi' },
];

export function reconcileAgentSelection(currentAgentKind: string, roster: readonly AgentOption[]): string {
  if (roster.length === 0) return '';
  if (roster.some((a) => a.id === currentAgentKind)) return currentAgentKind;
  return roster[0]!.id;
}

export function NewThreadModal({
  open,
  runners,
  preferredExecutorId,
  onClose,
  onCreated,
}: {
  open: boolean;
  runners: RunnerDevice[];
  preferredExecutorId?: string | null;
  onClose: () => void;
  onCreated: (result: { threadId: string; executorId: string; sessionId: string }) => void;
}) {
  const onlineRunners = runners.filter((r) => r.online && r.remoteControlEnabled);
  const [executorId, setExecutorId] = useState<string>(() => {
    const saved = localStorage.getItem('nara_last_executor_id');
    if (saved && onlineRunners.some((r) => r.deviceId === saved)) return saved;
    return onlineRunners[0]?.deviceId ?? '';
  });
  const [prompt, setPrompt] = useState('');
  const [workingDir, setWorkingDir] = useState('');
  const [recentDirs, setRecentDirs] = useState<string[]>([]);
  const [agentKind, setAgentKind] = useState('claude-code');
  const [availableAgents, setAvailableAgents] = useState<AgentOption[]>(DEFAULT_AGENT_OPTIONS);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [rosterLoadError, setRosterLoadError] = useState<string | null>(null);
  const [rosterReloadNonce, setRosterReloadNonce] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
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
    setLoadingRoster(true);
    setRosterLoadError(null);
    setError(null);
    void api
      .getRunnerMeta(executorId)
      .then((meta) => {
        if (!active) return;
        const dirs = (Array.isArray(meta.workdirs) ? meta.workdirs : [])
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>;
              return String(obj.path ?? obj.workingDir ?? '');
            }
            return '';
          })
          .filter(Boolean);
        setRecentDirs(dirs);

        if (meta.agentsLoadError) {
          setRosterLoadError(`读取设备引擎列表失败：${meta.agentsLoadError}`);
          return;
        }

        if (Array.isArray(meta.agents)) {
          const parsedAgents: AgentOption[] = [];
          for (const item of meta.agents) {
            if (typeof item === 'string') {
              const id = item.trim();
              if (id) parsedAgents.push({ id, label: AGENT_LABELS[id] ?? id });
            } else if (item && typeof item === 'object') {
              const obj = item as Record<string, unknown>;
              const id = String(obj.id ?? obj.kind ?? obj.agentKind ?? '').trim();
              if (id) {
                parsedAgents.push({ id, label: String(obj.name ?? obj.label ?? AGENT_LABELS[id] ?? id) });
              }
            }
          }
          setAvailableAgents(parsedAgents);
          setAgentKind((prev) => reconcileAgentSelection(prev, parsedAgents));
        }
      })
      .catch((err) => {
        if (!active) return;
        setRosterLoadError(`读取设备引擎列表失败：${err instanceof Error ? err.message : String(err)}`);
      })
      .finally(() => {
        if (active) setLoadingRoster(false);
      });
    return () => {
      active = false;
    };
  }, [open, executorId, rosterReloadNonce]);

  if (!open) return null;

  const handleSubmit = async () => {
    if (!executorId || submitting || loadingRoster) return;
    if (rosterLoadError) {
      setError('请先重试读取设备可用引擎后再创建 Thread。');
      return;
    }
    if (!agentKind || availableAgents.length === 0) {
      setError('当前所选设备没有可用的 Agent 引擎，请先在该设备上启用或配置引擎。');
      return;
    }
    setSubmitting(true);
    setError(null);
    localStorage.setItem('nara_last_executor_id', executorId);
    try {
      const res = await api.createThread({
        executorId,
        workingDir: workingDir.trim() || undefined,
        agentKind,
        prompt: prompt.trim() || undefined,
      });
      setPrompt('');
      onClose();
      if (res.threadId) {
        onCreated({ threadId: res.threadId, executorId: res.executorId, sessionId: res.sessionId });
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
      aria-label="New Thread"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nara-command-card">
        <div className="nara-command-head">
          <button
            type="button"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: 'var(--nara-fg-muted)' }}
            onClick={onClose}
          >
            <X size={14} />
            <span>Close</span>
          </button>
          <span>
            <span className="nara-kbd">⌘Enter</span> Create Thread
          </span>
        </div>

        <textarea
          ref={textareaRef}
          className="nara-command-textarea"
          placeholder="Write prompt…"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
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
              重试
            </button>
          </div>
        )}

        {error && <div className="nara-msg-error">{error}</div>}

        <div className="nara-command-footer">
          <div className="nara-command-pills">
            {/* Executor picker (only here when choosing where to run a new thread) */}
            <label className="nara-picker-pill" title="选择执行此 Thread 的 Runner">
              <Monitor size={13} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              <select
                value={executorId}
                onChange={(e) => setExecutorId(e.target.value)}
                disabled={onlineRunners.length === 0}
                aria-label="Executor"
              >
                {onlineRunners.length === 0 ? (
                  <option value="">无在线 Runner</option>
                ) : (
                  onlineRunners.map((r) => (
                    <option key={r.deviceId} value={r.deviceId}>
                      {r.name}
                    </option>
                  ))
                )}
              </select>
            </label>

            {/* Project / Working dir */}
            <label className="nara-picker-pill" title="工作目录（留空为普通对话）">
              <Folder size={13} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              <input
                list="nara-recent-dirs"
                placeholder="项目目录（可选）"
                value={workingDir}
                onChange={(e) => setWorkingDir(e.target.value)}
                aria-label="Project directory"
              />
              <datalist id="nara-recent-dirs">
                {recentDirs.map((dir) => (
                  <option key={dir} value={dir} />
                ))}
              </datalist>
            </label>

            {/* Agent / Mode */}
            <label className="nara-picker-pill" title="Agent 引擎">
              <Sparkles size={13} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              <select
                value={agentKind}
                onChange={(e) => setAgentKind(e.target.value)}
                disabled={availableAgents.length === 0}
                aria-label="Agent"
              >
                {availableAgents.length === 0 ? (
                  <option value="">无可用引擎</option>
                ) : (
                  availableAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label}
                    </option>
                  ))
                )}
              </select>
            </label>
          </div>

          <button
            type="button"
            className="nara-send-circle"
            disabled={!executorId || !agentKind || availableAgents.length === 0 || Boolean(rosterLoadError) || loadingRoster || submitting}
            onClick={() => void handleSubmit()}
            title="创建 Thread (⌘Enter)"
            aria-label="Create Thread"
          >
            {submitting ? <Loader2 size={14} className="nara-spin" /> : <ArrowRight size={15} />}
          </button>
        </div>
      </div>
    </div>
  );
}
