import { useEffect, useState } from 'react';
import { PR_STATUS_REFRESH_INTERVAL_MS, prStatusKey } from '@cindy/maker-shared';
import { api } from './api';
import { isLivePrEntry, mergePrEntries, mergedPrKeys, sortPrEntries, type ThreadPrEntry } from './prStatus';
import {
  arePrReadsUnsupported,
  notePrReadFailure,
  notePrStatusUnsupportedResult,
  onPrReadSupportReset,
  prReadLinkEpoch,
} from './prReadSupport';
import { parseThreadKey } from './threadKey';
import {
  clearThreadPrPrewarmBypass,
  clearThreadPrReconnectPending,
  expireThreadPrStatus,
  getPrPushSeq,
  getThreadPrRefsInvalidationGen,
  hasThreadPrPrewarmBypass,
  isPrStatusFencedByPush,
  notifyThreadPrEntries,
  readLatestDevicePrStatus,
  rearmThreadPrReconnectIfExpired,
  recordPolledPrStatus,
  subscribeThreadPrEntries,
  subscribeThreadPrRefsInvalidation,
  threadPrCache,
} from './threadPrStatusCache';

/** The computer answers status reads from a cache of about a minute; asking sooner returns the same. */
const MIN_REREAD_MS = 10_000;
/** A new link or a finished turn is followed by the computer saving and linking it; read after that. */
const SETTLE_MS = 1_200;
/**
 * After a cue, one more read once the computer's own minute-long status cache has turned over:
 * the first answer may predate what the cue was about, or the computer may still be linking the
 * task's earlier requests.
 */
const CONFIRM_MS = 65_000;
/** Coming back to the page reads again only if the last answer is at least this old. */
const RETURN_REREAD_MS = 60_000;
/** Unanswered first reads are tried again a few times, then left until the next cue. */
const RETRY_DELAYS_MS = [5_000, 20_000, 60_000] as const;
const MAX_CACHED_THREADS = 256;
const EMPTY: ThreadPrEntry[] = [];
const { entries: cache, inflight } = threadPrCache;

// How many mounted, enabled views show each task, and the handle that stops a task's read once
// none is left or the page is hidden: the calls not yet sent are then never sent.
const watchers = new Map<string, number>();
const aborters = new Map<string, AbortController>();

function stopReading(threadId: string): void {
  aborters.get(threadId)?.abort();
}

/**
 * One read per task at a time, shared by whoever asks. Resolves false when nothing was learned.
 * A `routine` read (a timer's) does not ask again about merged requests, which cannot change
 * state; a read for a cue asks about all of them, so a retitled or vanished one is noticed.
 */
function readThreadPrStatus(threadId: string, routine: boolean): Promise<boolean> {
  return inflight.run(threadId, () => {
    const token = threadPrCache.scope.token();
    const aborter = new AbortController();
    aborters.set(threadId, aborter);
    const deviceId = parseThreadKey(threadId)?.executorId ?? '';
    const attempt = (skipMerged: boolean, retried: boolean): Promise<boolean> => {
      const linkEpoch = prReadLinkEpoch(threadId);
      const startedPushSeq = getPrPushSeq();
      const startedRefsGen = getThreadPrRefsInvalidationGen(threadId);
      const bypassPrewarm = hasThreadPrPrewarmBypass(threadId);
      const skippedKeys = skipMerged ? mergedPrKeys(cache.get(threadId)?.entries ?? EMPTY) : [];
      const skippedSet = new Set(skippedKeys);
      return (
        bypassPrewarm
          ? api.getThreadPrStatus(threadId, skippedKeys, aborter.signal, { bypassPrewarm: true })
          : api.getThreadPrStatus(threadId, skippedKeys, aborter.signal)
      )
        .then((next) => {
          if (!token.isCurrent()) return false;
          const hasUnsupported = next.some(
            (entry) => entry.status !== null && !entry.status.ok && entry.status.reason === 'unsupported',
          );
          const currentEpoch = prReadLinkEpoch(threadId);
          if (hasUnsupported && currentEpoch !== linkEpoch) {
            if (!retried && !aborter.signal.aborted && !document.hidden && !arePrReadsUnsupported(threadId, 'status')) {
              return attempt(false, true);
            }
            notePrStatusUnsupportedResult(threadId, true, currentEpoch);
            return false;
          }
          notePrStatusUnsupportedResult(threadId, hasUnsupported, linkEpoch);
          const previousEntries = cache.get(threadId)?.entries ?? EMPTY;
          const now = Date.now();
          const entries = sortPrEntries(
            mergePrEntries(
              previousEntries,
              next,
              now,
              deviceId
                ? {
                    isFenced: (prKey) => isPrStatusFencedByPush(deviceId, prKey, startedPushSeq),
                    latestStatusFor: (prKey) => readLatestDevicePrStatus(deviceId, prKey) ?? null,
                  }
                : undefined,
            ),
          );
          const expiredDuringRead = getThreadPrRefsInvalidationGen(threadId) !== startedRefsGen;
          if (bypassPrewarm) {
            clearThreadPrPrewarmBypass(threadId, startedRefsGen);
          }
          clearThreadPrReconnectPending(threadId, startedRefsGen);
          cache.delete(threadId);
          cache.set(threadId, { entries, fetchedAt: now, expired: expiredDuringRead });
          if (cache.size > MAX_CACHED_THREADS) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
              cache.delete(oldest);
              if (!watchers.has(oldest)) {
                notePrStatusUnsupportedResult(oldest, false, prReadLinkEpoch(oldest));
              }
            }
          }
          notifyThreadPrEntries(threadId);
          if (deviceId) {
            const previousByKey = new Map(
              previousEntries.map((entry) => [prStatusKey(entry.ref), entry.status] as const),
            );
            const polledByKey = new Map(
              next.map((entry) => [prStatusKey(entry.ref), entry.status] as const),
            );
            for (const entry of entries) {
              const key = prStatusKey(entry.ref);
              if (skippedSet.has(key) || isPrStatusFencedByPush(deviceId, key, startedPushSeq)) {
                continue;
              }
              const rawPolled = polledByKey.get(key);
              if (!rawPolled || (!rawPolled.ok && rawPolled.reason !== 'not-found')) continue;
              recordPolledPrStatus(deviceId, threadId, rawPolled, previousByKey.get(key) ?? null, now);
            }
          }
          return true;
        })
        .catch((error: unknown) => {
          if (token.isCurrent()) {
            notePrReadFailure(threadId, 'status', error, linkEpoch);
            if (retried && !arePrReadsUnsupported(threadId, 'status')) {
              notePrStatusUnsupportedResult(threadId, true, prReadLinkEpoch(threadId));
            }
            if (!arePrReadsUnsupported(threadId, 'status')) {
              rearmThreadPrReconnectIfExpired(threadId);
            }
          }
          return false;
        });
    };
    return attempt(routine, false).finally(() => {
      if (aborters.get(threadId) === aborter) aborters.delete(threadId);
    });
  });
}

const PRIMED_FRESH_MS = 5 * 60_000;

export async function primeThreadPrStatus(
  threadId: string,
  freshFor: number = PRIMED_FRESH_MS,
): Promise<boolean> {
  if (document.hidden || arePrReadsUnsupported(threadId, 'status')) return false;
  const cached = cache.get(threadId);
  if (cached && !cached.expired && Date.now() - cached.fetchedAt < freshFor) return true;
  return readThreadPrStatus(threadId, true);
}

export function useThreadPrStatus({
  threadId,
  enabled,
  signal,
}: {
  threadId: string;
  enabled: boolean;
  signal: string;
}): ThreadPrEntry[] {
  const [shown, setShown] = useState<{ threadId: string; entries: ThreadPrEntry[] }>(() => ({
    threadId,
    entries: cache.get(threadId)?.entries ?? EMPTY,
  }));

  useEffect(() => {
    if (!threadId) return;
    const sync = () => {
      const nextEntries = cache.get(threadId)?.entries ?? EMPTY;
      setShown((prev) =>
        prev.threadId === threadId && prev.entries === nextEntries
          ? prev
          : { threadId, entries: nextEntries },
      );
    };
    sync();
    return subscribeThreadPrEntries(threadId, sync);
  }, [threadId]);

  useEffect(() => {
    if (!enabled || !threadId) return;
    let disposed = false;
    let timer: number | null = null;
    let activeLoad = false;
    let refsDirty = false;
    const scopeToken = threadPrCache.scope.token();

    let timerOwed = false;
    let cueWaiting = false;
    const clearTimer = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const schedule = (delayMs: number, afterCue = false, owed = afterCue) => {
      clearTimer();
      if (disposed) return;
      if (document.hidden) {
        cueWaiting ||= owed;
        return;
      }
      if (afterCue) cueWaiting = false;
      timerOwed = owed;
      timer = window.setTimeout(() => void load(afterCue), Math.max(0, delayMs));
    };
    let failures = 0;
    const load = async (afterCue: boolean) => {
      timer = null;
      if (activeLoad) {
        if (afterCue) refsDirty = true;
        return;
      }
      activeLoad = true;
      try {
        if (afterCue) await inflight.get(threadId);
        if (disposed || !scopeToken.isCurrent()) return;
        if (arePrReadsUnsupported(threadId, 'status')) return;
        if (document.hidden) {
          cueWaiting = true;
          return;
        }
        refsDirty = false;
        const learned = await readThreadPrStatus(threadId, !afterCue);
        if (disposed || !scopeToken.isCurrent()) return;
        if (arePrReadsUnsupported(threadId, 'status')) return;
        if (document.hidden) {
          cueWaiting = true;
          return;
        }
        const entries = cache.get(threadId)?.entries ?? EMPTY;
        if (learned) setShown({ threadId, entries });
        const answered = learned && !entries.some((entry) => entry.status === null);
        failures = answered ? 0 : failures + 1;
        if (!refsDirty) {
          if (!answered) {
            if (failures <= RETRY_DELAYS_MS.length) schedule(RETRY_DELAYS_MS[failures - 1]!);
          } else if (entries.some(isLivePrEntry)) {
            schedule(PR_STATUS_REFRESH_INTERVAL_MS);
          } else if (afterCue) {
            schedule(CONFIRM_MS, false, true);
          }
        }
      } finally {
        activeLoad = false;
      }
      if (!disposed && scopeToken.isCurrent() && refsDirty) {
        if (document.hidden) {
          cueWaiting = true;
          expireThreadPrStatus(threadId);
        } else {
          schedule(0, true);
        }
      }
    };
    const start = () => {
      const cached = cache.get(threadId);
      schedule(
        cached && !cached.expired
          ? Math.max(SETTLE_MS, MIN_REREAD_MS - (Date.now() - cached.fetchedAt))
          : 0,
        true,
      );
    };
    const resume = () => {
      if (document.hidden) return;
      const cached = cache.get(threadId);
      if (!cached || cached.expired || cueWaiting) return start();
      const age = Date.now() - cached.fetchedAt;
      if (age >= RETURN_REREAD_MS) schedule(0, true);
      else if (timer === null && cached.entries.some(isLivePrEntry)) schedule(PR_STATUS_REFRESH_INTERVAL_MS - age);
    };
    const onVisibilityChange = () => {
      if (!document.hidden) return resume();
      if (timer !== null && timerOwed) cueWaiting = true;
      clearTimer();
      stopReading(threadId);
    };

    watchers.set(threadId, (watchers.get(threadId) ?? 0) + 1);
    start();
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', resume);
    const stopWatchingSupport = onPrReadSupportReset(threadId, start);
    const stopWatchingEntries = subscribeThreadPrEntries(threadId, () => {
      if (disposed || !scopeToken.isCurrent()) return;
      const nextEntries = cache.get(threadId)?.entries ?? EMPTY;
      if (
        !document.hidden &&
        !activeLoad &&
        timer === null &&
        nextEntries.some(isLivePrEntry) &&
        !arePrReadsUnsupported(threadId, 'status')
      ) {
        schedule(PR_STATUS_REFRESH_INTERVAL_MS);
      }
    });
    const stopWatchingRefs = subscribeThreadPrRefsInvalidation(threadId, () => {
      if (disposed || !scopeToken.isCurrent()) return;
      refsDirty = true;
      failures = 0;
      if (document.hidden) {
        cueWaiting = true;
        expireThreadPrStatus(threadId);
        return;
      }
      if (!activeLoad) {
        schedule(0, true);
      }
    });
    return () => {
      disposed = true;
      stopWatchingSupport();
      stopWatchingEntries();
      stopWatchingRefs();
      clearTimer();
      const left = (watchers.get(threadId) ?? 1) - 1;
      if (left > 0) {
        watchers.set(threadId, left);
      } else {
        watchers.delete(threadId);
        stopReading(threadId);
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', resume);
    };
  }, [threadId, enabled, signal]);

  return shown.threadId === threadId ? shown.entries : (cache.get(threadId)?.entries ?? EMPTY);
}
