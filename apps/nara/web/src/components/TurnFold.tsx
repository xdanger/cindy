import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';
import { useI18n } from '../i18n';
import { buildActivitySummary, formatActivityDuration, type TranscriptToolMedia } from '../transcriptModel';
import {
  buildWorkBeats,
  collectWorkMedia,
  collectWorkSteps,
  type WorkBeat,
  type WorkFoldChild,
  type WorkFoldRow,
} from '../turnFold';
import { useElapsedMs } from '../useElapsedMs';

/** Must cover the `.nara-fold-section` collapse transition in styles.css. */
const COLLAPSE_MS = 320;
/** Must cover the `[data-fold-settled]` animations in styles.css. */
const SETTLE_MS = 700;
/** The rhythm strip never grows past this many ticks; longer runs share ticks. */
const MAX_BEATS = 40;

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/**
 * One child of the fold. It unfolds and folds on a reversible CSS transition, mounts folded so
 * the opening has a start to animate from, and leaves the page once it has closed.
 */
function FoldSection({ open, tail, children }: { open: boolean; tail: boolean; children: ReactNode }) {
  const [mounted, setMounted] = useState(open);
  // A section that is open when the fold first appears is simply there; it does not unfold.
  const [entered, setEntered] = useState(open);
  const ref = useRef<HTMLDivElement>(null);
  if (open && !mounted) setMounted(true);

  useLayoutEffect(() => {
    if (!mounted) return;
    if (!open) {
      setEntered(false);
      return;
    }
    ref.current?.getBoundingClientRect();
    setEntered(true);
  }, [open, mounted]);

  useEffect(() => {
    if (open || !mounted) return;
    const timer = window.setTimeout(() => setMounted(false), reducedMotion() ? 0 : COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  if (!mounted) return null;
  const shown = open && entered;
  return (
    <div
      ref={ref}
      className="nara-fold-section"
      data-open={shown ? 'true' : 'false'}
      data-tail={tail ? 'true' : undefined}
      inert={!open}
    >
      <div className="nara-fold-section-clip">
        <div className="nara-fold-section-pad">{children}</div>
      </div>
    </div>
  );
}

function BeatTick({ beat, frontier, animateEnter }: { beat: WorkBeat; frontier: boolean; animateEnter: boolean }) {
  const ref = useRef<HTMLElement>(null);
  // Mount-only, through the Web Animations API: a CSS animation would replay every time the
  // transcript returns from `display: none`.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!animateEnter || !el || typeof el.animate !== 'function' || reducedMotion()) return;
    el.animate(
      [
        { transform: 'scaleY(0.2)', opacity: 0 },
        { transform: 'scaleY(1)', opacity: 1 },
      ],
      { duration: 420, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
    );
  }, []);
  return (
    <i
      ref={ref}
      className="nara-fold-beat"
      data-level={beat.level}
      data-error={beat.error ? 'true' : undefined}
      data-live={frontier ? 'true' : undefined}
    />
  );
}

/**
 * The rhythm of the work at a glance: a cluster per group of steps, a tick per step. It takes the
 * rhythm as text (`3241|11e3`: one digit per tick, `e` after a failed one, `|` between clusters)
 * so a strip whose rhythm did not change is not drawn again on every streamed character.
 */
const WorkBeats = memo(function WorkBeats({
  rhythm,
  running,
  label,
}: {
  rhythm: string;
  running: boolean;
  label: string;
}) {
  const clusters = useMemo(
    () =>
      rhythm.split('|').map((cluster) =>
        [...cluster.matchAll(/(\d)(e?)/g)].map(
          (tick): WorkBeat => ({ level: Number(tick[1]) as WorkBeat['level'], error: tick[2] === 'e' }),
        ),
      ),
    [rhythm],
  );
  const lastCluster = clusters.length - 1;
  // Ticks drawn with the fold are its history; only ticks that arrive later grow in.
  const settledRef = useRef(false);
  useEffect(() => {
    settledRef.current = true;
  }, []);
  if (clusters.reduce((sum, cluster) => sum + cluster.length, 0) < 2) return null;
  return (
    <span className="nara-fold-beats" role="img" aria-label={label} title={label}>
      {clusters.map((cluster, clusterIndex) => (
        <span className="nara-fold-beat-cluster" key={clusterIndex}>
          {cluster.map((beat, beatIndex) => (
            <BeatTick
              key={beatIndex}
              beat={beat}
              // The newest tick marks where the run is, whether or not that step has returned yet.
              frontier={running && clusterIndex === lastCluster && beatIndex === cluster.length - 1}
              animateEnter={settledRef.current}
            />
          ))}
        </span>
      ))}
    </span>
  );
});

/**
 * A turn's process folded into one line: how long it took and the rhythm of what was done. While
 * the turn runs, earlier phases fold into the line as they finish and the current one stays below.
 */
export function TurnFold({
  row,
  expanded,
  onToggle,
  visible,
  renderChild,
  renderMedia,
}: {
  row: WorkFoldRow;
  expanded: boolean;
  onToggle: (key: string) => void;
  visible: boolean;
  /** `liveTail`: the child is the part of a running fold the run is on now. */
  renderChild: (child: WorkFoldChild, liveTail: boolean) => ReactNode;
  renderMedia: (media: readonly TranscriptToolMedia[], cacheScope: string) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const { children, running, durationMs, progressMs } = row;
  // The header counts on from the saved progress by this browser's clock, and moves its anchor
  // forward whenever newly saved work shows the run is further along than it had counted.
  const anchorRef = useRef<{ at: number; base: number } | null>(null);
  if (!running) {
    anchorRef.current = null;
  } else if (progressMs !== undefined) {
    const now = Date.now();
    const counted = anchorRef.current ? anchorRef.current.base + (now - anchorRef.current.at) : -1;
    if (progressMs > counted) anchorRef.current = { at: now, base: progressMs };
  }
  const countingFromMs = anchorRef.current ? anchorRef.current.at - anchorRef.current.base : undefined;
  const elapsedMs = useElapsedMs(running, countingFromMs, visible);

  // The settle motion plays only for a run this fold watched finish, never for history.
  const [prevRunning, setPrevRunning] = useState(running);
  const [justSettled, setJustSettled] = useState(false);
  if (running !== prevRunning) {
    setPrevRunning(running);
    setJustSettled(prevRunning && !running && visible);
  }
  if (justSettled && !visible) setJustSettled(false);
  useEffect(() => {
    if (!justSettled) return;
    const timer = window.setTimeout(() => setJustSettled(false), SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [justSettled]);

  const steps = useMemo(() => collectWorkSteps(children), [children]);
  const media = useMemo(() => collectWorkMedia(children), [children]);
  const summary = useMemo(() => buildActivitySummary(steps, false, locale), [steps, locale]);
  const thinkingOnly = steps.length > 0 && steps.every((step) => step.category === 'thinking');
  const rhythm = useMemo(
    () =>
      buildWorkBeats(children, MAX_BEATS)
        .map((cluster) => cluster.map((beat) => `${beat.level}${beat.error ? 'e' : ''}`).join(''))
        .join('|'),
    [children],
  );

  const label = running
    ? t('thread.work.working')
    : durationMs !== undefined
      ? t(thinkingOnly ? 'thread.work.thought' : 'thread.work.worked', {
          duration: formatActivityDuration(durationMs, locale),
        })
      : t('thread.work.workedPlain');
  const foldedCount = children.length - row.openTail;

  return (
    <div
      className="nara-activity-group nara-fold"
      data-transcript-key={row.key}
      data-fold-running={running ? 'true' : 'false'}
      data-fold-expanded={expanded ? 'true' : undefined}
      data-fold-settled={justSettled ? 'true' : undefined}
    >
      <button
        type="button"
        className={`nara-activity-header nara-fold-header ${running ? 'is-running' : ''}`}
        onClick={() => onToggle(row.key)}
        aria-expanded={expanded}
      >
        <span className="nara-activity-glyph" aria-hidden="true">
          <span className="nara-activity-glyph-ring" />
          <span className="nara-activity-glyph-dot" />
        </span>
        <span className="nara-activity-header-text">{label}</span>
        {running && countingFromMs !== undefined && (
          <span className="nara-activity-duration">{formatActivityDuration(elapsedMs, locale)}</span>
        )}
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={expanded ? 'nara-activity-chevron is-expanded' : 'nara-activity-chevron'}
        />
        <WorkBeats rhythm={rhythm} running={running} label={summary} />
      </button>

      {children.map((child, index) => {
        const tail = index >= foldedCount;
        return (
          <FoldSection key={child.item.key} open={expanded || tail} tail={tail}>
            {renderChild(child, tail && running && !expanded)}
          </FoldSection>
        );
      })}

      {media.map((group) => renderMedia(group.media, group.key))}
    </div>
  );
}
