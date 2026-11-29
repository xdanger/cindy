// Basis: PR #1 & #2 review fixes for BrowserNaraRuntime state snapshots, maker:input:enqueue payload shape,
// SessionActivityPhase needs-interaction tracking, and device-roster / login-tab reconciliation.
// Coverage gap: verifies bootstrap() never returns stale cached auth snapshots, queued payloads satisfy
// Desktop requireQueuedMessage, needs-interaction/attention updates BrowserThreadAggregator, and tab/agent
// reconciliation handles disabled/missing options.
// Minimal failing input: calling bootstrap() before and after login, enqueuing a message during an active turn,
// receiving a needs-interaction activity push, or switching to a Pi-only device / email-disabled provider config.
// Tier: unit
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderConfig } from '@cindy/auth-client';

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

import { BrowserNaraRuntime, buildQueuedMessagePayload } from './browserRuntime';
import { BrowserThreadAggregator, makeThreadKey, type ThreadControllerPort } from './threads';
import { reconcileAgentSelection } from '../components/NewThreadModal';
import { reconcileLoginTab } from '../components/LoginView';
import { EMPTY_STREAMING, reconcileStreamingWithMessages } from '../streamingReconcile';

describe('BrowserNaraRuntime & review regressions', () => {
  const origLocalStorage = globalThis.localStorage;
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.stubGlobal('localStorage', createMemoryStorage());
    vi.stubGlobal('window', { location: { origin: 'https://runcindy.com', protocol: 'https:' } });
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
          return [{ id: 's1', title: 'Task 1', updatedAt: 100 }] as T;
        }
        if (channel === 'maker:list-active') {
          return [{ sessionId: 's1', activityPhase: 'needs-interaction', activityAttention: true }] as T;
        }
        return [] as T;
      },
    };

    const agg = new BrowserThreadAggregator(port);
    const snap = await agg.syncAll();
    expect(snap.counts.needsYou).toBe(1);
    expect(snap.threads[0]?.needsYou).toBe(true);
    expect(snap.threads[0]?.waitingOn).toBe('user');

    agg.applyRemotePush('dev-1', 'local-db:sessions:activity', {
      sessionId: 's1',
      phase: 'completed',
      attention: false,
      compactDetail: 'Done',
    });
    const afterDone = agg.getCachedThread(makeThreadKey('dev-1', 's1'));
    expect(afterDone?.needsYou).toBe(false);
    expect(afterDone?.waitingOn).toBe('none');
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
});
