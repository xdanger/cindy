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
import { MODEL_FAVORITES_CHANGED, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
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
});
