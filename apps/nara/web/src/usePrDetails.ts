import { useEffect, useState } from 'react';
import {
  EMPTY_PR_DETAILS,
  hasPrDetails,
  prDetailKinds,
  prStatusKey,
  type PrDetailKind,
  type PrDetails,
} from '@cindy/maker-shared';
import { api } from './api';
import { prStatusSignature, type ThreadPrEntry } from './prStatus';
import {
  arePrReadsUnsupported,
  notePrReadFailure,
  onPrReadSupportReset,
  prReadLinkEpoch,
} from './prReadSupport';
import { threadPrCache, type CachedPrDetails } from './threadPrStatusCache';

/** The computer answers detail reads from a cache of a minute; asking sooner returns the same. */
const FRESH_MS = 60_000;
/** A merged or closed request no longer changes; its details are kept much longer. */
const SETTLED_FRESH_MS = 10 * 60_000;
/** A read that taught nothing is not repeated before this, however often the card is pointed at. */
const FAILED_RETRY_MS = 20_000;
const MAX_CACHED_REQUESTS = 64;
const { details: cache, detailsInflight: inflight } = threadPrCache;

/**
 * Whether what is held was read of the commit the request is at now. Checks belong to a commit:
 * after a push, the rows held are the previous commit's and must not be shown as this one's.
 */
function sameCommit(held: CachedPrDetails, signature: string, headSha: string | null): boolean {
  return held.signature === signature || (headSha !== null && held.headSha === headSha);
}

function exceedsCheckCount(checks: PrDetails['checks'], entry: ThreadPrEntry): boolean {
  const counted = entry.status?.ok ? entry.status.checks : null;
  return !!counted && !!checks && checks.length > counted.total;
}

function shownDetails(details: PrDetails, entry: ThreadPrEntry, kinds: readonly PrDetailKind[]): PrDetails {
  return details.checks && (!kinds.includes('checks') || exceedsCheckCount(details.checks, entry))
    ? { ...details, checks: null }
    : details;
}

/** One read per request at a time, shared by whoever asks. Never rejects. */
function readPrDetails(
  threadId: string,
  key: string,
  entry: ThreadPrEntry,
  kinds: readonly PrDetailKind[],
  signature: string,
  headSha: string | null,
  refresh: boolean,
): Promise<void> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const startedIn = threadPrCache.generation;
  const linkEpoch = prReadLinkEpoch(threadId);
  const read = api
    .getPrDetails(threadId, entry.ref, kinds, refresh, headSha)
    // The computer is away or too old to answer: the card keeps showing its counts.
    .catch((error: unknown) => {
      if (startedIn === threadPrCache.generation) notePrReadFailure(threadId, 'details', error, linkEpoch);
      return EMPTY_PR_DETAILS;
    })
    .then((next) => {
      if (startedIn !== threadPrCache.generation) return;
      const held = cache.get(key);
      // A kind that was asked for and could not be read keeps what was last known of it, unless
      // that was another commit's. A kind not asked for has nothing to show.
      const before = held && sameCommit(held, signature, headSha) ? held.details : EMPTY_PR_DETAILS;
      const keep = <K extends keyof PrDetails>(kind: PrDetailKind, field: K): PrDetails[K] =>
        kinds.includes(kind) ? (next[field] ?? before[field]) : null;
      const overCount = exceedsCheckCount(next.checks, entry);
      cache.delete(key);
      cache.set(key, {
        details: {
          checks: overCount ? null : keep('checks', 'checks'),
          reviewers: keep('reviews', 'reviewers'),
        },
        signature,
        headSha,
        fetchedAt: Date.now(),
        failed: !hasPrDetails({ checks: overCount ? null : next.checks, reviewers: next.reviewers }),
      });
      if (cache.size > MAX_CACHED_REQUESTS) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
    })
    .finally(() => {
      if (inflight.get(key) === read) inflight.delete(key);
    });
  inflight.set(key, read);
  return read;
}

/**
 * The details behind one request's counts, read only while somebody is looking at them: `looking`
 * is true while the request's panel is open and has been rested on. What was read before is
 * returned either way.
 *
 * Reads when the panel opens, unless what is held is under a minute old, and again when the
 * request's status changes under the open panel. That second read asks the computer to look
 * afresh, since its own cached answer would predate the change. There is no timer: each status
 * the card reads is the cue, and one that reads the same as before (a queued check started, a
 * second approval) still lets details older than a minute be read again.
 */
export function usePrDetails(
  threadId: string,
  entry: ThreadPrEntry | null,
  looking = true,
): { details: PrDetails | null; loading: boolean } {
  const key = entry ? `${threadId}\n${prStatusKey(entry.ref)}` : '';
  const signature = entry ? prStatusSignature(entry.status) : '';
  const kinds = entry ? prDetailKinds(entry.ref, entry.status) : [];
  const kindsKey = kinds.join(',');
  const settled = entry?.status?.ok === true && entry.status.status !== 'open' && entry.status.status !== 'draft';
  const observed = entry?.status ?? null;
  const headSha = (observed?.ok && observed.headSha) || null;
  const [, setRevision] = useState(0);
  const [supportResets, setSupportResets] = useState(0);
  const unsupported = arePrReadsUnsupported(threadId, 'details');

  useEffect(
    () =>
      key
        ? onPrReadSupportReset(threadId, () => {
            if (cache.get(key)?.failed) cache.delete(key);
            setSupportResets((n) => n + 1);
          })
        : undefined,
    [threadId, key],
  );

  useEffect(() => {
    if (!entry || !key || !kindsKey || !looking || unsupported) return;
    let disposed = false;
    void (async () => {
      // A read already on its way may have been asked for an earlier status: let it land, then
      // look once more.
      for (let round = 0; round < 2 && !disposed; round += 1) {
        if (arePrReadsUnsupported(threadId, 'details')) return;
        const cached = cache.get(key);
        const freshFor = cached?.failed ? FAILED_RETRY_MS : settled ? SETTLED_FRESH_MS : FRESH_MS;
        if (cached && cached.signature === signature && Date.now() - cached.fetchedAt < freshFor) return;
        const read = readPrDetails(
          threadId,
          key,
          entry,
          kinds,
          signature,
          headSha,
          cached !== undefined && cached.signature !== signature,
        );
        setRevision((n) => n + 1);
        await read;
        if (!disposed) setRevision((n) => n + 1);
      }
    })();
    return () => {
      disposed = true;
    };
    // `entry` and `kinds` are covered by the key, the signature and the kinds asked for; `observed`
    // is a new object for every status the card reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, key, signature, kindsKey, settled, looking, observed, unsupported, supportResets]);

  const held = key ? cache.get(key) : undefined;
  // What was read of an earlier commit is not shown while this one's is on its way.
  const cached = held && sameCommit(held, signature, headSha) ? held : undefined;
  return {
    details: cached && entry ? shownDetails(cached.details, entry, kinds) : null,
    loading: kinds.length > 0 && !unsupported && (!cached || inflight.has(key)),
  };
}
