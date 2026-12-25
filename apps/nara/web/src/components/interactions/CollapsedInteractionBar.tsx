import type { ReactNode } from 'react';
import {
  ChevronUp,
  FileText,
  FolderLock,
  Globe2,
  HelpCircle,
  KeyRound,
  Monitor,
  Puzzle,
  Shield,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  askUserDraftStore,
  interactionSubmissionStore,
  issueConfirmDraftStore,
  planReviewDraftStore,
  unwrapInteractionRequest,
} from '../../interactionQuestionModel';
import { stripRedundantQuestionPrefix } from '../../transcriptModel';
import type { PendingInteractionEntry } from '../../types';
import { shortPlanFilePath } from './helpers';

function hasCachedDraftForEntry(
  threadId: string | undefined,
  entry: PendingInteractionEntry,
): boolean {
  const req = unwrapInteractionRequest(entry);
  if (!req) return false;
  if (interactionSubmissionStore.get(interactionSubmissionStore.makeKey(threadId, req.requestId)).submitting) {
    return true;
  }
  if (typeof req.withdrawalReason === 'string') return true;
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
  if (req.kind === 'issue_confirm') {
    return issueConfirmDraftStore.get(threadId, req.requestId) !== null;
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
    label = t(
      typeof req.withdrawalReason === 'string'
        ? 'thread.interaction.questionWithdrawn'
        : 'thread.interaction.questionTitle',
    );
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
    summary = shortPlanFilePath(req.planFilePath) ?? '';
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
  } else if (req.kind === 'issue_confirm') {
    icon = <Globe2 size={14} />;
    label =
      req.remoteConfirmSupported === true
        ? t('thread.interaction.issueTitle')
        : t('thread.interaction.issueDesktopTitle');
    summary = req.draft?.title?.trim() ?? '';
  } else if (req.kind === 'input_handoff') {
    icon = <KeyRound size={14} />;
    label = req.purpose?.trim() || t('thread.interaction.inputHandoffTitle');
    summary = req.source?.origin || req.source?.app || '';
  } else if (req.kind === 'plugin_setup') {
    icon = <Puzzle size={14} />;
    const name = req.ghost?.name?.trim();
    label = name
      ? t('thread.interaction.pluginSetupTitle', { name })
      : t('thread.interaction.pluginSetupFallbackTitle');
    summary = req.intro?.trim() ?? '';
  } else if (req.kind === 'rename_sessions_confirm') {
    icon = <Monitor size={14} />;
    label = t('thread.interaction.renameDesktopTitle');
  } else if (req.kind === 'mcp_setup') {
    icon = <Monitor size={14} />;
    label = t('thread.interaction.mcpSetupDesktopTitle');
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
