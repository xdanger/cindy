// Basis: the thread icon turns while its thread works and sits in one fixed pose otherwise, so a
//   list of idle threads shows identical icons and a start or stop never jumps.
// Coverage gap: new module; nothing covered the icon's poses or how it starts and stops turning.
// Minimal failing input: stop a crystal 1 ms after it starts. It must coast forward to a rest pose
//   without turning back, and must end exactly on the pose an idle icon draws.
// Hollow frame (2026-12-07): the icon is drawn as edges, not filled facets. At rest nothing is
//   filled and the outline is at full strength; minimal failing input: an idle icon whose outline
//   edges were as faint as their depth alone made them.
// Tier: unit (pure functions of time)
import { describe, expect, it } from 'vitest';
import {
  CRYSTAL_EDGE_COUNT,
  CRYSTAL_FACET_COUNT,
  CRYSTAL_REST_FRAME,
  CRYSTAL_STEP,
  crystalFrame,
  crystalPoseAt,
  crystalRestMarkup,
  restingCrystal,
  turnCrystal,
  type CrystalMotion,
} from './threadCrystal';

function sample(motion: CrystalMotion, from: number, to: number, stepMs = 10) {
  const yaws: number[] = [];
  const calms: number[] = [];
  let current = motion;
  for (let now = from; now <= to; now += stepMs) {
    const next = crystalPoseAt(current, now);
    current = next.motion;
    yaws.push(next.yaw);
    calms.push(next.calm);
  }
  return { yaws, calms, motion: current };
}

/** 0 when `yaw` is a rest pose, growing as it moves away from one. */
function offRest(yaw: number) {
  return Math.abs(Math.sin((yaw * Math.PI) / CRYSTAL_STEP));
}

describe('crystalFrame', () => {
  it('draws every edge and facet at every angle', () => {
    for (const yaw of [0, 0.2, 0.7, 2.1]) {
      const frame = crystalFrame(yaw, 0);
      expect(frame.edges).toHaveLength(CRYSTAL_EDGE_COUNT);
      expect(frame.facets).toHaveLength(CRYSTAL_FACET_COUNT);
      for (const edge of frame.edges) {
        for (const opacity of [edge.opacity1, edge.opacity2]) {
          expect(opacity).toBeGreaterThan(0.05);
          expect(opacity).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it('stays inside its 16-unit box at every angle', () => {
    for (let yaw = 0; yaw < CRYSTAL_STEP; yaw += CRYSTAL_STEP / 24) {
      for (const edge of crystalFrame(yaw, 0).edges) {
        // Half a stroke of room on every side, so the round line caps are not clipped.
        for (const value of [edge.x1, edge.y1, edge.x2, edge.y2]) {
          expect(value).toBeGreaterThanOrEqual(0.5);
          expect(value).toBeLessThanOrEqual(15.5);
        }
      }
    }
  });

  it('fades an edge toward its far end and thins the ones seen through the frame', () => {
    const { edges } = crystalFrame(0.4, 0);
    const widths = edges.map((edge) => edge.width);
    expect(Math.max(...widths)).toBeGreaterThan(Math.min(...widths));
    expect(edges.some((edge) => Math.abs(edge.opacity1 - edge.opacity2) > 0.2)).toBe(true);
    const strongest = Math.max(...edges.map((edge) => Math.max(edge.opacity1, edge.opacity2)));
    const faintest = Math.min(...edges.map((edge) => Math.min(edge.opacity1, edge.opacity2)));
    expect(strongest).toBeGreaterThan(0.85);
    expect(faintest).toBeLessThan(0.3);
  });

  it('is hollow with a full-strength outline at rest', () => {
    expect(CRYSTAL_REST_FRAME.facets.every((facet) => facet.opacity === 0)).toBe(true);
    const outline = CRYSTAL_REST_FRAME.edges.filter(
      (edge) => edge.opacity1 === 1 && edge.opacity2 === 1,
    );
    // The four edges from the top and bottom points to the left and right corners.
    expect(outline).toHaveLength(4);
    const turning = crystalFrame(0, 0);
    expect(turning.edges.filter((edge) => edge.opacity1 === 1 && edge.opacity2 === 1)).toHaveLength(0);
  });

  it('shows a sheen on the facets only while turning, strongest where one catches the light', () => {
    const sheen = (yaw: number) => Math.max(...crystalFrame(yaw, 0).facets.map((f) => f.opacity));
    const levels = Array.from({ length: 24 }, (_, i) => sheen((i / 24) * CRYSTAL_STEP));
    expect(Math.max(...levels)).toBeGreaterThan(0.15);
    expect(Math.max(...levels)).toBeLessThan(0.4);
    expect(Math.max(...levels) - Math.min(...levels)).toBeGreaterThan(0.1);
  });

  it('thins an edge once both facets beside it face away from the camera', () => {
    // Seen in perspective, an edge near the rim can be hidden while its facets still lean
    // toward the picture plane.
    for (let i = 0; i < 48; i++) {
      const frame = crystalFrame((i / 48) * CRYSTAL_STEP, 0);
      const widest = Math.max(...frame.edges.map((edge) => edge.width));
      const thinnest = Math.min(...frame.edges.map((edge) => edge.width));
      expect(widest).toBeCloseTo(0.95, 2);
      expect(thinnest).toBeCloseTo(0.75, 2);
    }
    // At this angle the edge from the back-right corner up to the top is behind the frame.
    expect(crystalFrame(0.7, 0).edges[7]!.width).toBeLessThan(0.8);
  });

  it('describes the rest pose as a standalone picture for idle icons', () => {
    const markup = crystalRestMarkup();
    expect(markup.match(/<line /g)).toHaveLength(CRYSTAL_EDGE_COUNT);
    expect(markup.match(/<linearGradient /g)).toHaveLength(CRYSTAL_EDGE_COUNT);
    expect(markup).not.toContain('polygon');
    const edge = CRYSTAL_REST_FRAME.edges[0]!;
    expect(markup).toContain(`x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}"`);
  });

  it('looks the same one step on', () => {
    const strengths = (yaw: number) =>
      crystalFrame(yaw, 0)
        .edges.map((edge) => edge.opacity1 + edge.opacity2)
        .sort();
    expect(strengths(0.3 + CRYSTAL_STEP)).toEqual(strengths(0.3));
  });

  it('does not pop as an edge passes behind the frame', () => {
    let previous = crystalFrame(0, 0).edges;
    for (let i = 1; i <= 360; i++) {
      const edges = crystalFrame((i / 360) * CRYSTAL_STEP, 0).edges;
      edges.forEach((edge, index) => {
        expect(Math.abs(edge.opacity1 - previous[index]!.opacity1)).toBeLessThan(0.08);
        expect(Math.abs(edge.width - previous[index]!.width)).toBeLessThan(0.05);
      });
      previous = edges;
    }
  });
});

describe('turning', () => {
  it('rests in the pose an idle icon draws', () => {
    const { yaw, calm, motion } = crystalPoseAt(restingCrystal(), 123_456);
    expect(motion.phase).toBe('rest');
    expect(crystalFrame(yaw, calm)).toEqual(CRYSTAL_REST_FRAME);
  });

  it('eases from rest onto the shared clock without turning back', () => {
    for (const start of [0, 333, 1_000, 1_777, 54_321]) {
      const joining = turnCrystal(restingCrystal(), true, start);
      const first = crystalPoseAt(joining, start);
      // Whichever turn it starts on, the pose is the resting one, outline still firm.
      expect(offRest(first.yaw)).toBeLessThan(1e-9);
      expect(first.calm).toBe(1);
      const { yaws, calms, motion } = sample(joining, start, start + 3_000);
      expect(motion.phase).toBe('turning');
      expect(calms.at(-1)).toBe(0);
      for (let i = 1; i < yaws.length; i++) {
        expect(yaws[i]!).toBeGreaterThanOrEqual(yaws[i - 1]! - 1e-12);
        expect(calms[i]!).toBeLessThanOrEqual(calms[i - 1]!);
      }
      // Once joined, two crystals started at different times are at the same angle.
      const other = sample(turnCrystal(restingCrystal(), true, start - 5_000), start - 5_000, start + 3_000);
      expect(yaws.at(-1)).toBeCloseTo(other.yaws.at(-1)!, 9);
    }
  });

  it('coasts forward to a rest pose when stopped, firming up the outline as it lands', () => {
    for (const stopAt of [1, 400, 2_133, 2_600, 9_999]) {
      const turning = sample(turnCrystal(restingCrystal(), true, 0), 0, stopAt, 1).motion;
      const settling = turnCrystal(turning, false, stopAt);
      expect(settling.phase).toBe('settling');
      const before = crystalPoseAt(turning, stopAt).yaw;
      const { yaws, calms, motion } = sample(settling, stopAt, stopAt + 7_000);
      expect(motion.phase).toBe('rest');
      expect(yaws[0]).toBeCloseTo(before, 9);
      // However short the coast, the outline starts as firm as it was at the stop.
      expect(calms[0]).toBeCloseTo(crystalPoseAt(turning, stopAt).calm, 9);
      const moving = yaws.indexOf(0);
      for (let i = 1; i < moving; i++) {
        expect(yaws[i]!).toBeGreaterThanOrEqual(yaws[i - 1]! - 1e-12);
        expect(calms[i]!).toBeGreaterThanOrEqual(calms[i - 1]!);
      }
      // The last moving frame is already next to a rest pose and nearly calm, so landing on it
      // does not jump.
      expect(offRest(yaws[moving - 1]!)).toBeLessThan(0.02);
      expect(calms[moving - 1]!).toBeGreaterThan(0.95);
    }
  });

  it('picks the turn back up when restarted mid-stop', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    const settling = turnCrystal(turning, false, 1_000);
    const midStop = crystalPoseAt(settling, 1_300).yaw;
    const rejoining = turnCrystal(settling, true, 1_300);
    expect(rejoining.phase).toBe('joining');
    const resumed = crystalPoseAt(rejoining, 1_300).yaw;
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
    if (landing.phase !== 'settling') throw new Error('expected a settling crystal');
    const late = 8_000 + landing.duration - 200;
    const before = crystalPoseAt(landing, late).calm;
    expect(before).toBeGreaterThan(0.2);
    expect(before).toBeLessThan(1);
    const rejoining = turnCrystal(landing, true, late);
    expect(crystalPoseAt(rejoining, late).calm).toBeCloseTo(before, 9);
    expect(crystalPoseAt(rejoining, late + 2_000).calm).toBe(0);
  });

  it('ignores a start while turning and a stop while resting', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    expect(turnCrystal(turning, true, 50)).toBe(turning);
    const resting = restingCrystal();
    expect(turnCrystal(resting, false, 50)).toBe(resting);
  });
});
