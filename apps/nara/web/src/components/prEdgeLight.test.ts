import { describe, expect, it } from 'vitest';
import { edgeOrbitLapFractionNearest } from './prEdgeLight';

describe('edgeOrbitLapFractionNearest', () => {
  const width = 236;
  const height = 54;

  it('starts the lap at the top-left corner', () => {
    expect(edgeOrbitLapFractionNearest(0, 0, width, height)).toBe(0);
  });

  it('places a pointer near the top edge along the first long side', () => {
    expect(edgeOrbitLapFractionNearest(118, 5, width, height)).toBeCloseTo(0.2035, 4);
  });

  it('places a pointer near the right edge on the first short side', () => {
    expect(edgeOrbitLapFractionNearest(232, 27, width, height)).toBeCloseTo(0.4535, 4);
  });

  it('places a pointer near the bottom edge on the returning long side', () => {
    expect(edgeOrbitLapFractionNearest(59, 50, width, height)).toBeCloseTo(0.5 + 0.407 * 0.75, 4);
  });

  it('places a pointer near the left edge on the closing short side', () => {
    expect(edgeOrbitLapFractionNearest(3, 27, width, height)).toBeCloseTo(0.9535, 4);
  });

  it('keeps a pointer outside the card on the lap', () => {
    const fraction = edgeOrbitLapFractionNearest(400, -20, width, height);
    expect(fraction).toBeGreaterThanOrEqual(0);
    expect(fraction).toBeLessThan(1);
  });

  it('falls back to the start for a card with no size', () => {
    expect(edgeOrbitLapFractionNearest(10, 10, 0, 0)).toBe(0);
  });
});
