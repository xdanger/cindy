import { useEffect, useMemo, useRef, useState, type HTMLAttributes } from 'react';

export const ATTENTION_AFTER_LEAVING_MS = 400;
export const ATTENTION_AFTER_TOUCH_MS = 4_000;

type Reason = 'pointer' | 'focus' | 'touch';

export function useAttending(enabled: boolean): [boolean, HTMLAttributes<HTMLElement>] {
  const [attending, setAttending] = useState(false);
  const reasons = useRef(new Set<Reason>());
  const touchTimer = useRef<number | undefined>(undefined);
  const leaveTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (enabled) return;
    reasons.current.clear();
    window.clearTimeout(touchTimer.current);
    window.clearTimeout(leaveTimer.current);
    setAttending(false);
  }, [enabled]);
  useEffect(
    () => () => {
      window.clearTimeout(touchTimer.current);
      window.clearTimeout(leaveTimer.current);
    },
    [],
  );

  const handlers = useMemo<HTMLAttributes<HTMLElement>>(() => {
    const add = (reason: Reason) => {
      reasons.current.add(reason);
      window.clearTimeout(leaveTimer.current);
      setAttending(true);
    };
    const drop = (reason: Reason) => {
      if (!reasons.current.delete(reason) || reasons.current.size > 0) return;
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = window.setTimeout(() => setAttending(false), ATTENTION_AFTER_LEAVING_MS);
    };
    const touched = () => {
      add('touch');
      window.clearTimeout(touchTimer.current);
      touchTimer.current = window.setTimeout(() => drop('touch'), ATTENTION_AFTER_TOUCH_MS);
    };
    return {
      onPointerEnter: (event) => {
        if (event.pointerType !== 'touch') add('pointer');
      },
      onPointerMove: (event) => {
        if (event.pointerType !== 'touch' && !reasons.current.has('pointer')) add('pointer');
      },
      onPointerLeave: (event) => {
        if (event.pointerType !== 'touch') drop('pointer');
      },
      onPointerDown: (event) => {
        if (event.pointerType === 'touch') touched();
      },
      onTouchMove: touched,
      onFocus: (event) => {
        if (event.target.matches(':focus-visible')) add('focus');
      },
      onBlur: (event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) drop('focus');
      },
    };
  }, []);

  return [enabled && attending, handlers];
}
