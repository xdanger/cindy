import { describe, expect, it, vi } from 'vitest';
import type { BrowserRuntimeContext } from './context';
import { commitRewind } from './rewind';

function setup() {
  const runtime = {
    runOrProxy: vi.fn((_op: string, _args: unknown[], run: () => Promise<void>) => run()),
    requireThreadKey: () => ({ executorId: 'dev', sessionId: 's1' }),
    controller: { invoke: vi.fn(async () => ({ ok: true })) },
    applyRemotePushToLocalCache: vi.fn(),
    emit: vi.fn(),
  };
  return { runtime, context: runtime as unknown as BrowserRuntimeContext };
}

describe('commitRewind', () => {
  it('announces the removal itself when the host does not', async () => {
    const { runtime, context } = setup();
    await commitRewind(context, 'dev::s1', 'u2', { requireLatestUser: true }, ['u2', 'a2']);
    expect(runtime.controller.invoke).toHaveBeenCalledWith('dev', 'maker:rewind:commit', [
      's1',
      'u2',
      { requireLatestUser: true },
    ], { timeoutMs: 120_000 });
    expect(runtime.applyRemotePushToLocalCache).toHaveBeenCalledOnce();
    expect(runtime.emit).toHaveBeenCalledWith({
      type: 'remote-push',
      data: {
        deviceId: 'dev',
        channel: 'local-db:messages:deleted',
        payload: { sessionId: 's1', clientId: 'u2', clientIds: ['u2', 'a2'] },
      },
    });
  });

  it('leaves a normal rewind to the host broadcast, and removes nothing on failure', async () => {
    const { runtime, context } = setup();
    await commitRewind(context, 'dev::s1', 'u2', { stopIfRunning: true });
    runtime.controller.invoke.mockRejectedValueOnce(new Error('x'));
    await expect(commitRewind(context, 'dev::s1', 'u2', { requireLatestUser: true })).rejects.toThrow('x');
    expect(runtime.emit).not.toHaveBeenCalled();
  });
});
