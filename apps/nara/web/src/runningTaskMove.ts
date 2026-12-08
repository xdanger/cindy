import { makeThreadKey } from './net/threads';
import type { UnifiedThread } from './types';

export type RunningTaskMoveChoice = 'wait' | 'stop';

export interface RunningTaskMoveActivity {
  members(): readonly string[];
  isRunning(threadId: string): boolean;
  stop(threadId: string): void;
  subscribe(listener: () => void): () => void;
}

export interface RunningTaskMoveNotice {
  cancel(): void;
}

const SETTLE_MS = 500;
const RETRY_DELAYS_MS = [1000, 2000, 4000];

const pendingTaskMoves = new Map<string, () => void>();
const inFlightMoves = new Map<string, Promise<void>>();

export function isThreadTurnRunning(
  thread: Pick<UnifiedThread, 'running' | 'pendingInteractionCount' | 'orcaLeadOwn'>,
): boolean {
  const own = thread.orcaLeadOwn ?? thread;
  return own.running || own.pendingInteractionCount > 0;
}

export function taskMoveTargetName(workingDir: string | null, chatName: string): string {
  if (!workingDir) return chatName;
  return workingDir.split(/[\\/]/).filter(Boolean).pop() ?? workingDir;
}

export function taskMoveMemberIds(
  threads: readonly UnifiedThread[],
  thread: Pick<UnifiedThread, 'id' | 'executorId' | 'sessionId' | 'orcaRole'>,
): string[] {
  if (thread.orcaRole !== 'lead') return [thread.id];
  const workers = threads.filter(
    (candidate) =>
      candidate.status === 'active' &&
      ((candidate.orcaRole === 'worker' &&
        candidate.executorId === thread.executorId &&
        candidate.orcaLeadSessionId === thread.sessionId) ||
        (candidate.orcaRemoteLead != null &&
          candidate.orcaRemoteLead.releasedAt == null &&
          makeThreadKey(candidate.orcaRemoteLead.leadDeviceId, candidate.orcaRemoteLead.leadSessionId) ===
            thread.id)),
  );
  return [thread.id, ...workers.map((worker) => worker.id)];
}

export async function dispatchTaskMove(key: string, move: () => Promise<void>): Promise<void> {
  for (let active = inFlightMoves.get(key); active; active = inFlightMoves.get(key)) {
    await active.catch(() => undefined);
  }
  const request = Promise.resolve().then(move);
  inFlightMoves.set(key, request);
  try {
    await request;
  } finally {
    if (inFlightMoves.get(key) === request) inFlightMoves.delete(key);
  }
}

export async function moveTaskNow(key: string, move: () => Promise<void>): Promise<void> {
  pendingTaskMoves.get(key)?.();
  let superseded = false;
  const cancel = () => {
    superseded = true;
  };
  pendingTaskMoves.set(key, cancel);
  await dispatchTaskMove(key, async () => {
    if (pendingTaskMoves.get(key) === cancel) pendingTaskMoves.delete(key);
    if (!superseded) await move();
  });
}

export function cancelAllTaskMoves(): void {
  for (const cancel of [...pendingTaskMoves.values()]) cancel();
}

export function moveTaskAfterTurn({
  key,
  choice,
  activity,
  move,
  onFailed,
  onNotice,
}: {
  key: string;
  choice: RunningTaskMoveChoice;
  activity: RunningTaskMoveActivity;
  move(): Promise<void>;
  onFailed(error: unknown): void;
  onNotice(notice: RunningTaskMoveNotice | null): void;
}): void {
  pendingTaskMoves.get(key)?.();
  const busy = () => activity.members().some((id) => activity.isRunning(id));
  let disposed = false;
  let moving = false;
  let stopping = false;
  const stopRequested = new Set<string>();
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let notice: RunningTaskMoveNotice | null = null;
  let unsubscribe: (() => void) | undefined;
  const hideNotice = () => {
    if (!notice) return;
    notice = null;
    onNotice(null);
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    unsubscribe?.();
    hideNotice();
    if (pendingTaskMoves.get(key) === dispose) pendingTaskMoves.delete(key);
  };
  const showNotice = () => {
    if (notice) return;
    const current: RunningTaskMoveNotice = {
      cancel: () => {
        if (notice === current) dispose();
      },
    };
    notice = current;
    onNotice(current);
  };
  const schedule = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void attempt(), ms);
  };
  function stopRunningMembers(): boolean {
    if (choice !== 'stop') return false;
    let sent = false;
    stopping = true;
    try {
      for (const id of activity.members()) {
        if (disposed) break;
        if (stopRequested.has(id) || !activity.isRunning(id)) continue;
        stopRequested.add(id);
        activity.stop(id);
        sent = true;
      }
    } finally {
      stopping = false;
    }
    return sent;
  }
  function check() {
    if (disposed || moving || stopping) return;
    const sentStop = stopRunningMembers();
    if (disposed) return;
    const stillBusy = busy();
    if (sentStop || stillBusy) {
      clearTimeout(timer);
      timer = undefined;
      retries = 0;
    }
    if (choice === 'wait' || stillBusy) showNotice();
    if (!stillBusy && timer === undefined) schedule(SETTLE_MS);
  }
  async function attempt() {
    timer = undefined;
    if (disposed) return;
    if (busy()) return check();
    moving = true;
    try {
      await dispatchTaskMove(key, async () => {
        if (disposed || busy()) return;
        if (stopRunningMembers()) {
          retries = 0;
          return;
        }
        if (busy()) return;
        hideNotice();
        await move();
        dispose();
      });
      if (busy()) retries = 0;
    } catch (error) {
      if (disposed) return;
      if (busy()) {
        retries = 0;
        return;
      }
      if (retries < RETRY_DELAYS_MS.length) return schedule(RETRY_DELAYS_MS[retries++]!);
      dispose();
      onFailed(error);
    } finally {
      moving = false;
      check();
    }
  }
  pendingTaskMoves.set(key, dispose);
  unsubscribe = activity.subscribe(check);
  check();
}
