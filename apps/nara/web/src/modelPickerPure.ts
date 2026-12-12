/**
 * Model-routing helpers that never load the bundled model catalog.
 *
 * The persistent Thin Shell (`net/browserRuntime`, `net/deviceConfigStore`, `modelNameCache`)
 * imports from here instead of `modelPicker.ts`, so `index-*.js` stays free of the
 * `@cindy/model-providers` catalog JSON and a catalog update never changes `runtimeVersion`.
 *
 * Any runtime import from the `@cindy/model-providers` package index pulls that JSON in. This
 * file may only use type imports and catalog-free subpaths (`/remote-models`); the Thin Shell
 * build fails when a catalog module is bundled (`naraShellCatalogGuardPlugin`).
 */
import {
  isAntigravityEngine,
  normalizeAntigravityProviderName,
  pluginEngineProviderIconDataUrl,
} from '@cindy/maker-shared/branding';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { remoteInvocationModels } from '@cindy/model-providers/remote-models';
import { translateRuntime } from './i18n/runtimeBridge';
import type {
  ModelSpeed,
  NaraPluginEngine,
  NaraPluginEngineModel,
  ThreadModelSwitchIntent,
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
  contextWindow?: number;
  contextWindowUnverified?: true;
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
  harnessBrand?: 'antigravity';
  askBeforeUse?: { providerName: string };
}

export interface ModelPickerSources {
  base: ProviderView[];
  others: { deviceId: string; providers: ProviderView[] }[];
}

export interface ModelPickerCatalog {
  primaryItems: ModelPickerItem[];
  otherItems: ModelPickerItem[];
  allItems: ModelPickerItem[];
  hasPrimarySplit: boolean;
  availableAgents: AgentOption[];
  sources?: ModelPickerSources;
  aliasSources?: ModelPickerSources;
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

export function getHarnessLabel(id: string): string {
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
    const isAntigravity = isAntigravityEngine({
      ghostId,
      providerId,
      name,
      harnessBrand: item.harnessBrand,
    });
    const iconDataUrl = pluginEngineProviderIconDataUrl({
      ghostId,
      providerId,
      name,
      harnessBrand: item.harnessBrand,
      ...(typeof item.iconDataUrl === 'string' && item.iconDataUrl.startsWith('data:image/')
        ? { iconDataUrl: item.iconDataUrl }
        : {}),
    });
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
    const rawRouting =
      item.hostModelRouting &&
      typeof item.hostModelRouting === 'object' &&
      !Array.isArray(item.hostModelRouting)
        ? (item.hostModelRouting as Record<string, unknown>)
        : null;
    const routingProtocols = Array.isArray(rawRouting?.protocols)
      ? rawRouting.protocols.filter(
          (p): p is 'openai-responses' | 'openai-chat' | 'anthropic-messages' =>
            p === 'openai-responses' || p === 'openai-chat' || p === 'anthropic-messages',
        )
      : [];
    const routingProviders = Array.isArray(rawRouting?.providers)
      ? rawRouting.providers.filter(
          (s): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(s),
        )
      : undefined;
    const hostModelRouting =
      routingProtocols.length > 0
        ? {
            protocols: routingProtocols,
            ...(routingProviders?.length ? { providers: routingProviders } : {}),
          }
        : undefined;
    const hasAccounts =
      item.hasAccounts === true ||
      Boolean(item.accounts && typeof item.accounts === 'object');
    const standaloneProvider =
      item.standaloneProvider === true ||
      (Array.isArray(item.disabledModels) && item.disabledModels.length > 0);

    engines.push({
      key: providerId.slice(PLUGIN_ENGINE_PROVIDER_PREFIX.length),
      ...(ghostId ? { ghostId } : {}),
      providerId,
      name: isAntigravity ? normalizeAntigravityProviderName(name) : name,
      ...(isAntigravity ? { harnessBrand: 'antigravity' as const } : {}),
      ...(description ? { description } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      availability: { state, ...(message ? { message } : {}) },
      ...(remoteUse ? { remoteUse } : {}),
      ...(agentDeviceId ? { agentDeviceId } : {}),
      ...(agentDeviceName ? { agentDeviceName } : {}),
      ...(item.hidden === true ? { hidden: true as const } : {}),
      ...(item.defaultModelAllowed === false ? { defaultModelAllowed: false as const } : {}),
      ...(hostModelRouting ? { hostModelRouting } : {}),
      ...(item.hostModelRoutingDeclared === true ? { hostModelRoutingDeclared: true as const } : {}),
      ...(standaloneProvider ? { standaloneProvider: true as const } : {}),
      ...(hasAccounts ? { hasAccounts: true as const } : {}),
      models,
      permissionModes,
      defaultPermissionMode,
    });
  }
  return engines;
}

export function isPureHostRoutedPluginEngine(
  engine: Pick<
    NaraPluginEngine,
    'hostModelRouting' | 'hostModelRoutingDeclared' | 'standaloneProvider' | 'hasAccounts' | 'models'
  >,
): boolean {
  if (engine.hasAccounts || engine.standaloneProvider) return false;
  if (engine.models.length > 0) return false;
  return Boolean(engine.hostModelRouting?.protocols.length || engine.hostModelRoutingDeclared);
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

export function orderProviders(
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
