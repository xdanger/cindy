import { prefersReducedMotion as reducedMotion } from '../frameClock';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight, FilePen } from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import { ActivityGroup } from './ActivityGroup';
import { useDismissableLayer } from './useDismissableLayer';
import {
  formatActivityDuration,
  formatActivityTarget,
  formatActivityVerb,
  type TranscriptToolMedia,
} from '../transcriptModel';
import {
  collectWorkMedia,
  layoutWorkBeats,
  subscribeWorkMemory,
  summarizeWorkPhases,
  workMemoryVersion,
  type WorkBeat,
  type WorkBeatLevel,
  type WorkFoldChild,
  type WorkFoldRow,
  type WorkPhase,
} from '../turnFold';
import { InlineStepMediaContext, withoutInlineStepMedia } from '../stepMedia';
import { useElapsedMs } from '../useElapsedMs';

/** Must cover the `.nara-fold-section` collapse transition in styles.css. */
const COLLAPSE_MS = 320;
/** Must cover the `[data-fold-settled]` animations in styles.css, the wave across the strip included. */
const SETTLE_MS = 1200;
/** The rhythm strip never grows past this many ticks; longer runs share ticks. */
const MAX_BEATS = 40;
/** How long the pointer rests on a phase before its card appears. */
const CARD_DELAY_MS = 180;
/** A card that just closed reopens at once, so the pointer can travel along the strip. */
const CARD_WARM_MS = 400;
const CARD_GAP = 10;
const VIEWPORT_MARGIN = 8;

/** A request from the strip to open one group of steps and scroll to it. */
export interface WorkReveal {
  nonce: number;
  done?: () => void;
}

/** Which ticks the legend is pointing at: one kind of step, or the failed ones. */
export type WorkBrush = WorkBeatLevel | 'error';

const KIND_LABELS: ReadonlyArray<readonly [WorkBeatLevel, MessageKey]> = [
  [1, 'thread.work.kind.thinking'],
  [2, 'thread.work.kind.looking'],
  [3, 'thread.work.kind.acting'],
  [4, 'thread.work.kind.editing'],
];

/**
 * One child of the fold. It unfolds and folds on a reversible CSS transition, mounts folded so
 * the opening has a start to animate from, and leaves the page once it has closed.
 */
export function FoldSection({ open, tail, children }: { open: boolean; tail: boolean; children: ReactNode }) {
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

function BeatTick({
  beat,
  index,
  order,
  frontier,
  animateEnter,
}: {
  beat: WorkBeat;
  /** Position in its cluster and along the whole strip, which stagger the motions that travel. */
  index: number;
  order: number;
  frontier: boolean;
  animateEnter: boolean;
}) {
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
      style={{ '--beat-index': index, '--beat-order': order } as CSSProperties}
      data-level={beat.level}
      data-error={beat.error ? 'true' : undefined}
      data-live={frontier ? 'true' : undefined}
    />
  );
}

/** A tick as the strip draws it, beside what it stands for. */
function BeatLegend({ level, error, children }: { level: WorkBeatLevel; error?: boolean; children: ReactNode }) {
  return (
    <>
      <span className="nara-fold-legend-tick" aria-hidden="true">
        <i className="nara-fold-beat" data-level={level} data-error={error ? 'true' : undefined} />
      </span>
      {children}
    </>
  );
}

function stepTotal(phase: WorkPhase): number {
  return phase.counts.reduce((sum, count) => sum + count, 0);
}

/**
 * What one phase did, shown beside its cluster: the line that led into it, its steps by kind, the
 * files it changed and the step that failed. Read-only; it follows the pointer along the strip.
 */
function PhaseCard({
  id,
  phase,
  index,
  total,
  anchor,
}: {
  id: string;
  phase: WorkPhase;
  index: number;
  total: number;
  anchor: DOMRect;
}) {
  const { t, tp, locale } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ x: number; y: number; below: boolean } | null>(null);
  // The first placement is where the card appears; later ones are moves, and those glide.
  const [gliding, setGliding] = useState(false);
  const placedRef = useRef(false);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    const centre = anchor.left + anchor.width / 2;
    const x = Math.max(
      VIEWPORT_MARGIN,
      Math.min(centre - width / 2, window.innerWidth - width - VIEWPORT_MARGIN),
    );
    const below = anchor.top - height - CARD_GAP < VIEWPORT_MARGIN;
    setPlace({ x, y: below ? anchor.bottom + CARD_GAP : anchor.top - height - CARD_GAP, below });
    setGliding(placedRef.current);
    placedRef.current = true;
  }, [anchor, phase]);

  const steps = stepTotal(phase);
  const kinds = KIND_LABELS.filter(([level]) => phase.counts[level] > 0);
  const shownFiles = phase.files.slice(0, 3);
  const failure = phase.firstFailure
    ? [formatActivityVerb(phase.firstFailure, locale), formatActivityTarget(phase.firstFailure, locale)]
        .filter(Boolean)
        .join(' ')
    : '';
  return createPortal(
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className="nara-fold-card"
      data-placed={place ? 'true' : undefined}
      data-below={place?.below ? 'true' : undefined}
      data-gliding={gliding ? 'true' : undefined}
      style={place ? { transform: `translate3d(${Math.round(place.x)}px, ${Math.round(place.y)}px, 0)` } : undefined}
    >
      <div className="nara-fold-card-body">
        {phase.headline && <div className="nara-fold-card-title">{phase.headline}</div>}
        <div className="nara-fold-card-counts">
          {/* While some steps are only a count, the total is what accounts for the whole cluster. */}
          {phase.counts[0] > 0 && (
            <span className="nara-fold-count">
              <BeatLegend level={0}>
                {tp(steps, 'thread.work.stepsOne', 'thread.work.stepsMany', { count: steps })}
              </BeatLegend>
            </span>
          )}
          {kinds.map(([level, label]) => (
            <span className="nara-fold-count" key={level}>
              <BeatLegend level={level}>
                {t(label)} <b>{phase.counts[level]}</b>
              </BeatLegend>
            </span>
          ))}
        </div>
        {shownFiles.length > 0 && (
          <div className="nara-fold-card-line">
            <FilePen size={12} strokeWidth={1.75} aria-hidden="true" />
            <span className="nara-fold-card-files">{shownFiles.join(' · ')}</span>
            {phase.files.length > shownFiles.length && <span>+{phase.files.length - shownFiles.length}</span>}
          </div>
        )}
        {phase.failed > 0 && (
          <div className="nara-fold-card-line is-error">
            <BeatLegend level={3} error>
              <span className="nara-fold-card-files">{failure || t('thread.work.kind.failed')}</span>
              {phase.failed > 1 && <span>+{phase.failed - 1}</span>}
            </BeatLegend>
          </div>
        )}
        <div className="nara-fold-card-foot">
          <span>
            {index + 1}
            <i aria-hidden="true">/</i>
            {total}
          </span>
          <span>
            {phase.running
              ? t('thread.work.working')
              : phase.durationMs !== undefined
                ? formatActivityDuration(phase.durationMs, locale)
                : ''}
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The rhythm of the work at a glance: a cluster per phase, a tick per step. A tick is a bar whose
 * height and ink say how much the step changed, or a dot when the step is known only by count.
 *
 * It takes the rhythm as text (`3241|00e3`: one digit per tick, `e` after a failed one, `|`
 * between clusters), so the ticks are only worked out again when the rhythm changes. `phases`
 * says what each cluster did; an open card follows it as its phase goes on and ends.
 */
const WorkBeats = memo(function WorkBeats({
  rhythm,
  running,
  label,
  brush,
  phases,
  onOpenPhase,
  onToggle,
}: {
  rhythm: string;
  running: boolean;
  label: string;
  brush?: WorkBrush;
  /** Null while the strip is too crowded for a cluster to stand for one phase. */
  phases: readonly WorkPhase[] | null;
  onOpenPhase: (index: number) => void;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const clusters = useMemo(
    () =>
      rhythm.split('|').map((cluster) =>
        [...cluster.matchAll(/(\d)(e?)/g)].map(
          (tick): WorkBeat => ({ level: Number(tick[1]) as WorkBeatLevel, error: tick[2] === 'e' }),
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

  const cardId = useRef(`nara-fold-card-${Math.random().toString(36).slice(2, 10)}`).current;
  const [card, setCard] = useState<{ index: number; anchor: DOMRect } | null>(null);
  const [active, setActive] = useState(0);
  const timerRef = useRef<number | null>(null);
  const closedAtRef = useRef(0);
  const cardOpenRef = useRef(false);
  cardOpenRef.current = card !== null;
  const clearTimer = () => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = null;
  };
  const closeCard = useCallback(() => {
    clearTimer();
    if (cardOpenRef.current) closedAtRef.current = Date.now();
    setCard(null);
  }, []);
  const openCard = (index: number, el: HTMLElement, wait: boolean) => {
    clearTimer();
    const open = () => {
      timerRef.current = null;
      if (el.isConnected) setCard({ index, anchor: el.getBoundingClientRect() });
    };
    if (!wait || cardOpenRef.current || Date.now() - closedAtRef.current < CARD_WARM_MS) open();
    else timerRef.current = window.setTimeout(open, CARD_DELAY_MS);
  };
  useEffect(() => clearTimer, []);
  useDismissableLayer({
    enabled: card !== null,
    escapeCapture: false,
    preventEscapeDefault: false,
    stopEscapePropagation: false,
    onEscapeKeyDown: closeCard,
  });
  useEffect(() => {
    if (!card) return;
    window.addEventListener('scroll', closeCard, true);
    window.addEventListener('resize', closeCard);
    return () => {
      window.removeEventListener('scroll', closeCard, true);
      window.removeEventListener('resize', closeCard);
    };
  }, [card, closeCard]);

  const total = clusters.reduce((sum, cluster) => sum + cluster.length, 0);
  if (total < 2) return null;
  const interactive = phases !== null && phases.length === clusters.length;
  const shownPhase = card && interactive ? phases[card.index] : undefined;
  const focusIndex = Math.min(active, lastCluster);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLSpanElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.nara-fold-beat-cluster')];
    const next = buttons[buttons.indexOf(event.target as HTMLButtonElement) + (event.key === 'ArrowRight' ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
  };
  // Where a cluster does not take the pointer (touch, or the gaps between clusters), the strip is
  // part of the line, and the line opens the fold.
  const onStripClick = (event: ReactMouseEvent<HTMLSpanElement>) => {
    if ((event.target as HTMLElement).closest('button')) return;
    onToggle();
  };

  let order = 0;
  const ticks = (cluster: WorkBeat[], clusterIndex: number) =>
    cluster.map((beat, beatIndex) => (
      <BeatTick
        key={beatIndex}
        beat={beat}
        index={beatIndex}
        order={order++}
        // The newest tick marks where the run is, whether or not that step has returned yet.
        frontier={running && clusterIndex === lastCluster && beatIndex === cluster.length - 1}
        animateEnter={settledRef.current}
      />
    ));

  return (
    <span
      className="nara-fold-beats"
      role={interactive ? 'group' : 'img'}
      aria-label={label}
      data-brush={brush}
      data-card={shownPhase ? 'true' : undefined}
      onKeyDown={interactive ? onKeyDown : undefined}
      onClick={onStripClick}
      onPointerLeave={closeCard}
    >
      {clusters.map((cluster, clusterIndex) =>
        interactive ? (
          <button
            type="button"
            className="nara-fold-beat-cluster"
            key={clusterIndex}
            tabIndex={clusterIndex === focusIndex ? 0 : -1}
            aria-label={t('thread.work.phase', { index: clusterIndex + 1, total: clusters.length })}
            aria-describedby={card?.index === clusterIndex ? cardId : undefined}
            data-shown={card?.index === clusterIndex ? 'true' : undefined}
            onPointerEnter={(event: ReactPointerEvent<HTMLButtonElement>) => {
              if (event.pointerType === 'mouse') openCard(clusterIndex, event.currentTarget, true);
            }}
            onFocus={(event) => {
              setActive(clusterIndex);
              if (event.currentTarget.matches(':focus-visible')) openCard(clusterIndex, event.currentTarget, false);
            }}
            onBlur={closeCard}
            onClick={() => {
              closeCard();
              onOpenPhase(clusterIndex);
            }}
          >
            {ticks(cluster, clusterIndex)}
          </button>
        ) : (
          <span className="nara-fold-beat-cluster" key={clusterIndex}>
            {ticks(cluster, clusterIndex)}
          </span>
        ),
      )}
      {card && shownPhase && (
        <PhaseCard id={cardId} phase={shownPhase} index={card.index} total={clusters.length} anchor={card.anchor} />
      )}
    </span>
  );
});

interface WorkTotals {
  counts: number[];
  failed: number;
  steps: number;
  /** Some step is more than a count, so the strip has kinds to explain. */
  legible: boolean;
}

function totalWork(phases: readonly WorkPhase[]): WorkTotals {
  const counts = [0, 0, 0, 0, 0];
  let failed = 0;
  for (const phase of phases) {
    phase.counts.forEach((count, level) => (counts[level]! += count));
    failed += phase.failed;
  }
  const steps = counts.reduce((sum, count) => sum + count, 0);
  return { counts, failed, steps, legible: steps >= 2 && steps > counts[0]! };
}

/**
 * The first line of an opened fold: every kind of step with its count, each beside the tick that
 * stands for it. It is the strip's legend, and pointing at an entry picks its ticks out.
 */
function FoldOverview({
  totals,
  onBrush,
  onOpenFailure,
}: {
  totals: WorkTotals;
  onBrush: (brush: WorkBrush | undefined) => void;
  onOpenFailure: () => void;
}) {
  const { t, tp } = useI18n();
  const { counts, failed, steps } = totals;
  const kinds = KIND_LABELS.filter(([level]) => counts[level]! > 0);
  const brushOn = (brush: WorkBrush) => (event: ReactPointerEvent) => {
    if (event.pointerType === 'mouse') onBrush(brush);
  };
  const brushOff = () => onBrush(undefined);
  return (
    <div className="nara-fold-overview">
      <span className="nara-fold-count is-total">
        {tp(steps, 'thread.work.stepsOne', 'thread.work.stepsMany', { count: steps })}
      </span>
      {kinds.map(([level, label]) => (
        <span className="nara-fold-count" key={level} onPointerEnter={brushOn(level)} onPointerLeave={brushOff}>
          <BeatLegend level={level}>
            {t(label)} <b>{counts[level]}</b>
          </BeatLegend>
        </span>
      ))}
      {failed > 0 && (
        <button
          type="button"
          className="nara-fold-count is-action"
          title={t('thread.work.firstFailure')}
          onPointerEnter={brushOn('error')}
          onPointerLeave={brushOff}
          onFocus={() => onBrush('error')}
          onBlur={brushOff}
          onClick={onOpenFailure}
        >
          <BeatLegend level={3} error>
            {t('thread.work.kind.failed')} <b>{failed}</b>
          </BeatLegend>
        </button>
      )}
    </div>
  );
}

/**
 * A turn's process folded into one line: how long it took and the rhythm of what was done. While
 * the turn runs, earlier phases fold into the line as they finish and the current one stays below.
 */
export function TurnFold({
  row,
  expanded,
  onToggle,
  visible,
  scope = '',
  renderChild,
  renderRunningChild,
  renderMedia,
  childKeyOf,
}: {
  row: WorkFoldRow;
  expanded: boolean;
  onToggle: (key: string) => void;
  visible: boolean;
  scope?: string;
  renderChild: (child: WorkFoldChild, liveTail: boolean, reveal?: WorkReveal) => ReactNode;
  renderRunningChild?: (child: WorkFoldChild) => ReactNode;
  renderMedia: (media: readonly TranscriptToolMedia[], cacheScope: string) => ReactNode;
  childKeyOf?: (child: WorkFoldChild) => string;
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

  // Steps read when a group is opened reach the strip through the memory it shares with them.
  const memoryVersion = useSyncExternalStore(subscribeWorkMemory, workMemoryVersion, workMemoryVersion);
  const media = useMemo(() => collectWorkMedia(children), [children]);
  const [inlineMedia, setInlineMedia] = useState<ReadonlyMap<string, readonly string[]>>(() => new Map());
  const reportInlineMedia = useCallback((groupKey: string, urls: readonly string[]) => {
    setInlineMedia((current) => {
      if (urls.length === 0 && !current.has(groupKey)) return current;
      const next = new Map(current);
      if (urls.length > 0) next.set(groupKey, urls);
      else next.delete(groupKey);
      return next;
    });
  }, []);
  const phases = useMemo(() => summarizeWorkPhases(children, scope), [children, scope, memoryVersion]);
  const clusters = useMemo(() => layoutWorkBeats(phases, MAX_BEATS), [phases]);
  const totals = useMemo(() => totalWork(phases), [phases]);
  const rhythm = clusters
    .map((cluster) => cluster.map((beat) => `${beat.level}${beat.error ? 'e' : ''}`).join(''))
    .join('|');
  // A cluster answers for a phase only while the strip still draws one cluster per phase.
  const clusterPhases = clusters.length === phases.length ? phases : null;
  const phasesRef = useRef(clusterPhases);
  phasesRef.current = clusterPhases;
  const thinkingOnly =
    phases.length > 0 && phases.every((phase) => phase.counts[1] > 0 && phase.counts[1] === stepTotal(phase));

  const [brush, setBrush] = useState<WorkBrush>();
  // One reveal at a time: asking for another phase withdraws the last, and so does closing the fold.
  const [reveal, setReveal] = useState<WorkReveal & { key: string }>();
  useEffect(() => {
    if (!expanded) setReveal(undefined);
  }, [expanded]);
  const nonceRef = useRef(0);
  const revealPhase = useCallback((key: string) => {
    nonceRef.current += 1;
    const nonce = nonceRef.current;
    setReveal({ key, nonce, done: () => setReveal((current) => (current?.nonce === nonce ? undefined : current)) });
  }, []);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const toggle = useCallback(() => onToggle(row.key), [onToggle, row.key]);
  const openPhase = useCallback(
    (index: number) => {
      const phase = phasesRef.current?.[index];
      if (!phase) return;
      revealPhase(phase.key);
      if (!expandedRef.current) onToggle(row.key);
    },
    [onToggle, revealPhase, row.key],
  );
  const openFailure = () => {
    const phase = phases.find((candidate) => candidate.failed > 0);
    if (phase) revealPhase(phase.key);
  };

  const label = running
    ? t('thread.work.working')
    : durationMs !== undefined
      ? t(thinkingOnly ? 'thread.work.thought' : 'thread.work.worked', {
          duration: formatActivityDuration(durationMs, locale),
        })
      : t('thread.work.workedPlain');
  const foldedCount = children.length - row.openTail;
  const foldedRunningChildren =
    !expanded && row.hasRunningTools
      ? children
          .slice(0, foldedCount)
          .filter(
            (child) =>
              child.item.kind === 'activity' &&
              (child.item.hasRunningTools ||
                child.item.steps.some((step) => step.running === true && step.category !== 'thinking')),
          )
      : [];

  const openKeys = new Set((expanded ? children : children.slice(foldedCount)).map((child) => child.item.key));

  return (
    <div
      className="nara-activity-group nara-fold"
      data-transcript-key={row.key}
      data-work-row=""
      data-work-expanded={expanded ? 'true' : undefined}
      data-fold-running={running ? 'true' : 'false'}
      data-fold-expanded={expanded ? 'true' : undefined}
      data-fold-settled={justSettled ? 'true' : undefined}
    >
      <div className="nara-fold-head">
        <button
          type="button"
          className={`nara-activity-header nara-fold-header ${running ? 'is-running' : ''}`}
          onClick={toggle}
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
        </button>
        <WorkBeats
          rhythm={rhythm}
          running={running}
          label={t('thread.work.rhythm')}
          brush={expanded ? brush : undefined}
          phases={clusterPhases}
          onOpenPhase={openPhase}
          onToggle={toggle}
        />
      </div>

      {!expanded && foldedRunningChildren.length > 0 && (
        <div className="nara-fold-running-tools" data-running-tools-preview="true">
          {foldedRunningChildren.map((child) => (
            <Fragment key={`running-${child.item.key}`}>
              {renderRunningChild ? (
                renderRunningChild(child)
              ) : child.item.kind === 'activity' ? (
                <ActivityGroup
                  steps={child.item.steps}
                  running={false}
                  hasRunningTools={child.item.hasRunningTools}
                  deferredWork={child.item.deferredWork}
                  visible={visible}
                  runningToolsOnly
                />
              ) : null}
            </Fragment>
          ))}
        </div>
      )}

      {totals.legible && (
        <FoldSection open={expanded} tail={false}>
          <FoldOverview totals={totals} onBrush={setBrush} onOpenFailure={openFailure} />
        </FoldSection>
      )}

      <InlineStepMediaContext.Provider value={reportInlineMedia}>
        {children.map((child, index) => {
          const tail = index >= foldedCount;
          return (
            <FoldSection key={childKeyOf ? childKeyOf(child) : child.item.key} open={expanded || tail} tail={tail}>
              {renderChild(
                child,
                tail && running && !expanded,
                reveal && reveal.key === child.item.key ? reveal : undefined,
              )}
            </FoldSection>
          );
        })}
      </InlineStepMediaContext.Provider>

      {media.map((group) => {
        const rest = withoutInlineStepMedia(
          group.media,
          openKeys.has(group.key) ? inlineMedia.get(group.key) : undefined,
        );
        return rest.length > 0 ? renderMedia(rest, group.key) : null;
      })}
    </div>
  );
}
