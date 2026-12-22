import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import type { ScheduleRecentRun, UnifiedSchedule } from './types';

const HISTORY_LIMIT = 30;
const PARALLEL_READS = 3;
const MAX_LANES = 24;

export type TimelineRunHistory = ReadonlyMap<string, readonly ScheduleRecentRun[]>;

function latestActivity(schedule: UnifiedSchedule): number {
  return Math.max(schedule.latestRunAt ?? 0, schedule.lastFiredAt ?? 0);
}

function readVersion(schedule: UnifiedSchedule): string {
  return [
    latestActivity(schedule),
    schedule.lastFinishedAt,
    schedule.latestRunStatus,
    schedule.running,
  ].join(':');
}

export function useTimelineRunHistory(
  schedules: readonly UnifiedSchedule[],
  windowMs: number,
): TimelineRunHistory {
  const [history, setHistory] = useState<TimelineRunHistory>(() => new Map());
  const readVersions = useRef(new Map<string, string>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const since = Date.now() - windowMs;
    const pending = schedules
      .filter((schedule) => {
        return (
          schedule.executorOnline &&
          latestActivity(schedule) >= since &&
          readVersions.current.get(schedule.id) !== readVersion(schedule)
        );
      })
      .sort((a, b) => latestActivity(b) - latestActivity(a))
      .slice(0, MAX_LANES)
      .map((schedule) => ({ id: schedule.id, version: readVersion(schedule) }));
    for (const item of pending) readVersions.current.set(item.id, item.version);

    const readNext = async (): Promise<void> => {
      const item = pending.shift();
      if (!item || !mounted.current) return;
      try {
        const runs = await api.listScheduleRuns(item.id, HISTORY_LIMIT);
        if (mounted.current && readVersions.current.get(item.id) === item.version) {
          setHistory((current) => new Map(current).set(item.id, runs));
        }
      } catch {
        if (readVersions.current.get(item.id) === item.version) readVersions.current.delete(item.id);
      }
      return readNext();
    };
    for (let slot = 0; slot < PARALLEL_READS; slot += 1) void readNext();
  }, [schedules, windowMs]);

  return history;
}
