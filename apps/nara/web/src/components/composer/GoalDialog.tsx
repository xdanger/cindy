import { useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Infinity as InfinityIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import type { ThreadGoal } from '../../sessionControl';
import { ActionModal } from '../ActionModal';
import type { ThreadGoalControl } from '../thread/useThreadGoal';

const TURN_CHOICES: readonly number[] = [10, 25, 50];

export function goalTurnChoices(current: number | null): Array<number | null> {
  const numbers =
    current === null || TURN_CHOICES.includes(current)
      ? TURN_CHOICES
      : [...TURN_CHOICES, current].sort((a, b) => a - b);
  return [null, ...numbers];
}

export function GoalDialog({
  goal,
  control,
  onClose,
}: {
  goal: ThreadGoal | null;
  control: ThreadGoalControl;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const titleId = useId();
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [objective, setObjective] = useState(goal?.objective ?? '');
  const [maxTurns, setMaxTurns] = useState<number | null>(goal?.maxTurns ?? null);
  const [choices] = useState(() => goalTurnChoices(goal?.maxTurns ?? null));
  const trimmed = objective.trim();
  const unchanged = goal !== null && trimmed === goal.objective && maxTurns === goal.maxTurns;
  const submit = async () => {
    if (!trimmed || control.busy) return;
    if (unchanged) {
      onClose();
      return;
    }
    const draft = { objective: trimmed, maxTurns };
    if (await (goal ? control.update(draft) : control.start(draft))) onClose();
  };

  return createPortal(
    <ActionModal
      title={t(goal ? 'goal.edit' : 'goal.new')}
      titleId={titleId}
      className="nara-goal-dialog"
      closeOnBackdrop={!trimmed || unchanged}
      closeLabel={t('overlay.close')}
      initialFocusRef={inputRef}
      onClose={onClose}
      footer={
        <button
          type="button"
          className="nara-btn-primary"
          disabled={!trimmed || control.busy}
          onClick={() => void submit()}
        >
          {t(goal ? 'common.save' : 'goal.start')}
        </button>
      }
    >
      <textarea
        ref={inputRef}
        className="nara-goal-input"
        rows={3}
        value={objective}
        aria-labelledby={titleId}
        placeholder={t('goal.placeholder')}
        onChange={(event) => setObjective(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || isImeComposing(event)) return;
          if (!event.metaKey && !event.ctrlKey) return;
          event.preventDefault();
          void submit();
        }}
      />
      <div className="nara-goal-limit" role="radiogroup" aria-label={t('goal.maxTurns')}>
        <span className="nara-goal-limit-label" aria-hidden="true">
          {t('goal.maxTurns')}
        </span>
        {choices.map((choice) => (
          <button
            key={choice ?? 'none'}
            type="button"
            role="radio"
            className="nara-goal-limit-chip"
            aria-checked={maxTurns === choice}
            aria-label={choice === null ? t('goal.noLimit') : undefined}
            title={choice === null ? t('goal.noLimit') : undefined}
            onClick={() => setMaxTurns(choice)}
          >
            {choice === null ? <InfinityIcon size={14} aria-hidden="true" /> : choice}
          </button>
        ))}
      </div>
    </ActionModal>,
    document.body,
  );
}
