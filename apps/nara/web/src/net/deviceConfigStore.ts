import {
  fetchProviderList,
  loadPrimaryMeta,
  refreshAgents,
  refreshFavorites,
  refreshPlugins,
  refreshPluginsForPicker,
  refreshPluginsIfStale,
  refreshProviders,
} from './deviceConfig/domainRefresh';
import {
  copyProjectAliasesSnapshot,
  extractVisibleWorkdirs,
  projectAliasesSnapshotsEqual,
} from './deviceConfig/parsers';
import {
  fetchProjectAliasesForSync,
  readProjectOrder,
  refreshProjectAliases,
  refreshWorkdirs,
} from './deviceConfig/projectDomains';
import {
  handleDevicePresence,
  handleLinkAccepted,
  handleLinkClosed,
  handleRemotePush,
} from './deviceConfig/pushAndPresence';
import { resolveRemotePush, type DecodedRemotePush } from './remoteEvents';
import { refreshRemoteCatalogs } from './deviceConfig/remoteCatalogs';
import {
  buildDeviceConfigSnapshot,
  createDeviceConfigContext,
  emitDeviceChange,
  getOrCreateDeviceState,
  hydrateDeviceStateFromCache,
  runnerPlatformFor,
} from './deviceConfig/state';
import { clearAllTimers, deferDeviceTimersOnRelease } from './deviceConfig/timers';
import type {
  ConfigDomain,
  DeviceConfigContext,
  DeviceConfigSnapshot,
  DeviceConfigStoreDeps,
} from './deviceConfig/types';
import type {
  NaraProjectOrderSnapshot,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  RunnerRemoteCatalogsResult,
} from '../types';

export type { ConfigDomain, DeviceConfigSnapshot, DeviceConfigStoreDeps };
export { extractVisibleWorkdirs };

export class DeviceConfigSyncStore {
  private readonly ctx: DeviceConfigContext;

  constructor(deps: DeviceConfigStoreDeps) {
    this.ctx = createDeviceConfigContext(deps);
  }

  clear(): void {
    clearAllTimers(this.ctx);
    this.ctx.discoverySiblingPluginReads.clear();
    this.ctx.remotePluginConcurrencyActive.clear();
    this.ctx.remotePluginConcurrencyQueue.clear();
    this.ctx.lastPluginHarnessRefreshAt.clear();
    this.ctx.devices.clear();
    this.ctx.slots.clear();
    this.ctx.activeConsumers.clear();
  }

  forgetDevice(deviceId: string): void {
    this.ctx.devices.delete(deviceId);
    this.ctx.lastPluginHarnessRefreshAt.delete(deviceId);
  }

  retainDevice(deviceId: string): () => void {
    if (!deviceId) return () => {};
    this.ctx.activeConsumers.set(deviceId, (this.ctx.activeConsumers.get(deviceId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.ctx.activeConsumers.get(deviceId) ?? 0) - 1;
      if (next <= 0) {
        this.ctx.activeConsumers.delete(deviceId);
        deferDeviceTimersOnRelease(this.ctx, deviceId);
      } else {
        this.ctx.activeConsumers.set(deviceId, next);
      }
    };
  }

  subscribe(listener: (deviceId: string, domains: readonly ConfigDomain[]) => void): () => void {
    this.ctx.listeners.add(listener);
    return () => {
      this.ctx.listeners.delete(listener);
    };
  }

  hydrateFromCache(deviceId: string, cached: RunnerMetaResponse): void {
    hydrateDeviceStateFromCache(this.ctx, deviceId, cached);
  }

  getSnapshot(deviceId: string): DeviceConfigSnapshot | null {
    const state = this.ctx.devices.get(deviceId);
    if (!state || !state.tracked) return null;
    return buildDeviceConfigSnapshot(state, Date.now());
  }

  exportAllSnapshots(): Array<[string, DeviceConfigSnapshot]> {
    const out: Array<[string, DeviceConfigSnapshot]> = [];
    for (const deviceId of this.ctx.devices.keys()) {
      const snap = this.getSnapshot(deviceId);
      if (snap) out.push([deviceId, snap]);
    }
    return out;
  }

  peekMeta(deviceId: string): RunnerMetaResponse | null {
    const state = this.ctx.devices.get(deviceId);
    return state?.tracked ? state.meta : null;
  }

  peekLiveProviders(deviceId: string): unknown[] | null {
    const state = this.ctx.devices.get(deviceId);
    if (!state || !state.tracked || !state.providersLive) return null;
    if (state.staleDomains.has('providers') || state.meta.providersLoadError) return null;
    return state.meta.providers;
  }

  fetchProviderList(deviceId: string): Promise<unknown[] | null> {
    return fetchProviderList(this.ctx, deviceId);
  }

  peekWorkdirs(deviceId: string): string[] | null {
    const state = this.ctx.devices.get(deviceId);
    if (!state?.tracked) return null;
    return extractVisibleWorkdirs(state.meta.workdirs);
  }

  peekProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null {
    const state = this.ctx.devices.get(deviceId);
    if (!state?.tracked || !state.meta.projectAliases) return null;
    return state.meta.projectAliases;
  }

  peekLiveProjectAliases(deviceId: string): RunnerProjectAliasesSnapshot | null {
    const state = this.ctx.devices.get(deviceId);
    if (!state?.tracked || !state.projectAliasesLive || !state.meta.projectAliases) return null;
    return state.meta.projectAliases;
  }

  seedProjectAliases(
    deviceId: string,
    snapshot: RunnerProjectAliasesSnapshot,
    opts: { live: boolean },
  ): void {
    if (!deviceId) return;
    const state = getOrCreateDeviceState(this.ctx, deviceId);
    if (!opts.live && state.projectAliasesLive) return;
    const normalized = copyProjectAliasesSnapshot(
      snapshot,
      snapshot.platform || runnerPlatformFor(this.ctx, deviceId),
    );
    state.tracked = true;
    const changed = !projectAliasesSnapshotsEqual(state.meta.projectAliases, normalized);
    state.meta = { ...state.meta, projectAliases: normalized };
    state.projectAliasesConfirmed = true;
    if (opts.live) {
      state.projectAliasesLive = true;
      state.projectAliasesFetchedAt = Date.now();
      state.staleDomains.delete('projectAliases');
    }
    if (changed) {
      emitDeviceChange(this.ctx, deviceId, ['projectAliases']);
    }
  }

  refreshWorkdirs(
    deviceId: string,
    mode: 'join' | 'trailing' = 'join',
    opts: { paced?: boolean } = {},
  ): Promise<string[]> {
    return refreshWorkdirs(this.ctx, deviceId, mode, opts);
  }

  peekConfirmedProjectOrder(deviceId: string): NaraProjectOrderSnapshot | null {
    return this.ctx.devices.get(deviceId)?.projectOrderConfirmed ?? null;
  }

  seedProjectOrder(deviceId: string, order: NaraProjectOrderSnapshot): void {
    if (!deviceId) return;
    const state = getOrCreateDeviceState(this.ctx, deviceId);
    state.tracked = true;
    if (state.projectOrderConfirmed || state.meta.projectOrder) return;
    state.meta = { ...state.meta, projectOrder: order };
  }

  readProjectOrder(deviceId: string): Promise<NaraProjectOrderSnapshot | null> {
    return readProjectOrder(this.ctx, deviceId);
  }

  refreshProjectAliases(
    deviceId: string,
    mode: 'join' | 'trailing' = 'join',
  ): Promise<RunnerProjectAliasesSnapshot | null> {
    return refreshProjectAliases(this.ctx, deviceId, mode);
  }

  fetchProjectAliasesForSync(
    deviceId: string,
    opts: { force?: boolean; platform?: string } = {},
  ): Promise<{ ok: boolean; snapshot: RunnerProjectAliasesSnapshot | null }> {
    return fetchProjectAliasesForSync(this.ctx, deviceId, opts);
  }

  refreshAgents(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<void> {
    return refreshAgents(this.ctx, deviceId, mode);
  }

  refreshProviders(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<void> {
    return refreshProviders(this.ctx, deviceId, mode);
  }

  refreshFavorites(deviceId: string, mode: 'join' | 'trailing' = 'join'): Promise<void> {
    return refreshFavorites(this.ctx, deviceId, mode);
  }

  refreshPlugins(
    deviceId: string,
    mode: 'join' | 'trailing' = 'join',
    opts: { followUpIfChanged?: boolean } = {},
  ): Promise<void> {
    return refreshPlugins(this.ctx, deviceId, mode, opts);
  }

  refreshPluginsForPicker(deviceId: string): Promise<void> {
    return refreshPluginsForPicker(this.ctx, deviceId);
  }

  refreshPluginsIfStale(deviceId: string, maxAgeMs = 2000): Promise<void> {
    return refreshPluginsIfStale(this.ctx, deviceId, maxAgeMs);
  }

  loadPrimaryMeta(
    deviceId: string,
    opts: { onlyStale?: boolean; mode?: 'join' | 'trailing' } = {},
  ): Promise<RunnerMetaResponse> {
    return loadPrimaryMeta(this.ctx, deviceId, opts);
  }

  refreshRemoteCatalogs(
    deviceId: string,
    opts: { mode?: 'join' | 'trailing' } = {},
  ): Promise<RunnerRemoteCatalogsResult> {
    return refreshRemoteCatalogs(this.ctx, deviceId, opts);
  }

  handleDevicePresence(
    deviceId: string,
    connectable: boolean,
    becameConnectable: boolean,
  ): void {
    handleDevicePresence(this.ctx, deviceId, connectable, becameConnectable);
  }

  handleLinkClosed(deviceId: string): void {
    handleLinkClosed(this.ctx, deviceId);
  }

  handleLinkAccepted(deviceId: string): void {
    handleLinkAccepted(this.ctx, deviceId);
  }

  handleRemotePush(push: DecodedRemotePush): void;
  handleRemotePush(sourceDeviceId: string, channel: string, payload: unknown): void;
  handleRemotePush(
    pushOrDeviceId: DecodedRemotePush | string,
    channel?: string,
    payload?: unknown,
  ): void {
    handleRemotePush(this.ctx, resolveRemotePush(pushOrDeviceId, channel, payload));
  }
}
