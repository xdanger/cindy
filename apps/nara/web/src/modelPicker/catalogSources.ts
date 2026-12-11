import { providerShareFavoriteWireKey } from '@cindy/device-link';
import {
  UNIFIED_AGENT_PRIORITY,
  remoteInvocationModels,
  unifiedModelEntries,
  withEffectiveModelContextWindows,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';
import { isModelVisible } from '@cindy/model-providers/sections';
import {
  filterRemoteEnabledProviders,
  isPluginEngineOfferedRemotely,
  isPureHostRoutedPluginEngine,
  normalizePluginEngines,
  orderProviders,
  parseProviderListPayload,
  type AgentOption,
  type BuiltinAgentKind,
} from '../modelPickerPure';
import type { NaraPluginEngine, NaraRemoteRunnerCatalog, RunnerMetaResponse } from '../types';
import { parseAvailableAgents } from './items';

export interface CompiledLocalCatalog {
  availableAgents: AgentOption[];
  availableBuiltinAgents: BuiltinAgentKind[];
  orderedProviders: ProviderView[];
  providerNameById: Map<string, string>;
  providerSourceById: Map<string, ProviderView['source']>;
  hiddenProviderIds: Set<string>;
  unifiedEntries: UnifiedModelEntry[];
  listedPluginEngines: NaraPluginEngine[];
}

export interface CompiledRemoteCatalog {
  deviceId: string;
  deviceName: string;
  isShare: boolean;
  offline: boolean;
  providerLabel?: string;
  favoriteSourceWireKey?: string;
  providerNameById: Map<string, string>;
  providerSourceById: Map<string, ProviderView['source']>;
  providers: ProviderView[];
  unifiedEntries: UnifiedModelEntry[];
  pluginEngines: NaraPluginEngine[];
}

interface ProviderListSource {
  providers: unknown;
  providerOrder?: string[];
  modelVisibilityOverrides?: Record<string, boolean>;
}

function unpackOrderedProviders(source: ProviderListSource): {
  orderedProviders: ProviderView[];
  visibilityOverrides: Record<string, boolean> | undefined;
} {
  const parsed = parseProviderListPayload(
    Array.isArray(source.providers)
      ? {
          providers: source.providers,
          providerOrder: source.providerOrder,
          modelVisibilityOverrides: source.modelVisibilityOverrides,
        }
      : source.providers,
  );
  return {
    orderedProviders: orderProviders(parsed.providers, source.providerOrder ?? parsed.providerOrder),
    visibilityOverrides: source.modelVisibilityOverrides ?? parsed.modelVisibilityOverrides,
  };
}

function indexProviderNames(providers: readonly ProviderView[]): Map<string, string> {
  const providerNameById = new Map<string, string>();
  for (const provider of providers) {
    providerNameById.set(provider.id, provider.name || provider.id);
  }
  return providerNameById;
}

function indexProviderSources(
  providers: readonly ProviderView[],
): Map<string, ProviderView['source']> {
  const providerSourceById = new Map<string, ProviderView['source']>();
  for (const provider of providers) {
    providerSourceById.set(provider.id, provider.source);
  }
  return providerSourceById;
}

function isSyntheticStandbyShareProvider(provider: ProviderView): boolean {
  return (
    provider.source === 'user' &&
    provider.auth?.method === 'none' &&
    Object.keys(provider.routing ?? {}).length === 0
  );
}

function compileUnifiedEntries(
  providers: readonly ProviderView[],
  agents: readonly BuiltinAgentKind[],
  visibilityOverrides: Record<string, boolean> | undefined,
): UnifiedModelEntry[] {
  if (providers.length === 0 || agents.length === 0) return [];
  return unifiedModelEntries({
    providers: providers.map(withEffectiveModelContextWindows),
    agents: [...agents],
    scope: 'draft',
    isVisible: (providerId, model, agent) =>
      isModelVisible(visibilityOverrides?.[`${agent}:${providerId}:${model.id}`], model.defaultEnabled),
    includeHiddenProviders: true,
  });
}

export function compileLocalCatalog(meta: RunnerMetaResponse): CompiledLocalCatalog {
  const availableAgents = parseAvailableAgents(meta.agents);
  const availableBuiltinAgents = UNIFIED_AGENT_PRIORITY.filter((agent) =>
    availableAgents.some((a) => a.id === agent),
  );
  const { orderedProviders, visibilityOverrides } = unpackOrderedProviders(meta);
  const providerNameById = indexProviderNames(orderedProviders);
  const providerSourceById = indexProviderSources(orderedProviders);
  const hiddenProviderIds = new Set<string>();
  for (const provider of orderedProviders) {
    if (provider.hidden === true) hiddenProviderIds.add(provider.id);
  }
  const unifiedEntries = compileUnifiedEntries(
    orderedProviders,
    availableBuiltinAgents,
    visibilityOverrides,
  );
  const listedPluginEngines = normalizePluginEngines(meta.pluginEngines ?? []).filter(
    (engine) =>
      engine.availability.state !== 'unavailable' &&
      !isPureHostRoutedPluginEngine(engine) &&
      engine.hidden !== true,
  );
  return {
    availableAgents,
    availableBuiltinAgents,
    orderedProviders,
    providerNameById,
    providerSourceById,
    hiddenProviderIds,
    unifiedEntries,
    listedPluginEngines,
  };
}

function compileSingleRemoteCatalog(remote: NaraRemoteRunnerCatalog): CompiledRemoteCatalog {
  const isShare = remote.isShare === true;
  const { orderedProviders, visibilityOverrides } = unpackOrderedProviders(remote);
  const providers = isShare
    ? orderedProviders.map(remoteInvocationModels)
    : filterRemoteEnabledProviders(orderedProviders);
  const providerNameById = indexProviderNames(providers);
  const providerSourceById = indexProviderSources(
    isShare
      ? providers.filter((provider) => !isSyntheticStandbyShareProvider(provider))
      : providers,
  );
  const unifiedEntries = compileUnifiedEntries(providers, UNIFIED_AGENT_PRIORITY, visibilityOverrides);
  const pluginEngines = normalizePluginEngines(remote.pluginEngines ?? [])
    .filter(
      (engine) =>
        !isPureHostRoutedPluginEngine(engine) &&
        (isShare ? engine.availability.state !== 'unavailable' : isPluginEngineOfferedRemotely(engine)),
    )
    .map((engine) => ({
      ...engine,
      agentDeviceId: remote.deviceId,
      agentDeviceName: remote.deviceName,
    }));
  const favoriteSourceWireKey = remote.favoriteSource
    ? (providerShareFavoriteWireKey(remote.favoriteSource) ?? undefined)
    : undefined;
  return {
    deviceId: remote.deviceId,
    deviceName: remote.deviceName,
    isShare,
    offline: remote.offline === true,
    ...(remote.providerLabel ? { providerLabel: remote.providerLabel } : {}),
    ...(favoriteSourceWireKey ? { favoriteSourceWireKey } : {}),
    providerNameById,
    providerSourceById,
    providers,
    unifiedEntries,
    pluginEngines,
  };
}

export function compileRemoteCatalogs(meta: RunnerMetaResponse): {
  remoteCatalogs: CompiledRemoteCatalog[];
  remoteCatalogByDeviceId: Map<string, CompiledRemoteCatalog>;
} {
  const remoteCatalogs: CompiledRemoteCatalog[] = [];
  const remoteCatalogByDeviceId = new Map<string, CompiledRemoteCatalog>();
  for (const remote of meta.remoteCatalogs ?? []) {
    if (!remote?.deviceId || remote.deviceId === meta.deviceId) continue;
    if (remoteCatalogByDeviceId.has(remote.deviceId)) continue;
    const compiled = compileSingleRemoteCatalog(remote);
    remoteCatalogs.push(compiled);
    remoteCatalogByDeviceId.set(remote.deviceId, compiled);
  }
  return { remoteCatalogs, remoteCatalogByDeviceId };
}
