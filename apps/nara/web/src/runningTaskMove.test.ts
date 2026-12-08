import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelAllTaskMoves,
  isThreadTurnRunning,
  moveTaskAfterTurn,
  moveTaskNow,
  taskMoveMemberIds,
  taskMoveTargetName,
  type RunningTaskMoveChoice,
  type RunningTaskMoveNotice,
} from './runningTaskMove';
import type { UnifiedThread } from './types';

function makeHost(initialRunning: string[]) {
  const listeners = new Set<() => void>();
  let running = new Set(initialRunning);
  const queue = { paused: false, pending: ['queued message'] };
  const stopsLeavingTurnRunning = new Set<string>();
  const stop = vi.fn((id: string) => {
    queue.paused = true;
    if (stopsLeavingTurnRunning.has(id)) return;
    setRunning([...running].filter((runningId) => runningId !== id));
  });
  function setRunning(ids: string[]) {
    running = new Set(ids);
    for (const listener of [...listeners]) listener();
  }
  return {
    queue,
    stop,
    setRunning,
    stopsLeavingTurnRunning,
    listenerCount: () => listeners.size,
    activity: (members: () => readonly string[]) => ({
      members,
      isRunning: (id: string) => running.has(id),
      stop,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    }),
  };
}

type Host = ReturnType<typeof makeHost>;

function request(
  host: Host,
  overrides: {
    key?: string;
    choice?: RunningTaskMoveChoice;
    members?: () => readonly string[];
    move?: () => Promise<void>;
  } = {},
) {
  const move = vi.fn(overrides.move ?? (async () => {}));
  const onFailed = vi.fn();
  const notices: (RunningTaskMoveNotice | null)[] = [];
  moveTaskAfterTurn({
    key: overrides.key ?? 'dev::lead',
    choice: overrides.choice ?? 'wait',
    activity: host.activity(overrides.members ?? (() => ['dev::lead', 'dev::worker'])),
    move,
    onFailed,
    onNotice: (notice) => notices.push(notice),
  });
  return { move, onFailed, notices, currentNotice: () => notices[notices.length - 1] ?? null };
}

let host: Host;

beforeEach(() => {
  vi.useFakeTimers();
  host = makeHost(['dev::worker']);
});

afterEach(() => {
  cancelAllTaskMoves();
  vi.useRealTimers();
});

describe('moveTaskAfterTurn', () => {
  it('waits for every member to end its turn, then moves once and clears the notice', async () => {
    const { move, onFailed, currentNotice } = request(host);
    expect(currentNotice()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(499);
    expect(move).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(move).toHaveBeenCalledOnce();
    expect(currentNotice()).toBeNull();
    host.setRunning(['dev::lead']);
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).toHaveBeenCalledOnce();
    expect(onFailed).not.toHaveBeenCalled();
    expect(host.stop).not.toHaveBeenCalled();
    expect(host.listenerCount()).toBe(0);
  });

  it('keeps waiting through a turn a queued message starts', async () => {
    const { move } = request(host);
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(200);
    host.setRunning(['dev::lead']);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(move).toHaveBeenCalledOnce();
  });

  it('stops running members once like the stop button, keeps their queue paused, then moves', async () => {
    const move = vi.fn().mockRejectedValueOnce(new Error('running')).mockResolvedValue(undefined);
    const { onFailed, notices } = request(host, { choice: 'stop', move });
    expect(host.stop).toHaveBeenCalledExactlyOnceWith('dev::worker');
    expect(notices).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(move).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1000);
    expect(move).toHaveBeenCalledTimes(2);
    expect(onFailed).not.toHaveBeenCalled();
    expect(host.stop).toHaveBeenCalledOnce();
    expect(host.queue).toEqual({ paused: true, pending: ['queued message'] });
  });

  it('reports a move that keeps failing after the stop and leaves the stopped queue paused', async () => {
    const refused = new Error('MIGRATION_PROJECT_FAILED');
    const { move, onFailed } = request(host, {
      choice: 'stop',
      move: async () => {
        throw refused;
      },
    });
    await vi.advanceTimersByTimeAsync(500 + 1000 + 2000 + 4000);
    expect(move).toHaveBeenCalledTimes(4);
    expect(onFailed).toHaveBeenCalledExactlyOnceWith(refused);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(move).toHaveBeenCalledTimes(4);
    expect(host.stop).toHaveBeenCalledOnce();
    expect(host.queue.paused).toBe(true);
    expect(host.listenerCount()).toBe(0);
  });

  it('shows a cancellable notice when a stopped member stays busy, without stopping it again', async () => {
    host.stopsLeavingTurnRunning.add('dev::worker');
    const { move, currentNotice } = request(host, { choice: 'stop' });
    host.setRunning(['dev::worker']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(host.stop).toHaveBeenCalledOnce();
    expect(move).not.toHaveBeenCalled();
    currentNotice()?.cancel();
    expect(currentNotice()).toBeNull();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
  });

  it('moves nothing when the user cancels while waiting', async () => {
    const { move, currentNotice } = request(host);
    await vi.advanceTimersByTimeAsync(5_000);
    currentNotice()?.cancel();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    expect(currentNotice()).toBeNull();
    expect(host.listenerCount()).toBe(0);
  });

  it('replaces a waiting move with a later choice for the same task', async () => {
    const first = request(host);
    const second = request(host, { choice: 'wait' });
    expect(first.currentNotice()).toBeNull();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(first.move).not.toHaveBeenCalled();
    expect(second.move).toHaveBeenCalledOnce();
  });

  it('lets an immediate move supersede a waiting one during settling', async () => {
    const waiting = request(host);
    host.setRunning([]);
    const immediate = vi.fn(async () => {});
    await moveTaskNow('dev::lead', immediate);
    await vi.advanceTimersByTimeAsync(500);
    expect(immediate).toHaveBeenCalledOnce();
    expect(waiting.move).not.toHaveBeenCalled();
  });

  it('serialises a replacement behind a move already sent to the computer', async () => {
    let finishFirst!: () => void;
    const first = request(host, {
      move: () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    });
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(first.move).toHaveBeenCalledOnce();
    const replacement = vi.fn(async () => {});
    const done = moveTaskNow('dev::lead', replacement);
    await vi.advanceTimersByTimeAsync(500);
    expect(replacement).not.toHaveBeenCalled();
    finishFirst();
    await done;
    expect(replacement).toHaveBeenCalledOnce();
  });

  it('drops every pending move when the account changes', async () => {
    const { move, currentNotice } = request(host);
    cancelAllTaskMoves();
    expect(currentNotice()).toBeNull();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
  });

  it('waits for Workers that join the team after the move was requested', async () => {
    let members = ['dev::lead'];
    host.setRunning([]);
    const { move } = request(host, { members: () => members });
    members = ['dev::lead', 'dev::new-worker'];
    host.setRunning(['dev::new-worker']);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(move).not.toHaveBeenCalled();
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(move).toHaveBeenCalledOnce();
  });
});

function makeThread(overrides: Partial<UnifiedThread>): UnifiedThread {
  return {
    id: 'dev::lead',
    sessionId: 'lead',
    executorId: 'dev',
    status: 'active',
    running: false,
    pendingInteractionCount: 0,
    ...overrides,
  } as UnifiedThread;
}

describe('task move helpers', () => {
  it('treats a turn waiting on the user as still running, judging a Lead by its own state', () => {
    expect(isThreadTurnRunning(makeThread({ pendingInteractionCount: 1 }))).toBe(true);
    expect(isThreadTurnRunning(makeThread({ running: true }))).toBe(true);
    expect(isThreadTurnRunning(makeThread({}))).toBe(false);
    expect(
      isThreadTurnRunning(
        makeThread({
          running: true,
          orcaLeadOwn: { running: false, needsYou: false, waitingOn: 'none', pendingInteractionCount: 0 },
        }),
      ),
    ).toBe(false);
  });

  it('includes a Lead’s active local and cross-computer Workers but not released or archived ones', () => {
    const lead = makeThread({ orcaRole: 'lead' });
    const threads = [
      lead,
      makeThread({ id: 'dev::w1', sessionId: 'w1', orcaRole: 'worker', orcaLeadSessionId: 'lead' }),
      makeThread({
        id: 'dev::w2',
        sessionId: 'w2',
        orcaRole: 'worker',
        orcaLeadSessionId: 'lead',
        status: 'archived',
      }),
      makeThread({ id: 'other::w3', executorId: 'other', orcaRole: 'worker', orcaLeadSessionId: 'lead' }),
      makeThread({
        id: 'remote::w4',
        executorId: 'remote',
        orcaRemoteLead: { leadDeviceId: 'dev', leadSessionId: 'lead' },
      }),
      makeThread({
        id: 'remote::w5',
        executorId: 'remote',
        orcaRemoteLead: { leadDeviceId: 'dev', leadSessionId: 'lead', releasedAt: 1 },
      }),
    ];
    expect(taskMoveMemberIds(threads, lead)).toEqual(['dev::lead', 'dev::w1', 'remote::w4']);
    expect(taskMoveMemberIds(threads, makeThread({ id: 'dev::solo', sessionId: 'solo' }))).toEqual([
      'dev::solo',
    ]);
  });

  it('names the destination by its folder, or as chat', () => {
    expect(taskMoveTargetName('/Users/dev/Projects/site/', 'Chat')).toBe('site');
    expect(taskMoveTargetName('C:\\work\\app', 'Chat')).toBe('app');
    expect(taskMoveTargetName(null, 'Chat')).toBe('Chat');
  });
});
