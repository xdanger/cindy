export const METER_BARS = 5;
export const METER_FLOOR = 0.17;
const METER_MEMORY = 24;
const METER_FLAT_SHARE = 0.5;

export interface MeterSample {
  at: number;
  rate: number;
}

export function pushMeterSample(samples: readonly MeterSample[], sample: MeterSample): MeterSample[] {
  const last = samples[samples.length - 1];
  if (last && last.at === sample.at) return samples as MeterSample[];
  return [...samples, sample].slice(-METER_MEMORY);
}

export function meterLevels(samples: readonly MeterSample[]): number[] {
  const peak = samples.reduce((max, sample) => Math.max(max, sample.rate), 0);
  const recent = samples.slice(-METER_BARS);
  const flat = peak * METER_FLAT_SHARE;
  const levels = recent.map((sample) =>
    peak > 0 ? Math.min(1, Math.max(METER_FLOOR, (sample.rate - flat) / (peak - flat))) : METER_FLOOR,
  );
  return [...Array.from({ length: METER_BARS - levels.length }, () => METER_FLOOR), ...levels];
}
