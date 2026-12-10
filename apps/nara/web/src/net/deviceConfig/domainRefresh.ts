import { MODEL_FAVORITES_GET, parseModelFavorites } from '@cindy/device-link';
import { normalizePluginEngines, parseProviderListPayload } from '../../modelPickerPure';
import type { NaraAgentCapabilitySnapshot, RunnerMetaResponse } from '../../types';
import { parseAgentCapabilities } from './parsers';
import { refreshProjectAliases, refreshWorkdirs } from './projectDomains';
import {
  fetchProvidersFor,
  getDomainVersion,
  isReadStillCurrent,
  persistIfValid,
  runCoalesced,
} from './rpc';
import {
  emitDeviceChange,
  getOrCreateDeviceState,
  isDeviceActive,
  isPluginsFresh,
  markStale,
} from './state';
import { schedulePluginFollowUpRefresh } from './timers';
import {
  PLUGIN_ENGINE_REFRESH_COOLDOWN_MS,
  PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
  type DeviceConfigContext,
} from './types';

export async function fetchProviderList(
  ctx: DeviceConfigContext,
  deviceId: string,
): Promise<unknown[] | null> {
  const raw = await fetchProvidersFor(ctx, deviceId);
  return raw === null ? null : parseProviderListPayload(raw).providers;
}

export function refreshAgents(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<void> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const startGen = ctx.deps.getScopeGeneration();
  return runCoalesced(
    ctx,
    deviceId,
    'agents',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'agents');
      try {
        const agents = await ctx.deps.invoke<unknown[]>(
          deviceId,
          'maker:list-available-agents',
          [],
        );
        if (isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'agents', startDomainVersion)) {
          state.agentsConfirmed = true;
          state.agentsLive = true;
          state.staleDomains.delete('agents');
          state.meta = {
            ...state.meta,
            agents: Array.isArray(agents) ? agents : [],
            agentsLoadError: null,
          };
          persistIfValid(ctx, state, startGen);
          emitDeviceChange(ctx, deviceId, ['agents']);
        }
      } catch (err) {
        if (ctx.deps.getScopeGeneration() === startGen && state.linkEpoch === startLinkEpoch) {
          state.staleDomains.add('agents');
          state.meta = {
            ...state.meta,
            agents: [],
            agentsLoadError: err instanceof Error ? err.message : String(err),
          };
          emitDeviceChange(ctx, deviceId, ['agents']);
        }
      }
    },
    mode,
  );
}

async function readAgentCapabilities(
  ctx: DeviceConfigContext,
  deviceId: string,
  agent: 'claude-code' | 'codex' | 'pi',
): Promise<NaraAgentCapabilitySnapshot | undefined> {
  try {
    const cap = await ctx.deps.invoke<unknown>(deviceId, 'maker:get-capabilities', [agent]);
    return parseAgentCapabilities(cap);
  } catch {
    return undefined;
  }
}

export function refreshProviders(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<void> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const startGen = ctx.deps.getScopeGeneration();
  return runCoalesced(
    ctx,
    deviceId,
    'providers',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'providers');
      let providersLoadError: string | null = null;
      let providersFailed = false;

      const [rawProviders, ccCap, codexCap, piCap] = await Promise.all([
        fetchProvidersFor(ctx, deviceId, (msg) => {
          providersFailed = true;
          providersLoadError = msg;
        }),
        readAgentCapabilities(ctx, deviceId, 'claude-code'),
        readAgentCapabilities(ctx, deviceId, 'codex'),
        readAgentCapabilities(ctx, deviceId, 'pi'),
      ]);

      if (!isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'providers', startDomainVersion)) {
        return;
      }

      const parsedProviders = providersFailed ? null : parseProviderListPayload(rawProviders);
      if (!providersFailed && parsedProviders) {
        state.providersConfirmed = true;
        state.providersLive = true;
        state.staleDomains.delete('providers');
      } else {
        state.staleDomains.add('providers');
      }
      const providers = parsedProviders ? parsedProviders.providers : state.meta.providers;
      const providerOrder = parsedProviders
        ? parsedProviders.providerOrder
        : state.meta.providerOrder;
      const modelVisibilityOverrides = parsedProviders
        ? parsedProviders.modelVisibilityOverrides
        : state.meta.modelVisibilityOverrides;

      const agentFastModeCaps: Partial<Record<'claude-code' | 'codex' | 'pi', boolean>> = {
        ...(state.meta.agentFastModeCaps ?? {}),
        ...(typeof ccCap?.hasFastMode === 'boolean' ? { 'claude-code': ccCap.hasFastMode } : {}),
        ...(typeof codexCap?.hasFastMode === 'boolean' ? { codex: codexCap.hasFastMode } : {}),
        ...(typeof piCap?.hasFastMode === 'boolean' ? { pi: piCap.hasFastMode } : {}),
      };
      const agentCapabilities: Partial<
        Record<'claude-code' | 'codex' | 'pi', NaraAgentCapabilitySnapshot>
      > = {
        ...(state.meta.agentCapabilities ?? {}),
        ...(ccCap ? { 'claude-code': ccCap } : {}),
        ...(codexCap ? { codex: codexCap } : {}),
        ...(piCap ? { pi: piCap } : {}),
      };

      state.meta = {
        ...state.meta,
        providers,
        providersLoadError: providersLoadError ?? null,
        ...(providerOrder !== undefined ? { providerOrder } : {}),
        ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
        ...(Object.keys(agentFastModeCaps).length > 0 ? { agentFastModeCaps } : {}),
        ...(Object.keys(agentCapabilities).length > 0 ? { agentCapabilities } : {}),
      };
      persistIfValid(ctx, state, startGen);
      emitDeviceChange(ctx, deviceId, ['providers']);
    },
    mode,
  );
}

export function refreshFavorites(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<void> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const startGen = ctx.deps.getScopeGeneration();
  return runCoalesced(
    ctx,
    deviceId,
    'favorites',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'favorites');
      try {
        const rawFavorites = await ctx.deps.invoke<unknown>(deviceId, MODEL_FAVORITES_GET, []);
        const parsed = parseModelFavorites(rawFavorites);
        if (
          !isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'favorites', startDomainVersion)
        ) {
          return;
        }
        state.localFavorites = parsed;
        state.favoritesConfirmed = true;
        state.favoritesLive = true;
        state.staleDomains.delete('favorites');
        state.meta = {
          ...state.meta,
          favorites: parsed,
          favoritesLoaded: true,
          favoritesSourceDeviceId: undefined,
        };
        persistIfValid(ctx, state, startGen);
        emitDeviceChange(ctx, deviceId, ['favorites']);
      } catch {
        if (ctx.deps.getScopeGeneration() === startGen) {
          state.staleDomains.add('favorites');
        }
      }
    },
    mode,
  );
}

export function refreshPlugins(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
  opts: { followUpIfChanged?: boolean } = {},
): Promise<void> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  if (opts.followUpIfChanged) {
    state.pluginFollowUpIfChanged = true;
  }
  const startGen = ctx.deps.getScopeGeneration();
  const triggerFollowUp = (id: string, nextMode: 'join' | 'trailing') =>
    refreshPlugins(ctx, id, nextMode);
  return runCoalesced(
    ctx,
    deviceId,
    'plugins',
    async () => {
      const startLinkEpoch = state.linkEpoch;
      const startDomainVersion = getDomainVersion(state, 'plugins');
      const checkFollowUpIfChanged = state.pluginFollowUpIfChanged;
      state.pluginFollowUpIfChanged = false;
      try {
        const raw = await ctx.deps.invoke<unknown>(deviceId, 'maker:list-plugin-engines', [
          { includeIcons: false },
        ]);
        const engines = normalizePluginEngines(raw);
        if (!isReadStillCurrent(ctx, state, startGen, startLinkEpoch, 'plugins', startDomainVersion)) {
          if (checkFollowUpIfChanged) state.pluginFollowUpIfChanged = true;
          return;
        }
        const prevFingerprint = JSON.stringify(state.meta.pluginEngines ?? []);
        const nextFingerprint = JSON.stringify(engines);
        const now = Date.now();
        state.pluginEnginesConfirmed = true;
        state.pluginEnginesLive = true;
        state.pluginsFetchedAt = now;
        state.staleDomains.delete('plugins');
        state.meta = { ...state.meta, pluginEngines: engines };
        persistIfValid(ctx, state, startGen);
        emitDeviceChange(ctx, deviceId, ['plugins']);
        if (isDeviceActive(ctx, deviceId)) {
          if (state.pluginFollowUpPendingUntil > 0) {
            const deadline = state.pluginFollowUpPendingUntil;
            state.pluginFollowUpPendingUntil = 0;
            if (now <= deadline) {
              schedulePluginFollowUpRefresh(ctx, deviceId, triggerFollowUp);
            }
          } else if (checkFollowUpIfChanged && nextFingerprint !== prevFingerprint) {
            schedulePluginFollowUpRefresh(ctx, deviceId, triggerFollowUp);
          }
        }
      } catch {
        if (ctx.deps.getScopeGeneration() === startGen) {
          if (checkFollowUpIfChanged) state.pluginFollowUpIfChanged = true;
          state.staleDomains.add('plugins');
        }
      }
    },
    mode,
  );
}

export function refreshPluginsForPicker(ctx: DeviceConfigContext, deviceId: string): Promise<void> {
  if (!deviceId) return Promise.resolve();
  const startGen = ctx.deps.getScopeGeneration();
  const run = refreshPlugins(ctx, deviceId);
  void run.then(() => {
    if (ctx.deps.getScopeGeneration() !== startGen || !isDeviceActive(ctx, deviceId)) return;
    const state = ctx.devices.get(deviceId);
    if (!state || (state.meta.pluginEngines?.length ?? 0) === 0) return;
    const now = Date.now();
    const last = ctx.lastPluginHarnessRefreshAt.get(deviceId) ?? 0;
    if (now - last < PLUGIN_ENGINE_REFRESH_COOLDOWN_MS) return;
    ctx.lastPluginHarnessRefreshAt.set(deviceId, now);
    const refreshEpoch = state.linkEpoch;
    void ctx.deps
      .invoke(deviceId, 'maker:refresh-plugin-engines', [])
      .then(() => {
        if (ctx.deps.getScopeGeneration() !== startGen || state.linkEpoch !== refreshEpoch) {
          return;
        }
        if (!isDeviceActive(ctx, deviceId)) {
          markStale(ctx, state, 'plugins');
          state.pluginFollowUpPendingUntil = Math.max(
            state.pluginFollowUpPendingUntil,
            Date.now() + PLUGIN_FOLLOW_UP_DEFER_WINDOW_MS,
          );
          return;
        }
        schedulePluginFollowUpRefresh(ctx, deviceId, (id, nextMode) =>
          refreshPlugins(ctx, id, nextMode),
        );
      })
      .catch(() => undefined);
  });
  return run;
}

export function refreshPluginsIfStale(
  ctx: DeviceConfigContext,
  deviceId: string,
  maxAgeMs = 2000,
): Promise<void> {
  if (!deviceId) return Promise.resolve();
  const state = ctx.devices.get(deviceId);
  if (
    !state?.tracked ||
    !state.pluginEnginesLive ||
    state.staleDomains.has('plugins') ||
    Date.now() - state.pluginsFetchedAt >= maxAgeMs
  ) {
    return refreshPlugins(ctx, deviceId);
  }
  return Promise.resolve();
}

export async function loadPrimaryMeta(
  ctx: DeviceConfigContext,
  deviceId: string,
  opts: { onlyStale?: boolean; mode?: 'join' | 'trailing' } = {},
): Promise<RunnerMetaResponse> {
  const state = getOrCreateDeviceState(ctx, deviceId);
  state.tracked = true;
  const onlyStale = opts.onlyStale === true;
  const mode = opts.mode ?? 'join';
  const now = Date.now();
  const tasks: Promise<unknown>[] = [];
  if (!onlyStale || !state.workdirsLive || state.staleDomains.has('workdirs')) {
    tasks.push(refreshWorkdirs(ctx, deviceId, mode).catch(() => undefined));
  }
  if (!onlyStale || !state.projectAliasesLive || state.staleDomains.has('projectAliases')) {
    tasks.push(refreshProjectAliases(ctx, deviceId, mode).catch(() => undefined));
  }
  if (!onlyStale || !state.agentsLive || state.staleDomains.has('agents')) {
    tasks.push(refreshAgents(ctx, deviceId, mode));
  }
  if (!onlyStale || !state.providersLive || state.staleDomains.has('providers')) {
    tasks.push(refreshProviders(ctx, deviceId, mode));
  }
  if (!onlyStale || !state.favoritesLive || state.staleDomains.has('favorites')) {
    tasks.push(refreshFavorites(ctx, deviceId, mode));
  }
  if (!onlyStale || !isPluginsFresh(state, now)) {
    tasks.push(refreshPlugins(ctx, deviceId, mode));
  }
  if (tasks.length === 0) {
    state.primaryLoaded = true;
    return state.meta;
  }

  const startGen = ctx.deps.getScopeGeneration();
  const startLinkEpoch = state.linkEpoch;
  state.primaryLoading = true;
  try {
    await Promise.all(tasks);
    const hasPrimaryStale =
      state.staleDomains.has('agents') ||
      state.staleDomains.has('providers') ||
      state.staleDomains.has('favorites') ||
      state.staleDomains.has('plugins');
    if (
      ctx.deps.getScopeGeneration() === startGen &&
      state.linkEpoch === startLinkEpoch &&
      !hasPrimaryStale
    ) {
      state.primaryLoaded = true;
      const m = state.meta;
      ctx.deps.recordLog(
        m.providersLoadError ? 'warn' : 'info',
        `runnerMeta(${deviceId.slice(0, 8)}…): providers=${m.providers.length}${m.providersLoadError ? ` (err: ${m.providersLoadError})` : ''}, favorites=${m.favorites?.length ?? 0}, plugins=${m.pluginEngines?.length ?? 0}`,
      );
    }
    return state.meta;
  } finally {
    if (ctx.deps.getScopeGeneration() === startGen) {
      state.primaryLoading = false;
      emitDeviceChange(ctx, deviceId, ['agents', 'providers', 'favorites', 'plugins']);
    }
  }
}
