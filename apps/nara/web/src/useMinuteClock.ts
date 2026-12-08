import { useSyncExternalStore } from 'react';

const TICK_MS = 60_000;

/**
 * One wall clock shared by every relative-time label ("3 minutes ago"). It ticks once a minute
 * while the page is visible and re-reads `Date.now()` the moment the page returns from the
 * background, so labels catch up from cached timestamps before any reconnect finishes.
 */
export function createMinuteClock(
  options: { now?: () => number; win?: Window; doc?: Document } = {},
) {
  const now = options.now ?? (() => Date.now());
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined);
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined);
  const listeners = new Set<() => void>();
  let nowMs = now();
  let timer: ReturnType<typeof setInterval> | null = null;

  const refresh = () => {
    const next = now();
    if (next === nowMs) return;
    nowMs = next;
    for (const listener of listeners) listener();
  };
  const startTimer = () => {
    if (timer !== null || doc?.hidden) return;
    timer = setInterval(refresh, TICK_MS);
  };
  const stopTimer = () => {
    if (timer === null) return;
    clearInterval(timer);
    timer = null;
  };
  const onVisibilityChange = () => {
    if (doc?.hidden) {
      stopTimer();
      return;
    }
    refresh();
    startTimer();
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    if (listeners.size === 1) {
      refresh();
      startTimer();
      doc?.addEventListener('visibilitychange', onVisibilityChange);
      win?.addEventListener('pageshow', onVisibilityChange);
      win?.addEventListener('focus', onVisibilityChange);
    }
    return () => {
      listeners.delete(listener);
      if (listeners.size > 0) return;
      stopTimer();
      doc?.removeEventListener('visibilitychange', onVisibilityChange);
      win?.removeEventListener('pageshow', onVisibilityChange);
      win?.removeEventListener('focus', onVisibilityChange);
    };
  };

  return { subscribe, getSnapshot: () => nowMs };
}

const sharedClock = createMinuteClock();

export function useMinuteClock(): number {
  return useSyncExternalStore(sharedClock.subscribe, sharedClock.getSnapshot);
}
