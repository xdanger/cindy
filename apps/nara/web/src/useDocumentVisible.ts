import { useEffect, useState, useSyncExternalStore } from 'react';

function subscribeDocumentVisibility(listener: () => void): () => void {
  if (typeof document === 'undefined') return () => undefined;
  document.addEventListener('visibilitychange', listener);
  return () => document.removeEventListener('visibilitychange', listener);
}

export function readDocumentVisible(): boolean {
  return (
    typeof document === 'undefined' ||
    (!document.hidden && document.visibilityState !== 'hidden')
  );
}

export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeDocumentVisibility, readDocumentVisible, () => true);
}

export function msUntilNextSecondBoundary(remainingMs: number): number {
  const remainder = remainingMs % 1000;
  return remainder > 0 ? Math.max(1, Math.ceil(remainder)) : 1000;
}

export function useVisibleClock(intervalMs: number, enabled = true): number {
  const documentVisible = useDocumentVisible();
  const active = enabled && documentVisible;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);

  return now;
}

export function useVisibleSecondCountdown(
  deadlineMs: number | null | undefined,
  enabled = true,
): number {
  const documentVisible = useDocumentVisible();
  const validDeadline =
    typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) && deadlineMs > 0
      ? deadlineMs
      : null;
  const active = enabled && documentVisible && validDeadline !== null;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || validDeadline === null) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
    const sync = () => {
      clearTimer();
      if (disposed) return;
      const current = Date.now();
      setNow(current);
      const remainingMs = validDeadline - current;
      if (remainingMs <= 0) return;
      timer = setTimeout(sync, msUntilNextSecondBoundary(remainingMs));
    };
    sync();
    return () => {
      disposed = true;
      clearTimer();
    };
  }, [active, validDeadline]);

  return now;
}
