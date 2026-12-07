/**
 * The thread icon: a six-sided bipyramid crystal that turns about its vertical axis under a fixed
 * light while its thread is working. The outline barely changes as it turns, so the motion reads
 * as light sliding across the facets, not as a spinner.
 */

const TAU = Math.PI * 2;
const FOLD = 6;

/** Poses this far apart look identical, so any multiple of it is a rest pose. */
export const CRYSTAL_STEP = TAU / FOLD;
export const CRYSTAL_FACE_COUNT = FOLD * 2;
export const CRYSTAL_VIEW_BOX = 16;

/** One facet passes the light every two seconds. */
const STEP_MS = 2000;
const SPEED = CRYSTAL_STEP / STEP_MS;
const JOIN_MS = STEP_MS;
/** Settling always travels at least this far, so a stop never looks like a snap. */
const SETTLE_MIN = CRYSTAL_STEP / 6;

const RADIUS = 0.8;
const TILT = 0.3;
const CAMERA = 4;
const SCALE = 7.3;
const CENTER_X = 8;
const CENTER_Y = 8.5;
const COS_TILT = Math.cos(TILT);
const SIN_TILT = Math.sin(TILT);

type Vec = readonly [number, number, number];

function unit(v: Vec): Vec {
  const length = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / length, v[1] / length, v[2] / length];
}

/** From the upper left, a little toward the viewer. */
const LIGHT = unit([-0.65, 0.7, 0.55]);
/** Halfway between the light and the viewer: a facet facing this way glints. */
const GLINT = unit([LIGHT[0], LIGHT[1], LIGHT[2] + 1]);

const VERTICES: Vec[] = [
  ...Array.from({ length: FOLD }, (_, i): Vec => {
    const angle = (i / FOLD) * TAU;
    return [Math.sin(angle) * RADIUS, 0, Math.cos(angle) * RADIUS];
  }),
  [0, 1, 0],
  [0, -1, 0],
];

/** Wound so a facet turned toward the viewer projects clockwise on screen. */
const FACES: ReadonlyArray<readonly [number, number, number]> = Array.from(
  { length: FOLD },
  (_, i) => {
    const next = (i + 1) % FOLD;
    return [
      [i, next, FOLD],
      [next, i, FOLD + 1],
    ] as const;
  },
).flat();

export interface CrystalFace {
  /** `points` for an SVG polygon in a 16-unit box. */
  points: string;
  /** How strongly the facet shows; 0 when it faces away. */
  opacity: number;
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function crystalFaces(yaw: number): CrystalFace[] {
  const cosYaw = Math.cos(yaw);
  const sinYaw = Math.sin(yaw);
  const world = VERTICES.map(([x, y, z]): Vec => {
    const turnedX = x * cosYaw + z * sinYaw;
    const turnedZ = -x * sinYaw + z * cosYaw;
    return [turnedX, y * COS_TILT - turnedZ * SIN_TILT, y * SIN_TILT + turnedZ * COS_TILT];
  });
  const screen = world.map(([x, y, z]) => {
    const zoom = (SCALE * CAMERA) / (CAMERA - z);
    return [CENTER_X + x * zoom, CENTER_Y - y * zoom] as const;
  });
  return FACES.map(([ia, ib, ic]) => {
    const a = screen[ia]!;
    const b = screen[ib]!;
    const c = screen[ic]!;
    const points = `${round(a[0], 2)},${round(a[1], 2)} ${round(b[0], 2)},${round(b[1], 2)} ${round(c[0], 2)},${round(c[1], 2)}`;
    const winding = (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
    if (winding >= 0) return { points, opacity: 0 };
    const wa = world[ia]!;
    const wb = world[ib]!;
    const wc = world[ic]!;
    const normal = unit([
      (wb[1] - wa[1]) * (wc[2] - wa[2]) - (wb[2] - wa[2]) * (wc[1] - wa[1]),
      (wb[2] - wa[2]) * (wc[0] - wa[0]) - (wb[0] - wa[0]) * (wc[2] - wa[2]),
      (wb[0] - wa[0]) * (wc[1] - wa[1]) - (wb[1] - wa[1]) * (wc[0] - wa[0]),
    ]);
    const facing = normal[0] * LIGHT[0] + normal[1] * LIGHT[1] + normal[2] * LIGHT[2];
    const glint = Math.max(0, normal[0] * GLINT[0] + normal[1] * GLINT[1] + normal[2] * GLINT[2]);
    // Facets in shade keep some of the light, so the lower half still reads as facets.
    const opacity = 0.28 + 0.56 * ((facing + 1) / 2) ** 1.7 + 0.6 * glint ** 30;
    return { points, opacity: round(Math.min(1, opacity), 3) };
  });
}

export const CRYSTAL_REST_FACES: readonly CrystalFace[] = crystalFaces(0);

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
  | { phase: 'joining'; start: number; lead: number }
  | { phase: 'settling'; start: number; from: number; distance: number; duration: number };

export function restingCrystal(): CrystalMotion {
  return { phase: 'rest' };
}

/** Where the crystal is at `now`, and the motion to carry forward once a phase has run out. */
export function crystalYawAt(motion: CrystalMotion, now: number): { yaw: number; motion: CrystalMotion } {
  switch (motion.phase) {
    case 'rest':
      return { yaw: 0, motion };
    case 'turning':
      return { yaw: clockYaw(now), motion };
    case 'joining': {
      const progress = (now - motion.start) / JOIN_MS;
      if (progress >= 1) return { yaw: clockYaw(now), motion: { phase: 'turning' } };
      return { yaw: clockYaw(now) - motion.lead * (1 - progress) ** 2, motion };
    }
    case 'settling': {
      const progress = (now - motion.start) / motion.duration;
      if (progress >= 1) return { yaw: 0, motion: { phase: 'rest' } };
      return { yaw: motion.from + motion.distance * (1 - (1 - progress) ** 2), motion };
    }
  }
}

/**
 * Start or stop turning from wherever the crystal is. Starting eases onto the shared clock;
 * stopping coasts forward to the next rest pose at a steady deceleration.
 */
export function turnCrystal(motion: CrystalMotion, turning: boolean, now: number): CrystalMotion {
  const { yaw } = crystalYawAt(motion, now);
  if (turning) {
    if (motion.phase === 'turning' || motion.phase === 'joining') return motion;
    // How far the clock is from this pose, taken from the range that eases in from between a
    // standstill and twice the cruising speed.
    const slowest = -(SPEED * JOIN_MS) / 2;
    const gap = clockYaw(now) - yaw - slowest;
    const lead = slowest + (gap - Math.floor(gap / CRYSTAL_STEP) * CRYSTAL_STEP);
    return { phase: 'joining', start: now, lead };
  }
  if (motion.phase === 'rest' || motion.phase === 'settling') return motion;
  const target = Math.ceil((yaw + SETTLE_MIN) / CRYSTAL_STEP) * CRYSTAL_STEP;
  const distance = target - yaw;
  return { phase: 'settling', start: now, from: yaw, distance, duration: (2 * distance) / SPEED };
}
