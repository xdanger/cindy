import {
  INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX,
  isSyntheticTriggerText,
  parseInputHandoffEndRecord,
  type InputHandoffEndRecord,
} from '@cindy/maker-shared/synthetic-trigger';
import { normalizeUsageCostMoney, type UsageCostMoney } from '@cindy/maker-shared/usage-cost-details';
import { asRecord } from '../record';
import type { RawMessage } from '../types';
import { parseContent, readNonNegativeInt, readString } from './contentParsing';
import type { ParsedTurnCostPush, TranscriptTurnUsage } from './types';

export type VideoSettlementDisplay =
  | {
      model: string;
      currency: 'CNY' | 'USD';
      state: 'pending';
    }
  | {
      model: string;
      currency: 'CNY' | 'USD';
      state: 'complete';
      chargedAmount: string;
    };

export function normalizeVideoSettlementDisplays(value: unknown): VideoSettlementDisplay[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: VideoSettlementDisplay[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const { model, currency, state, chargedAmount } = item as Record<string, unknown>;
    if (
      typeof model !== 'string' ||
      !model ||
      model.length > 256 ||
      (currency !== 'USD' && currency !== 'CNY')
    ) {
      continue;
    }
    if (state === 'pending') {
      result.push({ model, currency, state });
    } else if (
      state === 'complete' &&
      typeof chargedAmount === 'string' &&
      chargedAmount.length <= 128 &&
      /^\d+(?:\.\d+)?$/.test(chargedAmount)
    ) {
      result.push({ model, currency, state, chargedAmount });
    }
  }
  return result.length ? result : undefined;
}

function resolveUsageMoney(rawMoney: unknown, rawCostUsd: unknown, isEstimate: boolean): UsageCostMoney | undefined {
  return (
    normalizeUsageCostMoney(rawMoney) ??
    (typeof rawCostUsd === 'number' && Number.isFinite(rawCostUsd) && rawCostUsd > 0
      ? {
          amount: rawCostUsd,
          currency: 'USD' as const,
          approximate: isEstimate,
          kind: (isEstimate ? 'value-estimate' : 'actual-cost') as 'value-estimate' | 'actual-cost',
        }
      : undefined)
  );
}

function writeCostPatchFields(
  patch: Record<string, unknown>,
  rawMoney: unknown,
  rawCostUsd: unknown,
  rawIsEstimate: unknown,
  keys: { costKey: string; usdKey: string; estimateKey: string },
): void {
  const money = normalizeUsageCostMoney(rawMoney);
  const costUsd = typeof rawCostUsd === 'number' && Number.isFinite(rawCostUsd) ? rawCostUsd : null;
  const isEstimate = rawIsEstimate === true;
  if (money && money.amount > 0) {
    patch[keys.costKey] = money;
    if (money.currency === 'USD') {
      patch[keys.usdKey] = money.amount;
    }
    patch[keys.estimateKey] = isEstimate || money.kind === 'value-estimate';
  } else if (costUsd !== null && costUsd > 0) {
    patch[keys.usdKey] = costUsd;
    patch[keys.estimateKey] = isEstimate;
  }
}

export function extractTurnUsage(agentMeta: unknown): TranscriptTurnUsage | undefined {
  const meta = asRecord(agentMeta);
  if (!meta) return undefined;
  const userTurnMoney = resolveUsageMoney(
    meta.userTurnCost,
    meta.userTurnCostUsd,
    meta.userTurnCostIsEstimate === true,
  );
  const turnMoney = resolveUsageMoney(meta.turnCost, meta.turnCostUsd, meta.turnCostIsEstimate === true);
  const money = userTurnMoney ?? turnMoney;
  const isUserTurnTotal = userTurnMoney != null;
  const isEstimate = isUserTurnTotal
    ? meta.userTurnCostIsEstimate === true || userTurnMoney?.kind === 'value-estimate'
    : meta.turnCostIsEstimate === true || turnMoney?.kind === 'value-estimate';

  const detailsObj = asRecord(meta.userTurnUsageDetails) ?? asRecord(meta.turnUsageDetails);
  const totalTokens = readNonNegativeInt(detailsObj?.totalTokens);
  const inputTokens = readNonNegativeInt(detailsObj?.inputTokens);
  const outputTokens = readNonNegativeInt(detailsObj?.outputTokens);
  const cacheReadTokens = readNonNegativeInt(detailsObj?.cacheReadTokens);
  const cacheCreateTokens = readNonNegativeInt(detailsObj?.cacheCreateTokens);
  const videoSettlements = normalizeVideoSettlementDisplays(detailsObj?.videoSettlements);

  if (!money && (!totalTokens || totalTokens <= 0) && !videoSettlements) return undefined;
  return {
    ...(money && money.amount > 0 ? { money } : {}),
    ...(isEstimate ? { isEstimate: true } : {}),
    ...(isUserTurnTotal ? { isUserTurnTotal: true } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreateTokens !== undefined ? { cacheCreateTokens } : {}),
    ...(detailsObj ? { rawDetails: detailsObj } : {}),
  };
}

export function buildTurnCostAgentMetaPatch(payload: unknown): ParsedTurnCostPush | null {
  const record = asRecord(payload);
  if (!record) return null;
  const sessionId = readString(record.sessionId);
  const clientId = readString(record.clientId);
  if (!sessionId || !clientId) return null;

  const patch: Record<string, unknown> = {};
  const turnUsageDetails = asRecord(record.turnUsageDetails);
  if (turnUsageDetails) {
    patch.turnUsageDetails = turnUsageDetails;
  }

  writeCostPatchFields(patch, record.userTurnMoney, record.userTurnCostUsd, record.userTurnCostIsEstimate, {
    costKey: 'userTurnCost',
    usdKey: 'userTurnCostUsd',
    estimateKey: 'userTurnCostIsEstimate',
  });
  writeCostPatchFields(patch, record.turnMoney, record.turnCostUsd, record.turnCostIsEstimate, {
    costKey: 'turnCost',
    usdKey: 'turnCostUsd',
    estimateKey: 'turnCostIsEstimate',
  });

  if (Object.keys(patch).length === 0) return null;
  return { sessionId, clientId, patch };
}

export function buildModelMismatchAgentMetaPatch(payload: unknown): ParsedTurnCostPush | null {
  const record = asRecord(payload);
  if (!record) return null;
  const sessionId = readString(record.sessionId);
  const clientId = readString(record.clientId);
  const mismatch = asRecord(record.modelMismatch);
  if (!sessionId || !clientId || !mismatch) return null;
  const selected = readString(mismatch.selected);
  const actual = readString(mismatch.actual);
  if (!selected || !actual) return null;
  const providerName = readString(mismatch.providerName);
  return {
    sessionId,
    clientId,
    patch: {
      modelMismatch: {
        selected,
        actual,
        ...(providerName ? { providerName } : {}),
      },
    },
  };
}

export function applyTurnCostPatchToMessages(
  messages: readonly RawMessage[],
  clientId: string,
  patch: Record<string, unknown>,
): RawMessage[] | null {
  let changed = false;
  const next = messages.map((msg) => {
    if (msg.clientId !== clientId) return msg;
    changed = true;
    const prevMeta = asRecord(msg.agentMeta);
    return {
      ...msg,
      agentMeta: {
        ...(prevMeta ?? {}),
        ...patch,
      },
    };
  });
  return changed ? next : null;
}

export function readSyntheticInputHandoffRecord(
  msg: RawMessage,
  parsed: unknown = parseContent(msg.content),
): InputHandoffEndRecord | null {
  if (msg.role !== 'user') return null;
  const obj = asRecord(parsed);
  if (obj) {
    const hasAttachments =
      (Array.isArray(obj.attachments) && obj.attachments.length > 0) ||
      (Array.isArray(obj.images) && obj.images.length > 0) ||
      (Array.isArray(obj.files) && obj.files.length > 0);
    if (hasAttachments) return null;
  }
  const candidate =
    typeof parsed === 'string'
      ? parsed
      : obj
        ? typeof obj.text === 'string'
          ? obj.text
          : typeof obj.content === 'string'
            ? obj.content
            : null
        : null;
  if (candidate === null) return null;
  const hasSyntheticProvenance =
    isSyntheticTriggerText(candidate) ||
    (typeof msg.clientId === 'string' &&
      msg.clientId.startsWith(INPUT_HANDOFF_RESULT_CLIENT_ID_PREFIX));
  if (!hasSyntheticProvenance) return null;
  return parseInputHandoffEndRecord(candidate);
}

export function isUserTurnBoundaryMessage(msg: RawMessage): boolean {
  if (msg.role !== 'user') return false;
  const meta = asRecord(msg.agentMeta);
  if (readString(meta?.delivery) === 'steer') return false;
  if (meta?.autoResume === true || readString(meta?.systemCardType) === 'auto-resume') return false;
  if (readSyntheticInputHandoffRecord(msg)) return false;
  return true;
}

export function extractFallbackVideoSettlementUsage(
  segments: readonly TranscriptTurnUsage[],
): TranscriptTurnUsage | undefined {
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const valid = normalizeVideoSettlementDisplays(segments[i]?.rawDetails?.videoSettlements);
    if (valid) {
      return { rawDetails: { videoSettlements: valid } };
    }
  }
  return undefined;
}

export function aggregateRoundTurnUsage(
  segments: readonly TranscriptTurnUsage[],
  latest: TranscriptTurnUsage,
): TranscriptTurnUsage {
  if (segments.length <= 1) return latest;
  let totalTokens = 0;
  let hasTotal = false;
  let inputTokens = 0;
  let hasInput = false;
  let outputTokens = 0;
  let hasOutput = false;
  let cacheReadTokens = 0;
  let hasCacheRead = false;
  let cacheCreateTokens = 0;
  let hasCacheCreate = false;

  for (const seg of segments) {
    if (seg.totalTokens !== undefined) {
      totalTokens += seg.totalTokens;
      hasTotal = true;
    }
    if (seg.inputTokens !== undefined) {
      inputTokens += seg.inputTokens;
      hasInput = true;
    }
    if (seg.outputTokens !== undefined) {
      outputTokens += seg.outputTokens;
      hasOutput = true;
    }
    if (seg.cacheReadTokens !== undefined) {
      cacheReadTokens += seg.cacheReadTokens;
      hasCacheRead = true;
    }
    if (seg.cacheCreateTokens !== undefined) {
      cacheCreateTokens += seg.cacheCreateTokens;
      hasCacheCreate = true;
    }
  }

  const latestVideoSettlements = normalizeVideoSettlementDisplays(latest.rawDetails?.videoSettlements);
  const fallbackVideoSettlements = latestVideoSettlements
    ? undefined
    : [...segments]
        .reverse()
        .map((seg) => normalizeVideoSettlementDisplays(seg.rawDetails?.videoSettlements))
        .find((entry) => entry !== undefined);
  const mergedRawDetails = fallbackVideoSettlements
    ? { ...(latest.rawDetails ?? {}), videoSettlements: fallbackVideoSettlements }
    : latest.rawDetails;

  return {
    ...latest,
    aggregated: true,
    ...(hasTotal ? { totalTokens } : {}),
    ...(hasInput ? { inputTokens } : {}),
    ...(hasOutput ? { outputTokens } : {}),
    ...(hasCacheRead ? { cacheReadTokens } : {}),
    ...(hasCacheCreate ? { cacheCreateTokens } : {}),
    ...(mergedRawDetails ? { rawDetails: mergedRawDetails } : {}),
  };
}
