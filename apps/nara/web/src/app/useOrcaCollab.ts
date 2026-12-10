import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { orcaWorkerSlotState } from '@cindy/maker-shared/orca-team';
import { api } from '../api';
import type { OrcaWorkerModalMode } from '../components/OrcaWorkerModal';
import {
  attachOrcaWorkers,
  buildRosterWorkerThreads,
  isOrcaLeadThread,
  isOrcaWorkerThread,
  listSyncedWorkerThreads,
  resolveOrcaLeadThreadKeyForWorker,
  resolveWorkerViewThread,
} from '../orca';
import { closeThreadNotifications } from '../pwa';
import type { NaraRoute } from '../router';
import { parseThreadKey } from '../threadKey';
import type { RunnerDevice, UnifiedThread } from '../types';
import { useOrcaTeam } from '../useOrcaTeam';
import { EMPTY_THREADS } from './lazyViews';

export interface UseOrcaCollabParams {
  authenticated: boolean;
  controllerStatus: string | undefined;
  activeThread: UnifiedThread | null;
  statusMode: 'active' | 'archived';
  isOverlayOpen: boolean;
  routeWorkerIdForActiveThread: string | undefined;
  threadsRef: MutableRefObject<UnifiedThread[]>;
  threadById: Map<string, UnifiedThread>;
  nonBuddyThreads: UnifiedThread[];
  runners: RunnerDevice[];
  leadPaneHiddenByCollabRef: MutableRefObject<boolean>;
  orcaRosterWorkerThreadIdsRef: MutableRefObject<ReadonlySet<string>>;
  orcaWorkerViewRef: MutableRefObject<{ leadThreadId: string; workerThreadId: string | null } | null>;
  setReadReceiptTick: Dispatch<SetStateAction<number>>;
  getViewedThreadId: () => string | null;
  syncActiveThreadWorkerInUrl: (workerSessionId: string | null) => void;
  navigate: (
    requested: NaraRoute,
    replace?: boolean,
    opts?: { preserveHash?: boolean; hash?: string; exactLine?: boolean },
  ) => void;
}

export function useOrcaCollab({
  authenticated,
  controllerStatus,
  activeThread,
  statusMode,
  isOverlayOpen,
  routeWorkerIdForActiveThread,
  threadsRef,
  threadById,
  nonBuddyThreads,
  runners,
  leadPaneHiddenByCollabRef,
  orcaRosterWorkerThreadIdsRef,
  orcaWorkerViewRef,
  setReadReceiptTick,
  getViewedThreadId,
  syncActiveThreadWorkerInUrl,
  navigate,
}: UseOrcaCollabParams) {
  const [orcaModalMode, setOrcaModalMode] = useState<OrcaWorkerModalMode | null>(null);
  const [orcaEndCollabLeadId, setOrcaEndCollabLeadId] = useState<string | null>(null);
  const [orcaStartPolicy, setOrcaStartPolicy] = useState<{
    threadId: string;
    enabled: boolean;
  } | null>(null);

  const activeIsOrcaLead = isOrcaLeadThread(activeThread);
  const eligibleForOrcaStart = Boolean(
    activeThread &&
      !activeIsOrcaLead &&
      !isOrcaWorkerThread(activeThread) &&
      !activeThread.orcaRemoteLead &&
      !activeThread.isBuddyThread &&
      activeThread.status === 'active' &&
      activeThread.executorOnline &&
      controllerStatus === 'online',
  );

  useEffect(() => {
    if (!eligibleForOrcaStart || !activeThread) {
      setOrcaStartPolicy(null);
      return;
    }
    let cancelled = false;
    const targetId = activeThread.id;
    const workspaceKind: 'project' | 'dialogue' =
      activeThread.workspaceKind === 'dialogue' || !activeThread.workingDir ? 'dialogue' : 'project';
    void api
      .getOrcaCollabPolicy(activeThread.executorId, workspaceKind, activeThread.workingDir)
      .then((policy) => {
        if (!cancelled) {
          setOrcaStartPolicy({ threadId: targetId, enabled: policy.enabled && !policy.unsupported });
        }
      })
      .catch(() => {
        if (!cancelled) setOrcaStartPolicy({ threadId: targetId, enabled: false });
      });
    return () => {
      cancelled = true;
    };
  }, [
    eligibleForOrcaStart,
    activeThread?.id,
    activeThread?.executorId,
    activeThread?.workspaceKind,
    activeThread?.workingDir,
  ]);

  const canStartOrcaCollab = Boolean(
    eligibleForOrcaStart &&
      activeThread &&
      orcaStartPolicy?.threadId === activeThread.id &&
      orcaStartPolicy.enabled,
  );

  useEffect(() => {
    if (orcaModalMode && orcaModalMode.leadThreadId !== activeThread?.id) {
      setOrcaModalMode(null);
    }
    if (orcaEndCollabLeadId && orcaEndCollabLeadId !== activeThread?.id) {
      setOrcaEndCollabLeadId(null);
    }
  }, [activeThread?.id, orcaModalMode, orcaEndCollabLeadId]);

  useEffect(() => {
    if (!activeThread || !authenticated) return;
    if (activeThread.status !== 'active') return;
    const isDirectWorker =
      isOrcaWorkerThread(activeThread) ||
      Boolean(activeThread.orcaRemoteLead && activeThread.orcaRemoteLead.releasedAt == null);
    if (!isDirectWorker) return;
    let cancelled = false;
    const canOpenLeadCollab = (leadThreadKey: string): boolean => {
      if (controllerStatus !== 'online') return false;
      const parsedLead = parseThreadKey(leadThreadKey);
      if (!parsedLead) return false;
      const cachedLead = threadsRef.current.find((t) => t.id === leadThreadKey);
      if (cachedLead && cachedLead.status !== 'active') return false;
      const leadRunner = runners.find((r) => r.deviceId === parsedLead.executorId);
      if (leadRunner) {
        return leadRunner.online;
      }
      return Boolean(cachedLead?.executorOnline);
    };
    const redirectToLead = (leadThreadKey: string) => {
      if (cancelled || !leadThreadKey || leadThreadKey === activeThread.id) return;
      if (!canOpenLeadCollab(leadThreadKey)) return;
      navigate(
        {
          kind: 'threads',
          statusMode: 'active',
          threadId: leadThreadKey,
          workerId: activeThread.sessionId,
        },
        true,
        { preserveHash: true },
      );
    };
    const knownLeadKey = resolveOrcaLeadThreadKeyForWorker(activeThread);
    if (knownLeadKey) {
      redirectToLead(knownLeadKey);
      return () => {
        cancelled = true;
      };
    }
    if (controllerStatus === 'online' && activeThread.executorOnline) {
      void api
        .getOrcaLeadByWorkerThread(activeThread.id)
        .then((leadKey) => {
          if (leadKey) redirectToLead(leadKey);
        })
        .catch(() => undefined);
    }
    return () => {
      cancelled = true;
    };
  }, [activeThread, authenticated, controllerStatus, navigate, runners, threadsRef]);

  const orcaWorkerViewOpen = Boolean(activeIsOrcaLead && routeWorkerIdForActiveThread);
  const leadPaneHiddenByCollab = orcaWorkerViewOpen || orcaModalMode !== null;
  leadPaneHiddenByCollabRef.current = leadPaneHiddenByCollab;
  useEffect(() => {
    setReadReceiptTick((n) => n + 1);
  }, [leadPaneHiddenByCollab, setReadReceiptTick]);

  const orcaTeam = useOrcaTeam({
    leadThread: activeThread,
    routeWorkerId: routeWorkerIdForActiveThread,
    workerVisible: orcaWorkerViewOpen && !isOverlayOpen,
    controllerOnline: controllerStatus === 'online',
    onSyncRouteWorkerId: syncActiveThreadWorkerInUrl,
  });
  const orcaLeadOnline = Boolean(activeThread?.executorOnline && controllerStatus === 'online');

  const activeLeadWorkerThreads = useMemo(() => {
    if (!activeThread || !activeIsOrcaLead) return EMPTY_THREADS;
    if (orcaTeam.rosterLoaded) {
      return buildRosterWorkerThreads(
        activeThread,
        orcaTeam.workers,
        (threadId) => threadById.get(threadId),
        runners,
      );
    }
    const synced = listSyncedWorkerThreads(activeThread.id, nonBuddyThreads);
    return synced.length > 0 ? synced : EMPTY_THREADS;
  }, [
    activeThread,
    activeIsOrcaLead,
    orcaTeam.rosterLoaded,
    orcaTeam.workers,
    threadById,
    runners,
    nonBuddyThreads,
  ]);

  useEffect(() => {
    orcaRosterWorkerThreadIdsRef.current = orcaTeam.rosterLoaded
      ? new Set(activeLeadWorkerThreads.map((worker) => worker.id))
      : new Set();
  }, [orcaTeam.rosterLoaded, activeLeadWorkerThreads, orcaRosterWorkerThreadIdsRef]);

  const sidebarThreads = useMemo(() => {
    if (!activeThread || !orcaTeam.rosterLoaded || statusMode !== 'active') return nonBuddyThreads;
    const listed = nonBuddyThreads.some((th) => th.id === activeThread.id);
    const appended =
      !listed &&
      activeLeadWorkerThreads.length > 0 &&
      activeThread.status === 'active' &&
      !activeThread.isBuddyThread;
    if (!listed && !appended) return nonBuddyThreads;
    const workerIds = new Set(activeLeadWorkerThreads.map((worker) => worker.id));
    const next: UnifiedThread[] = [];
    for (const th of nonBuddyThreads) {
      if (th.id === activeThread.id) next.push(attachOrcaWorkers(th, activeLeadWorkerThreads));
      else if (!workerIds.has(th.id)) next.push(th);
    }
    if (appended) next.push(attachOrcaWorkers(activeThread, activeLeadWorkerThreads));
    return next;
  }, [activeThread, orcaTeam.rosterLoaded, statusMode, nonBuddyThreads, activeLeadWorkerThreads]);

  const orcaWorkerViewThread = useMemo(
    () =>
      orcaWorkerViewOpen && activeThread
        ? resolveWorkerViewThread(
            activeThread,
            activeLeadWorkerThreads,
            orcaTeam.selectedWorker,
            routeWorkerIdForActiveThread,
            !orcaTeam.rosterLoaded && !orcaLeadOnline,
          )
        : null,
    [
      orcaWorkerViewOpen,
      activeThread,
      activeLeadWorkerThreads,
      orcaTeam.selectedWorker,
      orcaTeam.rosterLoaded,
      orcaLeadOnline,
      routeWorkerIdForActiveThread,
    ],
  );
  const orcaWorkerViewThreadId = orcaWorkerViewThread?.id ?? null;
  orcaWorkerViewRef.current =
    orcaWorkerViewOpen && activeThread
      ? { leadThreadId: activeThread.id, workerThreadId: orcaWorkerViewThreadId }
      : null;

  useEffect(() => {
    if (
      orcaWorkerViewThreadId &&
      getViewedThreadId() === orcaWorkerViewThreadId &&
      document.visibilityState === 'visible'
    ) {
      void closeThreadNotifications(orcaWorkerViewThreadId);
    }
  }, [orcaWorkerViewThreadId, getViewedThreadId]);

  const unresolvedWorkerRouteKey =
    orcaWorkerViewOpen &&
    !isOverlayOpen &&
    activeThread &&
    !orcaWorkerViewThread &&
    orcaTeam.rosterLoaded &&
    !orcaTeam.loading &&
    orcaLeadOnline
      ? `${activeThread.id}::${routeWorkerIdForActiveThread}`
      : null;
  const [missingWorkerRouteKey, setMissingWorkerRouteKey] = useState<string | null>(null);
  const recheckingWorkerRouteKeyRef = useRef<string | null>(null);
  const refreshOrcaWorkers = orcaTeam.refreshWorkers;
  const orcaRosterWorkers = orcaTeam.workers;

  useEffect(() => {
    if (!unresolvedWorkerRouteKey) {
      recheckingWorkerRouteKeyRef.current = null;
      setMissingWorkerRouteKey(null);
      return;
    }
    if (missingWorkerRouteKey === unresolvedWorkerRouteKey) {
      syncActiveThreadWorkerInUrl(null);
      return;
    }
    if (recheckingWorkerRouteKeyRef.current === unresolvedWorkerRouteKey) return;
    recheckingWorkerRouteKeyRef.current = unresolvedWorkerRouteKey;
    const key = unresolvedWorkerRouteKey;
    void refreshOrcaWorkers().then((ok) => {
      if (ok) setMissingWorkerRouteKey(key);
      else if (recheckingWorkerRouteKeyRef.current === key) recheckingWorkerRouteKeyRef.current = null;
    });
  }, [
    unresolvedWorkerRouteKey,
    missingWorkerRouteKey,
    orcaRosterWorkers,
    refreshOrcaWorkers,
    syncActiveThreadWorkerInUrl,
  ]);

  const orcaWorkerPending: 'loading' | 'unavailable' | 'offline' = !orcaLeadOnline
    ? 'offline'
    : orcaTeam.rosterFailed
      ? 'unavailable'
      : 'loading';
  const orcaAtWorkerLimit = orcaWorkerSlotState(orcaTeam.workers, orcaTeam.settings) === 'hard';

  return {
    orcaModalMode,
    setOrcaModalMode,
    orcaEndCollabLeadId,
    setOrcaEndCollabLeadId,
    activeIsOrcaLead,
    canStartOrcaCollab,
    orcaTeam,
    orcaLeadOnline,
    activeLeadWorkerThreads,
    sidebarThreads,
    orcaWorkerViewOpen,
    leadPaneHiddenByCollab,
    orcaWorkerViewThread,
    orcaWorkerPending,
    orcaAtWorkerLimit,
  };
}
