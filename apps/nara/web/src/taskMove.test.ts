import { describe, expect, it, vi } from 'vitest';
import { BrowserThreadAggregator } from './net/threads';
import { parseThreadTaskMove } from './taskMoveRecord';
import { parseTaskMoveDivider, resolveTaskMoveFence } from './taskMove';
import { buildTranscriptItems } from './transcriptModel';
import type { RunnerDevice } from './types';

const studio = { deviceId: 'dev-studio', name: 'Studio' };

describe('parseThreadTaskMove', () => {
  it('reads both fence states from the session record', () => {
    expect(
      parseThreadTaskMove({ state: 'moved', deviceId: ' dev-studio ', deviceName: 'Studio', sessionId: 's-2' }),
    ).toEqual({ state: 'moved', deviceId: 'dev-studio', deviceName: 'Studio', sessionId: 's-2' });
    expect(parseThreadTaskMove({ state: 'moving', deviceId: 'dev-studio', sessionId: 's-2' })).toEqual({
      state: 'moving',
      deviceId: 'dev-studio',
      deviceName: null,
      sessionId: 's-2',
    });
  });

  it('treats a cleared, failed or malformed move as no fence', () => {
    expect(parseThreadTaskMove(null)).toBeNull();
    expect(parseThreadTaskMove(undefined)).toBeNull();
    expect(parseThreadTaskMove({ state: 'failed', deviceId: 'dev-studio', sessionId: 's-2' })).toBeNull();
    expect(parseThreadTaskMove({ state: 'moved', deviceId: ' ', sessionId: 's-2' })).toBeNull();
    expect(parseThreadTaskMove({ state: 'moved', deviceId: 'dev-studio' })).toBeNull();
    expect(parseThreadTaskMove('moved')).toBeNull();
  });
});

describe('resolveTaskMoveFence', () => {
  it('leaves a task without a move writable, including the destination copy', () => {
    expect(resolveTaskMoveFence(null, [studio])).toBeNull();
    expect(resolveTaskMoveFence(undefined, [studio])).toBeNull();
  });

  it('makes a moved task read-only with a link to the destination thread', () => {
    expect(
      resolveTaskMoveFence(
        { state: 'moved', deviceId: 'dev-studio', deviceName: 'Studio Mac', sessionId: 's-2' },
        [studio],
      ),
    ).toEqual({ state: 'moved', deviceName: 'Studio Mac', destinationThreadKey: 'dev-studio::s-2' });
  });

  it('falls back to the known device name when the host sent none', () => {
    expect(
      resolveTaskMoveFence({ state: 'moved', deviceId: 'dev-studio', deviceName: null, sessionId: 's-2' }, [studio])
        ?.deviceName,
    ).toBe('Studio');
  });

  it('keeps a moved task read-only without a link when the destination is unknown here', () => {
    expect(
      resolveTaskMoveFence({ state: 'moved', deviceId: 'dev-other', deviceName: null, sessionId: 's-2' }, [studio]),
    ).toEqual({ state: 'moved', deviceName: null, destinationThreadKey: null });
  });

  it('makes a task in the middle of a move read-only with no link yet', () => {
    expect(
      resolveTaskMoveFence({ state: 'moving', deviceId: 'dev-studio', deviceName: 'Studio', sessionId: 's-2' }, [
        studio,
      ]),
    ).toEqual({ state: 'moving', deviceName: 'Studio', destinationThreadKey: null });
  });
});

describe('parseTaskMoveDivider', () => {
  it('reads both computers and a model the task could not keep', () => {
    expect(
      parseTaskMoveDivider({
        taskMove: { direction: 'in', from: 'Laptop', to: 'Studio', model: { from: 'opus', to: 'sonnet' } },
      }),
    ).toEqual({ from: 'Laptop', to: 'Studio', model: { from: 'opus', to: 'sonnet' } });
  });

  it('drops blank names and a half model note', () => {
    expect(parseTaskMoveDivider({ taskMove: { from: ' ', to: 'Studio', model: { from: 'opus' } } })).toEqual({
      from: null,
      to: 'Studio',
      model: null,
    });
  });

  it('ignores messages without move metadata', () => {
    expect(parseTaskMoveDivider(null)).toBeNull();
    expect(parseTaskMoveDivider({ turnCompleted: true })).toBeNull();
    expect(parseTaskMoveDivider({ taskMove: 'out' })).toBeNull();
  });
});

describe('transcript task move divider', () => {
  it('renders the host divider row instead of dropping the empty assistant message', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'Build it' },
      { id: 'a1', role: 'assistant', content: 'Done' },
      {
        id: 'move',
        role: 'assistant',
        content: '',
        agentMeta: { taskMove: { direction: 'out', from: 'Laptop', to: 'Studio' } },
      },
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user', 'assistant', 'task_move']);
    expect(items[2]).toEqual({
      kind: 'task_move',
      key: 'move',
      divider: { from: 'Laptop', to: 'Studio', model: null },
    });
  });

  it('keeps user messages carrying stray move metadata as user rows', () => {
    const items = buildTranscriptItems([
      { id: 'u1', role: 'user', content: 'hi', agentMeta: { taskMove: { from: 'A', to: 'B' } } },
    ]);
    expect(items.map((item) => item.kind)).toEqual(['user']);
  });
});

describe('thread sync task move fence', () => {
  it('reads the fence from the session list and follows live patches until it clears', async () => {
    const runners: RunnerDevice[] = [
      {
        deviceId: 'dev-1',
        name: 'Laptop',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '0.20.0',
        lastSeenAt: 10_000,
        transport: 'agent-net',
        path: 'p2p-direct',
        rttMs: 12,
        linked: true,
        isSelf: false,
      },
    ];
    const controller = {
      listDevices: vi.fn(async () => runners),
      ensureLink: vi.fn(async () => undefined),
      subscribe: vi.fn(async () => undefined),
      invoke: vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'local-db:sessions:list') {
          return [
            {
              id: 's-1',
              title: 'Moving',
              updatedAt: 5_000,
              createdAt: 4_000,
              taskMove: { state: 'moving', deviceId: 'dev-2', deviceName: 'Studio', sessionId: 's-2' },
            },
            { id: 's-3', title: 'Stays', updatedAt: 5_100, createdAt: 4_100 },
          ];
        }
        return [];
      }),
    };
    const agg = new BrowserThreadAggregator(controller);
    const res = await agg.syncAll('active', 80);
    expect(res.threads.find((t) => t.sessionId === 's-1')?.taskMove).toEqual({
      state: 'moving',
      deviceId: 'dev-2',
      deviceName: 'Studio',
      sessionId: 's-2',
    });
    expect(res.threads.find((t) => t.sessionId === 's-3')?.taskMove).toBeNull();

    expect(
      agg.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 's-1',
        patch: { taskMove: { state: 'moved', deviceId: 'dev-2', deviceName: 'Studio', sessionId: 's-2' } },
      }),
    ).toBe(true);
    expect(agg.getCachedThread('dev-1::s-1')?.taskMove?.state).toBe('moved');

    agg.applyRemotePush('dev-1', 'local-db:sessions:patched', { sessionId: 's-1', patch: { taskMove: null } });
    expect(agg.getCachedThread('dev-1::s-1')?.taskMove).toBeNull();
  });
});
