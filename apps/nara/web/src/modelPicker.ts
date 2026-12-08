import {
  isNonLocalModelFavoriteSource,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  providerShareFavoriteWireKey,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import { isAntigravityEngine, pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import {
  UNIFIED_AGENT_PRIORITY,
  effectiveSubscriptionAccountKeys,
  listedSourceFolds,
  remoteInvocationModels,
  resolveStoredModelEntry,
  unifiedModelEntries,
  withEffectiveModelContextWindows,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';
import { isModelVisible } from '@cindy/model-providers/sections';
import { normalizeWorkingDirPrefKey } from './net/localCache';
import {
  filterRemoteEnabledProviders,
  getHarnessLabel,
  inferModelIconKind,
  isGeminiModel,
  isPluginEngineOfferedRemotely,
  isPluginEngineProviderId,
  isPureHostRoutedPluginEngine,
  normalizeAgentDeviceId,
  normalizeAgentKindToHarness,
  normalizeModelSpeed,
  normalizePluginEngines,
  orderProviders,
  parseProviderListPayload,
  pluginEngineModelsOrDefault,
  type AgentOption,
  type BuiltinAgentKind,
  type FallbackModelDisplay,
  type ModelIconKind,
  type ModelPickerCatalog,
  type ModelPickerItem,
  type ModelPickerSources,
  type ModelSelectionState,
  type PickerHarnessId,
  type PickerHarnessOption,
  type ResolvedModelSelection,
  type ThreadModelRoute,
} from './modelPickerPure';
import type {
  ModelSpeed,
  NaraModelFavorite,
  NaraPluginEngine,
  NaraPluginEngineModel,
  RunnerMetaResponse,
  UnifiedThread,
} from './types';

// Catalog-free helpers live in `modelPickerPure.ts` so the Thin Shell can use them without
// bundling the model catalog; they stay available from this module for UI code.
export * from './modelPickerPure';



export function parseAvailableAgents(rawAgents: unknown): AgentOption[] {
  if (!Array.isArray(rawAgents)) return [];
  const parsed: AgentOption[] = [];
  const seen = new Set<string>();
  for (const item of rawAgents) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        parsed.push({ id, label: getHarnessLabel(id) });
      }
    } else if (item && typeof item === 'object') {
      const obj = item as Record<string, unknown>;
      const id = String(obj.id ?? obj.kind ?? obj.agentKind ?? '').trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        parsed.push({
          id,
          label: String(obj.name ?? obj.label ?? getHarnessLabel(id)),
        });
      }
    }
  }
  return parsed;
}

function isBuiltinAgentKind(id: string): id is BuiltinAgentKind {
  return id === 'claude-code' || id === 'codex' || id === 'pi';
}

function favoriteAgentToBuiltin(agent: NaraModelFavorite['agent']): BuiltinAgentKind {
  if (agent === 'cc') return 'claude-code';
  return agent;
}

function buildBuiltinHarnesses(
  entry: UnifiedModelEntry,
  agentFastModeCaps?: RunnerMetaResponse['agentFastModeCaps'],
): PickerHarnessOption[] {
  const harnesses: PickerHarnessOption[] = [];
  for (const agent of entry.candidates) {
    const cap = entry.capabilities[agent];
    if (!cap) continue;
    const explicitCap = agentFastModeCaps?.[agent];
    const fastCapable = typeof explicitCap === 'boolean' ? explicitCap : true;
    const efforts = [...cap.efforts];
    const defaultEffort =
      cap.defaultEffort && efforts.includes(cap.defaultEffort)
        ? cap.defaultEffort
        : (efforts[0] ?? '');
    const supportsFastMode = Boolean(cap.supportsFastMode && fastCapable);
    const supportsUltrafastMode = Boolean(supportsFastMode && cap.supportsUltrafastMode === true);
    harnesses.push({
      id: agent,
      label: getHarnessLabel(agent),
      wireModelId: cap.wireModelId,
      efforts,
      defaultEffort,
      supportsFastMode,
      supportsUltrafastMode,
    });
  }
  return harnesses;
}

function buildPluginHarness(
  engine: NaraPluginEngine,
  model: NaraPluginEngineModel,
): PickerHarnessOption {
  const efforts = [...model.efforts];
  const defaultEffort =
    model.defaultEffort && efforts.includes(model.defaultEffort)
      ? model.defaultEffort
      : (efforts[0] ?? '');
  return {
    id: 'acp',
    label: pluginEngineHarnessName(engine),
    wireModelId: model.id,
    efforts,
    defaultEffort,
    supportsFastMode: false,
    supportsUltrafastMode: false,
  };
}

function reconcileSpeedForHarness(
  requested: ModelSpeed | undefined,
  harness: PickerHarnessOption,
): ModelSpeed {
  if (!harness.supportsFastMode) return false;
  if (requested === 'ultrafast') {
    return harness.supportsUltrafastMode ? 'ultrafast' : true;
  }
  return requested === true ? true : false;
}

function reconcileEffortForHarness(
  requested: string | undefined,
  harness: PickerHarnessOption,
): string {
  if (harness.efforts.length === 0) return '';
  if (requested && harness.efforts.includes(requested)) return requested;
  return harness.defaultEffort;
}

interface CompiledRemoteCatalog {
  deviceId: string;
  deviceName: string;
  isShare: boolean;
  offline: boolean;
  providerLabel?: string;
  favoriteSourceWireKey?: string;
  providerNameById: Map<string, string>;
  providers: ProviderView[];
  unifiedEntries: UnifiedModelEntry[];
  pluginEngines: NaraPluginEngine[];
}

function modelRouteKey(
  agentDeviceId: string | undefined,
  providerId: string,
  modelId: string,
): string {
  return `${agentDeviceId ?? ''}\n${providerId}\n${modelId}`;
}

export function buildModelPickerCatalog(meta: RunnerMetaResponse): ModelPickerCatalog {
  const availableAgents = parseAvailableAgents(meta.agents);
  const availableBuiltinAgents = UNIFIED_AGENT_PRIORITY.filter((agent) =>
    availableAgents.some((a) => a.id === agent),
  );
  // Remote models run on the remote source computer, not on the task computer,
  // so their candidate harnesses must NOT be restricted by the task computer's local roster.
  const remoteBuiltinAgents: BuiltinAgentKind[] = [...UNIFIED_AGENT_PRIORITY];

  // Support both unpacked RunnerMetaResponse (`providers: ProviderView[]`, `providerOrder`, `modelVisibilityOverrides`)
  // and raw `maker:provider:list` response objects if cached directly.
  const parsedProviders = parseProviderListPayload(
    Array.isArray(meta.providers)
      ? {
          providers: meta.providers,
          providerOrder: meta.providerOrder,
          modelVisibilityOverrides: meta.modelVisibilityOverrides,
        }
      : meta.providers,
  );
  const orderedProviders = orderProviders(
    parsedProviders.providers,
    meta.providerOrder ?? parsedProviders.providerOrder,
  );
  const visibilityOverrides =
    meta.modelVisibilityOverrides ?? parsedProviders.modelVisibilityOverrides;

  const providerNameById = new Map<string, string>();
  const hiddenProviderIds = new Set<string>();
  for (const provider of orderedProviders) {
    providerNameById.set(provider.id, provider.name || provider.id);
    if (provider.hidden === true) hiddenProviderIds.add(provider.id);
  }

  const allUnifiedEntries =
    orderedProviders.length > 0 && availableBuiltinAgents.length > 0
      ? unifiedModelEntries({
          providers: orderedProviders.map(withEffectiveModelContextWindows),
          agents: availableBuiltinAgents,
          scope: 'draft',
          isVisible: (providerId, model, agent) =>
            isModelVisible(
              visibilityOverrides?.[`${agent}:${providerId}:${model.id}`],
              model.defaultEnabled,
            ),
          includeHiddenProviders: true,
        })
      : [];

  const normalizedEngines = normalizePluginEngines(meta.pluginEngines ?? []);
  const availablePluginEngines = normalizedEngines.filter(
    (engine) =>
      engine.availability.state !== 'unavailable' && !isPureHostRoutedPluginEngine(engine),
  );
  const listedPluginEngines = availablePluginEngines.filter((engine) => engine.hidden !== true);

  // Compile remote catalogs from online sibling same-account computers AND accepted provider shares.
  const remoteCatalogs: CompiledRemoteCatalog[] = [];
  const remoteCatalogByDeviceId = new Map<string, CompiledRemoteCatalog>();
  for (const remote of meta.remoteCatalogs ?? []) {
    if (!remote?.deviceId || remote.deviceId === meta.deviceId) continue;
    if (remoteCatalogByDeviceId.has(remote.deviceId)) continue;
    const isShare = remote.isShare === true;
    const parsedRemote = parseProviderListPayload(
      Array.isArray(remote.providers)
        ? {
            providers: remote.providers,
            providerOrder: remote.providerOrder,
            modelVisibilityOverrides: remote.modelVisibilityOverrides,
          }
        : remote.providers,
    );
    const orderedRemote = orderProviders(
      parsedRemote.providers,
      remote.providerOrder ?? parsedRemote.providerOrder,
    );
    // Accepted shares are already scoped to the shared provider by the task runner;
    // same-account sibling computers only expose providers explicitly enabled for remote use.
    const remoteProviders = isShare
      ? orderedRemote.map(remoteInvocationModels)
      : filterRemoteEnabledProviders(orderedRemote);
    const remoteVisibility =
      remote.modelVisibilityOverrides ?? parsedRemote.modelVisibilityOverrides;
    const remoteProviderNames = new Map<string, string>();
    for (const p of remoteProviders) {
      remoteProviderNames.set(p.id, p.name || p.id);
    }
    const remoteUnifiedEntries =
      remoteProviders.length > 0
        ? unifiedModelEntries({
            providers: remoteProviders.map(withEffectiveModelContextWindows),
            agents: remoteBuiltinAgents,
            scope: 'draft',
            isVisible: (providerId, model, agent) =>
              isModelVisible(
                remoteVisibility?.[`${agent}:${providerId}:${model.id}`],
                model.defaultEnabled,
              ),
            includeHiddenProviders: true,
          })
        : [];
    const remotePlugins = normalizePluginEngines(remote.pluginEngines ?? [])
      .filter(
        (engine) =>
          !isPureHostRoutedPluginEngine(engine) &&
          (isShare
            ? engine.availability.state !== 'unavailable'
            : isPluginEngineOfferedRemotely(engine)),
      )
      .map((engine) => ({
        ...engine,
        agentDeviceId: remote.deviceId,
        agentDeviceName: remote.deviceName,
      }));
    const favoriteSourceWireKey = remote.favoriteSource
      ? (providerShareFavoriteWireKey(remote.favoriteSource) ?? undefined)
      : undefined;
    const compiled: CompiledRemoteCatalog = {
      deviceId: remote.deviceId,
      deviceName: remote.deviceName,
      isShare,
      offline: remote.offline === true,
      ...(remote.providerLabel ? { providerLabel: remote.providerLabel } : {}),
      ...(favoriteSourceWireKey ? { favoriteSourceWireKey } : {}),
      providerNameById: remoteProviderNames,
      providers: remoteProviders,
      unifiedEntries: remoteUnifiedEntries,
      pluginEngines: remotePlugins,
    };
    remoteCatalogs.push(compiled);
    remoteCatalogByDeviceId.set(remote.deviceId, compiled);
  }

  const primaryItems: ModelPickerItem[] = [];
  const primaryModelKeys = new Set<string>();
  const primaryAntigravityModelIds = new Set<string>();
  const primaryDirectItemIds = new Set<string>();

  const makeBuiltinItem = (opts: {
    id: string;
    section: ModelPickerItem['section'];
    entry: UnifiedModelEntry;
    providerName: string;
    defaultHarness: PickerHarnessId;
    harnesses: PickerHarnessOption[];
    defaultEffort: string;
    defaultSpeed: ModelSpeed;
    favoriteUid?: string;
    agentDeviceId?: string;
    agentDeviceName?: string;
  }): ModelPickerItem => ({
    id: opts.id,
    section: opts.section,
    kind: 'builtin',
    providerId: opts.entry.providerId,
    providerName: opts.providerName,
    ...(opts.agentDeviceId ? { agentDeviceId: opts.agentDeviceId } : {}),
    ...(opts.agentDeviceName ? { agentDeviceName: opts.agentDeviceName } : {}),
    modelId: opts.entry.modelId,
    displayName: opts.entry.displayName,
    ...(opts.entry.description ? { description: opts.entry.description } : {}),
    iconKind: inferModelIconKind(
      opts.entry.modelId,
      opts.entry.displayName,
      opts.entry.providerId,
      opts.entry.group,
    ),
    harnesses: opts.harnesses,
    defaultHarness: opts.defaultHarness,
    defaultEffort: opts.defaultEffort,
    defaultSpeed: opts.defaultSpeed,
    ...(opts.favoriteUid ? { favoriteUid: opts.favoriteUid } : {}),
    sourceTag: opts.agentDeviceName
      ? `${opts.providerName} · ${opts.agentDeviceName}`
      : opts.providerName,
  });

  const makePluginItem = (opts: {
    id: string;
    section: ModelPickerItem['section'];
    engine: NaraPluginEngine;
    model: NaraPluginEngineModel;
    requestedEffort?: string;
    favoriteUid?: string;
  }): ModelPickerItem => {
    const harness = buildPluginHarness(opts.engine, opts.model);
    const isAg = isAntigravityEngine(opts.engine);
    return {
      id: opts.id,
      section: opts.section,
      kind: 'plugin',
      providerId: opts.engine.providerId,
      providerName: opts.engine.name,
      ...(opts.engine.agentDeviceId ? { agentDeviceId: opts.engine.agentDeviceId } : {}),
      ...(opts.engine.agentDeviceName ? { agentDeviceName: opts.engine.agentDeviceName } : {}),
      modelId: opts.model.id,
      displayName: opts.model.displayName,
      ...(opts.model.description ? { description: opts.model.description } : {}),
      iconKind:
        isGeminiModel(opts.model) || isAg
          ? 'gemini'
          : inferModelIconKind(opts.model.id, opts.model.displayName, opts.engine.providerId),
      ...(opts.engine.iconDataUrl ? { iconDataUrl: opts.engine.iconDataUrl } : {}),
      harnesses: [harness],
      defaultHarness: 'acp',
      defaultEffort: reconcileEffortForHarness(opts.requestedEffort, harness),
      defaultSpeed: false,
      defaultPermissionMode: opts.engine.defaultPermissionMode,
      permissionModes: opts.engine.permissionModes.map((m) => m.id),
      ...(opts.favoriteUid ? { favoriteUid: opts.favoriteUid } : {}),
      ...(isAg ? { harnessBrand: 'antigravity' as const } : {}),
      sourceTag: opts.engine.agentDeviceName
        ? `${opts.engine.name} · ${opts.engine.agentDeviceName}`
        : opts.engine.name,
    };
  };

  const favoriteOwnerId = meta.deviceId ?? 'local';
  const makeFavoriteItemId = (
    uid: string,
    agentDeviceId: string | undefined,
    providerId: string,
    modelId: string,
  ): string =>
    `fav:${favoriteOwnerId}:${agentDeviceId ?? 'local'}:${providerId}:${modelId}:${uid}`;

  const resolveBuiltinFavorite = (
    fav: NaraModelFavorite | RemoteModelFavorite,
    providerId: string,
    entries: readonly UnifiedModelEntry[],
    namesById: ReadonlyMap<string, string>,
    remoteDevice?: { deviceId: string; deviceName: string },
  ): ModelPickerItem | null => {
    const entry = resolveStoredModelEntry(entries, providerId, fav.modelId);
    if (!entry) return null;
    // Do not apply the task computer's local agentFastModeCaps to remote sources.
    const harnesses = buildBuiltinHarnesses(
      entry,
      remoteDevice ? undefined : meta.agentFastModeCaps,
    );
    if (harnesses.length === 0) return null;
    const favAgent = favoriteAgentToBuiltin(fav.agent);
    const activeHarness = harnesses.find((h) => h.id === favAgent);
    // Keep the favorite unresolved rather than silently switching it to a different harness.
    if (!activeHarness) return null;
    const defaultHarness = activeHarness.id;
    const providerName = namesById.get(entry.providerId) ?? entry.providerId;
    return makeBuiltinItem({
      id: makeFavoriteItemId(fav.uid, remoteDevice?.deviceId, entry.providerId, entry.modelId),
      section: 'favorite',
      entry,
      providerName,
      harnesses,
      defaultHarness,
      defaultEffort: reconcileEffortForHarness(fav.effort, activeHarness),
      defaultSpeed: reconcileSpeedForHarness(fav.fast ?? false, activeHarness),
      favoriteUid: fav.uid,
      ...(remoteDevice
        ? { agentDeviceId: remoteDevice.deviceId, agentDeviceName: remoteDevice.deviceName }
        : {}),
    });
  };

  const resolvePluginFavorite = (
    fav: NaraModelFavorite | RemoteModelFavorite,
    providerId: string,
    engines: readonly NaraPluginEngine[],
  ): ModelPickerItem | null => {
    const engine = engines.find((e) => e.providerId === providerId);
    if (!engine) return null;
    const model = pluginEngineModelsOrDefault(engine).find((m) => m.id === fav.modelId);
    if (!model) return null;
    return makePluginItem({
      id: makeFavoriteItemId(fav.uid, engine.agentDeviceId, engine.providerId, model.id),
      section: 'favorite',
      engine,
      model,
      requestedEffort: fav.effort,
      favoriteUid: fav.uid,
    });
  };

  // 1. Resolve user's favorite models strictly from the task computer (local,
  // `agent-device-favorite:`, and `provider-share-favorite:`). Local favorites stay
  // bound to visible engines/providers on the task runner and never silently rebind
  // to another computer or expose hidden plugin engines on a new draft.
  const rawFavorites: readonly (NaraModelFavorite | RemoteModelFavorite)[] = Array.isArray(
    meta.favorites,
  )
    ? meta.favorites
    : [];

  for (const fav of rawFavorites) {
    if (!fav?.providerId || !fav.modelId) continue;

    let resolvedFav: ModelPickerItem | null = null;
    const agentDeviceSource = parseAgentDeviceFavoriteSource(fav.providerId);
    const shareSource = !agentDeviceSource
      ? parseProviderShareFavoriteSource(fav.providerId)
      : null;

    if (agentDeviceSource) {
      if (meta.deviceId && agentDeviceSource.deviceId === meta.deviceId) {
        // Points back to the selected runner itself.
        resolvedFav = isPluginEngineProviderId(agentDeviceSource.providerId)
          ? resolvePluginFavorite(fav, agentDeviceSource.providerId, listedPluginEngines)
          : resolveBuiltinFavorite(
              fav,
              agentDeviceSource.providerId,
              allUnifiedEntries,
              providerNameById,
            );
      } else {
        const targetRemote = remoteCatalogByDeviceId.get(agentDeviceSource.deviceId);
        if (targetRemote && !targetRemote.isShare && !targetRemote.offline) {
          resolvedFav = isPluginEngineProviderId(agentDeviceSource.providerId)
            ? resolvePluginFavorite(fav, agentDeviceSource.providerId, targetRemote.pluginEngines)
            : resolveBuiltinFavorite(
                fav,
                agentDeviceSource.providerId,
                targetRemote.unifiedEntries,
                targetRemote.providerNameById,
                { deviceId: targetRemote.deviceId, deviceName: targetRemote.deviceName },
              );
        }
      }
    } else if (shareSource) {
      const targetShare = remoteCatalogs.find(
        (remote) =>
          remote.isShare && !remote.offline && remote.favoriteSourceWireKey === fav.providerId,
      );
      if (targetShare) {
        resolvedFav = isPluginEngineProviderId(shareSource.providerId)
          ? resolvePluginFavorite(fav, shareSource.providerId, targetShare.pluginEngines)
          : resolveBuiltinFavorite(
              fav,
              shareSource.providerId,
              targetShare.unifiedEntries,
              targetShare.providerNameById,
              { deviceId: targetShare.deviceId, deviceName: targetShare.deviceName },
            );
      }
    } else if (isNonLocalModelFavoriteSource(fav.providerId)) {
      continue;
    } else if (isPluginEngineProviderId(fav.providerId)) {
      resolvedFav = resolvePluginFavorite(fav, fav.providerId, listedPluginEngines);
    } else {
      resolvedFav = resolveBuiltinFavorite(fav, fav.providerId, allUnifiedEntries, providerNameById);
    }

    if (!resolvedFav) continue;
    primaryItems.push(resolvedFav);
    primaryModelKeys.add(
      modelRouteKey(resolvedFav.agentDeviceId, resolvedFav.providerId, resolvedFav.modelId),
    );
    if (
      resolvedFav.harnessBrand === 'antigravity' &&
      isGeminiModel({ id: resolvedFav.modelId, displayName: resolvedFav.displayName })
    ) {
      primaryAntigravityModelIds.add(resolvedFav.modelId);
    }
  }

  // 2. If the account has an available Antigravity plugin (with an active Google AI subscription,
  // reflected by `availability.state === 'available'` + enabled Gemini models) either locally
  // or offered remotely by another online computer of the same account, append its enabled
  // Gemini model(s) (e.g. Gemini 4 Neon) at the bottom of the primary list.
  const candidateAntigravityEngines: NaraPluginEngine[] = [
    ...listedPluginEngines,
    ...remoteCatalogs.filter((remote) => !remote.isShare).flatMap((remote) => remote.pluginEngines),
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

  // Mark primary rows that share the same displayName so the UI renders localized preset hints.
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

  // 3. Collect all visible models (local + remote-offered + accepted shares) into "Other Models".
  // Keep regular model rows alongside favorite presets (favorites are configuration copies,
  // so favoriting an already-selected model never invalidates its saved `model:`/`remote:` ID).
  const otherItems: ModelPickerItem[] = [];
  for (const entry of allUnifiedEntries) {
    if (hiddenProviderIds.has(entry.providerId)) continue;
    const harnesses = buildBuiltinHarnesses(entry, meta.agentFastModeCaps);
    if (harnesses.length === 0) continue;
    const defaultHarness = harnesses.some((h) => h.id === entry.recommended)
      ? entry.recommended
      : harnesses[0]!.id;
    const activeHarness = harnesses.find((h) => h.id === defaultHarness) ?? harnesses[0]!;
    const providerName = providerNameById.get(entry.providerId) ?? entry.providerId;
    otherItems.push(
      makeBuiltinItem({
        id: `model:${entry.providerId}:${entry.modelId}`,
        section: 'other',
        entry,
        providerName,
        harnesses,
        defaultHarness,
        defaultEffort: activeHarness.defaultEffort,
        defaultSpeed: false,
      }),
    );
  }

  for (const engine of listedPluginEngines) {
    for (const model of pluginEngineModelsOrDefault(engine)) {
      const itemId = `plugin:${engine.providerId}:${model.id}`;
      if (primaryDirectItemIds.has(itemId)) continue;
      otherItems.push(
        makePluginItem({
          id: itemId,
          section: 'other',
          engine,
          model,
        }),
      );
    }
  }

  for (const remote of remoteCatalogs) {
    if (remote.offline) {
      // Keep active shares whose host is temporarily offline visible (non-selectable)
      // so users can distinguish temporary offline state from revoked/paused access.
      const providerLabel = remote.providerLabel || remote.deviceName;
      otherItems.push({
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
      });
      continue;
    }
    for (const entry of remote.unifiedEntries) {
      // Remote models execute on the source computer; use the remote provider's own
      // fast-mode metadata rather than the task computer's local CLI capabilities.
      const harnesses = buildBuiltinHarnesses(entry, undefined);
      if (harnesses.length === 0) continue;
      const defaultHarness = harnesses.some((h) => h.id === entry.recommended)
        ? entry.recommended
        : harnesses[0]!.id;
      const activeHarness = harnesses.find((h) => h.id === defaultHarness) ?? harnesses[0]!;
      const providerName = remote.providerNameById.get(entry.providerId) ?? entry.providerId;
      otherItems.push(
        makeBuiltinItem({
          id: `remote:${remote.deviceId}:${entry.providerId}:${entry.modelId}`,
          section: 'other',
          entry,
          providerName,
          harnesses,
          defaultHarness,
          defaultEffort: activeHarness.defaultEffort,
          defaultSpeed: false,
          agentDeviceId: remote.deviceId,
          agentDeviceName: remote.deviceName,
        }),
      );
    }
    for (const engine of remote.pluginEngines) {
      for (const model of pluginEngineModelsOrDefault(engine)) {
        const itemId = `plugin:${remote.deviceId}:${engine.providerId}:${model.id}`;
        if (primaryDirectItemIds.has(itemId)) continue;
        otherItems.push(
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

  // Fallback ONLY when `maker:provider:list` is unavailable (failed or returned no providers),
  // never when a populated provider catalog legitimately filtered all models out (hidden/disconnected).
  const providerMetadataUnavailable =
    Boolean(meta.providersLoadError) || orderedProviders.length === 0;
  if (allUnifiedEntries.length === 0 && providerMetadataUnavailable && meta.agentCapabilities) {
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
      const snap = meta.agentCapabilities[agent];
      if (!snap?.availableModels?.length) continue;
      const fastCapable =
        typeof snap.hasFastMode === 'boolean' ? snap.hasFastMode : agent !== 'pi';
      for (const m of snap.availableModels) {
        const defaultEffort =
          m.defaultEffort && m.efforts.includes(m.defaultEffort)
            ? m.defaultEffort
            : (m.efforts[0] ?? '');
        const supportsFastMode = Boolean(m.supportsFastMode && fastCapable);
        const supportsUltrafastMode = Boolean(supportsFastMode && m.supportsUltrafastMode === true);
        const harnessOption: PickerHarnessOption = {
          id: agent,
          label: getHarnessLabel(agent),
          wireModelId: m.id,
          efforts: [...m.efforts],
          defaultEffort,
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

    for (const modelId of capOrder) {
      const entry = capByModelId.get(modelId)!;
      const defaultHarness = entry.harnesses[0]!;
      otherItems.push({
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
      });
    }
  }

  return {
    primaryItems,
    otherItems,
    allItems: [...primaryItems, ...otherItems],
    hasPrimarySplit: primaryItems.length > 0,
    availableAgents: availableAgents.filter(
      (a) => isBuiltinAgentKind(a.id) || a.id === 'acp' || a.id.length > 0,
    ),
    sources: {
      base: orderedProviders.filter((provider) => !hiddenProviderIds.has(provider.id)),
      others: remoteCatalogs
        .filter((remote) => !remote.isShare && !remote.offline)
        .map((remote) => ({ deviceId: remote.deviceId, providers: remote.providers })),
    },
  };
}

function hasLoginIdentity(provider: ProviderView): boolean {
  return Boolean(
    effectiveSubscriptionAccountKeys(provider)?.length ||
      provider.subscriptionAccount?.identity?.trim() ||
      provider.openAiAccount?.identity?.trim(),
  );
}

export interface ListedSourceCurrent {
  agentDeviceId?: string | null;
  providerId: string;
}

function sourceKey(deviceId: string | null | undefined, providerId: string): string {
  return `${deviceId ?? ''}\n${providerId}`;
}

function rowCovers(representative: ModelPickerItem, row: ModelPickerItem): boolean {
  return row.harnesses.every((harness) => {
    const match = representative.harnesses.find((candidate) => candidate.id === harness.id);
    return (
      !!match &&
      harness.efforts.every((effort) => match.efforts.includes(effort)) &&
      (!harness.supportsFastMode || match.supportsFastMode) &&
      (!harness.supportsUltrafastMode || match.supportsUltrafastMode)
    );
  });
}

function finalRepresentative(
  folds: ReturnType<typeof listedSourceFolds>,
  deviceId: string | null | undefined,
  providerId: string,
) {
  let ref = folds.foldedInto.get(sourceKey(deviceId, providerId));
  for (let hop = 0; ref && hop < 8; hop += 1) {
    const next = folds.foldedInto.get(sourceKey(ref.deviceId, ref.providerId));
    if (!next) break;
    ref = next;
  }
  return ref ?? null;
}

function listedSourcePolicy(
  catalog: ModelPickerCatalog,
  sources: ModelPickerSources,
  current: ListedSourceCurrent | null,
) {
  const currentRef = current?.providerId
    ? { deviceId: current.agentDeviceId ?? null, providerId: current.providerId }
    : null;
  const base = sources.base.filter((provider) => !(provider as { group?: unknown }).group);
  const folds = listedSourceFolds({
    base: base.filter((provider) => !provider.connected || hasLoginIdentity(provider)),
    others: sources.others.map((other) => ({
      deviceId: other.deviceId,
      providers: other.providers.filter(hasLoginIdentity),
    })),
    current: currentRef,
    honorRunLocation: true,
  });
  const notSubscription = (provider: ProviderView) =>
    !!provider.auth?.method && provider.auth.method !== 'oauth';
  const disconnectedBase = base.filter(
    (provider) => !provider.connected && !notSubscription(provider),
  );
  const sourceAsks = new Map<string, string>();
  const inheritedAsk = new Map<string, string>();
  for (const other of disconnectedBase.length > 0 ? sources.others : []) {
    for (const provider of other.providers) {
      if (notSubscription(provider)) continue;
      const key = sourceKey(other.deviceId, provider.id);
      const ask = listedSourceFolds({
        base: disconnectedBase,
        others: [{ deviceId: other.deviceId, providers: [provider] }],
        current: currentRef?.deviceId === null ? currentRef : null,
        honorRunLocation: true,
      }).askBeforeUse.get(key);
      if (!ask) continue;
      sourceAsks.set(key, ask);
      const ref = finalRepresentative(folds, other.deviceId, provider.id);
      if (ref?.deviceId) inheritedAsk.set(sourceKey(ref.deviceId, ref.providerId), ask);
    }
  }
  const isFolded = (item: ModelPickerItem): boolean => {
    if (item.kind !== 'builtin' || item.section !== 'other') return false;
    const ref = finalRepresentative(folds, item.agentDeviceId, item.providerId);
    return (
      !!ref &&
      catalog.otherItems.some(
        (row) =>
          row.kind === 'builtin' &&
          (row.agentDeviceId ?? null) === ref.deviceId &&
          row.providerId === ref.providerId &&
          row.modelId === item.modelId &&
          rowCovers(row, item),
      )
    );
  };
  const askFor = (item: ModelPickerItem): string | undefined => {
    if (item.kind !== 'builtin' || !item.agentDeviceId) return undefined;
    if (currentRef?.deviceId === item.agentDeviceId && currentRef.providerId === item.providerId) {
      return undefined;
    }
    const key = sourceKey(item.agentDeviceId, item.providerId);
    const ref = finalRepresentative(folds, item.agentDeviceId, item.providerId);
    const refKey = ref?.deviceId ? sourceKey(ref.deviceId, ref.providerId) : null;
    return (
      sourceAsks.get(key) ??
      inheritedAsk.get(key) ??
      (refKey ? (sourceAsks.get(refKey) ?? inheritedAsk.get(refKey)) : undefined)
    );
  };
  return { isFolded, askFor };
}

export function listedModelCatalog(
  catalog: ModelPickerCatalog,
  current: ListedSourceCurrent | null,
): ModelPickerCatalog {
  const sources: ModelPickerSources | undefined = catalog.sources;
  if (!sources) return catalog;
  const { isFolded, askFor } = listedSourcePolicy(catalog, sources, current);
  const annotate = (item: ModelPickerItem): ModelPickerItem => {
    const baseProviderId = askFor(item);
    if (!baseProviderId) return item;
    const baseProvider = sources.base.find((provider) => provider.id === baseProviderId);
    return { ...item, askBeforeUse: { providerName: baseProvider?.name || baseProviderId } };
  };
  const changed = catalog.allItems.some((item) => isFolded(item) || askFor(item) !== undefined);
  if (!changed) return catalog;
  const primaryItems = catalog.primaryItems.map(annotate);
  const otherItems = catalog.otherItems.filter((item) => !isFolded(item)).map(annotate);
  return { ...catalog, primaryItems, otherItems, allItems: [...primaryItems, ...otherItems] };
}

export function selectionForItem(item: ModelPickerItem): ModelSelectionState {
  return {
    itemId: item.id,
    harness: item.defaultHarness,
    effort: item.defaultEffort,
    speed: item.defaultSpeed,
  };
}

export function switchSelectionHarness(
  item: ModelPickerItem,
  current: ModelSelectionState,
  nextHarnessId: PickerHarnessId,
): ModelSelectionState {
  const target = item.harnesses.find((h) => h.id === nextHarnessId);
  if (!target) return current;
  return {
    itemId: item.id,
    harness: target.id,
    effort: reconcileEffortForHarness(current.effort, target),
    speed: reconcileSpeedForHarness(current.speed, target),
  };
}

function unavailableSourceItemIds(catalog: ModelPickerCatalog): Set<string> {
  if (!catalog.sources) return new Set();
  const { askFor } = listedSourcePolicy(catalog, catalog.sources, null);
  return new Set(
    catalog.allItems.filter((item) => askFor(item) !== undefined).map((item) => item.id),
  );
}

export function usesUnavailableSourceCopy(
  selection: ModelSelectionState,
  catalog: ModelPickerCatalog,
): boolean {
  return unavailableSourceItemIds(catalog).has(selection.itemId);
}

export function reconcileModelSelection(
  current: ModelSelectionState | null,
  catalog: ModelPickerCatalog,
  opts: { allowFallback?: boolean } = {},
): ModelSelectionState | null {
  const allowFallback = opts.allowFallback ?? true;
  if (catalog.allItems.length === 0) return current && !allowFallback ? current : null;
  if (current) {
    const matched = catalog.allItems.find((item) => item.id === current.itemId && !item.offline);
    if (matched) {
      const exactHarness = matched.harnesses.find((h) => h.id === current.harness);
      if (exactHarness) {
        return {
          itemId: matched.id,
          harness: exactHarness.id,
          effort: reconcileEffortForHarness(current.effort, exactHarness),
          speed: reconcileSpeedForHarness(current.speed, exactHarness),
        };
      }
      if (!allowFallback) {
        // Keep the requested harness unresolved rather than silently switching to another engine.
        return current;
      }
      const fallbackHarness =
        matched.harnesses.find((h) => h.id === matched.defaultHarness) ??
        matched.harnesses[0];
      if (fallbackHarness) {
        return {
          itemId: matched.id,
          harness: fallbackHarness.id,
          effort: reconcileEffortForHarness(current.effort, fallbackHarness),
          speed: reconcileSpeedForHarness(current.speed, fallbackHarness),
        };
      }
    }
    if (!allowFallback) {
      return current;
    }
  }
  const listed = listedModelCatalog(catalog, null);
  const usable = (item: ModelPickerItem) => !item.offline && !item.askBeforeUse;
  const fallback = listed.primaryItems.find(usable) ?? listed.otherItems.find(usable);
  return fallback ? selectionForItem(fallback) : null;
}

export function resolveSelectedModel(
  selection: ModelSelectionState | null,
  catalog: ModelPickerCatalog,
): ResolvedModelSelection | null {
  if (!selection) return null;
  const item = catalog.allItems.find((candidate) => candidate.id === selection.itemId);
  if (!item || item.offline) return null;
  const harness = item.harnesses.find((h) => h.id === selection.harness);
  if (!harness) return null;
  return {
    item,
    harness,
    effort: reconcileEffortForHarness(selection.effort, harness),
    speed: reconcileSpeedForHarness(selection.speed, harness),
  };
}

export function filterModelItems(
  items: readonly ModelPickerItem[],
  query: string,
): ModelPickerItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  return items.filter(
    (item) =>
      item.displayName.toLowerCase().includes(q) ||
      item.modelId.toLowerCase().includes(q) ||
      item.providerName.toLowerCase().includes(q) ||
      (item.kind === 'plugin' && item.harnesses.some((h) => h.label.toLowerCase().includes(q))) ||
      (item.agentDeviceName?.toLowerCase().includes(q) ?? false) ||
      (item.description?.toLowerCase().includes(q) ?? false),
  );
}

export function matchThreadModelSelection(
  route: ThreadModelRoute | null | undefined,
  catalog: ModelPickerCatalog,
  opts?: { localDeviceId?: string | null },
): ModelSelectionState | null {
  if (!route || catalog.allItems.length === 0) return null;
  const harnessId = normalizeAgentKindToHarness(route.agentKind);
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  if (!harnessId || !model) return null;

  const providerId =
    typeof route.providerId === 'string' && route.providerId.trim()
      ? route.providerId.trim()
      : null;
  const agentDeviceId = normalizeAgentDeviceId(route.agentDeviceId, opts?.localDeviceId);
  const effort = typeof route.effort === 'string' ? route.effort.trim() : '';
  const speed = normalizeModelSpeed(route.fastMode);

  let best: { item: ModelPickerItem; harness: PickerHarnessOption; score: number } | null = null;
  for (const item of catalog.allItems) {
    if (item.offline) continue;
    const itemDeviceId = normalizeAgentDeviceId(item.agentDeviceId, opts?.localDeviceId);
    if (itemDeviceId !== agentDeviceId) continue;

    const harness = item.harnesses.find((h) => h.id === harnessId);
    if (!harness) continue;

    const modelMatches = item.modelId === model || harness.wireModelId === model;
    if (!modelMatches) continue;

    const exactProvider = providerId !== null && item.providerId === providerId;
    if (harnessId === 'acp' && providerId !== null && !exactProvider) continue;
    if (providerId !== null && !exactProvider && item.providerId) continue;

    let score = 0;
    if (exactProvider) score += 100;
    if (item.section !== 'other') score += 40;
    if (effort && item.defaultEffort === effort) score += 12;
    if (item.defaultSpeed === speed) score += 10;
    if (item.defaultHarness === harnessId) score += 5;
    if (harness.wireModelId === model) score += 2;

    if (!best || score > best.score) {
      best = { item, harness, score };
    }
  }

  if (!best) return null;
  return {
    itemId: best.item.id,
    harness: best.harness.id,
    effort: reconcileEffortForHarness(effort || undefined, best.harness),
    speed: reconcileSpeedForHarness(speed, best.harness),
  };
}

/**
 * Finds the most recent local (non-SSH, non-buddy, non-automation, non-worker) thread
 * in `workingDir` on `executorId` whose model/harness/effort resolves in `catalog`.
 * Used as a fallback when no explicit per-directory preference is stored yet.
 */
export function findLastThreadModelSelectionForDir(opts: {
  threads: readonly Pick<
    UnifiedThread,
    | 'executorId'
    | 'workingDir'
    | 'projectDir'
    | 'workspaceKind'
    | 'remoteHostId'
    | 'isBuddyThread'
    | 'isAutomationThread'
    | 'orcaRole'
    | 'source'
    | 'agentKind'
    | 'model'
    | 'providerId'
    | 'agentDeviceId'
    | 'effort'
    | 'fastMode'
    | 'createdAt'
    | 'updatedAt'
  >[];
  executorId: string;
  workingDir: string;
  catalog: ModelPickerCatalog;
}): ModelSelectionState | null {
  if (!opts.executorId || opts.catalog.allItems.length === 0 || opts.threads.length === 0) {
    return null;
  }
  const targetDirKey = normalizeWorkingDirPrefKey(opts.workingDir);
  const candidates = opts.threads.filter((th) => {
    if (th.executorId !== opts.executorId) return false;
    if (th.remoteHostId) return false;
    if (th.isBuddyThread || th.isAutomationThread) return false;
    if (th.orcaRole === 'worker') return false;
    if (typeof th.source === 'string' && th.source.trim().toLowerCase() === 'bot') return false;
    if (!th.agentKind || !th.model) return false;
    const workKey = normalizeWorkingDirPrefKey(th.workingDir);
    const projKey = normalizeWorkingDirPrefKey(th.projectDir);
    const isDialogueThread =
      th.workspaceKind === 'dialogue' || (workKey === '' && projKey === '');
    if (targetDirKey === '') {
      return isDialogueThread;
    }
    if (isDialogueThread) return false;
    return workKey === targetDirKey || projKey === targetDirKey;
  });
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aRecency = Math.max(a.updatedAt || 0, a.createdAt || 0);
    const bRecency = Math.max(b.updatedAt || 0, b.createdAt || 0);
    if (bRecency !== aRecency) return bRecency - aRecency;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });

  const askIds = unavailableSourceItemIds(opts.catalog);
  for (const th of candidates) {
    const matched = matchThreadModelSelection(
      {
        agentKind: th.agentKind,
        model: th.model,
        providerId: th.providerId,
        agentDeviceId: th.agentDeviceId,
        effort: th.effort,
        fastMode: th.fastMode,
      },
      opts.catalog,
      { localDeviceId: opts.executorId },
    );
    if (matched && !askIds.has(matched.itemId)) return matched;
  }
  return null;
}

export function formatFallbackModelDisplay(
  route: ThreadModelRoute | null | undefined,
  cachedDisplay?: { displayName: string; iconKind?: ModelIconKind } | null,
): FallbackModelDisplay | null {
  if (!route) return null;
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  const harness = normalizeAgentKindToHarness(route.agentKind);
  const providerId = typeof route.providerId === 'string' ? route.providerId.trim() : '';
  if (!model && !harness) return null;

  const cachedName =
    model && typeof cachedDisplay?.displayName === 'string' && cachedDisplay.displayName.trim()
      ? cachedDisplay.displayName.trim()
      : '';
  const displayName = cachedName || model || (harness ? getHarnessLabel(harness) : '');
  const isAg = isAntigravityEngine({ providerId, name: providerId });
  const iconKind: ModelIconKind =
    model && cachedDisplay?.iconKind
      ? cachedDisplay.iconKind === 'antigravity'
        ? 'gemini'
        : cachedDisplay.iconKind
      : isGeminiModel({ id: model, displayName }) || isAg
        ? 'gemini'
        : inferModelIconKind(model, displayName, providerId);

  const effort = typeof route.effort === 'string' && route.effort.trim() ? route.effort.trim() : undefined;
  const speed = normalizeModelSpeed(route.fastMode);

  return {
    displayName,
    iconKind,
    ...(effort ? { effort } : {}),
    ...(speed !== false ? { speed } : {}),
  };
}

/**
 * Restricts a runner's model catalog for threads with host-enforced routing constraints.
 * SSH sessions (`remoteHostId` set) cannot switch harnesses or relocate to another computer,
 * so cross-engine and cross-device entries are omitted while same-engine choices remain usable.
 */
export function filterCatalogForThread(
  catalog: ModelPickerCatalog,
  thread: { remoteHostId?: string | null; agentKind?: string | null },
): ModelPickerCatalog {
  if (!thread.remoteHostId) return catalog;
  const committedHarness = normalizeAgentKindToHarness(thread.agentKind);
  if (!committedHarness) return catalog;

  const filterItem = (item: ModelPickerItem): ModelPickerItem | null => {
    if (item.offline || item.agentDeviceId) return null;
    if (item.section === 'favorite' && item.defaultHarness !== committedHarness) return null;
    const matchingHarnesses = item.harnesses.filter((h) => h.id === committedHarness);
    if (matchingHarnesses.length === 0) return null;
    if (matchingHarnesses.length === item.harnesses.length && item.defaultHarness === committedHarness) {
      return item;
    }
    const targetHarness = matchingHarnesses[0]!;
    return {
      ...item,
      harnesses: matchingHarnesses,
      defaultHarness: targetHarness.id,
      defaultEffort: reconcileEffortForHarness(item.defaultEffort, targetHarness),
      defaultSpeed: reconcileSpeedForHarness(item.defaultSpeed, targetHarness),
    };
  };

  const primaryItems = catalog.primaryItems
    .map(filterItem)
    .filter((item): item is ModelPickerItem => item !== null);
  const otherItems = catalog.otherItems
    .map(filterItem)
    .filter((item): item is ModelPickerItem => item !== null);

  return {
    primaryItems,
    otherItems,
    allItems: [...primaryItems, ...otherItems],
    hasPrimarySplit: primaryItems.length > 0,
    availableAgents: catalog.availableAgents.filter((a) => a.id === committedHarness),
    ...(catalog.sources ? { sources: { base: catalog.sources.base, others: [] } } : {}),
  };
}
