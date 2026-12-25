// Basis: PR #1 & #2 review fixes for BrowserNaraRuntime state snapshots, maker:input:enqueue payload shape,
// SessionActivityPhase needs-interaction tracking, and device-roster / login-tab reconciliation.
// Coverage gap: verifies bootstrap() never returns stale cached auth snapshots, queued payloads satisfy
// Desktop requireQueuedMessage, needs-interaction/attention updates BrowserThreadAggregator, and tab/agent
// reconciliation handles disabled/missing options.
// Minimal failing input: calling bootstrap() before and after login, enqueuing a message during an active turn,
// receiving a needs-interaction activity push, or switching to a Pi-only device / email-disabled provider config.
// Tier: unit
// The UI bundle hands the model catalog helpers to the Thin Shell's name cache on load.
import '../modelNameCatalog';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthApiError, type ProviderConfig } from '@cindy/auth-client';
import { buildRemoteThumbCacheKey, remoteMediaCache } from './browserMedia';
import { attachDeviceListSnapshotMeta } from './browserController';
import { readRuntimeLocale, registerRuntimeI18nBridge } from '../i18n/runtimeBridge';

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

// Stub browser globals before importing browserRuntime (which instantiates its singleton on load)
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

import {
  BrowserNaraRuntime,
  buildQueuedMessagePayload,
  resolveQueuedInputMoveTarget,
  shouldAcceptInputProjection,
} from './browserRuntime';
import { normalizeInputProjection, resolveQueuedInputMove } from '../inputProjection';
import { INPUT_RETAINED_UNSENT_ERROR_CODE } from '../runtimeErrorCodes';
import { buildUploadedAttachment } from '../attachments';
import { resolveQueuePauseState } from '../queuePauseState';
import { NaraLocalCache, type CachedThreadMessagesEntry } from './localCache';
import { BrowserThreadAggregator, type ThreadControllerPort } from './threads';
import { makeThreadKey } from '../threadKey';
import type { AuthState, RunnerDevice } from '../types';
import { reconcileAgentSelection } from '../components/NewThreadModal';
import { reconcileLoginTab } from '../components/LoginView';
import { EMPTY_STREAMING, reconcileStreamingWithMessages } from '../streamingReconcile';
import {
  modelNameCacheStorageKey,
  recordRunnerMetaModelNames,
  resolveCachedModelDisplay,
} from '../modelNameCache';
import {
  DEFAULT_THREAD_FILTERS,
  loadThreadFilters,
  saveThreadFilters,
  threadProjectFilterStorageKey,
} from '../threadFilters';

describe('BrowserNaraRuntime & review regressions', () => {
  const origLocalStorage = globalThis.localStorage;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', {
      location: { origin: 'https://runcindy.com', protocol: 'https:' },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => undefined)),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (origLocalStorage) globalThis.localStorage = origLocalStorage;
    if (origWindow) globalThis.window = origWindow;
    if (origFetch) globalThis.fetch = origFetch;
  });

  it('returns fresh AppStateResponse on subsequent bootstrap() calls after region/auth changes', async () => {
    const runtime = new BrowserNaraRuntime();
    const restoreSpy = vi.spyOn(runtime.auth, 'restoreSession').mockResolvedValue(undefined);
    let authed = false;
    vi.spyOn(runtime.auth, 'getState').mockImplementation(() => ({
      authenticated: authed,
      region: runtime.auth.getRegion(),
      deviceId: runtime.auth.deviceId,
      deviceName: runtime.auth.deviceName,
      user: authed ? { userId: 'u1', displayName: 'Alice' } : null,
      expiresAt: authed ? Date.now() + 60_000 : null,
    }));

    const first = await runtime.bootstrap();
    expect(first.auth.authenticated).toBe(false);
    expect(restoreSpy).toHaveBeenCalledTimes(1);

    // Simulate login completing without reloading the page
    authed = true;
    const second = await runtime.bootstrap();
    expect(second.auth.authenticated).toBe(true);
    expect(second.auth.user?.userId).toBe('u1');
    // Initialization work still runs only once
    expect(restoreSpy).toHaveBeenCalledTimes(1);

    // Simulate logout completing
    authed = false;
    const third = await runtime.bootstrap();
    expect(third.auth.authenticated).toBe(false);
    runtime.dispose();
  });

  it('constructs a queued-message payload that satisfies Desktop requireQueuedMessage', () => {
    const payload = buildQueuedMessagePayload({
      text: '  follow up prompt  ',
      agentKind: 'codex',
      workingDir: '/Users/alice/repo',
      model: 'gpt-5',
      clientId: 'cid-123',
      createdAt: '2026-11-29T00:00:00.000Z',
    });

    expect(payload).toEqual({
      durableDelivery: true,
      clientId: 'cid-123',
      text: 'follow up prompt',
      persistedContent: 'follow up prompt',
      model: 'gpt-5',
      effort: '',
      permissionMode: 'default',
      workingDir: '/Users/alice/repo',
      chatMessage: {
        clientId: 'cid-123',
        role: 'user',
        content: 'follow up prompt',
        createdAt: '2026-11-29T00:00:00.000Z',
      },
      createOpts: {
        agentKind: 'codex',
        workingDir: '/Users/alice/repo',
        model: 'gpt-5',
        permissionMode: 'default',
      },
    });

    // Unknown or missing agentKind clamps safely to a valid Desktop AgentKind
    const fallback = buildQueuedMessagePayload({ text: 'hi', agentKind: 'unknown-engine' });
    expect(fallback.clientId.length).toBeGreaterThan(0);
    expect(fallback.createOpts.agentKind).toBe('claude-code');
  });

  it('carries the UI language, plus the default classical style for 文言 locales', () => {
    expect(buildQueuedMessagePayload({ text: 'hi', uiLanguage: 'en' })).toMatchObject({
      uiLanguage: 'en',
    });
    expect(buildQueuedMessagePayload({ text: 'hi', uiLanguage: 'en' })).not.toHaveProperty(
      'classicalStyle',
    );
    expect(buildQueuedMessagePayload({ text: 'hi', uiLanguage: 'zh-Hant-x-lzh' })).toMatchObject({
      uiLanguage: 'zh-Hant-x-lzh',
      classicalStyle: 'prose',
    });
    const unknown = buildQueuedMessagePayload({ text: 'hi', uiLanguage: null });
    expect(unknown).not.toHaveProperty('uiLanguage');
    expect(unknown).not.toHaveProperty('classicalStyle');
  });

  it('reads the active UI locale for outgoing messages from the i18n bridge', () => {
    const scope = globalThis as { __NARA_I18N_BRIDGE__?: unknown };
    const previous = scope.__NARA_I18N_BRIDGE__;
    try {
      delete scope.__NARA_I18N_BRIDGE__;
      expect(readRuntimeLocale()).toBeNull();
      registerRuntimeI18nBridge({ getActiveLocale: () => 'zh-Hans-x-lzh', translate: (_l, key) => key });
      expect(readRuntimeLocale()).toBe('zh-Hans-x-lzh');
    } finally {
      scope.__NARA_I18N_BRIDGE__ = previous;
    }
  });

  it('tracks needs-interaction and activityAttention in BrowserThreadAggregator', async () => {
    const port: ThreadControllerPort = {
      listDevices: async () => [
        {
          deviceId: 'dev-1',
          name: 'Mac',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '1.0.0',
          lastSeenAt: 1000,
          transport: 'agent-net',
          path: 'direct',
          rttMs: 10,
          linked: true,
          isSelf: false,
        },
      ],
      ensureLink: async () => ({}),
      subscribe: async () => undefined,
      invoke: async <T = unknown>(_deviceId: string, channel: string): Promise<T> => {
        if (channel === 'local-db:sessions:list') {
          return [
            { id: 's1', title: 'Task 1', updatedAt: 100 },
            { id: 's2', title: 'Task 2', updatedAt: 90 },
            { id: 's3', title: 'Task 3', updatedAt: 80 },
            { id: 's4', title: 'Task 4', updatedAt: 70 },
          ] as T;
        }
        if (channel === 'maker:list-active') {
          return [
            { sessionId: 's1', activityPhase: 'needs-interaction', activityAttention: true },
            { sessionId: 's2', activityPhase: 'needs-interaction', activityAttention: true, hasPendingInteraction: true },
            { sessionId: 's3', activityPhase: 'completed', activityAttention: true },
            { sessionId: 's4', activityPhase: 'error', activityAttention: true, worktreeProvisioningStatus: 'failed' },
          ] as T;
        }
        return [] as T;
      },
    };

    const agg = new BrowserThreadAggregator(port);
    const snap = await agg.syncAll();
    expect(snap.counts.needsYou).toBe(4);
    expect(snap.threads[0]?.needsYou).toBe(true);
    expect(snap.threads[0]?.waitingOn).toBe('user');
    expect(snap.threads.map((t) => t.unreadAttention)).toEqual([undefined, undefined, true, undefined]);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'completed',
      attention: false,
      compactDetail: 'Done',
    });
    const afterDone = agg.getCachedThread(makeThreadKey('dev-1', 's1'));
    expect(afterDone?.needsYou).toBe(false);
    expect(afterDone?.waitingOn).toBe('none');
    expect(afterDone?.unreadAttention).toBe(false);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', { sessionId: 's1', phase: 'error', attention: true });
    expect(agg.getCachedThread(makeThreadKey('dev-1', 's1'))?.unreadAttention).toBe(true);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', { sessionId: 's1', phase: 'needs-interaction', attention: true });
    expect(agg.getCachedThread(makeThreadKey('dev-1', 's1'))?.unreadAttention).toBe(false);

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', { sessionId: 's3', phase: 'completed', attention: true });
    agg.applyRemotePush('dev-1', 'maker:interaction-request', { sessionId: 's3', request: { requestId: 'r-1' } });
    expect(agg.getCachedThread(makeThreadKey('dev-1', 's3'))?.unreadAttention).toBe(false);
    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', { sessionId: 's3', phase: 'completed', attention: true });
    expect(agg.getCachedThread(makeThreadKey('dev-1', 's3'))?.unreadAttention).toBe(false);
  });

  it('reconciles selected agent against target device roster including empty rosters', () => {
    expect(reconcileAgentSelection('claude-code', [{ id: 'pi', label: 'Pi' }])).toBe('pi');
    expect(
      reconcileAgentSelection('codex', [
        { id: 'claude-code', label: 'Claude Code' },
        { id: 'codex', label: 'Codex' },
      ]),
    ).toBe('codex');
    expect(reconcileAgentSelection('claude-code', [])).toBe('');
  });

  it('reconciles login tab when discovered provider config disables the default code method', () => {
    const noEmailGlobal: ProviderConfig = {
      region: 'global',
      attribution: 'email',
      email: false,
      phone: false,
      social: ['google', 'apple'],
    };
    expect(reconcileLoginTab('email', noEmailGlobal)).toBe('sso');
    expect(reconcileLoginTab('sso', noEmailGlobal)).toBe('sso');

    const phoneOnly: ProviderConfig = {
      region: 'cn',
      attribution: 'phone',
      email: false,
      phone: true,
      social: ['wechat'],
    };
    expect(reconcileLoginTab('email', phoneOnly)).toBe('phone');
    expect(reconcileLoginTab('phone', phoneOnly)).toBe('phone');
  });

  it('reconciles live streaming snapshot against persisted history on resync', () => {
    const inFlight = {
      text: 'Partial answer',
      thinking: '',
      tools: [],
      persistId: 'persist-1',
    };

    // Preserves live output while still in-turn and not yet persisted
    expect(
      reconcileStreamingWithMessages(inFlight, [{ id: 'm0', role: 'user', content: 'hi' }], true),
    ).toEqual(inFlight);

    // Removes live text once its persisted counterpart arrives in refreshed history
    expect(
      reconcileStreamingWithMessages(
        inFlight,
        [
          { id: 'm0', role: 'user', content: 'hi' },
          { id: 'm1', clientId: 'persist-1', role: 'assistant', content: 'Partial answer finished' },
        ],
        true,
      ),
    ).toEqual(EMPTY_STREAMING);

    // Clears stale streaming output when the host reports the turn is no longer active
    expect(
      reconcileStreamingWithMessages(
        { text: 'Sealed reply', thinking: '', tools: [], persistId: null },
        [{ id: 'm1', role: 'assistant', content: 'Sealed reply' }],
        false,
      ),
    ).toEqual(EMPTY_STREAMING);
  });

  it('drops live token readings when a computer disconnects or the controller goes offline', () => {
    const runtime = new BrowserNaraRuntime();
    const emitCtrlEvent = (runtime.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(
      runtime.controller,
    );
    const pushUsage = (deviceId: string, sessionId: string) =>
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId,
          channel: 'maker:event',
          payload: { sessionId, event: { type: 'status', data: { isRunning: true, tokenUsage: 640 } } },
        },
      });
    const seen: string[] = [];
    const cleared: string[][] = [];
    runtime.onEvent((ev) => {
      if (ev.type === 'thread-live-state') seen.push(ev.data.threadId);
      if (ev.type === 'thread-live-generation-cleared') cleared.push(ev.data.threadIds);
    });

    pushUsage('dev-1', 's-1');
    pushUsage('dev-2', 's-2');
    expect(runtime.peekThreadLiveState('dev-1::s-1')?.generation?.tokenUsage).toBe(640);

    seen.length = 0;
    emitCtrlEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
    expect(runtime.peekThreadLiveState('dev-1::s-1')?.generation).toBeUndefined();
    expect(runtime.peekThreadLiveState('dev-2::s-2')?.generation?.tokenUsage).toBe(640);

    emitCtrlEvent({ type: 'status', data: { status: 'offline' } });
    expect(runtime.peekThreadLiveState('dev-2::s-2')?.generation).toBeUndefined();
    expect(runtime.peekThreadLiveState('dev-2::s-2')?.inTurn).toBe(true);
    expect(seen).toEqual([]);
    expect(cleared).toEqual([['dev-1::s-1'], ['dev-2::s-2']]);
  });

  it('suppresses stale hostTurn maker:event pushes before emitting to listeners', () => {
    const runtime = new BrowserNaraRuntime();
    const emitCtrlEvent = (runtime.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(
      runtime.controller,
    );
    const seenTypes: string[] = [];
    runtime.onEvent((ev) => {
      if (ev.type === 'remote-push' || ev.type === 'thread-live-state') {
        seenTypes.push(ev.type);
      }
    });

    emitCtrlEvent({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: { sessionId: 's-1', event: { type: 'status', data: { isRunning: true, outputTokens: 12 }, hostTurn: { runtime: 'rt-1', seq: 2 } } },
      },
    });
    expect(seenTypes).toEqual(['thread-live-state', 'remote-push']);

    seenTypes.length = 0;
    emitCtrlEvent({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: { sessionId: 's-1', event: { type: 'done', data: {}, hostTurn: { runtime: 'rt-1', seq: 1 } } },
      },
    });
    expect(seenTypes).toEqual([]);
    expect(runtime.peekThreadLiveState('dev-1::s-1')).toMatchObject({
      inTurn: true,
      generation: { outputTokens: 12 },
    });
  });

  it('drops a live token reading once nothing watches the thread any more', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'unsubscribe').mockResolvedValue(undefined);
    const emitCtrlEvent = (runtime.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(
      runtime.controller,
    );
    emitCtrlEvent({
      type: 'remote-push',
      data: {
        deviceId: 'dev-1',
        channel: 'maker:event',
        payload: { sessionId: 's-1', event: { type: 'status', data: { isRunning: true, tokenUsage: 640 } } },
      },
    });
    expect(runtime.peekThreadLiveState('dev-1::s-1')?.generation?.tokenUsage).toBe(640);
    const cleared: string[][] = [];
    runtime.onEvent((ev) => {
      if (ev.type === 'thread-live-generation-cleared') cleared.push(ev.data.threadIds);
    });
    await runtime.unsubscribeThread('dev-1::s-1');
    expect(cleared).toEqual([['dev-1::s-1']]);
    expect(runtime.peekThreadLiveState('dev-1::s-1')?.generation).toBeUndefined();
    expect(runtime.peekThreadLiveState('dev-1::s-1')?.inTurn).toBe(true);
  });

  it('distinguishes getRunnerMeta agent-list failure from a genuinely empty roster', async () => {
    const runtime = new BrowserNaraRuntime();
    const invokeSpy = vi.spyOn(runtime.controller, 'invoke');

    invokeSpy.mockImplementation(async (_deviceId, channel) => {
      if (channel === 'maker:list-available-agents') {
        throw new Error('link timed out');
      }
      return [];
    });
    const failed = await runtime.getRunnerMeta('dev-1');
    expect(failed.agents).toEqual([]);
    expect(failed.agentsLoadError).toBe('link timed out');

    invokeSpy.mockResolvedValue([]);
    const empty = await runtime.getRunnerMeta('dev-1');
    expect(empty.agents).toEqual([]);
    expect(empty.agentsLoadError).toBeNull();
  });

  // Basis: New Thread model-first picker requires fetching providers, user favorites, plugin engines
  // (e.g. Antigravity), and agent fast-mode capabilities, and forwarding providerId/effort/fastMode/
  // permissionMode on maker:create-session.
  // Coverage gap: prior tests only checked workdirs and agent-list error handling in getRunnerMeta.
  // Minimal failing input: object-shaped maker:provider:list, valid favorites + Antigravity plugin
  // engine, transient favorites error preserving cached favorites, and acp/builtin createThread payloads.
  // Tier: unit
  it('fetches providers, favorites, plugin engines, and fast-mode caps in getRunnerMeta and forwards model options in createThread', async () => {
    const runtime = new BrowserNaraRuntime();
    const invokeSpy = vi.spyOn(runtime.controller, 'invoke');
    vi.spyOn(runtime.controller, 'subscribe').mockResolvedValue(undefined);

    let failFavorites = false;
    invokeSpy.mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'local-db:recent-workdirs:list') return ['/work/cindy'];
      if (channel === 'maker:list-available-agents') {
        return [{ id: 'claude-code', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }];
      }
      if (channel === 'maker:provider:list') {
        return {
          providers: [
            { id: 'anthropic', name: 'Claude', connected: true, agents: ['claude-code'], models: { 'claude-code': [] } },
          ],
          providerOrder: ['anthropic'],
          modelVisibilityOverrides: { 'claude-code:anthropic:claude-opus-5-5': true },
        };
      }
      if (channel === 'maker:model-favorites:get') {
        if (failFavorites) throw new Error('DEVICE_LINK_UNAVAILABLE');
        return [
          {
            uid: 'fav-1',
            providerId: 'anthropic',
            modelId: 'claude-opus-5-5',
            agent: 'cc',
            effort: 'high',
            fast: true,
          },
        ];
      }
      if (channel === 'maker:list-plugin-engines') {
        return [
          {
            providerId: 'acp-plugin:antigravity:agy',
            name: 'Antigravity',
            availability: { state: 'available' },
            models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'], defaultEffort: 'high' }],
          },
        ];
      }
      if (channel === 'maker:get-capabilities') {
        const agent = Array.isArray(args) ? args[0] : undefined;
        return { hasFastMode: agent === 'claude-code' || agent === 'codex' };
      }
      if (channel === 'maker:create-session') {
        return { sessionId: 'sess-new' };
      }
      if (channel === 'maker:input:enqueue') {
        return { pendingQueue: [] };
      }
      return [];
    });

    const meta = await runtime.getRunnerMeta('dev-1');
    expect(meta.providers).toHaveLength(1);
    expect(meta.providerOrder).toEqual(['anthropic']);
    expect(meta.modelVisibilityOverrides).toEqual({ 'claude-code:anthropic:claude-opus-5-5': true });
    expect(meta.favorites).toHaveLength(1);
    expect(meta.favoritesLoaded).toBe(true);
    expect(meta.pluginEngines).toHaveLength(1);
    expect(meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-4-neon');
    expect(meta.agentFastModeCaps).toEqual({ 'claude-code': true, codex: true, pi: false });

    // Transient favorites read error preserves cached favorites instead of wiping them
    failFavorites = true;
    const metaAfterTransient = await runtime.getRunnerMeta('dev-1');
    expect(metaAfterTransient.favorites).toHaveLength(1);

    await runtime.createThread({
      executorId: 'dev-1',
      workingDir: '/work/cindy',
      agentKind: 'acp',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:antigravity:agy',
      effort: 'high',
      fastMode: false,
      permissionMode: 'ask',
      prompt: 'Hello Gemini',
    });

    expect(invokeSpy).toHaveBeenCalledWith('dev-1', 'maker:create-session', [
      {
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        effort: 'high',
        fastMode: false,
        permissionMode: 'ask',
        workingDir: '/work/cindy',
        workspaceKind: 'project',
      },
    ]);
    const enqueueCall = invokeSpy.mock.calls.find((call) => call[1] === 'maker:input:enqueue');
    expect(enqueueCall).toBeDefined();
    expect(enqueueCall?.[2]?.[0]).toBe('sess-new');
    expect(enqueueCall?.[2]?.[1]).toMatchObject({
      text: 'Hello Gemini',
      persistedContent: 'Hello Gemini',
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/work/cindy',
        model: 'gemini-4-neon',
        effort: 'high',
        fastMode: false,
        permissionMode: 'ask',
        providerId: 'acp-plugin:antigravity:agy',
      },
    });
    expect(invokeSpy.mock.calls.some((call) => call[1] === 'maker:send')).toBe(false);
    runtime.dispose();
  });

  // Basis: Phase 1 Browser-side IndexedDB SWR cache integration in BrowserNaraRuntime and codex review
  // fixes — 0ms reload hydration with offline-by-default runners, newest-by-savedAt snapshot merge,
  // empty vs missing snapshot distinction, stale history fetch rejection, bounded push history,
  // unchanged-sync write skipping, and cross-tab logout invalidation.
  // Coverage gap: verifies all 10 codex review scenarios end-to-end through BrowserNaraRuntime.
  // Minimal failing input: reload with previously online runner, archived thread in older active snap,
  // overlapping getThreadMessages, unchanged 30s heartbeat sync, or sibling-tab logout with pending write.
  // Tier: unit
  describe('IndexedDB SWR cache integration', () => {
    function compareKeys(a: unknown, b: unknown): number {
      if (Array.isArray(a) && Array.isArray(b)) {
        const len = Math.min(a.length, b.length);
        for (let i = 0; i < len; i += 1) {
          const cmp = compareKeys(a[i], b[i]);
          if (cmp !== 0) return cmp;
        }
        return a.length - b.length;
      }
      if (typeof a === 'number' && typeof b === 'number') return a - b;
      return String(a).localeCompare(String(b));
    }

    function readIdxKey(row: Record<string, unknown>, kp: string | string[]): unknown {
      return Array.isArray(kp) ? kp.map((f) => row[f]) : row[kp];
    }

    function matchQuery(key: unknown, query: unknown): boolean {
      if (query === undefined) return true;
      if (query && typeof query === 'object' && 'lower' in query && 'upper' in query) {
        const r = query as { lower: unknown; upper: unknown };
        return compareKeys(key, r.lower) >= 0 && compareKeys(key, r.upper) <= 0;
      }
      return compareKeys(key, query) === 0;
    }

    function createSharedInMemoryIdb(): IDBFactory {
      const databases = new Map<
        string,
        {
          version: number;
          stores: Map<
            string,
            {
              keyPath: string;
              rows: Map<string, Record<string, unknown>>;
              indexes: Map<string, { keyPath: string | string[]; multiEntry: boolean }>;
            }
          >;
        }
      >();
      return {
        open(dbName: string, version = 1): IDBOpenDBRequest {
          let dbEntry = databases.get(dbName);
          const needsUpgrade = !dbEntry || version > dbEntry.version;
          if (!dbEntry) {
            dbEntry = { version: 0, stores: new Map() };
            databases.set(dbName, dbEntry);
          }
          const storeMap = dbEntry.stores;
          const makeAdmin = (storeName: string): IDBObjectStore => {
            const entry = storeMap.get(storeName)!;
            return {
              indexNames: { contains: (i: string) => entry.indexes.has(i) },
              createIndex(i: string, kp: string | string[], idxOpts?: IDBIndexParameters) {
                entry.indexes.set(i, { keyPath: kp, multiEntry: Boolean(idxOpts?.multiEntry) });
                return {} as IDBIndex;
              },
            } as unknown as IDBObjectStore;
          };
          const openReq = {
            result: null as unknown as IDBDatabase,
            transaction: null as unknown as IDBTransaction,
            error: null,
            onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
            onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
            onupgradeneeded: null as ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
            onblocked: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
          } as unknown as IDBOpenDBRequest;
          const db = {
            name: dbName,
            objectStoreNames: { contains: (name: string) => storeMap.has(name) },
            onversionchange: null,
            onclose: null,
            close: () => undefined,
            createObjectStore(name: string, options?: IDBObjectStoreParameters) {
              storeMap.set(name, {
                keyPath: typeof options?.keyPath === 'string' ? options.keyPath : 'key',
                rows: new Map<string, Record<string, unknown>>(),
                indexes: new Map<string, { keyPath: string | string[]; multiEntry: boolean }>(),
              });
              return makeAdmin(name);
            },
            transaction(names: string | string[]) {
              const allowed = new Set(Array.isArray(names) ? names : [names]);
              let pendingOps = 0;
              let scheduled = false;
              const tx = {
                error: null,
                oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
                onerror: null,
                onabort: null,
                objectStore(storeName: string): IDBObjectStore {
                  if (!allowed.has(storeName) || !storeMap.has(storeName)) {
                    throw new DOMException('NotFoundError', 'NotFoundError');
                  }
                  const storeData = storeMap.get(storeName)!;
                  const run = <T>(fn: () => T): IDBRequest<T> => {
                    const req = { result: undefined as unknown as T, error: null, onsuccess: null, onerror: null } as unknown as IDBRequest<T>;
                    pendingOps += 1;
                    queueMicrotask(() => {
                      (req as unknown as { result: T }).result = fn();
                      req.onsuccess?.call(req, new Event('success'));
                      pendingOps -= 1;
                      maybeComplete();
                    });
                    return req;
                  };
                  return {
                    indexNames: { contains: (idxName: string) => storeData.indexes.has(idxName) },
                    get: (k: IDBValidKey) => run(() => {
                      const row = storeData.rows.get(String(k));
                      return row ? structuredClone(row) : undefined;
                    }),
                    getKey: (k: IDBValidKey) => run(() => {
                      const strKey = String(k);
                      return storeData.rows.has(strKey) ? strKey : undefined;
                    }),
                    put: (v: Record<string, unknown>) => run(() => {
                      const key = String(v[storeData.keyPath]);
                      storeData.rows.set(key, structuredClone(v));
                      return key;
                    }),
                    delete: (k: IDBValidKey) => run(() => {
                      storeData.rows.delete(String(k));
                      return undefined;
                    }),
                    clear: () => run(() => {
                      storeData.rows.clear();
                      return undefined;
                    }),
                    index(idxName: string) {
                      const idxDef = storeData.indexes.get(idxName)!;
                      const kp = idxDef.keyPath;
                      const rowMatches = (r: Record<string, unknown>, q?: IDBValidKey | IDBKeyRange) => {
                        const val = readIdxKey(r, kp);
                        if (idxDef.multiEntry && Array.isArray(val)) {
                          return val.some((entry) => matchQuery(entry, q));
                        }
                        return matchQuery(val, q);
                      };
                      return {
                        get: (q?: IDBValidKey | IDBKeyRange) => run(() => {
                          for (const r of storeData.rows.values()) {
                            if (rowMatches(r, q)) return structuredClone(r);
                          }
                          return undefined;
                        }),
                        count: (q?: IDBValidKey | IDBKeyRange) => run(() =>
                          [...storeData.rows.values()].filter((r) => rowMatches(r, q)).length,
                        ),
                        getAll: (q?: IDBValidKey | IDBKeyRange) => run(() =>
                          [...storeData.rows.values()]
                            .filter((r) => rowMatches(r, q))
                            .map((r) => structuredClone(r)),
                        ),
                        getAllKeys: (q?: IDBValidKey | IDBKeyRange) => run(() =>
                          [...storeData.rows.entries()]
                            .filter(([, r]) => rowMatches(r, q))
                            .map(([k]) => k),
                        ),
                        openKeyCursor(q?: IDBValidKey | IDBKeyRange) {
                          const req = { result: null, error: null, onsuccess: null, onerror: null } as unknown as IDBRequest<IDBCursor | null>;
                          pendingOps += 1;
                          queueMicrotask(() => {
                            const entries = [...storeData.rows.entries()]
                              .map(([primaryKey, r]) => ({ primaryKey, indexKey: readIdxKey(r, kp) }))
                              .filter((e) => matchQuery(e.indexKey, q))
                              .sort((a, b) => compareKeys(a.indexKey, b.indexKey) || a.primaryKey.localeCompare(b.primaryKey));
                            let idx = 0;
                            const emit = () => {
                              if (idx >= entries.length) {
                                (req as unknown as { result: IDBCursor | null }).result = null;
                                req.onsuccess?.call(req, new Event('success'));
                                pendingOps -= 1;
                                maybeComplete();
                                return;
                              }
                              const cur = entries[idx]!;
                              const cursor = {
                                key: cur.indexKey,
                                primaryKey: cur.primaryKey,
                                continue() {
                                  idx += 1;
                                  pendingOps += 1;
                                  queueMicrotask(emit);
                                },
                              } as unknown as IDBCursor;
                              (req as unknown as { result: IDBCursor }).result = cursor;
                              req.onsuccess?.call(req, new Event('success'));
                              pendingOps -= 1;
                              maybeComplete();
                            };
                            emit();
                          });
                          return req;
                        },
                      } as unknown as IDBIndex;
                    },
                  } as unknown as IDBObjectStore;
                },
              } as unknown as IDBTransaction;
              const maybeComplete = () => {
                if (scheduled || pendingOps > 0) return;
                scheduled = true;
                queueMicrotask(() => {
                  scheduled = false;
                  if (pendingOps > 0) return;
                  tx.oncomplete?.call(tx, new Event('complete'));
                });
              };
              maybeComplete();
              return tx;
            },
          } as unknown as IDBDatabase;
          queueMicrotask(() => {
            (openReq as unknown as { result: IDBDatabase }).result = db;
            if (needsUpgrade) {
              dbEntry!.version = version;
              (openReq as unknown as { transaction: IDBTransaction }).transaction = {
                objectStore: (name: string) => makeAdmin(name),
              } as unknown as IDBTransaction;
              openReq.onupgradeneeded?.call(openReq, new Event('upgradeneeded') as IDBVersionChangeEvent);
            }
            openReq.onsuccess?.call(openReq, new Event('success'));
          });
          return openReq;
        },
      } as unknown as IDBFactory;
    }

    function stubAuthedRuntime(
      idbFactory: IDBFactory,
      opts: { userId: string; region: 'cn' | 'global'; nowFn?: () => number },
    ): BrowserNaraRuntime {
      const localCache = new NaraLocalCache({
        indexedDBFactory: idbFactory,
        writeDebounceMs: 500,
        nowFn: opts.nowFn,
      });
      const runtime = new BrowserNaraRuntime({ localCache });
      const authState: AuthState = {
        authenticated: true,
        region: opts.region,
        deviceId: runtime.auth.deviceId,
        deviceName: runtime.auth.deviceName,
        user: {
          id: opts.userId,
          displayName: opts.userId,
          email: null,
          kind: 'personal',
          orgId: null,
          orgName: null,
          role: 'member',
        },
        error: null,
      };
      vi.spyOn(runtime.auth, 'restoreSession').mockResolvedValue(undefined);
      vi.spyOn(runtime.auth, 'getState').mockReturnValue(authState);
      vi.spyOn(runtime.auth, 'getRegion').mockReturnValue(opts.region);
      vi.spyOn(runtime.auth, 'logout').mockResolvedValue(undefined);
      vi.spyOn(runtime.controller, 'start').mockResolvedValue(undefined);
      vi.spyOn(runtime.controller, 'stop').mockResolvedValue(undefined);
      return runtime;
    }

    const runner: RunnerDevice = {
      deviceId: 'dev-1',
      name: 'Mac Studio',
      online: true,
      remoteControlEnabled: true,
      busy: false,
      platform: 'darwin',
      appVersion: '1.0.0',
      lastSeenAt: 1000,
      transport: 'agent-net',
      path: 'direct',
      rttMs: 10,
      linked: true,
      isSelf: false,
    };

    it('persists threads, runnerMeta, and messages across reload with offline-by-default runners while isolating accounts and regions', async () => {
      const sharedIdb = createSharedInMemoryIdb();

      // Session 1: User A in CN syncs live data
      const rt1 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      vi.spyOn(rt1.controller, 'listDevices').mockResolvedValue([runner]);
      vi.spyOn(rt1.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt1.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt1.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title: 'Persisted Thread', workingDir: '/work/cindy', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          return { platform: 'darwin', aliases: [{ projectKey: 'local:/work/cindy', alias: 'Cindy Core' }] };
        }
        if (channel === 'local-db:recent-workdirs:list') {
          return ['/work/cindy'];
        }
        if (channel === 'maker:list-available-agents') {
          return [{ id: 'codex', name: 'Codex' }];
        }
        if (channel === 'local-db:messages:list') {
          return [{ id: 'm1', role: 'assistant', content: 'Hello from live sync', createdAt: 5000 }];
        }
        if (channel === 'local-db:sessions:get') {
          return { id: 's1', title: 'Persisted Thread' };
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        return [];
      });

      await rt1.bootstrap();
      await rt1.listThreads('active');
      await rt1.getRunnerMeta('dev-1');
      await rt1.getThreadMessages('dev-1::s1');
      await rt1.flushCache();
      rt1.dispose();

      // Session 2: Reload as same User A in CN — hydrated before any relay RPC runs
      const rt2 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt2.bootstrap();
      const hydratedThreads = rt2.getCachedThreads('active');
      expect(hydratedThreads?.threads).toHaveLength(1);
      expect(hydratedThreads?.threads[0]?.title).toBe('Persisted Thread');
      expect(hydratedThreads?.threads[0]?.projectName).toBe('Cindy Core');
      // Hydrated runners and threads MUST start offline until live presence/directory confirms reachability
      expect(hydratedThreads?.runners[0]?.online).toBe(false);
      expect(hydratedThreads?.threads[0]?.executorOnline).toBe(false);
      // Uncached archived status must return null (distinct from a cached empty snapshot)
      expect(rt2.getCachedThreads('archived')).toBeNull();
      expect(rt2.peekCachedRunnerMeta('dev-1')?.agents).toEqual([{ id: 'codex', name: 'Codex' }]);
      const hydratedMsgs = await rt2.getCachedThreadMessages('dev-1::s1');
      expect((hydratedMsgs?.messages as Array<{ content: string }>)[0]?.content).toBe('Hello from live sync');
      rt2.dispose();

      // Session 3: Different user or region on the SAME IndexedDB sees zero cached data
      const rtOtherUser = stubAuthedRuntime(sharedIdb, { userId: 'user-b', region: 'cn' });
      await rtOtherUser.bootstrap();
      expect(rtOtherUser.getCachedThreads('active')).toBeNull();
      expect(rtOtherUser.peekCachedRunnerMeta('dev-1')).toBeNull();
      expect(await rtOtherUser.getCachedThreadMessages('dev-1::s1')).toBeNull();
      rtOtherUser.dispose();

      const rtOtherRegion = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'global' });
      await rtOtherRegion.bootstrap();
      expect(rtOtherRegion.getCachedThreads('active')).toBeNull();
      expect(await rtOtherRegion.getCachedThreadMessages('dev-1::s1')).toBeNull();
      rtOtherRegion.dispose();
    });

    it('uses the newest snapshot by savedAt when a thread appears in both Active and Archived snapshots and distinguishes empty archived snapshots', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      let now = 1_000;
      const rt1 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn', nowFn: () => now });
      vi.spyOn(rt1.controller, 'listDevices').mockResolvedValue([runner]);
      vi.spyOn(rt1.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt1.controller, 'subscribe').mockResolvedValue(undefined);
      let archivedModeReturn: Array<Record<string, unknown>> = [];
      vi.spyOn(rt1.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:list') {
          const status = args?.[1];
          if (status === 'archived') return archivedModeReturn;
          return [{ id: 's1', title: 'Moved Thread', status: 'active', updatedAt: 1000, createdAt: 900 }];
        }
        return [];
      });

      await rt1.bootstrap();
      // Active snapshot saved at t=1000 contains s1 as active
      await rt1.listThreads('active');
      // Empty archived snapshot saved at t=1500
      now = 1_500;
      await rt1.listThreads('archived');
      rt1.dispose();

      // Reload: archived snapshot was cached as empty -> returns non-null { threads: [] }
      const rtEmptyArch = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn', nowFn: () => now });
      await rtEmptyArch.bootstrap();
      const emptyArch = rtEmptyArch.getCachedThreads('archived');
      expect(emptyArch).not.toBeNull();
      expect(emptyArch?.threads).toEqual([]);
      rtEmptyArch.dispose();

      // Now archive s1 at t=2000 so archived snapshot is newer than active snapshot (t=1000)
      const rt2 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn', nowFn: () => now });
      vi.spyOn(rt2.controller, 'listDevices').mockResolvedValue([runner]);
      vi.spyOn(rt2.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt2.controller, 'subscribe').mockResolvedValue(undefined);
      archivedModeReturn = [{ id: 's1', title: 'Moved Thread', status: 'archived', updatedAt: 2000, createdAt: 900 }];
      vi.spyOn(rt2.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:list' && args?.[1] === 'archived') {
          return archivedModeReturn;
        }
        return [];
      });
      await rt2.bootstrap();
      now = 2_000;
      await rt2.listThreads('archived');
      rt2.dispose();

      // Reload: newer archived snapshot (t=2000) MUST win over older active snapshot (t=1000)
      const rt3 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn', nowFn: () => now });
      await rt3.bootstrap();
      expect(rt3.getCachedThreads('active')?.threads).toEqual([]);
      expect(rt3.getCachedThreads('archived')?.threads.map((t) => `${t.id}:${t.status}`)).toEqual([
        'dev-1::s1:archived',
      ]);
      rt3.dispose();
    });

    it('returns questions as they stand when a slow thread read finishes', async () => {
      const rt = stubAuthedRuntime(createSharedInMemoryIdb(), { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();
      let finishHistory!: (rows: unknown[]) => void;
      let historyReads = 0;
      let listing: unknown[] | null = [{ requestId: 'answered', kind: 'permission' }];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          historyReads += 1;
          return new Promise((resolve) => (finishHistory = resolve));
        }
        if (channel === 'maker:get-pending-interactions') {
          if (!listing) throw new Error('offline');
          return listing;
        }
        if (channel === 'local-db:sessions:get') return { id: 's-ask', status: 'active' };
        if (channel === 'maker:session-in-turn') return true;
        return null;
      });
      const push = (channel: string, payload: unknown) =>
        (rt.controller.state as unknown as { emit: (ev: unknown) => void }).emit({
          type: 'remote-push',
          data: { deviceId: 'dev-1', channel, payload },
        });

      const read = rt.getThreadMessages('dev-1::s-ask');
      await vi.waitFor(() => expect(typeof finishHistory).toBe('function'));
      push('maker:interaction-request', {
        sessionId: 's-ask',
        request: { kind: 'ask_user_question', requestId: 'new', questions: [] },
      });
      push('maker:interaction-dismissed', { sessionId: 's-ask', requestId: 'answered' });
      finishHistory([{ id: 'm1', role: 'user', content: 'hi', createdAt: 1000 }]);

      const ids = (items: Array<{ request?: { requestId: string }; requestId?: string }> | undefined) =>
        items?.map((item) => item.request?.requestId ?? item.requestId);
      expect(ids((await read).pendingInteractions)).toEqual(['new']);
      expect(ids(rt.peekThreadLiveState('dev-1::s-ask')?.pendingInteractions)).toEqual(['new']);

      listing = null;
      const retry = rt.getThreadMessages('dev-1::s-ask');
      await vi.waitFor(() => expect(historyReads).toBe(2));
      finishHistory([{ id: 'm1', role: 'user', content: 'hi', createdAt: 1000 }]);
      const failed = await retry;
      expect(failed.pendingInteractionsKnown).toBe(false);
      expect(ids(failed.pendingInteractions)).toEqual(['new']);
      rt.dispose();
    });

    it('rejects stale overlapping getThreadMessages responses, seeds cache by merging mid-fetch pushes, clears stale control state, and bounds push history to 120 messages', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      // 1. Overlapping fetches: slow fetch 1 must NOT overwrite fast fetch 2,
      //    and cached reads strip ephemeral inTurn / pendingInteractions (#5).
      let resolveFetch1!: (val: unknown) => void;
      let callNum = 0;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          callNum += 1;
          if (callNum === 1) {
            return new Promise((resolve) => {
              resolveFetch1 = resolve;
            });
          }
          return [{ id: 'm-v2', role: 'assistant', content: 'Newer fetch 2', createdAt: 2000 }];
        }
        if (channel === 'maker:get-pending-interactions') {
          return [{ requestId: 'req-live-only', kind: 'permission' }];
        }
        if (channel === 'local-db:sessions:get') return { id: 's1', status: 'active' };
        if (channel === 'maker:session-in-turn') return true;
        return null;
      });

      const p1 = rt.getThreadMessages('dev-1::s1');
      const r2 = await rt.getThreadMessages('dev-1::s1');
      expect((r2.messages as Array<{ id: string }>)[0]?.id).toBe('m-v2');
      // Live return keeps authoritative control state, while cached transcript is read-only safe
      expect(r2.inTurn).toBe(true);
      expect(r2.pendingInteractions).toHaveLength(1);

      resolveFetch1([{ id: 'm-v1', role: 'assistant', content: 'Stale fetch 1', createdAt: 1000 }]);
      await p1;

      const cachedAfterOverlap = rt.peekCachedThreadMessages('dev-1::s1');
      expect((cachedAfterOverlap?.messages as Array<{ id: string }>).map((m) => m.id)).toEqual(['m-v2']);
      expect(cachedAfterOverlap?.inTurn).toBe(false);
      expect(cachedAfterOverlap?.pendingInteractions).toEqual([]);

      // 2. First open of a busy thread (cold cache) where live message + activity pushes arrive
      //    mid-fetch MUST still seed the cache with merged base + pushes, bounded to 120 (#6, #8).
      let resolveColdFetch!: (val: unknown) => void;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          return new Promise((resolve) => {
            resolveColdFetch = resolve;
          });
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'local-db:sessions:get') return { id: 'busy-first-open', status: 'active' };
        if (channel === 'maker:session-in-turn') return true;
        return null;
      });

      const coldFetchPromise = rt.getThreadMessages('dev-1::busy-first-open');
      const emitCtrlEvent = (rt.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(rt.controller);
      emitCtrlEvent({
        type: 'remote-push',
        data: { deviceId: 'dev-1', channel: 'local-db:sessions:activity', payload: { sessionId: 'busy-first-open', phase: 'running' } },
      });
      for (let i = 1; i <= 125; i += 1) {
        emitCtrlEvent({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:messages:created',
            payload: {
              sessionId: 'busy-first-open',
              message: { id: `push-${i}`, role: 'assistant', content: `p-${i}`, createdAt: 3000 + i },
            },
          },
        });
      }

      await vi.waitFor(() => {
        expect(typeof resolveColdFetch).toBe('function');
      });
      resolveColdFetch([{ id: 'base-0', role: 'user', content: 'Initial prompt', createdAt: 1000 }]);
      const coldResult = await coldFetchPromise;
      // Caller of getThreadMessages MUST also receive merged mid-flight pushes while keeping live inTurn (#3)
      expect((coldResult.messages as Array<{ id: string }>).some((m) => m.id === 'push-125')).toBe(true);
      expect(coldResult.inTurn).toBe(true);

      const seeded = rt.peekCachedThreadMessages('dev-1::busy-first-open')?.messages as Array<{ id: string }>;
      expect(seeded).toHaveLength(120);
      expect(seeded[0]?.id).toBe('push-6');
      expect(seeded[119]?.id).toBe('push-125');

      // 3. Re-fetching unchanged thread history skips rewriting IDB and only touches access (#9),
      //    peekCachedThreadMessages also touches IndexedDB LRU (#7), and if another tab evicted the
      //    transcript from IDB, re-fetching detects touchThreadAccess()===false and re-persists (#6).
      await rt.flushCache();
      const scheduleWriteSpy = vi.spyOn(rt.localCache, 'scheduleThreadMessagesWrite');
      const touchSpy = vi.spyOn(rt.localCache, 'touchThreadAccess');
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          return [{ id: 'm-v2', role: 'assistant', content: 'Newer fetch 2', createdAt: 2000 }];
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'local-db:sessions:get') return { id: 's1', status: 'active' };
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });
      await rt.getThreadMessages('dev-1::s1');
      await rt.flushCache();
      scheduleWriteSpy.mockClear();
      touchSpy.mockClear();

      // peekCachedThreadMessages hit touches IndexedDB LRU (#7)
      expect(rt.peekCachedThreadMessages('dev-1::s1')).not.toBeNull();
      expect(touchSpy).toHaveBeenCalledWith('cn:user-a', 'dev-1::s1');
      touchSpy.mockClear();

      await rt.getThreadMessages('dev-1::s1');
      await new Promise((r) => setTimeout(r, 0));
      expect(scheduleWriteSpy).not.toHaveBeenCalled();
      expect(touchSpy).toHaveBeenCalledWith('cn:user-a', 'dev-1::s1');

      // Simulate another tab evicting dev-1::s1 from IndexedDB while this tab still holds the fingerprint
      touchSpy.mockResolvedValueOnce(false);
      await rt.getThreadMessages('dev-1::s1');
      await new Promise((r) => setTimeout(r, 0));
      expect(scheduleWriteSpy).toHaveBeenCalledTimes(1);
      touchSpy.mockRestore();

      // 4. Background activity pushes for unopened threads MUST NOT grow revision bookkeeping (#14).
      for (let i = 0; i < 200; i += 1) {
        emitCtrlEvent({
          type: 'remote-push',
          data: { deviceId: 'dev-1', channel: 'local-db:sessions:activity', payload: { sessionId: `unopened-${i}`, phase: 'running' } },
        });
      }
      const liveVerMap = (rt.state as unknown as { threadMessagesLiveVersion: Map<string, number> }).threadMessagesLiveVersion;
      const fetchSeqMap = (rt.state as unknown as { threadMessagesFetchSeq: Map<string, number> }).threadMessagesFetchSeq;
      expect(liveVerMap.size).toBeLessThanOrEqual(40);
      expect(fetchSeqMap.size).toBeLessThanOrEqual(40);
      rt.dispose();
    });

    // Basis: the host re-sends a Codex plan row under its existing id when the turn ends. The
    //   caches dropped it as a duplicate, so a thread reopened from cache pinned a finished plan.
    // Minimal failing input: a cached `update_plan` row, then a push of the same id carrying
    //   `terminalPlanSnapshot`; and the same push arriving while a history read is in flight.
    it("applies a plan row's closing update to the cached transcript and to a read in flight", async () => {
      const rt = stubAuthedRuntime(createSharedInMemoryIdb(), { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();
      const planRow = (extra?: Record<string, unknown>) => ({
        id: 'plan-row',
        toolUseId: 'plan:turn-1',
        role: 'tool_use',
        content: { toolName: 'update_plan', input: { plan: [{ step: 'a', status: 'in_progress' }] }, ...extra },
        createdAt: 1000,
      });
      const emitCtrlEvent = (rt.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(rt.controller);
      const pushClosing = (sessionId: string) =>
        emitCtrlEvent({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:messages:created',
            payload: { sessionId, message: planRow({ terminalPlanSnapshot: true }) },
          },
        });
      const sealedOf = (messages: unknown) =>
        (messages as Array<{ id: string; content: Record<string, unknown> }>).map(
          (m) => `${m.id}:${m.content.terminalPlanSnapshot === true}`,
        );

      let resolveRead: ((val: unknown) => void) | null = null;
      let holdRead = false;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          if (holdRead) return new Promise((resolve) => (resolveRead = resolve));
          return [planRow()];
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'local-db:sessions:get') return { id: 's-cached', status: 'active' };
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });

      await rt.getThreadMessages('dev-1::s-cached');
      pushClosing('s-cached');
      expect(sealedOf(rt.peekCachedThreadMessages('dev-1::s-cached')?.messages)).toEqual(['plan-row:true']);

      holdRead = true;
      const inFlight = rt.getThreadMessages('dev-1::s-flight');
      await vi.waitFor(() => expect(resolveRead).not.toBeNull());
      pushClosing('s-flight');
      // The read answers with the row as it was before the turn closed.
      resolveRead!([planRow()]);
      expect(sealedOf((await inFlight).messages)).toEqual(['plan-row:true']);
      rt.dispose();
    });

    it('never clobbers fresher live messages when a slow IndexedDB read resolves late', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      let resolveSlowIdb!: (val: CachedThreadMessagesEntry | null) => void;
      vi.spyOn(rt.localCache, 'getThreadMessages').mockImplementation(
        () =>
          new Promise<CachedThreadMessagesEntry | null>((resolve) => {
            resolveSlowIdb = resolve;
          }),
      );

      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          return [{ id: 'm-fresh', role: 'assistant', content: 'Fresh live answer', createdAt: 9000 }];
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'local-db:sessions:get') return { id: 's1', status: 'active' };
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });

      const staleIdbPromise = rt.getCachedThreadMessages('dev-1::s1');
      const liveResult = await rt.getThreadMessages('dev-1::s1');
      expect((liveResult.messages as Array<{ content: string }>)[0]?.content).toBe('Fresh live answer');

      resolveSlowIdb({
        key: 'cn:user-a::dev-1::s1',
        scope: 'cn:user-a',
        threadKey: 'dev-1::s1',
        data: {
          threadId: 'dev-1::s1',
          executorId: 'dev-1',
          sessionId: 's1',
          session: null,
          messages: [{ id: 'm-stale', role: 'assistant', content: 'Stale IDB answer', createdAt: 1000 }],
          pendingInteractions: [],
          inTurn: false,
        },
        savedAt: 1000,
        lastAccessedAt: 1000,
      });

      expect(await staleIdbPromise).toBeNull();
      const mem = rt.peekCachedThreadMessages('dev-1::s1');
      expect((mem?.messages as Array<{ content: string }>)[0]?.content).toBe('Fresh live answer');
      rt.dispose();
    });

    it('skips redundant snapshot/meta writes only after commit succeeds and preserves cached workdirs on transient failure', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      let rttJitter = 10;
      let title = 'Steady Thread';
      let workdirsMode: 'populated' | 'fail' | 'empty' = 'populated';
      vi.spyOn(rt.controller, 'listDevices').mockImplementation(async () => [
        { ...runner, rttMs: (rttJitter += 5), lastSeenAt: 1000 + rttJitter },
      ]);
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title, workingDir: '/work/cindy', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          return { platform: 'darwin', aliases: [{ projectKey: 'local:/work/cindy', alias: 'Cindy' }] };
        }
        if (channel === 'local-db:recent-workdirs:list') {
          if (workdirsMode === 'fail') throw new Error('timeout');
          return workdirsMode === 'populated' ? ['/work/cindy'] : [];
        }
        if (channel === 'maker:list-available-agents') {
          return [{ id: 'claude-code', name: 'Claude Code' }];
        }
        return [];
      });

      const origPutSnap = rt.localCache.putThreadsSnapshot.bind(rt.localCache);
      let failFirstSnapWrite = true;
      const putSnapSpy = vi.spyOn(rt.localCache, 'putThreadsSnapshot').mockImplementation(async (...args) => {
        if (failFirstSnapWrite) {
          failFirstSnapWrite = false;
          return false;
        }
        return origPutSnap(...args);
      });
      const putMetaSpy = vi.spyOn(rt.localCache, 'putRunnerMeta');

      await rt.bootstrap();
      // First sync write fails transiently -> fingerprint MUST NOT advance (#12)
      await rt.listThreads('active');
      await Promise.resolve();
      expect(putSnapSpy).toHaveBeenCalledTimes(1);

      // Identical second sync retries because first write failed, then succeeds
      await rt.listThreads('active');
      await new Promise((r) => setTimeout(r, 0));
      expect(putSnapSpy).toHaveBeenCalledTimes(2);
      expect(putMetaSpy).toHaveBeenCalledTimes(1);

      // Identical third sync (with rttMs/lastSeenAt jitter) skips both writes (#10)
      await rt.listThreads('active');
      await new Promise((r) => setTimeout(r, 0));
      expect(putSnapSpy).toHaveBeenCalledTimes(2);
      expect(putMetaSpy).toHaveBeenCalledTimes(1);

      // Actual thread change triggers a new snapshot write
      title = 'Updated Thread';
      const authRes = await rt.listThreads('active');
      expect(authRes.authoritative).toBe(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(putSnapSpy).toHaveBeenCalledTimes(3);

      // Failed listThreads where every online runner errors MUST NOT persist a stale snapshot (#6)
      // and reports authoritative: false (#2).
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          throw new Error('runner unreachable');
        }
        if (channel === 'local-db:recent-workdirs:list') {
          if (workdirsMode === 'fail') throw new Error('timeout');
          return workdirsMode === 'populated' ? ['/work/cindy'] : [];
        }
        if (channel === 'maker:list-available-agents') {
          return [{ id: 'claude-code', name: 'Claude Code' }];
        }
        return [];
      });
      const failedRes = await rt.listThreads('active', 80, null, true);
      expect(failedRes.authoritative).toBe(false);
      await new Promise((r) => setTimeout(r, 0));
      expect(putSnapSpy).toHaveBeenCalledTimes(3);

      // Transient workdirs failure preserves previously cached workdirs, while authoritative [] replaces them (#11)
      const meta1 = await rt.getRunnerMeta('dev-1');
      expect(meta1.workdirs).toEqual(['/work/cindy']);
      workdirsMode = 'fail';
      const meta2 = await rt.getRunnerMeta('dev-1');
      expect(meta2.workdirs).toEqual(['/work/cindy']);
      workdirsMode = 'empty';
      const meta3 = await rt.getRunnerMeta('dev-1');
      expect(meta3.workdirs).toEqual([]);
      rt.dispose();
    });

    it('keeps a read project order across reload when only project names were loaded', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValue([runner]);
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          return [{ id: 's1', title: 'T', workingDir: '/work/cindy', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'sidebar-settings:get-project-aliases') {
          return { platform: 'darwin', aliases: [{ projectKey: 'local:/work/cindy', alias: 'Cindy' }] };
        }
        if (channel === 'sidebar-settings:get-project-order') {
          return { authoritative: true, projectOrder: 'custom', manualProjectOrder: ['local:/work/cindy'] };
        }
        return [];
      });
      await rt.bootstrap();
      await rt.listThreads('active');
      expect(await rt.getRunnerProjectOrder('dev-1')).toEqual({
        projectOrder: 'custom',
        manualProjectOrder: ['local:/work/cindy'],
      });
      await new Promise((r) => setTimeout(r, 0));
      rt.dispose();

      const reloaded = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      vi.spyOn(reloaded.controller, 'listDevices').mockResolvedValue([{ ...runner, online: false }]);
      await reloaded.bootstrap();
      expect(reloaded.peekCachedRunnerMeta('dev-1')?.projectOrder).toEqual({
        projectOrder: 'custom',
        manualProjectOrder: ['local:/work/cindy'],
      });
      reloaded.dispose();
    });

    it('restores the confirmed project order over an older one kept inside cached model-picker data', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const seed = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await seed.localCache.putRunnerMeta('cn:user-a', 'dev-1', {
        meta: {
          workdirs: ['/work/cindy'],
          agents: [{ id: 'claude-code', name: 'Claude Code' }],
          providers: [],
          projectOrder: { projectOrder: 'custom', manualProjectOrder: ['local:/work/old'] },
        },
        projectOrder: { projectOrder: 'custom', manualProjectOrder: ['local:/work/new'] },
      });
      seed.dispose();

      const reloaded = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      vi.spyOn(reloaded.controller, 'listDevices').mockResolvedValue([{ ...runner, online: false }]);
      await reloaded.bootstrap();
      expect(reloaded.peekCachedRunnerMeta('dev-1')?.projectOrder).toEqual({
        projectOrder: 'custom',
        manualProjectOrder: ['local:/work/new'],
      });
      reloaded.dispose();
    });

    it('immediately wipes persisted IndexedDB cache, propagates sign-out to sibling UI/auth without second server logout, and cancels pending writes', async () => {
      vi.useFakeTimers();
      try {
        const channelPeers = new Set<{ onmessage: ((ev: MessageEvent) => void) | null }>();
        class FakeBroadcastChannel {
          onmessage: ((ev: MessageEvent) => void) | null = null;
          constructor(_name: string) {
            channelPeers.add(this);
          }
          postMessage(data: unknown) {
            for (const peer of channelPeers) {
              if (peer !== this) peer.onmessage?.({ data } as MessageEvent);
            }
          }
          close() {
            channelPeers.delete(this);
          }
        }
        vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

        const sharedIdb = createSharedInMemoryIdb();
        const rtA = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        const rtB = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        const tabBAuthEvents: Array<boolean> = [];
        rtB.onEvent((ev) => {
          if (ev.type === 'auth') tabBAuthEvents.push(ev.data.authenticated);
        });
        const tabBClearLocalSpy = vi.spyOn(rtB.auth, 'clearLocalSession');
        const tabBServerLogoutSpy = vi.spyOn(rtB.auth, 'logout');

        for (const rt of [rtA, rtB]) {
          vi.spyOn(rt.controller, 'listDevices').mockResolvedValue([runner]);
          vi.spyOn(rt.controller, 'ensureLink').mockResolvedValue({} as never);
          vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
          vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
            if (channel === 'local-db:sessions:list') {
              return [{ id: 's1', title: 'Private Task', updatedAt: 5000, createdAt: 4000 }];
            }
            if (channel === 'local-db:messages:list') {
              return [{ id: 'm1', role: 'user', content: 'Sensitive prompt', createdAt: 5000 }];
            }
            if (channel === 'maker:get-pending-interactions') return [];
            if (channel === 'maker:session-in-turn') return false;
            return [];
          });
        }

        await rtA.bootstrap();
        await rtB.bootstrap();
        await rtA.listThreads('active');
        await rtA.getThreadMessages('dev-1::s1');
        await rtB.getThreadMessages('dev-1::s1');

        // Tab A signs out -> wipes IDB, invalidates sibling Tab B's local auth & UI without a second server logout (#1)
        await rtA.logout();
        expect(rtA.getCachedThreads('active')).toBeNull();
        expect(rtB.getCachedThreads('active')).toBeNull();
        expect(rtB.peekCachedThreadMessages('dev-1::s1')).toBeNull();
        expect(tabBClearLocalSpy).toHaveBeenCalledTimes(1);
        expect(tabBServerLogoutSpy).not.toHaveBeenCalled();
        expect(tabBAuthEvents).toContain(false);

        await vi.advanceTimersByTimeAsync(1_000);
        await rtB.flushCache();

        const rtAfter = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        await rtAfter.bootstrap();
        expect(rtAfter.getCachedThreads('active')).toBeNull();
        expect(await rtAfter.getCachedThreadMessages('dev-1::s1')).toBeNull();
        rtA.dispose();
        rtB.dispose();
        rtAfter.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it('honors cross-tab sign-out arriving while restoreSession() is still pending on a cold tab', async () => {
      const channelPeers = new Set<{ onmessage: ((ev: MessageEvent) => void) | null }>();
      class FakeBroadcastChannel {
        onmessage: ((ev: MessageEvent) => void) | null = null;
        constructor(_name: string) {
          channelPeers.add(this);
        }
        postMessage(data: unknown) {
          for (const peer of channelPeers) {
            if (peer !== this) peer.onmessage?.({ data } as MessageEvent);
          }
        }
        close() {
          channelPeers.delete(this);
        }
      }
      vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);

      const sharedIdb = createSharedInMemoryIdb();
      const tabA = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await tabA.bootstrap();

      // Cold Tab B: restoreSession() is still in flight while getCurrentScope() is null
      const tabB = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb }),
      });
      let authedInTabB = false;
      let resolveRestore!: () => void;
      vi.spyOn(tabB.auth, 'restoreSession').mockImplementation(
        () =>
          new Promise<AuthState>((resolve) => {
            resolveRestore = () => {
              authedInTabB = true;
              resolve(tabB.auth.getState());
            };
          }),
      );
      vi.spyOn(tabB.auth, 'getState').mockImplementation(() => ({
        authenticated: authedInTabB,
        region: 'cn',
        deviceId: tabB.auth.deviceId,
        deviceName: tabB.auth.deviceName,
        user: authedInTabB
          ? { id: 'user-a', displayName: 'user-a', email: null, kind: 'personal', orgId: null, orgName: null, role: 'member' }
          : null,
        error: null,
      }));
      const tabBClearSpy = vi.spyOn(tabB.auth, 'clearLocalSession').mockImplementation(() => {
        authedInTabB = false;
        return true;
      });
      const tabBStartSpy = vi.spyOn(tabB.controller, 'start').mockResolvedValue(undefined);

      // Force cold Tab B to run `restoreSession()` directly (simulating a cold tab racing Tab A's logout)
      vi.spyOn(tabB.tabHub, 'hasChannel').mockReturnValue(false);
      const bootPromise = tabB.bootstrap();
      // Tab A signs out while Tab B's restoreSession() is still pending
      await tabA.logout();

      // Tab B's late restoreSession() resolves -> MUST recognize invalidation and clear instead of signing in (#2)
      resolveRestore();
      const stateAfter = await bootPromise;
      expect(tabBClearSpy).toHaveBeenCalledTimes(1);
      expect(tabBStartSpy).not.toHaveBeenCalled();
      expect(stateAfter.auth.authenticated).toBe(false);
      expect(tabB.getCachedThreads('active')).toBeNull();

      tabA.dispose();
      tabB.dispose();
    });

    it('guards finally cleanup by scopeGeneration across logout and supports unsubscribeThread', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const unsubSpy = vi.spyOn(rt.controller, 'unsubscribe').mockResolvedValue(undefined);
      await rt.unsubscribeThread('dev-1::s1');
      expect(unsubSpy).toHaveBeenCalledWith('dev-1', ['session:s1']);

      // Start a slow fetch under generation 1, then logout (bumping scopeGeneration),
      // then start a fresh fetch for the same threadId under generation 2 and finish gen 1 late.
      let resolveGen1!: (val: unknown) => void;
      let resolveGen2!: (val: unknown) => void;
      let call = 0;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          call += 1;
          return new Promise((resolve) => {
            if (call === 1) resolveGen1 = resolve;
            else resolveGen2 = resolve;
          });
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });

      const pGen1 = rt.getThreadMessages('dev-1::s1');
      await rt.logout();
      const pGen2 = rt.getThreadMessages('dev-1::s1');

      const activeOps = (rt.state as unknown as { activeThreadOps: Map<string, number> }).activeThreadOps;
      const inFlightPushes = (rt.state as unknown as { inFlightPushedMessages: Map<string, unknown[]> }).inFlightPushedMessages;
      expect(activeOps.get('dev-1::s1')).toBe(1);
      expect(inFlightPushes.has('dev-1::s1')).toBe(true);

      // Late gen-1 completion MUST NOT decrement gen-2's activeThreadOps or delete gen-2's push buffer
      resolveGen1([{ id: 'm-gen1', role: 'assistant', content: 'old', createdAt: 1000 }]);
      await pGen1;
      expect(activeOps.get('dev-1::s1')).toBe(1);
      expect(inFlightPushes.has('dev-1::s1')).toBe(true);

      resolveGen2([{ id: 'm-gen2', role: 'assistant', content: 'new', createdAt: 2000 }]);
      await pGen2;
      expect(activeOps.has('dev-1::s1')).toBe(false);
      expect(inFlightPushes.has('dev-1::s1')).toBe(false);
      rt.dispose();
    });

    it('rejects renameRunner in standby tabs, reconciles in-flight syncs, and restores renamed Buddy labels from cache', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt1 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      let resolveSessions!: (val: unknown[]) => void;
      let holdSessions = false;

      vi.spyOn(rt1.controller, 'listDevices').mockResolvedValue([runner]);
      vi.spyOn(rt1.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt1.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt1.controller, 'renameDevice').mockResolvedValue({ deviceId: 'dev-1', name: 'Studio Renamed' });
      vi.spyOn(rt1.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          if (holdSessions) {
            return new Promise((resolve) => {
              resolveSessions = resolve;
            });
          }
          return [{ id: 's1', title: 'Task 1', workingDir: '/work/cindy', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'local-db:bots:list') {
          return [{ id: 'bot-1', name: 'Helper', status: 'active' }];
        }
        return [];
      });

      await rt1.bootstrap();

      // Standby tab without a BroadcastChannel hub must reject rename before touching controller
      vi.spyOn(rt1, 'getTabLeadership').mockReturnValueOnce('standby');
      vi.spyOn(rt1.tabHub, 'hasChannel').mockReturnValueOnce(false);
      await expect(rt1.renameRunner('dev-1', 'Blocked')).rejects.toMatchObject({ code: 'STANDBY_TAB' });

      // Concurrent rename on the same device must be serialized (RENAME_IN_PROGRESS)
      let releaseFirstRename!: (val: { deviceId: string; name: string }) => void;
      vi.spyOn(rt1.controller, 'renameDevice').mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseFirstRename = resolve;
          }),
      );
      const firstRename = rt1.renameRunner('dev-1', 'First');
      await expect(rt1.renameRunner('dev-1', 'Second')).rejects.toMatchObject({
        code: 'RENAME_IN_PROGRESS',
      });
      releaseFirstRename({ deviceId: 'dev-1', name: 'Mac Studio' });
      await firstRename;

      // Partial rename surfaces RENAME_PARTIAL and does NOT mask newer directory names from other devices
      vi.spyOn(rt1.controller, 'renameDevice').mockRejectedValueOnce(
        Object.assign(new Error('partial'), { code: 'RENAME_PARTIAL', appliedName: 'Mac Studio Partial' }),
      );
      await expect(rt1.renameRunner('dev-1', 'Mac Studio Partial')).rejects.toMatchObject({
        code: 'RENAME_PARTIAL',
      });
      const freshAfterPartial = await rt1.listRunners();
      expect(freshAfterPartial.runners[0]?.name).toBe('Mac Studio');

      // Initial sync populates cached runner, thread, and per-runner Buddy roster
      const initial = await rt1.listThreads('active', 80, undefined, true);
      expect(initial.runners[0]?.name).toBe('Mac Studio');
      expect(initial.buddies[0]?.executorName).toBe('Mac Studio');

      // Start an in-flight sync that read the pre-rename directory ('Mac Studio')
      holdSessions = true;
      const inFlightSync = rt1.listThreads('active', 80, undefined, true);
      await new Promise((r) => setTimeout(r, 10));

      // Rename completes while sync is still waiting on sessions:list
      await rt1.renameRunner('dev-1', 'Studio Renamed');

      // In-flight sync resolves with stale runner name, but reconciliation preserves 'Studio Renamed'
      resolveSessions([{ id: 's1', title: 'Task 1', workingDir: '/work/cindy', updatedAt: 5000, createdAt: 4000 }]);
      const synced = await inFlightSync;
      expect(synced.runners[0]?.name).toBe('Studio Renamed');
      expect(synced.threads[0]?.executorName).toBe('Studio Renamed');
      expect(synced.buddies[0]?.executorName).toBe('Studio Renamed');

      await rt1.flushCache();
      rt1.dispose();

      // Reload into a fresh runtime: hydrated Buddy roster must show 'Studio Renamed' immediately
      const rt2 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt2.bootstrap();
      const hydrated = rt2.getCachedThreads('active');
      expect(hydrated?.runners[0]?.name).toBe('Studio Renamed');
      expect(hydrated?.threads[0]?.executorName).toBe('Studio Renamed');
      expect(hydrated?.buddies[0]?.executorName).toBe('Studio Renamed');
      rt2.dispose();
    });

    it('deleteRunner is bound to the confirming account, fences in-flight syncs, and leaves nothing to rehydrate', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt1 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      const oldMac: RunnerDevice = { ...runner, deviceId: 'dev-2', name: 'Old Mac' };
      let oldMacOnline = true;
      let holdSessions = false;
      let resolveSessions!: (val: unknown[]) => void;

      vi.spyOn(rt1.controller, 'listDevices').mockImplementation(async () => [
        runner,
        { ...oldMac, online: oldMacOnline, remoteControlEnabled: oldMacOnline },
      ]);
      vi.spyOn(rt1.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt1.controller, 'subscribe').mockResolvedValue(undefined);
      const deleteDevice = vi
        .spyOn(rt1.controller, 'deleteDevice')
        .mockResolvedValue({ deviceId: 'dev-2', deleted: true });
      vi.spyOn(rt1.controller, 'invoke').mockImplementation(async (deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          if (holdSessions && deviceId === 'dev-1') {
            return new Promise((resolve) => {
              resolveSessions = resolve;
            });
          }
          return [{ id: `s-${deviceId}`, title: `Task on ${deviceId}`, workingDir: '/work', updatedAt: 5000, createdAt: 4000 }];
        }
        if (channel === 'local-db:bots:list') return [{ id: 'bot-1', name: 'Helper', status: 'active' }];
        return [];
      });

      await rt1.bootstrap();
      const initial = await rt1.listThreads('active', 80, undefined, true);
      expect(initial.threads.map((t) => t.executorId).sort()).toEqual(['dev-1', 'dev-2']);

      // A request confirmed under another account never reaches the controller.
      await expect(rt1.deleteRunner('dev-2', { region: 'cn', userId: 'user-b' })).rejects.toMatchObject({
        code: 'SESSION_CHANGED',
      });
      expect(deleteDevice).not.toHaveBeenCalled();

      // A sync that read the roster before the delete must not bring the device back.
      oldMacOnline = false;
      holdSessions = true;
      const inFlightSync = rt1.listThreads('active', 80, undefined, true);
      await new Promise((r) => setTimeout(r, 10));
      const memCache = (rt1.state as unknown as { threadMessagesMemCache: Map<string, unknown> }).threadMessagesMemCache;
      memCache.set('dev-2::s-old-transcript', { messages: [] });
      await expect(rt1.deleteRunner('dev-2')).resolves.toEqual({ deviceId: 'dev-2', deleted: true });
      expect([...memCache.keys()].some((key) => key.startsWith('dev-2::'))).toBe(false);
      resolveSessions([{ id: 's-dev-1', title: 'Task on dev-1', workingDir: '/work', updatedAt: 5000, createdAt: 4000 }]);
      const synced = await inFlightSync;
      expect(synced.runners.map((r) => r.deviceId)).toEqual(['dev-1']);
      expect(synced.threads.map((t) => t.executorId)).toEqual(['dev-1']);
      expect(synced.buddies.every((b) => b.executorId !== 'dev-2')).toBe(true);

      await rt1.flushCache();
      rt1.dispose();

      const rt2 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt2.bootstrap();
      const hydrated = rt2.getCachedThreads('active');
      expect(hydrated?.runners.map((r) => r.deviceId)).toEqual(['dev-1']);
      expect(hydrated?.threads.map((t) => t.executorId)).toEqual(['dev-1']);
      expect(hydrated?.buddies.every((b) => b.executorId !== 'dev-2')).toBe(true);
      rt2.dispose();
    });

    it('resolves primary getRunnerMeta without waiting on slow sibling runners, loads sibling & shared catalogs via getRunnerRemoteCatalogs, and forwards agentDeviceId on createThread', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      const siblingRunner: RunnerDevice = {
        ...runner,
        deviceId: 'dev-siena',
        name: 'siena',
      };
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValue([runner, siblingRunner]);
      const invokeSpy = vi.spyOn(rt.controller, 'invoke').mockImplementation(async (deviceId, channel, args) => {
        if (deviceId === 'dev-1') {
          if (channel === 'local-db:recent-workdirs:list') return ['/work/cindy'];
          if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
          if (channel === 'maker:provider:list') return { providers: [] };
          if (channel === 'maker:model-favorites:get') return [];
          if (channel === 'maker:list-plugin-engines') return [];
          if (channel === 'maker:model-catalog:read') {
            const req = args?.[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
            if (req?.op === 'locations') {
              return {
                status: 'complete',
                locations: [
                  { agentDeviceId: 'dev-siena', name: 'siena' },
                  { agentDeviceId: 'share:sh-1', name: 'Alice' },
                ],
              };
            }
            if (req?.op === 'read' && req.agentDeviceId === 'dev-siena' && req.channel === 'maker:list-plugin-engines') {
              return [
                {
                  key: 'antigravity:agy',
                  providerId: 'acp-plugin:antigravity:agy',
                  name: 'Antigravity',
                  availability: { state: 'available' },
                  remoteUse: { supported: true, enabled: true },
                  models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'], defaultEffort: 'high' }],
                },
              ];
            }
          }
          if (channel === 'maker:provider-share:received-catalogs') {
            return {
              shares: [
                {
                  agentDeviceId: 'share:sh-1',
                  shareId: 'sh-1',
                  providerId: 'anthropic',
                  providerLabel: 'Claude',
                  deviceName: 'Cindy',
                  owner: { displayName: 'Alice', avatarUrl: null },
                  status: 'active',
                  hostOnline: true,
                  catalog: {
                    providers: [
                      {
                        id: 'anthropic',
                        name: 'Claude',
                        connected: true,
                        agents: ['claude-code'],
                        models: { 'claude-code': [] },
                      },
                    ],
                  },
                },
              ],
            };
          }
          if (channel === 'maker:create-session') return { sessionId: 'sess-remote-1' };
          return null;
        }
        if (deviceId === 'dev-siena') {
          if (channel === 'maker:provider:list') return { providers: [] };
          if (channel === 'maker:model-favorites:get') {
            return [{ uid: 'f1', providerId: 'anthropic', modelId: 'claude-opus-5-5', agent: 'cc', effort: 'high' }];
          }
          if (channel === 'maker:list-plugin-engines') {
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                remoteUse: { supported: true, enabled: true },
                models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'], defaultEffort: 'high' }],
              },
            ];
          }
        }
        return null;
      });

      await rt.bootstrap();
      const meta = await rt.getRunnerMeta('dev-1');
      expect(meta.deviceId).toBe('dev-1');
      // Primary getRunnerMeta MUST NOT query sibling runners or block on them
      expect(invokeSpy.mock.calls.some(([d]) => d === 'dev-siena')).toBe(false);

      const remote = await rt.getRunnerRemoteCatalogs('dev-1');
      // Favorites stay strictly scoped to the task computer; sibling favorites are never borrowed.
      expect(invokeSpy.mock.calls.some(([d, ch]) => d === 'dev-siena' && ch === 'maker:model-favorites:get')).toBe(false);
      expect(remote.remoteCatalogs).toHaveLength(2);
      expect(remote.remoteCatalogs[0]?.deviceId).toBe('dev-siena');
      expect(remote.remoteCatalogs[0]?.pluginEngines[0]?.models[0]?.id).toBe('gemini-4-neon');
      expect(remote.remoteCatalogs[1]).toMatchObject({
        deviceId: 'share:sh-1',
        deviceName: 'Alice',
        isShare: true,
      });

      await rt.createThread({
        executorId: 'dev-1',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        providerId: 'acp-plugin:antigravity:agy',
        agentDeviceId: 'dev-siena',
        effort: 'high',
        fastMode: false,
      });
      expect(invokeSpy).toHaveBeenCalledWith('dev-1', 'maker:create-session', [
        expect.objectContaining({
          agentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:antigravity:agy',
          agentDeviceId: 'dev-siena',
          effort: 'high',
          fastMode: false,
        }),
      ]);
      rt.dispose();
    });

    it('shares one single-flight workdirs read across concurrent getRunnerWorkdirs and getRunnerMeta, filters non-existent dirs, and updates cached meta', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValue([runner]);
      let workdirCalls = 0;
      let workdirList: unknown[] = [
        { path: '/work/cindy', exists: true },
        { path: '/work/deleted-dir', exists: false },
      ];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:recent-workdirs:list') {
          workdirCalls += 1;
          await new Promise((r) => setTimeout(r, 10));
          return workdirList;
        }
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') return { providers: [] };
        if (channel === 'maker:model-favorites:get') return [];
        if (channel === 'maker:list-plugin-engines') return [];
        return null;
      });

      await rt.bootstrap();
      const [dirs1] = await Promise.all([
        rt.getRunnerWorkdirs('dev-1'),
        rt.getRunnerMeta('dev-1'),
      ]);
      expect(workdirCalls).toBe(1);
      expect(dirs1).toEqual(['/work/cindy']);
      expect(rt.peekCachedRunnerWorkdirs('dev-1')).toEqual(['/work/cindy']);

      workdirList = [
        { path: '/work/new-project', exists: true },
        { path: '/work/cindy', exists: true },
      ];
      const refreshed = await rt.getRunnerWorkdirs('dev-1');
      expect(workdirCalls).toBe(2);
      expect(refreshed).toEqual(['/work/new-project', '/work/cindy']);
      expect(rt.peekCachedRunnerWorkdirs('dev-1')).toEqual(['/work/new-project', '/work/cindy']);
      rt.dispose();
    });

    // Basis: Project aliases fetched via shared DeviceConfigSyncStore single-flight must avoid
    // duplicate RPCs across listThreads + NewThreadModal (including concurrent push invalidations),
    // preserve live aliases on transient timeouts without marking fresh, and honor empty-alias
    // deletions across cold IndexedDB reload without resurrecting an older cached alias.
    // Coverage gap: prior tests only checked project aliases on thread rows, not shared single-flight
    // reads, deletion persistence, or cold-reload hydration into runner meta / picker APIs.
    // Minimal failing input: push invalidation while modal is active + listThreads, transient timeout,
    // and alias deletion persisted before cold reload.
    // Tier: unit
    it('shares single-flight project alias reads across listThreads and modal, preserves on timeout, and honors deletions across reload', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt1 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      vi.spyOn(rt1.controller, 'listDevices').mockResolvedValue([runner]);
      vi.spyOn(rt1.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt1.controller, 'subscribe').mockResolvedValue(undefined);
      let aliasCalls = 0;
      let hostAliases: Array<{ projectKey: string; alias: string }> = [
        { projectKey: 'local:/Users/dev/Work/xdanger/cindy', alias: 'Cindy Custom' },
      ];
      let failAliasRead = false;
      vi.spyOn(rt1.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'sidebar-settings:get-project-aliases') {
          aliasCalls += 1;
          if (failAliasRead) {
            throw new Error('timeout');
          }
          return {
            platform: 'darwin',
            aliases: hostAliases,
          };
        }
        if (channel === 'local-db:recent-workdirs:list') {
          return [{ path: '/Users/dev/Work/xdanger/cindy', exists: true }];
        }
        if (channel === 'local-db:sessions:list') return [];
        if (channel === 'local-db:bots:list') return [];
        if (channel === 'maker:list-active') return [];
        if (channel === 'maker:list-available-agents') return [{ id: 'codex', name: 'Codex' }];
        if (channel === 'maker:provider:list') return { providers: [] };
        if (channel === 'maker:model-favorites:get') return [];
        if (channel === 'maker:list-plugin-engines') return [];
        return null;
      });

      await rt1.bootstrap();
      await rt1.listThreads('active');
      expect(aliasCalls).toBe(1);
      expect(rt1.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([
        ['local:/Users/dev/Work/xdanger/cindy', 'Cindy Custom'],
      ]);

      // Opening NewThreadModal (`onlyStale: true`) reuses live aliases with 0 duplicate RPCs
      const release = rt1.retainDeviceConfig('dev-1');
      const meta = await rt1.getRunnerMeta('dev-1', { onlyStale: true });
      expect(aliasCalls).toBe(1);
      expect(meta.projectAliases?.aliases).toEqual([
        ['local:/Users/dev/Work/xdanger/cindy', 'Cindy Custom'],
      ]);

      // Desktop rename push while modal is open + overlapping listThreads shares ONE alias RPC
      hostAliases = [{ projectKey: 'local:/Users/dev/Work/xdanger/cindy', alias: 'Cindy v2' }];
      rt1.deviceConfigs.handleRemotePush('dev-1', 'local-db:project-aliases:changed', {});
      rt1.aggregator.applyRemotePush('dev-1', 'local-db:project-aliases:changed', {});
      await rt1.listThreads('active');
      expect(aliasCalls).toBe(2);
      expect(rt1.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([
        ['local:/Users/dev/Work/xdanger/cindy', 'Cindy v2'],
      ]);

      // Transient timeout during a later refresh preserves `Cindy v2` and keeps domain stale
      failAliasRead = true;
      rt1.deviceConfigs.handleRemotePush('dev-1', 'local-db:project-aliases:changed', {});
      rt1.aggregator.applyRemotePush('dev-1', 'local-db:project-aliases:changed', {});
      await rt1.listThreads('active');
      expect(rt1.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([
        ['local:/Users/dev/Work/xdanger/cindy', 'Cindy v2'],
      ]);
      expect(rt1.getDeviceConfigSnapshot('dev-1')?.hasStaleProjectAliases).toBe(true);

      // Deleting the alias in Desktop persists an authoritative empty snapshot
      failAliasRead = false;
      hostAliases = [];
      await rt1.listThreads('active', 80, null, true);
      expect(rt1.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([]);
      expect(rt1.getDeviceConfigSnapshot('dev-1')?.hasStaleProjectAliases).toBe(false);

      // Cross-writer A (empty via listThreads) -> B (via modal/picker) -> A (empty via listThreads)
      // MUST NOT skip writing A back to IndexedDB even when workdirs/buddies are unchanged.
      hostAliases = [{ projectKey: 'local:/Users/dev/Work/xdanger/cindy', alias: 'Transient B' }];
      await rt1.getRunnerProjectAliases('dev-1');
      await rt1.flushCache();
      expect(rt1.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([
        ['local:/Users/dev/Work/xdanger/cindy', 'Transient B'],
      ]);
      // Timeout during listThreads MUST preserve the config store's latest `Transient B` (not revert to aggregator's earlier `[]`)
      failAliasRead = true;
      const timedOutSync = await rt1.listThreads('active', 80, null, true);
      expect(timedOutSync.authoritative).toBe(true);
      expect(rt1.aggregator.peekRunnerProjectAliases('dev-1')?.aliases).toEqual([
        ['local:/Users/dev/Work/xdanger/cindy', 'Transient B'],
      ]);

      // Now delete again via listThreads (A -> B -> A) and confirm cold reload stays empty
      failAliasRead = false;
      hostAliases = [];
      await rt1.listThreads('active', 80, null, true);
      expect(rt1.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([]);
      release();
      await rt1.flushCache();
      rt1.dispose();

      // Cold reload MUST honor the authoritative empty alias snapshot (never resurrect `Cindy Custom`)
      const rt2 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt2.bootstrap();
      expect(rt2.peekCachedRunnerProjectAliases('dev-1')?.aliases).toEqual([]);
      const cachedMeta = await rt2.getCachedRunnerMeta('dev-1');
      expect(cachedMeta?.projectAliases?.aliases).toEqual([]);
      rt2.dispose();
    });

    // Basis: Messages with attachments (send, steer with enqueue fallback, attachment-only, and createThread)
    // must route through Desktop's maker:input:enqueue / maker:input:steer with serialized files[] and JSON
    // persistedContent so Desktop materializes OSS/Agent-Net refs once for both agent and SQLite history.
    // Coverage gap: existing send/create tests only cover plain-text payloads without attachments.
    // Minimal failing input: calling sendMessage('dev-1::s1', '', 'send', [img]) or mode='steer' returning false.
    // Tier: unit
    it('sends the calling tab’s UI language with sends, first prompts, and queued steers', async () => {
      const scope = globalThis as { __NARA_I18N_BRIDGE__?: unknown };
      const previousBridge = scope.__NARA_I18N_BRIDGE__;
      registerRuntimeI18nBridge({ getActiveLocale: () => 'en', translate: (_l, key) => key });
      const rt = stubAuthedRuntime(createSharedInMemoryIdb(), { userId: 'user-a', region: 'global' });
      const calls: Array<{ channel: string; args: unknown[] }> = [];
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push({ channel, args });
        if (channel === 'local-db:sessions:get') {
          return { id: 's1', agentKind: 'codex', workingDir: '/work/app', model: 'gpt-5' };
        }
        if (channel === 'maker:create-session') return { sessionId: 's-new' };
        if (channel === 'maker:input:steer') return true;
        return null;
      });
      const queuedFor = (channel: string) =>
        calls.filter((c) => c.channel === channel).at(-1)!.args[1] as Record<string, unknown>;
      try {
        await rt.sendMessage('dev-1::s1', 'plain', 'send');
        expect(queuedFor('maker:input:enqueue')).toMatchObject({ uiLanguage: 'en' });
        expect(queuedFor('maker:input:enqueue')).not.toHaveProperty('classicalStyle');

        await rt.sendMessage('dev-1::s1', 'from a 文言 tab', 'send', [], { uiLanguage: 'zh-Hans-x-lzh' });
        expect(queuedFor('maker:input:enqueue')).toMatchObject({
          uiLanguage: 'zh-Hans-x-lzh',
          classicalStyle: 'prose',
        });

        await rt.createThread({
          executorId: 'dev-1',
          workingDir: '/work/app',
          agentKind: 'codex',
          model: 'gpt-5',
          prompt: 'first',
          uiLanguage: 'ja',
        });
        expect(queuedFor('maker:input:enqueue')).toMatchObject({ text: 'first', uiLanguage: 'ja' });

        await rt.steerQueuedInput('dev-1::s1', { clientId: 'cid-q', text: 'steer', uiLanguage: 'ko' });
        expect(queuedFor('maker:input:steer')).toMatchObject({ text: 'steer', uiLanguage: 'ko' });
      } finally {
        scope.__NARA_I18N_BRIDGE__ = previousBridge;
        rt.dispose();
      }
    });

    it('routes attachment-bearing send, steer (with enqueue fallback), and createThread through Desktop input queue', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'global' });
      const img = buildUploadedAttachment({
        ossKey: 'agent-net-v3/slot/img',
        name: 'ui.png',
        size: 2048,
        sha256: 'b'.repeat(64),
        mimeType: 'image/png',
      });
      const doc = buildUploadedAttachment({
        ossKey: 'agent-net-v3/slot/doc',
        name: 'notes.md',
        size: 512,
        sha256: 'c'.repeat(64),
        mimeType: 'text/markdown',
      });

      const calls: Array<{ channel: string; args: unknown[] }> = [];
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push({ channel, args });
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's1',
            agentKind: 'codex',
            workingDir: '/work/app',
            model: 'gpt-5',
            sdkSessionId: 'sdk-99',
            providerId: 'openai',
          };
        }
        if (channel === 'maker:input:steer') return false;
        if (channel === 'maker:create-session') return { sessionId: 's-new' };
        return null;
      });

      // 1. Attachment-only normal send -> maker:input:enqueue with persistedContent JSON + files[]
      await rt.sendMessage('dev-1::s1', '', 'send', [img]);
      const enqueueCall = calls.find((c) => c.channel === 'maker:input:enqueue');
      expect(enqueueCall).toBeDefined();
      const queued = enqueueCall!.args[1] as Record<string, unknown>;
      expect(queued.text).toBe('');
      expect(queued.files).toEqual([img]);
      expect(JSON.parse(queued.persistedContent as string)).toEqual({
        text: '',
        images: [
          {
            url: img.path,
            originalName: 'ui.png',
            mimeType: 'image/png',
            size: 2048,
            sha256: 'b'.repeat(64),
          },
        ],
        files: [],
      });
      expect(queued.createOpts).toMatchObject({
        agentKind: 'codex',
        workingDir: '/work/app',
        model: 'gpt-5',
        resumeSessionId: 'sdk-99',
        providerId: 'openai',
      });

      // 2. Steer with attachment when turn already settled (steer returns false) -> falls back to enqueue
      calls.length = 0;
      await rt.sendMessage('dev-1::s1', 'follow up', 'steer', [doc]);
      expect(calls.map((c) => c.channel)).toEqual([
        'local-db:sessions:get',
        'maker:input:steer',
        'maker:input:enqueue',
      ]);

      // 3. createThread with ACP agent + attachment + pre-generated sessionId -> forwards `id` and
      //    clamps createOpts.agentKind away from 'acp' so Desktop INPUT_ENQUEUE admits ordinary ACP tasks
      calls.length = 0;
      await rt.createThread({
        executorId: 'dev-1',
        sessionId: 'pre-gen-sess-1',
        workingDir: '/work/app',
        agentKind: 'acp',
        providerId: 'acp-plugin:antigravity:agy',
        model: 'gemini-4-neon',
        prompt: '',
        attachments: [img, doc],
        clientId: 'cid-acp-1',
      });
      expect(calls.map((c) => c.channel)).toEqual(['maker:create-session', 'maker:input:enqueue']);
      expect((calls[0]!.args[0] as Record<string, unknown>).id).toBe('pre-gen-sess-1');
      const createdQueued = calls[1]!.args[1] as Record<string, unknown>;
      expect(createdQueued.clientId).toBe('cid-acp-1');
      expect((createdQueued.createOpts as Record<string, unknown>).agentKind).toBe('claude-code');
      expect((createdQueued.createOpts as Record<string, unknown>).providerId).toBe('acp-plugin:antigravity:agy');
      expect(createdQueued.files).toEqual([img, doc]);
      expect(JSON.parse(createdQueued.persistedContent as string)).toMatchObject({
        text: '',
        images: [{ url: img.path, originalName: 'ui.png' }],
        files: [{ name: 'notes.md', path: doc.path }],
      });

      // 4. Timeout on attachment send reconciles against Desktop persistence by clientId
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:get') return { id: 's1', agentKind: 'claude-code' };
        if (channel === 'maker:input:enqueue') {
          throw Object.assign(new Error('Invoke timed out'), { code: 'TIMEOUT' });
        }
        if (channel === 'local-db:messages:list') {
          return [{ id: 'm1', clientId: 'cid-timeout-1', role: 'user', content: 'hi' }];
        }
        return null;
      });
      await expect(
        rt.sendMessage('dev-1::s1', 'hi', 'send', [img], { clientId: 'cid-timeout-1' }),
      ).resolves.toBeNull();

      // 5. Stop during createThread cancels before maker:input:enqueue is dispatched
      let releaseCreate!: () => void;
      const invokedChannels: string[] = [];
      const createStarted = new Promise<void>((resolve) => {
        vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
          invokedChannels.push(channel);
          if (channel === 'maker:create-session') {
            resolve();
            await new Promise<void>((r) => {
              releaseCreate = r;
            });
            return { id: 'pre-gen-stop-1', sessionId: 'pre-gen-stop-1', workDir: '/work/app' };
          }
          if (channel === 'maker:input:stop') {
            throw Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' });
          }
          return null;
        });
      });
      const createPromise = rt.createThread({
        executorId: 'dev-1',
        sessionId: 'pre-gen-stop-1',
        workingDir: '/work/app',
        agentKind: 'codex',
        prompt: 'should not send after stop',
        attachments: [img],
        clientId: 'cid-stop-1',
      });
      await createStarted;
      await expect(rt.abortThread('dev-1::pre-gen-stop-1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      releaseCreate();
      await expect(createPromise).rejects.toMatchObject({
        code: 'CANCELLED_BY_STOP',
        createdThread: {
          threadId: 'dev-1::pre-gen-stop-1',
          executorId: 'dev-1',
          sessionId: 'pre-gen-stop-1',
        },
      });
      expect(invokedChannels).not.toContain('maker:input:enqueue');

      // 6. Stop while initial maker:input:enqueue is in flight (downloading attachments on Desktop)
      //    persists durableDelivery cancellation via maker:input:remove and surfaces CANCELLED_BY_STOP
      let releaseEnqueue!: () => void;
      const inFlightCalls: Array<{ channel: string; args: unknown[] }> = [];
      const enqueueStarted = new Promise<void>((resolve) => {
        vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
          inFlightCalls.push({ channel, args });
          if (channel === 'maker:create-session') {
            return { id: 'pre-gen-inflight-1', sessionId: 'pre-gen-inflight-1', workDir: '/work/app' };
          }
          if (channel === 'maker:input:enqueue') {
            resolve();
            await new Promise<void>((r) => {
              releaseEnqueue = r;
            });
            return { pendingQueue: [], queuePaused: false, turnInProgress: false };
          }
          if (channel === 'maker:input:remove') {
            return {
              pendingQueue: [],
              queuePaused: false,
              turnInProgress: false,
              inputDeliveryCancelled: true,
            };
          }
          if (channel === 'maker:input:stop') {
            return { pendingQueue: [], queuePaused: false, turnInProgress: false };
          }
          return null;
        });
      });
      const inFlightCreate = rt.createThread({
        executorId: 'dev-1',
        sessionId: 'pre-gen-inflight-1',
        workingDir: '/work/app',
        agentKind: 'codex',
        prompt: 'cancel during attachment download',
        attachments: [img],
        clientId: 'cid-inflight-stop-1',
      });
      await enqueueStarted;
      await rt.abortThread('dev-1::pre-gen-inflight-1');
      releaseEnqueue();
      await expect(inFlightCreate).rejects.toMatchObject({
        code: 'CANCELLED_BY_STOP',
        createdThread: {
          threadId: 'dev-1::pre-gen-inflight-1',
          executorId: 'dev-1',
          sessionId: 'pre-gen-inflight-1',
        },
      });
      expect(inFlightCalls.find((c) => c.channel === 'maker:input:remove')?.args).toEqual([
        'pre-gen-inflight-1',
        'cid-inflight-stop-1',
        { durableDelivery: true },
      ]);

      // 7. Stop while retried sendMessage enqueue is in flight also cancels via durableDelivery remove
      let releaseRetryEnqueue!: () => void;
      const retryCalls: Array<{ channel: string; args: unknown[] }> = [];
      const retryStarted = new Promise<void>((resolve) => {
        vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
          retryCalls.push({ channel, args });
          if (channel === 'local-db:sessions:get') {
            return { id: 'pre-gen-inflight-1', agentKind: 'codex' };
          }
          if (channel === 'maker:input:enqueue') {
            resolve();
            await new Promise<void>((r) => {
              releaseRetryEnqueue = r;
            });
            return { pendingQueue: [], queuePaused: false, turnInProgress: false };
          }
          if (channel === 'maker:input:remove') {
            return {
              pendingQueue: [],
              queuePaused: false,
              turnInProgress: false,
              inputDeliveryCancelled: true,
            };
          }
          if (channel === 'maker:input:stop') {
            return { pendingQueue: [], queuePaused: false, turnInProgress: false };
          }
          return null;
        });
      });
      const retrySend = rt.sendMessage(
        'dev-1::pre-gen-inflight-1',
        'retry attachment send',
        'send',
        [img],
        { clientId: 'cid-retry-stop-1' },
      );
      await retryStarted;
      await rt.abortThread('dev-1::pre-gen-inflight-1');
      releaseRetryEnqueue();
      await expect(retrySend).rejects.toMatchObject({ code: 'CANCELLED_BY_STOP' });
      expect(retryCalls.find((c) => c.channel === 'maker:input:remove')?.args).toEqual([
        'pre-gen-inflight-1',
        'cid-retry-stop-1',
        { durableDelivery: true },
      ]);

      rt.dispose();
    });

    // Basis: Plain-text sends, steers, and initial prompts previously invoked raw maker:send / maker:steer
    // without persistUserMessage, causing Desktop to dispatch turns without persisting the user message row
    // in SQLite; abortThread also used maker:abort-session instead of queue-aware maker:input:stop.
    // Coverage gap: prior attachment test only covered sends with files[]; text-only send/steer/createThread,
    // durableDelivery, inputProjection hydration/actions, and maker:input:stop had no assertions.
    // Minimal failing input: sendMessage('dev-1::s-acp', '你是谁？', 'send') and mode='steer' on an ACP session,
    // abortThread during cold-start enqueue, and paused/error projections from Desktop.
    // Tier: unit
    it('routes plain-text send, steer (with enqueue fallback), createThread, stop, and queue controls through persistent input channels', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'global' });

      const calls: Array<{ channel: string; args: unknown[]; opts?: unknown }> = [];
      let steerResult = false;
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = [], opts) => {
        calls.push({ channel, args, opts });
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's-acp',
            agentKind: 'acp',
            workingDir: '/work/cindy',
            projectDir: '/work/cindy',
            model: 'gemini-4-neon',
            effort: 'high',
            permissionMode: 'auto',
            sdkSessionId: 'sdk-acp-1',
            providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
          };
        }
        if (channel === 'maker:input:steer') return steerResult;
        if (channel === 'maker:input:enqueue') {
          return {
            pendingQueue: [{ clientId: 'cid-text-1', text: '你是谁？' }],
            queuePaused: true,
            error: null,
            errorRetryText: null,
          };
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null };
        }
        if (channel === 'maker:input:resume' || channel === 'maker:input:retry-last-error' || channel === 'maker:input:clear-error' || channel === 'maker:input:remove') {
          return { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null };
        }
        if (channel === 'maker:create-session') return { sessionId: 's-plain', workDir: '/work/dialogue' };
        return null;
      });

      // 1. Plain-text normal send on an ACP session -> maker:input:enqueue (never raw maker:send),
      //    durableDelivery: true, hydrating full session metadata, clamping createOpts.agentKind away from 'acp',
      //    and returning normalized host projection so UI reflects paused/queued/error states.
      const sendProj = await rt.sendMessage('dev-1::s-acp', '  你是谁？  ', 'send', [], {
        clientId: 'cid-text-1',
      });
      expect(calls.map((c) => c.channel)).toEqual(['local-db:sessions:get', 'maker:input:enqueue']);
      const sendArgs = calls[1]!.args;
      expect(sendArgs[0]).toBe('s-acp');
      expect(sendArgs[1]).toMatchObject({
        durableDelivery: true,
        clientId: 'cid-text-1',
        text: '你是谁？',
        persistedContent: '你是谁？',
        model: 'gemini-4-neon',
        effort: 'high',
        permissionMode: 'auto',
        workingDir: '/work/cindy',
        chatMessage: {
          clientId: 'cid-text-1',
          role: 'user',
          content: '你是谁？',
        },
        createOpts: {
          agentKind: 'claude-code',
          workingDir: '/work/cindy',
          projectDir: '/work/cindy',
          model: 'gemini-4-neon',
          effort: 'high',
          permissionMode: 'auto',
          resumeSessionId: 'sdk-acp-1',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        },
      });
      expect(sendArgs[2]).toEqual({ sendAtMs: expect.any(Number) });
      expect(calls[1]!.opts).toEqual({ beforeDispatch: expect.any(Function) });
      expect(sendProj).toEqual({
        pendingQueue: [{ clientId: 'cid-text-1', text: '你是谁？' }],
        queuePaused: true,
        error: null,
        errorRetryText: null,
      });

      // 2. Plain-text steer -> maker:input:steer with touchUserSend, falling back to maker:input:enqueue on false
      calls.length = 0;
      steerResult = false;
      await rt.sendMessage('dev-1::s-acp', '插话测试', 'steer', [], { clientId: 'cid-steer-1' });
      expect(calls.map((c) => c.channel)).toEqual([
        'local-db:sessions:get',
        'maker:input:steer',
        'maker:input:enqueue',
      ]);
      expect(calls[1]!.args[2]).toEqual({ touchUserSend: true });
      expect(calls[2]!.args[2]).toEqual({ sendAtMs: expect.any(Number) });

      // When steer is accepted, it does not fall back to enqueue
      calls.length = 0;
      steerResult = true;
      await rt.sendMessage('dev-1::s-acp', '继续', 'steer', [], { clientId: 'cid-steer-2' });
      expect(calls.map((c) => c.channel)).toEqual(['local-db:sessions:get', 'maker:input:steer']);

      // 3. Plain-text createThread -> maker:input:enqueue with durableDelivery, clientId, and resolved workDir
      calls.length = 0;
      await rt.createThread({
        executorId: 'dev-1',
        agentKind: 'acp',
        providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        model: 'gemini-4-neon',
        prompt: '今天星期几？',
        clientId: 'cid-create-1',
      });
      expect(calls.map((c) => c.channel)).toEqual(['maker:create-session', 'maker:input:enqueue']);
      expect(calls[1]!.args[1]).toMatchObject({
        durableDelivery: true,
        clientId: 'cid-create-1',
        text: '今天星期几？',
        persistedContent: '今天星期几？',
        workingDir: '/work/dialogue',
        createOpts: {
          agentKind: 'claude-code',
          workingDir: '/work/dialogue',
          providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
        },
      });
      expect(calls[1]!.args[2]).toEqual({ sendAtMs: expect.any(Number) });
      expect(calls.some((c) => c.channel === 'maker:send' || c.channel === 'maker:steer')).toBe(false);

      // 4. abortThread routes through maker:input:stop with keepQueue + pauseQueue
      //    (preserving queued work while cancelling the current run), and queue recovery controls work.
      calls.length = 0;
      const stoppedProj = await rt.abortThread('dev-1::s-acp');
      expect(calls[0]!.channel).toBe('maker:input:stop');
      expect(calls[0]!.args[0]).toBe('s-acp');
      expect(calls[0]!.args[1]).toMatchObject({
        keepQueue: true,
        pauseQueue: true,
        stopRequestId: expect.any(String),
      });
      expect(stoppedProj).toEqual({ pendingQueue: [], queuePaused: false, error: null, errorRetryText: null });

      calls.length = 0;
      await rt.resumeThreadQueue('dev-1::s-acp');
      await rt.retryThreadInputError('dev-1::s-acp');
      await rt.clearThreadInputError('dev-1::s-acp');
      await rt.cancelThreadAutoContinue('dev-1::s-acp');
      await rt.removeQueuedInput('dev-1::s-acp', 'cid-text-1');
      expect(calls.map((c) => c.channel)).toEqual([
        'maker:input:resume',
        'maker:input:retry-last-error',
        'maker:input:clear-error',
        'maker:input:cancel-usage-limit-wait',
        'maker:input:remove',
      ]);
      expect(calls[0]!.args).toEqual(['s-acp', { resumeExecution: true }]);
      expect(calls[3]!.args).toEqual(['s-acp']);
      expect(calls[1]!.args).toEqual(['s-acp']);

      calls.length = 0;
      await rt.retryThreadInputError('dev-1::s-acp', ' cid-recovery ');
      expect(calls[0]!.channel).toBe('maker:input:retry-last-error');
      expect(calls[0]!.args).toEqual([
        's-acp',
        { ownerConfirmed: true, confirmedRecoveryClientId: 'cid-recovery' },
      ]);

      // 5. Stop during session hydration fences and cancels a prepared send before dispatch
      let resolveSession!: (value: unknown) => void;
      const dispatchSpy = vi.fn();
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:get') {
          return new Promise((resolve) => {
            resolveSession = resolve;
          });
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: true, error: null, errorRetryText: null };
        }
        dispatchSpy(channel, args);
        return null;
      });
      const pendingSend = rt.sendMessage('dev-1::s-fence', 'stale follow-up', 'send');
      await rt.abortThread('dev-1::s-fence');
      resolveSession({ id: 's-fence', agentKind: 'claude-code' });
      await expect(pendingSend).rejects.toMatchObject({ code: 'CANCELLED_BY_STOP' });
      expect(dispatchSpy).not.toHaveBeenCalled();

      // 6. Plain-text send timeout reconciles against Desktop projectionContainsInput
      //    even after leaving pendingQueue (e.g., in-flight dispatchClientId before DB row write)
      let projectionArgs: unknown[] | undefined;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === 'local-db:sessions:get') return { id: 's-acp', agentKind: 'acp' };
        if (channel === 'maker:input:enqueue') {
          throw Object.assign(new Error('Invoke timed out'), { code: 'TIMEOUT' });
        }
        if (channel === 'local-db:messages:list') return [];
        if (channel === 'maker:input:get-projection') {
          projectionArgs = args;
          return {
            pendingQueue: [],
            queuePaused: false,
            error: null,
            errorRetryText: null,
            queueSnapshot: { host: 'host-a', sequence: 5, dispatchClientId: 'cid-text-timeout' },
          };
        }
        return null;
      });
      await expect(
        rt.sendMessage('dev-1::s-acp', '你是谁？', 'send', [], { clientId: 'cid-text-timeout' }),
      ).resolves.toBeNull();
      expect(projectionArgs).toEqual(['s-acp', { deliveryClientIds: ['cid-text-timeout'] }]);

      // 7. Timed-out steer with only pendingSteerClientIds (not yet accepted/persisted) must reject
      //    so the UI preserves the user's draft instead of silently dropping it.
      let steerRetryPhase: 'timeout' | 'in-flight-dup' | 'projection-error' | 'settled-false' = 'timeout';
      let fallbackEnqueued = false;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:get') return { id: 's-acp', agentKind: 'acp' };
        if (channel === 'maker:input:steer') {
          if (steerRetryPhase === 'timeout') {
            throw Object.assign(new Error('Invoke timed out'), { code: 'TIMEOUT' });
          }
          // Desktop returns `true` for an in-flight duplicate clientId before the original finishes
          return true;
        }
        if (channel === 'maker:input:enqueue') {
          fallbackEnqueued = true;
          return { pendingQueue: [], queuePaused: false, error: null, errorRetryText: null };
        }
        if (channel === 'local-db:messages:list') return [];
        if (channel === 'maker:input:get-projection') {
          if (steerRetryPhase === 'projection-error') {
            throw new Error('DEVICE_LINK_UNAVAILABLE');
          }
          if (steerRetryPhase === 'settled-false') {
            return {
              pendingQueue: [],
              steeringQueueClientIds: [],
              queuePaused: false,
              error: null,
              errorRetryText: null,
              queueSnapshot: { host: 'host-a', sequence: 7 },
            };
          }
          return {
            pendingQueue: [],
            steeringQueueClientIds: ['cid-steer-timeout'],
            queuePaused: false,
            error: null,
            errorRetryText: null,
            queueSnapshot: { host: 'host-a', sequence: 6, pendingSteerClientIds: ['cid-steer-timeout'] },
          };
        }
        return null;
      });
      await expect(
        rt.sendMessage('dev-1::s-acp', '未确认插话', 'steer', [], { clientId: 'cid-steer-timeout' }),
      ).rejects.toMatchObject({ code: 'TIMEOUT' });

      // Retrying with the same clientId while Desktop still holds it in-flight must NOT trust
      // a duplicate return — even if the user switches mode from steer to enqueue.
      steerRetryPhase = 'in-flight-dup';
      await expect(
        rt.sendMessage('dev-1::s-acp', '未确认插话', 'steer', [], { clientId: 'cid-steer-timeout' }),
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
      await expect(
        rt.sendMessage('dev-1::s-acp', '未确认插话', 'enqueue', [], { clientId: 'cid-steer-timeout' }),
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
      expect(fallbackEnqueued).toBe(false);

      // If the projection query itself fails, delivery stays unknown and must NOT fall back or clear draft.
      steerRetryPhase = 'projection-error';
      await expect(
        rt.sendMessage('dev-1::s-acp', '未确认插话', 'steer', [], { clientId: 'cid-steer-timeout' }),
      ).rejects.toMatchObject({ code: 'TIMEOUT' });
      expect(fallbackEnqueued).toBe(false);

      // Once the original steer settled to false (no longer in-flight & not persisted), retry in enqueue mode succeeds.
      steerRetryPhase = 'settled-false';
      await rt.sendMessage('dev-1::s-acp', '未确认插话', 'enqueue', [], {
        clientId: 'cid-steer-timeout',
      });
      expect(fallbackEnqueued).toBe(true);

      // 8. Overlapping getThreadInputProjection reads coalesce into one RPC
      let projCalls = 0;
      let releaseProj!: (value: unknown) => void;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'maker:input:get-projection') {
          projCalls += 1;
          return new Promise((resolve) => {
            releaseProj = resolve;
          });
        }
        return null;
      });
      const p1 = rt.getThreadInputProjection('dev-1::s-acp');
      const p2 = rt.getThreadInputProjection('dev-1::s-acp');
      releaseProj({
        pendingQueue: [],
        queuePaused: false,
        turnInProgress: true,
        error: 'Rate limit',
        errorRetryText: 'retry',
        errorPersistId: 'err-row-1',
        queueSnapshot: { host: 'host-a', sequence: 11 },
      });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(projCalls).toBe(1);
      expect(r1).toEqual(r2);
      expect(r1).toMatchObject({ turnInProgress: true, errorPersistId: 'err-row-1' });

      // 9. normalizeInputProjection masks synthetic continuations & shouldAcceptInputProjection rejects stale snapshots
      const newer = normalizeInputProjection({
        pendingQueue: [
          { clientId: 'c-auto', text: 'Continue internal prompt', autoResume: true },
          { clientId: 'c-user', text: 'Real follow-up' },
        ],
        queuePaused: true,
        error: null,
        errorRetryText: null,
        queueSnapshot: { host: 'host-a', sequence: 10 },
      });
      expect(newer?.pendingQueue).toEqual([
        { clientId: 'c-auto', text: '', synthetic: true },
        { clientId: 'c-user', text: 'Real follow-up' },
      ]);
      const stale = normalizeInputProjection({
        pendingQueue: [{ clientId: 'c-old', text: 'Old' }],
        queuePaused: false,
        error: null,
        errorRetryText: null,
        queueSnapshot: { host: 'host-a', sequence: 9 },
      });
      const restartedHost = normalizeInputProjection({
        pendingQueue: [],
        queuePaused: false,
        error: null,
        errorRetryText: null,
        queueSnapshot: { host: 'host-b', sequence: 1 },
      });
      expect(shouldAcceptInputProjection(newer, stale)).toBe(false);
      expect(shouldAcceptInputProjection(newer, restartedHost)).toBe(true);

      const executionPaused = normalizeInputProjection({
        pendingQueue: [{ clientId: 'c-held', text: 'Held follow-up' }],
        queuePaused: false,
        queueInteractionLocks: [' execution-pause ', '', 42, 'profile-coexistence'],
        error: null,
        errorRetryText: null,
      });
      expect(executionPaused).toMatchObject({
        queuePaused: false,
        queueInteractionLocks: ['execution-pause', 'profile-coexistence'],
      });
      expect(normalizeInputProjection({ pendingQueue: [], queuePaused: false, queueInteractionLocks: [] })).not.toHaveProperty(
        'queueInteractionLocks',
      );
      expect(
        normalizeInputProjection({
          pendingQueue: [],
          recovery: { kind: 'active-turn', item: { clientId: ' cid-turn ' } },
        }),
      ).toMatchObject({ recoveryClientId: 'cid-turn' });
      expect(
        normalizeInputProjection({ pendingQueue: [], recovery: { kind: 'queue-head', clientId: 'cid-head' } }),
      ).toMatchObject({ recoveryClientId: 'cid-head' });
      expect(
        normalizeInputProjection({ pendingQueue: [], recovery: { kind: 'other', clientId: 'cid-x' } }),
      ).not.toHaveProperty('recoveryClientId');
      expect(normalizeInputProjection({ pendingQueue: [], recovery: null })).not.toHaveProperty(
        'recoveryClientId',
      );

      // 10. normalizeInputProjection preserves explicit turnInProgress: false, queued files, edit locks, and non-editable/non-steerable rows
      const idleWithFiles = normalizeInputProjection({
        pendingQueue: [
          {
            clientId: 'c-file',
            text: 'Check screenshot',
            files: [
              {
                name: 'shot.png',
                path: '/Users/demo/shot.png',
                size: 4096,
                mimeType: 'image/png',
              },
            ],
          },
          {
            clientId: 'question-reply:answered:q1:digest',
            text: 'Answer text',
          },
          {
            clientId: 'c-orca',
            text: 'Team handoff',
            origin: { kind: 'orca' },
          },
          {
            clientId: 'c-refs',
            text: 'Check linked session',
            sessionRefs: [{ sessionId: 's-other' }],
          },
          {
            clientId: 'c-annotated',
            text: 'See callout',
            files: [
              {
                name: 'annotated.png',
                path: '/Users/demo/annotated.png',
                annotated: true,
              },
            ],
          },
          {
            clientId: 'c-many-files',
            text: 'Batch upload',
            files: Array.from({ length: 21 }, (_, idx) => ({
              name: `file-${idx}.txt`,
              path: `/Users/demo/file-${idx}.txt`,
              mimeType: 'text/plain',
            })),
          },
        ],
        queuePaused: false,
        turnInProgress: false,
        steerUnsupported: true,
        steeringQueueClientIds: ['c-file'],
        queueEditLocks: ['c-file'],
        error: null,
        errorRetryText: null,
      });
      expect(idleWithFiles).toMatchObject({
        turnInProgress: false,
        steerUnsupported: true,
        steeringQueueClientIds: ['c-file'],
        queueEditLocks: ['c-file'],
      });
      expect(idleWithFiles?.pendingQueue[0]).toMatchObject({
        clientId: 'c-file',
        text: 'Check screenshot',
        filesCount: 1,
        files: [
          {
            name: 'shot.png',
            path: '/Users/demo/shot.png',
            size: 4096,
            category: 'image',
            mimeType: 'image/png',
            originalName: 'shot.png',
            pathOrigin: 'desktop-host',
          },
        ],
      });
      expect(idleWithFiles?.pendingQueue[1]).toMatchObject({
        clientId: 'question-reply:answered:q1:digest',
        nonEditable: true,
        nonSteerable: true,
      });
      expect(idleWithFiles?.pendingQueue[2]).toMatchObject({
        clientId: 'c-orca',
        nonEditable: true,
      });
      expect(idleWithFiles?.pendingQueue[2]?.nonSteerable).toBeUndefined();
      expect(idleWithFiles?.pendingQueue[3]).toMatchObject({
        clientId: 'c-refs',
        nonEditable: true,
      });
      expect(idleWithFiles?.pendingQueue[3]?.nonSteerable).toBeUndefined();
      expect(idleWithFiles?.pendingQueue[4]).toMatchObject({
        clientId: 'c-annotated',
        nonEditable: true,
      });
      expect(idleWithFiles?.pendingQueue[4]?.nonSteerable).toBeUndefined();
      expect(idleWithFiles?.pendingQueue[5]).toMatchObject({
        clientId: 'c-many-files',
        filesCount: 21,
        nonEditable: true,
      });
      expect(idleWithFiles?.pendingQueue[5]?.nonSteerable).toBeUndefined();

      // 11. steerQueuedInput sends a full Desktop-compatible AgentInputQueuedMessage payload to maker:input:steer
      const steerCalls: unknown[][] = [];
      const editCalls: Array<{ channel: string; args: unknown[] }> = [];
      let steerReturn = true;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's-1',
            agentKind: 'codex',
            workingDir: '/work/demo',
            model: 'gpt-6.2-sol',
          };
        }
        if (channel === 'maker:input:steer') {
          steerCalls.push(args);
          return steerReturn;
        }
        if (channel === 'maker:input:set-edit-lock' || channel === 'maker:input:remove') {
          editCalls.push({ channel, args });
          return {
            sessionId: 's-1',
            ...(args[2] === true ? args[3] as { editLockId?: string } : {}),
            pendingQueue: channel === 'maker:input:remove' ? [] : [{ clientId: 'c-edit', text: 'Queued follow-up' }],
            queuePaused: false,
            turnInProgress: true,
            queueEditLocks: channel === 'maker:input:set-edit-lock' && args[2] === true ? ['c-edit'] : [],
            ...(channel === 'maker:input:remove' ? { inputDeliveryCancelled: true } : {}),
            error: null,
            errorRetryText: null,
          };
        }
        if (channel === 'maker:input:get-projection') {
          return {
            pendingQueue: steerReturn ? [] : [{ clientId: 'c-steer', text: 'Urgent pivot' }],
            queuePaused: false,
            turnInProgress: true,
            error: null,
            errorRetryText: null,
          };
        }
        return null;
      });
      const steeredOk = await rt.steerQueuedInput('dev-1::s-1', {
        clientId: 'c-steer',
        text: 'Urgent pivot',
      });
      expect(steeredOk.steered).toBe(true);
      expect(steeredOk.inputProjection?.pendingQueue).toEqual([]);
      expect(steerCalls[0]?.[0]).toBe('s-1');
      expect(steerCalls[0]?.[1]).toMatchObject({
        clientId: 'c-steer',
        text: 'Urgent pivot',
        persistedContent: 'Urgent pivot',
        chatMessage: { clientId: 'c-steer', role: 'user' },
        createOpts: { agentKind: 'codex', workingDir: '/work/demo' },
      });
      expect(steerCalls[0]?.[2]).toEqual({ removeFromQueue: true, touchUserSend: true });

      steerReturn = false;
      const steeredUnsupported = await rt.steerQueuedInput('dev-1::s-1', {
        clientId: 'c-steer',
        text: 'Urgent pivot',
      });
      expect(steeredUnsupported.steered).toBe(false);
      expect(steeredUnsupported.inputProjection?.pendingQueue).toHaveLength(1);

      // 12. setQueuedInputEditLock & withdrawQueuedInput atomically cancel and remove the queued row
      const lockedProj = await rt.setQueuedInputEditLock('dev-1::s-1', 'c-edit', true, { editLockId: 'lease-1' });
      expect(lockedProj?.editLockId).toBe('lease-1');
      expect(editCalls[0]?.args).toEqual(['s-1', 'c-edit', true, { editLockId: 'lease-1' }]);
      expect(lockedProj?.queueEditLocks).toEqual(['c-edit']);
      const withdrawnRes = await rt.withdrawQueuedInput('dev-1::s-1', 'c-edit', { hadEditLock: true });
      expect(withdrawnRes.removed).toBe(true);
      expect(withdrawnRes.inputProjection?.pendingQueue).toEqual([]);
      expect(withdrawnRes.inputProjection?.queueEditLocks).toBeUndefined();
      expect(editCalls.map((c) => c.channel)).toEqual([
        'maker:input:set-edit-lock',
        'maker:input:remove',
      ]);
      expect(editCalls[1]?.args).toEqual(['s-1', 'c-edit', { durableDelivery: true }]);

      // 13. withdrawQueuedInput requires positive confirmation on older hosts without inputDeliveryCancelled
      //     and normalizeInputProjection marks folder and oversized managed attachments as nonEditable
      const folderProj = normalizeInputProjection({
        pendingQueue: [
          {
            clientId: 'c-folder',
            text: 'inspect folder',
            files: [
              {
                name: 'src',
                path: '/tmp/cache/src.contents',
                mimeType: 'application/x-cindy-folder-tar',
                size: 100,
              },
            ],
          },
          {
            clientId: 'c-huge',
            text: 'inspect huge media',
            files: [
              {
                name: 'big.bin',
                path: '/tmp/cache/big.bin',
                url: 'xdt-image://s-1/big.bin',
                mimeType: 'application/octet-stream',
                size: 30 * 1024 * 1024,
              },
            ],
          },
        ],
        queuePaused: false,
        turnInProgress: true,
      });
      expect(folderProj?.pendingQueue[0]?.nonEditable).toBe(true);
      expect(folderProj?.pendingQueue[1]?.nonEditable).toBe(true);

      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'maker:input:remove') {
          return {
            pendingQueue: [],
            queuePaused: false,
            turnInProgress: true,
            inputDeliveryCancelled: false,
            error: null,
            errorRetryText: null,
          };
        }
        return null;
      });
      const alreadyDispatchedRes = await rt.withdrawQueuedInput('dev-1::s-1', 'c-gone');
      expect(alreadyDispatchedRes.removed).toBe(false);
      expect(alreadyDispatchedRes.inputProjection?.pendingQueue).toEqual([]);

      // Older host omitting inputDeliveryCancelled: deliveryReceipts distinguishes accepted vs removed;
      // hosts predating deliveryReceipts inspect recent messages and require hadEditLock
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'maker:input:remove') {
          return {
            pendingQueue: [],
            queuePaused: false,
            turnInProgress: true,
            error: null,
            errorRetryText: null,
          };
        }
        if (channel === 'maker:input:get-projection') {
          const cid = (args[1] as { deliveryClientIds?: string[] } | undefined)?.deliveryClientIds?.[0];
          return {
            pendingQueue: [],
            queuePaused: false,
            turnInProgress: true,
            deliveryReceipts:
              cid === 'c-older-accepted'
                ? [{ clientId: cid, state: 'accepted' }]
                : cid === 'c-older-removed'
                  ? [{ clientId: cid, state: 'removed' }]
                  : [],
          };
        }
        if (channel === 'local-db:messages:list') {
          return [{ id: 'm-1', clientId: 'c-legacy-executed', role: 'user', content: 'ran' }];
        }
        return null;
      });
      expect((await rt.withdrawQueuedInput('dev-1::s-1', 'c-older-accepted')).removed).toBe(false);
      expect((await rt.withdrawQueuedInput('dev-1::s-1', 'c-older-removed')).removed).toBe(true);
      expect(
        (await rt.withdrawQueuedInput('dev-1::s-1', 'c-legacy-executed', { hadEditLock: true })).removed,
      ).toBe(false);
      await expect(
        rt.withdrawQueuedInput('dev-1::s-1', 'c-unknown-unlocked'),
      ).rejects.toMatchObject({ code: 'WITHDRAWAL_UNCONFIRMED', uncertainDelivery: true });
      expect(
        (await rt.withdrawQueuedInput('dev-1::s-1', 'c-unknown-locked', { hadEditLock: true })).removed,
      ).toBe(true);

      // 14. Stop during steerQueuedInput hydration cancels the queued steer before dispatch
      let resolveSteerSession!: (value: unknown) => void;
      const steerDispatchSpy = vi.fn();
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:get') {
          return new Promise((resolve) => {
            resolveSteerSession = resolve;
          });
        }
        if (channel === 'maker:input:stop') {
          return { pendingQueue: [], queuePaused: true, error: null, errorRetryText: null };
        }
        steerDispatchSpy(channel, args);
        return true;
      });
      const pendingSteer = rt.steerQueuedInput('dev-1::s-steer-fence', {
        clientId: 'c-steer-fence',
        text: 'Late steer',
      });
      await rt.abortThread('dev-1::s-steer-fence');
      resolveSteerSession({ id: 's-steer-fence', agentKind: 'codex' });
      await expect(pendingSteer).rejects.toMatchObject({ code: 'CANCELLED_BY_STOP' });
      expect(steerDispatchSpy).not.toHaveBeenCalled();

      rt.dispose();
    });

    it('paginates older thread messages with limit+1 probe, serves reloaded/offline scroll-up from IndexedDB, spills overflow, and invalidates on deletion or clear', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt1 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt1.bootstrap();

      // Build a 140-message remote thread (m-1 oldest .. m-140 newest)
      const allRemote = Array.from({ length: 140 }, (_, i) => ({
        id: `m-${i + 1}`,
        rowid: i + 1,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `message-${i + 1}`,
        createdAt: new Date(1_795_900_000_000 + (i + 1) * 1_000).toISOString(),
      }));
      let remoteSession: Record<string, unknown> = { id: 's-long', clearedAt: null };
      const listCalls: Array<{ limit?: number; before?: string; beforeTs?: number }> = [];

      const installRemoteMock = (rt: BrowserNaraRuntime, rowsRef: () => typeof allRemote) =>
        vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
          if (channel === 'local-db:messages:list') {
            const opts = (args?.[1] ?? {}) as { limit?: number; before?: string; beforeTs?: number };
            listCalls.push(opts);
            const rows = rowsRef();
            const lim = Math.min(Math.max(1, opts.limit ?? 50), 100);
            let endIdx = rows.length;
            if (opts.before) {
              const found = rows.findIndex((r) => r.id === opts.before);
              if (found >= 0) endIdx = found;
              // Mirror Desktop SQLite behavior: missing `before` ID falls back to newest page
            } else if (typeof opts.beforeTs === 'number') {
              endIdx = rows.findIndex((r) => Date.parse(r.createdAt) >= opts.beforeTs!);
              if (endIdx < 0) endIdx = rows.length;
            }
            const startIdx = Math.max(0, endIdx - lim);
            return rows.slice(startIdx, endIdx).reverse();
          }
          if (channel === 'local-db:sessions:get') return remoteSession;
          if (channel === 'maker:get-pending-interactions') return [];
          if (channel === 'maker:session-in-turn') return false;
          return null;
        });

      installRemoteMock(rt1, () => allRemote);

      // 1. Initial open fetches 50 messages via limit+1 probe (51) -> accurate hasMoreOlder=true
      const page1 = await rt1.getThreadMessages('dev-1::s-long', 50);
      expect(listCalls[0]).toEqual({ limit: 51 });
      expect(page1.hasMoreOlder).toBe(true);
      const p1Msgs = page1.messages as Array<{ id: string }>;
      expect(p1Msgs).toHaveLength(50);
      expect(p1Msgs[0]?.id).toBe('m-91');
      expect(p1Msgs[49]?.id).toBe('m-140');

      // 2. Load older page 2 (m-41..m-90) and page 3 (m-1..m-40, reached start!)
      const page2 = await rt1.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'm-91',
        limit: 50,
      });
      expect(page2.source).toBe('remote');
      expect(page2.hasMoreOlder).toBe(true);
      expect(page2.messages.map((m) => m.id)[0]).toBe('m-41');
      expect(page2.messages.map((m) => m.id)[49]).toBe('m-90');

      const page3 = await rt1.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'm-41',
        limit: 50,
      });
      expect(page3.source).toBe('remote');
      expect(page3.hasMoreOlder).toBe(false);
      expect(page3.messages).toHaveLength(40);
      expect(page3.messages[0]?.id).toBe('m-1');
      expect(page3.messages[39]?.id).toBe('m-40');

      await rt1.flushCache();
      await vi.waitFor(async () => {
        const hit = await rt1.localCache.getOlderThreadHistoryPage('cn:user-a', 'dev-1::s-long', 'm-41', null, 50);
        expect(hit?.hasMoreOlder).toBe(false);
      });
      rt1.dispose();

      // 3. Reload into a fresh runtime (simulating browser refresh / offline device):
      //    BOTH older pages MUST be served straight from IndexedDB with ZERO network calls!
      const rt2 = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt2.bootstrap();
      const rt2InvokeSpy = vi.spyOn(rt2.controller, 'invoke');

      const cachedHot = await rt2.getCachedThreadMessages('dev-1::s-long');
      expect(cachedHot?.hasMoreOlder).toBe(true);
      expect((cachedHot?.messages as Array<{ id: string }>)[0]?.id).toBe('m-91');

      const offlineP2 = await rt2.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'm-91',
        limit: 50,
        cacheOnly: true,
      });
      expect(offlineP2.source).toBe('cache');
      expect(offlineP2.hasMoreOlder).toBe(true);
      expect(offlineP2.messages).toHaveLength(50);
      expect(offlineP2.messages[0]?.id).toBe('m-41');

      const offlineP3 = await rt2.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'm-41',
        limit: 50,
        cacheOnly: true,
      });
      expect(offlineP3.source).toBe('cache');
      expect(offlineP3.hasMoreOlder).toBe(false);
      expect(offlineP3.messages).toHaveLength(40);
      expect(offlineP3.messages[0]?.id).toBe('m-1');
      expect(rt2InvokeSpy).not.toHaveBeenCalled();

      // 4. Missing-cursor fallback (both full-miss and partial-overlap straddling `beforeTs`):
      //    if `beforeId` doesn't exist remotely, runtime retries with `beforeTs` even when the
      //    fallback newest page partly overlaps `beforeTs`.
      installRemoteMock(rt2, () => allRemote);
      const partialOverlapFallback = await rt2.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'deleted-cursor-id',
        beforeTs: Date.parse(allRemote[137]!.createdAt), // m-138 timestamp: newest 5 rows straddle m-136..m-140
        limit: 5,
      });
      expect(partialOverlapFallback.source).toBe('remote');
      expect(partialOverlapFallback.messages.map((m) => m.id)).toEqual([
        'm-133',
        'm-134',
        'm-135',
        'm-136',
        'm-137',
      ]);
      expect(partialOverlapFallback.hasMoreOlder).toBe(true);

      // 4b. Deleted-cursor fallback MUST preserve earlier rows sharing the same millisecond
      //     (`createdAt === beforeTs && rowid < beforeRowid`) while excluding newer same-ms rows.
      const sharedMs = 1_795_900_500_000;
      const sharedIso = new Date(sharedMs).toISOString();
      const sameMsRows = [
        { id: 'sm-1', rowid: 1, role: 'user', content: 'older-ms', createdAt: new Date(sharedMs - 1_000).toISOString() },
        { id: 'sm-2', rowid: 2, role: 'assistant', content: 'same-ms-older', createdAt: sharedIso },
        // deleted cursor was rowid 3 at sharedIso
        { id: 'sm-4', rowid: 4, role: 'assistant', content: 'same-ms-newer', createdAt: sharedIso },
        { id: 'sm-5', rowid: 5, role: 'user', content: 'newer-ms', createdAt: new Date(sharedMs + 1_000).toISOString() },
      ];
      installRemoteMock(rt2, () => sameMsRows);
      const sameMsFallback = await rt2.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'sm-3-deleted',
        beforeTs: sharedMs,
        beforeRowid: 3,
        limit: 5,
      });
      expect(sameMsFallback.source).toBe('remote');
      expect(sameMsFallback.messages.map((m) => m.id)).toEqual(['sm-1', 'sm-2']);
      expect(sameMsFallback.hasMoreOlder).toBe(false);
      installRemoteMock(rt2, () => allRemote);

      // 5. Push overflow past 120 messages spills the dropped linking row into `threadHistoryPages`
      //    so reopening offline from the new oldest hot row stays seamlessly linked to older cached pages.
      const emitCtrlEvent = (rt2.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(rt2.controller);
      for (let extra = 141; extra <= 212; extra += 1) {
        emitCtrlEvent({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:messages:created',
            payload: {
              sessionId: 's-long',
              message: {
                id: `m-${extra}`,
                clientId: `cid-${extra}`,
                rowid: extra,
                role: 'assistant',
                content: `push-${extra}`,
                createdAt: new Date(1_795_900_000_000 + extra * 1_000).toISOString(),
              },
            },
          },
        });
      }
      await rt2.flushCache();
      const hotAfterPush = rt2.peekCachedThreadMessages('dev-1::s-long')?.messages as Array<{ id: string }>;
      expect(hotAfterPush).toHaveLength(120);
      expect(hotAfterPush[0]?.id).toBe('m-93'); // m-91 and m-92 spilled!
      await vi.waitFor(async () => {
        const linkedOffline = await rt2.loadOlderThreadMessages('dev-1::s-long', {
          beforeId: 'm-93',
          limit: 50,
          cacheOnly: true,
        });
        expect(linkedOffline.source).toBe('cache');
        expect(linkedOffline.messages).toHaveLength(50);
        expect(linkedOffline.messages[0]?.id).toBe('m-43');
        expect(linkedOffline.messages[49]?.id).toBe('m-92');
        expect(linkedOffline.hasMoreOlder).toBe(true);
      });
      const restOffline = await rt2.loadOlderThreadMessages('dev-1::s-long', {
        beforeId: 'm-43',
        limit: 50,
        cacheOnly: true,
      });
      expect(restOffline.source).toBe('cache');
      expect(restOffline.messages).toHaveLength(42);
      expect(restOffline.messages[0]?.id).toBe('m-1');
      expect(restOffline.messages[41]?.id).toBe('m-42');
      expect(restOffline.hasMoreOlder).toBe(false);

      // 6. Receiving `local-db:messages:deleted` removes deleted rows from the latest-page cache
      //    AND clears cached older pages so deleted history never resurrects.
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:messages:deleted',
          payload: { sessionId: 's-long', clientId: 'cid-212', clientIds: ['cid-211', 'cid-212'] },
        },
      });
      const hotAfterDelete = rt2.peekCachedThreadMessages('dev-1::s-long')?.messages as Array<{ id: string }>;
      expect(hotAfterDelete.some((m) => m.id === 'm-211' || m.id === 'm-212')).toBe(false);
      await vi.waitFor(async () => {
        const afterDelete = await rt2.loadOlderThreadMessages('dev-1::s-long', {
          beforeId: 'm-91',
          limit: 50,
          cacheOnly: true,
        });
        expect(afterDelete.messages).toEqual([]);
        expect(afterDelete.hasMoreOlder).toBe(true);
      });

      rt2.dispose();
    });

    it('revalidates cached older pages after a subscription gap, handles clearedAt patches, sorts push spills, and preserves clearedAt when sessions:get fails', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const clearedIso = '2026-11-30T10:00:00.000Z';
      const baseMs = Date.parse('2026-11-30T10:01:00.000Z');
      let remoteRows = Array.from({ length: 10 }, (_, i) => ({
        id: `m-${i + 1}`,
        rowid: i + 1,
        role: i % 2 === 0 ? 'user' : 'assistant',
        content: `msg-${i + 1}`,
        createdAt: new Date(baseMs + i * 1_000).toISOString(),
      }));
      let failSessionGet = false;

      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:get') {
          if (failSessionGet) throw new Error('Transient session read error');
          return { id: 's-swr', clearedAt: clearedIso };
        }
        if (channel === 'local-db:messages:list') {
          const opts = (args?.[1] ?? {}) as { limit?: number; before?: string };
          const lim = Math.min(Math.max(1, opts.limit ?? 50), 100);
          let endIdx = remoteRows.length;
          if (opts.before) {
            const idx = remoteRows.findIndex((r) => r.id === opts.before);
            if (idx >= 0) endIdx = idx;
          }
          return remoteRows.slice(Math.max(0, endIdx - lim), endIdx).reverse();
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });

      // 1. Fetch latest 5 (m-6..m-10) and older 5 (m-1..m-5) under clearedIso
      await rt.getThreadMessages('dev-1::s-swr', 5);
      const initialOlder = await rt.loadOlderThreadMessages('dev-1::s-swr', {
        beforeId: 'm-6',
        limit: 5,
      });
      expect(initialOlder.source).toBe('remote');
      expect(initialOlder.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3', 'm-4', 'm-5']);
      await vi.waitFor(async () => {
        const hit = await rt.localCache.getOlderThreadHistoryPage(
          'cn:user-a',
          'dev-1::s-swr',
          'm-6',
          Date.parse(clearedIso),
          5,
        );
        expect(hit?.messages).toHaveLength(5);
      });

      // 2. Transient sessions:get failure MUST NOT wipe post-clear cached older pages
      failSessionGet = true;
      const afterSessionErr = await rt.getThreadMessages('dev-1::s-swr', 5);
      expect(afterSessionErr.session?.clearedAt).toBe(clearedIso);
      const stillCached = await rt.loadOlderThreadMessages('dev-1::s-swr', {
        beforeId: 'm-6',
        limit: 5,
        cacheOnly: true,
      });
      expect(stillCached.messages).toHaveLength(5);
      failSessionGet = false;

      // 3. Subscription gap: user unsubscribes, Desktop deletes m-3, then user reopens online.
      //    loadOlderThreadMessages serves cached page immediately AND silently revalidates ->
      //    emits `thread-history-revalidated` without m-3 and updates IndexedDB.
      await rt.unsubscribeThread('dev-1::s-swr');
      remoteRows = remoteRows.filter((r) => r.id !== 'm-3');
      const revalidatedEvents: Array<{ anchorId: string; ids: string[] }> = [];
      const unsub = rt.onEvent((ev) => {
        if (ev.type === 'thread-history-revalidated') {
          revalidatedEvents.push({
            anchorId: ev.data.anchorId,
            ids: ev.data.messages.map((m) => m.id ?? ''),
          });
        }
      });
      const swrHit = await rt.loadOlderThreadMessages('dev-1::s-swr', {
        beforeId: 'm-6',
        limit: 5,
      });
      expect(swrHit.source).toBe('cache');
      await vi.waitFor(() => {
        expect(revalidatedEvents).toEqual([
          { anchorId: 'm-6', ids: ['m-1', 'm-2', 'm-4', 'm-5'] },
        ]);
      });

      // 3b. Offline cache hit (`cacheOnly: true`) registers a pending revalidation that
      //     flushes automatically once connectivity returns (e.g. next live `getThreadMessages`).
      await rt.unsubscribeThread('dev-1::s-swr');
      remoteRows = remoteRows.filter((r) => r.id !== 'm-2');
      const offlineHit = await rt.loadOlderThreadMessages('dev-1::s-swr', {
        beforeId: 'm-6',
        limit: 5,
        cacheOnly: true,
      });
      expect(offlineHit.source).toBe('cache');
      expect(offlineHit.hasMoreOlder).toBe(false);
      expect(offlineHit.messages.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-4', 'm-5']);
      // Now come back online -> latest-page refresh flushes pending offline revalidation!
      await rt.getThreadMessages('dev-1::s-swr', 5);
      await vi.waitFor(() => {
        expect(revalidatedEvents).toHaveLength(2);
        expect(revalidatedEvents[1]).toEqual({ anchorId: 'm-6', ids: ['m-1', 'm-4', 'm-5'] });
      });

      // 3c. Already-loaded older page kept open across a scoped deletion push AND a subsequent
      //     disconnect (`link-closed` -> reconnect) must STILL be revalidated automatically
      //     without any new pagination request.
      const emitCtrlEvent = (rt.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(rt.controller);
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:messages:deleted',
          payload: { sessionId: 's-swr', clientIds: ['unrelated-deleted-id'] },
        },
      });
      emitCtrlEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
      remoteRows = remoteRows.filter((r) => r.id !== 'm-4');
      emitCtrlEvent({
        type: 'presence',
        data: {
          deviceId: 'dev-1',
          online: true,
          remoteControlEnabled: true,
          becameConnectable: true,
        },
      });
      await vi.waitFor(() => {
        expect(revalidatedEvents).toHaveLength(3);
        expect(revalidatedEvents[2]).toEqual({ anchorId: 'm-6', ids: ['m-1', 'm-5'] });
      });
      unsub();

      // 4. `local-db:sessions:patched` with a newer `clearedAt` invalidates cached older pages immediately
      const nextClearIso = '2026-11-30T11:00:00.000Z';
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: { sessionId: 's-swr', patch: { clearedAt: nextClearIso } },
        },
      });
      await vi.waitFor(async () => {
        const hit = await rt.localCache.getOlderThreadHistoryPage(
          'cn:user-a',
          'dev-1::s-swr',
          'm-6',
          Date.parse(clearedIso),
          5,
        );
        expect(hit).toBeNull();
      });
      expect((rt.peekCachedThreadMessages('dev-1::s-swr')?.messages as unknown[]) ?? []).toEqual([]);

      // 5. Delayed out-of-order push older than a full 120-row hot tail MUST NOT write a
      //    non-contiguous single-row history page at `t-30` (which would skip `t-6..t-29` or
      //    overwrite existing history); instead it invalidates older chunks so upward scroll
      //    re-fetches a contiguous page from Desktop.
      const full120 = Array.from({ length: 120 }, (_, i) => ({
        id: `t-${i + 10}`,
        rowid: i + 10,
        role: 'assistant',
        content: `row-${i + 10}`,
        createdAt: new Date(baseMs + (i + 10) * 1_000).toISOString(),
      }));
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') return [...full120.slice(20)].reverse();
        if (channel === 'local-db:sessions:get') return { id: 's-spill', clearedAt: null };
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });
      await rt.getThreadMessages('dev-1::s-spill', 100);
      await rt.localCache.putOlderThreadHistoryPage('cn:user-a', 'dev-1::s-spill', {
        anchorId: 't-30',
        messages: full120.slice(0, 20),
        reachedStart: false,
        clearedAt: null,
      });
      // Fill hot cache up to 120 via live pushes (t-130..t-149)
      for (let i = 130; i < 150; i += 1) {
        emitCtrlEvent({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:messages:created',
            payload: {
              sessionId: 's-spill',
              message: {
                id: `t-${i}`,
                rowid: i,
                role: 'assistant',
                content: `row-${i}`,
                createdAt: new Date(baseMs + i * 1_000).toISOString(),
              },
            },
          },
        });
      }
      // Push a delayed older row `t-5` (older than retained first row `t-30`)
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:messages:created',
          payload: {
            sessionId: 's-spill',
            message: {
              id: 't-5',
              rowid: 5,
              role: 'user',
              content: 'delayed-older',
              createdAt: new Date(baseMs + 5_000).toISOString(),
            },
          },
        },
      });
      const retained = rt.peekCachedThreadMessages('dev-1::s-spill')?.messages as Array<{ id: string }>;
      expect(retained[0]?.id).toBe('t-30');
      await vi.waitFor(async () => {
        const afterDelayed = await rt.localCache.getOlderThreadHistoryPage(
          'cn:user-a',
          'dev-1::s-spill',
          't-30',
          null,
          10,
        );
        expect(afterDelayed).toBeNull();
      });

      // 6. Hot-cache prefix beyond the fresh 80-row latest page (e.g. grown to 120 via pushes
      //    without ever invoking `loadOlderThreadMessages`) MUST be revalidated on reconnect
      //    so rows deleted while disconnected (e.g. `t-40`) are removed from both UI and cache.
      const spillRemote = Array.from({ length: 140 }, (_, i) => ({
        id: `t-${i + 10}`,
        rowid: i + 10,
        role: 'assistant',
        content: `row-${i + 10}`,
        createdAt: new Date(baseMs + (i + 10) * 1_000).toISOString(),
      })).filter((r) => r.id !== 't-40');
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:messages:list') {
          const opts = (args?.[1] ?? {}) as { limit?: number; before?: string };
          const lim = Math.min(Math.max(1, opts.limit ?? 80), 100);
          let endIdx = spillRemote.length;
          if (opts.before) {
            const idx = spillRemote.findIndex((r) => r.id === opts.before);
            if (idx >= 0) endIdx = idx;
          }
          return spillRemote.slice(Math.max(0, endIdx - lim), endIdx).reverse();
        }
        if (channel === 'local-db:sessions:get') return { id: 's-spill', clearedAt: null };
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });
      const hotPrefixRevals: Array<{ anchorId: string; hasT40: boolean }> = [];
      const unsubHot = rt.onEvent((ev) => {
        if (ev.type === 'thread-history-revalidated' && ev.data.threadId === 'dev-1::s-spill') {
          hotPrefixRevals.push({
            anchorId: ev.data.anchorId,
            hasT40: ev.data.messages.some((m) => m.id === 't-40'),
          });
        }
      });
      await rt.getThreadMessages('dev-1::s-spill', 80);
      await vi.waitFor(() => {
        expect(hotPrefixRevals).toEqual([{ anchorId: 't-70', hasT40: false }]);
      });
      const hotAfterReval = rt.peekCachedThreadMessages('dev-1::s-spill')?.messages as Array<{ id: string }>;
      expect(hotAfterReval.some((m) => m.id === 't-40')).toBe(false);
      unsubHot();

      // 7. Short-page revalidation (`remoteRowsTrimmed`) that modifies covered rows MUST preserve
      //    the uncovered older prefix in IndexedDB anchored at `remoteOldest.id` AND retain its
      //    revalidation metadata so a later disconnect/reconnect also detects deletions inside it.
      let trimmedRows = Array.from({ length: 6 }, (_, i) => ({
        id: `tr-${i + 1}`,
        rowid: i + 1,
        role: 'user',
        content: `orig-${i + 1}`,
        createdAt: new Date(baseMs + (i + 1) * 1_000).toISOString(),
      }));
      await rt.localCache.putOlderThreadHistoryPage('cn:user-a', 'dev-1::s-trim', {
        anchorId: 'tr-7',
        messages: trimmedRows,
        reachedStart: true,
        clearedAt: null,
      });
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:messages:list') {
          const opts = (args?.[1] ?? {}) as { before?: string };
          if (opts.before === 'tr-5') {
            return trimmedRows.filter((r) => r.rowid < 5).reverse();
          }
          // Simulate transport compaction returning only the newest 2 rows (tr-5, tr-6 updated)
          return [
            { ...trimmedRows[5]!, content: 'updated-6', agentMeta: { remoteRowsTrimmed: true } },
            { ...trimmedRows[4]!, agentMeta: { remoteRowsTrimmed: true } },
          ];
        }
        return null;
      });
      const trimRevals: Array<{ anchorId: string; ids: string[] }> = [];
      const unsubTrim = rt.onEvent((ev) => {
        if (ev.type === 'thread-history-revalidated' && ev.data.threadId === 'dev-1::s-trim') {
          trimRevals.push({
            anchorId: ev.data.anchorId,
            ids: ev.data.messages.map((m) => m.id ?? ''),
          });
        }
      });
      const trimHit = await rt.loadOlderThreadMessages('dev-1::s-trim', {
        beforeId: 'tr-7',
        limit: 6,
      });
      expect(trimHit.source).toBe('cache');
      await vi.waitFor(async () => {
        const headChunk = await rt.localCache.getOlderThreadHistoryPage(
          'cn:user-a',
          'dev-1::s-trim',
          'tr-7',
          null,
          2,
        );
        expect(headChunk?.messages.map((m) => m.id)).toEqual(['tr-5', 'tr-6']);
        expect(headChunk?.messages[1]?.content).toBe('updated-6');
        expect(headChunk?.hasMoreOlder).toBe(true);
        const tailChunk = await rt.localCache.getOlderThreadHistoryPage(
          'cn:user-a',
          'dev-1::s-trim',
          'tr-5',
          null,
          6,
        );
        expect(tailChunk?.messages.map((m) => m.id)).toEqual(['tr-1', 'tr-2', 'tr-3', 'tr-4']);
        expect(tailChunk?.hasMoreOlder).toBe(false);
      });
      // Disconnect, delete `tr-2` inside the uncovered prefix, and reconnect:
      // the split anchor `tr-5` MUST revalidate and remove `tr-2`.
      emitCtrlEvent({ type: 'link-closed', data: { deviceId: 'dev-1' } });
      trimmedRows = trimmedRows.filter((r) => r.id !== 'tr-2');
      emitCtrlEvent({
        type: 'presence',
        data: {
          deviceId: 'dev-1',
          online: true,
          remoteControlEnabled: true,
          becameConnectable: true,
        },
      });
      await vi.waitFor(() => {
        expect(trimRevals).toContainEqual({ anchorId: 'tr-5', ids: ['tr-1', 'tr-3', 'tr-4'] });
      });
      unsubTrim();

      rt.dispose();
    });

    // Basis: an answer button's plugin call may write something on the device, so a lost reply
    // must not read as "failed, try again" (server-channel-review.md, failure and retry), and the
    // same button pressed in two tabs while the call runs must be one call.
    // Coverage gap: no test reached `callAnswerPlugin`. Minimal failing input: an invoke that
    // was dispatched and then timed out. Tier: unit.
    it.each([
      {
        name: 'the device answers with a result',
        invoke: async (written: () => void) => {
          written();
          return { ok: true, result: { id: 7 } };
        },
        linked: true,
        expected: { ok: true, result: { id: 7 } },
      },
      {
        name: 'the request was written but no answer came back',
        invoke: async (written: () => void) => {
          written();
          throw Object.assign(new Error('[INVOKE_TIMEOUT] timed out'), { code: 'INVOKE_TIMEOUT' });
        },
        linked: true,
        expected: { ok: false, message: '', unconfirmed: true },
      },
      {
        name: 'the device reports an error from after the tool ran',
        invoke: async (written: () => void) => {
          written();
          throw Object.assign(new Error('[PRECONDITION_FAILED] ANSWER_CALL_CHANGED'), { code: 'PRECONDITION_FAILED', deviceAnswered: true });
        },
        linked: true,
        expected: { ok: false, message: '', unconfirmed: true },
      },
      {
        name: 'the device turns the call away before running anything',
        invoke: async (written: () => void) => {
          written();
          throw Object.assign(new Error('[PRECONDITION_FAILED] ANSWER_CALL_BUSY'), { code: 'PRECONDITION_FAILED', deviceAnswered: true });
        },
        linked: true,
        expected: 'ANSWER_CALL_BUSY',
      },
      {
        name: 'the link is up but the request is refused before it is written',
        invoke: async () => {
          throw Object.assign(new Error('[BACKPRESSURE] send queue full'), { code: 'BACKPRESSURE' });
        },
        linked: true,
        expected: 'BACKPRESSURE',
      },
      {
        name: 'the link cannot be opened',
        invoke: async () => ({ ok: true, result: {} }),
        linked: false,
        expected: 'LINK_NOT_OPEN',
      },
    ])('reports an answer plugin call by what is known of its outcome: $name', async ({ invoke, linked, expected }) => {
      const rt = new BrowserNaraRuntime();
      const request = { plugin: 'profiler', tool: 'capture', args: { scene: 'camp' } };
      vi.spyOn(rt.controller, 'ensureLink').mockImplementation(async () => {
        if (!linked) throw Object.assign(new Error('[LINK_NOT_OPEN] link closed'), { code: 'LINK_NOT_OPEN' });
      });
      const sent = vi.spyOn(rt.controller, 'invoke').mockImplementation(((_d: string, _c: string, _a?: unknown[], opts?: { onRequestWritten?: () => void }) =>
        invoke(() => opts?.onRequestWritten?.())) as typeof rt.controller.invoke);

      const outcome = rt.callAnswerPlugin('dev-1::s-1', request, 'receipt-1');
      if (typeof expected === 'string') {
        await expect(outcome).rejects.toThrow(expected);
      } else {
        await expect(outcome).resolves.toEqual(expected);
      }
      // Exactly one invoke when the link is up, none otherwise: a failure is never retried here.
      expect(sent).toHaveBeenCalledTimes(linked ? 1 : 0);
      if (linked) {
        expect(sent.mock.calls[0]!.slice(0, 3)).toEqual(['dev-1', 'maker:answer-plugin-call:v1', ['s-1', request]]);
        // A click always reaches the device instead of being answered from an earlier one.
        expect(sent.mock.calls[0]![3]).toMatchObject({ noResultCache: true });
      }
      rt.dispose();
    });

    it('joins the same answer button pressed twice while its plugin call is running', async () => {
      const rt = new BrowserNaraRuntime();
      const request = { plugin: 'profiler', tool: 'capture', args: {} };
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValue(undefined);
      const answers: Array<(value: unknown) => void> = [];
      const sent = vi.spyOn(rt.controller, 'invoke').mockImplementation((() => new Promise((resolve) => { answers.push(resolve); })) as typeof rt.controller.invoke);

      const first = rt.callAnswerPlugin('dev-1::s-1', request, 'receipt-1');
      const second = rt.callAnswerPlugin('dev-1::s-1', request, 'receipt-1');
      // Another button is its own call, even with the same request.
      const other = rt.callAnswerPlugin('dev-1::s-1', request, 'receipt-2');
      await vi.waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
      answers.forEach((answer, index) => answer({ ok: true, result: { id: index + 1 } }));
      await expect(first).resolves.toEqual({ ok: true, result: { id: 1 } });
      await expect(second).resolves.toEqual({ ok: true, result: { id: 1 } });
      await expect(other).resolves.toEqual({ ok: true, result: { id: 2 } });
      expect(sent).toHaveBeenCalledTimes(2);
      rt.dispose();
    });

    it('reports whether the device accepted clearing a thread attention, and still rejects real failures', async () => {
      const rt = new BrowserNaraRuntime();
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValue(undefined as never);
      const invoke = vi.spyOn(rt.controller, 'invoke').mockResolvedValueOnce(null);
      await expect(rt.clearThreadAttention('dev-1::s-1')).resolves.toBe(true);
      expect(invoke).toHaveBeenLastCalledWith(
        'dev-1',
        'notification:clear-session-attention',
        ['s-1', 'explicit'],
        expect.anything(),
      );
      invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] notification:clear-session-attention'));
      await expect(rt.clearThreadAttention('dev-1::s-1')).resolves.toBe(false);
      invoke.mockRejectedValueOnce(
        new Error('[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel notification:clear-session-attention'),
      );
      await expect(rt.clearThreadAttention('dev-1::s-1')).resolves.toBe(false);
      invoke.mockRejectedValueOnce(new Error('Request timed out'));
      await expect(rt.clearThreadAttention('dev-1::s-1')).rejects.toThrow('timed out');

      invoke.mockResolvedValueOnce({ ok: true, cleared: true });
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:tok-9'),
      ).resolves.toBe(true);
      expect(invoke).toHaveBeenLastCalledWith(
        'dev-1',
        'notification:clear-session-attention',
        ['s-1', 'explicit', 'manual:tok-9'],
        expect.anything(),
      );

      invoke.mockResolvedValueOnce('stale-token');
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:old'),
      ).resolves.toBe('stale-token');

      invoke.mockResolvedValueOnce({ cleared: false });
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:old'),
      ).resolves.toBe('stale-token');

      invoke.mockResolvedValueOnce({ marked: true, completionToken: 'manual:m-1' });
      await expect(rt.markThreadUnread('dev-1::s-1')).resolves.toEqual({
        marked: true,
        completionToken: 'manual:m-1',
      });
      expect(invoke).toHaveBeenLastCalledWith(
        'dev-1',
        'notification:mark-session-unread',
        ['s-1'],
      );
      expect(rt.aggregator.getConfirmedManualUnreadToken('dev-1::s-1')).toBe('manual:m-1');

      invoke.mockResolvedValueOnce(undefined);
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:m-1'),
      ).resolves.toBe('unconfirmed');
      expect(rt.aggregator.getConfirmedManualUnreadToken('dev-1::s-1')).toBe('manual:m-1');

      invoke.mockResolvedValueOnce(undefined);
      await expect(rt.clearThreadAttention('dev-1::s-1')).resolves.toBe('unconfirmed');
      expect(rt.aggregator.getConfirmedManualUnreadToken('dev-1::s-1')).toBe('manual:m-1');

      invoke.mockResolvedValueOnce({ ok: true, cleared: true });
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:m-1'),
      ).resolves.toBe(true);
      expect(rt.aggregator.getConfirmedManualUnreadToken('dev-1::s-1')).toBeUndefined();

      invoke.mockResolvedValueOnce({ marked: true, completionToken: 'manual:m-2' });
      await expect(rt.markThreadUnread('dev-1::s-1')).resolves.toEqual({
        marked: true,
        completionToken: 'manual:m-2',
      });
      invoke.mockResolvedValueOnce(undefined);
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:m-2'),
      ).resolves.toBe('unconfirmed');
      expect(rt.aggregator.getConfirmedManualUnreadToken('dev-1::s-1')).toBe('manual:m-2');
      rt.aggregator.applyRemotePush({
        kind: 'session-activity',
        deviceId: 'dev-1',
        sessionId: 's-1',
        threadId: 'dev-1::s-1',
        phase: 'completed',
        classified: 'completed',
        attention: false,
        workingPhase: '',
        compactDetail: '',
      });
      expect(rt.aggregator.getConfirmedManualUnreadToken('dev-1::s-1')).toBeUndefined();

      invoke.mockResolvedValueOnce({ marked: false });
      await expect(rt.markThreadUnread('dev-1::s-1')).resolves.toEqual({ marked: false });

      invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] notification:mark-session-unread'));
      await expect(rt.markThreadUnread('dev-1::s-1')).resolves.toEqual({
        marked: false,
        unsupported: true,
      });

      invoke.mockRejectedValueOnce(new Error('Request timed out'));
      await expect(rt.markThreadUnread('dev-1::s-1')).rejects.toThrow('timed out');

      const proxyCalls: Array<{ method: string; args: unknown[] }> = [];
      const rtState = (
        rt as unknown as {
          state: {
            runOrProxy: (
              method: string,
              args: unknown[],
              local: () => Promise<unknown>,
            ) => Promise<unknown>;
          };
        }
      ).state;
      const origRunOrProxy = rtState.runOrProxy.bind(rtState);
      rtState.runOrProxy = (method, args, local) => {
        proxyCalls.push({ method, args });
        return origRunOrProxy(method, args, local);
      };
      invoke.mockResolvedValueOnce({ ok: true, cleared: true });
      await expect(
        rt.clearThreadAttention('dev-1::s-1', undefined, 'manual:guarded-1'),
      ).resolves.toBe(true);
      invoke.mockResolvedValueOnce(null);
      await expect(rt.clearThreadAttention('dev-1::s-1')).resolves.toBe(true);
      expect(proxyCalls).toEqual([
        { method: 'clearThreadAttentionGuarded', args: ['dev-1::s-1', 'manual:guarded-1'] },
        { method: 'clearThreadAttention', args: ['dev-1::s-1'] },
      ]);
      rt.dispose();
    });

    it('switches thread models mid-conversation via set-model, set-effort, set-fast-mode, and switch-session-agent and syncs cached session state', async () => {
      const rt = new BrowserNaraRuntime();
      const calls: Array<{ deviceId: string; channel: string; args?: unknown[] }> = [];

      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (deviceId, channel, args) => {
        calls.push({ deviceId, channel, args });
        if (channel === 'local-db:messages:list') return [];
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's-switch',
            agentKind: 'cc',
            model: 'claude-opus-5-5',
            providerId: 'anthropic',
            effort: 'medium',
            fastMode: false,
            workingDir: '/work/demo',
          };
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        if (channel === 'maker:set-model') return { deferred: false };
        if (channel === 'maker:switch-session-agent') {
          return { switched: false, deferred: true, agentKind: 'codex', model: 'gpt-6.2-astra' };
        }
        if (channel === 'maker:get-session-agent-switch-intent') {
          return {
            targetAgentKind: 'codex',
            model: 'gpt-6.2-astra',
            providerId: 'openai',
            effort: 'high',
            fastMode: true,
          };
        }
        return null;
      });

      await rt.getThreadMessages('dev-1::s-switch');
      calls.length = 0;

      // 1. Effort-only change calls maker:set-effort and updates cached session
      const effortRes = await rt.switchThreadModel('dev-1::s-switch', {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: false,
      });
      expect(effortRes).toEqual({
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-effort',
        intent: null,
      });
      expect(calls[0]).toEqual({
        deviceId: 'dev-1',
        channel: 'maker:set-effort',
        args: ['s-switch', 'high', { taskChoice: true }],
      });
      expect(rt.peekCachedThreadMessages('dev-1::s-switch')?.session).toMatchObject({
        effort: 'high',
      });

      // 2. Fast-mode-only change calls maker:set-fast-mode
      calls.length = 0;
      const fastRes = await rt.switchThreadModel('dev-1::s-switch', {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'high',
        fastMode: true,
      });
      expect(fastRes).toEqual({
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-fast-mode',
        intent: null,
      });
      expect(calls[0]).toEqual({
        deviceId: 'dev-1',
        channel: 'maker:set-fast-mode',
        args: ['s-switch', true],
      });

      // 3. Same-engine model change calls maker:set-model with explicit null revision and atomic selection
      calls.length = 0;
      const modelRes = await rt.switchThreadModel('dev-1::s-switch', {
        targetAgentKind: 'claude-code',
        model: 'claude-sonnet-4-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      });
      expect(modelRes).toEqual({
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      });
      expect(calls[0]).toEqual({
        deviceId: 'dev-1',
        channel: 'maker:set-model',
        args: ['s-switch', 'claude-sonnet-4-5', 'anthropic', null, { effort: 'medium', fastMode: false }],
      });
      expect(rt.peekCachedThreadMessages('dev-1::s-switch')?.session).toMatchObject({
        model: 'claude-sonnet-4-5',
        effort: 'medium',
        fastMode: false,
      });

      // 4. Cross-engine switch stages intent via maker:switch-session-agent
      calls.length = 0;
      const switchRes = await rt.switchThreadModel('dev-1::s-switch', {
        targetAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
      });
      expect(switchRes).toEqual({
        deferred: true,
        hostPatchedDuringSwitch: false,
        kind: 'switch-agent',
        intent: {
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          fastMode: true,
        },
      });
      expect(calls[0]).toEqual({
        deviceId: 'dev-1',
        channel: 'maker:switch-session-agent',
        args: ['s-switch', 'codex', 'gpt-6.2-astra', 'openai', 'high', true],
      });

      // 5. getThreadModelSwitchIntent reads staged intent, returns null on CHANNEL_NOT_ALLOWED, and throws on timeouts
      const fetchedIntent = await rt.getThreadModelSwitchIntent('dev-1::s-switch');
      expect(fetchedIntent).toEqual({
        targetAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'high',
        fastMode: true,
      });
      vi.spyOn(rt.controller, 'invoke').mockRejectedValueOnce(new Error('CHANNEL_NOT_ALLOWED'));
      expect(await rt.getThreadModelSwitchIntent('dev-1::s-switch')).toBeNull();
      vi.spyOn(rt.controller, 'invoke').mockRejectedValueOnce(new Error('Request timed out'));
      await expect(rt.getThreadModelSwitchIntent('dev-1::s-switch')).rejects.toThrow('timed out');

      // 6. Reselecting the committed ACP engine while a cross-engine intent is staged cancels via switch-session-agent first
      const acpCalls: Array<{ channel: string; args?: unknown[] }> = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        acpCalls.push({ channel, args });
        if (channel === 'maker:switch-session-agent') {
          return { switched: false, sameEngineRevision: 7 };
        }
        if (channel === 'maker:set-model') {
          return { deferred: false };
        }
        return null;
      });
      const acpCancelRes = await rt.switchThreadModel(
        'dev-1::s-acp',
        {
          targetAgentKind: 'acp',
          model: 'gemini-4-neon',
          providerId: 'acp-plugin:_ns__local__antigravity:agy',
          effort: 'medium',
          fastMode: false,
        },
        {
          current: {
            agentKind: 'acp',
            model: 'gemini-4-neon',
            providerId: 'acp-plugin:_ns__local__antigravity:agy',
            effort: 'high',
            fastMode: false,
          },
          pendingIntent: {
            targetAgentKind: 'codex',
            model: 'gpt-6.2-astra',
            providerId: 'openai',
            effort: 'high',
            fastMode: true,
          },
        },
      );
      expect(acpCancelRes).toMatchObject({ deferred: false, kind: 'set-model', intent: null });
      expect(acpCalls).toEqual([
        {
          channel: 'maker:switch-session-agent',
          args: [
            's-acp',
            'acp',
            'gemini-4-neon',
            'acp-plugin:_ns__local__antigravity:agy',
            'medium',
            false,
          ],
        },
        {
          channel: 'maker:set-model',
          args: [
            's-acp',
            'gemini-4-neon',
            'acp-plugin:_ns__local__antigravity:agy',
            7,
            { effort: 'medium', fastMode: false },
          ],
        },
      ]);

      // 7. Remote context-window confirmation payload surfaces an i18n-friendly error code
      vi.spyOn(rt.controller, 'invoke').mockResolvedValueOnce({
        contextWindowConfirmationRequired: true,
        contextTokensForConfirmation: 180_000,
      });
      await expect(
        rt.switchThreadModel('dev-1::s-switch', {
          targetAgentKind: 'claude-code',
          model: 'claude-haiku-4-5',
          providerId: 'anthropic',
          effort: null,
          fastMode: false,
        }),
      ).rejects.toMatchObject({ code: 'CONTEXT_WINDOW_CONFIRMATION_REQUIRED' });

      // 8. A -> B -> A rapid switch uses runtime's committed B even when opts.current is stale A
      const rapidCalls: Array<{ channel: string; args?: unknown[] }> = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        rapidCalls.push({ channel, args });
        if (channel === 'maker:set-model') return { deferred: false };
        return null;
      });
      await rt.switchThreadModel(
        'dev-1::s-rapid',
        {
          targetAgentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
        {
          current: {
            agentKind: 'cc',
            model: 'claude-opus-5-5',
            providerId: 'anthropic',
            effort: 'medium',
            fastMode: false,
          },
        },
      );
      const backToA = await rt.switchThreadModel(
        'dev-1::s-rapid',
        {
          targetAgentKind: 'claude-code',
          model: 'claude-opus-5-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
        {
          // Stale pre-render snapshot still reporting A
          current: {
            agentKind: 'cc',
            model: 'claude-opus-5-5',
            providerId: 'anthropic',
            effort: 'medium',
            fastMode: false,
          },
        },
      );
      expect(backToA.kind).toBe('set-model');
      expect(rapidCalls.map((c) => c.args?.[1])).toEqual(['claude-sonnet-4-5', 'claude-opus-5-5']);

      // 9. normalizeThreadModelSwitchIntent preserves preparation & preparationError
      const { normalizeThreadModelSwitchIntent } = await import('./browserRuntime');
      expect(
        normalizeThreadModelSwitchIntent({
          targetAgentKind: 'codex',
          model: 'gpt-6.2-astra',
          providerId: 'openai',
          effort: 'high',
          preparation: 'failed',
          preparationError: 'CLI not installed',
        }),
      ).toEqual({
        targetAgentKind: 'codex',
        model: 'gpt-6.2-astra',
        providerId: 'openai',
        effort: 'high',
        preparation: 'failed',
        preparationError: 'CLI not installed',
      });

      // 10. In-flight getThreadMessages preserves newer sessions:patched model fields
      let releaseMessages!: () => void;
      const messagesGate = new Promise<void>((resolve) => {
        releaseMessages = resolve;
      });
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:messages:list') {
          await messagesGate;
          return [];
        }
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's-race',
            agentKind: 'cc',
            model: 'claude-opus-5-5',
            providerId: 'anthropic',
            effort: 'medium',
            fastMode: false,
          };
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        return null;
      });
      const pendingFetch = rt.getThreadMessages('dev-1::s-race');
      await Promise.resolve();
      const emitCtrlEvent = (
        rt.controller.state as unknown as { emit: (ev: unknown) => void }
      ).emit.bind(rt.controller);
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 's-race',
            patch: { model: 'claude-sonnet-4-5', effort: 'high' },
          },
        },
      });
      releaseMessages();
      const racedResult = await pendingFetch;
      expect(racedResult.session).toMatchObject({
        model: 'claude-sonnet-4-5',
        effort: 'high',
      });
      expect(rt.peekCachedThreadMessages('dev-1::s-race')?.session).toMatchObject({
        model: 'claude-sonnet-4-5',
        effort: 'high',
      });

      // 11. Reconnect getThreadMessages returning a newer host model (C) supersedes older pushed model (B)
      const reconnectCalls: Array<{ channel: string; args?: unknown[] }> = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        reconnectCalls.push({ channel, args });
        if (channel === 'local-db:messages:list') return [];
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's-race',
            agentKind: 'cc',
            model: 'claude-haiku-4-5',
            providerId: 'anthropic',
            effort: 'low',
            fastMode: false,
          };
        }
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return false;
        if (channel === 'maker:set-model') return { deferred: false };
        return null;
      });
      const afterReconnect = await rt.getThreadMessages('dev-1::s-race');
      expect(afterReconnect.session).toMatchObject({ model: 'claude-haiku-4-5', effort: 'low' });
      reconnectCalls.length = 0;
      const backToB = await rt.switchThreadModel(
        'dev-1::s-race',
        {
          targetAgentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
          providerId: 'anthropic',
          effort: 'high',
          fastMode: false,
        },
        {
          current: {
            agentKind: 'cc',
            model: 'claude-haiku-4-5',
            providerId: 'anthropic',
            effort: 'low',
            fastMode: false,
          },
        },
      );
      expect(backToB.kind).toBe('set-model');
      expect(reconnectCalls).toEqual([
        {
          channel: 'maker:set-model',
          args: ['s-race', 'claude-sonnet-4-5', 'anthropic', null, { effort: 'high', fastMode: false }],
        },
      ]);

      // 12. In-flight listThreads preserves newer sessions:patched model fields in returned threads
      let releaseSessionsList!: () => void;
      const sessionsListGate = new Promise<void>((resolve) => {
        releaseSessionsList = resolve;
      });
      vi.spyOn(rt.controller, 'listDevices').mockResolvedValue([
        {
          deviceId: 'dev-1',
          name: 'Dev One',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          transport: 'relay',
        },
      ]);
      vi.spyOn(rt.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:list') {
          await sessionsListGate;
          return [
            {
              id: 's-list-race',
              title: 'List race',
              agentKind: 'cc',
              model: 'claude-opus-5-5',
              providerId: 'anthropic',
              effort: 'medium',
              fastMode: false,
              updatedAt: 1000,
              createdAt: 1000,
            },
          ];
        }
        return [];
      });
      const pendingList = rt.listThreads('active', 80, null, true);
      await Promise.resolve();
      emitCtrlEvent({
        type: 'remote-push',
        data: {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patched',
          payload: {
            sessionId: 's-list-race',
            patch: { model: 'claude-sonnet-4-5', effort: 'high' },
          },
        },
      });
      releaseSessionsList();
      const listed = await pendingList;
      expect(listed.threads.find((t) => t.id === 'dev-1::s-list-race')).toMatchObject({
        model: 'claude-sonnet-4-5',
        effort: 'high',
      });

      rt.dispose();
    });

    // Basis: protocol-compatibility. A request's details come over `git-context:github-read`, whose
    //   handler on the computer rejects any other shape of request; and server-channel-review: one
    //   kind failing must not cost the others, and a GitLab request, which the computer cannot
    //   answer, must not be asked at all.
    // Coverage gap: new runtime method; nothing covered what it sends.
    // Minimal failing input: `pr` sent as an identity object instead of `{ repo, number }` (rejected
    //   as INVALID_PR); a thrown checks read leaving the reviewers unread; a second page asked for
    //   with `freshness: 'refresh'`, which makes the computer read again and reject the cursor.
    // Tier: unit
    it('reads a request’s details as one GitHub read per kind and keeps the kinds that answered', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const invokeCalls: Array<{ deviceId: string; channel: string; args: unknown[] }> = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (deviceId, channel, args = []) => {
        invokeCalls.push({ deviceId, channel, args });
        const kind = (args[0] as { args: { kind: string } }).args.kind;
        if (kind === 'checks') throw new Error('[IPC_ERROR] GITHUB_READ_UNSUPPORTED');
        return {
          ok: true,
          kind,
          // A push since the card's status: of no account to who has reviewed.
          head_sha: 'newer',
          items: [{ id: 'r1', state: 'APPROVED', submittedAt: '2026-12-04T10:00:00Z', author: { login: 'mia' } }],
        };
      });

      const ref = { provider: 'github' as const, host: 'github.com', owner: 'acme', repo: 'app', prNumber: 7 };
      expect(await rt.getPrDetails('dev-1::s1', ref, ['checks', 'reviews'], true, 'abc')).toEqual({
        checks: null,
        reviewers: [{ login: 'mia', verdict: 'approved' }],
      });
      expect(invokeCalls).toEqual(
        ['checks', 'reviews'].map((kind) => ({
          deviceId: 'dev-1',
          channel: 'git-context:github-read',
          args: [
            {
              method: 'get_pr_details',
              args: { pr: { repo: 'acme/app', number: 7 }, kind, limit: 100, view: 'panel', freshness: 'refresh' },
            },
          ],
        })),
      );

      invokeCalls.length = 0;
      await rt.getPrDetails('dev-1::s1', ref, ['reviews']);
      expect((invokeCalls[0]!.args[0] as { args: object }).args).toEqual({
        pr: { repo: 'acme/app', number: 7 },
        kind: 'reviews',
        limit: 100,
        view: 'panel',
      });

      // More reviews than one answer holds: the rest is asked for by cursor, and a later verdict
      // on the second page is the one that counts.
      invokeCalls.length = 0;
      vi.mocked(rt.controller.invoke).mockImplementation(async (deviceId, channel, args = []) => {
        invokeCalls.push({ deviceId, channel, args });
        const review = (id: string, state: string, at: string) => ({ id, state, submittedAt: at, author: { login: 'mia' } });
        return (args[0] as { args: { after?: string } }).args.after
          ? { ok: true, items: [review('r2', 'CHANGES_REQUESTED', '2026-12-04T11:00:00Z')], has_more: false, next_cursor: 'c2' }
          : { ok: true, items: [review('r1', 'APPROVED', '2026-12-04T10:00:00Z')], has_more: true, next_cursor: 'c1' };
      });
      expect(await rt.getPrDetails('dev-1::s1', ref, ['reviews'], true)).toEqual({
        checks: null,
        reviewers: [{ login: 'mia', verdict: 'changesRequested' }],
      });
      expect(invokeCalls.map((call) => (call.args[0] as { args: object }).args)).toEqual([
        { pr: { repo: 'acme/app', number: 7 }, kind: 'reviews', limit: 100, view: 'panel', freshness: 'refresh' },
        { pr: { repo: 'acme/app', number: 7 }, kind: 'reviews', limit: 100, view: 'panel', after: 'c1' },
      ]);

      // Checks the computer read of a newer commit than the card shows are not this commit's.
      vi.mocked(rt.controller.invoke).mockResolvedValue({
        ok: true,
        head_sha: 'newer',
        items: [{ __typename: 'CheckRun', id: 'c1', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      });
      expect((await rt.getPrDetails('dev-1::s1', ref, ['checks'], false, 'abc')).checks).toBeNull();
      expect((await rt.getPrDetails('dev-1::s1', ref, ['checks'], false, 'newer')).checks).toHaveLength(1);

      const attempt = (databaseId: number, suiteId: number, conclusion: string) => ({
        __typename: 'CheckRun',
        id: `run-${databaseId}`,
        databaseId,
        name: 'unit',
        status: 'COMPLETED',
        conclusion,
        checkSuite: { databaseId: suiteId, app: { slug: 'github-actions' }, workflowRun: { workflow: { databaseId: 9, name: 'CI' } } },
      });
      vi.mocked(rt.controller.invoke).mockResolvedValue({
        ok: true,
        head_sha: 'abc',
        items: [attempt(1, 10, 'FAILURE'), attempt(2, 11, 'SUCCESS')],
      });
      expect((await rt.getPrDetails('dev-1::s1', ref, ['checks'], false, 'abc')).checks).toEqual([
        expect.objectContaining({ id: 'run-2', name: 'CI / unit', state: 'passed' }),
      ]);

      invokeCalls.length = 0;
      vi.mocked(rt.controller.invoke).mockImplementation(async (deviceId, channel, args = []) => {
        invokeCalls.push({ deviceId, channel, args });
        return { ok: true, items: [] };
      });
      expect(
        await rt.getPrDetails('dev-1::s1', { ...ref, provider: 'gitlab', host: 'gitlab.com' }, ['checks', 'reviews']),
      ).toEqual({ checks: null, reviewers: null });
      expect(invokeCalls).toEqual([]);

      vi.mocked(rt.controller.invoke).mockRejectedValue(
        new Error('[IPC_ERROR] GITHUB_READ_UNSUPPORTED: update the target computer to use GitHub queries'),
      );
      await expect(rt.getPrDetails('dev-1::s1', ref, ['checks', 'reviews'])).resolves.toEqual({
        checks: null,
        reviewers: null,
      });

      vi.mocked(rt.controller.invoke).mockRejectedValue({
        code: 'CHANNEL_NOT_ALLOWED',
        message: "channel 'git-context:github-read' not allowed remotely",
      });
      await expect(rt.getPrDetails('dev-1::s1', ref, ['checks', 'reviews'])).rejects.toMatchObject({
        code: 'CHANNEL_NOT_ALLOWED',
      });
      const emitCtrlEvent = (rt.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(rt.controller);
      emitCtrlEvent({
        type: 'link-accept',
        data: { deviceId: 'dev-1', appVersion: '0.2.0', allowlistHash: 'h-next', capabilities: [] },
      });
      vi.mocked(rt.controller.invoke).mockResolvedValue({
        ok: true,
        items: [{ id: 'r2', state: 'APPROVED', submittedAt: '2026-12-04T12:00:00Z', author: { login: 'mia' } }],
      });
      await expect(rt.getPrDetails('dev-1::s1', ref, ['reviews'])).resolves.toEqual({
        checks: null,
        reviewers: [{ login: 'mia', verdict: 'approved' }],
      });

      rt.dispose();
    });

    // Basis: protocol-compatibility. Desktop's `maker:create-session` opens `workingDir` exactly as
    //   written and rejects what it cannot open, while `fs:stat-path` is the channel that expands
    //   `~` against that computer's home directory.
    // Coverage gap: createThread tests only passed absolute directories.
    // Minimal failing input: `workingDir: '~/.dotfiles'`, an existing directory, forwarded
    //   verbatim and rejected as `[IPC_ERROR] [REMOTE_WORKDIR_NOT_FOUND]`.
    // Tier: unit
    it('has the computer resolve a typed working directory before creating a thread in it', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const calls: Array<{ channel: string; args: unknown[] }> = [];
      let stat: (() => unknown) | null = () => ({ kind: 'dir', resolvedPath: '/Users/dev/.dotfiles' });
      let unknownChannel = '[CHANNEL_NOT_ALLOWED] fs:stat-path';
      let create: () => unknown = () => ({ sessionId: 's-new' });
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push({ channel, args });
        if (channel === 'fs:stat-path') {
          if (!stat) throw new Error(unknownChannel);
          return stat();
        }
        if (channel === 'maker:create-session') return create();
        return null;
      });
      const createdIn = () =>
        (calls.find((c) => c.channel === 'maker:create-session')?.args[0] as { workingDir?: string } | undefined)
          ?.workingDir;

      await rt.createThread({ executorId: 'dev-1', workingDir: '~/.dotfiles' });
      expect(calls.map((c) => c.channel)).toEqual(['fs:stat-path', 'maker:create-session']);
      expect(calls[0]!.args).toEqual([{ path: '~/.dotfiles' }]);
      expect(createdIn()).toBe('/Users/dev/.dotfiles');

      // An absolute path needs no interpreting, so it costs no extra round trip.
      calls.length = 0;
      await rt.createThread({ executorId: 'dev-1', workingDir: '/Users/dev/.dotfiles' });
      expect(calls.map((c) => c.channel)).toEqual(['maker:create-session']);

      // The computer only expands the path. Whether it can be used is still session creation's
      // call, which also knows that computer's SSH hosts.
      calls.length = 0;
      stat = () => ({ kind: 'missing', resolvedPath: '/home/dev/on-ssh-host' });
      await rt.createThread({ executorId: 'dev-1', workingDir: '~/on-ssh-host' });
      expect(createdIn()).toBe('/home/dev/on-ssh-host');

      // Stop pressed while the computer is still being asked: no session is created for it.
      calls.length = 0;
      let answerStat: (value: unknown) => void = () => undefined;
      stat = () => new Promise((resolve) => (answerStat = resolve));
      const stopped = rt
        .createThread({ executorId: 'dev-1', sessionId: 'pre-gen-1', workingDir: '~/.dotfiles' })
        .catch((err) => err);
      await vi.waitFor(() => expect(calls.map((c) => c.channel)).toEqual(['fs:stat-path']));
      await rt.abortThread('dev-1::pre-gen-1');
      calls.length = 0;
      answerStat({ kind: 'dir', resolvedPath: '/Users/dev/.dotfiles' });
      expect(await stopped).toMatchObject({ code: 'CANCELLED_BY_STOP' });
      expect(createdIn()).toBeUndefined();


      // A lookup the computer could not carry out is not a licence to send the path as typed:
      // Desktop would open a relative one against whatever directory it happens to run in.
      calls.length = 0;
      stat = () => {
        throw new Error('[IPC_ERROR] [FS_BROWSE_FAILED] stat failed: EACCES /Users/dev/[CHANNEL_NOT_ALLOWED]');
      };
      await expect(rt.createThread({ executorId: 'dev-1', workingDir: 'repo' })).rejects.toThrow(
        'The remote project directory is unavailable. Reconnect the network drive and try again.',
      );
      expect(createdIn()).toBeUndefined();
      stat = () => {
        throw new Error('Device link timed out');
      };
      await expect(rt.createThread({ executorId: 'dev-1', workingDir: 'repo' })).rejects.toThrow('timed out');
      expect(createdIn()).toBeUndefined();

      // A computer too old to answer `fs:stat-path` still gets the path, and its own refusal is
      // shown in words instead of codes.
      calls.length = 0;
      stat = null;
      create = () => {
        throw Object.assign(
          new Error('[IPC_ERROR] [REMOTE_WORKDIR_NOT_FOUND] Remote working directory does not exist.'),
          { code: 'IPC_ERROR', deviceAnswered: true },
        );
      };
      const refusal = await rt.createThread({ executorId: 'dev-1', workingDir: '~/.dotfiles' }).catch((err) => err);
      expect(createdIn()).toBe('~/.dotfiles');
      expect(refusal).toMatchObject({
        message: 'The remote project directory does not exist. Choose it again.',
        code: 'IPC_ERROR',
      });

      // The same goes for one that allows the channel but has nothing registered to answer it.
      calls.length = 0;
      unknownChannel = "[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'fs:stat-path'";
      create = () => ({ sessionId: 's-old' });
      await rt.createThread({ executorId: 'dev-1', workingDir: '~/.dotfiles' });
      expect(createdIn()).toBe('~/.dotfiles');

      rt.dispose();
    });

    // Basis: protocol-compatibility. Desktop keeps no project table: a project is a listed
    //   directory plus settings stored by project key, every settings write must carry the
    //   account stamp of the device's latest snapshot, and a listed directory is taken off the
    //   list by path. Shapes follow Desktop's `projectInfoCore.ts` / `recentWorkdirsCore.ts` /
    //   `fsBrowse/core.ts` and what Mobile's project sheet sends.
    // Coverage gap: new runtime methods; nothing covered what they send.
    // Minimal failing input: a rename sent without `dataOwnerId` / `ownerGeneration`, which the
    //   device refuses as `PRECONDITION_FAILED`.
    // Tier: unit
    it('reads and edits a device\'s projects through the channels Desktop exposes', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const snapshot = {
        platform: 'darwin',
        settingsSupported: true,
        settingsVersion: 10,
        creationRoot: '/Users/dev/Projects',
        aliases: [{ projectKey: 'local:/Users/dev/app', alias: 'App' }],
        icons: { 'local:/Users/dev/app': 'symbol:Rocket' },
        mutedProjects: ['local:/Users/dev/app'],
        ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 3 },
      };
      const calls: Array<{ channel: string; args: unknown[] }> = [];
      let settingsSupported: true | 'refused' | 'unhandled' = true;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        calls.push({ channel, args });
        switch (channel) {
          case 'local-db:recent-workdirs:list':
            return [
              { path: '/Users/dev/app', lastUsedAt: '2026-12-01T00:00:00.000Z', exists: true },
              { path: '/Users/dev/gone', lastUsedAt: '2026-11-01T00:00:00.000Z', exists: false },
              { path: '/Users/dev/Library/Cindy/owners/o1/bots/nora/workspace', lastUsedAt: '2026-11-02T00:00:00.000Z', exists: true },
              { path: '/Users/dev/undated', exists: true },
            ];
          case 'sidebar-settings:get-project-aliases':
            if (settingsSupported === 'refused') {
              throw new Error('[CHANNEL_NOT_ALLOWED] sidebar-settings:get-project-aliases');
            }
            if (settingsSupported === 'unhandled') {
              throw new Error(
                "[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'sidebar-settings:get-project-aliases'",
              );
            }
            return snapshot;
          case 'sidebar-settings:set-project-info':
            return { ...snapshot, createdProjectKey: 'local:/Users/dev/new app' };
          case 'fs:list-dir':
            return {
              resolvedPath: '/Users/dev',
              parent: '/Users',
              entries: [{ name: 'app', kind: 'dir', path: '/Users/dev/app' }, { name: 7 }],
              drivesPending: true,
            };
          case 'fs:stat-path':
            return { kind: 'dir', resolvedPath: '/Users/dev/new app' };
          case 'sidebar-settings:get-project-icon-image':
            return 'data:image/png;base64,AAAA';
          default:
            return null;
        }
      });
      const sent = (channel: string) => calls.filter((call) => call.channel === channel).map((call) => call.args);

      const catalog = await rt.getRunnerProjectCatalog('dev-1');
      // A buddy's own folder is not a project to show; a folder that is gone still is, flagged.
      expect(catalog.directories).toEqual([
        { path: '/Users/dev/app', lastUsedAt: Date.parse('2026-12-01T00:00:00.000Z'), exists: true },
        { path: '/Users/dev/gone', lastUsedAt: Date.parse('2026-11-01T00:00:00.000Z'), exists: false },
        { path: '/Users/dev/undated', lastUsedAt: null, exists: true },
      ]);
      expect(catalog.settings).toMatchObject({
        platform: 'darwin',
        settingsVersion: 10,
        aliases: [{ projectKey: 'local:/Users/dev/app', alias: 'App' }],
        icons: { 'local:/Users/dev/app': 'symbol:Rocket' },
        mutedProjects: ['local:/Users/dev/app'],
      });

      expect(await rt.listRunnerDirectory('dev-1', '~')).toEqual({
        path: '/Users/dev',
        parent: '/Users',
        entries: [{ name: 'app', path: '/Users/dev/app' }],
        drivesPending: true,
      });
      // Symlinks are resolved on the way: Desktop only lists a directory under its real path.
      expect(sent('fs:list-dir')).toEqual([[{ path: '~', canonicalDirectory: true }]]);

      expect(await rt.createRunnerDirectory('dev-1', '/Users/dev/new app')).toBe('/Users/dev/new app');
      expect(sent('fs:mkdir-p')).toEqual([[{ path: '/Users/dev/new app' }]]);

      calls.length = 0;
      expect(
        await rt.saveRunnerProject('dev-1', { dir: '/Users/dev/new app', create: true, name: '  New  ' }),
      ).toEqual({ dir: '/Users/dev/new app' });
      await rt.saveRunnerProject('dev-1', { dir: '/Users/dev/app', muted: false });
      await rt.saveRunnerProject('dev-1', { dir: '/Users/dev/app', name: '' });
      expect(sent('sidebar-settings:set-project-info')).toEqual([
        [
          {
            projectKey: 'local:/Users/dev/new app',
            field: 'profile',
            value: { name: 'New' },
            create: true,
            dataOwnerId: 'owner-1',
            ownerGeneration: 3,
          },
        ],
        [
          {
            projectKey: 'local:/Users/dev/app',
            field: 'profile',
            value: { notificationsMuted: false },
            create: false,
            dataOwnerId: 'owner-1',
            ownerGeneration: 3,
          },
        ],
        [
          {
            projectKey: 'local:/Users/dev/app',
            field: 'profile',
            value: { name: '' },
            create: false,
            dataOwnerId: 'owner-1',
            ownerGeneration: 3,
          },
        ],
      ]);

      // Removing only takes the directory off the list, as Desktop does for another device's
      // project: its tasks stay, and so do the name and icon stored for it.
      calls.length = 0;
      await rt.removeRunnerProject('dev-1', '/Users/dev/app');
      expect(calls.map((call) => call.channel).filter((channel) => !channel.endsWith(':list'))).toEqual([
        'local-db:recent-workdirs:remove',
      ]);
      expect(sent('local-db:recent-workdirs:remove')).toEqual([[{ path: '/Users/dev/app' }]]);

      expect(await rt.getRunnerProjectIconImage('dev-1', '/Users/dev/app')).toBe('data:image/png;base64,AAAA');
      expect(sent('sidebar-settings:get-project-icon-image')).toEqual([[{ projectKey: 'local:/Users/dev/app' }]]);

      // A device that predates project settings still lists its directories; it just cannot
      // be told to change one.
      settingsSupported = 'refused';
      expect((await rt.getRunnerProjectCatalog('dev-1')).settings).toBeNull();
      settingsSupported = 'unhandled';
      expect((await rt.getRunnerProjectCatalog('dev-1')).settings).toBeNull();
      await expect(rt.saveRunnerProject('dev-1', { dir: '/Users/dev/app', name: 'X' })).rejects.toThrow(
        '[PROJECT_DEVICE_OUTDATED]',
      );

      rt.dispose();
    });

    // Basis: a device ends a remote desktop lease 12s after its last renewal, while the channel's
    // own budget (59s) is sized for a slow first video offer.
    // Tier: unit
    it('gives up a remote desktop heartbeat in time for the next one and leaves other requests their budget', async () => {
      const rt = stubAuthedRuntime(createSharedInMemoryIdb(), { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();
      const invoke = vi.spyOn(rt.controller, 'invoke').mockResolvedValue({ controlling: true });

      await rt.remoteDesktopRequest('dev-1', { op: 'heartbeat', lease: 'lease-1' });
      await rt.remoteDesktopRequest('dev-1', { op: 'capabilities' });

      expect(invoke.mock.calls).toEqual([
        ['dev-1', 'device-link:remote-desktop:v1', [{ op: 'heartbeat', lease: 'lease-1' }], { maxTimeoutMs: 5000 }],
        ['dev-1', 'device-link:remote-desktop:v1', [{ op: 'capabilities' }], undefined],
      ]);

      rt.dispose();
    });

    // Basis: Nara thread context menu actions must invoke allowlisted device-link channels (fixing the legacy disallowed `local-db:sessions:patch` bug in archiveThread).
    // Coverage gap: prior runtime tests did not verify `archiveThread`, `patchThreadMeta`, `deleteThread`, `regenerateThreadTitle`, `getWorktreeRemovalPreview`, `executeTaskTags`, `moveThreadToProject`, or `invokeSharedTaskHost`.
    // Minimal failing input: calling `archiveThread` previously invoked `local-db:sessions:patch` (rejected with CHANNEL_NOT_ALLOWED by Desktop) instead of `local-db:sessions:patch-meta`.
    // Tier: unit
    it('routes thread context menu actions through allowlisted device-link channels', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const invokeCalls: Array<{ deviceId: string; channel: string; args: unknown[] }> = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (deviceId, channel, args = []) => {
        invokeCalls.push({ deviceId, channel, args });
        if (channel === 'local-db:sessions:patch-meta') {
          return { id: args[0], ...(args[1] as Record<string, unknown>) };
        }
        if (channel === 'maker:regenerate-title') {
          return { title: 'AI Generated Title' };
        }
        if (channel === 'worktree:removal-preview') {
          return { hasWorktree: true, dirty: true, unmerged: true, canDiscardChanges: true };
        }
        if (channel === 'local-db:task-tags:execute') {
          return { tags: [], sessions: [{ sessionId: 's1', tags: [] }] };
        }
        if (channel === 'maker:task-copy') {
          return {
            supported: true,
            deviceId,
            projectMove: {
              sessionId: 's1',
              workingDir: '/Users/dev/next-proj',
              projectDir: '/Users/dev/next-proj',
              workspaceKind: 'project',
            },
          };
        }
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's1',
            workingDir: '/Users/dev/next-proj',
            projectDir: '/Users/dev/next-proj',
            workspaceKind: 'project',
          };
        }
        if (channel === 'maker:shared-task') {
          return { available: true, detail: null };
        }
        return null;
      });

      await rt.archiveThread('dev-1::s1', 'archived', { discardWorktreeChanges: true });
      await rt.patchThreadMeta('dev-1::s1', { title: 'Updated', pinnedAt: '2026-12-01T00:00:00.000Z' });
      await rt.deleteThread('dev-1::s1', { deleteTarget: 'task' });
      const regen = await rt.regenerateThreadTitle('dev-1::s1');
      const preview = await rt.getWorktreeRemovalPreview('dev-1::s1');
      const changedEvents: string[] = [];
      const unsub = rt.onEvent((ev) => {
        if (ev.type === 'threads-changed') changedEvents.push(ev.data.reason);
      });
      await rt.executeTaskTags('dev-1', { action: 'get', sessionIds: ['s1'] });
      unsub();
      expect(changedEvents).toEqual([]);
      const moved = await rt.moveThreadToProject('dev-1::s1', '/Users/dev/next-proj');
      const shared = await rt.invokeSharedTaskHost('dev-1', { action: 'state', sessionId: 's1' });

      expect(regen).toEqual({ title: 'AI Generated Title' });
      expect(preview).toBe('unmerged-discardable');
      expect(moved).toMatchObject({
        workingDir: '/Users/dev/next-proj',
        projectDir: '/Users/dev/next-proj',
        workspaceKind: 'project',
      });
      expect(shared).toEqual({ available: true, detail: null });

      expect(invokeCalls).toEqual([
        {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patch-meta',
          args: ['s1', { status: 'archived', discardWorktreeChanges: true }],
        },
        {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patch-meta',
          args: ['s1', { title: 'Updated', pinnedAt: '2026-12-01T00:00:00.000Z' }],
        },
        {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:patch-meta',
          args: ['s1', { status: 'deleted', deleteTarget: 'task' }],
        },
        {
          deviceId: 'dev-1',
          channel: 'maker:regenerate-title',
          args: [{ sessionId: 's1' }],
        },
        {
          deviceId: 'dev-1',
          channel: 'worktree:removal-preview',
          args: ['s1'],
        },
        {
          deviceId: 'dev-1',
          channel: 'local-db:task-tags:execute',
          args: [{ action: 'get', sessionIds: ['s1'] }],
        },
        {
          deviceId: 'dev-1',
          channel: 'maker:task-copy',
          args: [{ action: 'move-project', sessionId: 's1', workingDir: '/Users/dev/next-proj' }],
        },
        {
          deviceId: 'dev-1',
          channel: 'local-db:sessions:get',
          args: ['s1'],
        },
        {
          deviceId: 'dev-1',
          channel: 'maker:shared-task',
          args: [{ action: 'state', sessionId: 's1' }],
        },
      ]);

      rt.dispose();
    });

    // Basis: remote-task-deletion.md requires an exact deletion receipt or one tombstone status read, and confirmed deletion must purge persisted IndexedDB transcripts.
    // Coverage gap: prior tests did not verify unconfirmed deletion rejection or IndexedDB transcript cleanup after deletion.
    // Minimal failing input: a cached thread whose delete write returns null followed by null status (must reject with REMOTE_RESULT_UNKNOWN and keep cache), then confirmed via delete-status:v1 (must purge IndexedDB).
    // Tier: unit
    it('confirms deletion receipts and purges persisted IndexedDB transcripts only after confirmation', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      // Seed IndexedDB transcript cache for dev-1::s-del.
      await rt.localCache.putThreadMessages('cn:user-a', 'dev-1::s-del', {
        threadId: 'dev-1::s-del',
        executorId: 'dev-1',
        sessionId: 's-del',
        session: { id: 's-del', title: 'Secret' },
        messages: [{ id: 'm1', role: 'user', content: 'hello', createdAt: 1000 }],
        pendingInteractions: [],
        inTurn: false,
      });
      expect(await rt.getCachedThreadMessages('dev-1::s-del')).not.toBeNull();

      let confirmTombstone = false;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
        if (channel === 'local-db:sessions:patch-meta') return null;
        if (channel === 'local-db:sessions:delete-status:v1') {
          return confirmTombstone ? { id: 's-del', status: 'deleted' } : null;
        }
        return null;
      });

      // Unconfirmed deletion must reject with REMOTE_RESULT_UNKNOWN and keep cached data intact.
      await expect(rt.deleteThread('dev-1::s-del')).rejects.toThrow(/REMOTE_RESULT_UNKNOWN/);
      expect(await rt.getCachedThreadMessages('dev-1::s-del')).not.toBeNull();

      // Confirmed via delete-status:v1 must purge IndexedDB transcript data.
      confirmTombstone = true;
      await rt.deleteThread('dev-1::s-del');
      expect(await rt.getCachedThreadMessages('dev-1::s-del')).toBeNull();

      rt.dispose();
    });

    // Basis: Nara `forkThread` must support both explicit message-level fork and sidebar thread-level fork (resolving latest completed assistant anchor while skipping in-flight rows), use v1 envelope when supported and fall back to legacy `maker:fork` on older hosts, and `deleteMessage` must invoke `maker:message:delete` and prune cached rows.
    // Coverage gap: prior runtime tests did not cover `forkThread` or `deleteMessage`.
    // Minimal failing input: sidebar fork on a thread with an active turn after a completed assistant reply, legacy host rejecting capabilities check, and deleting a cached message.
    // Tier: unit
    it('supports v1 and legacy forkThread (including sidebar anchor resolution) and prunes cache on deleteMessage', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      let supportV1 = true;
      const forkCalls: unknown[][] = [];
      const listOptsSeen: unknown[] = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === 'local-db:sessions:get') {
          return {
            id: 's1',
            clearedAt: 1_700_000_001_000,
            activeTurnStartedAt: 1_700_000_005_000,
            lastTurnEndedAt: 1_700_000_004_000,
          };
        }
        if (channel === 'local-db:messages:list') {
          listOptsSeen.push(args[1]);
          return [
            { id: 'm0', clientId: 'c0', role: 'assistant', content: 'before clear', createdAt: 1_700_000_000_900 },
            { id: 'm1', clientId: 'c1', role: 'user', content: 'q1', createdAt: 1_700_000_002_000 },
            { id: 'm2', clientId: 'c2', role: 'assistant', content: 'done reply', createdAt: 1_700_000_003_500 },
            { id: 'm3', clientId: 'c3', role: 'assistant', content: 'in-flight reply', createdAt: 1_700_000_005_200 },
          ];
        }
        if (channel === 'maker:fork') {
          forkCalls.push(args);
          const first = args[0] as { action?: string; sourceSessionId?: string; messageClientId?: string } | string;
          if (typeof first === 'object' && first?.action === 'capabilities') {
            if (!supportV1) throw new Error('[INVALID_PARAMS] legacy host');
            return { forkRequestVersion: 1, historyHandoff: true };
          }
          if (typeof first === 'object' && first?.action === 'create') {
            return {
              state: 'complete',
              outcome: 'native',
              session: { id: 'fork-v1', title: '[Fork] Demo' },
            };
          }
          return { id: 'fork-legacy', title: '[Fork] Legacy' };
        }
        if (channel === 'maker:message:delete') {
          return { sessionId: 's1', clientId: String(args[1]), clientIds: [String(args[1])] };
        }
        return null;
      });

      // 1. Sidebar thread-level fork queries before the active-turn boundary (`beforeTs: 1_700_000_004_001`) and resolves latest completed assistant (c2), skipping cleared (c0) and in-flight (c3).
      const v1Res = await rt.forkThread('dev-1::s1');
      expect(listOptsSeen[0]).toEqual({ limit: 100, beforeTs: 1_700_000_004_001 });
      expect(v1Res).toEqual({
        threadId: 'dev-1::fork-v1',
        executorId: 'dev-1',
        sessionId: 'fork-v1',
        title: '[Fork] Demo',
        outcome: 'native',
      });
      expect(forkCalls[1]?.[0]).toMatchObject({
        version: 1,
        action: 'create',
        sourceSessionId: 's1',
        messageClientId: 'c2',
      });

      // 2. Legacy host falls back to two-arg `maker:fork(sessionId, messageClientId)`.
      supportV1 = false;
      const legacyRes = await rt.forkThread('dev-1::s1', { messageClientId: 'c1' });
      expect(legacyRes).toEqual({
        threadId: 'dev-1::fork-legacy',
        executorId: 'dev-1',
        sessionId: 'fork-legacy',
        title: '[Fork] Legacy',
      });
      expect(forkCalls[forkCalls.length - 1]).toEqual(['s1', 'c1']);

      // 3. `deleteMessage` removes deleted clientIds from memory cache immediately.
      (rt.state as unknown as { setMemThreadMessages: (id: string, data: unknown) => void }).setMemThreadMessages(
        'dev-1::s1',
        {
          threadId: 'dev-1::s1',
          executorId: 'dev-1',
          sessionId: 's1',
          session: { id: 's1' },
          messages: [
            { id: 'm1', clientId: 'c1', role: 'user', content: 'q1', createdAt: 2000 },
            { id: 'm2', clientId: 'c2', role: 'assistant', content: 'done', createdAt: 3500 },
          ],
          pendingInteractions: [],
          inTurn: false,
        },
      );
      const del = await rt.deleteMessage('dev-1::s1', 'c2');
      expect(del).toEqual({ sessionId: 's1', clientId: 'c2', deletedClientIds: ['c2'] });
      const cached = rt.peekCachedThreadMessages('dev-1::s1');
      expect((cached?.messages as Array<{ clientId?: string }>).map((m) => m.clientId)).toEqual(['c1']);

      // 4. Uncertain fork outcome persists requestId and recovers via status-only lookup on retry (no duplicate create).
      supportV1 = true;
      let statusChecks = 0;
      const recoveryCalls: unknown[] = [];
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === 'maker:fork') {
          const req = args[0] as { action?: string; requestId?: string };
          if (req?.action === 'capabilities') return { forkRequestVersion: 1, historyHandoff: true };
          recoveryCalls.push(req);
          if (req?.action === 'create') {
            throw Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' });
          }
          if (req?.action === 'status') {
            statusChecks += 1;
            if (statusChecks === 1) return { state: 'unknown' };
            return {
              state: 'complete',
              outcome: 'native',
              session: { id: 'fork-recovered', title: '[Fork] Recovered' },
            };
          }
        }
        if (channel === 'local-db:messages:around-client-id') {
          return [{ id: 'm-old', clientId: String(args[1]), role: 'assistant', content: 'old', createdAt: 500 }];
        }
        return null;
      });
      await expect(rt.forkThread('dev-1::s1', { messageClientId: 'c-recover' })).rejects.toMatchObject({
        code: 'FORK_OUTCOME_UNKNOWN',
      });
      const recovered = await rt.forkThread('dev-1::s1', { messageClientId: 'c-recover' });
      expect(recovered.sessionId).toBe('fork-recovered');
      // Only 1 create + 2 status lookups, all sharing the exact same requestId.
      expect(recoveryCalls.map((c) => (c as { action: string }).action)).toEqual([
        'create',
        'status',
        'status',
      ]);
      const reqIds = new Set(recoveryCalls.map((c) => (c as { requestId: string }).requestId));
      expect(reqIds.size).toBe(1);

      // 5. `getMessagesAroundClientId` delegates to `local-db:messages:around-client-id`.
      const around = await rt.getMessagesAroundClientId('dev-1::s1', 'c-old', 15);
      expect(around.map((m) => m.clientId)).toEqual(['c-old']);

      // 6. Sidebar fork continues past a transport-trimmed short page (`remoteRowsTrimmed: true`).
      let listPageCalls = 0;
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args = []) => {
        if (channel === 'local-db:sessions:get') return { id: 's-trim', clearedAt: null };
        if (channel === 'local-db:messages:list') {
          listPageCalls += 1;
          if (listPageCalls === 1) {
            return [
              {
                id: 'm-tool',
                clientId: 'c-tool',
                role: 'tool_result',
                content: 'big',
                createdAt: 4000,
                agentMeta: { remoteRowsTrimmed: true },
              },
            ];
          }
          return [{ id: 'm-ans', clientId: 'c-ans', role: 'assistant', content: 'answer', createdAt: 3000 }];
        }
        if (channel === 'maker:fork') {
          const first = args[0] as { action?: string } | string;
          if (typeof first === 'object' && first?.action === 'capabilities') return { forkRequestVersion: 0 };
          return { id: 'fork-trimmed', title: '[Fork] Trimmed' };
        }
        return null;
      });
      const trimmedFork = await rt.forkThread('dev-1::s-trim');
      expect(trimmedFork.sessionId).toBe('fork-trimmed');
      expect(listPageCalls).toBe(2);

      rt.dispose();
    });

    // Basis: Desktop hosts returning only `{ invitation }` from `maker:shared-task` `invite` must still yield a clickable `invitationLink` built via `buildSharedTaskInvitationLink`, while preserving host-provided links.
    // Coverage gap: prior tests only checked `maker:shared-task` `state` and never exercised `invite` link synthesis or cross-tab follower cache invalidation on deletion.
    // Minimal failing input: `invite` returning `{ invitation: '<43-char-token>' }` without `invitationLink`, and a follower tab holding a cached transcript receiving a `threads-changed` delete broadcast.
    // Tier: unit
    it('builds clickable shared-task invitationLink fallback and purges follower memory cache on deletion broadcast', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
      await rt.bootstrap();

      const validToken = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg';
      vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'maker:shared-task') {
          const cmd = (args?.[0] ?? {}) as { action?: string; sharedTaskId?: string };
          if (cmd.action === 'invite' && cmd.sharedTaskId === 'share-bare') {
            return { invitation: validToken, expiresAt: Date.now() + 60_000 };
          }
          if (cmd.action === 'invite' && cmd.sharedTaskId === 'share-link') {
            return {
              invitation: validToken,
              invitationLink: 'https://agent-net.example/shared-task/join#' + validToken,
            };
          }
        }
        return null;
      });

      const bareRes = await rt.invokeSharedTaskHost<{ invitation: string; invitationLink?: string }>(
        'dev-1',
        { action: 'invite', sharedTaskId: 'share-bare' },
      );
      expect(bareRes.invitationLink).toBe(
        `https://device-link.cindy.com.cn/shared-task/join#${validToken}?app=cindycn`,
      );

      const linkRes = await rt.invokeSharedTaskHost<{ invitation: string; invitationLink?: string }>(
        'dev-1',
        { action: 'invite', sharedTaskId: 'share-link' },
      );
      expect(linkRes.invitationLink).toBe('https://agent-net.example/shared-task/join#' + validToken);

      // Seed in-memory transcript cache on a runtime simulating a follower tab, then deliver a delete hub event.
      (rt.state as unknown as {
        setMemThreadMessages: (k: string, v: unknown) => void;
        handleRemoteHubEvent: (ev: unknown) => void;
      }).setMemThreadMessages('dev-1::s-follower', {
        threadId: 'dev-1::s-follower',
        executorId: 'dev-1',
        sessionId: 's-follower',
        session: { id: 's-follower', title: 'Secret' },
        messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 1000 }],
        pendingInteractions: [],
        inTurn: false,
      });
      expect(await rt.getCachedThreadMessages('dev-1::s-follower')).not.toBeNull();

      (rt.state as unknown as { handleRemoteHubEvent: (ev: unknown) => void }).handleRemoteHubEvent({
        type: 'threads-changed',
        data: { reason: 'delete', threadId: 'dev-1::s-follower' },
      });
      expect(await rt.getCachedThreadMessages('dev-1::s-follower')).toBeNull();

      rt.dispose();
    });

    // Basis: Killing and reopening the browser must render cached sessions, transcripts, and
    // persisted last-used model/workingDir/executor/route immediately from IndexedDB without
    // blocking on network token refresh or desktop reconnection, then start controller once online.
    // Coverage gap: Prior tests always mocked restoreSession() as resolved and never exercised
    // cold-start bootstrap with hanging network + persisted IndexedDB prefs.
    // Minimal failing input: Persisted session + IndexedDB snapshot/messages/prefs reopened with a hanging fetch.
    // Tier: unit
    it('hydrates cached sessions, messages, and last-used model/workdir immediately on cold restart before network refresh completes', async () => {
      const sharedIdb = createSharedInMemoryIdb();

      // 1. Seed a real persisted auth session with membership in localStorage
      const rt1 = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
      });
      const region = rt1.auth.getRegion();
      localStorage.setItem(
        `nara_auth_session_v1_${region}`,
        JSON.stringify({
          version: 1,
          region,
          deviceId: rt1.auth.deviceId,
          refreshToken: 'rt-live-1',
          membership: {
            id: 'user-cold',
            displayName: 'Cold User',
            email: 'cold@example.com',
            kind: 'personal',
            orgId: null,
            orgName: null,
            role: 'owner',
          },
        }),
      );

      // Seed IndexedDB caches as if Session 1 had synced threads, opened a thread, and chosen model/workdir
      const scope = `${region}:user-cold`;
      await rt1.localCache.putThreadsSnapshot(scope, 'active', {
        threads: [
          {
            id: 'dev-1::s-cached',
            sessionId: 's-cached',
            executorId: 'dev-1',
            executorName: 'Mac Studio',
            executorOnline: true,
            title: 'Cached conversation',
            preview: 'Hello from cache',
            workingDir: '/Users/dev/cindy',
            projectDir: '/Users/dev/cindy',
            projectName: 'cindy',
            agentKind: 'claude-code',
            model: 'claude-sonnet-4-5',
            status: 'active',
            pinned: false,
            running: false,
            needsYou: false,
            waitingOn: 'none',
            pendingInteractionCount: 0,
            createdAt: 1000,
            updatedAt: 2000,
          },
        ],
        buddies: [],
        counts: { total: 1, running: 0, needsYou: 0 },
        runners: [
          {
            deviceId: 'dev-1',
            name: 'Mac Studio',
            online: true,
            remoteControlEnabled: true,
            busy: false,
            platform: 'darwin',
            appVersion: '1.0.0',
            lastSeenAt: 2000,
            transport: 'agent-net',
            path: 'direct',
            rttMs: 12,
            linked: true,
            isSelf: false,
          },
        ],
        errors: [],
        unhealthyRunners: [],
      });
      await rt1.localCache.putThreadMessages(scope, 'dev-1::s-cached', {
        threadId: 'dev-1::s-cached',
        executorId: 'dev-1',
        sessionId: 's-cached',
        session: {
          id: 's-cached',
          title: 'Cached conversation',
          workingDir: '/Users/dev/cindy',
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-5',
        },
        messages: [
          { id: 'm1', role: 'user', content: 'Question', createdAt: 1000 },
          { id: 'm2', role: 'assistant', content: 'Cached answer', createdAt: 1500 },
        ],
        pendingInteractions: [],
        inTurn: false,
        hasMoreOlder: false,
      });
      await rt1.localCache.putScopePrefs(scope, {
        lastExecutorId: 'dev-1',
        lastViewedRoute: {
          kind: 'threads',
          statusMode: 'active',
          threadId: 'dev-1::s-cached',
        },
      });
      await rt1.localCache.putExecutorComposerPrefs(scope, 'dev-1', {
        lastModel: {
          itemId: 'builtin:anthropic:claude-sonnet-4-5',
          harness: 'claude-code',
          effort: 'high',
          speed: false,
        },
        lastModelForDir: {
          workingDir: '/Users/dev/cindy/',
          model: {
            itemId: 'builtin:openai:gpt-5.4',
            harness: 'codex',
            effort: 'xhigh',
            speed: true,
          },
        },
        lastWorkingDir: '/Users/dev/cindy',
      });
      rt1.dispose();

      // 2. Simulate full browser kill & reopen while network token refresh is STILL pending
      let resolveRefresh!: (res: Response) => void;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              resolveRefresh = resolve;
            }),
        ),
      );
      const rt2 = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
      });
      const startSpy = vi.spyOn(rt2.controller, 'start').mockResolvedValue(undefined);

      // bootstrap() MUST resolve immediately without waiting for the hanging auth refresh
      const state = await rt2.bootstrap();
      expect(state.auth.authenticated).toBe(true);
      expect(state.auth.user?.id).toBe('user-cold');
      expect(startSpy).not.toHaveBeenCalled();

      // Cached threads, messages, last-viewed route, and last-used model/workingDir are ready immediately
      const cachedThreads = rt2.getCachedThreads('active');
      expect(cachedThreads?.threads.map((t) => t.id)).toEqual(['dev-1::s-cached']);
      expect(cachedThreads?.runners[0]?.online).toBe(false);

      const cachedMessages = await rt2.getCachedThreadMessages('dev-1::s-cached');
      expect((cachedMessages?.messages as Array<{ content: string }>).map((m) => m.content)).toEqual([
        'Question',
        'Cached answer',
      ]);

      expect(rt2.getLastScopePrefs()).toMatchObject({
        lastExecutorId: 'dev-1',
        lastViewedRoute: {
          kind: 'threads',
          statusMode: 'active',
          threadId: 'dev-1::s-cached',
        },
      });
      expect(rt2.getLastExecutorComposerPrefs('dev-1')).toMatchObject({
        lastModel: {
          itemId: 'builtin:anthropic:claude-sonnet-4-5',
          harness: 'claude-code',
          effort: 'high',
          speed: false,
        },
        lastModelByDir: {
          '/Users/dev/cindy': {
            itemId: 'builtin:openai:gpt-5.4',
            harness: 'codex',
            effort: 'xhigh',
            speed: true,
          },
        },
        lastWorkingDir: '/Users/dev/cindy',
      });

      // 3. Once the background token refresh resolves, controller.start() fires automatically
      resolveRefresh(
        new Response(
          JSON.stringify({
            accessToken: 'at-live-2',
            refreshToken: 'rt-live-2',
            membership: {
              id: 'user-cold',
              displayName: 'Cold User',
              email: 'cold@example.com',
              kind: 'personal',
              orgId: null,
              orgName: null,
              role: 'owner',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      await vi.waitFor(() => {
        expect(startSpy).toHaveBeenCalledTimes(1);
      });

      // 4. Scope-bound preference saves reject writes originating from a different account scope
      await rt2.saveScopePrefs({ lastExecutorId: 'dev-other' }, `${region}:other-user`);
      await rt2.saveExecutorComposerPrefs(
        'dev-1',
        { lastWorkingDir: '/wrong/account/dir' },
        `${region}:other-user`,
      );
      expect(rt2.getLastScopePrefs()?.lastExecutorId).toBe('dev-1');
      expect(rt2.getLastExecutorComposerPrefs('dev-1')?.lastWorkingDir).toBe('/Users/dev/cindy');

      // 5. Cross-tab user-prefs events from a different account scope are ignored by receiving tabs
      (rt2.state as unknown as { handleRemoteHubEvent: (ev: unknown) => void }).handleRemoteHubEvent({
        type: 'user-prefs',
        data: {
          scope: `${region}:other-user`,
          scopePrefs: { lastExecutorId: 'dev-other', updatedAt: Date.now() },
          executorPrefs: {
            deviceId: 'dev-1',
            prefs: { lastWorkingDir: '/wrong/tab/dir', updatedAt: Date.now() },
          },
        },
      });
      expect(rt2.getLastScopePrefs()?.lastExecutorId).toBe('dev-1');
      expect(rt2.getLastExecutorComposerPrefs('dev-1')?.lastWorkingDir).toBe('/Users/dev/cindy');

      // 6. Rolling upgrade: when a newer follower proxies saveExecutorComposerPrefs to an older
      // leader that omits `supportsDirModel` and broadcasts `user-prefs` without `lastModelByDir`,
      // the follower persists `lastModelForDir` directly to IndexedDB and keeps it in memory.
      const rtFollower = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
      });
      const followerIntern = rtFollower.state as unknown as {
        activeScope: string | null;
        tabLeader: { getState: () => 'leader' | 'standby' };
        tabHub: {
          hasChannel: () => boolean;
          callRpc: (method: string, args: unknown[]) => Promise<unknown>;
        };
        handleRemoteHubEvent: (ev: unknown) => void;
      };
      followerIntern.activeScope = scope;
      vi.spyOn(followerIntern.tabLeader, 'getState').mockReturnValue('standby');
      vi.spyOn(followerIntern.tabHub, 'hasChannel').mockReturnValue(true);
      vi.spyOn(followerIntern.tabHub, 'callRpc').mockResolvedValue({ ok: true });

      const dirModel = {
        itemId: 'model:anthropic:claude-opus-5-5',
        harness: 'pi' as const,
        effort: 'low',
        speed: false as const,
      };
      await rtFollower.saveExecutorComposerPrefs(
        'dev-1',
        {
          lastModel: dirModel,
          lastModelForDir: { workingDir: '/Users/dev/rolling', model: dirModel },
          lastPermissionMode: 'bypassPermissions',
          lastPermissionModeForDir: {
            workingDir: '/Users/dev/rolling',
            permissionMode: 'bypassPermissions',
          },
        },
        scope,
      );
      // Old leader subsequently broadcasts user-prefs without supportsDirModel or
      // supportsDirPermission, carrying a stale snapshot that lacks `/dev/rolling` entries.
      const staleDirModel = {
        itemId: 'model:openai:gpt-5.4',
        harness: 'codex' as const,
        effort: 'high',
        speed: false as const,
      };
      followerIntern.handleRemoteHubEvent({
        type: 'user-prefs',
        data: {
          scope,
          executorPrefs: {
            deviceId: 'dev-1',
            prefs: {
              lastModel: dirModel,
              lastModelByDir: {
                '/Users/dev/cindy': staleDirModel,
              },
              updatedAt: Date.now(),
            },
          },
        },
      });
      expect(rtFollower.getLastExecutorComposerPrefs('dev-1')?.lastModelByDir).toEqual({
        '/Users/dev/cindy': staleDirModel,
        '/Users/dev/rolling': dirModel,
      });
      expect(rtFollower.getLastExecutorComposerPrefs('dev-1')?.lastPermissionMode).toBe(
        'bypassPermissions',
      );
      expect(rtFollower.getLastExecutorComposerPrefs('dev-1')?.lastPermissionModeByDir).toEqual({
        '/Users/dev/rolling':
          'bypassPermissions',
      });
      const persistedAfterRolling = (await rtFollower.localCache.getAllUserPrefs(scope)).find(
        (p) => p.kind === 'executor' && p.deviceId === 'dev-1',
      );
      expect(persistedAfterRolling?.executorPrefs?.lastModelByDir?.['/Users/dev/rolling']).toEqual(
        dirModel,
      );
      expect(
        persistedAfterRolling?.executorPrefs?.lastPermissionModeByDir?.[
          '/Users/dev/rolling'
        ],
      ).toBe('bypassPermissions');
      rtFollower.dispose();

      rt2.dispose();
    });

    // Basis: During a rolling upgrade from IndexedDB v5 to v6, an older leader tab hits VersionError
    // on clearScope() during logout, so v6 follower tabs must purge persisted records directly.
    // Coverage gap: Prior logout tests assumed leader and follower shared the same IndexedDB schema version.
    // Minimal failing input: v6 follower proxying logout() to a leader that leaves v6 IndexedDB populated.
    // Tier: unit
    it('purges persisted v6 IndexedDB records when logout is handled by a pre-v6 leader tab', async () => {
      const dbName = `nara_test_v6_logout_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const region = 'cn';
      const scope = `${region}:user-rolling`;
      const threadId = 'dev-1::sess-rolling';
      const sharedIdb = createSharedInMemoryIdb();

      const cache = new NaraLocalCache({
        dbName,
        indexedDBFactory: sharedIdb,
        writeDebounceMs: 0,
      });
      await cache.putThreadsSnapshot(scope, 'active', {
        threads: [
          {
            id: threadId,
            sessionId: 'sess-rolling',
            executorId: 'dev-1',
            executorName: 'MacBook',
            executorOnline: true,
            title: 'Rolling Upgrade Thread',
            preview: 'Sensitive preview',
            workingDir: '/Users/dev/secret',
            projectDir: '/Users/dev/secret',
            projectName: 'secret',
            agentKind: 'codex',
            model: 'gpt-5',
            status: 'active',
            pinned: false,
            running: false,
            needsYou: false,
            waitingOn: 'none',
            pendingInteractionCount: 0,
            createdAt: 1000,
            updatedAt: 2000,
          },
        ],
        runners: [],
      });
      await cache.putThreadMessages(scope, threadId, {
        threadId,
        session: { id: 'sess-rolling', title: 'Rolling Upgrade Thread' },
        messages: [{ id: 'm1', role: 'user', content: 'secret message', createdAt: 1000 }],
        inTurn: false,
        pendingInteractions: [],
      });
      await cache.putScopePrefs(scope, { lastExecutorId: 'dev-1' });
      await cache.putExecutorComposerPrefs(scope, 'dev-1', { lastWorkingDir: '/Users/dev/secret' });

      // Simulate a v6 follower runtime whose logout RPC is proxied to an old v5 leader
      // that clears localStorage auth but cannot delete from v6 IndexedDB (VersionError).
      const rt = new BrowserNaraRuntime({ localCache: cache });
      const intern = rt.state as unknown as {
        activeScope: string | null;
        tabLeader: {
          getState: () => 'leader' | 'standby';
          requestUpgradeHandoff: () => boolean;
        };
        tabHub: {
          hasChannel: () => boolean;
          callRpc: (method: string, args: unknown[]) => Promise<unknown>;
          waitForLeader: (timeoutMs?: number, opts?: unknown) => Promise<'leader' | 'follower'>;
        };
        auth: {
          hasPersistedSession: () => boolean;
          syncRegionFromStorage: (region?: string) => void;
        };
      };
      intern.activeScope = scope;
      vi.spyOn(intern.tabLeader, 'getState').mockReturnValue('standby');
      vi.spyOn(intern.tabHub, 'hasChannel').mockReturnValue(true);
      vi.spyOn(intern.auth, 'hasPersistedSession').mockReturnValue(false);
      const handoffSpy = vi.spyOn(intern.tabLeader, 'requestUpgradeHandoff').mockReturnValue(true);
      const waitSpy = vi.spyOn(intern.tabHub, 'waitForLeader').mockResolvedValueOnce('follower');
      const rpcSpy = vi
        .spyOn(intern.tabHub, 'callRpc')
        .mockRejectedValueOnce(
          Object.assign(new Error('Unknown cross-tab RPC method: logoutScoped'), {
            code: 'UNKNOWN_RPC',
          }),
        )
        .mockResolvedValueOnce(undefined);

      await rt.logout();
      expect(handoffSpy).toHaveBeenCalledTimes(1);
      expect(waitSpy).toHaveBeenCalledTimes(1);
      expect(rpcSpy).toHaveBeenNthCalledWith(
        1,
        'logoutScoped',
        [scope, expect.any(String)],
        expect.objectContaining({ onLeaderResolved: expect.any(Function) }),
      );
      expect(rpcSpy).toHaveBeenNthCalledWith(
        2,
        'logoutScoped',
        [scope, expect.any(String)],
        undefined,
      );

      expect(await cache.getThreadsSnapshot(scope, 'active')).toBeNull();
      expect(await cache.getThreadMessages(scope, threadId)).toBeNull();
      const prefsAfter = await cache.getAllUserPrefs(scope);
      expect(prefsAfter).toEqual([]);

      rt.dispose();
    });

    // Basis: When cold-start background refresh hits a 429 (with Retry-After) or transient 5xx while
    // the browser stays online and foregrounded, runtime must schedule a delayed retry respecting
    // Retry-After and reconnect controller automatically once the retry succeeds.
    // Coverage gap: Prior cold-start test resolved fetch manually without testing transient failure recovery.
    // Minimal failing input: Cold-start refresh returning 429 Retry-After: 8 followed by 200 OK.
    // Tier: unit
    it('schedules a delayed background auth retry honoring Retry-After after transient cold-start failure', async () => {
      vi.useFakeTimers();
      try {
        const sharedIdb = createSharedInMemoryIdb();
        const rt = new BrowserNaraRuntime({
          localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
        });
        const region = rt.auth.getRegion();
        localStorage.setItem(
          `nara_auth_session_v1_${region}`,
          JSON.stringify({
            version: 1,
            region,
            deviceId: rt.auth.deviceId,
            refreshToken: 'rt-retry-1',
            membership: {
              id: 'user-retry',
              displayName: 'Retry User',
              email: 'retry@example.com',
              kind: 'personal',
              orgId: null,
              orgName: null,
              role: 'owner',
            },
          }),
        );

        let refreshCalls = 0;
        vi.stubGlobal(
          'fetch',
          vi.fn(async () => {
            refreshCalls += 1;
            if (refreshCalls === 1) {
              return new Response(JSON.stringify({ error: 'rate_limited' }), {
                status: 429,
                headers: { 'content-type': 'application/json', 'retry-after': '8' },
              });
            }
            return new Response(
              JSON.stringify({
                accessToken: 'at-retry-2',
                refreshToken: 'rt-retry-2',
                membership: {
                  id: 'user-retry',
                  displayName: 'Retry User',
                  email: 'retry@example.com',
                  kind: 'personal',
                  orgId: null,
                  orgName: null,
                  role: 'owner',
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }),
        );

        const startSpy = vi
          .spyOn(
            (rt.state as unknown as { controller: { start: () => Promise<void> } }).controller,
            'start',
          )
          .mockResolvedValue(undefined);

        const state = await rt.bootstrap();
        expect(state.auth.authenticated).toBe(true);
        // Flush microtasks for initial 429 failure
        await vi.advanceTimersByTimeAsync(100);
        expect(refreshCalls).toBe(1);
        expect(rt.auth.isSessionCachedOnly()).toBe(true);
        expect(startSpy).not.toHaveBeenCalled();

        // Still before the 8s Retry-After window (default 5s backoff must be extended to >= 8s)
        await vi.advanceTimersByTimeAsync(6_000);
        expect(refreshCalls).toBe(1);
        expect(startSpy).not.toHaveBeenCalled();

        // After the 8s Retry-After window elapses, background retry runs and starts controller
        await vi.advanceTimersByTimeAsync(3_000);
        expect(refreshCalls).toBe(2);
        expect(rt.auth.isSessionCachedOnly()).toBe(false);
        expect(startSpy).toHaveBeenCalledTimes(1);

        rt.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    // Basis: When the leader tab temporarily switches to the peer region during cross-region SSO with skipSessionRestore,
    // a follower promoted to leader before SSO completes must preserve skipSessionRestore and must NOT auto-restore a dormant account in that region.
    // Coverage gap: Prior failover tests only covered authenticated or persisted region transitions, not temporary skipSessionRestore auth events.
    // Minimal failing input: Dormant CN session in localStorage while leader emits unauthenticated auth event { region: 'cn', skipSessionRestore: true } and follower is promoted.
    // Tier: unit
    it('preserves skipSessionRestore across follower auth sync and leader promotion so dormant peer sessions never activate', async () => {
      const sharedIdb = createSharedInMemoryIdb();
      const rt = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
      });
      localStorage.setItem('nara_region_v1', 'global');
      localStorage.setItem(
        'nara_auth_session_v1_cn',
        JSON.stringify({
          version: 1,
          region: 'cn',
          deviceId: rt.auth.deviceId,
          refreshToken: 'rt-dormant-cn',
          membership: {
            id: 'user-dormant-cn',
            displayName: 'Dormant CN User',
            email: 'dormant@cn.example',
            kind: 'personal',
            orgId: null,
            orgName: null,
            role: 'owner',
          },
        }),
      );

      const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', fetchSpy);

      const intern = rt.state as unknown as {
        mirroredAppState: ReturnType<BrowserNaraRuntime['getStateSnapshot']> | null;
        tabLeader: { getState: () => 'leader' | 'standby' };
        handleRemoteHubEvent: (ev: { type: 'auth'; data: ReturnType<BrowserNaraRuntime['auth']['getState']> }) => void;
        handlePromotedToLeader: () => Promise<void>;
      };

      // Follower mirrors initial unauthenticated global state from leader, then receives temporary CN switch event.
      intern.mirroredAppState = rt.getStateSnapshot();
      intern.handleRemoteHubEvent({
        type: 'auth',
        data: {
          authenticated: false,
          region: 'cn',
          skipSessionRestore: true,
          deviceId: rt.auth.deviceId,
          deviceName: rt.auth.deviceName,
          user: null,
          error: null,
        },
      });
      expect(rt.auth.getRegion()).toBe('cn');
      expect(rt.auth.getState().skipSessionRestore).toBe(true);

      // Leader tab closes and follower is promoted to leader before SSO finishes.
      vi.spyOn(intern.tabLeader, 'getState').mockReturnValue('leader');
      await intern.handlePromotedToLeader();

      expect(rt.auth.getRegion()).toBe('cn');
      expect(rt.auth.getState().authenticated).toBe(false);
      expect(rt.auth.getState().skipSessionRestore).toBe(true);
      expect(fetchSpy).not.toHaveBeenCalled();

      rt.dispose();
    });

    // Production entry: BrowserNaraRuntime.bootstrap() cold-start path with a valid cached Agent-Net device cert.
    // Observable behavior: starts controller.start() immediately without blocking on a pending network OAuth
    // token refresh, and tears down controller.stop() if the background auth refresh fails permanently (401).
    // Coverage gap: Existing cold-start test had no cached Agent-Net cert so controller.start() waited on OAuth.
    // Minimal failing input: Persisted session + valid cached Agent-Net cert + hanging OAuth refresh fetch.
    // Tier: unit
    it('starts controller immediately on cold restart when a valid cached Agent-Net cert exists and stops it if auth fails with 401', async () => {
      const { ed25519 } = await import('@noble/curves/ed25519');
      const { certificatePayload } = await import('@cindy/agent-net-protocol');
      const { toBase64Url } = await import('@cindy/agent-net/portable');
      const { deriveIdentityFromSeed, sha256Base64Url, signText } = await import('./browserCrypto');

      const sharedIdb = createSharedInMemoryIdb();
      const rtSeed = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
      });
      const region = rtSeed.auth.getRegion();
      const deviceId = rtSeed.auth.deviceId;
      const userId = 'user-fast-cert';

      localStorage.setItem(
        `nara_auth_session_v1_${region}`,
        JSON.stringify({
          version: 1,
          region,
          deviceId,
          refreshToken: 'rt-fast-1',
          membership: {
            id: userId,
            displayName: 'Fast Cert User',
            email: 'fast@example.com',
            kind: 'personal',
            orgId: null,
            orgName: null,
            role: 'owner',
          },
        }),
      );

      // Seed a cryptographically valid cached Agent-Net certificate in localStorage
      const slot = sha256Base64Url(
        JSON.stringify(['cindy-agent-net/browser-vault/2', region, userId, deviceId]),
      ).slice(0, 32);
      const storageKey = `nara_agent_net_id_v2_${slot}`;
      const seed = toBase64Url(new Uint8Array(32).fill(7));
      const identity = deriveIdentityFromSeed(storageKey, seed, deviceId);
      const rootPrivateKey = new Uint8Array(32).fill(9);
      const rootPublicKey = toBase64Url(ed25519.getPublicKey(rootPrivateKey));
      const nowMs = Date.now();
      const unsignedCert = {
        v: 2 as const,
        networkId: 'net-fast-1',
        subject: userId,
        deviceId,
        serial: 'serial-fast-1',
        signingKey: identity.signingKey,
        transportKey: identity.transportKey,
        role: 'owner' as const,
        issuedAt: nowMs - 60_000,
        expiresAt: nowMs + 7 * 24 * 60 * 60_000,
      };
      const certificate = {
        ...unsignedCert,
        signature: signText(rootPrivateKey, certificatePayload(unsignedCert)),
      };
      localStorage.setItem(
        storageKey,
        JSON.stringify({ version: 2, seed, rootPublicKey, certificate }),
      );
      rtSeed.dispose();

      let resolveRefresh!: (res: Response) => void;
      vi.stubGlobal(
        'fetch',
        vi.fn(
          () =>
            new Promise<Response>((resolve) => {
              resolveRefresh = resolve;
            }),
        ),
      );

      const rt = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: sharedIdb, writeDebounceMs: 0 }),
      });
      const startSpy = vi.spyOn(rt.controller, 'start').mockResolvedValue(undefined);
      const stopSpy = vi.spyOn(rt.controller, 'stop').mockResolvedValue(undefined);

      try {
        expect(rt.controller.hasValidCachedAgentNetCertificate(region, userId)).toBe(true);
        const state = await rt.bootstrap();
        expect(state.auth.authenticated).toBe(true);
        // Must have started controller immediately without waiting for hanging OAuth refresh
        expect(startSpy).toHaveBeenCalledTimes(1);

        // If background OAuth refresh permanently rejects with 401, controller must be stopped
        resolveRefresh(
          new Response(JSON.stringify({ error: { code: 'INVALID_REFRESH_TOKEN', message: 'revoked' } }), {
            status: 401,
            headers: { 'content-type': 'application/json' },
          }),
        );
        await vi.waitFor(() => {
          expect(stopSpy).toHaveBeenCalled();
        });
      } finally {
        rt.dispose();
      }
    });

    // Basis: Nara Web now uses Desktop/Host `local-db:messages:view` for turn-based pagination
    // and `local-db:messages:work-details` for lazy work-group expansion, with automatic fallback
    // to `local-db:messages:list` on legacy hosts.
    // Gap: End-to-end BrowserNaraRuntime routing for messages:view, older cursor pagination,
    // history-work-patch cache updates, multi-page work-details hydration, and CHANNEL_NOT_ALLOWED fallback.
    // Minimal failing input: A thread with a folded work group on a supporting host vs CHANNEL_NOT_ALLOWED on a legacy host.
    // Tier: fast unit
    it('routes thread history through local-db:messages:view, patches live work, hydrates work-details, and falls back on legacy hosts', async () => {
      const idb = createSharedInMemoryIdb();
      const rt = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: idb, writeDebounceMs: 0 }),
      });
      const intern = rt.state as unknown as {
        activeScope: string | null;
        controller: {
          invoke: (...args: unknown[]) => Promise<unknown>;
          state: { emit: (ev: unknown) => void };
        };
      };
      intern.activeScope = 'cn:u-hv';

      const detailCalls: unknown[][] = [];
      const invokeSpy = vi.spyOn(intern.controller, 'invoke').mockImplementation(async (deviceId, channel, args) => {
        if (deviceId === 'dev-legacy') {
          if (channel === 'local-db:messages:view') {
            throw new Error('[CHANNEL_NOT_ALLOWED] History view is unavailable');
          }
          if (channel === 'local-db:messages:list') {
            return [{ id: 'leg-1', clientId: 'c-leg-1', role: 'user', content: 'legacy', createdAt: new Date(1_700_000_001_000).toISOString() }];
          }
          if (channel === 'local-db:sessions:get') return { id: 's-leg', status: 'active' };
          if (channel === 'maker:get-pending-interactions') return [];
          if (channel === 'maker:session-in-turn') return false;
          return null;
        }
        if (channel === 'local-db:messages:view') {
          const opts = (args as [string, { before?: string; lazyDetails?: boolean; workLines?: boolean }])[1];
          if (!opts?.before) {
            return {
              version: 1,
              hasMore: true,
              nextCursor: 'm-10',
              items: [
                {
                  type: 'work',
                  key: 'work-live',
                  summary: {
                    key: 'work-live',
                    firstMessageId: 'm-10',
                    lastMessageId: 'm-200',
                    startedAtMs: 1_700_000_010_000,
                    endedAtMs: 1_700_000_020_000,
                    isStreaming: true,
                    messageCount: 191,
                    toolCount: 80,
                    revision: 'rev-1',
                  },
                },
              ],
            };
          }
          return {
            version: 1,
            hasMore: false,
            nextCursor: null,
            items: [
              {
                type: 'messages',
                key: 'msg-1',
                messages: [
                  {
                    id: 'm-1',
                    clientId: 'c-1',
                    role: 'user',
                    content: 'Earlier user prompt',
                    createdAt: new Date(1_700_000_005_000).toISOString(),
                  },
                ],
              },
            ],
          };
        }
        if (channel === 'local-db:messages:work-details') {
          detailCalls.push(args as unknown[]);
          const opts = (args as [string, unknown, { after?: string }])[2];
          if (!opts?.after) {
            return {
              version: 1,
              hasMore: true,
              nextCursor: 'm-10',
              messages: [
                { id: 'm-10', clientId: 'c-10', role: 'tool_use', content: { toolName: 'Read', input: { file_path: 'a.ts' } }, createdAt: new Date(1_700_000_010_000).toISOString() },
              ],
            };
          }
          return {
            version: 1,
            hasMore: false,
            nextCursor: null,
            messages: [
              { id: 'm-11', clientId: 'c-11', role: 'tool_result', content: 'ok', createdAt: new Date(1_700_000_011_000).toISOString() },
            ],
          };
        }
        if (channel === 'local-db:sessions:get') return { id: 's-1', status: 'active' };
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return true;
        return null;
      });

      try {
        const latest = await rt.getThreadMessages('dev-modern::s-1', 80);
        expect(latest.hasMoreOlder).toBe(true);
        const latestMsgs = latest.messages as Array<{ id?: string; role: string }>;
        expect(latestMsgs).toHaveLength(1);
        expect(latestMsgs[0]?.role).toBe('nara_history_work');
        expect(latestMsgs[0]?.id).toBe('m-10');
        // Projected first-page reads trigger lightweight generated-image recovery (`limit: 1`).
        expect(
          invokeSpy.mock.calls.some(
            ([dev, ch, args]) =>
              dev === 'dev-modern' &&
              ch === 'local-db:messages:list' &&
              Array.isArray(args) &&
              args[0] === 's-1' &&
              (args[1] as { limit?: number })?.limit === 1,
          ),
        ).toBe(true);

        // Even if the older projected page's timestamp exceeds `beforeTs` (e.g. clamped subagent work),
        // projected pages trust the host cursor and never drop valid older items.
        const older = await rt.loadOlderThreadMessages('dev-modern::s-1', {
          beforeId: 'm-10',
          beforeTs: 1_700_000_001_000,
          limit: 80,
        });
        expect(older.hasMoreOlder).toBe(false);
        expect(older.messages.map((m) => m.id)).toEqual(['m-1']);

        // Applying a matching `maker:history-work-patch` updates the cached work item in place.
        intern.controller.state.emit({
          type: 'remote-push',
          data: {
            deviceId: 'dev-modern',
            channel: 'maker:history-work-patch',
            payload: {
              version: 1,
              sessionId: 's-1',
              baseRevision: 'rev-1',
              item: {
                type: 'work',
                key: 'work-live',
                summary: {
                  key: 'work-live',
                  firstMessageId: 'm-10',
                  lastMessageId: 'm-210',
                  startedAtMs: 1_700_000_010_000,
                  endedAtMs: 1_700_000_025_000,
                  isStreaming: true,
                  messageCount: 201,
                  toolCount: 85,
                  revision: 'rev-2',
                },
              },
            },
          },
        });
        const patchedCached = rt.peekCachedThreadMessages('dev-modern::s-1')?.messages as Array<{
          content?: { summary?: { revision?: string; toolCount?: number } };
        }>;
        expect(patchedCached[0]?.content?.summary?.revision).toBe('rev-2');
        expect(patchedCached[0]?.content?.summary?.toolCount).toBe(85);

        // Multi-page `loadThreadWorkDetails` collects all chunks and caches complete revisions.
        const details1 = await rt.loadThreadWorkDetails('dev-modern::s-1', {
          key: 'work-live',
          firstMessageId: 'm-10',
          lastMessageId: 'm-210',
          revision: 'rev-2',
        });
        expect(details1.complete).toBe(true);
        expect(details1.messages.map((m) => m.id)).toEqual(['m-10', 'm-11']);
        expect(detailCalls).toHaveLength(2);
        const details2 = await rt.loadThreadWorkDetails('dev-modern::s-1', {
          key: 'work-live',
          firstMessageId: 'm-10',
          lastMessageId: 'm-210',
          revision: 'rev-2',
        });
        expect(details2).toEqual(details1);
        expect(detailCalls).toHaveLength(2);

        const settledRef = { key: 'work-live', firstMessageId: 'm-10', lastMessageId: 'm-210' };
        await rt.loadThreadWorkDetails('dev-modern::s-1', { ...settledRef, revision: 'rev-3', contentRevision: 'c-1' });
        expect(detailCalls).toHaveLength(4);
        await rt.loadThreadWorkDetails('dev-modern::s-1', { ...settledRef, revision: 'rev-4', contentRevision: 'c-1' });
        expect(detailCalls).toHaveLength(4);
        await rt.loadThreadWorkDetails('dev-modern::s-1', { ...settledRef, revision: 'rev-4', contentRevision: 'c-2' });
        expect(detailCalls).toHaveLength(6);
        const sentRefs = invokeSpy.mock.calls
          .filter(([, channel]) => channel === 'local-db:messages:work-details')
          .map(([, , args]) => (args as unknown[])[1]);
        expect(sentRefs.at(-1)).toEqual(settledRef);

        // Legacy host returning CHANNEL_NOT_ALLOWED falls back to `local-db:messages:list` and caches unsupported.
        const legacy1 = await rt.getThreadMessages('dev-legacy::s-leg', 80);
        expect((legacy1.messages as Array<{ id?: string }>)[0]?.id).toBe('leg-1');
        const viewCallsBefore = invokeSpy.mock.calls.filter(
          ([dev, ch]) => dev === 'dev-legacy' && ch === 'local-db:messages:view',
        ).length;
        expect(viewCallsBefore).toBe(1);
        await rt.getThreadMessages('dev-legacy::s-leg', 80);
        const viewCallsAfter = invokeSpy.mock.calls.filter(
          ([dev, ch]) => dev === 'dev-legacy' && ch === 'local-db:messages:view',
        ).length;
        expect(viewCallsAfter).toBe(1);
      } finally {
        rt.dispose();
      }
    });

    // Basis: In-flight `maker:history-work-patch` pushes must survive concurrent `getThreadMessages` reads,
    // and `loadThreadWorkDetails` must honor AbortSignal, reject invalidated fetches, and never cache truncated prefixes.
    // Gap: Race between in-flight snapshot and live patch plus abort/invalidation/truncation guards in work-details.
    // Minimal failing input: (1) patch emitted before `local-db:messages:view` resolves; (2) AbortSignal aborted between pages;
    // (3) repeated cursor / incomplete detail page not cached; (4) scope change mid-fetch rejected without caching.
    // Tier: fast unit
    it('buffers in-flight history-work-patch and guards work-details against abort, truncation, and invalidation', async () => {
      const idb = createSharedInMemoryIdb();
      const rt = new BrowserNaraRuntime({
        localCache: new NaraLocalCache({ indexedDBFactory: idb, writeDebounceMs: 0 }),
      });
      const intern = rt.state as unknown as {
        activeScope: string | null;
        scopeGeneration: number;
        controller: {
          invoke: (...args: unknown[]) => Promise<unknown>;
          state: { emit: (ev: unknown) => void };
        };
      };
      intern.activeScope = 'cn:u-hv-guard';

      let resolveView!: (value: unknown) => void;
      let abortPageCalls = 0;
      let truncatedPageCalls = 0;
      let resolveInvalidatedPage!: (value: unknown) => void;

      vi.spyOn(intern.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:messages:view') {
          return new Promise((resolve) => {
            resolveView = resolve;
          });
        }
        if (channel === 'local-db:messages:work-details') {
          const ref = (args as [string, { key: string }, { after?: string }])[1];
          const opts = (args as [string, { key: string }, { after?: string }])[2];
          if (ref.key === 'work-abort') {
            abortPageCalls += 1;
            return {
              version: 1,
              hasMore: true,
              nextCursor: `cur-${abortPageCalls}`,
              messages: [
                { id: `ab-${abortPageCalls}`, role: 'tool_use', content: {}, createdAt: 1_700_000_001_000 + abortPageCalls },
              ],
            };
          }
          if (ref.key === 'work-truncated') {
            truncatedPageCalls += 1;
            return {
              version: 1,
              hasMore: true,
              // Repeating the same cursor simulates truncation/stalled paging.
              nextCursor: opts?.after ?? 'loop-cursor',
              messages: [
                { id: 'tr-1', role: 'tool_use', content: {}, createdAt: 1_700_000_002_000 },
              ],
            };
          }
          if (ref.key === 'work-long') {
            const pageNum = opts?.after ? Number(opts.after.replace('long-', '')) + 1 : 1;
            const hasMore = pageNum < 17;
            return {
              version: 1,
              hasMore,
              nextCursor: hasMore ? `long-${pageNum}` : null,
              messages: [
                {
                  id: `lg-${pageNum}`,
                  role: 'tool_use',
                  content: {},
                  createdAt: 1_700_000_004_000 + pageNum,
                },
              ],
            };
          }
          if (ref.key === 'work-invalidate') {
            return new Promise((resolve) => {
              resolveInvalidatedPage = resolve;
            });
          }
        }
        if (channel === 'local-db:sessions:get') return { id: 's-1', status: 'active' };
        if (channel === 'maker:get-pending-interactions') return [];
        if (channel === 'maker:session-in-turn') return true;
        return null;
      });

      try {
        // 1. In-flight history-work-patch must be replayed onto the returned snapshot (not overwritten).
        const fetchPromise = rt.getThreadMessages('dev-g::s-1', 80);
        await vi.waitFor(() => {
          expect(typeof resolveView).toBe('function');
        });
        intern.controller.state.emit({
          type: 'remote-push',
          data: {
            deviceId: 'dev-g',
            channel: 'maker:history-work-patch',
            payload: {
              version: 1,
              sessionId: 's-1',
              baseRevision: 'rev-1',
              item: {
                type: 'work',
                key: 'work-live',
                summary: {
                  key: 'work-live',
                  firstMessageId: 'm-1',
                  lastMessageId: 'm-50',
                  startedAtMs: 1_700_000_010_000,
                  endedAtMs: 1_700_000_020_000,
                  isStreaming: true,
                  messageCount: 50,
                  toolCount: 25,
                  revision: 'rev-2',
                },
              },
            },
          },
        });
        resolveView({
          version: 1,
          hasMore: false,
          nextCursor: null,
          items: [
            {
              type: 'work',
              key: 'work-live',
              summary: {
                key: 'work-live',
                firstMessageId: 'm-1',
                lastMessageId: 'm-20',
                startedAtMs: 1_700_000_010_000,
                endedAtMs: 1_700_000_015_000,
                isStreaming: true,
                messageCount: 20,
                toolCount: 10,
                revision: 'rev-1',
              },
            },
          ],
        });
        const fetched = await fetchPromise;
        const firstSummary = (
          fetched.messages as Array<{ content?: { summary?: { revision?: string; toolCount?: number } } }>
        )[0]?.content?.summary;
        expect(firstSummary?.revision).toBe('rev-2');
        expect(firstSummary?.toolCount).toBe(25);

        // 2. AbortSignal aborts before paging continues.
        const ac = new AbortController();
        ac.abort();
        await expect(
          rt.loadThreadWorkDetails(
            'dev-g::s-1',
            { key: 'work-abort', firstMessageId: 'ab-1', lastMessageId: 'ab-9', revision: 'rev-a' },
            { signal: ac.signal },
          ),
        ).rejects.toMatchObject({ name: 'AbortError' });
        expect(abortPageCalls).toBe(0);

        // 3. Truncated result returns complete: false and is NOT cached as complete.
        const trunc1 = await rt.loadThreadWorkDetails('dev-g::s-1', {
          key: 'work-truncated',
          firstMessageId: 'tr-1',
          lastMessageId: 'tr-99',
          revision: 'rev-t',
        });
        expect(trunc1.complete).toBe(false);
        expect(trunc1.messages.map((m) => m.id)).toEqual(['tr-1']);
        const callsAfterFirstTrunc = truncatedPageCalls;
        await rt.loadThreadWorkDetails('dev-g::s-1', {
          key: 'work-truncated',
          firstMessageId: 'tr-1',
          lastMessageId: 'tr-99',
          revision: 'rev-t',
        });
        expect(truncatedPageCalls).toBeGreaterThan(callsAfterFirstTrunc);

        // 3b. A >15-page work group returns nextCursor before the cross-tab RPC timeout so retry resumes from page 16.
        const longPart1 = await rt.loadThreadWorkDetails('dev-g::s-1', {
          key: 'work-long',
          firstMessageId: 'lg-1',
          lastMessageId: 'lg-17',
          revision: 'rev-long',
        });
        expect(longPart1.complete).toBe(false);
        expect(longPart1.nextCursor).toBe('long-15');
        expect(longPart1.messages).toHaveLength(15);
        const longPart2 = await rt.loadThreadWorkDetails(
          'dev-g::s-1',
          {
            key: 'work-long',
            firstMessageId: 'lg-1',
            lastMessageId: 'lg-17',
            revision: 'rev-long',
          },
          { after: longPart1.nextCursor! },
        );
        expect(longPart2.complete).toBe(true);
        expect(longPart2.nextCursor).toBeNull();
        expect(longPart2.messages.map((m) => m.id)).toEqual(['lg-16', 'lg-17']);

        // 4. Scope invalidation mid-fetch rejects and does not populate the cache.
        const invPromise = rt.loadThreadWorkDetails('dev-g::s-1', {
          key: 'work-invalidate',
          firstMessageId: 'inv-1',
          lastMessageId: 'inv-2',
          revision: 'rev-inv',
        });
        await vi.waitFor(() => {
          expect(typeof resolveInvalidatedPage).toBe('function');
        });
        intern.scopeGeneration += 1;
        resolveInvalidatedPage({
          version: 1,
          hasMore: false,
          nextCursor: null,
          messages: [{ id: 'inv-1', role: 'tool_use', content: {}, createdAt: 1_700_000_003_000 }],
        });
        await expect(invPromise).rejects.toThrow(/invalidated/i);
      } finally {
        rt.dispose();
      }
    });

    // Basis: opening a thread whose transcript is only in IndexedDB shows an empty conversation and
    // the loading state until the read lands. `prefetchThreadMessages` (sidebar hover/focus/press and
    // the post-startup warm-up) fills the memory cache ahead of the click so `peekCachedThreadMessages`
    // answers synchronously. docs/dev-rules/server-channel-review.md requires that this adds no relay
    // or device traffic; docs/dev-rules/engineering-conventions.md §8.4 requires bounded concurrency
    // and caches that never cross accounts.
    // Coverage gap: the existing IndexedDB tests only cover a read started by actually opening a thread.
    // Minimal failing input: a transcript present in IndexedDB but not in memory, prefetched and then
    // peeked; plus the races named in each case below.
    // Tier: unit
    describe('thread transcript prefetch', () => {
      const SCOPE = 'cn:user-a';

      function transcript(threadKey: string, content = `cached ${threadKey}`) {
        const sessionId = threadKey.split('::')[1]!;
        return {
          threadId: threadKey,
          executorId: 'dev-1',
          sessionId,
          session: { id: sessionId },
          messages: [{ id: `m-${sessionId}`, role: 'assistant', content, createdAt: 1_000 }],
          pendingInteractions: [],
          inTurn: false,
        };
      }

      function cachedEntry(threadKey: string, content?: string): CachedThreadMessagesEntry {
        return {
          key: `${SCOPE}::${threadKey}`,
          scope: SCOPE,
          threadKey,
          data: transcript(threadKey, content),
          savedAt: 1_000,
          lastAccessedAt: 1_000,
        };
      }

      function firstContent(rt: BrowserNaraRuntime, threadKey: string): string | undefined {
        return (rt.peekCachedThreadMessages(threadKey)?.messages as Array<{ content: string }> | undefined)?.[0]
          ?.content;
      }

      async function bootRuntime(seedThreadKeys: string[] = []) {
        const sharedIdb = createSharedInMemoryIdb();
        const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        await rt.bootstrap();
        for (const threadKey of seedThreadKeys) {
          await rt.localCache.putThreadMessages(SCOPE, threadKey, transcript(threadKey));
        }
        const invoke = vi.spyOn(rt.controller, 'invoke').mockResolvedValue(null);
        const subscribe = vi.spyOn(rt.controller, 'subscribe').mockResolvedValue(undefined);
        const hubRpc = vi.spyOn(rt.tabHub, 'callRpc');
        return { rt, sharedIdb, invoke, subscribe, hubRpc };
      }

      /** Holds every IndexedDB transcript read open until the test releases it. */
      function gateLocalReads(rt: BrowserNaraRuntime) {
        const started: string[] = [];
        const pending: Array<{ threadKey: string; resolve: (e: CachedThreadMessagesEntry | null) => void }> = [];
        vi.spyOn(rt.localCache, 'getThreadMessages').mockImplementation(
          (_scope, threadKey) =>
            new Promise<CachedThreadMessagesEntry | null>((resolve) => {
              started.push(threadKey);
              pending.push({ threadKey, resolve });
            }),
        );
        const release = (threadKey: string, entry: CachedThreadMessagesEntry | null = cachedEntry(threadKey)) => {
          const idx = pending.findIndex((p) => p.threadKey === threadKey);
          if (idx < 0) throw new Error(`no pending read for ${threadKey}`);
          pending.splice(idx, 1)[0]!.resolve(entry);
        };
        return { started, pending, release };
      }

      it('warms a transcript from IndexedDB without any network call, so opening it hits memory synchronously', async () => {
        const { rt, invoke, subscribe, hubRpc } = await bootRuntime(['dev-1::s1']);
        const localRead = vi.spyOn(rt.localCache, 'getThreadMessages');

        expect(await rt.prefetchThreadMessages('dev-1::s1')).toBe(true);
        expect(localRead).toHaveBeenCalledTimes(1);
        // `openThread` asks this first so the first open still restores cached session fields.
        expect(rt.hasUnopenedThreadPrefetch('dev-1::s1')).toBe(true);
        // The synchronous peek is what `openThread` uses to skip the loading state.
        expect(firstContent(rt, 'dev-1::s1')).toBe('cached dev-1::s1');
        expect(rt.hasUnopenedThreadPrefetch('dev-1::s1')).toBe(false);

        // Already in memory: no further read of any kind.
        expect(await rt.prefetchThreadMessages('dev-1::s1')).toBe(true);
        expect(localRead).toHaveBeenCalledTimes(1);

        // Nothing cached locally: stays a miss instead of falling back to the device.
        expect(await rt.prefetchThreadMessages('dev-1::never-cached')).toBe(false);
        expect(rt.peekCachedThreadMessages('dev-1::never-cached')).toBeNull();

        expect(invoke).not.toHaveBeenCalled();
        expect(subscribe).not.toHaveBeenCalled();
        expect(hubRpc).not.toHaveBeenCalled();
        rt.dispose();
      });

      it('merges concurrent prefetches of one thread, reads at most two transcripts at a time, and drops the oldest waiting intent on overflow', async () => {
        const { rt } = await bootRuntime();
        const gate = gateLocalReads(rt);
        const keys = Array.from({ length: 9 }, (_, i) => `dev-1::t${i + 1}`);

        const sameThread = [0, 1, 2].map(() => rt.prefetchThreadMessages(keys[0]!));
        const others = keys.slice(1).map((key) => rt.prefetchThreadMessages(key));

        expect(gate.started).toEqual(['dev-1::t1', 'dev-1::t2']);
        // Two reading, seven waiting against a queue of six: the oldest waiting intent (t3) is dropped.
        expect(await others[1]).toBe(false);

        let released = 0;
        while (gate.pending.length > 0) {
          expect(gate.pending.length).toBeLessThanOrEqual(2);
          const next = gate.pending[0]!.threadKey;
          gate.release(next);
          released += 1;
          expect(await rt.prefetchThreadMessages(next)).toBe(true);
          expect(gate.started.length - released).toBeLessThanOrEqual(2);
        }

        expect(await Promise.all(sameThread)).toEqual([true, true, true]);
        expect(gate.started).toEqual(keys.filter((key) => key !== 'dev-1::t3'));
        expect(rt.peekCachedThreadMessages('dev-1::t3')).toBeNull();
        rt.dispose();
      });

      it('lets an open join the prefetch read already in flight, and reads again when that read was discarded', async () => {
        const { rt } = await bootRuntime();
        const touch = vi.spyOn(rt.localCache, 'touchThreadAccess').mockResolvedValue(true);
        const gate = gateLocalReads(rt);

        const prefetch = rt.prefetchThreadMessages('dev-1::s1');
        const open = rt.getCachedThreadMessages('dev-1::s1');
        expect(gate.started).toEqual(['dev-1::s1']);
        gate.release('dev-1::s1');
        expect(((await open)?.messages as Array<{ content: string }>)[0]?.content).toBe('cached dev-1::s1');
        expect(await prefetch).toBe(true);
        // Opening is real use even though the read itself was speculative.
        expect(touch).toHaveBeenCalledWith(SCOPE, 'dev-1::s1');

        // A push for the thread lands while the prefetch read is in flight: that read is discarded,
        // but the open that joined it still gets its own read instead of an empty conversation.
        const emitCtrlEvent = (rt.controller.state as unknown as { emit: (ev: unknown) => void }).emit.bind(
          rt.controller,
        );
        const prefetchBusy = rt.prefetchThreadMessages('dev-1::s2');
        const openBusy = rt.getCachedThreadMessages('dev-1::s2');
        emitCtrlEvent({
          type: 'remote-push',
          data: {
            deviceId: 'dev-1',
            channel: 'local-db:sessions:activity',
            payload: { sessionId: 's2', phase: 'running' },
          },
        });
        gate.release('dev-1::s2');
        expect(await prefetchBusy).toBe(false);
        expect(gate.started).toEqual(['dev-1::s1', 'dev-1::s2', 'dev-1::s2']);
        gate.release('dev-1::s2');
        expect(((await openBusy)?.messages as Array<{ content: string }>)[0]?.content).toBe('cached dev-1::s2');

        // The other direction: a thread opened while its prefetch still waits for a slot is read once.
        const slotA = rt.prefetchThreadMessages('dev-1::a');
        void rt.prefetchThreadMessages('dev-1::b');
        const waiting = rt.prefetchThreadMessages('dev-1::c');
        const openWaiting = rt.getCachedThreadMessages('dev-1::c');
        gate.release('dev-1::a');
        await slotA;
        expect(gate.started.filter((key) => key === 'dev-1::c')).toHaveLength(1);
        gate.release('dev-1::c');
        expect(await openWaiting).not.toBeNull();
        expect(await waiting).toBe(true);

        // Nothing cached for the thread: the open that joined the prefetch read does not read again.
        const prefetchMiss = rt.prefetchThreadMessages('dev-1::uncached');
        const openMiss = rt.getCachedThreadMessages('dev-1::uncached');
        gate.release('dev-1::uncached', null);
        expect(await openMiss).toBeNull();
        expect(await prefetchMiss).toBe(false);
        expect(gate.started.filter((key) => key === 'dev-1::uncached')).toHaveLength(1);

        // Same when the open has already finished by the time a slot frees up.
        const slotD = rt.prefetchThreadMessages('dev-1::d');
        const waitingDone = rt.prefetchThreadMessages('dev-1::e');
        const openDone = rt.getCachedThreadMessages('dev-1::e');
        gate.release('dev-1::e');
        expect(await openDone).not.toBeNull();
        gate.release('dev-1::d');
        await slotD;
        expect(await waitingDone).toBe(true);
        expect(gate.started.filter((key) => key === 'dev-1::e')).toHaveLength(1);
        rt.dispose();
      });

      it('keeps never-opened prefetches within their slots and never spends one on a transcript that was opened', async () => {
        const keys = Array.from({ length: 11 }, (_, i) => `dev-1::t${i + 1}`);
        const { rt } = await bootRuntime(keys);

        for (const key of keys.slice(0, 10)) {
          expect(await rt.prefetchThreadMessages(key)).toBe(true);
        }
        // Eight slots for guesses: the two oldest of the ten were evicted.
        expect(rt.peekCachedThreadMessages('dev-1::t1')).toBeNull();
        expect(rt.peekCachedThreadMessages('dev-1::t2')).toBeNull();
        // Opening t3 makes it a real entry, which later prefetches must not push out.
        expect(rt.peekCachedThreadMessages('dev-1::t3')).not.toBeNull();

        expect(await rt.prefetchThreadMessages('dev-1::t11')).toBe(true);
        expect(await rt.prefetchThreadMessages('dev-1::t1')).toBe(true);
        expect(rt.peekCachedThreadMessages('dev-1::t3')).not.toBeNull();
        expect(rt.peekCachedThreadMessages('dev-1::t4')).toBeNull();
        expect(rt.peekCachedThreadMessages('dev-1::t5')).not.toBeNull();
        rt.dispose();
      });

      it('never evicts a transcript the user opened to make room for a prefetch', async () => {
        const { rt } = await bootRuntime();
        // Every thread has a local transcript; the persistent cache holds fewer than this test opens.
        vi.spyOn(rt.localCache, 'getThreadMessages').mockImplementation(async (_scope, threadKey) =>
          cachedEntry(threadKey),
        );
        vi.spyOn(rt.localCache, 'touchThreadAccess').mockResolvedValue(true);
        for (let i = 1; i <= 39; i += 1) {
          expect(await rt.getCachedThreadMessages(`dev-1::o${i}`)).not.toBeNull();
        }

        // 39 opened + 1 guess fills the 40 slots; the next guess replaces the guess, not o1.
        expect(await rt.prefetchThreadMessages('dev-1::g1')).toBe(true);
        expect(await rt.prefetchThreadMessages('dev-1::g2')).toBe(true);
        expect(rt.hasUnopenedThreadPrefetch('dev-1::g1')).toBe(false);
        expect(rt.peekCachedThreadMessages('dev-1::o1')).not.toBeNull();

        // All 40 slots hold opened transcripts: a prefetch is skipped rather than evicting one.
        expect(rt.peekCachedThreadMessages('dev-1::g2')).not.toBeNull();
        expect(await rt.prefetchThreadMessages('dev-1::g3')).toBe(false);
        expect(rt.peekCachedThreadMessages('dev-1::g3')).toBeNull();
        expect(rt.peekCachedThreadMessages('dev-1::o2')).not.toBeNull();
        rt.dispose();
      });

      it('discards reads and waiting intents across sign-out and never serves another account', async () => {
        const keys = Array.from({ length: 5 }, (_, i) => `dev-1::t${i + 1}`);
        const seeded = await bootRuntime(keys);
        seeded.rt.dispose();

        // The next account to sign in on this browser profile finds nothing to warm.
        const rtOther = stubAuthedRuntime(seeded.sharedIdb, { userId: 'user-b', region: 'cn' });
        await rtOther.bootstrap();
        expect(await rtOther.prefetchThreadMessages('dev-1::t1')).toBe(false);
        expect(rtOther.peekCachedThreadMessages('dev-1::t1')).toBeNull();
        rtOther.dispose();

        const rt = stubAuthedRuntime(seeded.sharedIdb, { userId: 'user-a', region: 'cn' });
        await rt.bootstrap();
        const gate = gateLocalReads(rt);
        const prefetches = keys.map((key) => rt.prefetchThreadMessages(key));
        expect(gate.started).toEqual(['dev-1::t1', 'dev-1::t2']);
        const openBeforeSignOut = rt.getCachedThreadMessages('dev-1::t1');

        await rt.logout();
        // Waiting intents end at once and are never read.
        expect(await Promise.all(prefetches.slice(2))).toEqual([false, false, false]);

        // The reads that were already running return the signed-out account's data: drop it.
        gate.release('dev-1::t1');
        gate.release('dev-1::t2');
        expect(await Promise.all(prefetches.slice(0, 2))).toEqual([false, false]);
        // An open that was waiting on one of those reads ends empty instead of reading again
        // under whichever account is active by then.
        expect(await openBeforeSignOut).toBeNull();
        expect(gate.started).toEqual(['dev-1::t1', 'dev-1::t2']);
        for (const key of keys) {
          expect(rt.peekCachedThreadMessages(key)).toBeNull();
        }
        rt.dispose();
      });

      it('never replaces fresher live messages with a prefetch read that resolves late', async () => {
        const { rt, invoke } = await bootRuntime();
        invoke.mockImplementation(async (_deviceId, channel) => {
          if (channel === 'local-db:messages:list') {
            return [{ id: 'm-fresh', role: 'assistant', content: 'Fresh live answer', createdAt: 9_000 }];
          }
          if (channel === 'local-db:sessions:get') return { id: 's1', status: 'active' };
          if (channel === 'maker:get-pending-interactions') return [];
          if (channel === 'maker:session-in-turn') return false;
          return null;
        });
        const gate = gateLocalReads(rt);

        const prefetch = rt.prefetchThreadMessages('dev-1::s1');
        await rt.getThreadMessages('dev-1::s1');
        gate.release('dev-1::s1', cachedEntry('dev-1::s1', 'Stale IndexedDB answer'));

        // The thread is warm, from the live fetch rather than from the late local read.
        expect(await prefetch).toBe(true);
        expect(firstContent(rt, 'dev-1::s1')).toBe('Fresh live answer');

        // A full live read of a prefetched thread makes it a real entry, not a guess.
        const guess = rt.prefetchThreadMessages('dev-1::s2');
        gate.release('dev-1::s2');
        expect(await guess).toBe(true);
        expect(rt.hasUnopenedThreadPrefetch('dev-1::s2')).toBe(true);
        await rt.getThreadMessages('dev-1::s2');
        expect(rt.hasUnopenedThreadPrefetch('dev-1::s2')).toBe(false);
        rt.dispose();
      });

      it('warms the most recently active threads at idle after the cached list hydrates, only in a visible tab and only for the current account', async () => {
        const sharedIdb = createSharedInMemoryIdb();
        const sessions = Array.from({ length: 6 }, (_, i) => ({
          id: `s${i + 1}`,
          title: `Thread ${i + 1}`,
          updatedAt: (i + 1) * 1_000,
          createdAt: 500,
        }));
        const rtSeed = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        vi.spyOn(rtSeed.controller, 'listDevices').mockResolvedValue([runner]);
        vi.spyOn(rtSeed.controller, 'ensureLink').mockResolvedValue({} as never);
        vi.spyOn(rtSeed.controller, 'subscribe').mockResolvedValue(undefined);
        vi.spyOn(rtSeed.controller, 'invoke').mockImplementation(async (_deviceId, channel) =>
          channel === 'local-db:sessions:list' ? sessions : [],
        );
        await rtSeed.bootstrap();
        await rtSeed.listThreads('active');
        for (const session of sessions) {
          await rtSeed.localCache.putThreadMessages(SCOPE, `dev-1::${session.id}`, transcript(`dev-1::${session.id}`));
        }
        await rtSeed.flushCache();
        rtSeed.dispose();

        const idleCallbacks: Array<() => void> = [];
        vi.stubGlobal('requestIdleCallback', (cb: () => void) => idleCallbacks.push(cb));
        vi.stubGlobal('cancelIdleCallback', vi.fn());

        // A tab restored in the background has nobody about to switch threads.
        const rtHidden = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        const hiddenRead = vi.spyOn(rtHidden.localCache, 'getThreadMessages');
        await rtHidden.bootstrap();
        expect(idleCallbacks).toHaveLength(1);
        vi.stubGlobal('document', { visibilityState: 'hidden' });
        idleCallbacks.shift()!();
        vi.stubGlobal('document', undefined);
        expect(hiddenRead).not.toHaveBeenCalled();
        rtHidden.dispose();

        const rt = stubAuthedRuntime(sharedIdb, { userId: 'user-a', region: 'cn' });
        const invoke = vi.spyOn(rt.controller, 'invoke').mockResolvedValue(null);
        const localRead = vi.spyOn(rt.localCache, 'getThreadMessages');
        await rt.bootstrap();
        // Nothing is read until the browser is idle.
        expect(idleCallbacks).toHaveLength(1);
        expect(localRead).not.toHaveBeenCalled();

        idleCallbacks[0]!();
        const recent = ['dev-1::s6', 'dev-1::s5', 'dev-1::s4', 'dev-1::s3'];
        expect(await Promise.all(recent.map((key) => rt.prefetchThreadMessages(key)))).toEqual([
          true,
          true,
          true,
          true,
        ]);
        expect(localRead.mock.calls.map((call) => call[1])).toEqual(recent);
        expect(invoke).not.toHaveBeenCalled();
        expect(rt.peekCachedThreadMessages('dev-1::s6')).not.toBeNull();
        expect(rt.peekCachedThreadMessages('dev-1::s2')).toBeNull();

        // A warm-up scheduled before sign-out must not read for the account that left.
        await rt.logout();
        localRead.mockClear();
        idleCallbacks[0]!();
        expect(localRead).not.toHaveBeenCalled();
        rt.dispose();
      });

      it('drops never-opened prefetches and reads still in flight when the tab becomes leader, keeping what the user opened', async () => {
        const { rt } = await bootRuntime(['dev-1::guessed', 'dev-1::opened']);
        expect(await rt.prefetchThreadMessages('dev-1::guessed')).toBe(true);
        expect(await rt.prefetchThreadMessages('dev-1::opened')).toBe(true);
        expect(rt.peekCachedThreadMessages('dev-1::opened')).not.toBeNull();
        const gate = gateLocalReads(rt);
        const late = rt.prefetchThreadMessages('dev-1::late');

        // As a follower this tab could not see what the previous leader persisted after these
        // reads, and a leader writes what it holds back to IndexedDB.
        await (rt.state as unknown as { handlePromotedToLeader: () => Promise<void> }).handlePromotedToLeader();

        expect(rt.peekCachedThreadMessages('dev-1::guessed')).toBeNull();
        expect(rt.peekCachedThreadMessages('dev-1::opened')).not.toBeNull();
        gate.release('dev-1::late');
        expect(await late).toBe(false);
        expect(rt.peekCachedThreadMessages('dev-1::late')).toBeNull();
        rt.dispose();
      });

      it.each([
        ['local-db:messages:deleted', { sessionId: 's1', messageIds: ['m-s1'] }],
        ['local-db:sessions:patched', { sessionId: 's1', patch: { clearedAt: 5_000 } }],
      ])(
        'drops a prefetched or still-loading transcript when a follower hears %s for it',
        async (channel, payload) => {
          const { rt } = await bootRuntime(['dev-1::s1']);
          const hearFromLeader = () =>
            (rt.state as unknown as { handleRemoteHubEvent: (ev: unknown) => void }).handleRemoteHubEvent({
              type: 'remote-push',
              data: { deviceId: 'dev-1', channel, payload },
            });

          // Only the leader applies the removal (to IndexedDB); the follower's copy predates it.
          // A new message arriving first patches that copy in the background, which is not an open.
          expect(await rt.prefetchThreadMessages('dev-1::s1')).toBe(true);
          (rt.state as unknown as { handleRemoteHubEvent: (ev: unknown) => void }).handleRemoteHubEvent({
            type: 'remote-push',
            data: {
              deviceId: 'dev-1',
              channel: 'local-db:messages:created',
              payload: { sessionId: 's1', message: { id: 'm-new', role: 'user', content: 'new', createdAt: 2_000 } },
            },
          });
          expect(rt.hasUnopenedThreadPrefetch('dev-1::s1')).toBe(true);
          hearFromLeader();
          expect(rt.peekCachedThreadMessages('dev-1::s1')).toBeNull();

          const gate = gateLocalReads(rt);
          const loading = rt.prefetchThreadMessages('dev-1::s1');
          hearFromLeader();
          gate.release('dev-1::s1');
          expect(await loading).toBe(false);
          expect(rt.peekCachedThreadMessages('dev-1::s1')).toBeNull();
          rt.dispose();
        },
      );
    });
  });

  // Basis: Nara `/` slash command suggest must align with Desktop's remote device-link routing
  // (`apps/desktop/src/renderer/__tests__/slashCommandsDeviceId.test.ts`): built-in engines fetch
  // both `maker:list-agent-commands` and `maker:list-agent-skills`, plugin engines skip built-in
  // commands and query `acp` skills only when running on the target runner, and SSH remote threads
  // skip host skill scanning and disable managed Pi package preview.
  // Coverage gap: No Nara runtime test previously verified `listSlashCommands` IPC routing.
  // Minimal failing input: Calling `listSlashCommands` for an SSH thread invokes `maker:list-agent-skills`
  // or omits `allowManagedPiPackagePreview: false`.
  // Tier: unit.
  describe('listSlashCommands device-link routing', () => {
    it('routes built-in, plugin-engine, and SSH remote slash command queries identically to Desktop', async () => {
      const rt = new BrowserNaraRuntime();
      const invoke = vi.spyOn(rt.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'maker:list-agent-commands') {
          return args?.[0] === 'pi'
            ? {
                success: true,
                commands: [{ kind: 'agent-builtin', name: 'pi-ext', description: 'Pi extension' }],
                runtimeStatus: 'pending',
              }
            : {
                success: true,
                commands: [{ kind: 'agent-builtin', name: 'compact', description: 'Compact' }],
              };
        }
        if (channel === 'maker:list-agent-skills') {
          return {
            success: true,
            skills: [
              {
                kind: 'agent-skill',
                name: 'learn',
                source: 'skill',
                builtIn: true,
                runtimeCommandName: 'cindy:learn',
              },
            ],
          };
        }
        return { success: false };
      });

      // 1. Built-in Pi thread queries both channels and returns piRuntimeStatus
      const piRes = await rt.listSlashCommands({
        executorId: 'dev-1',
        agentKind: 'pi',
        workingDir: '/repo',
        sessionId: 'sess-1',
        forceReload: true,
      });
      expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-commands', [
        'pi',
        { sessionId: 'sess-1', allowManagedPiPackagePreview: true },
      ]);
      expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-skills', [
        'pi',
        { workingDir: '/repo', forceReload: true, sessionId: 'sess-1' },
      ]);
      expect(piRes.piRuntimeStatus).toBe('pending');
      expect(piRes.commands.map((c) => c.name)).toEqual(['learn', 'pi-ext']);

      // 2. Plugin engine on same runner skips built-in commands and queries `acp` skills
      invoke.mockClear();
      const acpLocalRes = await rt.listSlashCommands({
        executorId: 'dev-1',
        agentKind: 'acp',
        workingDir: '/repo',
        pluginEngineActive: true,
        agentDeviceId: 'dev-1',
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-skills', [
        'acp',
        { workingDir: '/repo' },
      ]);
      expect(acpLocalRes.commands.map((c) => c.name)).toEqual(['learn']);

      // 3. Plugin engine hosted on a different computer skips both commands and skills
      invoke.mockClear();
      const acpRemoteRes = await rt.listSlashCommands({
        executorId: 'dev-1',
        agentKind: 'acp',
        pluginEngineActive: true,
        agentDeviceId: 'dev-2',
      });
      expect(invoke).not.toHaveBeenCalled();
      expect(acpRemoteRes.commands).toEqual([]);

      // 4. SSH remote thread skips skill scan and disables managed Pi package preview
      invoke.mockClear();
      await rt.listSlashCommands({
        executorId: 'dev-1',
        agentKind: 'pi',
        remoteHostId: 'ssh-prod',
      });
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:list-agent-commands', [
        'pi',
        { allowManagedPiPackagePreview: false },
      ]);

      rt.dispose();
    });

    // Basis: production 2026-12-02T01:58Z (Chrome macOS, reason: tab:leader): promoting a standby
    // tab emitted `tab-leadership: leader` while App still held the old leader's mirrored
    // `status: online`, triggering an immediate `tab:leader` sync against a stopped controller
    // that failed with SYNC_NOT_CONNECTED.
    // Coverage gap: prior leader-promotion tests invoked `handlePromotedToLeader()` directly and
    // did not verify event ordering in `tabLeader.onChange`.
    // Minimal failing input: standby tab after bootstrap receives mirrored `online` status and is
    // promoted to `leader` via `tabLeader`.
    // Tier: unit.
    it('emits local controller status before tab-leadership on standby-to-leader promotion', () => {
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        hasCompletedInitialBootstrap: boolean;
        tabLeader: {
          listeners: Set<(state: 'leader' | 'standby') => void>;
        };
        handlePromotedToLeader: () => Promise<void>;
      };
      intern.hasCompletedInitialBootstrap = true;
      const promoteSpy = vi.spyOn(intern, 'handlePromotedToLeader').mockResolvedValue(undefined);

      const seen: Array<{ type: string; status?: string; leadership?: string }> = [];
      const unsub = rt.onEvent((ev) => {
        if (ev.type === 'status') {
          seen.push({ type: 'status', status: ev.data.status });
        } else if (ev.type === 'tab-leadership') {
          seen.push({ type: 'tab-leadership', leadership: ev.data });
        }
      });

      for (const listener of intern.tabLeader.listeners) {
        listener('leader');
      }

      expect(seen).toEqual([
        { type: 'status', status: 'stopped' },
        { type: 'tab-leadership', leadership: 'leader' },
      ]);
      expect(promoteSpy).toHaveBeenCalledTimes(1);

      unsub();
      promoteSpy.mockRestore();
      rt.dispose();
    });

    // Test value:
    // - Production entry & observable result: `BrowserNaraRuntime.setThreadPermissionMode`.
    // - Rule basis: Changing permission mode mid-session invokes `maker:set-permission-mode` on the runner, updates local cached thread/session permission state when the host did not emit an inline patch, and emits `threads-changed`.
    // - Coverage gap: `setThreadPermissionMode` was newly added and had no runtime invoke/cache test.
    // - Minimal failing input: Calling `setThreadPermissionMode('dev-1::s-perm', 'bypassPermissions')` without invoking `maker:set-permission-mode` or leaving stale `permissionMode` in cached thread messages.
    // - Tier: unit
    it('invokes maker:set-permission-mode and updates cached thread permissionMode', async () => {
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        controller: { invoke: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown> };
        threadMessagesMemCache: Map<string, { session: Record<string, unknown>; messages: unknown[] }>;
        recordSessionModelFields: (
          threadId: string,
          patch: Record<string, unknown>,
          opts?: { fromHost?: boolean },
        ) => void;
      };
      const invokeSpy = vi.spyOn(intern.controller, 'invoke').mockImplementation(async () => {
        // Simulate an unrelated model/effort patch arriving before the permission RPC returns.
        intern.recordSessionModelFields(
          'dev-1::s-perm',
          { model: 'claude-sonnet', effort: 'high' },
          { fromHost: true },
        );
        return { ok: true };
      });
      const changedReasons: string[] = [];
      const unsub = rt.onEvent((ev) => {
        if (ev.type === 'threads-changed') changedReasons.push(ev.data.reason);
      });

      intern.threadMessagesMemCache.set('dev-1::s-perm', {
        session: { id: 's-perm', permissionMode: 'ask' },
        messages: [],
      });

      const res = await rt.setThreadPermissionMode('dev-1::s-perm', 'bypassPermissions');
      expect(res.hostPatchedDuringSwitch).toBe(false);
      expect(invokeSpy).toHaveBeenCalledWith('dev-1', 'maker:set-permission-mode', [
        's-perm',
        'bypassPermissions',
      ]);
      expect(intern.threadMessagesMemCache.get('dev-1::s-perm')?.session.permissionMode).toBe(
        'bypassPermissions',
      );
      expect(changedReasons).toContain('set-permission-mode');

      unsub();
      rt.dispose();
    });

    it('includes authoritativeRoute when a host patch updates the model during switchThreadModel', async () => {
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        controller: { invoke: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown> };
        threadMessagesMemCache: Map<string, { session: Record<string, unknown>; messages: unknown[] }>;
        recordSessionModelFields: (
          threadId: string,
          patch: Record<string, unknown>,
          opts?: { fromHost?: boolean },
        ) => void;
      };
      intern.threadMessagesMemCache.set('dev-1::s-auth-route', {
        session: {
          id: 's-auth-route',
          agentKind: 'codex',
          model: 'gpt-5.4',
          providerId: 'openai',
        },
        messages: [],
      });
      vi.spyOn(intern.controller, 'invoke').mockImplementation(async () => {
        intern.recordSessionModelFields(
          'dev-1::s-auth-route',
          {
            agentKind: 'codex',
            model: 'gpt-5.3-codex',
            providerId: 'openai',
            agentDeviceId: null,
          },
          { fromHost: true },
        );
        return { deferred: false };
      });

      const res = await rt.switchThreadModel('dev-1::s-auth-route', {
        targetAgentKind: 'codex',
        model: 'gpt-5.3-codex',
        providerId: 'openai',
      });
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

      rt.dispose();
    });

    it('does not misclassify stale read field-version sync during switchThreadModel as a host route patch', async () => {
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        controller: { invoke: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown> };
        threadMessagesMemCache: Map<string, { session: Record<string, unknown>; messages: unknown[] }>;
        sessionModelMutationSeq: Map<string, number>;
        sessionModelFieldVersions: Map<string, Map<string, { version: number; value: unknown }>>;
        recordSessionModelFields: (
          threadId: string,
          patch: Record<string, unknown>,
          opts?: { fromHost?: boolean },
        ) => void;
        syncSessionModelFieldsFromRead: (
          threadId: string,
          snapshot: Record<string, unknown> | null,
          startModelMutationSeq: number,
        ) => void;
      };
      const threadId = 'dev-1::s-stale-read';
      intern.threadMessagesMemCache.set(threadId, {
        session: {
          id: 's-stale-read',
          agentKind: 'cc',
          model: 'claude-sonnet-5',
          providerId: 'anthropic',
          permissionMode: 'ask',
        },
        messages: [],
      });
      intern.recordSessionModelFields(
        threadId,
        { agentKind: 'cc', model: 'claude-sonnet-5', providerId: 'anthropic' },
        { fromHost: true },
      );
      intern.recordSessionModelFields(
        threadId,
        { permissionMode: 'bypassPermissions' },
        { fromHost: true },
      );
      expect(intern.sessionModelFieldVersions.get(threadId)?.get('model')?.version).toBe(1);
      expect(intern.sessionModelFieldVersions.get(threadId)?.get('permissionMode')?.version).toBe(2);
      const readStartSeq = intern.sessionModelMutationSeq.get(threadId) ?? 0;
      expect(readStartSeq).toBe(2);

      let modelVersionDuringSwitch = 0;
      vi.spyOn(intern.controller, 'invoke').mockImplementation(async () => {
        intern.syncSessionModelFieldsFromRead(
          threadId,
          {
            agentKind: 'cc',
            model: 'claude-sonnet-5',
            providerId: 'anthropic',
            permissionMode: 'bypassPermissions',
          },
          readStartSeq,
        );
        modelVersionDuringSwitch =
          intern.sessionModelFieldVersions.get(threadId)?.get('model')?.version ?? 0;
        return { deferred: false };
      });

      const res = await rt.switchThreadModel(threadId, {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
      });
      expect(modelVersionDuringSwitch).toBe(2);
      expect(res).toEqual({
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      });
      expect(res.authoritativeRoute).toBeUndefined();
      expect(intern.threadMessagesMemCache.get(threadId)?.session.model).toBe('claude-opus-5-5');
      expect(intern.sessionModelFieldVersions.get(threadId)?.get('model')?.value).toBe(
        'claude-opus-5-5',
      );

      rt.dispose();
    });

    it('preserves newer host effort and fastMode updates when committing a model switch locally', async () => {
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        controller: { invoke: (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown> };
        threadMessagesMemCache: Map<string, { session: Record<string, unknown>; messages: unknown[] }>;
        sessionModelFieldVersions: Map<string, Map<string, { version: number; value: unknown }>>;
        recordSessionModelFields: (
          threadId: string,
          patch: Record<string, unknown>,
          opts?: { fromHost?: boolean },
        ) => void;
      };
      const threadId = 'dev-1::s-host-options';
      intern.threadMessagesMemCache.set(threadId, {
        session: {
          id: 's-host-options',
          agentKind: 'cc',
          model: 'claude-sonnet-5',
          providerId: 'anthropic',
          effort: 'medium',
          fastMode: false,
        },
        messages: [],
      });
      vi.spyOn(intern.controller, 'invoke').mockImplementation(async () => {
        intern.recordSessionModelFields(
          threadId,
          { effort: 'high', fastMode: true },
          { fromHost: true },
        );
        const cached = intern.threadMessagesMemCache.get(threadId);
        if (cached) {
          cached.session = { ...cached.session, effort: 'high', fastMode: true };
        }
        return { deferred: false };
      });

      const res = await rt.switchThreadModel(threadId, {
        targetAgentKind: 'claude-code',
        model: 'claude-opus-5-5',
        providerId: 'anthropic',
        effort: 'medium',
        fastMode: false,
      });
      expect(res).toEqual({
        deferred: false,
        hostPatchedDuringSwitch: false,
        kind: 'set-model',
        intent: null,
      });
      expect(res.authoritativeRoute).toBeUndefined();
      expect(intern.threadMessagesMemCache.get(threadId)?.session).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'high',
        fastMode: true,
      });
      expect(intern.sessionModelFieldVersions.get(threadId)?.get('effort')?.value).toBe('high');
      expect(intern.sessionModelFieldVersions.get(threadId)?.get('fastMode')?.value).toBe(true);

      rt.dispose();
    });

    // Test value:
    // - Production entry & observable result: `BrowserNaraRuntime.logout()` and single-tab definitive session rejection (401/403 refresh failure) purge account-scoped saved project filters while keeping browser-wide filter preferences intact.
    // - Rule basis: Account-scoped data isolation on sign-out (`docs/dev-rules/engineering-conventions.md` §8.4).
    // - Coverage gap: Existing logout tests verified IndexedDB/draft cleanup but did not verify saved sidebar project filters are removed across both explicit logout and rejected refresh flows.
    // - Minimal failing input: Saving a project filter under `cn:u1:org-1`, then running `logout()` or triggering an unauthenticated auth transition with no persisted session.
    // - Tier: unit
    it('purges account-scoped project filters on explicit logout and single-tab definitive session rejection', async () => {
      const scopeA = 'cn:u1:org-1';
      const scopeB = 'cn:u2:org-2';
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        activeScope: string | null;
        auth: {
          logout: () => Promise<void>;
          hasPersistedSession: () => boolean;
          clearLocalSession: () => boolean;
          listeners: Set<(state: AuthState) => void>;
        };
      };
      vi.spyOn(intern.auth, 'logout').mockResolvedValue(undefined);
      vi.spyOn(intern.auth, 'hasPersistedSession').mockReturnValue(false);

      // 1. Explicit logout purges Account A's project filter and model name cache without erasing global prefs or Account B.
      intern.activeScope = 'cn:u1';
      const sampleMeta = {
        deviceId: 'dev-1',
        workdirs: [],
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [
          {
            id: 'anthropic',
            name: 'Anthropic',
            kind: 'builtin',
            connected: true,
            agents: ['claude-code'],
            models: {
              'claude-code': [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', group: 'anthropic' }],
            },
          },
        ],
      };
      recordRunnerMetaModelNames(scopeA, sampleMeta as never);
      recordRunnerMetaModelNames(scopeB, sampleMeta as never);
      saveThreadFilters(
        { timeRange: '24h', project: 'secret-repo', waitingOn: 'user', groupByProject: false },
        scopeA,
      );
      saveThreadFilters(
        { timeRange: '24h', project: 'other-repo', waitingOn: 'user', groupByProject: false },
        scopeB,
      );

      await rt.logout();
      expect(localStorage.getItem(threadProjectFilterStorageKey(scopeA)!)).toBeNull();
      expect(localStorage.getItem(modelNameCacheStorageKey(scopeA)!)).toBeNull();
      expect(
        resolveCachedModelDisplay(
          scopeB,
          {
            agentKind: 'claude-code',
            model: 'claude-opus-5-5',
            providerId: 'anthropic',
          },
          { executorId: 'dev-1' },
        ),
      ).toEqual({ displayName: 'Claude Opus 5.5', iconKind: 'anthropic' });
      expect(loadThreadFilters(scopeA)).toEqual({
        timeRange: '24h',
        project: 'all',
        waitingOn: 'user',
        groupByProject: false,
      });
      expect(loadThreadFilters(scopeB).project).toBe('other-repo');

      // 2. Single-tab definitive session rejection (auth listener emits unauthenticated with no persisted session)
      // also purges Account A's project filter.
      intern.activeScope = 'cn:u1';
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, project: 'rejected-session-repo' }, scopeA);
      expect(loadThreadFilters(scopeA).project).toBe('rejected-session-repo');

      for (const listener of intern.auth.listeners) {
        listener({ authenticated: false, region: 'cn', user: null });
      }
      expect(localStorage.getItem(threadProjectFilterStorageKey(scopeA)!)).toBeNull();
      expect(loadThreadFilters(scopeA).project).toBe('all');

      // 3. Cross-tab cache invalidation purges pre-logout project filters even when activeScope is already null,
      //    and preserves filters saved at the post-logout generation even if a late invalidation arrives on a suspended tab.
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, project: 'stale-follower-repo' }, scopeA);
      const localCache = (
        rt.state as unknown as {
          localCache: {
            clearScope: (scope: string) => Promise<void>;
            invalidationListeners?: Set<(scope: string | null) => void>;
          };
        }
      ).localCache;
      await localCache.clearScope('cn:u1');
      expect(intern.activeScope).toBeNull();
      for (const cb of localCache.invalidationListeners ?? []) {
        cb('cn:u1');
      }
      expect(localStorage.getItem(threadProjectFilterStorageKey(scopeA)!)).toBeNull();

      // Re-login after logout saves a new project filter stamped with the post-logout generation;
      // a late invalidation arriving on a suspended tab (even with activeScope still 'cn:u1') must NOT delete it.
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, project: 'fresh-relogin-repo' }, scopeA);
      intern.activeScope = 'cn:u1';
      for (const cb of localCache.invalidationListeners ?? []) {
        cb('cn:u1');
      }
      expect(loadThreadFilters(scopeA).project).toBe('fresh-relogin-repo');

      // 4. During a slow logout: leader writes for the signing-out account are blocked, while a separate
      //    sibling tab signing back in and writing at the new generation is preserved when logout resolves.
      let onAuthLogoutEntered!: () => void;
      const authLogoutEntered = new Promise<void>((resolve) => {
        onAuthLogoutEntered = resolve;
      });
      let finishServerLogout!: () => void;
      vi.spyOn(intern.auth, 'logout').mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishServerLogout = resolve;
            onAuthLogoutEntered();
          }),
      );
      intern.activeScope = 'cn:u1';
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, project: 'before-logout-repo' }, scopeA);
      const logoutPromise = rt.logout();
      await authLogoutEntered;
      // Leader tab clicking a project during slow logout is ignored.
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, project: 'leader-stale-click' }, scopeA);
      expect(localStorage.getItem(threadProjectFilterStorageKey(scopeA)!)).toBeNull();
      // Sibling tab (separate JS realm) signs back into Account A and saves a new project at the current generation.
      const invMap = JSON.parse(
        localStorage.getItem('nara_local_cache_invalidation_v1') ?? '{}',
      ) as Record<string, number>;
      localStorage.setItem(
        threadProjectFilterStorageKey(scopeA)!,
        JSON.stringify({
          v: 1,
          project: 'relogin-repo',
          scopeGen: invMap['cn:u1'] ?? 0,
          globalGen: invMap['*'] ?? 0,
        }),
      );
      finishServerLogout();
      await logoutPromise;
      expect(loadThreadFilters(scopeA).project).toBe('relogin-repo');

      // 5. Rejecting a dormant persisted session with 401 via restoreSession() purges its saved project filter.
      const authIntern = intern.auth as unknown as {
        region: 'cn' | 'global';
        deviceId: string;
        client: { refresh: () => Promise<unknown> };
        restoreSession: () => Promise<AuthState>;
      };
      authIntern.region = 'global';
      localStorage.setItem(
        'nara_auth_session_v1_global',
        JSON.stringify({
          version: 1,
          region: 'global',
          deviceId: authIntern.deviceId,
          refreshToken: 'rt-dormant',
          membership: {
            id: 'u-dormant',
            orgId: 'org-d',
            kind: 'personal',
            role: 'owner',
            displayName: 'Dormant',
          },
        }),
      );
      saveThreadFilters({ ...DEFAULT_THREAD_FILTERS, project: 'dormant-repo' }, 'global:u-dormant:org-d');
      vi.spyOn(authIntern.client, 'refresh').mockRejectedValueOnce(
        new AuthApiError('invalid_grant', 401, 'session expired'),
      );
      const restored = await authIntern.restoreSession();
      expect(restored.authenticated).toBe(false);
      expect(localStorage.getItem('nara_auth_session_v1_global')).toBeNull();
      expect(localStorage.getItem(threadProjectFilterStorageKey('global:u-dormant:org-d')!)).toBeNull();

      rt.dispose();
    });

    // Basis: Nara standby tabs mirror leader controller issues and forward `rejoinDevice()` to the
    // leader tab so multi-tab users see `device-removed` immediately and can trigger rejoin from any tab.
    // Coverage gap: prior tests did not cover `issue` event mirroring into `mirroredAppState` or
    // `rejoinDevice()` leader/standby dispatch.
    // Minimal failing input: deliver `{ type: 'issue', data: { kind: 'device-removed' } }` to a
    // standby runtime and call `rejoinDevice()` on both leader and standby roles.
    // Tier: unit
    it('mirrors controller issue events on standby tabs and routes rejoinDevice through leader RPC with scope checks', async () => {
      const rt = new BrowserNaraRuntime();
      const intern = rt.state as unknown as {
        mirroredAppState: ReturnType<BrowserNaraRuntime['getStateSnapshot']> | null;
        activeLeaderOps: number;
        tabLeader: {
          getState: () => 'leader' | 'standby';
          getLeaderTabId: () => string | null;
        };
        tabHub: {
          hasChannel: () => boolean;
          callRpc: (method: string, args: unknown[], opts?: unknown) => Promise<unknown>;
        };
        handleRemoteHubEvent: (ev: { type: string; data: unknown }) => void;
        handleHubRpc: (
          method: string,
          args: unknown[],
          ctx?: { signal?: AbortSignal },
        ) => Promise<unknown>;
        syncFromLeader: (reason: string) => Promise<unknown>;
      };
      vi.spyOn(rt.auth, 'getState').mockReturnValue({
        authenticated: true,
        region: 'cn',
        deviceId: rt.auth.deviceId,
        deviceName: rt.auth.deviceName,
        user: {
          id: 'user-a',
          orgId: 'org-a',
          kind: 'personal',
          role: 'owner',
          displayName: 'User A',
        },
        error: null,
      });

      // Leader delegates directly to controller.rejoinDevice() with verified scope (including via handleHubRpc)
      // and tracks the operation in `activeLeaderOps` so upgrade handoff waits for completion.
      let activeOpsDuringRejoin = 0;
      const ctrlRejoinSpy = vi
        .spyOn(rt.controller, 'rejoinDevice')
        .mockImplementationOnce(async () => {
          activeOpsDuringRejoin = intern.activeLeaderOps;
          return { agentNet: 'rejoined' };
        })
        .mockResolvedValueOnce({ agentNet: 'rejoined' });
      vi.spyOn(intern.tabLeader, 'getState').mockReturnValue('leader');
      const rpcAbort = new AbortController();
      await expect(rt.rejoinDevice()).resolves.toEqual({ agentNet: 'rejoined' });
      expect(activeOpsDuringRejoin).toBeGreaterThan(0);
      expect(intern.activeLeaderOps).toBe(0);
      await expect(
        intern.handleHubRpc('rejoinDevice', [{ region: 'cn', userId: 'user-a' }], {
          signal: rpcAbort.signal,
        }),
      ).resolves.toEqual({
        agentNet: 'rejoined',
      });
      expect(ctrlRejoinSpy).toHaveBeenCalledTimes(2);
      expect(ctrlRejoinSpy).toHaveBeenNthCalledWith(1, { region: 'cn', userId: 'user-a' }, undefined);
      expect(ctrlRejoinSpy).toHaveBeenNthCalledWith(
        2,
        { region: 'cn', userId: 'user-a' },
        { signal: rpcAbort.signal },
      );

      // Cross-account/region standby RPC is rejected before touching the controller
      await expect(
        intern.handleHubRpc('rejoinDevice', [{ region: 'cn', userId: 'user-other' }]),
      ).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
      await expect(
        intern.handleHubRpc('rejoinDevice', [{ region: 'global', userId: 'user-a' }]),
      ).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
      expect(ctrlRejoinSpy).toHaveBeenCalledTimes(2);

      // Standby mirrors `{ type: 'issue' }` into mirroredAppState and proxies rejoinDevice with initiating scope
      const hasChannelSpy = vi.spyOn(intern.tabHub, 'hasChannel').mockReturnValue(true);
      const hubInvokeSpy = vi
        .spyOn(intern.tabHub, 'callRpc')
        .mockResolvedValueOnce({ agentNet: 'unavailable' })
        .mockResolvedValueOnce({ agentNet: 'requires-approval' });
      vi.spyOn(intern.tabLeader, 'getState').mockReturnValue('standby');
      intern.mirroredAppState = rt.getStateSnapshot();

      const observed: Array<{ type: string; data: unknown }> = [];
      const off = rt.onEvent((ev) => observed.push(ev));
      intern.handleRemoteHubEvent({
        type: 'issue',
        data: { kind: 'device-removed', detail: 'missing-from-device-list' },
      });
      expect(rt.getStateSnapshot().controller.issue).toEqual({
        kind: 'device-removed',
        detail: 'missing-from-device-list',
      });
      expect(observed.at(-1)).toEqual({
        type: 'issue',
        data: { kind: 'device-removed', detail: 'missing-from-device-list' },
      });

      intern.handleRemoteHubEvent({ type: 'issue', data: null });
      expect(rt.getStateSnapshot().controller.issue).toBeNull();
      off();

      await expect(rt.rejoinDevice()).resolves.toEqual({ agentNet: 'unavailable' });
      expect(hubInvokeSpy).toHaveBeenCalledWith(
        'rejoinDevice',
        [{ region: 'cn', userId: 'user-a' }],
        { timeoutMs: 109_000 },
      );
      await expect(rt.rejoinDevice()).resolves.toEqual({ agentNet: 'requires-approval' });

      // If `device-removed` arrives while `syncFromLeader()` is in flight (before a mirror exists),
      // `applyFullSyncState()` reconciles the newer issue instead of overwriting it with null.
      vi.spyOn(intern.tabLeader, 'getLeaderTabId').mockReturnValue('leader-tab-1');
      intern.mirroredAppState = null;
      const baseState = rt.getStateSnapshot();
      let resolveFullSync!: (payload: unknown) => void;
      hubInvokeSpy.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFullSync = resolve;
          }),
      );
      const syncPromise = intern.syncFromLeader('test');
      intern.handleRemoteHubEvent({
        type: 'issue',
        data: { kind: 'device-removed', detail: 'agent-net-revoked' },
      });
      resolveFullSync({
        state: {
          ...baseState,
          controller: { ...baseState.controller, status: 'online', issue: null },
        },
        liveSnapshots: [],
        deviceConfigs: [],
        pendingCreations: {},
        cachedRunners: [],
        scopePrefs: null,
        executorPrefs: [],
      });
      await syncPromise;
      expect(rt.getStateSnapshot().controller.issue).toEqual({
        kind: 'device-removed',
        detail: 'agent-net-revoked',
      });

      // Without BroadcastChannel, standby rejects rejoinDevice with STANDBY_TAB
      hasChannelSpy.mockReturnValue(false);
      await expect(rt.rejoinDevice()).rejects.toMatchObject({ code: 'STANDBY_TAB' });

      rt.dispose();
    });

    it('forwards directoryComplete from controller.listDevices in listRunners', async () => {
      const { BrowserNaraRuntime } = await import('./browserRuntime');
      const rt = new BrowserNaraRuntime();
      const listDevicesSpy = vi.spyOn(rt.controller, 'listDevices');
      const partialRunner = {
        deviceId: 'mac-1',
        name: 'Mac 1',
        online: true,
        remoteControlEnabled: true,
        busy: false,
        platform: 'darwin',
        appVersion: '1.0.0',
        lastSeenAt: Date.now(),
        transport: 'device-link' as const,
        path: null,
        rttMs: null,
        linked: false,
        isSelf: false,
      };
      listDevicesSpy.mockResolvedValueOnce(
        attachDeviceListSnapshotMeta([partialRunner], {
          seq: 1,
          directoryConfirmed: true,
          allDirectoriesConfirmed: false,
          presenceEpoch: 0,
        }),
      );
      const partialResult = await rt.listRunners();
      expect(partialResult).toMatchObject({
        runners: [partialRunner],
        directoryConfirmed: true,
        directoryComplete: false,
      });

      listDevicesSpy.mockResolvedValueOnce(
        attachDeviceListSnapshotMeta([partialRunner], {
          seq: 2,
          directoryConfirmed: true,
          allDirectoriesConfirmed: true,
          presenceEpoch: 0,
        }),
      );
      const completeResult = await rt.listRunners();
      expect(completeResult).toMatchObject({
        runners: [partialRunner],
        directoryConfirmed: true,
        directoryComplete: true,
      });

      rt.dispose();
    });

    // Basis: Follower tabs must cache transferred thumbnails in their own bounded `remoteMediaCache`
    // so releasing a revocable blob lease offscreen does not repeat cross-tab RPCs and blob transfers
    // on scroll-back (and still works if the executor goes offline).
    // Coverage gap: prior BrowserRuntime tests did not cover follower-tab thumbnail caching.
    // Minimal failing input: standby tab calling fetchRemoteMedia twice with lease release in between.
    // Tier: unit
    it('caches follower-tab thumbnails in remoteMediaCache so scroll-back avoids repeat cross-tab transfers', async () => {
      remoteMediaCache.clear();
      const origCreateObjectURL = URL.createObjectURL;
      const origRevokeObjectURL = URL.revokeObjectURL;
      let seq = 0;
      const revoked: string[] = [];
      URL.createObjectURL = vi.fn(() => `blob:follower-thumb-${++seq}`);
      URL.revokeObjectURL = vi.fn((u: string) => {
        revoked.push(u);
      });

      const rt = new BrowserNaraRuntime();
      try {
        const intern = rt.state as unknown as {
          tabHub: { hasChannel: () => boolean; callRpc: (...args: unknown[]) => Promise<unknown> };
          tabLeader: { getState: () => string };
          activateScope: (scope: string | null) => Promise<void>;
          controller: { fetchRemoteMedia: (...args: unknown[]) => Promise<unknown> };
        };
        let leaderState: 'standby' | 'leader' = 'standby';
        vi.spyOn(intern.tabLeader, 'getState').mockImplementation(() => leaderState);
        vi.spyOn(intern.tabHub, 'hasChannel').mockReturnValue(true);
        const callRpcSpy = vi
          .spyOn(intern.tabHub, 'callRpc')
          .mockResolvedValueOnce({
            blob: new Blob([new Uint8Array(2048)], { type: 'image/gif' }),
            mimeType: 'image/gif',
            size: 2048,
          })
          .mockRejectedValue(new Error('EXECUTOR_OFFLINE'));

        const first = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/follower.gif', {
          thumbnail: true,
        });
        expect(first.url).toBe('blob:follower-thumb-1');
        expect(callRpcSpy).toHaveBeenCalledTimes(1);

        // Offscreen lease release does NOT revoke the cached entry
        first.revoke?.();
        expect(revoked).toEqual([]);

        // Already-aborted caller must reject BEFORE acquiring a cached follower thumbnail
        const aborted = new AbortController();
        aborted.abort(new DOMException('Cancelled', 'AbortError'));
        await expect(
          rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/follower.gif', {
            thumbnail: true,
            signal: aborted.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });

        // Scroll-back hits follower's local remoteMediaCache with 0 extra cross-tab RPCs
        const second = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/follower.gif', {
          thumbnail: true,
        });
        expect(second.url).toBe('blob:follower-thumb-1');
        expect(callRpcSpy).toHaveBeenCalledTimes(1);

        // Bounded caller still enforces maxBytes against the cached thumbnail size
        await expect(
          rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/follower.gif', {
            thumbnail: true,
            maxBytes: 1024,
          }),
        ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES' });

        second.revoke?.();

        // Scope switch via `handleRemoteHubEvent` must synchronously invalidate remoteMediaCache
        // BEFORE `flushPendingWrites` resolves so Account B can never read Account A's blob.
        const internSync = rt.state as unknown as {
          activeScope: string | null;
          localCache: { flushPendingWrites: (scope: string) => Promise<void> };
          handleRemoteHubEvent: (ev: unknown) => void;
        };
        internSync.activeScope = 'cn:user-a';
        let releaseFlush!: () => void;
        const flushSpy = vi
          .spyOn(internSync.localCache, 'flushPendingWrites')
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                releaseFlush = resolve;
              }),
          );
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: {
            region: 'cn',
            authenticated: true,
            user: { id: 'user-b', email: 'b@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          },
        });
        // Even while `flushPendingWrites` is STILL pending, Account A's blob is already purged!
        expect(revoked).toContain('blob:follower-thumb-1');
        expect(remoteMediaCache.get(buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/follower.gif'))).toBeNull();

        // Overlapping A -> B -> A switch during `flushPendingWrites(A)`: a thumbnail fetched under B
        // must be synchronously invalidated when A returns, and B's older activation must not commit.
        callRpcSpy.mockResolvedValueOnce({
          blob: new Blob([new Uint8Array(64)], { type: 'image/gif' }),
          mimeType: 'image/gif',
          size: 64,
        });
        const thumbUnderB = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/follower.gif', {
          thumbnail: true,
        });
        thumbUnderB.revoke?.();
        expect(remoteMediaCache.get(buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/follower.gif'))).not.toBeNull();
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: {
            region: 'cn',
            authenticated: true,
            user: { id: 'user-a', email: 'a@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          },
        });
        expect(remoteMediaCache.get(buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/follower.gif'))).toBeNull();
        releaseFlush();
        await Promise.resolve();
        await Promise.resolve();
        expect(internSync.activeScope).toBe('cn:user-a');
        flushSpy.mockRestore();

        // Local `auth.onChange` returning to Account A while Account B is awaiting `flushPendingWrites(A)`
        // must reconcile `activeMediaScope`, clear Account B's thumbnail, and cancel Account B's activation.
        const internAuth = rt.state as unknown as {
          activeScope: string | null;
          activeMediaScope: string | null;
          mirroredAppState: { auth?: { user?: { id?: string } | null } } | null;
          auth: { listeners: Set<(state: unknown) => void> };
          syncFromLeader: (reason: string) => Promise<unknown>;
        };
        let releaseLocalFlush!: () => void;
        const localFlushSpy = vi
          .spyOn(internSync.localCache, 'flushPendingWrites')
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                releaseLocalFlush = resolve;
              }),
          );
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: {
            region: 'cn',
            authenticated: true,
            user: { id: 'user-b', email: 'b@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          },
        });
        callRpcSpy.mockResolvedValueOnce({
          blob: new Blob([new Uint8Array(64)], { type: 'image/gif' }),
          mimeType: 'image/gif',
          size: 64,
        });
        const thumbUnderBLocal = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/local-aba.gif', {
          thumbnail: true,
        });
        thumbUnderBLocal.revoke?.();
        expect(remoteMediaCache.get(buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/local-aba.gif'))).not.toBeNull();
        for (const listener of [...internAuth.auth.listeners]) {
          listener({
            region: 'cn',
            authenticated: true,
            user: { id: 'user-a', email: 'a@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          });
        }
        expect(internAuth.activeMediaScope).toBe('cn:user-a');
        expect(remoteMediaCache.get(buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/local-aba.gif'))).toBeNull();
        releaseLocalFlush();
        await Promise.resolve();
        await Promise.resolve();
        expect(internAuth.activeScope).toBe('cn:user-a');
        localFlushSpy.mockRestore();

        // Superseded `syncFromLeader` (switching A -> B -> C while B awaits `flushPendingWrites(A)`)
        // must discard Account B's full-sync snapshot rather than overwriting Account C's state.
        let releaseSyncFlush!: () => void;
        const syncFlushSpy = vi
          .spyOn(internSync.localCache, 'flushPendingWrites')
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                releaseSyncFlush = resolve;
              }),
          )
          .mockResolvedValue(undefined);
        callRpcSpy.mockResolvedValueOnce({
          state: {
            auth: {
              region: 'cn',
              authenticated: true,
              user: { id: 'user-b', email: 'b@example.com' },
              deviceId: 'web-self',
              deviceName: 'Web',
            },
            controller: { status: 'online', devices: [], issue: null },
          },
          liveSnapshots: [],
          deviceConfigs: [],
          pendingCreations: {},
          cachedRunners: [],
        });
        const staleSyncPromise = internAuth.syncFromLeader('test-superseded');
        await Promise.resolve();
        await Promise.resolve();
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: {
            region: 'cn',
            authenticated: true,
            user: { id: 'user-c', email: 'c@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          },
        });
        releaseSyncFlush();
        const staleSyncResult = await staleSyncPromise;
        expect(staleSyncResult).toBeNull();
        expect(internAuth.mirroredAppState?.auth?.user?.id).not.toBe('user-b');
        expect(internAuth.activeScope).toBe('cn:user-c');
        syncFlushSpy.mockRestore();

        // Overlapping same-scope activation (syncFromLeader switching C -> D while an auth event
        // for D arrives during `flushPendingWrites(C)`) must coalesce so D's full snapshot applies.
        let releaseSameScopeFlush!: () => void;
        const sameScopeFlushSpy = vi
          .spyOn(internSync.localCache, 'flushPendingWrites')
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                releaseSameScopeFlush = resolve;
              }),
          )
          .mockResolvedValue(undefined);
        callRpcSpy.mockResolvedValueOnce({
          state: {
            auth: {
              region: 'cn',
              authenticated: true,
              user: { id: 'user-d', email: 'd@example.com' },
              deviceId: 'web-self',
              deviceName: 'Web',
            },
            controller: { status: 'online', devices: [], issue: null },
          },
          liveSnapshots: [],
          deviceConfigs: [],
          pendingCreations: {},
          cachedRunners: [],
        });
        const sameScopeSyncPromise = internAuth.syncFromLeader('test-same-scope-coalesce');
        await Promise.resolve();
        await Promise.resolve();
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: {
            region: 'cn',
            authenticated: true,
            user: { id: 'user-d', email: 'd@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          },
        });
        releaseSameScopeFlush();
        const sameScopeSyncResult = await sameScopeSyncPromise;
        expect(sameScopeSyncResult).not.toBeNull();
        expect(internAuth.mirroredAppState?.auth?.user?.id).toBe('user-d');
        expect(internAuth.activeScope).toBe('cn:user-d');
        sameScopeFlushSpy.mockRestore();

        // Distinct `sha256` hashes on the same mutable path and cacheVersion must not collide in
        // the follower's thumbnail cache or in-flight coalescing map.
        callRpcSpy
          .mockResolvedValueOnce({
            blob: new Blob([new Uint8Array([1, 2])], { type: 'image/webp' }),
            mimeType: 'image/webp',
            size: 2,
          })
          .mockResolvedValueOnce({
            blob: new Blob([new Uint8Array([3, 4, 5])], { type: 'image/webp' }),
            mimeType: 'image/webp',
            size: 3,
          });
        const hashOne = await rt.fetchRemoteMedia('dev-1', 'xdt-file:///tmp/photo.png', {
          thumbnail: true,
          cacheVersion: 'msg-1',
          sha256: 'aaaa1111',
        });
        const hashTwo = await rt.fetchRemoteMedia('dev-1', 'xdt-file:///tmp/photo.png', {
          thumbnail: true,
          cacheVersion: 'msg-1',
          sha256: 'bbbb2222',
        });
        expect(hashOne.url).not.toBe(hashTwo.url);
        expect(hashOne.size).toBe(2);
        expect(hashTwo.size).toBe(3);
        hashOne.revoke?.();
        hashTwo.revoke?.();

        // Synchronous `auth` listeners must see the previous account's media cache already cleared
        // when local `auth.onChange` switches accounts (never acquiring previous account's blob).
        let cacheSeenInAuthListener: unknown = 'not-called';
        const prevKey = buildRemoteThumbCacheKey(
          'dev-1',
          'xdt-file:///tmp/photo.png',
          'msg-1',
          'aaaa1111',
        );
        expect(remoteMediaCache.get(prevKey)).not.toBeNull();
        const unsubAuthOrder = rt.onEvent((ev) => {
          if (ev.type === 'auth' && ev.data.user?.id === 'user-e') {
            cacheSeenInAuthListener = remoteMediaCache.get(prevKey);
          }
        });
        for (const listener of [...internAuth.auth.listeners]) {
          listener({
            region: 'cn',
            authenticated: true,
            user: { id: 'user-e', email: 'e@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          });
        }
        unsubAuthOrder();
        expect(cacheSeenInAuthListener).toBeNull();
        await vi.waitFor(() => {
          expect(internAuth.activeScope).toBe('cn:user-e');
        });

        // Stale full-sync reply for Account E arriving while Account F is awaiting `flushPendingWrites(E)`
        // must be discarded BEFORE calling `activateScope(E)` so it cannot cancel Account F's activation.
        let resolveStaleFullSync!: (v: unknown) => void;
        callRpcSpy.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveStaleFullSync = resolve;
            }),
        );
        const lateSyncPromise = internAuth.syncFromLeader('test-stale-reply');
        let releaseFlushForF!: () => void;
        const flushForFSpy = vi
          .spyOn(internSync.localCache, 'flushPendingWrites')
          .mockImplementationOnce(
            () =>
              new Promise<void>((resolve) => {
                releaseFlushForF = resolve;
              }),
          )
          .mockResolvedValue(undefined);
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: {
            region: 'cn',
            authenticated: true,
            user: { id: 'user-f', email: 'f@example.com' },
            deviceId: 'web-self',
            deviceName: 'Web',
          },
        });
        resolveStaleFullSync({
          state: {
            auth: {
              region: 'cn',
              authenticated: true,
              user: { id: 'user-e', email: 'e@example.com' },
              deviceId: 'web-self',
              deviceName: 'Web',
            },
            controller: { status: 'online', devices: [], issue: null },
          },
          liveSnapshots: [],
          deviceConfigs: [],
          pendingCreations: {},
          cachedRunners: [],
        });
        expect(await lateSyncPromise).toBeNull();
        releaseFlushForF();
        await Promise.resolve();
        await Promise.resolve();
        expect(internAuth.activeScope).toBe('cn:user-f');
        flushForFSpy.mockRestore();

        // Fresh follower RPC miss must enforce `maxBytes` against transferred blob size BEFORE creating
        // an object URL (matching cache-hit enforcement).
        const createdBeforeMaxBytes = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.length;
        callRpcSpy.mockResolvedValueOnce({
          blob: new Blob([new Uint8Array(4096)], { type: 'image/webp' }),
          mimeType: 'image/webp',
          size: 512,
        });
        await expect(
          rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/oversize-miss.webp', {
            thumbnail: true,
            maxBytes: 1024,
          }),
        ).rejects.toMatchObject({ code: 'MEDIA_EXCEEDS_MAX_BYTES', size: 4096 });
        expect((URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
          createdBeforeMaxBytes,
        );

        // Definitive logout learned via `syncFromLeader` (missed logout broadcast) must clear
        // follower media caches and `activeMediaScope`, while transient auth loss with a persisted
        // session preserves them.
        callRpcSpy.mockResolvedValueOnce({
          blob: new Blob([new Uint8Array(64)], { type: 'image/webp' }),
          mimeType: 'image/webp',
          size: 64,
        });
        const beforeLogout = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/logout-sync.webp', {
          thumbnail: true,
        });
        beforeLogout.revoke?.();
        const logoutKey = buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/logout-sync.webp');
        expect(remoteMediaCache.get(logoutKey)).not.toBeNull();
        const hasPersistedSpy = vi
          .spyOn((rt.state as unknown as { auth: { hasPersistedSession: () => boolean } }).auth, 'hasPersistedSession')
          .mockReturnValueOnce(true)
          .mockReturnValue(false);
        // Transient unauthenticated sync (persisted session exists) preserves cached media
        callRpcSpy.mockResolvedValueOnce({
          state: {
            auth: { region: 'cn', authenticated: false, user: null, deviceId: 'web-self', deviceName: 'Web' },
            controller: { status: 'offline', devices: [], issue: null },
          },
          liveSnapshots: [],
          deviceConfigs: [],
          pendingCreations: {},
          cachedRunners: [],
        });
        await internAuth.syncFromLeader('transient-unauth');
        expect(remoteMediaCache.get(logoutKey)).not.toBeNull();
        // Unauthenticated sync for a DIFFERENT region (missed region switch cn -> global) must clear
        // in-memory media caches without purging the previous region's persisted IndexedDB records.
        const purgeSpy = vi.spyOn(internSync.localCache, 'purgeScopeFromStorage').mockResolvedValue(undefined);
        callRpcSpy.mockResolvedValueOnce({
          state: {
            auth: { region: 'global', authenticated: false, user: null, deviceId: 'web-self', deviceName: 'Web' },
            controller: { status: 'offline', devices: [], issue: null },
          },
          liveSnapshots: [],
          deviceConfigs: [],
          pendingCreations: {},
          cachedRunners: [],
        });
        await internAuth.syncFromLeader('missed-region-switch');
        expect(remoteMediaCache.get(logoutKey)).toBeNull();
        expect(internAuth.activeMediaScope).toBeNull();
        expect(internAuth.activeScope).toBeNull();
        expect(purgeSpy).not.toHaveBeenCalled();

        // Definitive logout sync in the SAME region clears in-memory media caches + stale local
        // auth credentials (e.g. a demoted former leader) without blindly purging `prevScope`'s
        // persisted storage; local follower blobs do NOT inherit source HTTP URL expiry.
        internAuth.activeScope = 'global:user-g';
        internAuth.activeMediaScope = 'global:user-g';
        callRpcSpy.mockResolvedValueOnce({
          blob: new Blob([new Uint8Array(64)], { type: 'image/webp' }),
          mimeType: 'image/webp',
          size: 64,
        });
        const beforeSameRegionLogout = await rt.fetchRemoteMedia(
          'dev-1',
          'cindy-media://blobs/logout-sync-same.webp',
          { thumbnail: true },
        );
        beforeSameRegionLogout.revoke?.();
        const sameRegionKey = buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/logout-sync-same.webp');
        expect(remoteMediaCache.get(sameRegionKey)?.expiresAt).toBeUndefined();
        const authRef = (rt.state as unknown as {
          auth: { getState: () => { authenticated: boolean }; clearLocalSession: () => boolean };
        }).auth;
        const staleAuthSpy = vi.spyOn(authRef, 'getState').mockReturnValue({ authenticated: true });
        const clearLocalSpy = vi.spyOn(authRef, 'clearLocalSession').mockReturnValue(true);
        callRpcSpy.mockResolvedValueOnce({
          state: {
            auth: { region: 'global', authenticated: false, user: null, deviceId: 'web-self', deviceName: 'Web' },
            controller: { status: 'offline', devices: [], issue: null },
          },
          liveSnapshots: [],
          deviceConfigs: [],
          pendingCreations: {},
          cachedRunners: [],
        });
        await internAuth.syncFromLeader('definitive-logout');
        expect(remoteMediaCache.get(sameRegionKey)).toBeNull();
        expect(internAuth.activeMediaScope).toBeNull();
        expect(internAuth.activeScope).toBeNull();
        expect(clearLocalSpy).toHaveBeenCalledTimes(1);
        expect(purgeSpy).not.toHaveBeenCalled();
        staleAuthSpy.mockRestore();
        clearLocalSpy.mockRestore();

        // Pending cross-region switch (`activeScope = cn:A`, `activeMediaScope = global:B`)
        // receiving an unauthenticated `cn` event while CN still has a persisted session must
        // detect the region mismatch against `activeMediaScope` and cancel the pending global activation.
        hasPersistedSpy.mockReturnValueOnce(true);
        internAuth.activeScope = 'cn:user-a';
        internAuth.activeMediaScope = 'global:user-b';
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: { region: 'cn', authenticated: false, user: null, deviceId: 'web-self', deviceName: 'Web' },
        });
        expect(internAuth.activeMediaScope).toBeNull();
        expect(internAuth.activeScope).toBeNull();
        expect(purgeSpy).not.toHaveBeenCalled();

        // In-flight A -> B switch (`activeScope = A`, `activeMediaScope = B`) receiving unauth hub
        // event must NOT purge Account A's persisted records; matching `activeScope === activeMediaScope`
        // DOES purge.
        internAuth.activeScope = 'global:user-a';
        internAuth.activeMediaScope = 'global:user-b';
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: { region: 'global', authenticated: false, user: null, deviceId: 'web-self', deviceName: 'Web' },
        });
        expect(purgeSpy).not.toHaveBeenCalled();
        internAuth.activeScope = 'global:user-g';
        internAuth.activeMediaScope = 'global:user-g';
        internSync.handleRemoteHubEvent({
          type: 'auth',
          data: { region: 'global', authenticated: false, user: null, deviceId: 'web-self', deviceName: 'Web' },
        });
        expect(purgeSpy).toHaveBeenCalledWith('global:user-g', expect.any(Function));
        purgeSpy.mockRestore();
        hasPersistedSpy.mockRestore();

        // Bounded-preflight thumbnail caller without `maxBytes` must NOT join an unrestricted
        // follower flight and must invoke `fetchRemoteMediaBlobBounded`.
        let resolveUnrestricted!: (v: unknown) => void;
        callRpcSpy
          .mockImplementationOnce(
            () =>
              new Promise((r) => {
                resolveUnrestricted = r;
              }),
          )
          .mockResolvedValueOnce({
            blob: new Blob([new Uint8Array(64)], { type: 'image/webp' }),
            mimeType: 'image/webp',
            size: 64,
          });
        const unrestrictedP = rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/preflight.gif', {
          thumbnail: true,
        });
        const boundedRes = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/preflight.gif', {
          thumbnail: true,
          requireBoundedPreflight: true,
        });
        expect(callRpcSpy).toHaveBeenLastCalledWith(
          'fetchRemoteMediaBlobBounded',
          expect.any(Array),
          expect.any(Object),
        );
        boundedRes.revoke?.();
        resolveUnrestricted({
          blob: new Blob([new Uint8Array(64)], { type: 'image/webp' }),
          mimeType: 'image/webp',
          size: 64,
        });
        const unrestrictedRes = await unrestrictedP;
        unrestrictedRes.revoke?.();

        // Mid-RPC leader promotion: `runOrProxy` falls over to `controller.fetchRemoteMedia` on
        // the SAME cache key without deadlocking on `remoteMediaCache.inFlight`.
        const origFetch = globalThis.fetch;
        globalThis.fetch = vi.fn(
          async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
        ) as typeof fetch;
        try {
          callRpcSpy.mockImplementationOnce(async () => {
            leaderState = 'leader';
            throw Object.assign(new Error('Leader changed'), { code: 'LEADER_CHANGED' });
          });
          vi.spyOn(intern.controller, 'fetchRemoteMedia').mockImplementationOnce(async () => {
            const acquired = await remoteMediaCache.acquireOrLoad(
              buildRemoteThumbCacheKey('dev-1', 'cindy-media://blobs/promote.gif'),
              async () => ({
                url: 'data:image/webp;base64,QUJD',
                mimeType: 'image/webp',
                size: 4,
              }),
            );
            acquired.release();
            return {
              url: acquired.entry.url,
              mimeType: acquired.entry.mimeType,
              size: acquired.entry.size,
            };
          });
          const promoted = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/promote.gif', {
            thumbnail: true,
          });
          expect(promoted.url).toMatch(/^blob:follower-thumb-\d+$/);
          promoted.revoke?.();

          // Oversized (>48 MiB) follower thumbnail must keep its base lease pinned until the waiter
          // claims it, then revoke only once the waiter releases its lease.
          leaderState = 'standby';
          callRpcSpy.mockResolvedValueOnce({
            blob: new Blob([new Uint8Array(16)], { type: 'image/gif' }),
            mimeType: 'image/gif',
            size: 50 * 1024 * 1024,
          });
          const oversized = await rt.fetchRemoteMedia('dev-1', 'cindy-media://blobs/huge-follower.gif', {
            thumbnail: true,
          });
          expect(oversized.url).toMatch(/^blob:follower-thumb-\d+$/);
          expect(revoked).not.toContain(oversized.url);
          oversized.revoke?.();
          expect(revoked).toContain(oversized.url);
        } finally {
          globalThis.fetch = origFetch;
        }
      } finally {
        remoteMediaCache.clear();
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        rt.dispose();
      }
    });
  });
});

describe('normalizeInputProjection auto-continue waits', () => {
  it('carries the usage limit and network recovery waits', () => {
    const projection = normalizeInputProjection({
      pendingQueue: [],
      error: 'fetch failed',
      usageLimitWait: { resumeAt: 5_000 },
      networkRecoveryWait: { expiresAt: 9_000, reason: 'remote-device' },
    });
    expect(projection?.usageLimitWait).toEqual({ resumeAt: 5_000 });
    expect(projection?.networkRecoveryWait).toEqual({ expiresAt: 9_000, reason: 'remote-device' });
  });

  it('omits malformed waits', () => {
    const projection = normalizeInputProjection({
      pendingQueue: [],
      error: 'fetch failed',
      usageLimitWait: { resumeAt: 'soon' },
      networkRecoveryWait: null,
    });
    expect(projection).not.toHaveProperty('usageLimitWait');
    expect(projection).not.toHaveProperty('networkRecoveryWait');
  });
});

describe('normalizeInputProjection hidden and unsent inputs', () => {
  const wakeup = {
    clientId: 'remote-exec-bg:job-1',
    text: '[UI_ACTION_TRIGGER]Background command bg_1 completed (exit code 0).',
  };

  it('drops background command wake-ups and keeps the rest of the queue in order', () => {
    const projection = normalizeInputProjection({
      pendingQueue: [{ clientId: 'a', text: 'first' }, wakeup, { clientId: 'b', text: 'second' }],
    });
    expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['a', 'b']);
  });

  it('keeps Resume for an execution pause whose only queued work is a hidden wake-up', () => {
    const projection = normalizeInputProjection({
      pendingQueue: [wakeup],
      queueInteractionLocks: ['execution-pause'],
    });
    expect(projection?.pendingQueue).toEqual([]);
    expect(projection?.hasHiddenQueuedInput).toBe(true);
    expect(resolveQueuePauseState(projection).showPausedStrip).toBe(true);
    expect(normalizeInputProjection({ pendingQueue: [] })).not.toHaveProperty('hasHiddenQueuedInput');
  });

  it('reads unsent inputs with their generation, host time and original content', () => {
    const persistedContent = JSON.stringify({ text: 'retry me' });
    const projection = normalizeInputProjection({
      pendingQueue: [],
      unsentInputs: [
        {
          generation: 'gen-1',
          receivedAt: 1_000,
          item: { clientId: 'u-1', text: 'retry me', persistedContent },
        },
        { generation: 'gen-2', item: { clientId: 'u-2', text: 'no time' } },
        { generation: 'x'.repeat(65), item: { clientId: 'u-3', text: 'long generation' } },
        { generation: '', item: { clientId: 'u-4', text: 'no generation' } },
        { generation: 'gen-5', item: { text: 'no client id' } },
        { generation: 'gen-6', item: wakeup },
        { generation: 'gen-7', item: { clientId: 'question-reply:answered:q-1:a', text: 'answer' } },
        null,
      ],
    });
    expect(projection?.unsentInputs).toEqual([
      { generation: 'gen-1', receivedAt: 1_000, persistedContent, item: { clientId: 'u-1', text: 'retry me' } },
      { generation: 'gen-2', item: { clientId: 'u-2', text: 'no time' } },
    ]);
  });

  it('omits unsent inputs from older hosts', () => {
    expect(normalizeInputProjection({ pendingQueue: [] })).not.toHaveProperty('unsentInputs');
    expect(normalizeInputProjection({ pendingQueue: [], unsentInputs: 'bad' })).not.toHaveProperty('unsentInputs');
  });
});

describe('mutateUnsentInput', () => {
  it('reports a delete the computer did not apply', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockResolvedValue({
      pendingQueue: [{ clientId: 'u-1', text: 'retried elsewhere' }],
      queuePaused: false,
      inputDeliveryCancelled: false,
    });
    try {
      await expect(
        runtime.mutateUnsentInput('dev-1::s-1', { action: 'delete', clientId: 'u-1', generation: 'gen-1' }),
      ).rejects.toMatchObject({ code: 'UNSENT_INPUT_GONE' });
    } finally {
      runtime.dispose();
    }
  });

  it('sends the retained generation on the remove channel without a positional client id', async () => {
    const runtime = new BrowserNaraRuntime();
    const calls: Array<{ deviceId: string; channel: string; args: unknown }> = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (deviceId, channel, args) => {
      calls.push({ deviceId, channel, args });
      return {
        pendingQueue: [{ clientId: 'u-1', text: 'retry me' }],
        queuePaused: false,
        queueSnapshot: { host: 'h', sequence: 3 },
      };
    });
    try {
      const projection = await runtime.mutateUnsentInput('dev-1::s-1', {
        action: 'retry',
        clientId: 'u-1',
        generation: 'gen-1',
      });
      await runtime.mutateUnsentInput('dev-1::s-1', { action: 'delete', clientId: 'u-2', generation: 'gen-2' });
      expect(calls).toEqual([
        {
          deviceId: 'dev-1',
          channel: 'maker:input:remove',
          args: ['s-1', null, { unsentInput: { action: 'retry', clientId: 'u-1', generation: 'gen-1' } }],
        },
        {
          deviceId: 'dev-1',
          channel: 'maker:input:remove',
          args: ['s-1', null, { unsentInput: { action: 'delete', clientId: 'u-2', generation: 'gen-2' } }],
        },
      ]);
      expect(projection?.pendingQueue).toEqual([{ clientId: 'u-1', text: 'retry me' }]);
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.queueSnapshot).toEqual({
        host: 'h',
        sequence: 3,
      });
    } finally {
      runtime.dispose();
    }
  });
});

describe('moveQueuedInput', () => {
  const hostQueue = (...ids: string[]) => ({
    sessionId: 's-1',
    pendingQueue: ids.map((clientId) => ({ clientId, text: `text ${clientId}` })),
    queuePaused: false,
  });

  const plan = (projection: unknown, clientId: string, direction: 'up' | 'down') => {
    const visible = normalizeInputProjection(projection)?.pendingQueue ?? [];
    const index = visible.findIndex((item) => item.clientId === clientId);
    const anchor = index < 0 ? undefined : visible[direction === 'up' ? index - 1 : index + 1];
    return anchor ? resolveQueuedInputMoveTarget(projection, clientId, anchor.clientId, direction) : null;
  };

  it('resolves visible moves to host indices across hidden wake-ups', () => {
    const projection = hostQueue('remote-exec-bg:hidden', 'a', 'b', 'c');
    expect(plan(projection, 'b', 'up')).toBe(1);
    expect(plan(projection, 'b', 'down')).toBe(4);
    expect(plan(projection, 'c', 'up')).toBe(2);
    expect(plan(projection, 'a', 'up')).toBeNull();
    expect(plan(projection, 'c', 'down')).toBeNull();
    expect(plan(null, 'a', 'up')).toBeNull();
  });

  it('places the row next to the neighbour the user saw, wherever the host has it now', () => {
    expect(resolveQueuedInputMoveTarget(hostQueue('b', 'c', 'd'), 'b', 'c', 'down')).toBe(2);
    expect(resolveQueuedInputMoveTarget(hostQueue('c', 'b', 'd'), 'b', 'c', 'down')).toBeNull();
    expect(resolveQueuedInputMoveTarget(hostQueue('c', 'd', 'b'), 'b', 'c', 'down')).toBe(1);
    expect(resolveQueuedInputMoveTarget(hostQueue('b', 'c'), 'a', 'b', 'down')).toBeNull();
    expect(resolveQueuedInputMoveTarget(hostQueue('a', 'c'), 'c', 'b', 'up')).toBeNull();
    expect(resolveQueuedInputMoveTarget(hostQueue('a', 'b'), 'a', 'a', 'up')).toBeNull();
    expect(resolveQueuedInputMoveTarget(hostQueue('a', 'b'), 'a', 'a', 'down')).toBeNull();
    expect(resolveQueuedInputMove(hostQueue('a', 'b'), 'b', '', 'up')).toBeNull();
    expect(resolveQueuedInputMove(hostQueue('a', 'b'), 'a', 'a', 'up')).toBeNull();
    expect(resolveQueuedInputMove(hostQueue(' a ', 'b', 'a'), 'b', 'a', 'up')).toEqual({ targetIndex: 0 });
    expect(resolveQueuedInputMove(hostQueue('a', 'b', 'remote-exec-bg:hidden', 'c'), 'a', 'b', 'down')).toEqual({
      targetIndex: 3,
      anchor: { afterClientId: 'b' },
    });
  });

  it('never moves the auto-continue trigger, locked rows, or rows across the held stop point', () => {
    const withAuto = {
      pendingQueue: [
        { clientId: 'a', text: 'a' },
        { clientId: 'auto', text: '', autoResume: true },
      ],
    };
    expect(plan(withAuto, 'auto', 'up')).toBeNull();
    expect(plan(withAuto, 'a', 'down')).toBe(2);

    const locked = { ...hostQueue('a', 'b', 'c'), queueEditLocks: ['b'], steeringQueueClientIds: ['c'] };
    expect(plan(locked, 'b', 'up')).toBeNull();
    expect(plan(locked, 'c', 'up')).toBeNull();
    expect(plan({ ...hostQueue('a', 'b'), queueInteractionLocks: ['session-rewind'] }, 'b', 'up')).toBeNull();
    expect(plan({ ...hostQueue('a', 'b'), queueInteractionLocks: ['execution-pause'] }, 'b', 'up')).toBe(0);

    const held = {
      pendingQueue: [
        { clientId: 'a', text: 'a' },
        { clientId: 'b', text: 'b' },
        { clientId: 'h', text: 'h', held: true },
        { clientId: 'c', text: 'c' },
      ],
    };
    expect(plan(held, 'a', 'down')).toBe(2);
    expect(plan(held, 'b', 'down')).toBeNull();
    expect(resolveQueuedInputMoveTarget(held, 'a', 'c', 'down')).toBeNull();
    expect(plan(held, 'h', 'up')).toBeNull();
    expect(plan(held, 'c', 'up')).toBeNull();
    expect(normalizeInputProjection(held)?.pendingQueue[2]).toMatchObject({ clientId: 'h', held: true });
  });

  it('reads the host queue, moves by host index, and publishes the result', async () => {
    const runtime = new BrowserNaraRuntime();
    const calls: Array<{ channel: string; args: unknown }> = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
      calls.push({ channel, args });
      if (channel === 'maker:input:get-projection') return hostQueue('remote-exec-bg:hidden', 'a', 'b');
      return hostQueue('remote-exec-bg:hidden', 'b', 'a');
    });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      expect(calls).toEqual([
        { channel: 'maker:input:get-projection', args: ['s-1'] },
        { channel: 'maker:input:move', args: ['s-1', 'b', 1, { beforeClientId: 'a' }] },
      ]);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['b', 'a']);
      expect(
        runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['b', 'a']);
    } finally {
      runtime.dispose();
    }
  });

  it('skips the move and publishes the host queue when the item already left it', async () => {
    const runtime = new BrowserNaraRuntime();
    const channels: string[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      channels.push(channel);
      return hostQueue('c');
    });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      expect(channels).toEqual(['maker:input:get-projection']);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['c']);
    } finally {
      runtime.dispose();
    }
  });

  it('corrects once when the head dispatched between reading and moving', async () => {
    const runtime = new BrowserNaraRuntime();
    const moves: unknown[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') return hostQueue('a', 'b', 'c', 'd');
      moves.push(args);
      return moves.length === 1 ? hostQueue('c', 'd', 'b') : hostQueue('c', 'b', 'd');
    });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'c', 'down');
      expect(moves).toEqual([
        ['s-1', 'b', 3, { afterClientId: 'c' }],
        ['s-1', 'b', 1, { afterClientId: 'c' }],
      ]);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['c', 'b', 'd']);
    } finally {
      runtime.dispose();
    }
  });

  it('leaves the queue alone when another tab already made the same move', async () => {
    const runtime = new BrowserNaraRuntime();
    const channels: string[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      channels.push(channel);
      return hostQueue('a', 'c', 'b', 'd');
    });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'c', 'down');
      expect(channels).toEqual(['maker:input:get-projection']);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['a', 'c', 'b', 'd']);
    } finally {
      runtime.dispose();
    }
  });

  it('stops after a move the host declined', async () => {
    const runtime = new BrowserNaraRuntime();
    const channels: string[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      channels.push(channel);
      return hostQueue('a', 'b');
    });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      expect(channels).toEqual(['maker:input:get-projection', 'maker:input:move']);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['a', 'b']);
    } finally {
      runtime.dispose();
    }
  });

  it('surfaces offline and rejected moves and tags a host without the move handler', async () => {
    const runtime = new BrowserNaraRuntime();
    const invoke = vi.spyOn(runtime.controller, 'invoke');
    invoke.mockRejectedValueOnce(Object.assign(new Error('Device offline'), { code: 'PEER_OFFLINE' }));
    invoke.mockResolvedValueOnce(hostQueue('a', 'b'));
    invoke.mockRejectedValueOnce(new Error("[IPC_ERROR] [NOT_FOUND] no local IPC handler for channel 'maker:input:move'"));
    invoke.mockResolvedValueOnce(hostQueue('a', 'b'));
    invoke.mockRejectedValueOnce(new Error('[CHANNEL_NOT_ALLOWED] maker:input:move'));
    invoke.mockResolvedValueOnce(hostQueue('a', 'b'));
    invoke.mockRejectedValueOnce(Object.assign(new Error('Session not found'), { code: 'NOT_FOUND' }));
    try {
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).rejects.toMatchObject({
        code: 'PEER_OFFLINE',
      });
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).rejects.toMatchObject({
        code: 'QUEUE_MOVE_UNSUPPORTED',
      });
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).rejects.toMatchObject({
        code: 'QUEUE_MOVE_UNSUPPORTED',
      });
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    } finally {
      runtime.dispose();
    }
  });

  it('drops the move and its reply when the account changes mid-flight', async () => {
    const runtime = new BrowserNaraRuntime();
    const intern = runtime.state as unknown as { scopeGeneration: number };
    const channels: string[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      channels.push(channel);
      intern.scopeGeneration += 1;
      return hostQueue('a', 'b');
    });
    try {
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).resolves.toBeNull();
      expect(channels).toEqual(['maker:input:get-projection']);
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection).toBeUndefined();
    } finally {
      runtime.dispose();
    }
  });

  it('sends afterClientId once when the host shifts the head and honors the anchor', async () => {
    const runtime = new BrowserNaraRuntime();
    const moves: unknown[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
      if (channel === 'maker:input:get-projection') return hostQueue('a', 'b', 'c', 'd');
      moves.push(args);
      return hostQueue('c', 'b', 'd');
    });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'c', 'down');
      expect(moves).toEqual([['s-1', 'b', 3, { afterClientId: 'c' }]]);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['c', 'b', 'd']);
    } finally {
      runtime.dispose();
    }
  });

  it('omits the anchor argument for invalid, oversized, or untrimmed host anchor ids', async () => {
    const runtime = new BrowserNaraRuntime();
    const oversized = 'x'.repeat(257);
    const moves: unknown[] = [];
    const invoke = vi.spyOn(runtime.controller, 'invoke');
    invoke
      .mockResolvedValueOnce(hostQueue('legacy item', 'b'))
      .mockImplementationOnce(async (_d, _c, args) => {
        moves.push(args);
        return hostQueue('b', 'legacy item');
      })
      .mockResolvedValueOnce(hostQueue('a', oversized))
      .mockImplementationOnce(async (_d, _c, args) => {
        moves.push(args);
        return hostQueue(oversized, 'a');
      })
      .mockResolvedValueOnce(hostQueue(' a ', 'b'))
      .mockImplementationOnce(async (_d, _c, args) => {
        moves.push(args);
        return hostQueue('b', ' a ');
      })
      .mockResolvedValueOnce(hostQueue('a', 'b'));
    try {
      await runtime.moveQueuedInput('dev-1::s-1', 'b', 'legacy item', 'up');
      await runtime.moveQueuedInput('dev-1::s-1', 'a', oversized, 'down');
      await runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await runtime.moveQueuedInput('dev-1::s-1', 'b', '', 'up');
      expect(moves).toEqual([
        ['s-1', 'b', 0],
        ['s-1', 'a', 2],
        ['s-1', 'b', 0],
      ]);
      expect(moves.every((entry) => Array.isArray(entry) && entry.length === 3)).toBe(true);
    } finally {
      runtime.dispose();
    }
  });

  it('refreshes and commits the projection without failing when the move anchor is stale', async () => {
    const runtime = new BrowserNaraRuntime();
    const events: string[][] = [];
    const stop = runtime.onEvent((event) => {
      if (event.type === 'thread-live-state' && event.data.inputProjection) {
        events.push(event.data.inputProjection.pendingQueue.map((item) => item.clientId));
      }
    });
    const calls: string[] = [];
    const invoke = vi.spyOn(runtime.controller, 'invoke');
    invoke
      .mockImplementationOnce(async (_d, channel) => {
        calls.push(channel);
        return { ...hostQueue('a', 'b', 'c'), queueSnapshot: { host: 'h1', sequence: 1 } };
      })
      .mockImplementationOnce(async (_d, channel) => {
        calls.push(channel);
        throw new Error('[IPC_ERROR] [PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: c is no longer queued');
      })
      .mockImplementationOnce(async (_d, channel) => {
        calls.push(channel);
        return { ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 2 } };
      });
    try {
      const projection = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'c', 'down');
      expect(calls).toEqual([
        'maker:input:get-projection',
        'maker:input:move',
        'maker:input:get-projection',
      ]);
      expect(projection?.pendingQueue.map((item) => item.clientId)).toEqual(['a', 'b']);
      expect(
        runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['a', 'b']);
      expect(events).toEqual([['a', 'b']]);
    } finally {
      stop();
      runtime.dispose();
    }
  });

  it('handles null, offline, older-sequence, unanchored, and non-stale rejections around anchor errors', async () => {
    const runtime = new BrowserNaraRuntime();
    runtime.liveThreads.applyInputProjection('dev-1::s-1', {
      pendingQueue: [{ clientId: 'keep', text: 'keep' }],
      queuePaused: false,
      turnInProgress: false,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'h1', sequence: 5 },
    });
    const invoke = vi.spyOn(runtime.controller, 'invoke');
    invoke
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 5 } })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 5 } })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockResolvedValueOnce({ ...hostQueue('old'), queueSnapshot: { host: 'h1', sequence: 4 } })
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 5 } })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockRejectedValueOnce(Object.assign(new Error('Device offline'), { code: 'PEER_OFFLINE' }))
      .mockResolvedValueOnce(hostQueue('legacy item', 'b'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: unexpected'))
      .mockResolvedValueOnce(hostQueue('a', 'b'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] REMOTE_OPTIMISTIC_INPUT_CLEARED'));
    try {
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).resolves.toBeNull();
      expect(
        runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['keep']);

      const kept = await runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      expect(kept?.pendingQueue.map((item) => item.clientId)).toEqual(['keep']);
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.queueSnapshot?.sequence).toBe(5);

      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).rejects.toMatchObject({
        code: 'PEER_OFFLINE',
      });
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'legacy item', 'up')).rejects.toThrow(
        /QUEUE_MOVE_ANCHOR_STALE/,
      );
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).rejects.toThrow(
        /REMOTE_OPTIMISTIC_INPUT_CLEARED/,
      );
    } finally {
      runtime.dispose();
    }
  });

  it('skips and drops stale-anchor refresh replies and errors after scope changes', async () => {
    const runtime = new BrowserNaraRuntime();
    const intern = runtime.state as unknown as { scopeGeneration: number };
    const channels: string[] = [];
    const invoke = vi.spyOn(runtime.controller, 'invoke');
    invoke
      .mockImplementationOnce(async (_d, channel) => {
        channels.push(channel);
        return hostQueue('a', 'b');
      })
      .mockImplementationOnce(async (_d, channel) => {
        channels.push(channel);
        intern.scopeGeneration += 1;
        throw new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued');
      })
      .mockResolvedValueOnce(hostQueue('a', 'b'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(async () => {
        intern.scopeGeneration += 1;
        return hostQueue('c');
      })
      .mockResolvedValueOnce(hostQueue('a', 'b'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(async () => {
        intern.scopeGeneration += 1;
        throw Object.assign(new Error('Device offline'), { code: 'PEER_OFFLINE' });
      });
    try {
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).resolves.toBeNull();
      expect(channels).toEqual(['maker:input:get-projection', 'maker:input:move']);
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).resolves.toBeNull();
      await expect(runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up')).resolves.toBeNull();
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')).toBeNull();
    } finally {
      runtime.dispose();
    }
  });

  it('dispatches concurrent independent moves without blocking and ignores an overlapping unsequenced stale refresh', async () => {
    const runtime = new BrowserNaraRuntime();
    let resolveFirstRead!: (value: unknown) => void;
    const moves: unknown[] = [];
    const invoke = vi.spyOn(runtime.controller, 'invoke');
    invoke
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstRead = resolve;
          }),
      )
      .mockResolvedValueOnce(hostQueue('a', 'b', 'c', 'd'))
      .mockImplementationOnce(async (_d, _c, args) => {
        moves.push(args);
        return { ...hostQueue('a', 'b', 'd', 'c'), queueSnapshot: { host: 'h1', sequence: 2 } };
      })
      .mockImplementationOnce(async (_d, _c, args) => {
        moves.push(args);
        return { ...hostQueue('b', 'a', 'd', 'c'), queueSnapshot: { host: 'h1', sequence: 3 } };
      });
    try {
      const first = runtime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      const second = await runtime.moveQueuedInput('dev-1::s-1', 'd', 'c', 'up');
      expect(second?.pendingQueue.map((item) => item.clientId)).toEqual(['a', 'b', 'd', 'c']);

      resolveFirstRead(hostQueue('a', 'b', 'c', 'd'));
      const firstProj = await first;
      expect(moves).toEqual([
        ['s-1', 'd', 2, { beforeClientId: 'c' }],
        ['s-1', 'b', 0, { beforeClientId: 'a' }],
      ]);
      expect(firstProj?.pendingQueue.map((item) => item.clientId)).toEqual(['b', 'a', 'd', 'c']);
    } finally {
      runtime.dispose();
    }

    const overlapRuntime = new BrowserNaraRuntime();
    let resolveStaleRefresh!: (value: unknown) => void;
    let refreshStarted!: () => void;
    const refreshReady = new Promise<void>((resolve) => {
      refreshStarted = resolve;
    });
    vi.spyOn(overlapRuntime.controller, 'invoke')
      .mockResolvedValueOnce(hostQueue('a', 'b', 'c'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleRefresh = resolve;
            refreshStarted();
          }),
      )
      .mockResolvedValueOnce(hostQueue('b', 'c', 'd'))
      .mockResolvedValueOnce(hostQueue('c', 'b', 'd'));
    try {
      const staleMove = overlapRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await refreshReady;
      const newerMove = await overlapRuntime.moveQueuedInput('dev-1::s-1', 'b', 'c', 'down');
      expect(newerMove?.pendingQueue.map((item) => item.clientId)).toEqual(['c', 'b', 'd']);

      resolveStaleRefresh(hostQueue('stale-order'));
      const settled = await staleMove;
      expect(settled?.pendingQueue.map((item) => item.clientId)).toEqual(['c', 'b', 'd']);
      expect(
        overlapRuntime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['c', 'b', 'd']);
    } finally {
      overlapRuntime.dispose();
    }

    const externalRuntime = new BrowserNaraRuntime();
    let resolveExternalRefresh!: (value: unknown) => void;
    let externalRefreshStarted!: () => void;
    const externalRefreshReady = new Promise<void>((resolve) => {
      externalRefreshStarted = resolve;
    });
    vi.spyOn(externalRuntime.controller, 'invoke')
      .mockResolvedValueOnce(hostQueue('a', 'b', 'c'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveExternalRefresh = resolve;
            externalRefreshStarted();
          }),
      );
    try {
      const pending = externalRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await externalRefreshReady;
      externalRuntime.liveThreads.applyInputProjection(
        'dev-1::s-1',
        normalizeInputProjection(hostQueue('b'))!,
      );
      resolveExternalRefresh(hostQueue('b', 'c'));
      const settled = await pending;
      expect(settled?.pendingQueue.map((item) => item.clientId)).toEqual(['b']);
      expect(
        externalRuntime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['b']);
    } finally {
      externalRuntime.dispose();
    }

    const orderedRefreshRuntime = new BrowserNaraRuntime();
    const resolvers: Array<(value: unknown) => void> = [];
    vi.spyOn(orderedRefreshRuntime.controller, 'invoke').mockImplementation((_d, channel) => {
      if (channel === 'maker:input:move') {
        return Promise.reject(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'));
      }
      if (resolvers.length < 2 && vi.mocked(orderedRefreshRuntime.controller.invoke).mock.calls.length > 2) {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve(hostQueue('a', 'b', 'c'));
    });
    try {
      const first = orderedRefreshRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      const second = orderedRefreshRuntime.moveQueuedInput('dev-1::s-1', 'c', 'a', 'up');
      await vi.waitFor(() => expect(resolvers).toHaveLength(2));
      resolvers[0]!(hostQueue('r1'));
      await first;
      resolvers[1]!(hostQueue('r2'));
      await second;
      expect(
        orderedRefreshRuntime.liveThreads
          .getSnapshot('dev-1::s-1')
          ?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['r2']);
    } finally {
      orderedRefreshRuntime.dispose();
    }

    const reverseRefreshRuntime = new BrowserNaraRuntime();
    const reverseResolvers: Array<(value: unknown) => void> = [];
    vi.spyOn(reverseRefreshRuntime.controller, 'invoke').mockImplementation((_d, channel) => {
      if (channel === 'maker:input:move') {
        return Promise.reject(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'));
      }
      if (reverseResolvers.length < 2 && vi.mocked(reverseRefreshRuntime.controller.invoke).mock.calls.length > 2) {
        return new Promise((resolve) => {
          reverseResolvers.push(resolve);
        });
      }
      return Promise.resolve(hostQueue('a', 'b', 'c'));
    });
    try {
      const first = reverseRefreshRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      const second = reverseRefreshRuntime.moveQueuedInput('dev-1::s-1', 'c', 'a', 'up');
      await vi.waitFor(() => expect(reverseResolvers).toHaveLength(2));
      reverseResolvers[1]!(hostQueue('r2'));
      await second;
      reverseResolvers[0]!(hostQueue('r1'));
      const firstSettled = await first;
      expect(firstSettled?.pendingQueue.map((item) => item.clientId)).toEqual(['r2']);
      expect(
        reverseRefreshRuntime.liveThreads
          .getSnapshot('dev-1::s-1')
          ?.inputProjection?.pendingQueue.map((item) => item.clientId),
      ).toEqual(['r2']);
    } finally {
      reverseRefreshRuntime.dispose();
    }
  });

  it('drops sequenced stale-anchor refreshes when deleted mid-read and preserves newer active turn state', async () => {
    const deleteRuntime = new BrowserNaraRuntime();
    let resolveDeletedRefresh!: (value: unknown) => void;
    let deletedRefreshStarted!: () => void;
    const deletedReady = new Promise<void>((resolve) => {
      deletedRefreshStarted = resolve;
    });
    vi.spyOn(deleteRuntime.controller, 'invoke')
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 1 } })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDeletedRefresh = resolve;
            deletedRefreshStarted();
          }),
      );
    try {
      const pending = deleteRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await deletedReady;
      deleteRuntime.state.purgeDeletedThreadCache('dev-1::s-1');
      resolveDeletedRefresh({ ...hostQueue('b'), queueSnapshot: { host: 'h1', sequence: 2 } });
      await expect(pending).resolves.toBeNull();
      expect(deleteRuntime.liveThreads.getSnapshot('dev-1::s-1')).toBeNull();
    } finally {
      deleteRuntime.dispose();
    }

    const turnRuntime = new BrowserNaraRuntime();
    let resolveTurnRefresh!: (value: unknown) => void;
    let turnRefreshStarted!: () => void;
    const turnReady = new Promise<void>((resolve) => {
      turnRefreshStarted = resolve;
    });
    vi.spyOn(turnRuntime.controller, 'invoke')
      .mockResolvedValueOnce({
        ...hostQueue('a', 'b'),
        turnInProgress: false,
        queueSnapshot: { host: 'h1', sequence: 1 },
      })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveTurnRefresh = resolve;
            turnRefreshStarted();
          }),
      );
    try {
      const pending = turnRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await turnReady;
      turnRuntime.liveThreads.applyRemotePush({
        kind: 'running-status-changed',
        threadId: 'dev-1::s-1',
        running: true,
      });
      resolveTurnRefresh({
        ...hostQueue('b'),
        turnInProgress: false,
        queueSnapshot: { host: 'h1', sequence: 2 },
      });
      const updated = await pending;
      expect(updated?.pendingQueue.map((item) => item.clientId)).toEqual(['b']);
      expect(updated?.turnInProgress).toBe(true);
      expect(turnRuntime.liveThreads.getSnapshot('dev-1::s-1')?.inTurn).toBe(true);
    } finally {
      turnRuntime.dispose();
    }

    const settledRuntime = new BrowserNaraRuntime();
    let resolveSettledRefresh!: (value: unknown) => void;
    let settledRefreshStarted!: () => void;
    const settledReady = new Promise<void>((resolve) => {
      settledRefreshStarted = resolve;
    });
    settledRuntime.liveThreads.applyInputProjection('dev-1::s-1', {
      ...normalizeInputProjection(hostQueue('a', 'b'))!,
      turnInProgress: true,
    });
    settledRuntime.liveThreads.applyRemotePush({
      kind: 'running-status-changed',
      threadId: 'dev-1::s-1',
      running: true,
    });
    vi.spyOn(settledRuntime.controller, 'invoke')
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), turnInProgress: true })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSettledRefresh = resolve;
            settledRefreshStarted();
          }),
      );
    try {
      const pending = settledRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await settledReady;
      settledRuntime.liveThreads.applyRemotePush({
        kind: 'running-status-changed',
        threadId: 'dev-1::s-1',
        running: false,
      });
      resolveSettledRefresh({ ...hostQueue('b'), turnInProgress: true });
      const updated = await pending;
      expect(updated?.pendingQueue.map((item) => item.clientId)).toEqual(['b']);
      expect(updated?.turnInProgress).toBe(false);
      expect(settledRuntime.liveThreads.getSnapshot('dev-1::s-1')?.inTurn).toBe(false);
    } finally {
      settledRuntime.dispose();
    }

    const historyGenRuntime = new BrowserNaraRuntime();
    let resolveHistoryRead!: (value: unknown) => void;
    vi.spyOn(historyGenRuntime.controller, 'invoke')
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveHistoryRead = resolve;
          }),
      )
      .mockResolvedValueOnce(hostQueue('b', 'a'));
    try {
      const pending = historyGenRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      historyGenRuntime.state.threadHistoryGeneration.set('dev-1::s-1', 1);
      resolveHistoryRead(hostQueue('a', 'b'));
      const moved = await pending;
      expect(moved?.pendingQueue.map((item) => item.clientId)).toEqual(['b', 'a']);
    } finally {
      historyGenRuntime.dispose();
    }

    const seqTurnRuntime = new BrowserNaraRuntime();
    let resolveSeqTurn!: (value: unknown) => void;
    let seqTurnStarted!: () => void;
    const seqTurnReady = new Promise<void>((resolve) => {
      seqTurnStarted = resolve;
    });
    vi.spyOn(seqTurnRuntime.controller, 'invoke')
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 7 } })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSeqTurn = resolve;
            seqTurnStarted();
          }),
      );
    try {
      const pending = seqTurnRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await seqTurnReady;
      seqTurnRuntime.liveThreads.applyInputProjection(
        'dev-1::s-1',
        normalizeInputProjection({
          ...hostQueue('b'),
          turnInProgress: false,
          queueSnapshot: { host: 'h1', sequence: 8 },
        })!,
      );
      resolveSeqTurn({
        ...hostQueue('b'),
        turnInProgress: true,
        queueSnapshot: { host: 'h1', sequence: 9 },
      });
      const updated = await pending;
      expect(updated?.turnInProgress).toBe(true);
    } finally {
      seqTurnRuntime.dispose();
    }

    const hostSwitchRuntime = new BrowserNaraRuntime();
    let resolveOldHost!: (value: unknown) => void;
    let oldHostStarted!: () => void;
    const oldHostReady = new Promise<void>((resolve) => {
      oldHostStarted = resolve;
    });
    vi.spyOn(hostSwitchRuntime.controller, 'invoke')
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), queueSnapshot: { host: 'h1', sequence: 3 } })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOldHost = resolve;
            oldHostStarted();
          }),
      );
    try {
      const pending = hostSwitchRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await oldHostReady;
      hostSwitchRuntime.liveThreads.applyInputProjection(
        'dev-1::s-1',
        normalizeInputProjection({
          ...hostQueue('restarted'),
          queueSnapshot: { host: 'h2', sequence: 1 },
        })!,
      );
      resolveOldHost({
        ...hostQueue('old-host'),
        queueSnapshot: { host: 'h1', sequence: 4 },
      });
      const settled = await pending;
      expect(settled?.pendingQueue.map((item) => item.clientId)).toEqual(['restarted']);
      expect(hostSwitchRuntime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.queueSnapshot).toEqual({
        host: 'h2',
        sequence: 1,
      });
    } finally {
      hostSwitchRuntime.dispose();
    }

    const msgSettledRuntime = new BrowserNaraRuntime();
    let resolveMsgSettled!: (value: unknown) => void;
    let msgSettledStarted!: () => void;
    const msgSettledReady = new Promise<void>((resolve) => {
      msgSettledStarted = resolve;
    });
    msgSettledRuntime.liveThreads.applyRemotePush({
      kind: 'running-status-changed',
      threadId: 'dev-1::s-1',
      running: true,
    });
    vi.spyOn(msgSettledRuntime.controller, 'invoke')
      .mockResolvedValueOnce({ ...hostQueue('a', 'b'), turnInProgress: true })
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] QUEUE_MOVE_ANCHOR_STALE: a is no longer queued'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveMsgSettled = resolve;
            msgSettledStarted();
          }),
      );
    try {
      const pending = msgSettledRuntime.moveQueuedInput('dev-1::s-1', 'b', 'a', 'up');
      await msgSettledReady;
      msgSettledRuntime.liveThreads.applyMessagesResponse('dev-1::s-1', {
        messages: [],
        inTurn: false,
        pendingInteractions: [],
      } as never);
      resolveMsgSettled({ ...hostQueue('b'), turnInProgress: true });
      const updated = await pending;
      expect(updated?.pendingQueue.map((item) => item.clientId)).toEqual(['b']);
      expect(updated?.turnInProgress).toBe(true);
      expect(msgSettledRuntime.liveThreads.getSnapshot('dev-1::s-1')?.inTurn).toBe(false);
    } finally {
      msgSettledRuntime.dispose();
    }
  });

  it('routes follower tabs through the leader and dispatches the move on the leader', async () => {
    const runtime = new BrowserNaraRuntime();
    const intern = runtime.state as unknown as {
      tabLeader: { getState: () => 'leader' | 'standby' };
      tabHub: { hasChannel: () => boolean; callRpc: (method: string, args: unknown[]) => Promise<unknown> };
      handleHubRpc: (method: string, args: unknown[], ctx?: unknown) => Promise<unknown>;
    };
    try {
      vi.spyOn(intern.tabLeader, 'getState').mockReturnValue('standby');
      vi.spyOn(intern.tabHub, 'hasChannel').mockReturnValue(true);
      const callRpc = vi.spyOn(intern.tabHub, 'callRpc').mockResolvedValue(null);
      await runtime.moveQueuedInput('dev-1::s-1', 'b', 'c', 'down');
      expect(callRpc.mock.calls[0]?.slice(0, 2)).toEqual(['moveQueuedInput', ['dev-1::s-1', 'b', 'c', 'down']]);
      expect(callRpc.mock.calls[0]?.[2]).toMatchObject({ timeoutMs: 195_000 });

      vi.spyOn(intern.tabLeader, 'getState').mockReturnValue('leader');
      const leaderMove = vi.spyOn(runtime, 'moveQueuedInput').mockResolvedValue(null);
      await intern.handleHubRpc('moveQueuedInput', ['dev-1::s-1', 'b', 'c', 'down'], {});
      expect(leaderMove).toHaveBeenCalledWith('dev-1::s-1', 'b', 'c', 'down');
    } finally {
      runtime.dispose();
    }
  });
});

describe('send reconciliation with unsent inputs', () => {
  it('publishes the projection that shows a timed-out send was kept as unsent', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:messages:list') return [];
      return {
        sessionId: 's-1',
        pendingQueue: [],
        unsentInputs: [{ generation: 'gen-1', item: { clientId: 'u-1', text: 'lost' } }],
        queueSnapshot: { host: 'h', sequence: 9 },
      };
    });
    try {
      const accepted = await (
        runtime.state as unknown as {
          wasMessageAccepted: (executorId: string, sessionId: string, clientId: string) => Promise<boolean | 'retained'>;
        }
      ).wasMessageAccepted('dev-1', 's-1', 'u-1');
      expect(accepted).toBe('retained');
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.unsentInputs).toEqual([
        { generation: 'gen-1', item: { clientId: 'u-1', text: 'lost' } },
      ]);
    } finally {
      runtime.dispose();
    }
  });
});

describe('timed-out send kept as unsent', () => {
  it('reports the send as not sent instead of delivered', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's-1', agentKind: 'claude-code', workingDir: '/w' };
      if (channel === 'maker:input:enqueue') throw Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
      if (channel === 'local-db:messages:list') return [];
      if (channel === 'maker:input:get-projection') {
        return {
          sessionId: 's-1',
          pendingQueue: [],
          unsentInputs: [{ generation: 'gen-1', item: { clientId: 'c-1', text: 'hello' } }],
        };
      }
      return null;
    });
    try {
      await expect(
        runtime.sendMessage('dev-1::s-1', 'hello', 'send', [], { clientId: 'c-1' }),
      ).rejects.toMatchObject({ code: INPUT_RETAINED_UNSENT_ERROR_CODE });
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.unsentInputs).toHaveLength(1);
    } finally {
      runtime.dispose();
    }
  });
});

describe('resend of an input the computer kept as unsent', () => {
  it('reports not sent when the enqueue reply still lists the input as unsent', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's-1', agentKind: 'claude-code', workingDir: '/w' };
      if (channel === 'maker:input:enqueue') {
        return {
          sessionId: 's-1',
          pendingQueue: [],
          unsentInputs: [{ generation: 'gen-1', item: { clientId: 'c-1', text: 'hello' } }],
        };
      }
      return null;
    });
    try {
      await expect(
        runtime.sendMessage('dev-1::s-1', 'hello', 'send', [], { clientId: 'c-1' }),
      ).rejects.toMatchObject({ code: INPUT_RETAINED_UNSENT_ERROR_CODE });
      expect(runtime.liveThreads.getSnapshot('dev-1::s-1')?.inputProjection?.unsentInputs).toHaveLength(1);
    } finally {
      runtime.dispose();
    }
  });
});

describe('mutateUnsentInput on a dropped link', () => {
  it('marks a retry that may have reached the computer as uncertain', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockRejectedValue(
      Object.assign(new Error('[NOT_CONNECTED] link closed'), { code: 'NOT_CONNECTED', inFlight: true }),
    );
    try {
      await expect(
        runtime.mutateUnsentInput('dev-1::s-1', { action: 'retry', clientId: 'u-1', generation: 'gen-1' }),
      ).rejects.toMatchObject({ uncertainDelivery: true });
    } finally {
      runtime.dispose();
    }
  });
});

describe('resend reply older than a known retry', () => {
  it('treats the send as delivered when a newer snapshot already shows it queued', async () => {
    const runtime = new BrowserNaraRuntime();
    runtime.liveThreads.applyInputProjection('dev-1::s-1', {
      pendingQueue: [{ clientId: 'c-1', text: 'hello' }],
      queuePaused: false,
      error: null,
      errorRetryText: null,
      queueSnapshot: { host: 'h', sequence: 5 },
    });
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's-1', agentKind: 'claude-code', workingDir: '/w' };
      if (channel === 'maker:input:enqueue') {
        return {
          sessionId: 's-1',
          pendingQueue: [],
          unsentInputs: [{ generation: 'gen-1', item: { clientId: 'c-1', text: 'hello' } }],
          queueSnapshot: { host: 'h', sequence: 4 },
        };
      }
      return null;
    });
    try {
      await expect(runtime.sendMessage('dev-1::s-1', 'hello', 'send', [], { clientId: 'c-1' })).resolves.toBeDefined();
    } finally {
      runtime.dispose();
    }
  });
});

describe('resend reply listing an input that already ran', () => {
  it('treats the send as delivered when history has the exact input', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's-1', agentKind: 'claude-code', workingDir: '/w' };
      if (channel === 'maker:input:enqueue') {
        return {
          sessionId: 's-1',
          pendingQueue: [],
          unsentInputs: [{ generation: 'gen-1', item: { clientId: 'c-1', text: 'hello' } }],
        };
      }
      if (channel === 'local-db:messages:around-client-id') {
        return [{ id: 'm-1', clientId: 'c-1', role: 'user', content: 'hello' }];
      }
      return null;
    });
    try {
      await expect(runtime.sendMessage('dev-1::s-1', 'hello', 'send', [], { clientId: 'c-1' })).resolves.toBeDefined();
    } finally {
      runtime.dispose();
    }
  });
});

describe('resend reply when history cannot be read', () => {
  it('stays uncertain instead of reporting the input as not sent', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's-1', agentKind: 'claude-code', workingDir: '/w' };
      if (channel === 'maker:input:enqueue') {
        return {
          sessionId: 's-1',
          pendingQueue: [],
          unsentInputs: [{ generation: 'gen-1', item: { clientId: 'c-1', text: 'hello' } }],
        };
      }
      if (channel === 'local-db:messages:around-client-id') throw new Error('[NOT_CONNECTED] link closed');
      return null;
    });
    try {
      await expect(
        runtime.sendMessage('dev-1::s-1', 'hello', 'send', [], { clientId: 'c-1' }),
      ).rejects.toMatchObject({ code: 'DELIVERY_UNCONFIRMED', uncertainDelivery: true });
    } finally {
      runtime.dispose();
    }
  });

  it('reports not sent when history says the input is missing', async () => {
    const runtime = new BrowserNaraRuntime();
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel) => {
      if (channel === 'local-db:sessions:get') return { id: 's-1', agentKind: 'claude-code', workingDir: '/w' };
      if (channel === 'maker:input:enqueue') {
        return {
          sessionId: 's-1',
          pendingQueue: [],
          unsentInputs: [{ generation: 'gen-1', item: { clientId: 'c-1', text: 'hello' } }],
        };
      }
      if (channel === 'local-db:messages:around-client-id') {
        throw Object.assign(new Error('[NOT_FOUND] message not found'), { code: 'NOT_FOUND' });
      }
      return null;
    });
    try {
      await expect(
        runtime.sendMessage('dev-1::s-1', 'hello', 'send', [], { clientId: 'c-1' }),
      ).rejects.toMatchObject({ code: INPUT_RETAINED_UNSENT_ERROR_CODE });
    } finally {
      runtime.dispose();
    }
  });
});

describe('mutateUnsentInput after Stop', () => {
  it('drops a retry that has not reached the computer when the task is stopped', async () => {
    const runtime = new BrowserNaraRuntime();
    const stops = (runtime.state as unknown as { threadStopGeneration: Map<string, number> }).threadStopGeneration;
    const dispatched: string[] = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args, opts) => {
      stops.set('dev-1::s-1', (stops.get('dev-1::s-1') ?? 0) + 1);
      (opts as { beforeDispatch?: () => void } | undefined)?.beforeDispatch?.();
      dispatched.push(`${channel}:${JSON.stringify((args as unknown[])[2])}`);
      return { pendingQueue: [], queuePaused: false };
    });
    try {
      await expect(
        runtime.mutateUnsentInput('dev-1::s-1', { action: 'retry', clientId: 'u-1', generation: 'gen-1' }),
      ).rejects.toMatchObject({ code: 'CANCELLED_BY_STOP' });
      await runtime.mutateUnsentInput('dev-1::s-1', { action: 'delete', clientId: 'u-1', generation: 'gen-1' });
      expect(dispatched).toEqual([
        'maker:input:remove:{"unsentInput":{"action":"delete","clientId":"u-1","generation":"gen-1"}}',
      ]);
    } finally {
      runtime.dispose();
    }
  });
});

describe('Orca Worker project capability re-read', () => {
  type Capabilities = Record<string, unknown> | Error;

  function stubLeadHost(read: () => Capabilities) {
    const runtime = new BrowserNaraRuntime();
    const calls: Array<{ channel: string; args: unknown }> = [];
    vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
      calls.push({ channel, args });
      if (channel === 'maker:list-available-agents') return [{ id: 'claude-code' }];
      if (channel === 'maker:get-capabilities') {
        const caps = read();
        if (caps instanceof Error) throw caps;
        return caps;
      }
      if (channel === 'maker:worker:project-context') {
        const directory = Array.isArray(args) ? args[1] : undefined;
        return directory
          ? { directory, baseRepo: '/work/docs', exists: true }
          : {
              recordedDirectory: '/work/app',
              inherited: { directory: '/work/app', baseRepo: '/work/app', exists: true },
              selected: { directory: '/work/app' },
              dialogue: false,
              projects: [{ path: '/work/docs', name: 'docs', missing: false }],
            };
      }
      return { workerId: 'w-1', workerSessionId: 's-w' };
    });
    const sent = () => calls.filter((call) => call.channel === 'maker:worker:create' || call.channel === 'maker:session:enable-orca');
    return { runtime, calls, sent };
  }

  const worker = { role: 'developer', label: 'developer', agent: 'claude-code' as const };
  const full = { supportsOrcaWorkerPermissionMode: true, supportsOrcaWorkerProject: true, supportsOrcaWorkerDialogue: true };

  it('refuses project fields when the Lead host does not declare the project capability', async () => {
    const { runtime, sent } = stubLeadHost(() => ({ supportsOrcaWorkerPermissionMode: true }));
    await expect(
      runtime.createOrcaWorker('dev-1::lead', { ...worker, workingDir: '/work/docs', projectPath: '/work/docs' }),
    ).rejects.toThrow('[ORCA_WORKER_PROJECT_UNSUPPORTED]');
    expect(sent()).toEqual([]);
  });

  it('refuses instead of stripping the fields when the capability read fails', async () => {
    const { runtime, sent } = stubLeadHost(() => new Error('[DEVICE_LINK_TIMEOUT] timed out'));
    await expect(
      runtime.enableOrcaTeam('dev-1::lead', {
        workerAgent: 'claude-code',
        role: 'developer',
        label: 'developer',
        workerDialogue: true,
      }),
    ).rejects.toThrow('[ORCA_WORKER_PROJECT_UNSUPPORTED]');
    expect(sent()).toEqual([]);
  });

  it('refuses a dialogue Worker when only the project capability is declared', async () => {
    const { runtime, sent } = stubLeadHost(() => ({
      supportsOrcaWorkerPermissionMode: true,
      supportsOrcaWorkerProject: true,
    }));
    await expect(runtime.createOrcaWorker('dev-1::lead', { ...worker, workerDialogue: true })).rejects.toThrow(
      '[ORCA_WORKER_PROJECT_UNSUPPORTED]',
    );
    expect(sent()).toEqual([]);
  });

  it('re-reads the capability for every send and passes the fields through untouched', async () => {
    let reads = 0;
    const { runtime, sent } = stubLeadHost(() => {
      reads += 1;
      return reads === 1 ? full : { supportsOrcaWorkerPermissionMode: true };
    });
    await runtime.createOrcaWorker('dev-1::lead', { ...worker, workingDir: '/work/docs', projectPath: '/work/docs' });
    expect(sent()).toEqual([
      {
        channel: 'maker:worker:create',
        args: [{ leadSessionId: 'lead', ...worker, workingDir: '/work/docs', projectPath: '/work/docs' }],
      },
    ]);
    await expect(
      runtime.createOrcaWorker('dev-1::lead', { ...worker, workingDir: '/work/docs', projectPath: '/work/docs' }),
    ).rejects.toThrow('[ORCA_WORKER_PROJECT_UNSUPPORTED]');
    expect(sent()).toHaveLength(1);
  });

  it('sends a dialogue Worker to enable-orca when both capabilities are declared', async () => {
    const { runtime, sent } = stubLeadHost(() => full);
    await runtime.enableOrcaTeam('dev-1::lead', {
      workerAgent: 'claude-code',
      role: 'developer',
      label: 'developer',
      workerDialogue: true,
    });
    expect(sent()).toEqual([
      {
        channel: 'maker:session:enable-orca',
        args: ['lead', { workerAgent: 'claude-code', role: 'developer', label: 'developer', workerDialogue: true }],
      },
    ]);
  });

  it('keeps today\'s behaviour for old hosts when no project field is sent', async () => {
    const { runtime, sent } = stubLeadHost(() => ({ supportsOrcaWorkerPermissionMode: true }));
    await runtime.createOrcaWorker('dev-1::lead', worker);
    await runtime.createOrcaWorker('dev-1::lead', { ...worker, executionDeviceId: 'dev-2', workingDir: '/srv/repo' });
    expect(sent().map((call) => call.args)).toEqual([
      [{ leadSessionId: 'lead', ...worker }],
      [{ leadSessionId: 'lead', ...worker, executionDeviceId: 'dev-2', workingDir: '/srv/repo' }],
    ]);
  });

  it('reads the project support flags, the Lead project context and a probed directory', async () => {
    const { runtime, calls } = stubLeadHost(() => full);
    await expect(runtime.readOrcaWorkerProjectSupport('dev-1')).resolves.toEqual({ project: true, dialogue: true });
    await expect(runtime.getOrcaWorkerProjectContext('dev-1::lead')).resolves.toMatchObject({
      recordedDirectory: '/work/app',
      projects: [{ path: '/work/docs', name: 'docs', missing: false }],
    });
    await expect(runtime.probeOrcaWorkerProject('dev-1::lead', '/work/docs/site')).resolves.toEqual({
      directory: '/work/docs/site',
      baseRepo: '/work/docs',
      exists: true,
    });
    expect(calls.filter((call) => call.channel === 'maker:worker:project-context').map((call) => call.args)).toEqual([
      ['lead'],
      ['lead', '/work/docs/site'],
    ]);
    const failing = stubLeadHost(() => new Error('offline'));
    await expect(failing.runtime.readOrcaWorkerProjectSupport('dev-1')).resolves.toEqual({
      project: false,
      dialogue: false,
    });
  });

  it('evicts unavailable threads from runtime aggregator cache when getThreadSession confirms missing or deleted', async () => {
    const runtime = new BrowserNaraRuntime();
    let listShouldFail = false;
    const events: unknown[] = [];
    const unsub = runtime.onEvent((ev) => {
      if (ev.type === 'threads-changed') events.push(ev.data);
    });
    try {
      vi.spyOn(runtime.controller, 'listDevices').mockResolvedValue([
        {
          deviceId: 'dev-1',
          name: 'Studio',
          online: true,
          remoteControlEnabled: true,
          busy: false,
          platform: 'darwin',
          appVersion: '0.1.155',
          lastSeenAt: Date.now(),
          transport: 'agent-net',
          path: 'direct',
          rttMs: 12,
          linked: true,
          isSelf: false,
        },
      ]);
      vi.spyOn(runtime.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(runtime.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:list') {
          if (listShouldFail) throw new Error('no invoke-result within 12000ms');
          return [
            { id: 's-keep', title: 'Keep', status: 'archived', updatedAt: 2000, createdAt: 1000 },
            { id: 's-gone', title: 'Gone', status: 'archived', updatedAt: 1500, createdAt: 1000 },
          ];
        }
        if (channel === 'local-db:sessions:get') {
          const sid = Array.isArray(args) ? args[0] : undefined;
          if (sid === 's-gone') return null;
          return { id: sid, status: 'active' };
        }
        return [];
      });

      const before = await runtime.listThreads('archived');
      expect(before.threads.map((t) => t.id)).toEqual(['dev-1::s-keep', 'dev-1::s-gone']);

      const lookup = await runtime.getThreadSession('dev-1::s-gone');
      expect(lookup).toEqual({ status: 'missing' });
      expect(events).toContainEqual({ reason: 'missing', threadId: 'dev-1::s-gone' });

      listShouldFail = true;
      const afterFail = await runtime.listThreads('archived');
      expect(afterFail.threads.map((t) => t.id)).toEqual(['dev-1::s-keep']);
    } finally {
      unsub();
      runtime.dispose();
    }
  });

  it('reconciles confirmed active threads into runtime cache and rejects mismatched deleted session ids', async () => {
    const runtime = new BrowserNaraRuntime();
    const events: Array<{ reason: string; threadId?: string }> = [];
    const unsub = runtime.onEvent((ev) => {
      if (ev.type === 'threads-changed') events.push(ev.data);
    });
    const invokedChannels: string[] = [];
    try {
      let listShouldFail = false;
      let getMode: 'active' | 'mismatched-deleted' = 'mismatched-deleted';
      vi.spyOn(runtime.controller, 'listDevices').mockResolvedValue([
        {
          deviceId: 'dev-1',
          name: 'Mac',
          online: true,
          remoteControlEnabled: true,
        },
      ]);
      vi.spyOn(runtime.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(runtime.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        invokedChannels.push(channel);
        if (channel === 'local-db:sessions:list') {
          if (listShouldFail) throw new Error('no invoke-result within 12000ms');
          const status = Array.isArray(args) ? args[1] : undefined;
          if (status === 'archived') {
            return [
              {
                id: 's-keep',
                title: 'Keep',
                status: 'archived',
                archivedAt: '2026-01-01T00:00:00.000Z',
                updatedAt: 2000,
                createdAt: 1000,
              },
            ];
          }
          return [];
        }
        if (channel === 'local-db:sessions:get') {
          if (getMode === 'mismatched-deleted') {
            return { id: 's-other', status: 'deleted' };
          }
          return { id: 's-keep', status: 'active', archivedAt: null, updatedAt: 5000 };
        }
        return [];
      });

      const beforeArchived = await runtime.listThreads('archived');
      expect(beforeArchived.threads.map((t) => t.id)).toEqual(['dev-1::s-keep']);

      const mismatched = await runtime.getThreadSession('dev-1::s-keep');
      expect(mismatched).toEqual({ status: 'unknown' });
      expect(events).not.toContainEqual({ reason: 'missing', threadId: 'dev-1::s-keep' });

      listShouldFail = true;
      const stillArchived = await runtime.listThreads('archived');
      expect(stillArchived.threads.map((t) => t.id)).toEqual(['dev-1::s-keep']);

      getMode = 'active';
      const confirmed = await runtime.getThreadSession('dev-1::s-keep');
      expect(confirmed).toEqual({
        status: 'found',
        session: { id: 's-keep', status: 'active', archivedAt: null, updatedAt: 5000 },
      });
      expect(invokedChannels).not.toContain('local-db:sessions:patch-meta');
      expect(events).toContainEqual({ reason: 'reconcile-active', threadId: 'dev-1::s-keep' });

      const afterArchivedFail = await runtime.listThreads('archived');
      expect(afterArchivedFail.threads).toEqual([]);
      const afterActiveFail = await runtime.listThreads('active');
      expect(afterActiveFail.threads.map((t) => t.id)).toEqual(['dev-1::s-keep']);
      expect(afterActiveFail.threads[0]?.status).toBe('active');
      expect(afterActiveFail.threads[0]?.archivedAt).toBeNull();
      expect(afterActiveFail.threads[0]?.updatedAt).toBe(5000);
    } finally {
      unsub();
      runtime.dispose();
    }
  });

  it('returns unknown from getThreadSession when a newer live patch supersedes an active read', async () => {
    const runtime = new BrowserNaraRuntime();
    const events: Array<{ reason: string; threadId?: string }> = [];
    const unsub = runtime.onEvent((ev) => {
      if (ev.type === 'threads-changed') events.push(ev.data);
    });
    try {
      let listShouldFail = false;
      let resolveSessionGet: ((value: unknown) => void) | null = null;
      vi.spyOn(runtime.controller, 'listDevices').mockResolvedValue([
        {
          deviceId: 'dev-1',
          name: 'Mac',
          online: true,
          remoteControlEnabled: true,
        },
      ]);
      vi.spyOn(runtime.controller, 'ensureLink').mockResolvedValue({} as never);
      vi.spyOn(runtime.controller, 'subscribe').mockResolvedValue(undefined);
      vi.spyOn(runtime.controller, 'invoke').mockImplementation(async (_deviceId, channel, args) => {
        if (channel === 'local-db:sessions:list') {
          if (listShouldFail) throw new Error('no invoke-result within 12000ms');
          const status = Array.isArray(args) ? args[1] : undefined;
          if (status === 'archived') {
            return [
              {
                id: 's-race',
                title: 'Race',
                status: 'archived',
                archivedAt: '2026-01-01T00:00:00.000Z',
                updatedAt: 2000,
                createdAt: 1000,
              },
            ];
          }
          return [];
        }
        if (channel === 'local-db:sessions:get') {
          return new Promise((resolve) => {
            resolveSessionGet = resolve;
          });
        }
        return [];
      });

      const initial = await runtime.listThreads('archived');
      expect(initial.threads.map((t) => t.id)).toEqual(['dev-1::s-race']);

      const lookupPromise = runtime.getThreadSession('dev-1::s-race');
      await vi.waitFor(() => {
        expect(resolveSessionGet).not.toBeNull();
      });

      runtime.aggregator.applyRemotePush('dev-1', 'local-db:sessions:patched', {
        sessionId: 's-race',
        patch: { status: 'archived' },
      });
      resolveSessionGet!({ id: 's-race', status: 'active', archivedAt: null, updatedAt: 5000 });

      const lookup = await lookupPromise;
      expect(lookup).toEqual({ status: 'unknown' });
      expect(events).not.toContainEqual({ reason: 'reconcile-active', threadId: 'dev-1::s-race' });

      listShouldFail = true;
      const stillArchived = await runtime.listThreads('archived');
      expect(stillArchived.threads.map((t) => t.id)).toEqual(['dev-1::s-race']);
    } finally {
      unsub();
      runtime.dispose();
    }
  });
});
