import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { isCompleteDirectorySnapshot } from '../agentNetPrompt';
import { api } from '../api';
import { reconcileRunnersWithNewerPresence } from '../components/AccountAvatarButton';
import { classifySyncErrorCode, diagnosticsReporter } from '../diagnosticsReporter';
import { newerPresenceEvidence, noteDirectory } from '../executorPresence';
import type { ThreadNotificationTracker } from '../pwa';
import {
  CoalescedSyncScheduler,
  advanceHeartbeatTick,
  createHeartbeatBackoffState,
  isCleanThreadsSyncResult,
  mergePartialRunners,
  pushSyncRun,
  pushTraceEvent,
  recordHeartbeatDirectoryOutcome,
  resolveThreadsSyncOutcome,
  shouldSkipScheduledThreadsSync,
  type HeartbeatBackoffState,
} from '../syncDiagnostics';
import { parseThreadKey } from '../threadKey';
import type { BuddyProfile, RunnerDevice, UnifiedThread } from '../types';
import { MAX_THREADS_PER_RUNNER } from './lazyViews';
import type { AppSharedState } from './types';

export interface ReconciledDirectorySnapshot {
  runners: RunnerDevice[];
  runnersUnresolved?: boolean;
  directoryConfirmed?: boolean;
  directoryComplete?: boolean;
  interruptedBySuspend?: boolean;
}

export interface UseThreadsAndSchedulesSyncParams {
  shared: AppSharedState;
  getActiveThreadId: () => string | null;
  pendingSubscribeThreadIdRef: MutableRefObject<string | null>;
  subscribeActiveThread: (threadId: string, prevSubId?: string | null) => Promise<void>;
  loadMessagesForThreadRef: MutableRefObject<
    | ((
        threadId: string,
        reason?: string,
        opts?: { silent?: boolean; forceReplace?: boolean },
      ) => Promise<void>)
    | null
  >;
  notificationTrackerRef: MutableRefObject<ThreadNotificationTracker>;
  syncActiveAttentionSnapshot: (
    items: readonly UnifiedThread[],
    buddyList?: readonly BuddyProfile[],
  ) => void;
}

export function useThreadsAndSchedulesSync({
  shared,
  getActiveThreadId,
  pendingSubscribeThreadIdRef,
  subscribeActiveThread,
  loadMessagesForThreadRef,
  notificationTrackerRef,
  syncActiveAttentionSnapshot,
}: UseThreadsAndSchedulesSyncParams) {
  const threadsSyncSeqRef = useRef<number>(0);
  const heartbeatBackoffRef = useRef<HeartbeatBackoffState>(createHeartbeatBackoffState());
  const liveSyncedStatusesRef = useRef<Set<'active' | 'archived'>>(new Set());
  const cleanSyncedStatusesRef = useRef<Set<'active' | 'archived'>>(new Set());
  const syncSchedulerRef = useRef<CoalescedSyncScheduler | null>(null);

  const schedulesLiveSyncedRef = useRef(false);
  const scheduleSyncTimerRef = useRef<number | null>(null);
  const schedulesInFlightRef = useRef(false);
  const schedulesRunIdRef = useRef(0);
  const schedulesActiveRunIdRef = useRef<number | null>(null);
  const pendingScheduleSyncAllRef = useRef(false);
  const scheduleListFailedRef = useRef(false);
  const pendingScheduleSyncDevicesRef = useRef<Set<string>>(new Set());

  const resetScheduleSyncState = useCallback(
    (clearSyncedOnce = false) => {
      schedulesLiveSyncedRef.current = false;
      schedulesActiveRunIdRef.current = null;
      schedulesInFlightRef.current = false;
      pendingScheduleSyncAllRef.current = false;
      scheduleListFailedRef.current = false;
      pendingScheduleSyncDevicesRef.current.clear();
      if (scheduleSyncTimerRef.current !== null) {
        window.clearTimeout(scheduleSyncTimerRef.current);
        scheduleSyncTimerRef.current = null;
      }
      shared.setSchedulesLoading(false);
      if (clearSyncedOnce) {
        shared.setSchedulesSyncedOnce(false);
        shared.setScheduleListState('loading');
      }
    },
    [shared],
  );

  const applyFullRunnerDirectorySnapshot = useCallback(
    (
      res: ReconciledDirectorySnapshot,
      syncOnlineEpoch: number,
      syncPresenceEpoch: number,
    ) => {
      if (shared.onlineEpochRef.current !== syncOnlineEpoch) return;
      const reconciledRunners = reconcileRunnersWithNewerPresence(
        res.runners,
        shared.recentPresenceByDeviceRef.current,
        syncPresenceEpoch,
      );
      const reconciledOnlineCount = reconciledRunners.filter(
        (r) => r.online && r.remoteControlEnabled,
      ).length;
      const canMergePartial = shared.runnersFreshRef.current;
      if (!res.runnersUnresolved) {
        shared.setRunners((prev) =>
          res.directoryComplete === false && canMergePartial
            ? mergePartialRunners(prev, reconciledRunners)
            : reconciledRunners,
        );
      }
      const isCurrentDirectoryEvidence =
        shared.directoryEvidenceEpochRef.current <= syncPresenceEpoch;
      if (
        shared.controllerStatusRef.current === 'online' &&
        (!res.interruptedBySuspend || res.directoryConfirmed === true) &&
        (res.directoryConfirmed !== false || reconciledOnlineCount > 0)
      ) {
        shared.setRunnersFreshTracked(
          true,
          isCurrentDirectoryEvidence ? isCompleteDirectorySnapshot(res) : undefined,
        );
        shared.setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
        if (!res.runnersUnresolved && isCurrentDirectoryEvidence) {
          const newerPresence = newerPresenceEvidence(
            shared.recentPresenceByDeviceRef.current,
            syncPresenceEpoch,
          );
          shared.setPresenceCheck((prev) =>
            noteDirectory(
              prev,
              [...reconciledRunners, ...newerPresence],
              res.directoryConfirmed !== false && res.directoryComplete !== false,
            ),
          );
        }
      } else if (isCurrentDirectoryEvidence) {
        shared.setRunnersDirectoryComplete(false);
      }
      if (!res.interruptedBySuspend && isCurrentDirectoryEvidence) {
        shared.setDeviceListState(isCompleteDirectorySnapshot(res) ? 'loaded' : 'failed');
      }
    },
    [shared],
  );

  const runThreadsSyncNow = useCallback(
    async (
      reason: string,
      mode?: 'active' | 'archived',
      limit?: number,
      force = false,
      onlyRunnerIds?: readonly string[] | null,
    ) => {
      const isTargetedRetry = Boolean(onlyRunnerIds && onlyRunnerIds.length > 0);
      if (force) {
        heartbeatBackoffRef.current = createHeartbeatBackoffState();
      }
      if (!isTargetedRetry) {
        syncSchedulerRef.current?.absorbPendingTargeted();
      }
      const targetMode = mode ?? shared.statusModeRef.current;
      const targetLimit = limit ?? shared.limitPerRunnerRef.current;
      const startAuthScope = shared.authScopeKeyRef.current;
      const startAuthSessionGen = shared.authSessionGenRef.current;
      const runId = shared.diagSeqRef.current++;
      const seq = ++threadsSyncSeqRef.current;
      const syncOnlineEpoch = shared.onlineEpochRef.current;
      const syncPresenceEpoch = shared.presenceEpochRef.current;
      const startedAt = Date.now();
      shared.setSyncDiag((prev) =>
        pushSyncRun(prev, {
          id: runId,
          target: 'threads',
          reason,
          startedAt,
          finishedAt: null,
          durationMs: null,
          outcome: 'running',
        }),
      );
      const initialTabRole = api.getTabLeadership();
      const fallbackProvenance = {
        tabRole: initialTabRole,
        ...(initialTabRole === 'standby'
          ? { leaderBuildVersion: api.getLeaderBuildVersion() ?? 'unknown' }
          : {}),
      };
      try {
        const res = await api.listThreads(targetMode, targetLimit, null, force, onlyRunnerIds);
        const finishedAt = Date.now();
        const onlineCount = res.runners.filter((r) => r.online && r.remoteControlEnabled).length;
        if (seq !== threadsSyncSeqRef.current || res.cancelled) {
          if (seq === threadsSyncSeqRef.current) {
            shared.setLoadingStatusSwitch(false);
          }
          if (
            res.cancelledByScopeReset ||
            shared.authSessionGenRef.current !== startAuthSessionGen ||
            shared.authScopeKeyRef.current !== startAuthScope ||
            !shared.authRef.current?.authenticated
          ) {
            shared.setSyncDiag((prev) =>
              prev.runs.some((r) => r.id === runId)
                ? pushSyncRun(prev, {
                    id: runId,
                    target: 'threads',
                    reason,
                    startedAt,
                    finishedAt,
                    durationMs: finishedAt - startedAt,
                    outcome: 'stale-dropped',
                  })
                : prev,
            );
            return;
          }
          shared.setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'threads',
              reason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
              threadCount: res.threads.length,
              runnerCount: res.runners.length,
              onlineRunnerCount: onlineCount,
            }),
          );
          return;
        }
        if (!isTargetedRetry) {
          if (res.authoritative !== false) {
            liveSyncedStatusesRef.current.add(targetMode);
          }
          if (isCleanThreadsSyncResult(res)) {
            cleanSyncedStatusesRef.current.add(targetMode);
          } else {
            cleanSyncedStatusesRef.current.delete(targetMode);
          }
        } else if (
          res.interruptedBySuspend ||
          res.directoryComplete === false ||
          res.errors.length > 0 ||
          (res.unhealthyRunners?.length ?? 0) > 0
        ) {
          cleanSyncedStatusesRef.current.delete(targetMode);
        }
        shared.setLoadingStatusSwitch(false);
        shared.setThreads(res.threads);
        if (!isTargetedRetry) {
          applyFullRunnerDirectorySnapshot(res, syncOnlineEpoch, syncPresenceEpoch);
        } else if (shared.onlineEpochRef.current === syncOnlineEpoch) {
          const reconciledRunners = reconcileRunnersWithNewerPresence(
            res.runners,
            shared.recentPresenceByDeviceRef.current,
            syncPresenceEpoch,
          );
          const targetSet = new Set(onlyRunnerIds!);
          const updatedById = new Map(
            reconciledRunners
              .filter((r) => targetSet.has(r.deviceId))
              .map((r) => [r.deviceId, r]),
          );
          if (updatedById.size > 0) {
            shared.setRunners((prev) => {
              let changed = false;
              const next = prev.map((r) => {
                const updated = updatedById.get(r.deviceId);
                if (!updated) return r;
                if (
                  r.online === updated.online &&
                  r.remoteControlEnabled === updated.remoteControlEnabled &&
                  r.linked === updated.linked &&
                  r.rttMs === updated.rttMs &&
                  r.path === updated.path &&
                  (r.relayVia ?? null) === (updated.relayVia ?? null) &&
                  r.transport === updated.transport &&
                  r.busy === updated.busy
                ) {
                  return r;
                }
                changed = true;
                return { ...r, ...updated };
              });
              return changed ? next : prev;
            });
          }
        }
        const nextBuddies = res.buddies ?? [];
        shared.setBuddies(nextBuddies);
        if (targetMode === 'active') {
          syncActiveAttentionSnapshot(res.threads, nextBuddies);
        } else {
          const cachedActive = api.getCachedThreads('active');
          syncActiveAttentionSnapshot(cachedActive?.threads ?? [], nextBuddies);
        }
        notificationTrackerRef.current.seedThreads([
          ...res.threads,
          ...nextBuddies
            .filter((b): b is BuddyProfile & { canonicalThreadId: string } =>
              Boolean(b.canonicalThreadId),
            )
            .map((b) => ({ id: b.canonicalThreadId, running: b.running, needsYou: b.needsYou })),
        ]);
        const pendingSubId = pendingSubscribeThreadIdRef.current;
        if (
          pendingSubId &&
          pendingSubId === getActiveThreadId() &&
          shared.controllerStatusRef.current === 'online'
        ) {
          const parsedPending = parseThreadKey(pendingSubId);
          const runnerNowOnline = parsedPending
            ? res.runners.some(
                (r) =>
                  r.deviceId === parsedPending.executorId && r.online && r.remoteControlEnabled,
              )
            : false;
          if (runnerNowOnline) {
            void subscribeActiveThread(pendingSubId);
            void loadMessagesForThreadRef.current?.(pendingSubId, 'sync:subscribe', {
              silent: true,
            });
          }
        }
        if (res.errors.length > 0) {
          for (const e of res.errors) {
            shared.appendLog({
              at: finishedAt,
              level: 'warn',
              message: `设备同步失败 (${e.executorName}): ${e.error}`,
            });
          }
          if (import.meta.env.DEV) {
            console.warn('[nara:sync] runner errors', {
              reason,
              durationMs: finishedAt - startedAt,
              errors: res.errors,
            });
          }
        } else if (import.meta.env.DEV) {
          console.debug('[nara:sync] ok', {
            reason,
            durationMs: finishedAt - startedAt,
            threads: res.threads.length,
            buddies: nextBuddies.length,
            onlineRunners: onlineCount,
          });
        }
        if (!isTargetedRetry && !res.interruptedBySuspend) {
          heartbeatBackoffRef.current = recordHeartbeatDirectoryOutcome(
            heartbeatBackoffRef.current,
            res.directoryConfirmed !== false,
          );
        }
        shared.setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: resolveThreadsSyncOutcome(res),
            threadCount: res.threads.length,
            runnerCount: res.runners.length,
            onlineRunnerCount: onlineCount,
            ...(res.directoryConfirmed !== undefined
              ? { directoryConfirmed: res.directoryConfirmed }
              : {}),
            ...(res.directoryComplete !== undefined
              ? { directoryComplete: res.directoryComplete }
              : {}),
            runnerErrors: res.errors,
            unhealthyRunners: res.unhealthyRunners ?? res.errors,
            ...(res.interruptedRunnerIds ? { interruptedRunnerIds: res.interruptedRunnerIds } : {}),
          }),
        );
        if (res.errors && res.errors.length > 0) {
          const provenance = res.syncProvenance ?? fallbackProvenance;
          for (const runnerErr of res.errors) {
            const errorCode = classifySyncErrorCode(runnerErr.error, runnerErr.errorCode);
            diagnosticsReporter.record({
              ts: finishedAt,
              level: 'error',
              category: 'sync-error',
              code: errorCode,
              runnerId: runnerErr.executorId,
              message: `Runner sync failed (${errorCode})`,
              meta: {
                reason,
                durationMs: finishedAt - startedAt,
                tabRole: provenance.tabRole,
                ...(provenance.tabRole === 'standby'
                  ? { leaderBuildVersion: provenance.leaderBuildVersion ?? 'unknown' }
                  : {}),
              },
            });
          }
        }
        if (
          res.interruptedBySuspend &&
          typeof document !== 'undefined' &&
          document.visibilityState === 'visible' &&
          shared.controllerStatusRef.current === 'online'
        ) {
          const retryIds =
            res.interruptedRunnerIds && res.interruptedRunnerIds.length > 0
              ? res.interruptedRunnerIds
              : null;
          syncSchedulerRef.current?.request('suspend-wake', false, retryIds);
        }
      } catch (err) {
        const finishedAt = Date.now();
        if (seq !== threadsSyncSeqRef.current) {
          if (
            shared.authSessionGenRef.current !== startAuthSessionGen ||
            shared.authScopeKeyRef.current !== startAuthScope ||
            !shared.authRef.current?.authenticated
          ) {
            shared.setSyncDiag((prev) =>
              prev.runs.some((r) => r.id === runId)
                ? pushSyncRun(prev, {
                    id: runId,
                    target: 'threads',
                    reason,
                    startedAt,
                    finishedAt,
                    durationMs: finishedAt - startedAt,
                    outcome: 'stale-dropped',
                  })
                : prev,
            );
            return;
          }
          shared.setSyncDiag((prev) =>
            pushSyncRun(prev, {
              id: runId,
              target: 'threads',
              reason,
              startedAt,
              finishedAt,
              durationMs: finishedAt - startedAt,
              outcome: 'stale-dropped',
            }),
          );
          return;
        }
        cleanSyncedStatusesRef.current.delete(targetMode);
        shared.setLoadingStatusSwitch(false);
        if (!isTargetedRetry) {
          if (shared.directoryEvidenceEpochRef.current <= syncPresenceEpoch) {
            shared.setDeviceListState('failed');
          }
          heartbeatBackoffRef.current = recordHeartbeatDirectoryOutcome(
            heartbeatBackoffRef.current,
            false,
          );
        }
        const message = err instanceof Error ? err.message : String(err);
        const rawCode =
          err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
        const errorCode = classifySyncErrorCode(message, rawCode);
        const errProvenance =
          err && typeof err === 'object'
            ? (
                err as {
                  syncProvenance?: { tabRole: 'leader' | 'standby'; leaderBuildVersion?: string };
                }
              ).syncProvenance
            : undefined;
        const provenance = errProvenance ?? fallbackProvenance;
        shared.appendLog({
          at: finishedAt,
          level: 'error',
          message: `同步任务失败 (${reason}): ${message}`,
        });
        diagnosticsReporter.record({
          ts: finishedAt,
          level: 'error',
          category: 'sync-error',
          code: errorCode,
          message: `Tasks sync failed (${errorCode})`,
          meta: {
            reason,
            durationMs: finishedAt - startedAt,
            tabRole: provenance.tabRole,
            ...(provenance.tabRole === 'standby'
              ? { leaderBuildVersion: provenance.leaderBuildVersion ?? 'unknown' }
              : {}),
          },
        });
        shared.setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt,
            finishedAt,
            durationMs: finishedAt - startedAt,
            outcome: 'error',
            error: message,
          }),
        );
      }
    },
    [
      applyFullRunnerDirectorySnapshot,
      getActiveThreadId,
      loadMessagesForThreadRef,
      notificationTrackerRef,
      pendingSubscribeThreadIdRef,
      shared,
      subscribeActiveThread,
      syncActiveAttentionSnapshot,
    ],
  );

  const showOlderThreads = useCallback(
    (reason: string) => {
      shared.setLimitPerRunner(MAX_THREADS_PER_RUNNER);
      shared.limitPerRunnerRef.current = MAX_THREADS_PER_RUNNER;
      const work = () =>
        runThreadsSyncNow(reason, shared.statusModeRef.current, MAX_THREADS_PER_RUNNER);
      void (syncSchedulerRef.current ? syncSchedulerRef.current.trackExternal(work) : work());
    },
    [runThreadsSyncNow, shared],
  );

  useEffect(() => {
    const scheduler = new CoalescedSyncScheduler({
      debounceMs: 180,
      run: (reason, runnerIds, meta) => {
        if (
          shouldSkipScheduledThreadsSync({
            reason,
            runnerIds,
            visibleOnly: meta?.visibleOnly,
            requirePrimaryOnline: meta?.requirePrimaryOnline,
            visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'visible',
            controllerOnline: shared.controllerStatusRef.current === 'online',
          })
        ) {
          return Promise.resolve();
        }
        if (meta?.heartbeatOnly) {
          const navOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
          const decision = advanceHeartbeatTick(heartbeatBackoffRef.current, navOnline);
          heartbeatBackoffRef.current = decision.nextState;
          if (!decision.shouldRun) {
            return Promise.resolve();
          }
        }
        return runThreadsSyncNow(reason, undefined, undefined, false, runnerIds);
      },
      onCoalesced: (reason) => {
        const now = Date.now();
        const runId = shared.diagSeqRef.current++;
        shared.setSyncDiag((prev) =>
          pushSyncRun(prev, {
            id: runId,
            target: 'threads',
            reason,
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
            outcome: 'coalesced',
          }),
        );
      },
      onQueueChange: (queuedReason) => {
        shared.setSyncDiag((prev) =>
          prev.queuedThreadsReason === queuedReason
            ? prev
            : { ...prev, queuedThreadsReason: queuedReason },
        );
      },
    });
    syncSchedulerRef.current = scheduler;
    return () => {
      scheduler.dispose();
      syncSchedulerRef.current = null;
    };
  }, [runThreadsSyncNow, shared]);

  const scheduleThreadsSync = useCallback(
    (reason: string, immediate = false, onlyRunnerIds?: readonly string[] | null) => {
      if (
        shouldSkipScheduledThreadsSync({
          reason,
          runnerIds: onlyRunnerIds,
          visibilityState: typeof document !== 'undefined' ? document.visibilityState : 'visible',
          controllerOnline: shared.controllerStatusRef.current === 'online',
        })
      ) {
        return;
      }
      if (syncSchedulerRef.current) {
        syncSchedulerRef.current.request(reason, immediate, onlyRunnerIds);
      } else {
        void runThreadsSyncNow(reason, undefined, undefined, false, onlyRunnerIds);
      }
    },
    [runThreadsSyncNow, shared],
  );

  const refreshSchedulesNow = useCallback(
    async (force = false, targetDeviceIds?: readonly string[] | null) => {
      if (!shared.authRef.current?.authenticated) return;
      const startAuthScope = shared.authScopeKeyRef.current;
      const startAuthSessionGen = shared.authSessionGenRef.current;
      const isStaleScheduleRun = () =>
        shared.authSessionGenRef.current !== startAuthSessionGen ||
        shared.authScopeKeyRef.current !== startAuthScope ||
        !shared.authRef.current?.authenticated;
      const normalizedTargets =
        targetDeviceIds && targetDeviceIds.length > 0 ? [...new Set(targetDeviceIds)] : null;
      if (schedulesActiveRunIdRef.current !== null) {
        if (normalizedTargets) {
          for (const id of normalizedTargets) pendingScheduleSyncDevicesRef.current.add(id);
        } else {
          pendingScheduleSyncAllRef.current = true;
        }
        return;
      }
      const runId = ++schedulesRunIdRef.current;
      schedulesActiveRunIdRef.current = runId;
      schedulesInFlightRef.current = true;
      shared.setSchedulesLoading(true);
      try {
        const res = await api.listSchedules(force, normalizedTargets);
        if (isStaleScheduleRun()) {
          return;
        }
        if (res.interruptedBySuspend) {
          schedulesLiveSyncedRef.current = false;
          if (
            typeof document !== 'undefined' &&
            document.visibilityState === 'visible' &&
            shared.controllerStatusRef.current === 'online'
          ) {
            if (normalizedTargets) {
              for (const id of normalizedTargets) pendingScheduleSyncDevicesRef.current.add(id);
            } else {
              pendingScheduleSyncAllRef.current = true;
            }
          }
          return;
        }
        shared.setSchedules(res.schedules);
        if (res.errors.length > 0 || res.directoryComplete === false || res.noDeviceRead === true) {
          schedulesLiveSyncedRef.current = false;
          scheduleListFailedRef.current = true;
          shared.setScheduleListState('failed');
          if (res.noDeviceRead === true) {
            shared.setSchedulesSyncedOnce(false);
          }
        } else if (!normalizedTargets) {
          schedulesLiveSyncedRef.current = true;
          scheduleListFailedRef.current = false;
          shared.setScheduleListState('loaded');
          shared.setSchedulesSyncedOnce(true);
        } else if (scheduleListFailedRef.current) {
          pendingScheduleSyncAllRef.current = true;
        }
        if (res.schedules.length > 0) {
          shared.setSchedulesSyncedOnce(true);
        }
        shared.setFailedScheduleRunnerIds((prev) => {
          const next = new Set(prev);
          if (!normalizedTargets) {
            next.clear();
          } else {
            for (const id of normalizedTargets) next.delete(id);
          }
          for (const err of res.errors) {
            next.add(err.executorId);
          }
          return next;
        });
        if (res.errors.length > 0) {
          shared.setSyncDiag((prev) => {
            let next = prev;
            for (const err of res.errors) {
              next = pushTraceEvent(next, {
                id: shared.diagSeqRef.current++,
                at: Date.now(),
                deviceId: err.executorId,
                channel: 'maker:schedule:list',
                detail: `error: ${err.error}`,
              });
            }
            return next;
          });
        }
      } catch (err) {
        if (isStaleScheduleRun()) {
          return;
        }
        schedulesLiveSyncedRef.current = false;
        scheduleListFailedRef.current = true;
        shared.setScheduleListState('failed');
        shared.setSyncDiag((prev) =>
          pushTraceEvent(prev, {
            id: shared.diagSeqRef.current++,
            at: Date.now(),
            deviceId: normalizedTargets?.join(',') ?? 'all',
            channel: 'maker:schedule:list',
            detail: `error: ${err instanceof Error ? err.message : String(err)}`,
          }),
        );
      } finally {
        if (schedulesActiveRunIdRef.current === runId) {
          schedulesActiveRunIdRef.current = null;
          schedulesInFlightRef.current = false;
          shared.setSchedulesLoading(false);
          if (
            shared.authRef.current?.authenticated &&
            (pendingScheduleSyncAllRef.current || pendingScheduleSyncDevicesRef.current.size > 0)
          ) {
            if (scheduleSyncTimerRef.current !== null) {
              window.clearTimeout(scheduleSyncTimerRef.current);
              scheduleSyncTimerRef.current = null;
            }
            if (pendingScheduleSyncAllRef.current) {
              pendingScheduleSyncAllRef.current = false;
              pendingScheduleSyncDevicesRef.current.clear();
              void refreshSchedulesNow(false, null);
            } else {
              const queued = [...pendingScheduleSyncDevicesRef.current];
              pendingScheduleSyncDevicesRef.current.clear();
              void refreshSchedulesNow(false, queued);
            }
          }
        }
      }
    },
    [shared],
  );

  const scheduleSchedulesSync = useCallback(
    (immediate = false, targetDeviceId?: string | null) => {
      if (targetDeviceId) {
        pendingScheduleSyncDevicesRef.current.add(targetDeviceId);
      } else {
        pendingScheduleSyncAllRef.current = true;
      }
      if (scheduleSyncTimerRef.current !== null) {
        window.clearTimeout(scheduleSyncTimerRef.current);
        scheduleSyncTimerRef.current = null;
      }
      const flush = () => {
        const all = pendingScheduleSyncAllRef.current;
        const devices = [...pendingScheduleSyncDevicesRef.current];
        pendingScheduleSyncAllRef.current = false;
        pendingScheduleSyncDevicesRef.current.clear();
        if (!all && devices.length === 0) return;
        void refreshSchedulesNow(false, all ? null : devices);
      };
      if (immediate) {
        flush();
        return;
      }
      scheduleSyncTimerRef.current = window.setTimeout(() => {
        scheduleSyncTimerRef.current = null;
        flush();
      }, 250);
    },
    [refreshSchedulesNow],
  );

  useEffect(() => {
    return () => {
      if (scheduleSyncTimerRef.current !== null) {
        window.clearTimeout(scheduleSyncTimerRef.current);
        scheduleSyncTimerRef.current = null;
      }
    };
  }, []);

  const applyHydratedThreadsSnapshot = useCallback(
    (mode: 'active' | 'archived'): boolean => {
      if (liveSyncedStatusesRef.current.has(mode)) return false;
      const cached = api.getCachedThreads(mode);
      if (!cached) {
        return false;
      }
      shared.setThreads(cached.threads);
      shared.setRunners(cached.runners);
      const cachedBuddies = cached.buddies ?? [];
      shared.setBuddies(cachedBuddies);
      if (mode === 'active') {
        syncActiveAttentionSnapshot(cached.threads, cachedBuddies);
      } else {
        const cachedActive = api.getCachedThreads('active');
        syncActiveAttentionSnapshot(cachedActive?.threads ?? [], cachedBuddies);
      }
      notificationTrackerRef.current.seedThreads([
        ...cached.threads,
        ...cachedBuddies
          .filter((b): b is BuddyProfile & { canonicalThreadId: string } =>
            Boolean(b.canonicalThreadId),
          )
          .map((b) => ({ id: b.canonicalThreadId, running: b.running, needsYou: b.needsYou })),
      ]);
      return true;
    },
    [notificationTrackerRef, shared, syncActiveAttentionSnapshot],
  );

  const handleRefreshRunners = useCallback(() => {
    const startScope = shared.authScopeKeyRef.current;
    if (!startScope) return;
    const syncOnlineEpoch = shared.onlineEpochRef.current;
    const runRefresh = (attempt: number) => {
      const syncPresenceEpoch = shared.presenceEpochRef.current;
      void api
        .listRunners()
        .then((res) => {
          if (shared.authScopeKeyRef.current !== startScope) return;
          if (shared.onlineEpochRef.current !== syncOnlineEpoch) return;
          if (res.interruptedBySuspend) {
            if (
              attempt === 0 &&
              typeof document !== 'undefined' &&
              document.visibilityState === 'visible' &&
              shared.controllerStatusRef.current === 'online'
            ) {
              window.setTimeout(() => {
                if (
                  shared.authScopeKeyRef.current === startScope &&
                  shared.onlineEpochRef.current === syncOnlineEpoch &&
                  typeof document !== 'undefined' &&
                  document.visibilityState === 'visible' &&
                  shared.controllerStatusRef.current === 'online'
                ) {
                  runRefresh(1);
                }
              }, 250);
            }
            return;
          }
          if (Array.isArray(res.runners)) {
            const reconciledRunners = reconcileRunnersWithNewerPresence(
              res.runners,
              shared.recentPresenceByDeviceRef.current,
              syncPresenceEpoch,
            );
            const reconciledOnlineCount = reconciledRunners.filter(
              (r) => r.online && r.remoteControlEnabled,
            ).length;
            const hasReconciledRunners = reconciledRunners.length > 0;
            if (res.directoryConfirmed !== false || reconciledOnlineCount > 0) {
              const canMergePartial = shared.runnersFreshRef.current;
              shared.setRunners((prev) =>
                res.directoryComplete === false && canMergePartial
                  ? mergePartialRunners(prev, reconciledRunners)
                  : reconciledRunners,
              );
            } else if (!shared.runnersFreshRef.current) {
              shared.setRunners((prev) => {
                const demoted = prev.some((r) => r.online || r.rttMs !== null)
                  ? prev.map((r) =>
                      r.online || r.rttMs !== null ? { ...r, online: false, rttMs: null } : r,
                    )
                  : prev;
                const preserved =
                  shared.controllerStatusRef.current === 'online'
                    ? reconcileRunnersWithNewerPresence(
                        demoted,
                        shared.recentPresenceByDeviceRef.current,
                        0,
                      )
                    : demoted;
                return hasReconciledRunners
                  ? mergePartialRunners(preserved, reconciledRunners)
                  : preserved;
              });
            } else if (hasReconciledRunners) {
              shared.setRunners((prev) => mergePartialRunners(prev, reconciledRunners));
            }
            const isCurrentDirectoryEvidence =
              shared.directoryEvidenceEpochRef.current <= syncPresenceEpoch;
            if (isCurrentDirectoryEvidence) {
              shared.setDeviceListState(isCompleteDirectorySnapshot(res) ? 'loaded' : 'failed');
            }
            if (
              shared.controllerStatusRef.current === 'online' &&
              (res.directoryConfirmed !== false || reconciledOnlineCount > 0)
            ) {
              shared.setRunnersFreshTracked(
                true,
                isCurrentDirectoryEvidence ? isCompleteDirectorySnapshot(res) : undefined,
              );
              shared.setLiveOnlineDeviceIds((prev) => (prev.size > 0 ? new Set() : prev));
              if (isCurrentDirectoryEvidence) {
                shared.setPresenceCheck((prev) => noteDirectory(prev, reconciledRunners, false));
              }
            } else if (isCurrentDirectoryEvidence) {
              shared.setRunnersDirectoryComplete(false);
            }
          }
        })
        .catch(() => {
          if (
            shared.authScopeKeyRef.current === startScope &&
            shared.onlineEpochRef.current === syncOnlineEpoch &&
            shared.directoryEvidenceEpochRef.current <= syncPresenceEpoch
          ) {
            shared.setDeviceListState('failed');
          }
        });
    };
    runRefresh(0);
  }, [shared]);

  return {
    threadsSyncSeqRef,
    heartbeatBackoffRef,
    liveSyncedStatusesRef,
    cleanSyncedStatusesRef,
    syncSchedulerRef,
    schedulesLiveSyncedRef,
    schedulesInFlightRef,
    resetScheduleSyncState,
    applyFullRunnerDirectorySnapshot,
    runThreadsSyncNow,
    showOlderThreads,
    scheduleThreadsSync,
    refreshSchedulesNow,
    scheduleSchedulesSync,
    applyHydratedThreadsSnapshot,
    handleRefreshRunners,
  };
}
