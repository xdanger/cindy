import { useEffect, useState } from 'react';
import { prStatusKey } from '@cindy/maker-shared';
import { api } from './api';
import { EMPTY_PR_DETAILS, hasPrDetails, type PrDetailKind, type PrDetails } from './prDetails';
import { prStatusSignature, type ThreadPrEntry } from './prStatus';
import { threadPrCache } from './threadPrStatusCache';

/** The computer answers detail reads from a cache of a minute; asking sooner returns the same. */
const FRESH_MS = 60_000;
/** A merged or closed request no longer changes; its details are kept much longer. */
const SETTLED_FRESH_MS = 10 * 60_000;
/** A read that taught nothing is not repeated before this, however often the card is pointed at. */
const FAILED_RETRY_MS = 20_000;
const MAX_CACHED_REQUESTS = 64;
const { details: cache, detailsInflight: inflight } = threadPrCache;

/**
 * The kinds worth asking for: checks when the request has any, and always who has reviewed, which
 * the status does not count. Nothing for a request the computer could not read, and nothing for
 * GitLab, which has no details to give.
 */
export function prDetailKinds(entry: ThreadPrEntry): PrDetailKind[] {
  const status = entry.status;
  if (!status?.ok || (entry.ref.provider ?? 'github') !== 'github') return [];
  const kinds: PrDetailKind[] = [];
  if (!status.checks || status.checks.total > 0) kinds.push('checks');
  kinds.push('reviews');
  return kinds;
}

/** One read per request at a time, shared by whoever asks. Never rejects. */
function readPrDetails(
  threadId: string,
  key: string,
  entry: ThreadPrEntry,
  kinds: readonly PrDetailKind[],
  signature: string,
  refresh: boolean,
): Promise<void> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const startedIn = threadPrCache.generation;
  const read = api
    .getPrDetails(threadId, entry.ref, kinds, refresh)
    // The computer is away or too old to answer: the card keeps showing its counts.
    .catch(() => EMPTY_PR_DETAILS)
    .then((next) => {
      if (startedIn !== threadPrCache.generation) return;
      const before = cache.get(key)?.details ?? EMPTY_PR_DETAILS;
      // A kind that was asked for and could not be read keeps what was last known of it; a kind
      // not asked for has nothing to show.
      const keep = <K extends keyof PrDetails>(kind: PrDetailKind, field: K): PrDetails[K] =>
        kinds.includes(kind) ? (next[field] ?? before[field]) : null;
      const now = Date.now();
      cache.delete(key);
      cache.set(key, {
        details: {
          checks: keep('checks', 'checks'),
          reviewers: keep('reviews', 'reviewers'),
        },
        signature,
        fetchedAt: hasPrDetails(next) ? now : now - FRESH_MS + FAILED_RETRY_MS,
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
 * The details behind one request's counts, read only while somebody is looking at them: pass the
 * request while its panel is open and null once it closes.
 *
 * Reads when the panel opens, unless what is held is under a minute old, and again when the
 * request's status changes under the open panel. That second read asks the computer to look
 * afresh, since its own cached answer would predate the change. There is no timer: the card's
 * status is what says something moved.
 */
export function usePrDetails(
  threadId: string,
  entry: ThreadPrEntry | null,
): { details: PrDetails | null; loading: boolean } {
  const key = entry ? `${threadId}\n${prStatusKey(entry.ref)}` : '';
  const signature = entry ? prStatusSignature(entry.status) : '';
  const kinds = entry ? prDetailKinds(entry) : [];
  const kindsKey = kinds.join(',');
  const settled = entry?.status?.ok === true && entry.status.status !== 'open' && entry.status.status !== 'draft';
  const [, setRevision] = useState(0);

  useEffect(() => {
    if (!entry || !key || !kindsKey) return;
    let disposed = false;
    void (async () => {
      // A read already on its way may have been asked for an earlier status: let it land, then
      // look once more.
      for (let round = 0; round < 2 && !disposed; round += 1) {
        const cached = cache.get(key);
        const age = cached ? Date.now() - cached.fetchedAt : Infinity;
        if (cached && cached.signature === signature && age < (settled ? SETTLED_FRESH_MS : FRESH_MS)) return;
        const read = readPrDetails(
          threadId,
          key,
          entry,
          kinds,
          signature,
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
    // `entry` and `kinds` are covered by the key, the signature and the kinds asked for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId, key, signature, kindsKey, settled]);

  const cached = key ? cache.get(key) : undefined;
  return {
    details: cached?.details ?? null,
    loading: kinds.length > 0 && (!cached || inflight.has(key)),
  };
}
