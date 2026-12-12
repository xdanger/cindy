import { SingleFlight } from '../../asyncPrimitives';
import { isDocumentVisible } from '../../browserUtils';
import type { RunnerMetaResponse } from '../../types';
import {
  copyProjectAliasesSnapshot,
  filterTrustedRemoteCatalogs,
  isRemoteCatalogTrusted,
  makeEmptyMeta,
} from './parsers';
import { createWorkdirReadPacing } from './rpc';
import {
  PLUGINS_FRESH_TTL_MS,
  type ConfigDomain,
  type DeviceConfigContext,
  type DeviceConfigSnapshot,
  type DeviceConfigStoreDeps,
  type InternalDeviceState,
} from './types';

export function createDeviceConfigContext(deps: DeviceConfigStoreDeps): DeviceConfigContext {
  return {
    deps,
    devices: new Map<string, InternalDeviceState>(),
    slots: new SingleFlight<string>(),
    listeners: new Set<(deviceId: string, domains: readonly ConfigDomain[]) => void>(),
    activeConsumers: new Map<string, number>(),
    pluginFollowUpTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    remotePluginFollowUpTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    remotePluginPushCoalesceTimers: new Map<string, ReturnType<typeof setTimeout>>(),
    discoverySiblingPluginReads: new SingleFlight<string>(),
    remotePluginConcurrencyActive: new Map<string, number>(),
    remotePluginConcurrencyQueue: new Map<string, Array<() => void>>(),
    lastPluginHarnessRefreshAt: new Map<string, number>(),
  };
}

export function createInternalDeviceState(deviceId: string): InternalDeviceState {
  return {
    deviceId,
    meta: makeEmptyMeta(deviceId),
    primaryLoaded: false,
    primaryLoading: false,
    workdirsLoading: false,
    remoteLoading: false,
    tracked: false,
    referencedRemoteDeviceIds: new Set<string>(),
    eligibleRemoteDevices: new Map<string, string>(),
    locationsKnown: false,
    linkEpoch: 0,
    domainVersions: new Map<ConfigDomain, number>(),
    pluginFollowUpPendingUntil: 0,
    pluginFollowUpIfChanged: false,
    remotePluginFollowUpPendingUntil: new Map<string, number>(),
    remotePluginFollowUpIfChanged: new Set<string>(),
    remoteSourcePluginSeq: new Map<string, number>(),
    staleRemotePluginSources: new Set<string>(),
    remoteSourcePluginStaleVersion: new Map<string, number>(),
    remotePluginHostInvalidationGen: 0,
    remoteSourcePluginInvalidationGen: new Map<string, number>(),
    remoteSourcePluginInFlightGen: new Map<string, number>(),
    remoteSourcePluginCoveredGen: new Map<string, number>(),
    pendingControlledPluginAllGen: 0,
    pendingControlledPluginSources: new Map<string, number>(),
    staleDomains: new Set<ConfigDomain>(),
    capabilitiesStale: false,
    localFavorites: [],
    workdirsConfirmed: false,
    projectAliasesConfirmed: false,
    agentsConfirmed: false,
    providersConfirmed: false,
    favoritesConfirmed: false,
    pluginEnginesConfirmed: false,
    remoteCatalogsConfirmed: false,
    remoteCatalogsIncomplete: false,
    remoteCatalogsUnsupported: false,
    pluginsFetchedAt: 0,
    projectAliasesFetchedAt: 0,
    workdirsLive: false,
    workdirsAuthoritative: false,
    workdirsLoadFailed: false,
    workdirsUnsupported: false,
    workdirPacing: createWorkdirReadPacing(),
    projectAliasesLive: false,
    projectOrderConfirmed: null,
    projectOrderFetchedAt: 0,
    agentsLive: false,
    providersLive: false,
    favoritesLive: false,
    pluginEnginesLive: false,
    remoteCatalogsLive: false,
  };
}

export function getOrCreateDeviceState(
  ctx: DeviceConfigContext,
  deviceId: string,
): InternalDeviceState {
  let state = ctx.devices.get(deviceId);
  if (!state) {
    state = createInternalDeviceState(deviceId);
    ctx.devices.set(deviceId, state);
  }
  return state;
}

export function hydrateDeviceStateFromCache(
  ctx: DeviceConfigContext,
  deviceId: string,
  cached: RunnerMetaResponse,
): void {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const nextMeta: RunnerMetaResponse = { ...state.meta, deviceId };
  if (!state.workdirsLive && Array.isArray(cached.workdirs)) {
    nextMeta.workdirs = cached.workdirs;
    state.workdirsConfirmed = true;
  }
  if (!state.projectAliasesLive && cached.projectAliases) {
    nextMeta.projectAliases = copyProjectAliasesSnapshot(
      cached.projectAliases,
      cached.projectAliases.platform || 'darwin',
    );
    state.projectAliasesConfirmed = true;
  }
  if (!state.agentsLive && Array.isArray(cached.agents) && cached.agents.length > 0) {
    nextMeta.agents = cached.agents;
    state.agentsConfirmed = true;
  }
  if (!state.providersLive && Array.isArray(cached.providers) && cached.providers.length > 0) {
    nextMeta.providers = cached.providers;
    if (cached.providerOrder !== undefined) nextMeta.providerOrder = cached.providerOrder;
    if (cached.modelVisibilityOverrides !== undefined) {
      nextMeta.modelVisibilityOverrides = cached.modelVisibilityOverrides;
    }
    if (cached.agentFastModeCaps !== undefined) {
      nextMeta.agentFastModeCaps = cached.agentFastModeCaps;
    }
    if (cached.agentCapabilities !== undefined) {
      nextMeta.agentCapabilities = cached.agentCapabilities;
    }
    state.providersConfirmed = true;
  }
  if (!state.favoritesLive && (cached.favoritesLoaded || (cached.favorites?.length ?? 0) > 0)) {
    nextMeta.favorites = cached.favorites ?? [];
    nextMeta.favoritesLoaded = cached.favoritesLoaded;
    if (cached.favoritesSourceDeviceId !== undefined) {
      nextMeta.favoritesSourceDeviceId = cached.favoritesSourceDeviceId;
    }
    state.localFavorites = cached.favoritesSourceDeviceId ? [] : [...(cached.favorites ?? [])];
    state.favoritesConfirmed = true;
  }
  if (!state.pluginEnginesLive && Array.isArray(cached.pluginEngines)) {
    nextMeta.pluginEngines = cached.pluginEngines;
    state.pluginEnginesConfirmed = true;
  }
  if (!state.remoteCatalogsLive && Array.isArray(cached.remoteCatalogs)) {
    const trusted = filterTrustedRemoteCatalogs(cached.remoteCatalogs, Date.now());
    nextMeta.remoteCatalogs = trusted;
    state.referencedRemoteDeviceIds = new Set(trusted.map((c) => c.deviceId));
    state.remoteCatalogsConfirmed = true;
  }
  if (!nextMeta.newMakerDraft && cached.newMakerDraft) {
    nextMeta.newMakerDraft = cached.newMakerDraft;
  }
  if (!nextMeta.projectOrder && cached.projectOrder) {
    nextMeta.projectOrder = cached.projectOrder;
  }
  state.meta = nextMeta;
}

export function isPluginsFresh(state: InternalDeviceState, now: number): boolean {
  return (
    state.pluginEnginesLive &&
    !state.staleDomains.has('plugins') &&
    state.pluginsFetchedAt > 0 &&
    now - state.pluginsFetchedAt < PLUGINS_FRESH_TTL_MS
  );
}

export function buildDeviceConfigSnapshot(
  state: InternalDeviceState,
  now: number,
): DeviceConfigSnapshot {
  const hasStalePrimary =
    !state.agentsLive ||
    !state.providersLive ||
    !state.favoritesLive ||
    !isPluginsFresh(state, now) ||
    state.staleDomains.has('agents') ||
    state.staleDomains.has('providers') ||
    state.capabilitiesStale ||
    state.staleDomains.has('favorites') ||
    state.staleDomains.has('plugins');
  const allRemoteTrusted = (state.meta.remoteCatalogs ?? []).every((entry) =>
    isRemoteCatalogTrusted(entry, now),
  );
  return {
    deviceId: state.deviceId,
    meta: state.meta,
    primaryLoaded: state.primaryLoaded,
    coreReady:
      state.agentsLive &&
      state.providersLive &&
      !state.staleDomains.has('agents') &&
      !state.staleDomains.has('providers') &&
      !state.meta.agentsLoadError,
    primaryLoading: state.primaryLoading,
    workdirsLoading: state.workdirsLoading,
    remoteLoading: state.remoteLoading,
    remoteCatalogsFresh:
      state.remoteCatalogsLive &&
      !state.remoteCatalogsIncomplete &&
      !state.staleDomains.has('remoteCatalogs') &&
      state.pendingControlledPluginAllGen === 0 &&
      state.pendingControlledPluginSources.size === 0 &&
      state.staleRemotePluginSources.size === 0 &&
      state.remoteSourcePluginInFlightGen.size === 0 &&
      allRemoteTrusted,
    hasStalePrimary,
    hasStaleWorkdirs: !state.workdirsLive || state.staleDomains.has('workdirs'),
    workdirsIncomplete:
      !state.workdirsUnsupported &&
      (state.workdirsLoadFailed || (state.workdirsLive && !state.workdirsAuthoritative)),
    hasStaleProjectAliases:
      !state.projectAliasesLive || state.staleDomains.has('projectAliases'),
  };
}

export function isDeviceActive(ctx: DeviceConfigContext, deviceId: string): boolean {
  if ((ctx.activeConsumers.get(deviceId) ?? 0) <= 0) return false;
  return ctx.deps.isDeviceVisible ? ctx.deps.isDeviceVisible(deviceId) : isDocumentVisible();
}

export function emitDeviceChange(
  ctx: DeviceConfigContext,
  deviceId: string,
  domains: readonly ConfigDomain[],
): void {
  for (const listener of [...ctx.listeners]) {
    try {
      listener(deviceId, domains);
    } catch {
      void 0;
    }
  }
  ctx.deps.onChanged(deviceId, domains);
}

export function runnerPlatformFor(ctx: DeviceConfigContext, deviceId: string): string {
  return ctx.deps.getCachedRunners().find((r) => r.deviceId === deviceId)?.platform || 'darwin';
}

export function currentRemoteSourcePluginInvalidationGen(
  state: InternalDeviceState,
  sourceDeviceId: string,
): number {
  return Math.max(
    state.remotePluginHostInvalidationGen,
    state.remoteSourcePluginInvalidationGen.get(sourceDeviceId) ?? 0,
  );
}

export function bumpRemoteSourcePluginInvalidationGen(
  state: InternalDeviceState,
  sourceDeviceId: string,
): number {
  const next = currentRemoteSourcePluginInvalidationGen(state, sourceDeviceId) + 1;
  state.remoteSourcePluginInvalidationGen.set(sourceDeviceId, next);
  return next;
}

export function bumpRemoteHostPluginInvalidationGen(state: InternalDeviceState): number {
  let maxGen = state.remotePluginHostInvalidationGen;
  for (const gen of state.remoteSourcePluginInvalidationGen.values()) {
    if (gen > maxGen) maxGen = gen;
  }
  const next = maxGen + 1;
  state.remotePluginHostInvalidationGen = next;
  return next;
}

export function markRemoteSourcePluginStale(
  state: InternalDeviceState,
  sourceDeviceId: string,
): void {
  state.remoteSourcePluginStaleVersion.set(
    sourceDeviceId,
    (state.remoteSourcePluginStaleVersion.get(sourceDeviceId) ?? 0) + 1,
  );
  state.staleRemotePluginSources.add(sourceDeviceId);
}

export function markStale(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
  domain: ConfigDomain,
): void {
  state.domainVersions.set(domain, (state.domainVersions.get(domain) ?? 0) + 1);
  ctx.slots.invalidate(`${state.deviceId}::${domain}`);
  state.staleDomains.add(domain);
  if (
    domain === 'agents' ||
    domain === 'providers' ||
    domain === 'favorites' ||
    domain === 'plugins'
  ) {
    state.primaryLoaded = false;
  }
}

export function markAllDomainsStale(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
): void {
  markStale(ctx, state, 'agents');
  markStale(ctx, state, 'providers');
  markStale(ctx, state, 'favorites');
  markStale(ctx, state, 'plugins');
  markStale(ctx, state, 'workdirs');
  markStale(ctx, state, 'projectAliases');
  markStale(ctx, state, 'projectOrder');
  markStale(ctx, state, 'remoteCatalogs');
}

export function isEligibleRemoteSource(
  state: InternalDeviceState,
  sourceDeviceId: string,
): boolean {
  if (state.remoteCatalogsUnsupported) return false;
  if (state.referencedRemoteDeviceIds.has(sourceDeviceId)) return true;
  if (state.eligibleRemoteDevices.has(sourceDeviceId)) return true;
  return !state.locationsKnown;
}
