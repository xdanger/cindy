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
  RefreshCw,
  Square,
  X,
} from 'lucide-react';
import type {
  InteractionRequest,
  PendingInteractionEntry,
  RawMessage,
  UnifiedThread,
} from '../types';
import { MarkdownProse } from './MarkdownProse';

export interface StreamingState {
  text: string;
  thinking: string;
  tools: Array<{ name: string; detail: string }>;
  persistId?: string | null;
}

interface RenderBlock {
  kind: 'text' | 'disclosure' | 'error';
  title?: string;
  content: string;
}

function parseContent(raw: unknown): unknown {
  if (raw == null) return '';
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        return JSON.parse(trimmed);
      } catch {
        return raw;
      }
    }
    return raw;
  }
  return raw;
}

function extractMessageBlocks(role: string, rawContent: unknown): RenderBlock[] {
  const parsed = parseContent(rawContent);
  if (typeof parsed === 'string') {
    if (!parsed.trim()) return [];
    if (role === 'thinking') return [{ kind: 'disclosure', title: 'Thinking', content: parsed }];
    if (role === 'error') return [{ kind: 'error', content: parsed }];
    return [{ kind: 'text', content: parsed }];
  }

  if (Array.isArray(parsed)) {
    const blocks: RenderBlock[] = [];
    for (const item of parsed) {
      if (typeof item === 'string') {
        if (item.trim()) blocks.push({ kind: 'text', content: item });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.text === 'string') {
        if (obj.text.trim()) blocks.push({ kind: 'text', content: obj.text });
      } else if (obj.type === 'thinking') {
        const body = String(obj.thinking ?? obj.text ?? '');
        if (body.trim()) blocks.push({ kind: 'disclosure', title: 'Thinking', content: body });
      } else if (obj.type === 'tool_use') {
        const name = String(obj.name ?? obj.toolName ?? 'tool');
        blocks.push({
          kind: 'disclosure',
          title: `Tool · ${name}`,
          content: JSON.stringify(obj.input ?? obj, null, 2),
        });
      } else if (obj.type === 'tool_result') {
        const rawOut = obj.content ?? obj.output ?? obj.result ?? obj;
        const body = typeof rawOut === 'string' ? rawOut : JSON.stringify(rawOut, null, 2);
        blocks.push({
          kind: 'disclosure',
          title: obj.isError ? 'Tool result (error)' : 'Tool result',
          content: body,
        });
      } else {
        blocks.push({ kind: 'disclosure', title: String(obj.type ?? 'Event'), content: JSON.stringify(obj, null, 2) });
      }
    }
    return blocks;
  }

  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (role === 'tool_use' || obj.toolName || (obj.name && obj.input !== undefined)) {
      const name = String(obj.toolName ?? obj.name ?? 'tool');
      return [
        {
          kind: 'disclosure',
          title: `Tool · ${name}`,
          content: JSON.stringify(obj.input ?? obj, null, 2),
        },
      ];
    }
    if (role === 'tool_result') {
      const out = obj.output ?? obj.result ?? obj.content ?? obj;
      return [
        {
          kind: 'disclosure',
          title: obj.isError ? 'Tool result (error)' : 'Tool result',
          content: typeof out === 'string' ? out : JSON.stringify(out, null, 2),
        },
      ];
    }
    if (role === 'thinking') {
      return [
        {
          kind: 'disclosure',
          title: 'Thinking',
          content: String(obj.text ?? obj.thinking ?? JSON.stringify(obj, null, 2)),
        },
      ];
    }
    const textCandidate = obj.text ?? obj.message ?? obj.content;
    if (typeof textCandidate === 'string') {
      return [{ kind: role === 'error' ? 'error' : 'text', content: textCandidate }];
    }
    return [{ kind: 'disclosure', title: role, content: JSON.stringify(obj, null, 2) }];
  }

  return [{ kind: 'text', content: String(parsed) }];
}

function DisclosureLine({ title, content }: { title: string; content: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="nara-disclosure">
      <button type="button" className="nara-disclosure-trigger" onClick={() => setOpen((v) => !v)}>
        <span>{title}</span>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>
      {open && <div className="nara-disclosure-body">{content}</div>}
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
  onRefreshMessages,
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
  onRefreshMessages: () => void;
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

  const dirBasename = activeThread.workingDir
    ? activeThread.workingDir.split(/[\\/]/).filter(Boolean).pop() ?? activeThread.workingDir
    : null;

  const hasStreaming = Boolean(streaming.text || streaming.thinking || streaming.tools.length > 0);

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
          {dirBasename && (
            <span className="nara-meta-chip" title={activeThread.workingDir ?? undefined}>
              <Folder size={12} style={{ flexShrink: 0 }} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {dirBasename}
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
          <button
            type="button"
            className="nara-icon-btn"
            onClick={onRefreshMessages}
            disabled={loadingMessages}
            title="刷新消息"
          >
            <RefreshCw size={13} className={loadingMessages ? 'nara-spin' : ''} />
          </button>
        </div>
      </header>

      {/* Centered Reading Column */}
      <div ref={scrollRef} className="nara-thread-scroll">
        <div className="nara-thread-column">
          {loadingMessages && messages.length === 0 ? (
            <div className="nara-empty-muted" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
              <Loader2 size={14} className="nara-spin" />
              <span>加载对话中…</span>
            </div>
          ) : messages.length === 0 && !hasStreaming ? (
            <div className="nara-empty-muted">发送第一条消息开始对话。</div>
          ) : (
            messages.map((msg, idx) => {
              const key = msg.id || msg.clientId || `msg-${idx}`;
              const blocks = extractMessageBlocks(msg.role, msg.content);
              if (blocks.length === 0) return null;

              if (msg.role === 'user') {
                const text = blocks.map((b) => b.content).join('\n\n');
                return (
                  <div key={key} className="nara-msg-user-row">
                    <div className="nara-msg-user-bubble">{text}</div>
                  </div>
                );
              }

              return (
                <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {blocks.map((block, bIdx) => {
                    if (block.kind === 'disclosure') {
                      return (
                        <DisclosureLine
                          key={`${key}-d-${bIdx}`}
                          title={block.title || 'Details'}
                          content={block.content}
                        />
                      );
                    }
                    if (block.kind === 'error') {
                      return (
                        <div key={`${key}-e-${bIdx}`} className="nara-msg-error">
                          {block.content}
                        </div>
                      );
                    }
                    return (
                      <div key={`${key}-t-${bIdx}`} className="nara-msg-assistant">
                        <MarkdownProse text={block.content} />
                      </div>
                    );
                  })}
                </div>
              );
            })
          )}

          {/* Live streaming output rendered in the exact same editorial style */}
          {hasStreaming && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {streaming.thinking && <DisclosureLine title="Thinking…" content={streaming.thinking} />}
              {streaming.tools.map((t, i) => (
                <DisclosureLine key={`stream-tool-${i}`} title={`Tool · ${t.name}`} content={t.detail} />
              ))}
              {streaming.text && (
                <div className="nara-msg-assistant">
                  <MarkdownProse text={streaming.text} />
                </div>
              )}
            </div>
          )}

          {inTurn && !hasStreaming && (
            <div className="nara-disclosure">
              <div className="nara-disclosure-trigger">
                <Loader2 size={12} className="nara-spin" />
                <span>Running…</span>
              </div>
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
