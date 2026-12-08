import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  type RunningTaskMoveNotice,
} from './runningTaskMove';
import type { UnifiedThread } from './types';

function makeHost(initialRunning: string[]) {
  const listeners = new Set<() => void>();
  let running = new Set(initialRunning);
  const hidden = new Set<string>();
  const offline = new Set<string>();
  const archived = new Set<string>();
  let roster: { id: string; running: boolean; online: boolean }[] | null = null;
  const queue = { paused: false, pending: ['queued message'] };
  const stopsLeavingTurnRunning = new Set<string>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  const stop = vi.fn((id: string) => {
    queue.paused = true;
    if (stopsLeavingTurnRunning.has(id)) return;
    setRunning([...running].filter((runningId) => runningId !== id));
  });
  function setRunning(ids: string[]) {
    running = new Set(ids);
    notify();
  }
  return {
    queue,
    stop,
    setRunning,
    stopsLeavingTurnRunning,
    hidden,
    offline,
    archived,
    notify,
    setRoster(next: typeof roster) {
      roster = next;
    },
    listenerCount: () => listeners.size,
    members: (listed: () => readonly string[], withRoster = false) =>
      new TaskMoveMembers({
        taskId: 'dev::lead',
        listed: () => listed().filter((id) => !hidden.has(id)),
        observe: (id) =>
          hidden.has(id)
            ? null
            : { running: running.has(id), online: !offline.has(id), archived: archived.has(id) },
        loadRoster: withRoster ? async () => roster : undefined,
      }),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

type Host = ReturnType<typeof makeHost>;

function request(
  host: Host,
  overrides: {
    key?: string;
    choice?: RunningTaskMoveChoice;
    members?: () => readonly string[];
    tracked?: TaskMoveMembers;
    move?: () => Promise<void>;
  } = {},
) {
  const move = vi.fn(overrides.move ?? (async () => {}));
  const onFailed = vi.fn();
  const notices: (RunningTaskMoveNotice | null)[] = [];
  moveTaskAfterTurn({
    key: overrides.key ?? 'dev::lead',
    choice: overrides.choice ?? 'wait',
    members:
      overrides.tracked ?? host.members(overrides.members ?? (() => ['dev::lead', 'dev::worker'])),
    stop: host.stop,
    subscribe: host.subscribe,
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

describe('pending move replacement and team tracking', () => {
  it('drops the waiting move as soon as the user picks another destination, even if that dialog is cancelled', async () => {
    const toA = request(host);
    cancelTaskMove('dev::lead');
    expect(toA.currentNotice()).toBeNull();
    expect(host.listenerCount()).toBe(0);
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(toA.move).not.toHaveBeenCalled();
  });

  it('does not treat a member whose computer went offline as idle', async () => {
    const { move } = request(host);
    host.offline.add('dev::worker');
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    host.offline.delete('dev::worker');
    host.notify();
    await vi.advanceTimersByTimeAsync(500);
    expect(move).toHaveBeenCalledOnce();
  });

  it('keeps stopping only members that are running, and waits for an offline one to come back', async () => {
    host.setRunning(['dev::lead']);
    host.offline.add('dev::worker');
    const { move } = request(host, { choice: 'stop' });
    expect(host.stop).toHaveBeenCalledExactlyOnceWith('dev::lead');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    host.offline.delete('dev::worker');
    host.notify();
    await vi.advanceTimersByTimeAsync(500);
    expect(move).toHaveBeenCalledOnce();
  });

  it('judges a Lead that is not open by its loaded roster, and stops rostered Workers', async () => {
    host.setRunning([]);
    host.hidden.add('dev::far-worker');
    host.setRoster([{ id: 'dev::far-worker', running: true, online: true }]);
    const tracked = host.members(() => ['dev::lead'], true);
    expect(tracked.anyBusy()).toBe(false);
    await tracked.reloadRoster();
    expect(tracked.ids()).toEqual(['dev::lead', 'dev::far-worker']);
    expect(tracked.anyBusy()).toBe(true);
    const { move } = request(host, { choice: 'stop', tracked });
    expect(host.stop).toHaveBeenCalledExactlyOnceWith('dev::far-worker');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    host.setRoster([{ id: 'dev::far-worker', running: false, online: true }]);
    await vi.advanceTimersByTimeAsync(5_000 + 500);
    expect(move).toHaveBeenCalledOnce();
  });

  it('reloads the roster before sending the move and waits for a Worker it reveals', async () => {
    host.setRunning([]);
    host.setRoster([]);
    const tracked = host.members(() => ['dev::lead'], true);
    await tracked.reloadRoster();
    const { move } = request(host, { tracked });
    host.hidden.add('dev::new-worker');
    host.setRoster([{ id: 'dev::new-worker', running: true, online: true }]);
    await vi.advanceTimersByTimeAsync(500);
    expect(move).not.toHaveBeenCalled();
    host.setRoster([{ id: 'dev::new-worker', running: false, online: true }]);
    await vi.advanceTimersByTimeAsync(5_000 + 500);
    expect(move).toHaveBeenCalledOnce();
  });

  it('keeps waiting on a discovered Worker after it leaves view, until it is archived', async () => {
    let listed = ['dev::lead'];
    host.setRunning(['dev::late-worker']);
    const { move } = request(host, { members: () => listed });
    listed = ['dev::lead', 'dev::late-worker'];
    host.notify();
    listed = ['dev::lead'];
    host.hidden.add('dev::late-worker');
    host.setRunning([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(move).not.toHaveBeenCalled();
    host.hidden.delete('dev::late-worker');
    host.archived.add('dev::late-worker');
    host.notify();
    await vi.advanceTimersByTimeAsync(500);
    expect(move).toHaveBeenCalledOnce();
  });

  it('keeps the roster evidence of a running Worker whose synced row still reads idle', async () => {
    host.setRunning([]);
    host.setRoster([{ id: 'dev::stale-worker', running: true, online: true }]);
    const tracked = host.members(() => ['dev::lead', 'dev::stale-worker'], true);
    await tracked.reloadRoster();
    tracked.refresh();
    expect(tracked.isRunning('dev::stale-worker')).toBe(true);
    expect(tracked.anyBusy()).toBe(true);
    const { move } = request(host, { choice: 'stop', tracked });
    expect(host.stop).toHaveBeenCalledExactlyOnceWith('dev::stale-worker');
    host.notify();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(move).not.toHaveBeenCalled();
    host.setRoster([{ id: 'dev::stale-worker', running: false, online: true }]);
    await vi.advanceTimersByTimeAsync(1_000 + 500);
    expect(move).toHaveBeenCalledOnce();
    expect(host.stop).toHaveBeenCalledOnce();
  });

  it('drops a rostered Worker only once a fresh roster no longer lists it', async () => {
    host.setRunning([]);
    host.hidden.add('dev::w');
    host.setRoster([{ id: 'dev::w', running: true, online: true }]);
    const tracked = host.members(() => ['dev::lead'], true);
    await tracked.reloadRoster();
    host.setRoster(null);
    await tracked.reloadRoster();
    expect(tracked.ids()).toContain('dev::w');
    host.setRoster([]);
    await tracked.reloadRoster();
    expect(tracked.ids()).toEqual(['dev::lead']);
    expect(tracked.anyBusy()).toBe(false);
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
