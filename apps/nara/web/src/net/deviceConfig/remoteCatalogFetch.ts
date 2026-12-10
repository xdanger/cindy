import {
  CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2,
  PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
  parseProviderShareReceivedCatalogs,
  providerPickerListArgs,
  providerSharePickerState,
} from '@cindy/device-link';
import {
  filterRemoteEnabledProviders,
  isPluginEngineOfferedRemotely,
  isPluginEngineProviderId,
  normalizePluginEngines,
  parseProviderListPayload,
} from '../../modelPickerPure';
import type { NaraPluginEngine, NaraRemoteRunnerCatalog, RunnerDevice } from '../../types';
import { isExplicitUnsupportedChannelError as isExplicitUnsupportedError } from '../channelErrors';
import {
  effectiveDomainFetchedAt,
  isDomainTimestampTrusted,
  mapWithConcurrency,
} from './parsers';
import { withRemotePluginConcurrency } from './remotePlugins';
import { fetchProvidersFor, readViaTaskRunner } from './rpc';
import { currentRemoteSourcePluginInvalidationGen } from './state';
import {
  REMOTE_CATALOG_CONCURRENCY,
  type ControlledLocationEntry,
  type DeviceConfigContext,
  type InternalDeviceState,
  type RemoteCatalogReadResult,
} from './types';

type ParsedReceivedShare = ReturnType<typeof parseProviderShareReceivedCatalogs>[number];

type SiblingPluginsReadResult = RemoteCatalogReadResult<unknown> | { status: 'deferred' };

export interface RemoteDiscoveryRun {
  readonly ctx: DeviceConfigContext;
  readonly deviceId: string;
  readonly state: InternalDeviceState;
  readonly startGen: number;
  readonly startLinkEpoch: number;
  readonly startDomainVersion: number;
  readonly now: number;
  readonly startPluginSeqBySource: Map<string, number>;
  readonly discoveryPluginReadSeq: Map<string, number>;
  readonly discoveryPluginReadGen: Map<string, number>;
  readonly discoveryPluginClearedStaleVer: Map<string, number>;
  readonly trustedPrevCatalogs: NaraRemoteRunnerCatalog[];
  readonly prevRemoteById: Map<string, NaraRemoteRunnerCatalog>;
  readonly isStillWanted: () => boolean;
  hadTransientFailure: boolean;
}

async function readSiblingProviders(
  ctx: DeviceConfigContext,
  deviceId: string,
  peerId: string,
  peerOnline: RunnerDevice | undefined,
): Promise<{ status: 'ok'; data: unknown } | { status: 'transient' }> {
  if (peerOnline) {
    let failed = false;
    const data = await fetchProvidersFor(ctx, peerId, () => {
      failed = true;
    });
    return failed ? { status: 'transient' } : { status: 'ok', data };
  }
  const res = await readViaTaskRunner<unknown>(
    ctx,
    deviceId,
    peerId,
    'maker:provider:list',
    providerPickerListArgs(),
  );
  return res.status === 'ok' ? res : { status: 'transient' };
}

async function readSiblingPlugins(
  run: RemoteDiscoveryRun,
  peerId: string,
): Promise<SiblingPluginsReadResult> {
  const { ctx, deviceId, state } = run;
  const slotKey = `${deviceId}::remotePlugins:${peerId}`;
  const targetedSlot = ctx.slots.get(slotKey);
  if (targetedSlot?.inFlight) {
    await targetedSlot.inFlight.catch(() => undefined);
    if (!run.isStillWanted()) return { status: 'transient' };
    if (ctx.slots.get(slotKey)?.inFlight) {
      return { status: 'deferred' };
    }
  }
  if (
    (state.remoteSourcePluginSeq.get(peerId) ?? 0) !==
      (run.startPluginSeqBySource.get(peerId) ?? 0) &&
    !state.staleRemotePluginSources.has(peerId)
  ) {
    const latestEntry = (state.meta.remoteCatalogs ?? []).find(
      (entry) => entry.deviceId === peerId && !entry.isShare,
    );
    return { status: 'ok', data: latestEntry?.pluginEngines ?? [] };
  }
  if (!run.isStillWanted()) return { status: 'transient' };
  const readKey = `${deviceId}::${peerId}`;
  const readPromise = withRemotePluginConcurrency(ctx, deviceId, async () => {
    if (!run.isStillWanted()) return { status: 'transient' as const };
    if (ctx.slots.get(slotKey)?.inFlight) return { status: 'deferred' as const };
    run.discoveryPluginReadSeq.set(peerId, state.remoteSourcePluginSeq.get(peerId) ?? 0);
    run.discoveryPluginReadGen.set(peerId, currentRemoteSourcePluginInvalidationGen(state, peerId));
    const startStaleVer = state.remoteSourcePluginStaleVersion.get(peerId) ?? 0;
    const res = await readViaTaskRunner<unknown>(
      ctx,
      deviceId,
      peerId,
      'maker:list-plugin-engines',
      [],
    );
    if (res.status === 'ok' || res.status === 'unsupported') {
      run.discoveryPluginClearedStaleVer.set(peerId, startStaleVer);
    }
    return res;
  });
  ctx.discoverySiblingPluginReads.set(readKey, readPromise);
  try {
    return await readPromise;
  } finally {
    if (ctx.discoverySiblingPluginReads.get(readKey) === readPromise) {
      ctx.discoverySiblingPluginReads.delete(readKey);
    }
  }
}

function resolveSiblingProviders(
  providersRes: { status: 'ok'; data: unknown } | { status: 'transient' },
  prev: NaraRemoteRunnerCatalog | undefined,
  run: RemoteDiscoveryRun,
): {
  remoteProviders: unknown[];
  providerOrder?: string[];
  modelVisibilityOverrides?: Record<string, boolean>;
  providersFetchedAt?: number;
} {
  if (providersRes.status === 'ok') {
    const stamp = effectiveDomainFetchedAt(providersRes.data, run.now);
    if (stamp.stale) run.hadTransientFailure = true;
    if (stamp.expired) return { remoteProviders: [] };
    const parsedPeer = providersRes.data ? parseProviderListPayload(providersRes.data) : null;
    return {
      remoteProviders: parsedPeer ? filterRemoteEnabledProviders(parsedPeer.providers) : [],
      providerOrder: parsedPeer?.providerOrder,
      modelVisibilityOverrides: parsedPeer?.modelVisibilityOverrides,
      providersFetchedAt: stamp.fetchedAt,
    };
  }
  run.hadTransientFailure = true;
  if (
    prev &&
    prev.providers.length > 0 &&
    isDomainTimestampTrusted(prev.providersFetchedAt, prev.fetchedAt, run.now)
  ) {
    return {
      remoteProviders: prev.providers,
      providerOrder: prev.providerOrder,
      modelVisibilityOverrides: prev.modelVisibilityOverrides,
      providersFetchedAt: prev.providersFetchedAt ?? prev.fetchedAt,
    };
  }
  return { remoteProviders: [] };
}

function resolveSiblingPlugins(
  pluginsRes: SiblingPluginsReadResult,
  peerId: string,
  peerName: string,
  prev: NaraRemoteRunnerCatalog | undefined,
  run: RemoteDiscoveryRun,
): {
  offeredPlugins: NaraPluginEngine[];
  pluginsFetchedAt?: number;
} {
  if (pluginsRes.status === 'ok') {
    const stamp = effectiveDomainFetchedAt(pluginsRes.data, run.now);
    if (stamp.stale) run.hadTransientFailure = true;
    if (stamp.expired) return { offeredPlugins: [] };
    return {
      offeredPlugins: normalizePluginEngines(pluginsRes.data)
        .filter(isPluginEngineOfferedRemotely)
        .map((engine) => ({
          ...engine,
          agentDeviceId: peerId,
          agentDeviceName: peerName,
        })),
      pluginsFetchedAt: stamp.fetchedAt,
    };
  }
  if (pluginsRes.status === 'unsupported') return { offeredPlugins: [] };
  if (pluginsRes.status !== 'deferred') run.hadTransientFailure = true;
  if (
    prev &&
    prev.pluginEngines.length > 0 &&
    isDomainTimestampTrusted(prev.pluginsFetchedAt, prev.fetchedAt, run.now)
  ) {
    return {
      offeredPlugins: prev.pluginEngines,
      pluginsFetchedAt: prev.pluginsFetchedAt ?? prev.fetchedAt,
    };
  }
  return { offeredPlugins: [] };
}

export async function fetchSiblingCatalogs(
  run: RemoteDiscoveryRun,
  siblingLocations: readonly ControlledLocationEntry[],
  onlineById: ReadonlyMap<string, RunnerDevice>,
  locationStatus: 'complete' | 'degraded',
): Promise<{ catalogs: NaraRemoteRunnerCatalog[]; aborted: boolean }> {
  const { results: entries, aborted } = await mapWithConcurrency(
    siblingLocations,
    REMOTE_CATALOG_CONCURRENCY,
    async (loc): Promise<NaraRemoteRunnerCatalog | null> => {
      const peerId = loc.agentDeviceId;
      const peerOnline = onlineById.get(peerId);
      const peerName = peerOnline?.name || loc.name;
      const prev = run.prevRemoteById.get(peerId);
      const [providersRes, pluginsRes] = await Promise.all([
        readSiblingProviders(run.ctx, run.deviceId, peerId, peerOnline),
        readSiblingPlugins(run, peerId),
      ]);
      const { remoteProviders, providerOrder, modelVisibilityOverrides, providersFetchedAt } =
        resolveSiblingProviders(providersRes, prev, run);
      const { offeredPlugins, pluginsFetchedAt } = resolveSiblingPlugins(
        pluginsRes,
        peerId,
        peerName,
        prev,
        run,
      );
      if (remoteProviders.length === 0 && offeredPlugins.length === 0) return null;
      const activeTimestamps: number[] = [];
      if (remoteProviders.length > 0 && providersFetchedAt !== undefined) {
        activeTimestamps.push(providersFetchedAt);
      }
      if (offeredPlugins.length > 0 && pluginsFetchedAt !== undefined) {
        activeTimestamps.push(pluginsFetchedAt);
      }
      const fetchedAt = activeTimestamps.length > 0 ? Math.min(...activeTimestamps) : run.now;
      return {
        deviceId: peerId,
        deviceName: peerName,
        fetchedAt,
        ...(providersFetchedAt !== undefined ? { providersFetchedAt } : {}),
        ...(pluginsFetchedAt !== undefined ? { pluginsFetchedAt } : {}),
        providers: remoteProviders,
        ...(providerOrder !== undefined ? { providerOrder } : {}),
        ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
        pluginEngines: offeredPlugins,
      };
    },
    run.isStillWanted,
  );
  const fresh = entries.filter((entry): entry is NaraRemoteRunnerCatalog => entry !== null);
  if (locationStatus === 'degraded') {
    const returnedIds = new Set(siblingLocations.map((loc) => loc.agentDeviceId));
    for (const prev of run.trustedPrevCatalogs) {
      if (!prev.isShare && !returnedIds.has(prev.deviceId)) {
        fresh.push(prev);
      }
    }
  }
  return { catalogs: fresh, aborted };
}

function buildPluginShareCatalog(
  enginesRes: RemoteCatalogReadResult<unknown>,
  share: ParsedReceivedShare,
  prev: NaraRemoteRunnerCatalog | undefined,
  run: RemoteDiscoveryRun,
): NaraRemoteRunnerCatalog | null {
  let engines: NaraPluginEngine[];
  let pluginsFetchedAt: number | undefined;
  if (enginesRes.status === 'ok') {
    const stamp = effectiveDomainFetchedAt(enginesRes.data, run.now);
    if (stamp.stale) run.hadTransientFailure = true;
    if (stamp.expired) {
      engines = [];
    } else {
      engines = normalizePluginEngines(enginesRes.data)
        .filter((engine) => engine.availability.state !== 'unavailable')
        .map((engine) => ({
          ...engine,
          agentDeviceId: share.agentDeviceId,
          agentDeviceName: share.owner.displayName,
        }));
      pluginsFetchedAt = stamp.fetchedAt;
    }
  } else if (enginesRes.status === 'unsupported') {
    engines = [];
  } else {
    run.hadTransientFailure = true;
    if (
      prev &&
      prev.pluginEngines.length > 0 &&
      isDomainTimestampTrusted(prev.pluginsFetchedAt, prev.fetchedAt, run.now)
    ) {
      engines = prev.pluginEngines;
      pluginsFetchedAt = prev.pluginsFetchedAt ?? prev.fetchedAt;
    } else {
      engines = [];
    }
  }
  if (engines.length === 0) return null;
  return {
    deviceId: share.agentDeviceId,
    deviceName: share.owner.displayName,
    isShare: true,
    providerLabel: share.providerLabel,
    fetchedAt: pluginsFetchedAt ?? run.now,
    ...(pluginsFetchedAt !== undefined ? { pluginsFetchedAt } : {}),
    ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
    providers: [],
    pluginEngines: engines,
  };
}

function buildProviderShareCatalog(
  share: ParsedReceivedShare,
  prev: NaraRemoteRunnerCatalog | undefined,
  run: RemoteDiscoveryRun,
): NaraRemoteRunnerCatalog | null {
  if (share.catalog === null) {
    run.hadTransientFailure = true;
    return prev && !prev.offline && prev.providers.length > 0 ? prev : null;
  }
  if (
    share.catalog &&
    typeof share.catalog === 'object' &&
    !Array.isArray(share.catalog) &&
    (share.catalog as { denied?: unknown }).denied === true
  ) {
    return null;
  }
  const catalogStamp = effectiveDomainFetchedAt(share.catalog, run.now);
  if (catalogStamp.stale) run.hadTransientFailure = true;
  if (catalogStamp.expired) return null;
  const parsedCatalog = share.catalog ? parseProviderListPayload(share.catalog) : null;
  const providers = parsedCatalog?.providers ?? [];
  if (providers.length === 0) return null;
  return {
    deviceId: share.agentDeviceId,
    deviceName: share.owner.displayName,
    isShare: true,
    providerLabel: share.providerLabel,
    fetchedAt: catalogStamp.fetchedAt,
    providersFetchedAt: catalogStamp.fetchedAt,
    ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
    providers,
    ...(parsedCatalog?.providerOrder !== undefined
      ? { providerOrder: parsedCatalog.providerOrder }
      : {}),
    ...(parsedCatalog?.modelVisibilityOverrides !== undefined
      ? { modelVisibilityOverrides: parsedCatalog.modelVisibilityOverrides }
      : {}),
    pluginEngines: [],
  };
}

export async function fetchAcceptedShares(
  run: RemoteDiscoveryRun,
  shareLocationIds: ReadonlySet<string>,
): Promise<{ catalogs: NaraRemoteRunnerCatalog[]; aborted: boolean }> {
  if (shareLocationIds.size === 0) return { catalogs: [], aborted: false };
  let rawShares: unknown;
  try {
    rawShares = await run.ctx.deps.invoke<unknown>(
      run.deviceId,
      PROVIDER_SHARE_RECEIVED_CATALOGS_CHANNEL,
      [{ capabilities: [CONTROLLER_CAPABILITY_PROVIDER_LOGO_KINDS_V2] }],
    );
  } catch (err) {
    if (isExplicitUnsupportedError(err)) return { catalogs: [], aborted: false };
    run.hadTransientFailure = true;
    return {
      catalogs: run.trustedPrevCatalogs.filter(
        (entry) => entry.isShare && shareLocationIds.has(entry.deviceId),
      ),
      aborted: false,
    };
  }
  const shares = parseProviderShareReceivedCatalogs(rawShares).filter((share) =>
    shareLocationIds.has(share.agentDeviceId),
  );
  if (shares.length === 0) return { catalogs: [], aborted: false };
  const { results: entries, aborted } = await mapWithConcurrency(
    shares,
    REMOTE_CATALOG_CONCURRENCY,
    async (share): Promise<NaraRemoteRunnerCatalog | null> => {
      const pickerState = providerSharePickerState(share);
      if (pickerState === 'paused') return null;
      if (pickerState === 'offline') {
        return {
          deviceId: share.agentDeviceId,
          deviceName: share.owner.displayName,
          isShare: true,
          offline: true,
          providerLabel: share.providerLabel,
          fetchedAt: run.now,
          ...(share.favoriteSource ? { favoriteSource: share.favoriteSource } : {}),
          providers: [],
          pluginEngines: [],
        };
      }
      const prev = run.prevRemoteById.get(share.agentDeviceId);
      if (isPluginEngineProviderId(share.providerId)) {
        const enginesRes = await readViaTaskRunner<unknown>(
          run.ctx,
          run.deviceId,
          share.agentDeviceId,
          'maker:list-plugin-engines',
          [],
        );
        return buildPluginShareCatalog(enginesRes, share, prev, run);
      }
      return buildProviderShareCatalog(share, prev, run);
    },
    run.isStillWanted,
  );
  return {
    catalogs: entries.filter((entry): entry is NaraRemoteRunnerCatalog => entry !== null),
    aborted,
  };
}
