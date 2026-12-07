/**
 * The thread icon: a hollow, slightly tall octahedron drawn as its twelve edges, which turns
 * about its vertical axis while its thread is working. Each edge fades from its near end to its
 * far end, so the frame reads as an object with depth instead of a flat diagram.
 */

const TAU = Math.PI * 2;
const FOLD = 4;

/** Poses this far apart look identical, so any multiple of it is a rest pose. */
export const CRYSTAL_STEP = TAU / FOLD;
export const CRYSTAL_EDGE_COUNT = FOLD * 3;
export const CRYSTAL_FACET_COUNT = FOLD * 2;
export const CRYSTAL_VIEW_BOX = 16;

/** One corner passes the front every 2.4 seconds. */
const STEP_MS = 2400;
const SPEED = CRYSTAL_STEP / STEP_MS;
const JOIN_MS = STEP_MS;
/** Settling always travels at least this far, so a stop never looks like a snap. */
const SETTLE_MIN = CRYSTAL_STEP / 9;
/** How long the outline takes to firm up or let go as the crystal stops or starts. */
const CALM_MS = 600;

const RADIUS = 0.82;
const TILT = 0.3;
const CAMERA = 4;
const SCALE = 7.3;
const CENTER_X = 8;
const CENTER_Y = 8.5;
const COS_TILT = Math.cos(TILT);
const SIN_TILT = Math.sin(TILT);

/** Opacity of an edge end at the very back; the very front is 1. */
const FAR_OPACITY = 0.2;
/** Edges on the far side of the frame are seen through it, so they are fainter and thinner. */
const HIDDEN_OPACITY = 0.5;
const NEAR_WIDTH = 0.95;
const HIDDEN_WIDTH = 0.75;

type Vec = readonly [number, number, number];

function unit(v: Vec): Vec {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
}

function smoothstep(from: number, to: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** From the upper left, a little toward the viewer. */
const LIGHT = unit([-0.65, 0.7, 0.55]);
/** Halfway between the light and the viewer: a facet facing this way catches the light. */
const GLINT = unit([LIGHT[0], LIGHT[1], LIGHT[2] + 1]);

const TOP = FOLD;
const BOTTOM = FOLD + 1;

const VERTICES: Vec[] = [
  ...Array.from({ length: FOLD }, (_, i): Vec => {
    const angle = (i / FOLD) * TAU;
    return [Math.sin(angle) * RADIUS, 0, Math.cos(angle) * RADIUS];
  }),
  [0, 1, 0],
  [0, -1, 0],
];

/** Facet `2i` is the upper one between corners `i` and `i + 1`; `2i + 1` is the one below it. */
const FACETS: ReadonlyArray<readonly [number, number, number]> = Array.from(
  { length: FOLD },
  (_, i) => {
    const next = (i + 1) % FOLD;
    return [
      [i, next, TOP],
      [next, i, BOTTOM],
    ] as const;
  },
).flat();

/** Each edge with the two facets that meet along it. */
const EDGES: ReadonlyArray<{ ends: readonly [number, number]; facets: readonly [number, number] }> =
  Array.from({ length: FOLD }, (_, i) => {
    const next = (i + 1) % FOLD;
    const previous = (i + FOLD - 1) % FOLD;
    return [
      { ends: [i, next], facets: [2 * i, 2 * i + 1] },
      { ends: [i, TOP], facets: [2 * i, 2 * previous] },
      { ends: [i, BOTTOM], facets: [2 * i + 1, 2 * previous + 1] },
    ] as const;
  }).flat();

export interface CrystalEdge {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  /** Opacity at each end; the edge fades evenly between them. */
  opacity1: number;
  opacity2: number;
  width: number;
}

export interface CrystalFacet {
  /** `points` for an SVG polygon in a 16-unit box. */
  points: string;
  /** The faint sheen a facet shows while turning; 0 at rest, when the crystal is hollow. */
  opacity: number;
}

export interface CrystalFrame {
  edges: CrystalEdge[];
  facets: CrystalFacet[];
}

/**
 * The crystal at `yaw`. `calm` runs from 0 while turning to 1 at rest: at rest the outline is
 * drawn at full strength so an idle icon is crisp, and the sheen on the facets is gone.
 */
export function crystalFrame(yaw: number, calm: number): CrystalFrame {
  const cosYaw = Math.cos(yaw);
  const sinYaw = Math.sin(yaw);
  const world = VERTICES.map(([x, y, z]): Vec => {
    const turnedX = x * cosYaw + z * sinYaw;
    const turnedZ = -x * sinYaw + z * cosYaw;
    return [turnedX, y * COS_TILT - turnedZ * SIN_TILT, y * SIN_TILT + turnedZ * COS_TILT];
  });
  const screen = world.map(([x, y, z]) => {
    const zoom = (SCALE * CAMERA) / (CAMERA - z);
    return [round(CENTER_X + x * zoom, 2), round(CENTER_Y - y * zoom, 2)] as const;
  });
  const depthOpacity = world.map(
    ([, , z]) => FAR_OPACITY + (1 - FAR_OPACITY) * Math.min(1, Math.max(0, (z + 1) / 2)) ** 1.2,
  );
  const normals = FACETS.map(([ia, ib, ic]) => {
    const a = world[ia]!;
    const b = world[ib]!;
    const c = world[ic]!;
    return unit([
      (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]),
      (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]),
      (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]),
    ]);
  });
  // How squarely each facet faces the camera, which is close enough for the view to be in
  // perspective: positive when its outside is toward the viewer.
  const facings = FACETS.map(([ia, ib, ic], index) => {
    const a = world[ia]!;
    const b = world[ib]!;
    const c = world[ic]!;
    const toCamera = unit([
      -(a[0] + b[0] + c[0]) / 3,
      -(a[1] + b[1] + c[1]) / 3,
      CAMERA - (a[2] + b[2] + c[2]) / 3,
    ]);
    const normal = normals[index]!;
    return normal[0] * toCamera[0] + normal[1] * toCamera[1] + normal[2] * toCamera[2];
  });

  const edges = EDGES.map(({ ends, facets }) => {
    const [from, to] = ends;
    const facingA = facings[facets[0]]!;
    const facingB = facings[facets[1]]!;
    // Eased across the moment an edge passes behind the frame, so nothing pops.
    const near = smoothstep(-0.12, 0.12, Math.max(facingA, facingB));
    const outline = calm * smoothstep(0, 0.04, -facingA * facingB);
    const strength = HIDDEN_OPACITY + (1 - HIDDEN_OPACITY) * near;
    const end = (index: number) => {
      const base = depthOpacity[index]! * strength;
      return round(base + outline * (1 - base), 3);
    };
    return {
      x1: screen[from]![0],
      y1: screen[from]![1],
      x2: screen[to]![0],
      y2: screen[to]![1],
      opacity1: end(from),
      opacity2: end(to),
      width: round(HIDDEN_WIDTH + (NEAR_WIDTH - HIDDEN_WIDTH) * near, 3),
    };
  });

  const facets = FACETS.map(([ia, ib, ic], index) => {
    const a = screen[ia]!;
    const b = screen[ib]!;
    const c = screen[ic]!;
    const normal = normals[index]!;
    const glint = Math.max(0, normal[0] * GLINT[0] + normal[1] * GLINT[1] + normal[2] * GLINT[2]);
    const sheen = smoothstep(0, 0.15, facings[index]!) * (0.03 + 0.32 * glint ** 30);
    return {
      points: `${a[0]},${a[1]} ${b[0]},${b[1]} ${c[0]},${c[1]}`,
      opacity: round((1 - calm) * sheen, 3),
    };
  });

  return { edges, facets };
}

export const CRYSTAL_REST_FRAME: CrystalFrame = crystalFrame(0, 1);

/**
 * The rest pose as a standalone SVG whose opacity is the icon's shape. Most thread icons are
 * idle, so they are drawn as one element masked by this instead of a tree of edges each.
 */
export function crystalRestMarkup(): string {
  const size = CRYSTAL_VIEW_BOX;
  const fades = CRYSTAL_REST_FRAME.edges.map(
    (edge, i) =>
      `<linearGradient id="e${i}" gradientUnits="userSpaceOnUse" x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}">` +
      `<stop offset="0" stop-opacity="${edge.opacity1}"/><stop offset="1" stop-opacity="${edge.opacity2}"/></linearGradient>`,
  );
  const lines = CRYSTAL_REST_FRAME.edges.map(
    (edge, i) =>
      `<line x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}" stroke="url(#e${i})" stroke-width="${edge.width}" stroke-linecap="round"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><defs>${fades.join('')}</defs>${lines.join('')}</svg>`;
}

/**
 * Every turning crystal follows one clock, so they turn together and one that leaves the screen
 * and comes back has not lost its place.
 */
function clockYaw(now: number): number {
  return now * SPEED;
}

export type CrystalMotion =
  | { phase: 'rest' }
  | { phase: 'turning' }
  | { phase: 'joining'; start: number; lead: number; calm: number }
  | {
      phase: 'settling';
      start: number;
      from: number;
      distance: number;
      duration: number;
      calm: number;
    };

export function restingCrystal(): CrystalMotion {
  return { phase: 'rest' };
}

/** Where the crystal is at `now`, and the motion to carry forward once a phase has run out. */
export function crystalPoseAt(
  motion: CrystalMotion,
  now: number,
): { yaw: number; calm: number; motion: CrystalMotion } {
  switch (motion.phase) {
    case 'rest':
      return { yaw: 0, calm: 1, motion };
    case 'turning':
      return { yaw: clockYaw(now), calm: 0, motion };
    case 'joining': {
      const elapsed = now - motion.start;
      if (elapsed >= JOIN_MS) return { yaw: clockYaw(now), calm: 0, motion: { phase: 'turning' } };
      return {
        yaw: clockYaw(now) - motion.lead * (1 - elapsed / JOIN_MS) ** 2,
        calm: motion.calm * (1 - smoothstep(0, CALM_MS, elapsed)),
        motion,
      };
    }
    case 'settling': {
      const elapsed = now - motion.start;
      if (elapsed >= motion.duration) return { yaw: 0, calm: 1, motion: { phase: 'rest' } };
      return {
        yaw: motion.from + motion.distance * (1 - (1 - elapsed / motion.duration) ** 2),
        calm:
          motion.calm +
          (1 - motion.calm) *
            smoothstep(Math.max(0, motion.duration - CALM_MS), motion.duration, elapsed),
        motion,
      };
    }
  }
}

/**
 * Start or stop turning from wherever the crystal is, and however firm its outline is by then.
 * Starting eases onto the shared clock; stopping coasts forward to the next rest pose at a
 * steady deceleration.
 */
export function turnCrystal(motion: CrystalMotion, turning: boolean, now: number): CrystalMotion {
  const { yaw, calm } = crystalPoseAt(motion, now);
  if (turning) {
    if (motion.phase === 'turning' || motion.phase === 'joining') return motion;
    // How far the clock is from this pose, taken from the range that eases in from between a
    // standstill and twice the cruising speed.
    const slowest = -(SPEED * JOIN_MS) / 2;
    const gap = clockYaw(now) - yaw - slowest;
    const lead = slowest + (gap - Math.floor(gap / CRYSTAL_STEP) * CRYSTAL_STEP);
    return { phase: 'joining', start: now, lead, calm };
  }
  if (motion.phase === 'rest' || motion.phase === 'settling') return motion;
  const target = Math.ceil((yaw + SETTLE_MIN) / CRYSTAL_STEP) * CRYSTAL_STEP;
  const distance = target - yaw;
  return {
    phase: 'settling',
    start: now,
    from: yaw,
    distance,
    duration: (2 * distance) / SPEED,
    calm,
  };
}
