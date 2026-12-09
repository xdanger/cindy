import { describe, expect, it } from 'vitest';
import { METER_BARS, METER_FLOOR, meterLevels, pushMeterSample, type MeterSample } from './liveMeter';

const sample = (at: number, rate: number): MeterSample => ({ at, rate });

describe('liveMeter', () => {
  it('rests every bar on the floor before any speed is measured', () => {
    expect(meterLevels([])).toEqual(Array.from({ length: METER_BARS }, () => METER_FLOOR));
  });

  it('fills from the right, newest sample last', () => {
    const levels = meterLevels([sample(1, 75), sample(2, 100)]);
    expect(levels).toEqual([METER_FLOOR, METER_FLOOR, METER_FLOOR, 0.5, 1]);
  });

  it('scales against the fastest speed it remembers, not only the bars on screen', () => {
    const samples = [200, 150, 150, 150, 150, 150].map((rate, index) => sample(index, rate));
    expect(meterLevels(samples)).toEqual([0.5, 0.5, 0.5, 0.5, 0.5]);
  });

  it('flattens anything at half the fastest speed or slower', () => {
    expect(meterLevels([sample(1, 100), sample(2, 50), sample(3, 20)]).slice(-2)).toEqual([METER_FLOOR, METER_FLOOR]);
  });

  it('never drops a bar below the floor', () => {
    expect(meterLevels([sample(1, 100), sample(2, 1)])[METER_BARS - 1]).toBe(METER_FLOOR);
  });

  it('ignores a sample it already has', () => {
    const first = pushMeterSample([], sample(1, 10));
    expect(pushMeterSample(first, sample(1, 10))).toBe(first);
    expect(pushMeterSample(first, sample(2, 20))).toHaveLength(2);
  });

  it('forgets the oldest samples', () => {
    let samples: MeterSample[] = [];
    for (let at = 0; at < 60; at += 1) samples = pushMeterSample(samples, sample(at, at));
    expect(samples).toHaveLength(24);
    expect(samples[0]?.at).toBe(36);
  });
});
