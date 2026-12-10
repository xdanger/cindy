import { useCallback, useSyncExternalStore } from 'react';
import { Monitor } from 'lucide-react';
import { useI18n } from '../i18n';
import { interactionSubmissionStore } from '../interactionQuestionModel';
import type { InteractionRequest, PendingInteractionEntry } from '../types';
import type { MarkdownMediaContext } from './MarkdownProse';
import { AskUserInteractionCard } from './interactions/AskUserInteractionCard';
import { DesktopOnlyCard } from './interactions/CardShell';
import {
  GhostGrantInteractionCard,
  IssueConfirmInteractionCard,
  PluginSetupInteractionCard,
} from './interactions/GhostAndPluginCards';
import type { InteractionQueueMeta } from './interactions/helpers';
import { PermissionInteractionCard } from './interactions/PermissionInteractionCard';
import { PlanReviewInteractionCard } from './interactions/PlanReviewInteractionCard';

export { CollapsedInteractionBar } from './interactions/CollapsedInteractionBar';
export {
  formatInteractionNotificationSummary,
  type InteractionQueueMeta,
} from './interactions/helpers';
export {
  TranscriptAskUserCard,
  TranscriptPlanReviewCard,
} from './interactions/TranscriptInteractionCards';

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
