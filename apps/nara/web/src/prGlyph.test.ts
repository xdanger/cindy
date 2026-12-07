import { describe, expect, it } from 'vitest';
import type { PrStatusKind } from '@cindy/maker-shared';
import {
  PR_GLYPH_REST_YAW,
  PR_GLYPH_VIEW_BOX,
  prGlyphPoseAt,
  prGlyphStrokes,
  stillPrGlyph,
  swayPrGlyph,
  swayingPrGlyph,
} from './prGlyph';

const STATES = ['open', 'draft', 'merged', 'closed'] as const;
const REACH = 0.46;

function corners(points: string) {
  return points.split(' ').map((pair) => pair.split(',').map(Number));
}

describe('prGlyphStrokes', () => {
  it('draws two nodes and the branches between them for every state', () => {
    expect(STATES.map((state) => prGlyphStrokes(state).length)).toEqual([4, 5, 4, 6]);
    for (const state of STATES) {
      const strokes = prGlyphStrokes(state);
      expect(corners(strokes[0]!.points)).toHaveLength(19);
      expect(corners(strokes.at(-1)!.points)).toHaveLength(19);
    }
  });

  it('stays inside its box at both ends of the sway', () => {
    for (const state of STATES) {
      for (const yaw of [PR_GLYPH_REST_YAW - REACH, PR_GLYPH_REST_YAW, PR_GLYPH_REST_YAW + REACH]) {
        for (const stroke of prGlyphStrokes(state, yaw)) {
          for (const [x, y] of corners(stroke.points)) {
            expect(x).toBeGreaterThanOrEqual(0);
            expect(x).toBeLessThanOrEqual(PR_GLYPH_VIEW_BOX);
            expect(y).toBeGreaterThanOrEqual(0);
            expect(y).toBeLessThanOrEqual(PR_GLYPH_VIEW_BOX);
          }
        }
      }
    }
  });

  it('fades the far node and keeps the near one solid', () => {
    for (const state of STATES) {
      const strokes = prGlyphStrokes(state);
      const source = strokes[0]!;
      const target = strokes.at(-1)!;
      expect(source.opacity2).toBeLessThan(0.6);
      expect(target.opacity1).toBeGreaterThan(0.6);
      for (const stroke of strokes) expect(stroke.opacity1).toBeLessThanOrEqual(stroke.opacity2);
    }
  });

  it('draws an open request for a state it does not know', () => {
    for (const unknown of ['queued', 'constructor'] as unknown as PrStatusKind[]) {
      expect(prGlyphStrokes(unknown)).toEqual(prGlyphStrokes('open'));
      expect(prGlyphStrokes(unknown, 0)).toEqual(prGlyphStrokes('open', 0));
    }
  });

  it('keeps one copy of each rest pose', () => {
    for (const state of STATES) expect(prGlyphStrokes(state)).toBe(prGlyphStrokes(state));
  });

  it('turns with the yaw it is given', () => {
    const rest = prGlyphStrokes('merged');
    const turned = prGlyphStrokes('merged', PR_GLYPH_REST_YAW + REACH);
    expect(turned.map((stroke) => stroke.points)).not.toEqual(rest.map((stroke) => stroke.points));
    expect(prGlyphStrokes('merged', PR_GLYPH_REST_YAW)).toEqual(rest);
  });
});

describe('the sway', () => {
  it('rests on the idle pose until it is asked to sway', () => {
    expect(prGlyphPoseAt(stillPrGlyph(), 1234)).toEqual({ yaw: PR_GLYPH_REST_YAW, still: true });
  });

  it('eases away from the rest pose instead of jumping', () => {
    const start = 750;
    const motion = swayPrGlyph(stillPrGlyph(), true, start);
    expect(prGlyphPoseAt(motion, start).yaw).toBe(PR_GLYPH_REST_YAW);
    expect(Math.abs(prGlyphPoseAt(motion, start + 30).yaw - PR_GLYPH_REST_YAW)).toBeLessThan(0.02);
    expect(prGlyphPoseAt(motion, start + 3000).yaw).toBeCloseTo(PR_GLYPH_REST_YAW + REACH, 5);
  });

  it('never swings past its reach', () => {
    const motion = swayingPrGlyph();
    for (let now = 0; now < 6000; now += 50) {
      const { yaw, still } = prGlyphPoseAt(motion, now);
      expect(still).toBe(false);
      expect(Math.abs(yaw - PR_GLYPH_REST_YAW)).toBeLessThanOrEqual(REACH + 1e-9);
    }
    expect(prGlyphPoseAt(motion, 750).yaw).toBeCloseTo(PR_GLYPH_REST_YAW + REACH, 5);
    expect(prGlyphPoseAt(motion, 2250).yaw).toBeCloseTo(PR_GLYPH_REST_YAW - REACH, 5);
  });

  it('eases back from wherever it stopped and ends on the idle pose', () => {
    const started = swayPrGlyph(stillPrGlyph(), true, 700);
    const stopAt = 900;
    const before = prGlyphPoseAt(started, stopAt).yaw;
    const stopped = swayPrGlyph(started, false, stopAt);
    expect(prGlyphPoseAt(stopped, stopAt).yaw).toBe(before);
    expect(prGlyphPoseAt(stopped, stopAt + 100).still).toBe(false);
    expect(prGlyphPoseAt(stopped, stopAt + 200)).toEqual({ yaw: PR_GLYPH_REST_YAW, still: true });
  });

  it('picks the sway back up without a jump when it restarts mid-stop', () => {
    const stopped = swayPrGlyph(swayingPrGlyph(), false, 5000);
    const restartAt = 5300;
    const before = prGlyphPoseAt(stopped, restartAt).yaw;
    const restarted = swayPrGlyph(stopped, true, restartAt);
    expect(prGlyphPoseAt(restarted, restartAt).yaw).toBe(before);
    expect(prGlyphPoseAt(restarted, restartAt + 300).still).toBe(false);
    expect(swayPrGlyph(restarted, true, restartAt + 10)).toBe(restarted);
  });
});
