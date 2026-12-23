import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseFeatureTabFromId } from '../threadTabs';
import {
  mergeSubagentRuns,
  parseSubagentRun,
  parseSubagentTabId,
  parseWorkflowProgress,
  subagentStepTarget,
  subagentTab,
  type SubagentRun,
} from './subagentModel';
import {
  clearSubagentUnsupportedCache,
  SUBAGENT_POLL_MS,
  SUBAGENT_REFRESH_DEBOUNCE_MS,
  SubagentRunsStore,
} from './subagentStore';
import { splitLatestRuns } from './SubagentsIndicator';
import { readTranscriptForward } from './useSubagentRun';
import { visibleWorkflowAgents } from './WorkflowCard';

const run = (id: string, patch: Partial<SubagentRun> = {}): SubagentRun =>
  parseSubagentRun({
    id,
    provider: 'claude-code',
    status: 'completed',
    startedAt: 1,
    updatedAt: 1,
    capabilities: { viewFullTranscript: true },
    ...patch,
  })!;

describe('subagent runs', () => {
  it('rejects runs it cannot identify and never exposes control', () => {
    expect(parseSubagentRun({ id: 'a', provider: 'nope', status: 'running' })).toBeNull();
    expect(run('a', { capabilities: { stop: true } as SubagentRun['capabilities'] }).capabilities.stop).toBe(false);
  });

  it('does not let a late page overwrite newer state', () => {
    const merged = mergeSubagentRuns([run('a', { updatedAt: 9 })], [run('a', { status: 'running', updatedAt: 3 })]);
    expect(merged[0]!.status).toBe('completed');
  });

  it('keeps live runs and the latest two in view', () => {
    const list = [run('r', { status: 'running' }), run('a'), run('b'), run('c')];
    const { latest, earlier } = splitLatestRuns(list);
    expect(latest.map((item) => item.id)).toEqual(['r', 'a', 'b']);
    expect(earlier.map((item) => item.id)).toEqual(['c']);
  });

  it('round-trips a run through its shareable tab id', () => {
    const tab = subagentTab(run('run:with:colons'));
    expect(parseSubagentTabId(tab.id)).toEqual({ provider: 'claude-code', runId: 'run:with:colons' });
    expect(parseFeatureTabFromId(tab.id)?.kind).toBe('subagent');
    expect(parseFeatureTabFromId('subagent')).toBeNull();
    expect(parseSubagentTabId('subagent:other:1')).toBeNull();
  });

  it('names a step by its target', () => {
    expect(subagentStepTarget('{"file_path":"/a/b/c/d.ts"}')).toBe('c/d.ts');
    expect(subagentStepTarget('{"pattern":"x"}')).toBe('x');
    expect(subagentStepTarget('not json')).toBe('');
  });
});

describe('workflow progress', () => {
  it('groups agents by phase and folds all but live and recent ones', () => {
    const agents = ['done', 'done', 'done', 'running', 'queued'].map((state, index) => ({
      label: `${index}`,
      state,
      phaseIndex: 0,
    }));
    const progress = parseWorkflowProgress({ runId: 'w', status: 'running', phases: [{ index: 0, title: 'p' }], agents })!;
    expect([progress.settled, progress.total]).toEqual([3, 5]);
    expect(visibleWorkflowAgents(progress.phases[0]!.agents).map((agent) => agent.label)).toEqual(['1', '2', '3']);
  });
});

describe('transcript reading', () => {
  it('follows pages to the tail and resumes from there', async () => {
    const pages: Record<string, unknown> = {
      start: { entries: [{ id: 'a', sequence: 1, role: 'subagent', content: '1' }], nextCursor: '1' },
      '1': { entries: [{ id: 'b', sequence: 2, role: 'subagent', content: '2' }], nextCursor: null, tailCursor: '2' },
    };
    const seen: string[] = [];
    const result = await readTranscriptForward(
      async (cursor) => pages[cursor ?? 'start'],
      undefined,
      (entries) => seen.push(...entries.map((entry) => entry.id)),
      () => true,
    );
    expect(seen).toEqual(['a', 'b']);
    expect(result).toEqual({ cursor: '2', supported: true });
  });
});

describe('run list refresh', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup(changePush: boolean) {
    let emit: (event: { type: string; data?: unknown }) => void = () => undefined;
    const listSubagentRuns = vi.fn(async () => ({ supported: true, runs: [run('a')], nextCursor: null, changePush }));
    const readSubagentRun = vi.fn(async (): Promise<unknown> => ({ supported: true, run: null }));
    const store = new SubagentRunsStore(
      {
        listSubagentRuns,
        readSubagentRun,
        listBackgroundCommands: async () => ({ tasks: [] }),
        subscribeEvents: (listener) => {
          emit = listener;
          return () => undefined;
        },
      },
      'dev::s1',
    );
    const push = (sessionId: string, runId: string | null = 'a') =>
      emit({
        type: 'remote-push',
        data: { deviceId: 'dev', channel: 'local-db:subagent-runs:changed', payload: { sessionId, runId } },
      });
    return { store, listSubagentRuns, readSubagentRun, push };
  }

  it('follows pushes for its own thread and does not poll', async () => {
    const { store, listSubagentRuns, push } = setup(true);
    const stop = store.subscribe(() => undefined);
    const unwatch = store.watch();
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 3);
    expect(listSubagentRuns).toHaveBeenCalledTimes(1);
    push('other');
    push('s1');
    push('s1');
    await vi.advanceTimersByTimeAsync(SUBAGENT_REFRESH_DEBOUNCE_MS + 1);
    expect(listSubagentRuns).toHaveBeenCalledTimes(2);
    unwatch();
    stop();
  });

  it('settles an older agent that finished outside the first page', async () => {
    const { store, listSubagentRuns, readSubagentRun, push } = setup(true);
    const page = (id: string, patch: Partial<SubagentRun>) => ({
      supported: true,
      runs: [run(id, patch)],
      nextCursor: 'older',
      changePush: true,
    });
    const statusOf = (id: string) =>
      store.getSnapshot().runs.find((item) => item.id === id)?.status;
    listSubagentRuns.mockResolvedValueOnce(page('old', { status: 'running' }) as never);
    const stop = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    const refresh = async () => {
      listSubagentRuns.mockResolvedValueOnce(page('new', {}) as never);
      push('s1');
      await vi.advanceTimersByTimeAsync(SUBAGENT_REFRESH_DEBOUNCE_MS + 1);
    };
    readSubagentRun.mockRejectedValueOnce(new Error('timed out'));
    await refresh();
    expect(statusOf('old')).toBe('running');
    readSubagentRun.mockResolvedValueOnce({ supported: true, run: run('old', { updatedAt: 2 }) });
    await refresh();
    expect(statusOf('old')).toBe('completed');
    stop();
  });

  it('gets round to every older agent, a few at a time', async () => {
    const { store, listSubagentRuns, readSubagentRun, push } = setup(true);
    const ids = Array.from({ length: 10 }, (_, index) => `old${index}`);
    listSubagentRuns.mockResolvedValueOnce({
      supported: true,
      runs: ids.map((id) => run(id, { status: 'running' })),
      nextCursor: 'older',
      changePush: true,
    } as never);
    readSubagentRun.mockRejectedValue(new Error('timed out'));
    const stop = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    for (let round = 0; round < 2; round += 1) {
      listSubagentRuns.mockResolvedValueOnce({ supported: true, runs: [run('new')], nextCursor: 'older', changePush: true } as never);
      push('s1');
      await vi.advanceTimersByTimeAsync(SUBAGENT_REFRESH_DEBOUNCE_MS + 1);
    }
    const read = readSubagentRun.mock.calls.map((call) => (call as unknown[])[1] as { runIdOrAlias: string });
    expect(new Set(read.map((item) => item.runIdOrAlias))).toEqual(new Set(ids));
    stop();
  });

  it('drops what was loaded before the history was cleared, even from a late page', async () => {
    const { store, listSubagentRuns, push } = setup(true);
    const page = (ids: string[], nextCursor: string | null) => ({
      supported: true,
      runs: ids.map(run),
      nextCursor,
      changePush: true,
    });
    const shown = () => store.getSnapshot().runs.map((item) => item.id);
    listSubagentRuns.mockResolvedValueOnce(page(['a'], 'c1') as never);
    const stop = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    listSubagentRuns.mockResolvedValueOnce(page(['b'], 'c2') as never);
    await store.loadMore();
    expect(shown().sort()).toEqual(['a', 'b']);

    let release: (value: unknown) => void = () => undefined;
    listSubagentRuns.mockReturnValueOnce(new Promise((resolve) => (release = resolve)) as never);
    const late = store.loadMore();
    push('s1', null);
    listSubagentRuns.mockResolvedValueOnce(page(['n'], null) as never);
    await vi.advanceTimersByTimeAsync(SUBAGENT_REFRESH_DEBOUNCE_MS + 1);
    expect(shown()).toEqual(['n']);
    release(page(['z'], null));
    await late;
    expect(shown()).toEqual(['n']);
    expect(store.getSnapshot().loadingMore).toBe(false);
    stop();
  });

  it('polls a host without pushes only while the view is open', async () => {
    const { store, listSubagentRuns } = setup(false);
    const stop = store.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 2);
    expect(listSubagentRuns).toHaveBeenCalledTimes(1);
    const unwatch = store.watch();
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS + 1);
    expect(listSubagentRuns).toHaveBeenCalledTimes(2);
    unwatch();
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 2);
    expect(listSubagentRuns).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps the unsupported-device cooldown and workflow ids across quick unsubscribe, while account reset drops both', async () => {
    clearSubagentUnsupportedCache();
    let rejectRuns: (error: unknown) => void = () => undefined;
    const listSubagentRuns = vi
      .fn()
      .mockReturnValueOnce(new Promise((_resolve, reject) => (rejectRuns = reject)))
      .mockResolvedValue({ supported: true, runs: [], nextCursor: null, changePush: true });
    const sharedApi = {
      listSubagentRuns,
      readSubagentRun: vi.fn(async () => ({ supported: true, run: null })),
      listBackgroundCommands: vi.fn(async () => ({
        tasks: [{ taskId: 'wf-1', taskType: 'local_workflow' }],
      })),
      subscribeEvents: () => () => undefined,
    };

    const first = new SubagentRunsStore(sharedApi, 'legacy-dev::s1');
    const stopFirst = first.subscribe(() => undefined);
    stopFirst();
    rejectRuns(Object.assign(new Error('missing'), { code: 'CHANNEL_NOT_ALLOWED' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(first.getSnapshot().workflowTaskIds).toEqual(['wf-1']);

    const second = new SubagentRunsStore(sharedApi, 'legacy-dev::s2');
    const stopSecond = second.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(listSubagentRuns).toHaveBeenCalledTimes(1);
    stopSecond();

    let resolveWorkflow: (value: unknown) => void = () => undefined;
    sharedApi.listBackgroundCommands.mockReturnValueOnce(
      new Promise((resolve) => (resolveWorkflow = resolve)),
    );
    clearSubagentUnsupportedCache();
    const stopAgain = first.subscribe(() => undefined);
    first.reset();
    resolveWorkflow({ tasks: [{ taskId: 'wf-stale', taskType: 'local_workflow' }] });
    await vi.advanceTimersByTimeAsync(0);
    expect(first.getSnapshot().workflowTaskIds).toEqual([]);
    stopAgain();
    clearSubagentUnsupportedCache();
  });
});
