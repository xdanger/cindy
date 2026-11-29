import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowUp,
  ChevronRight,
  ChevronDown,
  Diamond,
  Folder,
  Loader2,
  Plus,
  Square,
  X,
} from 'lucide-react';
import type {
  InteractionRequest,
  PendingInteractionEntry,
  RawMessage,
  UnifiedThread,
} from '../types';
import {
  buildActivitySummary,
  buildTranscriptItems,
  type ActivityStep,
  type LiveStreamingTool,
} from '../transcriptModel';
import { MarkdownProse } from './MarkdownProse';

export interface StreamingState {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
  persistId?: string | null;
}

function ActivityStepRow({ step }: { step: ActivityStep }) {
  const [expanded, setExpanded] = useState(false);
  const hasDetail = Boolean(step.inputText || step.outputText);

  return (
    <div className="nara-activity-item">
      <button
        type="button"
        className={`nara-activity-row ${step.running ? 'is-running' : ''} ${step.isError ? 'is-error' : ''}`}
        onClick={() => {
          if (hasDetail) setExpanded((v) => !v);
        }}
        disabled={!hasDetail}
        title={step.target ? `${step.verb} ${step.target}` : step.verb}
      >
        <span className="nara-activity-verb">{step.verb}</span>
        {step.target && (
          <span className={`nara-activity-target ${step.monoTarget ? 'mono' : ''}`}>
            {step.target}
          </span>
        )}
        {step.isError && <span className="nara-activity-err-badge">error</span>}
      </button>

      {expanded && hasDetail && (
        <div className={`nara-activity-detail ${step.category === 'thinking' ? 'prose' : 'mono'}`}>
          {step.category === 'thinking' ? (
            step.outputText
          ) : (
            <>
              {step.inputText && (
                <div className="nara-activity-detail-section">
                  <div className="nara-activity-detail-label">Input</div>
                  <pre className="nara-activity-detail-pre">{step.inputText}</pre>
                </div>
              )}
              {step.outputText && (
                <div className="nara-activity-detail-section">
                  <div className="nara-activity-detail-label">
                    {step.isError ? 'Output (error)' : 'Output'}
                  </div>
                  <pre className="nara-activity-detail-pre">{step.outputText}</pre>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ActivityGroup({
  steps,
  running,
}: {
  steps: ActivityStep[];
  running: boolean;
}) {
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const expanded = userToggled ?? running;
  const summary = buildActivitySummary(steps, running);

  return (
    <div className="nara-activity-group">
      <button
        type="button"
        className={`nara-activity-summary ${running ? 'is-running' : ''}`}
        onClick={() => setUserToggled(!expanded)}
        aria-expanded={expanded}
      >
        <span className="nara-activity-summary-text">{summary}</span>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>

      {expanded && (
        <div className="nara-activity-list">
          {steps.map((step) => (
            <ActivityStepRow key={step.id} step={step} />
          ))}
        </div>
      )}
    </div>
  );
}

function InteractionCard({
  entry,
  onResolve,
}: {
  entry: PendingInteractionEntry;
  onResolve: (requestId: string, decision: unknown) => Promise<void>;
}) {
  const req = (entry.request ?? entry) as InteractionRequest;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);

  if (!req?.requestId) return null;

  const submit = async (decision: unknown) => {
    setSubmitting(true);
    try {
      await onResolve(req.requestId, decision);
    } finally {
      setSubmitting(false);
    }
  };

  if (req.kind === 'permission') {
    return (
      <div className="nara-interaction-card">
        <div className="nara-interaction-title">
          <AlertCircle size={15} style={{ color: 'var(--nara-amber)' }} />
          <span>需要工具授权：{req.displayName || req.toolName || 'Tool'}</span>
        </div>
        {req.description && <div style={{ fontSize: 12.5, color: 'var(--nara-fg-secondary)' }}>{req.description}</div>}
        {req.input !== undefined && (
          <pre className="nara-interaction-pre">{JSON.stringify(req.input, null, 2)}</pre>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={submitting}
            onClick={() => void submit({ kind: 'permission', behavior: 'allow' })}
          >
            允许
          </button>
          <button
            type="button"
            className="nara-btn-danger"
            disabled={submitting}
            onClick={() => void submit({ kind: 'permission', behavior: 'deny', reason: 'Denied from Nara' })}
          >
            拒绝
          </button>
        </div>
      </div>
    );
  }

  if (req.kind === 'plan_review') {
    return (
      <div className="nara-interaction-card">
        <div className="nara-interaction-title">
          <AlertCircle size={15} style={{ color: 'var(--nara-amber)' }} />
          <span>计划审批</span>
        </div>
        {req.plan && (
          <div
            style={{
              maxHeight: 220,
              overflow: 'auto',
              padding: '8px 10px',
              borderRadius: 8,
              background: 'var(--nara-code-bg)',
              border: '1px solid var(--nara-border)',
              fontSize: 13,
            }}
          >
            <MarkdownProse text={req.plan} />
          </div>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={submitting}
            onClick={() => void submit({ kind: 'plan_review', behavior: 'allow' })}
          >
            批准执行
          </button>
          <button
            type="button"
            className="nara-btn-danger"
            disabled={submitting}
            onClick={() => void submit({ kind: 'plan_review', behavior: 'deny', reason: 'Rejected from Nara' })}
          >
            拒绝
          </button>
        </div>
      </div>
    );
  }

  if (req.kind === 'ask_user_question' && Array.isArray(req.questions)) {
    return (
      <div className="nara-interaction-card">
        <div className="nara-interaction-title">
          <AlertCircle size={15} style={{ color: 'var(--nara-blue)' }} />
          <span>Agent 需要你的输入</span>
        </div>
        {req.questions.map((q, idx) => {
          const key = q.id || q.question || q.header || `q_${idx}`;
          const val = answers[key] ?? '';
          return (
            <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 13, fontWeight: 500 }}>{q.question || key}</div>
              {Array.isArray(q.options) && q.options.length > 0 && (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {q.options.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      className={`nara-mode-pill ${val === opt.label ? 'active' : ''}`}
                      title={opt.description}
                      onClick={() => setAnswers((prev) => ({ ...prev, [key]: opt.label }))}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
              <input
                className="nara-input"
                style={{ height: 32, fontSize: 13 }}
                placeholder="输入回答或点击上方选项…"
                value={val}
                onChange={(e) => setAnswers((prev) => ({ ...prev, [key]: e.target.value }))}
              />
            </div>
          );
        })}
        <div>
          <button
            type="button"
            className="nara-btn-primary"
            disabled={submitting}
            onClick={() => void submit({ kind: 'ask_user_question', answers })}
          >
            提交回答
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="nara-interaction-card">
      <div className="nara-interaction-title">待处理交互 ({req.kind})</div>
      <pre className="nara-interaction-pre">{JSON.stringify(req, null, 2)}</pre>
    </div>
  );
}

export function ThreadView({
  openTabs,
  activeThread,
  messages,
  streaming,
  pendingInteractions,
  inTurn,
  loadingMessages,
  onSelectTab,
  onCloseTab,
  onNewThread,
  onSend,
  onAbort,
  onArchiveToggle,
  onResolveInteraction,
}: {
  openTabs: UnifiedThread[];
  activeThread: UnifiedThread;
  messages: RawMessage[];
  streaming: StreamingState;
  pendingInteractions: PendingInteractionEntry[];
  inTurn: boolean;
  loadingMessages: boolean;
  onSelectTab: (thread: UnifiedThread) => void;
  onCloseTab: (threadId: string) => void;
  onNewThread: () => void;
  onSend: (text: string, mode: 'send' | 'steer' | 'enqueue') => Promise<void>;
  onAbort: () => Promise<void>;
  onArchiveToggle: () => Promise<void>;
  onResolveInteraction: (requestId: string, decision: unknown) => Promise<void>;
}) {
  const [draft, setDraft] = useState('');
  const [sendMode, setSendMode] = useState<'send' | 'steer' | 'enqueue'>('send');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Auto-scroll to bottom on new messages / streaming updates
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [activeThread.id, messages.length, streaming.text, streaming.thinking, streaming.tools.length]);

  // Auto-resize composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '24px';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft]);

  const handleSubmit = async () => {
    const text = draft.trim();
    if (!text || sending || !activeThread.executorOnline) return;
    const effectiveMode = inTurn ? (sendMode === 'send' ? 'steer' : sendMode) : 'send';
    setSending(true);
    setSendError(null);
    try {
      await onSend(text, effectiveMode);
      setDraft('');
    } catch (err) {
      setSendError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const projectBadgeLabel =
    (activeThread.projectName && activeThread.projectName.trim()) ||
    (activeThread.workingDir
      ? activeThread.workingDir.split(/[\\/]/).filter(Boolean).pop() ?? activeThread.workingDir
      : null);

  const hasStreaming = Boolean(streaming.text || streaming.thinking || streaming.tools.length > 0);
  const transcriptItems = buildTranscriptItems(messages, hasStreaming ? streaming : null, inTurn);

  return (
    <>
      {/* Amp-style Top Tab Bar */}
      <header className="nara-tabbar">
        <div className="nara-tabs" role="tablist">
          {openTabs.map((tab) => {
            const isCurrent = tab.id === activeThread.id;
            return (
              <div
                key={tab.id}
                role="tab"
                aria-selected={isCurrent}
                className={`nara-tab ${isCurrent ? 'active' : ''}`}
                onClick={() => onSelectTab(tab)}
                style={{ cursor: 'pointer' }}
              >
                {tab.running ? (
                  <Loader2 size={12} className="nara-spin" style={{ color: 'var(--nara-green)', flexShrink: 0 }} />
                ) : (
                  <Diamond size={12} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
                )}
                <span className="nara-tab-title">{tab.title}</span>
                {tab.needsYou && <span className="nara-needs-dot" />}
                <button
                  type="button"
                  className="nara-tab-close"
                  aria-label={`Close ${tab.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="nara-icon-btn"
            style={{ width: 26, height: 26 }}
            onClick={onNewThread}
            title="新建 Thread (⌘K)"
            aria-label="New Thread"
          >
            <Plus size={14} />
          </button>
        </div>

        {/* Quiet right-side context metadata */}
        <div className="nara-tabbar-meta">
          {projectBadgeLabel && (
            <span className="nara-meta-chip" title={activeThread.workingDir ?? activeThread.projectDir ?? undefined}>
              <Folder size={12} style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {projectBadgeLabel}
              </span>
            </span>
          )}
          <span
            className="nara-meta-chip bordered"
            title={`执行器：${activeThread.executorName}${activeThread.agentKind ? ` · ${activeThread.agentKind}` : ''}`}
          >
            <span className={`nara-dot ${activeThread.executorOnline ? 'online' : ''}`} />
            <span>{activeThread.executorName}</span>
          </span>
          <button
            type="button"
            className="nara-icon-btn"
            onClick={() => void onArchiveToggle()}
            title={activeThread.status === 'archived' ? '恢复到活跃列表' : '归档此 Thread'}
          >
            {activeThread.status === 'archived' ? <ArchiveRestore size={14} /> : <Archive size={14} />}
          </button>
        </div>
      </header>

      {/* Centered Reading Column */}
      <div ref={scrollRef} className="nara-thread-scroll">
        <div className="nara-thread-column">
          {loadingMessages && transcriptItems.length === 0 ? (
            <div className="nara-empty-muted" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Loader2 size={14} className="nara-spin" />
              <span>加载对话中…</span>
            </div>
          ) : transcriptItems.length === 0 && !inTurn ? (
            <div className="nara-empty-muted">发送第一条消息开始对话。</div>
          ) : (
            transcriptItems.map((item) => {
              if (item.kind === 'user') {
                return (
                  <div key={item.key} className="nara-msg-user-row">
                    <div className="nara-msg-user-bubble">{item.text}</div>
                  </div>
                );
              }
              if (item.kind === 'activity') {
                return <ActivityGroup key={item.key} steps={item.steps} running={item.running} />;
              }
              if (item.kind === 'error') {
                return (
                  <div key={item.key} className="nara-msg-error">
                    {item.text}
                  </div>
                );
              }
              return (
                <div key={item.key} className="nara-msg-assistant">
                  <MarkdownProse text={item.text} />
                </div>
              );
            })
          )}

          {inTurn && (
            <div className="nara-turn-pulse" aria-label="Running">
              <span className="nara-turn-pulse-dot" />
            </div>
          )}
        </div>
      </div>

      {/* Pending Interactions (Needs You) */}
      {pendingInteractions.length > 0 && (
        <div className="nara-interactions-wrap">
          {pendingInteractions.map((entry, idx) => (
            <InteractionCard
              key={entry.request?.requestId ?? entry.requestId ?? `inter-${idx}`}
              entry={entry}
              onResolve={onResolveInteraction}
            />
          ))}
        </div>
      )}

      {/* Floating Rounded Composer */}
      <div className="nara-composer-outer">
        {sendError && (
          <div className="nara-msg-error" style={{ marginBottom: 8 }}>
            {sendError}
          </div>
        )}
        <div className="nara-composer-box">
          <textarea
            ref={textareaRef}
            className="nara-composer-textarea"
            rows={1}
            placeholder={
              activeThread.executorOnline
                ? inTurn
                  ? '输入插话或排队消息… (⌘Enter 发送)'
                  : '发送消息… (⌘Enter 发送)'
                : `执行器 ${activeThread.executorName} 当前离线，暂时只读`
            }
            value={draft}
            disabled={!activeThread.executorOnline || sending}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />
          <div className="nara-composer-bar">
            <div className="nara-composer-left">
              {inTurn ? (
                <>
                  <button
                    type="button"
                    className={`nara-mode-pill ${sendMode !== 'enqueue' ? 'active' : ''}`}
                    onClick={() => setSendMode('steer')}
                  >
                    插话 Steer
                  </button>
                  <button
                    type="button"
                    className={`nara-mode-pill ${sendMode === 'enqueue' ? 'active' : ''}`}
                    onClick={() => setSendMode('enqueue')}
                  >
                    排队 Queue
                  </button>
                </>
              ) : (
                <span className="nara-composer-hint">
                  {[activeThread.agentKind, activeThread.model].filter(Boolean).join(' · ') || '⌘Enter 发送'}
                </span>
              )}
            </div>

            <div className="nara-composer-right">
              {inTurn && (
                <button
                  type="button"
                  className="nara-stop-circle"
                  onClick={() => void onAbort()}
                  title="停止当前执行"
                  aria-label="Stop"
                >
                  <Square size={12} fill="currentColor" />
                </button>
              )}
              <button
                type="button"
                className="nara-send-circle"
                onClick={() => void handleSubmit()}
                disabled={!draft.trim() || !activeThread.executorOnline || sending}
                title="发送 (⌘Enter)"
                aria-label="Send"
              >
                {sending ? <Loader2 size={14} className="nara-spin" /> : <ArrowUp size={15} />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}
