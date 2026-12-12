import { MODEL_FAVORITES_GET, parseModelFavorites } from '@cindy/device-link';
import { normalizePluginEngines, parseProviderListPayload } from '../../modelPickerPure';
import type { NaraAgentCapabilitySnapshot, RunnerMetaResponse } from '../../types';
import {
  isDeviceMissingChannelError,
  isExplicitUnsupportedChannelError,
} from '../channelErrors';
import { parseAgentCapabilities } from './parsers';
import { refreshProjectAliases, refreshWorkdirs } from './projectDomains';
import { fetchProvidersFor, persistIfValid, runDomainRefresh } from './rpc';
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
  type InternalDeviceState,
} from './types';

type CapabilityAgent = 'claude-code' | 'codex' | 'pi';

type AgentCapabilityReadResult =
  | { status: 'ok'; snapshot: NaraAgentCapabilitySnapshot | undefined }
  | { status: 'unsupported' }
  | { status: 'transient' };

const UNREGISTERED_AGENT_CAPABILITY_RE =
  /\bAgent\s+['"][^'"]+['"]\s+is\s+not\s+registered\b|\bagent_not_registered\b|\bChannel\s+is\s+not\s+registered\b/i;

function isUnregisteredAgentCapabilityError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === 'object' && 'message' in error
        ? String((error as { message?: unknown }).message ?? '')
        : String(error ?? '');
  const code =
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code ?? '')
      : '';
  const errorKind =
    error && typeof error === 'object' && 'error' in error
      ? String((error as { error?: unknown }).error ?? '')
      : '';
  return UNREGISTERED_AGENT_CAPABILITY_RE.test(`${code} ${errorKind} ${message}`);
}

function maybeMarkPrimaryLoaded(state: InternalDeviceState): void {
  if (
    state.agentsLive &&
    state.providersLive &&
    state.favoritesLive &&
    state.pluginEnginesLive &&
    !state.meta.agentsLoadError &&
    !state.staleDomains.has('agents') &&
    !state.staleDomains.has('providers') &&
    !state.capabilitiesStale &&
    !state.staleDomains.has('favorites') &&
    !state.staleDomains.has('plugins')
  ) {
    state.primaryLoaded = true;
  }
}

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
  return runDomainRefresh(ctx, deviceId, 'agents', mode, async ({ state, startGen, isCurrent, isLinkCurrent }) => {
    try {
      const agents = await ctx.deps.invoke<unknown[]>(deviceId, 'maker:list-available-agents', []);
      if (isCurrent()) {
        state.agentsConfirmed = true;
        state.agentsLive = true;
        state.staleDomains.delete('agents');
        state.meta = {
          ...state.meta,
          agents: Array.isArray(agents) ? agents : [],
          agentsLoadError: null,
        };
        maybeMarkPrimaryLoaded(state);
        persistIfValid(ctx, state, startGen);
        emitDeviceChange(ctx, deviceId, ['agents']);
      }
    } catch (err) {
      if (isLinkCurrent()) {
        state.staleDomains.add('agents');
        state.meta = {
          ...state.meta,
          agents: [],
          agentsLoadError: err instanceof Error ? err.message : String(err),
        };
        emitDeviceChange(ctx, deviceId, ['agents']);
      }
    }
  });
}

async function readAgentCapabilities(
  ctx: DeviceConfigContext,
  deviceId: string,
  agent: CapabilityAgent,
): Promise<AgentCapabilityReadResult> {
  try {
    const cap = await ctx.deps.invoke<unknown>(deviceId, 'maker:get-capabilities', [agent]);
    return { status: 'ok', snapshot: parseAgentCapabilities(cap) };
  } catch (err) {
    if (
      isExplicitUnsupportedChannelError(err) ||
      isDeviceMissingChannelError(err) ||
      isUnregisteredAgentCapabilityError(err)
    ) {
      return { status: 'unsupported' };
    }
    return { status: 'transient' };
  }
}

export function refreshProviders(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<void> {
  return runDomainRefresh(ctx, deviceId, 'providers', mode, async ({ state, startGen, isCurrent }) => {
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

    if (!isCurrent()) return;

    const capEntries: ReadonlyArray<readonly [CapabilityAgent, AgentCapabilityReadResult]> = [
      ['claude-code', ccCap],
      ['codex', codexCap],
      ['pi', piCap],
    ];
    const hasTransientCapFailure = capEntries.some(([, result]) => result.status === 'transient');
    const parsedProviders = providersFailed ? null : parseProviderListPayload(rawProviders);
    if (!providersFailed && parsedProviders) {
      state.providersConfirmed = true;
      state.providersLive = true;
      state.staleDomains.delete('providers');
      state.capabilitiesStale = hasTransientCapFailure;
    } else {
      state.staleDomains.add('providers');
      state.capabilitiesStale = hasTransientCapFailure;
    }
    const providers = parsedProviders ? parsedProviders.providers : state.meta.providers;
    const providerOrder = parsedProviders
      ? parsedProviders.providerOrder
      : state.meta.providerOrder;
    const modelVisibilityOverrides = parsedProviders
      ? parsedProviders.modelVisibilityOverrides
      : state.meta.modelVisibilityOverrides;

    const agentFastModeCaps: Partial<Record<CapabilityAgent, boolean>> = {
      ...(state.meta.agentFastModeCaps ?? {}),
    };
    const agentCapabilities: Partial<Record<CapabilityAgent, NaraAgentCapabilitySnapshot>> = {
      ...(state.meta.agentCapabilities ?? {}),
    };
    for (const [agent, result] of capEntries) {
      if (result.status === 'transient') continue;
      if (result.status === 'unsupported' || !result.snapshot) {
        delete agentCapabilities[agent];
        delete agentFastModeCaps[agent];
        continue;
      }
      agentCapabilities[agent] = result.snapshot;
      if (typeof result.snapshot.hasFastMode === 'boolean') {
        agentFastModeCaps[agent] = result.snapshot.hasFastMode;
      } else {
        delete agentFastModeCaps[agent];
      }
    }

    const nextMeta: RunnerMetaResponse = {
      ...state.meta,
      providers,
      providersLoadError: providersLoadError ?? null,
      ...(providerOrder !== undefined ? { providerOrder } : {}),
      ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
    };
    if (Object.keys(agentFastModeCaps).length > 0) {
      nextMeta.agentFastModeCaps = agentFastModeCaps;
    } else {
      delete nextMeta.agentFastModeCaps;
    }
    if (Object.keys(agentCapabilities).length > 0) {
      nextMeta.agentCapabilities = agentCapabilities;
    } else {
      delete nextMeta.agentCapabilities;
    }
    state.meta = nextMeta;
    maybeMarkPrimaryLoaded(state);
    persistIfValid(ctx, state, startGen);
    emitDeviceChange(ctx, deviceId, ['providers']);
  });
}

export function refreshFavorites(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
): Promise<void> {
  return runDomainRefresh(ctx, deviceId, 'favorites', mode, async ({ state, startGen, isCurrent, isScopeCurrent }) => {
    try {
      const parsed = parseModelFavorites(await ctx.deps.invoke<unknown>(deviceId, MODEL_FAVORITES_GET, []));
      if (!isCurrent()) return;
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
      maybeMarkPrimaryLoaded(state);
      persistIfValid(ctx, state, startGen);
      emitDeviceChange(ctx, deviceId, ['favorites']);
    } catch {
      if (isScopeCurrent()) state.staleDomains.add('favorites');
    }
  });
}

export function refreshPlugins(
  ctx: DeviceConfigContext,
  deviceId: string,
  mode: 'join' | 'trailing' = 'join',
  opts: { followUpIfChanged?: boolean } = {},
): Promise<void> {
  const triggerFollowUp = (id: string, nextMode: 'join' | 'trailing') =>
    refreshPlugins(ctx, id, nextMode);
  return runDomainRefresh(
    ctx,
    deviceId,
    'plugins',
    mode,
    async ({ state, startGen, isCurrent, isScopeCurrent }) => {
      const checkFollowUpIfChanged = state.pluginFollowUpIfChanged;
      state.pluginFollowUpIfChanged = false;
      try {
        const raw = await ctx.deps.invoke<unknown>(deviceId, 'maker:list-plugin-engines', [
          { includeIcons: false },
        ]);
        const engines = normalizePluginEngines(raw);
        if (!isCurrent()) {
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
        maybeMarkPrimaryLoaded(state);
        persistIfValid(ctx, state, startGen);
        emitDeviceChange(ctx, deviceId, ['plugins']);
        if (isDeviceActive(ctx, deviceId)) {
          if (state.pluginFollowUpPendingUntil > 0) {
            const deadline = state.pluginFollowUpPendingUntil;
            state.pluginFollowUpPendingUntil = 0;
            if (now <= deadline) schedulePluginFollowUpRefresh(ctx, deviceId, triggerFollowUp);
          } else if (checkFollowUpIfChanged && nextFingerprint !== prevFingerprint) {
            schedulePluginFollowUpRefresh(ctx, deviceId, triggerFollowUp);
          }
        }
      } catch {
        if (isScopeCurrent()) {
          if (checkFollowUpIfChanged) state.pluginFollowUpIfChanged = true;
          state.staleDomains.add('plugins');
        }
      }
    },
    (state) => {
      if (opts.followUpIfChanged) state.pluginFollowUpIfChanged = true;
    },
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
    tasks.push(refreshWorkdirs(ctx, deviceId, mode, { paced: onlyStale }).then(() => true, () => false));
  }
  if (!onlyStale || !state.projectAliasesLive || state.staleDomains.has('projectAliases')) {
    tasks.push(refreshProjectAliases(ctx, deviceId, mode).catch(() => undefined));
  }
  if (!onlyStale || !state.agentsLive || state.staleDomains.has('agents')) {
    tasks.push(refreshAgents(ctx, deviceId, mode));
  }
  if (
    !onlyStale ||
    !state.providersLive ||
    state.staleDomains.has('providers') ||
    state.capabilitiesStale
  ) {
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
      state.capabilitiesStale ||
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
        m.providersLoadError || m.workdirsLoadError ? 'warn' : 'info',
        `runnerMeta(${deviceId.slice(0, 8)}…): providers=${m.providers.length}${m.providersLoadError ? ` (err: ${m.providersLoadError})` : ''}, workdirs=${m.workdirs.length}${m.workdirsLoadError ? ` (err: ${m.workdirsLoadError})` : ''}, favorites=${m.favorites?.length ?? 0}, plugins=${m.pluginEngines?.length ?? 0}`,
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
