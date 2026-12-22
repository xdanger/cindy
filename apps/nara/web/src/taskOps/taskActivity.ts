import { isBackgroundCommandChannelMissing } from '../backgroundCommands';
import type { ThreadGoal } from '../sessionControl';
import { parseSubagentRunsPage } from '../subagents/subagentModel';
import type { ThreadInputProjection, UnifiedThread } from '../types';
import type { BulkTaskReason } from './bulkTasks';

const SUBAGENT_PAGE = 25;
const openGoals = new Set<string>();

export interface TaskActivityApi {
  getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null>;
  listBackgroundCommands(threadId: string): Promise<unknown>;
  listSubagentRuns(threadId: string, page: { limit: number }): Promise<unknown>;
}

export function noteThreadGoal(threadId: string, goal: Pick<ThreadGoal, 'status'> | null): void {
  if (goal?.status === 'active' || goal?.status === 'usageLimited') openGoals.add(threadId);
  else openGoals.delete(threadId);
}

export function readQueueBlock(projection: ThreadInputProjection | null): BulkTaskReason | null {
  if (!projection) return 'unchecked';
  if (projection.turnInProgress) return 'running';
  const waits =
    projection.pendingQueue.length > 0 ||
    (projection.unsentInputs?.length ?? 0) > 0 ||
    projection.hasHiddenQueuedInput === true ||
    Boolean(projection.autoResumePending || projection.usageLimitWait || projection.networkRecoveryWait);
  return waits ? 'queued' : null;
}

export function readBackgroundBlock(raw: unknown): BulkTaskReason | null {
  const listing = raw as { tasks?: unknown; pendingContinuations?: unknown } | null;
  const tasks: unknown[] = Array.isArray(listing?.tasks) ? listing.tasks : [];
  if (tasks.length === 0) return Number(listing?.pendingContinuations) > 0 ? 'background' : null;
  return tasks.some((task) => (task as { taskType?: unknown } | null)?.taskType === 'local_agent')
    ? 'subagents'
    : 'background';
}

async function readOne(read: Promise<BulkTaskReason | null>): Promise<BulkTaskReason | null> {
  try {
    return await read;
  } catch (error) {
    return isBackgroundCommandChannelMissing(error) ? null : 'unchecked';
  }
}

async function readOwnActivity(threadId: string, api: TaskActivityApi): Promise<BulkTaskReason | null> {
  if (openGoals.has(threadId)) return 'goal';
  const reads = await Promise.all([
    readOne(api.getThreadInputProjection(threadId).then(readQueueBlock)),
    readOne(
      api
        .listSubagentRuns(threadId, { limit: SUBAGENT_PAGE })
        .then((raw) =>
          parseSubagentRunsPage(raw).runs.some((run) => run.status === 'running') ? 'subagents' : null,
        ),
    ),
    readOne(api.listBackgroundCommands(threadId).then(readBackgroundBlock)),
  ]);
  return reads.find((reason) => reason && reason !== 'unchecked') ?? reads.find(Boolean) ?? null;
}

export async function readTaskActivity(
  threadId: string,
  thread: Pick<UnifiedThread, 'orcaWorkers'> | null,
  api: TaskActivityApi,
): Promise<BulkTaskReason | null> {
  for (const id of [threadId, ...(thread?.orcaWorkers ?? []).map((worker) => worker.id)]) {
    const reason = await readOwnActivity(id, api);
    if (reason) return reason;
  }
  return null;
}
