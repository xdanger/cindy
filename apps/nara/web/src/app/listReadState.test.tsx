// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { api } from '../api';
import type { ListReadState } from '../listReadState';
import { useThreadsAndSchedulesSync } from './useThreadsAndSchedulesSync';

function mountSync() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const seen: { devices: ListReadState; schedules: ListReadState } = {
    devices: 'loading',
    schedules: 'loading',
  };
  const refs: Record<string, unknown> = {
    authRef: { current: { authenticated: true } },
    authScopeKeyRef: { current: 'global:u1' },
    authSessionGenRef: { current: 1 },
    controllerStatusRef: { current: 'online' },
    recentPresenceByDeviceRef: { current: new Map() },
    onlineEpochRef: { current: 1 },
    presenceEpochRef: { current: 0 },
    directoryEvidenceEpochRef: { current: 0 },
    runnersFreshRef: { current: true },
    diagSeqRef: { current: 1 },
    setDeviceListState: (next: ListReadState) => void (seen.devices = next),
    setScheduleListState: (next: ListReadState) => void (seen.schedules = next),
  };
  const shared = new Proxy(refs, {
    get: (target, key: string) => (target[key] ??= vi.fn()),
  });
  let sync!: ReturnType<typeof useThreadsAndSchedulesSync>;
  function Harness() {
    sync = useThreadsAndSchedulesSync({
      shared,
      getActiveThreadId: () => null,
      pendingSubscribeThreadIdRef: { current: null },
      subscribeActiveThread: vi.fn(),
      loadMessagesForThreadRef: { current: null },
      notificationTrackerRef: { current: null },
      syncActiveAttentionSnapshot: vi.fn(),
    } as unknown as Parameters<typeof useThreadsAndSchedulesSync>[0]);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Harness />));
  onTestFinished(() => act(() => root.unmount()));
  return { seen, refs, sync: () => sync };
}

it('knows an unread or failed automation list from one that is really empty', async () => {
  const { seen, sync } = mountSync();
  const list = vi.spyOn(api, 'listSchedules');
  onTestFinished(() => list.mockRestore());
  const read = async (result: Partial<Awaited<ReturnType<typeof api.listSchedules>>> | Error) => {
    if (result instanceof Error) list.mockRejectedValueOnce(result);
    else list.mockResolvedValueOnce({ schedules: [], errors: [], ...result });
    await act(async () => {
      await sync().refreshSchedulesNow(true);
    });
    return seen.schedules;
  };
  expect(seen.schedules).toBe('loading');
  expect(await read(new Error('offline'))).toBe('failed');
  expect(await read({})).toBe('loaded');
  expect(await read({ noDeviceRead: true })).toBe('failed');
  expect(await read({ noDeviceRead: false })).toBe('loaded');
  expect(await read({ directoryComplete: false })).toBe('failed');
  expect(await read({ interruptedBySuspend: true })).toBe('failed');

  list.mockClear();
  list.mockResolvedValue({ schedules: [], errors: [] });
  await act(async () => {
    await sync().refreshSchedulesNow(false, ['dev-1']);
    await Promise.resolve();
  });
  expect(list.mock.calls.map(([, targets]) => targets)).toEqual([['dev-1'], null]);
  expect(seen.schedules).toBe('loaded');
});

it('knows an unread or failed device list from one that is really empty', async () => {
  const { seen, sync, refs } = mountSync();
  const list = vi.spyOn(api, 'listRunners');
  onTestFinished(() => list.mockRestore());
  const read = async (result: Partial<Awaited<ReturnType<typeof api.listRunners>>> | Error) => {
    if (result instanceof Error) list.mockRejectedValueOnce(result);
    else list.mockResolvedValueOnce({ runners: [], ...result });
    await act(async () => {
      sync().handleRefreshRunners();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return seen.devices;
  };
  expect(seen.devices).toBe('loading');
  expect(await read({ directoryConfirmed: false, directoryComplete: false })).toBe('failed');
  expect(await read({ directoryConfirmed: true, directoryComplete: true })).toBe('loaded');
  expect(await read(new Error('timeout'))).toBe('failed');
  expect(await read({ directoryConfirmed: true, directoryComplete: true })).toBe('loaded');
  (refs.directoryEvidenceEpochRef as { current: number }).current = 5;
  expect(await read({ directoryConfirmed: false, directoryComplete: false })).toBe('loaded');
  expect(await read(new Error('timeout'))).toBe('loaded');
});
