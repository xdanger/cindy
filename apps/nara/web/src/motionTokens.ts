import { prefersReducedMotion } from './frameClock';

type MotionDuration = 'press' | 'state' | 'enter' | 'exit' | 'stage' | 'spring';
type MotionEase = 'out' | 'in' | 'spring';

function token(name: string): string {
  if (typeof document === 'undefined') return '';
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function milliseconds(value: string): number {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return 0;
  return value.endsWith('ms') ? amount : amount * 1000;
}

export function animateOnce(
  el: HTMLElement | null | undefined,
  keyframes: Keyframe[],
  duration: MotionDuration,
  ease: MotionEase = 'out',
): void {
  if (!el || typeof el.animate !== 'function' || prefersReducedMotion()) return;
  const ms = milliseconds(token(`--nara-t-${duration}`));
  if (ms <= 1) return;
  const easing = token(`--nara-ease-${ease}`) || 'ease-out';
  try {
    el.animate(keyframes, { duration: ms, easing });
  } catch {
    el.animate(keyframes, { duration: ms, easing: 'ease-out' });
  }
}
