import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';
import {
  CREATE_SESSION_AND_ENQUEUE_CHANNEL,
  type CreateSessionAndEnqueueRequest,
} from '@cindy/maker-shared/device-link-contract';

vi.hoisted(() => {
  const map = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    value: storage,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'window', {
    value: { location: { origin: 'https://runcindy.com', protocol: 'https:' } },
    configurable: true,
    writable: true,
  });
});

import { buildUploadedAttachment } from '../../attachments';
import { registerRuntimeI18nBridge } from '../../i18n/runtimeBridge';
import { clearThreadPrStatusCache } from '../../threadPrStatusCache';
import type { RunnerDevice } from '../../types';
import type { BrowserNaraController } from '../browserController';
import { BrowserNaraRuntime } from '../browserRuntime';
import type { BrowserControllerEvent, NaraRuntimeEvent } from '../runtimeContract';
import { isUncertainDeliveryError } from '../tabSyncHub';
import type { BrowserRuntimeContext } from './context';

function getRuntimeContext(runtime: BrowserNaraRuntime): BrowserRuntimeContext {
  return (runtime as unknown as { state: BrowserRuntimeContext }).state;
}

function emitControllerEvent(runtime: BrowserNaraRuntime, event: BrowserControllerEvent): void {
  const controller = runtime.controller as unknown as BrowserNaraController;
  controller.state.emit(event);
}

function makeRunner(overrides: Partial<RunnerDevice> = {}): RunnerDevice {
  return {
    deviceId: 'dev-1',
    name: 'Studio Mac',
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.2.0',
    lastSeenAt: 1_000,
    transport: 'agent-net',
    path: 'direct',
    rttMs: 12,
    linked: true,
    isSelf: false,
    ...overrides,
  };
}

function createTestRuntime(): BrowserNaraRuntime {
  const runtime = new BrowserNaraRuntime();
  vi.spyOn(runtime.controller, 'subscribe').mockResolvedValue(undefined);
  vi.spyOn(runtime.controller, 'unsubscribe').mockResolvedValue(undefined);
  return runtime;
}

describe('createThreadLocal atomic create-and-enqueue', () => {
  const runtimes: BrowserNaraRuntime[] = [];
  const i18nScope = globalThis as { __NARA_I18N_BRIDGE__?: unknown };
  let previousBridge: unknown;

  function track(runtime: BrowserNaraRuntime): BrowserNaraRuntime {
    runtimes.push(runtime);
    return runtime;
  }

  beforeEach(() => {
    previousBridge = i18nScope.__NARA_I18N_BRIDGE__;
    registerRuntimeI18nBridge({
      getActiveLocale: () => 'en',
      translate: (_locale, key) => {
        if (key === 'runtime.errWorkdirNotFound') {
          return 'The remote project directory does not exist. Choose it again.';
        }
        return key;
      },
    });
    clearThreadPrStatusCache();
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()?.dispose();
    }
    i18nScope.__NARA_I18N_BRIDGE__ = previousBridge;
    clearThreadPrStatusCache();
    vi.restoreAllMocks();
  });

  it('creates and enqueues in a single RPC, updates subscriptions, and emits unsent projection', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    const events: NaraRuntimeEvent[] = [];
    runtime.onEvent((ev) => events.push(ev));

    const calls: Array<{ channel: string; args: unknown[]; opts?: unknown }> = [];
    const invokeSpy = vi
      .spyOn(runtime.controller, 'invoke')
      .mockImplementation(async (_deviceId, channel, args = [], opts) => {
        calls.push({ channel, args, opts });
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          const req = args[0] as CreateSessionAndEnqueueRequest;
          return {
            status: 'accepted',
            sessionId: req.id,
            agentKind: req.agentKind,
            workDir: req.workingDir,
            projection: {
              pendingQueue: [],
              unsentInputs: [
                {
                  generation: 'gen-1',
                  item: { clientId: 'cid-atomic-1', text: 'Ship atomic create' },
                },
              ],
              queuePaused: false,
              error: null,
              errorRetryText: null,
              inputDeliveryVersion: 1,
              accepted: true,
            },
          };
        }
        return null;
      });
    const subscribeSpy = vi.spyOn(runtime.controller, 'subscribe');

    const result = await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-atomic-1',
      workingDir: '/work/cindy',
      agentKind: 'codex',
      model: 'gpt-5',
      providerId: 'openai',
      agentDeviceId: 'dev-remote',
      effort: 'high',
      fastMode: true,
      permissionMode: 'auto',
      prompt: 'Ship atomic create',
      clientId: 'cid-atomic-1',
      uiLanguage: 'en',
    });

    expect(result).toEqual({
      threadId: 'dev-1::sess-atomic-1',
      executorId: 'dev-1',
      sessionId: 'sess-atomic-1',
    });
    expect(calls.map((call) => call.channel)).toEqual([
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      'maker:input:get-projection',
    ]);
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    const request = calls[0]!.args[0] as CreateSessionAndEnqueueRequest;
    expect(request).toMatchObject({
      id: 'sess-atomic-1',
      agentKind: 'codex',
      model: 'gpt-5',
      workingDir: '/work/cindy',
      workspaceKind: 'project',
      providerId: 'openai',
      agentDeviceId: 'dev-remote',
      effort: 'high',
      fastMode: true,
      permissionMode: 'auto',
      deferRuntimeStart: true,
      enqueueOpts: { sendAtMs: expect.any(Number) },
      firstMessage: {
        durableDelivery: true,
        clientId: 'cid-atomic-1',
        text: 'Ship atomic create',
        persistedContent: 'Ship atomic create',
        uiLanguage: 'en',
        model: 'gpt-5',
        effort: 'high',
        permissionMode: 'auto',
        workingDir: '/work/cindy',
      },
    });
    expect(subscribeSpy).toHaveBeenCalledWith('dev-1', ['sessions', 'session:sess-atomic-1']);
    expect(ctx.confirmedThreadSubscriptions.has('dev-1::sess-atomic-1')).toBe(true);
    expect(ctx.creationOnlySubscriptions.has('dev-1::sess-atomic-1')).toBe(true);
    expect(
      ctx.liveThreads.getSnapshot('dev-1::sess-atomic-1')?.inputProjection?.unsentInputs,
    ).toHaveLength(1);
    expect(events.some((ev) => ev.type === 'thread-live-state')).toBe(true);
  });

  it('generates a session id when omitted and adopts host-returned sessionId', async () => {
    const runtime = track(createTestRuntime());
    const calls: Array<{ channel: string; args: unknown[] }> = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push({ channel, args });
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return {
          status: 'accepted',
          sessionId: 'host-adopted-id',
          projection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
        };
      }
      return null;
    });

    const result = await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'pi',
      model: 'pi-fast',
      prompt: 'Dialogue prompt',
    });

    const req = calls[0]!.args[0] as CreateSessionAndEnqueueRequest;
    expect(req.id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(req.workspaceKind).toBe('dialogue');
    expect(req.workingDir).toBeUndefined();
    expect(result).toEqual({
      threadId: 'dev-1::host-adopted-id',
      executorId: 'dev-1',
      sessionId: 'host-adopted-id',
    });
  });

  it('falls back to legacy 2-step flow on CHANNEL_NOT_ALLOWED, caches unsupported, and re-probes after reconnect or version upgrade', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    ctx.cachedRunners = [makeRunner({ deviceId: 'dev-1', appVersion: '0.1.150' })];

    const calls: string[] = [];
    let atomicSupported = false;
    let legacyCounter = 0;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push(channel);
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        if (!atomicSupported) {
          throw Object.assign(
            new Error(
              "[CHANNEL_NOT_ALLOWED] channel 'maker:session:create-and-enqueue' not allowed remotely",
            ),
            { code: 'CHANNEL_NOT_ALLOWED', deviceAnswered: true },
          );
        }
        const req = args[0] as CreateSessionAndEnqueueRequest;
        return { status: 'accepted', sessionId: req.id };
      }
      if (channel === 'maker:create-session') {
        legacyCounter += 1;
        return { sessionId: `legacy-${legacyCounter}`, workDir: '/work/cindy' };
      }
      if (channel === 'maker:input:enqueue') {
        return { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null };
      }
      return null;
    });

    const first = await runtime.createThread({
      executorId: 'dev-1',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'First call',
    });
    expect(first.sessionId).toBe('legacy-1');
    expect(calls).toEqual([
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      'maker:create-session',
      'maker:input:enqueue',
    ]);

    calls.length = 0;
    const second = await runtime.createThread({
      executorId: 'dev-1',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'Second call skips atomic',
    });
    expect(second.sessionId).toBe('legacy-2');
    expect(calls).toEqual(['maker:create-session', 'maker:input:enqueue']);

    emitControllerEvent(runtime, {
      type: 'presence',
      data: { deviceId: 'dev-1', online: false, remoteControlEnabled: true },
    });
    emitControllerEvent(runtime, {
      type: 'presence',
      data: {
        deviceId: 'dev-1',
        online: true,
        remoteControlEnabled: true,
        becameConnectable: true,
      },
    });
    atomicSupported = true;

    calls.length = 0;
    const third = await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'reprobed-after-presence',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'Third call re-probes after reconnect',
    });
    expect(third.sessionId).toBe('reprobed-after-presence');
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);

    atomicSupported = false;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'Cache unsupported again',
    });
    expect(calls).toEqual([
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      'maker:create-session',
      'maker:input:enqueue',
    ]);

    ctx.scopeGeneration += 1;
    atomicSupported = true;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'reprobed-after-scope',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'Re-probes after scope change',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);

    atomicSupported = false;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'Cache unsupported before version bump',
    });
    expect(calls).toEqual([
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      'maker:create-session',
      'maker:input:enqueue',
    ]);

    ctx.cachedRunners = [makeRunner({ deviceId: 'dev-1', appVersion: '0.2.1' })];
    atomicSupported = true;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'reprobed-after-version',
      workingDir: '/work/cindy',
      agentKind: 'claude-code',
      model: 'claude-sonnet',
      prompt: 'Re-probes after runner version upgrade',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('falls back and caches on UNKNOWN_CHANNEL and missing local IPC handler, and re-probes on link-closed', async () => {
    for (const errFactory of [
      () =>
        Object.assign(new Error('[UNKNOWN_CHANNEL] maker:session:create-and-enqueue'), {
          code: 'UNKNOWN_CHANNEL',
        }),
      () =>
        Object.assign(
          new Error(
            "[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'maker:session:create-and-enqueue'",
          ),
          { code: 'IPC_ERROR' },
        ),
    ]) {
      const runtime = track(createTestRuntime());
      const calls: string[] = [];
      let supported = false;
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          if (!supported) throw errFactory();
          return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
        }
        if (channel === 'maker:create-session') return { sessionId: 'legacy-s' };
        if (channel === 'maker:input:enqueue') return { pendingQueue: [] };
        return null;
      });

      await runtime.createThread({
        executorId: 'dev-1',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Probe',
      });
      expect(calls).toEqual([
        CREATE_SESSION_AND_ENQUEUE_CHANNEL,
        'maker:create-session',
        'maker:input:enqueue',
      ]);

      calls.length = 0;
      await runtime.createThread({
        executorId: 'dev-1',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Cached skip',
      });
      expect(calls).toEqual(['maker:create-session', 'maker:input:enqueue']);

      emitControllerEvent(runtime, { type: 'link-closed', data: { deviceId: 'dev-1' } });
      supported = true;
      calls.length = 0;
      await runtime.createThread({
        executorId: 'dev-1',
        sessionId: 'after-link-closed',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Re-probe after link closed',
      });
      expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
    }
  });

  it('does not cache unsupported when the host reconnects mid-flight during CHANNEL_NOT_ALLOWED', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let releaseAtomic!: () => void;
    let firstAtomic = true;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push(channel);
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        if (firstAtomic) {
          firstAtomic = false;
          await new Promise<void>((resolve) => {
            releaseAtomic = resolve;
          });
          throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] old host'), {
            code: 'CHANNEL_NOT_ALLOWED',
          });
        }
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      if (channel === 'maker:create-session') return { sessionId: 'legacy-mid' };
      if (channel === 'maker:input:enqueue') return { pendingQueue: [] };
      return null;
    });

    const firstPromise = runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'In-flight during reconnect',
    });
    await vi.waitFor(() => expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL]));
    emitControllerEvent(runtime, { type: 'link-closed', data: { deviceId: 'dev-1' } });
    releaseAtomic();
    await firstPromise;

    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'upgraded-host-1',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Must probe upgraded host',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('falls back cleanly on UNSUPPORTED_CAPABILITY without poisoning subsequent atomic calls', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let failCapabilityOnce = true;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push(channel);
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        if (failCapabilityOnce) {
          failCapabilityOnce = false;
          throw Object.assign(
            new Error('[IPC_ERROR] [UNSUPPORTED_CAPABILITY] Atomic worktree not supported'),
            { code: 'IPC_ERROR' },
          );
        }
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      if (channel === 'maker:create-session') return { sessionId: 'legacy-cap' };
      if (channel === 'maker:input:enqueue') return { pendingQueue: [] };
      return null;
    });

    const fallbackResult = await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Fallback on capability gap',
    });
    expect(fallbackResult.sessionId).toBe('legacy-cap');
    expect(calls).toEqual([
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      'maker:create-session',
      'maker:input:enqueue',
    ]);

    calls.length = 0;
    const nextResult = await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'next-atomic',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Still probes atomic next time',
    });
    expect(nextResult.sessionId).toBe('next-atomic');
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('cancels before dispatch on Stop without attaching createdThread or caching unsupported', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let answerStat!: (value: unknown) => void;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = [], opts) => {
      calls.push(channel);
      if (channel === 'fs:stat-path') {
        return new Promise((resolve) => {
          answerStat = resolve;
        });
      }
      if (channel === 'maker:input:stop') {
        return { pendingQueue: [] };
      }
      opts?.beforeDispatch?.();
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      return null;
    });

    const pending = runtime
      .createThread({
        executorId: 'dev-1',
        sessionId: 'stop-before-dispatch',
        workingDir: '~/repo',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Stop before dispatch',
      })
      .catch((err) => err);

    await vi.waitFor(() => expect(calls).toEqual(['fs:stat-path']));
    await runtime.abortThread('dev-1::stop-before-dispatch');
    answerStat({ kind: 'dir', resolvedPath: '/Users/dev/repo' });

    const error = await pending;
    expect(error).toMatchObject({ code: 'CANCELLED_BY_STOP' });
    expect(error.createdThread).toBeUndefined();
    expect(calls).not.toContain(CREATE_SESSION_AND_ENQUEUE_CHANNEL);
    expect(calls).not.toContain('maker:create-session');
  });

  it('surfaces CANCELLED_BY_STOP with createdThread when Stop races mid-flight and host accepts', async () => {
    const runtime = track(createTestRuntime());
    const calls: Array<{ channel: string; args: unknown[] }> = [];
    let releaseAtomic!: () => void;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push({ channel, args });
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
            projection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
          };
        }
        if (channel === 'maker:input:remove') {
          return { pendingQueue: [], inputDeliveryCancelled: true };
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: true };
        }
        return null;
      });
    });

    const createPromise = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'midflight-stop-accepted',
      workingDir: '/work/cindy',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Cancel mid-flight',
      clientId: 'cid-mid-1',
    });

    await atomicStarted;
    await runtime.abortThread('dev-1::midflight-stop-accepted');
    releaseAtomic();

    await expect(createPromise).rejects.toMatchObject({
      code: 'CANCELLED_BY_STOP',
      createdThread: {
        threadId: 'dev-1::midflight-stop-accepted',
        executorId: 'dev-1',
        sessionId: 'midflight-stop-accepted',
      },
    });
    expect(calls.find((c) => c.channel === 'maker:input:remove')?.args).toEqual([
      'midflight-stop-accepted',
      'cid-mid-1',
      { durableDelivery: true },
    ]);
  });

  it('surfaces CANCELLED_BY_STOP without createdThread and without caching unsupported when Stop races and atomic fails', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let releaseAtomic!: () => void;
    let firstCall = true;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          if (firstCall) {
            firstCall = false;
            resolve();
            await new Promise<void>((r) => {
              releaseAtomic = r;
            });
            throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] late error'), {
              code: 'CHANNEL_NOT_ALLOWED',
            });
          }
          return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
        }
        if (channel === 'maker:input:remove') {
          throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
        }
        return null;
      });
    });

    const createPromise = runtime
      .createThread({
        executorId: 'dev-1',
        sessionId: 'midflight-stop-failed',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Stop while failing',
        clientId: 'cid-mid-fail',
      })
      .catch((err) => err);

    await atomicStarted;
    await expect(runtime.abortThread('dev-1::midflight-stop-failed')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    releaseAtomic();

    const err = await createPromise;
    expect(err).toMatchObject({ code: 'CANCELLED_BY_STOP' });
    expect(err.createdThread).toBeUndefined();
    expect(calls).not.toContain('maker:create-session');

    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'after-stopped-error',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Unsupported was not cached',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('recovers from timeout via wasMessageAccepted and subscribes to the created session', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    const subscribeSpy = vi.spyOn(runtime.controller, 'subscribe');

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        throw Object.assign(new Error('Invoke timed out'), { code: 'TIMEOUT' });
      }
      if (channel === 'local-db:messages:list') {
        return [{ id: 'm-1', clientId: 'cid-timeout-ok', role: 'user', content: 'Hello' }];
      }
      return null;
    });

    const res = await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-timeout-ok',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Hello',
      clientId: 'cid-timeout-ok',
    });

    expect(res).toEqual({
      threadId: 'dev-1::sess-timeout-ok',
      executorId: 'dev-1',
      sessionId: 'sess-timeout-ok',
    });
    expect(subscribeSpy).toHaveBeenCalledWith('dev-1', ['sessions', 'session:sess-timeout-ok']);
    expect(ctx.confirmedThreadSubscriptions.has('dev-1::sess-timeout-ok')).toBe(true);
    expect(ctx.creationOnlySubscriptions.has('dev-1::sess-timeout-ok')).toBe(true);
  });

  it('rethrows timeout without createdThread when wasMessageAccepted returns false', async () => {
    const runtime = track(createTestRuntime());
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        throw Object.assign(new Error('Invoke timed out'), { code: 'TIMEOUT' });
      }
      if (channel === 'local-db:messages:list') return [];
      if (channel === 'maker:input:get-projection') return { pendingQueue: [] };
      return null;
    });

    const err = await runtime
      .createThread({
        executorId: 'dev-1',
        sessionId: 'sess-timeout-miss',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Hello',
        clientId: 'cid-timeout-miss',
      })
      .catch((e) => e);

    expect(err).toMatchObject({ code: 'TIMEOUT' });
    expect(err.createdThread).toBeUndefined();
  });

  it('rejects deleted and archived responses explicitly without subscribing or falling back', async () => {
    for (const status of ['deleted', 'archived'] as const) {
      const runtime = track(createTestRuntime());
      const calls: string[] = [];
      const subscribeSpy = vi.spyOn(runtime.controller, 'subscribe');

      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          return { status, sessionId: `sess-${status}` };
        }
        return null;
      });

      const err = await runtime
        .createThread({
          executorId: 'dev-1',
          sessionId: `sess-${status}`,
          agentKind: 'codex',
          model: 'gpt-5',
          prompt: 'Do not accept',
        })
        .catch((e) => e);

      expect(err).toMatchObject({
        code: status === 'deleted' ? 'SESSION_DELETED' : 'SESSION_ARCHIVED',
      });
      expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL]);
      expect(subscribeSpy).not.toHaveBeenCalled();
    }
  });

  it('localizes remote workingDir errors from atomic create without falling back or caching unsupported', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let failWorkdir = true;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push(channel);
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        if (failWorkdir) {
          throw Object.assign(
            new Error(
              '[IPC_ERROR] [REMOTE_WORKDIR_NOT_FOUND] Remote working directory does not exist.',
            ),
            { code: 'IPC_ERROR', deviceAnswered: true },
          );
        }
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      return null;
    });

    const err = await runtime
      .createThread({
        executorId: 'dev-1',
        workingDir: '/missing/dir',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Open missing dir',
      })
      .catch((e) => e);

    expect(err).toMatchObject({
      code: 'IPC_ERROR',
      message: 'The remote project directory does not exist. Choose it again.',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL]);

    failWorkdir = false;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'valid-dir-after',
      workingDir: '/work/cindy',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Valid dir still uses atomic',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('uses legacy maker:create-session directly when prompt/attachments are empty, model is missing, or agentKind is non-standard', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      calls.push(channel);
      if (channel === 'maker:create-session') return { sessionId: 'legacy-direct' };
      if (channel === 'maker:input:enqueue') return { pendingQueue: [] };
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: '   ',
    });
    expect(calls).toEqual(['maker:create-session']);

    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'codex',
      prompt: 'Missing model',
    });
    expect(calls).toEqual(['maker:create-session', 'maker:input:enqueue']);

    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'custom-engine',
      model: 'custom-1',
      prompt: 'Non-standard agentKind',
    });
    expect(calls).toEqual(['maker:create-session', 'maker:input:enqueue']);
  });

  it('supports attachment-only atomic create with attachment timeout budget', async () => {
    const runtime = track(createTestRuntime());
    const img = buildUploadedAttachment({
      ossKey: 'agent-net-v3/slot/img',
      name: 'screen.png',
      size: 1024 * 1024,
      sha256: 'a'.repeat(64),
      mimeType: 'image/png',
    });
    const calls: Array<{ channel: string; args: unknown[]; opts?: Record<string, unknown> }> = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = [], opts) => {
      calls.push({ channel, args, opts: opts as Record<string, unknown> | undefined });
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-attach-1',
      workingDir: '/work/cindy',
      agentKind: 'acp',
      providerId: 'acp-plugin:antigravity:agy',
      model: 'gemini-4-neon',
      attachments: [img],
      clientId: 'cid-attach-1',
    });

    expect(calls.map((c) => c.channel)).toEqual([
      CREATE_SESSION_AND_ENQUEUE_CHANNEL,
      'maker:input:get-projection',
    ]);
    expect(calls[0]!.opts?.timeoutMs).toEqual(expect.any(Number));
    const req = calls[0]!.args[0] as CreateSessionAndEnqueueRequest;
    expect(req.agentKind).toBe('acp');
    expect(req.firstMessage).toMatchObject({
      durableDelivery: true,
      clientId: 'cid-attach-1',
      files: [img],
      createOpts: {
        agentKind: 'claude-code',
        providerId: 'acp-plugin:antigravity:agy',
      },
    });
  });

  it('does not cache unsupported for workingDir guard refusals or path substrings containing CHANNEL_NOT_ALLOWED', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let attempt = 0;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push(channel);
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        attempt += 1;
        if (attempt === 1) {
          throw Object.assign(
            new Error(
              '[CHANNEL_NOT_ALLOWED] workingDir not allowed for remote maker:session:create-and-enqueue',
            ),
            { code: 'CHANNEL_NOT_ALLOWED', deviceAnswered: true },
          );
        }
        if (attempt === 2) {
          throw Object.assign(
            new Error(
              '[IPC_ERROR] [REMOTE_WORKDIR_NOT_FOUND] /Users/dev/[CHANNEL_NOT_ALLOWED]',
            ),
            { code: 'IPC_ERROR', deviceAnswered: true },
          );
        }
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      return null;
    });

    await expect(
      runtime.createThread({
        executorId: 'dev-1',
        workingDir: '/forbidden',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'First',
      }),
    ).rejects.toThrow('workingDir not allowed');
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL]);

    calls.length = 0;
    await expect(
      runtime.createThread({
        executorId: 'dev-1',
        workingDir: '/Users/dev/[CHANNEL_NOT_ALLOWED]',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Second',
      }),
    ).rejects.toThrow('The remote project directory does not exist. Choose it again.');
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL]);

    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'still-atomic',
      workingDir: '/work/cindy',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Third',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('re-probes after link-accept capability change and when directory snapshot disagrees with cachedRunners version', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    ctx.cachedRunners = [makeRunner({ deviceId: 'dev-1', appVersion: '0.1.150' })];

    const calls: string[] = [];
    let supported = false;
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      calls.push(channel);
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        if (!supported) {
          throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] old'), {
            code: 'CHANNEL_NOT_ALLOWED',
          });
        }
        return { status: 'accepted', sessionId: (args[0] as CreateSessionAndEnqueueRequest).id };
      }
      if (channel === 'maker:create-session') return { sessionId: 'legacy-1' };
      if (channel === 'maker:input:enqueue') return { pendingQueue: [] };
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Initial probe',
    });

    emitControllerEvent(runtime, {
      type: 'link-accept',
      data: {
        deviceId: 'dev-1',
        appVersion: '0.2.0',
        allowlistHash: 'new-allowlist-hash',
        capabilities: [],
      },
    });
    supported = true;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'reprobed-link-accept',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'After link-accept',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);

    supported = false;
    await runtime.createThread({
      executorId: 'dev-1',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Cache unsupported again',
    });

    vi.spyOn(runtime.controller, 'getLatestDirectorySnapshot').mockReturnValue({
      runners: [makeRunner({ deviceId: 'dev-1', appVersion: '0.2.5' })],
      directoryConfirmed: true,
      directoryComplete: true,
      presenceEpoch: 2,
    });
    supported = true;
    calls.length = 0;
    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'reprobed-dir-snapshot',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'After directory snapshot disagrees with cachedRunners',
    });
    expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
  });

  it('skips subscribing and applying unsent projection if scopeGeneration changes mid-flight', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    const events: NaraRuntimeEvent[] = [];
    runtime.onEvent((ev) => events.push(ev));
    const subscribeSpy = vi.spyOn(runtime.controller, 'subscribe');
    let releaseAtomic!: () => void;

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        await new Promise<void>((resolve) => {
          releaseAtomic = resolve;
        });
        return {
          status: 'accepted',
          sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          projection: {
            pendingQueue: [],
            unsentInputs: [{ generation: 'g1', item: { clientId: 'cid-stale-scope', text: 'Hi' } }],
            queuePaused: false,
            error: null,
            errorRetryText: null,
          },
        };
      }
      return null;
    });

    const pending = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-stale-scope',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Hi',
      clientId: 'cid-stale-scope',
    });
    await vi.waitFor(() => expect(releaseAtomic).toBeDefined());
    ctx.scopeGeneration += 1;
    releaseAtomic();
    await pending;

    expect(subscribeSpy).not.toHaveBeenCalled();
    expect(ctx.confirmedThreadSubscriptions.has('dev-1::sess-stale-scope')).toBe(false);
    expect(ctx.liveThreads.getSnapshot('dev-1::sess-stale-scope')).toBeNull();
    expect(events.some((ev) => ev.type === 'thread-live-state')).toBe(false);
  });

  it('retries remote remove and stop after acceptance when earlier Stop failed with NOT_FOUND before session creation', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    const events: NaraRuntimeEvent[] = [];
    runtime.onEvent((ev) => events.push(ev));
    const calls: Array<{ channel: string; args: unknown[] }> = [];
    let releaseAtomic!: () => void;
    let sessionExistsOnHost = false;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push({ channel, args });
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          sessionExistsOnHost = true;
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
            projection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
          };
        }
        if (channel === 'maker:input:remove') {
          if (!sessionExistsOnHost) {
            throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
          }
          return { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null };
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: true, error: null, errorRetryText: null };
        }
        return null;
      });
    });

    const createPromise = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-stop-before-row',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Must stop on host after acceptance',
      clientId: 'cid-stop-row',
    });

    await atomicStarted;
    await expect(runtime.abortThread('dev-1::sess-stop-before-row')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(calls.some((c) => c.channel === 'maker:input:stop')).toBe(false);

    releaseAtomic();
    await expect(createPromise).rejects.toMatchObject({
      code: 'CANCELLED_BY_STOP',
      createdThread: {
        threadId: 'dev-1::sess-stop-before-row',
        executorId: 'dev-1',
        sessionId: 'sess-stop-before-row',
      },
    });
    expect(calls.filter((c) => c.channel === 'maker:input:remove')).toHaveLength(2);
    expect(calls.find((c) => c.channel === 'maker:input:stop')?.args).toEqual([
      'sess-stop-before-row',
      { keepQueue: true, pauseQueue: true, stopRequestId: expect.any(String) },
    ]);
    expect(calls.some((c) => c.channel === 'maker:input:get-projection')).toBe(false);
    expect(
      ctx.liveThreads.getSnapshot('dev-1::sess-stop-before-row')?.inputProjection?.queuePaused,
    ).toBe(true);
    expect(events.some((ev) => ev.type === 'thread-live-state')).toBe(true);
  });

  it('retries remote stop when Stop failed with NOT_FOUND and atomic create timed out after host acceptance', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let releaseAtomic!: () => void;
    let sessionExistsOnHost = false;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          sessionExistsOnHost = true;
          throw Object.assign(new Error('Invoke timed out'), { code: 'TIMEOUT' });
        }
        if (channel === 'maker:input:remove') {
          if (!sessionExistsOnHost) {
            throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
          }
          return { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null };
        }
        if (channel === 'local-db:messages:list') {
          return [{ id: 'm-1', clientId: 'cid-timeout-stop', role: 'user', content: 'Hi' }];
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: true, error: null, errorRetryText: null };
        }
        return null;
      });
    });

    const createPromise = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-timeout-stop',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Hi',
      clientId: 'cid-timeout-stop',
    });

    await atomicStarted;
    await expect(runtime.abortThread('dev-1::sess-timeout-stop')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    releaseAtomic();

    await expect(createPromise).rejects.toMatchObject({
      code: 'CANCELLED_BY_STOP',
      createdThread: {
        threadId: 'dev-1::sess-timeout-stop',
        executorId: 'dev-1',
        sessionId: 'sess-timeout-stop',
      },
    });
    expect(calls).toContain('maker:input:stop');
  });

  it('reconciles fast post-enqueue queue error after subscribing without overwriting newer live projections', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    const events: NaraRuntimeEvent[] = [];
    runtime.onEvent((ev) => events.push(ev));

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return {
          status: 'accepted',
          sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          projection: {
            pendingQueue: [{ clientId: 'cid-fast-err', text: 'Run' }],
            queuePaused: false,
            error: null,
            errorRetryText: null,
            queueSnapshot: { host: 'host-1', sequence: 1 },
          },
        };
      }
      if (channel === 'maker:input:get-projection') {
        return {
          pendingQueue: [{ clientId: 'cid-fast-err', text: 'Run' }],
          queuePaused: true,
          error: 'Auth required',
          errorRetryText: 'Run',
          queueSnapshot: { host: 'host-1', sequence: 2 },
        };
      }
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-fast-err',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Run',
      clientId: 'cid-fast-err',
    });

    await vi.waitFor(() => {
      expect(ctx.liveThreads.getSnapshot('dev-1::sess-fast-err')?.inputProjection).toMatchObject({
        queuePaused: true,
        error: 'Auth required',
        queueSnapshot: { host: 'host-1', sequence: 2 },
      });
    });
    expect(events.some((ev) => ev.type === 'thread-live-state')).toBe(true);

    let resolveLateProjection!: (value: unknown) => void;
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return {
          status: 'accepted',
          sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          projection: {
            pendingQueue: [],
            queuePaused: false,
            error: null,
            errorRetryText: null,
            queueSnapshot: { host: 'host-1', sequence: 1 },
          },
        };
      }
      if (channel === 'maker:input:get-projection') {
        return new Promise((resolve) => {
          resolveLateProjection = resolve;
        });
      }
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-newer-live',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Run',
      clientId: 'cid-newer-live',
    });
    await vi.waitFor(() => expect(resolveLateProjection).toBeDefined());

    ctx.liveThreads.applyInputProjection('dev-1::sess-newer-live', {
      pendingQueue: [],
      queuePaused: false,
      error: 'Newer live error',
      errorRetryText: null,
      queueSnapshot: { host: 'host-1', sequence: 3 },
    });
    resolveLateProjection({
      pendingQueue: [],
      queuePaused: true,
      error: 'Stale error',
      errorRetryText: null,
      queueSnapshot: { host: 'host-1', sequence: 2 },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(ctx.liveThreads.getSnapshot('dev-1::sess-newer-live')?.inputProjection).toMatchObject({
      error: 'Newer live error',
      queueSnapshot: { host: 'host-1', sequence: 3 },
    });
  });

  it('rejects stale atomic fallback with SESSION_CHANGED when account scope changes mid-flight', async () => {
    for (const err of [
      Object.assign(new Error('[CHANNEL_NOT_ALLOWED] old'), { code: 'CHANNEL_NOT_ALLOWED' }),
      Object.assign(new Error('[IPC_ERROR] [UNSUPPORTED_CAPABILITY] cap'), { code: 'IPC_ERROR' }),
    ]) {
      const runtime = track(createTestRuntime());
      const ctx = getRuntimeContext(runtime);
      const calls: string[] = [];
      let releaseAtomic!: () => void;

      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          await new Promise<void>((resolve) => {
            releaseAtomic = resolve;
          });
          throw err;
        }
        return null;
      });

      const pending = runtime
        .createThread({
          executorId: 'dev-1',
          agentKind: 'codex',
          model: 'gpt-5',
          prompt: 'Must not replay in new account',
        })
        .catch((e) => e);

      await vi.waitFor(() => expect(releaseAtomic).toBeDefined());
      ctx.scopeGeneration += 1;
      releaseAtomic();

      const caught = await pending;
      expect(caught).toMatchObject({ code: 'SESSION_CHANGED' });
      expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL]);
    }
  });

  it('does not cache unsupported against an upgraded fingerprint when link-accept or version updates mid-flight', async () => {
    for (const mutateMidFlight of [
      (runtime: BrowserNaraRuntime) => {
        emitControllerEvent(runtime, {
          type: 'link-accept',
          data: {
            deviceId: 'dev-1',
            appVersion: '0.2.5',
            allowlistHash: 'upgraded-hash',
            capabilities: [],
          },
        });
      },
      (runtime: BrowserNaraRuntime) => {
        getRuntimeContext(runtime).cachedRunners = [
          makeRunner({ deviceId: 'dev-1', appVersion: '0.2.5' }),
        ];
      },
    ]) {
      const runtime = track(createTestRuntime());
      const ctx = getRuntimeContext(runtime);
      ctx.cachedRunners = [makeRunner({ deviceId: 'dev-1', appVersion: '0.1.150' })];
      const calls: string[] = [];
      let releaseAtomic!: () => void;
      let firstAtomic = true;

      vi.spyOn(runtime.controller, 'invoke').mockImplementation(
        async (_deviceId, channel, args = [], opts) => {
          calls.push(channel);
          opts?.beforeDispatch?.();
          if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
            if (firstAtomic) {
              firstAtomic = false;
              await new Promise<void>((resolve) => {
                releaseAtomic = resolve;
              });
              throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] old host'), {
                code: 'CHANNEL_NOT_ALLOWED',
              });
            }
            return {
              status: 'accepted',
              sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
            };
          }
          if (channel === 'maker:create-session') return { sessionId: 'legacy-1' };
          if (channel === 'maker:input:enqueue') return { pendingQueue: [] };
          return null;
        },
      );

      const firstPromise = runtime.createThread({
        executorId: 'dev-1',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'In-flight probe',
      });
      await vi.waitFor(() => expect(releaseAtomic).toBeDefined());
      mutateMidFlight(runtime);
      releaseAtomic();
      await firstPromise;

      calls.length = 0;
      await runtime.createThread({
        executorId: 'dev-1',
        sessionId: 'reprobed-after-midflight-upgrade',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Must probe upgraded host',
      });
      expect(calls).toEqual([CREATE_SESSION_AND_ENQUEUE_CHANNEL, 'maker:input:get-projection']);
    }
  });

  it('localizes deleted, archived, and invalid-response atomic errors via runtime i18n bridge', async () => {
    registerRuntimeI18nBridge({
      getActiveLocale: () => 'zh-CN',
      translate: (_locale, key) => {
        if (key === 'threadMenu.toast.deleted') return '对话已删除';
        if (key === 'threadMenu.toast.archived') return '对话已归档';
        if (key === 'runtime.errSendUnconfirmed') return '无法确认消息是否已发送';
        return key;
      },
    });
    const cases: Array<{ response: unknown; code: string; message: string }> = [
      { response: { status: 'deleted', sessionId: 's1' }, code: 'SESSION_DELETED', message: '对话已删除' },
      { response: { status: 'archived', sessionId: 's2' }, code: 'SESSION_ARCHIVED', message: '对话已归档' },
      { response: null, code: 'INVALID_RESPONSE', message: '无法确认消息是否已发送' },
    ];
    for (const item of cases) {
      const runtime = track(createTestRuntime());
      vi.spyOn(runtime.controller, 'invoke').mockResolvedValue(item.response);
      const err = await runtime
        .createThread({
          executorId: 'dev-1',
          agentKind: 'codex',
          model: 'gpt-5',
          prompt: 'Hi',
        })
        .catch((e) => e);
      expect(err).toMatchObject({ code: item.code, message: item.message });
      expect(isUncertainDeliveryError(err)).toBe(item.code === 'INVALID_RESPONSE');
    }
  });

  it('propagates unconfirmed stop error with createdThread when both stop reconciliation calls fail', async () => {
    const runtime = track(createTestRuntime());
    let releaseAtomic!: () => void;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          };
        }
        if (channel === 'maker:input:remove') {
          throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
        }
        if (channel === 'maker:input:stop') {
          throw Object.assign(new Error('Device offline'), { code: 'DEVICE_OFFLINE' });
        }
        return null;
      });
    });

    const createPromise = runtime
      .createThread({
        executorId: 'dev-1',
        sessionId: 'sess-stop-reconcile-fail',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Stop fails remotely',
        clientId: 'cid-stop-reconcile-fail',
      })
      .catch((err) => err);

    await atomicStarted;
    await expect(runtime.abortThread('dev-1::sess-stop-reconcile-fail')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    releaseAtomic();

    const err = await createPromise;
    expect(err.code).not.toBe('CANCELLED_BY_STOP');
    expect(err).toMatchObject({
      code: 'DEVICE_OFFLINE',
      uncertainDelivery: true,
      createdThread: {
        threadId: 'dev-1::sess-stop-reconcile-fail',
        executorId: 'dev-1',
        sessionId: 'sess-stop-reconcile-fail',
      },
    });
    expect(isUncertainDeliveryError(err)).toBe(true);
  });

  it('handles in-flight transport drops by checking acceptance and marking uncertain delivery when unconfirmed', async () => {
    const runtimeAccepted = track(createTestRuntime());
    const subscribeSpy = vi.spyOn(runtimeAccepted.controller, 'subscribe');
    vi.spyOn(runtimeAccepted.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        const err = new DeviceLinkError('DEVICE_OFFLINE', 'Connection dropped in flight');
        err.inFlight = true;
        throw err;
      }
      if (channel === 'local-db:messages:list') {
        return [{ id: 'm-1', clientId: 'cid-inflight-ok', role: 'user', content: 'Hi' }];
      }
      return null;
    });

    const recovered = await runtimeAccepted.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-inflight-ok',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Hi',
      clientId: 'cid-inflight-ok',
    });
    expect(recovered).toEqual({
      threadId: 'dev-1::sess-inflight-ok',
      executorId: 'dev-1',
      sessionId: 'sess-inflight-ok',
    });
    expect(subscribeSpy).toHaveBeenCalledWith('dev-1', ['sessions', 'session:sess-inflight-ok']);

    const runtimeUnconfirmed = track(createTestRuntime());
    vi.spyOn(runtimeUnconfirmed.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        const err = new DeviceLinkError('DEVICE_OFFLINE', 'Connection dropped in flight');
        err.inFlight = true;
        throw err;
      }
      if (channel === 'local-db:messages:list') return [];
      if (channel === 'maker:input:get-projection') return { pendingQueue: [] };
      return null;
    });

    const caught = await runtimeUnconfirmed
      .createThread({
        executorId: 'dev-1',
        sessionId: 'sess-inflight-miss',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Hi',
        clientId: 'cid-inflight-miss',
      })
      .catch((err) => err);
    expect(caught).toMatchObject({ code: 'DEVICE_OFFLINE', uncertainDelivery: true });
    expect(isUncertainDeliveryError(caught)).toBe(true);
    expect(caught.createdThread).toBeUndefined();
  });

  it('does not replay maker:input:stop when the original abortThread stop already succeeded', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let releaseAtomic!: () => void;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
            projection: { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null },
          };
        }
        if (channel === 'maker:input:remove') {
          return { pendingQueue: [], queuePaused: false, inputDeliveryCancelled: false };
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: true, turnInProgress: false };
        }
        return null;
      });
    });

    const createPromise = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-stop-once',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Already started then stopped',
      clientId: 'cid-stop-once',
    });

    await atomicStarted;
    await runtime.abortThread('dev-1::sess-stop-once');
    releaseAtomic();

    await expect(createPromise).rejects.toMatchObject({
      code: 'CANCELLED_BY_STOP',
      createdThread: {
        threadId: 'dev-1::sess-stop-once',
        executorId: 'dev-1',
        sessionId: 'sess-stop-once',
      },
    });
    expect(calls.filter((c) => c === 'maker:input:stop')).toHaveLength(1);
  });

  it('reconciles ordinary pendingQueue items after late subscribe and preserves newer live turn state', async () => {
    const runtime = track(createTestRuntime());
    const ctx = getRuntimeContext(runtime);
    const events: NaraRuntimeEvent[] = [];
    runtime.onEvent((ev) => events.push(ev));

    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return {
          status: 'accepted',
          sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          projection: {
            pendingQueue: [],
            queuePaused: false,
            error: null,
            errorRetryText: null,
            queueSnapshot: { host: 'host-1', sequence: 1 },
          },
        };
      }
      if (channel === 'maker:input:get-projection') {
        return {
          pendingQueue: [{ clientId: 'cid-pending-q', text: 'Queued item' }],
          queuePaused: false,
          error: null,
          errorRetryText: null,
          queueSnapshot: { host: 'host-1', sequence: 2 },
        };
      }
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-pending-q',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Queued item',
      clientId: 'cid-pending-q',
    });

    await vi.waitFor(() => {
      expect(ctx.liveThreads.getSnapshot('dev-1::sess-pending-q')?.inputProjection).toMatchObject({
        pendingQueue: [{ clientId: 'cid-pending-q', text: 'Queued item' }],
        queueSnapshot: { host: 'host-1', sequence: 2 },
      });
    });

    let resolveLateProj!: (value: unknown) => void;
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
      if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
        return {
          status: 'accepted',
          sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          projection: {
            pendingQueue: [],
            queuePaused: false,
            error: null,
            errorRetryText: null,
            queueSnapshot: { host: 'host-1', sequence: 1 },
          },
        };
      }
      if (channel === 'maker:input:get-projection') {
        return new Promise((resolve) => {
          resolveLateProj = resolve;
        });
      }
      return null;
    });

    await runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-preserve-turn',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Run turn',
      clientId: 'cid-preserve-turn',
    });
    await vi.waitFor(() => expect(resolveLateProj).toBeDefined());

    ctx.liveThreads.applyRemotePush({
      kind: 'running-status-changed',
      deviceId: 'dev-1',
      sessionId: 'sess-preserve-turn',
      threadId: 'dev-1::sess-preserve-turn',
      running: true,
    });
    resolveLateProj({
      pendingQueue: [],
      queuePaused: true,
      turnInProgress: false,
      error: 'Old paused state',
      errorRetryText: null,
      queueSnapshot: { host: 'host-1', sequence: 2 },
    });
    await Promise.resolve();
    await Promise.resolve();

    const snap = ctx.liveThreads.getSnapshot('dev-1::sess-preserve-turn');
    expect(snap?.inTurn).toBe(true);
    expect(snap?.inputProjection).toMatchObject({
      queuePaused: true,
      turnInProgress: true,
      error: 'Old paused state',
    });
  });

  it('localizes AUTH_REQUIRED provider refusals from atomic create via runtime i18n bridge', async () => {
    registerRuntimeI18nBridge({
      getActiveLocale: () => 'zh-CN',
      translate: (_locale, key) => {
        if (key === 'thread.error.codexAuthRequired') return 'Codex 需要授权。';
        if (key === 'thread.error.piGatewayAuthUnavailable') return '模型来源已断开，请切换其他模型。';
        return key;
      },
    });

    const runtime = track(createTestRuntime());
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async () => {
      throw Object.assign(
        new Error('[IPC_ERROR] [PRECONDITION_FAILED] [AUTH_REQUIRED] No authenticated provider for codex'),
        { code: 'IPC_ERROR', deviceAnswered: true },
      );
    });

    await expect(
      runtime.createThread({
        executorId: 'dev-1',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Hi',
      }),
    ).rejects.toThrow('Codex 需要授权。');

    await expect(
      runtime.createThread({
        executorId: 'dev-1',
        agentKind: 'claude-code',
        model: 'claude-sonnet',
        prompt: 'Hi',
      }),
    ).rejects.toThrow('模型来源已断开，请切换其他模型。');
  });

  it('does not report cancellation when durable remove fails and stop projection still contains the queued message', async () => {
    const runtime = track(createTestRuntime());
    let releaseAtomic!: () => void;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          };
        }
        if (channel === 'maker:input:remove') {
          throw Object.assign(new Error('Remove failed'), { code: 'IPC_ERROR' });
        }
        if (channel === 'maker:input:stop') {
          return {
            pendingQueue: [{ clientId: 'cid-still-queued', text: 'Keep attachments' }],
            queuePaused: true,
            turnInProgress: false,
          };
        }
        return null;
      });
    });

    const createPromise = runtime
      .createThread({
        executorId: 'dev-1',
        sessionId: 'sess-still-queued',
        agentKind: 'codex',
        model: 'gpt-5',
        prompt: 'Keep attachments',
        clientId: 'cid-still-queued',
      })
      .catch((err) => err);

    await atomicStarted;
    await expect(runtime.abortThread('dev-1::sess-still-queued')).rejects.toMatchObject({
      code: 'IPC_ERROR',
    });
    releaseAtomic();

    const err = await createPromise;
    expect(err.code).not.toBe('CANCELLED_BY_STOP');
    expect(err).toMatchObject({
      code: 'IPC_ERROR',
      uncertainDelivery: true,
      createdThread: {
        threadId: 'dev-1::sess-still-queued',
        executorId: 'dev-1',
        sessionId: 'sess-still-queued',
      },
    });
    expect(isUncertainDeliveryError(err)).toBe(true);
  });

  it('reconciles an outstanding Stop immediately before awaiting subscription', async () => {
    const runtime = track(createTestRuntime());
    const order: string[] = [];
    let releaseAtomic!: () => void;
    let sessionExists = false;

    vi.spyOn(runtime.controller, 'subscribe').mockImplementation(async () => {
      order.push('subscribe');
      await new Promise<void>(() => undefined);
    });

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        order.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          sessionExists = true;
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          };
        }
        if (channel === 'maker:input:remove') {
          if (!sessionExists) {
            throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
          }
          return { pendingQueue: [], inputDeliveryCancelled: true };
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: false, turnInProgress: false };
        }
        return null;
      });
    });

    const createPromise = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-stop-before-sub',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Stop before subscribe',
      clientId: 'cid-stop-before-sub',
    });

    await atomicStarted;
    await expect(runtime.abortThread('dev-1::sess-stop-before-sub')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    releaseAtomic();

    await expect(createPromise).rejects.toMatchObject({
      code: 'CANCELLED_BY_STOP',
      createdThread: {
        threadId: 'dev-1::sess-stop-before-sub',
        executorId: 'dev-1',
        sessionId: 'sess-stop-before-sub',
      },
    });
    expect(order).not.toContain('subscribe');
    expect(order).toContain('maker:input:stop');
  });

  it('does not replay maker:input:stop when original abortThread stop succeeded with an empty unpaused projection', async () => {
    const runtime = track(createTestRuntime());
    const calls: string[] = [];
    let releaseAtomic!: () => void;

    const atomicStarted = new Promise<void>((resolve) => {
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push(channel);
        if (channel === CREATE_SESSION_AND_ENQUEUE_CHANNEL) {
          resolve();
          await new Promise<void>((r) => {
            releaseAtomic = r;
          });
          return {
            status: 'accepted',
            sessionId: (args[0] as CreateSessionAndEnqueueRequest).id,
          };
        }
        if (channel === 'maker:input:remove') {
          return { pendingQueue: [], queuePaused: false, inputDeliveryCancelled: false };
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: false, turnInProgress: false };
        }
        return null;
      });
    });

    const createPromise = runtime.createThread({
      executorId: 'dev-1',
      sessionId: 'sess-stop-unpaused',
      agentKind: 'codex',
      model: 'gpt-5',
      prompt: 'Already started then stopped with empty queue',
      clientId: 'cid-stop-unpaused',
    });

    await atomicStarted;
    await runtime.abortThread('dev-1::sess-stop-unpaused');
    releaseAtomic();

    await expect(createPromise).rejects.toMatchObject({
      code: 'CANCELLED_BY_STOP',
      createdThread: {
        threadId: 'dev-1::sess-stop-unpaused',
        executorId: 'dev-1',
        sessionId: 'sess-stop-unpaused',
      },
    });
    expect(calls.filter((c) => c === 'maker:input:stop')).toHaveLength(1);
  });
});
