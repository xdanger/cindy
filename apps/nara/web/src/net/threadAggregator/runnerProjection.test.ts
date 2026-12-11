import { describe, expect, it, vi } from 'vitest';
import type { RunnerDevice } from '../../types';
import { parseHostProjectAliases } from '../projectNaming';
import { reconcileRunnerThreads } from './runnerProjection';
import { createThreadAggregatorContext } from './state';
import type { ThreadControllerPort } from './types';

const runner: RunnerDevice = {
  deviceId: 'dev-a',
  name: 'Studio',
  online: true,
  remoteControlEnabled: true,
  busy: false,
  platform: 'darwin',
  appVersion: '0.20.0',
  lastSeenAt: 1_000,
  transport: 'agent-net',
  path: 'direct',
  rttMs: 10,
  linked: true,
  isSelf: false,
};

const controller: ThreadControllerPort = {
  listDevices: vi.fn(async () => [runner]),
  ensureLink: vi.fn(async () => undefined),
  subscribe: vi.fn(async () => undefined),
  invoke: vi.fn(async () => undefined),
};

describe('reconcileRunnerThreads', () => {
  it('excludes orca worker rows when resolving runner project display names', () => {
    const ctx = createThreadAggregatorContext(controller, () => 10_000);
    reconcileRunnerThreads(ctx, {
      runner,
      status: 'active',
      syncKey: 'dev-a::active',
      sessionRows: [
        {
          id: 'worker-1',
          title: 'Worker · reviewer',
          workingDir: '/tmp/scratch/app',
          orcaRole: 'worker',
          modelGroupRouteName: 'fast-route',
          createdAt: 1_000,
          updatedAt: 1_000,
        },
        {
          id: 'thread-1',
          title: 'Main task',
          workingDir: '/work/real/app',
          createdAt: 2_000,
          updatedAt: 2_000,
        },
      ],
      rawSessionCount: 2,
      activeBySession: new Map(),
      parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
      persistentDirs: [],
      botIdBySession: new Map(),
      fetchedBuddyRows: false,
      myRunnerSyncSeq: 1,
      effectiveLimit: 50,
      hasWiderConcurrentRead: false,
      patchSeqBeforeFetch: 0,
      activitySeqBeforeFetch: 0,
      hadPriorInFlightSync: false,
      reconcileNow: 10_000,
      isSoleRunnerSync: true,
    });

    expect(ctx.cache.get('dev-a::thread-1')?.projectName).toBe('app');
    expect(ctx.cache.get('dev-a::worker-1')?.modelGroupRouteName).toBe('fast-route');
  });
});
