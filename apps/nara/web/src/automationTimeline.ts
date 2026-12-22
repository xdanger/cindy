import { nextFires } from './cronFires';
import type { ScheduleRecentRun, ScheduleRunStatus, UnifiedSchedule } from './types';

const HOUR = 3_600_000;
const MAX_SEPARATE_FIRES = 24;

export interface TimelineWindow {
  from: number;
  now: number;
  to: number;
}

export interface TimelineRun {
  id: string;
  at: number;
  position: number;
  status: ScheduleRunStatus;
}

export interface TimelineLane {
  schedule: UnifiedSchedule;
  runs: TimelineRun[];
  fires: number[];
  denseFrom: number | null;
}

export function timelineWindow(now: number, pastHours: number, futureHours: number): TimelineWindow {
  return { from: now - pastHours * HOUR, now, to: now + futureHours * HOUR };
}

export function timelinePosition(at: number, window: TimelineWindow): number {
  return ((at - window.from) / (window.to - window.from)) * 100;
}

export function timelineTicks(window: TimelineWindow, stepHours: number): number[] {
  const first = new Date(window.from);
  first.setMinutes(0, 0, 0);
  first.setHours(Math.ceil((first.getHours() + 1) / stepHours) * stepHours);
  const ticks: number[] = [];
  for (let at = first.getTime(); at < window.to; at += stepHours * HOUR) {
    if (at > window.from) ticks.push(at);
  }
  return ticks;
}

function knownRuns(
  schedule: UnifiedSchedule,
  history: readonly ScheduleRecentRun[] | undefined,
): readonly ScheduleRecentRun[] {
  const listed = history && history.length > 0 ? history : schedule.recentRuns;
  const { latestRunAt, latestRunStatus } = schedule;
  if (!latestRunAt || !latestRunStatus || listed.some((run) => run.firedAt >= latestRunAt)) {
    return listed;
  }
  return [{ id: `latest-${latestRunAt}`, firedAt: latestRunAt, status: latestRunStatus }, ...listed];
}

export function buildTimelineLane(
  schedule: UnifiedSchedule,
  window: TimelineWindow,
  history?: readonly ScheduleRecentRun[],
  maxFires = MAX_SEPARATE_FIRES,
): TimelineLane {
  const runs = knownRuns(schedule, history)
    .filter((run) => run.firedAt >= window.from && run.firedAt <= window.now)
    .map((run) => ({
      id: run.id,
      at: run.firedAt,
      position: timelinePosition(run.firedAt, window),
      status: run.status,
    }));
  const next = schedule.nextFireAt;
  if (schedule.status !== 'active' || schedule.manual || !next || next > window.to) {
    return { schedule, runs, fires: [], denseFrom: null };
  }
  const start = Math.max(next, window.now);
  const interval = schedule.intervalMs;
  if (interval && interval > 0) {
    if (Math.floor((window.to - start) / interval) + 1 > maxFires) {
      return { schedule, runs, fires: [], denseFrom: timelinePosition(start, window) };
    }
    const fires: number[] = [];
    for (let at = start; at <= window.to; at += interval) fires.push(timelinePosition(at, window));
    return { schedule, runs, fires, denseFrom: null };
  }
  const upcoming = [start, ...nextFires(schedule, start, maxFires, window.to)];
  return upcoming.length > maxFires
    ? { schedule, runs, fires: [], denseFrom: timelinePosition(start, window) }
    : { schedule, runs, fires: upcoming.map((at) => timelinePosition(at, window)), denseFrom: null };
}

export function sortByUpcoming(schedules: readonly UnifiedSchedule[]): UnifiedSchedule[] {
  const rank = (item: UnifiedSchedule) =>
    item.running
      ? 0
      : item.status === 'active' && !item.manual && item.nextFireAt
        ? item.nextFireAt
        : Number.MAX_SAFE_INTEGER;
  return [...schedules].sort((a, b) => rank(a) - rank(b));
}
