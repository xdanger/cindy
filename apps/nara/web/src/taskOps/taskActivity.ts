import { registerAccountCacheReset } from '../accountCacheReset';
import { isBackgroundCommandChannelMissing } from '../backgroundCommands';
import type { ThreadGoal } from '../sessionControl';
import { parseSubagentRunsPage } from '../subagents/subagentModel';
import type { ThreadInputProjection, UnifiedThread } from '../types';
import type { BulkTaskReason } from './bulkTasks';

const SUBAGENT_PAGE = 100;
const SUBAGENT_PAGES = 10;
const openGoals = new Set<string>();

export interface TaskActivityApi {
  getThreadInputProjection(threadId: string): Promise<ThreadInputProjection | null>;
  listBackgroundCommands(threadId: string): Promise<unknown>;
  listSubagentRuns(threadId: string, page: { cursor?: string; limit: number }): Promise<unknown>;
}

export function clearOpenGoals(): void {
  openGoals.clear();
}

registerAccountCacheReset(clearOpenGoals, { scope: 'user' });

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

async function readSubagentBlock(
  threadId: string,
  api: TaskActivityApi,
): Promise<BulkTaskReason | null> {
  let cursor: string | null = null;
  for (let read = 0; read < SUBAGENT_PAGES; read += 1) {
    const page = parseSubagentRunsPage(
      await api.listSubagentRuns(threadId, { ...(cursor ? { cursor } : {}), limit: SUBAGENT_PAGE }),
    );
    if (page.runs.some((run) => run.status === 'running')) return 'subagents';
    if (!page.nextCursor) return null;
    cursor = page.nextCursor;
  }
  return 'unchecked';
}

async function readOwnActivity(threadId: string, api: TaskActivityApi): Promise<BulkTaskReason | null> {
  if (openGoals.has(threadId)) return 'goal';
  const reads = await Promise.all([
    readOne(api.getThreadInputProjection(threadId).then(readQueueBlock)),
    readOne(readSubagentBlock(threadId, api)),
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
