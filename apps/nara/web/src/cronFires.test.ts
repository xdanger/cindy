import { describe, expect, it } from 'vitest';
import { isCronExpr, isTimezone, nextFires } from './cronFires';

const repeat = (cronExpr: string, timezone = 'UTC', extra = {}) => ({
  cronExpr,
  timezone,
  intervalMs: null,
  manual: false,
  ...extra,
});
const iso = (fires: number[]) => fires.map((at) => new Date(at).toISOString().slice(0, 16));
const at = (text: string) => Date.parse(`${text}:00Z`);

describe('nextFires', () => {
  it('lists weekday runs in the schedule timezone', () => {
    expect(iso(nextFires(repeat('0 9 * * 1-5', 'Asia/Shanghai'), at('2026-12-18T00:00'), 3))).toEqual([
      '2026-12-18T01:00',
      '2026-12-21T01:00',
      '2026-12-22T01:00',
    ]);
  });

  it('runs a monthly schedule on the last day of shorter months', () => {
    expect(iso(nextFires(repeat('30 8 31 * *'), at('2026-01-31T09:00'), 3))).toEqual([
      '2026-02-28T08:30',
      '2026-03-31T08:30',
      '2026-04-30T08:30',
    ]);
  });

  it('moves only the plain monthly form to the last day', () => {
    expect(iso(nextFires(repeat('0 9 31 1-12 *'), at('2026-02-01T00:00'), 1))).toEqual([
      '2026-03-31T09:00',
    ]);
  });

  it('matches either day field when both are set', () => {
    expect(iso(nextFires(repeat('0 0 15 * 1'), at('2026-12-10T00:00'), 3))).toEqual([
      '2026-12-14T00:00',
      '2026-12-15T00:00',
      '2026-12-21T00:00',
    ]);
  });

  it('keeps the wall time across a daylight saving change', () => {
    expect(iso(nextFires(repeat('0 9 * * *', 'America/New_York'), at('2026-03-07T00:00'), 3))).toEqual([
      '2026-03-07T14:00',
      '2026-03-08T13:00',
      '2026-03-09T13:00',
    ]);
  });

  it('skips a wall time that does not exist on the spring-forward day', () => {
    const zone = 'America/New_York';
    expect(iso(nextFires(repeat('30 2 * * *', zone), at('2026-03-08T05:00'), 2))).toEqual([
      '2026-03-09T06:30',
      '2026-03-10T06:30',
    ]);
    expect(iso(nextFires(repeat('30 1-3 * * *', zone), at('2026-03-08T05:00'), 3))).toEqual([
      '2026-03-08T06:30',
      '2026-03-08T07:30',
      '2026-03-09T05:30',
    ]);
  });

  it('counts intervals from now and stops at the window end', () => {
    const now = at('2026-12-10T00:07');
    const every30 = repeat('*/30 * * * *', 'UTC', { intervalMs: 30 * 60_000 });
    expect(iso(nextFires(every30, now, 10, now + 65 * 60_000))).toEqual(['2026-12-10T00:37', '2026-12-10T01:07']);
  });

  it('has no runs for manual, impossible or invalid schedules', () => {
    expect(nextFires(repeat('0 9 * * *', 'UTC', { manual: true }), 0, 3)).toEqual([]);
    expect(nextFires(repeat('0 0 30 2 *'), at('2026-12-10T00:00'), 3)).toEqual([]);
    expect(nextFires(repeat('nope'), 0, 3)).toEqual([]);
    expect(nextFires(repeat('0 9 * * *', 'Mars/Base'), 0, 3)).toEqual([]);
  });
});

it('accepts the cron and timezone syntax the device accepts', () => {
  expect(['*/15 9-17 * * 1-5', '0 0 1,15 * *', '5/10 * * * 7'].every(isCronExpr)).toBe(true);
  expect(['0 9 * *', '60 * * * *', '0 9 * * MON', '*/0 * * * *', '5-1 * * * *'].some(isCronExpr)).toBe(false);
  expect(isTimezone('Asia/Shanghai')).toBe(true);
  expect(isTimezone('Nowhere')).toBe(false);
});
