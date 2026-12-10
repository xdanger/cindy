import { describe, expect, it, vi } from 'vitest';
import { createDemoRuntime } from '../dev/demoRuntime';
import {
  createRpcDispatcher,
  createSharedNaraRpcHandlers,
  isUnscopedAuthRpcMethod,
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
    } as unknown as NaraRuntime;
    const handlers = createSharedNaraRpcHandlers(runtime);

    await handlers.loadOlderThreadMessages(['dev::s1', undefined], ctx);
    expect(runtime.loadOlderThreadMessages).toHaveBeenCalledWith('dev::s1', {});

    const workRef = { key: 'work-1', firstMessageId: 'm1', lastMessageId: 'm2' };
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
    const internal = demo as unknown as {
      handleHubRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown>;
    };
    const ctx = makeContext();

    try {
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

  it('skips enumerable accessor getters without invoking them during serialization', () => {
    const topGetter = vi.fn(() => {
      throw new Error('top getter exploded');
    });
    const nestedGetter = vi.fn(() => {
      throw new Error('nested getter exploded');
    });
    const arrayGetter = vi.fn(() => {
      throw new Error('array getter exploded');
    });
    const nested: Record<string, unknown> = { ok: true };
    Object.defineProperty(nested, 'boom', {
      get: nestedGetter,
      enumerable: true,
    });
    const list: unknown[] = ['first'];
    Object.defineProperty(list, 1, {
      get: arrayGetter,
      enumerable: true,
    });
    const err = Object.assign(new Error('Handler failed'), {
      code: 'HANDLER_FAILED',
      nested,
      list,
    });
    Object.defineProperty(err, 'computed', {
      get: topGetter,
      enumerable: true,
    });

    const serialized = serializeRpcError(err);
    expect(topGetter).not.toHaveBeenCalled();
    expect(nestedGetter).not.toHaveBeenCalled();
    expect(arrayGetter).not.toHaveBeenCalled();
    expect(serialized).toEqual({
      message: 'Handler failed',
      code: 'HANDLER_FAILED',
      extra: {
        nested: { ok: true },
        list: ['first', undefined],
      },
    });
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
  });
});
