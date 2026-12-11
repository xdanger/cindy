import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import type { AgentPlanTodo, ThreadPlan } from '../agentPlan';
import { useI18n } from '../i18n';

const EXPANDED_STORAGE_KEY = 'nara_plan_dock_expanded';
/** How long a plan that just finished stays up before it leaves. */
const RETIRED_PLAN_VISIBLE_MS = 2_000;
const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const STEP_ICON_SIZE = 16;

function readExpandedPreference(): boolean {
  try {
    return localStorage.getItem(EXPANDED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function ProgressRing({ completed, total }: { completed: number; total: number }) {
  const done = total > 0 && completed >= total;
  const fraction = total > 0 ? Math.min(1, completed / total) : 0;
  return (
    <span className={`nara-plan-ring ${done ? 'is-done' : ''}`} aria-hidden="true">
      <svg width={16} height={16} viewBox="0 0 16 16" fill="none">
        <circle className="nara-plan-ring-track" cx={8} cy={8} r={RING_RADIUS} strokeWidth={2} />
        <circle
          className="nara-plan-ring-fill"
          cx={8}
          cy={8}
          r={RING_RADIUS}
          strokeWidth={2}
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={RING_CIRCUMFERENCE * (1 - fraction)}
          transform="rotate(-90 8 8)"
        />
      </svg>
      {done && <Check className="nara-plan-ring-check" size={9} strokeWidth={3.2} />}
    </span>
  );
}

function StepRingSvg({ active = false }: { active?: boolean }) {
  return (
    <svg
      width={STEP_ICON_SIZE}
      height={STEP_ICON_SIZE}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-plan-step-ring={active ? 'true' : undefined}
      className="nara-plan-step-svg"
    >
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2.25" />
    </svg>
  );
}

function StepIcon({ status, running }: { status: AgentPlanTodo['status']; running: boolean }) {
  if (status === 'completed') {
    return (
      <span className="nara-plan-step-icon is-completed" aria-hidden="true">
        <Check size={10} strokeWidth={3} />
      </span>
    );
  }
  if (status === 'in_progress') {
    return (
      <span className={`nara-plan-step-icon is-current ${running ? 'is-running' : ''}`} aria-hidden="true">
        <span className="nara-plan-step-glyph">
          <StepRingSvg active />
          <span className="nara-plan-step-light" data-plan-step-light-dot="true">
            <svg
              width={STEP_ICON_SIZE}
              height={STEP_ICON_SIZE}
              viewBox="0 0 24 24"
              aria-hidden="true"
              focusable="false"
              className="nara-plan-step-svg"
            >
              <circle cx="12" cy="12" r="4.5" fill="currentColor" />
            </svg>
          </span>
        </span>
      </span>
    );
  }
  return (
    <span className="nara-plan-step-icon is-pending" aria-hidden="true">
      <StepRingSvg />
    </span>
  );
}

/**
 * The agent's task list, docked above the composer. One row at rest: progress ring, count, and
 * the step in hand. It opens into the full list, and leaves shortly after the plan is finished.
 */
export function PlanDock({
  plan,
  running,
  hidden = false,
}: {
  plan: ThreadPlan | null;
  /** The thread's turn is running, so the step in progress is really being worked on. */
  running: boolean;
  /** Something else owns the bottom area; keep state, render nothing. */
  hidden?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(readExpandedPreference);
  const [lingeringKey, setLingeringKey] = useState<string | null>(null);
  const openKeyRef = useRef<string | null>(null);
  const currentRowRef = useRef<HTMLLIElement | null>(null);

  const planKey = plan?.key ?? null;
  const retired = plan?.retired ?? false;
  // Layout effect: the plan retires and starts lingering in the same paint, without a blink.
  useLayoutEffect(() => {
    if (!planKey) return;
    if (!retired) {
      openKeyRef.current = planKey;
      setLingeringKey(null);
      return;
    }
    // A plan that was already over when it loaded never appears.
    if (openKeyRef.current !== planKey) return;
    openKeyRef.current = null;
    setLingeringKey(planKey);
    const timer = window.setTimeout(() => setLingeringKey(null), RETIRED_PLAN_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [planKey, retired]);

  const visible = Boolean(plan) && !hidden && (!retired || lingeringKey === planKey);
  const todos = plan?.todos ?? [];
  const currentIndex = todos.findIndex((todo) => todo.status === 'in_progress');

  useEffect(() => {
    if (!visible || !expanded) return;
    currentRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [visible, expanded, currentIndex, planKey]);

  if (!visible || !plan) return null;

  const total = todos.length;
  const completed = todos.filter((todo) => todo.status === 'completed').length;
  const current = currentIndex >= 0 ? todos[currentIndex]! : undefined;
  const focus = current ?? todos.find((todo) => todo.status === 'pending') ?? todos[total - 1]!;
  const summary = (current?.activeForm?.trim() || focus.content).trim();
  const statusLabel = (status: AgentPlanTodo['status']) =>
    status === 'completed'
      ? t('thread.plan.status.completed')
      : status === 'in_progress'
        ? t('thread.plan.status.inProgress')
        : t('thread.plan.status.pending');

  const toggle = () => {
    setExpanded((value) => {
      const next = !value;
      try {
        localStorage.setItem(EXPANDED_STORAGE_KEY, next ? '1' : '0');
      } catch {
        // Private mode: the choice lasts for this page only.
      }
      return next;
    });
  };

  return (
    <section
      className={`nara-plan-dock ${expanded ? 'is-expanded' : ''}`}
      aria-label={t('thread.plan.title')}
      data-plan-dock="true"
    >
      <button
        type="button"
        className="nara-plan-head"
        aria-expanded={expanded}
        title={expanded ? t('thread.plan.collapse') : t('thread.plan.expand')}
        onClick={toggle}
      >
        <ProgressRing completed={completed} total={total} />
        <span className="nara-plan-count">
          {completed}/{total}
        </span>
        <span className="nara-plan-summary">{expanded ? t('thread.plan.title') : summary}</span>
        <ChevronDown className="nara-plan-chevron" size={14} aria-hidden="true" />
      </button>
      {expanded && (
        <ol className="nara-plan-list" tabIndex={0} aria-label={t('thread.plan.title')}>
          {todos.map((todo, index) => (
            <li
              key={`${index}:${todo.content}`}
              ref={index === currentIndex ? currentRowRef : undefined}
              className={`nara-plan-step is-${todo.status}`}
              data-plan-status={todo.status}
            >
              <StepIcon status={todo.status} running={running} />
              <span className="nara-sr-only">{statusLabel(todo.status)}: </span>
              <span className="nara-plan-step-text">{todo.content}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
