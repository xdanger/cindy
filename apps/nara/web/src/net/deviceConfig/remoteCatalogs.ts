import type {
  NaraRemoteRunnerCatalog,
  RunnerDevice,
  RunnerRemoteCatalogsResult,
} from '../../types';
import { isExplicitUnsupportedChannelError as isExplicitUnsupportedError } from '../channelErrors';
import {
  filterTrustedRemoteCatalogs,
  parseControlledLocations,
  remoteCatalogsDiffer,
} from './parsers';
import {
  fetchAcceptedShares,
  fetchSiblingCatalogs,
  type RemoteDiscoveryRun,
} from './remoteCatalogFetch';
import {
  drainPendingControlledPluginInvalidation,
  makeRemoteRefreshCallbacks,
} from './remotePlugins';
import { getDomainVersion, isReadStillCurrent, persistIfValid, runCoalesced } from './rpc';
import {
  emitDeviceChange,
  getOrCreateDeviceState,
  isDeviceActive,
  isEligibleRemoteSource,
  markStale,
} from './state';
import {
  cancelRemotePluginPushCoalesceFor,
  scheduleRemotePluginFollowUpRefresh,
} from './timers';
import type {
  ControlledLocationEntry,
  DeviceConfigContext,
  InternalDeviceState,
} from './types';

function handleUnsupportedLocations(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
  startGen: number,
  startLinkEpoch: number,
  startDomainVersion: number,
): RunnerRemoteCatalogsResult {
  if (isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'remoteCatalogs', startDomainVersion)) {
    cancelRemotePluginPushCoalesceFor(ctx, state.deviceId);
    state.referencedRemoteDeviceIds.clear();
    state.eligibleRemoteDevices.clear();
    state.staleRemotePluginSources.clear();
    state.pendingControlledPluginAllGen = 0;
    state.pendingControlledPluginSources.clear();
    state.locationsKnown = true;
    state.remoteCatalogsConfirmed = true;
    state.remoteCatalogsLive = true;
    state.remoteCatalogsIncomplete = false;
    state.remoteCatalogsUnsupported = true;
    state.staleDomains.delete('remoteCatalogs');
    state.meta = {
      ...state.meta,
      remoteCatalogs: [],
    };
    persistIfValid(ctx, state, startGen);
    emitDeviceChange(ctx, state.deviceId, ['remoteCatalogs']);
  }
  return { remoteCatalogs: [] };
}

function handleTransientLocationsFailure(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
  startGen: number,
  startLinkEpoch: number,
  now: number,
): RunnerRemoteCatalogsResult {
  const trusted = filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now);
  if (ctx.deps.getScopeGeneration() === startGen) {
    state.remoteCatalogsIncomplete = true;
    if (remoteCatalogsDiffer(state.meta.remoteCatalogs, trusted)) {
      state.referencedRemoteDeviceIds = new Set(trusted.map((c) => c.deviceId));
      state.meta = { ...state.meta, remoteCatalogs: trusted };
      persistIfValid(ctx, state, startGen);
      emitDeviceChange(ctx, state.deviceId, ['remoteCatalogs']);
    }
    if (state.linkEpoch === startLinkEpoch) {
      drainPendingControlledPluginInvalidation(ctx, state, (id, nextOpts) =>
        refreshRemoteCatalogs(ctx, id, nextOpts),
      );
    }
  }
  return { remoteCatalogs: trusted };
}

function mergeDiscoveryCatalogs(
  run: RemoteDiscoveryRun,
  rawRemoteCatalogs: readonly NaraRemoteRunnerCatalog[],
  siblingLocations: readonly ControlledLocationEntry[],
  locationStatus: 'complete' | 'degraded',
): NaraRemoteRunnerCatalog[] {
  const { state, discoveryPluginReadSeq, startPluginSeqBySource } = run;
  const currentByDevice = new Map(
    (state.meta.remoteCatalogs ?? [])
      .filter((entry) => !entry.isShare)
      .map((entry) => [entry.deviceId, entry]),
  );
  const mergedCatalogs: NaraRemoteRunnerCatalog[] = [];
  const seenRemoteIds = new Set<string>();
  for (const entry of rawRemoteCatalogs) {
    seenRemoteIds.add(entry.deviceId);
    const baselineSeq =
      discoveryPluginReadSeq.get(entry.deviceId) ??
      (startPluginSeqBySource.get(entry.deviceId) ?? 0);
    const seqChanged =
      !entry.isShare && (state.remoteSourcePluginSeq.get(entry.deviceId) ?? 0) !== baselineSeq;
    if (!seqChanged) {
      mergedCatalogs.push(entry);
      continue;
    }
    const fresher = currentByDevice.get(entry.deviceId);
    const fresherPlugins = fresher?.pluginEngines ?? [];
    const fresherPluginsTs = fresher?.pluginsFetchedAt;
    if (entry.providers.length === 0 && fresherPlugins.length === 0) {
      continue;
    }
    const activeTimestamps: number[] = [];
    if (entry.providers.length > 0 && (entry.providersFetchedAt ?? entry.fetchedAt) !== undefined) {
      activeTimestamps.push((entry.providersFetchedAt ?? entry.fetchedAt)!);
    }
    if (fresherPlugins.length > 0 && fresherPluginsTs !== undefined) {
      activeTimestamps.push(fresherPluginsTs);
    }
    mergedCatalogs.push({
      ...entry,
      pluginEngines: fresherPlugins,
      ...(fresherPlugins.length > 0 && fresherPluginsTs !== undefined
        ? { pluginsFetchedAt: fresherPluginsTs }
        : { pluginsFetchedAt: undefined }),
      fetchedAt: activeTimestamps.length > 0 ? Math.min(...activeTimestamps) : entry.fetchedAt,
    });
  }
  const completeSiblingIds =
    locationStatus === 'complete'
      ? new Set(siblingLocations.map((loc) => loc.agentDeviceId))
      : null;
  for (const [srcId, seq] of state.remoteSourcePluginSeq.entries()) {
    if (seenRemoteIds.has(srcId)) continue;
    if (completeSiblingIds && !completeSiblingIds.has(srcId)) continue;
    const baselineSeq = discoveryPluginReadSeq.get(srcId) ?? (startPluginSeqBySource.get(srcId) ?? 0);
    if (seq === baselineSeq) continue;
    const fresher = currentByDevice.get(srcId);
    if (fresher && fresher.pluginEngines.length > 0) {
      mergedCatalogs.push(fresher);
    }
  }
  return mergedCatalogs;
}

function commitDiscoveryCatalogs(
  run: RemoteDiscoveryRun,
  remoteCatalogs: NaraRemoteRunnerCatalog[],
  siblingLocations: readonly ControlledLocationEntry[],
  onlineById: ReadonlyMap<string, RunnerDevice>,
  locationStatus: 'complete' | 'degraded',
): void {
  const { ctx, deviceId, state, startGen, startLinkEpoch, startDomainVersion } = run;
  if (!isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'remoteCatalogs', startDomainVersion)) {
    return;
  }
  for (const [peerId, clearedStaleVer] of run.discoveryPluginClearedStaleVer.entries()) {
    const baselineSeq =
      run.discoveryPluginReadSeq.get(peerId) ?? (run.startPluginSeqBySource.get(peerId) ?? 0);
    if ((state.remoteSourcePluginSeq.get(peerId) ?? 0) === baselineSeq) {
      const readGen = run.discoveryPluginReadGen.get(peerId) ?? 0;
      state.remoteSourcePluginCoveredGen.set(
        peerId,
        Math.max(state.remoteSourcePluginCoveredGen.get(peerId) ?? 0, readGen),
      );
      if ((state.remoteSourcePluginStaleVersion.get(peerId) ?? 0) === clearedStaleVer) {
        state.staleRemotePluginSources.delete(peerId);
      }
    }
  }
  if (locationStatus === 'complete') {
    state.eligibleRemoteDevices = new Map(
      siblingLocations.map((loc) => [
        loc.agentDeviceId,
        onlineById.get(loc.agentDeviceId)?.name || loc.name,
      ]),
    );
    state.locationsKnown = true;
    for (const staleSrcId of [...state.staleRemotePluginSources]) {
      if (!state.eligibleRemoteDevices.has(staleSrcId)) {
        state.staleRemotePluginSources.delete(staleSrcId);
      }
    }
  } else {
    for (const loc of siblingLocations) {
      state.eligibleRemoteDevices.set(
        loc.agentDeviceId,
        onlineById.get(loc.agentDeviceId)?.name || loc.name,
      );
    }
  }
  state.referencedRemoteDeviceIds = new Set(remoteCatalogs.map((c) => c.deviceId));
  state.remoteCatalogsConfirmed = true;
  state.remoteCatalogsLive = true;
  state.remoteCatalogsIncomplete = run.hadTransientFailure;
  state.staleDomains.delete('remoteCatalogs');
  state.meta = {
    ...state.meta,
    remoteCatalogs,
  };
  persistIfValid(ctx, state, startGen);
  emitDeviceChange(ctx, deviceId, ['remoteCatalogs']);
  const boundRefresh = (id: string, nextOpts?: { mode?: 'join' | 'trailing' }) =>
    refreshRemoteCatalogs(ctx, id, nextOpts);
  drainPendingControlledPluginInvalidation(ctx, state, boundRefresh);
  if (state.remotePluginFollowUpPendingUntil.size > 0 && isDeviceActive(ctx, deviceId)) {
    const pending = [...state.remotePluginFollowUpPendingUntil.entries()];
    state.remotePluginFollowUpPendingUntil.clear();
    const nowMs = Date.now();
    const callbacks = makeRemoteRefreshCallbacks(ctx, boundRefresh);
    for (const [srcId, deadline] of pending) {
      if (nowMs <= deadline && isEligibleRemoteSource(state, srcId)) {
        scheduleRemotePluginFollowUpRefresh(ctx, deviceId, srcId, callbacks);
      }
    }
  }
}

export function refreshRemoteCatalogs(
  ctx: DeviceConfigContext,
  deviceId: string,
  opts: { mode?: 'join' | 'trailing' } = {},
): Promise<RunnerRemoteCatalogsResult> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const startGen = ctx.deps.getScopeGeneration();

  return runCoalesced(
    ctx,
    deviceId,
    'remoteCatalogs',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'remoteCatalogs');
      const startPluginSeqBySource = new Map(state.remoteSourcePluginSeq);
      state.remoteLoading = true;
      const startedWithConsumer = isDeviceActive(ctx, deviceId);
      const isStillWanted = (): boolean =>
        ctx.deps.getScopeGeneration() === startGen &&
        state.linkEpoch === startLinkEpoch &&
        (!startedWithConsumer || isDeviceActive(ctx, deviceId));
      try {
        const now = Date.now();
        let rawLocations: unknown;
        try {
          rawLocations = await ctx.deps.invoke<unknown>(deviceId, 'maker:model-catalog:read', [
            { op: 'locations' },
          ]);
        } catch (err) {
          if (isExplicitUnsupportedError(err)) {
            return handleUnsupportedLocations(
              ctx,
              state,
              startGen,
              startLinkEpoch,
              startDomainVersion,
            );
          }
          return handleTransientLocationsFailure(ctx, state, startGen, startLinkEpoch, now);
        }

        if (!isStillWanted()) {
          if (ctx.deps.getScopeGeneration() === startGen) {
            markStale(ctx, state, 'remoteCatalogs');
          }
          return { remoteCatalogs: filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now) };
        }

        const parsedLocations = parseControlledLocations(rawLocations);
        if (!parsedLocations) {
          return handleTransientLocationsFailure(ctx, state, startGen, startLinkEpoch, now);
        }
        const { status: locationStatus, locations: confirmedLocations } = parsedLocations;
        const trustedPrevCatalogs = filterTrustedRemoteCatalogs(state.meta.remoteCatalogs, now);

        let roster = ctx.deps.getCachedRunners();
        if (roster.length === 0) {
          roster = await ctx.deps.listRunners().catch(() => []);
        }
        if (!isStillWanted()) {
          if (ctx.deps.getScopeGeneration() === startGen) {
            markStale(ctx, state, 'remoteCatalogs');
          }
          return { remoteCatalogs: trustedPrevCatalogs };
        }
        const onlineById = new Map(
          roster
            .filter((r) => r.deviceId !== deviceId && r.online && r.remoteControlEnabled)
            .map((r) => [r.deviceId, r]),
        );

        const siblingLocations = confirmedLocations.filter(
          (loc) => !loc.agentDeviceId.startsWith('share:') && loc.agentDeviceId !== deviceId,
        );
        const shareLocationIds = new Set(
          confirmedLocations
            .filter((loc) => loc.agentDeviceId.startsWith('share:'))
            .map((loc) => loc.agentDeviceId),
        );

        const run: RemoteDiscoveryRun = {
          ctx,
          deviceId,
          state,
          startGen,
          startLinkEpoch,
          startDomainVersion,
          now,
          startPluginSeqBySource,
          discoveryPluginReadSeq: new Map<string, number>(),
          discoveryPluginReadGen: new Map<string, number>(),
          discoveryPluginClearedStaleVer: new Map<string, number>(),
          trustedPrevCatalogs,
          prevRemoteById: new Map(trustedPrevCatalogs.map((entry) => [entry.deviceId, entry])),
          isStillWanted,
          hadTransientFailure: locationStatus === 'degraded',
        };

        const [siblingResult, shareResult] = await Promise.all([
          fetchSiblingCatalogs(run, siblingLocations, onlineById, locationStatus).catch(() => {
            run.hadTransientFailure = true;
            return {
              catalogs: trustedPrevCatalogs.filter(
                (entry) =>
                  !entry.isShare &&
                  (locationStatus === 'degraded' ||
                    siblingLocations.some((loc) => loc.agentDeviceId === entry.deviceId)),
              ),
              aborted: false,
            };
          }),
          fetchAcceptedShares(run, shareLocationIds).catch(() => {
            run.hadTransientFailure = true;
            return {
              catalogs: trustedPrevCatalogs.filter(
                (entry) => entry.isShare && shareLocationIds.has(entry.deviceId),
              ),
              aborted: false,
            };
          }),
        ]);

        if (siblingResult.aborted || shareResult.aborted || !isStillWanted()) {
          if (ctx.deps.getScopeGeneration() === startGen) {
            markStale(ctx, state, 'remoteCatalogs');
          }
          return { remoteCatalogs: trustedPrevCatalogs };
        }

        const remoteCatalogs = mergeDiscoveryCatalogs(
          run,
          [...siblingResult.catalogs, ...shareResult.catalogs],
          siblingLocations,
          locationStatus,
        );
        commitDiscoveryCatalogs(run, remoteCatalogs, siblingLocations, onlineById, locationStatus);
        return { remoteCatalogs };
      } finally {
        if (ctx.deps.getScopeGeneration() === startGen) {
          state.remoteLoading = false;
        }
      }
    },
    opts.mode ?? 'join',
  );
}
