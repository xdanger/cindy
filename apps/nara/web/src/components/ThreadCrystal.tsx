import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  CRYSTAL_REST_EDGES,
  CRYSTAL_VIEW_BOX,
  crystalEdges,
  crystalPoseAt,
  crystalRestMarkup,
  restingCrystal,
  turnCrystal,
  type CrystalEdge,
  type CrystalMotion,
} from '../threadCrystal';
import {
  prefersReducedMotion,
  startPainting,
  stopPainting,
  subscribeReducedMotion,
  watchVisibility,
  type Painter,
} from '../frameClock';

const CANVAS_PAD = 3;
const CANVAS_SPAN = CRYSTAL_VIEW_BOX + CANVAS_PAD * 2;
const MAX_SHARED_SPRITE_SPANS = 8;

let sharedTurnNow = Number.NaN;
let sharedTurnEdges: readonly CrystalEdge[] = CRYSTAL_REST_EDGES;
const sharedAlphaBySpan = new Map<number, { now: number; canvas: HTMLCanvasElement }>();

function turningEdgesAt(now: number): readonly CrystalEdge[] {
  if (sharedTurnNow !== now) {
    sharedTurnNow = now;
    sharedTurnEdges = crystalEdges(crystalPoseAt({ phase: 'turning' }, now).turn, 0);
  }
  return sharedTurnEdges;
}

function strokeAlphaEdges(
  ctx: CanvasRenderingContext2D,
  edges: readonly CrystalEdge[],
  pixelSpan: number,
) {
  const scale = pixelSpan / CANVAS_SPAN;
  ctx.setTransform(scale, 0, 0, scale, CANVAS_PAD * scale, CANVAS_PAD * scale);
  ctx.lineCap = 'round';
  for (let i = 0; i < edges.length; i += 1) {
    const edge = edges[i]!;
    if (edge.opacity1 <= 0 && edge.opacity2 <= 0) continue;
    const gradient = ctx.createLinearGradient(edge.x1, edge.y1, edge.x2, edge.y2);
    gradient.addColorStop(0, `rgba(0,0,0,${edge.opacity1})`);
    gradient.addColorStop(1, `rgba(0,0,0,${edge.opacity2})`);
    ctx.strokeStyle = gradient;
    ctx.lineWidth = edge.width;
    ctx.beginPath();
    ctx.moveTo(edge.x1, edge.y1);
    ctx.lineTo(edge.x2, edge.y2);
    ctx.stroke();
  }
}

function sharedTurningCanvas(now: number, pixelSpan: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  let entry = sharedAlphaBySpan.get(pixelSpan);
  if (!entry) {
    if (sharedAlphaBySpan.size >= MAX_SHARED_SPRITE_SPANS) sharedAlphaBySpan.clear();
    const canvas = document.createElement('canvas');
    canvas.width = pixelSpan;
    canvas.height = pixelSpan;
    entry = { now: Number.NaN, canvas };
    sharedAlphaBySpan.set(pixelSpan, entry);
  }
  if (entry.now !== now) {
    const ctx = entry.canvas.getContext('2d');
    if (!ctx) return null;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, pixelSpan, pixelSpan);
    strokeAlphaEdges(ctx, turningEdgesAt(now), pixelSpan);
    entry.now = now;
  }
  return entry.canvas;
}

function drawCrystal(
  canvas: HTMLCanvasElement,
  size: number,
  edges: readonly CrystalEdge[],
  sharedNow: number | null,
) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const dpr = typeof window !== 'undefined' && window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
  const cssSpan = (size * CANVAS_SPAN) / CRYSTAL_VIEW_BOX;
  const pixelSpan = Math.max(1, Math.round(cssSpan * dpr));
  if (canvas.width !== pixelSpan || canvas.height !== pixelSpan) {
    canvas.width = pixelSpan;
    canvas.height = pixelSpan;
  }
  ctx.globalCompositeOperation = 'source-over';
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixelSpan, pixelSpan);
  const sprite = sharedNow !== null ? sharedTurningCanvas(sharedNow, pixelSpan) : null;
  if (sprite) {
    ctx.drawImage(sprite, 0, 0);
  } else {
    strokeAlphaEdges(ctx, edges, pixelSpan);
  }
  ctx.globalCompositeOperation = 'source-in';
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = getComputedStyle(canvas).color || '#000';
  ctx.fillRect(0, 0, pixelSpan, pixelSpan);
  ctx.globalCompositeOperation = 'source-over';
}

if (typeof document !== 'undefined') {
  document.documentElement.style.setProperty(
    '--nara-thread-crystal-rest',
    `url("data:image/svg+xml,${encodeURIComponent(crystalRestMarkup())}")`,
  );
}

export const ThreadCrystal = memo(function ThreadCrystal({
  running = false,
  size = 16,
}: {
  running?: boolean;
  size?: number;
}) {
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
  const turning = running && !reducedMotion;
  const [midTurn, setMidTurn] = useState(turning);
  const [moving, setMoving] = useState(turning);
  if (turning && !moving) setMoving(true);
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
});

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
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sizeRef = useRef(size);
  sizeRef.current = size;
  const motionRef = useRef<CrystalMotion>(restingCrystal());
  const painterRef = useRef<Painter | null>(null);
  const visibleRef = useRef(false);
  const mountedRef = useRef(false);
  const onRestRef = useRef(onRest);
  onRestRef.current = onRest;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const firstRun = !mountedRef.current;
    mountedRef.current = true;
    const paint = (painterRef.current ??= (now: number) => {
      const next = crystalPoseAt(motionRef.current, now);
      motionRef.current = next.motion;
      if (next.motion.phase === 'rest') {
        drawCrystal(canvas, sizeRef.current, CRYSTAL_REST_EDGES, null);
        stopPainting(paint);
        onRestRef.current();
        return;
      }
      if (next.motion.phase === 'turning') {
        drawCrystal(canvas, sizeRef.current, turningEdgesAt(now), now);
        return;
      }
      drawCrystal(canvas, sizeRef.current, crystalEdges(next.turn, next.calm), null);
    });
    const startsMidTurn = firstRun && midTurn && turning;
    const initialNow = performance.now();
    motionRef.current = startsMidTurn
      ? { phase: 'turning' }
      : turnCrystal(motionRef.current, turning, initialNow);
    if (firstRun) {
      if (startsMidTurn) drawCrystal(canvas, sizeRef.current, turningEdgesAt(initialNow), initialNow);
      else drawCrystal(canvas, sizeRef.current, CRYSTAL_REST_EDGES, null);
    }
    if (visibleRef.current) startPainting(paint);
    else if (!turning) onRestRef.current();
  }, [turning, midTurn]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const unwatch = watchVisibility(canvas, (visible) => {
      visibleRef.current = visible;
      const paint = painterRef.current;
      if (!paint) return;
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

  const cssSpan = (size * CANVAS_SPAN) / CRYSTAL_VIEW_BOX;
  const padPx = (size * CANVAS_PAD) / CRYSTAL_VIEW_BOX;

  return (
    <canvas
      ref={canvasRef}
      className="nara-thread-crystal"
      style={{ width: cssSpan, height: cssSpan, margin: -padPx, pointerEvents: 'none' }}
      aria-hidden="true"
    />
  );
}
