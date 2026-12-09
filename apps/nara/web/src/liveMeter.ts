export const METER_BARS = 5;
export const METER_FLOOR = 0.17;
const METER_MEMORY = 24;
const METER_FLAT_SHARE = 0.5;

export function meterLevels(rates: readonly number[]): number[] {
  const remembered = rates.slice(-METER_MEMORY);
  const peak = remembered.reduce((max, rate) => Math.max(max, rate), 0);
  const flat = peak * METER_FLAT_SHARE;
  const levels = remembered
    .slice(-METER_BARS)
    .map((rate) => (peak > 0 ? Math.min(1, Math.max(METER_FLOOR, (rate - flat) / (peak - flat))) : METER_FLOOR));
  return [...Array.from({ length: METER_BARS - levels.length }, () => METER_FLOOR), ...levels];
}
