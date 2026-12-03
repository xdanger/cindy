import {
  isNonLocalModelFavoriteSource,
  parseAgentDeviceFavoriteSource,
  parseProviderShareFavoriteSource,
  providerShareFavoriteWireKey,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import {
  ANTIGRAVITY_MARK_DATA_URL,
  isAntigravityEngine,
} from '@cindy/maker-shared/branding';
import {
  UNIFIED_AGENT_PRIORITY,
  remoteInvocationModels,
  resolveStoredModelEntry,
  unifiedModelEntries,
  withEffectiveModelContextWindows,
  type AgentKind,
  type ProviderView,
  type UnifiedModelEntry,
} from '@cindy/model-providers';
import { isModelVisible } from '@cindy/model-providers/sections';
import { translateRuntime } from './i18n/runtimeBridge';
import { normalizeWorkingDirPrefKey } from './net/localCache';
import type {
  ModelSpeed,
  NaraModelFavorite,
  NaraPluginEngine,
  NaraPluginEngineModel,
  RunnerMetaResponse,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from './types';

export const PLUGIN_ENGINE_PROVIDER_PREFIX = 'acp-plugin:';
export const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';
export const PLUGIN_ENGINE_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type BuiltinAgentKind = AgentKind;
export type PickerHarnessId = BuiltinAgentKind | 'acp';
export type ModelIconKind =
  | 'anthropic'
  | 'openai'
  | 'gemini'
  | 'antigravity'
  | 'xai'
  | 'deepseek'
  | 'other';

export interface AgentOption {
  id: string;
  label: string;
}

export interface PickerHarnessOption {
  id: PickerHarnessId;
  label: string;
  wireModelId: string;
  efforts: string[];
  defaultEffort: string;
  supportsFastMode: boolean;
  supportsUltrafastMode: boolean;
}

export interface ModelPickerItem {
  id: string;
  section: 'favorite' | 'antigravity' | 'other';
  kind: 'builtin' | 'plugin';
  providerId: string;
  providerName: string;
  /** When set, the model/agent runs on another online same-account computer (`maker:create-session` `agentDeviceId`). */
  agentDeviceId?: string;
  agentDeviceName?: string;
  modelId: string;
  displayName: string;
  description?: string;
  iconKind: ModelIconKind;
  iconDataUrl?: string;
  harnesses: PickerHarnessOption[];
  defaultHarness: PickerHarnessId;
  defaultEffort: string;
  defaultSpeed: ModelSpeed;
  defaultPermissionMode?: string;
  permissionModes?: string[];
  favoriteUid?: string;
  /** True when multiple primary rows share this displayName and the UI should render a localized preset hint. */
  needsDisambiguation?: true;
  /** True when this row represents a temporarily offline active share (visible, non-selectable). */
  offline?: true;
  /** Provider or plugin name shown in metadata / Other Models grouping. */
  sourceTag?: string;
}

export interface ModelPickerCatalog {
  primaryItems: ModelPickerItem[];
  otherItems: ModelPickerItem[];
  allItems: ModelPickerItem[];
  hasPrimarySplit: boolean;
  availableAgents: AgentOption[];
}

export interface ModelSelectionState {
  itemId: string;
  harness: PickerHarnessId;
  effort: string;
  speed: ModelSpeed;
}

export interface ResolvedModelSelection {
  item: ModelPickerItem;
  harness: PickerHarnessOption;
  effort: string;
  speed: ModelSpeed;
}

export interface ParsedProviderListPayload {
  providers: ProviderView[];
  providerOrder?: string[];
  modelVisibilityOverrides?: Record<string, boolean>;
}

const HARNESS_LABELS: Record<string, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  pi: 'Pi',
};

function getHarnessLabel(id: string): string {
  if (id === 'acp') return translateRuntime('modelPicker.harness.plugin');
  return HARNESS_LABELS[id] ?? id;
}

const MAX_PLUGIN_ENGINES = 32;
const MAX_PLUGIN_MODELS = 200;
const MAX_PERMISSION_MODES = 16;

function trimmedText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

export function isPluginEngineProviderId(providerId: unknown): providerId is string {
  if (typeof providerId !== 'string' || !providerId.startsWith(PLUGIN_ENGINE_PROVIDER_PREFIX)) {
    return false;
  }
  const key = providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length);
  const sep = key.lastIndexOf(':');
  return sep > 0 && sep < key.length - 1;
}

function isPluginEngineEffort(value: unknown): value is (typeof PLUGIN_ENGINE_EFFORTS)[number] {
  return (
    typeof value === 'string' &&
    (PLUGIN_ENGINE_EFFORTS as readonly string[]).includes(value)
  );
}

function normalizePluginModel(raw: unknown): NaraPluginEngineModel | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const { id } = item;
  if (typeof id !== 'string' || id.length > 256 || !id.trim()) return null;
  const efforts = Array.isArray(item.efforts)
    ? PLUGIN_ENGINE_EFFORTS.filter((e) => (item.efforts as unknown[]).includes(e))
    : [];
  const defaultEffort =
    isPluginEngineEffort(item.defaultEffort) && efforts.includes(item.defaultEffort)
      ? item.defaultEffort
      : undefined;
  const description = trimmedText(item.description, 200);
  return {
    id,
    displayName: trimmedText(item.displayName ?? item.name, 200) ?? id.slice(0, 200),
    ...(description ? { description } : {}),
    efforts: [...efforts],
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

export function normalizePluginEngines(raw: unknown): NaraPluginEngine[] {
  if (!Array.isArray(raw)) return [];
  const engines: NaraPluginEngine[] = [];
  for (const value of raw.slice(0, MAX_PLUGIN_ENGINES)) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    const providerId = typeof item.providerId === 'string' ? item.providerId : '';
    const name = trimmedText(item.name, 64);
    if (!isPluginEngineProviderId(providerId) || !name) continue;
    if (engines.some((e) => e.providerId === providerId)) continue;

    const availabilityObj =
      item.availability && typeof item.availability === 'object'
        ? (item.availability as Record<string, unknown>)
        : {};
    const state =
      availabilityObj.state === 'available' || availabilityObj.state === 'unavailable'
        ? availabilityObj.state
        : 'unknown';
    const message = trimmedText(availabilityObj.message, 200);
    const models = Array.isArray(item.models)
      ? item.models
          .slice(0, MAX_PLUGIN_MODELS)
          .map(normalizePluginModel)
          .filter((m): m is NaraPluginEngineModel => m !== null)
      : [];

    const parsedModes = Array.isArray(item.permissionModes)
      ? item.permissionModes.slice(0, MAX_PERMISSION_MODES).flatMap((mode) => {
          if (!mode || typeof mode !== 'object') return [];
          const id = trimmedText((mode as Record<string, unknown>).id, 64);
          if (!id) return [];
          return [
            {
              id,
              displayName: trimmedText((mode as Record<string, unknown>).displayName, 64) ?? id,
            },
          ];
        })
      : [];
    const permissionModes =
      parsedModes.length > 0
        ? parsedModes
        : [
            { id: 'ask', displayName: translateRuntime('modelPicker.permission.default') },
            { id: 'bypassPermissions', displayName: translateRuntime('modelPicker.permission.fullAccess') },
          ];
    const requestedDefault = trimmedText(item.defaultPermissionMode, 64);
    const defaultPermissionMode =
      requestedDefault && permissionModes.some((m) => m.id === requestedDefault)
        ? requestedDefault
        : permissionModes[0]!.id;

    const ghostId = typeof item.ghostId === 'string' ? item.ghostId : undefined;
    const iconDataUrl = isAntigravityEngine({ ghostId, providerId, name })
      ? ANTIGRAVITY_MARK_DATA_URL
      : typeof item.iconDataUrl === 'string' && item.iconDataUrl.startsWith('data:image/')
        ? item.iconDataUrl
        : undefined;
    const description = trimmedText(item.description, 200);
    const remoteUseObj =
      item.remoteUse && typeof item.remoteUse === 'object' && !Array.isArray(item.remoteUse)
        ? (item.remoteUse as Record<string, unknown>)
        : undefined;
    const remoteUse = remoteUseObj
      ? {
          supported: remoteUseObj.supported === true,
          enabled: remoteUseObj.enabled === true,
          ...(typeof remoteUseObj.shareSupported === 'boolean'
            ? { shareSupported: remoteUseObj.shareSupported }
            : {}),
        }
      : undefined;
    const agentDeviceId = trimmedText(item.agentDeviceId, 128);
    const agentDeviceName = trimmedText(item.agentDeviceName, 128);

    engines.push({
      key: providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length),
      ...(ghostId ? { ghostId } : {}),
      providerId,
      name,
      ...(description ? { description } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      availability: { state, ...(message ? { message } : {}) },
      ...(remoteUse ? { remoteUse } : {}),
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(agentDeviceName ? { agentDeviceName } : {}),
      ...(item.hidden === true ? { hidden: true as const } : {}),
      ...(item.defaultModelAllowed === false ? { defaultModelAllowed: false as const } : {}),
      models,
      permissionModes,
      defaultPermissionMode,
    });
  }
  return engines;
}

/** True when a plugin engine on another same-account computer can run tasks for the selected runner. */
export function isPluginEngineOfferedRemotely(
  engine: Pick<NaraPluginEngine, 'availability' | 'remoteUse'>,
): boolean {
  return (
    engine.remoteUse?.supported === true &&
    engine.remoteUse.enabled === true &&
    engine.availability.state !== 'unavailable'
  );
}

/** Keeps only providers explicitly enabled for remote invocation by another same-account computer. */
export function filterRemoteEnabledProviders(providers: readonly ProviderView[]): ProviderView[] {
  return providers
    .filter(
      (provider) =>
        (provider as { remoteInvocationEnabled?: unknown }).remoteInvocationEnabled === true,
    )
    .map(remoteInvocationModels);
}

function isProviderView(value: unknown): value is ProviderView {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    obj.id.length > 0 &&
    typeof obj.models === 'object' &&
    obj.models !== null
  );
}

function orderProviders(
  providers: readonly ProviderView[],
  providerOrder?: readonly string[],
): ProviderView[] {
  if (!providerOrder || providerOrder.length === 0) return [...providers];
  const byId = new Map(providers.map((p) => [p.id, p]));
  const ordered: ProviderView[] = [];
  const seen = new Set<string>();
  for (const id of providerOrder) {
    const provider = byId.get(id);
    if (!provider || seen.has(id)) continue;
    seen.add(id);
    ordered.push(provider);
  }
  for (const provider of providers) {
    if (seen.has(provider.id)) continue;
    seen.add(provider.id);
    ordered.push(provider);
  }
  return ordered;
}

export function parseProviderListPayload(raw: unknown): ParsedProviderListPayload {
  if (Array.isArray(raw)) {
    return { providers: raw.filter(isProviderView) };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const rawProviders = Array.isArray(obj.providers) ? obj.providers.filter(isProviderView) : [];
    const providerOrder = Array.isArray(obj.providerOrder)
      ? obj.providerOrder.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : undefined;
    const rawOverrides =
      obj.modelVisibilityOverrides &&
      typeof obj.modelVisibilityOverrides === 'object' &&
      !Array.isArray(obj.modelVisibilityOverrides)
        ? (obj.modelVisibilityOverrides as Record<string, unknown>)
        : undefined;
    let modelVisibilityOverrides: Record<string, boolean> | undefined;
    if (rawOverrides) {
      modelVisibilityOverrides = {};
      for (const [k, v] of Object.entries(rawOverrides)) {
        if (typeof v === 'boolean') modelVisibilityOverrides[k] = v;
      }
    }
    return {
      providers: orderProviders(rawProviders, providerOrder),
      ...(providerOrder ? { providerOrder } : {}),
      ...(modelVisibilityOverrides ? { modelVisibilityOverrides } : {}),
    };
  }
  return { providers: [] };
}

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

export function inferModelIconKind(
  modelId: string,
  displayName: string,
  providerId: string,
  group?: string,
): ModelIconKind {
  const haystack = `${modelId} ${displayName}`.toLowerCase();
  if (group === 'anthropic' || /claude|opus|sonnet|haiku/.test(haystack)) return 'anthropic';
  if (group === 'gpt' || group === 'gpt-budget' || /\bgpt\b|^gpt|^o[134]\b|codex/.test(haystack)) {
    return 'openai';
  }
  if (/gemini/.test(haystack)) return 'gemini';
  if (group === 'grok' || /grok/.test(haystack)) return 'xai';
  if (/deepseek/.test(haystack)) return 'deepseek';
  if (providerId === 'anthropic') return 'anthropic';
  if (providerId === 'openai') return 'openai';
  if (providerId === 'gemini') return 'gemini';
  if (providerId === 'xai') return 'xai';
  return 'other';
}

export function isGeminiModel(model: Pick<NaraPluginEngineModel, 'id' | 'displayName'>): boolean {
  return /gemini/i.test(model.id) || /gemini/i.test(model.displayName);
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
    label: engine.name,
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

export function pluginEngineModelsOrDefault(engine: NaraPluginEngine): NaraPluginEngineModel[] {
  if (engine.models.length > 0) return engine.models;
  if (engine.defaultModelAllowed === false) return [];
  return [
    {
      id: PLUGIN_ENGINE_DEFAULT_MODEL,
      displayName: engine.name,
      ...(engine.description ? { description: engine.description } : {}),
      efforts: [],
    },
  ];
}

interface CompiledRemoteCatalog {
  deviceId: string;
  deviceName: string;
  isShare: boolean;
  offline: boolean;
  providerLabel?: string;
  favoriteSourceWireKey?: string;
  providerNameById: Map<string, string>;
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
    (engine) => engine.availability.state !== 'unavailable',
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
      .filter((engine) =>
        isShare
          ? engine.availability.state !== 'unavailable'
          : isPluginEngineOfferedRemotely(engine),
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
    const isAg = isAntigravityEngine({
      ghostId: opts.engine.ghostId,
      providerId: opts.engine.providerId,
      name: opts.engine.name,
    });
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
      iconKind: isGeminiModel(opts.model)
        ? 'gemini'
        : isAg
          ? 'antigravity'
          : inferModelIconKind(opts.model.id, opts.model.displayName, opts.engine.providerId),
      ...(opts.engine.iconDataUrl ? { iconDataUrl: opts.engine.iconDataUrl } : {}),
      harnesses: [harness],
      defaultHarness: 'acp',
      defaultEffort: reconcileEffortForHarness(opts.requestedEffort, harness),
      defaultSpeed: false,
      defaultPermissionMode: opts.engine.defaultPermissionMode,
      permissionModes: opts.engine.permissionModes.map((m) => m.id),
      ...(opts.favoriteUid ? { favoriteUid: opts.favoriteUid } : {}),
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
      resolvedFav.kind === 'plugin' &&
      isAntigravityEngine({
        providerId: resolvedFav.providerId,
        name: resolvedFav.providerName,
      }) &&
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
    if (
      !isAntigravityEngine({
        ghostId: engine.ghostId,
        providerId: engine.providerId,
        name: engine.name,
      })
    ) {
      continue;
    }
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
  };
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
  const fallback =
    catalog.primaryItems.find((item) => !item.offline) ??
    catalog.otherItems.find((item) => !item.offline);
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
      (item.agentDeviceName?.toLowerCase().includes(q) ?? false) ||
      (item.description?.toLowerCase().includes(q) ?? false),
  );
}

export interface ThreadModelRoute {
  agentKind: string | null | undefined;
  model: string | null | undefined;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: ModelSpeed | null;
}

export interface ThreadModelSwitchPlan {
  kind: 'noop' | 'set-model' | 'set-effort' | 'set-fast-mode' | 'switch-agent';
  /** True when returning to the committed ACP plugin engine while a cross-engine intent is staged. */
  cancelPendingIntentFirst?: boolean;
  /** True when the committed ACP route already matches the target model/effort after intent cancellation. */
  sameCommittedAcpRoute?: boolean;
  targetAgentKind: PickerHarnessId;
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  relocateAgentDevice: boolean;
  effort: string | null;
  fastMode: ModelSpeed;
}

export interface FallbackModelDisplay {
  displayName: string;
  iconKind: ModelIconKind;
  effort?: string;
  speed?: ModelSpeed;
}

export function normalizeAgentKindToHarness(
  raw: string | null | undefined,
): PickerHarnessId | null {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (value === 'cc' || value === 'claude-code') return 'claude-code';
  if (value === 'codex') return 'codex';
  if (value === 'pi') return 'pi';
  if (value === 'acp') return 'acp';
  return null;
}

export function normalizeModelSpeed(raw: unknown): ModelSpeed {
  if (raw === 'ultrafast') return 'ultrafast';
  return raw === true ? true : false;
}

export function normalizeAgentDeviceId(
  raw: string | null | undefined,
  localDeviceId?: string | null,
): string | null {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  if (localDeviceId && trimmed === localDeviceId.trim()) return null;
  return trimmed;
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
    if (matched) return matched;
  }
  return null;
}

export function planThreadModelSwitch(opts: {
  committed: ThreadModelRoute;
  pendingIntent: ThreadModelSwitchIntent | null;
  target: {
    targetAgentKind: PickerHarnessId;
    model: string;
    providerId?: string | null;
    agentDeviceId?: string | null;
    effort?: string | null;
    fastMode?: ModelSpeed;
  };
  localDeviceId?: string | null;
}): ThreadModelSwitchPlan {
  const { committed, pendingIntent, target, localDeviceId } = opts;

  const committedHarness = normalizeAgentKindToHarness(committed.agentKind);
  const committedModel = typeof committed.model === 'string' ? committed.model.trim() : '';
  const committedProviderId =
    typeof committed.providerId === 'string' && committed.providerId.trim()
      ? committed.providerId.trim()
      : null;
  const committedAgentDeviceId = normalizeAgentDeviceId(committed.agentDeviceId, localDeviceId);
  const committedEffort =
    typeof committed.effort === 'string' && committed.effort.trim()
      ? committed.effort.trim()
      : null;
  const committedFastMode = normalizeModelSpeed(committed.fastMode);

  const effectiveHarness = pendingIntent
    ? normalizeAgentKindToHarness(pendingIntent.targetAgentKind)
    : committedHarness;
  const effectiveModel = pendingIntent ? pendingIntent.model.trim() : committedModel;
  const effectiveProviderId = pendingIntent
    ? pendingIntent.providerId?.trim() || null
    : committedProviderId;
  const effectiveAgentDeviceId = pendingIntent
    ? pendingIntent.agentDeviceId !== undefined
      ? normalizeAgentDeviceId(pendingIntent.agentDeviceId, localDeviceId)
      : committedAgentDeviceId
    : committedAgentDeviceId;
  const effectiveEffort = pendingIntent
    ? pendingIntent.effort?.trim() || null
    : committedEffort;
  const effectiveFastMode = pendingIntent
    ? normalizeModelSpeed(pendingIntent.fastMode)
    : committedFastMode;

  const targetAgentKind = target.targetAgentKind;
  const targetModel = target.model.trim();
  const targetProviderId =
    typeof target.providerId === 'string' && target.providerId.trim()
      ? target.providerId.trim()
      : null;
  const targetAgentDeviceId = normalizeAgentDeviceId(target.agentDeviceId, localDeviceId);
  const targetEffort =
    typeof target.effort === 'string' && target.effort.trim() ? target.effort.trim() : null;
  const targetFastMode: ModelSpeed =
    targetAgentKind === 'acp' ? false : normalizeModelSpeed(target.fastMode);

  const relocateAgentDevice =
    targetAgentDeviceId !== committedAgentDeviceId ||
    targetAgentDeviceId !== effectiveAgentDeviceId;

  const base = {
    targetAgentKind,
    model: targetModel,
    providerId: targetProviderId,
    agentDeviceId: targetAgentDeviceId,
    relocateAgentDevice,
    effort: targetEffort,
    fastMode: targetFastMode,
  };

  if (
    effectiveHarness === targetAgentKind &&
    effectiveModel === targetModel &&
    effectiveProviderId === targetProviderId &&
    effectiveAgentDeviceId === targetAgentDeviceId &&
    effectiveEffort === targetEffort &&
    effectiveFastMode === targetFastMode
  ) {
    return { ...base, kind: 'noop' };
  }

  const sameCommittedEngine =
    committedHarness !== null &&
    committedHarness === targetAgentKind &&
    committedAgentDeviceId === targetAgentDeviceId &&
    (targetAgentKind !== 'acp' || committedProviderId === targetProviderId);

  if (!sameCommittedEngine) {
    return { ...base, kind: 'switch-agent' };
  }

  if (pendingIntent !== null) {
    if (committedHarness === 'acp' && targetAgentKind === 'acp') {
      const sameCommittedAcpRoute =
        committedModel === targetModel &&
        committedProviderId === targetProviderId &&
        committedEffort === targetEffort;
      return {
        ...base,
        kind: 'set-model',
        cancelPendingIntentFirst: true,
        sameCommittedAcpRoute,
      };
    }
    return { ...base, kind: 'set-model' };
  }

  const sameModelAndProvider =
    committedModel === targetModel && committedProviderId === targetProviderId;

  if (
    sameModelAndProvider &&
    committedFastMode === targetFastMode &&
    committedEffort !== targetEffort &&
    targetEffort !== null
  ) {
    return { ...base, kind: 'set-effort' };
  }

  if (
    sameModelAndProvider &&
    committedEffort === targetEffort &&
    committedFastMode !== targetFastMode
  ) {
    return { ...base, kind: 'set-fast-mode' };
  }

  return { ...base, kind: 'set-model' };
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
      ? cachedDisplay.iconKind
      : isGeminiModel({ id: model, displayName })
        ? 'gemini'
        : isAg
          ? 'antigravity'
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
  };
}
