import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api';
import { clearProjectImages } from './projectImages';
import { buildProjects, canCreateProjects, type ProjectSummary } from './projects';
import type { RunnerDevice, RunnerProjectCatalog, UnifiedThread } from './types';
import { useMinuteClock } from './useMinuteClock';

/** How soon a device that failed to answer is asked once more; after that the minute tick asks. */
const RETRY_MS = 5_000;

function without(set: ReadonlySet<string>, item: string): ReadonlySet<string> {
  if (!set.has(item)) return set;
  const next = new Set(set);
  next.delete(item);
  return next;
}

interface Loaded {
  /** The account these lists were read under. */
  scope: string;
  catalogs: ReadonlyMap<string, RunnerProjectCatalog>;
}

/**
 * Projects across the devices the user can reach. A device never announces a change to its project
 * list, so while `enabled` each one is read again every minute and whenever its settings move.
 */
export function useProjects({
  enabled,
  scope,
  runners,
  threads,
  threadLimit,
}: {
  enabled: boolean;
  /** The signed-in account; what was read under another one is dropped. */
  scope: string;
  runners: readonly RunnerDevice[];
  threads: readonly UnifiedThread[];
  /** How many threads each device was asked for. */
  threadLimit: number;
}): {
  projects: ProjectSummary[];
  /** The list each device last answered with; a device missing here has not answered yet. */
  catalogs: ReadonlyMap<string, RunnerProjectCatalog>;
  /** Until every reachable device has answered or failed to. */
  loading: boolean;
  canCreate: boolean;
  /**
   * Whether a device's list can be trusted to say a project is gone: `pending` while a read the
   * page is waiting on is out, `unreachable` when the device cannot be asked at all.
   */
  deviceState: (deviceId: string) => 'answered' | 'pending' | 'unreachable';
  /** Reads a device's list again after a change made here. */
  reload: (deviceId: string) => void;
} {
  const [loaded, setLoaded] = useState<Loaded>(() => ({ scope, catalogs: new Map() }));
  /** Devices whose list is being read again because of a change made here. */
  const [refreshing, setRefreshing] = useState<ReadonlySet<string>>(() => new Set());
  /** Devices whose last read failed; what they answered before may no longer hold. */
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;
  /** Reads under way per device; `again` asks for one more read once it settles. */
  const inFlightRef = useRef(new Map<string, { again: boolean }>());
  /** Devices whose last read failed, mapped to the pending early retry (null once it has run). */
  const retryRef = useRef(new Map<string, number | null>());
  const now = useMinuteClock();

  const reachableIds = useMemo(
    () =>
      runners
        .filter((runner) => runner.online && runner.remoteControlEnabled)
        .map((runner) => runner.deviceId)
        .sort()
        .join('\u0000'),
    [runners],
  );

  /** `changed` says the device's list is known to have moved, as opposed to a routine look. */
  const read = useCallback((deviceId: string, changed = false) => {
    const pending = inFlightRef.current.get(deviceId);
    if (pending) {
      // The read under way may predate the change that asked for this one.
      if (changed) pending.again = true;
      return;
    }
    const entry = { again: false };
    const startedScope = scopeRef.current;
    inFlightRef.current.set(deviceId, entry);
    api
      .getRunnerProjectCatalog(deviceId)
      .then(
        (catalog) => {
          if (scopeRef.current !== startedScope) return;
          const timer = retryRef.current.get(deviceId);
          if (timer != null) window.clearTimeout(timer);
          retryRef.current.delete(deviceId);
          setFailed((prev) => without(prev, deviceId));
          setLoaded((prev) => ({
            scope: startedScope,
            catalogs: new Map(prev.scope === startedScope ? prev.catalogs : []).set(deviceId, catalog),
          }));
        },
        // The device keeps its last list, and its threads still show its projects, until it answers.
        () => {
          if (scopeRef.current !== startedScope) return;
          setFailed((prev) => (prev.has(deviceId) ? prev : new Set(prev).add(deviceId)));
          if (retryRef.current.has(deviceId)) return;
          retryRef.current.set(
            deviceId,
            window.setTimeout(() => {
              retryRef.current.set(deviceId, null);
              if (enabledRef.current && scopeRef.current === startedScope) read(deviceId);
            }, RETRY_MS),
          );
        },
      )
      .finally(() => {
        if (scopeRef.current !== startedScope) return;
        if (inFlightRef.current.get(deviceId) === entry) inFlightRef.current.delete(deviceId);
        if (entry.again) {
          read(deviceId);
          return;
        }
        setRefreshing((prev) => without(prev, deviceId));
      });
  }, []);

  const reload = useCallback(
    (deviceId: string) => {
      setRefreshing((prev) => (prev.has(deviceId) ? prev : new Set(prev).add(deviceId)));
      read(deviceId, true);
    },
    [read],
  );

  // Another account: nothing read or pending for the last one carries over.
  useEffect(
    () => () => {
      for (const timer of retryRef.current.values()) if (timer !== null) window.clearTimeout(timer);
      retryRef.current.clear();
      inFlightRef.current.clear();
      clearProjectImages();
      setRefreshing(new Set());
      setFailed(new Set());
    },
    [scope],
  );

  useEffect(() => {
    if (!enabled) return;
    for (const deviceId of reachableIds ? reachableIds.split('\u0000') : []) read(deviceId);
  }, [enabled, scope, reachableIds, now, read]);

  useEffect(() => {
    if (!enabled) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'device-config') return;
      const { deviceId, domains } = event.data;
      if (domains.includes('projectAliases') || domains.includes('workdirs')) read(deviceId, true);
    });
  }, [enabled, read]);

  const catalogs = useMemo<ReadonlyMap<string, RunnerProjectCatalog>>(
    () => (loaded.scope === scope ? loaded.catalogs : new Map()),
    [loaded, scope],
  );
  const projects = useMemo(
    () => (enabled ? buildProjects({ runners, threads, catalogs, now, threadLimit }) : []),
    [enabled, runners, threads, catalogs, now, threadLimit],
  );
  const reachable = reachableIds ? reachableIds.split('\u0000') : [];
  const deviceState = useCallback(
    (deviceId: string) => {
      const asked = reachableIds.split('\u0000').includes(deviceId);
      if (refreshing.has(deviceId)) return 'pending' as const;
      if (failed.has(deviceId)) return 'unreachable' as const;
      if (asked && !catalogs.has(deviceId)) return 'pending' as const;
      return catalogs.has(deviceId) ? ('answered' as const) : ('unreachable' as const);
    },
    [reachableIds, refreshing, failed, catalogs],
  );
  return {
    projects,
    catalogs,
    loading: reachable.some((deviceId) => !catalogs.has(deviceId) && !failed.has(deviceId)),
    canCreate: reachable.some((deviceId) => canCreateProjects(catalogs.get(deviceId))),
    deviceState,
    reload,
  };
}
