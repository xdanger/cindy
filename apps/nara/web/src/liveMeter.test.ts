import { describe, expect, it } from 'vitest';
import { METER_BARS, METER_FLOOR, meterLevels } from './liveMeter';

describe('meterLevels', () => {
  it('rests every bar on the floor before any speed is measured', () => {
    expect(meterLevels([])).toEqual(Array.from({ length: METER_BARS }, () => METER_FLOOR));
  });

  it('fills from the right, newest sample last', () => {
    expect(meterLevels([75, 100])).toEqual([METER_FLOOR, METER_FLOOR, METER_FLOOR, 0.5, 1]);
  });

  it('scales against the fastest speed it remembers, not only the bars on screen', () => {
    expect(meterLevels([200, 150, 150, 150, 150, 150])).toEqual([0.5, 0.5, 0.5, 0.5, 0.5]);
  });

  it('flattens anything at half the fastest speed or slower', () => {
    expect(meterLevels([100, 50, 20]).slice(-2)).toEqual([METER_FLOOR, METER_FLOOR]);
  });

  it('forgets a burst once it is far enough in the past', () => {
    const rates = [900, ...Array.from({ length: 24 }, () => 40)];
    expect(meterLevels(rates)).toEqual([1, 1, 1, 1, 1]);
  });
});
