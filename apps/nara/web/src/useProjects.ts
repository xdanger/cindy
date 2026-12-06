import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { buildProjects, canCreateProjects, type ProjectSummary } from './projects';
import type { RunnerDevice, RunnerProjectCatalog, UnifiedThread } from './types';
import { useMinuteClock } from './useMinuteClock';

/** How soon a device that failed to answer is asked again. */
const RETRY_MS = 5_000;

/**
 * Projects across the user's online devices. A device never announces a change to its project
 * list, so while `enabled` each one is read again every minute and whenever its settings move.
 */
export function useProjects({
  enabled,
  runners,
  threads,
}: {
  enabled: boolean;
  runners: readonly RunnerDevice[];
  threads: readonly UnifiedThread[];
}): {
  projects: ProjectSummary[];
  catalogs: ReadonlyMap<string, RunnerProjectCatalog>;
  /** Until every online device has answered once. */
  loading: boolean;
  canCreate: boolean;
  reload: (deviceId: string) => void;
} {
  const [catalogs, setCatalogs] = useState<ReadonlyMap<string, RunnerProjectCatalog>>(() => new Map());
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  const [retry, setRetry] = useState(0);
  const inFlightRef = useRef(new Set<string>());
  const retryTimerRef = useRef<number | null>(null);
  const now = useMinuteClock();

  const onlineIds = useMemo(
    () =>
      runners
        .filter((runner) => runner.online)
        .map((runner) => runner.deviceId)
        .sort()
        .join('\u0000'),
    [runners],
  );

  const reload = useCallback((deviceId: string) => {
    if (inFlightRef.current.has(deviceId)) return;
    inFlightRef.current.add(deviceId);
    api
      .getRunnerProjectCatalog(deviceId)
      .then(
        (catalog) => {
          setCatalogs((prev) => new Map(prev).set(deviceId, catalog));
          setAnswered((prev) => (prev.has(deviceId) ? prev : new Set(prev).add(deviceId)));
        },
        // The device keeps its last list, and its threads still show its projects, until it answers.
        () => {
          retryTimerRef.current ??= window.setTimeout(() => {
            retryTimerRef.current = null;
            setRetry((count) => count + 1);
          }, RETRY_MS);
        },
      )
      .finally(() => inFlightRef.current.delete(deviceId));
  }, []);

  useEffect(
    () => () => {
      if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!enabled) return;
    for (const deviceId of onlineIds ? onlineIds.split('\u0000') : []) reload(deviceId);
  }, [enabled, onlineIds, now, retry, reload]);

  useEffect(() => {
    if (!enabled) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'device-config') return;
      const { deviceId, domains } = event.data;
      if (domains.includes('projectAliases') || domains.includes('workdirs')) reload(deviceId);
    });
  }, [enabled, reload]);

  const projects = useMemo(
    () => (enabled ? buildProjects({ runners, threads, catalogs, now }) : []),
    [enabled, runners, threads, catalogs, now],
  );
  const online = onlineIds ? onlineIds.split('\u0000') : [];
  return {
    projects,
    catalogs,
    loading: online.some((deviceId) => !answered.has(deviceId)),
    canCreate: online.some((deviceId) => canCreateProjects(catalogs.get(deviceId))),
    reload,
  };
}
