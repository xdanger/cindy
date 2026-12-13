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
  return refs.sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0));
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
export interface MergePrEntriesOptions {
  isFenced?: (prKey: string) => boolean;
  latestStatusFor?: (prKey: string) => PrStatusResult | null;
}

export function isStalePrStatusByObservedAt(
  prev: PrStatusResult | null | undefined,
  next: PrStatusResult,
): boolean {
  return (
    prev?.ok === true &&
    next.ok === true &&
    typeof prev.observedAt === 'number' &&
    typeof next.observedAt === 'number' &&
    next.observedAt < prev.observedAt
  );
}

export function isMergedPrStatusRegression(
  prev: PrStatusResult | null | undefined,
  next: PrStatusResult,
): boolean {
  return prev?.ok === true && prev.status === 'merged' && next.ok === true && next.status !== 'merged';
}

export function samePrStatus(
  a: PrStatusResult | null | undefined,
  b: PrStatusResult | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

function fresherPrStatus(
  a: PrStatusResult | null,
  b: PrStatusResult | null,
): PrStatusResult | null {
  if (!a) return b;
  if (!b) return a;
  if (!a.ok && isUnclearFailure(a) && b.ok) return b;
  if (!b.ok && isUnclearFailure(b) && a.ok) return a;
  if (isMergedPrStatusRegression(a, b)) return a;
  if (isMergedPrStatusRegression(b, a)) return b;
  if (isStalePrStatusByObservedAt(b, a)) return b;
  if (isStalePrStatusByObservedAt(a, b)) return a;
  return b;
}

export function mergePrEntries(
  previous: readonly ThreadPrEntry[],
  next: readonly ThreadPrEntry[],
  now: number = Date.now(),
  options?: MergePrEntriesOptions,
): ThreadPrEntry[] {
  return next.map((entry) => {
    const key = prStatusKey(entry.ref);
    const before = previous.find((item) => prStatusKey(item.ref) === key);
    const kept = before?.changedAt !== undefined ? { changedAt: before.changedAt } : {};
    const deviceKnown = options?.latestStatusFor?.(key) ?? null;
    if (options?.isFenced?.(key)) {
      const fenced = deviceKnown ?? before?.status ?? null;
      if (fenced) {
        const changed =
          before?.status?.ok === true &&
          prStatusSignature(before.status) !== prStatusSignature(fenced);
        return { ref: entry.ref, status: fenced, ...(changed ? { changedAt: now } : kept) };
      }
    }
    const known = fresherPrStatus(before?.status ?? null, deviceKnown);
    if (!entry.status?.ok && isUnclearFailure(entry.status)) {
      if (known?.ok) {
        const changed =
          before?.status?.ok === true &&
          prStatusSignature(before.status) !== prStatusSignature(known);
        return { ref: entry.ref, status: known, ...(changed ? { changedAt: now } : kept) };
      }
      return { ...entry, ...kept };
    }
    if (
      entry.status &&
      known &&
      (isStalePrStatusByObservedAt(known, entry.status) ||
        (options !== undefined && isMergedPrStatusRegression(known, entry.status)))
    ) {
      const changed =
        before?.status?.ok === true &&
        prStatusSignature(before.status) !== prStatusSignature(known);
      return { ref: entry.ref, status: known, ...(changed ? { changedAt: now } : kept) };
    }
    const changed =
      before?.status?.ok === true &&
      prStatusSignature(before.status) !== prStatusSignature(entry.status);
    return { ref: entry.ref, status: entry.status, ...(changed ? { changedAt: now } : kept) };
  });
}

export function applyPrStatusToEntries(
  previous: readonly ThreadPrEntry[],
  status: PrStatusResult,
  now: number = Date.now(),
  options?: { fromPush?: boolean },
): { entries: ThreadPrEntry[]; changed: boolean } {
  if (!status.ok && status.reason !== 'not-found') {
    return { entries: [...previous], changed: false };
  }
  const key = prStatusKey(status);
  let changed = false;
  const next = previous.map((entry) => {
    if (prStatusKey(entry.ref) !== key) return entry;
    if (
      !options?.fromPush &&
      entry.status &&
      !entry.status.ok &&
      entry.status.reason === 'unsupported'
    ) {
      return entry;
    }
    if (
      !options?.fromPush &&
      (isStalePrStatusByObservedAt(entry.status, status) ||
        isMergedPrStatusRegression(entry.status, status))
    ) {
      return entry;
    }
    if (samePrStatus(entry.status, status)) return entry;
    changed = true;
    const sigChanged =
      entry.status?.ok === true &&
      prStatusSignature(entry.status) !== prStatusSignature(status);
    const kept = entry.changedAt !== undefined ? { changedAt: entry.changedAt } : {};
    return { ref: entry.ref, status, ...(sigChanged ? { changedAt: now } : kept) };
  });
  if (!changed) return { entries: [...previous], changed: false };
  return { entries: sortPrEntries(next), changed: true };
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

export function sortPrEntries(entries: readonly ThreadPrEntry[]): ThreadPrEntry[] {
  return [...entries].sort(
    (a, b) =>
      Number(isLivePrEntry(b)) - Number(isLivePrEntry(a)) ||
      prActivityAt(b) - prActivityAt(a) ||
      b.ref.prNumber - a.ref.prNumber,
  );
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

export type PrAttentionTone = 'bad' | 'running' | 'wait' | null;

export function resolvePrAttentionTone(entries: readonly ThreadPrEntry[]): PrAttentionTone {
  let running = false;
  let wait = false;
  for (const entry of entries) {
    const headline = resolvePrHeadline(entry.status);
    if (headline.tone === 'bad') return 'bad';
    if (
      isLivePrEntry(entry) &&
      entry.status?.ok &&
      entry.status.checks &&
      entry.status.checks.pending > 0
    ) {
      running = true;
    } else if (headline.key === 'changesRequested' || headline.key === 'threadsOpen') {
      wait = true;
    }
  }
  if (running) return 'running';
  return wait ? 'wait' : null;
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

export type PrReadChannel =
  | 'git-context:pr-refs:list'
  | 'git-context:pr-refs:list-all'
  | 'git-context:pr-status'
  | 'git-context:mr-status'
  | 'git-context:github-read';

export type PrReadKind = 'status' | 'details' | 'pr-status' | 'mr-status' | 'list-all';

export const PR_REFS_LIST_ALL_LIMIT = 2000;
export const PR_REFS_LIST_ALL_COMPLETE_BYTES = 1024 * 1024 - 8192;

export interface GroupedSessionPrRefs {
  bySession: Map<string, SessionPrRef[]>;
  truncated: boolean;
}

export function groupSessionPrRefsBySession(raw: unknown): GroupedSessionPrRefs | null {
  if (!Array.isArray(raw)) return null;
  const grouped = new Map<string, unknown[]>();
  const encoder = new TextEncoder();
  let bytes = 2;
  let truncated = raw.length >= PR_REFS_LIST_ALL_LIMIT;
  for (const item of raw) {
    if (!truncated) {
      bytes += encoder.encode(JSON.stringify(item) ?? 'null').length + 1;
      if (bytes >= PR_REFS_LIST_ALL_COMPLETE_BYTES) truncated = true;
    }
    if (!item || typeof item !== 'object') continue;
    const sessionId = (item as { sessionId?: unknown }).sessionId;
    if (typeof sessionId !== 'string' || !sessionId) continue;
    const bucket = grouped.get(sessionId);
    if (bucket) bucket.push(item);
    else grouped.set(sessionId, [item]);
  }
  const bySession = new Map<string, SessionPrRef[]>();
  if (!truncated) {
    for (const [sessionId, items] of grouped) {
      const selected = selectSessionPrRefs(items);
      if (selected.length > 0) bySession.set(sessionId, selected);
    }
  }
  return { bySession, truncated };
}

const PR_READ_CHANNELS = new Set<string>([
  'git-context:pr-refs:list',
  'git-context:pr-refs:list-all',
  'git-context:pr-status',
  'git-context:mr-status',
  'git-context:github-read',
]);

const IPC_ERROR_PREFIX_RE =
  /^(?:Error invoking remote method '[^']+':\s*)?(?:Error:\s*)?\[([A-Z0-9_]+)\]\s*([\s\S]*)$/;
const REMOTE_CHANNEL_REFUSED_RE = /^channel '([^']+)' not allowed remotely$/;

function normalizeChannelErrorCode(code: string | null): string | null {
  return code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' ? 'CHANNEL_NOT_ALLOWED' : code;
}

export function refusedPrReadChannel(
  error: unknown,
  expectedChannel?: PrReadChannel,
): PrReadChannel | null {
  if (!error) return null;
  const rawCode =
    typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : null;
  const rawMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && 'message' in error && typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : null;
  if (rawCode === null && rawMessage === null) return null;
  let code = normalizeChannelErrorCode(rawCode);
  let message = (rawMessage ?? '').trim();
  const matched = IPC_ERROR_PREFIX_RE.exec(message);
  if (matched) {
    const matchedCode = normalizeChannelErrorCode(matched[1] ?? null);
    if (!code) code = matchedCode;
    if (!rawCode || matchedCode === code) {
      message = (matched[2] ?? '').trim();
    }
  }
  const nested = IPC_ERROR_PREFIX_RE.exec(message);
  if (nested && code && normalizeChannelErrorCode(nested[1] ?? null) === code) {
    message = (nested[2] ?? '').trim();
  }
  if (code !== 'CHANNEL_NOT_ALLOWED') return null;
  const channel = REMOTE_CHANNEL_REFUSED_RE.exec(message)?.[1];
  if (!channel || !PR_READ_CHANNELS.has(channel)) return null;
  if (expectedChannel && channel !== expectedChannel) return null;
  return channel as PrReadChannel;
}

export function isPrReadUnsupportedError(
  error: unknown,
  expectedChannel?: PrReadChannel,
): boolean {
  return refusedPrReadChannel(error, expectedChannel) !== null;
}
