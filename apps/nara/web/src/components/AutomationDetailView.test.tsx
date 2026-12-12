// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { api, type NaraRuntimeEvent } from '../api';
import { I18nProvider, setActiveLocaleForTests } from '../i18n';
import { translate } from '../i18n/core';
import { en } from '../i18n/en';
import type { ScheduleRunEntry, UnifiedSchedule } from '../types';
import { AutomationDetailView } from './AutomationDetailView';

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
}

function dispatchVisibility(state: DocumentVisibilityState): void {
  setVisibility(state);
  document.dispatchEvent(new Event('visibilitychange'));
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function makeSchedule(overrides: Partial<UnifiedSchedule> = {}): UnifiedSchedule {
  const scheduleId = overrides.scheduleId ?? 'sch-1';
  const executorId = overrides.executorId ?? 'dev-1';
  return {
    id: `${executorId}::${scheduleId}`,
    scheduleId,
    executorId,
    executorName: 'Studio',
    executorOnline: true,
    name: 'PR check',
    prompt: 'Inspect pull requests',
    status: 'active',
    source: 'user',
    projectConfigId: null,
    cronExpr: '*/30 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    intervalMs: 30 * 60 * 1000,
    targetSessionId: null,
    targetThreadId: null,
    persistentSession: false,
    workingDir: '/repo',
    projectName: 'cindy',
    agentKind: 'codex',
    model: 'gpt-5.4',
    executionMode: 'agent',
    silentWhenIdle: true,
    hasWebhook: false,
    hasPreRunHook: true,
    nextFireAt: null,
    lastFiredAt: 1_000,
    lastFinishedAt: 2_000,
    expireAt: null,
    createdAt: 500,
    updatedAt: 2_000,
    running: false,
    unreadCount: 0,
    unreadFailedCount: 0,
    latestRunStatus: 'success',
    latestRunAt: 1_000,
    latestRunSessionId: null,
    latestRunThreadId: null,
    recentRuns: [],
    ...overrides,
  };
}

function makeRun(index: number, overrides: Partial<ScheduleRunEntry> = {}): ScheduleRunEntry {
  return {
    id: `run-${index}`,
    scheduleId: 'sch-1',
    executorId: 'dev-1',
    sessionId: null,
    threadId: null,
    firedAt: 100_000 - index * 1_000,
    finishedAt: 100_500 - index * 1_000,
    status: 'success',
    errorMsg: null,
    resultText: null,
    triggerSource: null,
    readAt: 100_500 - index * 1_000,
    totalTokens: null,
    ...overrides,
  };
}

const noopAsync = async () => {};
const noopRunNow = async () => ({});

describe('AutomationDetailView', () => {
  let container: HTMLDivElement;
  let root: Root;
  let eventListeners: Set<(event: NaraRuntimeEvent) => void>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('nara_locale', 'en');
    setActiveLocaleForTests('en');
    setVisibility('visible');
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    eventListeners = new Set();
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue([]);
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      eventListeners.add(listener);
      return () => {
        eventListeners.delete(listener);
      };
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    setVisibility('visible');
  });

  async function renderView(
    schedule: UnifiedSchedule | null,
    onMarkRead: (schedule: UnifiedSchedule) => Promise<void> = noopAsync,
    allowMarkRead = true,
    onLatestRunLoaded?: (
      scheduleId: string,
      latest: ScheduleRunEntry,
      runs?: readonly ScheduleRunEntry[],
      limit?: number,
    ) => void,
  ): Promise<void> {
    await act(async () => {
      root.render(
        <I18nProvider>
          <AutomationDetailView
            schedule={schedule}
            allowMarkRead={allowMarkRead}
            onTogglePause={noopAsync}
            onRunNow={noopRunNow}
            onDelete={noopAsync}
            onMarkRead={onMarkRead}
            onLatestRunLoaded={onLatestRunLoaded}
            onOpenThread={() => {}}
            onBackToList={() => {}}
          />
        </I18nProvider>,
      );
      await flushMicrotasks();
    });
  }

  it('localizes [PR_HOOK_STATUS_ONLY] skipped run text and keeps stripped tail detail inside details', async () => {
    const tail =
      'Scheduled round checked PR status only; the pre-run hook was not executed. Set the trigger to any to run it every round.';
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue([
      makeRun(1, { status: 'skipped', resultText: `[PR_HOOK_STATUS_ONLY] ${tail}` }),
      makeRun(2, { status: 'skipped', resultText: '[PR_HOOK_STATUS_ONLY]' }),
      makeRun(3, { status: 'skipped', resultText: `[PR_HOOK_STATUS_ONLY] ${tail}`, errorMsg: 'hook stderr' }),
    ]);

    await renderView(makeSchedule());

    const rows = container.querySelectorAll('.nara-auto-run-row');
    expect(rows).toHaveLength(3);

    const firstDetails = rows[0]!.querySelector('details.nara-auto-run-failure');
    expect(firstDetails).not.toBeNull();
    const firstSummary = firstDetails!.querySelector('summary')!;
    expect(firstSummary.classList.contains('is-error')).toBe(false);
    expect(firstSummary.textContent).toContain(en['automations.runs.prHookStatusOnly']);
    expect(firstDetails!.querySelector('.nara-auto-run-skip-hint')!.textContent).toBe(
      en['automations.runs.prHookStatusOnlyHint'],
    );
    expect(firstDetails!.querySelector('.nara-auto-run-failure-detail')!.textContent).toBe(tail);

    const secondDetails = rows[1]!.querySelector('details.nara-auto-run-failure');
    expect(secondDetails).not.toBeNull();
    expect(secondDetails!.querySelector('summary')!.textContent).toContain(en['automations.runs.prHookStatusOnly']);
    expect(secondDetails!.querySelector('.nara-auto-run-skip-hint')!.textContent).toBe(
      en['automations.runs.prHookStatusOnlyHint'],
    );
    expect(secondDetails!.querySelector('.nara-auto-run-failure-detail')).toBeNull();

    expect(rows[2]!.querySelector('.nara-auto-run-preview.is-error')!.textContent).toBe('hook stderr');
  });

  it('latches transient markScheduleRunsRead failures across object refreshes and visibility changes, retrying on count change or reconnect', async () => {
    const onMarkRead = vi.fn<(schedule: UnifiedSchedule) => Promise<void>>().mockRejectedValue(
      new Error('DEVICE_UNRESPONSIVE'),
    );

    await renderView(makeSchedule({ unreadCount: 2 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await renderView(makeSchedule({ unreadCount: 2, updatedAt: 9_999 }), onMarkRead);
    await act(async () => {
      dispatchVisibility('hidden');
      dispatchVisibility('visible');
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await renderView(makeSchedule({ unreadCount: 3 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await renderView(makeSchedule({ unreadCount: 0 }), onMarkRead);
    await renderView(makeSchedule({ unreadCount: 3 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(3);

    await renderView(makeSchedule({ unreadCount: 3, executorOnline: false }), onMarkRead);
    setVisibility('hidden');
    await renderView(makeSchedule({ unreadCount: 3, executorOnline: true }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(3);

    await act(async () => {
      dispatchVisibility('visible');
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(4);
  });

  it.each([
    new Error('[CHANNEL_NOT_ALLOWED] maker:schedule:mark-schedule-runs-read'),
    new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled by the target'),
    new Error('[DEVICE_LINK_CONTROL_DISABLED] remote control disabled'),
    Object.assign(new Error('disabled'), { code: 'DEVICE_LINK_REMOTE_DISABLED' }),
    Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' }),
    Object.assign(new Error('denied'), { code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' }),
    new Error('No handler registered for channel'),
  ])('latches permanent markScheduleRunsRead refusal across unread churn (%s)', async (rejection) => {
    vi.useFakeTimers();
    const onMarkRead = vi.fn<(schedule: UnifiedSchedule) => Promise<void>>().mockRejectedValue(rejection);

    await renderView(makeSchedule({ unreadCount: 1 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await renderView(makeSchedule({ unreadCount: 2 }), onMarkRead);
    await renderView(makeSchedule({ unreadCount: 3 }), onMarkRead);
    await act(async () => {
      dispatchVisibility('hidden');
      dispatchVisibility('visible');
      vi.advanceTimersByTime(120_000);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await renderView(makeSchedule({ unreadCount: 3, executorOnline: false }), onMarkRead);
    await renderView(makeSchedule({ unreadCount: 3, executorOnline: true }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await renderView(makeSchedule({ scheduleId: 'sch-2', unreadCount: 1 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(3);
  });

  it('performs at most one bounded delayed retry across transport-timeout link-closed events and rearms only on connectable presence recovery', async () => {
    vi.useFakeTimers();
    const retryAttempt = deferred<void>();
    const onMarkRead = vi
      .fn<(schedule: UnifiedSchedule) => Promise<void>>()
      .mockRejectedValueOnce(new Error('INVOKE_TIMEOUT'))
      .mockReturnValueOnce(retryAttempt.promise)
      .mockRejectedValue(new Error('INVOKE_TIMEOUT'));

    await renderView(makeSchedule({ unreadCount: 2 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(24_999);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(1);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    const linkClosedEvent = {
      type: 'link-closed',
      data: { deviceId: 'dev-1', payload: { reason: 'transport-timeout' } },
    } as unknown as NaraRuntimeEvent;

    await act(async () => {
      for (const listener of eventListeners) listener(linkClosedEvent);
      retryAttempt.reject(new Error('INVOKE_TIMEOUT'));
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await act(async () => {
      vi.advanceTimersByTime(120_000);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await act(async () => {
      for (const listener of eventListeners) listener(linkClosedEvent);
      vi.advanceTimersByTime(120_000);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await act(async () => {
      const event = {
        type: 'presence',
        data: { deviceId: 'dev-1', online: true, remoteControlEnabled: true, becameConnectable: true },
      } as unknown as NaraRuntimeEvent;
      for (const listener of eventListeners) listener(event);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(3);
  });

  it('sends a follow-up receipt when an earlier call fulfills after unreadCount increased and conditional clear keeps the newer count', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const pending = [first, second];
    let current = makeSchedule({ unreadCount: 1 });
    const onMarkRead = vi.fn<(acknowledged: UnifiedSchedule) => Promise<void>>(async (acknowledged) => {
      await pending.shift()!.promise;
      if (current.id === acknowledged.id && current.unreadCount === acknowledged.unreadCount) {
        current = { ...current, unreadCount: 0, unreadFailedCount: 0 };
      }
    });

    await renderView(current, onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    current = { ...current, unreadCount: 2 };
    await renderView(current, onMarkRead);

    await act(async () => {
      first.resolve(undefined);
      await flushMicrotasks();
    });
    expect(current.unreadCount).toBe(2);
    expect(onMarkRead).toHaveBeenCalledTimes(2);
    expect(onMarkRead).toHaveBeenLastCalledWith(expect.objectContaining({ unreadCount: 2 }));

    await act(async () => {
      second.resolve(undefined);
      await flushMicrotasks();
    });
    expect(current.unreadCount).toBe(0);
  });

  it('ignores superseded in-flight rejections after schedule switching and unmount', async () => {
    const first = deferred<void>();
    const second = deferred<void>();
    const onMarkRead = vi
      .fn<(schedule: UnifiedSchedule) => Promise<void>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockResolvedValue(undefined);

    await renderView(makeSchedule({ scheduleId: 'sch-1', unreadCount: 1 }), onMarkRead);
    await renderView(makeSchedule({ scheduleId: 'sch-2', unreadCount: 0 }), onMarkRead);
    await renderView(makeSchedule({ scheduleId: 'sch-1', unreadCount: 1 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await act(async () => {
      first.reject(new Error('[CHANNEL_NOT_ALLOWED] stale refusal'));
      await flushMicrotasks();
    });

    await act(async () => {
      second.reject(new Error('INVOKE_TIMEOUT'));
      await flushMicrotasks();
    });

    await renderView(makeSchedule({ scheduleId: 'sch-1', unreadCount: 2 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(3);

    const dangling = deferred<void>();
    onMarkRead.mockReturnValueOnce(dangling.promise);
    await renderView(makeSchedule({ scheduleId: 'sch-1', unreadCount: 3 }), onMarkRead);
    await act(async () => {
      root.unmount();
      dangling.reject(new Error('INVOKE_TIMEOUT'));
      await flushMicrotasks();
    });
    root = createRoot(container);
  });

  it('retries once after an in-flight transient failure when unreadCount increases, but stops on permanent refusal', async () => {
    const transientAttempt = deferred<void>();
    const permanentAttempt = deferred<void>();
    const onMarkRead = vi
      .fn<(schedule: UnifiedSchedule) => Promise<void>>()
      .mockReturnValueOnce(transientAttempt.promise)
      .mockReturnValueOnce(permanentAttempt.promise);

    await renderView(makeSchedule({ unreadCount: 1 }), onMarkRead);
    await renderView(makeSchedule({ unreadCount: 2 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await act(async () => {
      transientAttempt.reject(new Error('INVOKE_TIMEOUT'));
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(2);

    await renderView(makeSchedule({ unreadCount: 3 }), onMarkRead);
    await act(async () => {
      permanentAttempt.reject(new Error('[CHANNEL_NOT_ALLOWED] denied'));
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(2);
  });

  it('does not re-fire on visibilitychange or timer when a resolved call leaves unreadCount unchanged', async () => {
    vi.useFakeTimers();
    const onMarkRead = vi.fn<(schedule: UnifiedSchedule) => Promise<void>>().mockResolvedValue(undefined);

    await renderView(makeSchedule({ unreadCount: 2 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await act(async () => {
      dispatchVisibility('hidden');
      dispatchVisibility('visible');
      vi.advanceTimersByTime(120_000);
      await flushMicrotasks();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);
  });

  it('omits the run-history summary when skipped, totalTokens, and actionable count are all below threshold', async () => {
    const runs = Array.from({ length: 9 }, (_, i) => makeRun(i));
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue(runs);

    await renderView(makeSchedule());
    expect(container.querySelector('.nara-auto-runs-summary')).toBeNull();
  });

  it('renders executed/skipped breakdown and compact totalTokens without triggering high-frequency below 10 executed runs', async () => {
    const runs = [
      ...Array.from({ length: 9 }, (_, i) => makeRun(i, { totalTokens: 2_000 })),
      makeRun(9, { status: 'skipped' }),
      makeRun(10, { status: 'skipped' }),
    ];
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue(runs);

    await renderView(makeSchedule());
    const summary = container.querySelector('.nara-auto-runs-summary');
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain(translate('en', 'automations.runs.summary.breakdown', { executed: 9, skipped: 2 }));
    expect(summary!.textContent).toContain(
      translate('en', 'automations.runs.summary.totalTokens', { count: 9, tokens: '18.0k' }),
    );
    expect(container.querySelector('.nara-auto-runs-high-rounds')).toBeNull();
  });

  it('reports the measured subset when only part of executed runs carry totalTokens', async () => {
    const runs = [makeRun(0, { totalTokens: 4_500 }), makeRun(1), makeRun(2), makeRun(3, { status: 'skipped' })];
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue(runs);

    await renderView(makeSchedule());
    const summary = container.querySelector('.nara-auto-runs-summary');
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain(
      translate('en', 'automations.runs.summary.partialTokens', { count: 1, total: 3, tokens: '4.5k' }),
    );
  });

  it('includes skipped runs with totalTokens in the reported denominator so missing executed runs stay partial', async () => {
    const runs = [
      makeRun(0, { totalTokens: 4_000 }),
      makeRun(1),
      makeRun(2, { status: 'skipped', totalTokens: 500 }),
    ];
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue(runs);

    await renderView(makeSchedule());
    const summary = container.querySelector('.nara-auto-runs-summary');
    expect(summary).not.toBeNull();
    expect(summary!.textContent).toContain(
      translate('en', 'automations.runs.summary.partialTokens', { count: 2, total: 3, tokens: '4.5k' }),
    );
  });

  it('renders the high-frequency cue once actionable runs reach 10 and omits it while switching to a loading schedule', async () => {
    const pendingSecond = deferred<ScheduleRunEntry[]>();
    vi.spyOn(api, 'listScheduleRuns').mockImplementation((id) =>
      id === 'dev-1::sch-1'
        ? Promise.resolve(Array.from({ length: 10 }, (_, i) => makeRun(i)))
        : pendingSecond.promise,
    );

    await renderView(makeSchedule({ scheduleId: 'sch-1' }));
    const cue = container.querySelector('.nara-auto-runs-high-rounds');
    expect(cue).not.toBeNull();
    expect(cue!.textContent).toBe(translate('en', 'automations.runs.summary.highRounds', { count: 10 }));
    expect(container.querySelector('.nara-auto-runs-summary')!.textContent).not.toContain('skipped');
    expect(container.querySelector('.nara-auto-runs-summary')!.textContent).not.toContain('tokens');

    await renderView(makeSchedule({ scheduleId: 'sch-2' }));
    expect(container.querySelector('.nara-auto-runs-summary')).toBeNull();

    await act(async () => {
      pendingSecond.resolve([]);
      await flushMicrotasks();
    });
  });

  it('suppresses the top failure banner for transient quiet precheck failures while surfacing an earlier active failure', async () => {
    const quietOnly = [
      makeRun(0, {
        status: 'failed',
        failureKind: 'precheck',
        preRunBlocked: true,
        preRunTransientQuiet: true,
        precheckContext: { script: 'pr-watch.mjs', failures: 2, code: 'HTTP 504' },
        errorMsg: 'pre-run hook failed: gh: HTTP 504',
      }),
      makeRun(1, { status: 'success' }),
    ];
    const onLatestRunLoaded = vi.fn();
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValueOnce(quietOnly);

    await renderView(makeSchedule(), noopAsync, true, onLatestRunLoaded);

    expect(container.querySelector('.nara-msg-error')).toBeNull();
    const quietRow = container.querySelector('.nara-auto-run-row')!;
    expect(quietRow.querySelector('.nara-auto-run-precheck')?.textContent).toBe(
      `pr-watch.mjs\nHTTP 504 · ${translate('en', 'automations.failure.checkStreak', { failures: 2 })}`,
    );
    expect(onLatestRunLoaded).toHaveBeenCalledWith('dev-1::sch-1', quietOnly[0], quietOnly, 30);

    const quietBeforeReal = [
      makeRun(0, {
        status: 'failed',
        failureKind: 'precheck',
        preRunBlocked: true,
        preRunTransientQuiet: true,
        precheckContext: { script: 'pr-watch.mjs', failures: 2, code: 'HTTP 504' },
        errorMsg: 'pre-run hook failed: gh: HTTP 504',
      }),
      makeRun(1, {
        status: 'failed',
        failureKind: 'precheck',
        preRunBlocked: true,
        precheckContext: { script: 'release-check.mjs', failures: 4, code: 'HTTP 404' },
        errorMsg: 'pre-run hook failed: release not found (HTTP 404)',
      }),
    ];
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValueOnce(quietBeforeReal);

    await renderView(makeSchedule({ scheduleId: 'sch-2' }));

    const banner = container.querySelector('.nara-msg-error');
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain(en['automations.failure.precheck']);
    expect(banner!.querySelector('.nara-auto-failure-context')?.textContent).toBe(
      `release-check.mjs\nHTTP 404 · ${translate('en', 'automations.failure.checkStreak', { failures: 4 })}`,
    );
  });

  it('renders precheck context in run history without expanding raw output and omits details when errorMsg is absent', async () => {
    vi.spyOn(api, 'listScheduleRuns').mockResolvedValue([
      makeRun(0, {
        status: 'failed',
        failureKind: 'precheck',
        preRunBlocked: true,
        precheckContext: { script: 'ci-health-check.mjs', failures: 3, code: 'HTTP 401' },
        errorMsg: 'pre-run hook failed with exit code 1: unauthorized (HTTP 401)',
      }),
      makeRun(1, {
        status: 'failed',
        failureKind: 'precheck',
        preRunBlocked: true,
        precheckContext: { script: 'quick-check.mjs', failures: 1, code: 'exit 2' },
        errorMsg: null,
      }),
    ]);

    await renderView(makeSchedule());

    const rows = container.querySelectorAll('.nara-auto-run-row');
    expect(rows).toHaveLength(2);

    const firstDetails = rows[0]!.querySelector('details.nara-auto-run-failure');
    expect(firstDetails).not.toBeNull();
    expect(firstDetails!.hasAttribute('open')).toBe(false);
    const firstSummary = firstDetails!.querySelector('summary')!;
    expect(firstSummary.querySelector('.nara-auto-run-preview.is-error')?.textContent).toBe(
      en['automations.failure.precheck'],
    );
    expect(firstSummary.querySelector('.nara-auto-run-precheck')?.textContent).toBe(
      `ci-health-check.mjs\nHTTP 401 · ${translate('en', 'automations.failure.checkStreak', { failures: 3 })}`,
    );
    expect(firstDetails!.querySelector('.nara-auto-run-failure-detail')?.textContent).toBe(
      'pre-run hook failed with exit code 1: unauthorized (HTTP 401)',
    );

    expect(rows[1]!.querySelector('details.nara-auto-run-failure')).toBeNull();
    expect(rows[1]!.querySelector('.nara-auto-run-preview.is-error')?.textContent).toBe(
      en['automations.failure.precheck'],
    );
    expect(rows[1]!.querySelector('.nara-auto-run-precheck')?.textContent).toBe(
      'quick-check.mjs\nexit 2',
    );
  });

  it('acknowledges pendingReadCount when viewing a schedule whose unread badge is suppressed', async () => {
    const onMarkRead = vi.fn<(schedule: UnifiedSchedule) => Promise<void>>().mockResolvedValue(undefined);

    await renderView(makeSchedule({ unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 1 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    await renderView(makeSchedule({ unreadCount: 0, unreadFailedCount: 0, pendingReadCount: 2 }), onMarkRead);
    expect(onMarkRead).toHaveBeenCalledTimes(2);
  });
});
