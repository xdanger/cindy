// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderUsageDeviceRead } from './net/providerUsageRead';
import type { UsageAccount } from './providerUsage';
import { useProviderUsageOf, type ProviderUsageConnector } from './providerUsageScope';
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
      identities: [],
      loading: false,
      hasOnlineRunner: false,
    });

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
});
