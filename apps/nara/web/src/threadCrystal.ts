/**
 * The thread icon: a tesseract, the four-dimensional cube, drawn as its edges. Looked at straight
 * down its fourth axis its two cubic ends coincide, so at rest it is one plain cube. While its
 * thread is working it turns through the fourth dimension: the second cube slides out of the
 * first, and after a quarter turn the two have closed up into one cube again.
 */

const TAU = Math.PI * 2;

/** Poses this far apart look identical, so any multiple of it is a rest pose. */
export const CRYSTAL_STEP = TAU / 4;
export const CRYSTAL_EDGE_COUNT = 32;
export const CRYSTAL_VIEW_BOX = 16;

/** The cube opens and closes once every three seconds. */
const STEP_MS = 3000;
const SPEED = CRYSTAL_STEP / STEP_MS;
const JOIN_MS = STEP_MS;
/** Settling always travels at least this far, so a stop never looks like a snap. */
const SETTLE_MIN = CRYSTAL_STEP / 9;
/** A stop that would coast longer than this picks up the pace instead. */
const SETTLE_MAX_MS = 2400;
/** How long the outline takes to firm up or let go as the icon stops or starts. */
const CALM_MS = 600;

/** The viewer stands a little to one side of the cube and above it. */
const YAW = 0.5;
const TILT = 0.36;
const CAMERA = 4;
const SCALE = 8.2;
const CENTER_X = 8.2;
const CENTER_Y = 8.85;
const COS_YAW = Math.cos(YAW);
const SIN_YAW = Math.sin(YAW);
const COS_TILT = Math.cos(TILT);
const SIN_TILT = Math.sin(TILT);

/** Opacity of an edge end at the very back; the very front is 1. */
const FAR_OPACITY = 0.16;
const NEAR_WIDTH = 0.95;
const FAR_WIDTH = 0.75;
/** How much being on the far side of the fourth axis dims a corner, next to ordinary depth. */
const FOURTH_DEPTH = 0.66;
const THIRD_DEPTH = 0.5;

function smoothstep(from: number, to: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - from) / (to - from)));
  return t * t * (3 - 2 * t);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Sixteen corners: every choice of plus or minus a half along x, y, z and the fourth axis. */
const CORNERS: ReadonlyArray<readonly [number, number, number, number]> = Array.from(
  { length: 16 },
  (_, i) => [0, 1, 2, 3].map((axis) => ((i >> axis) & 1 ? 0.5 : -0.5)) as [number, number, number, number],
);

/** Two corners share an edge when they differ along exactly one axis. */
const EDGES: ReadonlyArray<readonly [number, number]> = CORNERS.flatMap((_, i) =>
  CORNERS.flatMap((__, j): Array<readonly [number, number]> => {
    const differing = i ^ j;
    return j > i && (differing & (differing - 1)) === 0 ? [[i, j]] : [];
  }),
);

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

/**
 * The icon's edges after turning `turn` radians between x and the fourth axis. `calm` runs from 0
 * while turning to 1 at rest. At rest the two cubes coincide, and drawing both would lay every
 * stroke over its twin and wash out the difference between near and far, so the far cube fades
 * out and the near one is drawn alone: its near edges at full strength and its three back edges
 * faint, a crisp cube.
 */
export function crystalEdges(turn: number, calm: number): CrystalEdge[] {
  const cosTurn = Math.cos(turn);
  const sinTurn = Math.sin(turn);
  const corners = CORNERS.map(([x, y, z, w]) => {
    const turnedX = x * cosTurn - w * sinTurn;
    const turnedW = x * sinTurn + w * cosTurn;
    // The fourth axis is dropped, not put in perspective, which is what lets the two cubes
    // coincide at rest. It still tells near from far.
    const viewX = turnedX * COS_YAW - z * SIN_YAW;
    const turnedZ = turnedX * SIN_YAW + z * COS_YAW;
    const viewY = y * COS_TILT + turnedZ * SIN_TILT;
    const viewZ = -y * SIN_TILT + turnedZ * COS_TILT;
    const zoom = (SCALE * CAMERA) / (CAMERA - viewZ);
    // At rest there is one cube, so only ordinary depth is left to tell near from far.
    const depth = Math.min(
      1,
      Math.max(-1, FOURTH_DEPTH * turnedW * (1 - calm) + THIRD_DEPTH * viewZ),
    );
    return {
      x: round(CENTER_X + viewX * zoom, 2),
      y: round(CENTER_Y - viewY * zoom, 2),
      depth,
      opacity: FAR_OPACITY + (1 - FAR_OPACITY) * ((depth + 1) / 2) ** 1.2,
      // 0 for the one corner of the resting cube that is behind all the others.
      near: smoothstep(-0.75, -0.55, viewZ),
      // 1 for the corners of the cube that stays when the two have closed up, 0 for its twin's.
      kept: smoothstep(0.3, 0.45, turnedW),
    };
  });
  return EDGES.map(([from, to]) => {
    const a = corners[from]!;
    const b = corners[to]!;
    const firm = calm * Math.min(a.near, b.near);
    const shown = 1 - calm * (1 - Math.min(a.kept, b.kept));
    return {
      x1: a.x,
      y1: a.y,
      x2: b.x,
      y2: b.y,
      opacity1: round(shown * (a.opacity + firm * (1 - a.opacity)), 3),
      opacity2: round(shown * (b.opacity + firm * (1 - b.opacity)), 3),
      width: round(
        FAR_WIDTH + (NEAR_WIDTH - FAR_WIDTH) * smoothstep(-0.5, 0.3, (a.depth + b.depth) / 2),
        3,
      ),
    };
  });
}

export const CRYSTAL_REST_EDGES: readonly CrystalEdge[] = crystalEdges(0, 1);

/**
 * The rest pose as a standalone SVG whose opacity is the icon's shape. Most thread icons are
 * idle, so they are drawn as one element masked by this instead of a tree of edges each.
 */
export function crystalRestMarkup(): string {
  const size = CRYSTAL_VIEW_BOX;
  const drawn = CRYSTAL_REST_EDGES.filter((edge) => edge.opacity1 > 0 || edge.opacity2 > 0);
  const fades = drawn.map(
    (edge, i) =>
      `<linearGradient id="e${i}" gradientUnits="userSpaceOnUse" x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}">` +
      `<stop offset="0" stop-opacity="${edge.opacity1}"/><stop offset="1" stop-opacity="${edge.opacity2}"/></linearGradient>`,
  );
  const lines = drawn.map(
    (edge, i) =>
      `<line x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}" stroke="url(#e${i})" stroke-width="${edge.width}" stroke-linecap="round"/>`,
  );
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}"><defs>${fades.join('')}</defs>${lines.join('')}</svg>`;
}

/**
 * Every turning icon follows one clock, so they move together and one that leaves the screen
 * and comes back has not lost its place.
 */
function clockTurn(now: number): number {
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

/**
 * How far a stop has travelled `progress` of the way through it: it leaves at cruising speed and
 * arrives at a standstill. Given the time a steady deceleration needs, that is all it does; given
 * less, it speeds up in between.
 */
function settled(distance: number, duration: number, progress: number): number {
  const ease = progress * progress * (3 - 2 * progress);
  const carry = progress * (1 - progress) ** 2;
  return distance * ease + SPEED * duration * carry;
}

/** Where the icon is at `now`, and the motion to carry forward once a phase has run out. */
export function crystalPoseAt(
  motion: CrystalMotion,
  now: number,
): { turn: number; calm: number; motion: CrystalMotion } {
  switch (motion.phase) {
    case 'rest':
      return { turn: 0, calm: 1, motion };
    case 'turning':
      return { turn: clockTurn(now), calm: 0, motion };
    case 'joining': {
      const elapsed = now - motion.start;
      if (elapsed >= JOIN_MS) return { turn: clockTurn(now), calm: 0, motion: { phase: 'turning' } };
      return {
        turn: clockTurn(now) - motion.lead * (1 - elapsed / JOIN_MS) ** 2,
        calm: motion.calm * (1 - smoothstep(0, CALM_MS, elapsed)),
        motion,
      };
    }
    case 'settling': {
      const elapsed = now - motion.start;
      if (elapsed >= motion.duration) return { turn: 0, calm: 1, motion: { phase: 'rest' } };
      return {
        turn: motion.from + settled(motion.distance, motion.duration, elapsed / motion.duration),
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
 * Start or stop turning from wherever the icon is, and however firm its outline is by then.
 * Starting eases onto the shared clock; stopping coasts forward to the next rest pose.
 */
export function turnCrystal(motion: CrystalMotion, turning: boolean, now: number): CrystalMotion {
  const { turn, calm } = crystalPoseAt(motion, now);
  if (turning) {
    if (motion.phase === 'turning' || motion.phase === 'joining') return motion;
    // How far the clock is from this pose, taken from the range that eases in from between a
    // standstill and twice the cruising speed.
    const slowest = -(SPEED * JOIN_MS) / 2;
    const gap = clockTurn(now) - turn - slowest;
    const lead = slowest + (gap - Math.floor(gap / CRYSTAL_STEP) * CRYSTAL_STEP);
    return { phase: 'joining', start: now, lead, calm };
  }
  if (motion.phase === 'rest' || motion.phase === 'settling') return motion;
  const target = Math.ceil((turn + SETTLE_MIN) / CRYSTAL_STEP) * CRYSTAL_STEP;
  const distance = target - turn;
  return {
    phase: 'settling',
    start: now,
    from: turn,
    distance,
    duration: Math.min((2 * distance) / SPEED, SETTLE_MAX_MS),
    calm,
  };
}
