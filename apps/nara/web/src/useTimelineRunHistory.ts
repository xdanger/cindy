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

export function useTimelineRunHistory(
  schedules: readonly UnifiedSchedule[],
  windowMs: number,
): TimelineRunHistory {
  const [history, setHistory] = useState<TimelineRunHistory>(() => new Map());
  const readVersions = useRef(new Map<string, number>());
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
        const latest = latestActivity(schedule);
        return (
          schedule.executorOnline &&
          latest >= since &&
          readVersions.current.get(schedule.id) !== latest
        );
      })
      .sort((a, b) => latestActivity(b) - latestActivity(a))
      .slice(0, MAX_LANES)
      .map((schedule) => ({ id: schedule.id, version: latestActivity(schedule) }));
    for (const item of pending) readVersions.current.set(item.id, item.version);

    const readNext = async (): Promise<void> => {
      const item = pending.shift();
      if (!item || !mounted.current) return;
      try {
        const runs = await api.listScheduleRuns(item.id, HISTORY_LIMIT);
        if (mounted.current) setHistory((current) => new Map(current).set(item.id, runs));
      } catch {
        if (readVersions.current.get(item.id) === item.version) readVersions.current.delete(item.id);
      }
      return readNext();
    };
    for (let slot = 0; slot < PARALLEL_READS; slot += 1) void readNext();
  }, [schedules, windowMs]);

  return history;
}
