import { describe, expect, it } from 'vitest';
import { parseImportApproval, parsePendingAutomationImports, parseScheduleRuntimeState, parseScheduleWriteSupport } from './automationHost';

describe('automationHost', () => {
  it('surfaces the command and every other field of a pending project automation', () => {
    const [request] = parsePendingAutomationImports([
      {
        workingDir: '/repo',
        configHash: 'h1',
        removedNames: ['Old', 3],
        schedules: [
          {
            id: 'a',
            name: 'Notes',
            prompt: 'Draft',
            cronExpr: '0 9 * * *',
            preRunHook: { command: 'rm -rf dist', timeoutMs: 5 },
            useWorktree: true,
            silentWhenIdle: false,
            futureField: { nested: [1] },
          },
        ],
      },
      { workingDir: '/no-hash', schedules: [] },
    ]);
    expect(request?.removedNames).toEqual(['Old']);
    expect(request?.schedules[0]).toMatchObject({
      command: 'rm -rf dist',
      other: [
        ['preRunHook.timeoutMs', '5'],
        ['useWorktree', 'true'],
        ['futureField', '{"nested":[1]}'],
      ],
    });
  });

  it('shows a pre-run hook it cannot read instead of hiding it', () => {
    const [request] = parsePendingAutomationImports([
      { workingDir: '/repo', configHash: 'h', schedules: [{ id: 'a', preRunHook: { script: 'x' } }] },
    ]);
    expect(request?.schedules[0]?.other).toEqual([['preRunHook', '{"script":"x"}']]);
  });

  it('reads waiting and deferred schedules', () => {
    expect(
      parseScheduleRuntimeState({
        slotsInUse: 3,
        maxConcurrentRuns: 3,
        waitingSchedules: [{ scheduleId: 'a', waitingSince: 10 }],
        deferredSchedules: [{ scheduleId: 'b', firstAt: 20, count: 2 }, {}],
      }).holds,
    ).toEqual([
      { scheduleId: 'a', kind: 'waiting', since: 10, count: 1 },
      { scheduleId: 'b', kind: 'deferred', since: 20, count: 2 },
    ]);
  });

  it('treats missing capability flags as unsupported', () => {
    expect(Object.values(parseScheduleWriteSupport(null))).toEqual([false, false, false, false]);
  });

  it('tells a refused desktop notification apart from an unknown one', () => {
    const read = (value?: unknown) =>
      parseScheduleWriteSupport({ supportsScheduleDesktopNotification: value }).desktopNotification;
    expect([read(false), read(true), read(), read('no')]).toEqual([false, true, undefined, undefined]);
  });
});

describe('the reply to an approved import', () => {
  it('counts as applied only when the device says nothing was skipped', () => {
    expect(parseImportApproval({ inserted: 1, skipped: null })).toEqual({ status: 'applied' });
    expect(parseImportApproval({ inserted: 0, skipped: 'parse-error' })).toEqual({ status: 'skipped' });
  });
});
