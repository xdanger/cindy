import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import {
  CRYSTAL_REST_FRAME,
  CRYSTAL_VIEW_BOX,
  crystalFrame,
  crystalPoseAt,
  crystalRestMarkup,
  restingCrystal,
  turnCrystal,
  type CrystalFrame,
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

const ENDS = ['x1', 'y1', 'x2', 'y2'] as const;

function drawFrame(svg: SVGSVGElement, frame: CrystalFrame) {
  const fades = svg.querySelectorAll('linearGradient');
  const lines = svg.querySelectorAll('line');
  const polygons = svg.querySelectorAll('polygon');
  frame.edges.forEach((edge, i) => {
    const fade = fades[i];
    const line = lines[i];
    if (!fade || !line) return;
    for (const end of ENDS) {
      const value = String(edge[end]);
      fade.setAttribute(end, value);
      line.setAttribute(end, value);
    }
    line.setAttribute('stroke-width', String(edge.width));
    fade.children[0]?.setAttribute('stop-opacity', String(edge.opacity1));
    fade.children[1]?.setAttribute('stop-opacity', String(edge.opacity2));
  });
  frame.facets.forEach((facet, i) => {
    const polygon = polygons[i];
    if (!polygon) return;
    if (facet.opacity > 0) polygon.setAttribute('points', facet.points);
    polygon.setAttribute('fill-opacity', String(facet.opacity));
  });
}

/** The idle icon's shape, published once for the stylesheet to mask with. */
if (typeof document !== 'undefined') {
  document.documentElement.style.setProperty(
    '--nara-thread-crystal-rest',
    `url("data:image/svg+xml,${encodeURIComponent(crystalRestMarkup())}")`,
  );
}

/**
 * The thread icon. It sits still at rest and turns while `running`; color comes from the
 * surrounding text color.
 */
export function ThreadCrystal({ running = false, size = 16 }: { running?: boolean; size?: number }) {
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
  const turning = running && !reducedMotion;
  // A thread already working when its icon appears is mid-turn; one that starts later eases in.
  const [midTurn, setMidTurn] = useState(turning);
  const [moving, setMoving] = useState(turning);
  if (turning && !moving) setMoving(true);
  // Asking for less motion mid-turn puts it at rest at once instead of coasting there.
  if (reducedMotion && moving) {
    setMoving(false);
    setMidTurn(false);
  }

  if (!moving) {
    return (
      <span
        className="nara-thread-crystal is-resting"
        style={{ width: size, height: size }}
        aria-hidden="true"
      />
    );
  }
  return (
    <TurningCrystal
      turning={turning}
      size={size}
      midTurn={midTurn}
      onRest={() => {
        setMidTurn(false);
        setMoving(false);
      }}
    />
  );
}

/** The crystal as edges that can move. Mounted only from when it starts turning until it is back at rest. */
function TurningCrystal({
  turning,
  size,
  midTurn,
  onRest,
}: {
  turning: boolean;
  size: number;
  midTurn: boolean;
  onRest: () => void;
}) {
  // Each edge fades along its own length, so each needs a gradient of its own to point at.
  const fadeId = `nara-crystal-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const svgRef = useRef<SVGSVGElement>(null);
  const motionRef = useRef<CrystalMotion>(restingCrystal());
  const painterRef = useRef<Painter | null>(null);
  const visibleRef = useRef(false);
  const mountedRef = useRef(false);
  const onRestRef = useRef(onRest);
  onRestRef.current = onRest;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const firstRun = !mountedRef.current;
    mountedRef.current = true;
    const paint = (painterRef.current ??= (now: number) => {
      const next = crystalPoseAt(motionRef.current, now);
      motionRef.current = next.motion;
      if (next.motion.phase === 'rest') {
        drawFrame(svg, CRYSTAL_REST_FRAME);
        stopPainting(paint);
        onRestRef.current();
        return;
      }
      drawFrame(svg, crystalFrame(next.yaw, next.calm));
    });
    motionRef.current =
      firstRun && midTurn && turning
        ? { phase: 'turning' }
        : turnCrystal(motionRef.current, turning, performance.now());
    if (visibleRef.current) startPainting(paint);
    // Nobody sees an icon coast to a stop off screen, so it goes straight back to its still form.
    else if (!turning) onRestRef.current();
  }, [turning, midTurn]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const unwatch = watchVisibility(svg, (visible) => {
      visibleRef.current = visible;
      const paint = painterRef.current;
      if (!paint) return;
      // Time kept passing while it was out of sight, so the first frame back catches it up.
      if (visible) {
        startPainting(paint);
        return;
      }
      stopPainting(paint);
      if (motionRef.current.phase === 'settling') onRestRef.current();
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
      <defs>
        {CRYSTAL_REST_FRAME.edges.map((edge, index) => (
          <linearGradient
            key={index}
            id={`${fadeId}-${index}`}
            gradientUnits="userSpaceOnUse"
            x1={edge.x1}
            y1={edge.y1}
            x2={edge.x2}
            y2={edge.y2}
          >
            <stop offset="0" stopOpacity={edge.opacity1} />
            <stop offset="1" stopOpacity={edge.opacity2} />
          </linearGradient>
        ))}
      </defs>
      {CRYSTAL_REST_FRAME.facets.map((facet, index) => (
        <polygon key={index} points={facet.points} fillOpacity={facet.opacity} />
      ))}
      {CRYSTAL_REST_FRAME.edges.map((edge, index) => (
        <line
          key={index}
          x1={edge.x1}
          y1={edge.y1}
          x2={edge.x2}
          y2={edge.y2}
          stroke={`url(#${fadeId}-${index})`}
          strokeWidth={edge.width}
        />
      ))}
    </svg>
  );
}
