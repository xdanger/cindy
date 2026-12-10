import { isAntigravityEngine } from '@cindy/maker-shared/branding';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import {
  inferModelIconKind,
  isGeminiModel,
  isPluginEngineProviderId,
  normalizeAgentDeviceId,
  normalizePluginEngines,
  parseProviderListPayload,
  pluginEngineModelsOrDefault,
  type ModelIconKind,
  type ModelPickerCatalog,
  type ResolvedModelSelection,
} from '../modelPickerPure';
import { createNullMap, hasOwn, ownGet } from '../record';
import type { NaraRemoteRunnerCatalog, RunnerMetaResponse } from '../types';
import {
  areRemoteMapsEqual,
  buildStoredDeviceModels,
  cloneNullMap,
  hasEntries,
  isDeviceModelsEmpty,
  mergeLocalEntries,
  pruneExpiredRemoteEntry,
  pruneExpiredRemotes,
} from './maps';
import {
  BUILTIN_AGENTS,
  MAX_REMOTE_CATALOGS_PER_DEVICE,
  REMOTE_MODEL_NAME_TRUST_TTL_MS,
  providerModelKey,
  sanitizeDisplayName,
  type CompactModelDisplay,
  type DeviceUpdateResult,
  type ExtractedModelEntry,
  type ModelNameCatalog,
  type StoredDeviceModels,
  type StoredRemoteCatalogModels,
} from './types';

function collectUnifiedProviderEntries(
  providers: readonly ProviderView[],
  catalog: ModelNameCatalog,
  out: ExtractedModelEntry[],
): void {
  try {
    const unified = catalog.unifiedModelEntries({
      providers: [...providers],
      agents: BUILTIN_AGENTS,
      scope: 'draft',
      includeHiddenProviders: true,
    });
    for (const entry of unified) {
      const displayName = sanitizeDisplayName(entry.displayName);
      if (!displayName) continue;
      const iconKind = inferModelIconKind(
        entry.modelId,
        displayName,
        entry.providerId,
        entry.group,
      );
      const ids = new Set<string>();
      if (entry.modelId.trim()) ids.add(entry.modelId.trim());
      for (const cap of Object.values(entry.capabilities)) {
        if (cap?.wireModelId?.trim()) ids.add(cap.wireModelId.trim());
      }
      for (const id of ids) {
        out.push({
          providerId: entry.providerId,
          modelId: id,
          displayName,
          iconKind,
          isPlugin: false,
        });
      }
    }
  } catch {}
}

function collectEntriesFromProviders(
  rawProviders: unknown,
  catalog: ModelNameCatalog | null,
  out: ExtractedModelEntry[],
): void {
  const parsed = parseProviderListPayload(
    Array.isArray(rawProviders) ? { providers: rawProviders } : rawProviders,
  );
  const exactProviderModels = new Set<string>();

  const pushCatalogModels = (
    provider: ProviderView,
    modelMap: ProviderView['models'] | undefined,
  ) => {
    if (!modelMap || typeof modelMap !== 'object') return;
    const providerId = provider.id.trim();
    if (!providerId) return;
    for (const agent of BUILTIN_AGENTS) {
      const models = modelMap[agent];
      if (!Array.isArray(models)) continue;
      const stripPrefix = provider.routing?.[agent]?.modelIdRewrite?.stripPrefix;
      for (const rawModel of models) {
        if (!rawModel || typeof rawModel !== 'object') continue;
        const model = rawModel as CatalogModel;
        const id = typeof model.id === 'string' ? model.id.trim() : '';
        const name = sanitizeDisplayName(model.name);
        if (!id || !name) continue;
        const iconKind = inferModelIconKind(id, name, providerId, model.group);
        exactProviderModels.add(providerModelKey(providerId, id));
        out.push({
          providerId,
          modelId: id,
          displayName: name,
          iconKind,
          isPlugin: false,
        });
        const aliasIds = new Set<string>();
        const normalizedId = catalog ? catalog.unifiedModelKeyId(id) : id;
        if (normalizedId && normalizedId !== id) aliasIds.add(normalizedId);
        if (stripPrefix && id.startsWith(stripPrefix)) {
          const stripped = id.slice(stripPrefix.length).trim();
          if (stripped && stripped !== id) aliasIds.add(stripped);
        }
        for (const aliasId of aliasIds) {
          const aliasKey = providerModelKey(providerId, aliasId);
          if (!exactProviderModels.has(aliasKey)) {
            out.push({
              providerId,
              modelId: aliasId,
              displayName: name,
              iconKind,
              isPlugin: false,
              lowPriority: true,
            });
          }
        }
      }
    }
  };

  for (const provider of parsed.providers) {
    pushCatalogModels(provider, provider.models);
    if (provider.subscriptionDisplayModels) {
      pushCatalogModels(provider, provider.subscriptionDisplayModels);
    }
  }

  if (catalog && parsed.providers.length > 0) {
    collectUnifiedProviderEntries(parsed.providers, catalog, out);
  }
}

function collectEntriesFromPluginEngines(rawEngines: unknown, out: ExtractedModelEntry[]): void {
  const engines = normalizePluginEngines(rawEngines);
  for (const engine of engines) {
    const isAg = isAntigravityEngine(engine);
    for (const model of pluginEngineModelsOrDefault(engine)) {
      const id = model.id.trim();
      const displayName = sanitizeDisplayName(model.displayName);
      if (!id || !displayName) continue;
      const iconKind: ModelIconKind =
        isGeminiModel(model) || isAg
          ? 'gemini'
          : inferModelIconKind(id, displayName, engine.providerId);
      out.push({
        providerId: engine.providerId,
        modelId: id,
        displayName,
        iconKind,
        isPlugin: true,
      });
    }
  }
}

function isRemoteTimestampTrusted(
  domainTs: number | undefined,
  fallbackTs: number | undefined,
  now: number,
): { trusted: boolean; expiresAt?: number } {
  const effective = domainTs ?? fallbackTs;
  if (typeof effective !== 'number' || !Number.isFinite(effective)) {
    return { trusted: true, expiresAt: now + REMOTE_MODEL_NAME_TRUST_TTL_MS };
  }
  const expiresAt = effective + REMOTE_MODEL_NAME_TRUST_TTL_MS;
  return { trusted: now < expiresAt, expiresAt };
}

function buildTrustedRemoteEntry(
  remote: NaraRemoteRunnerCatalog,
  catalog: ModelNameCatalog | null,
  now: number,
): StoredRemoteCatalogModels | null {
  if (!remote || typeof remote !== 'object' || remote.offline === true) return null;
  const provTrust = isRemoteTimestampTrusted(remote.providersFetchedAt, remote.fetchedAt, now);
  const pluginTrust = isRemoteTimestampTrusted(remote.pluginsFetchedAt, remote.fetchedAt, now);

  let pm = createNullMap<CompactModelDisplay>();
  let m = createNullMap<CompactModelDisplay>();
  let pe: number | undefined;
  if (provTrust.trusted && remote.providers !== undefined) {
    const provEntries: ExtractedModelEntry[] = [];
    collectEntriesFromProviders(remote.providers, catalog, provEntries);
    if (provEntries.length > 0) {
      const merged = mergeLocalEntries(pm, m, undefined, provEntries);
      pm = merged.pm;
      m = merged.m;
      if (hasEntries(pm) || hasEntries(m)) {
        pe = provTrust.expiresAt;
      }
    }
  }

  let pl = createNullMap<CompactModelDisplay>();
  let ge: number | undefined;
  if (pluginTrust.trusted && Array.isArray(remote.pluginEngines) && remote.pluginEngines.length > 0) {
    const pluginEntries: ExtractedModelEntry[] = [];
    collectEntriesFromPluginEngines(remote.pluginEngines, pluginEntries);
    if (pluginEntries.length > 0) {
      const merged = mergeLocalEntries(pl, createNullMap(), undefined, pluginEntries);
      pl = merged.pm;
      if (hasEntries(pl)) {
        ge = pluginTrust.expiresAt;
      }
    }
  }

  const hasProv = hasEntries(pm) || hasEntries(m);
  const hasPl = hasEntries(pl);
  if (!hasProv && !hasPl) return null;

  return {
    ...(hasProv && pe !== undefined ? { pe } : {}),
    ...(hasPl && ge !== undefined ? { ge } : {}),
    pm,
    m,
    ...(hasPl ? { pl } : {}),
  };
}

function buildFreshRemoteCatalogs(
  remoteCatalogs: readonly NaraRemoteRunnerCatalog[] | undefined,
  deviceId: string,
  prevRemotes: Record<string, StoredRemoteCatalogModels> | undefined,
  preserveOfflineFromPrev: boolean,
  catalog: ModelNameCatalog | null,
  now: number,
): Record<string, StoredRemoteCatalogModels> | undefined {
  const freshRemotes = createNullMap<StoredRemoteCatalogModels>();
  let remoteCount = 0;
  for (const remote of remoteCatalogs ?? []) {
    if (remoteCount >= MAX_REMOTE_CATALOGS_PER_DEVICE) break;
    const remoteId = typeof remote?.deviceId === 'string' ? remote.deviceId.trim() : '';
    if (!remoteId || remoteId === deviceId || hasOwn.call(freshRemotes, remoteId)) continue;
    if (remote.offline === true) {
      if (preserveOfflineFromPrev) {
        const prevRemote = ownGet(prevRemotes, remoteId);
        const kept = prevRemote ? pruneExpiredRemoteEntry(prevRemote, now) : null;
        if (kept) {
          freshRemotes[remoteId] = kept;
          remoteCount += 1;
        }
      }
      continue;
    }
    const built = buildTrustedRemoteEntry(remote, catalog, now);
    if (built) {
      freshRemotes[remoteId] = built;
      remoteCount += 1;
    }
  }
  return remoteCount > 0 ? freshRemotes : undefined;
}

function appendModelAndWireEntries(
  out: ExtractedModelEntry[],
  providerId: string,
  modelId: string,
  wireModelIds: readonly (string | undefined)[],
  displayName: string,
  iconKind: ModelIconKind,
  isPlugin: boolean,
): void {
  if (modelId.trim()) {
    out.push({
      providerId,
      modelId,
      displayName,
      iconKind,
      isPlugin,
    });
  }
  for (const wireModelId of wireModelIds) {
    if (wireModelId && wireModelId !== modelId) {
      out.push({
        providerId,
        modelId: wireModelId,
        displayName,
        iconKind,
        isPlugin,
      });
    }
  }
}

export function extractLocalModelNamesWithCatalog(
  meta: RunnerMetaResponse | null | undefined,
  catalog: ModelNameCatalog | null,
): ExtractedModelEntry[] {
  if (!meta) return [];
  const entries: ExtractedModelEntry[] = [];

  if (meta.agentCapabilities && typeof meta.agentCapabilities === 'object') {
    for (const snap of Object.values(meta.agentCapabilities)) {
      if (!snap || !Array.isArray(snap.availableModels)) continue;
      for (const model of snap.availableModels) {
        if (!model || typeof model !== 'object') continue;
        const id = typeof model.id === 'string' ? model.id.trim() : '';
        const displayName = sanitizeDisplayName(model.label);
        if (!id || !displayName) continue;
        entries.push({
          providerId: '',
          modelId: id,
          displayName,
          iconKind: inferModelIconKind(id, displayName, ''),
          isPlugin: false,
          isCapability: true,
          lowPriority: true,
        });
      }
    }
  }

  if (meta.providers !== undefined) {
    collectEntriesFromProviders(meta.providers, catalog, entries);
  }

  if (Array.isArray(meta.pluginEngines) && meta.pluginEngines.length > 0) {
    collectEntriesFromPluginEngines(meta.pluginEngines, entries);
  }

  return entries;
}

export function extractCatalogModelEntries(
  catalog: ModelPickerCatalog,
  deviceId: string,
): ExtractedModelEntry[] {
  const localEntries: ExtractedModelEntry[] = [];
  for (const item of catalog.allItems) {
    if (item.offline) continue;
    if (normalizeAgentDeviceId(item.agentDeviceId, deviceId)) continue;
    const isPlugin = item.kind === 'plugin' || isPluginEngineProviderId(item.providerId);
    const displayName = sanitizeDisplayName(item.displayName);
    if (!displayName) continue;
    appendModelAndWireEntries(
      localEntries,
      item.providerId,
      item.modelId,
      item.harnesses.map((harness) => harness.wireModelId),
      displayName,
      item.iconKind,
      isPlugin,
    );
  }
  return localEntries;
}

export function extractResolvedModelEntries(resolved: ResolvedModelSelection): {
  entries: ExtractedModelEntry[];
  isPlugin: boolean;
} {
  const { item, harness } = resolved;
  const displayName = sanitizeDisplayName(item.displayName);
  const isPlugin = item.kind === 'plugin' || isPluginEngineProviderId(item.providerId);
  const entries: ExtractedModelEntry[] = [];
  if (!displayName) return { entries, isPlugin };
  appendModelAndWireEntries(
    entries,
    item.providerId,
    item.modelId,
    [harness.wireModelId],
    displayName,
    item.iconKind,
    isPlugin,
  );
  return { entries, isPlugin };
}

export function applyRunnerMetaDeviceUpdate(
  prevDevice: StoredDeviceModels | undefined,
  deviceId: string,
  meta: RunnerMetaResponse,
  localEntries: readonly ExtractedModelEntry[],
  flags: {
    hasRemoteField: boolean;
    fromCacheHydration: boolean;
    shouldReplaceRemotes: boolean;
  },
  catalog: ModelNameCatalog | null,
  now: number,
): DeviceUpdateResult {
  const basePm = prevDevice?.pm ?? createNullMap<CompactModelDisplay>();
  const baseM = prevDevice?.m ?? createNullMap<CompactModelDisplay>();
  const mergedLocal = mergeLocalEntries(basePm, baseM, prevDevice?.cm, localEntries);

  let nextRemotes = pruneExpiredRemotes(prevDevice?.r, now);
  let nextRc: true | undefined = prevDevice?.rc;

  if (flags.shouldReplaceRemotes) {
    nextRemotes = buildFreshRemoteCatalogs(meta.remoteCatalogs, deviceId, prevDevice?.r, true, catalog, now);
    nextRc = true;
  } else if (flags.fromCacheHydration && flags.hasRemoteField && prevDevice?.rc !== true) {
    nextRemotes = buildFreshRemoteCatalogs(meta.remoteCatalogs, deviceId, prevDevice?.r, false, catalog, now);
  }

  const remotesChanged = !areRemoteMapsEqual(prevDevice?.r, nextRemotes);
  const rcChanged = prevDevice?.rc !== nextRc;
  if (!mergedLocal.changed && !remotesChanged && !rcChanged) {
    return { nextDevice: prevDevice, changed: false };
  }
  const candidate = {
    pm: mergedLocal.pm,
    m: mergedLocal.m,
    cm: mergedLocal.cm,
    rc: nextRc,
    r: nextRemotes,
  };
  if (isDeviceModelsEmpty(candidate)) {
    return { nextDevice: undefined, changed: Boolean(prevDevice) };
  }
  return {
    changed: true,
    nextDevice: buildStoredDeviceModels(candidate),
  };
}

export function applyCatalogDeviceUpdate(
  prevDevice: StoredDeviceModels | undefined,
  localEntries: readonly ExtractedModelEntry[],
  now: number,
): DeviceUpdateResult {
  const basePm = prevDevice?.pm ?? createNullMap<CompactModelDisplay>();
  const baseM = prevDevice?.m ?? createNullMap<CompactModelDisplay>();
  const mergedLocal = mergeLocalEntries(basePm, baseM, prevDevice?.cm, localEntries);
  const nextRemotes = pruneExpiredRemotes(prevDevice?.r, now);
  const remotesChanged = !areRemoteMapsEqual(prevDevice?.r, nextRemotes);
  if (!mergedLocal.changed && !remotesChanged) {
    return { nextDevice: prevDevice, changed: false };
  }
  return {
    changed: true,
    nextDevice: buildStoredDeviceModels({
      pm: mergedLocal.pm,
      m: mergedLocal.m,
      cm: mergedLocal.cm,
      rc: prevDevice?.rc,
      r: nextRemotes,
    }),
  };
}

function filterMatchingRemoteEntries(
  bucket: Record<string, CompactModelDisplay>,
  entries: readonly ExtractedModelEntry[],
): ExtractedModelEntry[] {
  return entries.filter((entry) => {
    const providerId = entry.providerId.trim();
    return (
      Boolean(providerId) && hasOwn.call(bucket, providerModelKey(providerId, entry.modelId.trim()))
    );
  });
}

function updateTrustedRemoteEntry(
  prevRemote: StoredRemoteCatalogModels,
  isPlugin: boolean,
  entries: readonly ExtractedModelEntry[],
  now: number,
): StoredRemoteCatalogModels | null {
  if (isPlugin) {
    if (typeof prevRemote.ge !== 'number' || now >= prevRemote.ge || !prevRemote.pl) {
      return null;
    }
    const matchingEntries = filterMatchingRemoteEntries(prevRemote.pl, entries);
    if (matchingEntries.length === 0) return null;
    const mergedPl = mergeLocalEntries(prevRemote.pl, createNullMap(), undefined, matchingEntries);
    if (!mergedPl.changed) return null;
    return { ...prevRemote, pl: mergedPl.pm };
  }

  if (typeof prevRemote.pe !== 'number' || now >= prevRemote.pe) {
    return null;
  }
  const matchingEntries = filterMatchingRemoteEntries(prevRemote.pm, entries);
  if (matchingEntries.length === 0) return null;
  const mergedProv = mergeLocalEntries(prevRemote.pm, prevRemote.m, undefined, matchingEntries);
  if (!mergedProv.changed) return null;
  return { ...prevRemote, pm: mergedProv.pm, m: mergedProv.m };
}

export function applyResolvedModelDeviceUpdate(
  prevDevice: StoredDeviceModels | undefined,
  remoteId: string | null,
  isPlugin: boolean,
  entries: readonly ExtractedModelEntry[],
  now: number,
): DeviceUpdateResult {
  if (remoteId) {
    const basePm = prevDevice?.pm ?? createNullMap<CompactModelDisplay>();
    const baseM = prevDevice?.m ?? createNullMap<CompactModelDisplay>();
    const baseRemotes = pruneExpiredRemotes(prevDevice?.r, now);
    const prevRemote = ownGet(baseRemotes, remoteId);
    if (!prevRemote) return { nextDevice: prevDevice, changed: false };
    const nextRemote = updateTrustedRemoteEntry(prevRemote, isPlugin, entries, now);
    if (!nextRemote) return { nextDevice: prevDevice, changed: false };
    const updatedRemotes = cloneNullMap(baseRemotes);
    updatedRemotes[remoteId] = nextRemote;
    return {
      changed: true,
      nextDevice: buildStoredDeviceModels({
        pm: basePm,
        m: baseM,
        cm: prevDevice?.cm,
        rc: prevDevice?.rc,
        r: updatedRemotes,
      }),
    };
  }

  return applyCatalogDeviceUpdate(prevDevice, entries, now);
}
