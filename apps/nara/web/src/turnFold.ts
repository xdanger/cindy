import { isDeliveryProseText } from '@cindy/maker-shared/message-render';
import { registerAccountCacheReset } from './accountCacheReset';
import { historyDetailRevision } from './historyView';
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
  hasRunningTools?: boolean;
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
export function isTurnBoundary(item: TranscriptItem): boolean {
  if (item.kind === 'user') return item.delivery !== 'steer';
  return item.kind === 'system_card' && item.isUserTurnBoundary === true;
}

function isExecutionPhaseBoundary(item: TranscriptItem): boolean {
  return isTurnBoundary(item) || item.kind === 'auto_resume';
}

function isFailedAttempt(item: TranscriptItem): boolean {
  return item.kind === 'assistant' && item.failedAttempt === true;
}

function isThinkingOnly(item: ActivityItem): boolean {
  return item.steps.length > 0 && item.steps.every((step) => step.category === 'thinking');
}

function activityHasRunningTools(item: ActivityItem): boolean {
  return Boolean(
    item.hasRunningTools ||
      item.steps.some((step) => step.running === true && step.category !== 'thinking'),
  );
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
    for (let i = end; i >= from && items[i]!.kind === 'assistant' && !isFailedAttempt(items[i]!); i -= 1) {
      answer.add(i);
    }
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
          children[children.length - 1 - openTail]!.item.kind === 'assistant' &&
          !isFailedAttempt(children[children.length - 1 - openTail]!.item)
        ) {
          openTail += 1;
        }
      }
      const hasFailedAttempt = children.some((child) => isFailedAttempt(child.item));
      const hasSteps = hasFailedAttempt || children.some((child) => child.item.kind === 'activity');
      if (!hasSteps || (children.length < 2 && !hasFailedAttempt) || openTail >= children.length) {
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
      const foldedCount = children.length - openTail;
      const hasRunningTools =
        active &&
        children
          .slice(0, foldedCount)
          .some((child) => child.item.kind === 'activity' && activityHasRunningTools(child.item));
      const fold: WorkFoldRow = {
        kind: 'work',
        key: `work-${anchorKey ?? children[0]!.item.key}-${ordinal}`,
        children,
        openTail,
        running,
        ...(hasRunningTools ? { hasRunningTools: true } : {}),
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
        isFailedAttempt(item) ||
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
    if (!isExecutionPhaseBoundary(item)) continue;
    flushTurn(turnStart, i, anchor, false);
    rows.push({ kind: 'item', item, index: i });
    anchor = item;
    turnStart = i + 1;
  }
  flushTurn(turnStart, items.length, anchor, inTurn);
  return rows;
}

/**
 * How much a step changes: thinking, looking, acting, editing. Drawn as the height and ink of its
 * tick. `0` is a step known only by count: the computer said the phase took it, not what it was.
 */
export type WorkBeatLevel = 0 | 1 | 2 | 3 | 4;

export interface WorkBeat {
  level: WorkBeatLevel;
  error: boolean;
}

/** Steps per level: unknown, thinking, looking, acting, editing. */
export type WorkBeatCounts = [number, number, number, number, number];

/** One group of steps in a fold: what its cluster of ticks draws and what its card says. */
export interface WorkPhase {
  /** Key of the group of steps, which is what a click on the cluster opens. */
  key: string;
  /** The narration that led into these steps, else the first thought among them. */
  headline?: string;
  /** One beat per step, the ones known only by count first. */
  beats: WorkBeat[];
  counts: WorkBeatCounts;
  failed: number;
  /** The first step that failed, as its row reads. */
  firstFailure?: Pick<ActivityStep, 'verb' | 'verbKey' | 'target' | 'targetFileCount'>;
  /** Names of the files the steps changed, each once, in order. */
  files: string[];
  running: boolean;
  durationMs?: number;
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

/*
 * What each group of steps is known to have done, kept for as long as the page lives. A running
 * group only ever carries its latest few steps, and a finished one that was read as history
 * carries none until it is opened; without this the strip would forget steps it had drawn.
 *
 * Only the few facts a tick and a card need are kept, never a step's input or output. An entry
 * belongs to one group in one task on one computer. It holds two views of the same calls: the
 * steps read from the group's details, as last read, and the lines seen going by while it ran.
 * Both name a call by the saved message it came from, so one call is never counted twice and a
 * line that reports a failure after the read still marks the step.
 */
interface StepFact {
  level: WorkBeatLevel;
  error: boolean;
  /** The saved message the step came from, where known. */
  source?: string;
  /** Paths of the files a finished, successful edit changed. */
  files?: readonly string[];
  /** Paths an edit was asked to change and did not: it failed, or never came back. */
  unchanged?: readonly string[];
  /** How a failed step's row reads. */
  label?: NonNullable<WorkPhase['firstFailure']>;
  /** The opening of a thought. */
  thought?: string;
}

interface StepMemory {
  read: Map<string, StepFact>;
  seen: Map<string, StepFact>;
  /** The saved state a full read of the finished group covered: there, no step is a count alone. */
  completeRevision?: string;
}

const MEMORY_LIMIT = 600;
/** A phase known only by its count draws from at most this many dots, however long it ran. */
const COUNTED_BEATS_LIMIT = 240;
const stepMemory = new Map<string, StepMemory>();
const memoryListeners = new Set<() => void>();
let memoryVersion = 0;

function factOf(step: ActivityStep): StepFact {
  const level = beatLevel(step);
  const error = step.isError === true;
  // A call that has not come back, or never did, changed nothing that can be vouched for.
  const succeeded = !error && !step.running && step.outputText !== undefined;
  const asked = level === 4 ? (step.changedFiles ?? (step.filePath ? [step.filePath] : [])) : [];
  const thought = level === 1 && step.target && step.verbKey !== 'failedAttempt' ? headlineOf(step.target) : undefined;
  return {
    level,
    error,
    ...(step.sourceKey ? { source: step.sourceKey } : {}),
    ...(asked.length > 0 ? (succeeded ? { files: asked } : { unchanged: asked }) : {}),
    ...(error
      ? {
          label: {
            verb: step.verb,
            ...(step.verbKey ? { verbKey: step.verbKey } : {}),
            target: step.target.slice(0, 160),
            ...(step.targetFileCount !== undefined ? { targetFileCount: step.targetFileCount } : {}),
          },
        }
      : {}),
    ...(thought ? { thought } : {}),
  };
}

/** Names a group of steps in the memory: `scope` is the task and the computer it runs on. */
export function workMemoryKey(scope: string, itemKey: string): string {
  return `${scope}\0${itemKey}`;
}

function memoryOf(key: string): StepMemory {
  let memory = stepMemory.get(key);
  if (memory) {
    stepMemory.delete(key);
  } else {
    memory = { read: new Map(), seen: new Map() };
    if (stepMemory.size >= MEMORY_LIMIT) stepMemory.delete(stepMemory.keys().next().value!);
  }
  stepMemory.set(key, memory);
  return memory;
}

function memoryChanged(): void {
  memoryVersion += 1;
  for (const listener of memoryListeners) listener();
}

/**
 * A group of steps was opened and read: its ticks no longer stand for a count alone. `revision`
 * is the saved state that was read; `complete` says the read covered a finished group in full.
 * A full read is the whole truth and replaces what was read before. A partial one may have come
 * back shorter than the last (a page, a time budget), so it only adds to it.
 */
export function rememberWorkDetails(
  key: string,
  steps: readonly ActivityStep[],
  revision: string,
  complete: boolean,
): void {
  if (steps.length === 0) return;
  const memory = memoryOf(key);
  if (complete) {
    memory.read = new Map();
    memory.seen = new Map();
  }
  for (const step of steps) memory.read.set(step.id, factOf(step));
  memory.completeRevision = complete ? revision : undefined;
  memoryChanged();
}

/** Messages of a task were deleted: nothing remembered of its steps can be vouched for. */
export function forgetWorkMemory(scope: string): void {
  const prefix = workMemoryKey(scope, '');
  let forgot = false;
  for (const key of [...stepMemory.keys()]) {
    if (key.startsWith(prefix)) forgot = stepMemory.delete(key) || forgot;
  }
  if (forgot) memoryChanged();
}

export function subscribeWorkMemory(listener: () => void): () => void {
  memoryListeners.add(listener);
  return () => memoryListeners.delete(listener);
}

export function workMemoryVersion(): number {
  return memoryVersion;
}

export function resetWorkMemory(): void {
  stepMemory.clear();
  memoryChanged();
}

registerAccountCacheReset(resetWorkMemory);

/**
 * Keeps the steps the computer has named; the rest (`unnamed`) are for the caller to draw while
 * they are there. `learned` says whether any of it would change what the strip draws.
 */
function seeSteps(memory: StepMemory, steps: readonly ActivityStep[]): { unnamed: StepFact[]; learned: boolean } {
  const unnamed: StepFact[] = [];
  let learned = false;
  for (const step of steps) {
    const fact = factOf(step);
    if (!fact.source) {
      unnamed.push(fact);
      continue;
    }
    const known = memory.seen.get(step.id);
    learned ||=
      !known || known.level !== fact.level || known.error !== fact.error || Boolean(known.files) !== Boolean(fact.files);
    memory.seen.set(step.id, fact);
  }
  return { unnamed, learned };
}

/**
 * Steps of a group were shown as they went by, outside a fold: a turn's first group stands alone
 * until there is something to fold, and what it showed must not be a count once it is folded.
 */
export function observeWorkSteps(key: string, steps: readonly ActivityStep[]): void {
  if (steps.length > 0 && seeSteps(memoryOf(key), steps).learned) memoryChanged();
}

/** What is known of a group's steps, and how many of its calls are known only by count. */
function knownFacts(item: ActivityItem, scope: string): { facts: StepFact[]; counted: number } {
  const summary = item.deferredWork?.summary;
  if (!summary) return { facts: item.steps.map(factOf), counted: 0 };
  const key = workMemoryKey(scope, item.key);
  // A group read as history with nothing to count is still one beat of work.
  if (item.steps.length === 0 && !stepMemory.has(key)) return { facts: [], counted: Math.max(1, summary.toolCount) };
  const memory = memoryOf(key);
  // A step the computer has not named yet is drawn while it is there, and not remembered.
  const { unnamed } = seeSteps(memory, item.steps);
  const facts = [...memory.read.values()];
  const readBySource = new Map<string, number>();
  facts.forEach((fact, index) => {
    if (fact.source) readBySource.set(fact.source, index);
  });
  for (const fact of memory.seen.values()) {
    const index = readBySource.get(fact.source!);
    if (index === undefined) {
      facts.push(fact);
      continue;
    }
    // The same call, read earlier: a line seen since may know how it ended.
    const read = facts[index]!;
    if (fact.error && !read.error) {
      facts[index] = {
        ...read,
        error: true,
        files: undefined,
        unchanged: read.files ?? read.unchanged,
        ...(fact.label ? { label: fact.label } : {}),
      };
    } else if (!read.error && !read.files && fact.files) {
      facts[index] = { ...read, files: fact.files, unchanged: undefined };
    }
  }
  facts.push(...unnamed);
  if (!item.running && memory.completeRevision === historyDetailRevision(summary)) return { facts, counted: 0 };
  // One call can be drawn as several steps, so calls are counted by the message they came from.
  const calls = new Set<string>();
  let unsourced = 0;
  for (const fact of facts) {
    if (fact.level === 1) continue;
    if (fact.source) calls.add(fact.source);
    else unsourced += 1;
  }
  const counted = Math.max(0, summary.toolCount - calls.size - unsourced);
  return { facts, counted: facts.length + counted === 0 ? 1 : counted };
}

/** Shows each path by its name, with as much of its folder as tells it from the others. */
function fileNames(paths: readonly string[]): string[] {
  const parts = paths.map((path) => path.split(/[\\/]+/).filter(Boolean));
  const names = [...paths];
  let clashing = paths.map((_path, index) => index);
  for (let depth = 1; clashing.length > 0; depth += 1) {
    const sharing = new Map<string, number[]>();
    for (const index of clashing) {
      const name = parts[index]!.slice(-depth).join('/') || paths[index]!;
      names[index] = name;
      const group = sharing.get(name);
      if (group) group.push(index);
      else sharing.set(name, [index]);
    }
    // Only names that still read alike go a folder deeper, and only while they have one to add.
    clashing = [...sharing.values()]
      .filter((group) => group.length > 1)
      .flat()
      .filter((index) => parts[index]!.length > depth);
  }
  return names;
}

/** Markdown emphasis and code marks around a run of text; whatever is inside is kept as written. */
const INLINE_MARKS =
  /`([^`]+)`|\*\*([^*]+)\*\*|~~([^~]+)~~|(^|[^\w*])\*([^*\s][^*]*)\*(?![\w*])|(^|[^\w_])__?([^_\s][^_]*)__?(?!\w)/g;

/** The opening of a narration as one plain line. */
export function headlineOf(text: string): string | undefined {
  const line = text
    .split('\n')
    .map((part) =>
      part
        .replace(/^\s*(?:#{1,6}|[-*+>]|\d+[.)])\s+/, '')
        .replace(
          INLINE_MARKS,
          (_match, code, bold, struck, beforeStar, star, beforeBar, bar) =>
            code ?? bold ?? struck ?? (star !== undefined ? `${beforeStar}${star}` : `${beforeBar}${bar}`),
        )
        .trim(),
    )
    .find(Boolean);
  if (!line) return undefined;
  return line.length > 140 ? `${line.slice(0, 139).trimEnd()}…` : line;
}

/**
 * What each group of steps in a fold did, in order. `scope` names the task and the computer it
 * runs on, so what is remembered of one task's steps is never drawn for another's.
 */
export function summarizeWorkPhases(children: readonly WorkFoldChild[], scope = ''): WorkPhase[] {
  const phases: WorkPhase[] = [];
  let narration: string | undefined;
  for (const { item } of children) {
    if (item.kind === 'assistant') {
      if (!item.failedAttempt) narration = headlineOf(item.text) ?? narration;
      continue;
    }
    const { facts, counted } = knownFacts(item, scope);
    if (facts.length + counted === 0) {
      narration = undefined;
      continue;
    }
    const counts: WorkBeatCounts = [counted, 0, 0, 0, 0];
    const beats: WorkBeat[] = Array.from({ length: Math.min(counted, COUNTED_BEATS_LIMIT) }, () => ({
      level: 0,
      error: false,
    }));
    const paths = new Set<string>();
    const unchanged = new Set<string>();
    let failed = 0;
    let firstFailure: WorkPhase['firstFailure'];
    let thought: string | undefined;
    for (const fact of facts) {
      counts[fact.level] += 1;
      beats.push({ level: fact.level, error: fact.error });
      if (fact.error) {
        failed += 1;
        firstFailure ??= fact.label;
      }
      fact.files?.forEach((path) => paths.add(path));
      fact.unchanged?.forEach((path) => unchanged.add(path));
      thought ??= fact.thought;
    }
    // The computer lists a file once its call has come back, whether or not the call worked: one
    // that a step here is known to have left unchanged is not a file this phase changed.
    for (const artifact of item.deferredWork?.summary.artifacts ?? []) {
      if (artifact.source !== 'tool' || artifact.exclude || artifact.ready === false) continue;
      if (artifact.path && !unchanged.has(artifact.path)) paths.add(artifact.path);
    }
    const headline = narration ?? thought;
    phases.push({
      key: item.key,
      ...(headline ? { headline } : {}),
      beats,
      counts,
      failed,
      ...(firstFailure ? { firstFailure } : {}),
      files: fileNames([...paths]),
      running: item.running,
      ...(!item.running && item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
    });
    narration = undefined;
  }
  return phases;
}

function sampleBeats(source: readonly WorkBeat[], count: number): WorkBeat[] {
  const beats: WorkBeat[] = [];
  for (let i = 0; i < count; i += 1) {
    const from = Math.floor((i * source.length) / count);
    const to = Math.max(from + 1, Math.floor(((i + 1) * source.length) / count));
    let level: WorkBeatLevel = 0;
    let error = false;
    for (const beat of source.slice(from, to)) {
      level = Math.max(level, beat.level) as WorkBeatLevel;
      error ||= beat.error;
    }
    beats.push({ level, error });
  }
  return beats;
}

/**
 * Lays a fold's rhythm out as clusters of ticks: one cluster per group of steps, one tick per
 * step. Past `maxBeats` steps, neighbouring steps share a tick that takes the strongest of them;
 * with more groups than ticks, the whole fold is one cluster.
 */
export function layoutWorkBeats(phases: readonly WorkPhase[], maxBeats: number): WorkBeat[][] {
  const groups = phases.map((phase) => phase.beats);
  const total = groups.reduce((sum, beats) => sum + beats.length, 0);
  if (total === 0) return [];
  const cap = Math.max(1, maxBeats);
  if (total <= cap) return groups.map((beats) => [...beats]);
  if (groups.length > cap) return [sampleBeats(groups.flat(), cap)];
  // One tick per group first, then the rest of the budget by size, largest remainder first, so
  // the strip never draws more than `cap` ticks.
  const spare = cap - groups.length;
  const shares = groups.map((beats) => ((beats.length - 1) * spare) / (total - groups.length));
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
  return groups.map((beats, index) => sampleBeats(beats, Math.min(beats.length, counts[index]!)));
}

/** The rhythm of a fold's work, straight from its children. */
export function buildWorkBeats(children: readonly WorkFoldChild[], maxBeats: number, scope = ''): WorkBeat[][] {
  return layoutWorkBeats(summarizeWorkPhases(children, scope), maxBeats);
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
