import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';
import { orderEffortsForDisplay } from '@cindy/model-providers/effort-resolution';
import {
  getHarnessLabel,
  inferModelIconKind,
  pluginEngineModelsOrDefault,
  type BuiltinAgentKind,
  type ModelPickerCatalog,
  type ModelPickerItem,
  type PickerHarnessOption,
} from '../modelPickerPure';
import type { NaraPluginEngine, RunnerMetaResponse } from '../types';
import {
  compileLocalCatalog,
  compileRemoteCatalogs,
  type CompiledLocalCatalog,
  type CompiledRemoteCatalog,
} from './catalogSources';
import {
  buildBuiltinHarnesses,
  isBuiltinAgentKind,
  makeBuiltinItem,
  makePluginItem,
  resolveDefaultEffort,
} from './items';
import {
  appendAntigravityGeminiItems,
  markDisambiguatedPrimaryItems,
  resolveFavoriteItems,
} from './primarySection';

function makeDefaultBuiltinOtherItem(opts: {
  id: string;
  entry: UnifiedModelEntry;
  providerName: string;
  providerSource?: ProviderView['source'];
  agentFastModeCaps: RunnerMetaResponse['agentFastModeCaps'];
  remoteDevice?: { deviceId: string; deviceName: string };
}): ModelPickerItem | null {
  const harnesses = buildBuiltinHarnesses(opts.entry, opts.agentFastModeCaps, opts.providerSource);
  if (harnesses.length === 0) return null;
  const defaultHarness = harnesses.some((h) => h.id === opts.entry.recommended)
    ? opts.entry.recommended
    : harnesses[0]!.id;
  const activeHarness = harnesses.find((h) => h.id === defaultHarness) ?? harnesses[0]!;
  return makeBuiltinItem({
    id: opts.id,
    section: 'other',
    entry: opts.entry,
    providerName: opts.providerName,
    harnesses,
    defaultHarness,
    defaultEffort: activeHarness.defaultEffort,
    defaultSpeed: false,
    ...(opts.remoteDevice
      ? {
          agentDeviceId: opts.remoteDevice.deviceId,
          agentDeviceName: opts.remoteDevice.deviceName,
        }
      : {}),
  });
}

function makeOfflineSharePlaceholderItem(remote: CompiledRemoteCatalog): ModelPickerItem {
  const providerLabel = remote.providerLabel || remote.deviceName;
  return {
    id: `share-offline:${remote.deviceId}`,
    section: 'other',
    kind: 'builtin',
    providerId: remote.deviceId,
    providerName: providerLabel,
    agentDeviceId: remote.deviceId,
    agentDeviceName: remote.deviceName,
    modelId: '',
    displayName: providerLabel,
    iconKind: inferModelIconKind('', providerLabel, ''),
    harnesses: [],
    defaultHarness: 'claude-code',
    defaultEffort: '',
    defaultSpeed: false,
    offline: true,
    sourceTag: `${providerLabel} · ${remote.deviceName}`,
  };
}

function appendPluginOtherItems(
  target: ModelPickerItem[],
  engines: readonly NaraPluginEngine[],
  idPrefix: string,
  primaryDirectItemIds: ReadonlySet<string>,
): void {
  for (const engine of engines) {
    for (const model of pluginEngineModelsOrDefault(engine)) {
      const itemId = `${idPrefix}${engine.providerId}:${model.id}`;
      if (primaryDirectItemIds.has(itemId)) continue;
      target.push(
        makePluginItem({
          id: itemId,
          section: 'other',
          engine,
          model,
        }),
      );
    }
  }
}

function collectOtherModelItems(opts: {
  local: CompiledLocalCatalog;
  remoteCatalogs: readonly CompiledRemoteCatalog[];
  primaryDirectItemIds: ReadonlySet<string>;
  agentFastModeCaps: RunnerMetaResponse['agentFastModeCaps'];
}): ModelPickerItem[] {
  const otherItems: ModelPickerItem[] = [];
  for (const entry of opts.local.unifiedEntries) {
    if (opts.local.hiddenProviderIds.has(entry.providerId)) continue;
    const item = makeDefaultBuiltinOtherItem({
      id: `model:${entry.providerId}:${entry.modelId}`,
      entry,
      providerName: opts.local.providerNameById.get(entry.providerId) ?? entry.providerId,
      providerSource: opts.local.providerSourceById.get(entry.providerId),
      agentFastModeCaps: opts.agentFastModeCaps,
    });
    if (item) otherItems.push(item);
  }

  appendPluginOtherItems(
    otherItems,
    opts.local.listedPluginEngines,
    'plugin:',
    opts.primaryDirectItemIds,
  );

  for (const remote of opts.remoteCatalogs) {
    if (remote.offline) {
      otherItems.push(makeOfflineSharePlaceholderItem(remote));
      continue;
    }
    for (const entry of remote.unifiedEntries) {
      const item = makeDefaultBuiltinOtherItem({
        id: `remote:${remote.deviceId}:${entry.providerId}:${entry.modelId}`,
        entry,
        providerName: remote.providerNameById.get(entry.providerId) ?? entry.providerId,
        providerSource: remote.providerSourceById.get(entry.providerId),
        agentFastModeCaps: undefined,
        remoteDevice: { deviceId: remote.deviceId, deviceName: remote.deviceName },
      });
      if (item) otherItems.push(item);
    }
    appendPluginOtherItems(
      otherItems,
      remote.pluginEngines,
      `plugin:${remote.deviceId}:`,
      opts.primaryDirectItemIds,
    );
  }

  return otherItems;
}

function buildCapabilityFallbackItems(
  availableBuiltinAgents: readonly BuiltinAgentKind[],
  agentCapabilities: NonNullable<RunnerMetaResponse['agentCapabilities']>,
): ModelPickerItem[] {
  const capByModelId = new Map<
    string,
    {
      modelId: string;
      displayName: string;
      description?: string;
      harnesses: PickerHarnessOption[];
    }
  >();
  const capOrder: string[] = [];

  for (const agent of availableBuiltinAgents) {
    const snap = agentCapabilities[agent];
    if (!snap?.availableModels?.length) continue;
    const fastCapable =
      typeof snap.hasFastMode === 'boolean' ? snap.hasFastMode : agent !== 'pi';
    for (const m of snap.availableModels) {
      const supportsFastMode = Boolean(m.supportsFastMode && fastCapable);
      const supportsUltrafastMode = Boolean(supportsFastMode && m.supportsUltrafastMode === true);
      const efforts = [...orderEffortsForDisplay(m.efforts)];
      const harnessOption: PickerHarnessOption = {
        id: agent,
        label: getHarnessLabel(agent),
        wireModelId: m.id,
        efforts,
        defaultEffort: resolveDefaultEffort(m.defaultEffort, m.efforts),
        supportsFastMode,
        supportsUltrafastMode,
      };
      const existing = capByModelId.get(m.id);
      if (existing) {
        if (!existing.harnesses.some((h) => h.id === agent)) {
          existing.harnesses.push(harnessOption);
        }
      } else {
        capByModelId.set(m.id, {
          modelId: m.id,
          displayName: m.label || m.id,
          ...(m.description ? { description: m.description } : {}),
          harnesses: [harnessOption],
        });
        capOrder.push(m.id);
      }
    }
  }

  return capOrder.map((modelId) => {
    const entry = capByModelId.get(modelId)!;
    const defaultHarness = entry.harnesses[0]!;
    return {
      id: `cap:${modelId}`,
      section: 'other',
      kind: 'builtin',
      providerId: '',
      providerName: defaultHarness.label,
      modelId,
      displayName: entry.displayName,
      ...(entry.description ? { description: entry.description } : {}),
      iconKind: inferModelIconKind(modelId, entry.displayName, ''),
      harnesses: entry.harnesses,
      defaultHarness: defaultHarness.id,
      defaultEffort: defaultHarness.defaultEffort,
      defaultSpeed: false,
    };
  });
}

export function buildModelPickerCatalog(meta: RunnerMetaResponse): ModelPickerCatalog {
  const local = compileLocalCatalog(meta);
  const { remoteCatalogs, remoteCatalogByDeviceId } = compileRemoteCatalogs(meta);
  const resolvedFavorites = resolveFavoriteItems({
    rawFavorites: meta.favorites,
    localDeviceId: meta.deviceId,
    agentFastModeCaps: meta.agentFastModeCaps,
    local,
    remoteCatalogs,
    remoteCatalogByDeviceId,
  });
  const { primaryItems, primaryDirectItemIds } = appendAntigravityGeminiItems({
    resolvedFavorites,
    local,
    remoteCatalogs,
  });
  markDisambiguatedPrimaryItems(primaryItems);

  const otherItems = collectOtherModelItems({
    local,
    remoteCatalogs,
    primaryDirectItemIds,
    agentFastModeCaps: meta.agentFastModeCaps,
  });
  const providerMetadataUnavailable =
    Boolean(meta.providersLoadError) || local.orderedProviders.length === 0;
  if (local.unifiedEntries.length === 0 && providerMetadataUnavailable && meta.agentCapabilities) {
    otherItems.push(
      ...buildCapabilityFallbackItems(local.availableBuiltinAgents, meta.agentCapabilities),
    );
  }

  return {
    primaryItems,
    otherItems,
    allItems: [...primaryItems, ...otherItems],
    hasPrimarySplit: primaryItems.length > 0,
    availableAgents: local.availableAgents.filter(
      (a) => isBuiltinAgentKind(a.id) || a.id === 'acp' || a.id.length > 0,
    ),
    sources: {
      base: local.orderedProviders.filter((provider) => !local.hiddenProviderIds.has(provider.id)),
      others: remoteCatalogs
        .filter((remote) => !remote.isShare && !remote.offline)
        .map((remote) => ({ deviceId: remote.deviceId, providers: remote.providers })),
    },
    aliasSources: {
      base: local.orderedProviders,
      others: remoteCatalogs
        .filter((remote) => !remote.offline)
        .map((remote) => ({ deviceId: remote.deviceId, providers: remote.providers })),
    },
  };
}
