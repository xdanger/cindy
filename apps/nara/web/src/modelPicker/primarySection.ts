import {
  isNonLocalModelFavoriteSource,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import { resolveStoredModelEntry, type ProviderView, type UnifiedModelEntry } from '@cindy/model-providers';
import {
  isGeminiModel,
  isPluginEngineProviderId,
  pluginEngineModelsOrDefault,
  type ModelPickerItem,
} from '../modelPickerPure';
import type { NaraModelFavorite, NaraPluginEngine, RunnerMetaResponse } from '../types';
import type { CompiledLocalCatalog, CompiledRemoteCatalog } from './catalogSources';
import {
  buildBuiltinHarnesses,
  favoriteAgentToBuiltin,
  makeBuiltinItem,
  makePluginItem,
  modelRouteKey,
  reconcileEffortForHarness,
  reconcileSpeedForHarness,
} from './items';

type RawFavorite = NaraModelFavorite | RemoteModelFavorite;

interface FavoriteLookupScope {
  unifiedEntries: readonly UnifiedModelEntry[];
  providerNameById: ReadonlyMap<string, string>;
  providerSourceById: ReadonlyMap<string, ProviderView['source']>;
  pluginEngines: readonly NaraPluginEngine[];
  agentFastModeCaps?: RunnerMetaResponse['agentFastModeCaps'];
  remoteDevice?: { deviceId: string; deviceName: string };
}

export interface ResolvedFavorites {
  items: ModelPickerItem[];
  modelKeys: Set<string>;
  antigravityModelIds: Set<string>;
}

export interface PrimarySectionResult {
  primaryItems: ModelPickerItem[];
  primaryDirectItemIds: Set<string>;
}

function makeFavoriteItemId(
  favoriteRunnerId: string,
  uid: string,
  agentDeviceId: string | undefined,
  providerId: string,
  modelId: string,
): string {
  return `fav:${favoriteRunnerId}:${agentDeviceId ?? 'local'}:${providerId}:${modelId}:${uid}`;
}

function resolveBuiltinFavorite(
  favoriteRunnerId: string,
  fav: RawFavorite,
  providerId: string,
  scope: FavoriteLookupScope,
): ModelPickerItem | null {
  const entry = resolveStoredModelEntry(scope.unifiedEntries, providerId, fav.modelId);
  if (!entry) return null;
  const harnesses = buildBuiltinHarnesses(
    entry,
    scope.remoteDevice ? undefined : scope.agentFastModeCaps,
    scope.providerSourceById.get(entry.providerId),
  );
  if (harnesses.length === 0) return null;
  const favAgent = favoriteAgentToBuiltin(fav.agent);
  const activeHarness = harnesses.find((h) => h.id === favAgent);
  if (!activeHarness) return null;
  const providerName = scope.providerNameById.get(entry.providerId) ?? entry.providerId;
  return makeBuiltinItem({
    id: makeFavoriteItemId(
      favoriteRunnerId,
      fav.uid,
      scope.remoteDevice?.deviceId,
      entry.providerId,
      entry.modelId,
    ),
    section: 'favorite',
    entry,
    providerName,
    harnesses,
    defaultHarness: activeHarness.id,
    defaultEffort: reconcileEffortForHarness(fav.effort, activeHarness),
    defaultSpeed: reconcileSpeedForHarness(fav.fast ?? false, activeHarness),
    favoriteUid: fav.uid,
    ...(scope.remoteDevice
      ? {
          agentDeviceId: scope.remoteDevice.deviceId,
          agentDeviceName: scope.remoteDevice.deviceName,
        }
      : {}),
  });
}

function resolvePluginFavorite(
  favoriteRunnerId: string,
  fav: RawFavorite,
  providerId: string,
  engines: readonly NaraPluginEngine[],
): ModelPickerItem | null {
  const engine = engines.find((e) => e.providerId === providerId);
  if (!engine) return null;
  const model = pluginEngineModelsOrDefault(engine).find((m) => m.id === fav.modelId);
  if (!model) return null;
  return makePluginItem({
    id: makeFavoriteItemId(favoriteRunnerId, fav.uid, engine.agentDeviceId, engine.providerId, model.id),
    section: 'favorite',
    engine,
    model,
    requestedEffort: fav.effort,
    favoriteUid: fav.uid,
  });
}

function resolveFavoriteInScope(
  favoriteRunnerId: string,
  fav: RawFavorite,
  providerId: string,
  scope: FavoriteLookupScope,
): ModelPickerItem | null {
  return isPluginEngineProviderId(providerId)
    ? resolvePluginFavorite(favoriteRunnerId, fav, providerId, scope.pluginEngines)
    : resolveBuiltinFavorite(favoriteRunnerId, fav, providerId, scope);
}

function remoteLookupScope(remote: CompiledRemoteCatalog): FavoriteLookupScope {
  return {
    unifiedEntries: remote.unifiedEntries,
    providerNameById: remote.providerNameById,
    providerSourceById: remote.providerSourceById,
    pluginEngines: remote.pluginEngines,
    remoteDevice: { deviceId: remote.deviceId, deviceName: remote.deviceName },
  };
}

export function resolveFavoriteItems(opts: {
  rawFavorites: readonly RawFavorite[] | undefined;
  localDeviceId: string | undefined;
  agentFastModeCaps: RunnerMetaResponse['agentFastModeCaps'];
  local: CompiledLocalCatalog;
  remoteCatalogs: readonly CompiledRemoteCatalog[];
  remoteCatalogByDeviceId: ReadonlyMap<string, CompiledRemoteCatalog>;
}): ResolvedFavorites {
  const items: ModelPickerItem[] = [];
  const modelKeys = new Set<string>();
  const antigravityModelIds = new Set<string>();
  const favoriteRunnerId = opts.localDeviceId ?? 'local';
  const localScope: FavoriteLookupScope = {
    unifiedEntries: opts.local.unifiedEntries,
    providerNameById: opts.local.providerNameById,
    providerSourceById: opts.local.providerSourceById,
    pluginEngines: opts.local.listedPluginEngines,
    agentFastModeCaps: opts.agentFastModeCaps,
  };
  const favorites = Array.isArray(opts.rawFavorites) ? opts.rawFavorites : [];

  for (const fav of favorites) {
    if (!fav?.providerId || !fav.modelId) continue;
    let resolvedFav: ModelPickerItem | null = null;
    const agentDeviceSource = parseAgentDeviceFavoriteSource(fav.providerId);
    const shareSource = !agentDeviceSource
      ? parseProviderShareFavoriteSource(fav.providerId)
      : null;

    if (agentDeviceSource) {
      if (opts.localDeviceId && agentDeviceSource.deviceId === opts.localDeviceId) {
        resolvedFav = resolveFavoriteInScope(
          favoriteRunnerId,
          fav,
          agentDeviceSource.providerId,
          localScope,
        );
      } else {
        const targetRemote = opts.remoteCatalogByDeviceId.get(agentDeviceSource.deviceId);
        if (targetRemote && !targetRemote.isShare && !targetRemote.offline) {
          resolvedFav = resolveFavoriteInScope(
            favoriteRunnerId,
            fav,
            agentDeviceSource.providerId,
            remoteLookupScope(targetRemote),
          );
        }
      }
    } else if (shareSource) {
      const targetShare = opts.remoteCatalogs.find(
        (remote) =>
          remote.isShare && !remote.offline && remote.favoriteSourceWireKey === fav.providerId,
      );
      if (targetShare) {
        resolvedFav = resolveFavoriteInScope(
          favoriteRunnerId,
          fav,
          shareSource.providerId,
          remoteLookupScope(targetShare),
        );
      }
    } else if (isNonLocalModelFavoriteSource(fav.providerId)) {
      continue;
    } else {
      resolvedFav = resolveFavoriteInScope(favoriteRunnerId, fav, fav.providerId, localScope);
    }

    if (!resolvedFav) continue;
    items.push(resolvedFav);
    modelKeys.add(modelRouteKey(resolvedFav.agentDeviceId, resolvedFav.providerId, resolvedFav.modelId));
    if (
      resolvedFav.harnessBrand === 'antigravity' &&
      isGeminiModel({ id: resolvedFav.modelId, displayName: resolvedFav.displayName })
    ) {
      antigravityModelIds.add(resolvedFav.modelId);
    }
  }

  return { items, modelKeys, antigravityModelIds };
}

export function appendAntigravityGeminiItems(opts: {
  resolvedFavorites: ResolvedFavorites;
  local: CompiledLocalCatalog;
  remoteCatalogs: readonly CompiledRemoteCatalog[];
}): PrimarySectionResult {
  const primaryItems = [...opts.resolvedFavorites.items];
  const primaryModelKeys = new Set(opts.resolvedFavorites.modelKeys);
  const primaryAntigravityModelIds = new Set(opts.resolvedFavorites.antigravityModelIds);
  const primaryDirectItemIds = new Set<string>();
  const candidateAntigravityEngines: NaraPluginEngine[] = [
    ...opts.local.listedPluginEngines,
    ...opts.remoteCatalogs
      .filter((remote) => !remote.isShare)
      .flatMap((remote) => remote.pluginEngines),
  ];

  for (const engine of candidateAntigravityEngines) {
    if (engine.availability.state !== 'available') continue;
    if (!isAntigravityEngine(engine)) continue;
    for (const model of engine.models) {
      if (!isGeminiModel(model)) continue;
      const key = modelRouteKey(engine.agentDeviceId, engine.providerId, model.id);
      if (primaryModelKeys.has(key) || primaryAntigravityModelIds.has(model.id)) continue;
      const idPrefix = engine.agentDeviceId ? `plugin:${engine.agentDeviceId}:` : 'plugin:';
      const itemId = `${idPrefix}${engine.providerId}:${model.id}`;
      primaryItems.push(
        makePluginItem({
          id: itemId,
          section: 'antigravity',
          engine,
          model,
        }),
      );
      primaryDirectItemIds.add(itemId);
      primaryModelKeys.add(key);
      primaryAntigravityModelIds.add(model.id);
    }
  }

  return { primaryItems, primaryDirectItemIds };
}

export function markDisambiguatedPrimaryItems(primaryItems: readonly ModelPickerItem[]): void {
  const nameCounts = new Map<string, number>();
  for (const item of primaryItems) {
    const key = item.displayName.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }
  for (const item of primaryItems) {
    if ((nameCounts.get(item.displayName.toLowerCase()) ?? 0) > 1) {
      item.needsDisambiguation = true;
    }
  }
}
