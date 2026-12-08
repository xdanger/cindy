import { makeThreadKey } from './net/threads';
import type { UnifiedThread } from './types';

export type RunningTaskMoveChoice = 'wait' | 'stop';

export interface RunningTaskMoveNotice {
  cancel(): void;
}

export interface TaskMoveMemberState {
  running: boolean;
  online: boolean;
  archived: boolean;
}

export interface TaskMoveRosterMember {
  id: string;
  running: boolean;
  online: boolean;
}

export interface TaskMoveMemberSource {
  taskId: string;
  listed(): readonly string[];
  observe(id: string): TaskMoveMemberState | null;
  loadRoster?(): Promise<readonly TaskMoveRosterMember[] | null>;
}

export class TaskMoveMembers {
  private readonly known = new Map<
    string,
    { last: TaskMoveMemberState | null; fromRoster: boolean; rosterRunning: boolean }
  >();

  constructor(private readonly source: TaskMoveMemberSource) {
    this.known.set(source.taskId, { last: null, fromRoster: false, rosterRunning: false });
    this.refresh();
  }

  get hasRoster(): boolean {
    return Boolean(this.source.loadRoster);
  }

  refresh(): void {
    for (const id of this.source.listed()) {
      if (!this.known.has(id)) this.known.set(id, { last: null, fromRoster: false, rosterRunning: false });
    }
    for (const [id, entry] of this.known) {
      const observed = this.source.observe(id);
      if (!observed) continue;
      if (observed.archived && id !== this.source.taskId) this.known.delete(id);
      else entry.last = observed;
    }
  }

  async reloadRoster(): Promise<void> {
    const roster = await this.source.loadRoster?.().catch(() => null);
    if (!roster) return;
    const rosterIds = new Set(roster.map((member) => member.id));
    for (const [id, entry] of this.known) {
      if (entry.fromRoster && !rosterIds.has(id) && id !== this.source.taskId) this.known.delete(id);
    }
    for (const member of roster) {
      if (member.id === this.source.taskId) continue;
      const entry = this.known.get(member.id) ?? { last: null, fromRoster: true, rosterRunning: false };
      entry.fromRoster = true;
      entry.rosterRunning = member.running;
      entry.last = this.source.observe(member.id) ?? {
        running: member.running,
        online: member.online,
        archived: false,
      };
      this.known.set(member.id, entry);
    }
    this.refresh();
  }

  ids(): string[] {
    return [...this.known.keys()];
  }

  isRunning(id: string): boolean {
    const entry = this.known.get(id);
    return entry ? entry.rosterRunning || entry.last?.running === true : false;
  }

  isBusy(id: string): boolean {
    const last = this.known.get(id)?.last;
    return this.isRunning(id) || last?.online === false;
  }

  anyBusy(): boolean {
    return this.ids().some((id) => this.isBusy(id));
  }
}

const SETTLE_MS = 500;
const RETRY_DELAYS_MS = [1000, 2000, 4000];
const ROSTER_POLL_MS = 5000;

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

export function cancelTaskMove(key: string): void {
  pendingTaskMoves.get(key)?.();
}

export function cancelAllTaskMoves(): void {
  for (const cancel of [...pendingTaskMoves.values()]) cancel();
}

export function moveTaskAfterTurn({
  key,
  choice,
  members,
  stop,
  subscribe,
  move,
  onFailed,
  onNotice,
}: {
  key: string;
  choice: RunningTaskMoveChoice;
  members: TaskMoveMembers;
  stop(id: string): void;
  subscribe(listener: () => void): () => void;
  move(): Promise<void>;
  onFailed(error: unknown): void;
  onNotice(notice: RunningTaskMoveNotice | null): void;
}): void {
  pendingTaskMoves.get(key)?.();
  const busy = () => {
    members.refresh();
    return members.anyBusy();
  };
  let disposed = false;
  let moving = false;
  let stopping = false;
  const stopRequested = new Set<string>();
  let retries = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rosterTimer: ReturnType<typeof setInterval> | undefined;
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
    clearInterval(rosterTimer);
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
      members.refresh();
      for (const id of members.ids()) {
        if (disposed) break;
        if (stopRequested.has(id) || !members.isRunning(id)) continue;
        stopRequested.add(id);
        stop(id);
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
        if (members.hasRoster) await members.reloadRoster();
        if (disposed) return;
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
  unsubscribe = subscribe(check);
  if (members.hasRoster) {
    rosterTimer = setInterval(() => {
      void members.reloadRoster().then(check);
    }, ROSTER_POLL_MS);
  }
  check();
}
