import { useEffect, useState } from 'react';
import { AlertCircle, Check, ChevronRight, CircleDashed, Layers, Loader2, Sparkles } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  buildActivityHeaderLabel,
  formatActivityDuration,
  formatActivityVerb,
  resolveActivityGroupView,
  type ActivityStep,
} from '../transcriptModel';

function ActivityStepRow({ step }: { step: ActivityStep }) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const hasDetail = Boolean(step.inputText || step.outputText);
  const verbLabel = formatActivityVerb(step, locale);
  const isThinking = step.category === 'thinking';
  const hasSettledResult = step.outputText !== undefined || step.settled === true;
  const rowTitle = isThinking
    ? step.target || verbLabel
    : step.target
      ? `${verbLabel} ${step.target}`
      : verbLabel;
  const rowClassName = `nara-activity-row ${step.running ? 'is-running' : ''} ${step.isError ? 'is-error' : ''} ${isThinking ? 'is-thinking' : ''}`;

  const rowContent = (
    <>
      <span className="nara-activity-step-icon" aria-hidden="true">
        {isThinking ? (
          <Sparkles size={13} />
        ) : step.running ? (
          <span className="nara-spin">
            <Loader2 size={13} />
          </span>
        ) : step.isError ? (
          <AlertCircle size={13} className="nara-activity-step-icon-error" />
        ) : hasSettledResult ? (
          <Check size={13} />
        ) : (
          <CircleDashed size={13} />
        )}
      </span>

      {isThinking ? (
        <span className="nara-activity-thinking-text">{step.target || verbLabel}</span>
      ) : (
        <>
          <span className="nara-activity-verb">{verbLabel}</span>
          {step.target && (
            <span className={`nara-activity-target ${step.monoTarget ? 'mono' : ''}`}>
              {step.target}
            </span>
          )}
          {step.isError && <span className="nara-activity-err-badge">{t('thread.activity.error')}</span>}
        </>
      )}

      <span className="nara-activity-row-chevron" aria-hidden="true">
        {hasDetail && (
          <ChevronRight
            size={13}
            className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
          />
        )}
      </span>
    </>
  );

  return (
    <div className="nara-activity-item" data-activity-step={step.category}>
      {hasDetail ? (
        <button
          type="button"
          className={rowClassName}
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          title={rowTitle}
        >
          {rowContent}
        </button>
      ) : (
        <div className={`${rowClassName} is-static`} title={rowTitle}>
          {rowContent}
        </div>
      )}

      {expanded && hasDetail && (
        <div className={`nara-activity-detail ${isThinking ? 'prose' : 'mono'}`}>
          {isThinking ? (
            step.outputText
          ) : (
            <>
              {step.inputText && (
                <div className="nara-activity-detail-section">
                  <div className="nara-activity-detail-label">{t('thread.activity.input')}</div>
                  <pre className="nara-activity-detail-pre">{step.inputText}</pre>
                </div>
              )}
              {step.outputText && (
                <div className="nara-activity-detail-section">
                  <div className="nara-activity-detail-label">
                    {step.isError ? t('thread.activity.outputError') : t('thread.activity.output')}
                  </div>
                  <pre className="nara-activity-detail-pre">{step.outputText}</pre>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export function ActivityGroup({
  steps,
  running,
  startedAtMs,
  durationMs,
  visible = true,
}: {
  steps: readonly ActivityStep[];
  running: boolean;
  startedAtMs?: number;
  durationMs?: number;
  visible?: boolean;
}) {
  const { locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [prevRunning, setPrevRunning] = useState(running);

  // Auto-collapse as soon as tool execution finishes so completed turns stay compact.
  if (running !== prevRunning) {
    setPrevRunning(running);
    if (prevRunning && !running && expanded) {
      setExpanded(false);
    }
  }

  const [elapsedMs, setElapsedMs] = useState(() =>
    startedAtMs !== undefined ? Math.max(0, Date.now() - startedAtMs) : 0,
  );

  useEffect(() => {
    if (!running || startedAtMs === undefined || !visible) return;
    let timer: number | null = null;
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAtMs));
    const startTimer = () => {
      if (timer !== null) return;
      update();
      timer = window.setInterval(update, 1000);
    };
    const stopTimer = () => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        stopTimer();
      } else {
        startTimer();
      }
    };
    onVisibilityChange();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [running, startedAtMs, visible]);

  const view = resolveActivityGroupView({ steps, running, expanded });
  const headerLabel = buildActivityHeaderLabel(steps, running, locale);
  const durationLabel =
    running && startedAtMs !== undefined
      ? formatActivityDuration(elapsedMs, locale)
      : !running && durationMs !== undefined
        ? formatActivityDuration(durationMs, locale)
        : null;

  const headerContent = (
    <>
      <span className="nara-activity-header-icon" aria-hidden="true">
        {running ? (
          <span className="nara-spin">
            <Loader2 size={14} />
          </span>
        ) : (
          <Layers size={14} />
        )}
      </span>

      <span className="nara-activity-header-text">{headerLabel}</span>

      <span className="nara-activity-header-meta">
        {durationLabel && <span className="nara-activity-duration">{durationLabel}</span>}
        {view.canToggle && (
          <ChevronRight
            size={14}
            aria-hidden="true"
            className={view.effectiveExpanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
          />
        )}
      </span>
    </>
  );

  return (
    <div className="nara-activity-group" data-activity-running={running ? 'true' : 'false'}>
      {view.canToggle ? (
        <button
          type="button"
          className={`nara-activity-header ${running ? 'is-running' : ''}`}
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={view.effectiveExpanded}
        >
          {headerContent}
        </button>
      ) : (
        <div className={`nara-activity-header is-static ${running ? 'is-running' : ''}`}>
          {headerContent}
        </div>
      )}

      {view.visibleSteps.length > 0 && (
        <div
          className="nara-activity-list"
          data-live-preview={view.isLivePreview ? 'true' : undefined}
        >
          {view.visibleSteps.map((step) => (
            <ActivityStepRow key={step.id} step={step} />
          ))}
        </div>
      )}
    </div>
  );
}
