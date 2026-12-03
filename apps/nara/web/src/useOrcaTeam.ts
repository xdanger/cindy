/**
 * Orca collaboration team hook for the active Lead thread in Nara.
 *
 * Fetches worker rosters from the Lead's runner, reacts silently to
 * `orca-workers-changed` pushes, synchronizes focus/done-acknowledgement, and
 * exposes team management mutations (enable, disable, create, update, archive).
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
  enableTeam: (options: OrcaEnableTeamOptions) => Promise<OrcaTeamMutationResult>;
  disableTeam: () => Promise<void>;
  createWorker: (options: OrcaCreateWorkerOptions) => Promise<OrcaTeamMutationResult>;
  updateWorker: (workerId: string, patch: OrcaUpdateWorkerOptions) => Promise<void>;
  archiveWorker: (workerId: string) => Promise<void>;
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

  const [workers, setWorkers] = useState<OrcaTeamWorker[]>([]);
  const [loading, setLoading] = useState(false);
  const [settings, setSettings] = useState<OrcaCollaborationSettings>(
    DEFAULT_ORCA_COLLABORATION_SETTINGS,
  );
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);

  const leadIdRef = useRef<string | null>(leadThreadId);
  leadIdRef.current = leadThreadId;
  const fetchSeqRef = useRef(0);
  const ackedDoneRef = useRef<Set<string>>(new Set());

  const fetchWorkers = useCallback(
    async (targetLeadId: string, opts?: { silent?: boolean }) => {
      const seq = ++fetchSeqRef.current;
      if (!opts?.silent) setLoading(true);
      try {
        const list = await api.listOrcaWorkers(targetLeadId);
        if (leadIdRef.current !== targetLeadId || fetchSeqRef.current !== seq) return;
        setWorkers(list);
      } catch {
        // Keep previous snapshot on transient errors
      } finally {
        if (leadIdRef.current === targetLeadId && fetchSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [],
  );

  // Reset & fetch when Lead thread changes
  useEffect(() => {
    setLocalSelectedId(null);
    ackedDoneRef.current.clear();
    if (!leadThreadId || !isLead) {
      setWorkers([]);
      setLoading(false);
      return;
    }
    if (!leadOnline) {
      setLoading(false);
      return;
    }
    void fetchWorkers(leadThreadId);
    if (leadExecutorId) {
      void api
        .getOrcaCollaborationSettings(leadExecutorId)
        .then((next) => {
          if (leadIdRef.current === leadThreadId) setSettings(next);
        })
        .catch(() => undefined);
    }
  }, [leadThreadId, leadExecutorId, isLead, leadOnline, fetchWorkers]);

  // Silent background refresh on `orca-workers-changed` or leader promotion
  useEffect(() => {
    if (!leadThreadId || !isLead) return;
    return api.subscribeEvents((event) => {
      if (event.type === 'orca-workers-changed' && event.data.leadThreadId === leadThreadId) {
        void fetchWorkers(leadThreadId, { silent: true });
        return;
      }
      if (event.type === 'tab-leadership' && event.data === 'leader' && leadOnline) {
        void fetchWorkers(leadThreadId, { silent: true });
      }
    });
  }, [leadThreadId, isLead, leadOnline, fetchWorkers]);

  const effectiveHint = routeWorkerId || localSelectedId;
  const selectedWorker = useMemo(
    () => resolveSelectedWorker(workers, effectiveHint),
    [workers, effectiveHint],
  );

  // Auto-acknowledge `done` status when the user is actively viewing that worker
  useEffect(() => {
    if (!panelVisible || !leadThreadId || !leadOnline || !selectedWorker) return;
    if (selectedWorker.status !== 'done') return;
    const ackKey = `${leadThreadId}:${selectedWorker.workerId}`;
    if (ackedDoneRef.current.has(ackKey)) return;
    ackedDoneRef.current.add(ackKey);
    void api.acknowledgeOrcaWorkerDone(leadThreadId, selectedWorker.workerId).catch(() => {
      ackedDoneRef.current.delete(ackKey);
    });
  }, [panelVisible, leadThreadId, leadOnline, selectedWorker]);

  // Clear ack cache when worker returns to running/idle so future completions can ack again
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
      setLocalSelectedId(worker.sessionId);
      onSyncRouteWorkerId?.(worker.sessionId);
      if (leadThreadId && leadOnline) {
        void api
          .switchOrcaWorkerFocus(leadThreadId, worker.workerId)
          .catch(() => undefined);
      }
    },
    [leadThreadId, leadOnline, onSyncRouteWorkerId],
  );

  const refreshWorkers = useCallback(async () => {
    if (!leadThreadId || !isLead) return;
    await fetchWorkers(leadThreadId, { silent: true });
  }, [leadThreadId, isLead, fetchWorkers]);

  const enableTeam = useCallback(
    async (options: OrcaEnableTeamOptions) => {
      if (!leadThreadId) throw new Error('No active thread');
      const result = await api.enableOrcaTeam(leadThreadId, options);
      if (result.workerSessionId) {
        setLocalSelectedId(result.workerSessionId);
        onSyncRouteWorkerId?.(result.workerSessionId);
      }
      await fetchWorkers(leadThreadId, { silent: true });
      return result;
    },
    [leadThreadId, fetchWorkers, onSyncRouteWorkerId],
  );

  const disableTeam = useCallback(async () => {
    if (!leadThreadId) return;
    await api.disableOrcaTeam(leadThreadId);
    setWorkers([]);
    setLocalSelectedId(null);
    onSyncRouteWorkerId?.(null);
  }, [leadThreadId, onSyncRouteWorkerId]);

  const createWorker = useCallback(
    async (options: OrcaCreateWorkerOptions) => {
      if (!leadThreadId) throw new Error('No active thread');
      const result = await api.createOrcaWorker(leadThreadId, options);
      if (result.workerSessionId) {
        setLocalSelectedId(result.workerSessionId);
        onSyncRouteWorkerId?.(result.workerSessionId);
      }
      await fetchWorkers(leadThreadId, { silent: true });
      return result;
    },
    [leadThreadId, fetchWorkers, onSyncRouteWorkerId],
  );

  const updateWorker = useCallback(
    async (workerId: string, patch: OrcaUpdateWorkerOptions) => {
      if (!leadThreadId) throw new Error('No active thread');
      await api.updateOrcaWorker(leadThreadId, workerId, patch);
      await fetchWorkers(leadThreadId, { silent: true });
    },
    [leadThreadId, fetchWorkers],
  );

  const archiveWorker = useCallback(
    async (workerId: string) => {
      if (!leadThreadId) throw new Error('No active thread');
      const archivingSelected = selectedWorker?.workerId === workerId;
      await api.archiveOrcaWorker(leadThreadId, workerId);
      const nextList = await api.listOrcaWorkers(leadThreadId).catch(() => []);
      if (leadIdRef.current !== leadThreadId) return;
      setWorkers(nextList);
      if (archivingSelected) {
        const fallback = nextList[0] ?? null;
        setLocalSelectedId(fallback?.sessionId ?? null);
        onSyncRouteWorkerId?.(fallback?.sessionId ?? null);
      }
    },
    [leadThreadId, selectedWorker, onSyncRouteWorkerId],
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
