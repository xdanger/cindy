import { useEffect, useState } from 'react';

/**
 * Milliseconds since `startedAtMs`, re-read every second while `running`. The timer rests while
 * the page or the surrounding view is hidden and catches up on return.
 */
export function useElapsedMs(running: boolean, startedAtMs: number | undefined, visible: boolean): number {
  const [elapsedMs, setElapsedMs] = useState(() =>
    startedAtMs !== undefined ? Math.max(0, Date.now() - startedAtMs) : 0,
  );

  useEffect(() => {
    if (!running || startedAtMs === undefined || !visible) return;
    let timer: number | null = null;
    const update = () => setElapsedMs(Math.max(0, Date.now() - startedAtMs));
    const startTimer = () => {
      if (timer !== null) return;
      update();
      timer = window.setInterval(update, 1000);
    };
    const stopTimer = () => {
      if (timer === null) return;
      window.clearInterval(timer);
      timer = null;
    };
    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        stopTimer();
      } else {
        startTimer();
      }
    };
    onVisibilityChange();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      stopTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [running, startedAtMs, visible]);

  return elapsedMs;
}
