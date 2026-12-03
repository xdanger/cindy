import {
  MAX_STATUS_QUERIES,
  parseSessionPrUrl,
  prStatusKey,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';
import type { TranscriptItem } from './transcriptModel';

/** One pull or merge request linked to a task, with the status its computer last reported. */
export interface ThreadPrEntry {
  ref: SessionPrRef;
  /** null until the computer has answered for this request. */
  status: PrStatusResult | null;
}

export type OkPrStatus = Extract<PrStatusResult, { ok: true }>;

/**
 * The requests a task shows, in the order desktop's title bar uses: pinned first, then the
 * viewer's own order, then the most recently mentioned. Removed and malformed entries are dropped.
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
  return refs
    .sort(
      (a, b) =>
        Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
        (b.priority ?? 0) - (a.priority ?? 0) ||
        (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
    )
    .slice(0, MAX_STATUS_QUERIES);
}

/** A read that failed without the computer saying anything definite about the request. */
function isUnclearFailure(status: PrStatusResult | null): boolean {
  return status === null || (!status.ok && (status.reason === 'fetch-failed' || status.reason === 'no-token'));
}

/**
 * Applies a fresh read over what is shown. A request whose status could not be read this time
 * keeps its last known one: a merged request must not fall back to looking unknown. A request the
 * computer says is gone, or cannot read at all, does not keep a status it no longer has.
 */
export function mergePrEntries(
  previous: readonly ThreadPrEntry[],
  next: readonly ThreadPrEntry[],
): ThreadPrEntry[] {
  return next.map((entry) => {
    if (entry.status?.ok || !isUnclearFailure(entry.status)) return entry;
    const key = prStatusKey(entry.ref);
    const carried = previous.find((item) => prStatusKey(item.ref) === key)?.status;
    return carried?.ok ? { ref: entry.ref, status: carried } : entry;
  });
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
export function derivePrSignal(items: readonly TranscriptItem[]): string {
  const links = new Set<string>();
  let commands = 0;
  for (const item of items) {
    if (item.kind === 'user' || (item.kind === 'assistant' && !item.isLive)) {
      if (!item.text.includes('/pull/') && !item.text.includes('/merge_requests/')) continue;
      for (const match of item.text.matchAll(PR_URL_RE)) {
        const ref = parseSessionPrUrl(match[0].replace(/[.,;:!?]+$/, ''));
        if (ref) links.add(prStatusKey(ref));
      }
    } else if (item.kind === 'activity') {
      for (const step of item.steps) {
        if (step.outputText === undefined || step.category === 'thinking') continue;
        if (PR_COMMAND_RE.test(step.inputText ?? step.target)) commands += 1;
      }
    }
  }
  return `${[...links].sort().join(',')}#${commands}`;
}
