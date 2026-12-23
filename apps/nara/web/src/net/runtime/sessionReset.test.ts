import { describe, expect, it, vi } from 'vitest';
import type { BrowserRuntimeContext } from './context';
import { clearThreadContext } from './sessionReset';

function setup(invoke: (channel: string) => Promise<unknown>) {
  const calls: Array<[string, unknown[]]> = [];
  const runtime = {
    runOrProxy: (_op: string, _args: unknown[], run: () => Promise<unknown>) => run(),
    requireThreadKey: () => ({ executorId: 'dev', sessionId: 's1' }),
    controller: {
      invoke: vi.fn(async (_device: string, channel: string, args: unknown[]) => {
        calls.push([channel, args]);
        return invoke(channel);
      }),
    },
    liveThreads: { applyInputProjection: vi.fn(() => null) },
    emit: vi.fn(),
  } as unknown as BrowserRuntimeContext;
  return { calls, runtime };
}

describe('clearThreadContext', () => {
  it('ends the running agent session after the records, or it would still remember everything', async () => {
    const { calls, runtime } = setup(async () => null);
    await clearThreadContext(runtime, 'dev::s1');
    expect(calls).toEqual([
      ['maker:input:clear-session', ['s1']],
      ['maker:close-session', ['s1', { preserveWorkspace: true }]],
    ]);
  });

  it('keeps the agent session when the records could not be cleared', async () => {
    const { calls, runtime } = setup(async () => {
      throw new Error('refused');
    });
    await expect(clearThreadContext(runtime, 'dev::s1')).rejects.toThrow('refused');
    expect(calls).toHaveLength(1);
  });

  it('never reports success while the agent session could not be ended', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { calls, runtime } = setup(async (channel) => {
      if (channel === 'maker:close-session') throw new Error('offline at /private/path');
      return null;
    });
    await expect(clearThreadContext(runtime, 'dev::s1')).rejects.toThrow();
    expect(calls.filter(([channel]) => channel === 'maker:close-session')).toHaveLength(2);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).toContain('clear_session');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    warn.mockRestore();
  });
});
