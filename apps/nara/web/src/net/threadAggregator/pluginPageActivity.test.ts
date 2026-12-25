import { describe, expect, it, vi } from 'vitest';
import type { RunnerDevice, UnifiedThread } from '../../types';
import { parseHostProjectAliases } from '../projectNaming';
import { decodeRemotePush } from '../remoteEvents';
import { hydrateFromCache, markExecutorOnline } from './hydration';
import { applyRemotePush } from './remotePush';
import { reconcileRunnerThreads } from './runnerProjection';
import { createThreadAggregatorContext, getCachedSnapshot, syncCachedEntitiesOnlineState } from './state';
import type { ThreadAggregatorContext, ThreadControllerPort } from './types';
import { SessionModelFieldRevisions } from '../../threadSessionStore';

const KEY = 'dev-a::page';
const runner = {
  deviceId: 'dev-a',
  name: 'Studio',
  online: true,
  remoteControlEnabled: true,
  platform: 'darwin',
} as RunnerDevice;
const controller = {
  listDevices: vi.fn(async () => [runner]),
  ensureLink: vi.fn(async () => undefined),
  subscribe: vi.fn(async () => undefined),
  invoke: vi.fn(async () => undefined),
} as ThreadControllerPort;

let seq = 0;

function sync(
  ctx: ThreadAggregatorContext,
  phase: unknown,
  opts: { patchSeqBeforeFetch?: number; executorOnline?: boolean; presenceInvalidated?: boolean } = {},
): UnifiedThread | undefined {
  reconcileRunnerThreads(ctx, {
    runner,
    status: 'active',
    syncKey: 'dev-a::active',
    sessionRows: [
      {
        id: 'page',
        title: 'Release Radar',
        source: 'plugin-page',
        createdAt: 1_000,
        updatedAt: 1_000,
        ...(phase === undefined ? {} : { pluginPageActivityPhase: phase }),
      },
    ],
    rawSessionCount: 1,
    activeBySession: new Map(),
    activeFetchOk: true,
    parsedAliases: parseHostProjectAliases({ platform: 'darwin', aliases: [] }),
    persistentDirs: [],
    botIdBySession: new Map(),
    fetchedBuddyRows: false,
    myRunnerSyncSeq: ++seq,
    effectiveLimit: 50,
    hasWiderConcurrentRead: false,
    patchSeqBeforeFetch: opts.patchSeqBeforeFetch ?? ctx.patchPushSeq,
    activitySeqBeforeFetch: ctx.activityPushSeq,
    hadPriorInFlightSync: false,
    reconcileNow: 10_000,
    isSoleRunnerSync: true,
    executorOnline: opts.executorOnline,
    presenceInvalidated: opts.presenceInvalidated,
  });
  return ctx.cache.get(KEY);
}

function patch(ctx: ThreadAggregatorContext, fields: Record<string, unknown>): boolean {
  return applyRemotePush(
    ctx,
    decodeRemotePush('dev-a', 'local-db:sessions:patched', { sessionId: 'page', patch: fields })!,
  );
}

const newContext = () => createThreadAggregatorContext(controller, () => 10_000);
const phaseOf = (ctx: ThreadAggregatorContext) => ctx.cache.get(KEY)?.pluginPageActivityPhase;

describe('plugin page phase in the thread aggregator', () => {
  it('reads the phase from rows and patches, and idle clears it', () => {
    const ctx = newContext();
    expect(sync(ctx, 'running')?.pluginPageActivityPhase).toBe('running');
    expect(patch(ctx, { pluginPageActivityPhase: 'needs-interaction' })).toBe(true);
    expect(phaseOf(ctx)).toBe('needs-interaction');
    expect(patch(ctx, { pluginPageActivityPhase: 'needs-interaction' })).toBe(false);
    patch(ctx, { pluginPageActivityPhase: 'idle' });
    expect(phaseOf(ctx)).toBe('idle');
  });

  it('ignores missing and unknown phases in patches', () => {
    const ctx = newContext();
    expect(sync(ctx, undefined)).not.toHaveProperty('pluginPageActivityPhase');
    sync(ctx, 'running');
    patch(ctx, { title: 'Renamed' });
    patch(ctx, { pluginPageActivityPhase: 'paused' });
    expect(phaseOf(ctx)).toBe('running');
  });

  it('keeps a newer patch over a row fetched before it, then trusts the next row', () => {
    const ctx = newContext();
    sync(ctx, 'running');
    const patchSeqBeforeFetch = ctx.patchPushSeq;
    patch(ctx, { pluginPageActivityPhase: 'idle' });
    expect(sync(ctx, 'running', { patchSeqBeforeFetch })?.pluginPageActivityPhase).toBe('idle');
    expect(sync(ctx, 'completed')?.pluginPageActivityPhase).toBe('completed');
  });

  it('forgets running while the device is offline and restores it from the next row', () => {
    const ctx = newContext();
    sync(ctx, 'running');
    markExecutorOnline(ctx, 'dev-a', false);
    expect(phaseOf(ctx)).toBeUndefined();
    markExecutorOnline(ctx, 'dev-a', true);
    expect(phaseOf(ctx)).toBeUndefined();
    expect(sync(ctx, 'running')?.pluginPageActivityPhase).toBe('running');

    syncCachedEntitiesOnlineState(ctx, new Map([['dev-a', { ...runner, online: false }]]), () => false);
    expect(phaseOf(ctx)).toBeUndefined();
    expect(sync(ctx, 'running', { executorOnline: false })?.pluginPageActivityPhase).toBeUndefined();
    expect(sync(ctx, 'running', { presenceInvalidated: true })?.pluginPageActivityPhase).toBeUndefined();
    expect(sync(ctx, 'needs-interaction', { executorOnline: false })?.pluginPageActivityPhase).toBe(
      'needs-interaction',
    );
  });

  it('does not restore a phase from the persisted list', () => {
    const source = newContext();
    const persisted = sync(source, 'needs-interaction')!;
    const ctx = newContext();
    hydrateFromCache(ctx, { threads: [persisted] });
    expect(ctx.cache.get(KEY)).toMatchObject({ needsYou: false, running: false });
    expect(phaseOf(ctx)).toBeUndefined();
  });

  it('clones the cached thread on session-patched so React state keeps its old reference', () => {
    const ctx = newContext();
    sync(ctx, 'idle');
    const [reactSnapshot] = getCachedSnapshot(ctx, 'active');
    const prevTitle = reactSnapshot?.title;
    const prevUpdatedAt = reactSnapshot?.updatedAt;
    expect(reactSnapshot?.pluginPageActivityPhase).toBe('idle');

    const nextUpdatedAt = (prevUpdatedAt ?? 0) + 5_000;
    expect(
      patch(ctx, {
        title: 'Updated Page',
        lastActivityAt: new Date(nextUpdatedAt).toISOString(),
        pluginPageActivityPhase: 'running',
      }),
    ).toBe(true);
    expect(phaseOf(ctx)).toBe('running');
    expect(ctx.cache.get(KEY)?.title).toBe('Updated Page');
    expect(ctx.cache.get(KEY)?.updatedAt).toBe(nextUpdatedAt);
    expect(reactSnapshot?.title).toBe(prevTitle);
    expect(reactSnapshot?.updatedAt).toBe(prevUpdatedAt);
    expect(reactSnapshot?.pluginPageActivityPhase).toBe('idle');

    const revisions = new SessionModelFieldRevisions();
    const next = revisions.preparePatch(
      KEY,
      { pluginPageActivityPhase: 'running' },
      { authoritative: true },
    )!(reactSnapshot!);
    expect(next).not.toBe(reactSnapshot);
    expect(next.pluginPageActivityPhase).toBe('running');
  });
});
