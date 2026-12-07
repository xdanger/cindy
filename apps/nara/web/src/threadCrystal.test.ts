// Basis: the thread icon turns while its thread works and sits in one fixed pose otherwise, so a
//   list of idle threads shows identical icons and a start or stop never jumps.
// Coverage gap: new module; nothing covered the icon's poses or how it starts and stops turning.
// Minimal failing input: stop a crystal 1 ms after it starts. It must coast forward to a rest pose
//   without turning back, and must end exactly on the pose an idle icon draws.
// Tier: unit (pure functions of time)
import { describe, expect, it } from 'vitest';
import {
  CRYSTAL_FACE_COUNT,
  CRYSTAL_REST_FACES,
  CRYSTAL_STEP,
  crystalFaces,
  crystalYawAt,
  restingCrystal,
  turnCrystal,
  type CrystalMotion,
} from './threadCrystal';

function sample(motion: CrystalMotion, from: number, to: number, stepMs = 10) {
  const yaws: number[] = [];
  let current = motion;
  for (let now = from; now <= to; now += stepMs) {
    const next = crystalYawAt(current, now);
    current = next.motion;
    yaws.push(next.yaw);
  }
  return { yaws, motion: current };
}

describe('crystalFaces', () => {
  it('draws every facet, hiding the ones turned away', () => {
    for (const yaw of [0, 0.2, 0.7, 2.1]) {
      const faces = crystalFaces(yaw);
      expect(faces).toHaveLength(CRYSTAL_FACE_COUNT);
      const shown = faces.filter((face) => face.opacity > 0);
      expect(shown.length).toBeGreaterThanOrEqual(4);
      expect(shown.length).toBeLessThan(CRYSTAL_FACE_COUNT);
      for (const face of shown) {
        expect(face.opacity).toBeGreaterThanOrEqual(0.28);
        expect(face.opacity).toBeLessThanOrEqual(1);
      }
    }
  });

  it('stays inside its 16-unit box at every angle', () => {
    for (let yaw = 0; yaw < CRYSTAL_STEP; yaw += CRYSTAL_STEP / 24) {
      for (const face of crystalFaces(yaw)) {
        if (face.opacity === 0) continue;
        for (const value of face.points.split(/[ ,]/).map(Number)) {
          expect(value).toBeGreaterThanOrEqual(0.5);
          expect(value).toBeLessThanOrEqual(15.5);
        }
      }
    }
  });

  it('looks the same one step on, with the facets one place along', () => {
    const lit = (yaw: number) =>
      crystalFaces(yaw)
        .filter((face) => face.opacity > 0)
        .map((face) => face.opacity)
        .sort();
    expect(lit(CRYSTAL_STEP)).toEqual(lit(0));
    expect(lit(0.3 + CRYSTAL_STEP)).toEqual(lit(0.3));
  });

  it('lights the facets differently as it turns', () => {
    const brightest = (yaw: number) => Math.max(...crystalFaces(yaw).map((face) => face.opacity));
    const levels = Array.from({ length: 12 }, (_, i) => brightest((i / 12) * CRYSTAL_STEP));
    expect(Math.max(...levels) - Math.min(...levels)).toBeGreaterThan(0.1);
  });
});

describe('turning', () => {
  it('rests in the pose an idle icon draws', () => {
    const { yaw, motion } = crystalYawAt(restingCrystal(), 123_456);
    expect(motion.phase).toBe('rest');
    expect(crystalFaces(yaw)).toEqual(CRYSTAL_REST_FACES);
  });

  it('eases from rest onto the shared clock without turning back', () => {
    for (const start of [0, 333, 1_000, 1_777, 54_321]) {
      const joining = turnCrystal(restingCrystal(), true, start);
      const first = crystalYawAt(joining, start).yaw;
      // Whichever turn it starts on, the pose is the resting one.
      expect(Math.abs(Math.sin((first * Math.PI) / CRYSTAL_STEP))).toBeLessThan(1e-9);
      const { yaws, motion } = sample(joining, start, start + 2_500);
      expect(motion.phase).toBe('turning');
      for (let i = 1; i < yaws.length; i++) expect(yaws[i]!).toBeGreaterThanOrEqual(yaws[i - 1]! - 1e-12);
      // Once joined, two crystals started at different times are at the same angle.
      const other = sample(turnCrystal(restingCrystal(), true, start - 5_000), start - 5_000, start + 2_500);
      expect(yaws.at(-1)).toBeCloseTo(other.yaws.at(-1)!, 9);
    }
  });

  it('coasts forward to a rest pose when stopped', () => {
    for (const stopAt of [1, 400, 2_600, 9_999]) {
      const turning = sample(turnCrystal(restingCrystal(), true, 0), 0, stopAt, 1).motion;
      const settling = turnCrystal(turning, false, stopAt);
      expect(settling.phase).toBe('settling');
      const before = crystalYawAt(turning, stopAt).yaw;
      const { yaws, motion } = sample(settling, stopAt, stopAt + 5_000);
      expect(motion.phase).toBe('rest');
      expect(yaws[0]).toBeCloseTo(before, 9);
      const settled = yaws.slice(0, yaws.indexOf(0));
      for (let i = 1; i < settled.length; i++) {
        expect(settled[i]!).toBeGreaterThanOrEqual(settled[i - 1]! - 1e-12);
      }
      // The last moving frame is already next to a rest pose, so landing on it does not jump.
      const last = settled.at(-1)!;
      expect(Math.abs(Math.sin((last * Math.PI) / CRYSTAL_STEP))).toBeLessThan(0.02);
    }
  });

  it('picks the turn back up when restarted mid-stop', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    const settling = turnCrystal(turning, false, 1_000);
    const midStop = crystalYawAt(settling, 1_300).yaw;
    const rejoining = turnCrystal(settling, true, 1_300);
    expect(rejoining.phase).toBe('joining');
    const resumed = crystalYawAt(rejoining, 1_300).yaw;
    // Same pose as where the stop had got to, possibly a whole number of steps away.
    expect(Math.abs(Math.sin(((resumed - midStop) * Math.PI) / CRYSTAL_STEP))).toBeLessThan(1e-9);
  });

  it('ignores a start while turning and a stop while resting', () => {
    const turning: CrystalMotion = { phase: 'turning' };
    expect(turnCrystal(turning, true, 50)).toBe(turning);
    const resting = restingCrystal();
    expect(turnCrystal(resting, false, 50)).toBe(resting);
  });
});
