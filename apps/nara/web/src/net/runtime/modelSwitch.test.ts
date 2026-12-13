import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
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
}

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
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'window', {
    value: { location: { origin: 'https://runcindy.com', protocol: 'https:' } },
    configurable: true,
    writable: true,
  });
});

import { BrowserNaraRuntime } from '../browserRuntime';

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('runtime modelSwitch race hardening', () => {
  const runtimes: BrowserNaraRuntime[] = [];

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', {
      location: { origin: 'https://runcindy.com', protocol: 'https:' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
  });

  afterEach(() => {
    while (runtimes.length > 0) {
      runtimes.pop()!.dispose();
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function makeRuntime(): BrowserNaraRuntime {
    const rt = new BrowserNaraRuntime();
    runtimes.push(rt);
    return rt;
  }

  it('refetches authoritative session and intent when maker:set-model returns superseded', async () => {
    const rt = makeRuntime();
    const threadId = 'dev-1::s-superseded-set-model';
    rt.state.threadMessagesMemCache.set(threadId, {
      threadId,
      executorId: 'dev-1',
      sessionId: 's-superseded-set-model',
      session: {
        id: 's-superseded-set-model',
        agentKind: 'cc',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    const channels: string[] = [];
    vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      channels.push(channel);
      if (channel === 'maker:set-model') {
        return { superseded: true };
      }
      if (channel === 'local-db:sessions:get') {
        return {
          id: 's-superseded-set-model',
          agentKind: 'cc',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          agentDeviceId: null,
          effort: 'high',
          fastMode: true,
        };
      }
      if (channel === 'maker:get-session-agent-switch-intent') {
        return {
          targetAgentKind: 'codex',
          model: 'gpt-6.3-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: false,
        };
      }
      return null;
    });

    const res = await rt.switchThreadModel(threadId, {
      targetAgentKind: 'claude-code',
      model: 'claude-haiku-4-5',
      providerId: 'anthropic',
      effort: 'low',
      fastMode: false,
    });

    expect(channels).toEqual([
      'maker:set-model',
      'local-db:sessions:get',
      'maker:get-session-agent-switch-intent',
    ]);
    expect(res).toEqual({
      deferred: false,
      superseded: true,
      hostPatchedDuringSwitch: true,
      authoritativeRoute: {
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        agentDeviceId: null,
        agentKind: 'cc',
      },
      authoritativeState: {
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        agentDeviceId: null,
        effort: 'high',
        fastMode: true,
      },
      intentReconciled: true,
      kind: 'set-model',
      intent: {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: false,
      },
    });
    expect(rt.peekCachedThreadMessages(threadId)?.session).toMatchObject({
      model: 'claude-opus-5-5',
      effort: 'high',
      fastMode: true,
    });
  });

  it('refetches authoritative session and intent when maker:switch-session-agent returns sameEngineSuperseded', async () => {
    const rt = makeRuntime();
    const threadId = 'dev-1::s-superseded-agent';
    rt.state.threadMessagesMemCache.set(threadId, {
      threadId,
      executorId: 'dev-1',
      sessionId: 's-superseded-agent',
      session: {
        id: 's-superseded-agent',
        agentKind: 'cc',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:switch-session-agent') {
        return { sameEngineSuperseded: true };
      }
      if (channel === 'local-db:sessions:get') {
        return {
          id: 's-superseded-agent',
          agentKind: 'codex',
          model: 'gpt-6.3-astra',
          providerId: 'openai',
          agentDeviceId: null,
          effort: 'high',
          fastMode: false,
        };
      }
      if (channel === 'maker:get-session-agent-switch-intent') {
        throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
      }
      return null;
    });

    const res = await rt.switchThreadModel(
      threadId,
      {
        targetAgentKind: 'pi',
        model: 'auto',
        providerId: 'xd',
        effort: 'medium',
        fastMode: false,
      },
      {
        pendingIntent: {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
        },
      },
    );

    expect(res.superseded).toBe(true);
    expect(res.intentReconciled).toBe(true);
    expect(res.intent).toBeNull();
    expect(res.authoritativeState).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      effort: 'high',
    });
    expect(rt.peekCachedThreadMessages(threadId)?.session).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
    });
  });

  it('fences stale superseded refetch fields and intent against newer concurrent host pushes', async () => {
    const rt = makeRuntime();
    const threadId = 'dev-1::s-fence';
    rt.state.threadMessagesMemCache.set(threadId, {
      threadId,
      executorId: 'dev-1',
      sessionId: 's-fence',
      session: {
        id: 's-fence',
        agentKind: 'cc',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    const sessionRead = createDeferred<Record<string, unknown>>();
    const intentRead = createDeferred<unknown>();

    vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:set-model') return { superseded: true };
      if (channel === 'local-db:sessions:get') return sessionRead.promise;
      if (channel === 'maker:get-session-agent-switch-intent') return intentRead.promise;
      return null;
    });

    const pending = rt.switchThreadModel(threadId, {
      targetAgentKind: 'claude-code',
      model: 'claude-haiku-4-5',
      providerId: 'anthropic',
    });

    await Promise.resolve();
    await Promise.resolve();

    rt.state.recordSessionModelFields(threadId, { model: 'claude-opus-5-5' }, { fromHost: true });
    rt.state.sessionModelIntentPatchVersion.set(threadId, 1);

    sessionRead.resolve({
      id: 's-fence',
      agentKind: 'cc',
      model: 'stale-model-from-read',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: true,
    });
    intentRead.resolve({
      targetAgentKind: 'codex',
      model: 'stale-intent-model',
      providerId: 'openai',
    });

    const res = await pending;
    expect(res.superseded).toBe(true);
    expect(res.intentReconciled).toBeUndefined();
    expect(res.authoritativeState).toEqual({
      agentKind: 'cc',
      providerId: 'anthropic',
      effort: 'high',
      fastMode: true,
    });
    expect(res.authoritativeRoute?.model).toBe('claude-opus-5-5');
    expect(rt.state.sessionModelFieldVersions.get(threadId)?.get('model')?.value).toBe(
      'claude-opus-5-5',
    );
    expect(rt.state.sessionModelFieldVersions.get(threadId)?.get('effort')?.value).toBe('high');
  });

  it('reconciles immediate cross-engine switch with authoritative host clamped fields', async () => {
    const rt = makeRuntime();
    const threadId = 'dev-1::s-immediate-switch';
    rt.state.threadMessagesMemCache.set(threadId, {
      threadId,
      executorId: 'dev-1',
      sessionId: 's-immediate-switch',
      session: {
        id: 's-immediate-switch',
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'max',
        fastMode: true,
      },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:switch-session-agent') {
        return { deferred: false, switched: true };
      }
      if (channel === 'local-db:sessions:get') {
        return {
          id: 's-immediate-switch',
          agentKind: 'codex',
          model: 'gpt-6.3-astra',
          providerId: 'openai',
          agentDeviceId: null,
          effort: 'high',
          fastMode: false,
        };
      }
      if (channel === 'maker:get-session-agent-switch-intent') {
        return null;
      }
      return null;
    });

    const res = await rt.switchThreadModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      effort: 'xhigh',
      fastMode: 'ultrafast',
    });

    expect(res).toEqual({
      deferred: false,
      hostPatchedDuringSwitch: true,
      authoritativeRoute: {
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        agentDeviceId: null,
        agentKind: 'codex',
      },
      authoritativeState: {
        agentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        agentDeviceId: null,
        effort: 'high',
        fastMode: false,
      },
      intentReconciled: true,
      kind: 'switch-agent',
      intent: null,
    });
    expect(rt.peekCachedThreadMessages(threadId)?.session).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      fastMode: false,
    });
  });

  it('falls back to optimistic fields on immediate cross-engine switch if authoritative refetch fails offline', async () => {
    const rt = makeRuntime();
    const threadId = 'dev-1::s-immediate-offline';
    rt.state.threadMessagesMemCache.set(threadId, {
      threadId,
      executorId: 'dev-1',
      sessionId: 's-immediate-offline',
      session: {
        id: 's-immediate-offline',
        agentKind: 'cc',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:switch-session-agent') {
        return { deferred: false, switched: true };
      }
      throw new Error('NOT_CONNECTED');
    });

    const res = await rt.switchThreadModel(threadId, {
      targetAgentKind: 'codex',
      model: 'gpt-6.3-astra',
      providerId: 'openai',
      effort: 'high',
      fastMode: true,
    });

    expect(res).toEqual({
      deferred: false,
      hostPatchedDuringSwitch: false,
      intentReconciled: true,
      kind: 'switch-agent',
      intent: null,
    });
    expect(rt.peekCachedThreadMessages(threadId)?.session).toMatchObject({
      agentKind: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      fastMode: true,
    });
  });

  it('aborts reconciliation and avoids writing old-account fields when account scope changes mid-switch', async () => {
    const rt = makeRuntime();
    const threadId = 'dev-1::s-scope-change';
    const sessionGetDeferred = createDeferred<Record<string, unknown> | null>();
    const intentGetDeferred = createDeferred<unknown>();
    const emitted: Array<{ type: string }> = [];
    rt.onEvent((ev) => emitted.push({ type: ev.type }));

    vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:switch-session-agent') {
        return { switched: true, deferred: false };
      }
      if (channel === 'local-db:sessions:get') {
        return sessionGetDeferred.promise;
      }
      if (channel === 'maker:get-session-agent-switch-intent') {
        return intentGetDeferred.promise;
      }
      return null;
    });

    const switchPromise = rt.switchThreadModel(
      threadId,
      {
        targetAgentKind: 'codex',
        model: 'gpt-6.3-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
      },
      {
        current: {
          agentKind: 'cc',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
      },
    );

    await Promise.resolve();
    await Promise.resolve();
    rt.state.clearMemoryCaches();
    rt.state.scopeGeneration += 1;
    rt.state.threadMessagesMemCache.set(threadId, {
      threadId,
      executorId: 'dev-1',
      sessionId: 's-scope-change',
      session: {
        id: 's-scope-change',
        agentKind: 'cc',
        model: 'new-account-model',
        providerId: 'anthropic',
        effort: 'low',
        fastMode: false,
      },
      messages: [],
      pendingInteractions: [],
      inTurn: false,
    });

    sessionGetDeferred.resolve({
      id: 's-scope-change',
      agentKind: 'codex',
      model: 'old-account-model',
      providerId: 'openai',
      effort: 'max',
      fastMode: true,
    });
    intentGetDeferred.resolve(null);

    const res = await switchPromise;
    expect(res).toEqual({
      deferred: false,
      superseded: true,
      kind: 'switch-agent',
      intent: null,
    });
    expect(rt.peekCachedThreadMessages(threadId)?.session).toMatchObject({
      agentKind: 'cc',
      model: 'new-account-model',
      effort: 'low',
      fastMode: false,
    });
    expect(rt.state.sessionModelFieldVersions.get(threadId)).toBeUndefined();
    expect(emitted.some((ev) => ev.type === 'threads-changed')).toBe(false);
  });
});
