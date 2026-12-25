import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, HelpCircle } from 'lucide-react';
import {
  buildAskUserQuestionDecision,
  encodeMultiSelectAnswer,
} from '@cindy/maker-shared/interaction';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import { askUserDraftStore, findNextUnaddressedIndex } from '../../interactionQuestionModel';
import { stripRedundantQuestionPrefix } from '../../transcriptModel';
import type { InteractionRequest } from '../../types';
import { withdrawnQuestionStore } from '../../withdrawnQuestionStore';
import { QuestionMarkdown, type MarkdownMediaContext } from '../MarkdownProse';
import { Spinner } from '../Spinner';
import {
  AskUserOptionsList,
  AskUserStepperHeader,
  handleAskUserKeyDown,
} from './askUserParts';
import { CardShell } from './CardShell';
import {
  isDistinctHeader,
  normalizeQuestionKey,
  ownGet,
  setOwnKey,
  type InteractionQueueMeta,
} from './helpers';

const SINGLE_SELECT_ADVANCE_DELAY_MS = 180;

export function AskUserInteractionCard({
  req,
  persistId,
  threadId,
  submitting,
  error,
  queueMeta,
  mediaContext,
  onCollapse,
  onSubmit,
}: {
  req: InteractionRequest;
  persistId?: string;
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

  useLayoutEffect(
    () => () => {
      if (cardRef.current?.contains(document.activeElement)) {
        withdrawnQuestionStore.noteAnswerFocus(req.requestId);
      }
    },
    [req.requestId],
  );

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

  useEffect(() => {
    if (!threadId || resolvedRef.current) return;
    askUserDraftStore.set(threadId, req.requestId, {
      currentIndex,
      selectedOptions,
      customTexts,
      skippedKeys: [...skippedKeys],
    }, { request: req, ...(persistId ? { persistId } : {}) });
  }, [threadId, req, persistId, currentIndex, selectedOptions, customTexts, skippedKeys]);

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

  useEffect(() => {
    const el = openTextareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [currentCustomVal, safeIndex, currentOptions.length]);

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
      const skippedList = [...skippedToSend].filter(
        (k) => !Object.prototype.hasOwnProperty.call(answersToSend, k),
      );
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

  useEffect(() => {
    if (submitting || totalQuestions === 0) return;

    const onKeyDown = (e: KeyboardEvent) => {
      handleAskUserKeyDown(e, {
        cardEl: cardRef.current,
        customInputEl: customInputRef.current,
        currentHasAnswer,
        currentIsSkipped,
        currentOptions,
        hasAnyAnswer,
        isFinalStep,
        safeIndex,
        totalQuestions,
        goToIndex,
        handleOptionClick,
        handlePrimaryAction,
      });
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
      headerAction={
        totalQuestions > 1 ? (
          <AskUserStepperHeader
            questions={questions}
            questionKeys={questionKeys}
            answeredKeySet={answeredKeySet}
            skippedKeys={skippedKeys}
            builtAnswers={builtAnswers}
            safeIndex={safeIndex}
            submitting={submitting}
            onGoToIndex={goToIndex}
            t={t}
          />
        ) : undefined
      }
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
            {submitting && <Spinner size={13} />}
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
            <AskUserOptionsList
              cleanedQuestion={cleanedQuestion}
              currentOptions={currentOptions}
              currentIsMulti={currentIsMulti}
              currentPicked={currentPicked}
              currentCustomVal={currentCustomVal}
              customActive={customActive}
              customFocused={customFocused}
              currentHasAnswer={currentHasAnswer}
              submitting={submitting}
              mediaContext={mediaContext}
              customInputRef={customInputRef}
              onOptionClick={handleOptionClick}
              onCustomFocus={() => setCustomFocused(true)}
              onCustomBlur={() => setCustomFocused(false)}
              onCustomChange={handleCustomChange}
              onPrimaryAction={handlePrimaryAction}
              t={t}
            />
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
                    if (
                      (currentHasAnswer || currentIsSkipped) &&
                      (!isFinalStep || hasAnyAnswer) &&
                      !submitting
                    ) {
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
