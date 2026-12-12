import {
  normalizeUsageCostMoney,
  sumUsageAmounts,
  supplementalConversationAmounts,
  type UsageCostMoney,
} from '@cindy/maker-shared/usage-cost-details';
import { localizeCodedError, type CodedErrorTranslate } from './codedError';
import { HISTORY_WORK_ROLE } from './historyView';
import { isPluginEngineProviderId, normalizeAgentKindToHarness } from './modelPickerPure';
import type {
  CompactThreadChannel,
  ModelContextLimitResult,
  SessionEstimatedValueResult,
} from './net/runtimeContract';
import type { ThreadSessionUsageSnapshot } from './net/threadLiveState';
import type { PrAttentionTone } from './prStatus';
import { asRecord } from './record';
import type {
  NaraAgentCapabilitySnapshot,
  RawMessage,
  UnifiedThread,
} from './types';

export type RightSidebarSectionId = 'prs' | 'usage' | 'files' | 'details';

export const RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY = 'nara_right_sidebar_collapsed';

const VALID_SIDEBAR_SECTIONS = new Set<RightSidebarSectionId>(['prs', 'usage', 'files', 'details']);

export function readCollapsedSidebarSections(): ReadonlySet<RightSidebarSectionId> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const out = new Set<RightSidebarSectionId>();
    for (const item of parsed) {
      if (typeof item === 'string' && VALID_SIDEBAR_SECTIONS.has(item as RightSidebarSectionId)) {
        out.add(item as RightSidebarSectionId);
      }
    }
    return out;
  } catch {
    return new Set();
  }
}

export function writeCollapsedSidebarSections(collapsed: ReadonlySet<RightSidebarSectionId>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      RIGHT_SIDEBAR_COLLAPSED_STORAGE_KEY,
      JSON.stringify([...collapsed]),
    );
  } catch {
    undefined;
  }
}

export interface ThreadModelMismatch {
  selected: string;
  actual: string;
  providerName?: string;
}

export interface VisibleThreadTokenStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  localActualAmounts: UsageCostMoney[];
  localEstimatedAmounts: UsageCostMoney[];
  hasUnmaterializedWork: boolean;
  modelMismatch: ThreadModelMismatch | null;
}

function readNonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function readModelMismatch(meta: Record<string, unknown>): ThreadModelMismatch | null {
  const raw = asRecord(meta.modelMismatch);
  if (!raw) return null;
  const selected = typeof raw.selected === 'string' ? raw.selected.trim() : '';
  const actual = typeof raw.actual === 'string' ? raw.actual.trim() : '';
  if (!selected || !actual) return null;
  const providerName =
    typeof raw.providerName === 'string' && raw.providerName.trim()
      ? raw.providerName.trim()
      : undefined;
  return {
    selected,
    actual,
    ...(providerName ? { providerName } : {}),
  };
}

function readAssistantTurnCost(meta: Record<string, unknown>): UsageCostMoney | null {
  const normalized = normalizeUsageCostMoney(meta.turnCost);
  if (normalized) return normalized;
  if (
    typeof meta.turnCostUsd === 'number' &&
    Number.isFinite(meta.turnCostUsd) &&
    meta.turnCostUsd > 0
  ) {
    const isEstimate = meta.turnCostIsEstimate === true;
    return {
      amount: meta.turnCostUsd,
      currency: 'USD',
      approximate: isEstimate,
      kind: isEstimate ? 'value-estimate' : 'actual-cost',
    };
  }
  return null;
}

export function collectVisibleTokenStats(
  messages: readonly RawMessage[],
): VisibleThreadTokenStats {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheCreateTokens = 0;
  let totalTokens = 0;
  let hasUnmaterializedWork = false;
  const actualAmounts: UsageCostMoney[] = [];
  const estimateAmounts: UsageCostMoney[] = [];

  for (const msg of messages) {
    if (msg.role === HISTORY_WORK_ROLE) {
      hasUnmaterializedWork = true;
      continue;
    }
    if (msg.role !== 'assistant') continue;
    const meta = asRecord(msg.agentMeta);
    if (!meta) continue;
    const details = asRecord(meta.turnUsageDetails);
    if (details) {
      const input = readNonNegativeInt(details.inputTokens);
      const output = readNonNegativeInt(details.outputTokens);
      const cacheRead = readNonNegativeInt(details.cacheReadTokens);
      const cacheCreate = readNonNegativeInt(details.cacheCreateTokens);
      const explicitTotal = readNonNegativeInt(details.totalTokens);
      inputTokens += input;
      outputTokens += output;
      cacheReadTokens += cacheRead;
      cacheCreateTokens += cacheCreate;
      totalTokens += explicitTotal > 0 ? explicitTotal : input + output + cacheRead + cacheCreate;
    }
    const cost = readAssistantTurnCost(meta);
    if (cost && cost.amount > 0) {
      if (cost.kind === 'value-estimate') estimateAmounts.push(cost);
      else actualAmounts.push(cost);
    }
    for (const extra of supplementalConversationAmounts(meta)) {
      if (extra.amount > 0) {
        if (extra.kind === 'value-estimate') estimateAmounts.push(extra);
        else actualAmounts.push(extra);
      }
    }
  }

  let modelMismatch: ThreadModelMismatch | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role !== 'assistant') continue;
    const meta = asRecord(msg.agentMeta);
    if (
      meta?.systemCardType ||
      meta?.compactBoundary ||
      meta?.compact ||
      meta?.modelChange ||
      meta?.contextRebuild
    ) {
      continue;
    }
    modelMismatch = meta ? readModelMismatch(meta) : null;
    break;
  }

  const cacheDenominator = inputTokens + cacheReadTokens + cacheCreateTokens;
  const cacheHitRate =
    cacheDenominator > 0 && cacheReadTokens > 0 ? cacheReadTokens / cacheDenominator : null;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreateTokens,
    totalTokens,
    cacheHitRate,
    localActualAmounts: sumUsageAmounts(actualAmounts).filter((m) => m.amount > 0),
    localEstimatedAmounts: sumUsageAmounts(estimateAmounts).filter((m) => m.amount > 0),
    hasUnmaterializedWork,
    modelMismatch,
  };
}

export type ThreadHarnessKind = 'claude-code' | 'codex' | 'pi' | 'acp';

export function resolveThreadHarness(
  agentKind: string | null | undefined,
  providerId: string | null | undefined,
): ThreadHarnessKind | null {
  if (isPluginEngineProviderId(providerId) || agentKind === 'acp') return 'acp';
  return normalizeAgentKindToHarness(agentKind);
}

export function resolveCompactChannel(
  thread: Pick<UnifiedThread, 'status' | 'agentKind' | 'providerId' | 'workingDir' | 'remoteHostId' | 'agentDeviceId'>,
  agentCapabilities: Partial<Record<'claude-code' | 'codex' | 'pi', NaraAgentCapabilitySnapshot>> | undefined,
  readOnly: boolean,
): CompactThreadChannel | null {
  if (readOnly || thread.status === 'archived') return null;
  const harness = resolveThreadHarness(thread.agentKind, thread.providerId);
  if (harness === 'claude-code') {
    return thread.workingDir?.trim() ? 'claude-input' : null;
  }
  if (harness === 'codex' || harness === 'pi') {
    if (thread.remoteHostId) return null;
    return agentCapabilities?.[harness]?.manualCompact === true ? 'compact-session' : null;
  }
  if (harness === 'acp') {
    return !thread.remoteHostId && !thread.agentDeviceId ? 'compact-session' : null;
  }
  return null;
}

export function resolveEffectiveContextWindow(opts: {
  harness: ThreadHarnessKind | null;
  sessionWindow: number;
  catalogWindow: number | null;
  codexContext?: ModelContextLimitResult['codexContext'];
}): number {
  if (
    opts.harness === 'codex' &&
    opts.codexContext &&
    !opts.codexContext.pendingApply &&
    opts.codexContext.contextWindow > 0
  ) {
    return opts.codexContext.contextWindow;
  }
  if (opts.sessionWindow > 0) return opts.sessionWindow;
  if (opts.catalogWindow && opts.catalogWindow > 0) return opts.catalogWindow;
  return 0;
}

export function resolveAutoCompactThresholdPct(opts: {
  harness: ThreadHarnessKind | null;
  contextWindow: number;
  modelContextLimit: ModelContextLimitResult | null;
}): number | null {
  const { harness, contextWindow, modelContextLimit } = opts;
  if (!modelContextLimit) return null;
  if (
    harness === 'codex' &&
    modelContextLimit.codexContext &&
    contextWindow > 0 &&
    modelContextLimit.codexContext.autoCompactTokenLimit > 0
  ) {
    const pct = Math.round(
      (modelContextLimit.codexContext.autoCompactTokenLimit / contextWindow) * 100,
    );
    return pct > 0 && pct < 100 ? pct : null;
  }
  if (
    modelContextLimit.compactionPct !== null &&
    modelContextLimit.compactionPct > 0 &&
    modelContextLimit.compactionPct < 100
  ) {
    return Math.round(modelContextLimit.compactionPct);
  }
  return null;
}

export function resolveContextPercent(contextTokens: number, contextWindow: number): number | null {
  if (contextWindow <= 0 || contextTokens <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((contextTokens / contextWindow) * 100)));
}

export type ContextOccupancyLevel = 'normal' | 'warn' | 'critical';

export function resolveContextLevel(
  percent: number | null,
  thresholdPct: number | null,
): ContextOccupancyLevel {
  if (percent === null) return 'normal';
  if (percent >= 90 || (thresholdPct !== null && percent >= thresholdPct)) return 'critical';
  if (percent >= 75 || (thresholdPct !== null && percent >= thresholdPct - 10)) return 'warn';
  return 'normal';
}

export interface RightSidebarAttention {
  tone: 'bad' | 'running' | 'wait';
  kind: 'pr-bad' | 'pr-running' | 'pr-wait' | 'context-high';
  contextPercent?: number;
}

export function resolveRightSidebarAttention(
  prAttentionTone: PrAttentionTone,
  contextPercent: number | null,
): RightSidebarAttention | null {
  if (prAttentionTone === 'bad') return { tone: 'bad', kind: 'pr-bad' };
  if (prAttentionTone === 'running') return { tone: 'running', kind: 'pr-running' };
  if (prAttentionTone === 'wait') return { tone: 'wait', kind: 'pr-wait' };
  if (contextPercent !== null && contextPercent >= 90) {
    return { tone: 'wait', kind: 'context-high', contextPercent };
  }
  return null;
}

export function resolveDisplaySessionAmounts(opts: {
  sessionUsage: ThreadSessionUsageSnapshot | null;
  estimatedValue: SessionEstimatedValueResult | null;
  localEstimatedAmounts: readonly UsageCostMoney[];
  localActualAmounts?: readonly UsageCostMoney[];
  hasMoreOlder: boolean;
  hasUnmaterializedWork?: boolean;
}): UsageCostMoney[] {
  const { sessionUsage, estimatedValue, localEstimatedAmounts, localActualAmounts } = opts;
  const incompleteLocal = opts.hasMoreOlder || opts.hasUnmaterializedWork === true;

  const recordedAmounts: UsageCostMoney[] = [];
  if (sessionUsage?.totalMoney && sessionUsage.totalMoney.amount > 0) {
    recordedAmounts.push(sessionUsage.totalMoney);
    if (sessionUsage.totalMoney.currency !== 'USD' && sessionUsage.totalCostUsd > 0) {
      recordedAmounts.push({
        amount: sessionUsage.totalCostUsd,
        currency: 'USD',
        kind: 'actual-cost',
        approximate: sessionUsage.totalCostUsdIsApproximate === true,
      });
    }
  } else if (sessionUsage && sessionUsage.totalCostUsd > 0) {
    recordedAmounts.push({
      amount: sessionUsage.totalCostUsd,
      currency: 'USD',
      kind: 'actual-cost',
      approximate: sessionUsage.totalCostUsdIsApproximate === true,
    });
  }

  const recordedActual = recordedAmounts.filter((m) => m.kind === 'actual-cost');
  const recordedEstimate = recordedAmounts.filter((m) => m.kind === 'value-estimate');

  let estimateAmounts: UsageCostMoney[] = [];
  if (estimatedValue) {
    const positiveAmounts = estimatedValue.totalValueAmounts.filter(
      (m) => m.amount > 0 && m.kind === 'value-estimate',
    );
    if (positiveAmounts.length > 0) {
      estimateAmounts = positiveAmounts;
    } else if (
      estimatedValue.totalValueMoney &&
      estimatedValue.totalValueMoney.amount > 0 &&
      estimatedValue.totalValueMoney.kind === 'value-estimate'
    ) {
      estimateAmounts = [estimatedValue.totalValueMoney];
    }
  } else if (!incompleteLocal) {
    estimateAmounts = localEstimatedAmounts.filter(
      (m) => m.amount > 0 && m.kind === 'value-estimate',
    );
  }
  if (estimateAmounts.length === 0 && recordedEstimate.length > 0) {
    estimateAmounts = recordedEstimate;
  }

  const actualAmounts =
    recordedActual.length > 0
      ? recordedActual
      : !incompleteLocal
        ? (localActualAmounts ?? []).filter((m) => m.amount > 0 && m.kind === 'actual-cost')
        : [];

  return sumUsageAmounts([...actualAmounts, ...estimateAmounts]).filter((m) => m.amount > 0);
}

const COMPACT_BUSY_PATTERNS = [
  /\bSESSION_RUNNING\b/i,
  /cannot compact while the session is busy/i,
  /cannot compact while a codex send is reserved/i,
  /cannot compact while the plugin engine is working/i,
];

export function localizeCompactError(
  raw: string | null | undefined,
  t: CodedErrorTranslate,
  locale?: string,
): string {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return t('thread.sidebar.usage.compactFailed');
  const localized = localizeCodedError(trimmed, t, { locale });
  if (localized && localized !== trimmed) return localized;
  if (COMPACT_BUSY_PATTERNS.some((pattern) => pattern.test(trimmed))) {
    return t('thread.sidebar.usage.compactBusy');
  }
  return t('thread.sidebar.usage.compactFailed');
}

export function shouldProbeClaudeSessionRoute(opts: {
  harness: ThreadHarnessKind | null;
  providerId: string | null;
  modelId: string;
}): boolean {
  if (opts.harness !== 'claude-code') return false;
  const provider = opts.providerId?.trim() ?? '';
  if (provider && provider !== 'anthropic' && provider !== 'xd') return false;
  if (opts.modelId.startsWith('chatgpt/') || opts.modelId.startsWith('xai/')) return false;
  return true;
}
