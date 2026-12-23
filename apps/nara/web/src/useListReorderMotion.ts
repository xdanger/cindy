import { useLayoutEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from './frameClock';

const MOVE_MS = 320;
const MOVE_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

export function useListReorderMotion(ref: RefObject<HTMLElement | null>, order: string): void {
  const offsetsRef = useRef(new Map<string, number>());
  useLayoutEffect(() => {
    const container = ref.current;
    if (!container) return;
    const previous = offsetsRef.current;
    const next = new Map<string, number>();
    const animate = previous.size > 0 && !prefersReducedMotion();
    for (const element of container.querySelectorAll<HTMLElement>('[data-motion-key]')) {
      const key = element.dataset.motionKey!;
      const left = element.offsetLeft;
      next.set(key, left);
      if (!animate || typeof element.animate !== 'function') continue;
      const before = previous.get(key);
      if (before === undefined) {
        element.animate([{ opacity: 0, transform: 'scale(0.96)' }, { opacity: 1, transform: 'none' }], {
          duration: MOVE_MS,
          easing: MOVE_EASING,
        });
      } else if (before !== left) {
        element.animate([{ transform: `translateX(${before - left}px)` }, { transform: 'none' }], {
          duration: MOVE_MS,
          easing: MOVE_EASING,
        });
      }
    }
    offsetsRef.current = next;
  }, [ref, order]);
}
