import { asRecord } from './record';
import {
  messageDispatchRouteMismatch,
  readMessageDispatchRoute,
  type MessageDispatchRoute,
  type MessageRoute,
} from '@cindy/maker-shared/message-source';
import type { RunnerMetaResponse } from './types';

export type HandoffCoverage = 'complete' | 'condensed';

export interface RouteEngine {
  agentKind: string;
  engineName: string | null;
}

export interface AgentSwitchDivider {
  type: 'agent-switch';
  modelOnly: boolean;
  from: RouteEngine;
  to: RouteEngine;
  fromModel: string | null;
  toModel: string | null;
  fromProviderId: string | null;
  toProviderId: string | null;
  fromProviderDeviceId: string | null;
  toProviderDeviceId: string | null;
  relocation: { deviceId: string | null; deviceName: string | null } | null;
  quotaRebalance: boolean;
  handoff: string;
  handoffCoverage: HandoffCoverage | null;
  handoffWorkLedgerCount?: number;
  badge: 'resumed' | 'fallback' | null;
}

export interface ContextRebuildDivider {
  type: 'context-rebuild';
  reason: 'overflow' | 'timeout' | 'strip' | 'idle';
  handoff: string;
  handoffCoverage: HandoffCoverage | null;
}

export type RouteProviderNameLookup = (deviceId: string, providerId: string) => string | null;

export type RouteDivider = AgentSwitchDivider | ContextRebuildDivider;

export type FallbackDispatchRoute = MessageDispatchRoute & { selected: MessageRoute };

const PLUGIN_ENGINE_DEFAULT_MODEL = 'default';
const ENGLISH_HANDOFF_TERMINATOR_TAIL = "; the user's new message follows ==";

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readCoverage(value: unknown): HandoffCoverage | null {
  return value === 'complete' || value === 'condensed' ? value : null;
}

function readHandoff(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readPositiveCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isMarkerContent(content: unknown, meta: Record<string, unknown> | null): boolean {
  if (content == null) return true;
  if (typeof content === 'string') {
    const text = content.trim();
    return !text || (meta?.remoteContentTruncated === true && text.startsWith('[remote content truncated'));
  }
  return Array.isArray(content) && content.length === 0;
}

function parseAgentSwitch(
  data: Record<string, unknown>,
  modelOnly: boolean,
  rowAgentKind: string | null = null,
): AgentSwitchDivider {
  const relocation =
    'toAgentDeviceId' in data && (data.toAgentDeviceId === null || typeof data.toAgentDeviceId === 'string')
      ? { deviceId: readText(data.toAgentDeviceId), deviceName: readText(data.toAgentDeviceName) }
      : null;
  const handoffWorkLedgerCount = readPositiveCount(data.handoffWorkLedgerCount);
  return {
    type: 'agent-switch',
    modelOnly,
    from: { agentKind: readText(data.fromAgentKind) ?? rowAgentKind ?? '', engineName: readText(data.fromEngineName) },
    to: { agentKind: readText(data.toAgentKind) ?? rowAgentKind ?? '', engineName: readText(data.toEngineName) },
    fromModel: readText(data.fromModel),
    toModel: readText(data.toModel),
    fromProviderId: readText(data.fromProviderId),
    toProviderId: readText(data.toProviderId),
    fromProviderDeviceId: readText(data.fromProviderDeviceId),
    toProviderDeviceId: readText(data.toProviderDeviceId),
    relocation,
    quotaRebalance: data.switchReason === 'quota-rebalance',
    handoff: readHandoff(data.handoff),
    handoffCoverage: readCoverage(data.handoffCoverage),
    ...(handoffWorkLedgerCount !== undefined ? { handoffWorkLedgerCount } : {}),
    badge: data.nativeHistory === 'fallback' ? 'fallback' : data.resumed === true ? 'resumed' : null,
  };
}

function parseContextRebuild(data: Record<string, unknown>): ContextRebuildDivider {
  return {
    type: 'context-rebuild',
    reason:
      data.reason === 'pi-prompt-timeout'
        ? 'timeout'
        : data.reason === 'codex-history-strip'
          ? 'strip'
          : data.reason === 'idle-gap'
            ? 'idle'
            : 'overflow',
    handoff: readHandoff(data.handoff),
    handoffCoverage: readCoverage(data.handoffCoverage),
  };
}

export function parseRouteDivider(
  role: string,
  content: unknown,
  agentMeta: unknown,
  rowAgentKind?: unknown,
): RouteDivider | null {
  if (role === 'agent_switch') {
    const data = asRecord(content);
    return data ? parseAgentSwitch(data, false) : null;
  }
  const meta = asRecord(agentMeta);
  if (role !== 'assistant' || !isMarkerContent(content, meta)) return null;
  const modelChange = asRecord(meta?.modelChange);
  if (modelChange && readText(modelChange.fromModel) && readText(modelChange.toModel) && modelChange.modelOnly === true) {
    return parseAgentSwitch(modelChange, true, readText(rowAgentKind));
  }
  const contextRebuild = asRecord(meta?.contextRebuild);
  return contextRebuild ? parseContextRebuild(contextRebuild) : null;
}

export function isRepeatedIdleGap(previous: RouteDivider, next: RouteDivider): boolean {
  return (
    previous.type === 'context-rebuild' &&
    next.type === 'context-rebuild' &&
    previous.reason === 'idle' &&
    next.reason === 'idle' &&
    previous.handoff === next.handoff &&
    previous.handoffCoverage === next.handoffCoverage
  );
}

export function sameRouteDivider(a: RouteDivider, b: RouteDivider): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function isEnglishSourceHandoff(handoff: string): boolean {
  return handoff.trimEnd().endsWith(ENGLISH_HANDOFF_TERMINATOR_TAIL);
}

export function displayRouteModel(engine: RouteEngine, model: string | null, defaultModelName: string): string | null {
  return engine.agentKind === 'acp' && model === PLUGIN_ENGINE_DEFAULT_MODEL ? defaultModelName : model;
}

export function createRouteProviderNameLookup(
  executorId: string,
  providers: RunnerMetaResponse['providers'] | undefined,
  remoteCatalogs: RunnerMetaResponse['remoteCatalogs'],
): RouteProviderNameLookup {
  return (deviceId, providerId) => {
    const source =
      deviceId === executorId ? providers : remoteCatalogs?.find((catalog) => catalog.deviceId === deviceId)?.providers;
    const provider = source?.map(asRecord).find((entry) => entry?.id === providerId && entry.removed !== true);
    return readText(provider?.name);
  };
}

export function readFallbackDispatchRoute(agentMeta: unknown): FallbackDispatchRoute | null {
  const route = readMessageDispatchRoute(agentMeta);
  return route?.selected && messageDispatchRouteMismatch(route) ? (route as FallbackDispatchRoute) : null;
}
