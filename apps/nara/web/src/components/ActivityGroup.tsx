import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, FileText, Image as ImageIcon } from 'lucide-react';
import type { FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import {
  buildActivityHeaderLabel,
  formatActivityDuration,
  formatActivityVerb,
  resolveActivityGroupView,
  type ActivityStep,
} from '../transcriptModel';

/** Must cover the `.nara-activity-body` collapse transition in styles.css. */
const COLLAPSE_MS = 300;
/** Must cover the `[data-activity-settled]` animations in styles.css. */
const SETTLE_MS = 700;
const EASE_OUT = 'cubic-bezier(0.22, 1, 0.36, 1)';

type StepState = 'running' | 'error' | 'done' | 'pending';

/** Lets a step's file open from its row. */
export interface ActivityFileLinks {
  /** What opening the file shows, or null when the device cannot be asked for that path. */
  resolve: (filePath: string) => FilePreviewTarget | null;
  /** Offline, the name stays where it is but does not open. */
  online: boolean;
  open: (target: FilePreviewTarget) => void;
}

function resolveStepState(step: ActivityStep): StepState {
  if (step.running) return 'running';
  if (step.isError) return 'error';
  // A tool that stopped without a result is unknown, not successful.
  if (step.category === 'thinking' || step.outputText !== undefined) return 'done';
  return 'pending';
}

/**
 * One-shot entrance motion. Run through the Web Animations API rather than a CSS animation so it
 * cannot replay when the transcript returns from `display: none` (the chat tab is kept mounted).
 */
function playOnce(el: HTMLElement | null, keyframes: Keyframe[], duration: number): void {
  if (!el || typeof el.animate !== 'function') return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  el.animate(keyframes, { duration, easing: EASE_OUT });
}

function ActivityStepRow({
  step,
  live,
  expanded,
  onToggle,
  animateEnter,
  fileLinks,
}: {
  step: ActivityStep;
  /** Where the run currently is: the light sweeps this row. */
  live: boolean;
  expanded: boolean;
  onToggle: (stepId: string) => void;
  animateEnter: boolean;
  fileLinks?: ActivityFileLinks;
}) {
  const { t, locale } = useI18n();
  const { filePath } = step;
  const resolveFile = fileLinks?.resolve;
  // The file this step read or changed, when the device can be asked for it.
  const fileTarget = useMemo(
    () => (filePath && resolveFile ? resolveFile(filePath) : null),
    [filePath, resolveFile],
  );
  const hasDetail = Boolean(step.inputText || step.outputText);
  const showDetail = expanded && hasDetail;
  const verbLabel = formatActivityVerb(step, locale);
  const isThinking = step.category === 'thinking';
  const rowTitle = isThinking
    ? step.target || verbLabel
    : step.target
      ? `${verbLabel} ${step.target}`
      : verbLabel;

  const itemRef = useRef<HTMLDivElement>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  // Mount-only: reads the value `animateEnter` had when the row appeared.
  useLayoutEffect(() => {
    if (!animateEnter) return;
    playOnce(
      itemRef.current,
      [
        { opacity: 0, transform: 'translateY(5px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      340,
    );
  }, []);
  useLayoutEffect(() => {
    if (!showDetail) return;
    playOnce(
      detailRef.current,
      [
        { opacity: 0, transform: 'translateY(-3px)' },
        { opacity: 1, transform: 'translateY(0)' },
      ],
      240,
    );
  }, [showDetail]);

  const fileLabel = fileTarget && (
    <>
      {fileTarget.kind === 'image' ? (
        <ImageIcon size={12} strokeWidth={1.75} aria-hidden="true" />
      ) : (
        <FileText size={12} strokeWidth={1.75} aria-hidden="true" />
      )}
      {/* The file that opens, which for a moved file is its new name. */}
      <span className="nara-activity-file-name">{fileTarget.fileName}</span>
    </>
  );
  // `asLink` is false for the sheen's copy, which mirrors the text without a second control.
  const renderRowText = (asLink: boolean) =>
    isThinking ? (
      <span className="nara-activity-thinking-text">{step.target || verbLabel}</span>
    ) : (
      <>
        <span className="nara-activity-verb">{verbLabel}</span>
        {fileTarget && asLink ? (
          <button
            type="button"
            className="nara-activity-target nara-activity-file"
            disabled={!fileLinks?.online}
            onClick={() => fileLinks?.open(fileTarget)}
            title={filePath}
          >
            {fileLabel}
          </button>
        ) : fileTarget ? (
          <span className="nara-activity-target nara-activity-file">{fileLabel}</span>
        ) : (
          step.target && (
            <span className={`nara-activity-target ${step.monoTarget ? 'mono' : ''}`}>{step.target}</span>
          )
        )}
      </>
    );

  const rowContent = (
    <>
      <span className="nara-activity-node" aria-hidden="true" />

      <span className="nara-activity-row-text">
        {renderRowText(true)}
        {/* The light crossing the live step: a moving window onto a brighter copy of the same text. */}
        {live && (
          <span className="nara-activity-sheen" aria-hidden="true">
            <span className="nara-activity-sheen-text">{renderRowText(false)}</span>
          </span>
        )}
      </span>

      {!isThinking && step.isError && (
        <span className="nara-activity-err-badge">{t('thread.activity.error')}</span>
      )}

      {hasDetail && (
        <ChevronRight
          size={12}
          aria-hidden="true"
          className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
        />
      )}
    </>
  );

  return (
    <div
      ref={itemRef}
      className="nara-activity-item"
      data-step-id={step.id}
      data-activity-step={step.category}
      data-step-state={resolveStepState(step)}
      data-step-live={live ? 'true' : undefined}
    >
      {hasDetail && fileTarget ? (
        // The file link is a control of its own, so the toggle sits under the row instead of around it.
        <div className="nara-activity-row has-file">
          <button
            type="button"
            className="nara-activity-row-hit"
            onClick={() => onToggle(step.id)}
            aria-expanded={expanded}
            aria-label={rowTitle}
            title={rowTitle}
          />
          {rowContent}
        </div>
      ) : hasDetail ? (
        <button
          type="button"
          className="nara-activity-row"
          onClick={() => onToggle(step.id)}
          aria-expanded={expanded}
          title={rowTitle}
        >
          {rowContent}
        </button>
      ) : (
        <div className="nara-activity-row is-static" title={rowTitle}>
          {rowContent}
        </div>
      )}

      {showDetail && (
        <div ref={detailRef} className={`nara-activity-detail ${isThinking ? 'prose' : 'mono'}`}>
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
  fileLinks,
}: {
  steps: readonly ActivityStep[];
  running: boolean;
  startedAtMs?: number;
  durationMs?: number;
  visible?: boolean;
  /** When given, a step's file becomes a link that opens it. */
  fileLinks?: ActivityFileLinks;
}) {
  const { locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [expandedStepIds, setExpandedStepIds] = useState<ReadonlySet<string>>(() => new Set());
  const [prevRunning, setPrevRunning] = useState(running);
  // Set only for a run this component watched finish on screen, so history never plays the settle motion.
  const [justSettled, setJustSettled] = useState(false);

  // Auto-collapse as soon as tool execution finishes so completed turns stay compact.
  if (running !== prevRunning) {
    setPrevRunning(running);
    setJustSettled(prevRunning && !running && visible);
    if (prevRunning && !running && expanded) {
      setExpanded(false);
    }
  }

  // Hiding the chat cancels the settle animations; drop the flag so they cannot restart on return.
  if (justSettled && !visible) {
    setJustSettled(false);
  }

  useEffect(() => {
    if (!justSettled) return;
    const timer = window.setTimeout(() => setJustSettled(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [justSettled]);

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
  const visibleCount = view.visibleSteps.length;

  // Keep the rows mounted while the list folds shut, then drop them.
  const [retainedCount, setRetainedCount] = useState(visibleCount);
  if (visibleCount > 0 && retainedCount !== visibleCount) {
    setRetainedCount(visibleCount);
  }
  const closing = visibleCount === 0 && retainedCount > 0;
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => setRetainedCount(0), COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [closing]);
  const renderedSteps = closing ? steps.slice(-retainedCount) : view.visibleSteps;
  const bodyMounted = renderedSteps.length > 0;

  // The full list unfolds and folds on one reversible CSS transition, so closing mid-open simply
  // turns around. It mounts folded, and opens once that folded state has been laid out.
  const bodyRef = useRef<HTMLDivElement>(null);
  const [bodyEntered, setBodyEntered] = useState(false);
  useLayoutEffect(() => {
    if (!bodyMounted) {
      setBodyEntered(false);
      return;
    }
    bodyRef.current?.getBoundingClientRect();
    setBodyEntered(true);
  }, [bodyMounted]);
  // The live preview appears in place, row by row, without unfolding.
  const bodyOpen = !closing && (view.isLivePreview || bodyEntered);

  // Rolling live preview: when older rows leave as new ones arrive, slide the surviving rows up from
  // where they were. Row positions are re-read on every commit as layout offsets inside the list
  // (which is their offset parent), so neither a slide in flight nor a row's own entrance skews
  // them. The slide covers the first surviving row's real displacement plus whatever an earlier
  // slide still had left, capped at half the preview so a tall row leaving never slides every row
  // out of view.
  const listRef = useRef<HTMLDivElement>(null);
  const rowTopsRef = useRef<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const prevTops = rowTopsRef.current;
    const nextTops = new Map<string, number>();
    rowTopsRef.current = nextTops;
    const list = listRef.current;
    if (!list || !view.isLivePreview) return;
    let displacement: number | null = null;
    for (const child of list.children) {
      const row = child as HTMLElement;
      const stepId = row.dataset.stepId;
      if (!stepId) continue;
      nextTops.set(stepId, row.offsetTop);
      const prevTop = prevTops.get(stepId);
      if (displacement === null && prevTop !== undefined) {
        displacement = prevTop - row.offsetTop;
      }
    }
    if (displacement === null || displacement < 1) return;
    if (typeof list.getAnimations !== 'function' || typeof DOMMatrixReadOnly === 'undefined') return;
    const inFlight = new DOMMatrixReadOnly(getComputedStyle(list).transform).m42;
    for (const animation of list.getAnimations()) animation.cancel();
    const offset = Math.min(displacement + Math.max(0, inFlight), list.offsetHeight / 2);
    playOnce(list, [{ transform: `translateY(${offset}px)` }, { transform: 'translateY(0)' }], 340);
  });

  const toggleStep = (stepId: string) => {
    setExpandedStepIds((prev) => {
      const next = new Set(prev);
      if (!next.delete(stepId)) next.add(stepId);
      return next;
    });
  };

  // A fast tool returns in milliseconds, long before the agent issues its next call. Until then the
  // newest step still marks where the run is, so it stays live even though its own result is in.
  // It only stands in when no shown step is executing, so overlapping calls pulse on the one still running.
  const liveTailId =
    running && !renderedSteps.some((step) => step.running)
      ? renderedSteps[renderedSteps.length - 1]?.id
      : undefined;

  const headerLabel = buildActivityHeaderLabel(steps, running, locale);
  const durationLabel =
    running && startedAtMs !== undefined
      ? formatActivityDuration(elapsedMs, locale)
      : !running && durationMs !== undefined
        ? formatActivityDuration(durationMs, locale)
        : null;

  const headerContent = (
    <>
      {/* An orbiting ring while running; it settles into the node that heads the rail. */}
      <span className="nara-activity-glyph" aria-hidden="true">
        <span className="nara-activity-glyph-ring" />
        <span className="nara-activity-glyph-dot" />
      </span>
      <span className="nara-activity-header-text">{headerLabel}</span>
      {durationLabel && <span className="nara-activity-duration">{durationLabel}</span>}
      {view.canToggle && (
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={view.effectiveExpanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
        />
      )}
    </>
  );

  return (
    <div
      className="nara-activity-group"
      data-activity-running={running ? 'true' : 'false'}
      data-activity-settled={justSettled ? 'true' : undefined}
    >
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

      {bodyMounted && (
        <div
          ref={bodyRef}
          className="nara-activity-body"
          data-open={bodyOpen ? 'true' : 'false'}
          data-live-preview={view.isLivePreview ? 'true' : undefined}
          inert={closing}
        >
          <div className="nara-activity-list" ref={listRef}>
            {renderedSteps.map((step) => (
              <ActivityStepRow
                key={step.id}
                step={step}
                live={step.running === true || step.id === liveTailId}
                expanded={expandedStepIds.has(step.id)}
                onToggle={toggleStep}
                animateEnter={view.isLivePreview}
                fileLinks={fileLinks}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
