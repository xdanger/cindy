import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Maximize2, Minimize2 } from 'lucide-react';
import { buildPlanReviewDecision } from '@cindy/maker-shared/interaction';
import { useI18n } from '../../i18n';
import { planReviewDraftStore } from '../../interactionQuestionModel';
import type { InteractionRequest } from '../../types';
import { MarkdownProse } from '../MarkdownProse';
import { Spinner } from '../Spinner';
import { CardShell } from './CardShell';
import { shortPlanFilePath, type InteractionQueueMeta } from './helpers';

export function PlanReviewInteractionCard({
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
  const shortPath = shortPlanFilePath(req.planFilePath);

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
              {submitting && <Spinner size={13} />}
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
                {submitting && <Spinner size={13} />}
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
