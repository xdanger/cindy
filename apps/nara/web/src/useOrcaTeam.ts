/**
 * Orca collaboration team hook for the active Lead thread in Nara.
 *
 * Key invariants:
 * - Roster and collaboration settings are strictly scoped by `leadThreadId` / `executorId`
 *   so navigating directly from Lead A to Lead B never leaks A's workers or routes messages
 *   to the wrong team.
 * - Roster fetches coalesce to at most one in-flight RPC per Lead plus one trailing refresh.
 *   Nothing retries a failed one on a timer; the next roster event, reconnect, or Worker the
 *   user opens asks again.
 * - The Worker on screen is the one the `?worker=` route names, and only that one; a mutation
 *   moves the route after the roster that contains its Worker has arrived.
 * - `done` acknowledgements fire only when that Worker AND the browser tab are foreground-visible.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import { api } from './api';
import { KeyedSerialQueue } from './asyncPrimitives';
import { isOrcaLeadThread, resolveSelectedWorker } from './orca';
import type {
  OrcaCreateWorkerOptions,
  OrcaEnableTeamOptions,
  OrcaTeamMutationResult,
  OrcaUpdateWorkerOptions,
  UnifiedThread,
} from './types';

export interface UseOrcaTeamResult {
  isLead: boolean;
  workers: OrcaTeamWorker[];
  loading: boolean;
  /** The host has answered for this Lead, so `workers` is its team and not just "not known yet". */
  rosterLoaded: boolean;
  /** The last roster request for this Lead failed, so what is shown may be out of date. */
  rosterFailed: boolean;
  settings: OrcaCollaborationSettings;
  selectedWorker: OrcaTeamWorker | null;
  /** Resolves true once a roster requested after this call has arrived. */
  refreshWorkers: () => Promise<boolean>;
  enableTeam: (targetLeadThreadId: string, options: OrcaEnableTeamOptions) => Promise<OrcaTeamMutationResult>;
  disableTeam: (targetLeadThreadId: string) => Promise<void>;
  createWorker: (targetLeadThreadId: string, options: OrcaCreateWorkerOptions) => Promise<OrcaTeamMutationResult>;
  updateWorker: (targetLeadThreadId: string, workerId: string, patch: OrcaUpdateWorkerOptions) => Promise<void>;
  archiveWorker: (targetLeadThreadId: string, workerId: string) => Promise<void>;
}

function readDocumentVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return document.visibilityState === 'visible';
}

export function useOrcaTeam({
  leadThread,
  routeWorkerId,
  workerVisible,
  controllerOnline,
  onSyncRouteWorkerId,
}: {
  leadThread: UnifiedThread | null;
  routeWorkerId?: string | null;
  /** The Worker the route names is what the user is looking at (not under an overlay). */
  workerVisible: boolean;
  controllerOnline: boolean;
  onSyncRouteWorkerId?: (workerSessionId: string | null) => void;
}): UseOrcaTeamResult {
  const isLead = isOrcaLeadThread(leadThread);
  const leadThreadId = leadThread?.id ?? null;
  const leadExecutorId = leadThread?.executorId ?? null;
  const leadOnline = Boolean(leadThread?.executorOnline && controllerOnline);

  const [roster, setRoster] = useState<{ leadThreadId: string | null; list: OrcaTeamWorker[] }>({
    leadThreadId: null,
    list: [],
  });
  const [loadingLeadId, setLoadingLeadId] = useState<string | null>(null);
  const [failedLeadId, setFailedLeadId] = useState<string | null>(null);
  const [settingsState, setSettingsState] = useState<{
    executorId: string | null;
    value: OrcaCollaborationSettings;
  }>({
    executorId: null,
    value: DEFAULT_ORCA_COLLABORATION_SETTINGS,
  });
  const [docVisible, setDocVisible] = useState<boolean>(readDocumentVisible);

  const leadIdRef = useRef<string | null>(leadThreadId);
  leadIdRef.current = leadThreadId;
  const [refreshQueue] = useState(() => new KeyedSerialQueue<string, boolean>());
  const lastRefreshOkRef = useRef<Map<string, boolean>>(new Map());
  const ackedDoneRef = useRef<Set<string>>(new Set());
  const focusedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisChange = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisChange);
    return () => document.removeEventListener('visibilitychange', onVisChange);
  }, []);

  const fetchWorkersCoalesced = useCallback(
    (targetLeadId: string, opts?: { silent?: boolean }): Promise<boolean> => {
      const wasBusy = refreshQueue.isBusy(targetLeadId);
      if (!wasBusy && !opts?.silent && leadIdRef.current === targetLeadId) {
        setLoadingLeadId(targetLeadId);
      }
      return refreshQueue
        .enqueueLatest(targetLeadId, async () => {
          if (wasBusy && leadIdRef.current !== targetLeadId) {
            setLoadingLeadId((prev) => (prev === targetLeadId ? null : prev));
            return lastRefreshOkRef.current.get(targetLeadId) ?? false;
          }
          let ok = false;
          try {
            const list = await api.listOrcaWorkers(targetLeadId);
            if (leadIdRef.current === targetLeadId) setRoster({ leadThreadId: targetLeadId, list });
            ok = true;
          } catch {
            ok = false;
          } finally {
            lastRefreshOkRef.current.set(targetLeadId, ok);
            if (!refreshQueue.hasPending(targetLeadId)) {
              setLoadingLeadId((prev) => (prev === targetLeadId ? null : prev));
              if (ok) setFailedLeadId((prev) => (prev === targetLeadId ? null : prev));
              else if (leadIdRef.current === targetLeadId) setFailedLeadId(targetLeadId);
            }
          }
          return ok;
        })
        .then(async (ok) => {
          if (!refreshQueue.isBusy(targetLeadId)) return ok;
          await refreshQueue.waitForIdle(targetLeadId);
          return lastRefreshOkRef.current.get(targetLeadId) ?? ok;
        });
    },
    [refreshQueue],
  );

  // Scoped values: never expose a previous Lead's roster or another runner's settings
  const workers = useMemo(
    () => (isLead && leadThreadId && roster.leadThreadId === leadThreadId ? roster.list : []),
    [isLead, leadThreadId, roster],
  );
  const settings =
    leadExecutorId && settingsState.executorId === leadExecutorId
      ? settingsState.value
      : DEFAULT_ORCA_COLLABORATION_SETTINGS;
  const loading = Boolean(isLead && leadThreadId && loadingLeadId === leadThreadId);
  const rosterLoaded = Boolean(isLead && leadThreadId && roster.leadThreadId === leadThreadId);
  const rosterFailed = Boolean(isLead && leadThreadId && failedLeadId === leadThreadId);

  // Reset selection & fetch when active Lead thread changes
  useEffect(() => {
    ackedDoneRef.current.clear();
    if (!leadThreadId || !isLead) {
      setRoster({ leadThreadId: null, list: [] });
      setLoadingLeadId(null);
      return;
    }
    if (!leadOnline) {
      setLoadingLeadId(null);
      return;
    }
    void fetchWorkersCoalesced(leadThreadId);
    if (leadExecutorId && settingsState.executorId !== leadExecutorId) {
      const targetExec = leadExecutorId;
      void api
        .getOrcaCollaborationSettings(targetExec)
        .then((value) => {
          setSettingsState({ executorId: targetExec, value });
        })
        .catch(() => undefined);
    }
  }, [leadThreadId, leadExecutorId, isLead, leadOnline, fetchWorkersCoalesced, settingsState.executorId]);

  // A Worker opened while the team is still unknown asks for it again: after a failed request
  // nothing else would, and the Worker cannot be shown without it.
  useEffect(() => {
    if (!routeWorkerId || !leadThreadId || !isLead || !leadOnline || rosterLoaded) return;
    if (refreshQueue.isBusy(leadThreadId)) return;
    void fetchWorkersCoalesced(leadThreadId);
  }, [routeWorkerId, leadThreadId, isLead, leadOnline, rosterLoaded, fetchWorkersCoalesced, refreshQueue]);

  // Silent coalesced refresh on `orca-workers-changed` or leader promotion
  useEffect(() => {
    if (!leadThreadId || !isLead) return;
    return api.subscribeEvents((event) => {
      if (event.type === 'orca-workers-changed' && event.data.leadThreadId === leadThreadId) {
        void fetchWorkersCoalesced(leadThreadId, { silent: true });
        return;
      }
      if (event.type === 'tab-leadership' && event.data === 'leader' && leadOnline) {
        void fetchWorkersCoalesced(leadThreadId, { silent: true });
      }
    });
  }, [leadThreadId, isLead, leadOnline, fetchWorkersCoalesced]);

  const selectedWorker = useMemo(
    () => resolveSelectedWorker(workers, routeWorkerId),
    [workers, routeWorkerId],
  );

  // Tell the host which Worker the user turned to, once per Worker opened.
  const selectedWorkerId = selectedWorker?.workerId ?? null;
  const selectedWorkerFocused = selectedWorker?.focused ?? false;
  useEffect(() => {
    const key = leadThreadId && selectedWorkerId ? `${leadThreadId}:${selectedWorkerId}` : null;
    if (focusedKeyRef.current === key) return;
    if (!key || !leadThreadId || !selectedWorkerId) {
      focusedKeyRef.current = null;
      return;
    }
    if (!leadOnline) return;
    focusedKeyRef.current = key;
    if (selectedWorkerFocused) return;
    void api.switchOrcaWorkerFocus(leadThreadId, selectedWorkerId).catch(() => undefined);
  }, [leadThreadId, leadOnline, selectedWorkerId, selectedWorkerFocused]);

  // Auto-acknowledge `done` status ONLY when the Worker AND browser tab are visibly in foreground
  useEffect(() => {
    if (!workerVisible || !docVisible || !leadThreadId || !leadOnline || !selectedWorker) return;
    if (selectedWorker.status !== 'done') return;
    const ackKey = `${leadThreadId}:${selectedWorker.workerId}`;
    if (ackedDoneRef.current.has(ackKey)) return;
    ackedDoneRef.current.add(ackKey);
    void api.acknowledgeOrcaWorkerDone(leadThreadId, selectedWorker.workerId).catch(() => {
      ackedDoneRef.current.delete(ackKey);
    });
  }, [workerVisible, docVisible, leadThreadId, leadOnline, selectedWorker]);

  useEffect(() => {
    if (!leadThreadId) return;
    for (const w of workers) {
      if (w.status !== 'done') {
        ackedDoneRef.current.delete(`${leadThreadId}:${w.workerId}`);
      }
    }
  }, [leadThreadId, workers]);

  const refreshWorkers = useCallback(async () => {
    if (!leadThreadId || !isLead) return false;
    return fetchWorkersCoalesced(leadThreadId, { silent: true });
  }, [leadThreadId, isLead, fetchWorkersCoalesced]);

  const enableTeam = useCallback(
    async (targetLeadThreadId: string, options: OrcaEnableTeamOptions) => {
      const result = await api.enableOrcaTeam(targetLeadThreadId, options);
      if (leadIdRef.current === targetLeadThreadId) {
        await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
        if (result.workerSessionId && leadIdRef.current === targetLeadThreadId) {
          onSyncRouteWorkerId?.(result.workerSessionId);
        }
      }
      return result;
    },
    [fetchWorkersCoalesced, onSyncRouteWorkerId],
  );

  const disableTeam = useCallback(
    async (targetLeadThreadId: string) => {
      await api.disableOrcaTeam(targetLeadThreadId);
      if (leadIdRef.current === targetLeadThreadId) {
        setRoster({ leadThreadId: targetLeadThreadId, list: [] });
        onSyncRouteWorkerId?.(null);
      }
    },
    [onSyncRouteWorkerId],
  );

  const createWorker = useCallback(
    async (targetLeadThreadId: string, options: OrcaCreateWorkerOptions) => {
      const result = await api.createOrcaWorker(targetLeadThreadId, options);
      if (leadIdRef.current === targetLeadThreadId) {
        await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
        if (result.workerSessionId && leadIdRef.current === targetLeadThreadId) {
          onSyncRouteWorkerId?.(result.workerSessionId);
        }
      }
      return result;
    },
    [fetchWorkersCoalesced, onSyncRouteWorkerId],
  );

  const updateWorker = useCallback(
    async (targetLeadThreadId: string, workerId: string, patch: OrcaUpdateWorkerOptions) => {
      await api.updateOrcaWorker(targetLeadThreadId, workerId, patch);
      if (leadIdRef.current === targetLeadThreadId) {
        await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
      }
    },
    [fetchWorkersCoalesced],
  );

  const archiveWorker = useCallback(
    async (targetLeadThreadId: string, workerId: string) => {
      const archivingSelected =
        leadIdRef.current === targetLeadThreadId && selectedWorker?.workerId === workerId;
      await api.archiveOrcaWorker(targetLeadThreadId, workerId);
      if (leadIdRef.current !== targetLeadThreadId) return;
      // Its conversation is gone from the team, so the user is back with the Lead.
      if (archivingSelected) onSyncRouteWorkerId?.(null);
      await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
    },
    [selectedWorker, fetchWorkersCoalesced, onSyncRouteWorkerId],
  );

  return {
    isLead,
    workers,
    loading,
    rosterLoaded,
    rosterFailed,
    settings,
    selectedWorker,
    refreshWorkers,
    enableTeam,
    disableTeam,
    createWorker,
    updateWorker,
    archiveWorker,
  };
}
