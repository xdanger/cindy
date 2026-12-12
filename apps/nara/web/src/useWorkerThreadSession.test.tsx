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

  it('follows the worker live token reading via isolated telemetry without re-rendering the session owner on pure telemetry ticks', () => {
    let renderCount = 0;
    function CountingHarness() {
      renderCount += 1;
      latest.current = useWorkerThreadSession({ workerThread, enabled: true, controllerOnline: true });
      return null;
    }
    act(() => root.render(<CountingHarness />));
    const telemetryListener = vi.fn();
    const unsubscribeTelemetry = latest.current!.telemetrySource.subscribe(telemetryListener);

    const push = (inTurn: boolean, generation: unknown, streamingText = '') =>
      act(() => {
        for (const listener of listeners) {
          listener({
            type: 'thread-live-state',
            data: {
              threadId: workerThread.id,
              streaming: { text: streamingText, thinking: '', tools: [], persistId: null },
              inTurn,
              pendingInteractions: [],
              inputProjection: null,
              ...(generation ? { generation } : {}),
              updatedAt: 3_000,
            },
          } as NaraRuntimeEvent);
        }
      });
    const generation1 = {
      startedAt: 1_000,
      receivedAt: 2_000,
      tokenUsage: 900,
      outputTokens: 120,
      generationDurationMs: 3_000,
      generationReliable: true,
    };
    const generation2 = {
      startedAt: 1_000,
      receivedAt: 2_250,
      tokenUsage: 1_100,
      outputTokens: 160,
      generationDurationMs: 3_250,
      generationReliable: true,
    };

    push(true, generation1, 'Working');
    expect(latest.current!.telemetrySource.getSnapshot()).toEqual({
      threadId: workerThread.id,
      generation: generation1,
    });
    expect(telemetryListener).toHaveBeenCalledTimes(1);

    const rendersAfterTurnStart = renderCount;
    const stableStreaming = latest.current!.streaming;

    push(true, generation2, 'Working');
    expect(renderCount).toBe(rendersAfterTurnStart);
    expect(latest.current!.streaming).toBe(stableStreaming);
    expect(latest.current!.telemetrySource.getSnapshot()).toEqual({
      threadId: workerThread.id,
      generation: generation2,
    });
    expect(telemetryListener).toHaveBeenCalledTimes(2);

    act(() => {
      for (const listener of listeners) {
        listener({ type: 'thread-live-generation-cleared', data: { threadIds: ['dev-1::other'] } });
      }
    });
    expect(renderCount).toBe(rendersAfterTurnStart);
    expect(latest.current!.telemetrySource.getSnapshot()).toEqual({
      threadId: workerThread.id,
      generation: generation2,
    });

    act(() => {
      for (const listener of listeners) {
        listener({ type: 'thread-live-generation-cleared', data: { threadIds: [workerThread.id] } });
      }
    });
    expect(renderCount).toBe(rendersAfterTurnStart);
    expect(latest.current!.telemetrySource.getSnapshot()).toBeNull();
    expect(latest.current!.inTurn).toBe(true);
    expect(telemetryListener).toHaveBeenCalledTimes(3);

    push(true, generation1, 'Working');
    expect(renderCount).toBe(rendersAfterTurnStart);
    expect(latest.current!.telemetrySource.getSnapshot()?.generation).toEqual(generation1);

    push(false, null, '');
    expect(latest.current!.telemetrySource.getSnapshot()).toBeNull();
    expect(latest.current!.inTurn).toBe(false);
    unsubscribeTelemetry();
  });

  it('reconciles a newer host modelSwitchIntent push instead of overwriting it when onSwitchModel resolves', async () => {
    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      for (const listener of listeners) {
        listener({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:patched',
            payload: {
              sessionId: 's-worker',
              patch: { agentSwitchIntent: null },
            },
          },
        } as NaraRuntimeEvent);
      }
      return {
        deferred: true,
        hostPatchedDuringSwitch: false,
        kind: 'switch-agent',
        intent: {
          targetAgentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
        },
      };
    });

    act(() => root.render(<Harness />));

    let res: Awaited<ReturnType<UseWorkerThreadSessionResult['onSwitchModel']>> | undefined;
    await act(async () => {
      res = await latest.current!.onSwitchModel(workerThread.id, {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      });
    });

    expect(latest.current!.modelSwitchIntent).toBeNull();
    expect(res).toEqual({
      deferred: true,
      hostPatchedDuringSwitch: true,
      kind: 'switch-agent',
      intent: {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      },
    });
    expect(res?.authoritativeRoute).toBeUndefined();
  });

  it('builds authoritativeRoute from synchronous host model patch instead of stale render props when clear-intent patch arrives before deferred response', async () => {
    const refusedWorker: UnifiedThread = {
      ...workerThread,
      agentKind: 'cc',
      model: 'claude-sonnet-5',
      providerId: 'anthropic',
      agentDeviceId: null,
    };

    function RefusedHarness() {
      latest.current = useWorkerThreadSession({
        workerThread: refusedWorker,
        enabled: true,
        controllerOnline: true,
      });
      return null;
    }

    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      for (const listener of listeners) {
        listener({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:patched',
            payload: {
              sessionId: 's-worker',
              patch: {
                model: 'claude-opus-5-5',
                providerId: 'anthropic',
                agentKind: 'cc',
                agentSwitchIntent: null,
              },
            },
          },
        } as NaraRuntimeEvent);
      }
      return {
        deferred: true,
        hostPatchedDuringSwitch: false,
        kind: 'switch-agent',
        intent: {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
        },
      };
    });

    act(() => root.render(<RefusedHarness />));

    let res: Awaited<ReturnType<UseWorkerThreadSessionResult['onSwitchModel']>> | undefined;
    await act(async () => {
      res = await latest.current!.onSwitchModel(refusedWorker.id, {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      });
    });

    expect(latest.current!.modelSwitchIntent).toBeNull();
    expect(res).toEqual({
      deferred: true,
      hostPatchedDuringSwitch: true,
      authoritativeRoute: {
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        agentDeviceId: null,
        agentKind: 'cc',
      },
      kind: 'switch-agent',
      intent: {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      },
    });
  });

  it('does not leak previous worker projection or stale cached intent when switching between workers', async () => {
    const workerB: UnifiedThread = {
      ...workerThread,
      id: 'dev-1::s-worker-b',
      sessionId: 's-worker-b',
      title: 'Worker B',
    };
    const seenProjectionsOnB: Array<ThreadInputProjection | null> = [];
    let currentWorker = workerThread;

    function SwitchableHarness({ thread }: { thread: UnifiedThread }) {
      const result = useWorkerThreadSession({
        workerThread: thread,
        enabled: true,
        controllerOnline: true,
      });
      latest.current = result;
      if (thread.id === workerB.id) {
        seenProjectionsOnB.push(result.inputProjection);
      }
      return null;
    }

    vi.spyOn(api, 'getThreadModelSwitchIntent').mockReturnValue(new Promise(() => undefined));
    const switchSpy = vi.spyOn(api, 'switchThreadModel').mockResolvedValue({
      deferred: true,
      hostPatchedDuringSwitch: false,
      kind: 'switch-agent',
      intent: {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      },
    });

    act(() => root.render(<SwitchableHarness thread={currentWorker} />));

    act(() => {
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
    });
    expect(latest.current!.inputProjection).toEqual(executionPausedReceipt);

    await act(async () => {
      await latest.current!.onSwitchModel(workerThread.id, {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      });
    });
    expect(latest.current!.modelSwitchIntent?.model).toBe('claude-sonnet-4-5');

    currentWorker = workerB;
    act(() => root.render(<SwitchableHarness thread={currentWorker} />));
    expect(seenProjectionsOnB[0]).toBeNull();

    currentWorker = workerThread;
    act(() => root.render(<SwitchableHarness thread={currentWorker} />));
    expect(latest.current!.modelSwitchIntent).toBeNull();

    await act(async () => {
      await latest.current!.onSwitchModel(workerThread.id, {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      });
    });
    expect(switchSpy).toHaveBeenLastCalledWith(
      workerThread.id,
      expect.objectContaining({ model: 'claude-sonnet-4-5' }),
      { pendingIntent: null },
    );
  });
});
