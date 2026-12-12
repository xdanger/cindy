// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const listeners = new Set<(event: { type: string; data: unknown }) => void>();
  return {
    gitReviewRemoteOp: vi.fn(),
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

function Harness() {
  const ctrl = useTurnChangeSets({ deviceId: 'dev-1', sessionId: 'sess-1', enabled: true });
  latestController = ctrl;
  return <div data-testid="ids">{ctrl.summaries.map((s) => s.id).join(',')}</div>;
}

beforeEach(() => {
  mocks.gitReviewRemoteOp.mockReset();
  mocks.subscribeEvents.mockClear();
  mocks.clear();
  latestController = null;
});

afterEach(() => {
  act(() => activeRoot?.unmount());
  activeRoot = null;
  activeContainer?.remove();
  activeContainer = null;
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
});
