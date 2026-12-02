import { useState } from 'react';
import { ChevronDown, ChevronRight, Circle, CircleCheck, ListTodo } from 'lucide-react';
import { useI18n } from '../i18n';
import type { AgentPlanTodoItem } from '../transcriptModel';

function PlanLoaderArc() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      data-plan-loader-arc="true"
    >
      <path d="M22 12a10 10 0 1 1-6.91-9.51" />
    </svg>
  );
}

/**
 * Inline Agent Task List card matching Cindy Desktop's `InlinePlanCard`.
 * Renders `TodoWrite`, Codex/ACP `update_plan`, and Claude `Task*` checklists inline
 * in the transcript with collapsible progress bar and subtle reduced-motion-safe animation.
 */
export function AgentPlanCard({
  todos,
  animated = false,
}: {
  todos: readonly AgentPlanTodoItem[];
  animated?: boolean;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);

  if (!todos || todos.length === 0) return null;

  const completed = todos.filter((todo) => todo.status === 'completed').length;
  const total = todos.length;
  const progress = total > 0 ? (completed / total) * 100 : 0;
  const activeItem = todos.find((todo) => todo.status === 'in_progress');
  const summary = activeItem?.content ?? todos[todos.length - 1]?.content ?? '';

  return (
    <div className="nara-plan-wrap" data-inline-plan-card="true">
      <div className="nara-plan-card">
        <button
          type="button"
          className="nara-plan-header"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
          title={summary ? `${completed}/${total} · ${summary}` : `${completed}/${total}`}
        >
          <span className="nara-plan-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          <span className="nara-plan-icon" aria-hidden="true">
            <ListTodo size={15} />
          </span>
          <span className="nara-plan-count">
            {completed}/{total}
          </span>
          {summary && (
            <>
              <span className="nara-plan-sep" aria-hidden="true">
                ·
              </span>
              <span className="nara-plan-summary">{summary}</span>
            </>
          )}
        </button>

        {!expanded && (
          <div className="nara-plan-progress-track" aria-hidden="true">
            <div className="nara-plan-progress-fill" style={{ width: `${progress}%` }} />
          </div>
        )}

        {expanded && (
          <div className="nara-plan-body">
            <div className="nara-plan-list">
              {todos.map((todo, index) => (
                <div
                  key={`${todo.content}:${index}`}
                  className={`nara-plan-row is-${todo.status}`}
                  data-plan-status={todo.status}
                >
                  <span
                    className={`nara-plan-step-icon ${todo.status === 'in_progress' && animated ? 'nara-spin' : ''}`}
                    aria-hidden="true"
                  >
                    {todo.status === 'completed' ? (
                      <CircleCheck size={16} strokeWidth={1.6} />
                    ) : todo.status === 'in_progress' ? (
                      <PlanLoaderArc />
                    ) : (
                      <Circle size={16} strokeWidth={1.6} />
                    )}
                  </span>
                  <span className="nara-sr-only">
                    {todo.status === 'completed'
                      ? t('thread.plan.status.completed')
                      : todo.status === 'in_progress'
                        ? t('thread.plan.status.inProgress')
                        : t('thread.plan.status.pending')}
                    {': '}
                  </span>
                  <span className="nara-plan-step-text">{todo.content}</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
