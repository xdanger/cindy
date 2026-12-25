import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { HelpCircle, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import { stripRedundantQuestionPrefix } from '../../transcriptModel';
import type { PendingInteractionEntry } from '../../types';
import { withdrawnAnswerKey, withdrawnQuestionStore } from '../../withdrawnQuestionStore';
import { QuestionMarkdown, type MarkdownMediaContext } from '../MarkdownProse';
import { Spinner } from '../Spinner';
import { CardShell } from './CardShell';
import type { InteractionQueueMeta } from './helpers';

export function WithdrawnQuestionCard({
  entry,
  threadId,
  submitting,
  error,
  queueMeta,
  mediaContext,
  onCollapse,
  onSubmit,
  onDiscard,
}: {
  entry: PendingInteractionEntry;
  threadId: string;
  submitting: boolean;
  error: string | null;
  queueMeta?: InteractionQueueMeta;
  mediaContext?: MarkdownMediaContext;
  onCollapse?: () => void;
  onSubmit: (send: () => Promise<void>) => Promise<boolean>;
  onDiscard: () => void;
}) {
  const { t } = useI18n();
  const requestId = entry.request?.requestId ?? '';
  const reason = entry.request?.withdrawalReason?.trim() ?? '';
  const [texts, setTexts] = useState(() => withdrawnQuestionStore.getTexts(threadId, requestId));
  const [draftedKeys] = useState(() => new Set(Object.keys(texts)));
  const questions = useMemo(
    () =>
      (entry.request?.questions ?? []).map((question, index) => ({
        ...question,
        key: withdrawnAnswerKey(question, index),
        question: question.question ?? '',
      })),
    [entry.request?.questions],
  );
  const drafted = questions.filter((question) => draftedKeys.has(question.key));
  const firstTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const canSend = !submitting && drafted.some(({ key }) => texts[key]?.trim());

  const fitTextarea = useCallback((el: HTMLTextAreaElement) => {
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, []);

  useLayoutEffect(() => {
    const el = firstTextareaRef.current;
    if (!el || !withdrawnQuestionStore.takeAnswerFocus(requestId)) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [requestId]);

  const send = () => {
    if (!canSend) return;
    const answers = Object.create(null) as Record<string, string>;
    for (const { key } of drafted) {
      const text = texts[key]?.trim();
      if (text) answers[key] = text;
    }
    void onSubmit(() =>
      api.sendQuestionSupplement(threadId, {
        requestId,
        ...(entry.persistId ? { persistId: entry.persistId } : {}),
        questions: questions.map(({ key: _key, ...question }) => question),
        answers,
      }),
    ).then((sent) => {
      if (sent) withdrawnQuestionStore.release(threadId, requestId);
    });
  };

  return (
    <CardShell
      icon={<HelpCircle size={14} />}
      title={t('thread.interaction.questionWithdrawn')}
      queueMeta={queueMeta}
      onCollapse={onCollapse}
      busy
      error={error}
      footer={
        <>
          <button
            type="button"
            className="nara-icard-btn is-ghost"
            disabled={submitting}
            title={t('thread.draftDiscard')}
            aria-label={t('thread.draftDiscard')}
            onClick={onDiscard}
          >
            <Trash2 size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="nara-icard-btn is-primary"
            disabled={!canSend}
            onClick={send}
          >
            {submitting && <Spinner size={13} />}
            <span>{t('thread.interaction.sendSupplement')}</span>
          </button>
        </>
      }
    >
      {reason && <p className="nara-icard-desc">{reason}</p>}
      {drafted.map(({ key, question, header }, index) => {
        const title = stripRedundantQuestionPrefix(question || header || key);
        return (
          <div key={key} className="nara-icard-qblock">
            <div className="nara-icard-qtext">
              <QuestionMarkdown text={title} mediaContext={mediaContext} />
            </div>
            <textarea
              ref={(el) => {
                if (index === 0) firstTextareaRef.current = el;
                if (el) fitTextarea(el);
              }}
              rows={2}
              className="nara-icard-textarea"
              aria-label={title}
              disabled={submitting}
              value={texts[key] ?? ''}
              onChange={(event) => {
                const { value } = event.target;
                setTexts((prev) => ({ ...prev, [key]: value }));
                withdrawnQuestionStore.setText(threadId, requestId, key, value);
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey || isImeComposing(event)) return;
                event.preventDefault();
                send();
              }}
            />
          </div>
        );
      })}
    </CardShell>
  );
}
