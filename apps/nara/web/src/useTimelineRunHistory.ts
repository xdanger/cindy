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
  const queue = useRef(new Map<string, string>());
  const reading = useRef(0);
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
    for (const { id, version } of pending) {
      readVersions.current.set(id, version);
      queue.current.set(id, version);
    }

    const read = async (id: string, version: string) => {
      const isLatest = () => readVersions.current.get(id) === version;
      try {
        const runs = await api.listScheduleRuns(id, HISTORY_LIMIT);
        if (mounted.current && isLatest()) setHistory((current) => new Map(current).set(id, runs));
      } catch {
        if (isLatest()) readVersions.current.delete(id);
      }
    };
    const fill = () => {
      while (mounted.current && reading.current < PARALLEL_READS) {
        const next = queue.current.entries().next().value;
        if (!next) return;
        queue.current.delete(next[0]);
        reading.current += 1;
        void read(...next).finally(() => {
          reading.current -= 1;
          fill();
        });
      }
    };
    fill();
  }, [schedules, windowMs]);

  return history;
}
