import type { PrStatusKind } from '@cindy/maker-shared';

const TAU = Math.PI * 2;
const GRID = 24;
const UNIT = 9;
const BACK = -0.34;
const FRONT = 0.34;
const NODE_RADIUS = 3 / UNIT;
const NODE_SIDES = 18;
const TILT = 0.16;
const CAMERA = 4.5;
const DEPTH_RANGE = 0.6;
const FAR_OPACITY = 0.34;
const FADE_CURVE = 1.25;
const SWAY = 0.46;
const SWAY_MS = 3000;
const EASE_MS = 600;

export const PR_GLYPH_VIEW_BOX = GRID;
export const PR_GLYPH_REST_YAW = -0.42;

type Point = readonly [number, number, number];
type Path = readonly Point[];

function at(x: number, y: number, z: number): Point {
  return [(x - GRID / 2) / UNIT, (GRID / 2 - y) / UNIT, z];
}

function node(x: number, y: number, z: number): Path {
  const [cx, cy] = at(x, y, z);
  return Array.from({ length: NODE_SIDES + 1 }, (_, i): Point => {
    const angle = (i / NODE_SIDES) * TAU;
    return [cx + NODE_RADIUS * Math.cos(angle), cy + NODE_RADIUS * Math.sin(angle), z];
  });
}

function sweep(steps: number, pointAt: (progress: number) => Point): Path {
  return Array.from({ length: steps + 1 }, (_, i) => pointAt(i / steps));
}

const SOURCE = node(6, 6, BACK);
const TARGET = node(18, 18, FRONT);
const TRUNK: Path = [at(6, 9, BACK), at(6, 21, BACK)];

const PATHS: Record<PrStatusKind, readonly Path[]> = {
  open: [
    SOURCE,
    TRUNK,
    [
      at(13, 6, 0.05),
      ...sweep(5, (progress) => {
        const angle = (progress - 1) * (TAU / 4);
        return at(16 + 2 * Math.cos(angle), 8 + 2 * Math.sin(angle), FRONT);
      }),
      at(18, 15, FRONT),
    ],
    TARGET,
  ],
  draft: [
    SOURCE,
    TRUNK,
    [at(18, 4.6, FRONT), at(18, 6.2, FRONT)],
    [at(18, 9.8, FRONT), at(18, 11.4, FRONT)],
    TARGET,
  ],
  merged: [
    SOURCE,
    TRUNK,
    sweep(14, (progress) => {
      const angle = progress * (TAU / 4);
      const rise = BACK + (FRONT - BACK) * progress + 0.25 * Math.sin(progress * Math.PI);
      return at(15 - 9 * Math.cos(angle), 9 + 9 * Math.sin(angle), rise);
    }),
    TARGET,
  ],
  closed: [
    SOURCE,
    TRUNK,
    [at(15, 3, FRONT), at(21, 9, FRONT)],
    [at(21, 3, FRONT), at(15, 9, FRONT)],
    [at(18, 11.5, FRONT), at(18, 15, FRONT)],
    TARGET,
  ],
};

export interface PrGlyphStroke {
  points: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  opacity1: number;
  opacity2: number;
}

interface Seen {
  x: number;
  y: number;
  depth: number;
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}

function see([x, y, z]: Point, yaw: number): Seen {
  const turnedX = x * Math.cos(yaw) + z * Math.sin(yaw);
  const turnedZ = -x * Math.sin(yaw) + z * Math.cos(yaw);
  const tiltedY = y * Math.cos(TILT) - turnedZ * Math.sin(TILT);
  const tiltedZ = y * Math.sin(TILT) + turnedZ * Math.cos(TILT);
  const zoom = (CAMERA / (CAMERA - tiltedZ)) * UNIT;
  return {
    x: round(GRID / 2 + turnedX * zoom),
    y: round(GRID / 2 - tiltedY * zoom),
    depth: Math.max(-1, Math.min(1, tiltedZ / DEPTH_RANGE)),
  };
}

function opacityAt(depth: number) {
  return round(FAR_OPACITY + (1 - FAR_OPACITY) * Math.pow((depth + 1) / 2, FADE_CURVE));
}

function stroke(path: Path, yaw: number): PrGlyphStroke {
  const seen = path.map((point) => see(point, yaw));
  let far = seen[0]!;
  let near = seen[0]!;
  for (const point of seen) {
    if (point.depth < far.depth) far = point;
    if (point.depth > near.depth) near = point;
  }
  return {
    points: seen.map((point) => `${point.x},${point.y}`).join(' '),
    x1: far.x,
    y1: far.y,
    x2: near.x,
    y2: near.y,
    opacity1: opacityAt(far.depth),
    opacity2: opacityAt(near.depth),
  };
}

function pose(state: PrStatusKind, yaw: number): readonly PrGlyphStroke[] {
  return PATHS[state].map((path) => stroke(path, yaw));
}

const REST_STROKES: Record<PrStatusKind, readonly PrGlyphStroke[]> = {
  open: pose('open', PR_GLYPH_REST_YAW),
  draft: pose('draft', PR_GLYPH_REST_YAW),
  merged: pose('merged', PR_GLYPH_REST_YAW),
  closed: pose('closed', PR_GLYPH_REST_YAW),
};

export function prGlyphStrokes(state: PrStatusKind, yaw = PR_GLYPH_REST_YAW): readonly PrGlyphStroke[] {
  const known = Object.hasOwn(PATHS, state) ? state : 'open';
  return yaw === PR_GLYPH_REST_YAW ? REST_STROKES[known] : pose(known, yaw);
}

export interface PrGlyphMotion {
  swaying: boolean;
  level: number;
  since: number;
}

export function stillPrGlyph(): PrGlyphMotion {
  return { swaying: false, level: 0, since: 0 };
}

export function swayingPrGlyph(): PrGlyphMotion {
  return { swaying: true, level: 1, since: 0 };
}

function levelAt(motion: PrGlyphMotion, now: number) {
  const moved = Math.max(0, now - motion.since) / EASE_MS;
  return Math.max(0, Math.min(1, motion.level + (motion.swaying ? moved : -moved)));
}

export function swayPrGlyph(motion: PrGlyphMotion, swaying: boolean, now: number): PrGlyphMotion {
  if (motion.swaying === swaying) return motion;
  return { swaying, level: levelAt(motion, now), since: now };
}

export function prGlyphPoseAt(motion: PrGlyphMotion, now: number): { yaw: number; still: boolean } {
  const level = levelAt(motion, now);
  const reach = level * level * (3 - 2 * level) * SWAY;
  return {
    yaw: PR_GLYPH_REST_YAW + reach * Math.sin((now / SWAY_MS) * TAU),
    still: !motion.swaying && level === 0,
  };
}
