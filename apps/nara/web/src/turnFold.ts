import { isDeliveryProseText } from '@cindy/maker-shared/message-render';
import type { ActivityStep, TranscriptItem, TranscriptToolMedia } from './transcriptModel';

type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;
type ActivityItem = Extract<TranscriptItem, { kind: 'activity' }>;

/** One piece of a turn's process: a line of narration or a group of tool steps. */
export interface WorkFoldChild {
  item: AssistantItem | ActivityItem;
  /** Position of the item in the flat transcript, which row actions are still computed against. */
  index: number;
}

/**
 * The process of one turn, shown as a single line. Desktop and mobile fold a turn only once it
 * has an answer; here the fold also exists while the turn runs, so a long run stays one screen.
 */
export interface WorkFoldRow {
  kind: 'work';
  key: string;
  children: WorkFoldChild[];
  /**
   * How many trailing children stay shown while the rest is folded: the narration and steps the
   * run is on now, or the ones it stopped on when the turn ended without an answer.
   */
  openTail: number;
  running: boolean;
  startedAtMs?: number;
  durationMs?: number;
  /**
   * While running: how far the saved work has come since the fold began, measured between two of
   * the computer's own timestamps. The ticking header counts on from here by the browser's clock,
   * so a clock that disagrees with the computer's cannot add to or eat the elapsed time.
   */
  progressMs?: number;
}

export type TranscriptRow =
  | { kind: 'item'; item: TranscriptItem; index: number }
  | WorkFoldRow;

/** A steer is typed during a turn and does not start a new one. */
function isTurnBoundary(item: TranscriptItem): boolean {
  return item.kind === 'user' && item.delivery !== 'steer';
}

function isThinkingOnly(item: ActivityItem): boolean {
  return item.steps.length > 0 && item.steps.every((step) => step.category === 'thinking');
}

function childStartMs(item: AssistantItem | ActivityItem): number | undefined {
  return item.kind === 'activity' ? item.startedAtMs : item.createdAtMs;
}

function childEndMs(item: AssistantItem | ActivityItem): number | undefined {
  if (item.kind === 'assistant') return item.createdAtMs;
  return item.startedAtMs !== undefined && item.durationMs !== undefined
    ? item.startedAtMs + item.durationMs
    : item.startedAtMs;
}

/**
 * Groups a flat transcript into rows, folding each turn's process into one line.
 *
 * Stays out of the fold: the user's own messages, question and plan cards, errors, the reply the
 * turn ended on, and any reply that reads as a delivery (long or structured, by the rule desktop
 * and mobile share). A turn whose whole process is one group of steps keeps that group's own line.
 */
export function buildTranscriptRows(items: readonly TranscriptItem[], inTurn: boolean): TranscriptRow[] {
  const rows: TranscriptRow[] = [];

  const flushTurn = (from: number, to: number, anchor: TranscriptItem | undefined, active: boolean) => {
    if (from >= to) return;

    // The answer is the run of replies the turn ends on. Cards and errors after it do not unseat
    // it, and neither does a thinking block that was saved after the reply it preceded.
    const lateThinking = new Set<number>();
    let end = to - 1;
    while (end >= from) {
      const item = items[end]!;
      if (item.kind === 'assistant') break;
      if (item.kind === 'activity') {
        if (active || !isThinkingOnly(item) || item.media?.length) break;
        lateThinking.add(end);
      }
      end -= 1;
    }
    const answer = new Set<number>();
    for (let i = end; i >= from && items[i]!.kind === 'assistant'; i -= 1) answer.add(i);
    if (answer.size === 0) lateThinking.clear();

    let lastWorkIndex = -1;
    for (let i = to - 1; i >= from; i -= 1) {
      const item = items[i]!;
      if (item.kind === 'activity' || (item.kind === 'assistant' && !answer.has(i))) {
        lastWorkIndex = i;
        break;
      }
    }

    const anchorKey = anchor?.key;
    let boundaryMs = anchor?.kind === 'user' ? anchor.createdAtMs : undefined;
    let run: WorkFoldChild[] = [];
    let runOrdinal = 0;
    let foldBeforeAnswer: WorkFoldRow | null = null;

    const flushRun = (next: TranscriptItem | undefined): WorkFoldRow | null => {
      const children = run;
      run = [];
      if (children.length === 0) return null;
      const ordinal = runOrdinal;
      runOrdinal += 1;
      const last = children[children.length - 1]!;
      // With no answer, the run the turn stopped in keeps its last steps and the narration that
      // introduced them in view.
      let openTail = 0;
      if (answer.size === 0 && last.index === lastWorkIndex && last.item.kind === 'activity') {
        openTail = 1;
        while (
          openTail < children.length &&
          children[children.length - 1 - openTail]!.item.kind === 'assistant'
        ) {
          openTail += 1;
        }
      }
      const hasSteps = children.some((child) => child.item.kind === 'activity');
      if (!hasSteps || children.length < 2 || openTail >= children.length) {
        for (const child of children) rows.push({ kind: 'item', item: child.item, index: child.index });
        return null;
      }
      const firstStart = childStartMs(children[0]!.item);
      const startedAtMs =
        boundaryMs !== undefined && (firstStart === undefined || boundaryMs <= firstStart)
          ? boundaryMs
          : firstStart;
      const running = active && last.index === lastWorkIndex;
      let endMs: number | undefined;
      if (next && (next.kind === 'assistant' || next.kind === 'user') && next.createdAtMs !== undefined) {
        endMs = next.createdAtMs;
      } else {
        for (const child of children) {
          const ms = childEndMs(child.item);
          if (ms !== undefined) endMs = endMs === undefined ? ms : Math.max(endMs, ms);
        }
      }
      let progressMs: number | undefined;
      if (running && startedAtMs !== undefined) {
        for (const child of children) {
          // Steps still running are stamped by the browser as they stream in.
          if (child.item.kind === 'activity' && child.item.running) continue;
          const ms = childEndMs(child.item);
          if (ms !== undefined && ms >= startedAtMs) progressMs = Math.max(progressMs ?? 0, ms - startedAtMs);
        }
      }
      const fold: WorkFoldRow = {
        kind: 'work',
        key: `work-${anchorKey ?? children[0]!.item.key}-${ordinal}`,
        children,
        openTail,
        running,
        ...(startedAtMs !== undefined ? { startedAtMs } : {}),
        ...(!running && startedAtMs !== undefined && endMs !== undefined && endMs >= startedAtMs
          ? { durationMs: endMs - startedAtMs }
          : {}),
        ...(progressMs !== undefined ? { progressMs } : {}),
      };
      rows.push(fold);
      return fold;
    };

    for (let i = from; i < to; i += 1) {
      const item = items[i]!;
      if (lateThinking.has(i) && item.kind === 'activity') {
        if (foldBeforeAnswer) foldBeforeAnswer.children.push({ item, index: i });
        else rows.push({ kind: 'item', item, index: i });
        continue;
      }
      const folds =
        item.kind === 'activity' ||
        (item.kind === 'assistant' &&
          !answer.has(i) &&
          !item.isLive &&
          !item.carriesToolMedia &&
          !isDeliveryProseText(item.text));
      if (folds) {
        run.push({ item: item as AssistantItem | ActivityItem, index: i });
        continue;
      }
      const fold = flushRun(item);
      if (answer.has(i)) {
        if (fold) foldBeforeAnswer = fold;
      } else {
        foldBeforeAnswer = null;
      }
      rows.push({ kind: 'item', item, index: i });
      // A card carries no time, so the run after it measures from its own first step.
      boundaryMs = item.kind === 'assistant' || item.kind === 'user' ? item.createdAtMs : undefined;
    }
    flushRun(undefined);
  };

  let turnStart = 0;
  let anchor: TranscriptItem | undefined;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (!isTurnBoundary(item)) continue;
    flushTurn(turnStart, i, anchor, false);
    rows.push({ kind: 'item', item, index: i });
    anchor = item;
    turnStart = i + 1;
  }
  flushTurn(turnStart, items.length, anchor, inTurn);
  return rows;
}

/** How much a step changes: thinking, looking, acting, editing. Drawn as the height of its tick. */
export type WorkBeatLevel = 1 | 2 | 3 | 4;

export interface WorkBeat {
  level: WorkBeatLevel;
  error: boolean;
}

function beatLevel(step: ActivityStep): WorkBeatLevel {
  switch (step.category) {
    case 'thinking':
      return 1;
    case 'read':
    case 'search':
      return 2;
    case 'edit':
      return 4;
    default:
      return 3;
  }
}

function sampleBeats(steps: readonly ActivityStep[], count: number): WorkBeat[] {
  const beats: WorkBeat[] = [];
  for (let i = 0; i < count; i += 1) {
    const from = Math.floor((i * steps.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * steps.length) / count));
    let level: WorkBeatLevel = 1;
    let error = false;
    for (const step of steps.slice(from, to)) {
      level = Math.max(level, beatLevel(step)) as WorkBeatLevel;
      error ||= step.isError === true;
    }
    beats.push({ level, error });
  }
  return beats;
}

/**
 * The rhythm of a fold's work: one cluster of ticks per group of steps, one tick per step. Past
 * `maxBeats` steps, neighbouring steps share a tick that takes the strongest of them.
 */
export function buildWorkBeats(children: readonly WorkFoldChild[], maxBeats: number): WorkBeat[][] {
  const groups: ActivityStep[][] = [];
  let total = 0;
  for (const child of children) {
    if (child.item.kind !== 'activity' || child.item.steps.length === 0) continue;
    groups.push(child.item.steps);
    total += child.item.steps.length;
  }
  if (total === 0) return [];
  const cap = Math.max(1, maxBeats);
  if (total <= cap) return groups.map((steps) => sampleBeats(steps, steps.length));
  if (groups.length > cap) return [sampleBeats(groups.flat(), cap)];
  // One tick per group first, then the rest of the budget by size, largest remainder first, so
  // the strip never draws more than `cap` ticks.
  const spare = cap - groups.length;
  const shares = groups.map((steps) => ((steps.length - 1) * spare) / (total - groups.length));
  const counts = shares.map((share) => 1 + Math.floor(share));
  let left = cap - counts.reduce((sum, count) => sum + count, 0);
  const byRemainder = shares
    .map((share, index) => ({ index, remainder: share - Math.floor(share) }))
    .sort((a, b) => b.remainder - a.remainder);
  for (const { index } of byRemainder) {
    if (left <= 0) break;
    if (counts[index]! >= groups[index]!.length) continue;
    counts[index]! += 1;
    left -= 1;
  }
  return groups.map((steps, index) => sampleBeats(steps, Math.min(steps.length, counts[index]!)));
}

export function collectWorkSteps(children: readonly WorkFoldChild[]): ActivityStep[] {
  return children.flatMap((child) => (child.item.kind === 'activity' ? child.item.steps : []));
}

/**
 * What the fold's steps produced, shown under the fold whether it is open or not. Each group of
 * steps keeps its own strip and key: a later step may write a new image to the same path, and
 * the key is what tells the two versions apart.
 */
export function collectWorkMedia(
  children: readonly WorkFoldChild[],
): Array<{ key: string; media: readonly TranscriptToolMedia[] }> {
  return children.flatMap((child) =>
    child.item.kind === 'activity' && child.item.media?.length
      ? [{ key: child.item.key, media: child.item.media }]
      : [],
  );
}

/** The fold holding a message, for opening it when a link points at that message. */
export function findWorkFoldKeyForClientId(rows: readonly TranscriptRow[], clientId: string): string | null {
  for (const row of rows) {
    if (row.kind !== 'work') continue;
    const folded = row.children.length - row.openTail;
    for (let i = 0; i < folded; i += 1) {
      const item = row.children[i]!.item;
      if (item.kind === 'assistant' && item.clientId === clientId) return row.key;
    }
  }
  return null;
}
