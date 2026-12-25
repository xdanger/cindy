import { describe, expect, it, vi } from 'vitest';
import { createDemoRuntime } from '../dev/demoRuntime';
import {
  createEndpointInvoker,
  deviceEndpoint,
  HOST_ENDPOINT_NAMES,
  HOST_ENDPOINTS,
  installHostEndpoints,
  proxyEndpoint,
  threadEndpoint,
  UNSCOPED_HOST_ENDPOINT_NAMES,
  type EndpointHost,
  type EndpointTimeoutTable,
} from './endpoints';
import {
  createRpcDispatcher,
  createSharedNaraRpcHandlers,
  isUnscopedAuthRpcMethod,
  type NaraRpcMethod,
  type RpcEndpoint,
  type RpcHandlerContext,
} from './rpcContract';
import { isAccountScopeTarget, type NaraRuntime } from './runtimeContract';
import { deserializeRpcError, serializeRpcError } from './tabSyncHub';

function makeContext(signal?: AbortSignal): RpcHandlerContext {
  return {
    fromTabId: 'tab-follower',
    signal: signal ?? new AbortController().signal,
    onProgress: vi.fn(),
  };
}

describe('createRpcDispatcher', () => {
  type SampleSchema = {
    add: RpcEndpoint<[a: number, b: number], number>;
    who: RpcEndpoint<[], string>;
  };

  const dispatch = createRpcDispatcher<SampleSchema>({
    add: ([a, b]) => a + b,
    who: (_args, ctx) => ctx.fromTabId,
  });

  it('dispatches registered methods with typed arguments and context', async () => {
    const ctx = makeContext();
    await expect(dispatch('add', [2, 5], ctx)).resolves.toBe(7);
    await expect(dispatch('who', [], ctx)).resolves.toBe('tab-follower');
  });

  it('rejects unknown and Object.prototype methods with UNKNOWN_RPC', async () => {
    const ctx = makeContext();
    for (const method of ['missingMethod', 'toString', 'constructor', '__proto__']) {
      await expect(dispatch(method, [], ctx)).rejects.toMatchObject({
        code: 'UNKNOWN_RPC',
        message: `Unknown cross-tab RPC method: ${method}`,
      });
    }
  });
});

describe('createSharedNaraRpcHandlers', () => {
  it('routes getDiagnosticsAuthContext wire calls to runtime.getCloudAuthContext', async () => {
    const getCloudAuthContext = vi.fn().mockResolvedValue({
      token: 'tok',
      region: 'global',
      accountScope: 'global:u1',
    });
    const runtime = { getCloudAuthContext } as unknown as NaraRuntime;
    const handlers = createSharedNaraRpcHandlers(runtime);

    await expect(
      handlers.getDiagnosticsAuthContext([{ forceRefresh: true }], makeContext()),
    ).resolves.toEqual({
      token: 'tok',
      region: 'global',
      accountScope: 'global:u1',
    });
    expect(getCloudAuthContext).toHaveBeenCalledWith({ forceRefresh: true });
  });

  it('forwards abort signals, defaults, and acknowledgement payloads', async () => {
    const ac = new AbortController();
    const ctx = makeContext(ac.signal);
    const runtime = {
      loadOlderThreadMessages: vi.fn().mockResolvedValue({ messages: [], hasMore: false }),
      loadThreadWorkDetails: vi.fn().mockResolvedValue({ messages: [], complete: true }),
      readProviderUsage: vi.fn().mockResolvedValue({ ok: true }),
      readUsageOverview: vi.fn().mockResolvedValue(null),
      getThreadPrStatus: vi.fn().mockResolvedValue([]),
      getPrDetails: vi.fn().mockResolvedValue({}),
      saveScopePrefs: vi.fn().mockResolvedValue(undefined),
      saveExecutorComposerPrefs: vi.fn().mockResolvedValue(undefined),
      clearThreadAttention: vi.fn().mockResolvedValue('stale-token'),
      markThreadUnread: vi.fn().mockResolvedValue({ marked: true, completionToken: 'manual:rpc-1' }),
    } as unknown as NaraRuntime;
    const handlers = createSharedNaraRpcHandlers(runtime);

    await handlers.loadOlderThreadMessages(['dev::s1', undefined], ctx);
    expect(runtime.loadOlderThreadMessages).toHaveBeenCalledWith('dev::s1', {});

    const workRef = {
      key: 'work-1',
      firstMessageId: 'm1',
      lastMessageId: 'm2',
      revision: 'r1',
      contentRevision: 'c1',
    };
    await handlers.loadThreadWorkDetails(['dev::s1', workRef, { after: 'c1' }], ctx);
    expect(runtime.loadThreadWorkDetails).toHaveBeenCalledWith(
      'dev::s1',
      workRef,
      { signal: ac.signal, after: 'c1' },
    );

    await handlers.readProviderUsage(['dev'], ctx);
    expect(runtime.readProviderUsage).toHaveBeenCalledWith('dev', ac.signal);

    await handlers.readUsageOverview(['dev'], ctx);
    expect(runtime.readUsageOverview).toHaveBeenCalledWith('dev', ac.signal);

    await handlers.getThreadPrStatus(
      ['dev::s1', 'invalid' as unknown as readonly string[]],
      ctx,
    );
    expect(runtime.getThreadPrStatus).toHaveBeenCalledWith('dev::s1', [], ac.signal);

    const ref = { owner: 'o', repo: 'r', number: 1 };
    await handlers.getPrDetails(
      ['dev::s1', ref as never, 'invalid' as never, 1 as unknown as boolean, 123 as unknown as string],
      ctx,
    );
    expect(runtime.getPrDetails).toHaveBeenCalledWith('dev::s1', ref, [], false, null);

    await expect(handlers.saveScopePrefs([{}, 'global:u1'], ctx)).resolves.toEqual({ ok: true });
    await expect(handlers.saveExecutorComposerPrefs(['dev', {}, 'global:u1'], ctx)).resolves.toEqual({
      ok: true,
      supportsDirModel: true,
      supportsDirPermission: true,
    });
    await expect(handlers.clearThreadAttention(['dev::s1'], ctx)).resolves.toBe('stale-token');
    expect(runtime.clearThreadAttention).toHaveBeenCalledWith('dev::s1', undefined);
    await expect(
      handlers.clearThreadAttentionGuarded(['dev::s1', 'manual:rpc-1'], ctx),
    ).resolves.toBe('stale-token');
    expect(runtime.clearThreadAttention).toHaveBeenCalledWith('dev::s1', undefined, 'manual:rpc-1');
    vi.mocked(runtime.clearThreadAttention).mockResolvedValueOnce('unconfirmed');
    await expect(
      handlers.clearThreadAttentionGuarded(['dev::s1', 'manual:rpc-2'], ctx),
    ).resolves.toBe('unconfirmed');
    expect(runtime.clearThreadAttention).toHaveBeenCalledWith('dev::s1', undefined, 'manual:rpc-2');
    await expect(handlers.markThreadUnread(['dev::s1'], ctx)).resolves.toEqual({
      marked: true,
      completionToken: 'manual:rpc-1',
    });
    expect(runtime.markThreadUnread).toHaveBeenCalledWith('dev::s1');
  });

  it('classifies unscoped auth methods and validates account scope targets', () => {
    expect(isUnscopedAuthRpcMethod('getFullSyncState')).toBe(true);
    expect(isUnscopedAuthRpcMethod('getDiagnosticsAuthContext')).toBe(true);
    expect(isUnscopedAuthRpcMethod('sendMessage')).toBe(false);
    expect(isUnscopedAuthRpcMethod('logout')).toBe(false);

    expect(isAccountScopeTarget({ region: 'cn', userId: 'u-1' })).toBe(true);
    expect(isAccountScopeTarget({ region: 'global', userId: 'u-2' })).toBe(true);
    expect(isAccountScopeTarget({ region: 'eu', userId: 'u-3' })).toBe(false);
    expect(isAccountScopeTarget({ region: 'cn', userId: 123 })).toBe(false);
    expect(isAccountScopeTarget(null)).toBe(false);
  });
});

describe('DemoNaraRuntime typed hub parity', () => {
  it('dispatches methods from the shared schema and rejects unknown methods', async () => {
    const demo = createDemoRuntime('default');
    const internal = (demo as unknown as {
      state: {
        handleHubRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown>;
      };
    }).state;
    const ctx = makeContext();

    try {
      await demo.bootstrap();
      await expect(internal.handleHubRpc('getDiagnosticsAuthContext', [], ctx)).resolves.toBeNull();
      const schedules = (await internal.handleHubRpc('listSchedules', [false, null], ctx)) as {
        schedules: unknown[];
      };
      expect(Array.isArray(schedules.schedules)).toBe(true);
      await expect(internal.handleHubRpc('getRunnerWorkdirs', ['runner-studio'], ctx)).resolves.toEqual(
        expect.any(Array),
      );
      await expect(internal.handleHubRpc('nonExistentMethod', [], ctx)).rejects.toMatchObject({
        code: 'UNKNOWN_RPC',
      });

      const listBefore = await demo.listThreads('active', 80, null, true);
      const readThread = listBefore.threads.find(
        (t) =>
          t.executorOnline &&
          t.status === 'active' &&
          !t.running &&
          !t.needsYou &&
          !t.unreadAttention &&
          t.source !== 'plugin-page',
      );
      expect(readThread).toBeDefined();

      const marked = (await internal.handleHubRpc(
        'markThreadUnread',
        [readThread!.id],
        ctx,
      )) as { marked: boolean; completionToken?: string };
      expect(marked.marked).toBe(true);
      expect(marked.completionToken).toMatch(/^manual:/);

      const listAfterMark = await demo.listThreads('active', 80, null, true);
      const markedRow = listAfterMark.threads.find((t) => t.id === readThread!.id);
      expect(markedRow?.unreadAttention).toBe(true);
      expect(markedRow?.activityCompletionToken).toBe(marked.completionToken);

      await expect(
        internal.handleHubRpc('clearThreadAttention', [readThread!.id], ctx),
      ).resolves.toBe('stale-token');
      await expect(
        internal.handleHubRpc('clearThreadAttentionGuarded', [readThread!.id, 'manual:wrong'], ctx),
      ).resolves.toBe('stale-token');

      const stillUnread = await demo.listThreads('active', 80, null, true);
      expect(stillUnread.threads.find((t) => t.id === readThread!.id)?.unreadAttention).toBe(true);

      await expect(
        internal.handleHubRpc(
          'clearThreadAttentionGuarded',
          [readThread!.id, marked.completionToken],
          ctx,
        ),
      ).resolves.toBe(true);
      const afterClear = await demo.listThreads('active', 80, null, true);
      expect(afterClear.threads.find((t) => t.id === readThread!.id)?.unreadAttention).not.toBe(
        true,
      );
    } finally {
      demo.dispose();
    }
  });
});

describe('serializeRpcError and deserializeRpcError', () => {
  it('round-trips error name, requestId, size, maxBytes, and legacy top-level fields', () => {
    const abortErr = Object.assign(new Error('Aborted'), {
      name: 'AbortError',
      code: 'ABORTED',
    });
    const restoredAbort = deserializeRpcError(serializeRpcError(abortErr));
    expect(restoredAbort.name).toBe('AbortError');
    expect(restoredAbort.message).toBe('Aborted');
    expect(restoredAbort).toMatchObject({ code: 'ABORTED' });

    const domAbort = new DOMException('Cancelled by caller', 'AbortError');
    const restoredDomAbort = deserializeRpcError(serializeRpcError(domAbort));
    expect(restoredDomAbort.name).toBe('AbortError');
    expect(restoredDomAbort.message).toBe('Cancelled by caller');

    const forkErr = Object.assign(new Error('Fork outcome unknown'), {
      code: 'FORK_OUTCOME_UNKNOWN',
      requestId: 'fork-req-42',
    });
    expect(deserializeRpcError(serializeRpcError(forkErr))).toMatchObject({
      message: 'Fork outcome unknown',
      code: 'FORK_OUTCOME_UNKNOWN',
      requestId: 'fork-req-42',
    });

    const mediaErr = Object.assign(new Error('MEDIA_EXCEEDS_MAX_BYTES:9000:4096'), {
      code: 'MEDIA_EXCEEDS_MAX_BYTES',
      size: 9000,
      maxBytes: 4096,
      status: 413,
      appliedName: 'clip.mp4',
      uncertainDelivery: false,
      deviceAnswered: true,
      createdThread: { threadId: 'd::s', executorId: 'd', sessionId: 's' },
    });
    expect(deserializeRpcError(serializeRpcError(mediaErr))).toMatchObject({
      code: 'MEDIA_EXCEEDS_MAX_BYTES',
      size: 9000,
      maxBytes: 4096,
      status: 413,
      appliedName: 'clip.mp4',
      uncertainDelivery: false,
      deviceAnswered: true,
      createdThread: { threadId: 'd::s', executorId: 'd', sessionId: 's' },
    });
  });

  it('preserves structured clone-safe extra metadata while filtering reserved, cyclic, and uncloneable values', () => {
    const cyclic: Record<string, unknown> = { label: 'loop' };
    cyclic.self = cyclic;

    const rich = Object.assign(new TypeError('Invalid payload'), {
      retryAfterMs: 1500,
      details: { fields: ['a', 'b'], nested: { ok: true } },
      deviceAnswered: 'yes',
      size: 'huge',
      maxBytes: Number.NaN,
      requestId: 99,
      extra: { deviceAnswered: true },
      fn: () => 'skip',
      cyclic,
    });
    Object.defineProperty(rich, '__proto__', {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
    });

    const serialized = serializeRpcError(rich);
    expect(serialized.name).toBe('TypeError');
    expect(serialized.extra).toEqual({
      retryAfterMs: 1500,
      details: { fields: ['a', 'b'], nested: { ok: true } },
      cyclic: { label: 'loop' },
    });

    const restored = deserializeRpcError(serialized) as Error & Record<string, unknown>;
    expect(restored.name).toBe('TypeError');
    expect(restored.retryAfterMs).toBe(1500);
    expect(restored.details).toEqual({ fields: ['a', 'b'], nested: { ok: true } });
    expect(restored.cyclic).toEqual({ label: 'loop' });
    expect(restored).not.toHaveProperty('deviceAnswered');
    expect(restored).not.toHaveProperty('size');
    expect(restored).not.toHaveProperty('maxBytes');
    expect(restored).not.toHaveProperty('requestId');
    expect(restored).not.toHaveProperty('fn');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('drops reserved keys injected inside raw serialized extra payloads', () => {
    const restored = deserializeRpcError({
      message: 'Legacy boom',
      code: 'ERR_LEGACY',
      extra: {
        deviceAnswered: true,
        uncertainDelivery: false,
        safeTag: 'kept',
      },
    }) as Error & Record<string, unknown>;
    expect(restored.name).toBe('Error');
    expect(restored.code).toBe('ERR_LEGACY');
    expect(restored.safeTag).toBe('kept');
    expect(restored).not.toHaveProperty('deviceAnswered');
    expect(restored).not.toHaveProperty('uncertainDelivery');

    expect(serializeRpcError(Object.create(null))).toEqual({ message: 'Cross-tab RPC failed' });
    const throwingErr = new Error('original');
    Object.defineProperty(throwingErr, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter boom');
      },
    });
    expect(serializeRpcError(throwingErr)).toEqual({ message: 'Error: original' });
  });
});

describe('declarative host endpoints', () => {
  const timeouts: EndpointTimeoutTable = {
    runnerInvoke: 45_000,
    listSchedules: 90_000,
    discoverSso: 25_000,
    orcaWorkerArchiveRpc: 85_000,
    orcaWorkerArchiveInvoke: 65_000,
    remoteDesktopRpc: 55_000,
    mcpAppsOpenRpc: 155_000,
  };

  function makeHost(overrides?: { proxyResult?: unknown; invokeImpl?: EndpointHost['controller']['invoke'] }) {
    const invoke = vi.fn(overrides?.invokeImpl ?? (async () => ({ ok: true })));
    const ensureLink = vi.fn(async () => undefined);
    const emit = vi.fn();
    const runOrProxy = vi.fn(async (_method, _args, localFn) =>
      overrides && 'proxyResult' in overrides ? overrides.proxyResult : localFn(),
    );
    const host = {
      controller: { invoke, ensureLink },
      liveThreads: { applyInputProjection: vi.fn(() => null) },
      emit,
      runOrProxy,
    } as unknown as EndpointHost;
    return { host, invoke, ensureLink, emit, runOrProxy };
  }

  it('parses thread keys, enforces invalidKey policies, and routes leader invoke + timeout options', async () => {
    const strict = createEndpointInvoker(
      'stopBg',
      threadEndpoint<[threadId: string, taskId: string], void>({
        channel: 'maker:agent-task:stop',
        timeout: 'runnerInvoke',
      }) as never,
      timeouts,
    );
    const { host, invoke, runOrProxy } = makeHost();

    await expect(strict(host, 'not-a-thread-key', 't1')).rejects.toThrow('Invalid thread id');
    expect(runOrProxy).not.toHaveBeenCalled();

    await strict(host, 'dev-1::sess-9', 't1');
    expect(runOrProxy).toHaveBeenCalledWith(
      'stopBg',
      ['dev-1::sess-9', 't1'],
      expect.any(Function),
      { timeoutMs: 45_000 },
    );
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:agent-task:stop', ['sess-9', 't1']);

    const soft = createEndpointInvoker(
      'count',
      threadEndpoint<[key: string], number, unknown>({
        channel: 'maker:schedule:get-inflight-count',
        invalidKey: () => 0,
        ensureLink: true,
        retryOnFailover: true,
        parse: (raw) => (typeof raw === 'number' ? raw : 0),
      }) as never,
      timeouts,
    );
    await expect(soft(host, 'bad')).resolves.toBe(0);
    invoke.mockResolvedValueOnce(3);
    await expect(soft(host, 'dev-2::sched-1')).resolves.toBe(3);
    expect(host.controller.ensureLink).toHaveBeenCalledWith('dev-2');
    expect(runOrProxy).toHaveBeenLastCalledWith(
      'count',
      ['dev-2::sched-1'],
      expect.any(Function),
      { retryOnFailover: true },
    );
  });

  it('routes dynamic timeout and invoke options for device endpoints and handles empty device + errors', async () => {
    const rd = createEndpointInvoker('remoteDesktopRequest', HOST_ENDPOINTS.remoteDesktopRequest as never, timeouts);
    const { host, invoke, runOrProxy } = makeHost();

    await rd(host, 'dev-1', { op: 'heartbeat', lease: 'l1' });
    expect(runOrProxy).toHaveBeenLastCalledWith(
      'remoteDesktopRequest',
      ['dev-1', { op: 'heartbeat', lease: 'l1' }],
      expect.any(Function),
    );
    expect(invoke).toHaveBeenLastCalledWith(
      'dev-1',
      expect.any(String),
      [{ op: 'heartbeat', lease: 'l1' }],
      { maxTimeoutMs: expect.any(Number) },
    );

    await rd(host, 'dev-1', { op: 'capabilities' });
    expect(runOrProxy).toHaveBeenLastCalledWith(
      'remoteDesktopRequest',
      ['dev-1', { op: 'capabilities' }],
      expect.any(Function),
      { timeoutMs: 55_000 },
    );
    expect(invoke).toHaveBeenLastCalledWith('dev-1', expect.any(String), [{ op: 'capabilities' }], undefined);

    const guarded = createEndpointInvoker(
      'readOpt',
      deviceEndpoint<[deviceId: string], string>({
        channel: 'demo:read',
        emptyDevice: () => 'empty',
        onError: () => 'fallback',
      }) as never,
      timeouts,
    );
    await expect(guarded(host, '')).resolves.toBe('empty');
    invoke.mockRejectedValueOnce(new Error('offline'));
    await expect(guarded(host, 'dev-1')).resolves.toBe('fallback');
  });

  it('normalizes proxy args, runs follower delegation without invoking locally, and executes onFinally', async () => {
    const follower = makeHost({ proxyResult: { title: 'proxied' } });
    const regen = createEndpointInvoker('regenerateThreadTitle', HOST_ENDPOINTS.regenerateThreadTitle as never, timeouts);
    await expect(regen(follower.host, 'dev-1::s1')).resolves.toEqual({ title: 'proxied' });
    expect(follower.invoke).not.toHaveBeenCalled();

    const archive = createEndpointInvoker('archiveOrcaWorker', HOST_ENDPOINTS.archiveOrcaWorker as never, timeouts);
    const leader = makeHost({ invokeImpl: async () => { throw new Error('boom'); } });
    await expect(archive(leader.host, 'dev-1::lead', 'w1')).rejects.toThrow('boom');
    expect(leader.invoke).toHaveBeenCalledWith(
      'dev-1',
      'maker:worker:archive',
      [{ leadSessionId: 'lead', workerId: 'w1' }],
      { timeoutMs: 65_000 },
    );
    expect(leader.runOrProxy).toHaveBeenCalledWith(
      'archiveOrcaWorker',
      ['dev-1::lead', 'w1'],
      expect.any(Function),
      { timeoutMs: 85_000 },
    );
    expect(leader.emit).toHaveBeenCalledTimes(2);

    const ping = createEndpointInvoker(
      'ping',
      proxyEndpoint<[value: string], string>({
        normalizeArgs: (value) => [value.trim()],
        local: async (_h, value) => `pong:${value}`,
      }) as never,
      timeouts,
    );
    await expect(ping(leader.host, ' hi ')).resolves.toBe('pong:hi');
    expect(leader.runOrProxy).toHaveBeenLastCalledWith('ping', ['hi'], expect.any(Function));
  });

  it('installs every declarative endpoint on a prototype and registers matching shared hub RPC handlers', async () => {
    class DummyRuntime {
      constructor(readonly host: EndpointHost) {}
    }
    installHostEndpoints(DummyRuntime.prototype, (inst) => inst.host, timeouts);
    const { host, runOrProxy } = makeHost({ proxyResult: [] });
    const instance = new DummyRuntime(host) as DummyRuntime & Record<string, (...args: unknown[]) => Promise<unknown>>;

    const handlers = createSharedNaraRpcHandlers(instance as unknown as NaraRuntime);
    for (const name of HOST_ENDPOINT_NAMES) {
      expect(typeof instance[name]).toBe('function');
      expect(Object.prototype.hasOwnProperty.call(handlers, name)).toBe(true);
    }
    for (const name of UNSCOPED_HOST_ENDPOINT_NAMES) {
      expect(isUnscopedAuthRpcMethod(name satisfies NaraRpcMethod)).toBe(true);
    }

    await expect(handlers.listOrcaWorkers(['dev-1::lead'], makeContext())).resolves.toEqual([]);
    expect(runOrProxy).toHaveBeenCalledWith(
      'listOrcaWorkers',
      ['dev-1::lead'],
      expect.any(Function),
      { retryOnFailover: true, timeoutMs: 90_000 },
    );

    const setEditLock = createEndpointInvoker(
      'setQueuedInputEditLock',
      HOST_ENDPOINTS.setQueuedInputEditLock as never,
      timeouts,
    );
    const editLeader = makeHost({
      invokeImpl: async () => ({
        sessionId: 's1',
        editLockId: 'lease-1',
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: null,
        errorRetryText: null,
      }),
    });
    await expect(
      setEditLock(editLeader.host, 'dev-1::s1', 'c1', true, { editLockId: 'lease-1' }),
    ).resolves.toMatchObject({ editLockId: 'lease-1' });
    expect(editLeader.runOrProxy).toHaveBeenLastCalledWith(
      'setQueuedInputEditLock',
      ['dev-1::s1', 'c1', true, { editLockId: 'lease-1' }],
      expect.any(Function),
    );
    expect(editLeader.invoke).toHaveBeenLastCalledWith(
      'dev-1',
      'maker:input:set-edit-lock',
      ['s1', 'c1', true, { editLockId: 'lease-1' }],
    );
    await setEditLock(editLeader.host, 'dev-1::s1', 'c1', false);
    expect(editLeader.runOrProxy).toHaveBeenLastCalledWith(
      'setQueuedInputEditLock',
      ['dev-1::s1', 'c1', false],
      expect.any(Function),
    );
    expect(editLeader.invoke).toHaveBeenLastCalledWith(
      'dev-1',
      'maker:input:set-edit-lock',
      ['s1', 'c1', false],
    );
  });
});
