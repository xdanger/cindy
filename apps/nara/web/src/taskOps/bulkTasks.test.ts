import { afterEach, describe, expect, it } from 'vitest';
import { parseProjectArchiveOutcome, parseProjectArchivePreview } from '../projectArchive';
import type { UnifiedThread, WorktreeRemovalPreflight } from '../types';
import { readArchiveBlock, readInspectionBlock, readUnlistedBlock, runBulkTasks } from './bulkTasks';
import { rangeBetween, taskSelection } from './taskSelection';

const idle = {
  executorOnline: true,
  running: false,
  pendingInteractionCount: 0,
} as UnifiedThread;

describe('what keeps a task out of a bulk archive', () => {
  it('leaves tasks that are working, starting or out of reach', () => {
    const block = (patch: Partial<UnifiedThread>, pendingCreation = false) =>
      readArchiveBlock({ ...idle, ...patch }, { pendingCreation });
    expect(block({})).toBeNull();
    expect(block({}, true)).toBe('starting');
    expect(block({ executorOnline: false })).toBe('offline');
    expect(block({ running: true })).toBe('running');
    expect(block({ autoContinuePending: true })).toBe('running');
    expect(
      block({ orcaWorkers: [{ running: true }] as unknown as UnifiedThread['orcaWorkers'] }),
    ).toBe('running');
    expect(block({ pendingInteractionCount: 1 })).toBe('waiting');
  });

  it('keeps a task the list has not loaded when an automation uses it, or nobody can tell', () => {
    const targets = new Set(['dev::used']);
    expect(readUnlistedBlock('dev::used', targets)).toBe('automation');
    expect(readUnlistedBlock('dev::free', targets)).toBeNull();
    expect(readUnlistedBlock('dev::free', null)).toBe('unchecked');
  });

  it('archives only when the worktree is known to be clean', () => {
    const block = (
      preflight: WorktreeRemovalPreflight,
      boundScheduleCount = 0,
      schedulesChecked = true,
    ) => readInspectionBlock({ preflight, boundScheduleCount, schedulesChecked });
    expect(block('clean')).toBeNull();
    for (const preflight of ['dirty', 'dirty-discardable', 'unmerged', 'git-operation'] as const) {
      expect(block(preflight)).toBe('changes');
    }
    expect(block('unknown')).toBe('unchecked');
    expect(block('timed-out')).toBe('unchecked');
    expect(block('clean', 1)).toBe('automation');
    expect(block('clean', 0, false)).toBe('unchecked');
    expect(block('clean', 1, false)).toBe('automation');
  });
});

describe('runBulkTasks', () => {
  const items = ['a', 'b', 'c'].map((id) => ({ id, title: id.toUpperCase() }));

  it('goes on past a failure and says which task it was', async () => {
    const report = await runBulkTasks({
      action: 'archive',
      items,
      isCurrent: () => true,
      step: async ({ id }) => {
        if (id === 'a') throw new Error('lost');
        return id === 'b' ? { reason: 'changes' } : 'done';
      },
    });
    expect(report).toEqual({
      action: 'archive',
      done: ['c'],
      issues: [
        { id: 'a', title: 'A', reason: 'failed' },
        { id: 'b', title: 'B', reason: 'changes' },
      ],
    });
  });

  it('stops before the next task once the account is no longer current', async () => {
    const touched: string[] = [];
    let current = true;
    const report = await runBulkTasks({
      action: 'archive',
      items,
      isCurrent: () => current,
      step: async ({ id }) => {
        touched.push(id);
        current = false;
        return 'done';
      },
    });
    expect(report).toBeNull();
    expect(touched).toEqual(['a']);
  });
});

describe('taskSelection', () => {
  afterEach(() => taskSelection.stop());

  it('extends from the first chosen task in either direction', () => {
    const order = ['a', 'b', 'c', 'd'];
    expect(rangeBetween(order, 'c', 'a')).toEqual(['a', 'b', 'c']);
    taskSelection.start('b');
    taskSelection.extendTo('d', order);
    expect([...(taskSelection.read()?.ids ?? [])]).toEqual(['b', 'c', 'd']);
    taskSelection.toggle('c');
    expect([...(taskSelection.read()?.ids ?? [])]).toEqual(['b', 'd']);
  });
});

describe('project archive replies', () => {
  it('keeps back a task whose block it does not know', () => {
    expect(
      parseProjectArchivePreview([
        { id: 'a', blocked: null, hasWorktree: false },
        { id: 'b', blocked: 'something-new' },
        { blocked: null },
      ]),
    ).toEqual([
      { sessionId: 'a', blocked: null, hasWorktree: false },
      { sessionId: 'b', blocked: 'attached', hasWorktree: true },
    ]);
  });

  it('never reads an unknown reply as archived', () => {
    expect(parseProjectArchiveOutcome('updated')).toBe('updated');
    expect(() => parseProjectArchiveOutcome(undefined)).toThrow();
  });
});
