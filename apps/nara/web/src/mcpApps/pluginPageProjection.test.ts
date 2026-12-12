import { describe, expect, it, vi } from 'vitest';
import { createThreadAggregatorContext } from '../net/threadAggregator/state';
import { reconcileRunnerThreads } from '../net/threadAggregator/runnerProjection';
import type { ThreadControllerPort } from '../net/threadAggregator/types';
import type { RunnerDevice } from '../types';

const runner: RunnerDevice = {
  deviceId: 'runner-1',
  name: 'Studio Mac',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '0.19.4',
  lastSeenAt: 1_700_000_000_000,
  transport: 'agent-net',
  path: 'p2p-direct',
  rttMs: 10,
  linked: true,
  isSelf: false,
};

describe('runnerProjection plugin-page parsing', () => {
  it('parses valid pluginSession metadata for plugin-page threads and ignores invalid entries', () => {
    const controller = {
      listDevices: vi.fn(async () => []),
      ensureLink: vi.fn(async () => ({})),
      invoke: vi.fn(async () => null),
    } as unknown as ThreadControllerPort;
    const ctx = createThreadAggregatorContext(controller, () => 1_700_000_000_000);
    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'runner-1:active',
      sessionRows: [
        {
          id: 'sess-page-valid',
          title: 'Release Radar',
          source: 'plugin-page',
          pluginSession: { instanceId: 'inst-radar', name: 'Release Radar' },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:01:00.000Z',
        },
        {
          id: 'sess-page-invalid',
          title: 'Broken Plugin',
          source: 'plugin-page',
          pluginSession: { instanceId: '', name: '   ' },
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:01:00.000Z',
        },
      ],
      rawSessionCount: 2,
      activeBySession: new Map(),
      activeFetchOk: true,
      parsedAliases: { platform: 'darwin', aliases: new Map(), icons: new Map() },
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 1,
      effectiveLimit: 80,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 1_700_000_000_000,
      isSoleRunnerSync: true,
    });

    const valid = ctx.cache.get('runner-1::sess-page-valid');
    expect(valid?.source).toBe('plugin-page');
    expect(valid?.pluginSession).toEqual({ instanceId: 'inst-radar', name: 'Release Radar' });

    const invalid = ctx.cache.get('runner-1::sess-page-invalid');
    expect(invalid?.source).toBe('plugin-page');
    expect(invalid?.pluginSession).toBeUndefined();
  });
});
