import { registerAccountCacheReset } from './accountCacheReset';
import { arePrReadsUnsupported } from './prReadSupport';
import { isLivePrEntry } from './prStatus';
import { parseThreadKey } from './threadKey';
import {
  notifyThreadPrEntries,
  subscribeAllPrRefsInvalidations,
  threadPrCache,
} from './threadPrStatusCache';
import { primeThreadPrStatus } from './useThreadPrStatus';

const REST_MS = 600;
const LIVE_FRESH_MS = 5 * 60_000;
const SETTLED_FRESH_MS = 30 * 60_000;
const RETRY_MS = 60_000;
const TICK_MS = 60_000;
const UNANSWERED_AFTER_MS = 2_500;
const READS_AT_ONCE_PER_DEVICE = 2;
const MAX_MISSED_ENTRIES = 500;
export const MAX_PR_ROWS_READ = 30;

interface VisibleRow {
  views: number;
  shownAt: number;
}

const rows = new Map<string, VisibleRow>();
const missedAt = new Map<string, number>();
const unanswered = new Set<string>();
const readingOn = new Map<string, number>();
let generation = 0;
let pumpTimer: number | null = null;
let pumpAt = 0;
let stopListening: (() => void) | null = null;

function rememberMissed(threadId: string, now: number): void {
  missedAt.delete(threadId);
  missedAt.set(threadId, now);
  while (missedAt.size > MAX_MISSED_ENTRIES) {
    const oldest = missedAt.keys().next().value;
    if (oldest === undefined) break;
    missedAt.delete(oldest);
  }
}

export function clearPrRowReads(): void {
  generation += 1;
  missedAt.clear();
  const clearedUnanswered = [...unanswered];
  unanswered.clear();
  if (pumpTimer !== null) {
    window.clearTimeout(pumpTimer);
    pumpTimer = null;
  }
  for (const threadId of clearedUnanswered) notifyThreadPrEntries(threadId);
  if (rows.size > 0) pumpIn(REST_MS);
}

registerAccountCacheReset(clearPrRowReads, { scope: 'user' });

function pumpIn(delayMs: number): void {
  const at = Date.now() + delayMs;
  if (pumpTimer !== null) {
    if (pumpAt <= at) return;
    window.clearTimeout(pumpTimer);
  }
  pumpAt = at;
  pumpTimer = window.setTimeout(() => {
    pumpTimer = null;
    pump();
  }, delayMs);
}

function isDue(threadId: string, row: VisibleRow, now: number): boolean {
  if (now - row.shownAt < REST_MS || arePrReadsUnsupported(threadId, 'status')) return false;
  const missed = missedAt.get(threadId);
  if (missed !== undefined && now - missed < RETRY_MS) return false;
  const cached = threadPrCache.entries.get(threadId);
  if (!cached || cached.expired) return true;
  const freshFor = cached.entries.some(isLivePrEntry) ? LIVE_FRESH_MS : SETTLED_FRESH_MS;
  return now - cached.fetchedAt >= freshFor;
}

function setUnanswered(threadId: string, value: boolean): void {
  if (value === unanswered.has(threadId)) return;
  if (value) unanswered.add(threadId);
  else unanswered.delete(threadId);
  notifyThreadPrEntries(threadId);
}

async function read(threadId: string, deviceId: string): Promise<void> {
  const gen = generation;
  readingOn.set(deviceId, (readingOn.get(deviceId) ?? 0) + 1);
  let learned = false;
  try {
    learned = await primeThreadPrStatus(threadId, 0).catch(() => false);
  } finally {
    const left = (readingOn.get(deviceId) ?? 1) - 1;
    if (left > 0) readingOn.set(deviceId, left);
    else readingOn.delete(deviceId);
  }
  if (gen !== generation) {
    if (rows.size > 0) pumpIn(0);
    return;
  }
  if (learned) {
    missedAt.delete(threadId);
    setUnanswered(threadId, false);
  } else if (rows.has(threadId) && !document.hidden) {
    rememberMissed(threadId, Date.now());
    setUnanswered(
      threadId,
      !threadPrCache.entries.has(threadId) && !arePrReadsUnsupported(threadId, 'status'),
    );
  }
  pumpIn(0);
}

function pump(): void {
  if (rows.size === 0 || document.hidden) return;
  const now = Date.now();
  let next = TICK_MS;
  for (const [threadId, row] of [...rows].slice(0, MAX_PR_ROWS_READ)) {
    const age = now - row.shownAt;
    if (age < REST_MS) next = Math.min(next, REST_MS - age);
    if (threadPrCache.entries.has(threadId)) {
      unanswered.delete(threadId);
    } else if (!arePrReadsUnsupported(threadId, 'status')) {
      if (age >= UNANSWERED_AFTER_MS) setUnanswered(threadId, true);
      else next = Math.min(next, UNANSWERED_AFTER_MS - age);
    }
    const deviceId = parseThreadKey(threadId)?.executorId;
    if (!deviceId || threadPrCache.inflight.get(threadId)) continue;
    if ((readingOn.get(deviceId) ?? 0) >= READS_AT_ONCE_PER_DEVICE) continue;
    if (isDue(threadId, row, now)) void read(threadId, deviceId);
  }
  pumpIn(next);
}

function listen(): () => void {
  const onReturn = () => {
    if (!document.hidden) pumpIn(REST_MS);
  };
  document.addEventListener('visibilitychange', onReturn);
  const stopRefs = subscribeAllPrRefsInvalidations(() => pumpIn(REST_MS));
  return () => {
    document.removeEventListener('visibilitychange', onReturn);
    stopRefs();
    if (pumpTimer !== null) window.clearTimeout(pumpTimer);
    pumpTimer = null;
  };
}

export function showPrRow(threadId: string): () => void {
  const row = rows.get(threadId);
  if (row) row.views += 1;
  else rows.set(threadId, { views: 1, shownAt: Date.now() });
  stopListening ??= listen();
  pumpIn(REST_MS);
  let gone = false;
  return () => {
    if (gone) return;
    gone = true;
    const shown = rows.get(threadId);
    if (!shown) return;
    shown.views -= 1;
    if (shown.views > 0) return;
    rows.delete(threadId);
    unanswered.delete(threadId);
    if (rows.size > 0) return;
    stopListening?.();
    stopListening = null;
  };
}

export function isPrRowUnanswered(threadId: string): boolean {
  return unanswered.has(threadId);
}
