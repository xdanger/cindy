import { isDeviceActive, markRemoteSourcePluginStale, markStale } from './state';
import {
  PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
  PLUGIN_REFRESH_REREAD_DELAY_MS,
  REMOTE_PLUGIN_PUSH_COALESCE_MS,
  type DeviceConfigContext,
  type RemoteRefreshCallbacks,
} from './types';

function cancelPrefixedTimers(
  timers: Map<string, ReturnType<typeof setTimeout>>,
  taskDeviceId: string,
): string[] {
  const prefix = `${taskDeviceId}::`;
  const canceledSources: string[] = [];
  for (const [key, timer] of [...timers.entries()]) {
    if (key.startsWith(prefix)) {
      clearTimeout(timer);
      timers.delete(key);
      canceledSources.push(key.slice(prefix.length));
    }
  }
  return canceledSources;
}

export function clearAllTimers(ctx: DeviceConfigContext): void {
  for (const timer of ctx.pluginFollowUpTimers.values()) {
    clearTimeout(timer);
  }
  ctx.pluginFollowUpTimers.clear();
  for (const timer of ctx.remotePluginFollowUpTimers.values()) {
    clearTimeout(timer);
  }
  ctx.remotePluginFollowUpTimers.clear();
  for (const timer of ctx.remotePluginPushCoalesceTimers.values()) {
    clearTimeout(timer);
  }
  ctx.remotePluginPushCoalesceTimers.clear();
}

export function cancelPluginFollowUp(ctx: DeviceConfigContext, deviceId: string): void {
  const timer = ctx.pluginFollowUpTimers.get(deviceId);
  if (timer !== undefined) {
    clearTimeout(timer);
    ctx.pluginFollowUpTimers.delete(deviceId);
  }
}

export function cancelRemotePluginFollowUpsFor(
  ctx: DeviceConfigContext,
  taskDeviceId: string,
): string[] {
  return cancelPrefixedTimers(ctx.remotePluginFollowUpTimers, taskDeviceId);
}

export function cancelRemotePluginPushCoalesceFor(
  ctx: DeviceConfigContext,
  taskDeviceId: string,
): string[] {
  return cancelPrefixedTimers(ctx.remotePluginPushCoalesceTimers, taskDeviceId);
}

export function cancelAllDeviceTimers(ctx: DeviceConfigContext, deviceId: string): void {
  cancelPluginFollowUp(ctx, deviceId);
  cancelRemotePluginFollowUpsFor(ctx, deviceId);
  cancelRemotePluginPushCoalesceFor(ctx, deviceId);
}

export function deferDeviceTimersOnRelease(ctx: DeviceConfigContext, deviceId: string): void {
  const now = Date.now();
  const pendingTimer = ctx.pluginFollowUpTimers.get(deviceId);
  if (pendingTimer !== undefined) {
    clearTimeout(pendingTimer);
    ctx.pluginFollowUpTimers.delete(deviceId);
    const st = ctx.devices.get(deviceId);
    if (st?.tracked) {
      markStale(ctx, st, 'plugins');
      st.pluginFollowUpPendingUntil = Math.max(
        st.pluginFollowUpPendingUntil,
        now + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
      );
    }
  }
  const canceledSources = cancelRemotePluginFollowUpsFor(ctx, deviceId);
  if (canceledSources.length > 0) {
    const st = ctx.devices.get(deviceId);
    if (st?.tracked) {
      markStale(ctx, st, 'remoteCatalogs');
      for (const srcId of canceledSources) {
        st.remotePluginFollowUpPendingUntil.set(
          srcId,
          Math.max(
            st.remotePluginFollowUpPendingUntil.get(srcId) ?? 0,
            now + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
          ),
        );
      }
    }
  }
  const canceledCoalesced = cancelRemotePluginPushCoalesceFor(ctx, deviceId);
  if (canceledCoalesced.length > 0) {
    const st = ctx.devices.get(deviceId);
    if (st?.tracked) {
      for (const srcId of canceledCoalesced) {
        markRemoteSourcePluginStale(st, srcId);
      }
    }
  }
}

export function scheduleCoalescedRemoteSourcePluginRefresh(
  ctx: DeviceConfigContext,
  taskDeviceId: string,
  sourceDeviceId: string,
  refreshRemoteSourcePlugins: RemoteRefreshCallbacks['refreshRemoteSourcePlugins'],
): void {
  if (!taskDeviceId || !sourceDeviceId) return;
  const key = `${taskDeviceId}::${sourceDeviceId}`;
  if (ctx.remotePluginPushCoalesceTimers.has(key)) return;
  const startGen = ctx.deps.getScopeGeneration();
  const timer = setTimeout(() => {
    if (ctx.remotePluginPushCoalesceTimers.get(key) === timer) {
      ctx.remotePluginPushCoalesceTimers.delete(key);
    }
    if (ctx.deps.getScopeGeneration() !== startGen) return;
    const st = ctx.devices.get(taskDeviceId);
    if (!st?.tracked || st.remoteCatalogsUnsupported) return;
    if (!isDeviceActive(ctx, taskDeviceId)) {
      markRemoteSourcePluginStale(st, sourceDeviceId);
      return;
    }
    void refreshRemoteSourcePlugins(taskDeviceId, sourceDeviceId, {
      followUpIfChanged: false,
    }).catch(() => undefined);
  }, REMOTE_PLUGIN_PUSH_COALESCE_MS);
  ctx.remotePluginPushCoalesceTimers.set(key, timer);
}

export function schedulePluginFollowUpRefresh(
  ctx: DeviceConfigContext,
  deviceId: string,
  refreshPlugins: (deviceId: string, mode: 'join' | 'trailing') => Promise<void>,
): void {
  if (!deviceId || !isDeviceActive(ctx, deviceId)) return;
  cancelPluginFollowUp(ctx, deviceId);
  const startGen = ctx.deps.getScopeGeneration();
  const timer = setTimeout(() => {
    if (ctx.pluginFollowUpTimers.get(deviceId) === timer) {
      ctx.pluginFollowUpTimers.delete(deviceId);
    }
    if (ctx.deps.getScopeGeneration() !== startGen) return;
    if (!isDeviceActive(ctx, deviceId)) {
      const st = ctx.devices.get(deviceId);
      if (st?.tracked) {
        markStale(ctx, st, 'plugins');
        st.pluginFollowUpPendingUntil = Math.max(
          st.pluginFollowUpPendingUntil,
          Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
        );
      }
      return;
    }
    void refreshPlugins(deviceId, 'trailing').catch(() => undefined);
  }, PLUGIN_REFRESH_REREAD_DELAY_MS);
  ctx.pluginFollowUpTimers.set(deviceId, timer);
}

export function scheduleRemotePluginFollowUpRefresh(
  ctx: DeviceConfigContext,
  taskDeviceId: string,
  sourceDeviceId: string,
  callbacks: RemoteRefreshCallbacks,
): void {
  if (!taskDeviceId || !sourceDeviceId || !isDeviceActive(ctx, taskDeviceId)) return;
  const key = `${taskDeviceId}::${sourceDeviceId}`;
  const existing = ctx.remotePluginFollowUpTimers.get(key);
  if (existing !== undefined) {
    clearTimeout(existing);
    ctx.remotePluginFollowUpTimers.delete(key);
  }
  const startGen = ctx.deps.getScopeGeneration();
  const timer = setTimeout(() => {
    if (ctx.remotePluginFollowUpTimers.get(key) === timer) {
      ctx.remotePluginFollowUpTimers.delete(key);
    }
    if (ctx.deps.getScopeGeneration() !== startGen) return;
    const st = ctx.devices.get(taskDeviceId);
    if (!st?.tracked || st.remoteCatalogsUnsupported) return;
    if (!isDeviceActive(ctx, taskDeviceId)) {
      markStale(ctx, st, 'remoteCatalogs');
      st.remotePluginFollowUpPendingUntil.set(
        sourceDeviceId,
        Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
      );
      return;
    }
    if (
      st.referencedRemoteDeviceIds.has(sourceDeviceId) ||
      st.eligibleRemoteDevices.has(sourceDeviceId)
    ) {
      void callbacks.refreshRemoteSourcePlugins(taskDeviceId, sourceDeviceId).catch(() => undefined);
    } else {
      void callbacks.refreshRemoteCatalogs(taskDeviceId, { mode: 'trailing' }).catch(() => undefined);
    }
  }, PLUGIN_REFRESH_REREAD_DELAY_MS);
  ctx.remotePluginFollowUpTimers.set(key, timer);
}
