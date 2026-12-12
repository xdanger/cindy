import { isPluginEngineProviderId } from '../../modelPickerPure';
import type { DecodedRemotePush } from '../remoteEvents';
import {
  loadPrimaryMeta,
  refreshAgents,
  refreshFavorites,
  refreshPlugins,
  refreshProviders,
} from './domainRefresh';
import { isRemoteCatalogTrusted, parseNewMakerDraft, parseProjectOrder } from './parsers';
import { refreshProjectAliases, refreshWorkdirs } from './projectDomains';
import { refreshRemoteCatalogs } from './remoteCatalogs';
import { makeRemoteRefreshCallbacks, refreshRemoteSourcePlugins } from './remotePlugins';
import { createWorkdirReadPacing, persistIfValid } from './rpc';
import {
  bumpRemoteHostPluginInvalidationGen,
  bumpRemoteSourcePluginInvalidationGen,
  emitDeviceChange,
  isDeviceActive,
  isEligibleRemoteSource,
  isPluginsFresh,
  markAllDomainsStale,
  markRemoteSourcePluginStale,
  markStale,
} from './state';
import {
  cancelAllDeviceTimers,
  scheduleCoalescedRemoteSourcePluginRefresh,
  schedulePluginFollowUpRefresh,
  scheduleRemotePluginFollowUpRefresh,
} from './timers';
import {
  PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
  type ConfigDomain,
  type DeviceConfigContext,
  type InternalDeviceState,
} from './types';

function boundRemoteRefreshCallbacks(ctx: DeviceConfigContext) {
  return makeRemoteRefreshCallbacks(ctx, (id, opts) => refreshRemoteCatalogs(ctx, id, opts));
}

export function handleDevicePresence(
  ctx: DeviceConfigContext,
  deviceId: string,
  connectable: boolean,
  becameConnectable: boolean,
): void {
  const state = ctx.devices.get(deviceId);
  if (!connectable) {
    cancelAllDeviceTimers(ctx, deviceId);
    if (state?.tracked) {
      state.linkEpoch += 1;
      state.workdirPacing = createWorkdirReadPacing();
      state.workdirsUnsupported = false;
      state.pendingControlledPluginAllGen = 0;
      state.pendingControlledPluginSources.clear();
      markAllDomainsStale(ctx, state);
    }
    for (const other of ctx.devices.values()) {
      if (
        other.tracked &&
        other.deviceId !== deviceId &&
        other.referencedRemoteDeviceIds.has(deviceId)
      ) {
        if (isDeviceActive(ctx, other.deviceId)) {
          void refreshRemoteCatalogs(ctx, other.deviceId, { mode: 'trailing' });
        } else {
          markStale(ctx, other, 'remoteCatalogs');
        }
      }
    }
    return;
  }

  if (becameConnectable) {
    if (state?.tracked) {
      state.linkEpoch += 1;
      state.workdirPacing = createWorkdirReadPacing();
      state.workdirsUnsupported = false;
      markAllDomainsStale(ctx, state);
      if (isDeviceActive(ctx, deviceId)) {
        void loadPrimaryMeta(ctx, deviceId, { onlyStale: true, mode: 'trailing' }).catch(
          () => undefined,
        );
        void refreshRemoteCatalogs(ctx, deviceId, { mode: 'trailing' }).catch(() => undefined);
      }
    }
    for (const other of ctx.devices.values()) {
      if (other.tracked && other.deviceId !== deviceId && !other.remoteCatalogsUnsupported) {
        if (isDeviceActive(ctx, other.deviceId)) {
          void refreshRemoteCatalogs(ctx, other.deviceId, { mode: 'trailing' }).catch(
            () => undefined,
          );
        } else {
          markStale(ctx, other, 'remoteCatalogs');
        }
      }
    }
  }
}

export function handleLinkClosed(ctx: DeviceConfigContext, deviceId: string): void {
  if (!deviceId) return;
  cancelAllDeviceTimers(ctx, deviceId);
  const state = ctx.devices.get(deviceId);
  if (state?.tracked) {
    state.linkEpoch += 1;
    state.workdirPacing = createWorkdirReadPacing();
    state.workdirsUnsupported = false;
    state.pendingControlledPluginAllGen = 0;
    state.pendingControlledPluginSources.clear();
    markAllDomainsStale(ctx, state);
  }
}

function needsRemoteCatalogRecovery(state: InternalDeviceState, now: number): boolean {
  const allRemoteTrusted = (state.meta.remoteCatalogs ?? []).every((entry) =>
    isRemoteCatalogTrusted(entry, now),
  );
  return (
    !state.remoteCatalogsUnsupported &&
    (!state.remoteCatalogsLive ||
      state.staleDomains.has('remoteCatalogs') ||
      state.remoteCatalogsIncomplete ||
      state.staleRemotePluginSources.size > 0 ||
      !allRemoteTrusted)
  );
}

export function handleLinkAccepted(ctx: DeviceConfigContext, deviceId: string): void {
  if (!deviceId) return;
  const state = ctx.devices.get(deviceId);
  if (!state?.tracked || !isDeviceActive(ctx, deviceId)) return;
  const now = Date.now();
  const needsPrimary =
    !state.primaryLoaded ||
    !state.agentsLive ||
    !state.providersLive ||
    !state.favoritesLive ||
    !isPluginsFresh(state, now) ||
    !state.workdirsLive ||
    !state.projectAliasesLive ||
    state.staleDomains.has('agents') ||
    state.staleDomains.has('providers') ||
    state.capabilitiesStale ||
    state.staleDomains.has('favorites') ||
    state.staleDomains.has('plugins') ||
    state.staleDomains.has('workdirs') ||
    state.staleDomains.has('projectAliases');
  const needsRemote = needsRemoteCatalogRecovery(state, now);
  if (needsPrimary) {
    const startGen = ctx.deps.getScopeGeneration();
    const startLinkEpoch = state.linkEpoch;
    const primaryRun = loadPrimaryMeta(ctx, deviceId, { onlyStale: true, mode: 'join' }).catch(
      () => undefined,
    );
    if (needsRemote) {
      void (async () => {
        await primaryRun;
        while (
          ctx.deps.getScopeGeneration() === startGen &&
          ctx.devices.get(deviceId) === state &&
          state.linkEpoch === startLinkEpoch
        ) {
          const pendingAgents = ctx.slots.get(`${deviceId}::agents`);
          if (!pendingAgents) break;
          await pendingAgents.catch(() => undefined);
        }
        if (
          ctx.deps.getScopeGeneration() !== startGen ||
          ctx.devices.get(deviceId) !== state ||
          state.linkEpoch !== startLinkEpoch ||
          !isDeviceActive(ctx, deviceId) ||
          state.meta.agentsLoadError ||
          !needsRemoteCatalogRecovery(state, Date.now())
        ) {
          return;
        }
        void refreshRemoteCatalogs(ctx, deviceId, { mode: 'join' }).catch(() => undefined);
      })();
    }
    return;
  }
  if (needsRemote) {
    void refreshRemoteCatalogs(ctx, deviceId, { mode: 'join' }).catch(() => undefined);
  }
}

export function invalidateRemoteProviderConsumers(
  ctx: DeviceConfigContext,
  sourceDeviceId: string,
): void {
  for (const other of ctx.devices.values()) {
    if (
      other.tracked &&
      other.deviceId !== sourceDeviceId &&
      isEligibleRemoteSource(other, sourceDeviceId)
    ) {
      if (isDeviceActive(ctx, other.deviceId)) {
        void refreshRemoteCatalogs(ctx, other.deviceId, { mode: 'trailing' });
      } else {
        markStale(ctx, other, 'remoteCatalogs');
      }
    }
  }
}

export function invalidateRemotePluginConsumers(
  ctx: DeviceConfigContext,
  sourceDeviceId: string,
  opts: { followUp: 'always' | 'if-changed' | 'none' },
): void {
  const callbacks = boundRemoteRefreshCallbacks(ctx);
  for (const other of ctx.devices.values()) {
    if (
      other.tracked &&
      other.deviceId !== sourceDeviceId &&
      isEligibleRemoteSource(other, sourceDeviceId)
    ) {
      if (isDeviceActive(ctx, other.deviceId)) {
        if (
          other.referencedRemoteDeviceIds.has(sourceDeviceId) ||
          other.eligibleRemoteDevices.has(sourceDeviceId)
        ) {
          if (opts.followUp === 'none') {
            scheduleCoalescedRemoteSourcePluginRefresh(
              ctx,
              other.deviceId,
              sourceDeviceId,
              callbacks.refreshRemoteSourcePlugins,
            );
          } else {
            void refreshRemoteSourcePlugins(
              ctx,
              other.deviceId,
              sourceDeviceId,
              { followUpIfChanged: opts.followUp === 'if-changed' },
              callbacks.refreshRemoteCatalogs,
            );
          }
        } else {
          void refreshRemoteCatalogs(ctx, other.deviceId, { mode: 'trailing' });
        }
        if (opts.followUp === 'always') {
          scheduleRemotePluginFollowUpRefresh(ctx, other.deviceId, sourceDeviceId, callbacks);
        }
      } else {
        markStale(ctx, other, 'remoteCatalogs');
        if (opts.followUp === 'always') {
          other.remotePluginFollowUpPendingUntil.set(
            sourceDeviceId,
            Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
          );
        }
      }
    }
  }
}

function handleControlledPluginEnginesPush(
  ctx: DeviceConfigContext,
  sourceDeviceId: string,
  state: InternalDeviceState | undefined,
  isTrackedSource: boolean,
  isActiveSource: boolean,
  relayedSourceId: string | undefined,
): void {
  if (!isTrackedSource || !state || state.remoteCatalogsUnsupported) return;
  if (state.remoteLoading) {
    if (relayedSourceId) {
      const nextGen = bumpRemoteSourcePluginInvalidationGen(state, relayedSourceId);
      state.pendingControlledPluginSources.set(relayedSourceId, nextGen);
    } else {
      state.pendingControlledPluginAllGen = bumpRemoteHostPluginInvalidationGen(state);
    }
    return;
  }
  if (relayedSourceId) {
    bumpRemoteSourcePluginInvalidationGen(state, relayedSourceId);
  } else {
    bumpRemoteHostPluginInvalidationGen(state);
  }
  if (!state.locationsKnown) {
    if (isActiveSource) void refreshRemoteCatalogs(ctx, sourceDeviceId, { mode: 'trailing' });
    else markStale(ctx, state, 'remoteCatalogs');
    return;
  }
  const routedSiblings = new Set<string>(state.eligibleRemoteDevices.keys());
  for (const entry of state.meta.remoteCatalogs ?? []) {
    if (!entry.isShare) routedSiblings.add(entry.deviceId);
  }
  const callbacks = boundRemoteRefreshCallbacks(ctx);
  if (relayedSourceId) {
    if (relayedSourceId === sourceDeviceId) return;
    if (!routedSiblings.has(relayedSourceId)) {
      if (isActiveSource) void refreshRemoteCatalogs(ctx, sourceDeviceId, { mode: 'trailing' });
      else markStale(ctx, state, 'remoteCatalogs');
      return;
    }
    if (isActiveSource) {
      scheduleCoalescedRemoteSourcePluginRefresh(
        ctx,
        sourceDeviceId,
        relayedSourceId,
        callbacks.refreshRemoteSourcePlugins,
      );
    } else {
      markRemoteSourcePluginStale(state, relayedSourceId);
    }
    return;
  }
  if (isActiveSource) {
    for (const siblingId of routedSiblings) {
      if (siblingId !== sourceDeviceId) {
        scheduleCoalescedRemoteSourcePluginRefresh(
          ctx,
          sourceDeviceId,
          siblingId,
          callbacks.refreshRemoteSourcePlugins,
        );
      }
    }
  } else {
    for (const siblingId of routedSiblings) {
      if (siblingId !== sourceDeviceId) markRemoteSourcePluginStale(state, siblingId);
    }
  }
}

function handleSubscriptionAccountsPush(
  ctx: DeviceConfigContext,
  sourceDeviceId: string,
  state: InternalDeviceState | undefined,
  isTrackedSource: boolean,
  isActiveSource: boolean,
  change: string | undefined,
  providerId: string,
): void {
  if (change === 'usage' || change === 'load') return;
  const affectsPlugins = !providerId || isPluginEngineProviderId(providerId);
  const affectsProviders = !providerId || !isPluginEngineProviderId(providerId);
  if (affectsPlugins) {
    if (isActiveSource) {
      void refreshPlugins(ctx, sourceDeviceId, 'trailing');
      schedulePluginFollowUpRefresh(ctx, sourceDeviceId, (id, nextMode) =>
        refreshPlugins(ctx, id, nextMode),
      );
    } else if (isTrackedSource && state) {
      markStale(ctx, state, 'plugins');
      state.pluginFollowUpPendingUntil = Math.max(
        state.pluginFollowUpPendingUntil,
        Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
      );
    }
    invalidateRemotePluginConsumers(ctx, sourceDeviceId, { followUp: 'always' });
  }
  if (affectsProviders) {
    if (isActiveSource) void refreshProviders(ctx, sourceDeviceId, 'trailing');
    else if (isTrackedSource && state) markStale(ctx, state, 'providers');
    invalidateRemoteProviderConsumers(ctx, sourceDeviceId);
  }
}

function resolvePushSource(ctx: DeviceConfigContext, sourceDeviceId: string) {
  const state = ctx.devices.get(sourceDeviceId);
  const isTrackedSource = Boolean(state?.tracked);
  return { state, isTrackedSource, isActiveSource: isTrackedSource && isDeviceActive(ctx, sourceDeviceId) };
}

function syncPushDomain(
  ctx: DeviceConfigContext,
  sourceDeviceId: string,
  domain: ConfigDomain,
  refresh: () => Promise<unknown>,
): void {
  const { state, isTrackedSource, isActiveSource } = resolvePushSource(ctx, sourceDeviceId);
  if (isActiveSource) void refresh();
  else if (isTrackedSource && state) markStale(ctx, state, domain);
}

export function handleRemotePush(ctx: DeviceConfigContext, push: DecodedRemotePush): void {
  const sourceDeviceId = push.deviceId;
  switch (push.kind) {
    case 'agents-changed':
      syncPushDomain(ctx, sourceDeviceId, 'agents', () => refreshAgents(ctx, sourceDeviceId, 'trailing'));
      syncPushDomain(ctx, sourceDeviceId, 'providers', () => refreshProviders(ctx, sourceDeviceId, 'trailing'));
      invalidateRemoteProviderConsumers(ctx, sourceDeviceId);
      return;
    case 'providers-changed':
      syncPushDomain(ctx, sourceDeviceId, 'providers', () => refreshProviders(ctx, sourceDeviceId, 'trailing'));
      invalidateRemoteProviderConsumers(ctx, sourceDeviceId);
      return;
    case 'plugin-engines-changed':
      syncPushDomain(ctx, sourceDeviceId, 'plugins', () => refreshPlugins(ctx, sourceDeviceId, 'trailing'));
      invalidateRemotePluginConsumers(ctx, sourceDeviceId, { followUp: 'none' });
      return;
    case 'controlled-plugin-engines-changed': {
      const { state, isTrackedSource, isActiveSource } = resolvePushSource(ctx, sourceDeviceId);
      handleControlledPluginEnginesPush(ctx, sourceDeviceId, state, isTrackedSource, isActiveSource, push.sourceDeviceId);
      return;
    }
    case 'model-favorites-changed':
      syncPushDomain(ctx, sourceDeviceId, 'favorites', () => refreshFavorites(ctx, sourceDeviceId, 'trailing'));
      return;
    case 'model-catalog-changed':
      syncPushDomain(ctx, sourceDeviceId, 'remoteCatalogs', () =>
        refreshRemoteCatalogs(ctx, sourceDeviceId, { mode: 'trailing' }),
      );
      return;
    case 'remote-resources-changed':
      if (push.collectionId !== 'plugins') return;
      syncPushDomain(ctx, sourceDeviceId, 'plugins', () =>
        refreshPlugins(ctx, sourceDeviceId, 'trailing', { followUpIfChanged: true }),
      );
      invalidateRemotePluginConsumers(ctx, sourceDeviceId, { followUp: 'if-changed' });
      return;
    case 'subscription-accounts-changed': {
      const { state, isTrackedSource, isActiveSource } = resolvePushSource(ctx, sourceDeviceId);
      handleSubscriptionAccountsPush(ctx, sourceDeviceId, state, isTrackedSource, isActiveSource, push.change, push.providerId);
      return;
    }
    case 'new-maker-draft-changed': {
      const { state, isTrackedSource } = resolvePushSource(ctx, sourceDeviceId);
      const draft = isTrackedSource && state ? parseNewMakerDraft(push.payload) : null;
      if (state && draft) {
        const startGen = ctx.deps.getScopeGeneration();
        state.meta = { ...state.meta, newMakerDraft: draft };
        persistIfValid(ctx, state, startGen);
        emitDeviceChange(ctx, sourceDeviceId, ['newMakerDraft']);
      }
      return;
    }
    case 'project-order-changed': {
      const { state, isTrackedSource } = resolvePushSource(ctx, sourceDeviceId);
      const order = isTrackedSource && state ? parseProjectOrder(push.payload) : null;
      if (state && order) {
        const startGen = ctx.deps.getScopeGeneration();
        markStale(ctx, state, 'projectOrder');
        state.meta = { ...state.meta, projectOrder: order };
        persistIfValid(ctx, state, startGen);
        emitDeviceChange(ctx, sourceDeviceId, ['projectOrder']);
      }
      return;
    }
    case 'project-aliases-changed': {
      const { state, isTrackedSource, isActiveSource } = resolvePushSource(ctx, sourceDeviceId);
      if (isTrackedSource && state) markStale(ctx, state, 'projectAliases');
      if (isActiveSource) void refreshProjectAliases(ctx, sourceDeviceId, 'trailing').catch(() => undefined);
      return;
    }
    case 'session-created':
    case 'recent-workdirs-changed':
      syncPushDomain(ctx, sourceDeviceId, 'workdirs', () =>
        refreshWorkdirs(ctx, sourceDeviceId, 'trailing').catch(() => undefined),
      );
      return;
    default:
      return;
  }
}
