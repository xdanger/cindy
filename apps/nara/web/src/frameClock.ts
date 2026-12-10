const FRAME_MS = 1000 / 30;
const DISPLAY_JITTER_MS = 4;

export type Painter = (now: number) => void;

const painters = new Set<Painter>();
let frame: number | null = null;
let lastPaint = 0;
let listeningVisibility = false;

function isHidden(): boolean {
  return typeof document !== 'undefined' && document.hidden === true;
}

function cancelFrame() {
  if (frame === null) return;
  cancelAnimationFrame(frame);
  frame = null;
}

function scheduleFrame() {
  if (frame !== null || painters.size === 0 || isHidden()) return;
  frame = requestAnimationFrame(tick);
}

function onVisibilityChange() {
  if (isHidden()) cancelFrame();
  else scheduleFrame();
}

function syncVisibilityListener() {
  if (typeof document === 'undefined') return;
  const needed = painters.size > 0;
  if (needed === listeningVisibility) return;
  listeningVisibility = needed;
  if (needed) document.addEventListener('visibilitychange', onVisibilityChange);
  else document.removeEventListener('visibilitychange', onVisibilityChange);
}

function tick(now: number) {
  frame = null;
  if (isHidden()) return;
  if (now - lastPaint >= FRAME_MS - DISPLAY_JITTER_MS) {
    lastPaint = now;
    for (const paint of [...painters]) paint(now);
  }
  scheduleFrame();
}

export function startPainting(paint: Painter) {
  painters.add(paint);
  syncVisibilityListener();
  scheduleFrame();
}

export function stopPainting(paint: Painter) {
  painters.delete(paint);
  if (painters.size === 0) cancelFrame();
  syncVisibilityListener();
}

const visibilityListeners = new WeakMap<Element, (visible: boolean) => void>();
let visibilityObserver: IntersectionObserver | null = null;

export function watchVisibility(element: Element, onChange: (visible: boolean) => void) {
  if (typeof IntersectionObserver === 'undefined') return () => {};
  visibilityObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) visibilityListeners.get(entry.target)?.(entry.isIntersecting);
  });
  visibilityListeners.set(element, onChange);
  visibilityObserver.observe(element);
  return () => {
    visibilityListeners.delete(element);
    visibilityObserver?.unobserve(element);
  };
}

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

export function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia?.(REDUCED_MOTION);
  query?.addEventListener('change', onChange);
  return () => query?.removeEventListener('change', onChange);
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.(REDUCED_MOTION)?.matches === true;
}
