import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { reconcileTaskTags, type TaskTag } from '@cindy/maker-shared';
import type { MessageSender } from '@cindy/maker-shared/message-sender';
import { navigateRemoteSettings } from '@cindy/maker-shared/settings-navigation';
import { buildAgentNetSettingsTarget } from '../agentNetPrompt';
import { api } from '../api';
import {
  checkArchiveBoundSchedule,
  collectArchiveBoundSchedules,
  deleteArchiveBoundSchedules,
  listArchiveScheduleExecutorIds,
  listArchiveWorkerThreadIds,
  readArchiveScheduleIndex,
  readLeadRosterWorkerIds,
  type ArchiveBoundSchedule,
} from '../archiveBoundSchedules';
import { updateCachedTagCatalog } from '../components/ThreadContextMenu';
import { threadDraftSync } from '../draftSync';
import { withFileTabLine } from '../filePreview';
import { formatThreadDisplayTitle, type MessageKey } from '../i18n';
import { removeDeletedMessages } from '../messageOrder';
import { listAttentionThreadsForBuddy, listThreadsForBuddy } from '../net/buddies';
import { readRemotePush } from '../net/remoteEvents';
import {
  buildRosterWorkerThreads,
  resolveMessageSenderHome,
  resolveMessageSenderTarget,
} from '../orca';
import { isOrcaWorkerActivityThread } from '../orcaWorkerActivity';
import {
  ORCA_WORKER_ARCHIVE_REFUSAL_KEYS,
  OrcaWorkerArchiveKeptError,
  setThreadArchiveStatus,
} from '../orcaWorkerArchive';
import { hasRunningTurn, pluginPageBaseThread } from '../pluginPageActivity';
import { shouldAutoOpenMobileDrawer } from '../responsive';
import { routesEqual, scrollToDomFragment, type InternalNaraLink } from '../router';
import {
  isFailureReconcileConclusive,
  resolveScheduleActiveFailure,
  schedulePendingReadCount,
} from '../schedules';
import {
  TaskMoveMembers,
  cancelAllTaskMoves,
  cancelTaskMove,
  isThreadTurnRunning,
  moveTaskAfterTurn,
  moveTaskNow,
  taskMoveMemberIds,
  taskMoveTargetName,
  type RunningTaskMoveChoice,
  type TaskMoveMemberState,
} from '../runningTaskMove';
import type { buildThreadScheduleIndex } from '../schedules';
import {
  archivesWithoutWorktreeNotice,
  buildThreadShareUrl,
  copyTextToClipboard,
  isDirtyWorktreePreflight,
} from '../threadContextMenuModel';
import { makeThreadKey, parseThreadKey } from '../threadKey';
import {
  BoundedActivityJournal,
  canApplyLocalMarkReadClear,
  hasBlockingPendingInteraction,
  isMarkUnreadConfirmationCurrent,
  markReadSupportKey,
  pruneUnsupportedKeysForDevice,
} from '../threadMarkRead';
import { resolveThreadWaitingOn } from '../net/threadAggregator/normalize';
import { parseRowKey, pickThreadAfterRemoval } from '../threadRemovalNavigation';
import type { ThreadSessionStore } from '../threadSessionStore';
import { getThreadTabsState, openThreadFeatureTab } from '../threadTabs';
import type {
  BuddyProfile,
  RunScheduleNowResult,
  RunnerDevice,
  ScheduleRunEntry,
  UnifiedSchedule,
  UnifiedThread,
  WorktreeRemovalPreflight,
} from '../types';
import { createUnarchiveAfterSend } from '../unarchiveAfterSend';
import { buildBuddyCanonicalStub } from './lazyViews';
import type {
  AppSharedState,
  RunningMovePromptState,
  TaskMoveNoticeEntry,
  ThreadContextMenuState,
  ThreadModalState,
  ToastAction,
  ToastNoticeState,
} from './types';
import { archivedTaskOf, canUndoArchive, undoArchive, type ArchivedTask } from './archiveUndo';
import type { useActiveThreadSession } from './useActiveThreadSession';
import type { useAppNotifications } from './useAppNotifications';
import type { useAppPreferences } from './useAppPreferences';
import type { useAppRouting, useRouteThreadReconciliation } from './useAppRouting';
import type { useOrcaCollab } from './useOrcaCollab';
import type {
  usePendingCreationsState,
  usePendingThreadCreations,
} from './usePendingThreadCreations';
import type { useThreadsAndSchedulesSync } from './useThreadsAndSchedulesSync';

function stripThreadFromBuddies(
  buddies: BuddyProfile[],
  targetId: string,
): BuddyProfile[] {
  return buddies.map((b) => {
    const touchesCanonical = b.canonicalThreadId === targetId;
    const touchesMember = b.memberThreadIds?.includes(targetId);
    if (!touchesCanonical && !touchesMember) return b;
    return {
      ...b,
      ...(touchesCanonical ? { canonicalThreadId: null, canonicalSessionId: null } : {}),
      ...(touchesMember && b.memberThreadIds
        ? { memberThreadIds: b.memberThreadIds.filter((id) => id !== targetId) }
        : {}),
    };
  });
}

export interface UseThreadActionsParams {
  shared: AppSharedState;
  store: ThreadSessionStore;
  prefs: ReturnType<typeof useAppPreferences>;
  routing: ReturnType<typeof useAppRouting>;
  routeActions: ReturnType<typeof useRouteThreadReconciliation>;
  session: ReturnType<typeof useActiveThreadSession>;
  sync: ReturnType<typeof useThreadsAndSchedulesSync>;
  pendingState: ReturnType<typeof usePendingCreationsState>;
  pendingActions: ReturnType<typeof usePendingThreadCreations>;
  orca: ReturnType<typeof useOrcaCollab>;
  notifications?: Pick<
    ReturnType<typeof useAppNotifications>,
    'readReceiptGateRef' | 'workerReadReceiptGateRef' | 'setReadReceiptTick' | 'setThreadActiveAttention'
  >;
  authScopeKey: string;
  threadDraftScope: string;
  threads: UnifiedThread[];
  deepLinkThread: UnifiedThread | null;
  activeBuddy: BuddyProfile | null;
  activeThread: UnifiedThread | null;
  threadById: Map<string, UnifiedThread>;
  runners: RunnerDevice[];
  scheduleIndex: ReturnType<typeof buildThreadScheduleIndex>;
  setActiveAnnouncementSlug: Dispatch<SetStateAction<string | null>>;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  tp: (
    count: number,
    one: MessageKey,
    other: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
}

const TOAST_MS = 2_800;
const ACTION_TOAST_MS = 8_000;

export function useThreadActions({
  shared,
  store,
  prefs,
  routing,
  routeActions,
  session,
  sync,
  pendingState,
  pendingActions,
  orca,
  notifications,
  authScopeKey,
  threadDraftScope,
  threads,
  deepLinkThread,
  activeBuddy,
  activeThread,
  threadById,
  runners,
  scheduleIndex,
  setActiveAnnouncementSlug,
  t,
  tp,
}: UseThreadActionsParams) {
  const { isMobile, setMobileDrawerOpen } = prefs;
  const {
    route,
    routeRef,
    backgroundRouteRef,
    threadTabsRef,
    fragmentScrollCleanupRef,
    updateThreadTabs,
    navigate,
  } = routing;
  const { leaveActiveThread } = routeActions;
  const { openThread, handleLoadOlderMessages } = session;
  const { scheduleThreadsSync, scheduleSchedulesSync } = sync;
  const { pendingCreationsRef, setNewThreadOpen, setNewThreadExecutorId, setNewThreadWorkingDir } =
    pendingState;
  const { handleThreadCreated } = pendingActions;
  const { activeLeadWorkerThreads, sidebarThreads } = orca;
  const orcaWorkers = orca.orcaTeam.workers;
  const [threadContextMenu, setThreadContextMenu] = useState<ThreadContextMenuState | null>(null);
  const [renamingThreadId, setRenamingThreadId] = useState<string | null>(null);
  const [threadModal, setThreadModal] = useState<ThreadModalState | null>(null);
  const [forkingMessageClientId, setForkingMessageClientId] = useState<string | null>(null);
  const [toastNotice, setToastNotice] = useState<ToastNoticeState | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const toastMsRef = useRef(TOAST_MS);

  const holdToast = useCallback((held: boolean) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    if (held) return;
    toastTimerRef.current = window.setTimeout(() => {
      setToastNotice(null);
      toastTimerRef.current = null;
    }, toastMsRef.current);
  }, []);

  const closeToast = useCallback(() => {
    holdToast(true);
    setToastNotice(null);
  }, [holdToast]);

  const showToast = useCallback(
    (message: string, kind: 'info' | 'error' = 'info', action?: ToastAction) => {
      setToastNotice({ id: Date.now() + Math.random(), message, kind, ...(action ? { action } : {}) });
      toastMsRef.current = action ? ACTION_TOAST_MS : TOAST_MS;
      holdToast(false);
    },
    [holdToast],
  );

  useEffect(() => {
    return () => {
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
    };
  }, []);

  const handleToggleSchedulePause = useCallback(
    async (schedule: UnifiedSchedule) => {
      if (schedule.status === 'active') {
        await api.pauseSchedule(schedule.id);
        shared.setSchedules((prev) =>
          prev.map((item) =>
            item.id === schedule.id
              ? {
                  ...item,
                  status: 'paused',
                  running: false,
                  unreadCount: 0,
                  unreadFailedCount: 0,
                  pendingReadCount: 0,
                }
              : item,
          ),
        );
      } else {
        await api.resumeSchedule(schedule.id);
        shared.setSchedules((prev) =>
          prev.map((item) => (item.id === schedule.id ? { ...item, status: 'active' } : item)),
        );
      }
      scheduleSchedulesSync(false, schedule.executorId);
    },
    [scheduleSchedulesSync, shared],
  );

  const handleRunScheduleNow = useCallback(
    async (schedule: UnifiedSchedule): Promise<RunScheduleNowResult> => {
      const res = await api.runScheduleNow(schedule.id);
      shared.setSchedules((prev) =>
        prev.map((item) => (item.id === schedule.id ? { ...item, running: true } : item)),
      );
      scheduleSchedulesSync(false, schedule.executorId);
      return res;
    },
    [scheduleSchedulesSync, shared],
  );

  const handleDeleteSchedule = useCallback(
    async (
      schedule: Pick<
        UnifiedSchedule,
        'id' | 'executorId' | 'source' | 'workingDir' | 'projectConfigId'
      >,
    ) => {
      await api.deleteSchedule(schedule.id, {
        source: schedule.source,
        workingDir: schedule.workingDir,
        projectConfigId: schedule.projectConfigId,
      });
      shared.setSchedules((prev) => prev.filter((item) => item.id !== schedule.id));
      if (routeRef.current.kind === 'automations' && routeRef.current.scheduleId === schedule.id) {
        navigate({ kind: 'automations' });
      }
      scheduleSchedulesSync(false, schedule.executorId);
    },
    [navigate, routeRef, scheduleSchedulesSync, shared],
  );

  const handleScheduleHydrated = useCallback(
    (full: UnifiedSchedule) => {
      shared.setSchedules((prev) => prev.map((item) => (item.id === full.id ? full : item)));
    },
    [shared],
  );

  const handleLatestRunLoaded = useCallback(
    (
      scheduleId: string,
      latest: ScheduleRunEntry,
      runs?: readonly ScheduleRunEntry[],
      limit?: number,
    ) => {
      shared.setSchedules((prev) =>
        prev.map((item) => {
          if (item.id !== scheduleId) return item;
          const resolved = runs
            ? resolveScheduleActiveFailure(runs, limit ?? runs.length + 1, item)
            : null;
          const clearPending = Boolean(
            runs && resolved && isFailureReconcileConclusive(runs, limit ?? runs.length + 1, resolved),
          );
          const { pendingFailureReconcile: _cleared, ...base } = item;
          return {
            ...base,
            ...(resolved ?? {}),
            ...(!clearPending && item.pendingFailureReconcile
              ? { pendingFailureReconcile: true as const }
              : {}),
            latestRunStatus: latest.status,
            latestRunAt: latest.firedAt,
            latestRunSessionId: latest.sessionId,
            latestRunThreadId: latest.threadId,
          };
        }),
      );
    },
    [shared],
  );

  const handleMarkScheduleRunsRead = useCallback(
    async (schedule: UnifiedSchedule) => {
      const pendingCount = schedulePendingReadCount(schedule);
      if (pendingCount === 0) return;
      await api.markScheduleRunsRead(schedule.id);
      shared.setSchedules((prev) =>
        prev.map((item) =>
          item.id === schedule.id && schedulePendingReadCount(item) === pendingCount
            ? { ...item, unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 0 }
            : item,
        ),
      );
    },
    [shared],
  );

  const handleOpenAutomation = useCallback(
    (schedule: UnifiedSchedule) => {
      shared.setAccountOpen(false);
      if (isMobile) setMobileDrawerOpen(false);
      navigate({ kind: 'automations', scheduleId: schedule.id });
    },
    [isMobile, navigate, setMobileDrawerOpen, shared],
  );

  const handleOpenAutomationById = useCallback(
    (executorId: string, scheduleId: string) => {
      shared.setAccountOpen(false);
      if (isMobile) setMobileDrawerOpen(false);
      navigate({ kind: 'automations', scheduleId: makeThreadKey(executorId, scheduleId) });
    },
    [isMobile, navigate, setMobileDrawerOpen, shared],
  );

  const handleOpenThreadById = useCallback(
    (threadId: string, hash?: string) => {
      const existing = threadById.get(threadId);
      if (existing) {
        void openThread(
          existing,
          existing.isBuddyThread ? 'buddy' : 'threads',
          hash ? { hash } : undefined,
        );
      } else {
        navigate(
          { kind: 'threads', statusMode: 'active', threadId },
          false,
          hash ? { hash } : undefined,
        );
      }
      if (isMobile) setMobileDrawerOpen(false);
    },
    [isMobile, navigate, openThread, setMobileDrawerOpen, threadById],
  );

  const senderLeadId = activeThread?.id;
  const resolveSenderTarget = useCallback(
    (thread: UnifiedThread, sender: MessageSender) =>
      resolveMessageSenderTarget(thread, sender, thread.id === senderLeadId ? orcaWorkers : []),
    [senderLeadId, orcaWorkers],
  );
  const resolveSenderHome = useCallback(
    (thread: UnifiedThread, sender: MessageSender) =>
      resolveMessageSenderHome(thread, resolveSenderTarget(thread, sender), (threadId) =>
        threadById.get(threadId),
      ),
    [resolveSenderTarget, threadById],
  );
  const openOrcaWorker = useCallback(
    (lead: UnifiedThread, workerSessionId: string, hash?: string) => {
      if (store.getTargetThreadId() !== lead.id) {
        void openThread(lead, 'threads', { syncUrl: false });
      }
      navigate(
        {
          kind: 'threads',
          statusMode: lead.status === 'archived' ? 'archived' : shared.statusModeRef.current,
          threadId: lead.id,
          workerId: workerSessionId,
        },
        false,
        hash ? { hash } : undefined,
      );
    },
    [navigate, openThread, shared.statusModeRef, store],
  );
  const handleOpenMessageSender = useCallback(
    (thread: UnifiedThread, sender: MessageSender) => {
      const target = resolveSenderTarget(thread, sender);
      if (!target) return;
      if (!target.worker) {
        handleOpenThreadById(target.threadId, target.hash);
        return;
      }
      openOrcaWorker(thread, target.worker.sessionId, target.hash);
    },
    [handleOpenThreadById, openOrcaWorker, resolveSenderTarget],
  );

  const handleOpenAgentNetSettingsFromStatus = useCallback(
    async (deviceId: string) => {
      const scopeAtStart = shared.authScopeKeyRef.current;
      const target = buildAgentNetSettingsTarget(deviceId);
      if (!target) {
        showToast(t('settingsLink.unavailable'), 'error');
        return;
      }
      try {
        await navigateRemoteSettings(
          target,
          () => api.navigateDeviceSettings(target),
          () => undefined,
        );
        if (shared.authScopeKeyRef.current !== scopeAtStart) return;
        showToast(t('settingsLink.opened'), 'info');
      } catch {
        if (shared.authScopeKeyRef.current !== scopeAtStart) return;
        showToast(t('settingsLink.unavailable'), 'error');
      }
    },
    [shared.authScopeKeyRef, showToast, t],
  );

  const findThreadById = useCallback(
    (threadId: string): UnifiedThread | null => {
      const fromList = threads.find((th) => th.id === threadId);
      if (fromList) return fromList;
      if (deepLinkThread?.id === threadId) return deepLinkThread;
      if (activeBuddy) {
        const stub = buildBuddyCanonicalStub(activeBuddy);
        if (stub && stub.id === threadId) return stub;
      }
      return null;
    },
    [threads, deepLinkThread, activeBuddy],
  );

  const patchThreadInUiState = useCallback(
    (threadId: string, updater: (prev: UnifiedThread) => UnifiedThread) => {
      shared.setThreads((prev) => {
        let changed = false;
        const next = prev.map((th) => {
          if (th.id !== threadId) return th;
          changed = true;
          return updater(th);
        });
        if (changed) shared.threadsRef.current = next;
        return changed ? next : prev;
      });
      shared.setDeepLinkThread((prev) => (prev?.id === threadId ? updater(prev) : prev));
    },
    [shared],
  );

  const setThreadPinned = useCallback(
    async (thread: UnifiedThread, nextPinned: boolean) => {
      const nextPinnedAt = nextPinned ? new Date().toISOString() : null;
      const prevPinned = thread.pinned;
      const prevPinnedAt = thread.pinnedAt ?? null;
      patchThreadInUiState(thread.id, (th) => ({
        ...th,
        pinned: nextPinned,
        pinnedAt: nextPinnedAt,
      }));
      try {
        await api.patchThreadMeta(thread.id, { pinnedAt: nextPinnedAt });
      } catch (err) {
        patchThreadInUiState(thread.id, (th) => ({
          ...th,
          pinned: prevPinned,
          pinnedAt: prevPinnedAt,
        }));
        throw err;
      }
    },
    [patchThreadInUiState],
  );

  const handleTogglePinThread = useCallback(
    async (thread: UnifiedThread) => {
      if (!thread.executorOnline) return;
      const nextPinned = !thread.pinned;
      try {
        await setThreadPinned(thread, nextPinned);
        showToast(t(nextPinned ? 'threadMenu.toast.pinned' : 'threadMenu.toast.unpinned'));
      } catch {
        showToast(t('threadMenu.toast.pinFailed'), 'error');
      }
    },
    [setThreadPinned, showToast, t],
  );

  const [markReadUnsupportedKeys, setMarkReadUnsupportedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [markUnreadUnsupportedKeys, setMarkUnreadUnsupportedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const supportEpochByDeviceRef = useRef<Map<string, number>>(new Map());
  const lastLinkOfferByDeviceRef = useRef<Map<string, string>>(new Map());
  const prevRunnerMetaRef = useRef<Map<string, { online: boolean; appVersion: string }>>(new Map());
  const unreadActionSeqByThreadRef = useRef<Map<string, number>>(new Map());
  const inflightMarkUnreadByThreadRef = useRef<Map<string, Promise<string | undefined>>>(new Map());
  const inflightClearByThreadRef = useRef<Map<string, Promise<void>>>(new Map());
  const activityJournalRef = useRef<BoundedActivityJournal>(new BoundedActivityJournal());
  const findThreadByIdRef = useRef(findThreadById);
  findThreadByIdRef.current = findThreadById;

  const findLiveThreadById = useCallback(
    (threadId: string): UnifiedThread | null =>
      shared.threadsRef.current.find((th) => th.id === threadId) ??
      (shared.deepLinkThreadRef?.current?.id === threadId ? shared.deepLinkThreadRef.current : null) ??
      findThreadByIdRef.current(threadId),
    [shared],
  );

  const resetUnsupportedForDevice = useCallback((deviceId: string) => {
    if (!deviceId) return;
    supportEpochByDeviceRef.current.set(
      deviceId,
      (supportEpochByDeviceRef.current.get(deviceId) ?? 0) + 1,
    );
    setMarkReadUnsupportedKeys((prev) => pruneUnsupportedKeysForDevice(prev, deviceId));
    setMarkUnreadUnsupportedKeys((prev) => pruneUnsupportedKeysForDevice(prev, deviceId));
  }, []);

  useEffect(() => {
    supportEpochByDeviceRef.current.clear();
    lastLinkOfferByDeviceRef.current.clear();
    prevRunnerMetaRef.current.clear();
    unreadActionSeqByThreadRef.current.clear();
    inflightMarkUnreadByThreadRef.current.clear();
    inflightClearByThreadRef.current.clear();
    activityJournalRef.current.clear();
    setMarkReadUnsupportedKeys(new Set());
    setMarkUnreadUnsupportedKeys(new Set());
  }, [authScopeKey]);

  useEffect(() => {
    const prevMap = prevRunnerMetaRef.current;
    const nextMap = new Map<string, { online: boolean; appVersion: string }>();
    const devicesToReset: string[] = [];
    for (const runner of runners) {
      const online = Boolean(runner.online && runner.remoteControlEnabled);
      const appVersion = runner.appVersion ?? '';
      nextMap.set(runner.deviceId, { online, appVersion });
      const prev = prevMap.get(runner.deviceId);
      if (prev && ((!prev.online && online) || prev.appVersion !== appVersion)) {
        devicesToReset.push(runner.deviceId);
      }
    }
    for (const prevDeviceId of prevMap.keys()) {
      if (!nextMap.has(prevDeviceId)) {
        devicesToReset.push(prevDeviceId);
      }
    }
    prevRunnerMetaRef.current = nextMap;
    for (const deviceId of devicesToReset) {
      resetUnsupportedForDevice(deviceId);
    }
  }, [runners, resetUnsupportedForDevice]);

  useEffect(() => {
    if (typeof api.subscribeEvents !== 'function') return;
    return api.subscribeEvents((event) => {
      if (event.type === 'remote-push') {
        const push = readRemotePush(event.data);
        if (push?.kind === 'session-activity') {
          activityJournalRef.current.append(push.threadId, {
            kind: 'session-activity',
            classified: push.classified,
            attention: push.attention,
            completionToken: push.completionToken,
          });
        } else if (push?.kind === 'interaction-request') {
          activityJournalRef.current.append(push.threadId, {
            kind: 'interaction-request',
          });
        }
        return;
      }
      if (event.type === 'thread-error-attention-expired') {
        const payload =
          event.data && typeof event.data === 'object'
            ? (event.data as { threadIds?: unknown })
            : null;
        if (Array.isArray(payload?.threadIds)) {
          for (const threadId of payload.threadIds) {
            if (typeof threadId === 'string' && threadId) {
              activityJournalRef.current.append(threadId, {
                kind: 'error-expired',
              });
            }
          }
        }
        return;
      }
      if (event.type !== 'link-accept' && event.type !== 'link-closed') return;
      const payload =
        event.data && typeof event.data === 'object'
          ? (event.data as { deviceId?: unknown; appVersion?: unknown; allowlistHash?: unknown })
          : null;
      const deviceId = typeof payload?.deviceId === 'string' ? payload.deviceId : '';
      if (!deviceId) return;
      if (event.type === 'link-closed') {
        lastLinkOfferByDeviceRef.current.delete(deviceId);
        resetUnsupportedForDevice(deviceId);
        return;
      }
      const appVersion = typeof payload?.appVersion === 'string' ? payload.appVersion : '';
      const allowlistHash = typeof payload?.allowlistHash === 'string' ? payload.allowlistHash : '';
      const offer = `${appVersion}\0${allowlistHash}`;
      const prevOffer = lastLinkOfferByDeviceRef.current.get(deviceId);
      lastLinkOfferByDeviceRef.current.set(deviceId, offer);
      if (prevOffer !== undefined) {
        resetUnsupportedForDevice(deviceId);
      }
    });
  }, [resetUnsupportedForDevice]);

  const syncBuddyNeedsYouForThread = useCallback(
    (threadKey: string, nextNeedsYou: boolean) => {
      shared.setBuddies((prev) => {
        let changed = false;
        const next = prev.map((b) => {
          const members =
            shared.statusModeRef.current === 'active'
              ? listAttentionThreadsForBuddy(shared.threadsRef.current, b)
              : [];
          if (b.canonicalThreadId !== threadKey && !members.some((t) => t.id === threadKey)) {
            return b;
          }
          const updatedNeedsYou =
            members.length > 0
              ? members.some((t) => (t.id === threadKey ? nextNeedsYou : t.needsYou))
              : nextNeedsYou;
          if (updatedNeedsYou === b.needsYou) return b;
          changed = true;
          return { ...b, needsYou: updatedNeedsYou };
        });
        if (changed) shared.buddiesRef.current = next;
        return changed ? next : prev;
      });
    },
    [shared],
  );

  const handleMarkThreadRead = useCallback(
    async (
      thread: UnifiedThread,
      opts?: { quiet?: boolean },
    ): Promise<'done' | 'changed' | 'unsupported' | 'failed'> => {
      if (!thread.executorOnline) return 'failed';
      let outcome: 'done' | 'changed' | 'unsupported' | 'failed' = 'changed';
      const scope = shared.authScopeKeyRef.current;
      const supportKey = markReadSupportKey(thread, runners);
      const deviceEpoch = supportEpochByDeviceRef.current.get(thread.executorId) ?? 0;
      const actionSeq = (unreadActionSeqByThreadRef.current.get(thread.id) ?? 0) + 1;
      unreadActionSeqByThreadRef.current.set(thread.id, actionSeq);
      const priorMark = inflightMarkUnreadByThreadRef.current.get(thread.id);
      const run = (async () => {
        let watchingJournal = false;
        try {
          const initialThread = findLiveThreadById(thread.id);
          const startUiToken = initialThread?.activityCompletionToken ?? null;
          let expectedCompletionToken =
            initialThread?.activityCompletionToken ??
            thread.activityCompletionToken ??
            undefined;
          activityJournalRef.current.beginWatch(thread.id);
          watchingJournal = true;
          const watchStartSeq = activityJournalRef.current.currentSeq();
          let rpcStartSeq = watchStartSeq;
          if (priorMark) {
            const confirmedToken = await priorMark.catch(() => undefined);
            if (shared.authScopeKeyRef.current !== scope) return;
            if (unreadActionSeqByThreadRef.current.get(thread.id) !== actionSeq) return;
            const latestThread = findLiveThreadById(thread.id);
            const entriesDuringPrior = activityJournalRef.current.readSince(
              thread.id,
              watchStartSeq,
            );
            const latestToken = latestThread?.activityCompletionToken ?? null;
            const hasConflictingToken =
              latestToken !== null &&
              latestToken !== startUiToken &&
              latestToken !== (confirmedToken ?? null);
            const priorStillCurrent = isMarkUnreadConfirmationCurrent(
              entriesDuringPrior,
              latestThread
                ? {
                    ...latestThread,
                    activityCompletionToken:
                      latestToken === startUiToken ? null : latestThread.activityCompletionToken,
                  }
                : null,
              confirmedToken,
            );
            if (hasConflictingToken || !priorStillCurrent) {
              scheduleThreadsSync('mark-read', true, [thread.executorId]);
              return;
            }
            expectedCompletionToken =
              confirmedToken ?? latestThread?.activityCompletionToken ?? expectedCompletionToken;
            rpcStartSeq = activityJournalRef.current.currentSeq();
          }
          const cleared = await api.clearThreadAttention(
            thread.id,
            undefined,
            expectedCompletionToken,
          );
          if (shared.authScopeKeyRef.current !== scope) return;
          if (cleared === false) {
            if ((supportEpochByDeviceRef.current.get(thread.executorId) ?? 0) === deviceEpoch) {
              setMarkReadUnsupportedKeys((prev) => new Set(prev).add(supportKey));
            }
            outcome = 'unsupported';
            if (!opts?.quiet) showToast(t('threadMenu.toast.markReadUnsupported'), 'error');
            return;
          }
          if (cleared === 'stale-token' || cleared === 'unconfirmed') {
            scheduleThreadsSync('mark-read', true, [thread.executorId]);
            return;
          }
          outcome = 'done';
          if (unreadActionSeqByThreadRef.current.get(thread.id) === actionSeq) {
            const entriesSinceStart = activityJournalRef.current.readSince(thread.id, rpcStartSeq);
            const liveThread = findLiveThreadById(thread.id);
            const expectedToken = expectedCompletionToken ?? null;
            if (
              canApplyLocalMarkReadClear(entriesSinceStart, liveThread, expectedToken, startUiToken)
            ) {
              notifications?.readReceiptGateRef.current.releaseManualUnreadHold(thread.id);
              notifications?.workerReadReceiptGateRef.current.releaseManualUnreadHold(thread.id);
              const clearedNeedsYou = liveThread ? !hasBlockingPendingInteraction(liveThread) : true;
              patchThreadInUiState(thread.id, (th) => {
                if (th.running) return th;
                const currentToken = th.activityCompletionToken ?? null;
                if (currentToken !== expectedToken && currentToken !== startUiToken) {
                  return th;
                }
                const nextPendingCount = th.unreadAttention === true ? 0 : th.pendingInteractionCount;
                const nextNeedsYou = nextPendingCount > 0;
                const { hasError: _hasError, ...rest } = th;
                return {
                  ...rest,
                  ...(nextNeedsYou && th.hasError ? { hasError: true } : {}),
                  unreadAttention: false,
                  activityCompletionToken: null,
                  pendingInteractionCount: nextPendingCount,
                  needsYou: nextNeedsYou,
                  waitingOn:
                    !nextNeedsYou && th.waitingOn === 'user'
                      ? resolveThreadWaitingOn(th, false)
                      : th.waitingOn,
                };
              });
              if (clearedNeedsYou) {
                notifications?.setThreadActiveAttention(thread.id, false);
                syncBuddyNeedsYouForThread(thread.id, false);
              }
            }
          }
          scheduleThreadsSync('mark-read', true, [thread.executorId]);
        } catch {
          outcome = 'failed';
          if (shared.authScopeKeyRef.current === scope && !opts?.quiet) {
            showToast(t('threadMenu.toast.markReadFailed'), 'error');
          }
        } finally {
          if (watchingJournal && shared.authScopeKeyRef.current === scope) {
            activityJournalRef.current.endWatch(thread.id);
          }
        }
      })();
      inflightClearByThreadRef.current.set(thread.id, run);
      void run.finally(() => {
        if (inflightClearByThreadRef.current.get(thread.id) === run) {
          inflightClearByThreadRef.current.delete(thread.id);
        }
      });
      await run;
      return outcome;
    },
    [
      findLiveThreadById,
      notifications,
      patchThreadInUiState,
      runners,
      scheduleThreadsSync,
      shared.authScopeKeyRef,
      showToast,
      syncBuddyNeedsYouForThread,
      t,
    ],
  );

  const handleMarkThreadUnread = useCallback(
    async (thread: UnifiedThread) => {
      if (!thread.executorOnline) return;
      const existingMark = inflightMarkUnreadByThreadRef.current.get(thread.id);
      if (existingMark && !inflightClearByThreadRef.current.get(thread.id)) {
        await existingMark;
        return;
      }
      const scope = shared.authScopeKeyRef.current;
      const supportKey = markReadSupportKey(thread, runners);
      const deviceEpoch = supportEpochByDeviceRef.current.get(thread.executorId) ?? 0;
      const actionSeq = (unreadActionSeqByThreadRef.current.get(thread.id) ?? 0) + 1;
      unreadActionSeqByThreadRef.current.set(thread.id, actionSeq);
      const priorClear = inflightClearByThreadRef.current.get(thread.id);
      const primaryHoldId =
        notifications?.readReceiptGateRef.current.holdManualUnread(thread.id) ?? null;
      const workerHoldId =
        notifications?.workerReadReceiptGateRef.current.holdManualUnread(thread.id) ?? null;
      if (primaryHoldId !== null || workerHoldId !== null) {
        notifications?.setReadReceiptTick((n) => n + 1);
      }
      const releaseHolds = (oweIfAttention = false) => {
        let released = false;
        if (primaryHoldId !== null) {
          released =
            notifications?.readReceiptGateRef.current.releaseManualUnreadHold(thread.id, {
              holdId: primaryHoldId,
              oweIfAttention,
            }) || released;
        }
        if (workerHoldId !== null) {
          const workerReleased =
            notifications?.workerReadReceiptGateRef.current.releaseManualUnreadHold(thread.id, {
              holdId: workerHoldId,
              oweIfAttention,
            }) ?? false;
          if (workerReleased) {
            notifications?.workerReadReceiptGateRef.current.notify();
            released = true;
          }
        }
        if (released) {
          notifications?.setReadReceiptTick((n) => n + 1);
        }
      };
      const run = (async (): Promise<string | undefined> => {
        let watchingJournal = false;
        let rpcStartSeq = activityJournalRef.current.currentSeq();
        try {
          if (priorClear) {
            await priorClear.catch(() => undefined);
            if (
              shared.authScopeKeyRef.current !== scope ||
              unreadActionSeqByThreadRef.current.get(thread.id) !== actionSeq
            ) {
              releaseHolds();
              return undefined;
            }
          }
          activityJournalRef.current.beginWatch(thread.id);
          watchingJournal = true;
          rpcStartSeq = activityJournalRef.current.currentSeq();
          const result = await api.markThreadUnread(thread.id);
          if (shared.authScopeKeyRef.current !== scope) return undefined;
          if (!result.marked) {
            releaseHolds(true);
            if (result.unsupported) {
              if ((supportEpochByDeviceRef.current.get(thread.executorId) ?? 0) === deviceEpoch) {
                setMarkUnreadUnsupportedKeys((prev) => new Set(prev).add(supportKey));
              }
              showToast(t('threadMenu.toast.markUnreadUnsupported'), 'error');
              return undefined;
            }
            showToast(t('threadMenu.toast.markUnreadFailed'), 'error');
            scheduleThreadsSync('mark-unread', true, [thread.executorId]);
            return undefined;
          }
          const confirmedToken = result.completionToken;
          if (unreadActionSeqByThreadRef.current.get(thread.id) !== actionSeq) {
            releaseHolds();
            return confirmedToken;
          }
          const entriesSinceStart = activityJournalRef.current.readSince(thread.id, rpcStartSeq);
          const liveThread = findLiveThreadById(thread.id);
          if (!isMarkUnreadConfirmationCurrent(entriesSinceStart, liveThread, confirmedToken)) {
            releaseHolds(true);
            scheduleThreadsSync('mark-unread', true, [thread.executorId]);
            return confirmedToken;
          }
          if (primaryHoldId !== null) {
            notifications?.readReceiptGateRef.current.confirmManualUnread(
              thread.id,
              confirmedToken ?? null,
              primaryHoldId,
            );
          }
          if (workerHoldId !== null) {
            notifications?.workerReadReceiptGateRef.current.confirmManualUnread(
              thread.id,
              confirmedToken ?? null,
              workerHoldId,
            );
          }
          patchThreadInUiState(thread.id, (th) => {
            if (th.running || th.status !== 'active' || hasBlockingPendingInteraction(th)) return th;
            if (th.activityCompletionToken && confirmedToken && th.activityCompletionToken !== confirmedToken) {
              return th;
            }
            return {
              ...th,
              unreadAttention: true,
              needsYou: true,
              waitingOn: 'user',
              ...(confirmedToken ? { activityCompletionToken: confirmedToken } : {}),
            };
          });
          if (!isOrcaWorkerActivityThread(thread.id, thread, shared.orcaRosterWorkerThreadIdsRef.current)) {
            notifications?.setThreadActiveAttention(thread.id, true);
          }
          syncBuddyNeedsYouForThread(thread.id, true);
          scheduleThreadsSync('mark-unread', true, [thread.executorId]);
          return confirmedToken;
        } catch {
          const entriesSinceStart = watchingJournal
            ? activityJournalRef.current.readSince(thread.id, rpcStartSeq)
            : [];
          const liveThread = findLiveThreadById(thread.id);
          const pushConfirmedUnread =
            entriesSinceStart.length > 0 &&
            shared.authScopeKeyRef.current === scope &&
            unreadActionSeqByThreadRef.current.get(thread.id) === actionSeq &&
            isMarkUnreadConfirmationCurrent(entriesSinceStart, liveThread, undefined);
          if (pushConfirmedUnread) {
            return undefined;
          }
          releaseHolds(true);
          if (shared.authScopeKeyRef.current === scope) {
            showToast(t('threadMenu.toast.markUnreadFailed'), 'error');
          }
          return undefined;
        } finally {
          if (watchingJournal && shared.authScopeKeyRef.current === scope) {
            activityJournalRef.current.endWatch(thread.id);
          }
        }
      })();
      inflightMarkUnreadByThreadRef.current.set(thread.id, run);
      void run.finally(() => {
        if (inflightMarkUnreadByThreadRef.current.get(thread.id) === run) {
          inflightMarkUnreadByThreadRef.current.delete(thread.id);
        }
      });
      await run;
    },
    [
      findLiveThreadById,
      notifications,
      patchThreadInUiState,
      runners,
      scheduleThreadsSync,
      shared.authScopeKeyRef,
      showToast,
      syncBuddyNeedsYouForThread,
      t,
    ],
  );

  const handleSnoozeThread = useCallback(
    async (thread: UnifiedThread, untilIso: string | null, opts?: { rethrow?: boolean }) => {
      if (!thread.executorOnline) {
        if (opts?.rethrow) throw new Error(t('tags.err.offline'));
        return;
      }
      const prevUntil = thread.snoozedUntil ?? null;
      const prevAt = thread.snoozedAt ?? null;
      const prevWaitingOn = thread.waitingOn;
      const nextAt = untilIso ? new Date().toISOString() : null;
      patchThreadInUiState(thread.id, (th) => ({
        ...th,
        snoozedUntil: untilIso,
        snoozedAt: nextAt,
        waitingOn: untilIso ? 'schedule' : th.needsYou ? 'user' : 'none',
      }));
      try {
        await api.patchThreadMeta(thread.id, { snoozedUntil: untilIso });
        showToast(t(untilIso ? 'threadMenu.toast.snoozed' : 'threadMenu.toast.woken'));
      } catch (err) {
        patchThreadInUiState(thread.id, (th) => ({
          ...th,
          snoozedUntil: prevUntil,
          snoozedAt: prevAt,
          waitingOn: prevWaitingOn,
        }));
        if (opts?.rethrow) throw err;
        showToast(t('threadMenu.toast.snoozeFailed'), 'error');
      }
    },
    [patchThreadInUiState, showToast, t],
  );

  const handleCommitRenameThread = useCallback(
    async (thread: UnifiedThread, rawTitle: string) => {
      setRenamingThreadId((cur) => (cur === thread.id ? null : cur));
      const trimmed = rawTitle.trim();
      if (!trimmed || trimmed === thread.title) return;
      const prevTitle = thread.title;
      patchThreadInUiState(thread.id, (th) => ({ ...th, title: trimmed }));
      try {
        await api.patchThreadMeta(thread.id, { title: trimmed });
        showToast(t('threadMenu.toast.renamed'));
      } catch {
        patchThreadInUiState(thread.id, (th) => ({ ...th, title: prevTitle }));
        showToast(t('threadMenu.toast.renameFailed'), 'error');
      }
    },
    [patchThreadInUiState, showToast, t],
  );

  const handleThreadTagsChanged = useCallback(
    (thread: UnifiedThread, nextTags: TaskTag[], catalog: TaskTag[]) => {
      updateCachedTagCatalog(shared.authScopeKeyRef.current, thread.executorId, catalog);
      shared.setThreads((prev) => {
        const next = prev.map((th) => {
          if (th.id === thread.id) return { ...th, tags: nextTags };
          if (th.executorId === thread.executorId && th.tags && th.tags.length > 0) {
            return { ...th, tags: reconcileTaskTags(th.tags, catalog) };
          }
          return th;
        });
        shared.threadsRef.current = next;
        return next;
      });
      shared.setDeepLinkThread((prev) => (prev?.id === thread.id ? { ...prev, tags: nextTags } : prev));
    },
    [shared],
  );

  const buildUrlForThread = useCallback(
    (thread: UnifiedThread, explicitBuddyId?: string | null): string => {
      const buddyId =
        explicitBuddyId !== undefined
          ? explicitBuddyId
          : routeRef.current.kind === 'buddy' && thread.isBuddyThread
            ? routeRef.current.buddyId
            : null;
      return buildThreadShareUrl(thread, window.location.origin, buddyId);
    },
    [routeRef],
  );

  const handleCopyThreadLink = useCallback(
    async (thread: UnifiedThread, explicitBuddyId?: string | null) => {
      const url = buildUrlForThread(thread, explicitBuddyId);
      const copied = await copyTextToClipboard(url);
      showToast(
        t(copied ? 'threadMenu.toast.linkCopied' : 'threadMenu.toast.copyFailed'),
        copied ? 'info' : 'error',
      );
    },
    [buildUrlForThread, showToast, t],
  );

  const handleOpenThreadInNewTab = useCallback(
    (thread: UnifiedThread, explicitBuddyId?: string | null) => {
      const url = buildUrlForThread(thread, explicitBuddyId);
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    [buildUrlForThread],
  );

  const isKnownArchivedThread = useMemo(() => {
    let cachedArchived: Set<string> | null = null;
    return (threadId: string) => {
      const known = threadById.get(threadId);
      if (known) return known.status === 'archived';
      cachedArchived ??= new Set(
        (api.getCachedThreads('archived')?.threads ?? [])
          .filter((th) => th.status === 'archived')
          .map((th) => th.id),
      );
      return cachedArchived.has(threadId);
    };
  }, [threadById]);
  const listedThreadById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread])),
    [threads],
  );
  const lookupKnownThread = useCallback(
    (threadId: string) => listedThreadById.get(threadId),
    [listedThreadById],
  );

  const [verifyingInternalLink, setVerifyingInternalLink] = useState(false);
  const internalLinkNavSeqRef = useRef(0);
  useEffect(() => {
    internalLinkNavSeqRef.current += 1;
    setVerifyingInternalLink(false);
  }, [route, authScopeKey]);
  useEffect(
    () => () => {
      internalLinkNavSeqRef.current += 1;
    },
    [],
  );

  const commitNavigateInternalLink = useCallback(
    (target: InternalNaraLink) => {
      fragmentScrollCleanupRef.current?.();
      fragmentScrollCleanupRef.current = null;
      setActiveAnnouncementSlug(null);
      shared.setAccountOpen(false);
      shared.setSearchOpen(false);
      setNewThreadOpen(false);
      setNewThreadExecutorId(null);
      setNewThreadWorkingDir(null);
      setMobileDrawerOpen(shouldAutoOpenMobileDrawer(target.route));
      setThreadModal(null);
      const routed = target.route;
      if (
        (routed.kind === 'threads' || routed.kind === 'buddy') &&
        routed.threadId &&
        routed.line !== undefined
      ) {
        const tab = getThreadTabsState(threadTabsRef.current, routed.threadId).tabs.find(
          (entry) => entry.id === routed.tabId,
        );
        if (tab) {
          const reopened = withFileTabLine(tab, routed.line);
          updateThreadTabs(routed.threadId, (prev) =>
            openThreadFeatureTab(prev, routed.threadId!, {
              ...reopened,
              params: { ...reopened.params, opened: String(Date.now()) },
            }),
          );
        }
      }
      navigate(routed, false, { hash: target.hash, exactLine: true });
      if (target.hash && !target.hash.startsWith('#msg=')) {
        fragmentScrollCleanupRef.current = scrollToDomFragment(target.hash);
      }
    },
    [
      fragmentScrollCleanupRef,
      navigate,
      setActiveAnnouncementSlug,
      setMobileDrawerOpen,
      setNewThreadExecutorId,
      setNewThreadOpen,
      setNewThreadWorkingDir,
      shared,
      threadTabsRef,
      updateThreadTabs,
    ],
  );

  const handleNavigateInternalLink = useCallback(
    (target: InternalNaraLink) => {
      const navSeq = ++internalLinkNavSeqRef.current;
      const routed = target.route;
      const targetThreadId =
        routed.kind === 'threads' || routed.kind === 'buddy' ? routed.threadId : undefined;
      if (
        !targetThreadId ||
        listedThreadById.has(targetThreadId) ||
        Boolean(pendingCreationsRef.current[targetThreadId])
      ) {
        setVerifyingInternalLink(false);
        commitNavigateInternalLink(target);
        return;
      }
      setVerifyingInternalLink(true);
      const startRoute = routeRef.current;
      const startBackgroundRoute = backgroundRouteRef.current;
      const startAuthScope = shared.authScopeKeyRef.current;
      const startAuthSessionGen = shared.authSessionGenRef.current;
      const startHistoryHref = typeof window !== 'undefined' ? window.location.href : '';
      void api
        .getThreadSession(targetThreadId)
        .catch(() => ({ status: 'unknown' as const }))
        .then((result) => {
          if (internalLinkNavSeqRef.current !== navSeq) {
            return;
          }
          setVerifyingInternalLink(false);
          if (
            shared.authScopeKeyRef.current !== startAuthScope ||
            shared.authSessionGenRef.current !== startAuthSessionGen ||
            !routesEqual(routeRef.current, startRoute) ||
            !routesEqual(backgroundRouteRef.current, startBackgroundRoute) ||
            (typeof window !== 'undefined' && window.location.href !== startHistoryHref)
          ) {
            return;
          }
          if (result.status === 'missing' || result.status === 'deleted') {
            showToast(t('route.threadUnavailableTitle'), 'error');
            return;
          }
          commitNavigateInternalLink(target);
        });
    },
    [
      backgroundRouteRef,
      commitNavigateInternalLink,
      listedThreadById,
      pendingCreationsRef,
      routeRef,
      shared,
      showToast,
      t,
    ],
  );

  const handleCopyShareInvite = useCallback(
    async (thread: UnifiedThread, sharedTaskId: string, title: string) => {
      try {
        const res = await api.invokeSharedTaskHost<{
          invitation: string;
          invitationLink?: string;
        }>(thread.executorId, { action: 'invite', sharedTaskId });
        const text = res.invitationLink
          ? `${formatThreadDisplayTitle(title || thread.title, t)}\n${res.invitationLink}`
          : res.invitation;
        const copied = await copyTextToClipboard(text);
        showToast(
          t(copied ? 'threadMenu.share.inviteCopied' : 'threadMenu.toast.copyFailed'),
          copied ? 'info' : 'error',
        );
      } catch {
        showToast(t('threadMenu.share.failed'), 'error');
      }
    },
    [showToast, t],
  );

  const handleOpenForkMessageModal = useCallback(
    (th: UnifiedThread, messageClientId: string, draftText?: string) => {
      setThreadModal({
        kind: 'fork',
        threadId: th.id,
        messageClientId,
        ...(draftText ? { draftText } : {}),
      });
    },
    [],
  );

  const handleOpenDeleteMessageModal = useCallback((th: UnifiedThread, messageClientId: string) => {
    setThreadModal({
      kind: 'delete-message',
      threadId: th.id,
      messageClientId,
    });
  }, []);

  const handleLoadMessageAroundClientId = useCallback(
    async (
      threadId: string,
      messageClientId: string,
    ): Promise<'found' | 'more' | 'exhausted'> => {
      const batchPages = 6;
      for (let page = 0; page < batchPages; page += 1) {
        if (store.getTargetThreadId() !== threadId) return 'exhausted';
        const snap = store.getSnapshot();
        if (snap.messages.some((m) => m.clientId === messageClientId)) return 'found';
        if (!snap.hasMoreOlder) return 'exhausted';
        const res = await handleLoadOlderMessages();
        if (store.getTargetThreadId() !== threadId) return 'exhausted';
        if (store.getSnapshot().messages.some((m) => m.clientId === messageClientId)) {
          return 'found';
        }
        if (
          !res.hasMoreOlder ||
          res.loadedCount === 0 ||
          res.failed ||
          res.cacheExhaustedOffline
        ) {
          return 'exhausted';
        }
      }
      const after = store.getSnapshot();
      if (after.messages.some((m) => m.clientId === messageClientId)) return 'found';
      return after.hasMoreOlder ? 'more' : 'exhausted';
    },
    [handleLoadOlderMessages, store],
  );

  const executeForkThread = useCallback(
    async (thread: UnifiedThread, messageClientId?: string, draftText?: string) => {
      const startAuthScope = shared.authScopeKeyRef.current;
      const startAuthSessionGen = shared.authSessionGenRef.current;
      if (messageClientId) setForkingMessageClientId(messageClientId);
      try {
        const result = await api.forkThread(
          thread.id,
          messageClientId ? { messageClientId } : undefined,
        );
        if (
          shared.authSessionGenRef.current !== startAuthSessionGen ||
          shared.authScopeKeyRef.current !== startAuthScope ||
          !shared.authRef.current?.authenticated
        ) {
          return;
        }
        if (draftText && draftText.trim() && threadDraftScope) {
          threadDraftSync.updateDraft(
            threadDraftScope,
            result.threadId,
            { text: draftText, attachments: [], stashedDrafts: [] },
            { immediatePersist: true },
          );
        }
        await handleThreadCreated(result, startAuthScope, startAuthSessionGen);
        if (
          shared.authSessionGenRef.current !== startAuthSessionGen ||
          shared.authScopeKeyRef.current !== startAuthScope ||
          !shared.authRef.current?.authenticated
        ) {
          return;
        }
        showToast(t('messageActionBar.forkSuccess'));
      } finally {
        setForkingMessageClientId((cur) => (cur === messageClientId ? null : cur));
      }
    },
    [handleThreadCreated, shared, showToast, t, threadDraftScope],
  );

  const executeDeleteMessage = useCallback(
    async (thread: UnifiedThread, messageClientId: string) => {
      const res = await api.deleteMessage(thread.id, messageClientId);
      const deletedSet = new Set(res.deletedClientIds);
      if (store.getTargetThreadId() === thread.id && deletedSet.size > 0) {
        store.updateMessages((prev) => removeDeletedMessages(prev, deletedSet));
      }
      showToast(t('messageActionBar.deleteSuccess'));
    },
    [showToast, store, t],
  );

  const [runningMovePrompt, setRunningMovePrompt] = useState<RunningMovePromptState | null>(null);
  const [taskMoveNotices, setTaskMoveNotices] = useState<TaskMoveNoticeEntry[]>([]);
  const taskActivityListenersRef = useRef(new Set<() => void>());
  const moveRequestSeqRef = useRef(new Map<string, number>());
  const activeLeadWorkersRef = useRef({
    leadId: activeThread?.id ?? null,
    workers: activeLeadWorkerThreads,
  });
  activeLeadWorkersRef.current = {
    leadId: activeThread?.id ?? null,
    workers: activeLeadWorkerThreads,
  };

  useEffect(() => {
    for (const listener of [...taskActivityListenersRef.current]) listener();
  }, [threads, deepLinkThread, activeLeadWorkerThreads]);

  const prevModalScopeRef = useRef(authScopeKey);
  useEffect(() => {
    if (prevModalScopeRef.current !== authScopeKey) {
      prevModalScopeRef.current = authScopeKey;
      setThreadContextMenu(null);
      setThreadModal(null);
      setRenamingThreadId(null);
    }
    setRunningMovePrompt(null);
    return () => cancelAllTaskMoves();
  }, [authScopeKey]);

  const findLatestThread = useCallback(
    (threadId: string): UnifiedThread | null =>
      activeLeadWorkersRef.current.workers.find((th) => th.id === threadId) ??
      shared.threadsRef.current.find((th) => th.id === threadId) ??
      (shared.deepLinkThreadRef.current?.id === threadId ? shared.deepLinkThreadRef.current : null),
    [shared],
  );

  const createTaskMoveMembers = useCallback(
    (thread: UnifiedThread) =>
      new TaskMoveMembers({
        taskId: thread.id,
        listed: () => {
          const ids = taskMoveMemberIds(
            shared.threadsRef.current,
            findLatestThread(thread.id) ?? thread,
          );
          const activeLead = activeLeadWorkersRef.current;
          return activeLead.leadId === thread.id
            ? [...ids, ...activeLead.workers.map((worker) => worker.id)]
            : ids;
        },
        observe: (id): TaskMoveMemberState | null => {
          const latest = findLatestThread(id);
          return latest
            ? {
                running: isThreadTurnRunning(latest),
                online: latest.executorOnline,
                archived: latest.status === 'archived',
              }
            : null;
        },
        loadRoster:
          thread.orcaRole === 'lead'
            ? async () => {
                const lead = findLatestThread(thread.id) ?? thread;
                const workers = await api.listOrcaWorkers(thread.id);
                return buildRosterWorkerThreads(
                  lead,
                  workers,
                  (id) => findLatestThread(id) ?? undefined,
                  shared.runnersRef.current,
                ).map((worker) => ({
                  id: worker.id,
                  running: isThreadTurnRunning(worker),
                  online: worker.executorOnline,
                }));
              }
            : undefined,
      }),
    [findLatestThread, shared],
  );

  const performThreadMove = useCallback(
    async (thread: UnifiedThread, workingDir: string | null) => {
      const scope = shared.authScopeKeyRef.current;
      const moved = await api.moveThreadToProject(thread.id, workingDir);
      if (shared.authScopeKeyRef.current !== scope) return;
      const nextName =
        moved.workspaceKind === 'dialogue'
          ? null
          : moved.projectName ??
            (moved.projectDir
              ? moved.projectDir.split(/[\\/]/).filter(Boolean).pop() ?? null
              : null);
      patchThreadInUiState(thread.id, (th) => ({
        ...th,
        workingDir: moved.workingDir,
        projectDir: moved.workspaceKind === 'dialogue' ? null : moved.projectDir,
        projectName: nextName,
        projectIcon: moved.workspaceKind === 'dialogue' ? null : (moved.projectIcon ?? null),
        workspaceKind: moved.workspaceKind,
      }));
      showToast(
        moved.workspaceKind === 'dialogue' || !workingDir
          ? t('threadMenu.toast.movedToChat')
          : t('threadMenu.toast.movedToProject', { project: nextName ?? workingDir }),
      );
      scheduleThreadsSync('move-project', true, [thread.executorId]);
    },
    [patchThreadInUiState, scheduleThreadsSync, shared.authScopeKeyRef, showToast, t],
  );

  const performThreadMoveRef = useRef(performThreadMove);
  performThreadMoveRef.current = performThreadMove;

  const reportThreadMoveFailure = useCallback(() => {
    showToast(t('threadMenu.toast.moveFailed'), 'error');
  }, [showToast, t]);
  const reportThreadMoveFailureRef = useRef(reportThreadMoveFailure);
  reportThreadMoveFailureRef.current = reportThreadMoveFailure;

  const handleMoveThreadToProject = useCallback(
    async (thread: UnifiedThread, workingDir: string | null, projectName?: string) => {
      if (!thread.executorOnline) return;
      cancelTaskMove(thread.id);
      const seq = (moveRequestSeqRef.current.get(thread.id) ?? 0) + 1;
      moveRequestSeqRef.current.set(thread.id, seq);
      const scope = shared.authScopeKeyRef.current;
      const members = createTaskMoveMembers(thread);
      if (members.hasRoster) await members.reloadRoster();
      if (moveRequestSeqRef.current.get(thread.id) !== seq || shared.authScopeKeyRef.current !== scope) {
        return;
      }
      if (members.anyBusy()) {
        setRunningMovePrompt({
          threadId: thread.id,
          workingDir,
          name: workingDir ? projectName?.trim() || taskMoveTargetName(workingDir, '') : null,
          members,
        });
        return;
      }
      await moveTaskNow(thread.id, () => performThreadMove(thread, workingDir)).catch(
        reportThreadMoveFailure,
      );
    },
    [createTaskMoveMembers, performThreadMove, reportThreadMoveFailure, shared.authScopeKeyRef],
  );

  const handleRunningMoveChoice = useCallback(
    (choice: RunningTaskMoveChoice | null) => {
      const prompt = runningMovePrompt;
      setRunningMovePrompt(null);
      if (!prompt || !choice) return;
      const thread = findLatestThread(prompt.threadId);
      if (!thread) return;
      const scope = shared.authScopeKeyRef.current;
      moveTaskAfterTurn({
        key: thread.id,
        choice,
        members: prompt.members,
        stop: (id) => void api.abortThread(id).catch(() => undefined),
        subscribe: (listener) => {
          taskActivityListenersRef.current.add(listener);
          return () => taskActivityListenersRef.current.delete(listener);
        },
        move: async () => {
          const latest = findLatestThread(thread.id) ?? thread;
          if (latest.taskMove) return;
          await performThreadMoveRef.current(latest, prompt.workingDir);
        },
        onFailed: () => {
          if (shared.authScopeKeyRef.current === scope) reportThreadMoveFailureRef.current();
        },
        onNotice: (notice) =>
          setTaskMoveNotices((prev) => {
            const rest = prev.filter((entry) => entry.threadId !== thread.id);
            return notice
              ? [
                  ...rest,
                  {
                    threadId: thread.id,
                    title: thread.title,
                    name: prompt.name,
                    notice,
                  },
                ]
              : rest;
          }),
      });
    },
    [findLatestThread, runningMovePrompt, shared.authScopeKeyRef],
  );

  const scheduleThreadsSyncRef = useRef(scheduleThreadsSync);
  scheduleThreadsSyncRef.current = scheduleThreadsSync;
  const leaveActiveThreadRef = useRef(leaveActiveThread);
  leaveActiveThreadRef.current = leaveActiveThread;
  const activeBuddyRef = useRef(activeBuddy);
  activeBuddyRef.current = activeBuddy;

  const [unarchiveAfterSend] = useState(() =>
    createUnarchiveAfterSend({
      readThread: (threadId) => findLatestThread(threadId),
      readRemoteSession: (threadId) => api.getThreadSession(threadId),
      onActive: (threadId, patch) => {
        const applyPatch = (th: UnifiedThread): UnifiedThread => ({
          ...th,
          status: patch.status,
          archivedAt: patch.archivedAt,
          ...(patch.updatedAt !== undefined
            ? { updatedAt: Math.max(th.updatedAt, patch.updatedAt) }
            : {}),
        });
        if (shared.statusModeRef.current === 'archived') {
          shared.setThreads((prev) => {
            const filtered = prev.filter((item) => item.id !== threadId);
            if (filtered.length === prev.length) return prev;
            shared.threadsRef.current = filtered;
            return filtered;
          });
          shared.setDeepLinkThread((prev) => {
            if (prev?.id !== threadId) return prev;
            const updated = applyPatch(prev);
            shared.deepLinkThreadRef.current = updated;
            return updated;
          });
          const parsed = parseThreadKey(threadId);
          if (parsed) {
            scheduleThreadsSyncRef.current('unarchive-after-send', false, [parsed.executorId]);
          }
          return;
        }
        patchThreadInUiState(threadId, applyPatch);
        if (shared.deepLinkThreadRef.current?.id === threadId) {
          shared.deepLinkThreadRef.current = applyPatch(shared.deepLinkThreadRef.current);
        }
      },
      onDeleted: (thread) => {
        shared.setThreads((prev) => {
          const filtered = prev.filter((item) => item.id !== thread.id);
          if (filtered.length === prev.length) return prev;
          shared.threadsRef.current = filtered;
          return filtered;
        });
        if (shared.deepLinkThreadRef.current?.id === thread.id) {
          shared.deepLinkThreadRef.current = null;
        }
        shared.setDeepLinkThread((prev) => (prev?.id === thread.id ? null : prev));
        shared.setBuddies((prev) => {
          const updated = stripThreadFromBuddies(prev, thread.id);
          shared.buddiesRef.current = updated;
          return updated;
        });
        const curBuddy =
          routeRef.current.kind === 'buddy'
            ? (activeBuddyRef.current ??
                (shared.activeBuddyIdRef.current
                  ? (shared.buddiesRef.current.find(
                      (b) => b.id === shared.activeBuddyIdRef.current,
                    ) ?? null)
                  : null))
            : null;
        const buddyFallback = curBuddy
          ? (listThreadsForBuddy(
              shared.threadsRef.current.filter(
                (item) => item.id !== thread.id && item.status !== 'archived',
              ),
              curBuddy,
            )[0] ?? null)
          : null;
        leaveActiveThreadRef.current(thread.id, buddyFallback, { replace: true });
      },
      onReseed: (thread) =>
        scheduleThreadsSyncRef.current('unarchive-after-send', true, [thread.executorId]),
    }),
  );

  const sidebarThreadOrderRef = useRef<readonly string[] | null>(null);
  const sidebarThreadsRef = useRef(sidebarThreads);
  sidebarThreadsRef.current = sidebarThreads;
  const openThreadAfterRemoval = useCallback(
    (removedId: string, orderBefore: readonly string[] | null): boolean => {
      if (routeRef.current.kind !== 'threads') return false;
      const findListed = (key: string) =>
        sidebarThreadsRef.current.find((item) => item.id === parseRowKey(key).threadId);
      const nextKey = pickThreadAfterRemoval(
        orderBefore,
        sidebarThreadOrderRef.current,
        removedId,
        (key) => findListed(key) !== undefined,
      );
      const next = nextKey ? findListed(nextKey) : undefined;
      if (!nextKey || !next) return false;
      const { workerSessionId } = parseRowKey(nextKey);
      if (workerSessionId) openOrcaWorker(next, workerSessionId);
      else void openThread(next, 'threads');
      return true;
    },
    [openOrcaWorker, openThread, routeRef],
  );

  const offerArchiveUndoRef = useRef<
    (
      tasks: readonly ArchivedTask[],
      message: string,
      view?: { reopen: string; from: string | null },
    ) => void
  >(() => undefined);

  const executeArchiveThread = useCallback(
    async (
      thread: UnifiedThread,
      nextStatus: 'active' | 'archived',
      opts?: {
        discardWorktreeChanges?: true;
        quiet?: boolean;
        final?: boolean;
        write?: () => Promise<boolean>;
      },
    ) => {
      const archiveOpts = opts?.discardWorktreeChanges
        ? ({ discardWorktreeChanges: true } as const)
        : undefined;
      const targetId = thread.id;
      const wasOpen = store.getTargetThreadId() === targetId;
      const orderBefore = sidebarThreadOrderRef.current;
      const scope = shared.authScopeKeyRef.current;
      const sessionGen = shared.authSessionGenRef.current;
      await unarchiveAfterSend.noteUserArchiveChange(targetId);
      if (
        shared.authScopeKeyRef.current !== scope ||
        shared.authSessionGenRef.current !== sessionGen
      ) {
        return false;
      }
      try {
        if (opts?.write) {
          if (!(await opts.write())) {
            scheduleThreadsSync('archive-refused', true, [thread.executorId]);
            return false;
          }
        } else {
          await setThreadArchiveStatus(thread, nextStatus, archiveOpts, api);
        }
      } catch (err) {
        if (err instanceof OrcaWorkerArchiveKeptError) {
          scheduleThreadsSync('archive-refused', true, [thread.executorId]);
        }
        throw err;
      }
      if (nextStatus !== shared.statusModeRef.current) {
        shared.setThreads((prev) => {
          const filtered = prev.filter((item) => item.id !== targetId);
          shared.threadsRef.current = filtered;
          return filtered;
        });
        shared.setDeepLinkThread((prev) => (prev?.id === targetId ? null : prev));
      } else {
        patchThreadInUiState(targetId, (th) => ({ ...th, status: nextStatus }));
      }
      if (nextStatus === 'archived') {
        shared.setBuddies((prev) => {
          const updated = stripThreadFromBuddies(prev, targetId);
          shared.buddiesRef.current = updated;
          return updated;
        });
      }
      if (
        store.getTargetThreadId() === targetId &&
        !(nextStatus === 'archived' && openThreadAfterRemoval(targetId, orderBefore))
      ) {
        const buddyFallback =
          routeRef.current.kind === 'buddy' && activeBuddy
            ? listThreadsForBuddy(
                shared.threadsRef.current.filter(
                  (item) => item.id !== targetId && item.status !== 'archived',
                ),
                activeBuddy,
              )[0] ?? null
            : null;
        leaveActiveThread(targetId, buddyFallback);
      }
      if (!opts?.quiet) {
        const undoable =
          nextStatus === 'archived' &&
          !opts?.discardWorktreeChanges &&
          !opts?.final &&
          canUndoArchive(thread);
        if (undoable) {
          offerArchiveUndoRef.current(
            [archivedTaskOf(thread)],
            t('threadMenu.toast.archived'),
            wasOpen ? { reopen: targetId, from: store.getTargetThreadId() } : undefined,
          );
        } else {
          showToast(
            t(nextStatus === 'archived' ? 'threadMenu.toast.archived' : 'threadMenu.toast.restored'),
          );
        }
      }
      scheduleThreadsSync('archive-toggle', true, [thread.executorId]);
      return true;
    },
    [
      activeBuddy,
      leaveActiveThread,
      openThreadAfterRemoval,
      patchThreadInUiState,
      routeRef,
      scheduleThreadsSync,
      shared,
      showToast,
      store,
      t,
      unarchiveAfterSend,
    ],
  );

  const offerArchiveUndo = useCallback(
    (
      tasks: readonly ArchivedTask[],
      message: string,
      view?: { reopen: string; from: string | null },
    ) => {
      const scope = shared.authScopeKeyRef.current;
      const sessionGen = shared.authSessionGenRef.current;
      const isCurrent = () =>
        shared.authScopeKeyRef.current === scope && shared.authSessionGenRef.current === sessionGen;
      const run = async () => {
        const report = await undoArchive(tasks, {
          isCurrent,
          restoreWorktree: api.restoreThreadWorktree,
          readWorktree: api.getWorktreeRestoreState,
          unarchive: async ({ id, thread }) => {
            if (!thread) {
              await api.archiveThread(id, 'active');
              return true;
            }
            const restored = await executeArchiveThread({ ...thread, status: 'archived' }, 'active', {
              quiet: true,
            });
            if (restored && shared.statusModeRef.current === 'active') {
              shared.setThreads((prev) => {
                if (prev.some((item) => item.id === id)) return prev;
                const next = [...prev, {
                  ...pluginPageBaseThread(thread),
                  status: 'active' as const,
                  archivedAt: null,
                }];
                shared.threadsRef.current = next;
                return next;
              });
            }
            return restored;
          },
        });
        if (!report) return;
        const count = report.restored.length;
        if (report.failed.length > 0) showToast(t('threadMenu.toast.archiveFailed'), 'error');
        else if (report.withoutWorktree.length > 0) showToast(t('worktreeRestore.failed'), 'error');
        else showToast(tp(count, 'taskBulk.restoredOne', 'taskBulk.restored', { count }));
        const back = view && tasks.find((task) => task.id === view.reopen)?.thread;
        if (back && report.restored.includes(back.id) && store.getTargetThreadId() === view.from) {
          void openThread({ ...back, status: 'active', archivedAt: null }, 'threads');
        }
      };
      showToast(message, 'info', { label: t('taskBulk.undo'), run: () => void run() });
    },
    [executeArchiveThread, openThread, shared, showToast, store, t, tp],
  );
  offerArchiveUndoRef.current = offerArchiveUndo;

  const scheduleIndexRef = useRef(scheduleIndex);
  scheduleIndexRef.current = scheduleIndex;

  const describeArchiveFailure = useCallback(
    (err: unknown) =>
      err instanceof OrcaWorkerArchiveKeptError
        ? t(ORCA_WORKER_ARCHIVE_REFUSAL_KEYS[err.refusal])
        : t('threadMenu.toast.archiveFailed'),
    [t],
  );

  const inspectThreadArchive = useCallback(
    async (thread: UnifiedThread, preflightHint?: WorktreeRemovalPreflight | null) => {
      const activeLead = activeLeadWorkersRef.current;
      const readArchiveBindings = async () => {
        const roster = await readLeadRosterWorkerIds(thread, api.listOrcaWorkers);
        const workerIds = listArchiveWorkerThreadIds(
          thread,
          shared.threadsRef.current,
          roster,
          activeLead.leadId === thread.id ? activeLead.workers.map((worker) => worker.id) : [],
        );
        const { index, complete } = await readArchiveScheduleIndex(
          listArchiveScheduleExecutorIds(thread, workerIds, shared.threadsRef.current),
          scheduleIndexRef.current,
          api.listSchedules,
        );
        return { workerIds, index, complete, roster };
      };
      const [preflight, bindings] = await Promise.all([
        preflightHint && isDirtyWorktreePreflight(preflightHint)
          ? preflightHint
          : api.getWorktreeRemovalPreview(thread.id),
        readArchiveBindings(),
      ]);
      return {
        preflight,
        schedulesChecked: bindings.complete,
        boundSchedules: collectArchiveBoundSchedules(
          thread,
          bindings.workerIds,
          bindings.index,
          bindings.roster,
        ),
      };
    },
    [shared],
  );

  const handleRequestArchiveToggle = useCallback(
    async (thread: UnifiedThread, preflightHint?: WorktreeRemovalPreflight | null) => {
      if (!thread.executorOnline) return;
      const nextStatus: 'active' | 'archived' =
        thread.status === 'archived' ? 'active' : 'archived';
      if (nextStatus === 'active') {
        try {
          await executeArchiveThread(thread, 'active');
        } catch {
          showToast(t('threadMenu.toast.archiveFailed'), 'error');
        }
        return;
      }
      if (
        hasRunningTurn(thread) ||
        thread.autoContinuePending === true ||
        thread.orcaWorkers?.some((w) => w.running)
      ) {
        showToast(t('threadMenu.archiveRunningBlocked'), 'error');
        return;
      }
      const scope = shared.authScopeKeyRef.current;
      const { preflight, boundSchedules } = await inspectThreadArchive(thread, preflightHint);
      if (shared.authScopeKeyRef.current !== scope) return;
      if (!archivesWithoutWorktreeNotice(preflight) || boundSchedules.length > 0) {
        setThreadModal(
          (prev) =>
            prev ?? {
              kind: 'archive',
              threadId: thread.id,
              preflight,
              schedules: boundSchedules,
              thread,
            },
        );
        return;
      }
      try {
        await executeArchiveThread(thread, 'archived');
      } catch (err) {
        showToast(describeArchiveFailure(err), 'error');
      }
    },
    [describeArchiveFailure, executeArchiveThread, inspectThreadArchive, shared, showToast, t],
  );

  const deleteSchedulesAfterArchive = useCallback(
    async (
      items: readonly ArchiveBoundSchedule[],
      scope: string,
      sessionGen: number,
      alreadyLeftAlone = 0,
    ) => {
      const stillAuthorized = () =>
        shared.authScopeKeyRef.current === scope && shared.authSessionGenRef.current === sessionGen;
      const { failed } = await deleteArchiveBoundSchedules(
        items,
        handleDeleteSchedule,
        (item) => checkArchiveBoundSchedule(item, api.getSchedule),
        stillAuthorized,
      );
      const notDeleted = failed.length + alreadyLeftAlone;
      if (notDeleted === 0 || !stillAuthorized()) return;
      showToast(
        tp(
          notDeleted,
          'threadMenu.toast.scheduleDeleteFailedOne',
          'threadMenu.toast.scheduleDeleteFailed',
        ),
        'error',
      );
    },
    [handleDeleteSchedule, shared, showToast, tp],
  );

  const quickArchiveBusyRef = useRef(false);
  const threadModalOpenRef = useRef(false);
  threadModalOpenRef.current = threadModal !== null;
  const handleQuickArchiveToggle = useCallback(
    async (thread: UnifiedThread) => {
      if (quickArchiveBusyRef.current || threadModalOpenRef.current) return;
      if (pendingCreationsRef.current[thread.id]) return;
      quickArchiveBusyRef.current = true;
      try {
        await handleRequestArchiveToggle(thread);
      } finally {
        quickArchiveBusyRef.current = false;
      }
    },
    [handleRequestArchiveToggle, pendingCreationsRef],
  );

  const executeDeleteThread = useCallback(
    async (thread: UnifiedThread) => {
      const targetId = thread.id;
      void unarchiveAfterSend.noteUserArchiveChange(targetId);
      const orderBefore = sidebarThreadOrderRef.current;
      const deleteTarget = thread.sideChatPromoted ? ('task' as const) : undefined;
      await api.deleteThread(targetId, deleteTarget ? { deleteTarget } : undefined);
      shared.setThreads((prev) => {
        const filtered = prev.filter((item) => item.id !== targetId);
        shared.threadsRef.current = filtered;
        return filtered;
      });
      shared.setDeepLinkThread((prev) => (prev?.id === targetId ? null : prev));
      shared.setBuddies((prev) => {
        const updated = stripThreadFromBuddies(prev, targetId);
        shared.buddiesRef.current = updated;
        return updated;
      });
      if (store.getTargetThreadId() === targetId && !openThreadAfterRemoval(targetId, orderBefore)) {
        const buddyFallback =
          routeRef.current.kind === 'buddy' && activeBuddy
            ? listThreadsForBuddy(
                shared.threadsRef.current.filter(
                  (item) => item.id !== targetId && item.status !== 'archived',
                ),
                activeBuddy,
              )[0] ?? null
            : null;
        leaveActiveThread(targetId, buddyFallback);
      }
      showToast(t('threadMenu.toast.deleted'));
      scheduleThreadsSync('delete-thread', true, [thread.executorId]);
    },
    [
      activeBuddy,
      leaveActiveThread,
      openThreadAfterRemoval,
      routeRef,
      scheduleThreadsSync,
      shared,
      showToast,
      store,
      t,
      unarchiveAfterSend,
    ],
  );

  const handleRequestDeleteThread = useCallback(
    async (thread: UnifiedThread, preflightHint?: WorktreeRemovalPreflight | null) => {
      if (!thread.executorOnline) return;
      const preflight =
        preflightHint && isDirtyWorktreePreflight(preflightHint)
          ? preflightHint
          : await api.getWorktreeRemovalPreview(thread.id);
      setThreadModal({ kind: 'delete', threadId: thread.id, preflight });
    },
    [],
  );

  return {
    threadContextMenu,
    setThreadContextMenu,
    renamingThreadId,
    setRenamingThreadId,
    threadModal,
    setThreadModal,
    forkingMessageClientId,
    verifyingInternalLink,
    toastNotice,
    showToast,
    holdToast,
    closeToast,
    offerArchiveUndo,
    handleToggleSchedulePause,
    handleRunScheduleNow,
    handleDeleteSchedule,
    handleScheduleHydrated,
    handleLatestRunLoaded,
    handleMarkScheduleRunsRead,
    handleOpenAutomation,
    handleOpenAutomationById,
    handleOpenThreadById,
    resolveSenderHome,
    openOrcaWorker,
    handleOpenMessageSender,
    handleOpenAgentNetSettingsFromStatus,
    findThreadById,
    markReadUnsupportedKeys,
    markUnreadUnsupportedKeys,
    handleTogglePinThread,
    setThreadPinned,
    inspectThreadArchive,
    handleMarkThreadRead,
    handleMarkThreadUnread,
    handleSnoozeThread,
    handleCommitRenameThread,
    handleThreadTagsChanged,
    handleCopyThreadLink,
    handleOpenThreadInNewTab,
    isKnownArchivedThread,
    lookupKnownThread,
    handleNavigateInternalLink,
    handleCopyShareInvite,
    handleOpenForkMessageModal,
    handleOpenDeleteMessageModal,
    handleLoadMessageAroundClientId,
    executeForkThread,
    executeDeleteMessage,
    runningMovePrompt,
    taskMoveNotices,
    findLatestThread,
    handleMoveThreadToProject,
    handleRunningMoveChoice,
    unarchiveAfterSend,
    sidebarThreadOrderRef,
    executeArchiveThread,
    describeArchiveFailure,
    handleRequestArchiveToggle,
    deleteSchedulesAfterArchive,
    handleQuickArchiveToggle,
    executeDeleteThread,
    handleRequestDeleteThread,
  };
}
