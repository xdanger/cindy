/**
 * Tests for DeviceConfigSyncStore real-time push routing, per-domain coalescing,
 * and task-runner-gated remote model discovery.
 *
 * 测试价值
 * - 生产入口与可观察结果：经公开入口 `DeviceConfigSyncStore.loadPrimaryMeta`、
 *   `refreshRemoteCatalogs`、`handleRemotePush`、`getSnapshot` 验证实时推送按 `(deviceId, domain)`
 *   精确刷新与在途合并、Node Host 等不支持远程路由的设备不暴露 `agentDeviceId`、以及并发推送不锁死
 *   `primaryLoaded`／`primaryLoading` 状态。
 * - Bug／规则依据：跨客户端配置同步方案（复用 `sessions` topic 全部 `ACCOUNT_CHANNELS` 推送）及第 2 轮
 *   `codex review` P1（后台刷新接管初次加载锁死提交）与 P2（Node Host 误列远程模型、`maker:model-catalog:changed`
 *   失效通知、推送风暴合并）。
 * - 现有覆盖缺口：此前 Nara 无独立配置同步 Store，也无多推送合并与 `maker:model-catalog:read` 门控单测。
 * - 最小失败输入：在途 `providers` 期间连发 4 次 `maker:provider:changed`、`maker:model-catalog:read` 抛
 *   `CHANNEL_NOT_ALLOWED` 的 Node Host、以及 `maker:new-maker-draft:changed` / `sidebar-settings:project-order-changed` 推送。
 * - tier：unit（纯内存依赖注入，零网络/定时器等待，耗时 < 20ms）。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MODEL_FAVORITES_CHANGED,
  MODEL_FAVORITES_GET,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
} from '@cindy/device-link';
import { diagnosticsReporter } from '../diagnosticsReporter';
import { DeviceConfigSyncStore } from './deviceConfigStore';
import type { RunnerDevice } from '../types';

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

describe('DeviceConfigSyncStore', () => {
  it('coalesces burst push invalidations per (deviceId, domain) and settles primaryLoaded without blocking', async () => {
    let providerCalls = 0;
    let workdirCalls = 0;
    let releaseFirstProvider!: (v: unknown) => void;

    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'local-db:recent-workdirs:list') {
        workdirCalls += 1;
        return [{ path: '/work/cindy', exists: true }];
      }
      if (channel === 'maker:list-available-agents') {
        return [{ id: 'claude-code', name: 'Claude Code' }];
      }
      if (channel === 'maker:provider:list') {
        providerCalls += 1;
        if (providerCalls === 1) {
          return new Promise((resolve) => {
            releaseFirstProvider = resolve;
          });
        }
        return { providers: [{ id: 'anthropic', name: 'Claude', connected: true, models: {} }] };
      }
      if (channel === 'maker:model-favorites:get') return [];
      if (channel === 'maker:list-plugin-engines') return [];
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'siena nara')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena nara')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    const release = store.retainDevice('dev-1');
    const loadPromise = store.loadPrimaryMeta('dev-1');
    // Burst 4 provider change pushes while initial provider load is in flight
    store.handleRemotePush('dev-1', 'maker:provider:changed', { revision: 2 });
    store.handleRemotePush('dev-1', 'maker:provider:changed', { revision: 3 });
    store.handleRemotePush('dev-1', 'maker:provider:changed', { revision: 4 });
    store.handleRemotePush('dev-1', 'maker:provider:changed', { revision: 5 });

    // Only 1 in-flight provider read so far; pushes did NOT trigger duplicate workdir reads
    expect(providerCalls).toBe(1);
    expect(workdirCalls).toBe(1);

    releaseFirstProvider({ providers: [] });
    await loadPromise;

    // Initial primary load MUST settle primaryLoaded=true & primaryLoading=false
    const snap = store.getSnapshot('dev-1');
    expect(snap?.primaryLoaded).toBe(true);
    expect(snap?.primaryLoading).toBe(false);

    // Flush microtasks for the single coalesced trailing refresh
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(providerCalls).toBe(2);
    expect(workdirCalls).toBe(1);
    expect(store.getSnapshot('dev-1')?.meta.providers).toHaveLength(1);

    // Once the composer closes (consumer releases), pushes mark stale with 0 background RPCs
    // and clear coreReady so reopening waits for core domains before unlocking Send.
    release();
    store.handleRemotePush('dev-1', 'maker:provider:changed', { revision: 6 });
    store.handleRemotePush('dev-1', 'local-db:sessions:created', { sessionId: 's-1' });
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(providerCalls).toBe(2);
    expect(workdirCalls).toBe(1);
    expect(store.getSnapshot('dev-1')?.primaryLoaded).toBe(false);
    expect(store.getSnapshot('dev-1')?.coreReady).toBe(false);
    expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);

    // Reopening with onlyStale=true re-reads only the stale domains (providers + workdirs)
    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(providerCalls).toBe(3);
    expect(workdirCalls).toBe(2);
    expect(store.getSnapshot('dev-1')?.coreReady).toBe(true);
    // Clean reopen with onlyStale=true incurs 0 RPCs
    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(providerCalls).toBe(3);
    expect(workdirCalls).toBe(2);
  });

  it('suppresses remote catalogs on Node Host / legacy runners that reject maker:model-catalog:read', async () => {
    const invoke = vi.fn(async (deviceId: string, channel: string) => {
      if (deviceId === 'node-host' && channel === 'maker:model-catalog:read') {
        throw new Error('[CHANNEL_NOT_ALLOWED] maker:model-catalog:read');
      }
      if (deviceId === 'node-host' && channel === 'maker:list-available-agents') {
        return [{ id: 'claude-code', name: 'Claude Code' }];
      }
      if (deviceId === 'node-host' && channel === 'maker:provider:list') return { providers: [] };
      if (deviceId === 'node-host' && channel === 'maker:model-favorites:get') return [];
      if (deviceId === 'node-host' && channel === 'maker:list-plugin-engines') return [];
      if (deviceId === 'node-host' && channel === 'local-db:recent-workdirs:list') return [];
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('node-host', 'Linux Host'), makeRunner('dev-siena', 'siena')],
      getCachedRunners: () => [makeRunner('node-host', 'Linux Host'), makeRunner('dev-siena', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    await store.loadPrimaryMeta('node-host');
    const remote = await store.refreshRemoteCatalogs('node-host');
    expect(remote.remoteCatalogs).toEqual([]);
    // Must NEVER query sibling dev-siena when task runner rejected maker:model-catalog:read
    expect(invoke.mock.calls.some(([id]) => id === 'dev-siena')).toBe(false);
  });

  it('applies inline draft/project-order pushes and routes model-catalog, favorites, and plugin resource invalidations', async () => {
    const changedEvents: Array<{ deviceId: string; domains: readonly string[] }> = [];
    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-1') {
        if (channel === 'local-db:recent-workdirs:list') return [];
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') return { providers: [] };
        if (channel === 'maker:model-favorites:get') return [];
        if (channel === 'maker:list-plugin-engines') return [];
        if (channel === 'maker:model-catalog:read') {
          const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
          if (req?.op === 'locations') {
            return { status: 'complete', locations: [{ agentDeviceId: 'dev-siena', name: 'siena' }] };
          }
          if (req?.op === 'read' && req.agentDeviceId === 'dev-siena' && req.channel === 'maker:list-plugin-engines') {
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                remoteUse: { supported: true, enabled: true },
                models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
              },
            ];
          }
        }
        return null;
      }
      if (deviceId === 'dev-siena' && channel === 'maker:provider:list') {
        return { providers: [] };
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: (deviceId, domains) => changedEvents.push({ deviceId, domains }),
    });

    const release = store.retainDevice('dev-1');
    await store.loadPrimaryMeta('dev-1');
    await store.refreshRemoteCatalogs('dev-1');
    const callsBeforePushes = invoke.mock.calls.length;

    // Inline delta pushes incur 0 RPCs
    store.handleRemotePush('dev-1', 'maker:new-maker-draft:changed', { claudeCode: { effort: 'high' } });
    store.handleRemotePush('dev-1', 'sidebar-settings:project-order-changed', {
      projectOrder: 'custom',
      manualProjectOrder: ['local:/work/cindy'],
    });
    expect(invoke.mock.calls.length).toBe(callsBeforePushes);
    expect(store.getSnapshot('dev-1')?.meta.newMakerDraft).toEqual({ claudeCode: { effort: 'high' } });
    expect(store.getSnapshot('dev-1')?.meta.projectOrder).toEqual({
      projectOrder: 'custom',
      manualProjectOrder: ['local:/work/cindy'],
    });

    // Sibling plugin resource push issues ONLY a single targeted plugin read via task runner (no locations/provider fan-out)
    store.handleRemotePush('dev-siena', REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'plugins' });
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    const callsAfterPluginPush = invoke.mock.calls.slice(callsBeforePushes);
    expect(callsAfterPluginPush).toEqual([
      [
        'dev-1',
        'maker:model-catalog:read',
        [{ op: 'read', agentDeviceId: 'dev-siena', channel: 'maker:list-plugin-engines', args: [] }],
      ],
    ]);

    // Catalog push refreshes remote catalogs
    store.handleRemotePush('dev-1', 'maker:model-catalog:changed', {});
    store.handleRemotePush('dev-siena', MODEL_FAVORITES_CHANGED, {});
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    release();

    expect(changedEvents.some((e) => e.deviceId === 'dev-1' && e.domains.includes('remoteCatalogs'))).toBe(true);
  });

  it('preserves confirmed remote catalogs on transient errors and never persists unread domains as empty', async () => {
    const persistedPreserves: Array<{
      workdirs: boolean;
      agents: boolean;
      providers: boolean;
      favorites: boolean;
      pluginEngines: boolean;
      remoteCatalogs: boolean;
    }> = [];
    let locationsFailTransient = false;
    let pluginReadFailTransient = false;

    const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === 'dev-1') {
        if (channel === 'local-db:recent-workdirs:list') return [{ path: '/work/cindy', exists: true }];
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') return { providers: [] };
        if (channel === 'maker:model-favorites:get') return [];
        if (channel === 'maker:list-plugin-engines') return [];
        if (channel === 'maker:model-catalog:read') {
          const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
          if (req?.op === 'locations') {
            if (locationsFailTransient) throw new Error('Request timed out');
            return { status: 'complete', locations: [{ agentDeviceId: 'dev-siena', name: 'siena' }] };
          }
          if (req?.op === 'read' && req.agentDeviceId === 'dev-siena' && req.channel === 'maker:list-plugin-engines') {
            if (pluginReadFailTransient) throw new Error('Link timeout');
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                remoteUse: { supported: true, enabled: true },
                models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
              },
            ];
          }
        }
      }
      if (deviceId === 'dev-siena' && channel === 'maker:provider:list') {
        return { providers: [] };
      }
      return null;
    });

    const store = new DeviceConfigSyncStore({
      invoke,
      listRunners: async () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: (_id, _meta, preserve) => persistedPreserves.push(preserve),
      onChanged: () => undefined,
    });

    // Early workdir read before other domains load MUST preserve unread domains in IndexedDB
    await store.refreshWorkdirs('dev-1');
    expect(persistedPreserves[0]).toEqual({
      workdirs: false,
      projectAliases: true,
      agents: true,
      providers: true,
      favorites: true,
      pluginEngines: true,
      remoteCatalogs: true,
    });

    // Confirm remote catalog once, then hit a transient locations timeout AND individual source timeout
    await store.loadPrimaryMeta('dev-1');
    const firstRemote = await store.refreshRemoteCatalogs('dev-1');
    expect(firstRemote.remoteCatalogs).toHaveLength(1);

    locationsFailTransient = true;
    const afterTimeout = await store.refreshRemoteCatalogs('dev-1');
    expect(afterTimeout.remoteCatalogs).toHaveLength(1);

    locationsFailTransient = false;
    pluginReadFailTransient = true;
    const afterSourceTimeout = await store.refreshRemoteCatalogs('dev-1');
    expect(afterSourceTimeout.remoteCatalogs).toHaveLength(1);
    expect(afterSourceTimeout.remoteCatalogs[0]?.pluginEngines).toHaveLength(1);
    // Transient source failure marks remote catalogs incomplete so reopen retries
    expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(false);
    // Presence offline event marks tracked device stale without issuing background reads when inactive
    const callsBeforeOffline = invoke.mock.calls.length;
    store.handleDevicePresence('dev-1', false, false);
    expect(invoke.mock.calls.length).toBe(callsBeforeOffline);
    expect(store.getSnapshot('dev-1')?.coreReady).toBe(false);
  });

  // Coverage gap: prior tests did not cover `subscription-accounts:changed` pushes (plugin account
  // login), async `PUT /harnesses` settle races after plugin install/login, `refreshPluginsForPicker`
  // cooldown-gated `maker:refresh-plugin-engines`, `refreshPluginsIfStale`, or `handleLinkClosed`.
  // Minimal failing input: Antigravity installed + account added while modal open without reload.
  it('syncs plugin account logins, settles async PUT /harnesses via follow-up re-read, and ignores usage/load telemetry', async () => {
    vi.useFakeTimers();
    try {
      let pluginState: 'empty' | 'installed_no_account' | 'available_neon' = 'empty';
      let pluginCalls = 0;
      let providerCalls = 0;

      const invoke = vi.fn(async (_deviceId: string, channel: string) => {
        if (channel === 'local-db:recent-workdirs:list') return [];
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
        if (channel === 'maker:provider:list') {
          providerCalls += 1;
          return { providers: [{ id: 'anthropic', name: 'Claude', connected: true, models: {} }] };
        }
        if (channel === 'maker:model-favorites:get') return [];
        if (channel === 'maker:list-plugin-engines') {
          pluginCalls += 1;
          if (pluginState === 'empty') return [];
          if (pluginState === 'installed_no_account') {
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'unknown' },
                models: [],
              },
            ];
          }
          return [
            {
              key: 'antigravity:agy',
              providerId: 'acp-plugin:antigravity:agy',
              name: 'Antigravity',
              availability: { state: 'available' },
              models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
            },
          ];
        }
        return null;
      });

      const store = new DeviceConfigSyncStore({
        invoke,
        listRunners: async () => [makeRunner('dev-1', 'siena nara')],
        getCachedRunners: () => [makeRunner('dev-1', 'siena nara')],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });

      const release = store.retainDevice('dev-1');
      await store.loadPrimaryMeta('dev-1');
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines).toEqual([]);
      const callsAfterInit = pluginCalls;
      const providerCallsAfterInit = providerCalls;

      // High-frequency usage/load updates MUST be ignored (0 RPCs)
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
        change: 'usage',
      });
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
        change: 'load',
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(pluginCalls).toBe(callsAfterInit);
      expect(providerCalls).toBe(providerCallsAfterInit);

      // Step 1: User installs Antigravity (before account login)
      pluginState = 'installed_no_account';
      store.handleRemotePush('dev-1', REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'plugins' });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(pluginCalls).toBe(callsAfterInit + 1);
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines?.[0]?.availability.state).toBe('unknown');

      // Step 2: User adds Antigravity account -> subscription-accounts:changed fires;
      // immediate read still races ahead of PUT /harnesses, then 2.5s follow-up picks up Gemini 4 Neon.
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(pluginCalls).toBe(callsAfterInit + 2);
      expect(providerCalls).toBe(providerCallsAfterInit);

      pluginState = 'available_neon';
      await vi.advanceTimersByTimeAsync(2500);
      expect(pluginCalls).toBe(callsAfterInit + 3);
      const engines = store.getSnapshot('dev-1')?.meta.pluginEngines ?? [];
      expect(engines).toHaveLength(1);
      expect(engines[0]?.availability.state).toBe('available');
      expect(engines[0]?.models.map((m) => m.id)).toEqual(['gemini-4-neon']);

      // Built-in subscription account change refreshes providers, not plugins
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', { providerId: 'anthropic' });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(providerCalls).toBe(providerCallsAfterInit + 1);
      expect(pluginCalls).toBe(callsAfterInit + 3);

      // Closing the modal while a follow-up timer is pending cancels the timer and marks plugins stale
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      const callsBeforeRelease = pluginCalls;
      release();
      await vi.advanceTimersByTimeAsync(3000);
      expect(pluginCalls).toBe(callsBeforeRelease);
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes plugin engines on picker open with cooldown-gated harness refresh, supports focus re-check, discovers new remote sibling plugins, and invalidates on link-closed', async () => {
    vi.useFakeTimers();
    try {
      let siblingHasRemotePlugin = false;
      let listPluginCalls = 0;
      let refreshHarnessCalls = 0;

      const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
        if (deviceId === 'dev-1') {
          if (channel === 'local-db:recent-workdirs:list') return [];
          if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
          if (channel === 'maker:provider:list') return { providers: [] };
          if (channel === 'maker:model-favorites:get') return [];
          if (channel === 'maker:list-plugin-engines') {
            listPluginCalls += 1;
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
              },
            ];
          }
          if (channel === 'maker:refresh-plugin-engines') {
            refreshHarnessCalls += 1;
            return undefined;
          }
          if (channel === 'maker:model-catalog:read') {
            const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
            if (req?.op === 'locations') {
              return { status: 'complete', locations: [{ agentDeviceId: 'dev-siena', name: 'siena' }] };
            }
            if (req?.op === 'read' && req.agentDeviceId === 'dev-siena' && req.channel === 'maker:list-plugin-engines') {
              return siblingHasRemotePlugin
                ? [
                    {
                      key: 'antigravity:agy',
                      providerId: 'acp-plugin:antigravity:agy',
                      name: 'Antigravity',
                      availability: { state: 'available' },
                      remoteUse: { supported: true, enabled: true },
                      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
                    },
                  ]
                : [];
            }
          }
        }
        if (deviceId === 'dev-siena' && channel === 'maker:provider:list') {
          return { providers: [] };
        }
        return null;
      });

      const store = new DeviceConfigSyncStore({
        invoke,
        listRunners: async () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
        getCachedRunners: () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });

      const release = store.retainDevice('dev-1');
      await store.loadPrimaryMeta('dev-1');
      await store.refreshRemoteCatalogs('dev-1');
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs).toEqual([]);

      // Opening model picker triggers list + cooldown-gated maker:refresh-plugin-engines + 2.5s follow-up
      await store.refreshPluginsForPicker('dev-1');
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(refreshHarnessCalls).toBe(1);
      const callsBeforeFollowUp = listPluginCalls;
      await vi.advanceTimersByTimeAsync(2500);
      expect(listPluginCalls).toBe(callsBeforeFollowUp + 1);

      // Second immediate picker open still lists current engines, but respects 60s refresh-plugin-engines cooldown
      await store.refreshPluginsForPicker('dev-1');
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(refreshHarnessCalls).toBe(1);

      // Focus re-check skips within 2s and refreshes once > 2s elapsed
      const callsBeforeFocus = listPluginCalls;
      await store.refreshPluginsIfStale('dev-1', 2000);
      expect(listPluginCalls).toBe(callsBeforeFocus);
      await vi.advanceTimersByTimeAsync(2100);
      await store.refreshPluginsIfStale('dev-1', 2000);
      expect(listPluginCalls).toBe(callsBeforeFocus + 1);

      // Previously unreferenced sibling installs + logs into remote-enabled Antigravity -> dev-1 discovers it
      siblingHasRemotePlugin = true;
      store.handleRemotePush('dev-siena', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      for (let i = 0; i < 16; i += 1) await Promise.resolve();
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs).toHaveLength(1);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines).toHaveLength(1);

      // Link-closed marks all domains stale without issuing immediate RPCs
      const callsBeforeLinkClose = invoke.mock.calls.length;
      store.handleLinkClosed('dev-1');
      expect(invoke.mock.calls.length).toBe(callsBeforeLinkClose);
      expect(store.getSnapshot('dev-1')?.coreReady).toBe(false);
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(false);
      release();
    } finally {
      vi.useRealTimers();
    }
  });

  // Coverage gap: Codex review P2 findings on sibling async PUT /harnesses follow-up,
  // link-epoch fencing of in-flight remote catalog reads, ineligible-source filtering,
  // post-RPC refresh timer start, and hidden-tab deferral.
  it('fences pre-close catalog reads, filters ineligible sources, delays follow-up after refresh RPC, rechecks sibling plugins, and defers while tab hidden', async () => {
    vi.useFakeTimers();
    const originalDocument = globalThis.document;
    try {
      let siblingPluginReady = false;
      let releaseRefreshRpc!: () => void;
      let releasePendingSiblingProvider!: (v: unknown) => void;
      let blockNextSiblingProvider = false;
      let listPluginCalls = 0;

      const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
        if (deviceId === 'dev-1') {
          if (channel === 'local-db:recent-workdirs:list') return [];
          if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
          if (channel === 'maker:provider:list') return { providers: [] };
          if (channel === 'maker:model-favorites:get') return [];
          if (channel === 'maker:list-plugin-engines') {
            listPluginCalls += 1;
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
              },
            ];
          }
          if (channel === 'maker:refresh-plugin-engines') {
            return new Promise<void>((resolve) => {
              releaseRefreshRpc = resolve;
            });
          }
          if (channel === 'maker:model-catalog:read') {
            const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
            if (req?.op === 'locations') {
              return { status: 'complete', locations: [{ agentDeviceId: 'dev-siena', name: 'siena' }] };
            }
            if (req?.op === 'read' && req.agentDeviceId === 'dev-siena' && req.channel === 'maker:list-plugin-engines') {
              return siblingPluginReady
                ? [
                    {
                      key: 'antigravity:agy',
                      providerId: 'acp-plugin:antigravity:agy',
                      name: 'Antigravity',
                      availability: { state: 'available' },
                      remoteUse: { supported: true, enabled: true },
                      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
                    },
                  ]
                : [];
            }
          }
        }
        if (deviceId === 'dev-siena' && channel === 'maker:provider:list') {
          if (blockNextSiblingProvider) {
            blockNextSiblingProvider = false;
            return new Promise((resolve) => {
              releasePendingSiblingProvider = resolve;
            });
          }
          return { providers: [] };
        }
        return null;
      });

      const store = new DeviceConfigSyncStore({
        invoke,
        listRunners: async () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
        getCachedRunners: () => [makeRunner('dev-1', 'siena nara'), makeRunner('dev-siena', 'siena')],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });

      const release = store.retainDevice('dev-1');
      await store.loadPrimaryMeta('dev-1');
      await store.refreshRemoteCatalogs('dev-1');

      // 1. Ineligible source device (not in confirmed locations) MUST NOT trigger remote refresh
      const callsBeforeIneligible = invoke.mock.calls.length;
      store.handleRemotePush('dev-unrelated', 'maker:provider:changed', {});
      store.handleRemotePush('dev-unrelated', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(invoke.mock.calls.length).toBe(callsBeforeIneligible);

      // 2. Sibling plugin account login schedules a 2.5s follow-up so async PUT /harnesses settles
      store.handleRemotePush('dev-siena', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs).toEqual([]);
      siblingPluginReady = true;
      await vi.advanceTimersByTimeAsync(2500);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs).toHaveLength(1);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines).toHaveLength(1);

      // 3. refreshPluginsForPicker waits until maker:refresh-plugin-engines resolves before starting 2.5s timer
      await store.refreshPluginsForPicker('dev-1');
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      const callsWhileRefreshSlow = listPluginCalls;
      await vi.advanceTimersByTimeAsync(5000);
      expect(listPluginCalls).toBe(callsWhileRefreshSlow);
      releaseRefreshRpc();
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      await vi.advanceTimersByTimeAsync(2499);
      expect(listPluginCalls).toBe(callsWhileRefreshSlow);
      await vi.advanceTimersByTimeAsync(1);
      expect(listPluginCalls).toBe(callsWhileRefreshSlow + 1);

      // 4. Pre-close in-flight remote catalog read MUST NOT clear handleLinkClosed invalidation
      blockNextSiblingProvider = true;
      const inFlightRemote = store.refreshRemoteCatalogs('dev-1', { mode: 'trailing' });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      store.handleLinkClosed('dev-1');
      releasePendingSiblingProvider({ providers: [] });
      await inFlightRemote;
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(false);

      // 5. Hidden tab defers push refreshes and only marks affected domains stale
      await store.loadPrimaryMeta('dev-1');
      const callsBeforeHidden = invoke.mock.calls.length;
      Object.defineProperty(globalThis, 'document', {
        value: { visibilityState: 'hidden' },
        configurable: true,
        writable: true,
      });
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      await vi.advanceTimersByTimeAsync(3000);
      expect(invoke.mock.calls.length).toBe(callsBeforeHidden);
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);
      release();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
        writable: true,
      });
      vi.useRealTimers();
    }
  });

  // Coverage gap: round-2 Codex review findings — trailing read after reconnect during in-flight
  // load, preserving mid-flight invalidations, carrying hidden-tab follow-up into visible read,
  // targeted single-sibling plugin insertion without full fan-out, and `{ includeIcons: false }`.
  it('queues trailing read on reconnect, preserves mid-flight invalidations, carries hidden-tab follow-ups, avoids sibling fan-out, and omits plugin icons', async () => {
    vi.useFakeTimers();
    const originalDocument = globalThis.document;
    try {
      let pluginArgsSeen: unknown[][] = [];
      let releaseFirstPluginRead!: (v: unknown) => void;
      let blockNextPluginRead = false;
      let pluginPublished = false;
      let siblingLocationsCalls = 0;
      let otherSiblingCalls = 0;

      const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
        if (deviceId === 'dev-1') {
          if (channel === 'local-db:recent-workdirs:list') return [];
          if (channel === 'maker:list-available-agents') return [{ id: 'claude-code', name: 'Claude Code' }];
          if (channel === 'maker:provider:list') return { providers: [] };
          if (channel === 'maker:model-favorites:get') return [];
          if (channel === 'maker:list-plugin-engines') {
            pluginArgsSeen.push(args);
            if (blockNextPluginRead) {
              blockNextPluginRead = false;
              return new Promise((resolve) => {
                releaseFirstPluginRead = resolve;
              });
            }
            return pluginPublished
              ? [
                  {
                    key: 'antigravity:agy',
                    providerId: 'acp-plugin:antigravity:agy',
                    name: 'Antigravity',
                    availability: { state: 'available' },
                    models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
                  },
                ]
              : [];
          }
          if (channel === 'maker:model-catalog:read') {
            const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string } | undefined;
            if (req?.op === 'locations') {
              siblingLocationsCalls += 1;
              return {
                status: 'complete',
                locations: [
                  { agentDeviceId: 'dev-siena', name: 'siena' },
                  { agentDeviceId: 'dev-other', name: 'other' },
                ],
              };
            }
            if (req?.op === 'read' && req.agentDeviceId === 'dev-other') {
              otherSiblingCalls += 1;
              return [];
            }
            if (req?.op === 'read' && req.agentDeviceId === 'dev-siena' && req.channel === 'maker:list-plugin-engines') {
              return [];
            }
          }
        }
        if (deviceId === 'dev-other' && channel === 'maker:provider:list') {
          otherSiblingCalls += 1;
          return { providers: [] };
        }
        if (deviceId === 'dev-siena' && channel === 'maker:provider:list') {
          return { providers: [] };
        }
        return null;
      });

      const store = new DeviceConfigSyncStore({
        invoke,
        listRunners: async () => [
          makeRunner('dev-1', 'siena nara'),
          makeRunner('dev-siena', 'siena'),
          makeRunner('dev-other', 'other'),
        ],
        getCachedRunners: () => [
          makeRunner('dev-1', 'siena nara'),
          makeRunner('dev-siena', 'siena'),
          makeRunner('dev-other', 'other'),
        ],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });

      const release = store.retainDevice('dev-1');
      await store.loadPrimaryMeta('dev-1');
      await store.refreshRemoteCatalogs('dev-1');

      // 1. Direct plugin reads omit unused icons
      expect(pluginArgsSeen[0]).toEqual([{ includeIcons: false }]);

      // 2. Sibling plugin push for eligible sibling with no entry does NOT fan out to locations or dev-other
      const locBefore = siblingLocationsCalls;
      const otherBefore = otherSiblingCalls;
      store.handleRemotePush('dev-siena', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      await vi.advanceTimersByTimeAsync(2600);
      expect(siblingLocationsCalls).toBe(locBefore);
      expect(otherSiblingCalls).toBe(otherBefore);

      // 3. Reconnect during an in-flight primary read queues a fresh trailing pass for the new epoch
      blockNextPluginRead = true;
      pluginPublished = true;
      const inflight = store.refreshPlugins('dev-1');
      store.handleDevicePresence('dev-1', true, true);
      releaseFirstPluginRead([]);
      await inflight;
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines).toHaveLength(1);

      // 4. Hidden-tab push arriving mid-flight is NOT cleared by the pre-push reply
      pluginPublished = false;
      await store.refreshPlugins('dev-1');
      blockNextPluginRead = true;
      const staleFlight = store.refreshPlugins('dev-1');
      Object.defineProperty(globalThis, 'document', {
        value: { visibilityState: 'hidden' },
        configurable: true,
        writable: true,
      });
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      releaseFirstPluginRead([]);
      await staleFlight;
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);

      // 5. Returning to visible tab runs initial read (before PUT /harnesses), then deferred 2.5s follow-up catches publication
      Object.defineProperty(globalThis, 'document', {
        value: { visibilityState: 'visible' },
        configurable: true,
        writable: true,
      });
      await store.loadPrimaryMeta('dev-1', { onlyStale: true });
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines).toEqual([]);
      pluginPublished = true;
      await vi.advanceTimersByTimeAsync(2500);
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines).toHaveLength(1);
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-4-neon');

      // 6. Badge-only generic `plugins` resource push incurs only 1 immediate read (no 2.5s follow-up when list unchanged)
      const pluginReadsBeforeBadge = pluginArgsSeen.length;
      store.handleRemotePush('dev-1', REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: 'plugins' });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(pluginArgsSeen.length).toBe(pluginReadsBeforeBadge + 1);
      await vi.advanceTimersByTimeAsync(3000);
      expect(pluginArgsSeen.length).toBe(pluginReadsBeforeBadge + 1);

      // 7. Quick modal close + reopen preserves bounded follow-up deadline so async PUT /harnesses still settles
      pluginPublished = false;
      await store.refreshPlugins('dev-1');
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      release();
      const release2 = store.retainDevice('dev-1');
      await store.loadPrimaryMeta('dev-1', { onlyStale: true });
      pluginPublished = true;
      await vi.advanceTimersByTimeAsync(2500);
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines).toHaveLength(1);

      // 8. Joining an invalidated in-flight read on tab return automatically queues a replacement read
      pluginPublished = false;
      await store.refreshPlugins('dev-1');
      blockNextPluginRead = true;
      const preHideFlight = store.refreshPlugins('dev-1');
      Object.defineProperty(globalThis, 'document', {
        value: { visibilityState: 'hidden' },
        configurable: true,
        writable: true,
      });
      store.handleRemotePush('dev-1', 'subscription-accounts:changed', {
        providerId: 'acp-plugin:antigravity:agy',
      });
      Object.defineProperty(globalThis, 'document', {
        value: { visibilityState: 'visible' },
        configurable: true,
        writable: true,
      });
      pluginPublished = true;
      const returnLoad = store.loadPrimaryMeta('dev-1', { onlyStale: true });
      releaseFirstPluginRead([]);
      await Promise.all([preHideFlight, returnLoad]);
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines).toHaveLength(1);

      // 9. Workdir invalidation while hidden is surfaced via `hasStaleWorkdirs`
      Object.defineProperty(globalThis, 'document', {
        value: { visibilityState: 'hidden' },
        configurable: true,
        writable: true,
      });
      store.handleRemotePush('dev-1', 'local-db:recent-workdirs:changed', {});
      expect(store.getSnapshot('dev-1')?.hasStaleWorkdirs).toBe(true);
      release2();
    } finally {
      Object.defineProperty(globalThis, 'document', {
        value: originalDocument,
        configurable: true,
        writable: true,
      });
      vi.useRealTimers();
    }
  });

  // Coverage gap: direct `maker:plugin-engines:changed` and `provider-group:changed` invalidations
  // emitted by newer Desktop / Node Host versions must refresh immediately without scheduling
  // redundant 2.5s follow-up timers, and mark stale without RPCs when inactive.
  // Minimal failing input: active runner + sibling consumer receiving `maker:plugin-engines:changed`
  // and `provider-group:changed`, plus inactive runner marking stale only.
  // Tier: unit (fake timers, in-memory invoke stub).
  it('handles direct maker:plugin-engines:changed and provider-group:changed pushes without redundant follow-up timers', async () => {
    vi.useFakeTimers();
    try {
      let localModel = 'gemini-4-neon';
      let siblingModel = 'deepseek-v4';
      let providerLabel = 'OpenAI v1';
      let localPluginReads = 0;
      let localProviderReads = 0;
      let siblingPluginReads = 0;
      let siblingProviderReads = 0;

      let failNextSiblingPluginRead = false;
      const store = new DeviceConfigSyncStore({
        invoke: async <T,>(deviceId: string, channel: string, args: unknown[]) => {
          if (channel === 'maker:list-plugin-engines') {
            localPluginReads += 1;
            return [
              {
                key: 'antigravity:agy',
                providerId: 'acp-plugin:antigravity:agy',
                name: 'Antigravity',
                availability: { state: 'available' },
                models: [{ id: localModel, displayName: localModel, efforts: ['high'], defaultEffort: 'high' }],
                permissionModes: [{ id: 'ask', displayName: 'Ask' }],
                defaultPermissionMode: 'ask',
              },
            ] as T;
          }
          if (channel === 'maker:provider:list') {
            if (deviceId === 'dev-1') {
              localProviderReads += 1;
              return {
                providers: [
                  {
                    id: 'openai',
                    name: providerLabel,
                    connected: true,
                    models: { codex: [{ id: 'gpt-5', label: 'GPT-5' }] },
                  },
                ],
              } as T;
            }
            siblingProviderReads += 1;
            return { providers: [] } as T;
          }
          if (channel === 'maker:get-capabilities') return { availableModels: [] } as T;
          if (channel === 'maker:list-available-agents') return [{ kind: 'codex', available: true }] as T;
          if (channel === MODEL_FAVORITES_GET) return [] as T;
          if (channel === 'local-db:recent-workdirs:list') return [] as T;
          if (channel === PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL) return { shares: [] } as T;
          if (channel === 'maker:model-catalog:read') {
            const req = args[0] as { op?: string; agentDeviceId?: string; channel?: string };
            if (req.op === 'locations') {
              return { status: 'complete', locations: [{ agentDeviceId: 'dev-sibling', name: 'Sibling' }] } as T;
            }
            if (req.op === 'read' && req.agentDeviceId === 'dev-sibling') {
              if (req.channel === 'maker:list-plugin-engines') {
                siblingPluginReads += 1;
                if (failNextSiblingPluginRead) {
                  failNextSiblingPluginRead = false;
                  throw new Error('timeout');
                }
                return [
                  {
                    key: 'dsh:dsh',
                    providerId: 'acp-plugin:dsh:dsh',
                    name: 'DeepSeek Harness',
                    availability: { state: 'available' },
                    remoteUse: { supported: true, enabled: true },
                    models: [{ id: siblingModel, displayName: siblingModel }],
                    permissionModes: [{ id: 'ask', displayName: 'Ask' }],
                    defaultPermissionMode: 'ask',
                  },
                ] as T;
              }
              if (req.channel === 'maker:provider:list') {
                siblingProviderReads += 1;
                return { providers: [] } as T;
              }
            }
          }
          return null as T;
        },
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
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-4-neon');
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines[0]?.models[0]?.id).toBe('deepseek-v4');

      // 1. Direct `maker:plugin-engines:changed` on active device refreshes immediately with zero follow-up timer
      const localReadsBefore = localPluginReads;
      const providerReadsBefore = localProviderReads;
      localModel = 'gemini-4-pro';
      store.handleRemotePush('dev-1', 'maker:plugin-engines:changed', {});
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(localPluginReads).toBe(localReadsBefore + 1);
      expect(localProviderReads).toBe(providerReadsBefore);
      expect(store.getSnapshot('dev-1')?.meta.pluginEngines?.[0]?.models[0]?.id).toBe('gemini-4-pro');
      await vi.advanceTimersByTimeAsync(5000);
      expect(localPluginReads).toBe(localReadsBefore + 1);

      // 2. Direct `maker:plugin-engines:changed` + relayed `maker:controlled-plugin-engines:changed`
      // arriving back-to-back coalesce into a single routed sibling plugin read (no 2.5s timer)
      const siblingPluginBefore = siblingPluginReads;
      const siblingProviderBefore = siblingProviderReads;
      siblingModel = 'deepseek-v5';
      store.handleRemotePush('dev-sibling', 'maker:plugin-engines:changed', {});
      store.handleRemotePush('dev-1', 'maker:controlled-plugin-engines:changed', {});
      await vi.advanceTimersByTimeAsync(100);
      expect(siblingPluginReads).toBe(siblingPluginBefore + 1);
      expect(siblingProviderReads).toBe(siblingProviderBefore);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines[0]?.models[0]?.id).toBe('deepseek-v5');
      await vi.advanceTimersByTimeAsync(5000);
      expect(siblingPluginReads).toBe(siblingPluginBefore + 1);

      // 2b. Standalone relayed `maker:controlled-plugin-engines:changed` from task runner updates routed sibling plugins without re-reading local plugins
      const localBeforeRelayed = localPluginReads;
      const siblingBeforeRelayed = siblingPluginReads;
      siblingModel = 'deepseek-v5-relayed';
      store.handleRemotePush('dev-1', 'maker:controlled-plugin-engines:changed', {});
      await vi.advanceTimersByTimeAsync(100);
      expect(localPluginReads).toBe(localBeforeRelayed);
      expect(siblingPluginReads).toBe(siblingBeforeRelayed + 1);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines[0]?.models[0]?.id).toBe('deepseek-v5-relayed');

      // 3. Transient sibling plugin refresh failure retains display catalog and marks only that sibling stale,
      // then a subsequent successful targeted refresh clears that stale marker without a full discovery pass
      failNextSiblingPluginRead = true;
      store.handleRemotePush('dev-sibling', 'maker:plugin-engines:changed', {});
      await vi.advanceTimersByTimeAsync(100);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines[0]?.models[0]?.id).toBe('deepseek-v5-relayed');
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(false);
      siblingModel = 'deepseek-v6';
      store.handleRemotePush('dev-sibling', 'maker:plugin-engines:changed', {});
      await vi.advanceTimersByTimeAsync(100);
      expect(store.getSnapshot('dev-1')?.meta.remoteCatalogs?.[0]?.pluginEngines[0]?.models[0]?.id).toBe('deepseek-v6');
      expect(store.getSnapshot('dev-1')?.remoteCatalogsFresh).toBe(true);

      // 4. `provider-group:changed` on active device refreshes providers
      providerLabel = 'OpenAI Group Updated';
      const provBefore = localProviderReads;
      store.handleRemotePush('dev-1', 'provider-group:changed', {});
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(localProviderReads).toBe(provBefore + 1);
      expect(store.getSnapshot('dev-1')?.meta.providers[0]?.name).toBe('OpenAI Group Updated');

      // 5. Inactive device marks stale with 0 RPCs BEFORE the 10s plugin TTL expires (tested separately per channel)
      await store.loadPrimaryMeta('dev-1');
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
      release();
      const readsBeforePluginInactive = localPluginReads + localProviderReads;
      store.handleRemotePush('dev-1', 'maker:plugin-engines:changed', {});
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(localPluginReads + localProviderReads).toBe(readsBeforePluginInactive);
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);

      await store.loadPrimaryMeta('dev-1');
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(false);
      const readsBeforeGroupInactive = localPluginReads + localProviderReads;
      store.handleRemotePush('dev-1', 'provider-group:changed', {});
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
      expect(localPluginReads + localProviderReads).toBe(readsBeforeGroupInactive);
      expect(store.getSnapshot('dev-1')?.hasStalePrimary).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Basis: DeviceConfigSyncStore must keep custom Desktop project aliases live for NewThreadModal,
  // reuse seeded live aliases with 0 duplicate RPCs, fall back to legacy list channel when needed,
  // and react to `local-db:project-aliases:changed` pushes (active refresh vs inactive stale mark).
  // Coverage gap: prior DeviceConfigSyncStore tests only exercised workdirs/agents/providers/plugins.
  // Minimal failing input: active device receiving `local-db:project-aliases:changed` push or
  // legacy host rejecting `sidebar-settings:get-project-aliases` with `CHANNEL_NOT_ALLOWED`.
  // Tier: unit
  it('syncs projectAliases with legacy fallback, respects seeded live aliases, and handles push invalidation', async () => {
    let aliasLabel = 'Cindy Main';
    let aliasGetCalls = 0;
    let legacyFallbackHost = false;
    let transientFailure = false;

    const store = new DeviceConfigSyncStore({
      invoke: async <T,>(_deviceId: string, channel: string) => {
        if (channel === 'sidebar-settings:get-project-aliases') {
          aliasGetCalls += 1;
          if (legacyFallbackHost) {
            throw new Error('[CHANNEL_NOT_ALLOWED] unsupported');
          }
          if (transientFailure) {
            throw new Error('timeout');
          }
          return {
            platform: 'darwin',
            aliases: [{ projectKey: 'local:/Users/dev/Work/cindy', alias: aliasLabel }],
          } as T;
        }
        if (channel === 'local-db:project-aliases:list') {
          return [{ projectKey: 'local:/Users/dev/Work/cindy', alias: 'Legacy Alias' }] as T;
        }
        if (channel === 'local-db:recent-workdirs:list') return [] as T;
        if (channel === 'maker:list-available-agents') return [{ kind: 'codex', available: true }] as T;
        if (channel === 'maker:provider:list') return { providers: [] } as T;
        if (channel === 'maker:get-capabilities') return { availableModels: [] } as T;
        if (channel === MODEL_FAVORITES_GET) return [] as T;
        if (channel === 'maker:list-plugin-engines') return [] as T;
        return null as T;
      },
      listRunners: async () => [makeRunner('dev-1', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    // 1. Seeded live aliases satisfy `onlyStale: true` with 0 duplicate alias RPCs
    store.seedProjectAliases(
      'dev-1',
      { platform: 'darwin', aliases: [['local:/Users/dev/Work/cindy', 'Seeded Alias']] },
      { live: true },
    );
    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(aliasGetCalls).toBe(0);
    expect(store.getSnapshot('dev-1')?.hasStaleProjectAliases).toBe(false);
    expect(store.peekProjectAliases('dev-1')?.aliases).toEqual([
      ['local:/Users/dev/Work/cindy', 'Seeded Alias'],
    ]);

    // 2. Active consumer refreshes immediately on `local-db:project-aliases:changed`
    const release = store.retainDevice('dev-1');
    aliasLabel = 'Renamed In Desktop';
    store.handleRemotePush('dev-1', 'local-db:project-aliases:changed', {});
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    expect(aliasGetCalls).toBe(1);
    expect(store.peekProjectAliases('dev-1')?.aliases).toEqual([
      ['local:/Users/dev/Work/cindy', 'Renamed In Desktop'],
    ]);

    // 3. Transient failure preserves cached aliases and marks stale
    transientFailure = true;
    await store.refreshProjectAliases('dev-1');
    expect(store.getSnapshot('dev-1')?.hasStaleProjectAliases).toBe(true);
    expect(store.peekProjectAliases('dev-1')?.aliases).toEqual([
      ['local:/Users/dev/Work/cindy', 'Renamed In Desktop'],
    ]);
    transientFailure = false;

    // 4. Legacy host falls back to `local-db:project-aliases:list`
    legacyFallbackHost = true;
    await store.refreshProjectAliases('dev-1');
    expect(store.getSnapshot('dev-1')?.hasStaleProjectAliases).toBe(false);
    expect(store.peekProjectAliases('dev-1')?.aliases).toEqual([
      ['local:/Users/dev/Work/cindy', 'Legacy Alias'],
    ]);

    // 5. Inactive consumer marks stale without issuing RPC
    release();
    const callsBeforeInactive = aliasGetCalls;
    store.handleRemotePush('dev-1', 'local-db:project-aliases:changed', {});
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    expect(aliasGetCalls).toBe(callsBeforeInactive);
    expect(store.getSnapshot('dev-1')?.hasStaleProjectAliases).toBe(true);

    // 6. Legacy Windows fallback via fetchProjectAliasesForSync preserves passed platform
    const winRes = await store.fetchProjectAliasesForSync('dev-1', {
      force: true,
      platform: 'win32',
    });
    expect(winRes.ok).toBe(true);
    expect(winRes.snapshot?.platform).toBe('win32');

    // 7. Invalidated in-flight refresh drops its rejected payload instead of returning stale data
    legacyFallbackHost = false;
    let resolveBlocked!: (value: unknown) => void;
    const blockedStore = new DeviceConfigSyncStore({
      invoke: <T,>() =>
        new Promise<T>((resolve) => {
          resolveBlocked = (v) => resolve(v as T);
        }),
      listRunners: async () => [makeRunner('dev-1', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });
    const inFlight = blockedStore.refreshProjectAliases('dev-1');
    blockedStore.handleLinkClosed('dev-1');
    resolveBlocked({
      platform: 'darwin',
      aliases: [{ projectKey: 'local:/Users/dev/Work/cindy', alias: 'Stale Rejected' }],
    });
    expect(await inFlight).toBeNull();
    expect(blockedStore.peekProjectAliases('dev-1')).toBeNull();
  });

  it('keeps project icons with the aliases and reports a change of icon alone', async () => {
    let icon = 'symbol:Sparkles:purple';
    const changes: string[][] = [];
    const store = new DeviceConfigSyncStore({
      invoke: async <T,>(_deviceId: string, channel: string) => {
        if (channel === 'sidebar-settings:get-project-aliases') {
          return {
            platform: 'darwin',
            settingsSupported: true,
            aliases: [],
            icons: { 'local:/work/cindy': icon },
          } as T;
        }
        return null as T;
      },
      listRunners: async () => [makeRunner('dev-1', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: (_deviceId, domains) => changes.push([...domains]),
    });

    const first = await store.fetchProjectAliasesForSync('dev-1', { force: true });
    expect(first.snapshot?.icons).toEqual([['local:/work/cindy', 'symbol:Sparkles:purple']]);
    icon = '🐎';
    const second = await store.fetchProjectAliasesForSync('dev-1', { force: true });
    expect(second.snapshot?.icons).toEqual([['local:/work/cindy', '🐎']]);
    expect(changes.filter((domains) => domains.includes('projectAliases'))).toHaveLength(2);
  });

  it('restores project icons from cached runner metadata', () => {
    const store = new DeviceConfigSyncStore({
      invoke: async <T,>() => null as T,
      listRunners: async () => [makeRunner('dev-1', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });
    store.hydrateFromCache('dev-1', {
      workdirs: [],
      agents: [],
      providers: [],
      projectAliases: { platform: 'darwin', aliases: [], icons: [['local:/work/cindy', '🐎']] },
    });
    expect(store.peekProjectAliases('dev-1')?.icons).toEqual([['local:/work/cindy', '🐎']]);
  });

  it('reads the project order once, treats a push as a cue to read again, and reads again after reconnect', async () => {
    let answer: unknown = { authoritative: true, projectOrder: 'custom', manualProjectOrder: ['local:/w/a'] };
    let mode: 'answer' | 'hold' | 'timeout' | 'unsupported' = 'answer';
    let release!: () => void;
    let reads = 0;
    const store = new DeviceConfigSyncStore({
      invoke: async <T,>(_deviceId: string, channel: string) => {
        if (channel !== 'sidebar-settings:get-project-order') return null as T;
        reads += 1;
        if (mode === 'timeout') throw new Error('timeout');
        if (mode === 'unsupported') throw new Error('[CHANNEL_NOT_ALLOWED] nope');
        if (mode === 'hold') await new Promise<void>((resolve) => (release = resolve));
        return answer as T;
      },
      listRunners: async () => [makeRunner('dev-1', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    expect(await store.readProjectOrder('dev-1')).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/a'] });
    expect(await store.readProjectOrder('dev-1')).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/a'] });
    expect(reads).toBe(1);

    store.handleDevicePresence('dev-1', false, false);
    mode = 'timeout';
    expect(await store.readProjectOrder('dev-1')).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/a'] });
    expect(reads).toBe(2);

    mode = 'hold';
    answer = { authoritative: true, projectOrder: 'custom', manualProjectOrder: ['local:/w/old'] };
    const inFlight = store.readProjectOrder('dev-1');
    await Promise.resolve();
    store.handleRemotePush('dev-1', 'sidebar-settings:project-order-changed', {
      projectOrder: 'custom',
      manualProjectOrder: ['local:/w/new'],
    });
    const joined = store.readProjectOrder('dev-1');
    mode = 'answer';
    answer = { authoritative: true, projectOrder: 'custom', manualProjectOrder: ['local:/w/new'] };
    release();
    expect(await inFlight).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/new'] });
    expect(await joined).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/new'] });

    store.handleRemotePush('dev-1', 'sidebar-settings:project-order-changed', {
      projectOrder: 'custom',
      manualProjectOrder: ['local:/w/unverified'],
    });
    mode = 'timeout';
    expect(await store.readProjectOrder('dev-1')).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/new'] });
    mode = 'answer';
    answer = { authoritative: false, available: true, projectOrder: 'activity', manualProjectOrder: [] };
    expect(await store.readProjectOrder('dev-1')).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/new'] });
    answer = { authoritative: true, projectOrder: 'custom', manualProjectOrder: ['local:/w/device'] };
    const readsBefore = reads;
    expect(await store.readProjectOrder('dev-1')).toEqual({ projectOrder: 'custom', manualProjectOrder: ['local:/w/device'] });
    expect(reads).toBe(readsBefore + 1);

    store.handleDevicePresence('dev-1', true, true);
    mode = 'unsupported';
    expect(await store.readProjectOrder('dev-1')).toEqual({});
  });

  it('asks the device again once a confirmed project order is half a minute old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      let keys = ['local:/w/a'];
      let reads = 0;
      const store = new DeviceConfigSyncStore({
        invoke: async <T,>(_deviceId: string, channel: string) => {
          if (channel !== 'sidebar-settings:get-project-order') return null as T;
          reads += 1;
          return { authoritative: true, projectOrder: 'custom', manualProjectOrder: keys } as T;
        },
        listRunners: async () => [makeRunner('dev-1', 'siena')],
        getCachedRunners: () => [makeRunner('dev-1', 'siena')],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });
      await store.readProjectOrder('dev-1');
      keys = ['local:/w/b'];
      vi.setSystemTime(Date.now() + 10_000);
      expect((await store.readProjectOrder('dev-1'))?.manualProjectOrder).toEqual(['local:/w/a']);
      vi.setSystemTime(Date.now() + 25_000);
      expect((await store.readProjectOrder('dev-1'))?.manualProjectOrder).toEqual(['local:/w/b']);
      expect(reads).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('saves a read that confirms a pushed project order', async () => {
    const saved: unknown[] = [];
    const store = new DeviceConfigSyncStore({
      invoke: async <T,>(_deviceId: string, channel: string) =>
        (channel === 'sidebar-settings:get-project-order'
          ? { authoritative: true, projectOrder: 'custom', manualProjectOrder: ['local:/w/b'] }
          : null) as T,
      listRunners: async () => [makeRunner('dev-1', 'siena')],
      getCachedRunners: () => [makeRunner('dev-1', 'siena')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => saved.push(store.peekConfirmedProjectOrder('dev-1')),
      onChanged: () => undefined,
    });
    store.seedProjectOrder('dev-1', { projectOrder: 'custom', manualProjectOrder: ['local:/w/a'] });
    store.handleRemotePush('dev-1', 'sidebar-settings:project-order-changed', {
      projectOrder: 'custom',
      manualProjectOrder: ['local:/w/b'],
    });
    saved.length = 0;
    await store.readProjectOrder('dev-1');
    expect(saved).toEqual([{ projectOrder: 'custom', manualProjectOrder: ['local:/w/b'] }]);
  });

  it('tracks incomplete workdirs without clearing prior dirs, records sanitized diagnostics, and backs off paced picker refreshes', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
      let mode: 'ok' | 'timeout' | 'malformed' | 'unsupported' = 'ok';
      let calls = 0;
      const logs: Array<{ level: string; message: string }> = [];
      const diagSpy = vi.spyOn(diagnosticsReporter, 'record').mockImplementation(() => undefined);
      const changed: Array<readonly string[]> = [];
      const store = new DeviceConfigSyncStore({
        invoke: async <T,>(_deviceId: string, channel: string) => {
          if (channel !== 'local-db:recent-workdirs:list') return null as T;
          calls += 1;
          if (mode === 'timeout') {
            throw Object.assign(new Error('Request timed out reading /secret/project'), {
              code: 'INVOKE_TIMEOUT',
            });
          }
          if (mode === 'malformed') return { unexpected: true } as T;
          if (mode === 'unsupported') {
            throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel denied');
          }
          return [{ path: '/secret/project', exists: true }] as T;
        },
        listRunners: async () => [makeRunner('dev-1', 'mac')],
        getCachedRunners: () => [makeRunner('dev-1', 'mac')],
        getScopeGeneration: () => 1,
        recordLog: (level, message) => logs.push({ level, message }),
        onMetaUpdated: () => undefined,
        onChanged: (_id, domains) => changed.push(domains),
      });

      expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
        '/secret/project',
      ]);
      expect(calls).toBe(1);
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);

      vi.advanceTimersByTime(29_999);
      expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
        '/secret/project',
      ]);
      expect(calls).toBe(1);

      store.handleRemotePush('dev-1', 'local-db:recent-workdirs:changed', {});
      expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
        '/secret/project',
      ]);
      expect(calls).toBe(2);

      mode = 'timeout';
      vi.advanceTimersByTime(30_000);
      await expect(store.refreshWorkdirs('dev-1', 'join', { paced: true })).rejects.toThrow();
      expect(calls).toBe(3);
      expect(store.peekWorkdirs('dev-1')).toEqual(['/secret/project']);
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(true);
      expect(store.getSnapshot('dev-1')?.meta.workdirsLoadError).toBe('SYNC_TIMEOUT');
      expect(changed.at(-1)).toEqual(['workdirs']);
      expect(logs.at(-1)?.level).toBe('warn');
      expect(logs.at(-1)?.message).not.toContain('/secret/project');
      expect(diagSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          level: 'warn',
          category: 'sync-error',
          code: 'SYNC_TIMEOUT',
          runnerId: 'dev-1',
          meta: expect.objectContaining({ phase: 'workdirs', retryCount: 1 }),
        }),
      );

      vi.advanceTimersByTime(59_999);
      expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
        '/secret/project',
      ]);
      expect(calls).toBe(3);

      vi.advanceTimersByTime(1);
      await expect(store.refreshWorkdirs('dev-1', 'join', { paced: true })).rejects.toThrow();
      expect(calls).toBe(4);

      vi.advanceTimersByTime(119_999);
      await store.refreshWorkdirs('dev-1', 'join', { paced: true });
      expect(calls).toBe(4);

      store.handleDevicePresence('dev-1', true, true);
      mode = 'malformed';
      expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
        '/secret/project',
      ]);
      expect(calls).toBe(5);
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(true);

      mode = 'unsupported';
      await expect(store.refreshWorkdirs('dev-1')).rejects.toThrow();
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);
      expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
        '/secret/project',
      ]);
      expect(calls).toBe(6);

      mode = 'ok';
      expect(await store.refreshWorkdirs('dev-1')).toEqual(['/secret/project']);
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);
      expect(store.getSnapshot('dev-1')?.meta.workdirsLoadError).toBeUndefined();
      diagSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects malformed workdir rows while accepting genuinely empty lists as authoritative', async () => {
    let payload: unknown = [{ path: '/work/a', exists: true }];
    const store = new DeviceConfigSyncStore({
      invoke: async <T,>(_deviceId: string, channel: string) =>
        (channel === 'local-db:recent-workdirs:list' ? payload : null) as T,
      listRunners: async () => [makeRunner('dev-1', 'mac')],
      getCachedRunners: () => [makeRunner('dev-1', 'mac')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    expect(await store.refreshWorkdirs('dev-1')).toEqual(['/work/a']);
    expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);

    payload = [{}];
    expect(await store.refreshWorkdirs('dev-1')).toEqual(['/work/a']);
    expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(true);
    expect(store.peekWorkdirs('dev-1')).toEqual(['/work/a']);

    payload = [];
    expect(await store.refreshWorkdirs('dev-1')).toEqual([]);
    expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);
  });

  it('paces workdir refreshes during onlyStale loadPrimaryMeta while allowing forced and post-success invalidated reads', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
      let workdirCalls = 0;
      let pluginCalls = 0;
      let failWorkdirs = true;
      const store = new DeviceConfigSyncStore({
        invoke: async <T,>(_deviceId: string, channel: string) => {
          if (channel === 'local-db:recent-workdirs:list') {
            workdirCalls += 1;
            if (failWorkdirs) throw new Error('Request timed out');
            return [{ path: '/work/a', exists: true }] as T;
          }
          if (channel === 'maker:list-available-agents') return [{ id: 'claude-code' }] as T;
          if (channel === 'maker:provider:list') return { providers: [] } as T;
          if (channel === 'maker:model-favorites:get') return [] as T;
          if (channel === 'maker:list-plugin-engines') {
            pluginCalls += 1;
            return [] as T;
          }
          return null as T;
        },
        listRunners: async () => [makeRunner('dev-1', 'mac')],
        getCachedRunners: () => [makeRunner('dev-1', 'mac')],
        getScopeGeneration: () => 1,
        recordLog: () => undefined,
        onMetaUpdated: () => undefined,
        onChanged: () => undefined,
      });

      await store.loadPrimaryMeta('dev-1', { onlyStale: true });
      expect(workdirCalls).toBe(1);
      expect(pluginCalls).toBe(1);
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(true);

      vi.advanceTimersByTime(15_000);
      await store.loadPrimaryMeta('dev-1', { onlyStale: true });
      expect(pluginCalls).toBe(2);
      expect(workdirCalls).toBe(1);

      failWorkdirs = false;
      await store.loadPrimaryMeta('dev-1', { onlyStale: false });
      expect(workdirCalls).toBe(2);
      expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);

      store.handleRemotePush('dev-1', 'local-db:recent-workdirs:changed', {});
      await store.loadPrimaryMeta('dev-1', { onlyStale: true });
      expect(workdirCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears workdirsUnsupported across link-closed and reconnect presence so upgraded runners are probed again', async () => {
    let unsupported = true;
    let currentDir = '/upgraded/project-v1';
    let workdirCalls = 0;
    const store = new DeviceConfigSyncStore({
      invoke: async <T,>(_deviceId: string, channel: string) => {
        if (channel === 'local-db:recent-workdirs:list') {
          workdirCalls += 1;
          if (unsupported) {
            throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel denied');
          }
          return [{ path: currentDir, exists: true }] as T;
        }
        if (channel === 'maker:list-available-agents') return [{ id: 'claude-code' }] as T;
        if (channel === 'maker:provider:list') return { providers: [] } as T;
        if (channel === 'maker:model-favorites:get') return [] as T;
        if (channel === 'maker:list-plugin-engines') return [] as T;
        return null as T;
      },
      listRunners: async () => [makeRunner('dev-1', 'mac')],
      getCachedRunners: () => [makeRunner('dev-1', 'mac')],
      getScopeGeneration: () => 1,
      recordLog: () => undefined,
      onMetaUpdated: () => undefined,
      onChanged: () => undefined,
    });

    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(workdirCalls).toBe(1);
    expect(store.peekWorkdirs('dev-1')).toEqual([]);

    expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([]);
    await store.loadPrimaryMeta('dev-1', { onlyStale: true });
    expect(workdirCalls).toBe(1);

    unsupported = false;
    store.handleLinkClosed('dev-1');
    expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
      '/upgraded/project-v1',
    ]);
    expect(workdirCalls).toBe(2);

    unsupported = true;
    await expect(store.refreshWorkdirs('dev-1')).rejects.toThrow();
    expect(workdirCalls).toBe(3);
    expect(await store.refreshWorkdirs('dev-1', 'join', { paced: true })).toEqual([
      '/upgraded/project-v1',
    ]);
    expect(workdirCalls).toBe(3);

    unsupported = false;
    currentDir = '/upgraded/project-v2';
    const release = store.retainDevice('dev-1');
    store.handleDevicePresence('dev-1', true, true);
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
    expect(workdirCalls).toBe(4);
    expect(store.peekWorkdirs('dev-1')).toEqual(['/upgraded/project-v2']);
    expect(store.getSnapshot('dev-1')?.workdirsIncomplete).toBe(false);
    release();
  });
});
