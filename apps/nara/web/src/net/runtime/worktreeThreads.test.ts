import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateThreadPayload } from '../../types';
import type { BrowserRuntimeContext } from './context';
import { createWorktreeThread } from './worktreeThreads';

const CREATE = 'maker:session:create-and-enqueue';

const payload: CreateThreadPayload = {
  executorId: 'dev-1',
  sessionId: 'sess-1',
  workingDir: '/repo',
  prompt: 'fix the build',
  clientId: 'client-1',
  agentKind: 'claude-code',
  model: 'claude-opus-5-6',
  worktree: { baseRepo: '/repo', sourceBranch: 'main' },
};

function codedError(message: string, code?: string) {
  return Object.assign(new Error(message), code ? { code } : {});
}

function setup(invoke: (channel: string, args: unknown[]) => Promise<unknown>) {
  const calls: Array<{ channel: string; args: unknown[] }> = [];
  const wasMessageAccepted = vi.fn(async () => false);
  const runtime = {
    controller: {
      invoke: vi.fn(
        async (
          _deviceId: string,
          channel: string,
          args: unknown[],
          opts?: { beforeDispatch?: () => void },
        ) => {
          opts?.beforeDispatch?.();
          calls.push({ channel, args });
          return invoke(channel, args);
        },
      ),
      subscribe: vi.fn(async () => undefined),
    },
    scopeGeneration: 1,
    wasMessageAccepted,
    confirmedThreadSubscriptions: new Set<string>(),
    creationOnlySubscriptions: new Set<string>(),
    tabHub: { isThreadSubscribed: () => false },
    liveThreads: { applyInputProjection: vi.fn(() => null) },
    emit: vi.fn(),
  } as unknown as BrowserRuntimeContext;
  const assertNotStopped = vi.fn();
  const run = (override: Partial<CreateThreadPayload> = {}) =>
    createWorktreeThread(
      runtime,
      { ...payload, ...override },
      { executorId: 'dev-1', sessionId: 'sess-1', workingDir: '/repo', assertNotStopped },
    );
  return { calls, run, wasMessageAccepted, assertNotStopped };
}

describe('createWorktreeThread', () => {
  beforeEach(() => vi.clearAllMocks());

  it('creates the session and its first message in one request', async () => {
    const { calls, run } = setup(async () => ({ sessionId: 'sess-1', status: 'active' }));

    const result = await run({ planMode: true });

    expect(result).toMatchObject({ sessionId: 'sess-1', workspace: 'worktree' });
    expect(calls.filter((call) => call.channel === CREATE)).toHaveLength(1);
    expect(calls[0]?.args[0]).toMatchObject({
      id: 'sess-1',
      planMode: true,
      worktree: { workingDir: '/repo', baseRepo: '/repo', sourceBranch: 'main' },
      firstMessage: { clientId: 'client-1', text: 'fix the build', createOpts: { planMode: true } },
    });
  });

  it('repeats a failed request with the same session and message ids', async () => {
    let attempt = 0;
    const { calls, run } = setup(async () => {
      attempt += 1;
      if (attempt === 1) throw codedError('connection lost');
      return { sessionId: 'sess-1', status: 'active' };
    });

    await expect(run()).rejects.toThrow('connection lost');
    await run();

    const ids = calls.map(({ args }) => {
      const request = args[0] as { id: string; firstMessage: { clientId: string } };
      return [request.id, request.firstMessage.clientId];
    });
    expect(ids).toEqual([
      ['sess-1', 'client-1'],
      ['sess-1', 'client-1'],
    ]);
  });

  it('reports that the device ran the task in the folder itself', async () => {
    const { run } = setup(async () => ({ status: 'active', worktreeFallbackToBaseDir: true }));
    expect((await run()).workspace).toBe('folder');
  });

  it('treats a timed out request as created only when the device has the message', async () => {
    const timedOut = async () => {
      throw codedError('timed out', 'INVOKE_TIMEOUT');
    };
    const accepted = setup(timedOut);
    accepted.wasMessageAccepted.mockResolvedValue(true);
    expect((await accepted.run()).sessionId).toBe('sess-1');

    const lost = setup(timedOut);
    await expect(lost.run()).rejects.toThrow('timed out');
  });

  it('refuses to continue a task the device already archived', async () => {
    const { run } = setup(async () => ({ status: 'archived' }));
    await expect(run()).rejects.toMatchObject({ code: 'WORKTREE_THREAD_GONE' });
  });

  it('sends nothing when the task was stopped before the request left', async () => {
    const { calls, run, assertNotStopped } = setup(async () => ({ status: 'active' }));
    assertNotStopped.mockImplementation(() => {
      throw new Error('stopped');
    });
    await expect(run()).rejects.toThrow('stopped');
    expect(calls).toEqual([]);
  });

  it('withdraws the first message when the task was stopped while being created', async () => {
    const { calls, run, assertNotStopped } = setup(async () => ({ status: 'active' }));
    assertNotStopped.mockImplementationOnce(() => undefined).mockImplementationOnce(() => {
      throw new Error('stopped');
    });
    await expect(run()).rejects.toThrow('stopped');
    expect(calls.map((call) => call.channel)).toEqual([
      CREATE,
      'maker:input:remove',
      'maker:input:stop',
    ]);
  });

  it('asks for a first message instead of creating an empty worktree', async () => {
    const { calls, run } = setup(async () => ({ status: 'active' }));
    await expect(run({ prompt: '  ' })).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('turns plan mode off again once the first message is accepted, as it covers that message only', async () => {
    const { calls, run } = setup(async () => ({ status: 'created' }));
    await run({ planMode: true });
    expect(calls.at(-1)).toEqual({ channel: 'maker:set-plan-mode', args: ['sess-1', false] });
  });

  it('leaves plan mode alone for an ordinary task', async () => {
    const { calls, run } = setup(async () => ({ status: 'created' }));
    await run();
    expect(calls.map((call) => call.channel)).toEqual([CREATE]);
  });
});
