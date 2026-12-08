import type { PrDetails } from '@cindy/maker-shared';
import type { ThreadPrEntry } from './prStatus';

export interface CachedThreadPrs {
  entries: ThreadPrEntry[];
  fetchedAt: number;
}

export interface CachedPrDetails {
  details: PrDetails;
  /** The status the request showed when these details were read. */
  signature: string;
  /** The commit the request's branch was at then, when the status said. */
  headSha: string | null;
  fetchedAt: number;
  /** The read taught nothing: it is tried again sooner than a read that answered. */
  failed: boolean;
}

/**
 * Last answer per task, kept so reopening a task shows its requests at once, and the details last
 * read for a request, kept so pointing at its card again shows them at once. What is held belongs
 * to the signed-in account: `clearThreadPrStatusCache` drops it when that changes, and a read that
 * started before the change sees a newer `generation` and discards its answer.
 */
export const threadPrCache = {
  entries: new Map<string, CachedThreadPrs>(),
  inflight: new Map<string, Promise<boolean>>(),
  details: new Map<string, CachedPrDetails>(),
  detailsInflight: new Map<string, Promise<void>>(),
  unsupportedReads: new Map<string, Set<'status' | 'details'>>(),
  generation: 0,
};

export function clearThreadPrStatusCache(): void {
  threadPrCache.entries.clear();
  threadPrCache.inflight.clear();
  threadPrCache.details.clear();
  threadPrCache.detailsInflight.clear();
  threadPrCache.unsupportedReads.clear();
  threadPrCache.generation += 1;
}
