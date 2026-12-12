// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { useActiveThreadCommands } from './app/useActiveThreadCommands';
import { createDemoRuntime } from './dev/demoRuntime';
import { normalizeInputProjection } from './inputProjection';
import {
  createEndpointInvoker,
  HOST_ENDPOINTS,
  type EndpointHost,
  type EndpointTimeoutTable,
} from './net/endpoints';
import { createRpcDispatcher } from './net/rpcContract';
import type { RpcHandlerContext } from './net/tabSyncHub';
import { ThreadLiveStateStore } from './net/threadLiveState';
import { createSharedThreadInputActions, ThreadSessionStore } from './threadSessionStore';
import type { ThreadInputProjection, UnifiedThread } from './types';

const TIMEOUTS: EndpointTimeoutTable = {
  runnerInvoke: 45_000,
  listSchedules: 90_000,
  discoverSso: 25_000,
  orcaWorkerArchiveRpc: 85_000,
  orcaWorkerArchiveInvoke: 65_000,
  remoteDesktopRpc: 55_000,
  mcpAppsOpenRpc: 155_000,
};

function makeEndpointHost(opts?: {
  invokeImpl?: EndpointHost['controller']['invoke'];
  proxyResult?: unknown;
}) {
  const invoke = vi.fn(opts?.invokeImpl ?? (async () => null));
  const ensureLink = vi.fn(async () => undefined);
  const emit = vi.fn();
  const liveThreads = new ThreadLiveStateStore();
  const runOrProxy = vi.fn(async (_method: string, _args: unknown[], localFn: () => Promise<unknown>) =>
    opts && 'proxyResult' in opts ? opts.proxyResult : localFn(),
  );
  const host = {
    controller: { invoke, ensureLink },
    emit,
    liveThreads,
    runOrProxy,
  } as unknown as EndpointHost;
  return { host, invoke, emit, liveThreads, runOrProxy };
}

describe('tailRecovery projection and RPC guard', () => {
  it('parses valid tailRecovery, drops invalid or absent values, and isolates object references', () => {
    const rawTail = { id: 'tr-1', action: 'retry', targetClientId: 'cid-1', extra: 'drop' };
    const parsedRetry = normalizeInputProjection({ pendingQueue: [], error: 'boom', tailRecovery: rawTail });
    expect(parsedRetry?.tailRecovery).toEqual({ id: 'tr-1', action: 'retry', targetClientId: 'cid-1' });
    rawTail.id = 'mutated';
    expect(parsedRetry?.tailRecovery?.id).toBe('tr-1');

    expect(
      normalizeInputProjection({
        pendingQueue: [],
        error: 'boom',
        tailRecovery: { id: 'tr-2', action: 'continue', targetClientId: 'cid-ignored' },
      })?.tailRecovery,
    ).toEqual({ id: 'tr-2', action: 'continue' });
    expect(
      normalizeInputProjection({
        pendingQueue: [],
        error: 'boom',
        tailRecovery: { id: 'tr-3', action: 'dismiss' },
      })?.tailRecovery,
    ).toEqual({ id: 'tr-3', action: 'dismiss' });

    for (const invalid of [
      undefined,
      null,
      'tr-1',
      { id: 'tr-1', action: 'retry' },
      { id: 'tr-1', action: 'unknown' },
      { id: '', action: 'dismiss' },
      { id: ' tr-1', action: 'dismiss' },
      { id: 'x'.repeat(129), action: 'dismiss' },
    ]) {
      expect(
        normalizeInputProjection({ pendingQueue: [], error: 'boom', tailRecovery: invalid }),
      ).not.toHaveProperty('tailRecovery');
    }
  });

  it('clones tailRecovery in ThreadLiveStateStore without shared mutation', () => {
    const live = new ThreadLiveStateStore();
    const input: ThreadInputProjection = {
      pendingQueue: [],
      queuePaused: false,
      error: 'boom',
      errorRetryText: 'again',
      tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
    };
    const applied = live.applyInputProjection('dev-1::s-1', input);
    input.tailRecovery!.id = 'mutated-input';
    expect(applied?.inputProjection?.tailRecovery?.id).toBe('tr-1');
    applied!.inputProjection!.tailRecovery!.id = 'mutated-snapshot';
    expect(live.getSnapshot('dev-1::s-1')?.inputProjection?.tailRecovery).toEqual({
      id: 'tr-1',
      action: 'retry',
      targetClientId: 'cid-1',
    });
  });

  it('omits options when expectedTailRecoveryId is absent and includes it when supplied', async () => {
    const retry = createEndpointInvoker(
      'retryThreadInputError',
      HOST_ENDPOINTS.retryThreadInputError as never,
      TIMEOUTS,
    );
    const clear = createEndpointInvoker(
      'clearThreadInputError',
      HOST_ENDPOINTS.clearThreadInputError as never,
      TIMEOUTS,
    );
    const { host, invoke } = makeEndpointHost();

    await retry(host, 'dev-1::s-1');
    await retry(host, 'dev-1::s-1', null, undefined);
    await retry(host, 'dev-1::s-1', ' cid-1 ');
    await retry(host, 'dev-1::s-1', ' cid-1 ', undefined);
    await retry(host, 'dev-1::s-1', null, 'tr-1');
    await retry(host, 'dev-1::s-1', '   ', 'tr-1');
    await retry(host, 'dev-1::s-1', ' cid-1 ', 'tr-1');
    await retry(host, 'dev-1::s-1', null, '');
    await clear(host, 'dev-1::s-1');
    await clear(host, 'dev-1::s-1', undefined);
    await clear(host, 'dev-1::s-1', 'tr-1');
    await clear(host, 'dev-1::s-1', '');

    expect(invoke.mock.calls.map(([, channel, args]) => [channel, args])).toEqual([
      ['maker:input:retry-last-error', ['s-1']],
      ['maker:input:retry-last-error', ['s-1']],
      ['maker:input:retry-last-error', ['s-1', { ownerConfirmed: true, confirmedRecoveryClientId: 'cid-1' }]],
      ['maker:input:retry-last-error', ['s-1', { ownerConfirmed: true, confirmedRecoveryClientId: 'cid-1' }]],
      ['maker:input:retry-last-error', ['s-1', { expectedTailRecoveryId: 'tr-1' }]],
      ['maker:input:retry-last-error', ['s-1', { expectedTailRecoveryId: 'tr-1' }]],
      [
        'maker:input:retry-last-error',
        ['s-1', { ownerConfirmed: true, confirmedRecoveryClientId: 'cid-1', expectedTailRecoveryId: 'tr-1' }],
      ],
      ['maker:input:retry-last-error', ['s-1', { expectedTailRecoveryId: '' }]],
      ['maker:input:clear-error', ['s-1']],
      ['maker:input:clear-error', ['s-1']],
      ['maker:input:clear-error', ['s-1', { expectedTailRecoveryId: 'tr-1' }]],
      ['maker:input:clear-error', ['s-1', { expectedTailRecoveryId: '' }]],
    ]);
  });

  it('forwards normalized guard arguments through the follower-tab proxy', async () => {
    const retry = createEndpointInvoker(
      'retryThreadInputError',
      HOST_ENDPOINTS.retryThreadInputError as never,
      TIMEOUTS,
    );
    const clear = createEndpointInvoker(
      'clearThreadInputError',
      HOST_ENDPOINTS.clearThreadInputError as never,
      TIMEOUTS,
    );
    const proxied: ThreadInputProjection = {
      pendingQueue: [],
      queuePaused: false,
      error: 'Current failure',
      errorRetryText: null,
      tailRecovery: { id: 'tr-2', action: 'dismiss' },
    };
    const { host, invoke, runOrProxy } = makeEndpointHost({ proxyResult: proxied });

    expect(await retry(host, 'dev-1::s-1', ' cid-1 ', 'tr-1')).toEqual(proxied);
    expect(await retry(host, 'dev-1::s-1', null, undefined)).toEqual(proxied);
    expect(await clear(host, 'dev-1::s-1', 'tr-1')).toEqual(proxied);
    expect(await clear(host, 'dev-1::s-1', undefined)).toEqual(proxied);
    expect(invoke).not.toHaveBeenCalled();
    expect(runOrProxy.mock.calls.map(([method, args]) => [method, args])).toEqual([
      ['retryThreadInputErrorGuarded', ['dev-1::s-1', 'cid-1', 'tr-1']],
      ['retryThreadInputErrorGuarded', ['dev-1::s-1', null]],
      ['clearThreadInputErrorGuarded', ['dev-1::s-1', 'tr-1']],
      ['clearThreadInputErrorGuarded', ['dev-1::s-1']],
    ]);
  });

  it('refuses legacy leaders even when tailRecovery was stripped and verifies unguarded follower calls on a current leader', async () => {
    const legacyInvoke = vi.fn(async () => null);
    const legacyDispatch = createRpcDispatcher({
      retryThreadInputError: async () => legacyInvoke(),
      clearThreadInputError: async () => legacyInvoke(),
    });
    const ctx: RpcHandlerContext = {
      fromTabId: 'follower-1',
      requestId: 'req-1',
      signal: new AbortController().signal,
      onProgress: () => undefined,
    };
    const retry = createEndpointInvoker(
      'retryThreadInputError',
      HOST_ENDPOINTS.retryThreadInputError as never,
      TIMEOUTS,
    );
    const clear = createEndpointInvoker(
      'clearThreadInputError',
      HOST_ENDPOINTS.clearThreadInputError as never,
      TIMEOUTS,
    );
    const mixedHost = {
      controller: { invoke: legacyInvoke, ensureLink: vi.fn(async () => undefined) },
      emit: vi.fn(),
      liveThreads: new ThreadLiveStateStore(),
      runOrProxy: (method: string, args: unknown[]) => legacyDispatch(method, args, ctx),
    } as unknown as EndpointHost;

    await expect(retry(mixedHost, 'dev-1::s-1', 'cid-1', 'tr-1')).rejects.toMatchObject({
      code: 'UNKNOWN_RPC',
    });
    await expect(clear(mixedHost, 'dev-1::s-1', 'tr-1')).rejects.toMatchObject({
      code: 'UNKNOWN_RPC',
    });
    await expect(retry(mixedHost, 'dev-1::s-1', 'cid-1')).rejects.toMatchObject({
      code: 'UNKNOWN_RPC',
    });
    await expect(clear(mixedHost, 'dev-1::s-1')).rejects.toMatchObject({
      code: 'UNKNOWN_RPC',
    });
    expect(legacyInvoke).not.toHaveBeenCalled();

    const demo = createDemoRuntime('default');
    const internal = (demo as unknown as {
      state: {
        handleHubRpc: (method: string, args: unknown[], rpcCtx: RpcHandlerContext) => Promise<unknown>;
      };
    }).state;
    try {
      await demo.bootstrap();
      await expect(
        internal.handleHubRpc('retryThreadInputError', ['runner-studio::sess-queue', null], ctx),
      ).rejects.toMatchObject({ code: 'UNKNOWN_RPC' });
      await expect(
        internal.handleHubRpc('clearThreadInputError', ['runner-studio::sess-queue'], ctx),
      ).rejects.toMatchObject({ code: 'UNKNOWN_RPC' });

      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: 'maker:input:projection',
          payload: {
            sessionId: 'sess-queue',
            pendingQueue: [],
            queuePaused: true,
            error: 'Failure',
            errorRetryText: 'again',
            tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
            queueSnapshot: { host: 'demo', sequence: 20 },
          },
        },
      });
      await expect(
        internal.handleHubRpc('retryThreadInputErrorGuarded', ['runner-studio::sess-queue', null], ctx),
      ).resolves.toMatchObject({
        error: 'Failure',
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
      });
      await expect(
        internal.handleHubRpc('clearThreadInputErrorGuarded', ['runner-studio::sess-queue'], ctx),
      ).resolves.toMatchObject({
        error: 'Failure',
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
      });
      await expect(
        internal.handleHubRpc('retryThreadInputErrorGuarded', ['runner-studio::sess-queue', 'cid-1', 'tr-stale'], ctx),
      ).resolves.toMatchObject({
        error: 'Failure',
        tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
      });
      await expect(
        internal.handleHubRpc('clearThreadInputErrorGuarded', ['runner-studio::sess-queue', 'tr-1'], ctx),
      ).resolves.toMatchObject({
        error: null,
        queueSnapshot: { host: 'demo', sequence: 21 },
      });

      demo.emit({
        type: 'remote-push',
        data: {
          deviceId: 'runner-studio',
          channel: 'maker:input:projection',
          payload: {
            sessionId: 'sess-queue',
            pendingQueue: [],
            queuePaused: false,
            error: 'Legacy failure',
            errorRetryText: null,
            queueSnapshot: { host: 'demo', sequence: 22 },
          },
        },
      });
      await expect(
        internal.handleHubRpc('clearThreadInputErrorGuarded', ['runner-studio::sess-queue'], ctx),
      ).resolves.toMatchObject({
        error: null,
        queueSnapshot: { host: 'demo', sequence: 23 },
      });
    } finally {
      demo.dispose();
    }

    const promoted = makeEndpointHost();
    promoted.runOrProxy.mockImplementationOnce(async (_method, _args, localFn) => {
      promoted.liveThreads.applyInputProjection('dev-1::s-1', {
        pendingQueue: [],
        queuePaused: true,
        error: 'Active guarded failure',
        errorRetryText: 'again',
        tailRecovery: { id: 'tr-live', action: 'retry', targetClientId: 'cid-live' },
        queueSnapshot: { host: 'host-a', sequence: 4 },
      });
      return localFn();
    });
    await expect(retry(promoted.host, 'dev-1::s-1', 'cid-1')).resolves.toMatchObject({
      error: 'Active guarded failure',
      tailRecovery: { id: 'tr-live', action: 'retry', targetClientId: 'cid-live' },
    });
    expect(promoted.invoke).not.toHaveBeenCalled();
  });

  it('commits and emits the unchanged host projection when a stale guard mismatches', async () => {
    const retry = createEndpointInvoker(
      'retryThreadInputError',
      HOST_ENDPOINTS.retryThreadInputError as never,
      TIMEOUTS,
    );
    const clear = createEndpointInvoker(
      'clearThreadInputError',
      HOST_ENDPOINTS.clearThreadInputError as never,
      TIMEOUTS,
    );
    const currentRetry = {
      pendingQueue: [],
      queuePaused: true,
      error: 'Second failure',
      errorRetryText: 'second',
      tailRecovery: { id: 'tr-2', action: 'retry', targetClientId: 'cid-2' },
      queueSnapshot: { host: 'host-a', sequence: 2 },
    };
    const currentClear = {
      ...currentRetry,
      error: 'Third failure',
      tailRecovery: { id: 'tr-3', action: 'dismiss' },
      queueSnapshot: { host: 'host-a', sequence: 3 },
    };
    const { host, liveThreads, emit } = makeEndpointHost({
      invokeImpl: async (_deviceId, channel) =>
        channel === 'maker:input:retry-last-error' ? currentRetry : currentClear,
    });
    liveThreads.applyInputProjection('dev-1::s-1', {
      pendingQueue: [],
      queuePaused: true,
      error: 'First failure',
      errorRetryText: 'first',
      tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
      queueSnapshot: { host: 'host-a', sequence: 1 },
    });

    const retryResult = await retry(host, 'dev-1::s-1', 'cid-1', 'tr-1');
    expect(retryResult).toMatchObject({
      error: 'Second failure',
      tailRecovery: { id: 'tr-2', action: 'retry', targetClientId: 'cid-2' },
    });
    expect(liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.tailRecovery?.id).toBe('tr-2');

    const clearResult = await clear(host, 'dev-1::s-1', 'tr-2');
    expect(clearResult).toMatchObject({
      error: 'Third failure',
      tailRecovery: { id: 'tr-3', action: 'dismiss' },
    });
    expect(liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.tailRecovery?.id).toBe('tr-3');
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit).toHaveBeenLastCalledWith({
      type: 'thread-live-state',
      data: expect.objectContaining({
        threadId: 'dev-1::s-1',
        inputProjection: expect.objectContaining({
          tailRecovery: { id: 'tr-3', action: 'dismiss' },
        }),
      }),
    });
  });

  it('forwards expectedTailRecoveryId in shared clear action and commits the returned projection', async () => {
    const store = new ThreadSessionStore();
    store.setThreadId('dev-1::s-1');
    store.applyInputProjection('dev-1::s-1', {
      pendingQueue: [],
      queuePaused: false,
      error: 'First failure',
      errorRetryText: null,
      tailRecovery: { id: 'tr-1', action: 'dismiss' },
      queueSnapshot: { host: 'host-a', sequence: 1 },
    });
    const unchanged: ThreadInputProjection = {
      pendingQueue: [],
      queuePaused: false,
      error: 'Second failure',
      errorRetryText: null,
      tailRecovery: { id: 'tr-2', action: 'dismiss' },
      queueSnapshot: { host: 'host-a', sequence: 2 },
    };
    const clearSpy = vi.spyOn(api, 'clearThreadInputError').mockResolvedValue(unchanged);
    try {
      const actions = createSharedThreadInputActions(
        () => store.getTargetThreadId(),
        store.applyInputProjection,
      );
      await actions.onClearInputError('tr-1');
      expect(clearSpy).toHaveBeenCalledWith('dev-1::s-1', 'tr-1');
      expect(store.getSnapshot().inputProjection).toEqual(unchanged);
    } finally {
      clearSpy.mockRestore();
    }
  });
});

describe('useActiveThreadCommands retry guard', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('does not arm awaiting turn start when a guarded retry returns an idle cleared projection', async () => {
    const threadId = 'dev-1::s-1';
    const store = new ThreadSessionStore();
    store.setThreadId(threadId);
    store.applyInputProjection(threadId, {
      pendingQueue: [],
      queuePaused: true,
      turnInProgress: false,
      error: 'First failure',
      errorRetryText: 'retry',
      tailRecovery: { id: 'tr-1', action: 'retry', targetClientId: 'cid-1' },
      queueSnapshot: { host: 'host-a', sequence: 1 },
    });
    const armAwaitingTurnStart = vi.fn();
    const loadMessagesForThread = vi.fn(async () => undefined);
    const retrySpy = vi.spyOn(api, 'retryThreadInputError');
    let latest!: ReturnType<typeof useActiveThreadCommands>;
    const thread = { id: threadId, executorId: 'dev-1', sessionId: 's-1' } as UnifiedThread;

    function Harness() {
      latest = useActiveThreadCommands({
        activeThread: thread,
        store,
        shared: {} as never,
        session: {
          armAwaitingTurnStart,
          loadMessagesForThread,
        } as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        pendingState: { pendingCreationsRef: { current: new Map() } } as never,
        actions: { unarchiveAfterSend: {}, findLatestThread: vi.fn() } as never,
        notificationTrackerRef: { current: {} as never },
        unsentRetryTracker: {} as never,
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });

    retrySpy.mockResolvedValueOnce({
      pendingQueue: [],
      queuePaused: false,
      turnInProgress: false,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'host-a', sequence: 2 },
    });
    await act(async () => {
      await latest.handleRetryInputError('cid-1', 'tr-1');
    });
    expect(retrySpy).toHaveBeenCalledWith(threadId, 'cid-1', 'tr-1');
    expect(armAwaitingTurnStart).not.toHaveBeenCalled();

    retrySpy.mockResolvedValueOnce({
      pendingQueue: [{ clientId: 'cid-retry', text: 'retry' }],
      queuePaused: false,
      turnInProgress: false,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'host-a', sequence: 3 },
    });
    await act(async () => {
      await latest.handleRetryInputError('cid-2', 'tr-2');
    });
    expect(armAwaitingTurnStart).toHaveBeenCalledWith(threadId);
  });

  it('returns the synchronously updated authoritativeRoute when a host patch arrives during handleSwitchModel', async () => {
    const threadId = 'dev-1::s-switch-race';
    const store = new ThreadSessionStore();
    store.setThreadId(threadId);
    const initialThread = {
      id: threadId,
      executorId: 'dev-1',
      sessionId: 's-switch-race',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: null,
    } as UnifiedThread;
    let patchRev = 0;
    const shared = {
      activeThreadRef: { current: initialThread },
      threadsRef: { current: [initialThread] },
      deepLinkThreadRef: { current: null },
    };
    const applySessionModelFieldsToThread = vi.fn();
    const fieldRevs = new Map<string, number>();
    const bumpFieldRev = (field: string) => {
      patchRev += 1;
      fieldRevs.set(field, patchRev);
    };
    const getSessionModelFieldRev = (_id: string, field: string) => fieldRevs.get(field) ?? 0;
    const threadIntentRevs = new Map<string, number>();
    const getThreadModelIntentRev = (id: string) => threadIntentRevs.get(id) ?? 0;
    const bumpThreadModelIntentRev = (id: string) => {
      const next = (threadIntentRevs.get(id) ?? 0) + 1;
      threadIntentRevs.set(id, next);
      return next;
    };
    let latest!: ReturnType<typeof useActiveThreadCommands>;

    function Harness() {
      latest = useActiveThreadCommands({
        activeThread: initialThread,
        store,
        shared: shared as never,
        session: {
          applySessionModelFieldsToThread,
          getSessionModelPatchRev: () => patchRev,
          getSessionModelFieldRev,
          modelIntentRevisionRef: { current: 0 },
          modelSwitchIntentsByThreadRef: { current: new Map() },
          getThreadModelIntentRev,
          bumpThreadModelIntentRev,
        } as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        pendingState: { pendingCreationsRef: { current: new Map() } } as never,
        actions: { unarchiveAfterSend: {}, findLatestThread: vi.fn() } as never,
        notificationTrackerRef: { current: {} as never },
        unsentRetryTracker: {} as never,
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });

    const switchSpy = vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      bumpFieldRev('model');
      bumpFieldRev('providerId');
      const patched = {
        ...initialThread,
        model: 'gpt-5.3-codex',
        providerId: 'openai',
      };
      shared.activeThreadRef.current = patched;
      shared.threadsRef.current = [patched];
      return {
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      };
    });

    const res = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-5.3-codex',
      providerId: 'openai',
    });

    expect(switchSpy).toHaveBeenCalledTimes(1);
    expect(applySessionModelFieldsToThread).not.toHaveBeenCalled();
    expect(res).toEqual({
      deferred: false,
      hostPatchedDuringSwitch: true,
      authoritativeRoute: {
        model: 'gpt-5.3-codex',
        providerId: 'openai',
        agentDeviceId: null,
        agentKind: 'codex',
      },
      kind: 'set-model',
      intent: null,
    });

    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      bumpFieldRev('permissionMode');
      return {
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      };
    });

    const unrelatedPatchRes = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
    });
    expect(unrelatedPatchRes).toEqual({
      deferred: false,
      hostPatchedDuringSwitch: false,
      kind: 'set-model',
      intent: null,
    });
    expect(applySessionModelFieldsToThread).toHaveBeenCalledTimes(1);

    applySessionModelFieldsToThread.mockClear();
    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      bumpFieldRev('effort');
      bumpFieldRev('fastMode');
      return {
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      };
    });

    const optionPatchRes = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-5.5',
      providerId: 'openai',
      effort: 'medium',
      fastMode: false,
    });
    expect(optionPatchRes).toEqual({
      deferred: false,
      hostPatchedDuringSwitch: false,
      kind: 'set-model',
      intent: null,
    });
    expect(applySessionModelFieldsToThread).toHaveBeenCalledTimes(1);
    expect(applySessionModelFieldsToThread).toHaveBeenCalledWith(
      threadId,
      {
        agentKind: 'codex',
        model: 'gpt-5.5',
        providerId: 'openai',
      },
      { authoritative: true },
    );

    applySessionModelFieldsToThread.mockClear();
    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      bumpFieldRev('effort');
      return {
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      };
    });

    await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-5.6',
      providerId: 'openai',
      effort: 'low',
      fastMode: true,
    });
    expect(applySessionModelFieldsToThread).toHaveBeenCalledWith(
      threadId,
      {
        agentKind: 'codex',
        model: 'gpt-5.6',
        providerId: 'openai',
        fastMode: true,
      },
      { authoritative: true },
    );
  });

  it('reports authoritativeRoute or superseded when a newer host intent replaces or cancels a deferred switch', async () => {
    const threadId = 'dev-1::s-deferred-race';
    const store = new ThreadSessionStore();
    store.setThreadId(threadId);
    const initialThread = {
      id: threadId,
      executorId: 'dev-1',
      sessionId: 's-deferred-race',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      agentDeviceId: null,
    } as UnifiedThread;
    const shared = {
      activeThreadRef: { current: initialThread },
      threadsRef: { current: [initialThread] },
      deepLinkThreadRef: { current: null },
    };
    const modelIntentRevisionRef = { current: 0 };
    const modelSwitchIntentsByThreadRef = {
      current: new Map<string, ReturnType<typeof store.getSnapshot>['modelSwitchIntent']>(),
    };
    const threadIntentRevs = new Map<string, number>();
    const getThreadModelIntentRev = (id: string) => threadIntentRevs.get(id) ?? 0;
    const bumpThreadModelIntentRev = (id: string) => {
      const next = (threadIntentRevs.get(id) ?? 0) + 1;
      threadIntentRevs.set(id, next);
      return next;
    };
    const applyHostIntent = (
      targetId: string,
      nextIntent: ReturnType<typeof store.getSnapshot>['modelSwitchIntent'],
    ) => {
      modelSwitchIntentsByThreadRef.current.set(targetId, nextIntent);
      bumpThreadModelIntentRev(targetId);
      modelIntentRevisionRef.current += 1;
      if (store.getTargetThreadId() === targetId) {
        store.patch({ modelSwitchIntent: nextIntent });
      }
    };
    let latest!: ReturnType<typeof useActiveThreadCommands>;

    function Harness() {
      latest = useActiveThreadCommands({
        activeThread: initialThread,
        store,
        shared: shared as never,
        session: {
          applySessionModelFieldsToThread: vi.fn(),
          getSessionModelPatchRev: () => 0,
          getSessionModelFieldRev: () => 0,
          modelIntentRevisionRef,
          modelSwitchIntentsByThreadRef,
          getThreadModelIntentRev,
          bumpThreadModelIntentRev,
        } as never,
        sync: { scheduleThreadsSync: vi.fn() } as never,
        pendingState: { pendingCreationsRef: { current: new Map() } } as never,
        actions: { unarchiveAfterSend: {}, findLatestThread: vi.fn() } as never,
        notificationTrackerRef: { current: {} as never },
        unsentRetryTracker: {} as never,
      });
      return null;
    }

    act(() => {
      root.render(<Harness />);
    });

    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      applyHostIntent(threadId, null);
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

    const cancelledRes = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
    });
    expect(cancelledRes).toEqual({
      deferred: true,
      hostPatchedDuringSwitch: true,
      authoritativeRoute: {
        model: 'gpt-5.4',
        providerId: 'openai',
        agentDeviceId: null,
        agentKind: 'codex',
      },
      kind: 'switch-agent',
      intent: {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
      },
    });
    expect(store.getSnapshot().modelSwitchIntent).toBeNull();

    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      applyHostIntent(threadId, {
        targetAgentKind: 'pi',
        model: 'gemini-2.5-pro',
        providerId: 'google',
        preparation: 'failed',
      });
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

    const failedRes = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
    });
    expect(failedRes.superseded).toBe(true);
    expect(failedRes.intent?.preparation).toBe('failed');

    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      applyHostIntent(threadId, {
        targetAgentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
      });
      return {
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      };
    });

    const nonDeferredSuperseded = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-5.3-codex',
      providerId: 'openai',
    });
    expect(nonDeferredSuperseded).toEqual({
      deferred: false,
      hostPatchedDuringSwitch: true,
      authoritativeRoute: {
        model: 'gpt-5.4',
        providerId: 'openai',
        agentDeviceId: null,
        agentKind: 'codex',
      },
      kind: 'set-model',
      intent: null,
    });
    expect(store.getSnapshot().modelSwitchIntent?.model).toBe('gpt-5.4');

    const navigatedIntent = {
      targetAgentKind: 'claude-code' as const,
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
    };
    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      modelIntentRevisionRef.current += 1;
      store.setThreadId('dev-1::s-other');
      return {
        deferred: true,
        hostPatchedDuringSwitch: false,
        kind: 'switch-agent',
        intent: navigatedIntent,
      };
    });

    await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'claude-code',
      model: 'claude-sonnet-4-5',
      providerId: 'anthropic',
    });
    expect(modelSwitchIntentsByThreadRef.current.get(threadId)).toEqual(navigatedIntent);

    store.setThreadId(threadId);
    const returnedIntent = {
      targetAgentKind: 'claude-code' as const,
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
    };
    let readStartRevOnReturn = 0;
    vi.spyOn(api, 'switchThreadModel').mockImplementationOnce(async () => {
      modelIntentRevisionRef.current += 1;
      store.setThreadId('dev-1::s-other');
      store.patch({ modelSwitchIntent: null });
      modelIntentRevisionRef.current += 1;
      store.setThreadId(threadId);
      store.patch({ modelSwitchIntent: null });
      readStartRevOnReturn = modelIntentRevisionRef.current;
      return {
        deferred: true,
        hostPatchedDuringSwitch: false,
        kind: 'switch-agent',
        intent: returnedIntent,
      };
    });

    const returnedRes = await latest.handleSwitchModel(threadId, {
      targetAgentKind: 'claude-code',
      model: 'claude-opus-4-6',
      providerId: 'anthropic',
    });
    expect(returnedRes).toEqual({
      deferred: true,
      hostPatchedDuringSwitch: false,
      kind: 'switch-agent',
      intent: returnedIntent,
    });
    expect(store.getSnapshot().modelSwitchIntent).toEqual(returnedIntent);
    expect(modelSwitchIntentsByThreadRef.current.get(threadId)).toEqual(returnedIntent);
    expect(modelIntentRevisionRef.current).toBeGreaterThan(readStartRevOnReturn);
  });
});
