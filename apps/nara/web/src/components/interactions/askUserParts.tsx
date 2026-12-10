import { Fragment, type RefObject } from 'react';
import { Check, ChevronLeft, ChevronRight, PenLine, Sparkles } from 'lucide-react';
import { isImeComposing } from '../../ime';
import {
  getQuestionStepStatus,
  parseRecommendedOption,
  splitOptionLabelLead,
} from '../../interactionQuestionModel';
import { stripRedundantQuestionPrefix } from '../../transcriptModel';
import type { InteractionQuestion, InteractionQuestionOption } from '../../types';
import { MarkdownProse, type MarkdownMediaContext } from '../MarkdownProse';
import { isPreviewArt, optionPreview, ownGet, type TranslateFn } from './helpers';

const STEP_DOT_INLINE_MAX = 6;
const MODAL_BACKDROP_SELECTOR =
  '.nara-modal-backdrop, .nara-file-preview-backdrop, .nara-lightbox-backdrop';
const INTERACTIVE_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="tab"], [role="menuitem"], [role="option"], [role="listbox"], [role="combobox"], [role="switch"]';
const PANE_SELECTOR = '.nara-orca-worker-pane, .nara-thread-panel, .nara-sidebar, header';

export interface AskUserKeyDownContext {
  cardEl: HTMLDivElement | null;
  customInputEl: HTMLInputElement | null;
  currentHasAnswer: boolean;
  currentIsSkipped: boolean;
  currentOptions: readonly InteractionQuestionOption[];
  hasAnyAnswer: boolean;
  isFinalStep: boolean;
  safeIndex: number;
  totalQuestions: number;
  goToIndex: (targetIdx: number, direction?: 'forward' | 'backward') => void;
  handleOptionClick: (label: string) => void;
  handlePrimaryAction: () => void;
}

function isCardElementVisible(el: HTMLElement): boolean {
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
}

export function handleAskUserKeyDown(e: KeyboardEvent, ctx: AskUserKeyDownContext): void {
  if (e.defaultPrevented || e.altKey || isImeComposing(e)) return;
  if (
    e.target instanceof Element &&
    e.target.closest('.nara-icard-option-preview, .nara-icard-qtext a, .nara-icard-qtext button')
  ) {
    return;
  }
  if (document.querySelector(MODAL_BACKDROP_SELECTOR)) return;
  const { cardEl } = ctx;
  if (!cardEl || !isCardElementVisible(cardEl)) return;

  const active = document.activeElement as HTMLElement | null;
  const activeCard = active?.closest('.nara-icard') ?? null;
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
        if (ctx.currentHasAnswer || ctx.currentIsSkipped) {
          if (!ctx.isFinalStep || ctx.hasAnyAnswer) {
            e.preventDefault();
            ctx.handlePrimaryAction();
          }
        }
      }
    }
    return;
  }

  if (!activeCard) {
    const isUnfocusedBody =
      active === null || active === document.body || active === document.documentElement;
    if (!isUnfocusedBody && active.closest(INTERACTIVE_CONTROL_SELECTOR)) {
      return;
    }
    const visibleWizards = [
      ...document.querySelectorAll<HTMLElement>('.nara-icard[data-ask-wizard="true"]'),
    ].filter(isCardElementVisible);
    const activePane = !isUnfocusedBody ? active?.closest(PANE_SELECTOR) ?? null : null;
    const cardPane = cardEl.closest(PANE_SELECTOR);
    if (activePane && cardPane && activePane !== cardPane) return;
    if (visibleWizards.length > 1) {
      if (!activePane || activePane !== cardPane) return;
      const paneWizards = visibleWizards.filter((w) => activePane.contains(w));
      if (paneWizards.length !== 1 || paneWizards[0] !== cardEl) return;
    }
  }

  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
    if ((ctx.currentHasAnswer || ctx.currentIsSkipped) && (!ctx.isFinalStep || ctx.hasAnyAnswer)) {
      e.preventDefault();
      ctx.handlePrimaryAction();
    }
    return;
  }

  if (e.metaKey || e.ctrlKey) return;

  if (e.key >= '1' && e.key <= '9' && ctx.currentOptions.length > 0) {
    const num = Number(e.key);
    if (num <= ctx.currentOptions.length) {
      e.preventDefault();
      ctx.handleOptionClick(ctx.currentOptions[num - 1]!.label);
      return;
    }
    if (num === ctx.currentOptions.length + 1) {
      e.preventDefault();
      ctx.customInputEl?.focus();
      return;
    }
  }

  if (ctx.totalQuestions > 1 && e.key === 'ArrowLeft' && ctx.safeIndex > 0) {
    e.preventDefault();
    ctx.goToIndex(ctx.safeIndex - 1, 'backward');
    return;
  }
  if (ctx.totalQuestions > 1 && e.key === 'ArrowRight' && ctx.safeIndex < ctx.totalQuestions - 1) {
    e.preventDefault();
    ctx.goToIndex(ctx.safeIndex + 1, 'forward');
    return;
  }
  if (
    e.key === 'Enter' &&
    active?.tagName !== 'BUTTON' &&
    active?.tagName !== 'A' &&
    (ctx.currentHasAnswer || ctx.currentIsSkipped)
  ) {
    if (!ctx.isFinalStep || ctx.hasAnyAnswer) {
      e.preventDefault();
      ctx.handlePrimaryAction();
    }
  }
}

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

export function AskUserStepperHeader({
  questions,
  questionKeys,
  answeredKeySet,
  skippedKeys,
  builtAnswers,
  safeIndex,
  submitting,
  onGoToIndex,
  t,
}: {
  questions: readonly InteractionQuestion[];
  questionKeys: readonly string[];
  answeredKeySet: ReadonlySet<string>;
  skippedKeys: ReadonlySet<string>;
  builtAnswers: Record<string, string>;
  safeIndex: number;
  submitting: boolean;
  onGoToIndex: (targetIdx: number, direction?: 'forward' | 'backward') => void;
  t: TranslateFn;
}) {
  const totalQuestions = questions.length;
  return (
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
                onClick={() => onGoToIndex(idx)}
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
          onClick={() => onGoToIndex(safeIndex - 1, 'backward')}
        >
          <ChevronLeft size={13} />
        </button>
        <button
          type="button"
          className="nara-icard-icon-btn is-compact"
          disabled={submitting || safeIndex >= totalQuestions - 1}
          title={t('thread.interaction.nextQuestion')}
          aria-label={t('thread.interaction.nextQuestion')}
          onClick={() => onGoToIndex(safeIndex + 1, 'forward')}
        >
          <ChevronRight size={13} />
        </button>
      </div>
    </div>
  );
}

export function AskUserOptionsList({
  cleanedQuestion,
  currentOptions,
  currentIsMulti,
  currentPicked,
  currentCustomVal,
  customActive,
  customFocused,
  currentHasAnswer,
  submitting,
  mediaContext,
  customInputRef,
  onOptionClick,
  onCustomFocus,
  onCustomBlur,
  onCustomChange,
  onPrimaryAction,
  t,
}: {
  cleanedQuestion: string;
  currentOptions: readonly InteractionQuestionOption[];
  currentIsMulti: boolean;
  currentPicked: readonly string[];
  currentCustomVal: string;
  customActive: boolean;
  customFocused: boolean;
  currentHasAnswer: boolean;
  submitting: boolean;
  mediaContext?: MarkdownMediaContext;
  customInputRef: RefObject<HTMLInputElement | null>;
  onOptionClick: (label: string) => void;
  onCustomFocus: () => void;
  onCustomBlur: () => void;
  onCustomChange: (value: string) => void;
  onPrimaryAction: () => void;
  t: TranslateFn;
}) {
  return (
    <div
      className="nara-icard-options"
      role={currentIsMulti ? 'group' : 'radiogroup'}
      aria-label={cleanedQuestion}
    >
      {currentOptions.map((opt) => {
        const selected = currentIsMulti
          ? currentPicked.includes(opt.label)
          : !customActive && currentPicked[0] === opt.label;
        const { displayLabel, recommended } = parseRecommendedOption(opt.label, opt.recommended);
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
              onClick={() => onOptionClick(opt.label)}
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
                  <OptionLabelText text={displayLabel} hasDescription={Boolean(opt.description)} />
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
          onFocus={onCustomFocus}
          onBlur={onCustomBlur}
          onChange={(e) => onCustomChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !isImeComposing(e)) {
              if (currentHasAnswer && !submitting) {
                e.preventDefault();
                onPrimaryAction();
              }
            }
          }}
        />
      </div>
    </div>
  );
}
