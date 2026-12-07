import { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  CRYSTAL_REST_FACES,
  CRYSTAL_VIEW_BOX,
  crystalFaces,
  crystalYawAt,
  restingCrystal,
  turnCrystal,
  type CrystalFace,
  type CrystalMotion,
} from '../threadCrystal';

/** A crystal this small moves well under a pixel per frame, so half the display rate is enough. */
const FRAME_MS = 1000 / 30;

type Painter = (now: number) => void;

const painters = new Set<Painter>();
let frame: number | null = null;
let lastPaint = 0;

function tick(now: number) {
  frame = null;
  // Allow for the display's own jitter, or every other due frame would be skipped.
  if (now - lastPaint >= FRAME_MS - 4) {
    lastPaint = now;
    for (const paint of [...painters]) paint(now);
  }
  if (painters.size > 0) frame = requestAnimationFrame(tick);
}

function startPainting(paint: Painter) {
  painters.add(paint);
  frame ??= requestAnimationFrame(tick);
}

function stopPainting(paint: Painter) {
  painters.delete(paint);
  if (painters.size === 0 && frame !== null) {
    cancelAnimationFrame(frame);
    frame = null;
  }
}

/**
 * Only a crystal on screen is worth a frame; one observer watches them all. Where there is no
 * observer there is no screen either, so nothing turns.
 */
const visibilityListeners = new WeakMap<Element, (visible: boolean) => void>();
let visibilityObserver: IntersectionObserver | null = null;

function watchVisibility(element: Element, onChange: (visible: boolean) => void) {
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

function subscribeReducedMotion(onChange: () => void) {
  const query = window.matchMedia?.(REDUCED_MOTION);
  query?.addEventListener('change', onChange);
  return () => query?.removeEventListener('change', onChange);
}

function prefersReducedMotion() {
  return window.matchMedia?.(REDUCED_MOTION).matches === true;
}

function drawFaces(svg: SVGSVGElement, faces: readonly CrystalFace[]) {
  const polygons = svg.children;
  for (let i = 0; i < faces.length; i++) {
    const polygon = polygons[i];
    const face = faces[i]!;
    if (!polygon) continue;
    const opacity = String(face.opacity);
    if (face.opacity > 0) polygon.setAttribute('points', face.points);
    polygon.setAttribute('fill-opacity', opacity);
    polygon.setAttribute('stroke-opacity', opacity);
  }
}

/**
 * The thread icon. It sits still at rest and turns while `running`; color comes from the
 * surrounding text color.
 */
export function ThreadCrystal({ running = false, size = 16 }: { running?: boolean; size?: number }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const motionRef = useRef<CrystalMotion>(restingCrystal());
  const painterRef = useRef<Painter | null>(null);
  const visibleRef = useRef(false);
  const mountedRef = useRef(false);
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
  const turning = running && !reducedMotion;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const firstRun = !mountedRef.current;
    mountedRef.current = true;
    const paint = (painterRef.current ??= (now: number) => {
      const next = crystalYawAt(motionRef.current, now);
      motionRef.current = next.motion;
      if (next.motion.phase === 'rest') {
        drawFaces(svg, CRYSTAL_REST_FACES);
        stopPainting(paint);
        return;
      }
      drawFaces(svg, crystalFaces(next.yaw));
    });
    if (reducedMotion) {
      motionRef.current = restingCrystal();
    } else {
      // A thread already working when its row appears is mid-turn, not starting up.
      motionRef.current =
        firstRun && turning ? { phase: 'turning' } : turnCrystal(motionRef.current, turning, performance.now());
    }
    if (visibleRef.current) startPainting(paint);
  }, [turning, reducedMotion]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const unwatch = watchVisibility(svg, (visible) => {
      visibleRef.current = visible;
      const paint = painterRef.current;
      if (!paint) return;
      // Time kept passing while it was out of sight, so the first frame back catches it up.
      if (visible) startPainting(paint);
      else stopPainting(paint);
    });
    return () => {
      unwatch();
      visibleRef.current = false;
      if (painterRef.current) stopPainting(painterRef.current);
    };
  }, []);

  return (
    <svg
      ref={svgRef}
      className="nara-thread-crystal"
      viewBox={`0 0 ${CRYSTAL_VIEW_BOX} ${CRYSTAL_VIEW_BOX}`}
      width={size}
      height={size}
      aria-hidden="true"
    >
      {CRYSTAL_REST_FACES.map((face, index) => (
        <polygon key={index} points={face.points} fillOpacity={face.opacity} strokeOpacity={face.opacity} />
      ))}
    </svg>
  );
}
