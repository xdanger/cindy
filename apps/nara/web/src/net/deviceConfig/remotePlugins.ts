import { isPluginEngineOfferedRemotely, normalizePluginEngines } from '../../modelPickerPure';
import type { NaraPluginEngine, NaraRemoteRunnerCatalog } from '../../types';
import { isExplicitUnsupportedChannelError as isExplicitUnsupportedError } from '../channelErrors';
import { effectiveDomainFetchedAt } from './parsers';
import { persistIfValid, runCoalesced } from './rpc';
import {
  currentRemoteSourcePluginInvalidationGen,
  emitDeviceChange,
  isDeviceActive,
  markRemoteSourcePluginStale,
  markStale,
} from './state';
import {
  scheduleCoalescedRemoteSourcePluginRefresh,
  scheduleRemotePluginFollowUpRefresh,
} from './timers';
import {
  REMOTE_CATALOG_CONCURRENCY,
  type DeviceConfigContext,
  type InternalDeviceState,
  type RemoteCatalogRefreshFn,
  type RemoteRefreshCallbacks,
} from './types';

function applyRemoteSourcePluginsUpdate(
  currentCatalogs: readonly NaraRemoteRunnerCatalog[],
  sourceDeviceId: string,
  deviceName: string,
  offeredPlugins: NaraPluginEngine[],
  fetchedAt: number,
): NaraRemoteRunnerCatalog[] {
  const nextRemoteCatalogs: NaraRemoteRunnerCatalog[] = [];
  let matched = false;
  for (const entry of currentCatalogs) {
    if (entry.deviceId !== sourceDeviceId) {
      nextRemoteCatalogs.push(entry);
    } else {
      matched = true;
      if (entry.providers.length > 0 || offeredPlugins.length > 0) {
        const providersTs = entry.providersFetchedAt ?? entry.fetchedAt;
        const activeTimestamps: number[] = [];
        if (entry.providers.length > 0 && providersTs !== undefined) {
          activeTimestamps.push(providersTs);
        }
        if (offeredPlugins.length > 0) activeTimestamps.push(fetchedAt);
        nextRemoteCatalogs.push({
          ...entry,
          pluginEngines: offeredPlugins,
          ...(offeredPlugins.length > 0
            ? { pluginsFetchedAt: fetchedAt }
            : { pluginsFetchedAt: undefined }),
          fetchedAt: activeTimestamps.length > 0 ? Math.min(...activeTimestamps) : fetchedAt,
        });
      }
    }
  }
  if (!matched && offeredPlugins.length > 0) {
    nextRemoteCatalogs.push({
      deviceId: sourceDeviceId,
      deviceName,
      fetchedAt,
      pluginsFetchedAt: fetchedAt,
      providers: [],
      pluginEngines: offeredPlugins,
    });
  }
  return nextRemoteCatalogs;
}

export function makeRemoteRefreshCallbacks(
  ctx: DeviceConfigContext,
  refreshRemoteCatalogs: RemoteCatalogRefreshFn,
): RemoteRefreshCallbacks {
  return {
    refreshRemoteSourcePlugins: (taskDeviceId, sourceDeviceId, opts) =>
      refreshRemoteSourcePlugins(ctx, taskDeviceId, sourceDeviceId, opts, refreshRemoteCatalogs),
    refreshRemoteCatalogs,
  };
}

export function refreshRemoteSourcePlugins(
  ctx: DeviceConfigContext,
  taskDeviceId: string,
  sourceDeviceId: string,
  opts: { followUpIfChanged?: boolean } = {},
  refreshRemoteCatalogs: RemoteCatalogRefreshFn,
): Promise<void> {
  const state = ctx.devices.get(taskDeviceId);
  if (!state?.tracked) return Promise.resolve();
  if (opts.followUpIfChanged) {
    state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
  }
  const startGen = ctx.deps.getScopeGeneration();
  return runCoalesced(
    ctx,
    taskDeviceId,
    `remotePlugins:${sourceDeviceId}`,
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const checkFollowUpIfChanged = state.remotePluginFollowUpIfChanged.delete(sourceDeviceId);
      const existing = (state.meta.remoteCatalogs ?? []).find(
        (entry) => entry.deviceId === sourceDeviceId && !entry.isShare,
      );
      const eligibleName = state.eligibleRemoteDevices.get(sourceDeviceId);
      const deviceName = existing?.deviceName ?? eligibleName;
      if (!deviceName) return;
      const discoveryRead = ctx.discoverySiblingPluginReads.get(`${taskDeviceId}::${sourceDeviceId}`);
      state.remoteSourcePluginInFlightGen.set(sourceDeviceId, Number.POSITIVE_INFINITY);
      let raw: unknown;
      let skipped = false;
      let readStartGen = 0;
      let startStaleVer = 0;
      try {
        if (discoveryRead) {
          await discoveryRead.catch(() => undefined);
          if (ctx.deps.getScopeGeneration() !== startGen || state.linkEpoch !== startLinkEpoch) {
            if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
            return;
          }
          if (!isDeviceActive(ctx, taskDeviceId)) {
            markRemoteSourcePluginStale(state, sourceDeviceId);
            return;
          }
          if (state.locationsKnown && !state.eligibleRemoteDevices.has(sourceDeviceId)) return;
        }
        try {
          raw = await withRemotePluginConcurrency(ctx, taskDeviceId, async () => {
            if (ctx.deps.getScopeGeneration() !== startGen || state.linkEpoch !== startLinkEpoch) {
              if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
              skipped = true;
              return undefined;
            }
            if (!isDeviceActive(ctx, taskDeviceId)) {
              markRemoteSourcePluginStale(state, sourceDeviceId);
              skipped = true;
              return undefined;
            }
            if (state.locationsKnown && !state.eligibleRemoteDevices.has(sourceDeviceId)) {
              skipped = true;
              return undefined;
            }
            startStaleVer = state.remoteSourcePluginStaleVersion.get(sourceDeviceId) ?? 0;
            readStartGen = currentRemoteSourcePluginInvalidationGen(state, sourceDeviceId);
            state.remoteSourcePluginInFlightGen.set(sourceDeviceId, readStartGen);
            return ctx.deps.invoke<unknown>(taskDeviceId, 'maker:model-catalog:read', [
              {
                op: 'read',
                agentDeviceId: sourceDeviceId,
                channel: 'maker:list-plugin-engines',
                args: [],
              },
            ]);
          });
        } catch (err) {
          if (!isExplicitUnsupportedError(err)) {
            if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
            if (ctx.deps.getScopeGeneration() === startGen) {
              markRemoteSourcePluginStale(state, sourceDeviceId);
            }
            return;
          }
          raw = [];
        }
      } finally {
        state.remoteSourcePluginInFlightGen.delete(sourceDeviceId);
      }
      if (skipped) return;
      if (ctx.deps.getScopeGeneration() !== startGen || state.linkEpoch !== startLinkEpoch) {
        if (checkFollowUpIfChanged) state.remotePluginFollowUpIfChanged.add(sourceDeviceId);
        return;
      }
      if (state.locationsKnown && !state.eligibleRemoteDevices.has(sourceDeviceId)) return;
      state.remoteSourcePluginCoveredGen.set(
        sourceDeviceId,
        Math.max(state.remoteSourcePluginCoveredGen.get(sourceDeviceId) ?? 0, readStartGen),
      );
      if ((state.remoteSourcePluginStaleVersion.get(sourceDeviceId) ?? 0) === startStaleVer) {
        state.staleRemotePluginSources.delete(sourceDeviceId);
      }
      const now = Date.now();
      const stamp = effectiveDomainFetchedAt(raw, now);
      if (stamp.stale) state.remoteCatalogsIncomplete = true;
      const offeredPlugins = stamp.expired
        ? []
        : normalizePluginEngines(raw)
            .filter(isPluginEngineOfferedRemotely)
            .map((engine) => ({
              ...engine,
              agentDeviceId: sourceDeviceId,
              agentDeviceName: deviceName,
            }));
      const prevFingerprint = JSON.stringify(existing?.pluginEngines ?? []);
      const nextFingerprint = JSON.stringify(offeredPlugins);
      if (!existing && offeredPlugins.length === 0) {
        state.remoteSourcePluginSeq.set(
          sourceDeviceId,
          (state.remoteSourcePluginSeq.get(sourceDeviceId) ?? 0) + 1,
        );
        return;
      }
      const nextRemoteCatalogs = applyRemoteSourcePluginsUpdate(
        state.meta.remoteCatalogs ?? [],
        sourceDeviceId,
        deviceName,
        offeredPlugins,
        stamp.fetchedAt,
      );
      state.remoteSourcePluginSeq.set(
        sourceDeviceId,
        (state.remoteSourcePluginSeq.get(sourceDeviceId) ?? 0) + 1,
      );
      state.referencedRemoteDeviceIds = new Set(nextRemoteCatalogs.map((c) => c.deviceId));
      state.meta = { ...state.meta, remoteCatalogs: nextRemoteCatalogs };
      persistIfValid(ctx, state, startGen);
      emitDeviceChange(ctx, taskDeviceId, ['remoteCatalogs']);
      if (
        checkFollowUpIfChanged &&
        nextFingerprint !== prevFingerprint &&
        isDeviceActive(ctx, taskDeviceId)
      ) {
        scheduleRemotePluginFollowUpRefresh(
          ctx,
          taskDeviceId,
          sourceDeviceId,
          makeRemoteRefreshCallbacks(ctx, refreshRemoteCatalogs),
        );
      }
    },
    'trailing',
  );
}

export async function withRemotePluginConcurrency<T>(
  ctx: DeviceConfigContext,
  taskDeviceId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const active = ctx.remotePluginConcurrencyActive.get(taskDeviceId) ?? 0;
  if (active >= REMOTE_CATALOG_CONCURRENCY) {
    await new Promise<void>((resolve) => {
      let queue = ctx.remotePluginConcurrencyQueue.get(taskDeviceId);
      if (!queue) {
        queue = [];
        ctx.remotePluginConcurrencyQueue.set(taskDeviceId, queue);
      }
      queue.push(resolve);
    });
  }
  ctx.remotePluginConcurrencyActive.set(
    taskDeviceId,
    (ctx.remotePluginConcurrencyActive.get(taskDeviceId) ?? 0) + 1,
  );
  try {
    return await fn();
  } finally {
    const nextActive = Math.max(0, (ctx.remotePluginConcurrencyActive.get(taskDeviceId) ?? 1) - 1);
    if (nextActive === 0) ctx.remotePluginConcurrencyActive.delete(taskDeviceId);
    else ctx.remotePluginConcurrencyActive.set(taskDeviceId, nextActive);
    const queue = ctx.remotePluginConcurrencyQueue.get(taskDeviceId);
    const next = queue?.shift();
    if (queue && queue.length === 0) ctx.remotePluginConcurrencyQueue.delete(taskDeviceId);
    next?.();
  }
}

export function drainPendingControlledPluginInvalidation(
  ctx: DeviceConfigContext,
  state: InternalDeviceState,
  refreshRemoteCatalogs: RemoteCatalogRefreshFn,
): void {
  const allGen = state.pendingControlledPluginAllGen;
  const sources = new Map(state.pendingControlledPluginSources);
  if (allGen === 0 && sources.size === 0) return;
  state.pendingControlledPluginAllGen = 0;
  state.pendingControlledPluginSources.clear();
  const knownSiblings = new Set<string>(state.eligibleRemoteDevices.keys());
  for (const entry of state.meta.remoteCatalogs ?? []) {
    if (!entry.isShare) knownSiblings.add(entry.deviceId);
  }
  const targets = new Map<string, number>();
  if (allGen > 0) {
    for (const siblingId of knownSiblings) {
      if (siblingId !== state.deviceId) targets.set(siblingId, allGen);
    }
  }
  let hasUnknownSource = false;
  for (const [siblingId, requiredGen] of sources.entries()) {
    if (siblingId === state.deviceId) continue;
    if (!knownSiblings.has(siblingId)) {
      hasUnknownSource = true;
      continue;
    }
    targets.set(siblingId, Math.max(targets.get(siblingId) ?? 0, requiredGen));
  }
  if (hasUnknownSource) {
    if (isDeviceActive(ctx, state.deviceId)) {
      void refreshRemoteCatalogs(state.deviceId, { mode: 'trailing' });
    } else {
      markStale(ctx, state, 'remoteCatalogs');
    }
  }
  const callbacks = makeRemoteRefreshCallbacks(ctx, refreshRemoteCatalogs);
  for (const [siblingId, requiredGen] of targets.entries()) {
    const coveredOrInFlightGen = Math.max(
      state.remoteSourcePluginCoveredGen.get(siblingId) ?? 0,
      state.remoteSourcePluginInFlightGen.get(siblingId) ?? 0,
    );
    if (coveredOrInFlightGen >= requiredGen && !state.staleRemotePluginSources.has(siblingId)) {
      continue;
    }
    if (isDeviceActive(ctx, state.deviceId)) {
      scheduleCoalescedRemoteSourcePluginRefresh(
        ctx,
        state.deviceId,
        siblingId,
        callbacks.refreshRemoteSourcePlugins,
      );
    } else {
      markRemoteSourcePluginStale(state, siblingId);
    }
  }
}
