import { useCallback, useSyncExternalStore } from 'react';
import { Monitor } from 'lucide-react';
import { useI18n } from '../i18n';
import { interactionSubmissionStore } from '../interactionQuestionModel';
import type { WebPluginAuthIdentity } from '../net/pluginOauthClient';
import type { InteractionRequest, PendingInteractionEntry } from '../types';
import { withdrawnQuestionStore } from '../withdrawnQuestionStore';
import type { MarkdownMediaContext } from './MarkdownProse';
import { AskUserInteractionCard } from './interactions/AskUserInteractionCard';
import { DesktopOnlyCard } from './interactions/CardShell';
import { GhostGrantInteractionCard } from './interactions/GhostAndPluginCards';
import { InputHandoffInteractionCard } from './interactions/InputHandoffInteractionCard';
import { IssueConfirmInteractionCard } from './interactions/IssueConfirmInteractionCard';
import { PluginSetupInteractionCard } from './interactions/PluginSetupInteractionCard';
import type { InteractionQueueMeta } from './interactions/helpers';
import { PermissionInteractionCard } from './interactions/PermissionInteractionCard';
import { PlanReviewInteractionCard } from './interactions/PlanReviewInteractionCard';
import { WithdrawnQuestionCard } from './interactions/WithdrawnQuestionCard';

export { CollapsedInteractionBar } from './interactions/CollapsedInteractionBar';
export {
  formatInteractionNotificationSummary,
  type InteractionQueueMeta,
} from './interactions/helpers';
export {
  TranscriptAskUserCard,
  TranscriptInputHandoffRecordRow,
  TranscriptPlanReviewCard,
} from './interactions/TranscriptInteractionCards';

export function InteractionCard({
  entry,
  threadId,
  executorId,
  executorOnline = true,
  active = true,
  authIdentity,
  pluginOauthInvoke,
  onOpenRemoteDesktop,
  onOpenHandoffLiveView,
  queueMeta,
  mediaContext,
  onCollapse,
  onResolve,
}: {
  entry: PendingInteractionEntry;
  threadId?: string;
  executorId?: string;
  executorOnline?: boolean;
  active?: boolean;
  authIdentity?: WebPluginAuthIdentity | null;
  pluginOauthInvoke?: (deviceId: string, raw: unknown) => Promise<unknown>;
  onOpenRemoteDesktop?: () => void;
  onOpenHandoffLiveView?: (requestId: string, title?: string) => void;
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

  const track = async (send: () => Promise<void>): Promise<boolean> => {
    if (interactionSubmissionStore.get(submissionKey).submitting) return false;
    interactionSubmissionStore.set(submissionKey, { submitting: true, error: null });
    try {
      await send();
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
  const submit = (decision: unknown) => track(() => onResolve(requestId, decision));

  if (threadId && typeof req.withdrawalReason === 'string') {
    return (
      <WithdrawnQuestionCard
        entry={entry}
        threadId={threadId}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        mediaContext={mediaContext}
        onCollapse={onCollapse}
        onSubmit={track}
        onDiscard={() => {
          interactionSubmissionStore.delete(submissionKey);
          withdrawnQuestionStore.release(threadId, requestId);
        }}
      />
    );
  }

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
        persistId={entry.persistId ?? req.persistId}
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
        threadId={threadId}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'input_handoff') {
    return (
      <InputHandoffInteractionCard
        req={req}
        executorId={executorId}
        executorOnline={executorOnline}
        active={active}
        authIdentity={authIdentity}
        pluginOauthInvoke={pluginOauthInvoke}
        onOpenHandoffLiveView={onOpenHandoffLiveView}
        submitting={submitting}
        error={error}
        queueMeta={queueMeta}
        onCollapse={onCollapse}
        onBackgroundAction={(decision) => {
          void onResolve(requestId, decision).catch(() => undefined);
        }}
        onSubmit={submit}
      />
    );
  }

  if (req.kind === 'plugin_setup') {
    return (
      <PluginSetupInteractionCard
        req={req}
        executorId={executorId}
        executorOnline={executorOnline}
        active={active}
        authIdentity={authIdentity}
        pluginOauthInvoke={pluginOauthInvoke}
        onOpenRemoteDesktop={onOpenRemoteDesktop}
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
      : req.kind === 'mcp_setup'
        ? t('thread.interaction.mcpSetupDesktopTitle')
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
