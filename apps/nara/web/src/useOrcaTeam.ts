/**
 * Orca collaboration team hook for the active Lead thread in Nara.
 *
 * Key invariants:
 * - Roster and collaboration settings are strictly scoped by `leadThreadId` / `executorId`
 *   so navigating directly from Lead A to Lead B never leaks A's workers or routes messages
 *   to the wrong team.
 * - Roster fetches coalesce to at most one in-flight RPC per Lead plus one trailing refresh.
 * - `done` acknowledgements fire only when the panel AND the browser tab are foreground-visible.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_ORCA_COLLABORATION_SETTINGS,
  type OrcaCollaborationSettings,
  type OrcaTeamWorker,
} from '@cindy/maker-shared/orca-team';
import { api } from './api';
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
  settings: OrcaCollaborationSettings;
  selectedWorker: OrcaTeamWorker | null;
  selectWorker: (worker: OrcaTeamWorker) => void;
  refreshWorkers: () => Promise<void>;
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
  panelVisible,
  controllerOnline,
  onSyncRouteWorkerId,
}: {
  leadThread: UnifiedThread | null;
  routeWorkerId?: string | null;
  panelVisible: boolean;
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
  const [settingsState, setSettingsState] = useState<{
    executorId: string | null;
    value: OrcaCollaborationSettings;
  }>({
    executorId: null,
    value: DEFAULT_ORCA_COLLABORATION_SETTINGS,
  });
  const [localSelected, setLocalSelected] = useState<{
    leadThreadId: string | null;
    workerSessionId: string | null;
  }>({ leadThreadId: null, workerSessionId: null });
  const [docVisible, setDocVisible] = useState<boolean>(readDocumentVisible);

  const leadIdRef = useRef<string | null>(leadThreadId);
  leadIdRef.current = leadThreadId;
  const inFlightRefreshRef = useRef<Map<string, Promise<OrcaTeamWorker[]>>>(new Map());
  const trailingRefreshRef = useRef<Set<string>>(new Set());
  const ackedDoneRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisChange = () => setDocVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisChange);
    return () => document.removeEventListener('visibilitychange', onVisChange);
  }, []);

  const fetchWorkersCoalesced = useCallback(
    async (targetLeadId: string, opts?: { silent?: boolean }): Promise<OrcaTeamWorker[]> => {
      const existing = inFlightRefreshRef.current.get(targetLeadId);
      if (existing) {
        trailingRefreshRef.current.add(targetLeadId);
        return existing;
      }

      if (!opts?.silent && leadIdRef.current === targetLeadId) {
        setLoadingLeadId(targetLeadId);
      }

      const run = (async (): Promise<OrcaTeamWorker[]> => {
        let latestList: OrcaTeamWorker[] = [];
        try {
          do {
            trailingRefreshRef.current.delete(targetLeadId);
            const list = await api.listOrcaWorkers(targetLeadId);
            latestList = list;
            if (leadIdRef.current === targetLeadId) {
              setRoster({ leadThreadId: targetLeadId, list });
            }
          } while (
            trailingRefreshRef.current.has(targetLeadId) &&
            leadIdRef.current === targetLeadId
          );
        } catch {
          // Keep existing scoped state on transient network failure
        } finally {
          inFlightRefreshRef.current.delete(targetLeadId);
          trailingRefreshRef.current.delete(targetLeadId);
          setLoadingLeadId((prev) => (prev === targetLeadId ? null : prev));
        }
        return latestList;
      })();

      inFlightRefreshRef.current.set(targetLeadId, run);
      return run;
    },
    [],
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

  const scopedLocalSelection =
    localSelected.leadThreadId === leadThreadId ? localSelected.workerSessionId : null;
  const effectiveHint = routeWorkerId || scopedLocalSelection;
  const selectedWorker = useMemo(
    () => resolveSelectedWorker(workers, effectiveHint),
    [workers, effectiveHint],
  );

  // Auto-acknowledge `done` status ONLY when panel AND browser tab are visibly in foreground
  useEffect(() => {
    if (!panelVisible || !docVisible || !leadThreadId || !leadOnline || !selectedWorker) return;
    if (selectedWorker.status !== 'done') return;
    const ackKey = `${leadThreadId}:${selectedWorker.workerId}`;
    if (ackedDoneRef.current.has(ackKey)) return;
    ackedDoneRef.current.add(ackKey);
    void api.acknowledgeOrcaWorkerDone(leadThreadId, selectedWorker.workerId).catch(() => {
      ackedDoneRef.current.delete(ackKey);
    });
  }, [panelVisible, docVisible, leadThreadId, leadOnline, selectedWorker]);

  useEffect(() => {
    if (!leadThreadId) return;
    for (const w of workers) {
      if (w.status !== 'done') {
        ackedDoneRef.current.delete(`${leadThreadId}:${w.workerId}`);
      }
    }
  }, [leadThreadId, workers]);

  const selectWorker = useCallback(
    (worker: OrcaTeamWorker) => {
      if (!leadThreadId) return;
      setLocalSelected({ leadThreadId, workerSessionId: worker.sessionId });
      onSyncRouteWorkerId?.(worker.sessionId);
      if (leadOnline) {
        void api.switchOrcaWorkerFocus(leadThreadId, worker.workerId).catch(() => undefined);
      }
    },
    [leadThreadId, leadOnline, onSyncRouteWorkerId],
  );

  const refreshWorkers = useCallback(async () => {
    if (!leadThreadId || !isLead) return;
    await fetchWorkersCoalesced(leadThreadId, { silent: true });
  }, [leadThreadId, isLead, fetchWorkersCoalesced]);

  const enableTeam = useCallback(
    async (targetLeadThreadId: string, options: OrcaEnableTeamOptions) => {
      const result = await api.enableOrcaTeam(targetLeadThreadId, options);
      if (leadIdRef.current === targetLeadThreadId) {
        if (result.workerSessionId) {
          setLocalSelected({
            leadThreadId: targetLeadThreadId,
            workerSessionId: result.workerSessionId,
          });
          onSyncRouteWorkerId?.(result.workerSessionId);
        }
        await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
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
        setLocalSelected({ leadThreadId: targetLeadThreadId, workerSessionId: null });
        onSyncRouteWorkerId?.(null);
      }
    },
    [onSyncRouteWorkerId],
  );

  const createWorker = useCallback(
    async (targetLeadThreadId: string, options: OrcaCreateWorkerOptions) => {
      const result = await api.createOrcaWorker(targetLeadThreadId, options);
      if (leadIdRef.current === targetLeadThreadId) {
        if (result.workerSessionId) {
          setLocalSelected({
            leadThreadId: targetLeadThreadId,
            workerSessionId: result.workerSessionId,
          });
          onSyncRouteWorkerId?.(result.workerSessionId);
        }
        await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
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
      const nextList = await fetchWorkersCoalesced(targetLeadThreadId, { silent: true });
      if (leadIdRef.current === targetLeadThreadId && archivingSelected) {
        const fallback = nextList[0] ?? null;
        setLocalSelected({
          leadThreadId: targetLeadThreadId,
          workerSessionId: fallback?.sessionId ?? null,
        });
        onSyncRouteWorkerId?.(fallback?.sessionId ?? null);
      }
    },
    [selectedWorker, fetchWorkersCoalesced, onSyncRouteWorkerId],
  );

  return {
    isLead,
    workers,
    loading,
    settings,
    selectedWorker,
    selectWorker,
    refreshWorkers,
    enableTeam,
    disableTeam,
    createWorker,
    updateWorker,
    archiveWorker,
  };
}
