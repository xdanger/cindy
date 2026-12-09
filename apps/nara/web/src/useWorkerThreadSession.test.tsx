// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { api } from './api';
import type { NaraRuntimeEvent } from './net/runtime';
import type { ThreadInputProjection, UnifiedThread } from './types';
import { useWorkerThreadSession, type UseWorkerThreadSessionResult } from './useWorkerThreadSession';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const workerThread: UnifiedThread = {
  id: 'dev-1::s-worker',
  sessionId: 's-worker',
  executorId: 'dev-1',
  executorName: 'Mac Studio',
  executorOnline: true,
  title: 'Worker',
  preview: null,
  workingDir: '/work/cindy',
  projectDir: '/work/cindy',
  projectName: 'cindy',
  agentKind: 'codex',
  model: 'gpt-5',
  status: 'active',
  pinned: false,
  running: false,
  needsYou: false,
  waitingOn: 'none',
  pendingInteractionCount: 0,
  createdAt: 1_000,
  updatedAt: 2_000,
};

const executionPausedReceipt: ThreadInputProjection = {
  pendingQueue: [{ clientId: 'q-held', text: 'held follow-up' }],
  queuePaused: false,
  queueInteractionLocks: ['execution-pause'],
  turnInProgress: false,
  error: null,
  errorRetryText: null,
  queueSnapshot: { host: 'host-a', sequence: 4 },
};

describe('useWorkerThreadSession send', () => {
  let container: HTMLDivElement;
  let root: Root;
  let listeners: Array<(event: NaraRuntimeEvent) => void>;
  const latest: { current: UseWorkerThreadSessionResult | null } = { current: null };

  function Harness() {
    latest.current = useWorkerThreadSession({ workerThread, enabled: true, controllerOnline: true });
    return null;
  }

  beforeEach(() => {
    listeners = [];
    vi.spyOn(api, 'peekCachedThreadMessages').mockReturnValue(null);
    vi.spyOn(api, 'peekThreadLiveState').mockReturnValue(null);
    vi.spyOn(api, 'getCachedThreadMessages').mockResolvedValue(null);
    vi.spyOn(api, 'subscribeThread').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'unsubscribeThread').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'getThreadModelSwitchIntent').mockResolvedValue(null);
    vi.spyOn(api, 'getThreadMessages').mockReturnValue(new Promise(() => undefined));
    vi.spyOn(api, 'subscribeEvents').mockImplementation((listener) => {
      listeners.push(listener);
      return () => {
        listeners = listeners.filter((entry) => entry !== listener);
      };
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('stops awaiting a turn when the paused receipt was already applied by the live-state push', async () => {
    vi.spyOn(api, 'sendMessage').mockImplementation(async () => {
      for (const listener of listeners) {
        listener({
          type: 'thread-live-state',
          data: {
            threadId: workerThread.id,
            streaming: { active: false, text: '', thinking: '', tools: [], persistId: null },
            inTurn: false,
            pendingInteractions: [],
            inputProjection: executionPausedReceipt,
            updatedAt: 3_000,
          },
        } as NaraRuntimeEvent);
      }
      return { inputProjection: { ...executionPausedReceipt } } as Awaited<ReturnType<typeof api.sendMessage>>;
    });
    act(() => root.render(<Harness />));

    await act(async () => {
      await latest.current!.onSend('held follow-up', 'send');
    });

    expect(latest.current!.inputProjection?.queueInteractionLocks).toEqual(['execution-pause']);
    expect(latest.current!.awaitingTurnStart).toBe(false);
  });

  it('follows the worker live token reading and drops it when the turn ends', () => {
    act(() => root.render(<Harness />));
    const push = (inTurn: boolean, generation: unknown) =>
      act(() => {
        for (const listener of listeners) {
          listener({
            type: 'thread-live-state',
            data: {
              threadId: workerThread.id,
              streaming: { active: false, text: '', thinking: '', tools: [], persistId: null },
              inTurn,
              pendingInteractions: [],
              inputProjection: null,
              ...(generation ? { generation } : {}),
              updatedAt: 3_000,
            },
          } as NaraRuntimeEvent);
        }
      });
    const generation = {
      startedAt: 1_000,
      receivedAt: 2_000,
      tokenUsage: 900,
      outputTokens: 120,
      generationDurationMs: 3_000,
      generationReliable: true,
    };
    push(true, generation);
    expect(latest.current!.liveGeneration).toEqual(generation);
    act(() => {
      for (const listener of listeners) {
        listener({ type: 'thread-live-generation-cleared', data: { threadIds: ['dev-1::other'] } });
      }
    });
    expect(latest.current!.liveGeneration).toEqual(generation);
    act(() => {
      for (const listener of listeners) {
        listener({ type: 'thread-live-generation-cleared', data: { threadIds: [workerThread.id] } });
      }
    });
    expect(latest.current!.liveGeneration).toBeNull();
    expect(latest.current!.inTurn).toBe(true);
    push(true, generation);
    push(false, null);
    expect(latest.current!.liveGeneration).toBeNull();
  });
});
