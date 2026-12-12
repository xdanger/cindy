import { describe, expect, it, vi } from 'vitest';
import { MODEL_FAVORITES_GET, PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL } from '@cindy/device-link';
import { REMOTE_CATALOG_TRUST_TTL_MS } from '../../catalogTrust';
import type { RunnerDevice } from '../../types';
import { DeviceConfigSyncStore } from '../deviceConfigStore';
import type { BrowserControllerEvent } from '../runtime/helpers';
import { bindControllerEvents } from '../runtime/wiring';

function makeRunner(deviceId: string, name: string): RunnerDevice {
  return {
    deviceId,
    name,
    online: true,
    remoteControlEnabled: true,
    busy: false,
    platform: 'darwin',
    appVersion: '0.20.0',
    lastSeenAt: 1000,
    transport: 'agent-net',
    path: 'p2p-direct',
    rttMs: 5,
    linked: true,
    isSelf: false,
  };
}

async function flushMicrotasks(ticks = 24): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

describe('DeviceConfigSyncStore reconnect and agents-changed recovery', () => {
  it('refreshes agents, agentCapabilities, agentFastModeCaps, and remote consumers on agents-changed push, and marks stale when inactive', async () => {
    let availableAgents: unknown[] = [{ id: 'claude-code', name: 'Claude Code' }];
    let capsByAgent: Record<string, unknown> = {
      'claude-code': {
        hasFastMode: false,
        availableModels: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', efforts: ['medium'] }],
      },
      codex: {},
      pi: { hasFastMode: false },
    };
    let siblingLabel = 'Sibling Initial';
    let localAgentCalls = 0;
    let localCapCalls = 0;
    let siblingProviderReads = 0;

    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-1') {
        if (channel === 'local-db:recent-workdirs:list') return [{ path: '/work/cindy', exists: true }];
        if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
        if (channel === 'maker:list-available-agents') {
          localAgentCalls += 1;
          return availableAgents;
        }
        if (channel === 'maker:provider:list') {
          return { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }] };
        }
        if (channel === 'maker:get-capabilities') {
          localCapCalls += 1;
          const agent = String(args[0] ?? '');
          return capsByAgent[agent] ?? {};
        }
        if (channel === MODEL_FAVORITES_GET) return [];
        if (channel === 'maker:list-plugin-engines') return [];
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] };
        if (channel === 'maker:model-catalog:read') {
          const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
          if (req?.op === 'locations') {
            return { status: 'complete', locations: [{ agentDeviceId: 'dev-sibling', name: 'Sibling' }] };
          }
          if (req?.op === 'read' && req.agentDeviceId === 'dev-sibling') {
            if (req.channel === 'maker:provider:list') {
              siblingProviderReads += 1;
              return {
                providers: [
                  {
                    id: 'openai',
                    name: siblingLabel,
                    connected: true,
                    remoteInvocationEnabled: true,
                    models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
                  },
                ],
              };
            }
            if (req.channel === 'maker:list-plugin-engines') return [];
          }
        }
      }
      if (deviceId === 'dev-sibling' && channel === 'maker:provider:list') {
        siblingProviderReads += 1;
        return {
          providers: [
            {
              id: 'openai',
              name: siblingLabel,
              connected: true,
              remoteInvocationEnabled: true,
              models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
            },
          ],
        };
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
      getCachedRunners: () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    const release = store.retainDevice('dev-1');
    await store.loadPrimaryMeta('dev-1');
    await store.refreshRemoteCatalogs('dev-1');

    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps).toEqual({
      'claude-code': false,
      pi: false,
    });
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.codex).toBeUndefined();

    availableAgents = [
      { id: 'claude-code', name: 'Claude Code' },
      { id: 'codex', name: 'Codex' },
    ];
    capsByAgent = {
      'claude-code': {
        hasFastMode: true,
        availableModels: [{ id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['high'] }],
      },
      codex: {
        hasFastMode: true,
        availableModels: [{ id: 'gpt-5-4', label: 'GPT-5.4', efforts: ['high'] }],
      },
      pi: {},
    };

    const agentCallsBeforePush = localAgentCalls;
    const capCallsBeforePush = localCapCalls;
    store.handleRemotePush('dev-1', 'maker:agents:changed', {});
    await flushMicrotasks();

    expect(localAgentCalls).toBe(agentCallsBeforePush + 1);
    expect(localCapCalls).toBe(capCallsBeforePush + 3);
    expect(store.getSnapshot('dev-1')?.meta.agents).toHaveLength(2);
    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps).toEqual({
      'claude-code': true,
      codex: true,
    });
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.codex?.availableModels?.[0]?.id).toBe(
      'gpt-5-4',
    );
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.pi).toBeUndefined();

    const siblingReadsBeforePush = siblingProviderReads;
    siblingLabel = 'Sibling After Agent Install';
    store.handleRemotePush('dev-sibling', 'maker:agents:changed', {});
    await flushMicrotasks();

    expect(siblingProviderReads).toBeGreaterThan(siblingReadsBeforePush);
    expect(
      (store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.providers[0] as { name?: string })?.name,
    ).toBe('Sibling After Agent Install');

    release();
    availableAgents = [{ id: 'claude-code', name: 'Claude Code' }];
    capsByAgent = {
      'claude-code': { hasFastMode: false, availableModels: [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6' }] },
      codex: {},
      pi: {},
    };

    const callsBeforeInactivePush = invoke.mock.calls.length;
    store.handleRemotePush('dev-1', 'maker:agents:changed', {});
    await flushMicrotasks();

    expect(invoke.mock.calls.length).toBe(callsBeforeInactivePush);
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(false);
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);

    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(store.getSnapshot('dev-1')?.meta.agents).toHaveLength(1);
    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps).toEqual({ 'claude-code': false });
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.codex).toBeUndefined();
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
  });

  it('keeps providers stale on transient capability failure and recovers on reopen, but does not stick stale on explicit unsupported channels', async () => {
    let claudeCapMode: 'transient' | 'ok' | 'channel-not-allowed' | 'no-handler' = 'transient';
    let providerCalls = 0;
    let agentCalls = 0;
    let capabilityCalls = 0;

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:recent-workdirs:list') return [];
      if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
      if (channel === 'maker:list-available-agents') {
        agentCalls += 1;
        return [{ id: 'claude-code', name: 'Claude Code' }];
      }
      if (channel === 'maker:provider:list') {
        providerCalls += 1;
        return { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }] };
      }
      if (channel === 'maker:get-capabilities') {
        capabilityCalls += 1;
        const agent = String(args[0] ?? '');
        if (claudeCapMode === 'channel-not-allowed') {
          throw Object.assign(new Error('[CHANNEL_NOT_ALLOWED] maker:get-capabilities'), {
            code: 'CHANNEL_NOT_ALLOWED',
          });
        }
        if (claudeCapMode === 'no-handler') {
          throw new Error('[IPC_ERROR] [NOT_FOUND] no local IPC handler for maker:get-capabilities');
        }
        if (agent === 'claude-code' && claudeCapMode === 'transient') {
          throw new Error('[DEVICE_LINK_TIMEOUT] timed out');
        }
        if (agent === 'claude-code') {
          return {
            hasFastMode: true,
            availableModels: [{ id: 'claude-opus-4-6', label: 'Opus 4.6', efforts: ['high'] }],
          };
        }
        if (agent === 'codex') {
          return { hasFastMode: false };
        }
        return {};
      }
      if (channel === MODEL_FAVORITES_GET) return [];
      if (channel === 'maker:list-plugin-engines') return [];
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-legacy', 'Legacy')],
      getCachedRunners: () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-legacy', 'Legacy')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    const releaseDev1 = store.retainDevice('dev-1');
    await store.loadPrimaryMeta('dev-1');
    const afterTransient = store.getSnapshot('dev-1');
    expect(afterTransient?.meta.providers).toHaveLength(1);
    expect(afterTransient?.meta.agentFastModeCaps).toEqual({ codex: false });
    expect(afterTransient?.meta.agentCapabilities?.['claude-code']).toBeUndefined();
    expect(afterTransient?.primaryLoaded).toBe(false);
    expect(afterTransient?.hasStalePrimary).toBe(true);
    expect(afterTransient?.coreReady).toBe(true);
    expect(store.peekLiveProviders('dev-1')).toHaveLength(1);

    claudeCapMode = 'ok';
    const agentCallsBeforeRetry = agentCalls;
    const providerCallsBeforeRetry = providerCalls;
    await store.loadPrimaryMeta('dev-1', { onlyStale: true });

    expect(agentCalls).toBe(agentCallsBeforeRetry);
    expect(providerCalls).toBe(providerCallsBeforeRetry + 1);
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(true);
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
    expect(store.getSnapshot('dev-1')?.coreReady).toBe(true);
    expect(store.peekLiveProviders('dev-1')).toHaveLength(1);
    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps).toEqual({
      'claude-code': true,
      codex: false,
    });
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.['claude-code']?.availableModels?.[0]?.id).toBe(
      'claude-opus-4-6',
    );

    claudeCapMode = 'transient';
    await store.refreshProviders('dev-1', 'trailing');
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);
    expect(store.getSnapshot('dev-1')?.coreReady).toBe(true);
    expect(store.peekLiveProviders('dev-1')).toHaveLength(1);
    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps?.['claude-code']).toBe(true);
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.['claude-code']?.availableModels?.[0]?.id).toBe(
      'claude-opus-4-6',
    );

    claudeCapMode = 'ok';
    const providerCallsBeforeAccept = providerCalls;
    store.handleLinkAccepted('dev-1');
    await flushMicrotasks(40);
    expect(providerCalls).toBe(providerCallsBeforeAccept + 1);
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(true);
    releaseDev1();

    claudeCapMode = 'channel-not-allowed';
    await store.loadPrimaryMeta('dev-legacy');
    expect(store.getSnapshot('dev-legacy')?.primaryLoaded).toBe(true);
    expect(store.getSnapshot('dev-legacy')?.hasStalePrimary).toBe(false);
    expect(store.getSnapshot('dev-legacy')?.coreReady).toBe(true);

    const capCallsBeforeReopen = capabilityCalls;
    await store.loadPrimaryMeta('dev-legacy', { onlyStale: true });
    expect(capabilityCalls).toBe(capCallsBeforeReopen);

    claudeCapMode = 'no-handler';
    await store.loadPrimaryMeta('dev-no-handler');
    expect(store.getSnapshot('dev-no-handler')?.primaryLoaded).toBe(true);
    expect(store.getSnapshot('dev-no-handler')?.hasStalePrimary).toBe(false);
  });

  it('treats unregistered agent capability errors as unavailable without sticking providers stale, and picks them up on agents-changed', async () => {
    let piRegistered = false;
    let providerCalls = 0;

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:recent-workdirs:list') return [];
      if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
      if (channel === 'maker:list-available-agents') {
        return piRegistered
          ? [{ id: 'claude-code' }, { id: 'codex' }, { id: 'pi' }]
          : [{ id: 'claude-code' }, { id: 'codex' }];
      }
      if (channel === 'maker:provider:list') {
        providerCalls += 1;
        return { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }] };
      }
      if (channel === 'maker:get-capabilities') {
        const agent = String(args[0] ?? '');
        if (agent === 'pi') {
          if (!piRegistered) {
            throw new Error(
              "[MAKER_NOT_FOUND] Agent 'pi' is not registered (available: claude-code, codex)",
            );
          }
          return {
            hasFastMode: true,
            availableModels: [{ id: 'pi-model-1', label: 'Pi Model 1', efforts: ['medium'] }],
          };
        }
        return { hasFastMode: agent === 'claude-code' };
      }
      if (channel === MODEL_FAVORITES_GET) return [];
      if (channel === 'maker:list-plugin-engines') return [];
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'Primary')],
      getCachedRunners: () => [makeRunner('dev-1', 'Primary')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    const release = store.retainDevice('dev-1');
    await store.loadPrimaryMeta('dev-1');
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(true);
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
    expect(store.getSnapshot('dev-1')?.coreReady).toBe(true);
    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps).toEqual({
      'claude-code': true,
      codex: false,
    });
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.pi).toBeUndefined();

    const providerCallsBeforeReopen = providerCalls;
    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(providerCalls).toBe(providerCallsBeforeReopen);

    piRegistered = true;
    store.handleRemotePush('dev-1', 'maker:agents:changed', {});
    await flushMicrotasks();

    expect(store.getSnapshot('dev-1')?.meta.agentFastModeCaps).toEqual({
      'claude-code': true,
      codex: false,
      pi: true,
    });
    expect(store.getSnapshot('dev-1')?.meta.agentCapabilities?.pi?.availableModels?.[0]?.id).toBe(
      'pi-model-1',
    );
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
    release();
  });

  it('recovers stale domains and remote catalogs on handleLinkClosed -> handleLinkAccepted, and skips fresh, inactive, or already-in-flight loads', async () => {
    let providerName = 'Anthropic v1';
    let hasFastMode = false;
    let pluginModel = 'gemini-4-neon';
    let siblingName = 'Sibling v1';
    let providerCalls = 0;
    let remoteLocationCalls = 0;
    let releaseInitialProviders: ((value: unknown) => void) | null = null;
    let blockNextProvider = false;

    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-1') {
        if (channel === 'local-db:recent-workdirs:list') return [{ path: '/work/cindy', exists: true }];
        if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') {
          providerCalls += 1;
          if (blockNextProvider) {
            blockNextProvider = false;
            return new Promise((resolve) => {
              releaseInitialProviders = resolve;
            });
          }
          return { providers: [{ id: 'anthropic', name: providerName, connected: true, models: {} }] };
        }
        if (channel === 'maker:get-capabilities') {
          return args[0] === 'claude-code' ? { hasFastMode } : {};
        }
        if (channel === MODEL_FAVORITES_GET) return [];
        if (channel === 'maker:list-plugin-engines') {
          return [
            {
              key: 'antigravity:agy',
              providerId: 'acp-plugin:antigravity:agy',
              name: 'Antigravity',
              availability: { state: 'available' },
              models: [{ id: pluginModel, displayName: pluginModel }],
            },
          ];
        }
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] };
        if (channel === 'maker:model-catalog:read') {
          const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
          if (req?.op === 'locations') {
            remoteLocationCalls += 1;
            return { status: 'complete', locations: [{ agentDeviceId: 'dev-sibling', name: 'Sibling' }] };
          }
          if (req?.op === 'read' && req.agentDeviceId === 'dev-sibling') {
            if (req.channel === 'maker:provider:list') {
              return {
                providers: [
                  {
                    id: 'openai',
                    name: siblingName,
                    connected: true,
                    remoteInvocationEnabled: true,
                    models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
                  },
                ],
              };
            }
            if (req.channel === 'maker:list-plugin-engines') return [];
          }
        }
      }
      if (deviceId === 'dev-sibling' && channel === 'maker:provider:list') {
        return {
          providers: [
            {
              id: 'openai',
              name: siblingName,
              connected: true,
              remoteInvocationEnabled: true,
              models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
            },
          ],
        };
      }
      if (deviceId === 'node-host') {
        if (channel === 'local-db:recent-workdirs:list') return [];
        if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'linux', aliases: [] };
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') return { providers: [] };
        if (channel === 'maker:get-capabilities') return {};
        if (channel === MODEL_FAVORITES_GET) return [];
        if (channel === 'maker:list-plugin-engines') return [];
        if (channel === 'maker:model-catalog:read') {
          remoteLocationCalls += 1;
          throw new Error('[CHANNEL_NOT_ALLOWED] maker:model-catalog:read');
        }
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [
        makeRunner('dev-1', 'Primary'),
        makeRunner('dev-sibling', 'Sibling'),
        makeRunner('node-host', 'Node Host'),
      ],
      getCachedRunners: () => [
        makeRunner('dev-1', 'Primary'),
        makeRunner('dev-sibling', 'Sibling'),
        makeRunner('node-host', 'Node Host'),
      ],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    store.handleLinkAccepted('dev-untracked');
    await flushMicrotasks();
    expect(invoke).not.toHaveBeenCalled();

    const release = store.retainDevice('dev-1');
    blockNextProvider = true;
    const initialLoad = store.loadPrimaryMeta('dev-1');
    store.handleLinkAccepted('dev-1');
    expect(providerCalls).toBe(1);
    expect(remoteLocationCalls).toBe(0);
    releaseInitialProviders!({
      providers: [{ id: 'anthropic', name: providerName, connected: true, models: {} }],
    });
    await initialLoad;
    await flushMicrotasks();
    expect(providerCalls).toBe(1);

    await store.refreshRemoteCatalogs('dev-1');
    const callsWhileFresh = invoke.mock.calls.length;
    store.handleLinkAccepted('dev-1');
    await flushMicrotasks();
    expect(invoke.mock.calls.length).toBe(callsWhileFresh);

    blockNextProvider = true;
    const providerCallsBeforePresence = providerCalls;
    store.handleDevicePresence('dev-1', true, true);
    expect(providerCalls).toBe(providerCallsBeforePresence + 1);
    store.handleLinkAccepted('dev-1');
    releaseInitialProviders!({
      providers: [{ id: 'anthropic', name: providerName, connected: true, models: {} }],
    });
    await flushMicrotasks(20);
    expect(providerCalls).toBe(providerCallsBeforePresence + 1);

    providerName = 'Anthropic v2';
    hasFastMode = true;
    pluginModel = 'gemini-4-pro';
    siblingName = 'Sibling v2';
    store.handleLinkClosed('dev-1');
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);
    expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(false);

    store.handleLinkAccepted('dev-1');
    await flushMicrotasks(40);

    const recovered = store.getSnapshot('dev-1');
    expect(recovered?.primaryLoaded).toBe(true);
    expect(recovered?.hasStalePrimary).toBe(false);
    expect(recovered?.remoteCatalogsFresh).toBe(true);
    expect((recovered?.meta.providers[0] as { name?: string })?.name).toBe('Anthropic v2');
    expect(recovered?.meta.agentFastModeCaps?.['claude-code']).toBe(true);
    expect(recovered?.meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-4-pro');
    expect(
      (recovered?.meta.remoteCatalogs?.[0]?.providers[0] as { name?: string })?.name,
    ).toBe('Sibling v2');

    release();
    store.handleLinkClosed('dev-1');
    const callsWhileInactive = invoke.mock.calls.length;
    store.handleLinkAccepted('dev-1');
    await flushMicrotasks();
    expect(invoke.mock.calls.length).toBe(callsWhileInactive);

    const releaseNode = store.retainDevice('node-host');
    await store.loadPrimaryMeta('node-host');
    await store.refreshRemoteCatalogs('node-host');
    const locCallsBeforeNodeReconnect = remoteLocationCalls;
    store.handleLinkClosed('node-host');
    store.handleLinkAccepted('node-host');
    await flushMicrotasks(16);
    expect(remoteLocationCalls).toBe(locCallsBeforeNodeReconnect);
    expect(store.getSnapshot('node-host')?.primaryLoaded).toBe(true);
    releaseNode();
  });

  it('avoids duplicate remote catalog discovery when composer hydration opens against a closed link and link-accept fires mid-primary load', async () => {
    let remoteLocationCalls = 0;
    let releaseSlowProviders!: (value: unknown) => void;
    let blockNextProviders = false;

    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-1') {
        if (channel === 'local-db:recent-workdirs:list') return [];
        if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') {
          if (blockNextProviders) {
            blockNextProviders = false;
            return new Promise((resolve) => {
              releaseSlowProviders = resolve;
            });
          }
          return { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }] };
        }
        if (channel === 'maker:get-capabilities') return { hasFastMode: true };
        if (channel === MODEL_FAVORITES_GET) return [];
        if (channel === 'maker:list-plugin-engines') return [];
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] };
        if (channel === 'maker:model-catalog:read') {
          const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
          if (req?.op === 'locations') {
            remoteLocationCalls += 1;
            return { status: 'complete', locations: [{ agentDeviceId: 'dev-sibling', name: 'Sibling' }] };
          }
          if (req?.op === 'read' && req.agentDeviceId === 'dev-sibling') {
            if (req.channel === 'maker:list-plugin-engines') return [];
          }
        }
      }
      if (deviceId === 'dev-sibling' && channel === 'maker:provider:list') {
        return {
          providers: [
            {
              id: 'openai',
              name: 'Sibling',
              connected: true,
              remoteInvocationEnabled: true,
              models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
            },
          ],
        };
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
      getCachedRunners: () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    await store.loadPrimaryMeta('dev-1');
    await store.refreshRemoteCatalogs('dev-1');
    store.handleLinkClosed('dev-1');

    const release = store.retainDevice('dev-1');
    const locCallsBeforeHydration = remoteLocationCalls;
    const needsRemote = !store.getSnapshot('dev-1')?.remoteCatalogsFresh;
    expect(needsRemote).toBe(true);

    blockNextProviders = true;
    const composerHydration = store.loadPrimaryMeta('dev-1', { onlyStale: true }).then((meta) => {
      if (!meta.agentsLoadError && needsRemote) {
        return store.refreshRemoteCatalogs('dev-1');
      }
      return undefined;
    });

    store.handleLinkAccepted('dev-1');
    await flushMicrotasks();
    expect(remoteLocationCalls).toBe(locCallsBeforeHydration);

    releaseSlowProviders({
      providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }],
    });
    await composerHydration;
    await flushMicrotasks();

    expect(remoteLocationCalls).toBe(locCallsBeforeHydration + 1);
    expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(true);
    release();
  });

  it('recovers never-loaded remote catalogs on link-accept after an initial agents failure, including when a pre-close agent refresh was in flight', async () => {
    let failAgents = true;
    let blockNextAgents = false;
    let releasePreCloseAgents!: (value: unknown) => void;
    let releasePostReconnectAgents!: (value: unknown) => void;
    let blockPostReconnectAgents = false;
    let remoteLocationCalls = 0;

    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-1') {
        if (channel === 'local-db:recent-workdirs:list') return [];
        if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
        if (channel === 'maker:list-available-agents') {
          if (blockNextAgents) {
            blockNextAgents = false;
            return new Promise((resolve) => {
              releasePreCloseAgents = resolve;
            });
          }
          if (blockPostReconnectAgents) {
            blockPostReconnectAgents = false;
            return new Promise((resolve) => {
              releasePostReconnectAgents = resolve;
            });
          }
          if (failAgents) {
            throw new Error('[NOT_CONNECTED] link unavailable');
          }
          return [{ id: 'claude-code', name: 'Claude Code' }];
        }
        if (channel === 'maker:provider:list') {
          return { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }] };
        }
        if (channel === 'maker:get-capabilities') return { hasFastMode: true };
        if (channel === MODEL_FAVORITES_GET) return [];
        if (channel === 'maker:list-plugin-engines') return [];
        if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] };
        if (channel === 'maker:model-catalog:read') {
          const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
          if (req?.op === 'locations') {
            remoteLocationCalls += 1;
            return { status: 'complete', locations: [{ agentDeviceId: 'dev-sibling', name: 'Sibling' }] };
          }
          if (req?.op === 'read' && req.agentDeviceId === 'dev-sibling') {
            if (req.channel === 'maker:list-plugin-engines') return [];
          }
        }
      }
      if (deviceId === 'dev-sibling' && channel === 'maker:provider:list') {
        return {
          providers: [
            {
              id: 'openai',
              name: 'Sibling Recovered',
              connected: true,
              remoteInvocationEnabled: true,
              models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
            },
          ],
        };
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
      getCachedRunners: () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    const release = store.retainDevice('dev-1');
    await store.loadPrimaryMeta('dev-1');
    expect(store.getSnapshot('dev-1')?.meta.agentsLoadError).toBeTruthy();
    expect(remoteLocationCalls).toBe(0);

    failAgents = false;
    store.handleLinkAccepted('dev-1');
    await flushMicrotasks(40);

    expect(store.getSnapshot('dev-1')?.meta.agentsLoadError).toBeNull();
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(true);
    expect(remoteLocationCalls).toBe(1);
    expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(true);
    expect(
      (store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.providers[0] as { name?: string })
        ?.name,
    ).toBe('Sibling Recovered');

    failAgents = true;
    await store.refreshAgents('dev-1', 'trailing');
    expect(store.getSnapshot('dev-1')?.meta.agentsLoadError).toBeTruthy();

    failAgents = false;
    blockNextAgents = true;
    const preCloseAgentsFlight = store.refreshAgents('dev-1', 'trailing');

    store.handleLinkClosed('dev-1');
    blockPostReconnectAgents = true;
    const locCallsBeforeInFlightReconnect = remoteLocationCalls;
    store.handleLinkAccepted('dev-1');

    releasePreCloseAgents([{ id: 'stale-agent' }]);
    await preCloseAgentsFlight;
    await flushMicrotasks(20);
    expect(remoteLocationCalls).toBe(locCallsBeforeInFlightReconnect);

    releasePostReconnectAgents([{ id: 'claude-code', name: 'Claude Code' }]);
    await flushMicrotasks(40);

    expect(store.getSnapshot('dev-1')?.meta.agentsLoadError).toBeNull();
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(true);
    expect(remoteLocationCalls).toBe(locCallsBeforeInFlightReconnect + 1);
    expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(true);
    release();
  });

  it('refreshes expired remote catalogs on link-accept once the remote catalog trust TTL elapses', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      let siblingLabel = 'Sibling Initial';
      let remoteLocationCalls = 0;

      const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
        if (deviceId === 'dev-1') {
          if (channel === 'local-db:recent-workdirs:list') return [];
          if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
          if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
          if (channel === 'maker:provider:list') {
            return { providers: [{ id: 'anthropic', name: 'Anthropic', connected: true, models: {} }] };
          }
          if (channel === 'maker:get-capabilities') return { hasFastMode: true };
          if (channel === MODEL_FAVORITES_GET) return [];
          if (channel === 'maker:list-plugin-engines') return [];
          if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] };
          if (channel === 'maker:model-catalog:read') {
            const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
            if (req?.op === 'locations') {
              remoteLocationCalls += 1;
              return { status: 'complete', locations: [{ agentDeviceId: 'dev-sibling', name: 'Sibling' }] };
            }
            if (req?.op === 'read' && req.agentDeviceId === 'dev-sibling') {
              if (req.channel === 'maker:list-plugin-engines') return [];
            }
          }
        }
        if (deviceId === 'dev-sibling' && channel === 'maker:provider:list') {
          return {
            providers: [
              {
                id: 'openai',
                name: siblingLabel,
                connected: true,
                remoteInvocationEnabled: true,
                models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
              },
            ],
          };
        }
        return null;
      });

      const store = new DeviceConfigSyncStore({
        invoke,
        listRunners: async () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
        getCachedRunners: () => [makeRunner('dev-1', 'Primary'), makeRunner('dev-sibling', 'Sibling')],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });

      const release = store.retainDevice('dev-1');
      await store.loadPrimaryMeta('dev-1');
      await store.refreshRemoteCatalogs('dev-1');
      expect(remoteLocationCalls).toBe(1);
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(true);

      vi.advanceTimersByTime(REMOTE_CATALOG_TRUST_TTL_MS + 1);
      await store.refreshPlugins('dev-1');
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(false);

      siblingLabel = 'Sibling Refreshed After TTL';
      store.handleLinkAccepted('dev-1');
      await flushMicrotasks(40);

      expect(remoteLocationCalls).toBe(2);
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(true);
      expect(
        (store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.providers[0] as { name?: string })
          ?.name,
      ).toBe('Sibling Refreshed After TTL');
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  it('discards pre-close in-flight refreshPlugins and refreshProviders results and runs fresh post-reconnect reads', async () => {
    let releasePreClosePlugins!: (value: unknown) => void;
    let rejectPreClosePlugins!: (err: Error) => void;
    let releasePreCloseProviders!: (value: unknown) => void;
    let blockNextPlugins = false;
    let blockNextProviders = false;
    let pluginCalls = 0;
    let providerCalls = 0;

    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'local-db:recent-workdirs:list') return [];
      if (channel === 'sidebar-settings:get-project-aliases') return { platform: 'darwin', aliases: [] };
      if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
      if (channel === MODEL_FAVORITES_GET) return [];
      if (channel === 'maker:model-catalog:read') {
        throw new Error('[CHANNEL_NOT_ALLOWED] maker:model-catalog:read');
      }
      if (channel === 'maker:provider:list') {
        providerCalls += 1;
        if (blockNextProviders) {
          blockNextProviders = false;
          return new Promise((resolve) => {
            releasePreCloseProviders = resolve;
          });
        }
        return {
          providers: [{ id: 'anthropic', name: `Anthropic #${providerCalls}`, connected: true, models: {} }],
        };
      }
      if (channel === 'maker:get-capabilities') {
        if (args[0] === 'claude-code') {
          return { hasFastMode: providerCalls >= 3 };
        }
        return {};
      }
      if (channel === 'maker:list-plugin-engines') {
        pluginCalls += 1;
        if (blockNextPlugins) {
          blockNextPlugins = false;
          return new Promise((resolve, reject) => {
            releasePreClosePlugins = resolve;
            rejectPreClosePlugins = reject;
          });
        }
        return [
          {
            key: 'antigravity:agy',
            providerId: 'acp-plugin:antigravity:agy',
            name: 'Antigravity',
            availability: { state: 'available' },
            models: [{ id: `gemini-v${pluginCalls}`, displayName: `Gemini v${pluginCalls}` }],
          },
        ];
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'Primary')],
      getCachedRunners: () => [makeRunner('dev-1', 'Primary')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    const release = store.retainDevice('dev-1');
    await store.loadPrimaryMeta('dev-1');
    await store.refreshRemoteCatalogs('dev-1');
    expect(pluginCalls).toBe(1);
    expect(providerCalls).toBe(1);

    blockNextPlugins = true;
    blockNextProviders = true;
    const stalePluginsFlight = store.refreshPlugins('dev-1');
    const staleProvidersFlight = store.refreshProviders('dev-1');
    expect(pluginCalls).toBe(2);
    expect(providerCalls).toBe(2);

    store.handleLinkClosed('dev-1');
    store.handleLinkAccepted('dev-1');

    releasePreClosePlugins([
      {
        key: 'stale:plugin',
        providerId: 'acp-plugin:stale:plugin',
        name: 'Stale Plugin',
        availability: { state: 'available' },
        models: [{ id: 'stale-model', displayName: 'Stale Model' }],
      },
    ]);
    releasePreCloseProviders({
      providers: [{ id: 'anthropic', name: 'Stale Pre-Close Provider', connected: true, models: {} }],
    });

    await Promise.all([stalePluginsFlight, staleProvidersFlight]);
    await flushMicrotasks(20);

    expect(pluginCalls).toBe(3);
    expect(providerCalls).toBe(3);
    const snap = store.getSnapshot('dev-1');
    expect(snap?.primaryLoaded).toBe(true);
    expect(snap?.hasStalePrimary).toBe(false);
    expect(snap?.coreReady).toBe(true);
    expect(snap?.meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-v3');
    expect((snap?.meta.providers[0] as { name?: string })?.name).toBe('Anthropic #3');
    expect(snap?.meta.agentFastModeCaps?.['claude-code']).toBe(true);

    blockNextPlugins = true;
    const rejectedPluginsFlight = store.refreshPlugins('dev-1');
    expect(pluginCalls).toBe(4);
    store.handleLinkClosed('dev-1');
    store.handleLinkAccepted('dev-1');
    rejectPreClosePlugins(new Error('[LINK_NOT_OPEN] peer link closed'));
    await rejectedPluginsFlight;
    await flushMicrotasks(20);

    expect(pluginCalls).toBe(5);
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(true);
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
    expect(store.getSnapshot('dev-1')?.meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-v5');

    release();
  });

  it('routes controller link-accept events to deviceConfigs.handleLinkAccepted and emits the event', () => {
    let controllerListener: ((ev: BrowserControllerEvent) => void) | null = null;
    const handleLinkAccepted = vi.fn();
    const handleLinkClosed = vi.fn();
    const emit = vi.fn();

    bindControllerEvents({
      controller: {
        onEvent: (listener: (ev: BrowserControllerEvent) => void) => {
          controllerListener = listener;
        },
      },
      deviceConfigs: {
        handleLinkAccepted,
        handleLinkClosed,
      },
      clearConfirmedSubscriptionsForDevice: vi.fn(),
      invalidateUsageProviderList: vi.fn(),
      clearValidatedAnchorsForDevice: vi.fn(),
      dropLiveGenerations: vi.fn(),
      cachedRunners: [],
      prewarmedPrRefs: new Map(),
      inFlightPrRefsPrewarm: new Map(),
      emit,
    } as never);

    const acceptEvent: BrowserControllerEvent = {
      type: 'link-accept',
      data: {
        deviceId: 'dev-1',
        appVersion: '0.20.0',
        allowlistHash: 'hash-1',
        capabilities: [],
      },
    };
    controllerListener?.(acceptEvent);

    expect(handleLinkAccepted).toHaveBeenCalledTimes(1);
    expect(handleLinkAccepted).toHaveBeenCalledWith('dev-1');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(acceptEvent);
  });
});
