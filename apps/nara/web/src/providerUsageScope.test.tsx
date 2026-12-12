// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderUsageDeviceRead } from './net/providerUsageRead';
import type { UsageAccount, UsageOverview } from './providerUsage';
import { useProviderUsageOf, useProviderUsageWarm, type ProviderUsageConnector } from './providerUsageScope';
import { EMPTY_USAGE_SNAPSHOT, ProviderUsageStore, type ProviderUsageSnapshot, type UsageRunner } from './providerUsageStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeAccount(identity: string): UsageAccount {
  return {
    id: `studio:anthropic:${identity}`,
    family: 'claude',
    providerId: 'anthropic',
    brand: 'Claude',
    label: null,
    identity,
    plan: null,
    status: 'ready',
    windows: [],
    credits: null,
    creditsUnlimited: false,
    prepaidUsd: null,
    updatedAtMs: 1_000,
    running: 0,
    pooled: false,
    accountKeys: [`anthropic:${identity}`],
    devices: [{ id: 'studio', name: 'Studio' }],
  };
}

const ONLINE_RUNNERS: readonly UsageRunner[] = [{ deviceId: 'studio', name: 'Studio', online: true }];
const OFFLINE_RUNNERS: readonly UsageRunner[] = [{ deviceId: 'studio', name: 'Studio', online: false }];

describe('useProviderUsageOf', () => {
  let container: HTMLDivElement;
  let root: Root;
  let activeStore: ProviderUsageStore | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    activeStore = null;
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    activeStore?.dispose();
    activeStore = null;
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it('defers connect until subscription commits, preserves retained same-account snapshots on reopen, and hides stale scope data', async () => {
    let activeIdentity = 'alice@example.com';
    const createdStore = new ProviderUsageStore({
      readDevice: async (deviceId): Promise<ProviderUsageDeviceRead> => ({
        deviceId,
        accounts: [makeAccount(activeIdentity)],
        failedProviderIds: [],
        readAtMs: 1_000,
      }),
      now: () => 1_000,
    });
    activeStore = createdStore;

    let retained: ProviderUsageStore | null = null;
    const connectSpy = vi.fn(() => {
      retained = createdStore;
      return createdStore;
    });
    const connect: ProviderUsageConnector = Object.assign(() => connectSpy(), {
      peek: () => retained,
    });

    const observed: Array<{
      scope: string;
      connectCallsDuringRender: number;
      identities: Array<string | null>;
      loading: boolean;
      hasOnlineRunner: boolean;
    }> = [];
    let latestSnapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;

    function Probe({
      accountScope,
      enabled,
      runners = ONLINE_RUNNERS,
    }: {
      accountScope: string;
      enabled: boolean;
      runners?: readonly UsageRunner[];
    }) {
      const snapshot = useProviderUsageOf(enabled ? connect : null, runners, accountScope);
      latestSnapshot = snapshot;
      observed.push({
        scope: accountScope,
        connectCallsDuringRender: connectSpy.mock.calls.length,
        identities: snapshot.accounts.map((account) => account.identity),
        loading: snapshot.loading,
        hasOnlineRunner: snapshot.hasOnlineRunner,
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe accountScope="us:alice:" enabled={true} />);
    });
    expect(observed[0]).toEqual({
      scope: 'us:alice:',
      connectCallsDuringRender: 0,
      identities: [],
      loading: true,
      hasOnlineRunner: true,
    });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(latestSnapshot.accounts.map((account) => account.identity)).toEqual(['alice@example.com']);

    act(() => root.unmount());
    root = createRoot(container);
    observed.length = 0;

    await act(async () => {
      root.render(<Probe accountScope="us:alice:" enabled={true} />);
    });
    expect(observed[0]).toEqual({
      scope: 'us:alice:',
      connectCallsDuringRender: 1,
      identities: ['alice@example.com'],
      loading: false,
      hasOnlineRunner: true,
    });
    expect(connectSpy).toHaveBeenCalledTimes(2);

    act(() => root.unmount());
    root = createRoot(container);
    observed.length = 0;

    await act(async () => {
      root.render(<Probe accountScope="us:alice:" enabled={true} runners={OFFLINE_RUNNERS} />);
    });
    expect(observed[0]).toEqual({
      scope: 'us:alice:',
      connectCallsDuringRender: 2,
      identities: ['alice@example.com'],
      loading: false,
      hasOnlineRunner: false,
    });
    expect(latestSnapshot.currentReadAtByDevice).toEqual({});
    expect(latestSnapshot.accounts[0]?.lastSeenAtMs).toBe(1_000);

    activeIdentity = 'bob@example.com';
    observed.length = 0;
    await act(async () => {
      root.render(<Probe accountScope="us:bob:" enabled={true} />);
    });
    expect(observed[0]).toEqual({
      scope: 'us:bob:',
      connectCallsDuringRender: 3,
      identities: [],
      loading: true,
      hasOnlineRunner: true,
    });
    for (const entry of observed) {
      expect(entry.identities).not.toContain('alice@example.com');
    }
    expect(latestSnapshot.accounts.map((account) => account.identity)).toEqual(['bob@example.com']);

    await act(async () => {
      root.render(<Probe accountScope="us:bob:" enabled={false} />);
    });
    expect(latestSnapshot).toBe(EMPTY_USAGE_SNAPSHOT);

    activeIdentity = 'carol@example.com';
    observed.length = 0;
    await act(async () => {
      root.render(<Probe accountScope="us:carol:" enabled={true} />);
    });
    expect(observed[0]).toEqual({
      scope: 'us:carol:',
      connectCallsDuringRender: 3,
      identities: [],
      loading: true,
      hasOnlineRunner: true,
    });
    for (const entry of observed) {
      expect(entry.identities).not.toContain('bob@example.com');
    }
    expect(latestSnapshot.accounts.map((account) => account.identity)).toEqual(['carol@example.com']);

    observed.length = 0;
    await act(async () => {
      root.render(<Probe accountScope="us:signed-out:" enabled={true} runners={OFFLINE_RUNNERS} />);
    });
    expect(observed[0]).toEqual({
      scope: 'us:signed-out:',
      connectCallsDuringRender: 4,
      identities: [],
      loading: false,
      hasOnlineRunner: false,
    });

    await act(async () => {
      root.render(<Probe accountScope="us:signed-out:" enabled={false} />);
    });
    expect(latestSnapshot).toBe(EMPTY_USAGE_SNAPSHOT);
  });

  it('projects runner transitions immediately while mounted without clearing unaffected rows or history', async () => {
    const secondRunnerOnline: readonly UsageRunner[] = [
      { deviceId: 'studio', name: 'Studio', online: true },
      { deviceId: 'laptop', name: 'Laptop', online: true },
    ];
    const studioOfflineLaptopOnline: readonly UsageRunner[] = [
      { deviceId: 'studio', name: 'Studio', online: false },
      { deviceId: 'laptop', name: 'Laptop', online: true },
    ];
    const laptopOverview: UsageOverview = {
      generatedAtMs: 1_000,
      moneySymbol: '$',
      scope: 'local',
      balance: null,
      days: [],
      models: [],
    };
    const createdStore = new ProviderUsageStore({
      readDevice: async (deviceId): Promise<ProviderUsageDeviceRead> => ({
        deviceId,
        accounts: [makeAccount(`${deviceId}@example.com`)],
        failedProviderIds: [],
        readAtMs: 1_000,
      }),
      readOverview: async (deviceId) => (deviceId === 'laptop' ? laptopOverview : null),
      now: () => 1_000,
    });
    activeStore = createdStore;
    const connect: ProviderUsageConnector = () => createdStore;

    const observed: Array<{
      currentDevices: string[];
      identities: Array<string | null>;
      studioLastSeenAtMs: number | null | undefined;
      overview: UsageOverview | null;
      overviewDeviceName: string | null;
      loading: boolean;
      hasOnlineRunner: boolean;
    }> = [];
    let latestSnapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;

    function Probe({ runners }: { runners: readonly UsageRunner[] }) {
      const snapshot = useProviderUsageOf(connect, runners, 'us:alice:');
      latestSnapshot = snapshot;
      observed.push({
        currentDevices: Object.keys(snapshot.currentReadAtByDevice).sort(),
        identities: snapshot.accounts.map((account) => account.identity).sort(),
        studioLastSeenAtMs: snapshot.accounts.find((account) => account.identity === 'studio@example.com')?.lastSeenAtMs,
        overview: snapshot.overview,
        overviewDeviceName: snapshot.overviewDeviceName,
        loading: snapshot.loading,
        hasOnlineRunner: snapshot.hasOnlineRunner,
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe runners={secondRunnerOnline} />);
    });
    expect(Object.keys(latestSnapshot.currentReadAtByDevice).sort()).toEqual(['laptop', 'studio']);
    expect(latestSnapshot.overview).toBe(laptopOverview);

    const renamedAndReordered: readonly UsageRunner[] = [
      { deviceId: 'laptop', name: 'Work Laptop', online: true },
      { deviceId: 'studio', name: 'Main Studio', online: true },
    ];
    observed.length = 0;
    await act(async () => {
      root.render(<Probe runners={renamedAndReordered} />);
    });
    expect(observed[0]).toEqual({
      currentDevices: ['laptop', 'studio'],
      identities: ['laptop@example.com', 'studio@example.com'],
      studioLastSeenAtMs: undefined,
      overview: laptopOverview,
      overviewDeviceName: 'Work Laptop',
      loading: false,
      hasOnlineRunner: true,
    });

    observed.length = 0;
    await act(async () => {
      root.render(<Probe runners={studioOfflineLaptopOnline} />);
    });
    expect(observed[0]).toEqual({
      currentDevices: ['laptop'],
      identities: ['laptop@example.com', 'studio@example.com'],
      studioLastSeenAtMs: 1_000,
      overview: laptopOverview,
      overviewDeviceName: 'Laptop',
      loading: false,
      hasOnlineRunner: true,
    });
    for (const entry of observed) {
      expect(entry.currentDevices).not.toContain('studio');
    }

    observed.length = 0;
    await act(async () => {
      root.render(<Probe runners={OFFLINE_RUNNERS} />);
    });
    expect(observed[0]).toEqual({
      currentDevices: [],
      identities: ['studio@example.com'],
      studioLastSeenAtMs: 1_000,
      overview: null,
      overviewDeviceName: null,
      loading: false,
      hasOnlineRunner: false,
    });
    for (const entry of observed) {
      expect(entry.currentDevices).toEqual([]);
      expect(entry.identities).not.toContain('laptop@example.com');
    }

    observed.length = 0;
    await act(async () => {
      root.render(<Probe runners={[]} />);
    });
    expect(observed[0]).toEqual({
      currentDevices: [],
      identities: [],
      studioLastSeenAtMs: undefined,
      overview: null,
      overviewDeviceName: null,
      loading: false,
      hasOnlineRunner: false,
    });
    expect(latestSnapshot.accounts).toEqual([]);
  });

  it('shows loading while keeping retained history when reopening with a newly online runner', async () => {
    const retainedOverview: UsageOverview = {
      generatedAtMs: 1_000,
      moneySymbol: '$',
      scope: 'all',
      balance: null,
      days: [],
      models: [],
    };
    const createdStore = new ProviderUsageStore({
      readDevice: async (deviceId): Promise<ProviderUsageDeviceRead> => ({
        deviceId,
        accounts: deviceId === 'laptop' ? [makeAccount('laptop@example.com')] : [],
        failedProviderIds: [],
        readAtMs: 1_000,
      }),
      readOverview: async () => retainedOverview,
      now: () => 1_000,
    });
    activeStore = createdStore;

    let retained: ProviderUsageStore | null = null;
    const connect: ProviderUsageConnector = Object.assign(
      () => {
        retained = createdStore;
        return createdStore;
      },
      { peek: () => retained },
    );

    const observed: Array<{
      identities: Array<string | null>;
      overview: UsageOverview | null;
      loading: boolean;
      hasOnlineRunner: boolean;
    }> = [];
    let latestSnapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;

    function Probe({ runners }: { runners: readonly UsageRunner[] }) {
      const snapshot = useProviderUsageOf(connect, runners, 'us:alice:');
      latestSnapshot = snapshot;
      observed.push({
        identities: snapshot.accounts.map((account) => account.identity),
        overview: snapshot.overview,
        loading: snapshot.loading,
        hasOnlineRunner: snapshot.hasOnlineRunner,
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe runners={ONLINE_RUNNERS} />);
    });
    expect(latestSnapshot.accounts).toEqual([]);
    expect(latestSnapshot.overview).toBe(retainedOverview);
    expect(latestSnapshot.loading).toBe(false);
    expect(latestSnapshot.hasOnlineRunner).toBe(true);

    act(() => root.unmount());
    root = createRoot(container);
    observed.length = 0;

    await act(async () => {
      root.render(
        <Probe
          runners={[
            { deviceId: 'studio', name: 'Studio', online: true },
            { deviceId: 'laptop', name: 'Laptop', online: true },
          ]}
        />,
      );
    });
    expect(observed[0]).toEqual({
      identities: [],
      overview: retainedOverview,
      loading: true,
      hasOnlineRunner: true,
    });
    expect(latestSnapshot.accounts.map((account) => account.identity)).toEqual(['laptop@example.com']);
  });

  it('unions runner demand across concurrent subscribers and shrinks when one unmounts', async () => {
    const studioRunner: UsageRunner = { deviceId: 'studio', name: 'Studio', online: true };
    const laptopRunner: UsageRunner = { deviceId: 'laptop', name: 'Laptop', online: true };
    const createdStore = new ProviderUsageStore({
      readDevice: async (deviceId): Promise<ProviderUsageDeviceRead> => ({
        deviceId,
        accounts: [makeAccount(`${deviceId}@example.com`)],
        failedProviderIds: [],
        readAtMs: 1_000,
      }),
      readOverview: async () => null,
      now: () => 1_000,
    });
    activeStore = createdStore;
    const connect: ProviderUsageConnector = () => createdStore;
    let sidebarSnap: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;
    let pickerSnap: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;

    function SidebarProbe({ runners }: { runners: readonly UsageRunner[] }) {
      sidebarSnap = useProviderUsageOf(connect, runners, 'us:alice:');
      return null;
    }
    function PickerProbe({ runners }: { runners: readonly UsageRunner[] }) {
      pickerSnap = useProviderUsageOf(connect, runners, 'us:alice:');
      return null;
    }

    await act(async () => {
      root.render(
        <>
          <SidebarProbe runners={[studioRunner]} />
          <PickerProbe runners={[studioRunner, laptopRunner]} />
        </>,
      );
    });
    expect(Object.keys(sidebarSnap.currentReadAtByDevice)).toEqual(['studio']);
    expect(Object.keys(pickerSnap.currentReadAtByDevice).sort()).toEqual(['laptop', 'studio']);

    await act(async () => {
      root.render(<SidebarProbe runners={[studioRunner]} />);
    });
    expect(createdStore.matchesRunners([studioRunner])).toBe(true);
    expect(Object.keys(sidebarSnap.currentReadAtByDevice)).toEqual(['studio']);
  });

  it('warms the shared usage store without re-rendering its host and shares readings with UI subscribers', async () => {
    const studioRunner: UsageRunner = { deviceId: 'studio', name: 'Studio', online: true };
    const laptopRunner: UsageRunner = { deviceId: 'laptop', name: 'Laptop', online: true };
    const readDevice = vi.fn(
      async (deviceId: string): Promise<ProviderUsageDeviceRead> => ({
        deviceId,
        accounts: [makeAccount(`${deviceId}@example.com`)],
        failedProviderIds: [],
        readAtMs: 1_000,
      }),
    );
    const createdStore = new ProviderUsageStore({
      readDevice,
      readOverview: async () => null,
      now: () => 1_000,
    });
    activeStore = createdStore;
    const connect: ProviderUsageConnector = Object.assign(() => createdStore, {
      peek: () => createdStore,
    });

    let hostRenders = 0;
    let uiSnapshot: ProviderUsageSnapshot = EMPTY_USAGE_SNAPSHOT;

    function UsageModalProbe({ runners }: { runners: readonly UsageRunner[] }) {
      uiSnapshot = useProviderUsageOf(connect, runners, 'us:alice:');
      return null;
    }

    function Host({
      warmEnabled,
      showModal,
      runners,
    }: {
      warmEnabled: boolean;
      showModal: boolean;
      runners: readonly UsageRunner[];
    }) {
      hostRenders += 1;
      useProviderUsageWarm(warmEnabled ? connect : null, runners, 'us:alice:');
      return showModal ? <UsageModalProbe runners={runners} /> : null;
    }

    await act(async () => {
      root.render(<Host warmEnabled={true} showModal={false} runners={[studioRunner]} />);
    });
    expect(hostRenders).toBe(1);
    expect(readDevice).toHaveBeenCalledTimes(1);
    expect(createdStore.getSnapshot().accounts.map((a) => a.identity)).toEqual(['studio@example.com']);

    await act(async () => {
      root.render(<Host warmEnabled={true} showModal={true} runners={[studioRunner]} />);
    });
    expect(uiSnapshot.loading).toBe(false);
    expect(uiSnapshot.accounts.map((a) => a.identity)).toEqual(['studio@example.com']);
    expect(readDevice).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(<Host warmEnabled={true} showModal={true} runners={[studioRunner, laptopRunner]} />);
    });
    expect(uiSnapshot.accounts.map((a) => a.identity).sort()).toEqual([
      'laptop@example.com',
      'studio@example.com',
    ]);
    expect(readDevice).toHaveBeenCalledTimes(2);
  });
});
