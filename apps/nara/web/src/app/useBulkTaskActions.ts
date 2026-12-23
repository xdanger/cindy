import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { readActiveScheduleTargets } from '../archiveBoundSchedules';
import type { MessageKey } from '../i18n';
import { readRemotePush } from '../net/remoteEvents';
import type { ProjectArchiveCandidate, ProjectArchiveOutcome } from '../projectArchive';
import {
  readArchiveBlock,
  readInspectionBlock,
  readUnlistedBlock,
  readWorktreeBlock,
  runBulkTasks,
  type BulkStepResult,
  type BulkTaskAction,
  type BulkTaskProgress,
  type BulkTaskReason,
  type BulkTaskReport,
} from '../taskOps/bulkTasks';
import { noteThreadGoal, readTaskActivity } from '../taskOps/taskActivity';
import { taskSelection } from '../taskOps/taskSelection';
import { formatTaskTitle } from '../taskOps/taskTitle';
import { makeThreadKey, parseThreadKey } from '../threadKey';
import type { UnifiedThread } from '../types';
import { archivedTaskOf, type ArchivedTask } from './archiveUndo';
import type { AppSharedState } from './types';
import type { useThreadActions } from './useThreadActions';

export interface ProjectArchiveTarget {
  deviceId: string;
  directory: string;
  name: string;
}

export interface ProjectArchiveRow {
  id: string;
  title: string | null;
  state: 'ready' | 'done' | 'kept';
  hasWorktree: boolean;
  skipped?: boolean;
  reason?: BulkTaskReason;
  detail?: string;
}

export interface ProjectArchiveState {
  target: ProjectArchiveTarget;
  phase: 'reading' | 'ready' | 'working' | 'settled' | 'failed';
  rows: ProjectArchiveRow[];
}

const DONE_KEYS: Readonly<Record<BulkTaskAction, readonly [MessageKey, MessageKey]>> = {
  archive: ['taskBulk.archivedOne', 'taskBulk.archived'],
  restore: ['taskBulk.restoredOne', 'taskBulk.restored'],
  read: ['taskBulk.readOne', 'taskBulk.readMany'],
  pin: ['taskBulk.pinnedOne', 'taskBulk.pinned'],
  unpin: ['taskBulk.unpinnedOne', 'taskBulk.unpinned'],
};

const PREFLIGHT_LANES = 4;

async function mapInLanes<T, R>(
  items: readonly T[],
  lanes: number,
  work: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(lanes, items.length) }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}

export function useBulkTaskActions({
  shared,
  authScopeKey,
  actions,
  isPendingCreation,
  sidebarThreads,
  t,
  tp,
}: {
  shared: AppSharedState;
  authScopeKey: string;
  actions: Pick<
    ReturnType<typeof useThreadActions>,
    | 'describeArchiveFailure'
    | 'executeArchiveThread'
    | 'findLatestThread'
    | 'handleMarkThreadRead'
    | 'inspectThreadArchive'
    | 'offerArchiveUndo'
    | 'setThreadPinned'
    | 'showToast'
  >;
  isPendingCreation: (threadId: string) => boolean;
  sidebarThreads: readonly UnifiedThread[];
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  tp: (
    count: number,
    one: MessageKey,
    many: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
}) {
  const [progress, setProgress] = useState<BulkTaskProgress | null>(null);
  const [report, setReport] = useState<BulkTaskReport | null>(null);
  const [projectArchive, setProjectArchive] = useState<ProjectArchiveState | null>(null);
  const busyRef = useRef(false);
  const projectRunRef = useRef(0);
  const latest = useRef({ actions, isPendingCreation, sidebarThreads, t, tp });
  latest.current = { actions, isPendingCreation, sidebarThreads, t, tp };

  const findThread = useCallback((threadId: string): UnifiedThread | undefined => {
    const listed = latest.current.sidebarThreads.find((item) => item.id === threadId);
    const live = latest.current.actions.findLatestThread(threadId);
    if (!live) return listed;
    return listed?.orcaWorkers ? { ...live, orcaWorkers: listed.orcaWorkers } : live;
  }, []);

  const guardAccount = useCallback(() => {
    const scope = shared.authScopeKeyRef.current;
    const sessionGen = shared.authSessionGenRef.current;
    return () =>
      shared.authScopeKeyRef.current === scope && shared.authSessionGenRef.current === sessionGen;
  }, [shared]);

  const archiveOne = useCallback(
    async (
      thread: UnifiedThread,
      isCurrent: () => boolean,
      directory?: string,
    ): Promise<BulkStepResult> => {
      const { actions: act, isPendingCreation: pending } = latest.current;
      const read = () => findThread(thread.id) ?? thread;
      const before = readArchiveBlock(read(), { pendingCreation: pending(thread.id) });
      if (before) return { reason: before };
      const inspection = await act.inspectThreadArchive(read());
      if (!isCurrent()) return { reason: 'changed' };
      const activity = await readTaskActivity(thread.id, read(), api);
      if (!isCurrent()) return { reason: 'changed' };
      const blocked =
        activity ??
        readInspectionBlock({
          preflight: inspection.preflight,
          boundScheduleCount: inspection.boundSchedules.length,
          schedulesChecked: inspection.schedulesChecked,
        }) ?? readArchiveBlock(read(), { pendingCreation: pending(thread.id) });
      if (blocked) return { reason: blocked };
      try {
        const target = read();
        let outcome: ProjectArchiveOutcome = 'changed';
        const write = async () => {
          outcome = await api.applyProjectArchive(target.executorId, directory!, target.sessionId);
          return outcome === 'updated';
        };
        const archived = await act.executeArchiveThread(target, 'archived', {
          quiet: true,
          ...(directory === undefined ? {} : { write }),
        });
        if (archived) return 'done';
        return { reason: (outcome as ProjectArchiveOutcome) === 'updated' ? 'changed' : outcome };
      } catch (err) {
        return { reason: 'failed', detail: act.describeArchiveFailure(err) };
      }
    },
    [findThread],
  );

  const runStep = useCallback(
    async (
      action: BulkTaskAction,
      thread: UnifiedThread,
      isCurrent: () => boolean,
    ): Promise<BulkStepResult> => {
      const { actions: act, isPendingCreation: pending } = latest.current;
      if (action === 'archive') return archiveOne(thread, isCurrent);
      if (pending(thread.id)) return { reason: 'starting' };
      const live = act.findLatestThread(thread.id) ?? thread;
      if (!live.executorOnline) return { reason: 'offline' };
      if (action === 'restore') {
        const restored = await act.executeArchiveThread(live, 'active', { quiet: true });
        return restored ? 'done' : { reason: 'changed' };
      }
      if (action === 'read') {
        const outcome = await act.handleMarkThreadRead(live, { quiet: true });
        return outcome === 'done' ? 'done' : { reason: outcome };
      }
      await act.setThreadPinned(live, action === 'pin');
      return 'done';
    },
    [archiveOne],
  );

  const run = useCallback(
    async (action: BulkTaskAction, threads: readonly UnifiedThread[], activeId?: string | null) => {
      if (busyRef.current || threads.length === 0) return;
      busyRef.current = true;
      const isCurrent = guardAccount();
      const items = [...threads].sort(
        (a, b) => Number(a.id === activeId) - Number(b.id === activeId),
      );
      setProgress({ done: 0, total: items.length });
      const before = new Map(items.map((item) => [item.id, findThread(item.id) ?? item]));
      try {
        const result = await runBulkTasks({
          action,
          items,
          isCurrent,
          step: (thread) => runStep(action, thread, isCurrent),
          onProgress: setProgress,
        });
        if (!result) return;
        const [one, many] = DONE_KEYS[action];
        const count = result.done.length;
        const message = latest.current.tp(count, one, many, { count });
        if (action === 'archive' && count > 0) {
          latest.current.actions.offerArchiveUndo(
            result.done.flatMap((id) => {
              const thread = before.get(id);
              return thread ? [archivedTaskOf(thread)] : [];
            }),
            message,
          );
        }
        if (result.issues.length > 0) {
          taskSelection.replace(result.issues.map((issue) => issue.id));
          setReport({
            ...result,
            issues: result.issues.map((issue) => {
              const thread = before.get(issue.id);
              const { sidebarThreads: listed, t: translate } = latest.current;
              return thread ? { ...issue, title: formatTaskTitle(thread, listed, translate) } : issue;
            }),
          });
          return;
        }
        taskSelection.stop();
        if (action !== 'archive') latest.current.actions.showToast(message);
      } finally {
        busyRef.current = false;
        setProgress(null);
      }
    },
    [findThread, guardAccount, runStep],
  );

  const inspectCandidate = useCallback(
    async (
      candidate: ProjectArchiveCandidate,
      deviceId: string,
      readTargets: () => Promise<ReadonlySet<string> | null>,
    ): Promise<ProjectArchiveRow> => {
      const { actions: act, isPendingCreation: pending } = latest.current;
      const id = makeThreadKey(deviceId, candidate.sessionId);
      const known = findThread(id);
      const base = {
        id,
        title: known ? formatTaskTitle(known, latest.current.sidebarThreads, latest.current.t) : null,
        hasWorktree: candidate.hasWorktree,
      };
      if (candidate.blocked) return { ...base, state: 'kept', reason: candidate.blocked };
      if (known) {
        const block =
          readArchiveBlock(known, { pendingCreation: pending(id) }) ??
          (await act.inspectThreadArchive(known).then(
            (inspection) =>
              readInspectionBlock({
                preflight: inspection.preflight,
                boundScheduleCount: inspection.boundSchedules.length,
                schedulesChecked: inspection.schedulesChecked,
              }),
            () => 'unchecked' as const,
          )) ??
          (await readTaskActivity(id, known, api));
        return block ? { ...base, state: 'kept', reason: block } : { ...base, state: 'ready' };
      }
      const unattended = readUnlistedBlock(id, await readTargets());
      if (unattended) return { ...base, state: 'kept', reason: unattended };
      const block =
        (candidate.hasWorktree
          ? readWorktreeBlock(
              await api.getWorktreeRemovalPreview(id).catch(() => 'unknown' as const),
            )
          : null) ?? (await readTaskActivity(id, null, api));
      return block ? { ...base, state: 'kept', reason: block } : { ...base, state: 'ready' };
    },
    [findThread],
  );

  const openProjectArchive = useCallback(
    async (target: ProjectArchiveTarget) => {
      const seq = (projectRunRef.current += 1);
      const isAccount = guardAccount();
      const isCurrent = () => projectRunRef.current === seq && isAccount();
      setProjectArchive({ target, phase: 'reading', rows: [] });
      try {
        const candidates = await api.previewProjectArchive(target.deviceId, target.directory);
        let targets: Promise<ReadonlySet<string> | null> | null = null;
        const readTargets = () =>
          (targets ??= readActiveScheduleTargets(target.deviceId, api.listSchedules));
        const rows = await mapInLanes(candidates, PREFLIGHT_LANES, (candidate) =>
          inspectCandidate(candidate, target.deviceId, readTargets),
        );
        if (isCurrent()) setProjectArchive({ target, phase: 'ready', rows });
      } catch {
        if (isCurrent()) setProjectArchive({ target, phase: 'failed', rows: [] });
      }
    },
    [guardAccount, inspectCandidate],
  );

  const applyProjectArchive = useCallback(
    async (onChanged?: () => void) => {
      const current = projectArchive;
      if (!current || current.phase !== 'ready') return;
      const seq = projectRunRef.current;
      const isAccount = guardAccount();
      const isCurrent = () => projectRunRef.current === seq && isAccount();
      const { target } = current;
      const before = new Map(current.rows.map((row) => [row.id, findThread(row.id) ?? null]));
      setProjectArchive({ ...current, phase: 'working' });
      const settle = (id: string, result: BulkStepResult) =>
        setProjectArchive((prev) =>
          prev && isCurrent()
            ? {
                ...prev,
                rows: prev.rows.map((row) =>
                  row.id !== id
                    ? row
                    : result === 'done'
                      ? { ...row, state: 'done' }
                      : { ...row, state: 'kept', ...result },
                ),
              }
            : prev,
        );
      const result = await runBulkTasks({
        action: 'archive',
        items: current.rows
          .filter((row) => row.state === 'ready' && !row.skipped)
          .map((row) => ({ id: row.id, title: row.title ?? '' })),
        isCurrent,
        onProgress: (_progress, settled) => settle(settled.id, settled.result),
        step: async ({ id }) => {
          const known = findThread(id);
          if (known) return archiveOne(known, isCurrent, target.directory);
          const sessionId = parseThreadKey(id)?.sessionId;
          if (!sessionId) return { reason: 'failed' };
          const block =
            readUnlistedBlock(id, await readActiveScheduleTargets(target.deviceId, api.listSchedules)) ??
            readWorktreeBlock(await api.getWorktreeRemovalPreview(id)) ??
            (await readTaskActivity(id, null, api));
          if (block) return { reason: block };
          if (!isCurrent()) return { reason: 'changed' };
          const outcome = await api.applyProjectArchive(
            target.deviceId,
            target.directory,
            sessionId,
          );
          return outcome === 'updated' ? 'done' : { reason: outcome };
        },
      });
      onChanged?.();
      if (!result) {
        if (projectRunRef.current === seq) setProjectArchive(null);
        return;
      }
      const count = result.done.length;
      if (count > 0) {
        latest.current.actions.offerArchiveUndo(
          result.done.map((id): ArchivedTask => {
            const thread = before.get(id) ?? null;
            const row = current.rows.find((item) => item.id === id);
            return { id, thread, hasWorktree: row?.hasWorktree ?? false };
          }),
          latest.current.tp(count, 'taskBulk.archivedOne', 'taskBulk.archived', { count }),
        );
      }
      if (result.issues.length > 0) {
        setProjectArchive((prev) => (prev && isCurrent() ? { ...prev, phase: 'settled' } : prev));
        return;
      }
      setProjectArchive(null);
    },
    [archiveOne, findThread, guardAccount, projectArchive],
  );

  const toggleProjectRows = useCallback((ids: readonly string[], included: boolean) => {
    setProjectArchive((prev) =>
      prev?.phase === 'ready'
        ? {
            ...prev,
            rows: prev.rows.map((row) =>
              row.state === 'ready' && ids.includes(row.id) ? { ...row, skipped: !included } : row,
            ),
          }
        : prev,
    );
  }, []);

  const closeProjectArchive = useCallback(() => {
    projectRunRef.current += 1;
    setProjectArchive(null);
  }, []);
  const closeReport = useCallback(() => setReport(null), []);

  useEffect(
    () => () => {
      projectRunRef.current += 1;
      setProjectArchive(null);
      setReport(null);
      taskSelection.stop();
    },
    [authScopeKey],
  );
  useEffect(
    () =>
      api.subscribeEvents((event) => {
        if (event.type !== 'remote-push') return;
        const push = readRemotePush(event.data);
        if (push?.kind === 'goal-status-changed') noteThreadGoal(push.threadId, push.goal);
      }),
    [],
  );

  return {
    progress,
    report,
    closeReport,
    run,
    projectArchive,
    openProjectArchive,
    applyProjectArchive,
    toggleProjectRows,
    closeProjectArchive,
  };
}

export type BulkTaskActions = ReturnType<typeof useBulkTaskActions>;
