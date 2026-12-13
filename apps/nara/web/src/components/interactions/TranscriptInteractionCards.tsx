import { useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight, FileText, HelpCircle, KeyRound } from 'lucide-react';
import type { AskUserCardClassification } from '@cindy/maker-shared/interaction';
import {
  inputHandoffRecordHost,
  inputHandoffRecordMessage,
  type InputHandoffEndRecord,
} from '@cindy/maker-shared/synthetic-trigger';
import { useI18n, type MessageKey } from '../../i18n';
import { parseRecommendedOption } from '../../interactionQuestionModel';
import {
  stripRedundantQuestionPrefix,
  type TranscriptPlanReviewStatus,
} from '../../transcriptModel';
import {
  MarkdownProse,
  QuestionMarkdown,
  UserMessageMarkdown,
  type MarkdownMediaContext,
} from '../MarkdownProse';
import { shortPlanFilePath } from './helpers';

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
  const hasAttachments = Boolean(attachments);
  const lastIndex = classification.items.length - 1;
  const lastAnsweredByAttachments =
    hasAttachments &&
    lastIndex >= 0 &&
    classification.items[lastIndex]?.status === 'unanswered';
  const effectiveKind: AskUserCardClassification['kind'] = lastAnsweredByAttachments
    ? classification.unansweredCount <= 1 && classification.skippedCount === 0
      ? 'answered'
      : 'partial'
    : classification.kind;
  const isAnswered = effectiveKind === 'answered' || effectiveKind === 'partial';

  return (
    <div className="nara-tcard">
      <div className="nara-tcard-header">
        <span className="nara-tcard-eyebrow">
          <HelpCircle size={13} aria-hidden="true" />
          <span>{t('thread.interaction.questionTitle')}</span>
        </span>
        <span className={`nara-tcard-status ${isAnswered ? 'is-positive' : ''}`}>
          {t(askStatusKey(effectiveKind))}
        </span>
      </div>
      <div className="nara-tcard-list">
        {classification.items.map((item, idx) => {
          const questionText = stripRedundantQuestionPrefix(item.question.question);
          const answeredByImageOnly = lastAnsweredByAttachments && idx === lastIndex;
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
              ) : answeredByImageOnly ? null : (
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
  const shortPath = shortPlanFilePath(planFilePath);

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

function formatRecordTime(createdAtMs: number | undefined, locale: string): string | undefined {
  if (createdAtMs === undefined || !Number.isFinite(createdAtMs)) return undefined;
  const date = new Date(createdAtMs);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
}

export function TranscriptInputHandoffRecordRow({
  record,
  createdAtMs,
}: {
  record: InputHandoffEndRecord;
  createdAtMs?: number;
}) {
  const { t, tp, locale } = useI18n();
  const message = inputHandoffRecordMessage(record);
  const label = (() => {
    switch (message.key) {
      case 'nothingToFill':
        return t('thread.interaction.handoff.record.nothingToFill');
      case 'cancelled':
        return t('thread.interaction.handoff.record.cancelled');
      case 'expired':
        return t('thread.interaction.handoff.record.expired');
      case 'failed':
        return t('thread.interaction.handoff.record.failed');
      case 'done':
        return t('thread.interaction.handoff.record.done');
      case 'doneOn':
        return tp(
          message.params?.count ?? 1,
          'thread.interaction.handoff.record.doneOnOne',
          'thread.interaction.handoff.record.doneOn',
          { device: message.params?.device ?? '' },
        );
      case 'doneHost':
        return tp(
          message.params?.count ?? 1,
          'thread.interaction.handoff.record.doneHostOne',
          'thread.interaction.handoff.record.doneHost',
        );
      case 'donePhone':
        return tp(
          message.params?.count ?? 1,
          'thread.interaction.handoff.record.donePhoneOne',
          'thread.interaction.handoff.record.donePhone',
        );
      case 'doneElsewhere':
        return tp(
          message.params?.count ?? 1,
          'thread.interaction.handoff.record.doneElsewhereOne',
          'thread.interaction.handoff.record.doneElsewhere',
        );
    }
  })();
  const host = inputHandoffRecordHost(record.origin);
  const time = formatRecordTime(createdAtMs, locale);
  const text = [label, host, time].filter(Boolean).join(' · ');

  return (
    <div className="nara-tcard-handoff-divider" role="separator" aria-label={text}>
      <span className="nara-tcard-handoff-line" aria-hidden="true" />
      <span className="nara-tcard-handoff-pill">
        <KeyRound size={12} aria-hidden="true" />
        <span className="nara-tcard-handoff-text">{text}</span>
      </span>
      <span className="nara-tcard-handoff-line" aria-hidden="true" />
    </div>
  );
}
