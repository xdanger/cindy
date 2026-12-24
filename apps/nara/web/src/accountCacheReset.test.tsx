// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MachineStatus } from '@cindy/device-link';
import type { RemoteScheduleTemplate } from '@cindy/maker-shared/schedule-types';

import {
  clearAccountCaches,
  formatUserCacheScope,
  syncAccountCacheScope,
} from './accountCacheReset';
import { api } from './api';
import { BUDDY_READ_MIN_INTERVAL_MS, buddyReadReports } from './buddyReadReports';
import { AutomationEditor } from './components/automation/AutomationEditor';
import { TemplateCards } from './components/automation/TemplateCards';
import { readWriteSupport, refreshWriteSupport } from './components/automation/useAutomationDevice';
import { createVitalsStore, useDeviceVitals } from './deviceVitals';
import { I18nProvider, setActiveLocaleForTests } from './i18n';
import { isPrRowUnanswered, showPrRow } from './prRowReads';
import { subagentRunsStore, useSubagentRunFor } from './subagents/useSubagentRuns';
import { noteThreadGoal, readTaskActivity } from './taskOps/taskActivity';
import { clearThreadPrStatusCache } from './threadPrStatusCache';
import type { RunnerDevice } from './types';
import { useSilentResource } from './workspace/useSilentResource';

describe('account cache reset on scope switch and logout', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    setActiveLocaleForTests('en');
    syncAccountCacheScope('', '');
    clearAccountCaches();
    clearThreadPrStatusCache();
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    syncAccountCacheScope('', '');
    clearAccountCaches();
    clearThreadPrStatusCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const scopeFor = (region: string, userId: string, orgId: string) => ({
    auth: `${region}:${userId}:${orgId}`,
    user: formatUserCacheScope({ authenticated: true, region, user: { id: userId } }),
  });

  it('clears open goals, schedule write support, and subagent caches when account scope changes', async () => {
    const aliceOrg1 = scopeFor('global', 'team:alice', 'org-1');
    const aliceOrg2 = scopeFor('global', 'team:alice', 'org-2');
    const bobOrg2 = scopeFor('global', 'team:bob', 'org-2');
    syncAccountCacheScope(aliceOrg1.auth, aliceOrg1.user);

    noteThreadGoal('dev::goal-1', { status: 'active' });
    const activityApi = {
      getThreadInputProjection: vi.fn(async () => ({
        pendingQueue: [],
        queuePaused: false,
        error: null,
        errorRetryText: null,
      })),
      listBackgroundCommands: vi.fn(async () => ({ tasks: [], pendingContinuations: 0 })),
      listSubagentRuns: vi.fn(async () => ({ supported: true, runs: [] })),
    };
    await expect(readTaskActivity('dev::goal-1', null, activityApi)).resolves.toBe('goal');

    const supportSpy = vi.spyOn(api, 'getScheduleWriteSupport').mockResolvedValue({
      intervalNullClear: true,
      modelSelection: true,
      preRunHook: true,
      agentDeviceSelection: true,
      desktopNotification: true,
    });
    await refreshWriteSupport('dev-1');
    expect(supportSpy).toHaveBeenCalledTimes(1);

    const listRunsSpy = vi
      .spyOn(api, 'listSubagentRuns')
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'CHANNEL_NOT_ALLOWED' }))
      .mockResolvedValue({ supported: true, runs: [], nextCursor: null, changePush: true });
    vi.spyOn(api, 'listBackgroundCommands').mockResolvedValue({ tasks: [] });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);

    const storeBefore = subagentRunsStore('dev-1::s1');
    const unsubBefore = storeBefore.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    unsubBefore();
    expect(listRunsSpy).toHaveBeenCalledTimes(1);

    syncAccountCacheScope(aliceOrg2.auth, aliceOrg2.user);

    await expect(readTaskActivity('dev::goal-1', null, activityApi)).resolves.toBe('goal');
    await readWriteSupport('dev-1');
    expect(supportSpy).toHaveBeenCalledTimes(2);

    syncAccountCacheScope(bobOrg2.auth, bobOrg2.user);

    await expect(readTaskActivity('dev::goal-1', null, activityApi)).resolves.toBeNull();
    await readWriteSupport('dev-1');
    expect(supportSpy).toHaveBeenCalledTimes(3);

    const colliding = scopeFor('global', 'team', 'bob:org-2');
    expect(colliding.auth).toBe(bobOrg2.auth);
    syncAccountCacheScope(colliding.auth, colliding.user);
    await readWriteSupport('dev-1');
    expect(supportSpy).toHaveBeenCalledTimes(4);

    const storeAfter = subagentRunsStore('dev-1::s1');
    expect(storeAfter).not.toBe(storeBefore);
    const unsubAfter = storeAfter.subscribe(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 0));
    unsubAfter();
    expect(listRunsSpy).toHaveBeenCalledTimes(2);
  });

  it('stops queued device vitals workers beyond the concurrency cap when cleared', async () => {
    const resolvers = new Map<string, (value: MachineStatus | null) => void>();
    const status: MachineStatus = {
      capturedAt: '2026-12-23T00:00:00.000Z',
      cpu: { logicalCores: 8, busyPercent: 40, loadAverage1m: null },
      memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 },
      disk: null,
      idleSeconds: 0,
      onBattery: null,
      runningTasks: 1,
    };
    const readStatus = vi.fn(
      (deviceId: string) =>
        new Promise<MachineStatus | null>((resolve) => {
          resolvers.set(deviceId, resolve);
        }),
    );
    const store = createVitalsStore({
      readStatus,
      readUpdate: async () => null,
      now: () => 1_000_000,
    });
    const devices = ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'].map((deviceId) => ({
      deviceId,
      online: true,
      remoteControlEnabled: true,
      platform: 'darwin',
      appVersion: '1.0.0',
    }));

    const batch = store.refresh(devices);
    expect(readStatus).toHaveBeenCalledTimes(4);

    store.clear();
    for (const resolve of resolvers.values()) resolve(status);
    await batch;

    expect(readStatus).toHaveBeenCalledTimes(4);
    expect(store.snapshot().size).toBe(0);
  });

  it('restarts mounted useSilentResource reads when the cache resets mid-flight', async () => {
    let resolveStale: (value: string) => void = () => undefined;
    let resolveFresh: (value: string) => void = () => undefined;
    const load = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(new Promise((resolve) => (resolveStale = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveFresh = resolve)));
    let latest: { data: string | undefined; loading: boolean } = { data: undefined, loading: false };

    function Reader() {
      const resource = useSilentResource({ key: 'same-key', load, enabled: true });
      latest = { data: resource.data, loading: resource.loading };
      return null;
    }

    syncAccountCacheScope('global:alice:org-1', '["global","alice"]');
    await act(async () => {
      root.render(<Reader />);
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(latest.loading).toBe(true);

    await act(async () => {
      syncAccountCacheScope('global:alice:org-2', '["global","alice"]');
    });
    expect(load).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveStale('stale');
    });
    expect(latest.data).toBeUndefined();
    expect(latest.loading).toBe(true);

    await act(async () => {
      resolveFresh('fresh');
    });
    expect(latest.data).toBe('fresh');
    expect(latest.loading).toBe(false);
  });

  it('releases a manual useSilentResource refresh started while disabled when the cache resets', async () => {
    let resolveStale: (value: string) => void = () => undefined;
    const load = vi
      .fn<() => Promise<string>>()
      .mockReturnValueOnce(new Promise((resolve) => (resolveStale = resolve)))
      .mockResolvedValueOnce('recovered');
    let latest: { data: string | undefined; loading: boolean; refresh: () => void } = {
      data: undefined,
      loading: false,
      refresh: () => undefined,
    };

    function Reader({ enabled }: { enabled: boolean }) {
      const resource = useSilentResource({ key: 'manual-key', load, enabled });
      latest = { data: resource.data, loading: resource.loading, refresh: resource.refresh };
      return null;
    }

    syncAccountCacheScope('global:alice:org-1', '["global","alice"]');
    await act(async () => {
      root.render(<Reader enabled={false} />);
    });
    await act(async () => {
      latest.refresh();
    });
    expect(load).toHaveBeenCalledTimes(1);

    await act(async () => {
      syncAccountCacheScope('global:alice:org-2', '["global","alice"]');
    });
    await act(async () => {
      resolveStale('stale');
    });
    await act(async () => {
      root.render(<Reader enabled={true} />);
    });
    expect(load).toHaveBeenCalledTimes(2);
    expect(latest.data).toBe('recovered');
    expect(latest.loading).toBe(false);
  });

  it('rereads active mounted useDeviceVitals immediately after an account cache reset', async () => {
    const status: MachineStatus = {
      capturedAt: '2026-12-23T00:00:00.000Z',
      cpu: { logicalCores: 8, busyPercent: 30, loadAverage1m: null },
      memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 },
      disk: null,
      idleSeconds: 0,
      onBattery: null,
      runningTasks: 0,
    };
    const readStatus = vi.spyOn(api, 'readMachineStatus').mockResolvedValue(status);
    const runner = {
      deviceId: 'dev-vitals-1',
      name: 'Studio',
      online: true,
      remoteControlEnabled: true,
      platform: 'darwin',
      appVersion: '1.0.0',
    } as RunnerDevice;
    let readingsSize = 0;

    function Reader() {
      const readings = useDeviceVitals([runner], { active: true });
      readingsSize = readings.size;
      return null;
    }

    syncAccountCacheScope('global:alice:org-1', '["global","alice"]');
    await act(async () => {
      root.render(<Reader />);
    });
    expect(readStatus).toHaveBeenCalledTimes(1);
    expect(readingsSize).toBe(1);

    await act(async () => {
      syncAccountCacheScope('global:alice:org-2', '["global","alice"]');
    });
    expect(readStatus).toHaveBeenCalledTimes(2);
    expect(readingsSize).toBe(1);
  });

  it('rebinds mounted useSubagentRunFor selectors after cache reset even when previously null', async () => {
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'listBackgroundCommands').mockResolvedValue({ tasks: [] });
    const listRuns = vi
      .spyOn(api, 'listSubagentRuns')
      .mockResolvedValueOnce({ supported: true, runs: [], nextCursor: null, changePush: true })
      .mockResolvedValueOnce({
        supported: true,
        runs: [
          {
            id: 'run-new',
            identityAliases: ['worker-a'],
            provider: 'claude-code',
            status: 'completed',
            startedAt: 1,
            updatedAt: 2,
          },
        ],
        nextCursor: null,
        changePush: true,
      });
    let matchedId: string | null = null;

    function Selector() {
      const run = useSubagentRunFor('dev-sub::s1', 'worker-a', true);
      matchedId = run?.id ?? null;
      return null;
    }

    syncAccountCacheScope('global:alice:org-1', '["global","alice"]');
    await act(async () => {
      root.render(<Selector />);
    });
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(listRuns).toHaveBeenCalledTimes(1);
    expect(matchedId).toBeNull();

    await act(async () => {
      syncAccountCacheScope('global:alice:org-2', '["global","alice"]');
    });
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(listRuns).toHaveBeenCalledTimes(2);
    expect(matchedId).toBe('run-new');
  });

  it('reloads mounted TemplateCards when the cache resets for the same device', async () => {
    const first: RemoteScheduleTemplate = {
      id: 'nightly-test-heal',
      name: 'First',
      description: 'desc',
      prompt: 'run',
      cronExpr: '0 2 * * *',
      recurring: true,
    };
    const second: RemoteScheduleTemplate = {
      id: 'pr-gatekeeper',
      name: 'Second',
      description: 'desc',
      prompt: 'run',
      cronExpr: '0 3 * * *',
      recurring: true,
    };
    let resolveSecond: (value: RemoteScheduleTemplate[]) => void = () => undefined;
    const listTemplates = vi
      .spyOn(api, 'listScheduleTemplates')
      .mockResolvedValueOnce([first])
      .mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)));

    syncAccountCacheScope('global:alice:org-1', '["global","alice"]');
    await act(async () => {
      root.render(
        <I18nProvider>
          <TemplateCards deviceId="dev-1" onSelect={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(host.querySelectorAll('.nara-auto-template')).toHaveLength(1);
    expect(listTemplates).toHaveBeenCalledTimes(1);

    await act(async () => {
      syncAccountCacheScope('global:alice:org-2', '["global","alice"]');
    });
    expect(listTemplates).toHaveBeenCalledTimes(2);
    expect(host.querySelectorAll('.nara-auto-template')).toHaveLength(0);

    await act(async () => {
      resolveSecond([second]);
    });
    expect(host.querySelectorAll('.nara-auto-template')).toHaveLength(1);
  });

  it('drops in-flight device vitals and clears stored readings on store.clear()', async () => {
    let resolveStatus: (value: MachineStatus | null) => void = () => undefined;
    const status: MachineStatus = {
      capturedAt: '2026-12-23T00:00:00.000Z',
      cpu: { logicalCores: 8, busyPercent: 50, loadAverage1m: null },
      memory: { totalBytes: 8 * 1024 ** 3, availableBytes: 4 * 1024 ** 3 },
      disk: null,
      idleSeconds: 0,
      onBattery: null,
      runningTasks: 1,
    };
    const readStatus = vi
      .fn<(deviceId: string) => Promise<MachineStatus | null>>()
      .mockReturnValueOnce(new Promise((resolve) => (resolveStatus = resolve)))
      .mockResolvedValue(status);
    const store = createVitalsStore({
      readStatus,
      readUpdate: async () => null,
      now: () => 1_000_000,
    });
    const device = {
      deviceId: 'dev-1',
      online: true,
      remoteControlEnabled: true,
      platform: 'darwin',
      appVersion: '1.0.0',
    };

    const inflight = store.refresh([device]);
    store.clear();
    resolveStatus(status);
    await inflight;
    expect(store.snapshot().size).toBe(0);

    await store.refresh([device]);
    expect(store.snapshot().get('dev-1')?.status).toEqual(status);
    const notified = vi.fn();
    const unsub = store.subscribe(notified);
    store.clear();
    unsub();
    expect(store.snapshot().size).toBe(0);
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it('clears prRowReads missed cooldown and unanswered state on account reset', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    const getPrStatus = vi
      .spyOn(api, 'getThreadPrStatus')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue([]);

    syncAccountCacheScope('global:alice:', '["global","alice"]');
    const leave = showPrRow('dev::pr-1');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getPrStatus).toHaveBeenCalledTimes(1);
    expect(isPrRowUnanswered('dev::pr-1')).toBe(true);

    syncAccountCacheScope('', '');
    expect(isPrRowUnanswered('dev::pr-1')).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getPrStatus).toHaveBeenCalledTimes(2);
    leave();
  });

  it('preserves per-device PR read concurrency across org changes and resets', async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    const pending: Array<() => void> = [];
    const getPrStatus = vi.spyOn(api, 'getThreadPrStatus').mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve([]));
        }),
    );

    syncAccountCacheScope('global:alice:org-1', '["global","alice"]');
    const leaves = ['dev::c1', 'dev::c2', 'dev::c3', 'dev::c4'].map((id) => showPrRow(id));
    await vi.advanceTimersByTimeAsync(700);
    expect(getPrStatus).toHaveBeenCalledTimes(2);

    syncAccountCacheScope('global:alice:org-2', '["global","alice"]');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getPrStatus).toHaveBeenCalledTimes(2);

    clearAccountCaches();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getPrStatus).toHaveBeenCalledTimes(2);

    pending.shift()!();
    await vi.advanceTimersByTimeAsync(50);
    expect(getPrStatus).toHaveBeenCalledTimes(3);

    while (pending.length > 0) {
      pending.shift()!();
      await vi.advanceTimersByTimeAsync(50);
    }
    for (const leave of leaves) leave();
  });

  it('clears cached schedule templates and ignores stale template responses after reset', async () => {
    const template: RemoteScheduleTemplate = {
      id: 'nightly-test-heal',
      name: 'Nightly',
      description: 'desc',
      prompt: 'run',
      cronExpr: '0 2 * * *',
      recurring: true,
    };
    let resolveLate: (value: RemoteScheduleTemplate[]) => void = () => undefined;
    const listTemplates = vi
      .spyOn(api, 'listScheduleTemplates')
      .mockReturnValueOnce(new Promise((resolve) => (resolveLate = resolve)))
      .mockResolvedValueOnce([]);

    syncAccountCacheScope('global:alice:', '["global","alice"]');
    await act(async () => {
      root.render(
        <I18nProvider>
          <TemplateCards deviceId="dev-1" onSelect={vi.fn()} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      syncAccountCacheScope('', '');
      root.render(<div />);
    });
    await act(async () => resolveLate([template]));

    await act(async () => {
      root.render(
        <I18nProvider>
          <TemplateCards deviceId="dev-1" onSelect={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(listTemplates).toHaveBeenCalledTimes(2);
    expect(host.querySelector('.nara-auto-template')).toBeNull();
  });

  it('clears automation editor drafts and prevents unmount cleanup from restoring them after reset', async () => {
    const runner = {
      deviceId: 'dev-1',
      name: 'Studio',
      online: true,
      remoteControlEnabled: true,
      platform: 'darwin',
    } as RunnerDevice;
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getLastScopePrefs').mockReturnValue(null);
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue(null);
    vi.spyOn(api, 'peekCachedRunnerMeta').mockReturnValue(null);
    vi.spyOn(api, 'peekCachedRunnerWorkdirs').mockReturnValue(null);
    vi.spyOn(api, 'peekCachedRunnerProjectAliases').mockReturnValue(null);
    vi.spyOn(api, 'getRunnerMeta').mockRejectedValue(new Error('offline'));
    vi.spyOn(api, 'getRunnerWorkdirs').mockResolvedValue([]);
    vi.spyOn(api, 'getRunnerProjectAliases').mockRejectedValue(new Error('offline'));
    vi.spyOn(api, 'getLastExecutorComposerPrefs').mockReturnValue(null);
    vi.spyOn(api, 'getScheduleWriteSupport').mockResolvedValue({
      intervalNullClear: true,
      modelSelection: true,
      preRunHook: true,
      agentDeviceSelection: true,
    });

    const renderEditor = async () => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <AutomationEditor
              source={{}}
              schedules={[]}
              threads={[]}
              runners={[runner]}
              accountScope="global:alice:"
              isMobile={false}
              onDone={vi.fn()}
            />
          </I18nProvider>,
        );
      });
      await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    };

    syncAccountCacheScope('global:alice:', '["global","alice"]');
    await renderEditor();
    const textarea = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        textarea,
        'Confidential prompt',
      );
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textarea.value).toBe('Confidential prompt');

    await act(async () => {
      syncAccountCacheScope('global:alice:', '["global","bob"]');
    });
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');

    const secondTextarea = host.querySelector<HTMLTextAreaElement>('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(
        secondTextarea,
        'Second prompt',
      );
      secondTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      syncAccountCacheScope('', '');
      root.render(<div />);
    });

    syncAccountCacheScope('global:alice:', '["global","alice"]');
    await renderEditor();
    expect(host.querySelector<HTMLTextAreaElement>('textarea')!.value).toBe('');
  });

  it('clears buddyReadReports timers and positions on logout, scope collision, and clearAccountCaches', async () => {
    vi.useFakeTimers();
    const invoke = vi
      .spyOn(api, 'remoteResourceInvoke')
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValue({ effects: [], lastReadAt: 300 });
    const mark = { executorId: 'dev-1', botId: 'bot-1', threadId: 'dev-1::s1', lastReadAt: 100 };

    const first = scopeFor('global', 'team:bob', 'org-2');
    syncAccountCacheScope(first.auth, first.user);
    buddyReadReports.sync([mark], new Set(['dev-1']));
    buddyReadReports.report(mark, 200);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(buddyReadReports.position(mark)).toBe(200);

    syncAccountCacheScope('', '');
    expect(buddyReadReports.position(mark)).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(invoke).toHaveBeenCalledTimes(1);

    syncAccountCacheScope(first.auth, first.user);
    buddyReadReports.sync([mark], new Set(['dev-1']));
    buddyReadReports.report(mark, 200);
    await vi.advanceTimersByTimeAsync(0);
    buddyReadReports.report(mark, 300);
    expect(invoke).toHaveBeenCalledTimes(2);

    const colliding = scopeFor('global', 'team', 'bob:org-2');
    expect(colliding.auth).toBe(first.auth);
    syncAccountCacheScope(colliding.auth, colliding.user);
    expect(buddyReadReports.position(mark)).toBe(0);
    await vi.advanceTimersByTimeAsync(BUDDY_READ_MIN_INTERVAL_MS * 2);
    expect(invoke).toHaveBeenCalledTimes(2);

    buddyReadReports.sync([mark], new Set());
    buddyReadReports.report(mark, 400);
    expect(buddyReadReports.position(mark)).toBe(400);
    clearAccountCaches();
    expect(buddyReadReports.position(mark)).toBe(0);
  });
});
