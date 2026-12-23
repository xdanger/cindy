import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { detectIsMac, matchesShortcut } from '../../shortcuts';
import type { UnifiedThread } from '../../types';
import { formatErrorMessage, type ThreadViewProps } from './types';

interface PlanOverride {
  threadId: string;
  value: boolean;
  settled: boolean;
}

export interface PlanModeControl {
  available: boolean;
  enabled: boolean;
  toggle: () => void;
  takeForSend: () => boolean | undefined;
  withPlanMode: (send: ThreadViewProps['onSend']) => ThreadViewProps['onSend'];
}

export function usePlanMode({
  thread,
  available,
  shortcut,
  shortcutActive,
  onError,
  onChosen,
}: {
  thread: Pick<UnifiedThread, 'id' | 'planModeEnabled'>;
  available: boolean;
  shortcut: string;
  shortcutActive: boolean;
  onError: (message: string) => void;
  onChosen?: () => void;
}): PlanModeControl {
  const threadId = thread.id;
  const committed = thread.planModeEnabled === true;
  const [override, setOverride] = useState<PlanOverride | null>(null);
  const chainRef = useRef<Promise<void>>(Promise.resolve());
  const requestRef = useRef(0);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const own = override?.threadId === threadId ? override : null;
  const wanted = own ? own.value : committed;
  const enabled = available && wanted;

  useEffect(() => {
    if (own?.settled && own.value === committed) setOverride(null);
  }, [own, committed]);

  const apply = useCallback(
    (value: boolean) => {
      const request = ++requestRef.current;
      setOverride({ threadId, value, settled: false });
      chainRef.current = chainRef.current.then(async () => {
        try {
          await api.setThreadPlanMode(threadId, value);
          if (request !== requestRef.current) return;
          setOverride((prev) => (prev?.threadId === threadId ? { ...prev, settled: true } : prev));
        } catch (err) {
          if (request !== requestRef.current) return;
          setOverride((prev) => (prev?.threadId === threadId ? null : prev));
          onErrorRef.current(formatErrorMessage(err));
        }
      });
    },
    [threadId],
  );

  const toggle = useCallback(() => {
    if (!available) return;
    onChosen?.();
    apply(!enabled);
  }, [apply, available, enabled, onChosen]);

  const toggleRef = useRef(toggle);
  toggleRef.current = toggle;
  const listening = available && shortcutActive && Boolean(shortcut);
  useEffect(() => {
    if (!listening) return;
    const isMac = detectIsMac();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.repeat || event.defaultPrevented || !matchesShortcut(event, shortcut, isMac)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      toggleRef.current();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [listening, shortcut]);

  const turnedOff = available && own !== null && !own.value;
  const withPlanMode = useCallback(
    (send: ThreadViewProps['onSend']): ThreadViewProps['onSend'] =>
      async (text, mode, attachments, opts) => {
        if (mode === 'steer' || (!enabled && !turnedOff)) {
          return send(text, mode, attachments, opts);
        }
        await send(text, mode, attachments, { ...opts, planMode: enabled });
        if (enabled) apply(false);
      },
    [apply, enabled, turnedOff],
  );

  const takeForSend = useCallback((): boolean | undefined => {
    if (!enabled) return turnedOff ? false : undefined;
    requestRef.current += 1;
    setOverride({ threadId, value: false, settled: true });
    return true;
  }, [enabled, threadId, turnedOff]);

  return { available, enabled, toggle, takeForSend, withPlanMode };
}
