// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { buildModelPickerCatalog, selectionForItem, type ModelPickerCatalog } from '../modelPicker';
import type { ProviderUsageDeviceRead } from '../net/providerUsageRead';
import { poolUsage, type UsageAccount } from '../providerUsage';
import type { RunnerMetaResponse } from '../types';
import { ProviderUsageScopeContext, type ProviderUsageScope } from '../providerUsageScope';
import { ProviderUsageStore, USAGE_CURRENT_MS } from '../providerUsageStore';
import { ModelPicker } from './ModelPicker';

const reads = {
  byDevice: new Map<string, ProviderUsageDeviceRead>(),
  calls: [] as string[],
  hang: false,
};

function testStore(): ProviderUsageStore {
  return new ProviderUsageStore({
    readDevice: async (deviceId) => {
      reads.calls.push(deviceId);
      if (reads.hang) return new Promise<ProviderUsageDeviceRead>(() => {});
      const read = reads.byDevice.get(deviceId);
      if (!read) throw new Error('offline');
      return read;
    },
    readOverview: async () => null,
    now: () => Date.now(),
  });
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const claudeProvider = (extra: Record<string, unknown> = {}) => ({
  id: 'anthropic',
  name: 'Claude',
  connected: true,
  subscriptionAccountKeys: ['anthropic:acct-1'],
  agents: ['claude-code'],
  routing: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
  models: {
    'claude-code': [
      { id: 'claude-opus-5-5', name: 'Opus 5.5', group: 'anthropic', efforts: ['medium'], defaultEffort: 'medium' },
      { id: 'claude-sonnet-4-5', name: 'Sonnet 4.5', group: 'anthropic', efforts: ['medium'], defaultEffort: 'medium' },
    ],
  },
  ...extra,
});

function catalog(): ModelPickerCatalog {
  const meta: RunnerMetaResponse = {
    deviceId: 'studio',
    workdirs: [],
    agents: [{ id: 'claude-code', name: 'Claude Code' }],
    providers: [claudeProvider()],
    favorites: [],
    pluginEngines: [],
    remoteCatalogs: [],
  };
  return buildModelPickerCatalog(meta);
}

function claudeRead(deviceId: string, weeklyUsed: number, opusUsed: number): ProviderUsageDeviceRead {
  const now = Date.now();
  const accounts: UsageAccount[] = (
    poolUsage(
      { id: 'anthropic', name: 'Claude', connected: true, auth: { method: 'oauth' } } as never,
      {
        providerId: 'anthropic',
        configured: true,
        accounts: [
          {
            id: 'default',
            paused: false,
            running: 0,
            status: 'ready',
            identity: 'work@acme.dev',
            usage: {
              claude: {
                fiveHour: { utilization: 10, resetsAt: (now + 2 * HOUR) / 1000 },
                sevenDay: { utilization: weeklyUsed, resetsAt: (now + 3 * DAY) / 1000 },
                scoped: [
                  { modelDisplayName: 'Opus', modelId: 'opus', utilization: opusUsed, resetsAt: (now + 3 * DAY) / 1000 },
                ],
              },
            },
          },
        ],
      },
      now,
    ) ?? []
  ).map(({ accountId, ...account }) => ({
    ...account,
    id: `${deviceId}:anthropic:${accountId}`,
    devices: [{ id: deviceId, name: deviceId }],
  }));
  return { deviceId, accounts, failedProviderIds: [], readAtMs: now };
}

describe('ModelPicker shows what each model has left', () => {
  let container: HTMLDivElement;
  let root: Root;
  let scope: ProviderUsageScope;
  let store: ProviderUsageStore;

  const render = (opts: { scope?: ProviderUsageScope | null; homeDeviceId?: string | null } = {}) => {
    const items = catalog();
    const picker = (
      <I18nProvider>
        <ModelPicker
          catalog={items}
          selection={selectionForItem(items.allItems.find((item) => item.modelId === 'claude-sonnet-4-5')!)}
          loading={false}
          disabled={false}
          homeDeviceName="Studio"
          homeDeviceId={opts.homeDeviceId === undefined ? 'studio' : opts.homeDeviceId}
          onSelect={() => {}}
        />
      </I18nProvider>
    );
    act(() => {
      root.render(
        opts.scope === null ? (
          picker
        ) : (
          <ProviderUsageScopeContext.Provider value={opts.scope ?? scope}>{picker}</ProviderUsageScopeContext.Provider>
        ),
      );
    });
  };
  const openPicker = async () => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>('.nara-model-pill')!.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
  };
  const row = (name: string) =>
    Array.from(container.querySelectorAll<HTMLElement>('[role="option"]')).find((el) =>
      el.textContent?.includes(name),
    )!;

  beforeEach(() => {
    if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
    reads.byDevice.clear();
    reads.calls.length = 0;
    reads.hang = false;
    store = testStore();
    scope = {
      runners: [{ deviceId: 'studio', name: 'Studio', online: true }],
      accountScope: 'test:user:',
      connect: () => store,
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
  });

  it('reads nothing while the picker is closed, then shows each model through its own limits', async () => {
    reads.byDevice.set('studio', claudeRead('studio', 30, 88));
    render();
    expect(reads.calls).toEqual([]);

    await openPicker();
    expect(reads.calls).toEqual(['studio']);
    expect(row('Opus 5.5').querySelector('.nara-model-quota')?.getAttribute('aria-label')).toMatch(/^12% left/);
    expect(row('Opus 5.5').querySelector('.nara-model-quota')?.classList.contains('warn')).toBe(true);
    expect(row('Sonnet 4.5').querySelector('.nara-model-quota-value')?.textContent).toBe('70%');
    expect(container.querySelector('.nara-model-right .nara-model-detail-quota')?.textContent).toContain('work@acme.dev');
    expect(container.querySelector('.nara-model-quota-inline .nara-model-detail-quota')?.textContent).toContain('70%');
  });

  it('marks a spent account its credits still cover, in the list only when it is the sole account', async () => {
    const spent = (id: string, extra: Partial<UsageAccount> = {}): UsageAccount => {
      const account = claudeRead('studio', 100, 100).accounts[0]!;
      return { ...account, id, label: id, credits: 33_000, ...extra };
    };
    const show = async (accounts: UsageAccount[]) => {
      act(() => root.unmount());
      root = createRoot(container);
      store.dispose();
      store = testStore();
      reads.byDevice.set('studio', { deviceId: 'studio', accounts, failedProviderIds: [], readAtMs: Date.now() });
      render();
      await openPicker();
      const meter = row('Sonnet 4.5').querySelector<HTMLElement>('.nara-model-quota')!;
      return {
        label: meter.getAttribute('aria-label'),
        meterMark: meter.querySelector('.nara-quota-backup') !== null,
        rows: [...container.querySelectorAll<HTMLElement>('.nara-model-right .nara-model-detail-quota-row')].map((el) => [
          el.querySelector('.nara-model-detail-quota-name')!.textContent,
          el.querySelector('.nara-model-detail-quota-value')!.textContent,
          el.querySelector('.nara-quota-backup')?.getAttribute('aria-label') ?? null,
        ]),
      };
    };

    const single = await show([spent('a')]);
    expect(single.label).toMatch(/^0% left · Credits · 33,000 · Resets in/);
    expect(single.meterMark).toBe(true);
    expect(single.rows).toEqual([['a', '0%', 'Credits · 33,000']]);

    const pool = await show([spent('a'), spent('b', { credits: null })]);
    expect(pool.label).not.toContain('Credits');
    expect(pool.meterMark).toBe(false);
    expect(pool.rows).toEqual([
      ['a', '0%', 'Credits · 33,000'],
      ['b', '0%', null],
    ]);
  });

  it('reads only the computer the listed models run on', async () => {
    reads.byDevice.set('studio', claudeRead('studio', 30, 88));
    render({
      scope: {
        ...scope,
        runners: [
          { deviceId: 'studio', name: 'Studio', online: true },
          { deviceId: 'laptop', name: 'Laptop', online: true },
        ],
      },
    });
    await openPicker();
    expect(reads.calls).toEqual(['studio']);
  });

  it('shows nothing when the task computer has no current reading', async () => {
    render();
    await openPicker();
    expect(reads.calls).toEqual(['studio']);
    expect(container.querySelector('.nara-model-quota')).toBeNull();
    expect(container.querySelector('.nara-model-detail-quota')).toBeNull();
  });

  it('shows nothing and reads nothing without a quota scope or a task computer', async () => {
    reads.byDevice.set('studio', claudeRead('studio', 30, 88));
    render({ scope: null });
    await openPicker();
    expect(reads.calls).toEqual([]);
    expect(container.querySelector('.nara-model-quota')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    render({ homeDeviceId: null });
    await openPicker();
    expect(container.querySelector('.nara-model-quota')).toBeNull();
  });

  it('hides a reading that ages out while the picker stays open and the next read is still pending', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      reads.byDevice.set('studio', claudeRead('studio', 30, 88));
      render();
      await openPicker();
      expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).not.toBeNull();

      reads.hang = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(USAGE_CURRENT_MS + 30_000);
      });
      expect(reads.calls.length).toBeGreaterThan(1);
      expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the numbers once the task computer goes offline', async () => {
    reads.byDevice.set('studio', claudeRead('studio', 30, 88));
    render();
    await openPicker();
    expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).not.toBeNull();

    render({ scope: { ...scope, runners: [{ deviceId: 'studio', name: 'Studio', online: false }] } });
    await act(async () => {
      await Promise.resolve();
    });
    expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).toBeNull();
  });

  it('pauses the quota freshness clock while hidden and expires aged readings immediately on visibility return', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const prevVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const prevHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    const setVis = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      Object.defineProperty(document, 'hidden', { value: state === 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    };
    try {
      reads.byDevice.set('studio', claudeRead('studio', 30, 88));
      render();
      await openPicker();
      expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).not.toBeNull();

      reads.hang = true;
      act(() => setVis('hidden'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(USAGE_CURRENT_MS + 30_000);
      });
      expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).not.toBeNull();

      act(() => setVis('visible'));
      expect(row('Sonnet 4.5').querySelector('.nara-model-quota')).toBeNull();
    } finally {
      if (prevVis) Object.defineProperty(document, 'visibilityState', prevVis);
      else delete (document as { visibilityState?: unknown }).visibilityState;
      if (prevHidden) Object.defineProperty(document, 'hidden', prevHidden);
      else delete (document as { hidden?: unknown }).hidden;
      document.dispatchEvent(new Event('visibilitychange'));
      vi.useRealTimers();
    }
  });
});
