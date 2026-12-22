import { useCallback, useEffect, useSyncExternalStore, type RefObject } from 'react';
import { watchVisibility } from './frameClock';
import { isPrRowUnanswered, showPrRow } from './prRowReads';
import type { ThreadPrEntry } from './prStatus';
import { subscribeThreadPrEntries, threadPrCache } from './threadPrStatusCache';
import { primeThreadPrStatus } from './useThreadPrStatus';

const EMPTY: readonly ThreadPrEntry[] = [];
const PRIME_AFTER_REST_MS = 600;

export function useKnownThreadPrs(threadId: string): readonly ThreadPrEntry[] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeThreadPrEntries(threadId, listener),
    [threadId],
  );
  const read = () => threadPrCache.entries.get(threadId)?.entries ?? EMPTY;
  return useSyncExternalStore(subscribe, read, read);
}

export function arePrsKnown(threadId: string): boolean {
  return threadPrCache.entries.has(threadId);
}

export function useThreadPrsUnanswered(threadId: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) => subscribeThreadPrEntries(threadId, listener),
    [threadId],
  );
  const read = () => !threadPrCache.entries.has(threadId) && isPrRowUnanswered(threadId);
  return useSyncExternalStore(subscribe, read, read);
}

export function useRowPrReads(
  spot: RefObject<HTMLElement | null>,
  threadId: string,
  online: boolean,
): void {
  useEffect(() => {
    if (!online || !spot.current) return;
    let leave: (() => void) | null = null;
    const unwatch = watchVisibility(spot.current, (visible) => {
      if (visible) {
        leave ??= showPrRow(threadId);
        return;
      }
      leave?.();
      leave = null;
    });
    return () => {
      unwatch();
      leave?.();
    };
  }, [spot, threadId, online]);
}

export function usePrimedThreadPrs(threadIds: readonly string[]): void {
  const ids = threadIds.join('\n');
  useEffect(() => {
    if (!ids) return;
    let left = false;
    const timer = window.setTimeout(async () => {
      for (const threadId of ids.split('\n')) {
        if (left) return;
        await primeThreadPrStatus(threadId);
      }
    }, PRIME_AFTER_REST_MS);
    return () => {
      left = true;
      window.clearTimeout(timer);
    };
  }, [ids]);
}
