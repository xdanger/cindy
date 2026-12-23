import type { PrStatusResult } from '@cindy/maker-shared';
import { isLivePrEntry, type OkPrStatus, type ThreadPrEntry } from './prStatus';

export type PrSignalKey =
  | 'conflict'
  | 'checksFailed'
  | 'changesRequested'
  | 'threadsOpen'
  | 'optionalFailed'
  | 'behind'
  | 'ready'
  | 'approved'
  | 'checksRunning'
  | 'reviewRequired'
  | 'blocked'
  | 'checksPassed'
  | 'draft'
  | 'open'
  | 'signIn'
  | 'sso'
  | 'cliMissing'
  | 'unsupported'
  | 'unavailable'
  | 'unread'
  | 'gone'
  | 'closed'
  | 'merged';

export type PrSignalTone = 'bad' | 'act' | 'busy' | 'wait' | 'good' | 'done' | 'neutral';

export interface PrSignal {
  key: PrSignalKey;
  tone: PrSignalTone;
  count?: number;
}

const TONES: Readonly<Record<PrSignalKey, PrSignalTone>> = {
  conflict: 'bad',
  checksFailed: 'bad',
  changesRequested: 'act',
  threadsOpen: 'act',
  optionalFailed: 'act',
  behind: 'act',
  ready: 'good',
  approved: 'good',
  checksRunning: 'busy',
  reviewRequired: 'wait',
  blocked: 'wait',
  checksPassed: 'good',
  draft: 'neutral',
  open: 'neutral',
  signIn: 'neutral',
  sso: 'neutral',
  cliMissing: 'neutral',
  unsupported: 'neutral',
  unavailable: 'neutral',
  unread: 'neutral',
  gone: 'neutral',
  closed: 'neutral',
  merged: 'done',
};

const URGENCY = Object.keys(TONES) as PrSignalKey[];

function signal(key: PrSignalKey, count?: number): PrSignal {
  return count === undefined ? { key, tone: TONES[key] } : { key, tone: TONES[key], count };
}

function unreadableSignal(reason: Extract<PrStatusResult, { ok: false }>['reason']): PrSignal {
  switch (reason) {
    case 'not-found':
      return signal('gone');
    case 'gh-missing':
    case 'glab-missing':
      return signal('cliMissing');
    case 'gh-not-logged-in':
    case 'glab-not-logged-in':
    case 'no-token':
      return signal('signIn');
    case 'gh-sso-required':
      return signal('sso');
    case 'unsupported':
      return signal('unsupported');
    default:
      return signal('unavailable');
  }
}

export function resolvePrSignal(status: PrStatusResult | null): PrSignal {
  if (!status) return signal('unread');
  if (!status.ok) return unreadableSignal(status.reason);
  if (status.status === 'merged') return signal('merged');
  if (status.status === 'closed') return signal('closed');

  const checks = status.checks ?? null;
  const failed = checks?.failed ?? 0;
  const pending = checks?.pending ?? 0;
  const merge = status.mergeState;
  const mergeableAsIs = merge === 'CLEAN' || merge === 'HAS_HOOKS' || merge === 'UNSTABLE';
  const failureIsOptional = mergeableAsIs;

  if (merge === 'DIRTY' || status.conflicts === true) return signal('conflict');
  if (failed > 0 && !failureIsOptional) return signal('checksFailed', failed);
  if (status.reviewDecision === 'CHANGES_REQUESTED') return signal('changesRequested');
  if ((status.unresolvedCount ?? 0) > 0) return signal('threadsOpen', status.unresolvedCount!);
  if (failed > 0) return signal('optionalFailed', failed);
  if (merge === 'BEHIND') return signal('behind');
  if (pending > 0) return signal('checksRunning', pending);
  if (status.status === 'draft') return signal('draft');
  if (mergeableAsIs) return signal('ready');
  if (status.reviewDecision === 'REVIEW_REQUIRED') return signal('reviewRequired');
  if (merge === 'BLOCKED') return signal('blocked');
  if (status.reviewDecision === 'APPROVED') return signal('approved');
  if (checks && checks.total > 0 && checks.passed > 0) return signal('checksPassed');
  return signal('open');
}

export function prSignalUrgency(value: PrSignal): number {
  return URGENCY.indexOf(value.key);
}

export function mostUrgentPrEntry(entries: readonly ThreadPrEntry[]): ThreadPrEntry | null {
  let best: ThreadPrEntry | null = null;
  let bestUrgency = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const urgency = prSignalUrgency(resolvePrSignal(entry.status));
    if (urgency < bestUrgency) {
      best = entry;
      bestUrgency = urgency;
    }
  }
  return best;
}

export function unreadBesidePrEntry(
  entries: readonly ThreadPrEntry[],
  lead: ThreadPrEntry,
): number {
  if (!lead.status?.ok) return 0;
  const { tone } = resolvePrSignal(lead.status);
  if (tone === 'bad' || tone === 'act') return 0;
  return entries.filter((entry) => {
    const { status } = entry;
    return !status || (!status.ok && status.reason !== 'not-found');
  }).length;
}

export type PrMarkKey = 'changesRequested' | 'approved' | 'threads' | 'failed';

export interface PrMark {
  key: PrMarkKey;
  tone: PrSignalTone;
  count?: number;
}

export function prSecondaryMarks(status: OkPrStatus, main: PrSignal): PrMark[] {
  if (status.status !== 'open' && status.status !== 'draft') return [];
  const marks: PrMark[] = [];
  const failed = status.checks?.failed ?? 0;
  if (failed > 0 && main.key === 'conflict') marks.push({ key: 'failed', tone: 'bad', count: failed });
  if (status.reviewDecision === 'CHANGES_REQUESTED' && main.key !== 'changesRequested') {
    marks.push({ key: 'changesRequested', tone: 'act' });
  }
  if (status.reviewDecision === 'APPROVED' && main.key !== 'approved') {
    marks.push({ key: 'approved', tone: 'good' });
  }
  const unresolved = status.unresolvedCount ?? 0;
  if (unresolved > 0 && main.key !== 'threadsOpen') {
    marks.push({ key: 'threads', tone: 'act', count: unresolved });
  }
  return marks;
}

export interface PrToneCount {
  tone: 'bad' | 'act' | 'busy' | 'good';
  key: PrSignalKey;
  count: number;
}

const TALLIED: ReadonlyArray<Omit<PrToneCount, 'count'>> = [
  { tone: 'bad', key: 'checksFailed' },
  { tone: 'act', key: 'changesRequested' },
  { tone: 'busy', key: 'checksRunning' },
  { tone: 'good', key: 'ready' },
];

export function summarizePrTones(entries: readonly ThreadPrEntry[]): PrToneCount[] {
  const tones = entries.map((entry) => resolvePrSignal(entry.status).tone);
  return TALLIED.map((item) => ({
    ...item,
    count: tones.filter((tone) => tone === item.tone).length,
  })).filter((item) => item.count > 0);
}

export type PrAttentionTone = 'bad' | 'running' | 'wait' | null;

const ATTENTION_ACTS: ReadonlySet<PrSignalKey> = new Set<PrSignalKey>([
  'changesRequested',
  'threadsOpen',
]);

export function resolvePrAttentionTone(entries: readonly ThreadPrEntry[]): PrAttentionTone {
  let running = false;
  let waitsForYou = false;
  for (const entry of entries) {
    const { key, tone } = resolvePrSignal(entry.status);
    if (tone === 'bad') return 'bad';
    if (ATTENTION_ACTS.has(key)) waitsForYou = true;
    else if (tone === 'busy') running = true;
  }
  if (waitsForYou) return 'wait';
  return running ? 'running' : null;
}

export const PR_STATUS_STALE_MS = 10 * 60_000;

export function stalePrObservedAt(entry: ThreadPrEntry, now: number): number | null {
  if (!entry.status?.ok || !isLivePrEntry(entry)) return null;
  const at = entry.status.observedAt;
  return typeof at === 'number' && at > 0 && now - at >= PR_STATUS_STALE_MS ? at : null;
}

export const PR_SETTLED_ALWAYS_SHOWN = 2;

export function splitSettledPrEntries(entries: readonly ThreadPrEntry[]): {
  shown: ThreadPrEntry[];
  folded: ThreadPrEntry[];
} {
  const isSettled = (entry: ThreadPrEntry) =>
    entry.status?.ok === true &&
    (entry.status.status === 'merged' || entry.status.status === 'closed');
  const settled = entries.filter(isSettled);
  if (settled.length <= PR_SETTLED_ALWAYS_SHOWN + 1) return { shown: [...entries], folded: [] };
  const folded = settled.slice(PR_SETTLED_ALWAYS_SHOWN);
  const hidden = new Set(folded);
  return { shown: entries.filter((entry) => !hidden.has(entry)), folded };
}
