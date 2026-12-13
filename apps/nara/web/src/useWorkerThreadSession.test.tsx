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
import {
  READ_RECEIPT_DWELL_MS,
  ReadReceiptGate,
  UNCONFIRMED_CLEAR_RECONCILE_MS,
} from './readReceipt';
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

  it('forwards worker activityCompletionToken on read receipts, holds manual unread while viewed, and releases on send', async () => {
    vi.useFakeTimers();
    try {
      const workerPane = document.createElement('div');
      workerPane.className = 'nara-orca-worker-pane';
      const scroller = document.createElement('div');
      scroller.className = 'nara-thread-scroll';
      Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
      Object.defineProperty(scroller, 'scrollHeight', { value: 500, configurable: true });
      Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true });
      workerPane.appendChild(scroller);
      document.body.appendChild(workerPane);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      vi.spyOn(api, 'getThreadMessages').mockResolvedValue({
        threadId: workerThread.id,
        executorId: workerThread.executorId,
        sessionId: workerThread.sessionId,
        session: null,
        messages: [{ id: 'm-1', role: 'assistant', content: 'Done', createdAt: 1_000 }],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });
      const clearSpy = vi.spyOn(api, 'clearThreadAttention').mockResolvedValue(true);
      vi.spyOn(api, 'sendMessage').mockResolvedValue({ ok: true, inputProjection: null });

      const gateRef = { current: new ReadReceiptGate() };
      function WorkerReceiptHarness({ thread }: { thread: UnifiedThread }) {
        latest.current = useWorkerThreadSession({
          workerThread: thread,
          enabled: true,
          controllerOnline: true,
          readReceiptGateRef: gateRef,
        });
        return null;
      }

      const unreadWorker: UnifiedThread = {
        ...workerThread,
        needsYou: true,
        unreadAttention: true,
        activityCompletionToken: 'worker:tok-1',
      };
      await act(async () => {
        root.render(<WorkerReceiptHarness thread={unreadWorker} />);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledWith(
        workerThread.id,
        expect.any(Function),
        'worker:tok-1',
      );
      clearSpy.mockClear();

      const holdId = gateRef.current.holdManualUnread(workerThread.id);
      expect(holdId).not.toBeNull();
      act(() => {
        for (const listener of listeners) {
          listener({
            type: 'remote-push',
            data: {
              deviceId: workerThread.executorId,
              channel: 'local-db:sessions:activity',
              payload: {
                sessionId: workerThread.sessionId,
                phase: 'completed',
                attention: true,
                completionToken: 'manual:worker-2',
                completionNotification: 'silent',
              },
            },
          });
        }
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 100);
      });
      expect(clearSpy).not.toHaveBeenCalled();

      await act(async () => {
        await latest.current!.onSend('follow up', 'send');
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledWith(
        workerThread.id,
        expect.any(Function),
        'manual:worker-2',
      );
      clearSpy.mockClear();

      const reopenHoldId = gateRef.current.holdManualUnread(workerThread.id);
      gateRef.current.confirmManualUnread(workerThread.id, 'manual:worker-reopen', reopenHoldId!);
      expect(gateRef.current.isManualUnreadHeld(workerThread.id)).toBe(true);

      await act(async () => {
        root.render(null);
      });
      expect(gateRef.current.isManualUnreadHeld(workerThread.id)).toBe(false);

      const onStaleReceipt = vi.fn();
      clearSpy.mockResolvedValueOnce('stale-token').mockResolvedValueOnce(true);
      function ReopenHarness({ thread }: { thread: UnifiedThread }) {
        latest.current = useWorkerThreadSession({
          workerThread: thread,
          enabled: true,
          controllerOnline: true,
          readReceiptGateRef: gateRef,
          onStaleReceipt,
        });
        return null;
      }

      const manualUnreadWorker: UnifiedThread = {
        ...workerThread,
        needsYou: true,
        unreadAttention: true,
        activityCompletionToken: 'manual:worker-reopen',
      };
      await act(async () => {
        root.render(<ReopenHarness thread={manualUnreadWorker} />);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledWith(
        workerThread.id,
        expect.any(Function),
        'manual:worker-reopen',
      );
      expect(onStaleReceipt).toHaveBeenCalledWith(workerThread.executorId);

      await act(async () => {
        root.render(
          <ReopenHarness
            thread={{ ...manualUnreadWorker, activityCompletionToken: 'manual:worker-fresh' }}
          />,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenLastCalledWith(
        workerThread.id,
        expect.any(Function),
        'manual:worker-fresh',
      );
      clearSpy.mockClear();

      await act(async () => {
        root.render(
          <ReopenHarness
            thread={{
              ...workerThread,
              needsYou: true,
              unreadAttention: true,
              activityCompletionToken: undefined,
            }}
          />,
        );
        await Promise.resolve();
      });
      act(() => {
        gateRef.current.observeAttention(workerThread.id, false);
        gateRef.current.observeAttention(workerThread.id, true);
        window.dispatchEvent(new Event('focus'));
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenLastCalledWith(
        workerThread.id,
        expect.any(Function),
        undefined,
      );
      workerPane.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the worker manual-unread hold when a newer paused/error projection supersedes the send response or when the response omits a projection, and reconciles unconfirmed receipts', async () => {
    vi.useFakeTimers();
    try {
      const workerPane = document.createElement('div');
      workerPane.className = 'nara-orca-worker-pane';
      const scroller = document.createElement('div');
      scroller.className = 'nara-thread-scroll';
      Object.defineProperty(scroller, 'scrollHeight', { value: 400, configurable: true });
      Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true });
      Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
      workerPane.appendChild(scroller);
      document.body.appendChild(workerPane);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      vi.spyOn(api, 'getThreadMessages').mockResolvedValue({
        threadId: workerThread.id,
        executorId: workerThread.executorId,
        sessionId: workerThread.sessionId,
        session: null,
        messages: [{ id: 'm-1', role: 'assistant', content: 'Done', createdAt: 1_000 }],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });
      const onStaleReceipt = vi.fn();
      const clearSpy = vi.spyOn(api, 'clearThreadAttention').mockResolvedValue('unconfirmed');
      const gateRef = { current: new ReadReceiptGate() };

      function WorkerSendHoldHarness({ thread }: { thread: UnifiedThread }) {
        latest.current = useWorkerThreadSession({
          workerThread: thread,
          enabled: true,
          controllerOnline: true,
          readReceiptGateRef: gateRef,
          onStaleReceipt,
        });
        return null;
      }

      const unreadWorker: UnifiedThread = {
        ...workerThread,
        needsYou: true,
        unreadAttention: true,
        activityCompletionToken: 'manual:worker-unconfirmed',
      };
      await act(async () => {
        root.render(<WorkerSendHoldHarness thread={unreadWorker} />);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledWith(
        workerThread.id,
        expect.any(Function),
        'manual:worker-unconfirmed',
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(UNCONFIRMED_CLEAR_RECONCILE_MS + 50);
      });
      expect(onStaleReceipt).toHaveBeenCalledWith(workerThread.executorId);
      clearSpy.mockClear();

      await act(async () => {
        root.render(
          <WorkerSendHoldHarness
            thread={{
              ...unreadWorker,
              unreadAttention: true,
              needsYou: true,
              activityCompletionToken: null,
            }}
          />,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledTimes(1);
      expect(clearSpy).toHaveBeenLastCalledWith(
        workerThread.id,
        expect.any(Function),
        undefined,
      );
      clearSpy.mockClear();

      const holdId = gateRef.current.holdManualUnread(workerThread.id);
      gateRef.current.confirmManualUnread(workerThread.id, 'manual:worker-held', holdId!);
      expect(gateRef.current.isManualUnreadHeld(workerThread.id)).toBe(true);

      const newerPausedProjection: ThreadInputProjection = {
        pendingQueue: [{ clientId: 'q-1', text: 'held' }],
        queuePaused: true,
        turnInProgress: false,
        error: 'provider paused',
        errorRetryText: null,
        queueSnapshot: { host: 'host-a', sequence: 10 },
      };
      const staleNormalProjection: ThreadInputProjection = {
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
        queueSnapshot: { host: 'host-a', sequence: 9 },
      };

      const sendSpy = vi.spyOn(api, 'sendMessage').mockImplementationOnce(async () => {
        for (const listener of listeners) {
          listener({
            type: 'thread-live-state',
            data: {
              threadId: workerThread.id,
              streaming: { active: false, text: '', thinking: '', tools: [], persistId: null },
              inTurn: false,
              pendingInteractions: [],
              inputProjection: newerPausedProjection,
              updatedAt: 4_000,
            },
          } as NaraRuntimeEvent);
        }
        return { ok: true, inputProjection: staleNormalProjection };
      });

      await act(async () => {
        await latest.current!.onSend('stale normal response', 'send');
      });
      expect(latest.current!.inputProjection?.queueSnapshot?.sequence).toBe(10);
      expect(latest.current!.awaitingTurnStart).toBe(false);
      expect(gateRef.current.isManualUnreadHeld(workerThread.id)).toBe(true);

      sendSpy.mockResolvedValueOnce({ ok: true, inputProjection: null });
      await act(async () => {
        await latest.current!.onSend('empty projection while paused', 'send');
      });
      expect(latest.current!.awaitingTurnStart).toBe(false);
      expect(gateRef.current.isManualUnreadHeld(workerThread.id)).toBe(true);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 100);
      });
      expect(clearSpy).not.toHaveBeenCalled();

      workerPane.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('wakes a remounted worker pane to send its owed receipt after a previous mount receipt settles', async () => {
    vi.useFakeTimers();
    try {
      const workerPane = document.createElement('div');
      workerPane.className = 'nara-orca-worker-pane';
      const scroller = document.createElement('div');
      scroller.className = 'nara-thread-scroll';
      Object.defineProperty(scroller, 'scrollHeight', { value: 400, configurable: true });
      Object.defineProperty(scroller, 'scrollTop', { value: 0, configurable: true });
      Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
      workerPane.appendChild(scroller);
      document.body.appendChild(workerPane);

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      vi.spyOn(api, 'getThreadMessages').mockResolvedValue({
        threadId: workerThread.id,
        executorId: workerThread.executorId,
        sessionId: workerThread.sessionId,
        session: null,
        messages: [{ id: 'm-1', role: 'assistant', content: 'Done', createdAt: 1_000 }],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });

      let resolveFirstClear!: (result: boolean) => void;
      const clearSpy = vi
        .spyOn(api, 'clearThreadAttention')
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              resolveFirstClear = resolve;
            }),
        )
        .mockResolvedValueOnce(true);

      const gateRef = { current: new ReadReceiptGate() };
      function RemountHarness({ thread }: { thread: UnifiedThread }) {
        latest.current = useWorkerThreadSession({
          workerThread: thread,
          enabled: true,
          controllerOnline: true,
          readReceiptGateRef: gateRef,
        });
        return null;
      }

      const unreadWorker: UnifiedThread = {
        ...workerThread,
        needsYou: true,
        unreadAttention: true,
        activityCompletionToken: 'worker:remount-1',
      };
      await act(async () => {
        root.render(<RemountHarness thread={unreadWorker} />);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.render(null);
      });
      await act(async () => {
        root.render(
          <RemountHarness
            thread={{ ...unreadWorker, activityCompletionToken: 'worker:remount-2' }}
          />,
        );
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveFirstClear(true);
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(READ_RECEIPT_DWELL_MS + 50);
      });
      expect(clearSpy).toHaveBeenCalledTimes(2);
      expect(clearSpy).toHaveBeenLastCalledWith(
        workerThread.id,
        expect.any(Function),
        'worker:remount-2',
      );

      workerPane.remove();
    } finally {
      vi.useRealTimers();
    }
  });
});
