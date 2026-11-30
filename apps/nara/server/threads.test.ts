// Basis: Amp-style flat thread list merges threads across runners without grouping or filtering by runner.
// Coverage gap: verifies cross-runner flattening, reverse chronological sort (ignoring pinned), live Needs You / Running updates, and offline executor preservation.
// Minimal failing input: two online runners returning interleaved timestamps (including an older pinned session) where one runner later goes offline.
// Tier: unit
import { describe, expect, it } from 'vitest';
import type { RunnerDevice } from './controller.ts';
import {
  collapseWorktreeDir,
  extractProjectName,
  makeThreadKey,
  parseThreadKey,
  ThreadAggregator,
  type ThreadControllerPort,
} from './threads.ts';

function makeRunner(overrides: Partial<RunnerDevice> & { deviceId: string; name: string }): RunnerDevice {
  return {
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '1.0.0',
    lastSeenAt: 1000,
    transport: 'agent-net',
    path: 'direct',
    rttMs: 12,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

describe('ThreadAggregator', () => {
  it('merges threads from multiple runners into one flat reverse-chronological list', async () => {
    let runners: RunnerDevice[] = [
      makeRunner({ deviceId: 'dev-a', name: 'Siena' }),
      makeRunner({ deviceId: 'dev-b', name: 'Lucca' }),
    ];

    const port: ThreadControllerPort = {
      listDevices: async () => runners,
      ensureLink: async () => ({}),
      subscribe: async () => undefined,
      invoke: async <T = unknown>(deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          if (deviceId === 'dev-a') {
            return [
              { id: 's1', title: 'Older Siena task', updatedAt: 100, pinned: false, workingDir: '/repo/cindy' },
              { id: 's2', title: 'Pinned Siena task', updatedAt: 50, pinned: true, summary: 'Waiting on review' },
            ] as T;
          }
          return [
            { id: 's3', title: 'Newest Lucca task', updatedAt: 200, pinned: false, lastMessagePreview: 'Done!' },
          ] as T;
        }
        if (channel === 'maker:list-active') {
          if (deviceId === 'dev-b') {
            return [{ sessionId: 's3', isTurnRunning: true, hasPendingInteraction: true }] as T;
          }
          return [] as T;
        }
        return [] as T;
      },
    };

    const agg = new ThreadAggregator(port);
    const result = await agg.syncAll();

    // Strictly newest-first across both runners (no runner grouping, pinned does not jump ahead of newer threads)
    expect(result.threads.map((t) => [t.executorName, t.title])).toEqual([
      ['Lucca', 'Newest Lucca task'],
      ['Siena', 'Older Siena task'],
      ['Siena', 'Pinned Siena task'],
    ]);
    expect(result.counts).toEqual({ total: 3, running: 1, needsYou: 1 });
    expect(result.threads[0]?.preview).toBe('Done!');

    // Live interaction push flips Needs You on another thread without reloading
    const changed = agg.applyRemotePush('dev-a', 'maker:interaction-request', {
      sessionId: 's1',
      request: { requestId: 'req-1' },
    });
    expect(changed).toBe(true);
    expect(agg.getCachedSnapshot().find((t) => t.sessionId === 's1')?.needsYou).toBe(true);

    // Dismissing interaction clears Needs You
    agg.applyRemotePush('dev-a', 'maker:interaction-dismissed', { requestId: 'req-1' });
    expect(agg.getCachedSnapshot().find((t) => t.sessionId === 's1')?.needsYou).toBe(false);

    // When a runner goes offline, its cached threads remain in the flat list with executorOnline=false
    runners = [
      makeRunner({ deviceId: 'dev-a', name: 'Siena' }),
      makeRunner({ deviceId: 'dev-b', name: 'Lucca', online: false }),
    ];
    const afterOffline = await agg.syncAll();
    const luccaThread = afterOffline.threads.find((t) => t.id === makeThreadKey('dev-b', 's3'));
    expect(luccaThread).toBeDefined();
    expect(luccaThread?.executorOnline).toBe(false);
    expect(luccaThread?.running).toBe(false);
  });

  it('roundtrips composite thread keys safely', () => {
    const key = makeThreadKey('dev-123', 'sess-abc');
    expect(parseThreadKey(key)).toEqual({ executorId: 'dev-123', sessionId: 'sess-abc' });
    expect(parseThreadKey('invalid')).toBeNull();
  });

  it('collapses git worktree paths to canonical project directory and name', () => {
    expect(collapseWorktreeDir('/Users/alice/work/cindy/.worktrees/project-nara')).toBe(
      '/Users/alice/work/cindy',
    );
    expect(collapseWorktreeDir('/Users/alice/work/cindy/.cindy-worktrees/serene-lovelace')).toBe(
      '/Users/alice/work/cindy',
    );
    expect(collapseWorktreeDir('/Users/alice/work/cindy/.claude/worktrees/fix-1')).toBe(
      '/Users/alice/work/cindy',
    );
    expect(collapseWorktreeDir('/Users/alice/work/cindy/')).toBe('/Users/alice/work/cindy');
    expect(extractProjectName('/Users/alice/work/cindy')).toBe('cindy');
    expect(extractProjectName(null)).toBeNull();
  });

  it('recognizes SessionActivityPhase needs-interaction and attention flags in syncAll and activity pushes', async () => {
    const port: ThreadControllerPort = {
      listDevices: async () => [makeRunner({ deviceId: 'dev-a', name: 'Siena' })],
      ensureLink: async () => ({}),
      subscribe: async () => undefined,
      invoke: async <T = unknown>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's1', title: 'Waiting task', updatedAt: 200 },
            { id: 's2', title: 'Attention task', updatedAt: 100 },
          ] as T;
        }
        if (channel === 'maker:list-active') {
          return [
            { sessionId: 's1', activityPhase: 'needs-interaction', activityAttention: false },
            { sessionId: 's2', activityPhase: 'running', activityAttention: true },
          ] as T;
        }
        return [] as T;
      },
    };

    const agg = new ThreadAggregator(port);
    const res = await agg.syncAll();
    expect(res.counts.needsYou).toBe(2);
    expect(res.threads.find((t) => t.sessionId === 's1')?.needsYou).toBe(true);
    expect(res.threads.find((t) => t.sessionId === 's1')?.waitingOn).toBe('user');
    expect(res.threads.find((t) => t.sessionId === 's2')?.needsYou).toBe(true);

    // Activity push transitioning back to running without attention clears needsYou
    agg.applyRemotePush('dev-a', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'running',
      attention: false,
      compactDetail: 'Running tool',
    });
    const s1Running = agg.getCachedThread(makeThreadKey('dev-a', 's1'));
    expect(s1Running?.running).toBe(true);
    expect(s1Running?.needsYou).toBe(false);
    expect(s1Running?.waitingOn).toBe('none');

    // Activity push with phase='needs-interaction' sets needsYou again without advancing updatedAt
    agg.applyRemotePush('dev-a', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'needs-interaction',
      attention: true,
      compactDetail: 'Needs approval',
    });
    const s1Waiting = agg.getCachedThread(makeThreadKey('dev-a', 's1'));
    expect(s1Waiting?.running).toBe(false);
    expect(s1Waiting?.needsYou).toBe(true);
    expect(s1Waiting?.waitingOn).toBe('user');
    expect(s1Waiting?.updatedAt).toBe(200);

    // Replayed terminal clear and message pushes on s2 must not reorder it ahead of s1
    agg.applyRemotePush('dev-a', 'local-db:sessions:activity', {
      sessionId: 's2',
      phase: 'completed',
      attention: false,
      compactDetail: '',
    });
    expect(
      agg.applyRemotePush('dev-a', 'local-db:messages:created', {
        sessionId: 's2',
        message: { role: 'thinking', content: 'Internal thought', createdAt: 500 },
      }),
    ).toBe(false);
    expect(
      agg.applyRemotePush('dev-a', 'local-db:messages:created', {
        sessionId: 's2',
        message: { role: 'assistant', content: 'Running check...', createdAt: 600 },
      }),
    ).toBe(true);
    expect(agg.getCachedThread(makeThreadKey('dev-a', 's2'))?.preview).toBe('Running check...');
    expect(agg.getCachedThread(makeThreadKey('dev-a', 's2'))?.updatedAt).toBe(100);
    expect(agg.getCachedSnapshot().map((t) => t.sessionId)).toEqual(['s1', 's2']);

    // Host activity patch advances updatedAt and reorders s2 ahead of s1
    expect(
      agg.applyRemotePush('dev-a', 'local-db:sessions:patched', {
        sessionId: 's2',
        patch: { lastActivityAt: new Date(700).toISOString() },
      }),
    ).toBe(true);
    expect(agg.getCachedSnapshot().map((t) => t.sessionId)).toEqual(['s2', 's1']);
  });
});
