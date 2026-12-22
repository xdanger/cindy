import { useEffect, useState } from 'react';
import { api } from '../../api';
import type { ScheduleHold } from '../../automationHost';
import type { UnifiedSchedule } from '../../types';

export function useScheduleHold(schedule: UnifiedSchedule | null): ScheduleHold | null {
  const [state, setState] = useState<{ id: string; hold: ScheduleHold | null } | null>(null);
  const id = schedule?.id ?? null;
  const executorId = schedule?.executorId ?? '';
  const scheduleId = schedule?.scheduleId ?? '';
  const reachable = Boolean(schedule?.executorOnline) && schedule?.status === 'active';
  const running = schedule?.running ?? false;
  const lastFiredAt = schedule?.lastFiredAt ?? null;
  useEffect(() => {
    if (!id || !reachable) return;
    let active = true;
    const refresh = () =>
      void api
        .getScheduleRuntimeState(executorId)
        .then((next) => {
          if (active) setState({ id, hold: next.holds.find((hold) => hold.scheduleId === scheduleId) ?? null });
        })
        .catch(() => undefined);
    refresh();
    const unsubscribe = api.subscribeEvents((event) => {
      if (event.type !== 'schedules-changed') return;
      if ((event.data as { executorId?: string } | null)?.executorId === executorId) refresh();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [id, executorId, scheduleId, reachable, running, lastFiredAt]);
  return reachable && state?.id === id ? state.hold : null;
}
