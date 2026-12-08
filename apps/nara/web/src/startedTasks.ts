import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { parseSessionDeepLink, type SessionDeepLink } from './messageLinks';
import type { StartedTask } from './startedTaskReceipt';
import type { TranscriptItem } from './transcriptModel';
import { isTurnBoundary, type TranscriptRow } from './turnFold';
import type { UnifiedThread } from './types';

export type LinkedTaskStatus = 'running' | 'needs-you' | 'idle';

export function startedTaskLink(task: StartedTask): SessionDeepLink | null {
  const link = task.taskLink ? parseSessionDeepLink(task.taskLink) : null;
  if (link) return { ...link, deviceId: link.deviceId ?? task.deviceId };
  const target = parseSourceSessionTarget(task.sessionId);
  return target
    ? { sessionId: target.sessionId, deviceId: target.deviceId ?? task.deviceId, messageClientId: null }
    : null;
}

function startedTaskKey(task: StartedTask, executorId: string): string {
  const link = startedTaskLink(task);
  return link ? `${link.deviceId ?? executorId}\0${link.sessionId}\0${link.messageClientId ?? ''}` : task.sessionId;
}

function addTask(tasks: Map<string, StartedTask>, task: StartedTask, executorId: string) {
  const key = startedTaskKey(task, executorId);
  const previous = tasks.get(key);
  tasks.set(
    key,
    previous ? { ...task, created: task.created || previous.created, title: task.title ?? previous.title } : task,
  );
}

function collectFrom(item: TranscriptItem, tasks: Map<string, StartedTask>, executorId: string): boolean {
  if (item.kind !== 'activity') return false;
  let found = false;
  for (const step of item.steps) {
    if (!step.startedTask) continue;
    found = true;
    addTask(tasks, step.startedTask, executorId);
  }
  return found;
}

function isReply(item: TranscriptItem): boolean {
  return item.kind === 'assistant' && !item.failedAttempt && item.text.trim().length > 0;
}

function endsTurn(item: TranscriptItem): boolean {
  return (
    item.kind === 'assistant' && !item.failedAttempt && (item.turnCompleted === true || item.usage !== undefined)
  );
}

export function placeStartedTasks(rows: readonly TranscriptRow[], executorId: string): Map<string, StartedTask[]> {
  const placed = new Map<string, StartedTask[]>();
  let tasks = new Map<string, StartedTask>();
  let replyKey: string | null = null;
  let lastKey: string | null = null;
  const finish = () => {
    const key = replyKey ?? lastKey;
    if (key && tasks.size > 0) {
      const merged = new Map<string, StartedTask>();
      for (const task of [...(placed.get(key) ?? []), ...tasks.values()]) addTask(merged, task, executorId);
      placed.set(key, [...merged.values()]);
    }
    tasks = new Map();
    replyKey = null;
    lastKey = null;
  };
  for (const row of rows) {
    if (row.kind === 'item' && isTurnBoundary(row.item)) finish();
    const key = row.kind === 'work' ? row.key : row.item.key;
    const items = row.kind === 'work' ? row.children.map((child) => child.item) : [row.item];
    for (const item of items) {
      if (collectFrom(item, tasks, executorId)) replyKey = null;
      lastKey = key;
      if (row.kind === 'item' && isReply(item)) replyKey = key;
      if (endsTurn(item)) finish();
    }
  }
  finish();
  return placed;
}

export function linkedTaskStatus(
  thread: Pick<UnifiedThread, 'status' | 'running' | 'needsYou' | 'executorOnline'> | undefined,
): LinkedTaskStatus | null {
  if (!thread || thread.status !== 'active' || !thread.executorOnline) return null;
  if (thread.needsYou) return 'needs-you';
  if (thread.running) return 'running';
  return 'idle';
}

export function startedTasksEqual(
  a: readonly StartedTask[] | undefined,
  b: readonly StartedTask[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((task, index) => {
    const other = b[index]!;
    return (
      task.sessionId === other.sessionId &&
      task.deviceId === other.deviceId &&
      task.taskLink === other.taskLink &&
      task.title === other.title &&
      task.created === other.created
    );
  });
}
