import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Folder, Loader2, Monitor, Sparkles, X } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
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
  sendShortcut,
  onClose,
  onCreated,
}: {
  open: boolean;
  runners: RunnerDevice[];
  preferredExecutorId?: string | null;
  sendShortcut: string;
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
    let liveArrived = false;

    const applyMeta = (meta: { workdirs: unknown[]; agents: unknown[]; agentsLoadError?: string | null }) => {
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
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.agentsLoadError }));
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
    };

    setRosterLoadError(null);
    setError(null);
    // Keep submission gated (`loadingRoster = true`) until the live runner roster confirms
    // the selected engine is still available, while showing cached workdirs & agents in 0 ms.
    setLoadingRoster(true);

    const memCached = api.peekCachedRunnerMeta(executorId);
    if (memCached && !memCached.agentsLoadError) {
      applyMeta(memCached);
    } else {
      void api.getCachedRunnerMeta(executorId).then((cached) => {
        if (!active || liveArrived || !cached || cached.agentsLoadError) return;
        applyMeta(cached);
      });
    }

    void api
      .getRunnerMeta(executorId)
      .then((meta) => {
        if (!active) return;
        liveArrived = true;
        applyMeta(meta);
      })
      .catch((err) => {
        if (!active) return;
        liveArrived = true;
        setRosterLoadError(
          t('newThread.errLoadRoster', { error: err instanceof Error ? err.message : String(err) }),
        );
      })
      .finally(() => {
        if (active) setLoadingRoster(false);
      });
    return () => {
      active = false;
    };
  }, [open, executorId, rosterReloadNonce, t]);

  if (!open) return null;

  const handleSubmit = async () => {
    if (!executorId || submitting || loadingRoster) return;
    if (rosterLoadError) {
      setError(t('newThread.errRetryRoster'));
      return;
    }
    if (!agentKind || availableAgents.length === 0) {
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
      aria-label={t('newThread.title')}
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
            <span>{t('newThread.close')}</span>
          </button>
          <span>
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
              {t('newThread.retry')}
            </button>
          </div>
        )}

        {error && <div className="nara-msg-error">{error}</div>}

        <div className="nara-command-footer">
          <div className="nara-command-pills">
            <label className="nara-picker-pill" title={t('newThread.deviceTitle')}>
              <Monitor size={13} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              <select
                value={executorId}
                onChange={(e) => setExecutorId(e.target.value)}
                disabled={onlineRunners.length === 0}
                aria-label={t('newThread.deviceLabel')}
              >
                {onlineRunners.length === 0 ? (
                  <option value="">{t('newThread.noOnlineDevice')}</option>
                ) : (
                  onlineRunners.map((r) => (
                    <option key={r.deviceId} value={r.deviceId}>
                      {r.name}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="nara-picker-pill" title={t('newThread.workdirTitle')}>
              <Folder size={13} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              <input
                list="nara-recent-dirs"
                placeholder={t('newThread.workdirPlaceholder')}
                value={workingDir}
                onChange={(e) => setWorkingDir(e.target.value)}
                aria-label={t('newThread.workdirLabel')}
              />
              <datalist id="nara-recent-dirs">
                {recentDirs.map((dir) => (
                  <option key={dir} value={dir} />
                ))}
              </datalist>
            </label>

            <label className="nara-picker-pill" title={t('newThread.agentTitle')}>
              <Sparkles size={13} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
              <select
                value={agentKind}
                onChange={(e) => setAgentKind(e.target.value)}
                disabled={availableAgents.length === 0}
                aria-label={t('newThread.agentLabel')}
              >
                {availableAgents.length === 0 ? (
                  <option value="">{t('newThread.noAvailableAgent')}</option>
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
