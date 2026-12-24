import { useState } from 'react';
import {
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleMinus,
  Play,
  RotateCcw,
  SkipForward,
  Square,
  X,
} from 'lucide-react';
import type {
  BotGroupMemberView,
  BotGroupPlanStepView,
  BotGroupPlanView,
} from '@cindy/maker-shared/botGroupChat';
import {
  canSkipBotGroupPlanStep,
  chatGroupHumanDisplayName,
} from '@cindy/maker-shared/botGroupPresentation';
import { useI18n } from '../../i18n';
import { BotIdentityAvatar } from '../BuddyAvatar';

function StepStatusIcon({
  step,
  isProposed,
}: {
  step: BotGroupPlanStepView;
  isProposed: boolean;
}) {
  if (step.status === 'done') {
    return <CircleCheck size={14} className="nara-bg-step-icon is-done" aria-hidden="true" />;
  }
  if (step.status === 'running') {
    return <span className="nara-bg-live-dot" aria-hidden="true" />;
  }
  if (step.status === 'failed') {
    return <CircleAlert size={14} className="nara-bg-step-icon is-failed" aria-hidden="true" />;
  }
  if (step.status === 'skipped') {
    return <CircleMinus size={14} className="nara-bg-step-icon is-skipped" aria-hidden="true" />;
  }
  if (isProposed) {
    return <span className="nara-bg-step-num">{step.position}</span>;
  }
  return <CircleDashed size={14} className="nara-bg-step-icon is-pending" aria-hidden="true" />;
}

export function BotGroupPlanCard({
  plan,
  members,
  executorId,
  hostOnline,
  canExecute,
  busyAction,
  onStart,
  onDismiss,
  onSetAutoContinue,
  onSkipStep,
}: {
  plan: BotGroupPlanView;
  members: readonly BotGroupMemberView[];
  executorId: string | null;
  hostOnline: boolean;
  canExecute: boolean;
  busyAction: string | null;
  onStart: (planId: string) => void;
  onDismiss: (planId: string) => void;
  onSetAutoContinue: (planId: string, next: boolean) => void;
  onSkipStep: (planId: string, position: number, executionId?: string) => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const memberById = new Map(members.map((member) => [member.botId, member]));
  const isTalk = plan.kind === 'talk';
  const isProposed = plan.status === 'proposed';
  const isBusy = busyAction !== null;

  const visibleSteps =
    isTalk && !expanded && plan.steps.length > 4 ? plan.steps.slice(0, 4) : plan.steps;
  const hiddenCount = plan.steps.length - visibleSteps.length;

  const statusNote =
    plan.status === 'done'
      ? t('botGroup.plan.done')
      : plan.status === 'stopped'
        ? t('botGroup.plan.stopped')
        : plan.status === 'dismissed'
          ? t('botGroup.plan.dismissed')
          : plan.status === 'superseded'
            ? t('botGroup.plan.superseded')
            : null;

  return (
    <div className={`nara-bg-plan-card ${isTalk ? 'is-talk' : ''}`}>
      <div className="nara-bg-plan-head">
        <span className="nara-bg-plan-title">
          {isTalk
            ? t('botGroup.plan.talkTitle')
            : t('botGroup.plan.intro', { count: plan.steps.length })}
        </span>
        {statusNote && <span className={`nara-bg-plan-status is-${plan.status}`}>{statusNote}</span>}
      </div>
      <div className="nara-bg-plan-steps">
        {visibleSteps.map((step) => {
          const member = memberById.get(step.botId);
          const botName = (member && chatGroupHumanDisplayName(member)) || step.botName || step.botId;
          const canSkip = canExecute && canSkipBotGroupPlanStep(plan, step);
          return (
            <div key={step.position} className={`nara-bg-plan-step is-${step.status}`}>
              <span className="nara-bg-plan-step-mark">
                <StepStatusIcon step={step} isProposed={isProposed} />
              </span>
              <BotIdentityAvatar
                identity={{
                  name: botName,
                  avatar: member?.avatar,
                  avatarUrl: member?.avatarUrl,
                  avatarColor: member?.avatarColor,
                  executorId: member?.homeDeviceId || executorId,
                  executorOnline: hostOnline,
                }}
                size={20}
              />
              <div className="nara-bg-plan-step-body">
                <span className="nara-bg-plan-step-bot">{botName}</span>
                {step.task && <span className="nara-bg-plan-step-task">{step.task}</span>}
              </div>
              {canSkip && (
                <button
                  type="button"
                  className="nara-bg-btn-quiet nara-bg-btn-xs"
                  disabled={isBusy}
                  onClick={() => onSkipStep(plan.id, step.position, step.executionId)}
                  title={t('botGroup.plan.skip')}
                >
                  <SkipForward size={12} />
                  <span>{t('botGroup.plan.skip')}</span>
                </button>
              )}
            </div>
          );
        })}
      </div>
      {hiddenCount > 0 && (
        <button
          type="button"
          className="nara-bg-plan-more"
          onClick={() => setExpanded(true)}
        >
          +{hiddenCount}
        </button>
      )}
      {canExecute &&
        ((isProposed && plan.canManage !== false) ||
          (plan.canSetAutoContinue === true &&
            (plan.status === 'proposed' ||
              plan.status === 'running' ||
              plan.status === 'waiting'))) && (
          <div className="nara-bg-plan-footer">
            {isProposed && plan.canManage !== false && (
              <div className="nara-bg-plan-actions">
                <button
                  type="button"
                  className="nara-bg-btn-primary"
                  disabled={isBusy}
                  onClick={() => onStart(plan.id)}
                >
                  <Play size={12} />
                  <span>{t('botGroup.plan.start')}</span>
                </button>
                <button
                  type="button"
                  className="nara-bg-btn-quiet"
                  disabled={isBusy}
                  onClick={() => onDismiss(plan.id)}
                >
                  <X size={12} />
                  <span>{t('botGroup.plan.dismiss')}</span>
                </button>
              </div>
            )}
            {plan.canSetAutoContinue === true &&
              (plan.status === 'proposed' ||
                plan.status === 'running' ||
                plan.status === 'waiting') && (
                <label className="nara-bg-autocontinue-toggle">
                  <input
                    type="checkbox"
                    checked={plan.autoContinue === true}
                    disabled={isBusy}
                    onChange={(e) => onSetAutoContinue(plan.id, e.target.checked)}
                  />
                  <span>{t('botGroup.plan.autoContinue')}</span>
                </label>
              )}
          </div>
        )}
    </div>
  );
}

export function BotGroupPlanFollowUpRow({
  plan,
  canExecute,
  busyAction,
  onContinue,
  onRetry,
  onStop,
}: {
  plan: BotGroupPlanView;
  canExecute: boolean;
  busyAction: string | null;
  onContinue: (planId: string) => void;
  onRetry: (planId: string) => void;
  onStop: () => void;
}) {
  const { t } = useI18n();
  if (!canExecute || plan.status !== 'waiting') return null;
  const failedStep = plan.steps.find((s) => s.status === 'failed');
  const nextStep = plan.steps.find((s) => s.status === 'pending');
  const isBusy = busyAction !== null;

  return (
    <div className="nara-bg-followup-row">
      <span className="nara-bg-followup-text">
        {failedStep
          ? t('botGroup.plan.stepFailed', { name: failedStep.botName || failedStep.botId })
          : nextStep
            ? `${t('botGroup.plan.nextStep')} ${nextStep.botName || nextStep.botId}`
            : t('botGroup.plan.continue')}
      </span>
      <div className="nara-bg-followup-actions">
        {failedStep ? (
          <button
            type="button"
            className="nara-bg-btn-primary"
            disabled={isBusy}
            onClick={() => onRetry(plan.id)}
          >
            <RotateCcw size={12} />
            <span>{t('botGroup.plan.retry')}</span>
          </button>
        ) : (
          <button
            type="button"
            className="nara-bg-btn-primary"
            disabled={isBusy}
            onClick={() => onContinue(plan.id)}
          >
            <Play size={12} />
            <span>{t('botGroup.plan.continue')}</span>
          </button>
        )}
        {plan.canStop !== false && (
          <button
            type="button"
            className="nara-bg-btn-quiet"
            disabled={isBusy}
            onClick={onStop}
          >
            <Square size={11} />
            <span>{t('botGroup.plan.end')}</span>
          </button>
        )}
      </div>
    </div>
  );
}
