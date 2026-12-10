import { parseSessionPrUrl, prStatusKey, type PrStatusResult, type SessionPrRef } from '@cindy/maker-shared';
import type { TranscriptItem } from './transcriptModel';

/** One pull or merge request linked to a task, with the status its computer last reported. */
export interface ThreadPrEntry {
  ref: SessionPrRef;
  /** null until the computer has answered for this request. */
  status: PrStatusResult | null;
  /** When this browser last saw the request's status change, by its own clock. */
  changedAt?: number;
}

export type OkPrStatus = Extract<PrStatusResult, { ok: true }>;

/**
 * A task shows its most recent requests; one that has gathered more keeps the newest. The number
 * is what the computer answers for in one status call: it ignores anything past the tenth.
 */
export const MAX_PR_CARDS = 10;

/**
 * The requests a task shows: the most recently mentioned, newest first. Removed and malformed
 * entries are dropped.
 */
export function selectSessionPrRefs(raw: unknown): SessionPrRef[] {
  if (!Array.isArray(raw)) return [];
  const refs: SessionPrRef[] = [];
  const seen = new Set<string>();
  for (const value of raw as Partial<SessionPrRef>[]) {
    if (
      !value ||
      typeof value !== 'object' ||
      typeof value.owner !== 'string' ||
      !value.owner ||
      typeof value.repo !== 'string' ||
      !value.repo ||
      typeof value.prNumber !== 'number' ||
      !Number.isSafeInteger(value.prNumber) ||
      value.prNumber <= 0 ||
      (value.provider !== undefined && value.provider !== 'github' && value.provider !== 'gitlab') ||
      (value.host !== undefined && typeof value.host !== 'string') ||
      value.removedAt
    ) {
      continue;
    }
    const ref = value as SessionPrRef;
    const key = prStatusKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0)).slice(0, MAX_PR_CARDS);
}

/** A read that failed without the computer saying anything definite about the request. */
function isUnclearFailure(status: PrStatusResult | null): boolean {
  return status === null || (!status.ok && (status.reason === 'fetch-failed' || status.reason === 'no-token'));
}

/** Everything a card draws from a status; two statuses with the same signature look the same. */
export function prStatusSignature(status: PrStatusResult | null): string {
  if (!status?.ok) return status ? `!${status.reason}` : '';
  const checks = status.checks;
  return [
    status.status,
    checks ? `${checks.failed}/${checks.pending}/${checks.passed}/${checks.skipped}` : '',
    status.unresolvedCount ?? '',
    status.mergeState ?? '',
    status.conflicts ?? '',
    status.reviewDecision ?? '',
    status.headSha ?? '',
  ].join('|');
}

/**
 * How many comments a request has, when its computer can say. A computer too old to count them
 * sends none, and a count below the open review threads cannot be right: either way the card shows
 * only what it knows for certain.
 */
export function prCommentCount(status: OkPrStatus): number | null {
  const total = status.commentCount;
  if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0) return null;
  if (status.unresolvedCount != null && total < status.unresolvedCount) return null;
  return total;
}

/**
 * Applies a fresh read over what is shown. A request whose status could not be read this time
 * keeps its last known one: a merged request must not fall back to looking unknown. A request the
 * computer says is gone, or cannot read at all, does not keep a status it no longer has.
 *
 * A request whose status differs from the one shown before is stamped with `now`, which moves it
 * to the front. The first status seen for a request is not a change.
 */
export function mergePrEntries(
  previous: readonly ThreadPrEntry[],
  next: readonly ThreadPrEntry[],
  now: number = Date.now(),
): ThreadPrEntry[] {
  return next.map((entry) => {
    const before = previous.find((item) => prStatusKey(item.ref) === prStatusKey(entry.ref));
    const kept = before?.changedAt !== undefined ? { changedAt: before.changedAt } : {};
    if (!entry.status?.ok && isUnclearFailure(entry.status)) {
      return before?.status?.ok ? { ref: entry.ref, status: before.status, ...kept } : { ...entry, ...kept };
    }
    // Measured against the last status the computer actually gave: a first answer, or one that
    // follows a failed read, is where watching starts, not a change.
    const changed = before?.status?.ok === true && prStatusSignature(before.status) !== prStatusSignature(entry.status);
    return { ref: entry.ref, status: entry.status, ...(changed ? { changedAt: now } : kept) };
  });
}

/**
 * A request title as a card shows it: without a leading `type(scope):` label, which says little
 * and would use up the few characters a card has. The full title stays in the hover text.
 */
export function prCardTitle(title: string): string {
  const trimmed = title.trim();
  const rest = trimmed.replace(
    /^(?:feat|fix|perf|refactor|docs|test|chore|build|ci|style|revert)(?:\([^)\n]*\))?!?:\s+/i,
    '',
  );
  return rest || trimmed;
}

/** When a request was last active for this task: mentioned in it, or seen to change. */
export function prActivityAt(entry: ThreadPrEntry): number {
  return Math.max(entry.ref.lastSeenAt ?? 0, entry.changedAt ?? 0);
}

/** Most recently active first; the request number settles ties so the order never flickers. */
export function sortPrEntries(entries: readonly ThreadPrEntry[]): ThreadPrEntry[] {
  return [...entries].sort((a, b) => prActivityAt(b) - prActivityAt(a) || b.ref.prNumber - a.ref.prNumber);
}

/** Requests whose status can no longer change, which a read need not ask about again. */
export function mergedPrKeys(entries: readonly ThreadPrEntry[]): string[] {
  return entries.flatMap((entry) =>
    entry.status?.ok && entry.status.status === 'merged' ? [prStatusKey(entry.ref)] : [],
  );
}

/**
 * A request that can still change is worth reading again on a timer. A merged or closed one is
 * not, and neither is one the computer cannot read until something outside changes: the request
 * is gone, or the computer is not signed in (which reaches here as `no-token`).
 */
export function isLivePrEntry(entry: ThreadPrEntry): boolean {
  const status = entry.status;
  if (!status) return true;
  if (!status.ok) return status.reason === 'fetch-failed';
  return status.status === 'open' || status.status === 'draft';
}

export type PrHeadlineKey =
  | 'merged'
  | 'closed'
  | 'checksFailed'
  | 'conflict'
  | 'changesRequested'
  | 'checksRunning'
  | 'threadsOpen'
  | 'draft'
  | 'ready'
  | 'behind'
  | 'reviewRequired'
  | 'checksPassed'
  | 'open'
  | 'unavailable';

export type PrTone = 'good' | 'bad' | 'wait' | 'done' | 'neutral';

export interface PrHeadline {
  key: PrHeadlineKey;
  tone: PrTone;
  count?: number;
}

/**
 * The one thing to know about a request right now. What blocks it comes first, then what is still
 * in motion, then what is settled.
 */
export function resolvePrHeadline(status: PrStatusResult | null): PrHeadline {
  if (!status?.ok) return { key: 'unavailable', tone: 'neutral' };
  if (status.status === 'merged') return { key: 'merged', tone: 'done' };
  if (status.status === 'closed') return { key: 'closed', tone: 'neutral' };
  const checks = status.checks ?? null;
  if (checks && checks.failed > 0) return { key: 'checksFailed', tone: 'bad', count: checks.failed };
  if (status.mergeState === 'DIRTY' || status.conflicts === true) return { key: 'conflict', tone: 'bad' };
  if (status.reviewDecision === 'CHANGES_REQUESTED') return { key: 'changesRequested', tone: 'wait' };
  if (checks && checks.pending > 0) return { key: 'checksRunning', tone: 'wait', count: checks.pending };
  if (status.unresolvedCount != null && status.unresolvedCount > 0) {
    return { key: 'threadsOpen', tone: 'wait', count: status.unresolvedCount };
  }
  if (status.status === 'draft') return { key: 'draft', tone: 'neutral' };
  if (status.mergeState === 'CLEAN') return { key: 'ready', tone: 'good' };
  if (status.mergeState === 'BEHIND') return { key: 'behind', tone: 'wait' };
  if (status.reviewDecision === 'REVIEW_REQUIRED') return { key: 'reviewRequired', tone: 'wait' };
  if (checks && checks.total > 0 && checks.passed > 0) return { key: 'checksPassed', tone: 'good' };
  return { key: 'open', tone: 'neutral' };
}

const PR_COMMAND_RE =
  /\b(?:pr_card|mr_card|manage_session_prs)\b|\bgh\s+pr\s+(?:create|ready|merge|close|reopen)\b|\bglab\s+mr\s+(?:create|merge|close|reopen)\b/;
const PR_URL_RE = /https:\/\/[^\s<>()[\]"'`]+\/(?:pull|merge_requests)\/\d+/g;

/**
 * Changes whenever the saved transcript gains a sign that the task's requests may have changed: a
 * request link in a message, or a finished step that opens or manages one. The computer links a
 * request to its task from exactly these, and tells nobody when it does; this is the cue to ask.
 */
const activityPrCommandCountCache = new WeakMap<Extract<TranscriptItem, { kind: 'activity' }>, number>();

function countActivityPrCommands(item: Extract<TranscriptItem, { kind: 'activity' }>): number {
  const cached = activityPrCommandCountCache.get(item);
  if (cached !== undefined) return cached;
  let count = 0;
  for (const step of item.steps) {
    if (step.outputText === undefined || step.category === 'thinking') continue;
    if (PR_COMMAND_RE.test(step.inputText ?? step.target) || PR_COMMAND_RE.test(step.target)) count += 1;
  }
  activityPrCommandCountCache.set(item, count);
  return count;
}

export function derivePrSignal(items: readonly TranscriptItem[]): string {
  const links = new Set<string>();
  let commands = 0;
  for (const item of items) {
    if (
      item.kind === 'user' ||
      item.kind === 'ask_user' ||
      item.kind === 'mcp_app' ||
      (item.kind === 'assistant' && !item.isLive)
    ) {
      const text =
        item.kind === 'ask_user' ? (item.answerText ?? '') : item.kind === 'mcp_app' ? item.app.text : item.text;
      if (!text.includes('/pull/') && !text.includes('/merge_requests/')) continue;
      for (const match of text.matchAll(PR_URL_RE)) {
        const ref = parseSessionPrUrl(match[0].replace(/[.,;:!?]+$/, ''));
        if (ref) links.add(prStatusKey(ref));
      }
    } else if (item.kind === 'activity') {
      commands += countActivityPrCommands(item);
    }
  }
  return `${[...links].sort().join(',')}#${commands}`;
}

const PR_READ_REFUSED =
  /GITHUB_READ_UNSUPPORTED|\[(?:DEVICE_LINK_)?CHANNEL_NOT_ALLOWED\] channel 'git-context:(?:pr-refs:list|pr-status|github-read)' not allowed remotely/;

export function isPrReadUnsupportedError(error: unknown): boolean {
  return PR_READ_REFUSED.test(String(error));
}
