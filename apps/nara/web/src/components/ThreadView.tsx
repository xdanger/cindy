import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  ChevronRight,
  ChevronDown,
  Diamond,
  FolderClosed,
  FolderOpen,
  Globe,
  Layers,
  Loader2,
  Monitor,
  Paperclip,
  Pencil,
  Play,
  RotateCcw,
  Square,
  SquarePen,
  Terminal,
  X,
} from 'lucide-react';
import type { NaraSerializedAttachment } from '../attachments';
import { randomUuid } from '../net/browserCrypto';
import type { PendingThreadCreation } from '../pendingThreadCreation';
import type {
  InteractionRequest,
  PendingInteractionEntry,
  RawMessage,
  ThreadInputProjection,
  UnifiedThread,
} from '../types';
import {
  buildActivitySummary,
  buildTranscriptItems,
  formatActivityVerb,
  type ActivityStep,
  type LiveStreamingTool,
} from '../transcriptModel';
import {
  THREAD_CHAT_TAB_ID,
  type ThreadFeatureTab,
  type ThreadFeatureTabKind,
} from '../threadTabs';
import { useI18n, type MessageKey } from '../i18n';
import { isNearScrollBottom } from '../responsive';
import {
  ComposerAttachmentTray,
  ImageLightbox,
  UserMessageAttachments,
  extractClipboardFiles,
  hasDraggedFiles,
  useComposerAttachments,
  type LightboxImageTarget,
} from './ComposerAttachments';
import { isImeComposing } from './ComposerPickers';
import { MarkdownProse } from './MarkdownProse';

const FEATURE_TAB_LABEL_KEYS: Record<ThreadFeatureTabKind, MessageKey> = {
  portal: 'thread.tab.portal',
  terminal: 'thread.tab.terminal',
  files: 'thread.tab.files',
  'remote-desktop': 'thread.tab.remoteDesktop',
  artifacts: 'thread.tab.artifacts',
};

function FeatureTabIcon({ kind, size = 12 }: { kind: ThreadFeatureTabKind; size?: number }) {
  const style = { color: 'var(--nara-fg-muted)', flexShrink: 0 } as const;
  switch (kind) {
    case 'portal':
      return <Globe size={size} style={style} />;
    case 'terminal':
      return <Terminal size={size} style={style} />;
    case 'files':
      return <FolderOpen size={size} style={style} />;
    case 'remote-desktop':
      return <Monitor size={size} style={style} />;
    case 'artifacts':
      return <Layers size={size} style={style} />;
  }
}

export interface StreamingState {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
  persistId?: string | null;
}

function ActivityStepRow({ step }: { step: ActivityStep }) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const hasDetail = Boolean(step.inputText || step.outputText);
  const verbLabel = formatActivityVerb(step, locale);

  return (
    <div className="nara-activity-item">
      <button
        type="button"
        className={`nara-activity-row ${step.running ? 'is-running' : ''} ${step.isError ? 'is-error' : ''}`}
        onClick={() => {
          if (hasDetail) setExpanded((v) => !v);
        }}
        disabled={!hasDetail}
        title={step.target ? `${verbLabel} ${step.target}` : verbLabel}
      >
        <span className="nara-activity-verb">{verbLabel}</span>
        {step.target && (
          <span className={`nara-activity-target ${step.monoTarget ? 'mono' : ''}`}>
            {step.target}
          </span>
        )}
        {step.isError && <span className="nara-activity-err-badge">{t('thread.activity.error')}</span>}
      </button>

      {expanded && hasDetail && (
        <div className={`nara-activity-detail ${step.category === 'thinking' ? 'prose' : 'mono'}`}>
          {step.category === 'thinking' ? (
            step.outputText
          ) : (
            <>
              {step.inputText && (
                <div className="nara-activity-detail-section">
                  <div className="nara-activity-detail-label">{t('thread.activity.input')}</div>
                  <pre className="nara-activity-detail-pre">{step.inputText}</pre>
                </div>
              )}
              {step.outputText && (
                <div className="nara-activity-detail-section">
                  <div className="nara-activity-detail-label">
                    {step.isError ? t('thread.activity.outputError') : t('thread.activity.output')}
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
  const { locale } = useI18n();
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const expanded = userToggled ?? running;
  const summary = buildActivitySummary(steps, running, locale);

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
  const { t } = useI18n();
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

  const hasPendingDraft =
    submitting || Object.values(answers).some((value) => value.trim().length > 0);

  if (req.kind === 'permission') {
    return (
      <div className="nara-interaction-card" data-composer-busy={hasPendingDraft ? 'true' : undefined}>
        <div className="nara-interaction-title">
          <AlertCircle size={15} style={{ color: 'var(--nara-amber)' }} />
          <span>{t('thread.interaction.permissionTitle', { tool: req.displayName || req.toolName || 'Tool' })}</span>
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
            {t('thread.interaction.allow')}
          </button>
          <button
            type="button"
            className="nara-btn-danger"
            disabled={submitting}
            onClick={() => void submit({ kind: 'permission', behavior: 'deny', reason: 'Denied from Nara' })}
          >
            {t('thread.interaction.deny')}
          </button>
        </div>
      </div>
    );
  }

  if (req.kind === 'plan_review') {
    return (
      <div className="nara-interaction-card" data-composer-busy={hasPendingDraft ? 'true' : undefined}>
        <div className="nara-interaction-title">
          <AlertCircle size={15} style={{ color: 'var(--nara-amber)' }} />
          <span>{t('thread.interaction.planTitle')}</span>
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
            {t('thread.interaction.approvePlan')}
          </button>
          <button
            type="button"
            className="nara-btn-danger"
            disabled={submitting}
            onClick={() => void submit({ kind: 'plan_review', behavior: 'deny', reason: 'Rejected from Nara' })}
          >
            {t('thread.interaction.deny')}
          </button>
        </div>
      </div>
    );
  }

  if (req.kind === 'ask_user_question' && Array.isArray(req.questions)) {
    return (
      <div className="nara-interaction-card" data-composer-busy={hasPendingDraft ? 'true' : undefined}>
        <div className="nara-interaction-title">
          <AlertCircle size={15} style={{ color: 'var(--nara-blue)' }} />
          <span>{t('thread.interaction.questionTitle')}</span>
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
                placeholder={t('thread.interaction.answerPlaceholder')}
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
            {t('thread.interaction.submitAnswer')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="nara-interaction-card">
      <div className="nara-interaction-title">{t('thread.interaction.genericTitle', { kind: req.kind })}</div>
      <pre className="nara-interaction-pre">{JSON.stringify(req, null, 2)}</pre>
    </div>
  );
}

export function ThreadView({
  featureTabs,
  activeTabId,
  activeThread,
  messages,
  streaming,
  pendingInteractions,
  inputProjection = null,
  pendingCreation = null,
  inTurn,
  loadingMessages,
  shortcuts,
  isMobile = false,
  leadingControl,
  onSelectTab,
  onCloseTab,
  onNewThread,
  renderFeatureTab,
  onSend,
  onAbort,
  onResumeQueue,
  onRetryInputError,
  onClearInputError,
  onRemoveQueuedInput,
  onEditPendingCreation,
  onRetryPendingCreation,
  onDismissPendingCreation,
  onArchiveToggle,
  onResolveInteraction,
}: {
  featureTabs: readonly ThreadFeatureTab[];
  activeTabId: string;
  activeThread: UnifiedThread;
  messages: RawMessage[];
  streaming: StreamingState;
  pendingInteractions: PendingInteractionEntry[];
  inputProjection?: ThreadInputProjection | null;
  pendingCreation?: PendingThreadCreation | null;
  inTurn: boolean;
  loadingMessages: boolean;
  shortcuts: {
    newThread?: string;
    sendMessage: string;
    closeTab: string;
  };
  isMobile?: boolean;
  leadingControl?: ReactNode;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewThread?: () => void;
  renderFeatureTab?: (tab: ThreadFeatureTab, thread: UnifiedThread) => ReactNode;
  onSend: (
    text: string,
    mode: 'send' | 'steer' | 'enqueue',
    attachments?: readonly NaraSerializedAttachment[],
    opts?: { clientId?: string },
  ) => Promise<void>;
  onAbort: () => Promise<void>;
  onResumeQueue?: () => Promise<void>;
  onRetryInputError?: () => Promise<void>;
  onClearInputError?: () => Promise<void>;
  onRemoveQueuedInput?: (clientId: string) => Promise<void>;
  onEditPendingCreation?: () => void;
  onRetryPendingCreation?: () => void;
  onDismissPendingCreation?: () => void;
  onArchiveToggle: () => Promise<void>;
  onResolveInteraction: (requestId: string, decision: unknown) => Promise<void>;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const [sendMode, setSendMode] = useState<'send' | 'steer' | 'enqueue'>('send');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const pendingSendClientIdRef = useRef<string | null>(null);
  const tablistRef = useRef<HTMLDivElement | null>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hasScrolledThreadRef = useRef<string | null>(null);
  const prevThreadIdRef = useRef<string>(activeThread.id);
  const prevFeatureTabIdsRef = useRef<readonly string[]>(featureTabs.map((t) => t.id));
  const tablistHadFocusRef = useRef(false);
  const nearBottomRef = useRef(true);

  const attachments = useComposerAttachments({
    executorId: activeThread.executorId,
    scopeKey: activeThread.id,
    enabled: activeThread.executorOnline,
  });

  const activeFeatureTab =
    activeTabId !== THREAD_CHAT_TAB_ID
      ? featureTabs.find((tab) => tab.id === activeTabId) ?? null
      : null;
  const isChatTabActive = activeFeatureTab === null;
  const isChatTabActiveRef = useRef(isChatTabActive);
  isChatTabActiveRef.current = isChatTabActive;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    nearBottomRef.current = true;
    setShowScrollToBottom(false);
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const effectiveBehavior: ScrollBehavior =
      behavior === 'smooth' && !reducedMotion ? 'smooth' : 'auto';
    if (effectiveBehavior === 'smooth' && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleTranscriptScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = isNearScrollBottom(el.scrollTop, el.clientHeight, el.scrollHeight);
    nearBottomRef.current = near;
    setShowScrollToBottom(!near && el.scrollHeight - el.clientHeight > 120);
  }, []);

  // Reset scroll anchor & composer transient state when switching threads
  useEffect(() => {
    nearBottomRef.current = true;
    setShowScrollToBottom(false);
    setSendError(null);
    setIsDragOver(false);
    dragDepthRef.current = 0;
    pendingSendClientIdRef.current = null;
    setLightboxImage(null);
    if (!isChatTabActiveRef.current) return;
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      hasScrolledThreadRef.current = activeThread.id;
    }
  }, [activeThread.id]);

  // Auto-scroll to bottom on new messages / streaming updates while chat is visible and user is near bottom
  useEffect(() => {
    if (!isChatTabActiveRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      hasScrolledThreadRef.current = activeThread.id;
    }
  }, [activeThread.id, messages.length, streaming.text, streaming.thinking, streaming.tools.length]);

  useEffect(() => {
    if (!isChatTabActive || hasScrolledThreadRef.current === activeThread.id) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    hasScrolledThreadRef.current = activeThread.id;
  }, [activeThread.id, isChatTabActive]);

  // Restore focus to the surviving active tab when a removed tab (via close button or
  // global close-tab shortcut) previously held focus inside the tab strip.
  useEffect(() => {
    const sameThread = prevThreadIdRef.current === activeThread.id;
    prevThreadIdRef.current = activeThread.id;
    const prevIds = prevFeatureTabIdsRef.current;
    const nextIds = featureTabs.map((t) => t.id);
    prevFeatureTabIdsRef.current = nextIds;
    if (!sameThread) return;
    const removedAny = prevIds.some((id) => !nextIds.includes(id));
    if (!removedAny || !tablistHadFocusRef.current) return;
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && !tablistRef.current?.contains(activeEl)) {
      tablistHadFocusRef.current = false;
      return;
    }
    const targetId = activeFeatureTab?.id ?? THREAD_CHAT_TAB_ID;
    tabButtonRefs.current.get(targetId)?.focus();
  }, [activeThread.id, featureTabs, activeFeatureTab?.id]);

  // Auto-resize composer textarea
  useEffect(() => {
    if (!isChatTabActive) return;
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = '24px';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [draft, isChatTabActive]);

  const tabOrderIds = [THREAD_CHAT_TAB_ID, ...featureTabs.map((tab) => tab.id)];
  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentId: string) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const idx = tabOrderIds.indexOf(currentId);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabOrderIds.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabOrderIds.length) % tabOrderIds.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabOrderIds.length - 1;
    if (nextIdx === null) return;
    e.preventDefault();
    const nextId = tabOrderIds[nextIdx]!;
    onSelectTab(nextId);
    tabButtonRefs.current.get(nextId)?.focus();
  };

  const creationPending = Boolean(pendingCreation);
  const canSubmit =
    (Boolean(draft.trim()) || attachments.count > 0) &&
    activeThread.executorOnline &&
    !sending &&
    !creationPending &&
    !attachments.hasUploading &&
    !attachments.hasFailed;

  const sendButtonTitle = attachments.hasUploading
    ? t('composer.attachPendingSend')
    : attachments.hasFailed
      ? t('composer.attachFailedSend')
      : t('thread.sendTitle', { shortcut: shortcuts.sendMessage });

  const handleSubmit = async () => {
    const text = draft.trim();
    const ready = attachments.readyAttachments;
    if ((!text && ready.length === 0) || sending || creationPending || !activeThread.executorOnline) return;
    if (attachments.hasUploading || attachments.hasFailed) return;
    const effectiveMode = inTurn ? (sendMode === 'send' ? 'steer' : sendMode) : 'send';
    const clientId = pendingSendClientIdRef.current ?? randomUuid();
    pendingSendClientIdRef.current = clientId;
    setSending(true);
    setSendError(null);
    nearBottomRef.current = true;
    attachments.beginSubmission(ready);
    try {
      await onSend(text, effectiveMode, ready, { clientId });
      attachments.endSubmission(ready, { accepted: true });
      pendingSendClientIdRef.current = null;
      setDraft('');
      attachments.clearAll({ discardRemote: false });
      scrollToBottom('auto');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const cancelledByStop =
        err && typeof err === 'object' && (err as { code?: unknown }).code === 'CANCELLED_BY_STOP';
      const isUncertainTimeout = /timed?\s*out|timeout/i.test(msg);
      attachments.endSubmission(ready, {
        accepted: false,
        keepProtected: isUncertainTimeout,
      });
      if (!cancelledByStop) {
        setSendError(msg);
      }
    } finally {
      setSending(false);
    }
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!activeThread.executorOnline || sending || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!activeThread.executorOnline || sending || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const invalidatePendingSend = () => {
    if (pendingSendClientIdRef.current) {
      pendingSendClientIdRef.current = null;
      attachments.reuploadProtectedItems();
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    if (!activeThread.executorOnline || sending) return;
    const dropped = e.dataTransfer.files;
    if (dropped && dropped.length > 0) {
      invalidatePendingSend();
      attachments.addFiles(dropped);
    }
  };

  const projectBadgeLabel =
    (activeThread.projectName && activeThread.projectName.trim()) ||
    (activeThread.workingDir
      ? activeThread.workingDir.split(/[\\/]/).filter(Boolean).pop() ?? activeThread.workingDir
      : null);

  const hasStreaming = Boolean(streaming.text || streaming.thinking || streaming.tools.length > 0);
  const activeErrorPersistId =
    inputProjection?.error && inputProjection.errorPersistId ? inputProjection.errorPersistId : null;
  const visibleMessages = activeErrorPersistId
    ? messages.filter(
        (m) =>
          m.role !== 'error' ||
          (m.id !== activeErrorPersistId && m.clientId !== activeErrorPersistId),
      )
    : messages;
  const transcriptItems = buildTranscriptItems(visibleMessages, hasStreaming ? streaming : null, inTurn);

  const activeFeatureLabel = activeFeatureTab
    ? activeFeatureTab.title?.trim() || t(FEATURE_TAB_LABEL_KEYS[activeFeatureTab.kind])
    : null;
  const renderedFeaturePanel = activeFeatureTab
    ? renderFeatureTab?.(activeFeatureTab, activeThread)
    : null;

  const renderTablist = () => (
    <div
      ref={tablistRef}
      className="nara-tabs"
      role="tablist"
      onFocus={() => {
        tablistHadFocusRef.current = true;
      }}
      onBlur={(e) => {
        const nextFocused = e.relatedTarget as Node | null;
        if (nextFocused && !tablistRef.current?.contains(nextFocused)) {
          tablistHadFocusRef.current = false;
        }
      }}
    >
      <div className={`nara-tab pinned ${isChatTabActive ? 'active' : ''}`}>
        <button
          ref={(el) => {
            if (el) tabButtonRefs.current.set(THREAD_CHAT_TAB_ID, el);
            else tabButtonRefs.current.delete(THREAD_CHAT_TAB_ID);
          }}
          type="button"
          role="tab"
          aria-selected={isChatTabActive}
          tabIndex={isChatTabActive ? 0 : -1}
          className="nara-tab-trigger"
          onClick={() => onSelectTab(THREAD_CHAT_TAB_ID)}
          onKeyDown={(e) => handleTabKeyDown(e, THREAD_CHAT_TAB_ID)}
          title={activeThread.title}
        >
          {activeThread.running ? (
            <span className="nara-spin" aria-hidden="true" style={{ color: 'var(--nara-green)', flexShrink: 0 }}>
              <Loader2 size={12} />
            </span>
          ) : (
            <Diamond size={12} style={{ color: 'var(--nara-fg-muted)', flexShrink: 0 }} />
          )}
          <span className="nara-tab-title">{activeThread.title}</span>
          {activeThread.needsYou && <span className="nara-needs-dot" />}
        </button>
      </div>
      {featureTabs.map((tab) => {
        const isCurrent = activeFeatureTab?.id === tab.id;
        const label = tab.title?.trim() || t(FEATURE_TAB_LABEL_KEYS[tab.kind]);
        return (
          <div key={tab.id} className={`nara-tab ${isCurrent ? 'active' : ''}`}>
            <button
              ref={(el) => {
                if (el) tabButtonRefs.current.set(tab.id, el);
                else tabButtonRefs.current.delete(tab.id);
              }}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              tabIndex={isCurrent ? 0 : -1}
              className="nara-tab-trigger"
              onClick={() => onSelectTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, tab.id)}
              title={label}
            >
              <FeatureTabIcon kind={tab.kind} size={12} />
              <span className="nara-tab-title">{label}</span>
            </button>
            <button
              type="button"
              className="nara-tab-close"
              title={
                isCurrent
                  ? t('thread.closeTabWithShortcut', { title: label, shortcut: shortcuts.closeTab })
                  : t('thread.closeTab', { title: label })
              }
              aria-label={t('thread.closeTab', { title: label })}
              onClick={() => onCloseTab(tab.id)}
            >
              <X size={11} />
            </button>
          </div>
        );
      })}
    </div>
  );

  return (
    <>
      {isMobile ? (
        <>
          {/* Amp-style Mobile Thread Header */}
          <header className="nara-mobile-topbar">
            <div className="nara-mobile-topbar-left">
              {leadingControl}
              <span className="nara-mobile-topbar-glyph" aria-hidden="true">
                {activeThread.running ? (
                  <span className="nara-spin" style={{ color: 'var(--nara-green)' }}>
                    <Loader2 size={14} />
                  </span>
                ) : (
                  <Diamond size={14} style={{ color: 'var(--nara-fg-secondary)' }} />
                )}
              </span>
              <h1 className="nara-mobile-topbar-title" title={activeThread.title}>
                {activeThread.title}
              </h1>
            </div>

            <div className="nara-mobile-topbar-right">
              <span
                className={`nara-mobile-device-pill ${activeThread.executorOnline ? 'online' : ''}`}
                title={`${t('thread.deviceMeta', { device: activeThread.executorName })}${activeThread.agentKind ? ` · ${activeThread.agentKind}` : ''}`}
              >
                <span className={`nara-dot ${activeThread.executorOnline ? 'online' : ''}`} />
              </span>
              <button
                type="button"
                className="nara-icon-btn nara-mobile-icon-btn"
                onClick={() => void onArchiveToggle()}
                title={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
                aria-label={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
              >
                {activeThread.status === 'archived' ? <ArchiveRestore size={16} /> : <Archive size={16} />}
              </button>
              {onNewThread && (
                <button
                  type="button"
                  className="nara-icon-btn nara-mobile-icon-btn"
                  onClick={onNewThread}
                  title={
                    shortcuts.newThread
                      ? t('threads.newThread', { shortcut: shortcuts.newThread })
                      : t('newThread.title')
                  }
                  aria-label={t('newThread.title')}
                >
                  <SquarePen size={16} />
                </button>
              )}
            </div>
          </header>
          {featureTabs.length > 0 && (
            <div className="nara-mobile-subtabbar">{renderTablist()}</div>
          )}
        </>
      ) : (
        /* Thread-scoped Desktop Top Tab Bar: in-flow sidebar toggle + current thread primary tab + feature tabs */
        <header className="nara-tabbar">
          <div className="nara-tabbar-left">
            {leadingControl && (
              <div className="nara-tabbar-leading">
                {leadingControl}
                <span className="nara-tabbar-sep" aria-hidden="true" />
              </div>
            )}
            {renderTablist()}
          </div>

          {/* Quiet right-side context metadata */}
          <div className="nara-tabbar-meta">
            {projectBadgeLabel && (
              <span
                className="nara-meta-chip nara-meta-project"
                title={activeThread.workingDir ?? activeThread.projectDir ?? undefined}
              >
                <FolderClosed size={12} style={{ flexShrink: 0 }} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {projectBadgeLabel}
                </span>
              </span>
            )}
            <span
              className="nara-meta-chip bordered nara-meta-device"
              title={`${t('thread.deviceMeta', { device: activeThread.executorName })}${activeThread.agentKind ? ` · ${activeThread.agentKind}` : ''}`}
            >
              <span className={`nara-dot ${activeThread.executorOnline ? 'online' : ''}`} />
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {activeThread.executorName}
              </span>
            </span>
            <button
              type="button"
              className="nara-icon-btn"
              onClick={() => void onArchiveToggle()}
              title={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
              aria-label={activeThread.status === 'archived' ? t('thread.unarchive') : t('thread.archive')}
            >
              {activeThread.status === 'archived' ? <ArchiveRestore size={14} /> : <Archive size={14} />}
            </button>
          </div>
        </header>
      )}

      {activeFeatureTab && (
        <div className="nara-feature-tab-panel" role="tabpanel" aria-label={activeFeatureLabel ?? undefined}>
          {renderedFeaturePanel ?? (
            <div className="nara-feature-tab-empty">
              <FeatureTabIcon kind={activeFeatureTab.kind} size={20} />
              <div style={{ fontWeight: 500, color: 'var(--nara-fg)' }}>{activeFeatureLabel}</div>
              <div>{t('thread.tab.unavailable')}</div>
            </div>
          )}
        </div>
      )}

      <div
        className="nara-chat-panel"
        role="tabpanel"
        hidden={!isChatTabActive}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {/* Centered Reading Column */}
        <div className="nara-thread-body-wrap">
          <div ref={scrollRef} className="nara-thread-scroll" onScroll={handleTranscriptScroll}>
            <div className="nara-thread-column">
              {loadingMessages && transcriptItems.length === 0 ? (
                <div className="nara-empty-muted" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={14} />
                  </span>
                  <span>{t('thread.loadingMessages')}</span>
                </div>
              ) : transcriptItems.length === 0 && !inTurn ? (
                <div className="nara-empty-muted">{t('thread.emptyMessages')}</div>
              ) : (
                transcriptItems.map((item) => {
                  if (item.kind === 'user') {
                    const hasAttachments = Boolean(item.images?.length || item.files?.length);
                    return (
                      <div key={item.key} className="nara-msg-user-row">
                        <div className={`nara-msg-user-bubble ${hasAttachments ? 'has-attachments' : ''}`}>
                          {hasAttachments && (
                            <UserMessageAttachments
                              images={item.images}
                              files={item.files}
                              executorId={activeThread.executorId}
                              executorOnline={activeThread.executorOnline}
                              visible={isChatTabActive}
                              onPreviewImage={setLightboxImage}
                            />
                          )}
                          {item.text && <div className="nara-msg-user-text">{item.text}</div>}
                        </div>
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
                <div className="nara-turn-pulse" aria-label={t('thread.runningLabel')}>
                  <span className="nara-turn-pulse-dot" />
                </div>
              )}
            </div>
          </div>

          {showScrollToBottom && (
            <button
              type="button"
              className="nara-scroll-bottom-btn"
              onClick={() => scrollToBottom('smooth')}
              title={t('thread.scrollToBottom')}
              aria-label={t('thread.scrollToBottom')}
            >
              <ArrowDown size={15} />
            </button>
          )}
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
          {pendingCreation?.status === 'error' && pendingCreation.error && (
            <div className="nara-msg-error nara-input-error-bar" role="alert">
              <span className="nara-input-error-text">
                <AlertCircle size={14} className="nara-input-error-icon" />
                <span>{pendingCreation.error}</span>
              </span>
              <span className="nara-input-error-actions">
                {onEditPendingCreation && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputEdit')}
                    aria-label={t('thread.inputEdit')}
                    onClick={onEditPendingCreation}
                  >
                    <Pencil size={13} />
                  </button>
                )}
                {onRetryPendingCreation && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputRetry')}
                    aria-label={t('thread.inputRetry')}
                    onClick={onRetryPendingCreation}
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
                {onDismissPendingCreation && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputDismiss')}
                    aria-label={t('thread.inputDismiss')}
                    onClick={onDismissPendingCreation}
                  >
                    <X size={13} />
                  </button>
                )}
              </span>
            </div>
          )}
          {inputProjection?.error && (
            <div className="nara-msg-error nara-input-error-bar" role="alert">
              <span className="nara-input-error-text">
                <AlertCircle size={14} className="nara-input-error-icon" />
                <span>{inputProjection.error}</span>
              </span>
              <span className="nara-input-error-actions">
                {Boolean(inputProjection.errorRetryText) && onRetryInputError && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputRetry')}
                    aria-label={t('thread.inputRetry')}
                    onClick={() =>
                      void onRetryInputError().catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                  >
                    <RotateCcw size={13} />
                  </button>
                )}
                {onClearInputError && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.inputDismiss')}
                    aria-label={t('thread.inputDismiss')}
                    onClick={() =>
                      void onClearInputError().catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                  >
                    <X size={13} />
                  </button>
                )}
              </span>
            </div>
          )}
          {inputProjection && (inputProjection.pendingQueue.length > 0 || inputProjection.queuePaused) && (
            <div className={`nara-input-queue-strip ${inputProjection.queuePaused ? 'is-paused' : ''}`}>
              <div className="nara-input-queue-header">
                <span className="nara-input-queue-label">
                  {inputProjection.queuePaused
                    ? t('thread.queuePaused')
                    : t('thread.queueCount', { count: inputProjection.pendingQueue.length })}
                </span>
                {inputProjection.queuePaused && onResumeQueue && activeThread.executorOnline && (
                  <button
                    type="button"
                    className="nara-input-icon-btn"
                    title={t('thread.queueResume')}
                    aria-label={t('thread.queueResume')}
                    onClick={() =>
                      void onResumeQueue().catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                  >
                    <Play size={12} fill="currentColor" />
                  </button>
                )}
              </div>
              {inputProjection.pendingQueue.length > 0 && (
                <div className="nara-input-queue-items">
                  {inputProjection.pendingQueue.map((item) => (
                    <div key={item.clientId} className="nara-input-queue-item">
                      <span className="nara-input-queue-item-text">
                        {item.synthetic
                          ? t('thread.queueAutoContinue')
                          : item.text ||
                            (item.filesCount
                              ? t('thread.queueAttachmentCount', { count: item.filesCount })
                              : '')}
                      </span>
                      {onRemoveQueuedInput && activeThread.executorOnline && (
                        <button
                          type="button"
                          className="nara-input-icon-btn"
                          title={t('thread.queueRemove')}
                          aria-label={t('thread.queueRemove')}
                          onClick={() =>
                            void onRemoveQueuedInput(item.clientId).catch((err) =>
                              setSendError(err instanceof Error ? err.message : String(err)),
                            )
                          }
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          {(sendError || attachments.notice) && (
            <div className="nara-msg-error" style={{ marginBottom: 8 }}>
              {sendError || attachments.notice}
            </div>
          )}
          <div
            className={`nara-composer-box ${isDragOver ? 'is-drag-over' : ''}`}
            data-composer-busy={
              sending || attachments.items.length > 0 || draft.trim().length > 0 ? 'true' : undefined
            }
          >
            {isDragOver && (
              <div className="nara-composer-drop-overlay" aria-hidden="true">
                <Paperclip size={15} />
                <span>{t('composer.attachDropHint')}</span>
              </div>
            )}
            <ComposerAttachmentTray
              items={attachments.items}
              disabled={sending}
              onRemove={(id) => {
                invalidatePendingSend();
                attachments.removeItem(id);
              }}
              onRetry={attachments.retryItem}
              onPreviewImage={setLightboxImage}
            />
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              tabIndex={-1}
              disabled={sending}
              onChange={(e) => {
                if (!sending && e.target.files && e.target.files.length > 0) {
                  invalidatePendingSend();
                  attachments.addFiles(e.target.files);
                }
                e.target.value = '';
              }}
            />
            <textarea
              ref={textareaRef}
              className="nara-composer-textarea"
              rows={1}
              placeholder={
                activeThread.executorOnline
                  ? inTurn
                    ? t('thread.composerInTurnPlaceholder')
                    : t('thread.composerPlaceholder')
                  : t('thread.composerOfflinePlaceholder', { device: activeThread.executorName })
              }
              value={draft}
              disabled={!activeThread.executorOnline || sending}
              onChange={(e) => {
                invalidatePendingSend();
                setDraft(e.target.value);
              }}
              onPaste={(e) => {
                if (sending) return;
                const files = extractClipboardFiles(e.clipboardData);
                if (files.length === 0) return;
                // Only block default text paste when clipboard carries files/images without plain text.
                const hasText = Boolean(e.clipboardData?.getData('text/plain'));
                if (!hasText) e.preventDefault();
                invalidatePendingSend();
                attachments.addFiles(files);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  void handleSubmit();
                }
              }}
            />
            <div className="nara-composer-bar">
              <div className="nara-composer-left">
                <button
                  type="button"
                  className="nara-attach-btn"
                  disabled={!activeThread.executorOnline || sending}
                  onClick={() => fileInputRef.current?.click()}
                  title={t('composer.attach')}
                  aria-label={t('composer.attach')}
                >
                  <Paperclip size={15} />
                </button>
                {inTurn ? (
                  <>
                    <button
                      type="button"
                      className={`nara-mode-pill ${sendMode !== 'enqueue' ? 'active' : ''}`}
                      onClick={() => setSendMode('steer')}
                    >
                      {t('thread.modeSteer')}
                    </button>
                    <button
                      type="button"
                      className={`nara-mode-pill ${sendMode === 'enqueue' ? 'active' : ''}`}
                      onClick={() => setSendMode('enqueue')}
                    >
                      {t('thread.modeQueue')}
                    </button>
                  </>
                ) : (
                  <span className="nara-composer-hint">
                    {[activeThread.agentKind, activeThread.model].filter(Boolean).join(' · ') ||
                      t('thread.sendShortcutHint', { shortcut: shortcuts.sendMessage })}
                  </span>
                )}
              </div>

              <div className="nara-composer-right">
                {(inTurn ||
                  Boolean(inputProjection?.turnInProgress) ||
                  (inputProjection &&
                    !inputProjection.queuePaused &&
                    inputProjection.pendingQueue.length > 0)) && (
                  <button
                    type="button"
                    className="nara-stop-circle"
                    onClick={() =>
                      void onAbort().catch((err) =>
                        setSendError(err instanceof Error ? err.message : String(err)),
                      )
                    }
                    title={t('thread.stopTitle')}
                    aria-label={t('thread.stop')}
                  >
                    <Square size={12} fill="currentColor" />
                  </button>
                )}
                <button
                  type="button"
                  className="nara-send-circle"
                  onClick={() => void handleSubmit()}
                  disabled={!canSubmit}
                  title={sendButtonTitle}
                  aria-label={t('thread.send')}
                >
                  {sending ? (
                    <span className="nara-spin" aria-hidden="true">
                      <Loader2 size={14} />
                    </span>
                  ) : (
                    <ArrowUp size={15} />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <ImageLightbox target={lightboxImage} onClose={() => setLightboxImage(null)} />
    </>
  );
}
