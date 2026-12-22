import { describe, expect, it } from 'vitest';
import {
  buildTimelineLane,
  sortByUpcoming,
  timelinePosition,
  timelineTicks,
  timelineWindow,
} from './automationTimeline';
import type { UnifiedSchedule } from './types';

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 20, 14, 20).getTime();
const window = timelineWindow(NOW, 6, 18);

function schedule(overrides: Partial<UnifiedSchedule>): UnifiedSchedule {
  return {
    id: 'mac::s1',
    status: 'active',
    manual: false,
    running: false,
    intervalMs: null,
    nextFireAt: null,
    latestRunAt: null,
    latestRunStatus: null,
    recentRuns: [],
    ...overrides,
  } as UnifiedSchedule;
}

describe('automation timeline', () => {
  it('puts now at the past share of the window and ticks on whole local steps', () => {
    expect(timelinePosition(NOW, window)).toBe(25);
    expect(timelineTicks(window, 6).map((at) => new Date(at).getHours())).toEqual([12, 18, 0, 6]);
  });

  it('shows the latest known run when no history has been read', () => {
    const lane = buildTimelineLane(
      schedule({ latestRunAt: NOW - 3 * HOUR, latestRunStatus: 'failed' }),
      window,
    );
    expect(lane.runs).toMatchObject([{ position: 12.5, status: 'failed' }]);
  });

  it('prefers read history, adds a newer latest run once, and drops runs outside the window', () => {
    const history = [
      { id: 'b', firedAt: NOW - 3 * HOUR, status: 'success' as const },
      { id: 'a', firedAt: NOW - 9 * HOUR, status: 'success' as const },
    ];
    const latest = { latestRunAt: NOW - HOUR, latestRunStatus: 'failed' as const };
    expect(buildTimelineLane(schedule(latest), window, history).runs.map((run) => run.status)).toEqual([
      'failed',
      'success',
    ]);
    const known = schedule({ latestRunAt: NOW - 3 * HOUR, latestRunStatus: 'success' });
    expect(buildTimelineLane(known, window, history).runs.map((run) => run.id)).toEqual(['b']);
  });

  it('spaces interval fires, merges dense ones into a band, and leaves paused lanes empty', () => {
    const every6h = schedule({ nextFireAt: NOW + 6 * HOUR, intervalMs: 6 * HOUR });
    expect(buildTimelineLane(every6h, window).fires).toEqual([50, 75, 100]);
    expect(buildTimelineLane(every6h, window, undefined, 2)).toMatchObject({ fires: [], denseFrom: 50 });
    const every10m = schedule({ nextFireAt: NOW, intervalMs: HOUR / 6 });
    expect(buildTimelineLane(every10m, window)).toMatchObject({ fires: [], denseFrom: 25 });
    const paused = schedule({ status: 'paused', nextFireAt: NOW + HOUR, intervalMs: HOUR });
    expect(buildTimelineLane(paused, window)).toMatchObject({ fires: [], denseFrom: null });
  });

  it('shows a one-shot once and stops every projection before the expiry', () => {
    const hourly = { cronExpr: '20 * * * *', timezone: 'UTC', nextFireAt: NOW + HOUR };
    const once = schedule({ ...hourly, recurring: false });
    expect(buildTimelineLane(once, window).fires).toEqual([timelinePosition(NOW + HOUR, window)]);
    const every6h = { nextFireAt: NOW + 6 * HOUR, intervalMs: 6 * HOUR };
    const until = (hours: number) => ({ expireAt: NOW + hours * HOUR });
    expect(buildTimelineLane(schedule({ ...every6h, ...until(12) }), window).fires).toEqual([50]);
    expect(buildTimelineLane(schedule({ ...every6h, ...until(6) }), window).fires).toEqual([]);
    expect(buildTimelineLane(schedule({ ...hourly, ...until(3) }), window).fires).toHaveLength(2);
    const dense = schedule({ nextFireAt: NOW, intervalMs: HOUR / 60, ...until(6) });
    const lane = buildTimelineLane(dense, window);
    expect(lane.denseFrom).toBe(25);
    expect(lane.denseTo).toBeCloseTo(50, 3);
  });

  it('shows a finished run as finished while the read history still says running', () => {
    const at = NOW - HOUR;
    const history = [{ id: 'r', firedAt: at, status: 'running' as const }];
    const finished = schedule({ latestRunAt: at, latestRunStatus: 'success' });
    expect(buildTimelineLane(finished, window, history).runs).toMatchObject([{ id: 'r', status: 'success' }]);
  });

  it('orders running first, then by next fire, then the rest', () => {
    const order = sortByUpcoming([
      schedule({ id: 'idle' }),
      schedule({ id: 'later', nextFireAt: NOW + 2 * HOUR }),
      schedule({ id: 'soon', nextFireAt: NOW + HOUR }),
      schedule({ id: 'running', running: true }),
    ]);
    expect(order.map((item) => item.id)).toEqual(['running', 'soon', 'later', 'idle']);
  });
});
