import { describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_SCHEDULE_READ_WAIT_MS,
  keepCurrentWorkerSchedules,
  collectArchiveBoundSchedules,
  checkArchiveBoundSchedule,
  deleteArchiveBoundSchedules,
  listArchiveScheduleExecutorIds,
  listArchiveWorkerThreadIds,
  readArchiveScheduleIndex,
  readLeadRosterWorkerIds,
  type ArchiveBoundSchedule,
} from './archiveBoundSchedules';
import { buildThreadScheduleIndex } from './schedules';
import type { UnifiedSchedule, UnifiedThread } from './types';

function schedule(patch: Partial<UnifiedSchedule> & { scheduleId: string }): UnifiedSchedule {
  const executorId = patch.executorId ?? 'dev-1';
  return {
    id: `${executorId}::${patch.scheduleId}`,
    executorId,
    executorName: 'Mac',
    executorOnline: true,
    name: patch.scheduleId,
    prompt: '',
    status: 'active',
    source: 'user',
    projectConfigId: null,
    cronExpr: '0 9 * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    intervalMs: null,
    targetSessionId: 's1',
    targetThreadId: 'dev-1::s1',
    persistentSession: false,
    workingDir: '/repo',
    projectName: 'repo',
    agentKind: null,
    model: null,
    executionMode: 'agent',
    silentWhenIdle: false,
    hasWebhook: false,
    hasPreRunHook: false,
    nextFireAt: null,
    lastFiredAt: null,
    lastFinishedAt: null,
    expireAt: null,
    createdAt: 0,
    updatedAt: 0,
    running: false,
    unreadCount: 0,
    unreadFailedCount: 0,
    latestRunStatus: null,
    latestRunAt: null,
    latestRunSessionId: null,
    latestRunThreadId: null,
    recentRuns: [],
    ...patch,
  };
}

function thread(patch: Partial<UnifiedThread> = {}): UnifiedThread {
  return {
    id: 'dev-1::s1',
    sessionId: 's1',
    executorId: 'dev-1',
    executorName: 'Mac',
    executorOnline: true,
    title: 'Task',
    preview: null,
    workingDir: '/repo',
    projectDir: '/repo',
    projectName: 'repo',
    agentKind: 'cc',
    model: null,
    status: 'active',
    pinned: false,
    running: false,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: 0,
    updatedAt: 0,
    ...patch,
  };
}

describe('collectArchiveBoundSchedules', () => {
  it('lists only active automations bound to the thread and marks only user ones deletable', () => {
    const index = buildThreadScheduleIndex([
      schedule({ scheduleId: 'daily' }),
      schedule({ scheduleId: 'repo-config', source: 'project', projectConfigId: 'cfg-1' }),
      schedule({ scheduleId: 'legacy', source: null }),
      schedule({ scheduleId: 'paused', status: 'paused' }),
      schedule({ scheduleId: 'other', targetSessionId: 's2', targetThreadId: 'dev-1::s2' }),
    ]);
    const bound = collectArchiveBoundSchedules(thread(), [], index);
    expect(bound.every((item) => item.restoresThread)).toBe(true);
    expect(bound.map((item) => [item.name, item.deletable])).toEqual([
      ['daily', true],
      ['legacy', false],
      ['repo-config', false],
    ]);
  });

  it('returns nothing while the device’s automations have not loaded yet', () => {
    expect(collectArchiveBoundSchedules(thread(), [], buildThreadScheduleIndex([]))).toEqual([]);
  });

  it('includes automations bound to an Orca lead’s active workers, once each', () => {
    const worker = thread({
      id: 'dev-1::w1',
      sessionId: 'w1',
      orcaRole: 'worker',
      orcaLeadSessionId: 's1',
    });
    const archivedWorker = thread({
      id: 'dev-1::w2',
      sessionId: 'w2',
      orcaRole: 'worker',
      orcaLeadSessionId: 's1',
      status: 'archived',
    });
    const remoteWorker = thread({
      id: 'dev-2::r1',
      sessionId: 'r1',
      executorId: 'dev-2',
      orcaRemoteLead: { leadDeviceId: 'dev-1', leadSessionId: 's1', releasedAt: null },
    });
    const releasedWorker = thread({
      id: 'dev-2::r2',
      sessionId: 'r2',
      executorId: 'dev-2',
      orcaRemoteLead: { leadDeviceId: 'dev-1', leadSessionId: 's1', releasedAt: 5 },
    });
    const lead = thread({ orcaRole: 'lead', orcaWorkers: [worker] });
    const workerIds = listArchiveWorkerThreadIds(
      lead,
      [worker, archivedWorker, remoteWorker, releasedWorker],
      null,
      ['dev-3::known-only'],
    );
    expect(workerIds.sort()).toEqual(['dev-1::w1', 'dev-2::r1', 'dev-3::known-only']);
    expect(
      listArchiveWorkerThreadIds(lead, [], ['dev-4::roster-only'], []).sort(),
    ).toEqual(['dev-1::w1', 'dev-4::roster-only']);
    expect(listArchiveScheduleExecutorIds(lead, workerIds, [worker, remoteWorker]).sort()).toEqual([
      'dev-1',
      'dev-2',
      'dev-3',
    ]);
    const index = buildThreadScheduleIndex([
      schedule({ scheduleId: 'lead-job' }),
      schedule({ scheduleId: 'worker-job', targetSessionId: 'w1', targetThreadId: 'dev-1::w1' }),
      schedule({
        scheduleId: 'remote-job',
        executorId: 'dev-2',
        targetSessionId: 'r1',
        targetThreadId: 'dev-2::r1',
      }),
      schedule({ scheduleId: 'stale-job', targetSessionId: 'w2', targetThreadId: 'dev-1::w2' }),
    ]);
    const bound = collectArchiveBoundSchedules(lead, workerIds, index);
    expect(bound.map((item) => [item.name, item.restoresThread])).toEqual([
      ['lead-job', true],
      ['worker-job', false],
      ['remote-job', false],
    ]);
  });

  it.each([
    ['a worker', thread({ orcaRole: 'worker' })],
    ['a review thread', thread({ source: 'review' })],
    ['a bot-managed thread', thread({ source: 'bot' })],
    ['a cross-device worker', thread({ orcaRemoteLead: { leadDeviceId: 'dev-2', leadSessionId: 'l', releasedAt: 1 } })],
  ])('does not promise that the automation restores %s', (_name, target) => {
    const index = buildThreadScheduleIndex([schedule({ scheduleId: 'job' })]);
    expect(collectArchiveBoundSchedules(target, [], index)[0]?.restoresThread).toBe(false);
  });

  it('only offers to delete worker automations once the lead’s roster confirmed the worker', () => {
    const worker = thread({ id: 'dev-1::w1', sessionId: 'w1', orcaRole: 'worker', orcaLeadSessionId: 's1' });
    const index = buildThreadScheduleIndex([
      schedule({ scheduleId: 'lead-job' }),
      schedule({ scheduleId: 'worker-job', targetSessionId: 'w1', targetThreadId: 'dev-1::w1' }),
    ]);
    const lead = thread({ orcaRole: 'lead' });
    const unconfirmed = collectArchiveBoundSchedules(lead, [worker.id], index, null);
    expect(unconfirmed.map((item) => [item.name, item.deletable])).toEqual([
      ['lead-job', true],
      ['worker-job', false],
    ]);
    expect(collectArchiveBoundSchedules(lead, [worker.id], index, [])[1]?.deletable).toBe(false);
    expect(collectArchiveBoundSchedules(lead, [worker.id], index, [worker.id])[1]?.deletable).toBe(true);
  });

  it('looks for workers only under an Orca lead', () => {
    const worker = thread({ id: 'dev-1::w1', orcaRole: 'worker', orcaLeadSessionId: 's1' });
    expect(listArchiveWorkerThreadIds(thread(), [worker], null)).toEqual([]);
  });
});

describe('readArchiveScheduleIndex', () => {
  const cached = buildThreadScheduleIndex([
    schedule({ scheduleId: 'cached-dev-1' }),
    schedule({ scheduleId: 'cached-dev-2', executorId: 'dev-2' }),
  ]);

  it('trusts a fresh read, including one that found no automations left', async () => {
    const { index, complete } = await readArchiveScheduleIndex(['dev-1'], cached, async () => ({
      schedules: [schedule({ scheduleId: 'fresh' })],
      errors: [],
    }));
    expect([...index.byScheduleKey.keys()]).toEqual(['dev-1::fresh']);
    const { index: empty, complete: emptyComplete } = await readArchiveScheduleIndex(['dev-1'], cached, async () => ({ schedules: [], errors: [] }));
    expect(empty.byScheduleKey.size).toBe(0);
    expect([complete, emptyComplete]).toEqual([true, true]);
  });

  it('keeps loaded bindings for devices the read did not reach', async () => {
    const { index: partial, complete: partialComplete } = await readArchiveScheduleIndex(['dev-1', 'dev-2'], cached, async () => ({
      schedules: [schedule({ scheduleId: 'other', executorId: 'dev-3' })],
      errors: [],
      directoryComplete: false,
    }));
    expect([...partial.byScheduleKey.keys()].sort()).toEqual([
      'dev-1::cached-dev-1',
      'dev-2::cached-dev-2',
      'dev-3::other',
    ]);
    const { index: failed, complete: failedComplete } = await readArchiveScheduleIndex(['dev-1', 'dev-2'], cached, async () => ({
      schedules: [schedule({ scheduleId: 'fresh' })],
      errors: [{ executorId: 'dev-2', executorName: 'Linux', error: 'boom' }],
    }));
    expect([...failed.byScheduleKey.keys()].sort()).toEqual(['dev-1::fresh', 'dev-2::cached-dev-2']);
    expect([partialComplete, failedComplete]).toEqual([false, false]);
  });

  it('falls back to what is already loaded when the read fails', async () => {
    const { index, complete } = await readArchiveScheduleIndex(['dev-1'], cached, async () => {
      throw new Error('DEVICE_OFFLINE');
    });
    expect(index).toBe(cached);
    expect(complete).toBe(false);
  });

  it('does not hold up archiving longer than the read budget', async () => {
    vi.useFakeTimers();
    try {
      const pending = readArchiveScheduleIndex(['dev-1'], cached, () => new Promise(() => undefined));
      await vi.advanceTimersByTimeAsync(ARCHIVE_SCHEDULE_READ_WAIT_MS);
      await expect(pending).resolves.toEqual({ index: cached, complete: false });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('deleteArchiveBoundSchedules', () => {
  const item = (id: string, deletable = true): ArchiveBoundSchedule => ({
    id: `dev-1::${id}`,
    executorId: 'dev-1',
    name: id,
    source: deletable ? 'user' : 'project',
    workingDir: null,
    projectConfigId: null,
    targetThreadId: 'dev-1::s1',
    deletable,
    restoresThread: true,
  });

  const bound = async () => 'bound' as const;

  it('deletes only deletable automations and reports failures without stopping', async () => {
    const remove = vi.fn(async (target: ArchiveBoundSchedule) => {
      if (target.name === 'offline') throw new Error('DEVICE_OFFLINE');
    });
    const result = await deleteArchiveBoundSchedules(
      [item('a'), item('cfg', false), item('offline'), item('b'), item('a')],
      remove,
      bound,
    );
    expect(remove.mock.calls.map(([target]) => target.name)).toEqual(['a', 'offline', 'b']);
    expect(result.deleted.map((target) => target.name)).toEqual(['a', 'b']);
    expect(result.failed.map((target) => target.name)).toEqual(['offline']);
  });

  it('treats an automation already removed elsewhere as deleted', async () => {
    const result = await deleteArchiveBoundSchedules(
      [item('gone')],
      async () => {
        throw new Error('[NOT_FOUND] Schedule not found: gone');
      },
      bound,
    );
    expect(result.deleted).toHaveLength(1);
    expect(result.failed).toHaveLength(0);
  });

  it('stops before the next deletion once the account that confirmed it is gone', async () => {
    let authorized = true;
    const remove = vi.fn(async () => {
      authorized = false;
    });
    const result = await deleteArchiveBoundSchedules([item('a'), item('b')], remove, bound, () => authorized);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(result.deleted.map((target) => target.name)).toEqual(['a']);
  });

  it('rechecks each binding right before deleting it', async () => {
    const remove = vi.fn(async () => undefined);
    const states: Record<string, 'bound' | 'gone' | 'unknown'> = { a: 'bound', b: 'unknown', c: 'gone' };
    const check = vi.fn(async (target: ArchiveBoundSchedule) => states[target.name]!);
    const result = await deleteArchiveBoundSchedules([item('a'), item('b'), item('c')], remove, check);
    expect(check.mock.calls.map(([target]) => target.name)).toEqual(['a', 'b', 'c']);
    expect(remove.mock.calls.map(([target]) => target.name)).toEqual(['a']);
    expect(result.deleted.map((target) => target.name)).toEqual(['a', 'c']);
    expect(result.failed.map((target) => target.name)).toEqual(['b']);
  });
});

describe('readLeadRosterWorkerIds', () => {
  it('maps the lead’s roster to worker thread keys, including ones on other devices', async () => {
    const ids = await readLeadRosterWorkerIds(thread({ orcaRole: 'lead' }), async () => [
      { workerId: 'a', sessionId: 'w1' } as never,
      { workerId: 'b', sessionId: 'w2', executionDevice: { deviceId: 'dev-9', remoteSessionId: 'r9' } } as never,
    ]);
    expect(ids).toEqual(['dev-1::w1', 'dev-9::r9']);
  });

  it('skips the read for non-leads and reports an unavailable roster as unknown', async () => {
    const list = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await readLeadRosterWorkerIds(thread(), list)).toEqual([]);
    expect(list).not.toHaveBeenCalled();
    expect(await readLeadRosterWorkerIds(thread({ orcaRole: 'lead' }), list)).toBeNull();
    expect(await readLeadRosterWorkerIds(thread({ orcaRole: 'lead' }), async () => [])).toEqual([]);
  });
});

describe('checkArchiveBoundSchedule', () => {
  const target = (name: string): ArchiveBoundSchedule => ({
    id: `dev-1::${name}`,
    executorId: 'dev-1',
    name,
    source: 'user',
    workingDir: null,
    projectConfigId: null,
    targetThreadId: 'dev-1::s1',
    deletable: true,
    restoresThread: true,
  });

  it('confirms only an automation still user-owned and bound to the archived thread', async () => {
    const rows = new Map([
      ['dev-1::same', schedule({ scheduleId: 'same' })],
      ['dev-1::rebound', schedule({ scheduleId: 'rebound', targetSessionId: 's9', targetThreadId: 'dev-1::s9' })],
      ['dev-1::now-project', schedule({ scheduleId: 'now-project', source: 'project' })],
    ]);
    const get = async (key: string) => rows.get(key) ?? null;
    expect(await checkArchiveBoundSchedule(target('same'), get)).toBe('bound');
    expect(await checkArchiveBoundSchedule(target('rebound'), get)).toBe('unknown');
    expect(await checkArchiveBoundSchedule(target('now-project'), get)).toBe('unknown');
    expect(await checkArchiveBoundSchedule(target('removed'), get)).toBe('gone');
  });

  it('tells a missing automation apart from a device it could not reach', async () => {
    expect(
      await checkArchiveBoundSchedule(target('x'), async () => {
        throw new Error('[NOT_FOUND] Schedule not found: x');
      }),
    ).toBe('gone');
    expect(
      await checkArchiveBoundSchedule(target('x'), async () => {
        throw new Error('DEVICE_OFFLINE');
      }),
    ).toBe('unknown');
  });
});

describe('keepCurrentWorkerSchedules', () => {
  const entry = (name: string, targetThreadId: string): ArchiveBoundSchedule => ({
    id: `dev-1::${name}`,
    executorId: 'dev-1',
    name,
    source: 'user',
    workingDir: null,
    projectConfigId: null,
    targetThreadId,
    deletable: true,
    restoresThread: targetThreadId === 'dev-1::s1',
  });
  const lead = thread({ orcaRole: 'lead' });

  it('drops automations of workers that left the lead since the dialog opened', async () => {
    const result = await keepCurrentWorkerSchedules(
      lead,
      [entry('lead', 'dev-1::s1'), entry('stays', 'dev-1::w1'), entry('left', 'dev-1::w2')],
      async () => [{ workerId: 'a', sessionId: 'w1' } as never],
    );
    expect(result.kept.map((item) => item.name)).toEqual(['lead', 'stays']);
    expect(result.dropped.map((item) => item.name)).toEqual(['left']);
  });

  it('keeps no worker automation when the roster cannot be read', async () => {
    const result = await keepCurrentWorkerSchedules(lead, [entry('lead', 'dev-1::s1'), entry('w', 'dev-1::w1')], async () => {
      throw new Error('offline');
    });
    expect(result.kept.map((item) => item.name)).toEqual(['lead']);
    expect(result.dropped.map((item) => item.name)).toEqual(['w']);
  });

  it('skips the roster read when only the lead’s own automations are selected', async () => {
    const list = vi.fn(async () => []);
    const result = await keepCurrentWorkerSchedules(lead, [entry('lead', 'dev-1::s1')], list);
    expect(list).not.toHaveBeenCalled();
    expect(result.kept).toHaveLength(1);
  });
});
