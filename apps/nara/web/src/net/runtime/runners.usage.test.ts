import { describe, expect, it, vi } from 'vitest';
import { USAGE_OVERVIEW_CHANNEL } from '../providerUsageRead';
import type { BrowserRuntimeContext } from './context';
import {
  cancelInFlightUsageReads,
  invalidateUsageProviderList,
  readProviderUsage,
  readUsageOverview,
} from './runners';

function createRuntimeFixture(invoke: (deviceId: string, channel: string, args: unknown[]) => Promise<unknown>) {
  const runtime = {
    scopeGeneration: 1,
    usageProviderLists: new Map<string, { providers: unknown[]; at: number }>(),
    usageProviderListGen: new Map<string, number>(),
    inFlightProviderUsageReads: new Map(),
    inFlightUsageOverviewReads: new Map(),
    activeUsageReadControllers: new Set(),
    controller: {
      invoke,
      subscribe: vi.fn(async () => undefined),
    },
    deviceConfigs: {
      peekLiveProviders: vi.fn(() => []),
      fetchProviderList: vi.fn(async () => []),
    },
    usageInvoke(signal?: AbortSignal) {
      return (deviceId: string, channel: string, args: unknown[]) => {
        if (signal?.aborted) {
          return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' }));
        }
        return invoke(deviceId, channel, args);
      };
    },
    runOrProxy: <T>(_method: string, _args: unknown[], local: () => Promise<T>) => local(),
  };
  return runtime as unknown as BrowserRuntimeContext;
}

describe('runtime usage single-flight coalescing', () => {
  it('coalesces concurrent readProviderUsage calls across tabs and isolates per-caller aborts', async () => {
    const deferred: Array<() => void> = [];
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'maker:list-plugin-engines') {
        return new Promise((resolve) => {
          deferred.push(() => resolve({ ok: true, engines: [] }));
        });
      }
      return Promise.resolve({ ok: true, accounts: [] });
    });
    const runtime = createRuntimeFixture(invoke);

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = readProviderUsage(runtime, 'mac', ac1.signal);
    const p2 = readProviderUsage(runtime, 'mac', ac2.signal);

    await Promise.resolve();
    const listCalls = () => invoke.mock.calls.filter(([, ch]) => ch === 'maker:list-plugin-engines').length;
    expect(listCalls()).toBe(1);

    ac1.abort();
    await expect(p1).rejects.toMatchObject({ name: 'AbortError' });
    expect(runtime.inFlightProviderUsageReads.has('mac')).toBe(true);

    for (const finish of deferred.splice(0)) finish();
    const res2 = await p2;
    expect(res2.deviceId).toBe('mac');
    expect(listCalls()).toBe(1);
    expect(runtime.inFlightProviderUsageReads.has('mac')).toBe(false);
  });

  it('detaches in-flight read on provider list invalidation and aborts on cancelInFlightUsageReads', async () => {
    const deferred: Array<() => void> = [];
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === 'maker:list-plugin-engines') {
        return new Promise((resolve) => {
          deferred.push(() => resolve({ ok: true, engines: [] }));
        });
      }
      return Promise.resolve({ ok: true, accounts: [] });
    });
    const runtime = createRuntimeFixture(invoke);

    const first = readProviderUsage(runtime, 'mac');
    await Promise.resolve();
    invalidateUsageProviderList(runtime, 'mac');
    const second = readProviderUsage(runtime, 'mac');
    await Promise.resolve();

    const listCalls = () => invoke.mock.calls.filter(([, ch]) => ch === 'maker:list-plugin-engines').length;
    expect(listCalls()).toBe(2);
    expect(runtime.activeUsageReadControllers.size).toBe(2);

    cancelInFlightUsageReads(runtime);
    expect(runtime.inFlightProviderUsageReads.size).toBe(0);
    expect(runtime.activeUsageReadControllers.size).toBe(0);
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await expect(second).rejects.toMatchObject({ name: 'AbortError' });
    for (const finish of deferred.splice(0)) finish();

    const ac = new AbortController();
    const pendingDevice = readProviderUsage(runtime, 'mac', ac.signal);
    const pendingOverview = readUsageOverview(runtime, 'mac', ac.signal);
    expect(runtime.inFlightProviderUsageReads.size).toBe(1);
    expect(runtime.inFlightUsageOverviewReads.size).toBe(1);
    cancelInFlightUsageReads(runtime);
    expect(runtime.inFlightProviderUsageReads.size).toBe(0);
    expect(runtime.inFlightUsageOverviewReads.size).toBe(0);
    await expect(pendingDevice).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pendingOverview).rejects.toMatchObject({ name: 'AbortError' });
    for (const finish of deferred.splice(0)) finish();
  });

  it('coalesces concurrent readUsageOverview calls for the same device', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const invoke = vi.fn((_deviceId: string, channel: string) => {
      if (channel === USAGE_OVERVIEW_CHANNEL) {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve(null);
    });
    const runtime = createRuntimeFixture(invoke);

    const p1 = readUsageOverview(runtime, 'mac');
    const p2 = readUsageOverview(runtime, 'mac');
    await Promise.resolve();

    expect(invoke.mock.calls.filter(([, ch]) => ch === USAGE_OVERVIEW_CHANNEL)).toHaveLength(1);
    resolvers.shift()!({
      generatedAt: 1_900_000_000_000,
      summary: {
        moneySymbol: '$',
        scope: 'all',
        days: [],
        models: [],
      },
    });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(runtime.inFlightUsageOverviewReads.size).toBe(0);
  });
});
