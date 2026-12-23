import { parseThreadKey } from './threadKey';
import type { OrcaTeamWorker } from '@cindy/maker-shared/orca-team';
import { resolveOrcaLeadThreadKeyForWorker, resolveWorkerThreadKey } from './orca';
import { buildThreadScheduleIndex, type ThreadScheduleIndex } from './schedules';
import type { SchedulesResponse, UnifiedSchedule, UnifiedThread } from './types';

export type ArchiveBoundSchedule = Pick<
  UnifiedSchedule,
  'id' | 'executorId' | 'name' | 'source' | 'workingDir' | 'projectConfigId' | 'targetThreadId'
> & { deletable: boolean; restoresThread: boolean };

type ArchiveThreadRef = Pick<
  UnifiedThread,
  'id' | 'executorId' | 'sessionId' | 'orcaRole' | 'orcaWorkers' | 'source' | 'orcaRemoteLead'
>;

export const ARCHIVE_SCHEDULE_READ_WAIT_MS = 1500;

function withReadDeadline<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), ARCHIVE_SCHEDULE_READ_WAIT_MS);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function scheduleRestoresTarget(thread: ArchiveThreadRef): boolean {
  return (
    thread.source !== 'bot' &&
    thread.source !== 'review' &&
    thread.orcaRole !== 'worker' &&
    !thread.orcaRemoteLead
  );
}

export async function readLeadRosterWorkerIds(
  thread: Pick<UnifiedThread, 'id' | 'executorId' | 'orcaRole'>,
  listOrcaWorkers: (leadThreadId: string) => Promise<OrcaTeamWorker[]>,
): Promise<string[] | null> {
  if (thread.orcaRole !== 'lead') return [];
  try {
    const roster = await withReadDeadline(listOrcaWorkers(thread.id));
    return roster ? roster.map((worker) => resolveWorkerThreadKey(thread.executorId, worker)) : null;
  } catch {
    return null;
  }
}
type WorkerRef = Pick<
  UnifiedThread,
  'id' | 'executorId' | 'orcaRole' | 'orcaLeadSessionId' | 'orcaRemoteLead' | 'status'
>;

export function listArchiveWorkerThreadIds(
  thread: ArchiveThreadRef,
  threads: readonly WorkerRef[],
  rosterWorkerIds: readonly string[] | null,
  knownWorkerIds: readonly string[] = [],
): string[] {
  if (thread.orcaRole !== 'lead') return [];
  const ids = new Set([
    ...(rosterWorkerIds ?? []),
    ...(thread.orcaWorkers ?? []).map((worker) => worker.id),
    ...knownWorkerIds,
  ]);
  for (const candidate of threads) {
    if (candidate.status !== 'archived' && resolveOrcaLeadThreadKeyForWorker(candidate) === thread.id) {
      ids.add(candidate.id);
    }
  }
  ids.delete(thread.id);
  return [...ids];
}

export function listArchiveScheduleExecutorIds(
  thread: Pick<UnifiedThread, 'id' | 'executorId'>,
  workerThreadIds: readonly string[],
  threads: readonly Pick<UnifiedThread, 'id' | 'executorId'>[],
): string[] {
  const byId = new Map(threads.map((candidate) => [candidate.id, candidate.executorId]));
  const ids = new Set([thread.executorId]);
  for (const workerId of workerThreadIds) {
    const executorId = byId.get(workerId) ?? parseThreadKey(workerId)?.executorId;
    if (executorId) ids.add(executorId);
  }
  return [...ids];
}

export function collectArchiveBoundSchedules(
  thread: ArchiveThreadRef,
  workerThreadIds: readonly string[],
  index: ThreadScheduleIndex,
  rosterWorkerIds: readonly string[] | null = null,
): ArchiveBoundSchedule[] {
  const confirmedWorkers = new Set(rosterWorkerIds ?? []);
  const seen = new Set<string>();
  const bound: ArchiveBoundSchedule[] = [];
  for (const threadId of [thread.id, ...workerThreadIds]) {
    for (const schedule of index.byTargetThreadId.get(threadId) ?? []) {
      if (schedule.status !== 'active' || seen.has(schedule.id)) continue;
      seen.add(schedule.id);
      bound.push({
        id: schedule.id,
        executorId: schedule.executorId,
        name: schedule.name,
        source: schedule.source,
        workingDir: schedule.workingDir,
        projectConfigId: schedule.projectConfigId,
        targetThreadId: schedule.targetThreadId,
        deletable: schedule.source === 'user' && (threadId === thread.id || confirmedWorkers.has(threadId)),
        restoresThread: threadId === thread.id && scheduleRestoresTarget(thread),
      });
    }
  }
  return bound;
}

function isScheduleNotFoundError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /schedule not found/i.test(message);
}

export type ArchiveBindingState = 'bound' | 'gone' | 'unknown';

export async function deleteArchiveBoundSchedules(
  schedules: readonly ArchiveBoundSchedule[],
  deleteSchedule: (schedule: ArchiveBoundSchedule) => Promise<unknown>,
  checkBinding: (schedule: ArchiveBoundSchedule) => Promise<ArchiveBindingState>,
  stillAuthorized: () => boolean = () => true,
): Promise<{ deleted: ArchiveBoundSchedule[]; failed: ArchiveBoundSchedule[] }> {
  const deleted: ArchiveBoundSchedule[] = [];
  const failed: ArchiveBoundSchedule[] = [];
  const seen = new Set<string>();
  for (const schedule of schedules) {
    if (!schedule.deletable || seen.has(schedule.id)) continue;
    if (!stillAuthorized()) break;
    seen.add(schedule.id);
    try {
      const state = await checkBinding(schedule);
      if (!stillAuthorized()) break;
      if (state === 'gone') {
        deleted.push(schedule);
        continue;
      }
      if (state === 'unknown') {
        failed.push(schedule);
        continue;
      }
      await deleteSchedule(schedule);
      deleted.push(schedule);
    } catch (err) {
      if (isScheduleNotFoundError(err)) deleted.push(schedule);
      else failed.push(schedule);
    }
  }
  return { deleted, failed };
}

type ListSchedules = (force: boolean, executorIds: readonly string[]) => Promise<SchedulesResponse>;

function isAuthoritativeRead(response: SchedulesResponse): boolean {
  return response.directoryComplete !== false && response.interruptedBySuspend !== true;
}

export async function readActiveScheduleTargets(
  executorId: string,
  listSchedules: ListSchedules,
): Promise<ReadonlySet<string> | null> {
  const fresh = await withReadDeadline(listSchedules(false, [executorId])).catch(() => null);
  if (!fresh || !isAuthoritativeRead(fresh)) return null;
  if (fresh.errors.some((error) => error.executorId === executorId)) return null;
  return new Set(
    fresh.schedules.flatMap((schedule) =>
      schedule.status === 'active' && schedule.targetThreadId ? [schedule.targetThreadId] : [],
    ),
  );
}

export async function readArchiveScheduleIndex(
  executorIds: readonly string[],
  fallback: ThreadScheduleIndex,
  listSchedules: ListSchedules,
): Promise<{ index: ThreadScheduleIndex; complete: boolean }> {
  try {
    const fresh = await withReadDeadline(listSchedules(false, executorIds));
    if (!fresh) return { index: fallback, complete: false };
    const authoritative = isAuthoritativeRead(fresh);
    const failed = new Set(fresh.errors.map((error) => error.executorId));
    const unreached = new Set(executorIds.filter((id) => !authoritative || failed.has(id)));
    const freshIds = new Set(fresh.schedules.map((schedule) => schedule.id));
    const kept = [...fallback.byScheduleKey.values()].filter(
      (schedule) => unreached.has(schedule.executorId) && !freshIds.has(schedule.id),
    );
    return {
      index: buildThreadScheduleIndex([...fresh.schedules, ...kept]),
      complete: unreached.size === 0,
    };
  } catch {
    return { index: fallback, complete: false };
  }
}

export async function checkArchiveBoundSchedule(
  schedule: ArchiveBoundSchedule,
  getSchedule: (scheduleKey: string) => Promise<UnifiedSchedule | null>,
): Promise<ArchiveBindingState> {
  try {
    const row = await getSchedule(schedule.id);
    if (!row) return 'gone';
    return row.source === 'user' && row.targetThreadId === schedule.targetThreadId ? 'bound' : 'unknown';
  } catch (err) {
    return isScheduleNotFoundError(err) ? 'gone' : 'unknown';
  }
}

export async function keepCurrentWorkerSchedules(
  thread: Pick<UnifiedThread, 'id' | 'executorId' | 'orcaRole'>,
  schedules: readonly ArchiveBoundSchedule[],
  listOrcaWorkers: (leadThreadId: string) => Promise<OrcaTeamWorker[]>,
): Promise<{ kept: ArchiveBoundSchedule[]; dropped: ArchiveBoundSchedule[] }> {
  const viaWorker = schedules.filter((schedule) => schedule.targetThreadId !== thread.id);
  if (viaWorker.length === 0) return { kept: [...schedules], dropped: [] };
  const roster = new Set((await readLeadRosterWorkerIds(thread, listOrcaWorkers)) ?? []);
  const kept: ArchiveBoundSchedule[] = [];
  const dropped: ArchiveBoundSchedule[] = [];
  for (const schedule of schedules) {
    if (schedule.targetThreadId === thread.id || (schedule.targetThreadId && roster.has(schedule.targetThreadId))) {
      kept.push(schedule);
    } else {
      dropped.push(schedule);
    }
  }
  return { kept, dropped };
}
