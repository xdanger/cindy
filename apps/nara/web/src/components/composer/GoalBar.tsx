import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Check, Pause, Pencil, Play, Target, X } from 'lucide-react';
import { useI18n, type MessageKey } from '../../i18n';
import type { ThreadGoal } from '../../sessionControl';
import { Reveal } from '../Reveal';
import type { ThreadGoalControl } from '../thread/useThreadGoal';

export type GoalTone = 'active' | 'quiet' | 'attention' | 'done';

export interface GoalView {
  labelKey: MessageKey;
  tone: GoalTone;
  action: 'pause' | 'resume' | 'wake' | null;
}

export function resolveGoalView(goal: ThreadGoal): GoalView {
  switch (goal.status) {
    case 'active':
      return goal.waitingSince !== null
        ? { labelKey: 'goal.status.waiting', tone: 'quiet', action: 'wake' }
        : { labelKey: 'goal.status.active', tone: 'active', action: 'pause' };
    case 'paused':
      return { labelKey: 'goal.status.paused', tone: 'quiet', action: 'resume' };
    case 'blocked':
      return { labelKey: 'goal.status.blocked', tone: 'attention', action: 'resume' };
    case 'usageLimited':
      return { labelKey: 'goal.status.usageLimited', tone: 'attention', action: 'resume' };
    case 'budgetLimited':
      return { labelKey: 'goal.status.budgetLimited', tone: 'attention', action: null };
    case 'complete':
      return { labelKey: 'goal.status.complete', tone: 'done', action: null };
  }
}

export function GoalBar({
  control,
  hidden,
  disabled,
  onEdit,
}: {
  control: ThreadGoalControl;
  hidden: boolean;
  disabled: boolean;
  onEdit: () => void;
}) {
  const { t, formatTime } = useGoalFormat();
  const lastGoalRef = useRef<ThreadGoal | null>(control.goal);
  if (control.goal) lastGoalRef.current = control.goal;
  const goal = control.goal ?? lastGoalRef.current;
  const [expanded, setExpanded] = useState(false);
  const open = control.goal !== null && !hidden;

  useEffect(() => {
    if (!open) setExpanded(false);
  }, [open]);

  if (!goal) return null;
  const view = resolveGoalView(goal);
  const turns = goal.maxTurns
    ? t('goal.turnsWithMax', { used: goal.turnsUsed, max: goal.maxTurns })
    : t('goal.turns', { used: goal.turnsUsed });
  const until =
    goal.status === 'usageLimited' && goal.usageResetAt !== null
      ? t('goal.usageLimitedUntil', { time: formatTime(goal.usageResetAt) })
      : null;
  const detail = until ?? (view.tone === 'attention' ? goal.lastReason : null);
  const progress = goal.maxTurns ? Math.min(1, goal.turnsUsed / goal.maxTurns) : null;
  const locked = disabled || control.busy;
  const actionLabel =
    view.action === 'pause'
      ? t('goal.pause')
      : view.action === 'wake'
        ? t('goal.wake')
        : t('goal.resume');

  return (
    <Reveal open={open} className="nara-goal-reveal">
      <div
        className={`nara-goal-bar is-${view.tone} ${expanded ? 'is-expanded' : ''}`}
        style={
          progress !== null ? ({ '--nara-goal-progress': progress } as CSSProperties) : undefined
        }
      >
        <button
          type="button"
          className="nara-goal-main"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span className="nara-goal-glyph" aria-hidden="true">
            {view.tone === 'done' ? <Check size={14} strokeWidth={2.4} /> : <Target size={14} />}
          </span>
          <span className="nara-goal-copy">
            <span className="nara-goal-objective">{goal.objective}</span>
            {expanded && detail && <span className="nara-goal-detail">{detail}</span>}
          </span>
          <span className="nara-goal-status" role="status">
            {t(view.labelKey)}
          </span>
          <span className="nara-goal-turns" title={turns} aria-label={turns}>
            {goal.maxTurns ? `${goal.turnsUsed}/${goal.maxTurns}` : goal.turnsUsed}
          </span>
        </button>
        <span className="nara-goal-actions">
          <button
            type="button"
            className="nara-input-icon-btn"
            disabled={locked || view.action === null}
            title={actionLabel}
            aria-label={actionLabel}
            onClick={() => void control.command(view.action === 'pause' ? 'pause' : 'resume')}
          >
            {view.action === 'pause' ? <Pause size={13} /> : <Play size={13} />}
          </button>
          <button
            type="button"
            className="nara-input-icon-btn"
            disabled={locked || view.tone === 'done'}
            title={t('goal.edit')}
            aria-label={t('goal.edit')}
            onClick={onEdit}
          >
            <Pencil size={12} />
          </button>
          <button
            type="button"
            className="nara-input-icon-btn"
            disabled={locked}
            title={t('goal.clear')}
            aria-label={t('goal.clear')}
            onClick={() => void control.command('clear')}
          >
            <X size={13} />
          </button>
        </span>
      </div>
    </Reveal>
  );
}

function useGoalFormat() {
  const { t, locale } = useI18n();
  return {
    t,
    formatTime: (at: number) =>
      new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }),
  };
}
