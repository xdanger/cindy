import { MODEL_FAVORITES_CHANGED, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { isPluginEngineProviderId } from '../../modelPickerPure';
import {
  loadPrimaryMeta,
  refreshAgents,
  refreshFavorites,
  refreshPlugins,
  refreshProviders,
} from './domainRefresh';
import { parseNewMakerDraft, parseProjectOrder } from './parsers';
import { refreshProjectAliases, refreshWorkdirs } from './projectDomains';
import { refreshRemoteCatalogs } from './remoteCatalogs';
import { makeRemoteRefreshCallbacks, refreshRemoteSourcePlugins } from './remotePlugins';
import { persistIfValid } from './rpc';
import {
  bumpRemoteHostPluginInvalidationGen,
  bumpRemoteSourcePluginInvalidationGen,
  emitDeviceChange,
  isDeviceActive,
  isEligibleRemoteSource,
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
  CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_ENGINES_CHANGED_CHANNEL,
  PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
  PROVIDER_GROUP_CHANGED_CHANNEL,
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
    state.pendingControlledPluginAllGen = 0;
    state.pendingControlledPluginSources.clear();
    markAllDomainsStale(ctx, state);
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
  payload: unknown,
): void {
  if (!isTrackedSource || !state || state.remoteCatalogsUnsupported) return;
  const relayedSourceId =
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { sourceDeviceId?: unknown }).sourceDeviceId === 'string' &&
    (payload as { sourceDeviceId: string }).sourceDeviceId.trim().length > 0
      ? (payload as { sourceDeviceId: string }).sourceDeviceId.trim()
      : undefined;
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
  payload: unknown,
): void {
  const obj =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  const change = typeof obj?.change === 'string' ? obj.change : undefined;
  if (change === 'usage' || change === 'load') return;
  const providerId = typeof obj?.providerId === 'string' ? obj.providerId : '';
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

export function handleRemotePush(
  ctx: DeviceConfigContext,
  sourceDeviceId: string,
  channel: string,
  payload: unknown,
): void {
  const state = ctx.devices.get(sourceDeviceId);
  const isTrackedSource = Boolean(state?.tracked);
  const isActiveSource = isTrackedSource && isDeviceActive(ctx, sourceDeviceId);

  if (channel === 'maker:agents:changed') {
    if (isActiveSource) void refreshAgents(ctx, sourceDeviceId, 'trailing');
    else if (isTrackedSource && state) markStale(ctx, state, 'agents');
    return;
  }

  if (channel === 'maker:provider:changed' || channel === PROVIDER_GROUP_CHANGED_CHANNEL) {
    if (isActiveSource) void refreshProviders(ctx, sourceDeviceId, 'trailing');
    else if (isTrackedSource && state) markStale(ctx, state, 'providers');
    invalidateRemoteProviderConsumers(ctx, sourceDeviceId);
    return;
  }

  if (channel === PLUGIN_ENGINES_CHANGED_CHANNEL) {
    if (isActiveSource) {
      void refreshPlugins(ctx, sourceDeviceId, 'trailing');
    } else if (isTrackedSource && state) {
      markStale(ctx, state, 'plugins');
    }
    invalidateRemotePluginConsumers(ctx, sourceDeviceId, { followUp: 'none' });
    return;
  }

  if (channel === CONTROLLED_PLUGIN_ENGINES_CHANGED_CHANNEL) {
    handleControlledPluginEnginesPush(
      ctx,
      sourceDeviceId,
      state,
      isTrackedSource,
      isActiveSource,
      payload,
    );
    return;
  }

  if (channel === MODEL_FAVORITES_CHANGED) {
    if (isActiveSource) void refreshFavorites(ctx, sourceDeviceId, 'trailing');
    else if (isTrackedSource && state) markStale(ctx, state, 'favorites');
    return;
  }

  if (channel === 'maker:model-catalog:changed') {
    if (isActiveSource) void refreshRemoteCatalogs(ctx, sourceDeviceId, { mode: 'trailing' });
    else if (isTrackedSource && state) markStale(ctx, state, 'remoteCatalogs');
    return;
  }

  if (channel === REMOTE_RESOURCE_CHANGED_CHANNEL) {
    const collectionId =
      payload && typeof payload === 'object'
        ? (payload as { collectionId?: unknown }).collectionId
        : undefined;
    if (collectionId === 'plugins') {
      if (isActiveSource) {
        void refreshPlugins(ctx, sourceDeviceId, 'trailing', { followUpIfChanged: true });
      } else if (isTrackedSource && state) {
        markStale(ctx, state, 'plugins');
      }
      invalidateRemotePluginConsumers(ctx, sourceDeviceId, { followUp: 'if-changed' });
    }
    return;
  }

  if (channel === 'subscription-accounts:changed') {
    handleSubscriptionAccountsPush(
      ctx,
      sourceDeviceId,
      state,
      isTrackedSource,
      isActiveSource,
      payload,
    );
    return;
  }

  if (channel === 'maker:new-maker-draft:changed') {
    const draft = parseNewMakerDraft(payload);
    if (isTrackedSource && state && draft) {
      const startGen = ctx.deps.getScopeGeneration();
      state.meta = { ...state.meta, newMakerDraft: draft };
      persistIfValid(ctx, state, startGen);
      emitDeviceChange(ctx, sourceDeviceId, ['newMakerDraft']);
    }
    return;
  }

  if (channel === 'sidebar-settings:project-order-changed') {
    const order = parseProjectOrder(payload);
    if (isTrackedSource && state && order) {
      const startGen = ctx.deps.getScopeGeneration();
      markStale(ctx, state, 'projectOrder');
      state.meta = { ...state.meta, projectOrder: order };
      persistIfValid(ctx, state, startGen);
      emitDeviceChange(ctx, sourceDeviceId, ['projectOrder']);
    }
    return;
  }

  if (
    channel === 'local-db:project-aliases:changed' ||
    channel === 'sidebar-settings:project-aliases-changed'
  ) {
    if (isTrackedSource && state) {
      markStale(ctx, state, 'projectAliases');
    }
    if (isActiveSource) {
      void refreshProjectAliases(ctx, sourceDeviceId, 'trailing').catch(() => undefined);
    }
    return;
  }

  if (
    channel === 'local-db:sessions:created' ||
    channel === 'local-db:recent-workdirs:changed'
  ) {
    if (isActiveSource) {
      void refreshWorkdirs(ctx, sourceDeviceId, 'trailing').catch(() => undefined);
    } else if (isTrackedSource && state) {
      markStale(ctx, state, 'workdirs');
    }
  }
}
