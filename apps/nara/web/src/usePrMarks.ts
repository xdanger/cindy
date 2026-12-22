import { useCallback, useEffect, useSyncExternalStore } from 'react';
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
