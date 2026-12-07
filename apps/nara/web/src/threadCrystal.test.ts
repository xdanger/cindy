// Basis: the thread icon moves while its thread works and sits in one fixed pose otherwise, so a
//   list of idle threads shows identical icons and a start or stop never jumps.
// Coverage gap: new module; nothing covered the icon's poses or how it starts and stops turning.
// Minimal failing input: stop an icon 1 ms after it starts. It must coast forward to a rest pose
//   without turning back, and must end exactly on the pose an idle icon draws.
// Tesseract (2026-12-07): the icon is a four-dimensional cube seen down its fourth axis. At rest
//   its two cubic ends coincide, so it must draw as one plain cube; minimal failing input: a rest
//   pose in which the second cube showed beside the first.
// Tier: unit (pure functions of time)
import { describe, expect, it } from 'vitest';
import {
  CRYSTAL_EDGE_COUNT,
  CRYSTAL_REST_EDGES,
  CRYSTAL_STEP,
  crystalEdges,
  crystalPoseAt,
  crystalRestMarkup,
  restingCrystal,
  turnCrystal,
  type CrystalEdge,
  type CrystalMotion,
} from './threadCrystal';

function sample(motion: CrystalMotion, from: number, to: number, stepMs = 10) {
  const turns: number[] = [];
  const calms: number[] = [];
  let current = motion;
  for (let now = from; now <= to; now += stepMs) {
    const next = crystalPoseAt(current, now);
    current = next.motion;
    turns.push(next.turn);
    calms.push(next.calm);
  }
  return { turns, calms, motion: current };
}

/** 0 when `turn` is a rest pose, growing as it moves away from one. */
function offRest(turn: number) {
  return Math.abs(Math.sin((turn * Math.PI) / CRYSTAL_STEP));
}

const length = (edge: CrystalEdge) => Math.hypot(edge.x2 - edge.x1, edge.y2 - edge.y1);

/** Where the edges are, whichever way round each is drawn and whichever order they come in. */
function placement(edges: readonly CrystalEdge[]) {
  return edges
    .map((edge) =>
      [`${edge.x1},${edge.y1}`, `${edge.x2},${edge.y2}`].sort().join(' '),
    )
    .sort();
}

describe('crystalEdges', () => {
  it('draws all thirty-two edges at every angle', () => {
    for (const turn of [0, 0.2, 0.7, 2.1]) {
      const edges = crystalEdges(turn, 0);
      expect(edges).toHaveLength(CRYSTAL_EDGE_COUNT);
      for (const edge of edges) {
        for (const opacity of [edge.opacity1, edge.opacity2]) {
          expect(opacity).toBeGreaterThan(0.05);
          expect(opacity).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('is one plain cube at rest', () => {
    // The eight edges along the fourth axis have no length, and the other twenty-four lie on
    // top of each other in pairs: the twelve edges of a cube.
    const flat = CRYSTAL_REST_EDGES.filter((edge) => length(edge) === 0);
    const long = CRYSTAL_REST_EDGES.filter((edge) => length(edge) > 0);
    expect(flat).toHaveLength(8);
    expect(long).toHaveLength(24);
    expect(new Set(placement(long)).size).toBe(12);
    // Only one of each pair is drawn, or the strokes would stack and every edge read stronger
    // than it is meant to.
    const drawn = CRYSTAL_REST_EDGES.filter((edge) => edge.opacity1 > 0 || edge.opacity2 > 0);
    expect(drawn).toHaveLength(12);
    expect(new Set(placement(drawn)).size).toBe(12);
    expect(drawn.every((edge) => length(edge) > 0)).toBe(true);
    const hidden = CRYSTAL_REST_EDGES.filter((edge) => !drawn.includes(edge));
    expect(hidden.every((edge) => edge.opacity1 === 0 && edge.opacity2 === 0)).toBe(true);
  });

  it('draws the resting cube crisply: nine edges at full strength, the three behind it faint', () => {
    const drawn = CRYSTAL_REST_EDGES.filter((edge) => edge.opacity1 > 0 || edge.opacity2 > 0);
    const full = drawn.filter((edge) => edge.opacity1 === 1 && edge.opacity2 === 1);
    // Each back edge runs from the far corner, where it is faintest, toward the middle of the
    // cube, and never gets near full strength.
    const faint = drawn.filter(
      (edge) =>
        Math.min(edge.opacity1, edge.opacity2) < 0.4 && Math.max(edge.opacity1, edge.opacity2) < 0.6,
    );
    expect(full).toHaveLength(9);
    expect(faint).toHaveLength(3);
    // The three faint ones meet at the corner behind all the others.
    const corners = faint.flatMap((edge) => [`${edge.x1},${edge.y1}`, `${edge.x2},${edge.y2}`]);
    expect(corners.filter((corner) => corners.filter((other) => other === corner).length === 3)).toHaveLength(3);
    // Without the firming a resting icon gets, depth alone leaves most of them short of full.
    const loose = crystalEdges(0, 0);
    expect(loose.filter((edge) => edge.opacity1 === 1 && edge.opacity2 === 1).length).toBeLessThan(4);
  });

  it('brings the second cube in smoothly as the icon lets go of its rest pose', () => {
    let previous = crystalEdges(0.05, 1);
    for (let i = 1; i <= 100; i++) {
      const edges = crystalEdges(0.05, 1 - i / 100);
      edges.forEach((edge, index) => {
        expect(Math.abs(edge.opacity1 - previous[index]!.opacity1)).toBeLessThan(0.03);
      });
      previous = edges;
    }
  });

  it('opens into two cubes mid-turn and closes into one again a quarter turn on', () => {
    // On the way, every one of the thirty-two edges is somewhere of its own.
    const opening = crystalEdges(CRYSTAL_STEP / 3, 0);
    expect(opening.filter((edge) => length(edge) === 0)).toHaveLength(0);
    expect(new Set(placement(opening)).size).toBe(CRYSTAL_EDGE_COUNT);
    // Halfway, the two cubes stand side by side sharing a face: twenty edges, twelve of them
    // doubled.
    const open = crystalEdges(CRYSTAL_STEP / 2, 0);
    expect(open.filter((edge) => length(edge) === 0)).toHaveLength(0);
    expect(new Set(placement(open)).size).toBe(20);
    const width = (edges: readonly CrystalEdge[]) =>
      Math.max(...edges.flatMap((edge) => [edge.x1, edge.x2])) -
      Math.min(...edges.flatMap((edge) => [edge.x1, edge.x2]));
    expect(width(open)).toBeGreaterThan(width(CRYSTAL_REST_EDGES) * 1.15);
    expect(placement(crystalEdges(CRYSTAL_STEP, 0))).toEqual(placement(crystalEdges(0, 0)));
    expect(placement(crystalEdges(0.3 + CRYSTAL_STEP, 0))).toEqual(placement(crystalEdges(0.3, 0)));
  });

  it('stays inside its 16-unit box at every angle', () => {
    for (let turn = 0; turn < CRYSTAL_STEP; turn += CRYSTAL_STEP / 48) {
      for (const edge of crystalEdges(turn, 0)) {
        // Half a stroke of room on every side, so the round line caps are not clipped.
        for (const value of [edge.x1, edge.y1, edge.x2, edge.y2]) {
          expect(value).toBeGreaterThanOrEqual(0.5);
          expect(value).toBeLessThanOrEqual(15.5);
        }
      }
    }
  });

  it('fades an edge toward its far end and thins the far ones', () => {
    const edges = crystalEdges(0.6, 0);
    const widths = edges.map((edge) => edge.width);
    expect(Math.max(...widths)).toBeCloseTo(0.95, 2);
    expect(Math.min(...widths)).toBeCloseTo(0.75, 2);
    expect(edges.some((edge) => Math.abs(edge.opacity1 - edge.opacity2) > 0.2)).toBe(true);
    const strongest = Math.max(...edges.map((edge) => Math.max(edge.opacity1, edge.opacity2)));
    const faintest = Math.min(...edges.map((edge) => Math.min(edge.opacity1, edge.opacity2)));
    expect(strongest).toBeGreaterThan(0.85);
    expect(faintest).toBeLessThan(0.3);
  });

  it('never pops: every edge changes a little at a time through the turn', () => {
    let previous = crystalEdges(0, 0);
    for (let i = 1; i <= 360; i++) {
      const edges = crystalEdges((i / 360) * CRYSTAL_STEP, 0);
      edges.forEach((edge, index) => {
        expect(Math.abs(edge.opacity1 - previous[index]!.opacity1)).toBeLessThan(0.02);
        expect(Math.abs(edge.width - previous[index]!.width)).toBeLessThan(0.02);
        expect(Math.abs(edge.x1 - previous[index]!.x1)).toBeLessThan(0.1);
      });
      previous = edges;
    }
  });

  it('describes the rest pose as a standalone picture for idle icons', () => {
    const markup = crystalRestMarkup();
    // Just the cube: the edges that are not drawn at rest are left out.
    expect(markup.match(/<line /g)).toHaveLength(12);
    expect(markup.match(/<linearGradient /g)).toHaveLength(12);
    const edge = CRYSTAL_REST_EDGES.find((candidate) => candidate.opacity1 > 0)!;
    expect(markup).toContain(`x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}"`);
  });
});

describe('turning', () => {
  it('rests in the pose an idle icon draws', () => {
    const { turn, calm, motion } = crystalPoseAt(restingCrystal(), 123_456);
    expect(motion.phase).toBe('rest');
    expect(crystalEdges(turn, calm)).toEqual(CRYSTAL_REST_EDGES);
  });

  it('eases from rest onto the shared clock without turning back', () => {
    for (const start of [0, 333, 1_000, 1_777, 54_321]) {
      const joining = turnCrystal(restingCrystal(), true, start);
      const first = crystalPoseAt(joining, start);
      // Whichever turn it starts on, the pose is the resting one, outline still firm.
      expect(offRest(first.turn)).toBeLessThan(1e-9);
      expect(first.calm).toBe(1);
      const { turns, calms, motion } = sample(joining, start, start + 3_500);
      expect(motion.phase).toBe('turning');
      expect(calms.at(-1)).toBe(0);
      for (let i = 1; i < turns.length; i++) {
        expect(turns[i]!).toBeGreaterThanOrEqual(turns[i - 1]! - 1e-12);
        expect(calms[i]!).toBeLessThanOrEqual(calms[i - 1]!);
      }
      // Once joined, two icons started at different times are at the same angle.
      const other = sample(turnCrystal(restingCrystal(), true, start - 5_000), start - 5_000, start + 3_500);
      expect(turns.at(-1)).toBeCloseTo(other.turns.at(-1)!, 9);
    }
  });

  it('coasts forward to a rest pose when stopped, firming up the outline as it lands', () => {
    for (const stopAt of [1, 400, 2_133, 2_600, 3_300, 9_999]) {
      const turning = sample(turnCrystal(restingCrystal(), true, 0), 0, stopAt, 1).motion;
      const settling = turnCrystal(turning, false, stopAt);
      if (settling.phase !== 'settling') throw new Error('expected a settling icon');
      // However far the next rest pose is, the coast is over in a couple of seconds.
      expect(settling.duration).toBeLessThanOrEqual(2_400);
      const before = crystalPoseAt(turning, stopAt);
      const { turns, calms, motion } = sample(settling, stopAt, stopAt + 3_000);
      expect(motion.phase).toBe('rest');
      expect(turns[0]).toBeCloseTo(before.turn, 9);
      // However short the coast, the outline starts as firm as it was at the stop.
      expect(calms[0]).toBeCloseTo(before.calm, 9);
      const moving = turns.indexOf(0);
      for (let i = 1; i < moving; i++) {
        expect(turns[i]!).toBeGreaterThanOrEqual(turns[i - 1]! - 1e-12);
        expect(calms[i]!).toBeGreaterThanOrEqual(calms[i - 1]! - 1e-12);
      }
      // The last moving frame is already next to a rest pose and nearly calm, so landing on it
      // does not jump.
      expect(offRest(turns[moving - 1]!)).toBeLessThan(0.02);
      expect(calms[moving - 1]!).toBeGreaterThan(0.95);
    }
  });

  it('leaves a stop at the speed it was turning at', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    const speedBefore = crystalPoseAt(turning, 5_001).turn - crystalPoseAt(turning, 5_000).turn;
    for (const stopAt of [5_000, 5_700, 6_400, 7_900]) {
      const settling = turnCrystal(turning, false, stopAt);
      const speedAfter = crystalPoseAt(settling, stopAt + 1).turn - crystalPoseAt(settling, stopAt).turn;
      expect(speedAfter / speedBefore).toBeGreaterThan(0.97);
      expect(speedAfter / speedBefore).toBeLessThan(1.03);
    }
  });

  it('picks the turn back up when restarted mid-stop', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    const settling = turnCrystal(turning, false, 1_000);
    const midStop = crystalPoseAt(settling, 1_300).turn;
    const rejoining = turnCrystal(settling, true, 1_300);
    expect(rejoining.phase).toBe('joining');
    const resumed = crystalPoseAt(rejoining, 1_300).turn;
    // Same pose as where the stop had got to, possibly a whole number of steps away.
    expect(offRest(resumed - midStop)).toBeLessThan(1e-9);
  });

  it('keeps the outline as firm as it was when a start or stop is cut short', () => {
    // Stopped 1 ms after starting: the outline has not let go yet, and must not drop out.
    const joining = turnCrystal(restingCrystal(), true, 5_000);
    const settling = turnCrystal(joining, false, 5_001);
    expect(crystalPoseAt(settling, 5_001).calm).toBeCloseTo(crystalPoseAt(joining, 5_001).calm, 9);
    expect(crystalPoseAt(settling, 5_001).calm).toBeGreaterThan(0.99);
    // Restarted while landing: the outline is partly firm, and lets go from there.
    const landing = turnCrystal({ phase: 'turning' }, false, 8_000);
    if (landing.phase !== 'settling') throw new Error('expected a settling icon');
    const late = 8_000 + landing.duration - 200;
    const before = crystalPoseAt(landing, late).calm;
    expect(before).toBeGreaterThan(0.2);
    expect(before).toBeLessThan(1);
    const rejoining = turnCrystal(landing, true, late);
    expect(crystalPoseAt(rejoining, late).calm).toBeCloseTo(before, 9);
    expect(crystalPoseAt(rejoining, late + 3_100).calm).toBe(0);
  });

  it('ignores a start while turning and a stop while resting', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    expect(turnCrystal(turning, true, 50)).toBe(turning);
    const resting = restingCrystal();
    expect(turnCrystal(resting, false, 50)).toBe(resting);
  });
});
