import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
} from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Circle,
  File,
  FileText,
  Folder,
  FolderLock,
  HelpCircle,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Monitor,
  PenLine,
  Puzzle,
  Shield,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import {
  answerKey,
  buildAskUserQuestionDecision,
  buildPermissionDecision,
  buildPermissionReviewPresentation,
  buildPlanReviewDecision,
  buildPluginSetupCancelDecision,
  buildRemotePluginSetupPresentation,
  encodeMultiSelectAnswer,
  remoteInteractionHandling,
  sessionScopedPermissionSuggestions,
  type AskUserCardClassification,
  type InteractionRequestLike,
} from '@cindy/maker-shared/interaction';
import { useI18n, type MessageKey } from '../i18n';
import type {
  GhostGrantFileItem,
  InteractionQuestion,
  InteractionRequest,
  PendingInteractionEntry,
} from '../types';
import {
  stripRedundantQuestionPrefix,
  type TranscriptPlanReviewStatus,
} from '../transcriptModel';
import {
  askUserDraftStore,
  findNextUnaddressedIndex,
  getQuestionStepStatus,
  interactionSubmissionStore,
  parseRecommendedOption,
  planReviewDraftStore,
  splitOptionLabelLead,
  unwrapInteractionRequest,
} from '../interactionQuestionModel';
import { isImeComposing } from './ComposerPickers';
import {
  MarkdownProse,
  QuestionMarkdown,
  UserMessageMarkdown,
  type MarkdownMediaContext,
} from './MarkdownProse';

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

/** Renders lightweight inline `code` spans cleanly inside short question / label text. */
function InlineCodeText({ text }: { text: string }) {
  const segments = text.split(/(`[^`\n]+`)/g);
  if (segments.length === 1) return <>{text}</>;
  return (
    <>
      {segments.map((part, idx) =>
        part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
          <code key={idx} className="nara-icard-inline-code">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={idx}>{part}</span>
        ),
      )}
    </>
  );
}

function optionPreview(option: { preview?: unknown }): string | null {
  return typeof option.preview === 'string' && option.preview.trim() ? option.preview : null;
}

const PREVIEW_MARKDOWN_BLOCK_RE = /^ {0,3}(?:```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/;
const PREVIEW_INLINE_MARKDOWN_RE = /\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|`[^`]+`/;
const PREVIEW_ART_SCAN_MAX_LINES = 200;
const PREVIEW_ART_SCAN_MAX_LINE_CHARS = 400;

function isTableDelimiterRow(line: string): boolean {
  return /^[|:\- ]+$/.test(line) && line.includes('-') && line.includes('|');
}

function isPreviewArt(preview: string): boolean {
  const lines = preview.split('\n');
  if (lines.length < 2 || lines.length > PREVIEW_ART_SCAN_MAX_LINES) return false;
  let art = false;
  for (const line of lines) {
    if (line.length > PREVIEW_ART_SCAN_MAX_LINE_CHARS) return false;
    const trimmed = line.trim();
    if (
      PREVIEW_MARKDOWN_BLOCK_RE.test(line) ||
      isTableDelimiterRow(trimmed) ||
      PREVIEW_INLINE_MARKDOWN_RE.test(line)
    ) {
      return false;
    }
    if (/[\u2500-\u257f]/.test(line) || /^[+|].*[+|]$/.test(trimmed) || /^ {2,}\S/.test(line)) art = true;
  }
  return art;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(1)} GB`;
}

function isSafeImageDataUrl(url: string | undefined): url is string {
  return typeof url === 'string' && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(url);
}

function ownGet<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

const PLUGIN_SOURCE_ID_RE = /^[A-Za-z0-9_-]{22}$/;
const PLUGIN_SOURCE_REPO_RE =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){2,4}$/;
const PLUGIN_SOURCE_REF_RE = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

type VerifiedPluginMarketSource =
  | { kind: 'local'; sourceId: string }
  | { kind: 'git'; sourceId: string; repository: string; ref?: string };

function parseVerifiedPluginMarketSource(v: unknown): VerifiedPluginMarketSource | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  if (typeof obj.sourceId !== 'string' || !PLUGIN_SOURCE_ID_RE.test(obj.sourceId)) return null;
  if (obj.kind === 'local') {
    return Object.keys(obj).every((k) => k === 'kind' || k === 'sourceId')
      ? { kind: 'local', sourceId: obj.sourceId }
      : null;
  }
  if (
    obj.kind === 'git' &&
    typeof obj.repository === 'string' &&
    obj.repository.length <= 256 &&
    PLUGIN_SOURCE_REPO_RE.test(obj.repository) &&
    (obj.ref === undefined || (typeof obj.ref === 'string' && PLUGIN_SOURCE_REF_RE.test(obj.ref))) &&
    Object.keys(obj).every((k) => k === 'kind' || k === 'repository' || k === 'ref' || k === 'sourceId')
  ) {
    return {
      kind: 'git',
      sourceId: obj.sourceId,
      repository: obj.repository,
      ...(typeof obj.ref === 'string' ? { ref: obj.ref } : {}),
    };
  }
  return null;
}

function inspectPluginInstallConsent(req: InteractionRequest): {
  isPluginInstall: boolean;
  sourceUnverified: boolean;
  verifiedSource: VerifiedPluginMarketSource | null;
  sanitizedRequest: InteractionRequest;
} {
  if (req.toolName !== 'cindy.plugin.install') {
    return {
      isPluginInstall: false,
      sourceUnverified: false,
      verifiedSource: null,
      sanitizedRequest: req,
    };
  }
  const raw =
    req.input && typeof req.input === 'object' && !Array.isArray(req.input)
      ? (req.input as Record<string, unknown>)
      : {};
  const origin =
    raw.origin === 'market' ||
    raw.origin === 'custom-market' ||
    raw.origin === 'local-file' ||
    raw.origin === 'forge'
      ? raw.origin
      : undefined;
  const operation = raw.operation === 'install' || raw.operation === 'update' ? raw.operation : undefined;
  const purpose =
    raw.purpose === 'task-capability' || raw.purpose === 'ui-capability' ? raw.purpose : undefined;
  const verifiedSource =
    origin === 'custom-market' ? parseVerifiedPluginMarketSource(raw.source) : null;
  const sourceUnverified =
    (origin === 'custom-market' && !verifiedSource) ||
    (operation === 'install' && origin === undefined && purpose === undefined);

  const safe: Record<string, string> = {};
  for (const key of ['ghost_id', 'version', 'operation', 'origin'] as const) {
    if (typeof raw[key] === 'string') safe[key] = raw[key];
  }
  return {
    isPluginInstall: true,
    sourceUnverified,
    verifiedSource,
    sanitizedRequest: { ...req, input: safe },
  };
}

function ghostGrantLaneKey(lane: string | undefined): MessageKey {
  switch (lane) {
    case 'attachments':
      return 'thread.interaction.ghostGrantLane.attachments';
    case 'handoff':
      return 'thread.interaction.ghostGrantLane.handoff';
    case 'dir':
      return 'thread.interaction.ghostGrantLane.dir';
    case 'save_dir':
      return 'thread.interaction.ghostGrantLane.save_dir';
    case 'reveal_path':
      return 'thread.interaction.ghostGrantLane.reveal_path';
    case 'fs_write':
      return 'thread.interaction.ghostGrantLane.fs_write';
    case 'workspace':
      return 'thread.interaction.ghostGrantLane.workspace';
    case 'forge_source':
      return 'thread.interaction.ghostGrantLane.forge_source';
    case 'outside_workdir':
      return 'thread.interaction.ghostGrantLane.outside_workdir';
    default:
      return 'thread.interaction.ghostGrantLane.default';
  }
}

function normalizeQuestionKey(q: InteractionQuestion, idx: number): string {
  const fromShared = answerKey({
    ...(q.id ? { id: q.id } : {}),
    ...(q.header ? { header: q.header } : {}),
    question: q.question ?? '',
  });
  return fromShared || `q_${idx}`;
}

function isDistinctHeader(header: string | undefined, questionText: string): boolean {
  const h = header?.trim();
  if (!h) return false;
  const normalizedH = h.replace(/[`\s]/g, '').toLowerCase();
  const normalizedQ = questionText.replace(/[`\s]/g, '').toLowerCase();
  if (!normalizedH || normalizedH === normalizedQ) return false;
  if (normalizedQ.includes(normalizedH) && normalizedH.length > 16) return false;
  return true;
}

/**
 * Produces localized notification body copy for any pending interaction kind.
 */
export function formatInteractionNotificationSummary(
  request: InteractionRequest,
  tr: TranslateFn,
): string {
  if (request.kind === 'permission') {
    const tool = request.displayName || request.toolName || 'tool';
    const head = tr('thread.interaction.permissionTitle', { tool });
    const detail = request.description?.trim();
    return detail ? `${head} — ${detail.slice(0, 120)}` : head;
  }
  if (request.kind === 'plan_review') {
    return tr('thread.interaction.planTitle');
  }
  if (request.kind === 'ask_user_question') {
    const rawQ = request.questions?.find((q) => typeof q?.question === 'string' && q.question.trim())?.question;
    const firstQ = rawQ ? stripRedundantQuestionPrefix(rawQ) : '';
    return firstQ ? firstQ.slice(0, 140) : tr('thread.interaction.questionTitle');
  }
  if (request.kind === 'ghost_grant_confirm') {
    if (request.remoteConfirmSupported === true && request.ghostName) {
      return tr(
        request.lane === 'reveal_path'
          ? 'thread.interaction.ghostGrantRevealTitle'
          : 'thread.interaction.ghostGrantTitle',
        { name: request.ghostName },
      );
    }
    return tr('thread.interaction.ghostGrantDesktopTitle');
  }
  if (request.kind === 'rename_sessions_confirm') {
    return tr('thread.interaction.renameDesktopTitle');
  }
  if (request.kind === 'issue_confirm') {
    return request.remoteConfirmSupported === true
      ? tr('thread.interaction.issueTitle')
      : tr('thread.interaction.issueDesktopTitle');
  }
  if (request.kind === 'plugin_setup') {
    const name = request.ghost?.name?.trim();
    return name
      ? tr('thread.interaction.pluginSetupTitle', { name })
      : tr('thread.interaction.pluginSetupFallbackTitle');
  }
  if (request.kind === 'input_handoff') {
    return tr('thread.interaction.inputHandoffTitle');
  }
  return tr('notifications.interactionBody');
}

export interface InteractionQueueMeta {
  index: number;
  total: number;
  onSelect: (index: number) => void;
}

function CardShell({
  tone = 'neutral',
  icon,
  title,
  titleMeta,
  badge,
  badgeTone = 'muted',
  headerAction,
  queueMeta,
  onCollapse,
  cardRef,
  askWizard,
  busy,
  error,
  children,
  footer,
}: {
  tone?: 'neutral' | 'caution' | 'danger' | 'desktop';
  icon: ReactNode;
  title: ReactNode;
  titleMeta?: ReactNode;
  badge?: ReactNode;
  badgeTone?: 'muted' | 'danger' | 'accent';
  headerAction?: ReactNode;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  cardRef?: Ref<HTMLDivElement>;
  askWizard?: boolean;
  busy?: boolean;
  error?: string | null;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div
      ref={cardRef}
      tabIndex={askWizard ? -1 : undefined}
      className={`nara-icard is-tone-${tone}`}
      data-composer-busy={busy ? 'true' : undefined}
      data-ask-wizard={askWizard ? 'true' : undefined}
      role="region"
    >
      <div className="nara-icard-header">
        <div className="nara-icard-header-main">
          <span className={`nara-icard-icon is-tone-${tone}`} aria-hidden="true">
            {icon}
          </span>
          <span className="nara-icard-title">{title}</span>
          {titleMeta}
        </div>
        <div className="nara-icard-header-right">
          {badge && <span className={`nara-icard-badge is-${badgeTone}`}>{badge}</span>}
          {headerAction}
          {queueMeta && queueMeta.total > 1 && (
            <div className="nara-icard-queue-switch">
              <button
                type="button"
                className="nara-icard-icon-btn is-compact"
                disabled={queueMeta.index <= 0}
                title={t('thread.interaction.prevPending')}
                aria-label={t('thread.interaction.prevPending')}
                onClick={() => queueMeta.onSelect(Math.max(0, queueMeta.index - 1))}
              >
                <ChevronLeft size={13} />
              </button>
              <span className="nara-icard-queue-count">
                {queueMeta.index + 1}/{queueMeta.total}
              </span>
              <button
                type="button"
                className="nara-icard-icon-btn is-compact"
                disabled={queueMeta.index >= queueMeta.total - 1}
                title={t('thread.interaction.nextPending')}
                aria-label={t('thread.interaction.nextPending')}
                onClick={() => queueMeta.onSelect(Math.min(queueMeta.total - 1, queueMeta.index + 1))}
              >
                <ChevronRight size={13} />
              </button>
            </div>
          )}
          {onCollapse && (
            <button
              type="button"
              className="nara-icard-icon-btn"
              title={t('thread.interaction.collapse')}
              aria-label={t('thread.interaction.collapse')}
              onClick={onCollapse}
            >
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      </div>

      {children && <div className="nara-icard-body">{children}</div>}

      {error && (
        <div className="nara-icard-error" role="alert">
          <AlertCircle size={13} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {footer && <div className="nara-icard-footer">{footer}</div>}
    </div>
  );
}

function DesktopOnlyCard({
  icon,
  title,
  body,
  badge,
  queueMeta,
  onCollapse,
  footer,
  error,
  busy,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  badge: string;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  footer?: ReactNode;
  error?: string | null;
  busy?: boolean;
}) {
  return (
    <CardShell
      tone="desktop"
      icon={icon}
      title={title}
      badge={badge}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={busy}
      error={error}
      footer={footer}
    >
      <div className="nara-icard-desktop-row">
        <span className="nara-icard-live-dot" aria-hidden="true" />
        <span className="nara-icard-desc">{body}</span>
      </div>
    </CardShell>
  );
}

function PermissionInteractionCard({
  req,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const pluginInstall = useMemo(() => inspectPluginInstallConsent(req), [req]);
  const safeReq = pluginInstall.sanitizedRequest;
  const [armedHighRisk, setArmedHighRisk] = useState(false);
  const [showRawDetails, setShowRawDetails] = useState(false);

  useEffect(() => {
    setArmedHighRisk(false);
    setShowRawDetails(false);
  }, [req.requestId]);

  const sharedInput = useMemo<InteractionRequestLike>(
    () => ({
      ...safeReq,
      suggestions: safeReq.suggestions ?? safeReq.permissionSuggestions,
    }),
    [safeReq],
  );
  const presentation = useMemo(() => buildPermissionReviewPresentation(sharedInput), [sharedInput]);
  const sessionSuggestions = useMemo(
    () => sessionScopedPermissionSuggestions(sharedInput.suggestions),
    [sharedInput.suggestions],
  );
  const isHighRisk = Boolean(presentation.riskSummary);
  const canAlwaysAllow =
    !pluginInstall.isPluginInstall && sessionSuggestions.length > 0 && !isHighRisk;
  const canAllow = !pluginInstall.sourceUnverified;
  const toolLabel = safeReq.displayName || safeReq.toolName || 'Tool';
  const verifiedSourceLabel = pluginInstall.verifiedSource
    ? pluginInstall.verifiedSource.kind === 'local'
      ? t('thread.interaction.installSourceLocal')
      : pluginInstall.verifiedSource.ref
        ? `${pluginInstall.verifiedSource.repository} (${pluginInstall.verifiedSource.ref})`
        : pluginInstall.verifiedSource.repository
    : null;
  const rawInputJson = useMemo(() => {
    if (safeReq.input === undefined || safeReq.input === null) return null;
    if (typeof safeReq.input === 'object' && Object.keys(safeReq.input as Record<string, unknown>).length === 0) {
      return null;
    }
    try {
      const formatted = JSON.stringify(safeReq.input, null, 2);
      return formatted !== presentation.code ? formatted : null;
    } catch {
      return null;
    }
  }, [safeReq.input, presentation.code]);

  const handleAllow = () => {
    if (!canAllow) return;
    if (isHighRisk && !armedHighRisk) {
      setArmedHighRisk(true);
      return;
    }
    void onSubmit(buildPermissionDecision('allow'));
  };

  return (
    <CardShell
      tone={isHighRisk ? 'danger' : 'caution'}
      icon={isHighRisk ? <ShieldAlert size={14} /> : <Shield size={14} />}
      title={t('thread.interaction.permissionTitle', { tool: toolLabel })}
      badge={isHighRisk ? t('thread.interaction.highRisk') : t('thread.interaction.permissionEyebrow')}
      badgeTone={isHighRisk ? 'danger' : 'muted'}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting || armedHighRisk}
      error={error}
      footer={
        <>
          <button
            type="button"
            className="nara-icard-btn is-ghost-danger"
            disabled={submitting}
            onClick={() =>
              void onSubmit(buildPermissionDecision('deny', { reason: 'Denied from Nara' }))
            }
          >
            {t('thread.interaction.deny')}
          </button>
          {canAllow && (
            <div className="nara-icard-footer-actions">
              {canAlwaysAllow && (
                <button
                  type="button"
                  className="nara-icard-btn is-secondary"
                  disabled={submitting}
                  onClick={() =>
                    void onSubmit(
                      buildPermissionDecision('allow', { permissionUpdates: sessionSuggestions }),
                    )
                  }
                >
                  {t('thread.interaction.alwaysAllow')}
                </button>
              )}
              <button
                type="button"
                className={`nara-icard-btn ${armedHighRisk ? 'is-danger-solid' : 'is-primary'}`}
                disabled={submitting}
                onClick={handleAllow}
              >
                {submitting && <Loader2 size={13} className="nara-spin" aria-hidden="true" />}
                <span>
                  {armedHighRisk
                    ? t('thread.interaction.allowConfirm')
                    : t('thread.interaction.allow')}
                </span>
              </button>
            </div>
          )}
        </>
      }
    >
      {presentation.sourceDescription && (
        <p className="nara-icard-source">{presentation.sourceDescription}</p>
      )}
      {presentation.description && (
        <p className="nara-icard-desc">{presentation.description}</p>
      )}
      {verifiedSourceLabel && (
        <p className="nara-icard-desc">
          {t('thread.interaction.installSourceLabel', { source: verifiedSourceLabel })}
        </p>
      )}
      {pluginInstall.sourceUnverified && (
        <div className="nara-icard-callout is-danger">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{t('thread.interaction.installSourceUnverified')}</span>
        </div>
      )}
      {presentation.autoReviewReason && (
        <p className="nara-icard-desc">{presentation.autoReviewReason}</p>
      )}
      {isHighRisk && (
        <div className="nara-icard-callout is-danger">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{t('thread.interaction.highRiskHint')}</span>
        </div>
      )}
      {presentation.code && <pre className="nara-icard-code">{presentation.code}</pre>}
      {rawInputJson && (
        <div className="nara-icard-disclosure">
          <button
            type="button"
            className="nara-icard-disclosure-trigger"
            aria-expanded={showRawDetails}
            onClick={() => setShowRawDetails((v) => !v)}
          >
            {showRawDetails ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t('thread.interaction.details')}</span>
          </button>
          {showRawDetails && <pre className="nara-icard-code is-secondary">{rawInputJson}</pre>}
        </div>
      )}
    </CardShell>
  );
}

function setOwnKey<T>(prev: Record<string, T>, key: string, value: T): Record<string, T> {
  const next = Object.create(null) as Record<string, T>;
  for (const [k, v] of Object.entries(prev)) {
    next[k] = v;
  }
  next[key] = value;
  return next;
}

const SINGLE_SELECT_ADVANCE_DELAY_MS = 180;
const STEP_DOT_INLINE_MAX = 6;

function OptionLabelText({
  text,
  hasDescription,
}: {
  text: string;
  hasDescription: boolean;
}) {
  const split = hasDescription ? null : splitOptionLabelLead(text);
  if (!split) {
    return <InlineCodeText text={text} />;
  }
  return (
    <>
      <span className="nara-icard-option-lead">
        <InlineCodeText text={split.lead} />
      </span>
      <InlineCodeText text={split.rest} />
    </>
  );
}

function AskUserInteractionCard({
  req,
  threadId,
  submitting,
  error,
  queueMeta,
  mediaContext,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  threadId?: string;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  mediaContext?: MarkdownMediaContext;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const questions = useMemo(
    () => (Array.isArray(req.questions) ? req.questions : []),
    [req.questions],
  );
  const totalQuestions = questions.length;
  const questionKeys = useMemo(
    () => questions.map((q, idx) => normalizeQuestionKey(q, idx)),
    [questions],
  );

  const initialDraft = useMemo(
    () => (threadId ? askUserDraftStore.get(threadId, req.requestId) : null),
    // Hydrate only when switching thread/request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadId, req.requestId],
  );

  const [currentIndex, setCurrentIndex] = useState<number>(() =>
    initialDraft && totalQuestions > 0
      ? Math.min(Math.max(0, initialDraft.currentIndex), totalQuestions - 1)
      : 0,
  );
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string[]>>(
    () => initialDraft?.selectedOptions ?? (Object.create(null) as Record<string, string[]>),
  );
  const [customTexts, setCustomTexts] = useState<Record<string, string>>(
    () => initialDraft?.customTexts ?? (Object.create(null) as Record<string, string>),
  );
  const [skippedKeys, setSkippedKeys] = useState<Set<string>>(
    () => new Set(initialDraft?.skippedKeys ?? []),
  );
  const [slideDirection, setSlideDirection] = useState<'forward' | 'backward' | null>(null);
  const [stepRenderSeq, setStepRenderSeq] = useState(0);
  const [customFocused, setCustomFocused] = useState(false);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const customInputRef = useRef<HTMLInputElement | null>(null);
  const openTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const advanceTimerRef = useRef<number | null>(null);
  const resolvedRef = useRef(false);
  const restoreFocusRef = useRef(false);

  const cancelPendingAdvance = useCallback(() => {
    if (advanceTimerRef.current !== null) {
      window.clearTimeout(advanceTimerRef.current);
      advanceTimerRef.current = null;
    }
  }, []);

  useEffect(() => cancelPendingAdvance, [cancelPendingAdvance]);

  useEffect(() => {
    cancelPendingAdvance();
    resolvedRef.current = false;
    const restored = threadId ? askUserDraftStore.get(threadId, req.requestId) : null;
    setCurrentIndex(
      restored && totalQuestions > 0
        ? Math.min(Math.max(0, restored.currentIndex), totalQuestions - 1)
        : 0,
    );
    setSelectedOptions(
      restored?.selectedOptions ?? (Object.create(null) as Record<string, string[]>),
    );
    setCustomTexts(restored?.customTexts ?? (Object.create(null) as Record<string, string>));
    setSkippedKeys(new Set(restored?.skippedKeys ?? []));
    setSlideDirection(null);
    setCustomFocused(false);
  }, [req.requestId, threadId, totalQuestions, cancelPendingAdvance]);

  useEffect(() => {
    if (totalQuestions > 0 && currentIndex >= totalQuestions) {
      setCurrentIndex(totalQuestions - 1);
    }
  }, [currentIndex, totalQuestions]);

  // Persist draft in memory while navigating across threads/tabs or collapsing.
  // Cleared only once submission resolves successfully so failed submits keep latest edits.
  useEffect(() => {
    if (!threadId || resolvedRef.current) return;
    askUserDraftStore.set(threadId, req.requestId, {
      currentIndex,
      selectedOptions,
      customTexts,
      skippedKeys: [...skippedKeys],
    });
  }, [threadId, req.requestId, currentIndex, selectedOptions, customTexts, skippedKeys]);

  const computeAnswers = useCallback(
    (
      nextSelected: Record<string, string[]>,
      nextCustom: Record<string, string>,
    ): Record<string, string> => {
      const out = Object.create(null) as Record<string, string>;
      questions.forEach((q, idx) => {
        const key = questionKeys[idx]!;
        const picked = ownGet(nextSelected, key) ?? [];
        const custom = (ownGet(nextCustom, key) ?? '').trim();
        if (q.multiSelect) {
          const encoded = encodeMultiSelectAnswer(
            Array.isArray(q.options) ? q.options : [],
            new Set(picked),
            custom,
          );
          if (encoded !== '[]') {
            out[key] = encoded;
          }
        } else if (custom) {
          out[key] = custom;
        } else if (picked[0]) {
          out[key] = picked[0];
        }
      });
      return out;
    },
    [questions, questionKeys],
  );

  const builtAnswers = useMemo(
    () => computeAnswers(selectedOptions, customTexts),
    [computeAnswers, selectedOptions, customTexts],
  );

  const answeredKeySet = useMemo(() => new Set(Object.keys(builtAnswers)), [builtAnswers]);
  const hasAnyAnswer = answeredKeySet.size > 0;
  const hasDraft =
    submitting ||
    hasAnyAnswer ||
    skippedKeys.size > 0 ||
    Object.values(selectedOptions).some((list) => list.length > 0) ||
    Object.values(customTexts).some((value) => value.trim().length > 0);

  const safeIndex = totalQuestions > 0 ? Math.min(currentIndex, totalQuestions - 1) : 0;
  const currentQ = questions[safeIndex];
  const currentKey = questionKeys[safeIndex] ?? `q_${safeIndex}`;
  const currentOptions = useMemo(
    () => (Array.isArray(currentQ?.options) ? currentQ.options : []),
    [currentQ],
  );
  const currentIsMulti = currentQ?.multiSelect === true;
  const currentPicked = ownGet(selectedOptions, currentKey) ?? [];
  const currentCustomVal = ownGet(customTexts, currentKey) ?? '';
  const currentHasAnswer = answeredKeySet.has(currentKey);
  const currentIsSkipped = skippedKeys.has(currentKey);
  const otherUnaddressed = findNextUnaddressedIndex(
    questionKeys,
    answeredKeySet,
    skippedKeys,
    safeIndex,
  );
  const isFinalStep = totalQuestions <= 1 || otherUnaddressed === -1;

  // Auto-resize open-ended textarea when its content changes.
  useEffect(() => {
    const el = openTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [currentCustomVal, safeIndex, currentOptions.length]);

  // Restore focus inside the new step when navigation unmounted a focused control.
  useEffect(() => {
    if (!restoreFocusRef.current) return;
    restoreFocusRef.current = false;
    const cardEl = cardRef.current;
    if (!cardEl) return;
    const target =
      cardEl.querySelector<HTMLElement>(
        '.nara-icard-step-stage [role="radio"][aria-checked="true"], .nara-icard-step-stage [role="checkbox"][aria-checked="true"], .nara-icard-step-stage [role="radio"], .nara-icard-step-stage [role="checkbox"], .nara-icard-step-stage textarea, .nara-icard-step-stage input',
      ) ?? cardEl;
    target.focus();
  }, [safeIndex, stepRenderSeq]);

  const goToIndex = useCallback(
    (targetIdx: number, direction?: 'forward' | 'backward') => {
      cancelPendingAdvance();
      if (targetIdx < 0 || targetIdx >= totalQuestions || targetIdx === safeIndex) return;
      const active = document.activeElement;
      if (active && cardRef.current?.contains(active)) {
        restoreFocusRef.current = true;
      }
      setSlideDirection(direction ?? (targetIdx > safeIndex ? 'forward' : 'backward'));
      setStepRenderSeq((n) => n + 1);
      setCustomFocused(false);
      setCurrentIndex(targetIdx);
    },
    [cancelPendingAdvance, safeIndex, totalQuestions],
  );

  const submitDecision = useCallback(
    (answersToSend: Record<string, string>, skippedToSend: ReadonlySet<string>) => {
      cancelPendingAdvance();
      const skippedList = [...skippedToSend].filter((k) => !Object.prototype.hasOwnProperty.call(answersToSend, k));
      const decision = buildAskUserQuestionDecision(
        answersToSend,
        skippedList.length > 0 ? { skippedKeys: skippedList } : undefined,
      );
      void onSubmit(decision).then(
        (ok) => {
          if (ok) {
            resolvedRef.current = true;
            if (threadId) askUserDraftStore.delete(threadId, req.requestId);
          }
        },
        () => undefined,
      );
    },
    [cancelPendingAdvance, onSubmit, req.requestId, threadId],
  );

  const handleSubmit = useCallback(() => {
    if (submitting || !hasAnyAnswer) return;
    submitDecision(builtAnswers, skippedKeys);
  }, [builtAnswers, hasAnyAnswer, skippedKeys, submitDecision, submitting]);

  const handlePrimaryAction = useCallback(() => {
    if (submitting) return;
    if (!isFinalStep) {
      if (!currentHasAnswer && !currentIsSkipped) return;
      goToIndex(otherUnaddressed, 'forward');
      return;
    }
    if (!hasAnyAnswer || (!currentHasAnswer && !currentIsSkipped)) return;
    handleSubmit();
  }, [
    currentHasAnswer,
    currentIsSkipped,
    goToIndex,
    handleSubmit,
    hasAnyAnswer,
    isFinalStep,
    otherUnaddressed,
    submitting,
  ]);

  const handleSkipCurrent = useCallback(() => {
    if (submitting || totalQuestions === 0) return;
    cancelPendingAdvance();
    const nextSelected = setOwnKey(selectedOptions, currentKey, []);
    const nextCustom = setOwnKey(customTexts, currentKey, '');
    const nextSkipped = new Set(skippedKeys);
    nextSkipped.add(currentKey);
    const nextAnswers = computeAnswers(nextSelected, nextCustom);
    const nextAnsweredSet = new Set(Object.keys(nextAnswers));

    setSelectedOptions(nextSelected);
    setCustomTexts(nextCustom);
    setSkippedKeys(nextSkipped);

    const nextUnaddressed = findNextUnaddressedIndex(
      questionKeys,
      nextAnsweredSet,
      nextSkipped,
      safeIndex,
    );
    if (nextUnaddressed !== -1) {
      goToIndex(nextUnaddressed, 'forward');
    } else {
      submitDecision(nextAnswers, nextSkipped);
    }
  }, [
    cancelPendingAdvance,
    computeAnswers,
    currentKey,
    customTexts,
    goToIndex,
    questionKeys,
    safeIndex,
    selectedOptions,
    skippedKeys,
    submitDecision,
    submitting,
    totalQuestions,
  ]);

  const handleOptionClick = useCallback(
    (label: string) => {
      if (submitting) return;
      cancelPendingAdvance();

      if (currentIsMulti) {
        setSelectedOptions((prev) => {
          const current = ownGet(prev, currentKey) ?? [];
          const nextList = current.includes(label)
            ? current.filter((item) => item !== label)
            : [...current, label];
          return setOwnKey(prev, currentKey, nextList);
        });
        setSkippedKeys((prev) => {
          if (!prev.has(currentKey)) return prev;
          const next = new Set(prev);
          next.delete(currentKey);
          return next;
        });
        return;
      }

      const wasSelected = !currentCustomVal.trim() && currentPicked[0] === label;
      if (wasSelected) {
        setSelectedOptions((prev) => setOwnKey(prev, currentKey, []));
        return;
      }

      const nextSelected = setOwnKey(selectedOptions, currentKey, [label]);
      const nextCustom = ownGet(customTexts, currentKey)
        ? setOwnKey(customTexts, currentKey, '')
        : customTexts;
      const nextSkipped = new Set(skippedKeys);
      nextSkipped.delete(currentKey);

      setSelectedOptions(nextSelected);
      if (nextCustom !== customTexts) setCustomTexts(nextCustom);
      if (skippedKeys.has(currentKey)) setSkippedKeys(nextSkipped);

      const nextAnswers = computeAnswers(nextSelected, nextCustom);
      const nextAnsweredSet = new Set(Object.keys(nextAnswers));
      const nextUnaddressed = findNextUnaddressedIndex(
        questionKeys,
        nextAnsweredSet,
        nextSkipped,
        safeIndex,
      );
      if (nextUnaddressed !== -1) {
        advanceTimerRef.current = window.setTimeout(() => {
          advanceTimerRef.current = null;
          goToIndex(nextUnaddressed, 'forward');
        }, SINGLE_SELECT_ADVANCE_DELAY_MS);
      }
    },
    [
      cancelPendingAdvance,
      computeAnswers,
      currentCustomVal,
      currentIsMulti,
      currentKey,
      currentPicked,
      customTexts,
      goToIndex,
      questionKeys,
      safeIndex,
      selectedOptions,
      skippedKeys,
      submitting,
    ],
  );

  const handleCustomChange = useCallback(
    (nextValue: string) => {
      cancelPendingAdvance();
      setCustomTexts((prev) => setOwnKey(prev, currentKey, nextValue));
      if (!currentIsMulti && nextValue.trim()) {
        setSelectedOptions((prev) =>
          ownGet(prev, currentKey)?.length ? setOwnKey(prev, currentKey, []) : prev,
        );
      }
      if (nextValue.trim() && skippedKeys.has(currentKey)) {
        setSkippedKeys((prev) => {
          const next = new Set(prev);
          next.delete(currentKey);
          return next;
        });
      }
    },
    [cancelPendingAdvance, currentIsMulti, currentKey, skippedKeys],
  );

  // Keyboard flow scoped strictly to this visible, owning interaction card so
  // concurrent Lead + Orca worker wizards or hidden tabs never steal shortcuts.
  useEffect(() => {
    if (submitting || totalQuestions === 0) return;

    const isCardVisible = (el: HTMLElement): boolean => {
      if (!el.isConnected) return false;
      if (el.closest('[hidden], [aria-hidden="true"], [inert]')) return false;
      let node: HTMLElement | null = el;
      while (node) {
        if (
          node.style.display === 'none' ||
          node.style.visibility === 'hidden' ||
          (node as HTMLElement & { inert?: boolean }).inert === true
        ) {
          return false;
        }
        node = node.parentElement;
      }
      return true;
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.altKey || isImeComposing(e)) return;
      if (
        e.target instanceof Element &&
        e.target.closest('.nara-icard-option-preview, .nara-icard-qtext a, .nara-icard-qtext button')
      ) {
        return;
      }
      if (document.querySelector('.nara-modal-backdrop, .nara-file-preview-backdrop, .nara-lightbox-backdrop')) return;
      const cardEl = cardRef.current;
      if (!cardEl || !isCardVisible(cardEl)) return;

      const active = document.activeElement as HTMLElement | null;
      const activeCard = active?.closest('.nara-icard') ?? null;
      // Never handle keys when another interaction card holds focus.
      if (activeCard && activeCard !== cardEl) return;

      const isEditable =
        active !== null &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT' ||
          active.isContentEditable);

      if (isEditable) {
        if (cardEl.contains(active)) {
          if (e.key === 'Escape') {
            e.preventDefault();
            active.blur();
          } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
            if (currentHasAnswer || currentIsSkipped) {
              if (!isFinalStep || hasAnyAnswer) {
                e.preventDefault();
                handlePrimaryAction();
              }
            }
          }
        }
        return;
      }

      // Respect focus ownership outside this card even when only one wizard exists:
      // unrelated interactive controls (e.g. Lead toolbar buttons while a Worker
      // wizard is open) take precedence over bare card shortcuts.
      if (!activeCard) {
        const isUnfocusedBody =
          active === null || active === document.body || active === document.documentElement;
        if (!isUnfocusedBody) {
          const isInteractiveControl = Boolean(
            active.closest(
              'button, a[href], summary, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="listbox"], [role="combobox"], [role="switch"]',
            ),
          );
          if (isInteractiveControl) return;
        }
        const visibleWizards = [
          ...document.querySelectorAll<HTMLElement>('.nara-icard[data-ask-wizard="true"]'),
        ].filter(isCardVisible);
        const paneSelector = '.nara-orca-worker-pane, .nara-thread-panel, .nara-sidebar, header';
        const activePane = !isUnfocusedBody ? active?.closest(paneSelector) ?? null : null;
        const cardPane = cardEl.closest(paneSelector);
        if (activePane && cardPane && activePane !== cardPane) return;
        if (visibleWizards.length > 1) {
          if (!activePane || activePane !== cardPane) return;
          const paneWizards = visibleWizards.filter((w) => activePane.contains(w));
          if (paneWizards.length !== 1 || paneWizards[0] !== cardEl) return;
        }
      }

      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        if ((currentHasAnswer || currentIsSkipped) && (!isFinalStep || hasAnyAnswer)) {
          e.preventDefault();
          handlePrimaryAction();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey) return;

      if (e.key >= '1' && e.key <= '9' && currentOptions.length > 0) {
        const num = Number(e.key);
        if (num <= currentOptions.length) {
          e.preventDefault();
          handleOptionClick(currentOptions[num - 1]!.label);
          return;
        }
        if (num === currentOptions.length + 1) {
          e.preventDefault();
          customInputRef.current?.focus();
          return;
        }
      }

      if (totalQuestions > 1 && e.key === 'ArrowLeft' && safeIndex > 0) {
        e.preventDefault();
        goToIndex(safeIndex - 1, 'backward');
        return;
      }
      if (totalQuestions > 1 && e.key === 'ArrowRight' && safeIndex < totalQuestions - 1) {
        e.preventDefault();
        goToIndex(safeIndex + 1, 'forward');
        return;
      }
      if (
        e.key === 'Enter' &&
        active?.tagName !== 'BUTTON' &&
        active?.tagName !== 'A' &&
        (currentHasAnswer || currentIsSkipped)
      ) {
        if (!isFinalStep || hasAnyAnswer) {
          e.preventDefault();
          handlePrimaryAction();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    currentHasAnswer,
    currentIsSkipped,
    currentOptions,
    goToIndex,
    handleOptionClick,
    handlePrimaryAction,
    handleSubmit,
    hasAnyAnswer,
    isFinalStep,
    safeIndex,
    submitting,
    totalQuestions,
  ]);

  if (!currentQ) return null;

  const cleanedQuestion = stripRedundantQuestionPrefix(
    currentQ.question || currentQ.header || currentKey,
  );
  const distinctHeader = isDistinctHeader(currentQ.header, cleanedQuestion)
    ? currentQ.header!.trim()
    : null;
  const headerTitle = distinctHeader || t('thread.interaction.questionTitle');
  const customActive = currentCustomVal.trim().length > 0;
  const primaryDisabled =
    submitting ||
    (!isFinalStep
      ? !currentHasAnswer && !currentIsSkipped
      : !hasAnyAnswer || (!currentHasAnswer && !currentIsSkipped));

  const stepperHeader =
    totalQuestions > 1 ? (
      <div className="nara-icard-stepper">
        {totalQuestions <= STEP_DOT_INLINE_MAX && (
          <div
            className="nara-icard-step-track"
            role="tablist"
            aria-label={t('thread.interaction.questionStepsAria')}
          >
            {questions.map((q, idx) => {
              const key = questionKeys[idx]!;
              const status = getQuestionStepStatus(key, answeredKeySet, skippedKeys);
              const isCurrent = idx === safeIndex;
              const qSummary = stripRedundantQuestionPrefix(q.header || q.question || key);
              const statusLabel =
                status === 'answered'
                  ? t('thread.interaction.status.answered')
                  : status === 'skipped'
                    ? t('thread.interaction.status.skipped')
                    : t('thread.interaction.status.unanswered');
              const rawAns = ownGet(builtAnswers, key);
              const ansPreview = rawAns
                ? parseRecommendedOption(rawAns).displayLabel.slice(0, 48)
                : '';
              const tip = `${idx + 1}/${totalQuestions} · ${qSummary.slice(0, 60)} (${ansPreview || statusLabel})`;
              return (
                <button
                  key={`${key}-${idx}`}
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  aria-label={t('thread.interaction.questionStepLabel', {
                    current: idx + 1,
                    total: totalQuestions,
                  })}
                  title={tip}
                  disabled={submitting}
                  className={`nara-icard-step-seg is-${status} ${isCurrent ? 'is-current' : ''}`}
                  onClick={() => goToIndex(idx)}
                />
              );
            })}
          </div>
        )}
        <span
          className="nara-icard-step-counter"
          aria-live="polite"
          aria-label={t('thread.interaction.questionStepLabel', {
            current: safeIndex + 1,
            total: totalQuestions,
          })}
        >
          {safeIndex + 1}/{totalQuestions}
        </span>
        <div className="nara-icard-step-nav">
          <button
            type="button"
            className="nara-icard-icon-btn is-compact"
            disabled={submitting || safeIndex <= 0}
            title={t('thread.interaction.prevQuestion')}
            aria-label={t('thread.interaction.prevQuestion')}
            onClick={() => goToIndex(safeIndex - 1, 'backward')}
          >
            <ChevronLeft size={13} />
          </button>
          <button
            type="button"
            className="nara-icard-icon-btn is-compact"
            disabled={submitting || safeIndex >= totalQuestions - 1}
            title={t('thread.interaction.nextQuestion')}
            aria-label={t('thread.interaction.nextQuestion')}
            onClick={() => goToIndex(safeIndex + 1, 'forward')}
          >
            <ChevronRight size={13} />
          </button>
        </div>
      </div>
    ) : undefined;

  return (
    <CardShell
      cardRef={cardRef}
      askWizard
      tone="neutral"
      icon={<HelpCircle size={14} />}
      title={headerTitle}
      titleMeta={
        currentIsMulti ? (
          <span className="nara-icard-qhint-pill">
            {t('thread.interaction.multiSelectHint')}
          </span>
        ) : undefined
      }
      headerAction={stepperHeader}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={hasDraft}
      error={error}
      footer={
        <>
          <button
            type="button"
            className="nara-icard-btn is-ghost"
            disabled={submitting}
            onClick={handleSkipCurrent}
          >
            {t('thread.interaction.skipQuestion')}
          </button>
          <button
            type="button"
            className="nara-icard-btn is-primary"
            disabled={primaryDisabled}
            onClick={handlePrimaryAction}
          >
            {submitting && <Loader2 size={13} className="nara-spin" aria-hidden="true" />}
            <span>
              {isFinalStep
                ? t('thread.interaction.submitAnswer')
                : t('thread.interaction.nextQuestion')}
            </span>
            {!isFinalStep && !submitting && <ChevronRight size={14} aria-hidden="true" />}
          </button>
        </>
      }
    >
      <div
        key={`${req.requestId}-${safeIndex}-${stepRenderSeq}`}
        className={`nara-icard-step-stage ${
          slideDirection === 'forward'
            ? 'is-slide-forward'
            : slideDirection === 'backward'
              ? 'is-slide-backward'
              : ''
        }`}
      >
        <div className="nara-icard-qblock">
          <div className="nara-icard-qtext">
            <QuestionMarkdown text={cleanedQuestion} mediaContext={mediaContext} />
          </div>

          {currentOptions.length > 0 ? (
            <div
              className="nara-icard-options"
              role={currentIsMulti ? 'group' : 'radiogroup'}
              aria-label={cleanedQuestion}
            >
              {currentOptions.map((opt) => {
                const selected = currentIsMulti
                  ? currentPicked.includes(opt.label)
                  : !customActive && currentPicked[0] === opt.label;
                const { displayLabel, recommended } = parseRecommendedOption(
                  opt.label,
                  opt.recommended,
                );
                const preview = optionPreview(opt);
                return (
                  <Fragment key={opt.label}>
                    <button
                      type="button"
                      role={currentIsMulti ? 'checkbox' : 'radio'}
                      aria-checked={selected}
                      disabled={submitting}
                      className={`nara-icard-option ${selected ? 'is-selected' : ''} ${
                        recommended ? 'is-recommended' : ''
                      }`}
                      onClick={() => handleOptionClick(opt.label)}
                    >
                      <span
                        className={`nara-icard-indicator ${
                          currentIsMulti ? 'is-checkbox' : 'is-radio'
                        } ${selected ? 'is-selected' : ''}`}
                        aria-hidden="true"
                      >
                        {selected &&
                          (currentIsMulti ? (
                            <Check size={10} strokeWidth={2.75} />
                          ) : (
                            <span className="nara-icard-radio-dot" />
                          ))}
                      </span>
                      <span className="nara-icard-option-copy">
                        <span className="nara-icard-option-label">
                          <OptionLabelText
                            text={displayLabel}
                            hasDescription={Boolean(opt.description)}
                          />
                        </span>
                        {opt.description && (
                          <span className="nara-icard-option-desc">{opt.description}</span>
                        )}
                      </span>
                      {recommended && (
                        <span
                          className="nara-icard-rec-mark"
                          title={t('thread.interaction.recommended')}
                          aria-label={t('thread.interaction.recommended')}
                        >
                          <Sparkles size={13} aria-hidden="true" />
                        </span>
                      )}
                    </button>
                    {preview && (
                      <div className="nara-icard-option-preview" tabIndex={0}>
                        {isPreviewArt(preview) ? (
                          <pre className="nara-icard-option-preview-text">{preview}</pre>
                        ) : (
                          <MarkdownProse text={preview} mediaContext={mediaContext} />
                        )}
                      </div>
                    )}
                  </Fragment>
                );
              })}

              <div
                className={`nara-icard-option is-custom ${customActive ? 'is-selected' : ''} ${
                  customFocused ? 'is-focused' : ''
                }`}
                onClick={() => customInputRef.current?.focus()}
              >
                {customActive ? (
                  <span
                    className={`nara-icard-indicator ${
                      currentIsMulti ? 'is-checkbox' : 'is-radio'
                    } is-selected`}
                    aria-hidden="true"
                  >
                    {currentIsMulti ? (
                      <Check size={10} strokeWidth={2.75} />
                    ) : (
                      <span className="nara-icard-radio-dot" />
                    )}
                  </span>
                ) : (
                  <span className="nara-icard-custom-icon" aria-hidden="true">
                    <PenLine size={13} />
                  </span>
                )}
                <input
                  ref={customInputRef}
                  type="text"
                  className="nara-icard-custom-input"
                  disabled={submitting}
                  placeholder={t('thread.interaction.answerPlaceholder')}
                  value={currentCustomVal}
                  onFocus={() => setCustomFocused(true)}
                  onBlur={() => setCustomFocused(false)}
                  onChange={(e) => handleCustomChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !isImeComposing(e)) {
                      if (currentHasAnswer && !submitting) {
                        e.preventDefault();
                        handlePrimaryAction();
                      }
                    }
                  }}
                />
              </div>
            </div>
          ) : (
            <textarea
              ref={openTextareaRef}
              rows={2}
              className="nara-icard-textarea"
              disabled={submitting}
              placeholder={t('thread.interaction.answerOnlyPlaceholder')}
              value={currentCustomVal}
              onChange={(e) => handleCustomChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isImeComposing(e)) {
                  if (e.metaKey || e.ctrlKey) {
                    if ((currentHasAnswer || currentIsSkipped) && (!isFinalStep || hasAnyAnswer) && !submitting) {
                      e.preventDefault();
                      handlePrimaryAction();
                    }
                    return;
                  }
                  if (!e.shiftKey && currentHasAnswer && !submitting) {
                    e.preventDefault();
                    handlePrimaryAction();
                  }
                }
              }}
            />
          )}
        </div>
      </div>
    </CardShell>
  );
}

function PlanReviewInteractionCard({
  req,
  threadId,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  threadId?: string;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const initialDraft = useMemo(
    () => (threadId ? planReviewDraftStore.get(threadId, req.requestId) : null),
    // Hydrate only when switching thread/request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [threadId, req.requestId],
  );
  const [expanded, setExpanded] = useState(() => initialDraft?.expanded ?? false);
  const [requestingChanges, setRequestingChanges] = useState(
    () => initialDraft?.requestingChanges ?? false,
  );
  const [feedback, setFeedback] = useState(() => initialDraft?.feedback ?? '');
  const resolvedRef = useRef(false);

  useEffect(() => {
    resolvedRef.current = false;
    const restored = threadId ? planReviewDraftStore.get(threadId, req.requestId) : null;
    setExpanded(restored?.expanded ?? false);
    setRequestingChanges(restored?.requestingChanges ?? false);
    setFeedback(restored?.feedback ?? '');
  }, [req.requestId, threadId]);

  useEffect(() => {
    if (!threadId || resolvedRef.current) return;
    planReviewDraftStore.set(threadId, req.requestId, {
      expanded,
      requestingChanges,
      feedback,
    });
  }, [threadId, req.requestId, expanded, requestingChanges, feedback]);

  const submitPlanDecision = useCallback(
    (decision: unknown) => {
      void onSubmit(decision).then((ok) => {
        if (ok) {
          resolvedRef.current = true;
          if (threadId) planReviewDraftStore.delete(threadId, req.requestId);
        }
      });
    },
    [onSubmit, req.requestId, threadId],
  );

  const plan = req.plan ?? '';
  const shortPath = req.planFilePath
    ? req.planFilePath.split(/[\\/]/).filter(Boolean).pop() ?? req.planFilePath
    : null;

  return (
    <CardShell
      tone="neutral"
      icon={<FileText size={14} />}
      title={t('thread.interaction.planTitle')}
      badge={shortPath ?? undefined}
      headerAction={
        plan.length > 320 ? (
          <button
            type="button"
            className="nara-icard-icon-btn"
            title={expanded ? t('thread.interaction.collapse') : t('thread.interaction.expand')}
            aria-label={expanded ? t('thread.interaction.collapse') : t('thread.interaction.expand')}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        ) : undefined
      }
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting || feedback.trim().length > 0}
      error={error}
      footer={
        requestingChanges ? (
          <>
            <button
              type="button"
              className="nara-icard-btn is-ghost"
              disabled={submitting}
              onClick={() => {
                setRequestingChanges(false);
                setFeedback('');
              }}
            >
              {t('thread.interaction.cancel')}
            </button>
            <button
              type="button"
              className="nara-icard-btn is-primary"
              disabled={submitting || !feedback.trim()}
              onClick={() => submitPlanDecision(buildPlanReviewDecision(false, plan, feedback))}
            >
              {submitting && <Loader2 size={13} className="nara-spin" aria-hidden="true" />}
              <span>{t('thread.interaction.sendFeedback')}</span>
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="nara-icard-btn is-ghost-danger"
              disabled={submitting}
              onClick={() =>
                submitPlanDecision(buildPlanReviewDecision(false, plan, 'Rejected from Nara'))
              }
            >
              {t('thread.interaction.deny')}
            </button>
            <div className="nara-icard-footer-actions">
              <button
                type="button"
                className="nara-icard-btn is-secondary"
                disabled={submitting}
                onClick={() => setRequestingChanges(true)}
              >
                {t('thread.interaction.requestChanges')}
              </button>
              <button
                type="button"
                className="nara-icard-btn is-primary"
                disabled={submitting}
                onClick={() => submitPlanDecision(buildPlanReviewDecision(true, plan))}
              >
                {submitting && <Loader2 size={13} className="nara-spin" aria-hidden="true" />}
                <span>{t('thread.interaction.approvePlan')}</span>
              </button>
            </div>
          </>
        )
      }
    >
      {plan && (
        <div className={`nara-icard-plan ${expanded ? 'is-expanded' : ''}`}>
          <MarkdownProse text={plan} />
        </div>
      )}
      {requestingChanges && (
        <textarea
          className="nara-icard-textarea"
          rows={2}
          disabled={submitting}
          placeholder={t('thread.interaction.planFeedbackPlaceholder')}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
        />
      )}
    </CardShell>
  );
}

function GhostGrantInteractionCard({
  req,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const [allowDirs, setAllowDirs] = useState(false);

  useEffect(() => {
    setAllowDirs(false);
  }, [req.requestId]);

  const items: GhostGrantFileItem[] = Array.isArray(req.items) ? req.items : [];
  const canConfirmRemotely = req.remoteConfirmSupported === true && items.length > 0;

  if (!canConfirmRemotely) {
    return (
      <DesktopOnlyCard
        icon={<FolderLock size={14} />}
        title={t('thread.interaction.ghostGrantDesktopTitle')}
        body={t('thread.interaction.desktopOnlyBody')}
        badge={t('thread.interaction.desktopOnlyBadge')}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        busy={submitting}
        error={error}
      />
    );
  }

  const ghostName = req.ghostName?.trim() || req.ghostId?.trim() || 'Plugin';
  const titleKey: MessageKey =
    req.lane === 'reveal_path'
      ? 'thread.interaction.ghostGrantRevealTitle'
      : 'thread.interaction.ghostGrantTitle';
  const countBadge =
    items.length === 1
      ? t('thread.interaction.ghostGrantItemSingle')
      : t('thread.interaction.ghostGrantItemCount', { count: items.length });

  return (
    <CardShell
      tone="caution"
      icon={<FolderLock size={14} />}
      title={t(titleKey, { name: ghostName })}
      badge={countBadge}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
      footer={
        <>
          <button
            type="button"
            className="nara-icard-btn is-ghost-danger"
            disabled={submitting}
            onClick={() => void onSubmit({ kind: 'ghost_grant_confirm', confirmed: false })}
          >
            {t('thread.interaction.deny')}
          </button>
          <button
            type="button"
            className="nara-icard-btn is-primary"
            disabled={submitting}
            onClick={() =>
              void onSubmit({
                kind: 'ghost_grant_confirm',
                confirmed: true,
                ...(allowDirs ? { allowDirs: true } : {}),
              })
            }
          >
            {submitting && <Loader2 size={13} className="nara-spin" aria-hidden="true" />}
            <span>{t('thread.interaction.allow')}</span>
          </button>
        </>
      }
    >
      <p className="nara-icard-desc">{t(ghostGrantLaneKey(req.lane))}</p>

      <div className="nara-icard-file-list">
        {items.map((item, idx) => {
          const sizeLabel = formatByteSize(item.size);
          const metaParts = [
            item.isDirectory && typeof item.fileCount === 'number'
              ? t('thread.interaction.fileCount', { count: item.fileCount })
              : null,
            sizeLabel || null,
          ].filter(Boolean);
          return (
            <div key={`${item.absPath}-${idx}`} className="nara-icard-file-row">
              {isSafeImageDataUrl(item.previewDataUrl) ? (
                <img
                  src={item.previewDataUrl}
                  alt={item.name}
                  className="nara-icard-file-thumb"
                />
              ) : (
                <span className="nara-icard-file-icon" aria-hidden="true">
                  {item.isDirectory ? <Folder size={14} /> : <File size={14} />}
                </span>
              )}
              <div className="nara-icard-file-info">
                <div className="nara-icard-file-top">
                  <span className="nara-icard-file-name">{item.name}</span>
                  {metaParts.length > 0 && (
                    <span className="nara-icard-file-meta">{metaParts.join(' · ')}</span>
                  )}
                </div>
                <div className="nara-icard-file-path" title={item.absPath}>
                  {item.absPath}
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {req.lane === 'attachments' && (
        <label className="nara-icard-checkbox-row">
          <input
            type="checkbox"
            checked={allowDirs}
            disabled={submitting}
            onChange={(e) => setAllowDirs(e.target.checked)}
          />
          <span>{t('thread.interaction.ghostGrantAllowDirs')}</span>
        </label>
      )}
    </CardShell>
  );
}

function IssueConfirmInteractionCard({
  submitting,
  error,
  queueMeta,
  onCollapse,
}: {
  req: InteractionRequest;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  return (
    <DesktopOnlyCard
      icon={<MessageSquare size={14} />}
      title={t('thread.interaction.issueDesktopTitle')}
      body={t('thread.interaction.desktopOnlyBody')}
      badge={t('thread.interaction.desktopOnlyBadge')}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
    />
  );
}

function PluginSetupInteractionCard({
  req,
  submitting,
  error,
  queueMeta,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  onCollapse?: () => void;
  onSubmit: (decision: unknown) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const sharedReq = req as unknown as InteractionRequestLike;
  const presentation = useMemo(() => buildRemotePluginSetupPresentation(sharedReq), [sharedReq]);
  const cancelDecision = useMemo(
    () =>
      remoteInteractionHandling({ request: sharedReq }) === 'cancel-only'
        ? buildPluginSetupCancelDecision(sharedReq)
        : null,
    [sharedReq],
  );
  const title = presentation.ghostName
    ? t('thread.interaction.pluginSetupTitle', { name: presentation.ghostName })
    : t('thread.interaction.pluginSetupFallbackTitle');
  const allSteps = presentation.groups.flatMap((group) => group.steps);

  return (
    <CardShell
      tone="desktop"
      icon={<Puzzle size={14} />}
      title={title}
      badge={t('thread.interaction.desktopOnlyBadge')}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
      footer={
        cancelDecision ? (
          <button
            type="button"
            className="nara-icard-btn is-secondary"
            disabled={submitting}
            onClick={() => void onSubmit(cancelDecision)}
          >
            {submitting && <Loader2 size={13} className="nara-spin" aria-hidden="true" />}
            <span>{t('thread.interaction.cancelRequest')}</span>
          </button>
        ) : undefined
      }
    >
      <p className="nara-icard-desc">
        {presentation.intro || t('thread.interaction.pluginSetupHint')}
      </p>
      {allSteps.length > 0 && (
        <div className="nara-icard-steps">
          {allSteps.map((step) => {
            const done = step.phase === 'satisfied';
            const running = step.phase === 'action_running' || step.phase === 'waiting_external';
            const failed = step.phase === 'failed';
            return (
              <div key={step.id} className={`nara-icard-step ${done ? 'is-done' : ''}`}>
                <span className="nara-icard-step-icon" aria-hidden="true">
                  {done ? (
                    <Check size={12} />
                  ) : running ? (
                    <Loader2 size={12} className="nara-spin" />
                  ) : failed ? (
                    <AlertCircle size={12} />
                  ) : (
                    <Circle size={10} />
                  )}
                </span>
                <span className="nara-icard-step-title">{step.title}</span>
              </div>
            );
          })}
        </div>
      )}
    </CardShell>
  );
}

export function InteractionCard({
  entry,
  threadId,
  queueMeta,
  mediaContext,
  onCollapse,
  onResolve,
}: {
  entry: PendingInteractionEntry;
  threadId?: string;
  queueMeta?: InteractionQueueMeta;
  mediaContext?: MarkdownMediaContext;
  onCollapse?: () => void;
  onResolve: (requestId: string, decision: unknown) => Promise<void>;
}) {
  const { t } = useI18n();
  const req = (entry.request ?? entry) as InteractionRequest;
  const requestId = req?.requestId ?? '';
  const submissionKey = interactionSubmissionStore.makeKey(threadId, requestId);
  const submissionState = useSyncExternalStore(
    useCallback(
      (listener) =>
        requestId ? interactionSubmissionStore.subscribe(submissionKey, listener) : () => undefined,
      [requestId, submissionKey],
    ),
    () => interactionSubmissionStore.get(submissionKey),
  );
  const { submitting, error } = submissionState;

  if (!requestId) return null;

  const submit = async (decision: unknown): Promise<boolean> => {
    if (interactionSubmissionStore.get(submissionKey).submitting) return false;
    interactionSubmissionStore.set(submissionKey, { submitting: true, error: null });
    try {
      await onResolve(requestId, decision);
      interactionSubmissionStore.delete(submissionKey);
      return true;
    } catch {
      interactionSubmissionStore.set(submissionKey, {
        submitting: false,
        error: t('thread.interaction.submitFailed'),
      });
      return false;
    }
  };

  if (req.kind === 'permission') {
    return (
      <PermissionInteractionCard
        req={req}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'ask_user_question' && Array.isArray(req.questions)) {
    return (
      <AskUserInteractionCard
        req={req}
        threadId={threadId}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        mediaContext={mediaContext}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'plan_review') {
    return (
      <PlanReviewInteractionCard
        req={req}
        threadId={threadId}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'ghost_grant_confirm') {
    return (
      <GhostGrantInteractionCard
        req={req}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'issue_confirm') {
    return (
      <IssueConfirmInteractionCard
        req={req}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'plugin_setup') {
    return (
      <PluginSetupInteractionCard
        req={req}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  const desktopTitle =
    req.kind === 'rename_sessions_confirm'
      ? t('thread.interaction.renameDesktopTitle')
      : req.kind === 'input_handoff'
        ? t('thread.interaction.inputHandoffTitle')
        : t('thread.interaction.genericTitle');

  return (
    <DesktopOnlyCard
      icon={<Monitor size={14} />}
      title={desktopTitle}
      body={t('thread.interaction.desktopOnlyBody')}
      badge={t('thread.interaction.desktopOnlyBadge')}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy={submitting}
      error={error}
    />
  );
}

/**
 * Single-line compact bar shown when the user collapses an actionable interaction
 * card to inspect transcript context or access the composer / Stop button.
 */
function hasCachedDraftForEntry(
  threadId: string | undefined,
  entry: PendingInteractionEntry,
): boolean {
  const req = unwrapInteractionRequest(entry);
  if (!req) return false;
  if (interactionSubmissionStore.get(interactionSubmissionStore.makeKey(threadId, req.requestId)).submitting) {
    return true;
  }
  if (!threadId) return false;
  if (req.kind === 'ask_user_question') {
    const draft = askUserDraftStore.get(threadId, req.requestId);
    if (!draft) return false;
    return (
      draft.skippedKeys.length > 0 ||
      Object.values(draft.selectedOptions).some((list) => list.length > 0) ||
      Object.values(draft.customTexts).some((text) => text.trim().length > 0)
    );
  }
  if (req.kind === 'plan_review') {
    const draft = planReviewDraftStore.get(threadId, req.requestId);
    return Boolean(draft && draft.feedback.trim().length > 0);
  }
  return false;
}

export function CollapsedInteractionBar({
  entry,
  threadId,
  pendingEntries,
  pendingCount = 1,
  onExpand,
}: {
  entry: PendingInteractionEntry;
  threadId?: string;
  pendingEntries?: readonly PendingInteractionEntry[];
  pendingCount?: number;
  onExpand: () => void;
}) {
  const { t } = useI18n();
  const req = unwrapInteractionRequest(entry);
  if (!req) return null;

  const entriesToCheck = pendingEntries && pendingEntries.length > 0 ? pendingEntries : [entry];
  const hasAnyDraft = entriesToCheck.some((item) => hasCachedDraftForEntry(threadId, item));

  let icon: ReactNode = <HelpCircle size={14} />;
  let tone: 'neutral' | 'caution' = 'neutral';
  let label = t('thread.interaction.genericTitle');
  let meta: string | null = null;
  let summary = '';

  if (req.kind === 'ask_user_question') {
    icon = <HelpCircle size={14} />;
    label = t('thread.interaction.questionTitle');
    const questions = Array.isArray(req.questions) ? req.questions : [];
    const draft = threadId ? askUserDraftStore.get(threadId, req.requestId) : null;
    const activeIdx =
      draft && questions.length > 0
        ? Math.min(Math.max(0, draft.currentIndex), questions.length - 1)
        : 0;
    if (questions.length > 1) {
      meta = `${activeIdx + 1}/${questions.length}`;
    }
    const q = questions[activeIdx];
    summary = q ? stripRedundantQuestionPrefix(q.question || q.header || '') : '';
  } else if (req.kind === 'permission') {
    icon = <Shield size={14} />;
    tone = 'caution';
    const tool = req.displayName || req.toolName || 'Tool';
    label = t('thread.interaction.permissionTitle', { tool });
    summary = req.description?.trim() ?? '';
  } else if (req.kind === 'plan_review') {
    icon = <FileText size={14} />;
    label = t('thread.interaction.planTitle');
    summary = req.planFilePath
      ? req.planFilePath.split(/[\\/]/).filter(Boolean).pop() ?? req.planFilePath
      : '';
  } else if (req.kind === 'ghost_grant_confirm') {
    icon = <FolderLock size={14} />;
    tone = 'caution';
    const name = req.ghostName?.trim() || req.ghostId?.trim() || 'Plugin';
    label = t(
      req.lane === 'reveal_path'
        ? 'thread.interaction.ghostGrantRevealTitle'
        : 'thread.interaction.ghostGrantTitle',
      { name },
    );
  }

  return (
    <button
      type="button"
      className={`nara-icard-mini is-tone-${tone}`}
      data-composer-busy={hasAnyDraft ? 'true' : undefined}
      onClick={onExpand}
      title={t('thread.interaction.expand')}
      aria-label={t('thread.interaction.expand')}
    >
      <span className={`nara-icard-icon is-tone-${tone}`} aria-hidden="true">
        {icon}
      </span>
      <span className="nara-icard-mini-label">{label}</span>
      {meta && <span className="nara-icard-mini-meta">{meta}</span>}
      {summary && <span className="nara-icard-mini-summary">{summary}</span>}
      <span className="nara-icard-mini-right">
        {pendingCount > 1 && <span className="nara-icard-badge is-muted">+{pendingCount - 1}</span>}
        <ChevronUp size={14} aria-hidden="true" />
      </span>
    </button>
  );
}

function askStatusKey(status: AskUserCardClassification['kind']): MessageKey {
  switch (status) {
    case 'answered':
    case 'partial':
      return 'thread.interaction.status.answered';
    case 'skipped':
      return 'thread.interaction.status.skipped';
    case 'withdrawn':
      return 'thread.interaction.status.withdrawn';
    default:
      return 'thread.interaction.status.unanswered';
  }
}

function planStatusKey(status: TranscriptPlanReviewStatus): MessageKey {
  switch (status) {
    case 'approved':
      return 'thread.interaction.status.approved';
    case 'revised':
      return 'thread.interaction.status.revised';
    case 'cancelled':
      return 'thread.interaction.status.cancelled';
    case 'pending':
      return 'thread.interaction.status.pending';
    default:
      return 'thread.interaction.status.expired';
  }
}

/**
 * Quiet inline transcript card for settled / historical `ask_user` rows.
 */
export function TranscriptAskUserCard({
  classification,
  attachments,
  mediaContext,
}: {
  classification: AskUserCardClassification;
  attachments?: ReactNode;
  mediaContext?: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const isAnswered =
    classification.kind === 'answered' || classification.kind === 'partial';

  return (
    <div className="nara-tcard">
      <div className="nara-tcard-header">
        <span className="nara-tcard-eyebrow">
          <HelpCircle size={13} aria-hidden="true" />
          <span>{t('thread.interaction.questionTitle')}</span>
        </span>
        <span className={`nara-tcard-status ${isAnswered ? 'is-positive' : ''}`}>
          {t(askStatusKey(classification.kind))}
        </span>
      </div>
      <div className="nara-tcard-list">
        {classification.items.map((item, idx) => {
          const questionText = stripRedundantQuestionPrefix(item.question.question);
          return (
            <div key={item.key || `ask-${idx}`} className="nara-tcard-qa">
              {questionText && (
                <div className="nara-tcard-question">
                  <QuestionMarkdown text={questionText} mediaContext={mediaContext} />
                </div>
              )}
              {item.status === 'answered' && item.answerItems.length > 0 ? (
                <div className="nara-tcard-answers">
                  {item.answerItems.map((ans, aIdx) => {
                    const matchedOption =
                      Array.isArray(item.question.options) &&
                      item.question.options.some((opt) => opt.label === ans);
                    return (
                      <div key={aIdx} className="nara-tcard-answer-chip">
                        <Check size={11} aria-hidden="true" />
                        <div className="nara-tcard-answer-text">
                          <UserMessageMarkdown
                            text={matchedOption ? parseRecommendedOption(ans).displayLabel : ans}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="nara-tcard-muted">
                  {item.status === 'skipped'
                    ? t('thread.interaction.status.skipped')
                    : item.status === 'withdrawn'
                      ? classification.withdrawalReason
                        ? `${t('thread.interaction.status.withdrawn')} · ${classification.withdrawalReason}`
                        : t('thread.interaction.status.withdrawn')
                      : t('thread.interaction.status.unanswered')}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {attachments}
    </div>
  );
}

/**
 * Quiet inline transcript card for settled / historical `plan_review` rows.
 */
export function TranscriptPlanReviewCard({
  status,
  plan,
  planFilePath,
  feedback,
}: {
  status: TranscriptPlanReviewStatus;
  plan: string;
  planFilePath?: string;
  feedback?: string;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const shortPath = planFilePath
    ? planFilePath.split(/[\\/]/).filter(Boolean).pop() ?? planFilePath
    : null;

  return (
    <div className="nara-tcard">
      <div className="nara-tcard-header">
        <span className="nara-tcard-eyebrow">
          <FileText size={13} aria-hidden="true" />
          <span>{t('thread.interaction.planTitle')}</span>
          {shortPath && <span className="nara-tcard-path">{shortPath}</span>}
        </span>
        <div className="nara-tcard-header-right">
          <span className={`nara-tcard-status ${status === 'approved' ? 'is-positive' : ''}`}>
            {t(planStatusKey(status))}
          </span>
          {plan && (
            <button
              type="button"
              className="nara-tcard-toggle"
              aria-expanded={expanded}
              aria-label={expanded ? t('thread.interaction.collapse') : t('thread.interaction.expand')}
              title={expanded ? t('thread.interaction.collapse') : t('thread.interaction.expand')}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </button>
          )}
        </div>
      </div>
      {feedback && <p className="nara-tcard-feedback">{feedback}</p>}
      {expanded && plan && (
        <div className="nara-tcard-plan">
          <MarkdownProse text={plan} />
        </div>
      )}
    </div>
  );
}
