import { useEffect, useState } from 'react';
import { PR_STATUS_REFRESH_INTERVAL_MS } from '@cindy/maker-shared';
import { api } from './api';
import { isLivePrEntry, mergePrEntries, mergedPrKeys, sortPrEntries, type ThreadPrEntry } from './prStatus';
import {
  arePrReadsUnsupported,
  notePrReadFailure,
  notePrStatusUnsupportedResult,
  onPrReadSupportReset,
  prReadLinkEpoch,
} from './prReadSupport';
import { threadPrCache } from './threadPrStatusCache';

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
const MAX_CACHED_THREADS = 64;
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
    const attempt = (skipMerged: boolean, retried: boolean): Promise<boolean> => {
      const linkEpoch = prReadLinkEpoch(threadId);
      return api
        .getThreadPrStatus(
          threadId,
          skipMerged ? mergedPrKeys(cache.get(threadId)?.entries ?? EMPTY) : [],
          aborter.signal,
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
          const entries = sortPrEntries(mergePrEntries(cache.get(threadId)?.entries ?? EMPTY, next));
          cache.delete(threadId);
          cache.set(threadId, { entries, fetchedAt: Date.now() });
          if (cache.size > MAX_CACHED_THREADS) {
            const oldest = cache.keys().next().value;
            if (oldest !== undefined) {
              cache.delete(oldest);
              if (!watchers.has(oldest)) {
                notePrStatusUnsupportedResult(oldest, false, prReadLinkEpoch(oldest));
              }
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
          }
          return false;
        });
    };
    return attempt(routine, false).finally(() => {
      if (aborters.get(threadId) === aborter) aborters.delete(threadId);
    });
  });
}

/**
 * The pull and merge requests linked to a task, with live status.
 *
 * Reads when the task is opened, again shortly after `signal` changes (the transcript gained a
 * request link or a turn ended), and every 90 seconds while a request can still change. Nothing is
 * read while `enabled` is false or the page is hidden.
 *
 * The computer does not announce a request linked or reopened elsewhere, and nothing here polls
 * for one. Returning to the page is the cue instead: whoever changed it elsewhere comes back.
 */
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
    if (!enabled || !threadId) return;
    let disposed = false;
    let timer: number | null = null;
    const scopeToken = threadPrCache.scope.token();

    // `owed`: the pending read answers a cue, so it must still happen if the page is hidden first.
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
    // Reads in a row that taught nothing. Past the retries the hook waits for the next cue rather
    // than keep asking a computer that does not answer.
    let failures = 0;
    const load = async (afterCue: boolean) => {
      timer = null;
      // An answer already on its way may have been asked before the cue: let it land, then ask again.
      if (afterCue) await inflight.get(threadId);
      if (disposed || !scopeToken.isCurrent()) return;
      if (arePrReadsUnsupported(threadId, 'status')) return;
      if (document.hidden) {
        cueWaiting = true;
        return;
      }
      const learned = await readThreadPrStatus(threadId, !afterCue);
      if (disposed || !scopeToken.isCurrent()) return;
      if (arePrReadsUnsupported(threadId, 'status')) return;
      if (document.hidden) {
        // Cut short by the page being hidden, or answered into a hidden page: look again on return.
        cueWaiting = true;
        return;
      }
      const entries = cache.get(threadId)?.entries ?? EMPTY;
      if (learned) setShown({ threadId, entries });
      // Links without any status are as good as no answer: the status calls failed.
      const answered = learned && !entries.some((entry) => entry.status === null);
      failures = answered ? 0 : failures + 1;
      if (!answered) {
        // A page that has just loaded may ask before its link to the computer is up.
        if (failures <= RETRY_DELAYS_MS.length) schedule(RETRY_DELAYS_MS[failures - 1]!);
      } else if (entries.some(isLivePrEntry)) {
        schedule(PR_STATUS_REFRESH_INTERVAL_MS);
      } else if (afterCue) {
        schedule(CONFIRM_MS, false, true);
      }
    };
    const start = () => {
      const cached = cache.get(threadId);
      schedule(cached ? Math.max(SETTLE_MS, MIN_REREAD_MS - (Date.now() - cached.fetchedAt)) : 0, true);
    };
    const resume = () => {
      if (document.hidden) return;
      const cached = cache.get(threadId);
      if (!cached || cueWaiting) return start();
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
    return () => {
      disposed = true;
      stopWatchingSupport();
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
