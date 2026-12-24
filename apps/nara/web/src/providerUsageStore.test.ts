/**
 * 测试价值
 * - 生产入口与可观察结果：`ProviderUsageStore`（设置 → 用量页唯一的数据源）在订阅、可见性、
 *   变化通知、失败、关闭页面、切换账号下，对被控电脑发起多少次读取，以及页面拿到的快照。
 * - Bug／规则依据：`docs/dev-rules/engineering-conventions.md` §8.3（看不见不读、离开后有界保留）、
 *   §8.4（并发有界）、§8.6（突发通知合并、在途不并发、失败不自转、最终读到最后一次变化）；
 *   `server-channel-review.md`（持续通知不得变成连续读取）。
 * - 现有覆盖缺口：新模块；Nara 此前没有按通知刷新的远程读取。
 * - 最小失败输入：见各用例名。
 * - tier：unit（注入的读取函数 + fake timers，无 DOM、无网络）。
 * - 实测耗时：单独运行 < 1s。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLUGIN_ENGINE_LIST_FAILED, type ProviderUsageDeviceRead } from './net/providerUsageRead';
import type { UsageAccount, UsageOverview } from './providerUsage';
import {
  ProviderUsageStore,
  USAGE_CACHE_MAX_AGE_MS,
  USAGE_CURRENT_MS,
  USAGE_OVERVIEW_POLL_MS,
  USAGE_POLL_MS,
  USAGE_PUSH_MERGE_MS,
  USAGE_PUSH_MIN_GAP_MS,
  USAGE_RETAIN_MS,
  isUsagePushChannel,
  type ProviderUsageCachePort,
  type ProviderUsageCacheState,
} from './providerUsageStore';

function card(deviceId: string, usedPercent = 10): UsageAccount {
  return {
    id: `${deviceId}:anthropic`,
    family: 'claude',
    providerId: 'anthropic',
    brand: 'Claude',
    label: null,
    identity: null,
    plan: null,
    status: 'ready',
    windows: [
      { id: 'session', kind: 'session', label: null, usedPercent, resetsAtMs: Date.now() + 3_600_000, windowMinutes: 300 },
    ],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: Date.now(),
    running: 0,
    pooled: true,
    accountKeys: [`claude:identity:${deviceId}@x.io`],
    devices: [{ id: deviceId, name: deviceId }],
  };
}

interface Pending {
  deviceId: string;
  resolve: (read: ProviderUsageDeviceRead) => void;
  reject: (error: unknown) => void;
}

function harness() {
  const pending: Pending[] = [];
  const overviewAsked: string[] = [];
  const overviews = new Map<string, UsageOverview | null>();
  const readDevice = vi.fn(
    (deviceId: string, signal?: AbortSignal) =>
      new Promise<ProviderUsageDeviceRead>((resolve, reject) => {
        pending.push({ deviceId, resolve, reject });
        // Like the runtime: once the page is gone, work not yet sent is refused.
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  );
  const store = new ProviderUsageStore({
    readDevice,
    readOverview: async (deviceId) => {
      overviewAsked.push(deviceId);
      return overviews.get(deviceId) ?? null;
    },
    now: () => Date.now(),
  });
  /** Answers every read waiting right now. */
  const settle = async (usedPercent = 10) => {
    for (const read of pending.splice(0)) {
      read.resolve({
        deviceId: read.deviceId,
        accounts: [card(read.deviceId, usedPercent)],
        failedProviderIds: [],
        readAtMs: Date.now(),
      });
    }
    await vi.advanceTimersByTimeAsync(0);
  };
  const fail = async () => {
    for (const read of pending.splice(0)) read.reject(new Error('offline'));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { store, readDevice, pending, settle, fail, overviewAsked, overviews };
}

const runner = (deviceId: string, online = true) => ({ deviceId, name: deviceId, online });

describe('ProviderUsageStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T12:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads nothing until the page is mounted and visible, then each online runner once', async () => {
    const { store, readDevice, settle } = harness();
    store.setVisible(false);
    store.setRunners([runner('mac'), runner('pc'), runner('mini', false)]);
    const unsubscribe = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS * 2);
    expect(readDevice).not.toHaveBeenCalled();

    store.setVisible(true);
    expect(store.getSnapshot()).toMatchObject({ loading: true, hasOnlineRunner: true });
    await settle();

    expect(readDevice.mock.calls.map(([id]) => id).sort()).toEqual(['mac', 'pc']);
    expect(store.getSnapshot().loading).toBe(false);
    expect(store.getSnapshot().accounts).toHaveLength(2);
    unsubscribe();
  });

  it('never reads more than three runners at once', async () => {
    const { store, pending, settle } = harness();
    store.setRunners(['a', 'b', 'c', 'd', 'e'].map((id) => runner(id)));
    store.subscribe(() => undefined);

    expect(pending.map((p) => p.deviceId)).toEqual(['a', 'b', 'c']);
    await settle();
    expect(pending.map((p) => p.deviceId)).toEqual(['d', 'e']);
  });

  it('merges a burst of change notifications into one read of that runner only', async () => {
    const { store, readDevice, settle } = harness();
    store.setRunners([runner('mac'), runner('pc')]);
    store.subscribe(() => undefined);
    await settle();
    readDevice.mockClear();
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);

    for (let i = 0; i < 20; i += 1) store.notifyChanged('mac');
    store.notifyChanged('unknown-device');
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MERGE_MS);

    expect(readDevice.mock.calls.map(([id]) => id)).toEqual(['mac']);
  });

  it('turns steady notifications into spaced reads and still reads after the last change', async () => {
    const { store, readDevice, settle } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    readDevice.mockClear();
    const readStarts: number[] = [];
    const original = readDevice.getMockImplementation()!;
    readDevice.mockImplementation((deviceId) => {
      readStarts.push(Date.now());
      return original(deviceId);
    });

    // A notification every second for a minute, each read answered as soon as it starts.
    let lastNotifiedAt = 0;
    for (let second = 0; second < 60; second += 1) {
      lastNotifiedAt = Date.now();
      store.notifyChanged('mac');
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
    }
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    await settle();

    expect(readStarts.length).toBeLessThanOrEqual(Math.ceil(60_000 / USAGE_PUSH_MIN_GAP_MS) + 1);
    for (let i = 1; i < readStarts.length; i += 1) {
      expect(readStarts[i]! - readStarts[i - 1]!).toBeGreaterThanOrEqual(USAGE_PUSH_MIN_GAP_MS);
    }
    expect(readStarts.at(-1)!).toBeGreaterThanOrEqual(lastNotifiedAt);
  });

  it('queues exactly one follow-up for changes that arrive during a read', async () => {
    const { store, readDevice, settle, pending } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    expect(pending).toHaveLength(1);

    for (let i = 0; i < 5; i += 1) store.notifyChanged('mac');
    await settle(1);
    expect(readDevice).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);
    await settle(2);
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(2);
  });

  it('keeps the last numbers after a failed read and waits for the next poll', async () => {
    const { store, readDevice, settle, fail } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle(42);

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);
    await fail();
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(42);

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS - 1);
    expect(readDevice).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(readDevice).toHaveBeenCalledTimes(3);
  });

  it('dates an online runner\'s cards from its last answer while its reads keep failing', async () => {
    const { store, settle, fail } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    const readAt = Date.now();
    expect(store.getSnapshot().accounts[0]!.lastSeenAtMs ?? null).toBeNull();

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    await fail();
    expect(store.getSnapshot().accounts).toMatchObject([{ lastSeenAtMs: readAt, running: 0 }]);

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    await settle();
    expect(store.getSnapshot().accounts[0]!.lastSeenAtMs ?? null).toBeNull();
  });

  it('skips a queued runner that went offline before its turn', async () => {
    const { store, readDevice, settle } = harness();
    store.setRunners(['a', 'b', 'c', 'd', 'e'].map((id) => runner(id)));
    store.subscribe(() => undefined);
    store.setRunners([runner('a'), runner('b'), runner('c'), runner('d', false), runner('e')]);
    await settle();
    await settle();

    expect(readDevice.mock.calls.map(([id]) => id)).toEqual(['a', 'b', 'c', 'e']);
  });

  it('lets a poll answer a change read that was still waiting', async () => {
    const { store, readDevice, settle } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();

    // A change one second before the poll would otherwise be read again four seconds after it.
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS - 1000);
    store.notifyChanged('mac');
    await vi.advanceTimersByTimeAsync(1000);
    expect(readDevice).toHaveBeenCalledTimes(2);
    await settle();
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS * 2);
    expect(readDevice).toHaveBeenCalledTimes(2);
  });

  it('reports a runner that never answered as unreadable instead of loading forever', async () => {
    const { store, fail } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await fail();

    expect(store.getSnapshot()).toMatchObject({ loading: false, unreadableDeviceIds: ['mac'], accounts: [] });
  });

  it('stops reading when the page closes, reuses fresh readings on return and drops them after the retention window', async () => {
    const { store, readDevice, settle } = harness();
    const released = vi.fn();
    store.onRelease = released;
    store.setRunners([runner('mac')]);
    const first = store.subscribe(() => undefined);
    await settle();
    first();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(readDevice).toHaveBeenCalledTimes(1);

    // Back within the retention window with nothing changed: no read.
    const second = store.subscribe(() => undefined);
    expect(readDevice).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().accounts).toHaveLength(1);
    second();

    // A change announced while nobody is looking is read once, on return.
    store.notifyChanged('mac');
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS * 2);
    expect(readDevice).toHaveBeenCalledTimes(1);
    const third = store.subscribe(() => undefined);
    expect(readDevice).toHaveBeenCalledTimes(2);
    await settle();
    third();

    await vi.advanceTimersByTimeAsync(USAGE_RETAIN_MS);
    expect(store.getSnapshot().accounts).toEqual([]);
    expect(released).toHaveBeenCalledTimes(1);
    expect(store.isRetained()).toBe(false);
  });

  it('cuts short a read still under way when the page closes, and reads again on return', async () => {
    const { store, readDevice, settle } = harness();
    store.setRunners([runner('mac')]);
    const unsubscribe = store.subscribe(() => undefined);
    const signal = readDevice.mock.calls[0]![1]!;
    expect(signal.aborted).toBe(false);

    unsubscribe();
    expect(signal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    // Interrupted is not failed: the runner is not reported unreadable.
    expect(store.getSnapshot().unreadableDeviceIds).toEqual([]);

    store.subscribe(() => undefined);
    expect(readDevice).toHaveBeenCalledTimes(2);
    expect(readDevice.mock.calls[1]![1]!.aborted).toBe(false);
    await settle();
    expect(store.getSnapshot().accounts).toHaveLength(1);
  });

  it('does not keep the partial answer of a read the page interrupted', async () => {
    const { store, readDevice, pending, settle } = harness();
    // The real reader swallows the refusals and answers with what little it has.
    readDevice.mockImplementationOnce(
      (deviceId: string, signal?: AbortSignal) =>
        new Promise<ProviderUsageDeviceRead>((resolve) => {
          signal?.addEventListener('abort', () =>
            resolve({ deviceId, accounts: [], failedProviderIds: ['anthropic'], readAtMs: Date.now() }),
          );
        }),
    );
    store.setRunners([runner('mac')]);
    const unsubscribe = store.subscribe(() => undefined);
    unsubscribe();
    await vi.advanceTimersByTimeAsync(0);

    store.subscribe(() => undefined);
    // Still loading, not "no accounts": the interrupted read is made again at once.
    expect(store.getSnapshot().loading).toBe(true);
    expect(pending).toHaveLength(1);
    await settle();
    expect(store.getSnapshot().accounts).toHaveLength(1);
  });

  it('reads again at once when the page is back before the interrupted read has ended', async () => {
    const { store, readDevice, pending, settle } = harness();
    let endInterrupted!: () => void;
    readDevice.mockImplementationOnce(
      (deviceId: string) =>
        new Promise<ProviderUsageDeviceRead>((resolve) => {
          endInterrupted = () =>
            resolve({ deviceId, accounts: [], failedProviderIds: ['anthropic'], readAtMs: Date.now() });
        }),
    );
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined)();
    store.subscribe(() => undefined);
    // The first request is still out, so nothing new is sent yet.
    expect(readDevice).toHaveBeenCalledTimes(1);

    endInterrupted();
    await vi.advanceTimersByTimeAsync(0);
    expect(pending).toHaveLength(1);
    await settle();
    expect(store.getSnapshot()).toMatchObject({ loading: false, accounts: [{ status: 'ready' }] });
  });

  it('drops an answer that arrives after the account changed', async () => {
    const { store, pending, settle } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    const stale = pending.splice(0);

    store.reset();
    for (const read of stale) {
      read.resolve({ deviceId: 'mac', accounts: [card('mac', 99)], failedProviderIds: [], readAtMs: Date.now() });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts).toEqual([]);

    await settle(5);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(5);
  });

  it('keeps an offline runner\'s cards marked with when they were read, and re-reads when it returns', async () => {
    const { store, readDevice, settle } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    const readAt = Date.now();

    await vi.advanceTimersByTimeAsync(30_000);
    store.setRunners([runner('mac', false)]);
    expect(store.getSnapshot()).toMatchObject({ hasOnlineRunner: false, accounts: [{ lastSeenAtMs: readAt }] });

    store.setRunners([runner('mac')]);
    expect(readDevice).toHaveBeenCalledTimes(2);
    await settle();
    expect(store.getSnapshot().accounts[0]!.lastSeenAtMs ?? null).toBeNull();

    store.setRunners([]);
    expect(store.getSnapshot().accounts).toEqual([]);
  });

  it('asks one runner for the 30-day summary and the next only when it has none', async () => {
    const { store, overviewAsked, overviews } = harness();
    const overview = { generatedAtMs: 1, moneySymbol: '$', scope: 'all', balance: null, days: [], models: [] } as UsageOverview;
    overviews.set('pc', overview);
    // The page can mount before the runner list has loaded.
    store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(overviewAsked).toEqual([]);

    store.setRunners([runner('mac'), runner('pc'), runner('mini')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(overviewAsked).toEqual(['mac', 'pc']);
    expect(store.getSnapshot().overview).toBe(overview);
  });

  it('asks for a missing 30-day summary again on the next poll, not sooner', async () => {
    const { store, overviewAsked, overviews, settle } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    expect(overviewAsked).toEqual(['mac']);

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS - 1);
    expect(overviewAsked).toEqual(['mac']);
    overviews.set('mac', { generatedAtMs: 2, moneySymbol: '$', scope: 'all', balance: null, days: [], models: [] });
    await vi.advanceTimersByTimeAsync(1);
    expect(overviewAsked).toEqual(['mac', 'mac']);
    expect(store.getSnapshot().overview?.generatedAtMs).toBe(2);
  });

  it('drops everything when the signed-in identity changes or signs out', async () => {
    const { store, settle } = harness();
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    expect(store.getSnapshot().accounts).toHaveLength(1);

    // Same identity again (a remount): nothing is thrown away.
    store.setAccountScope('global:alice:');
    expect(store.getSnapshot().accounts).toHaveLength(1);

    store.setAccountScope('');
    expect(store.getSnapshot().accounts).toEqual([]);
  });

  it('drops the 30-day summary with the runner that answered it and asks another', async () => {
    const { store, overviewAsked, overviews, settle } = harness();
    const from = (generatedAtMs: number, scope: 'local' | 'all'): UsageOverview => ({
      generatedAtMs,
      moneySymbol: '$',
      scope,
      balance: null,
      days: [],
      models: [],
    });
    overviews.set('mac', from(1, 'local'));
    overviews.set('pc', from(2, 'all'));
    store.setRunners([runner('mac'), runner('pc')]);
    store.subscribe(() => undefined);
    await settle();
    // A runner that counts only itself is named, so its totals are not read as the account's.
    expect(store.getSnapshot()).toMatchObject({ overview: { generatedAtMs: 1 }, overviewDeviceName: 'mac', overviewSourceName: 'mac' });

    store.setRunners([runner('pc')]);
    expect(store.getSnapshot().overview).toBeNull();
    expect(store.getSnapshot().overviewSourceName).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(overviewAsked).toEqual(['mac', 'pc']);
    expect(store.getSnapshot()).toMatchObject({ overview: { generatedAtMs: 2 }, overviewDeviceName: null, overviewSourceName: 'pc' });
  });

  it('does not ask further runners for the summary once the page has closed', async () => {
    const pendingOverview: Array<(value: UsageOverview | null) => void> = [];
    const asked: string[] = [];
    const store = new ProviderUsageStore({
      readDevice: () => new Promise(() => undefined),
      readOverview: (deviceId: string) => {
        asked.push(deviceId);
        return new Promise((resolve) => pendingOverview.push(resolve));
      },
      now: () => Date.now(),
    });
    store.setRunners([runner('mac'), runner('pc')]);
    const unsubscribe = store.subscribe(() => undefined);
    expect(asked).toEqual(['mac']);

    unsubscribe();
    pendingOverview[0]!(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['mac']);
  });

  it('asks for the summary again at once when the page is back before an interrupted ask has ended', async () => {
    const answers: Array<(value: UsageOverview | null) => void> = [];
    const asked: string[] = [];
    const store = new ProviderUsageStore({
      readDevice: () => new Promise(() => undefined),
      readOverview: (deviceId: string) => {
        asked.push(deviceId);
        return new Promise((resolve) => answers.push(resolve));
      },
      now: () => Date.now(),
    });
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined)();
    store.subscribe(() => undefined);
    expect(asked).toEqual(['mac']);

    // The interrupted ask ends empty-handed; the page is watching again, so it is repeated.
    answers[0]!(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['mac', 'mac']);
    answers[1]!({ generatedAtMs: 9, moneySymbol: '$', scope: 'all', balance: null, days: [], models: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().overview?.generatedAtMs).toBe(9);
  });

  it('dates cards kept over a failed provider read by the read that produced them', async () => {
    const { store, pending, settle } = harness();
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    const firstReadAt = Date.now();

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    for (const read of pending.splice(0)) {
      read.resolve({ deviceId: 'mac', accounts: [], failedProviderIds: ['anthropic'], readAtMs: Date.now() });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts).toMatchObject([{ lastSeenAtMs: firstReadAt }]);

    // A second failure does not move the date forward either.
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    for (const read of pending.splice(0)) {
      read.resolve({ deviceId: 'mac', accounts: [], failedProviderIds: ['anthropic'], readAtMs: Date.now() });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts).toMatchObject([{ lastSeenAtMs: firstReadAt }]);
  });

  it('keeps plugin engine cards when the engine list cannot be read, and only those', async () => {
    const { store, pending } = harness();
    const plugin: UsageAccount = {
      ...card('mac'),
      id: 'mac:acp-plugin:agy',
      family: 'plugin',
      providerId: 'acp-plugin:agy',
      accountKeys: ['plugin:agy|identity:a@x.io'],
    };
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    for (const read of pending.splice(0)) {
      read.resolve({ deviceId: 'mac', accounts: [card('mac'), plugin], failedProviderIds: [], readAtMs: Date.now() });
    }
    await vi.advanceTimersByTimeAsync(0);
    const firstReadAt = Date.now();

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    for (const read of pending.splice(0)) {
      read.resolve({ deviceId: 'mac', accounts: [], failedProviderIds: [PLUGIN_ENGINE_LIST_FAILED], readAtMs: Date.now() });
    }
    await vi.advanceTimersByTimeAsync(0);

    expect(store.getSnapshot().accounts.map((a) => [a.providerId, a.lastSeenAtMs])).toEqual([
      ['acp-plugin:agy', firstReadAt],
    ]);
  });

  it('offers each runner its own current readings, without merged or carried-over cards', async () => {
    const { store, settle } = harness();
    store.setRunners([runner('mac'), runner('pc')]);
    store.subscribe(() => undefined);
    await settle(30);

    const current = store.getSnapshot().currentByDevice;
    expect(Object.keys(current).sort()).toEqual(['mac', 'pc']);
    expect(current.mac).toMatchObject([{ id: 'mac:anthropic', devices: [{ id: 'mac' }] }]);
  });

  it('withholds a runner\'s readings once its latest read failed, it went offline or a provider read failed', async () => {
    const { store, pending, settle, fail } = harness();
    store.setRunners([runner('mac'), runner('pc')]);
    store.subscribe(() => undefined);
    await settle();

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    pending.find((read) => read.deviceId === 'mac')!.reject(new Error('offline'));
    pending
      .find((read) => read.deviceId === 'pc')!
      .resolve({ deviceId: 'pc', accounts: [], failedProviderIds: ['anthropic'], readAtMs: Date.now() });
    pending.splice(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().currentByDevice).toEqual({ pc: [] });

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    await settle();
    expect(Object.keys(store.getSnapshot().currentByDevice).sort()).toEqual(['mac', 'pc']);

    store.setRunners([runner('mac', false), runner('pc')]);
    expect(Object.keys(store.getSnapshot().currentByDevice)).toEqual(['pc']);
    await fail();
  });

  it('stops offering a reading that has aged past two polls while the runner gives no new answer', async () => {
    const { store, settle } = harness();
    store.setRunners([runner('mac')]);
    const unsubscribe = store.subscribe(() => undefined);
    await settle();
    unsubscribe();

    await vi.advanceTimersByTimeAsync(USAGE_CURRENT_MS + 1);
    store.subscribe(() => undefined);
    expect(store.getSnapshot().currentByDevice).toEqual({});
    await settle();
    expect(Object.keys(store.getSnapshot().currentByDevice)).toEqual(['mac']);
  });

  it('drops current readings when the signed-in identity changes', async () => {
    const { store, settle } = harness();
    store.setAccountScope('us:a:');
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await settle();
    expect(Object.keys(store.getSnapshot().currentByDevice)).toEqual(['mac']);

    store.setAccountScope('us:b:');
    expect(store.getSnapshot().currentByDevice).toEqual({});
  });

  it('never asks for the 30-day summary when the owner does not read it', async () => {
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const store = new ProviderUsageStore({ readDevice, now: () => Date.now() });
    store.setRunners([runner('mac')]);
    store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS * 2);

    expect(readDevice).toHaveBeenCalled();
    expect(store.getSnapshot().overview).toBeNull();
    store.dispose();
  });

  it('treats only quota and account-list pushes as change notifications', () => {
    expect(isUsagePushChannel('usage:claude-subscription-changed')).toBe(true);
    expect(isUsagePushChannel('maker:plugin-engines:changed')).toBe(true);
    expect(isUsagePushChannel('subscription-accounts:changed')).toBe(true);
    expect(isUsagePushChannel('usage:message-turn-cost')).toBe(false);
    expect(isUsagePushChannel('usage:session-tokens-changed')).toBe(false);
    expect(isUsagePushChannel('local-db:messages:created')).toBe(false);
  });

  it('hydrates fresh cached reads synchronously, skips redundant RPCs, and schedules the exact remaining poll interval', async () => {
    const now = Date.now();
    const cachedAt = now - 100_000;
    const cachedOverviewAt = now - 240_000;
    const overview: UsageOverview = {
      generatedAtMs: cachedOverviewAt,
      moneySymbol: '$',
      scope: 'all',
      balance: null,
      days: [],
      models: [],
    };
    const cacheState: ProviderUsageCacheState = {
      devices: {
        mac: {
          deviceId: 'mac',
          accounts: [card('mac', 25)],
          failedProviderIds: [],
          readAtMs: cachedAt,
        },
      },
      overview,
      overviewSourceId: 'mac',
      overviewReadAtMs: cachedOverviewAt,
    };
    const cache: ProviderUsageCachePort = {
      load: () => cacheState,
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 40)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const readOverview = vi.fn(async () => ({ ...overview, generatedAtMs: Date.now() }));
    const store = new ProviderUsageStore({ readDevice, readOverview, cache, now: () => Date.now() });

    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const snapBeforeSubscribe = store.getSnapshot();
    expect(snapBeforeSubscribe.loading).toBe(false);
    expect(snapBeforeSubscribe.accounts[0]!.windows[0]!.usedPercent).toBe(25);
    expect(snapBeforeSubscribe.overview).toBe(overview);
    expect(Object.keys(snapBeforeSubscribe.currentByDevice)).toEqual(['mac']);

    const unsub = store.subscribe(() => undefined);
    expect(readDevice).not.toHaveBeenCalled();
    expect(readOverview).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(USAGE_OVERVIEW_POLL_MS - 240_000 - 1);
    expect(readOverview).not.toHaveBeenCalled();
    expect(readDevice).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(readOverview).toHaveBeenCalledTimes(1);
    expect(readDevice).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(20_000 - 1);
    expect(readDevice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(readDevice).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(40);
    unsub();
    store.dispose();
  });

  it('shows aged cached readings immediately as retained while withholding currentByDevice until live refresh completes', async () => {
    const now = Date.now();
    const agedAt = now - USAGE_CURRENT_MS - 60_000;
    const expiredCard: UsageAccount = {
      ...card('mac', 80),
      running: 3,
      windows: [
        {
          id: 'session',
          kind: 'session',
          label: null,
          usedPercent: 80,
          resetsAtMs: now - 1_000,
          windowMinutes: 300,
        },
      ],
    };
    const cache: ProviderUsageCachePort = {
      load: () => ({
        devices: {
          mac: { deviceId: 'mac', accounts: [expiredCard], failedProviderIds: [], readAtMs: agedAt },
          ancient: {
            deviceId: 'ancient',
            accounts: [card('ancient', 50)],
            failedProviderIds: [],
            readAtMs: now - USAGE_CACHE_MAX_AGE_MS - 1,
          },
        },
        overview: null,
        overviewSourceId: null,
        overviewReadAtMs: 0,
      }),
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    const pending: Pending[] = [];
    const readDevice = vi.fn(
      (deviceId: string) =>
        new Promise<ProviderUsageDeviceRead>((resolve, reject) => {
          pending.push({ deviceId, resolve, reject });
        }),
    );
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac'), runner('ancient')]);
    const unsub = store.subscribe(() => undefined);

    const hydratedSnap = store.getSnapshot();
    expect(hydratedSnap.accounts).toHaveLength(1);
    expect(hydratedSnap.accounts[0]).toMatchObject({
      lastSeenAtMs: agedAt,
      running: 0,
      windows: [{ usedPercent: 0, resetsAtMs: null }],
    });
    expect(hydratedSnap.currentByDevice).toEqual({});
    expect(readDevice.mock.calls.map(([id]) => id).sort()).toEqual(['ancient', 'mac']);

    for (const req of pending.splice(0)) {
      req.resolve({
        deviceId: req.deviceId,
        accounts: [card(req.deviceId, 15)],
        failedProviderIds: [],
        readAtMs: Date.now(),
      });
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(Object.keys(store.getSnapshot().currentByDevice).sort()).toEqual(['ancient', 'mac']);
    expect(store.getSnapshot().accounts.every((a) => a.lastSeenAtMs == null)).toBe(true);
    unsub();
    store.dispose();
  });

  it('persists live reads with pre-captured write tokens and merges cross-tab cache updates safely', async () => {
    let stored: ProviderUsageCacheState | null = null;
    const cacheListeners = new Set<() => void>();
    const saveDevice = vi.fn((_scope: string, read: ProviderUsageDeviceRead) => {
      stored = {
        devices: { ...(stored?.devices ?? {}), [read.deviceId]: read },
        overview: stored?.overview ?? null,
        overviewSourceId: stored?.overviewSourceId ?? null,
        overviewReadAtMs: stored?.overviewReadAtMs ?? 0,
      };
    });
    const saveOverview = vi.fn((_scope: string, overview: UsageOverview, sourceId: string, readAtMs: number) => {
      stored = {
        devices: stored?.devices ?? {},
        overview,
        overviewSourceId: sourceId,
        overviewReadAtMs: readAtMs,
      };
    });
    const captureWriteToken = vi.fn(() => ({ scopeGen: 2, globalGen: 1 }));
    const subscribeCache = vi.fn((_scope: string, cb: () => void) => {
      cacheListeners.add(cb);
      return () => cacheListeners.delete(cb);
    });
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice,
      saveOverview,
      captureWriteToken,
      subscribe: subscribeCache,
    };

    const overview: UsageOverview = {
      generatedAtMs: Date.now(),
      moneySymbol: '$',
      scope: 'all',
      balance: null,
      days: [],
      models: [],
    };
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 10)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const readOverview = vi.fn(async () => overview);
    const store = new ProviderUsageStore({ readDevice, readOverview, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    expect(saveDevice).toHaveBeenCalledWith(
      'global:alice:',
      expect.objectContaining({ deviceId: 'mac' }),
      { scopeGen: 2, globalGen: 1 },
      Date.now(),
    );
    expect(saveOverview).toHaveBeenCalledWith(
      'global:alice:',
      overview,
      'mac',
      Date.now(),
      { scopeGen: 2, globalGen: 1 },
      Date.now(),
    );

    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    store.notifyChanged('mac');
    const notifiedAt = Date.now();

    stored = {
      ...stored!,
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 55)], failedProviderIds: [], readAtMs: notifiedAt - 1 },
      },
    };
    for (const cb of cacheListeners) cb();
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(55);
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MERGE_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    store.notifyChanged('mac');
    await vi.advanceTimersByTimeAsync(1);
    stored = {
      ...stored!,
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 77)], failedProviderIds: [], readAtMs: Date.now() },
      },
    };
    for (const cb of cacheListeners) cb();
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(77);
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MERGE_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);

    stored = null;
    for (const cb of cacheListeners) cb();
    expect(store.getSnapshot().accounts).toEqual([]);
    expect(store.getSnapshot().overview).toBeNull();
    expect(readDevice).toHaveBeenCalledTimes(2);

    unsub();
    expect(cacheListeners.size).toBe(0);
    store.dispose();
  });

  it('preserves hydrated cache across transient empty runners, handles backward clock skew, forgets removed devices, and deactivates on sign-out', async () => {
    const now = Date.now();
    const removeDevice = vi.fn();
    let stored: ProviderUsageCacheState | null = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 20)], failedProviderIds: [], readAtMs: now - 30_000 },
        skewed: { deviceId: 'skewed', accounts: [card('skewed', 30)], failedProviderIds: [], readAtMs: now + 60_000 },
      },
      overview: { generatedAtMs: now - 30_000, moneySymbol: '$', scope: 'all', balance: null, days: [], models: [] },
      overviewSourceId: 'mac',
      overviewReadAtMs: now - 30_000,
    };
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
      removeDevice,
    };
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 5)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const readOverview = vi.fn(async () => ({
      generatedAtMs: Date.now(),
      moneySymbol: '$',
      scope: 'all' as const,
      balance: null,
      days: [],
      models: [],
    }));
    const store = new ProviderUsageStore({ readDevice, readOverview, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([]);
    store.setRunners([runner('mac'), runner('skewed')]);

    const preSub = store.getSnapshot();
    expect(Object.keys(preSub.currentByDevice)).toEqual(['mac']);
    expect(preSub.accounts.find((a) => a.id === 'skewed:anthropic')?.lastSeenAtMs).toBe(now + 60_000);

    const unsub = store.subscribe(() => undefined);
    expect(readDevice.mock.calls.map(([id]) => id)).toEqual(['skewed']);
    await vi.advanceTimersByTimeAsync(0);

    store.setRunners([]);
    expect(store.getSnapshot().accounts).toEqual([]);
    store.setRunners([runner('mac')]);
    expect(store.getSnapshot().accounts).toHaveLength(1);
    expect(store.getSnapshot().overview).not.toBeNull();
    expect(readDevice.mock.calls.map(([id]) => id)).toEqual(['skewed']);

    store.forgetDevice('mac');
    expect(removeDevice).toHaveBeenCalledWith('global:alice:', 'mac');
    expect(store.getSnapshot().overview).toBeNull();
    await vi.advanceTimersByTimeAsync(0);

    store.setAccountScope('');
    expect(store.getSnapshot().accounts).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS * 2);
    const callsAfterSignOut = readDevice.mock.calls.length;
    expect(callsAfterSignOut).toBeGreaterThanOrEqual(1);

    stored = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 12)], failedProviderIds: [], readAtMs: Date.now() - 10_000 },
      },
      overview: null,
      overviewSourceId: null,
      overviewReadAtMs: 0,
    };
    store.setAccountScope('global:bob:');
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(12);
    expect(readDevice).toHaveBeenCalledTimes(callsAfterSignOut);

    unsub();
    store.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores older late device reads and failures when a newer cross-tab reading already landed', async () => {
    let stored: ProviderUsageCacheState | null = null;
    const cacheListeners = new Set<() => void>();
    const saveDevice = vi.fn();
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice,
      saveOverview: vi.fn(),
      subscribe: (_scope, cb) => {
        cacheListeners.add(cb);
        return () => cacheListeners.delete(cb);
      },
    };
    const pending: Pending[] = [];
    const readDevice = vi.fn(
      (deviceId: string) =>
        new Promise<ProviderUsageDeviceRead>((resolve, reject) => {
          pending.push({ deviceId, resolve, reject });
        }),
    );
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    const startAt = Date.now();

    await vi.advanceTimersByTimeAsync(1_000);
    const crossTabAt = Date.now();
    stored = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 88)], failedProviderIds: [], readAtMs: crossTabAt },
      },
      overview: null,
      overviewSourceId: null,
      overviewReadAtMs: 0,
    };
    for (const cb of cacheListeners) cb();
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(88);

    pending.shift()!.resolve({
      deviceId: 'mac',
      accounts: [card('mac', 11)],
      failedProviderIds: [],
      readAtMs: startAt,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(88);
    expect(saveDevice).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    expect(pending).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    stored = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 66)], failedProviderIds: [], readAtMs: Date.now() },
      },
      overview: null,
      overviewSourceId: null,
      overviewReadAtMs: 0,
    };
    for (const cb of cacheListeners) cb();
    pending.shift()!.reject(new Error('late timeout'));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(66);
    expect(store.getSnapshot().accounts[0]!.lastSeenAtMs ?? null).toBeNull();
    expect(Object.keys(store.getSnapshot().currentByDevice)).toEqual(['mac']);

    unsub();
    store.dispose();
  });

  it('retries missing 30-day overviews on schedule even while frequent device pushes postpone runner polls', async () => {
    let overviewCalls = 0;
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 20)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const readOverview = vi.fn(async () => {
      overviewCalls += 1;
      return overviewCalls === 1
        ? null
        : {
            generatedAtMs: Date.now(),
            moneySymbol: '$',
            scope: 'all' as const,
            balance: null,
            days: [],
            models: [],
          };
    });
    const store = new ProviderUsageStore({ readDevice, readOverview, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(overviewCalls).toBe(1);
    expect(store.getSnapshot().overview).toBeNull();

    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(55_000);
      store.notifyChanged('mac');
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(overviewCalls).toBe(2);
    expect(store.getSnapshot().overview).not.toBeNull();

    unsub();
    store.dispose();
  });

  it('refills expired retained windows on schedule when all runners are offline without issuing RPCs', async () => {
    const startAt = Date.now();
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [
        {
          ...card(deviceId, 100),
          windows: [
            {
              id: 'week',
              kind: 'week' as const,
              label: null,
              usedPercent: 100,
              resetsAtMs: startAt + 60_000,
              windowMinutes: 10_080,
            },
          ],
        },
      ],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const store = new ProviderUsageStore({ readDevice, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(readDevice).toHaveBeenCalledTimes(1);

    store.setRunners([runner('mac', false)]);
    expect(store.getSnapshot().accounts[0]!.windows[0]).toMatchObject({
      usedPercent: 100,
      resetsAtMs: startAt + 60_000,
    });

    await vi.advanceTimersByTimeAsync(59_999);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(100);
    await vi.advanceTimersByTimeAsync(1);
    expect(store.getSnapshot().accounts[0]!.windows[0]).toMatchObject({
      usedPercent: 0,
      resetsAtMs: null,
    });
    expect(readDevice).toHaveBeenCalledTimes(1);

    unsub();
    store.dispose();
  });

  it('bounds offline timers by cache max age and caps extreme delays so setTimeout never overflows', async () => {
    const startAt = Date.now();
    const thirtyDaysMs = 30 * 24 * 60 * 60_000;
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [
        {
          ...card(deviceId, 100),
          windows: [
            {
              id: 'month',
              kind: 'month' as const,
              label: null,
              usedPercent: 100,
              resetsAtMs: startAt + thirtyDaysMs,
              windowMinutes: 43_200,
            },
          ],
        },
      ],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const store = new ProviderUsageStore({ readDevice, now: () => Date.now() });
      store.setAccountScope('global:alice:');
      store.setRunners([runner('mac')]);
      const unsub = store.subscribe(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      setTimeoutSpy.mockClear();

      store.setRunners([runner('mac', false)]);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy.mock.calls[0]![1]).toBe(USAGE_CACHE_MAX_AGE_MS + 1);

      await vi.advanceTimersByTimeAsync(USAGE_CACHE_MAX_AGE_MS);
      expect(store.getSnapshot().accounts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(store.getSnapshot().accounts).toEqual([]);

      unsub();
      store.dispose();

      setTimeoutSpy.mockClear();
      const skewedCache: ProviderUsageCachePort = {
        load: () => ({
          devices: {
            mac: {
              deviceId: 'mac',
              accounts: [
                {
                  ...card('mac', 100),
                  windows: [
                    {
                      id: 'month',
                      kind: 'month',
                      label: null,
                      usedPercent: 100,
                      resetsAtMs: Date.now() + thirtyDaysMs,
                      windowMinutes: 43_200,
                    },
                  ],
                },
              ],
              failedProviderIds: [],
              readAtMs: Date.now() + thirtyDaysMs,
            },
          },
          overview: null,
          overviewSourceId: null,
          overviewReadAtMs: 0,
        }),
        saveDevice: vi.fn(),
        saveOverview: vi.fn(),
      };
      const skewedStore = new ProviderUsageStore({ readDevice, cache: skewedCache, now: () => Date.now() });
      skewedStore.setAccountScope('global:alice:');
      skewedStore.setRunners([runner('mac', false)]);
      const unsubSkewed = skewedStore.subscribe(() => undefined);
      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(setTimeoutSpy.mock.calls[0]![1]).toBe(2_147_483_647);
      unsubSkewed();
      skewedStore.dispose();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it('keeps quota-only subscribers from fetching or replacing shared overview history', async () => {
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 20)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const readOverview = vi.fn(async (deviceId: string) => ({
      generatedAtMs: Date.now(),
      moneySymbol: '$',
      scope: deviceId === 'pc' ? ('local' as const) : ('all' as const),
      balance: null,
      days: [],
      models: [],
    }));
    const saveOverview = vi.fn();
    const cache: ProviderUsageCachePort = {
      load: () => ({
        devices: {},
        overview: {
          generatedAtMs: Date.now() - 10_000,
          moneySymbol: '$',
          scope: 'all',
          balance: null,
          days: [],
          models: [],
        },
        overviewSourceId: 'mac',
        overviewReadAtMs: Date.now() - 10_000,
      }),
      saveDevice: vi.fn(),
      saveOverview,
    };
    const store = new ProviderUsageStore({ readDevice, readOverview, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('pc')]);
    const unsubQuotaOnly = store.subscribe(() => undefined, { overview: false });
    await vi.advanceTimersByTimeAsync(USAGE_OVERVIEW_POLL_MS * 2);

    expect(readOverview).not.toHaveBeenCalled();
    expect(saveOverview).not.toHaveBeenCalled();

    const unsubUsage = store.subscribe(() => undefined, { overview: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(readOverview).toHaveBeenCalledTimes(1);
    expect(readOverview).toHaveBeenCalledWith('pc', expect.any(AbortSignal));

    unsubQuotaOnly();
    unsubUsage();
    store.dispose();
  });

  it('preserves overview retry backoff across device cache writes and rejects late overview responses after cross-tab updates', async () => {
    const startAt = Date.now();
    const expiredAt = startAt - USAGE_OVERVIEW_POLL_MS - 60_000;
    const expiredOverview: UsageOverview = {
      generatedAtMs: expiredAt,
      moneySymbol: '$',
      scope: 'all',
      balance: null,
      days: [],
      models: [],
    };
    let stored: ProviderUsageCacheState = {
      devices: {},
      overview: expiredOverview,
      overviewSourceId: 'mac',
      overviewReadAtMs: expiredAt,
    };
    const cacheListeners = new Set<() => void>();
    const saveOverview = vi.fn((_scope: string, overview: UsageOverview, sourceId: string, readAtMs: number) => {
      stored = { ...stored, overview, overviewSourceId: sourceId, overviewReadAtMs: readAtMs };
      for (const cb of cacheListeners) cb();
    });
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice: (_scope, read) => {
        stored = { ...stored, devices: { ...stored.devices, [read.deviceId]: read } };
        for (const cb of cacheListeners) cb();
      },
      saveOverview,
      subscribe: (_scope, cb) => {
        cacheListeners.add(cb);
        return () => cacheListeners.delete(cb);
      },
    };
    const pendingDevices: Pending[] = [];
    const pendingOverviews: Array<(val: UsageOverview | null) => void> = [];
    const readDevice = vi.fn(
      (deviceId: string) =>
        new Promise<ProviderUsageDeviceRead>((resolve, reject) => {
          pendingDevices.push({ deviceId, resolve, reject });
        }),
    );
    const readOverview = vi.fn(
      () => new Promise<UsageOverview | null>((resolve) => pendingOverviews.push(resolve)),
    );

    const store = new ProviderUsageStore({ readDevice, readOverview, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    expect(readOverview).toHaveBeenCalledTimes(1);

    pendingOverviews.shift()!(null);
    await vi.advanceTimersByTimeAsync(40);
    pendingDevices.shift()!.resolve({
      deviceId: 'mac',
      accounts: [card('mac', 25)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readOverview).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS - 1_040);
    expect(readOverview).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    const newerOverview: UsageOverview = {
      generatedAtMs: Date.now(),
      moneySymbol: '$',
      scope: 'all',
      balance: null,
      days: [],
      models: [],
    };
    stored = {
      ...stored,
      overview: newerOverview,
      overviewSourceId: 'mac',
      overviewReadAtMs: Date.now(),
    };
    for (const cb of cacheListeners) cb();
    expect(store.getSnapshot().overview).toBe(newerOverview);

    pendingOverviews.shift()!({
      generatedAtMs: startAt,
      moneySymbol: '$',
      scope: 'local',
      balance: null,
      days: [],
      models: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().overview).toBe(newerOverview);
    expect(saveOverview).not.toHaveBeenCalled();

    unsub();
    store.dispose();
  });

  it('prevents future-dated cache sync from displacing valid live readings and repairs future-dated cache on live read', async () => {
    const startAt = Date.now();
    let stored: ProviderUsageCacheState = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 90)], failedProviderIds: [], readAtMs: startAt + 60_000 },
      },
      overview: null,
      overviewSourceId: null,
      overviewReadAtMs: 0,
    };
    const cacheListeners = new Set<() => void>();
    const saveDevice = vi.fn((_scope: string, read: ProviderUsageDeviceRead, _token?: unknown, nowMs?: number) => {
      const prev = stored.devices[read.deviceId];
      const prevFuture = prev !== undefined && nowMs !== undefined && prev.readAtMs > nowMs;
      if (prev && !prevFuture && prev.readAtMs > read.readAtMs) return;
      stored = { ...stored, devices: { ...stored.devices, [read.deviceId]: read } };
      for (const cb of cacheListeners) cb();
    });
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice,
      saveOverview: vi.fn(),
      subscribe: (_scope, cb) => {
        cacheListeners.add(cb);
        return () => cacheListeners.delete(cb);
      },
    };
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 15)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);

    expect(stored.devices.mac!.readAtMs).toBe(startAt);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(15);
    expect(Object.keys(store.getSnapshot().currentByDevice)).toEqual(['mac']);

    stored = {
      ...stored,
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 99)], failedProviderIds: [], readAtMs: Date.now() + 120_000 },
      },
    };
    for (const cb of cacheListeners) cb();
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(15);
    expect(Object.keys(store.getSnapshot().currentByDevice)).toEqual(['mac']);

    unsub();
    store.dispose();
  });

  it('reuses fresh cached readings across hydrated-offline to online reload transition while still refreshing real reconnects', async () => {
    const startAt = Date.now();
    const cache: ProviderUsageCachePort = {
      load: () => ({
        devices: {
          mac: { deviceId: 'mac', accounts: [card('mac', 20)], failedProviderIds: [], readAtMs: startAt - 10_000 },
        },
        overview: null,
        overviewSourceId: null,
        overviewReadAtMs: 0,
      }),
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 35)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac', false)]);
    const unsub = store.subscribe(() => undefined);
    expect(readDevice).not.toHaveBeenCalled();

    store.setRunners([runner('mac', true)]);
    expect(readDevice).not.toHaveBeenCalled();
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(20);

    store.setRunners([runner('mac', false)]);
    store.setRunners([runner('mac', true)]);
    expect(readDevice).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(35);

    unsub();
    store.dispose();
  });

  it('refreshes online cached readings when a quota window reset passes and prunes retained accounts past max age', async () => {
    const startAt = Date.now();
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 0)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const cache: ProviderUsageCachePort = {
      load: () => ({
        devices: {
          mac: {
            deviceId: 'mac',
            accounts: [
              {
                ...card('mac', 100),
                windows: [
                  {
                    id: 'session',
                    kind: 'session',
                    label: null,
                    usedPercent: 100,
                    resetsAtMs: startAt + 20_000,
                    windowMinutes: 300,
                  },
                ],
              },
              {
                ...card('mac', 50),
                id: 'mac:ancient-provider',
                providerId: 'openai',
                family: 'codex',
                brand: 'Codex',
                accountKeys: ['codex:identity:old@x.io'],
                lastSeenAtMs: startAt - USAGE_CACHE_MAX_AGE_MS - 1_000,
              },
            ],
            failedProviderIds: [],
            readAtMs: startAt - 5_000,
          },
        },
        overview: null,
        overviewSourceId: null,
        overviewReadAtMs: 0,
      }),
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);

    expect(store.getSnapshot().accounts).toHaveLength(1);
    expect(readDevice).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(19_999);
    expect(readDevice).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(readDevice).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(0);

    unsub();
    store.dispose();
  });

  it('resumes polling silently if external cache invalidation clears state while reads are in flight', async () => {
    let stored: ProviderUsageCacheState | null = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 20)], failedProviderIds: [], readAtMs: Date.now() - USAGE_POLL_MS },
      },
      overview: null,
      overviewSourceId: null,
      overviewReadAtMs: 0,
    };
    const cacheListeners = new Set<() => void>();
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
      subscribe: (_scope, cb) => {
        cacheListeners.add(cb);
        return () => cacheListeners.delete(cb);
      },
    };
    const pending: Pending[] = [];
    const readDevice = vi.fn(
      (deviceId: string) =>
        new Promise<ProviderUsageDeviceRead>((resolve, reject) => {
          pending.push({ deviceId, resolve, reject });
        }),
    );
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    expect(readDevice).toHaveBeenCalledTimes(1);

    stored = null;
    for (const cb of cacheListeners) cb();
    expect(readDevice).toHaveBeenCalledTimes(1);
    pending.shift()!.resolve({
      deviceId: 'mac',
      accounts: [card('mac', 99)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts).toEqual([]);

    await vi.advanceTimersByTimeAsync(USAGE_POLL_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);
    pending.shift()!.resolve({
      deviceId: 'mac',
      accounts: [card('mac', 12)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(12);

    unsub();
    store.dispose();
  });

  it('discards aborted overview responses so a hidden tab never overwrites newer cache data', async () => {
    const startAt = Date.now();
    let stored: ProviderUsageCacheState = {
      devices: {},
      overview: null,
      overviewSourceId: null,
      overviewReadAtMs: 0,
    };
    const saveOverview = vi.fn((_scope: string, overview: UsageOverview, sourceId: string, readAtMs: number) => {
      stored = { ...stored, overview, overviewSourceId: sourceId, overviewReadAtMs: readAtMs };
    });
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice: vi.fn(),
      saveOverview,
    };
    let resolveOverview!: (val: UsageOverview | null) => void;
    const readOverview = vi.fn(
      () =>
        new Promise<UsageOverview | null>((resolve) => {
          resolveOverview = resolve;
        }),
    );
    const store = new ProviderUsageStore({
      readDevice: () => new Promise(() => undefined),
      readOverview,
      cache,
      now: () => Date.now(),
    });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    expect(readOverview).toHaveBeenCalledTimes(1);

    store.setVisible(false);
    await vi.advanceTimersByTimeAsync(1_000);
    const newerOverview: UsageOverview = {
      generatedAtMs: Date.now(),
      moneySymbol: '$',
      scope: 'all',
      balance: null,
      days: [],
      models: [],
    };
    stored = {
      ...stored,
      overview: newerOverview,
      overviewSourceId: 'mac',
      overviewReadAtMs: Date.now(),
    };

    await vi.advanceTimersByTimeAsync(1_000);
    resolveOverview({
      generatedAtMs: startAt,
      moneySymbol: '$',
      scope: 'local',
      balance: null,
      days: [],
      models: [],
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(saveOverview).not.toHaveBeenCalled();
    expect(stored.overview).toBe(newerOverview);
    expect(store.getSnapshot().overview).toBeNull();

    store.setVisible(true);
    expect(store.getSnapshot().overview).toBe(newerOverview);
    expect(readOverview).toHaveBeenCalledTimes(1);

    unsub();
    store.dispose();
  });

  it('prunes already hydrated offline readings and overview once they age past max age across tab sleep', async () => {
    const startAt = Date.now();
    const cachedAt = startAt - USAGE_CACHE_MAX_AGE_MS + 60_000;
    const stored: ProviderUsageCacheState = {
      devices: {
        mac: { deviceId: 'mac', accounts: [card('mac', 40)], failedProviderIds: [], readAtMs: cachedAt },
      },
      overview: {
        generatedAtMs: cachedAt,
        moneySymbol: '$',
        scope: 'all',
        balance: null,
        days: [],
        models: [],
      },
      overviewSourceId: 'mac',
      overviewReadAtMs: cachedAt,
    };
    const cache: ProviderUsageCachePort = {
      load: () => stored,
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    const store = new ProviderUsageStore({
      readDevice: vi.fn(),
      cache,
      now: () => Date.now(),
    });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac', false)]);
    const unsub = store.subscribe(() => undefined);
    expect(store.getSnapshot().accounts).toHaveLength(1);
    expect(store.getSnapshot().overview).not.toBeNull();

    store.setVisible(false);
    await vi.advanceTimersByTimeAsync(120_000);
    store.setVisible(true);
    expect(store.getSnapshot().accounts).toEqual([]);
    expect(store.getSnapshot().overview).toBeNull();

    unsub();
    store.dispose();
  });

  it('schedules a single follow-up read when a quota window resets while a read is in flight', async () => {
    const startAt = Date.now();
    const resetsAt = startAt + 500;
    const pending: Pending[] = [];
    const readDevice = vi.fn(
      (deviceId: string) =>
        new Promise<ProviderUsageDeviceRead>((resolve, reject) => {
          pending.push({ deviceId, resolve, reject });
        }),
    );
    const store = new ProviderUsageStore({ readDevice, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    expect(readDevice).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(700);
    pending.shift()!.resolve({
      deviceId: 'mac',
      accounts: [
        {
          ...card('mac', 100),
          windows: [
            {
              id: 'session',
              kind: 'session',
              label: null,
              usedPercent: 100,
              resetsAtMs: resetsAt,
              windowMinutes: 300,
            },
          ],
        },
      ],
      failedProviderIds: [],
      readAtMs: startAt + 200,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(readDevice).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);
    pending.shift()!.resolve({
      deviceId: 'mac',
      accounts: [
        {
          ...card('mac', 100),
          windows: [
            {
              id: 'session',
              kind: 'session',
              label: null,
              usedPercent: 100,
              resetsAtMs: resetsAt,
              windowMinutes: 300,
            },
          ],
        },
      ],
      failedProviderIds: [],
      readAtMs: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS * 2);
    expect(readDevice).toHaveBeenCalledTimes(2);

    unsub();
    store.dispose();
  });

  it('preserves pending quota-change invalidations when a runner temporarily leaves the subscriber union', async () => {
    const startAt = Date.now();
    const cache: ProviderUsageCachePort = {
      load: () => ({
        devices: {
          mac: { deviceId: 'mac', accounts: [card('mac', 20)], failedProviderIds: [], readAtMs: startAt - 10_000 },
        },
        overview: null,
        overviewSourceId: null,
        overviewReadAtMs: 0,
      }),
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    const readDevice = vi.fn(async (deviceId: string) => ({
      deviceId,
      accounts: [card(deviceId, 65)],
      failedProviderIds: [],
      readAtMs: Date.now(),
    }));
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);
    expect(readDevice).not.toHaveBeenCalled();

    store.notifyChanged('mac');
    store.setRunners([]);
    expect(readDevice).not.toHaveBeenCalled();

    store.setRunners([runner('mac')]);
    expect(readDevice).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(65);

    unsub();
    store.dispose();
  });

  it('schedules a follow-up read if a push-triggered read resolves with a reading older than pushNotifiedAtMs', async () => {
    const startAt = Date.now();
    const cache: ProviderUsageCachePort = {
      load: () => ({
        devices: {
          mac: { deviceId: 'mac', accounts: [card('mac', 20)], failedProviderIds: [], readAtMs: startAt - 10_000 },
        },
        overview: null,
        overviewSourceId: null,
        overviewReadAtMs: 0,
      }),
      saveDevice: vi.fn(),
      saveOverview: vi.fn(),
    };
    let call = 0;
    const readDevice = vi.fn(async (deviceId: string) => {
      call += 1;
      return {
        deviceId,
        accounts: [card(deviceId, call === 1 ? 30 : 80)],
        failedProviderIds: [],
        readAtMs: call === 1 ? startAt - 5_000 : Date.now(),
      };
    });
    const store = new ProviderUsageStore({ readDevice, cache, now: () => Date.now() });
    store.setAccountScope('global:alice:');
    store.setRunners([runner('mac')]);
    const unsub = store.subscribe(() => undefined);

    store.notifyChanged('mac');
    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    expect(readDevice).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(30);

    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS);
    expect(readDevice).toHaveBeenCalledTimes(2);
    expect(store.getSnapshot().accounts[0]!.windows[0]!.usedPercent).toBe(80);

    await vi.advanceTimersByTimeAsync(USAGE_PUSH_MIN_GAP_MS * 2);
    expect(readDevice).toHaveBeenCalledTimes(2);

    unsub();
    store.dispose();
  });
});
