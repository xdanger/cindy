// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listeners = new Set<(event: { type: string; data: unknown }) => void>();
  return {
    gitReviewRemoteOp: vi.fn(),
    applyTurnChangeSet: vi.fn(),
    subscribeEvents: vi.fn((cb: (event: { type: string; data: unknown }) => void) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    }),
    emit: (event: { type: string; data: unknown }) => {
      for (const cb of listeners) cb(event);
    },
    clear: () => listeners.clear(),
  };
});

vi.mock('./api', () => ({
  api: {
    gitReviewRemoteOp: mocks.gitReviewRemoteOp,
    applyTurnChangeSet: mocks.applyTurnChangeSet,
    subscribeEvents: mocks.subscribeEvents,
  },
}));

import { useTurnChangeSets, type TurnChangeSetsController } from './useTurnChangeSets';

let activeRoot: Root | null = null;
let activeContainer: HTMLDivElement | null = null;
let latestController: TurnChangeSetsController | null = null;

function makeSummary(id: string, completedAt: number) {
  return {
    id,
    sessionId: 'sess-1',
    anchorClientId: `anchor-${id}`,
    provider: 'claude-code',
    providerTurnId: null,
    cwd: '/workspace/cindy',
    state: 'complete',
    workspaceState: 'applied',
    isReversible: true,
    incompleteReasons: [],
    createdAt: completedAt - 10,
    completedAt,
    files: [{ id: 'a.ts', path: 'a.ts', oldPath: null, status: 'modified', additions: 2, deletions: 1 }],
    fileCount: 1,
    additions: 2,
    deletions: 1,
  };
}

function Harness({
  running = false,
  enabled = true,
}: { running?: boolean; enabled?: boolean } = {}) {
  const ctrl = useTurnChangeSets({ deviceId: 'dev-1', sessionId: 'sess-1', enabled, running });
  latestController = ctrl;
  return <div data-testid="ids">{ctrl.summaries.map((s) => s.id).join(',')}</div>;
}

beforeEach(() => {
  mocks.gitReviewRemoteOp.mockReset();
  mocks.applyTurnChangeSet.mockReset();
  mocks.subscribeEvents.mockClear();
  mocks.clear();
  latestController = null;
});

afterEach(() => {
  vi.useRealTimers();
  act(() => activeRoot?.unmount());
  activeRoot = null;
  activeContainer?.remove();
  activeContainer = null;
});

async function renderLoaded() {
  mocks.gitReviewRemoteOp.mockResolvedValue({ ok: true, result: [makeSummary('cs-1', 100)] });
  activeContainer = document.createElement('div');
  document.body.appendChild(activeContainer);
  activeRoot = createRoot(activeContainer);
  await act(async () => activeRoot!.render(<Harness />));
}

describe('undoing a change set', () => {
  it('takes the new state from the reply', async () => {
    await renderLoaded();
    mocks.applyTurnChangeSet.mockResolvedValue({
      action: 'undo',
      changed: true,
      summary: { ...makeSummary('cs-1', 100), workspaceState: 'undone' },
    });
    await act(async () => latestController!.applyAction('cs-1', 'undo'));
    expect(mocks.applyTurnChangeSet).toHaveBeenCalledWith('dev-1::sess-1', 'cs-1', 'undo');
    expect(latestController!.summaries[0]?.workspaceState).toBe('undone');
  });

  it('rejects and keeps the state when the device refused', async () => {
    await renderLoaded();
    mocks.applyTurnChangeSet.mockRejectedValue(new Error('[STALE_DIFF] changed since'));
    await act(async () => {
      await expect(latestController!.applyAction('cs-1', 'undo')).rejects.toThrow('STALE_DIFF');
    });
    expect(latestController!.summaries[0]?.workspaceState).toBe('applied');
  });

  it('accepts a lost reply when the device reports the wanted state', async () => {
    await renderLoaded();
    mocks.applyTurnChangeSet.mockRejectedValue(new Error('RPC timeout'));
    mocks.gitReviewRemoteOp.mockResolvedValue({
      ok: true,
      result: [{ ...makeSummary('cs-1', 100), workspaceState: 'undone' }],
    });
    await act(async () => latestController!.applyAction('cs-1', 'undo'));
    expect(latestController!.summaries[0]?.workspaceState).toBe('undone');
  });
});

describe('useTurnChangeSets', () => {
  it('preserves live turn-change-set-updated pushes received during initial turn-list loading', async () => {
    let resolveList!: (value: unknown) => void;
    mocks.gitReviewRemoteOp.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));

    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'maker:turn-change-set:updated',
          payload: {
            sessionId: 'sess-1',
            summary: makeSummary('cs-live', 200),
          },
        },
      });
    });
    expect(container.textContent).toBe('cs-live');

    await act(async () => {
      resolveList({ ok: true, result: [makeSummary('cs-old', 100)] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-old,cs-live');
  });

  it('requests turn-get with ids array and unwraps returned array detail', async () => {
    mocks.gitReviewRemoteOp
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-1', 100)] })
      .mockResolvedValueOnce({
        ok: true,
        result: [{ ...makeSummary('cs-1', 100), diffs: [] }],
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const detail = await act(async () => latestController!.loadDetail('cs-1'));
    expect(detail?.id).toBe('cs-1');
    expect(mocks.gitReviewRemoteOp).toHaveBeenLastCalledWith('dev-1', {
      op: 'turn-get',
      payload: { sessionId: 'sess-1', ids: ['cs-1'] },
    });
  });

  it('recovers silently after transient initial turn-list failure with backoff and turn completion', async () => {
    vi.useFakeTimers();
    mocks.gitReviewRemoteOp
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-recovered', 300)] });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('');

    await act(async () => {
      vi.advanceTimersByTime(2_100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-recovered');
  });

  it('retries after transport or access refusals carrying CHANNEL_NOT_ALLOWED, but stops on genuine unsupported channels', async () => {
    vi.useFakeTimers();
    mocks.gitReviewRemoteOp
      .mockRejectedValueOnce(
        Object.assign(new Error('Untrusted transport mode'), { code: 'CHANNEL_NOT_ALLOWED' }),
      )
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-after-refusal', 300)] });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('');

    await act(async () => {
      vi.advanceTimersByTime(2_100);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-after-refusal');

    act(() => activeRoot!.unmount());
    activeRoot = createRoot(container);
    mocks.gitReviewRemoteOp.mockReset();
    mocks.gitReviewRemoteOp.mockRejectedValue(new Error("No handler registered for 'git-review:remote-op'"));
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.gitReviewRemoteOp).toHaveBeenCalledTimes(1);
  });

  it('discards stale in-flight turn-get responses invalidated by a newer push', async () => {
    let resolveStale!: (value: unknown) => void;
    mocks.gitReviewRemoteOp
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-1', 100)] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        result: [{ ...makeSummary('cs-1', 200), additions: 99, diffs: [] }],
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const staleReq = latestController!.loadDetail('cs-1');

    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'maker:turn-change-set:updated',
          payload: {
            sessionId: 'sess-1',
            summary: { ...makeSummary('cs-1', 200), additions: 99 },
          },
        },
      });
    });

    const freshDetail = await act(async () => latestController!.loadDetail('cs-1'));
    expect(freshDetail?.additions).toBe(99);

    await act(async () => {
      resolveStale({ ok: true, result: [{ ...makeSummary('cs-1', 100), additions: 1, diffs: [] }] });
      await staleReq;
      await Promise.resolve();
    });

    expect(latestController!.detailsById['cs-1']?.additions).toBe(99);
  });

  it('reconciles already-loaded change sets on visibility restore and turn completion while preserving concurrent pushes', async () => {
    let resolveVisibilityRefresh!: (value: unknown) => void;
    mocks.gitReviewRemoteOp
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-1', 100)] })
      .mockResolvedValueOnce({
        ok: true,
        result: [{ ...makeSummary('cs-1', 100), additions: 2, diffs: [] }],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveVisibilityRefresh = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        result: [
          { ...makeSummary('cs-1', 150), additions: 7 },
          makeSummary('cs-missed', 160),
          makeSummary('cs-live', 200),
          makeSummary('cs-turn-end', 300),
        ],
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness running={true} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-1');

    const initialDetail = await act(async () => latestController!.loadDetail('cs-1'));
    expect(initialDetail?.additions).toBe(2);

    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    act(() => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'maker:turn-change-set:updated',
          payload: {
            sessionId: 'sess-1',
            summary: makeSummary('cs-live', 200),
          },
        },
      });
    });

    await act(async () => {
      resolveVisibilityRefresh({
        ok: true,
        result: [
          { ...makeSummary('cs-1', 150), additions: 7 },
          makeSummary('cs-missed', 160),
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-1,cs-missed,cs-live');
    expect(latestController!.detailsById['cs-1']).toBeUndefined();

    act(() => activeRoot!.render(<Harness running={false} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-1,cs-missed,cs-live,cs-turn-end');
  });

  it('tracks loading state independently for concurrent turn-get detail loads', async () => {
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    mocks.gitReviewRemoteOp
      .mockResolvedValueOnce({
        ok: true,
        result: [makeSummary('cs-1', 100), makeSummary('cs-2', 200)],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    let p1!: Promise<unknown>;
    let p2!: Promise<unknown>;
    act(() => {
      p1 = latestController!.loadDetail('cs-1');
      p2 = latestController!.loadDetail('cs-2');
    });
    expect(latestController!.loadingDetailById['cs-1']).toBe(true);
    expect(latestController!.loadingDetailById['cs-2']).toBe(true);

    await act(async () => {
      resolveSecond({ ok: true, result: [{ ...makeSummary('cs-2', 200), diffs: [] }] });
      await p2;
      await Promise.resolve();
    });
    expect(latestController!.loadingDetailById['cs-1']).toBe(true);
    expect(latestController!.loadingDetailById['cs-2']).toBeUndefined();

    await act(async () => {
      resolveFirst({ ok: true, result: [{ ...makeSummary('cs-1', 100), diffs: [] }] });
      await p1;
      await Promise.resolve();
    });
    expect(latestController!.loadingDetailById['cs-1']).toBeUndefined();
    expect(latestController!.detailsById['cs-1']?.id).toBe('cs-1');
    expect(latestController!.detailsById['cs-2']?.id).toBe('cs-2');
  });

  it('ignores an older turn-get detail response after enabled toggles off and back on', async () => {
    let resolveStaleDetail!: (value: unknown) => void;
    mocks.gitReviewRemoteOp
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-1', 100)] })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleDetail = resolve;
          }),
      )
      .mockResolvedValueOnce({ ok: true, result: [makeSummary('cs-1', 200)] })
      .mockResolvedValueOnce({
        ok: true,
        result: [{ ...makeSummary('cs-1', 200), additions: 42, diffs: [] }],
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness enabled={true} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const stalePromise = latestController!.loadDetail('cs-1');

    act(() => activeRoot!.render(<Harness enabled={false} />));
    act(() => activeRoot!.render(<Harness enabled={true} />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const freshDetail = await act(async () => latestController!.loadDetail('cs-1'));
    expect(freshDetail?.additions).toBe(42);
    expect(latestController!.detailsById['cs-1']?.additions).toBe(42);

    await act(async () => {
      resolveStaleDetail({
        ok: true,
        result: [{ ...makeSummary('cs-1', 100), additions: 1, diffs: [] }],
      });
      await stalePromise;
      await Promise.resolve();
    });

    expect(latestController!.detailsById['cs-1']?.additions).toBe(42);
  });

  it('invalidates in-flight detail requests when session history is cleared', async () => {
    let resolveDetail!: (value: unknown) => void;
    mocks.gitReviewRemoteOp
      .mockResolvedValueOnce({
        ok: true,
        result: [makeSummary('cs-1', 100)],
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDetail = resolve;
          }),
      )
      .mockResolvedValueOnce({
        ok: true,
        result: [],
      });

    const container = document.createElement('div');
    document.body.appendChild(container);
    activeContainer = container;
    activeRoot = createRoot(container);
    act(() => activeRoot!.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('cs-1');

    let detailPromise!: Promise<unknown>;
    act(() => {
      detailPromise = latestController!.loadDetail('cs-1');
    });
    expect(latestController!.loadingDetailById['cs-1']).toBe(true);

    await act(async () => {
      mocks.emit({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 'sess-1',
            patch: { clearedAt: 500 },
          },
        },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toBe('');
    expect(latestController!.loadingDetailById['cs-1']).toBeUndefined();

    await act(async () => {
      resolveDetail({ ok: true, result: [{ ...makeSummary('cs-1', 100), diffs: [] }] });
      await detailPromise;
      await Promise.resolve();
    });
    expect(latestController!.detailsById['cs-1']).toBeUndefined();
  });
});
