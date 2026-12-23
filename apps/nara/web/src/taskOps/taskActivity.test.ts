import { describe, expect, it, vi } from 'vitest';
import type { ThreadInputProjection, UnifiedThread } from '../types';
import { noteThreadGoal, readBackgroundBlock, readQueueBlock, readTaskActivity } from './taskActivity';

const projection = (patch: Partial<ThreadInputProjection>): ThreadInputProjection => ({
  pendingQueue: [],
  queuePaused: false,
  error: null,
  errorRetryText: null,
  ...patch,
});

const api = (patch: Partial<Parameters<typeof readTaskActivity>[2]> = {}) => ({
  getThreadInputProjection: vi.fn(
    async (): Promise<ThreadInputProjection | null> => projection({}),
  ),
  listBackgroundCommands: vi.fn(async (): Promise<unknown> => ({ tasks: [], pendingContinuations: 0 })),
  listSubagentRuns: vi.fn(async (): Promise<unknown> => ({ supported: true, runs: [] })),
  ...patch,
});

const run = (status: string) => ({ id: 'r', provider: 'claude-code', status, startedAt: 1 });

describe('what shows that an idle-looking task is still alive', () => {
  it('counts queued, unsent and held-back messages', () => {
    expect(readQueueBlock(null)).toBe('unchecked');
    expect(readQueueBlock(projection({}))).toBeNull();
    expect(readQueueBlock(projection({ turnInProgress: true }))).toBe('running');
    expect(readQueueBlock(projection({ pendingQueue: [{}] as never }))).toBe('queued');
    expect(readQueueBlock(projection({ unsentInputs: [{}] as never }))).toBe('queued');
    expect(readQueueBlock(projection({ hasHiddenQueuedInput: true }))).toBe('queued');
  });

  it('tells subagents from other background work', () => {
    expect(readBackgroundBlock({ tasks: [] })).toBeNull();
    expect(readBackgroundBlock({ tasks: [], pendingContinuations: 1 })).toBe('background');
    expect(readBackgroundBlock({ tasks: [{ taskType: 'local_bash' }] })).toBe('background');
    expect(readBackgroundBlock({ tasks: [{ taskType: 'local_agent' }] })).toBe('subagents');
  });

  it('keeps a task with a running subagent and lets a finished one go', async () => {
    const reading = (status: string) =>
      readTaskActivity('d::a', null, api({ listSubagentRuns: async () => ({ runs: [run(status)] }) }));
    await expect(reading('running')).resolves.toBe('subagents');
    await expect(reading('completed')).resolves.toBeNull();
  });

  it('reads older subagents before calling a task idle', async () => {
    const pages = (last: string) =>
      vi.fn(async (_id: string, page: { cursor?: string }) =>
        page.cursor
          ? { runs: [run(last)] }
          : { runs: [run('completed')], nextCursor: 'older' },
      );
    const reading = (listSubagentRuns: ReturnType<typeof pages>) =>
      readTaskActivity('d::a', null, api({ listSubagentRuns }));
    await expect(reading(pages('running'))).resolves.toBe('subagents');
    await expect(reading(pages('completed'))).resolves.toBeNull();
    const endless = api({
      listSubagentRuns: async () => ({ runs: [run('completed')], nextCursor: 'older' }),
    });
    await expect(readTaskActivity('d::a', null, endless)).resolves.toBe('unchecked');
  });

  it('looks at the workers of a lead too', async () => {
    const lead = { orcaWorkers: [{ id: 'd::w' }] } as unknown as UnifiedThread;
    const reads = api({
      listBackgroundCommands: async (id) => ({ tasks: id === 'd::w' ? [{ taskType: 'local_bash' }] : [] }),
    });
    await expect(readTaskActivity('d::lead', lead, reads)).resolves.toBe('background');
    await expect(readTaskActivity('d::lead', null, reads)).resolves.toBeNull();
  });

  it('keeps a task it failed to read, but not one on a device without the channel', async () => {
    const failing = (error: unknown) =>
      readTaskActivity('d::a', null, api({ listBackgroundCommands: () => Promise.reject(error) }));
    await expect(failing(new Error('timed out'))).resolves.toBe('unchecked');
    await expect(failing({ code: 'CHANNEL_NOT_ALLOWED' })).resolves.toBeNull();
    await expect(
      readTaskActivity('d::a', null, api({ getThreadInputProjection: async () => null })),
    ).resolves.toBe('unchecked');
  });

  it('remembers an open goal without asking the device, which would resume it', async () => {
    noteThreadGoal('d::goal', { status: 'active' });
    const reads = api();
    await expect(readTaskActivity('d::goal', null, reads)).resolves.toBe('goal');
    expect(reads.listBackgroundCommands).not.toHaveBeenCalled();
    noteThreadGoal('d::goal', { status: 'complete' });
    await expect(readTaskActivity('d::goal', null, reads)).resolves.toBeNull();
  });
});
