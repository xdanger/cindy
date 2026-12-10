import { memo, useEffect, useId, useRef, useSyncExternalStore } from 'react';
import type { PrStatusKind } from '@cindy/maker-shared';
import {
  prefersReducedMotion,
  startPainting,
  stopPainting,
  subscribeReducedMotion,
  watchVisibility,
  type Painter,
} from '../frameClock';
import {
  PR_GLYPH_VIEW_BOX,
  prGlyphPoseAt,
  prGlyphStrokes,
  stillPrGlyph,
  swayPrGlyph,
  swayingPrGlyph,
  type PrGlyphMotion,
  type PrGlyphStroke,
} from '../prGlyph';

const ENDS = ['x1', 'y1', 'x2', 'y2'] as const;

interface CachedStrokeNodes {
  fades: NodeListOf<SVGLinearGradientElement>;
  lines: NodeListOf<SVGPolylineElement>;
}

const strokeNodesCache = new WeakMap<SVGSVGElement, CachedStrokeNodes>();

function strokeNodesOf(svg: SVGSVGElement, expected: number): CachedStrokeNodes {
  const cached = strokeNodesCache.get(svg);
  if (cached && cached.fades.length === expected && cached.lines.length === expected) {
    return cached;
  }
  const next = {
    fades: svg.querySelectorAll('linearGradient'),
    lines: svg.querySelectorAll('polyline'),
  };
  strokeNodesCache.set(svg, next);
  return next;
}

function drawStrokes(svg: SVGSVGElement, strokes: readonly PrGlyphStroke[]) {
  const { fades, lines } = strokeNodesOf(svg, strokes.length);
  strokes.forEach((stroke, i) => {
    const fade = fades[i];
    const line = lines[i];
    if (!fade || !line) return;
    line.setAttribute('points', stroke.points);
    for (const end of ENDS) fade.setAttribute(end, String(stroke[end]));
    fade.children[0]?.setAttribute('stop-opacity', String(stroke.opacity1));
    fade.children[1]?.setAttribute('stop-opacity', String(stroke.opacity2));
  });
}

export const PrGlyph = memo(function PrGlyph({
  state,
  working = false,
  size = 18,
}: {
  state: PrStatusKind;
  working?: boolean;
  size?: number;
}) {
  const reducedMotion = useSyncExternalStore(subscribeReducedMotion, prefersReducedMotion, () => false);
  const swaying = working && !reducedMotion;
  const fadeId = `nara-pr-glyph-${useId().replace(/[^a-zA-Z0-9]/g, '')}`;
  const svgRef = useRef<SVGSVGElement>(null);
  const motionRef = useRef<PrGlyphMotion | null>(null);
  const painterRef = useRef<Painter | null>(null);
  const visibleRef = useRef(false);
  const stateRef = useRef(state);
  stateRef.current = state;
  const atRestRef = useRef(true);
  const needsPaint = () => motionRef.current?.swaying === true || !atRestRef.current;
  const rest = prGlyphStrokes(state);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const paint = (painterRef.current ??= (now: number) => {
      const pose = prGlyphPoseAt(motionRef.current ?? stillPrGlyph(), now);
      drawStrokes(svg, prGlyphStrokes(stateRef.current, pose.yaw));
      atRestRef.current = pose.still;
      if (pose.still) stopPainting(paint);
    });
    if (reducedMotion) {
      motionRef.current = stillPrGlyph();
      stopPainting(paint);
      drawStrokes(svg, prGlyphStrokes(state));
      atRestRef.current = true;
      return;
    }
    motionRef.current =
      motionRef.current === null
        ? swaying
          ? swayingPrGlyph()
          : stillPrGlyph()
        : swayPrGlyph(motionRef.current, swaying, performance.now());
    if (visibleRef.current && needsPaint()) startPainting(paint);
  }, [state, swaying, reducedMotion]);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const unwatch = watchVisibility(svg, (visible) => {
      visibleRef.current = visible;
      const paint = painterRef.current;
      if (!paint) return;
      if (visible && needsPaint()) startPainting(paint);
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
      className="nara-pr-glyph-figure"
      viewBox={`0 0 ${PR_GLYPH_VIEW_BOX} ${PR_GLYPH_VIEW_BOX}`}
      width={size}
      height={size}
      aria-hidden="true"
    >
      <defs>
        {rest.map((stroke, index) => (
          <linearGradient
            key={index}
            id={`${fadeId}-${index}`}
            gradientUnits="userSpaceOnUse"
            x1={stroke.x1}
            y1={stroke.y1}
            x2={stroke.x2}
            y2={stroke.y2}
          >
            <stop offset="0" stopOpacity={stroke.opacity1} />
            <stop offset="1" stopOpacity={stroke.opacity2} />
          </linearGradient>
        ))}
      </defs>
      {rest.map((stroke, index) => (
        <polyline key={index} points={stroke.points} stroke={`url(#${fadeId}-${index})`} />
      ))}
    </svg>
  );
});
