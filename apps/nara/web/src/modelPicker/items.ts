import { isAntigravityEngine, pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';
import {
  defaultEffortForCapabilities,
  orderEffortsForDisplay,
} from '@cindy/model-providers/effort-resolution';
import {
  getHarnessLabel,
  inferModelIconKind,
  isGeminiModel,
  type AgentOption,
  type BuiltinAgentKind,
  type ModelPickerItem,
  type PickerHarnessId,
  type PickerHarnessOption,
} from '../modelPickerPure';
import type {
  ModelSpeed,
  NaraModelFavorite,
  NaraPluginEngine,
  NaraPluginEngineModel,
  RunnerMetaResponse,
} from '../types';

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

export function isBuiltinAgentKind(id: string): id is BuiltinAgentKind {
  return id === 'claude-code' || id === 'codex' || id === 'pi';
}

export function favoriteAgentToBuiltin(agent: NaraModelFavorite['agent']): BuiltinAgentKind {
  if (agent === 'cc') return 'claude-code';
  return agent;
}

export function modelRouteKey(
  agentDeviceId: string | undefined,
  providerId: string,
  modelId: string,
): string {
  return `${agentDeviceId ?? ''}\n${providerId}\n${modelId}`;
}

export function resolveDefaultEffort(
  preferredEffort: string | null | undefined,
  efforts: readonly string[],
): string {
  if (preferredEffort && efforts.includes(preferredEffort)) return preferredEffort;
  return defaultEffortForCapabilities(efforts) ?? '';
}

function isPiContextWindowUnverified(
  agent: BuiltinAgentKind,
  cap: NonNullable<UnifiedModelEntry['capabilities'][BuiltinAgentKind]>,
  providerSource: ProviderView['source'] | undefined,
): boolean {
  if (agent !== 'pi' || providerSource !== 'user' || cap.contextWindowVerified) return false;
  const limit = cap.contextWindowOverride;
  return !(typeof limit === 'number' && Number.isFinite(limit) && limit > 0);
}

export function buildBuiltinHarnesses(
  entry: UnifiedModelEntry,
  agentFastModeCaps?: RunnerMetaResponse['agentFastModeCaps'],
  providerSource?: ProviderView['source'],
): PickerHarnessOption[] {
  const harnesses: PickerHarnessOption[] = [];
  for (const agent of entry.candidates) {
    const cap = entry.capabilities[agent];
    if (!cap) continue;
    const explicitCap = agentFastModeCaps?.[agent];
    const fastCapable = typeof explicitCap === 'boolean' ? explicitCap : true;
    const efforts = [...orderEffortsForDisplay(cap.efforts)];
    const defaultEffort = resolveDefaultEffort(cap.defaultEffort, cap.efforts);
    const supportsFastMode = Boolean(cap.supportsFastMode && fastCapable);
    const supportsUltrafastMode = Boolean(supportsFastMode && cap.supportsUltrafastMode === true);
    const contextWindowUnverified = isPiContextWindowUnverified(agent, cap, providerSource);
    const effectiveWindow =
      typeof cap.contextWindowOverride === 'number' &&
      Number.isFinite(cap.contextWindowOverride) &&
      cap.contextWindowOverride > 0
        ? Math.round(cap.contextWindowOverride)
        : typeof cap.contextWindow === 'number' &&
            Number.isFinite(cap.contextWindow) &&
            cap.contextWindow > 0
          ? Math.round(cap.contextWindow)
          : undefined;
    harnesses.push({
      id: agent,
      label: getHarnessLabel(agent),
      wireModelId: cap.wireModelId,
      efforts,
      defaultEffort,
      supportsFastMode,
      supportsUltrafastMode,
      ...(effectiveWindow !== undefined ? { contextWindow: effectiveWindow } : {}),
      ...(contextWindowUnverified ? { contextWindowUnverified: true as const } : {}),
    });
  }
  return harnesses;
}

export function buildPluginHarness(
  engine: NaraPluginEngine,
  model: NaraPluginEngineModel,
): PickerHarnessOption {
  const efforts = [...orderEffortsForDisplay(model.efforts)];
  return {
    id: 'acp',
    label: pluginEngineHarnessName(engine),
    wireModelId: model.id,
    efforts,
    defaultEffort: resolveDefaultEffort(model.defaultEffort, model.efforts),
    supportsFastMode: false,
    supportsUltrafastMode: false,
  };
}

export function reconcileSpeedForHarness(
  requested: ModelSpeed | undefined,
  harness: PickerHarnessOption,
): ModelSpeed {
  if (!harness.supportsFastMode) return false;
  if (requested === 'ultrafast') {
    return harness.supportsUltrafastMode ? 'ultrafast' : true;
  }
  return requested === true ? true : false;
}

export function reconcileEffortForHarness(
  requested: string | undefined,
  harness: PickerHarnessOption,
): string {
  if (harness.efforts.length === 0) return '';
  if (requested && harness.efforts.includes(requested)) return requested;
  return harness.defaultEffort;
}

export function makeBuiltinItem(opts: {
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
}): ModelPickerItem {
  return {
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
  };
}

export function makePluginItem(opts: {
  id: string;
  section: ModelPickerItem['section'];
  engine: NaraPluginEngine;
  model: NaraPluginEngineModel;
  requestedEffort?: string;
  favoriteUid?: string;
}): ModelPickerItem {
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
}
