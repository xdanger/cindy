import { answeredAsyncQuestionRequestId } from '@cindy/maker-shared/interaction';
import { managedToolMediaKind } from '@cindy/maker-shared/payload-summary';
import { failedImageDeliveryId } from './imageDelivery';
import { GENERATE_IMAGE_TOOL_NAME } from '@cindy/maker-shared/tool-process-media';
import {
  cloneAutoResumeInfo,
  foldAutoResumedErrors,
  isSamePendingAutoResumeAttempt,
  sameOptionalAutoResumeInfo,
  type AutoResumeCardInfo,
} from '../autoResume';
import { historyWorkLinesToActivitySteps, type HistoryWorkSummary } from '../historyView';
import { parseMessageTimestamp } from '../messageOrder';
import { pluginNameKey, type PluginNames } from '../pluginCalls';
import { asRecord } from '../record';
import { isRepeatedIdleGap } from '../routeDivider';
import { startedTaskFromTool } from '../startedTaskReceipt';
import type { RawMessage } from '../types';
import { collapseSingleLine, readString, resultSaysFailed } from './contentParsing';
import {
  applyPluginNames,
  collectPluginNames,
  flattenMessage,
  placeAnsweredQuestionsAtReplies,
} from './flatten';
import {
  clearPersistedTurnSignaturesSinceUser,
  clearPersistedTurnSinceUser,
  createPersistedTurnIndex,
  indexPersistedAssistant,
  indexPersistedThinking,
  indexPersistedToolUse,
  mergeStreamingIntoFlat,
  type PersistedTurnIndex,
} from './liveTimeline';
import {
  commandStepImages,
  extractAssistantRenderedMediaUrls,
  extractToolResultMedia,
  isCodingOrShellTool,
  isCommandTool,
} from './media';
import { extractToolResultGhostCards, resolveGhostCardPluginMeta } from './ghostCards';
import {
  aggregateRoundTurnUsage,
  extractFallbackVideoSettlementUsage,
  extractTurnUsage,
  isUserTurnBoundaryMessage,
  normalizeVideoSettlementDisplays,
} from './turnUsage';
import type {
  ActivityStep,
  BuildTranscriptOptions,
  FlatEvent,
  LiveStreamingInput,
  TimestampClock,
  TranscriptItem,
  TranscriptToolMedia,
  TranscriptTurnUsage,
} from './types';

interface ClockRange {
  start?: number;
  end?: number;
  count: number;
  hasEnd: boolean;
}

interface PendingActivityGroup {
  key: string;
  steps: ActivityStep[];
  media: TranscriptToolMedia[];
  mediaKeys: Set<string>;
  emittedItem?: Extract<TranscriptItem, { kind: 'activity' }>;
  running: boolean;
  hasRunningTools?: boolean;
  host: ClockRange;
  local: ClockRange;
  fallbackDurationMs?: number;
  deferredWork?: {
    key: string;
    summary: HistoryWorkSummary;
    pluginNames?: PluginNames;
  };
}

interface TrackedToolStep {
  step: ActivityStep;
  group: PendingActivityGroup;
  turnIndex: number;
  rawToolName?: string;
  mcpToolName?: string;
  rawInput?: unknown;
}

interface ActivityGroupBuilderState {
  items: TranscriptItem[];
  stepByToolUseId: Map<string, TrackedToolStep>;
  deferredToolUseIdsByTurn: readonly ReadonlySet<string>[];
  turnIndex: number;
  pendingResultsByToolUseId: Map<string, Extract<FlatEvent, { kind: 'tool_result' }>[]>;
  currentGroup: PendingActivityGroup | null;
  lastToolStep: TrackedToolStep | null;
  inTurn: boolean;
  pluginNames: PluginNames;
  pluginNamesByWork: Map<string, PluginNames>;
  cardById: Map<string, Extract<TranscriptItem, { kind: 'ghost_card' }>>;
  turnGhostCards: Extract<TranscriptItem, { kind: 'ghost_card' }>[];
  pendingTurnEndCards: Extract<TranscriptItem, { kind: 'ghost_card' }>[];
  unsettledInlineGroups: PendingActivityGroup[];
  unsettledProseGroups: PendingActivityGroup[];
  ephemeralSteps: WeakSet<ActivityStep>;
  snapshotSteps: WeakSet<ActivityStep>;
}

interface FlushGroupOptions {
  settle?: boolean;
  keepUnresolvedTools?: boolean;
  closingTimestampMs?: number;
  closingClock?: TimestampClock;
}

function flattenPersistedMessages(
  messages: readonly RawMessage[],
  pendingInteractionIds?: ReadonlySet<string>,
  sessionId?: string,
): { flat: FlatEvent[]; index: PersistedTurnIndex } {
  const flat: FlatEvent[] = [];
  const index = createPersistedTurnIndex();
  const {
    ordered,
    pairedReplies,
    replyClientIdByRequestId,
    unpairedReplyImageKeysByRequestId,
  } = placeAnsweredQuestionsAtReplies(messages);
  const replyTextByRequestId = new Map<string, string>();
  let hasUserTurnBoundary = false;
  let roundUsageSegments: TranscriptTurnUsage[] = [];

  ordered.forEach((msg, idx) => {
    const ts = parseMessageTimestamp(msg.createdAt) ?? undefined;
    const msgClientId =
      typeof msg.clientId === 'string' && msg.clientId.trim() ? msg.clientId.trim() : undefined;
    if (isUserTurnBoundaryMessage(msg)) {
      hasUserTurnBoundary = true;
      roundUsageSegments = [];
    }
    const rawMsgUsage = msg.role === 'assistant' ? extractTurnUsage(msg.agentMeta) : undefined;
    let effectiveMsgUsage = rawMsgUsage;
    if (rawMsgUsage) {
      roundUsageSegments.push(rawMsgUsage);
      if (hasUserTurnBoundary && roundUsageSegments.length > 1) {
        effectiveMsgUsage = aggregateRoundTurnUsage(roundUsageSegments, rawMsgUsage);
      } else if (
        roundUsageSegments.length > 1 &&
        !normalizeVideoSettlementDisplays(rawMsgUsage.rawDetails?.videoSettlements)
      ) {
        const fallback = extractFallbackVideoSettlementUsage(roundUsageSegments);
        if (fallback?.rawDetails?.videoSettlements) {
          effectiveMsgUsage = {
            ...rawMsgUsage,
            rawDetails: {
              ...(rawMsgUsage.rawDetails ?? {}),
              videoSettlements: fallback.rawDetails.videoSettlements,
            },
          };
        }
      }
    } else if (msg.role === 'assistant' && roundUsageSegments.length > 0) {
      effectiveMsgUsage = extractFallbackVideoSettlementUsage(roundUsageSegments);
    }
    const pairedReplyRequestId = pairedReplies.has(msg) ? answeredAsyncQuestionRequestId(msg.clientId) : null;
    let events: FlatEvent[];
    if (pairedReplyRequestId) {
      const replyText = flattenMessage(msg, idx, undefined, sessionId).find((ev) => ev.kind === 'user')?.text;
      if (replyText && !replyTextByRequestId.has(pairedReplyRequestId)) {
        replyTextByRequestId.set(pairedReplyRequestId, replyText);
      }
      events = [{ kind: 'answer_reply', key: msg.id || msg.clientId || `msg-${idx}` }];
    } else {
      events = flattenMessage(msg, idx, pendingInteractionIds, sessionId);
    }

    let lastAssistantEvent: Extract<FlatEvent, { kind: 'assistant' }> | null = null;
    const meta = asRecord(msg.agentMeta);
    const failedAttempt = msg.role === 'assistant' && Boolean(meta?.failedSamplingAttempt);

    for (const ev of events) {
      if (ts !== undefined) {
        ev.timestampMs = ts;
        ev.clock = 'host';
      } else if (ev.kind === 'thinking' && ev.finishedAtMs !== undefined) {
        ev.clock = 'host';
      }
      if (ev.kind === 'ask_user') {
        const answerClientId = ev.requestId ? replyClientIdByRequestId.get(ev.requestId) : undefined;
        if (answerClientId) ev.answerClientId = answerClientId;
        const answerText = ev.requestId ? replyTextByRequestId.get(ev.requestId) : undefined;
        if (answerText) ev.answerText = answerText;
        const unpairedReplyImageKeys = ev.requestId
          ? unpairedReplyImageKeysByRequestId.get(ev.requestId)
          : undefined;
        if (unpairedReplyImageKeys && ev.images?.length) {
          const remaining = ev.images.filter(
            (img) =>
              !unpairedReplyImageKeys.has(img.url) &&
              !(img.sha256 && unpairedReplyImageKeys.has(`sha256:${img.sha256}`)),
          );
          if (remaining.length > 0) ev.images = remaining;
          else delete ev.images;
        }
      } else if (ev.kind === 'user' || ev.kind === 'answer_reply') {
        if (ev.kind === 'user') {
          if (msgClientId) ev.clientId = msgClientId;
          const delivery = readString(meta?.delivery) ?? undefined;
          if (delivery) ev.delivery = delivery;
          const batchHead = readString(meta?.queuedBatchHeadClientId) ?? undefined;
          if (batchHead) ev.queuedBatchHeadClientId = batchHead;
        }
        clearPersistedTurnSinceUser(index);
      } else if (ev.kind === 'auto_resume') {
        if (msgClientId) ev.clientId = msgClientId;
        if (!ev.pending) clearPersistedTurnSinceUser(index);
      } else if (ev.kind === 'input_handoff_record') {
        if (msgClientId) ev.clientId = msgClientId;
        clearPersistedTurnSignaturesSinceUser(index);
      } else if (ev.kind === 'mcp_app' || ev.kind === 'route_divider' || ev.kind === 'system_card') {
        if (msgClientId) ev.clientId = msgClientId;
        if (ev.kind === 'system_card' && msg.role === 'user') {
          const delivery = readString(meta?.delivery) ?? undefined;
          if (delivery) ev.delivery = delivery;
          const batchHead = readString(meta?.queuedBatchHeadClientId) ?? undefined;
          if (batchHead) ev.queuedBatchHeadClientId = batchHead;
          if (delivery !== 'steer') {
            ev.isUserTurnBoundary = true;
          }
          clearPersistedTurnSinceUser(index);
        }
      } else if (ev.kind === 'assistant') {
        if (msgClientId) ev.clientId = msgClientId;
        if (failedAttempt) ev.failedAttempt = true;
        const messageId = msgClientId ?? (typeof msg.id === 'string' && msg.id ? msg.id : undefined);
        if (messageId) {
          ev.stateKey = lastAssistantEvent ? `${messageId}:${ev.key}` : messageId;
        }
        lastAssistantEvent = ev;
        indexPersistedAssistant(index, msg, ev);
      } else if (ev.kind === 'tool_use') {
        indexPersistedToolUse(index, ev);
      } else if (ev.kind === 'thinking') {
        indexPersistedThinking(index, msg, ev);
      }
    }

    if (lastAssistantEvent && effectiveMsgUsage) {
      lastAssistantEvent.usage = effectiveMsgUsage;
    }
    if (lastAssistantEvent && meta?.turnCompleted === true) {
      lastAssistantEvent.turnCompleted = true;
    }
    flat.push(...events);
  });

  return { flat, index };
}

function recordClockTimestamp(range: ClockRange, ts?: number, isEnd = false): void {
  if (ts === undefined || !Number.isFinite(ts)) return;
  range.start = range.start === undefined ? ts : Math.min(range.start, ts);
  range.end = range.end === undefined ? ts : Math.max(range.end, ts);
  range.count += 1;
  if (isEnd) range.hasEnd = true;
}

function recordGroupTimestamp(
  group: PendingActivityGroup,
  ts?: number,
  clock: TimestampClock = 'host',
  isEnd = false,
): void {
  recordClockTimestamp(clock === 'local' ? group.local : group.host, ts, isEnd);
}

function groupHasUnresolvedTool(
  group: PendingActivityGroup,
  ephemeralSteps: WeakSet<ActivityStep>,
  snapshotSteps: WeakSet<ActivityStep>,
): boolean {
  if (
    group.steps.some(
      (step) =>
        step.category !== 'thinking' &&
        !ephemeralSteps.has(step) &&
        !snapshotSteps.has(step) &&
        (step.running === true || step.outputText === undefined),
    )
  ) {
    return true;
  }
  return Boolean(group.deferredWork?.summary.hasRunningTools);
}

function settleGroup(
  group: PendingActivityGroup,
  closingTimestampMs?: number,
  closingClock?: TimestampClock,
  keepUnresolvedTools = false,
  ephemeralSteps?: WeakSet<ActivityStep>,
  snapshotSteps?: WeakSet<ActivityStep>,
): void {
  group.running = false;
  let hasRunningTools = false;
  for (const step of group.steps) {
    if (step.category === 'thinking') {
      if (step.running) {
        step.running = false;
        if (step.verbKey === 'thinking') {
          step.verb = 'Thought';
          step.verbKey = 'thought';
        }
      }
      continue;
    }
    if (
      keepUnresolvedTools &&
      !ephemeralSteps?.has(step) &&
      !snapshotSteps?.has(step) &&
      (step.running === true || step.outputText === undefined)
    ) {
      step.running = true;
      hasRunningTools = true;
    } else if (step.running) {
      step.running = false;
    }
  }
  if (!hasRunningTools && keepUnresolvedTools && group.deferredWork?.summary.hasRunningTools) {
    hasRunningTools = true;
  }
  group.hasRunningTools = hasRunningTools;
  if (closingTimestampMs !== undefined) {
    const closingRange = closingClock === 'local' ? group.local : group.host;
    if (closingRange.start !== undefined && closingTimestampMs >= closingRange.start) {
      closingRange.end = Math.max(closingRange.end ?? closingTimestampMs, closingTimestampMs);
      closingRange.count += 1;
      closingRange.hasEnd = true;
    }
  }
}

function resolveClockDurationMs(range: ClockRange, running: boolean): number | undefined {
  return !running && range.start !== undefined && range.end !== undefined && range.count >= 2
    ? Math.max(0, range.end - range.start)
    : undefined;
}

function resolveGroupDurationMs(group: PendingActivityGroup): number | undefined {
  const hostDurationMs = resolveClockDurationMs(group.host, group.running);
  const localDurationMs = resolveClockDurationMs(group.local, group.running);
  if (hostDurationMs !== undefined && group.host.hasEnd) return hostDurationMs;
  if (localDurationMs !== undefined && group.local.hasEnd) return localDurationMs;
  if (hostDurationMs !== undefined) return hostDurationMs;
  if (localDurationMs !== undefined) return localDurationMs;
  return !group.running && group.fallbackDurationMs !== undefined ? group.fallbackDurationMs : undefined;
}

function flushGroup(state: ActivityGroupBuilderState, opts?: FlushGroupOptions): void {
  const group = state.currentGroup;
  if (group && (group.steps.length > 0 || group.deferredWork)) {
    if (opts?.settle) {
      settleGroup(
        group,
        opts.closingTimestampMs,
        opts.closingClock,
        Boolean(opts.keepUnresolvedTools),
        state.ephemeralSteps,
        state.snapshotSteps,
      );
    }
    const durationMs = resolveGroupDurationMs(group);
    const startedAtMs = group.running ? group.local.start : (group.host.start ?? group.local.start);
    const activityItem: Extract<TranscriptItem, { kind: 'activity' }> = {
      kind: 'activity',
      key: group.key,
      steps: group.steps,
      ...(group.media.length > 0 ? { media: group.media } : {}),
      running: group.running,
      ...(group.hasRunningTools ? { hasRunningTools: true } : {}),
      ...(startedAtMs !== undefined ? { startedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(group.deferredWork ? { deferredWork: group.deferredWork } : {}),
    };
    group.emittedItem = activityItem;
    state.items.push(activityItem);
    if (group.hasRunningTools && !group.running) {
      state.unsettledProseGroups.push(group);
    }
  }
  state.currentGroup = null;
}

function closeGroupAtEvent(
  state: ActivityGroupBuilderState,
  ev: { timestampMs?: number; clock?: TimestampClock },
  keepUnresolvedTools = false,
): void {
  flushGroup(state, {
    settle: true,
    keepUnresolvedTools,
    closingTimestampMs: ev.timestampMs,
    closingClock: ev.clock,
  });
  state.lastToolStep = null;
}

function ensureGroup(state: ActivityGroupBuilderState, key: string, running = false): PendingActivityGroup {
  if (!state.currentGroup) {
    state.currentGroup = {
      key: `act-${key}`,
      steps: [],
      media: [],
      mediaKeys: new Set(),
      running,
      host: { count: 0, hasEnd: false },
      local: { count: 0, hasEnd: false },
    };
  } else if (running) {
    state.currentGroup.running = true;
  }
  return state.currentGroup;
}

function commandMediaOrder(group: PendingActivityGroup, item: TranscriptToolMedia): number {
  return item.toolUseId ? group.steps.findIndex((step) => step.toolUseId === item.toolUseId) : -1;
}

function appendGroupMedia(group: PendingActivityGroup, media?: readonly TranscriptToolMedia[]): void {
  if (!media || media.length === 0) return;
  for (const item of media) {
    const dedupeKey = `${item.kind}:${item.url}`;
    const order = commandMediaOrder(group, item);
    if (group.mediaKeys.has(dedupeKey)) {
      const heldIndex = group.media.findIndex((entry) => entry.kind === item.kind && entry.url === item.url);
      const heldOrder = heldIndex >= 0 ? commandMediaOrder(group, group.media[heldIndex]!) : -1;
      if (order < 0 || heldOrder <= order) continue;
      group.media.splice(heldIndex, 1);
    }
    group.mediaKeys.add(dedupeKey);
    const nextIndex = order < 0 ? -1 : group.media.findIndex((entry) => commandMediaOrder(group, entry) > order);
    if (nextIndex >= 0) group.media.splice(nextIndex, 0, item);
    else group.media.push(item);
  }
  if (group.emittedItem && group.media.length > 0 && !group.emittedItem.media) {
    group.emittedItem.media = group.media;
  }
}

function handleHistoryWorkEvent(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'history_work' }>,
): void {
  if (state.currentGroup && (state.currentGroup.deferredWork || state.currentGroup.steps.length > 0)) {
    flushGroup(state, { settle: true, keepUnresolvedTools: state.inTurn });
    state.lastToolStep = null;
  }
  const isRunningWork = Boolean(ev.summary.isStreaming && state.inTurn);
  const isFoldedRunningWork = Boolean(!isRunningWork && ev.summary.hasRunningTools && state.inTurn);
  const group = ensureGroup(state, ev.workKey, isRunningWork);
  if (isFoldedRunningWork) {
    group.hasRunningTools = true;
  }
  const workPluginNames = state.pluginNamesByWork.get(ev.workKey) ?? state.pluginNames;
  group.deferredWork = {
    key: ev.workKey,
    summary: ev.summary,
    ...(workPluginNames.size > 0 ? { pluginNames: workPluginNames } : {}),
  };
  if (Number.isFinite(ev.summary.startedAtMs)) {
    recordGroupTimestamp(group, ev.summary.startedAtMs, 'host');
  }
  if (Number.isFinite(ev.summary.endedAtMs)) {
    recordGroupTimestamp(group, ev.summary.endedAtMs, 'host', true);
  }
  if (ev.localAtMs !== undefined) {
    recordGroupTimestamp(group, ev.localAtMs, 'local');
  }
  if (isRunningWork && ev.summary.lines && ev.summary.lines.length > 0) {
    group.steps.push(
      ...historyWorkLinesToActivitySteps(ev.summary.lines, ev.workKey, workPluginNames, ev.summary.pluginCalls),
    );
  } else if (isFoldedRunningWork) {
    const runningLines =
      ev.summary.lines && ev.summary.lines.length > 0
        ? ev.summary.lines
        : ev.summary.preview?.lines;
    if (runningLines && runningLines.length > 0) {
      const converted = historyWorkLinesToActivitySteps(
        runningLines,
        ev.workKey,
        workPluginNames,
        ev.summary.pluginCalls,
      ).filter((step) => step.running === true && step.category !== 'thinking');
      if (converted.length > 0) {
        group.steps.push(...converted);
      }
    }
  }
}

function handleRouteDividerEvent(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'route_divider' }>,
): void {
  closeGroupAtEvent(state, ev, state.inTurn);
  demoteUnsettledInlineGroupsForProse(state, state.inTurn);
  const previous = state.items[state.items.length - 1];
  const collapsedClientIds: string[] = [];
  if (previous?.kind === 'route_divider' && isRepeatedIdleGap(previous.divider, ev.divider)) {
    state.items.pop();
    collapsedClientIds.push(...(previous.collapsedClientIds ?? []));
    if (previous.clientId) collapsedClientIds.push(previous.clientId);
  }
  state.items.push({
    kind: 'route_divider',
    key: ev.key,
    ...(ev.clientId ? { clientId: ev.clientId } : {}),
    ...(collapsedClientIds.length > 0 ? { collapsedClientIds } : {}),
    divider: ev.divider,
  });
}

function handleThinkingEvent(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'thinking' }>,
): void {
  const group = ensureGroup(state, ev.key, Boolean(ev.running));
  const clock = ev.clock ?? 'host';
  recordGroupTimestamp(group, ev.timestampMs, clock);
  if (ev.localAtMs !== undefined) {
    recordGroupTimestamp(group, ev.localAtMs, 'local');
  }
  if (ev.finishedAtMs !== undefined) {
    if (ev.timestampMs === undefined && ev.durationMs !== undefined) {
      recordGroupTimestamp(group, ev.finishedAtMs - ev.durationMs, clock);
    }
    recordGroupTimestamp(group, ev.finishedAtMs, clock, true);
  } else if (ev.durationMs !== undefined) {
    if (ev.timestampMs !== undefined) {
      recordGroupTimestamp(group, ev.timestampMs + ev.durationMs, clock, true);
    } else {
      group.fallbackDurationMs = (group.fallbackDurationMs ?? 0) + ev.durationMs;
    }
  }
  group.steps.push({
    id: ev.key,
    ...(ev.sourceKey ? { sourceKey: ev.sourceKey } : {}),
    category: 'thinking',
    verb: ev.running ? 'Thinking' : 'Thought',
    verbKey: ev.running ? 'thinking' : 'thought',
    target: collapseSingleLine(ev.text),
    monoTarget: false,
    outputText: ev.text,
    running: ev.running,
  });
}

function handleToolUseEvent(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'tool_use' }>,
): void {
  const group = ensureGroup(state, ev.key, Boolean(ev.step.running));
  recordGroupTimestamp(group, ev.timestampMs, ev.clock ?? 'host');
  if (ev.localAtMs !== undefined) {
    recordGroupTimestamp(group, ev.localAtMs, 'local');
  }
  if (ev.ephemeralLive) {
    state.ephemeralSteps.add(ev.step);
  }
  if (ev.snapshotOnly) {
    state.snapshotSteps.add(ev.step);
  }
  group.steps.push(ev.step);
  const entry: TrackedToolStep = {
    step: ev.step,
    group,
    turnIndex: state.turnIndex,
    rawToolName: ev.rawToolName,
    mcpToolName: ev.mcpToolName,
    rawInput: ev.rawInput,
  };
  if (ev.step.toolUseId) {
    state.stepByToolUseId.set(ev.step.toolUseId, entry);
  }
  state.lastToolStep = entry;
  if (ev.step.toolUseId) {
    const pending = state.pendingResultsByToolUseId.get(ev.step.toolUseId);
    if (pending) {
      state.pendingResultsByToolUseId.delete(ev.step.toolUseId);
      for (const resultEvent of pending) {
        handleToolResultEvent(state, resultEvent);
      }
    }
  }
}

function appendOrphanToolResult(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'tool_result' }>,
  media: readonly TranscriptToolMedia[],
): TrackedToolStep {
  const group = ensureGroup(state, ev.key, false);
  recordGroupTimestamp(group, ev.timestampMs, ev.clock ?? 'host');
  const failed = ev.isError || resultSaysFailed(ev);
  const step: ActivityStep = {
    id: ev.key,
    category: 'other',
    verb: failed ? 'Error' : 'Result',
    verbKey: failed ? 'error' : 'result',
    target: collapseSingleLine(ev.outputText).slice(0, 120),
    monoTarget: true,
    outputText: ev.outputText,
    isError: failed,
  };
  group.steps.push(step);
  appendGroupMedia(group, media);
  return {
    step,
    group,
    turnIndex: state.turnIndex,
  };
}

function flushPendingTurnEndCards(state: ActivityGroupBuilderState): void {
  settleUnsettledInlineGroups(state, false);
  settleUnsettledProseGroups(state, false);
  if (state.pendingTurnEndCards.length > 0) {
    for (const card of state.pendingTurnEndCards) {
      state.items.push(card);
    }
    state.pendingTurnEndCards = [];
  }
  state.turnGhostCards = [];
}

function settleUnsettledProseGroups(
  state: ActivityGroupBuilderState,
  keepRunning: boolean,
): void {
  if (state.unsettledProseGroups.length === 0) return;
  for (const group of state.unsettledProseGroups) {
    const item = group.emittedItem;
    if (!item) continue;
    const stillRunning =
      keepRunning && groupHasUnresolvedTool(group, state.ephemeralSteps, state.snapshotSteps);
    if (stillRunning) {
      for (const step of group.steps) {
        if (
          step.category !== 'thinking' &&
          !state.ephemeralSteps.has(step) &&
          !state.snapshotSteps.has(step) &&
          step.outputText === undefined
        ) {
          step.running = true;
        }
      }
      group.hasRunningTools = true;
      item.hasRunningTools = true;
    } else {
      settleGroup(group);
      delete item.hasRunningTools;
      if (group.deferredWork && !group.deferredWork.summary.isStreaming) {
        const nonLineSteps = group.steps.filter((step) => !step.id.includes(':line:'));
        group.steps = nonLineSteps;
        item.steps = nonLineSteps;
      }
      const durationMs = resolveGroupDurationMs(group);
      if (durationMs !== undefined) item.durationMs = durationMs;
      else delete item.durationMs;
    }
  }
  state.unsettledProseGroups = [];
}

function demoteUnsettledInlineGroupsForProse(
  state: ActivityGroupBuilderState,
  keepUnresolvedTools: boolean,
): void {
  if (state.unsettledInlineGroups.length === 0) return;
  if (!keepUnresolvedTools) {
    settleUnsettledInlineGroups(state, false);
    return;
  }
  for (const group of state.unsettledInlineGroups) {
    const item = group.emittedItem;
    if (!item) continue;
    settleGroup(group, undefined, undefined, true, state.ephemeralSteps, state.snapshotSteps);
    item.running = false;
    if (group.hasRunningTools) {
      item.hasRunningTools = true;
      state.unsettledProseGroups.push(group);
    } else {
      delete item.hasRunningTools;
    }
    const durationMs = resolveGroupDurationMs(group);
    if (durationMs !== undefined) item.durationMs = durationMs;
    else delete item.durationMs;
  }
  state.unsettledInlineGroups = [];
}

function settleUnsettledInlineGroups(
  state: ActivityGroupBuilderState,
  keepUnresolvedRunning: boolean,
): void {
  if (state.unsettledInlineGroups.length === 0) return;
  for (const group of state.unsettledInlineGroups) {
    const item = group.emittedItem;
    if (!item) continue;
    const hasUnresolved = group.steps.some(
      (step) =>
        step.outputText === undefined &&
        step.category !== 'thinking' &&
        !state.snapshotSteps.has(step),
    );
    if (keepUnresolvedRunning && hasUnresolved) {
      markTrailingGroupRunning(group, state.snapshotSteps);
      item.running = true;
      delete item.durationMs;
      const startedAtMs = group.local.start ?? group.host.start;
      if (startedAtMs !== undefined) item.startedAtMs = startedAtMs;
    } else {
      settleGroup(group);
      item.running = false;
      const durationMs = resolveGroupDurationMs(group);
      if (durationMs !== undefined) item.durationMs = durationMs;
      else delete item.durationMs;
    }
  }
  state.unsettledInlineGroups = [];
}

function sameGhostPluginOwner(
  existing: Extract<TranscriptItem, { kind: 'ghost_card' }>,
  incoming: { pluginId?: string; pluginNamespace?: string | null },
): boolean {
  if (!existing.pluginId || !incoming.pluginId) return false;
  return (
    pluginNameKey({ id: existing.pluginId, namespace: existing.pluginNamespace }) ===
    pluginNameKey({ id: incoming.pluginId, namespace: incoming.pluginNamespace })
  );
}

function appendUniqueCardMedia(
  existing: readonly TranscriptToolMedia[] | undefined,
  incoming: readonly TranscriptToolMedia[],
): TranscriptToolMedia[] {
  const seen = new Set((existing ?? []).map((entry) => `${entry.kind}:${entry.url}`));
  const merged = existing ? [...existing] : [];
  for (const entry of incoming) {
    const key = `${entry.kind}:${entry.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

function registerGhostCardsFromToolResult(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'tool_result' }>,
  media: readonly TranscriptToolMedia[],
  targetEntry?: TrackedToolStep,
): void {
  const extracted = extractToolResultGhostCards(ev);
  if (extracted.length === 0) return;
  const toolName = targetEntry?.mcpToolName ?? targetEntry?.rawToolName;
  const pluginMeta = resolveGhostCardPluginMeta(
    targetEntry?.rawToolName,
    targetEntry?.mcpToolName,
    targetEntry?.rawInput,
    state.pluginNames,
  );
  const inlineCards: Extract<TranscriptItem, { kind: 'ghost_card' }>[] = [];
  const nextRefs: typeof extracted = [];
  for (const ref of extracted) {
    const existing = state.cardById.get(ref.callId);
    if (existing) {
      if (media.length > 0 && sameGhostPluginOwner(existing, pluginMeta)) {
        existing.anchoredMedia = appendUniqueCardMedia(existing.anchoredMedia, media);
      }
      continue;
    }
    nextRefs.push(ref);
  }
  if (nextRefs.length === 0) return;
  const attachedIds = nextRefs.map((ref) => ref.callId);
  if (targetEntry) {
    targetEntry.step.ghostCardIds = targetEntry.step.ghostCardIds
      ? [...new Set([...targetEntry.step.ghostCardIds, ...attachedIds])]
      : attachedIds;
  }
  for (const ref of nextRefs) {
    const placement = ref.turnEnd ? 'turn-end' : 'inline';
    const item: Extract<TranscriptItem, { kind: 'ghost_card' }> = {
      kind: 'ghost_card',
      key: `ghost-card:${placement}:${ref.callId}:${ev.key}`,
      callId: ref.callId,
      placement,
      ...(ref.anchorOnly ? { anchorOnly: true } : {}),
      ...(ev.toolUseId ? { toolUseId: ev.toolUseId } : targetEntry?.step.toolUseId ? { toolUseId: targetEntry.step.toolUseId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(targetEntry?.rawInput !== undefined ? { rawInput: targetEntry.rawInput } : {}),
      ...(pluginMeta.pluginId ? { pluginId: pluginMeta.pluginId } : {}),
      ...(pluginMeta.pluginNamespace !== undefined ? { pluginNamespace: pluginMeta.pluginNamespace } : {}),
      ...(pluginMeta.pluginName ? { pluginName: pluginMeta.pluginName } : {}),
      ...(targetEntry ? { step: { ...targetEntry.step } } : {}),
      ...(media.length > 0 ? { fallbackMedia: media } : {}),
    };
    state.cardById.set(ref.callId, item);
    state.turnGhostCards.push(item);
    if (ref.turnEnd) {
      state.pendingTurnEndCards.push(item);
    } else {
      inlineCards.push(item);
    }
  }
  if (inlineCards.length > 0) {
    const groupBeforeFlush = state.currentGroup;
    flushGroup(state, { settle: false });
    if (
      groupBeforeFlush?.emittedItem &&
      groupBeforeFlush.steps.some(
        (step) =>
          step.outputText === undefined &&
          step.category !== 'thinking' &&
          !state.snapshotSteps.has(step),
      )
    ) {
      state.unsettledInlineGroups.push(groupBeforeFlush);
    }
    for (const card of inlineCards) {
      state.items.push(card);
    }
  }
}

function flushPendingToolResults(state: ActivityGroupBuilderState): void {
  if (state.pendingResultsByToolUseId.size === 0) return;
  const queued = [...state.pendingResultsByToolUseId.values()].flat();
  state.pendingResultsByToolUseId.clear();
  for (const ev of queued) {
    const cards = extractToolResultGhostCards(ev);
    const primaryCardId = cards[0]?.callId;
    const rawMedia = extractToolResultMedia(ev.rawResult, { allowLegacyTextFiles: true });
    const media = primaryCardId
      ? rawMedia.map((entry) => ({ ...entry, ghostCardId: primaryCardId }))
      : rawMedia;
    const orphanEntry = appendOrphanToolResult(state, ev, media);
    registerGhostCardsFromToolResult(state, ev, media, orphanEntry);
  }
}

function isToolCallTurnBoundary(ev: FlatEvent): boolean {
  return (
    (ev.kind === 'user' && ev.delivery !== 'steer') ||
    (ev.kind === 'system_card' && ev.isUserTurnBoundary === true) ||
    ev.kind === 'answer_reply' ||
    ev.kind === 'auto_resume'
  );
}

function handleToolResultEvent(
  state: ActivityGroupBuilderState,
  ev: Extract<FlatEvent, { kind: 'tool_result' }>,
): void {
  const pairedById = ev.toolUseId ? state.stepByToolUseId.get(ev.toolUseId) : undefined;
  if (
    (!pairedById || pairedById.turnIndex !== state.turnIndex) &&
    ev.toolUseId &&
    state.deferredToolUseIdsByTurn[state.turnIndex]?.has(ev.toolUseId)
  ) {
    const pending = state.pendingResultsByToolUseId.get(ev.toolUseId);
    if (pending) pending.push(ev);
    else state.pendingResultsByToolUseId.set(ev.toolUseId, [ev]);
    return;
  }
  const targetEntry =
    pairedById ??
    (state.lastToolStep &&
    (state.lastToolStep.step.outputText === undefined ||
      (state.lastToolStep.step.backgroundFailure && state.lastToolStep.step.outputText === ''))
      ? state.lastToolStep
      : undefined);
  const mismatchedToolUseId = Boolean(
    !pairedById && ev.toolUseId && targetEntry?.step.toolUseId && ev.toolUseId !== targetEntry.step.toolUseId,
  );
  const cardTargetEntry = mismatchedToolUseId ? undefined : targetEntry;
  const mediaToolName = cardTargetEntry?.mcpToolName ?? cardTargetEntry?.rawToolName;
  const hasCanonicalMcpTool = Boolean(cardTargetEntry?.mcpToolName);
  const commandStep = isCommandTool(cardTargetEntry?.rawToolName, cardTargetEntry?.mcpToolName);
  const codingOrShell =
    commandStep ||
    (!hasCanonicalMcpTool && isCodingOrShellTool(cardTargetEntry?.step, cardTargetEntry?.rawToolName));
  const rawMedia = commandStep
    ? commandStepImages(ev.rawResult, cardTargetEntry?.step.toolUseId)
    : codingOrShell && mediaToolName !== GENERATE_IMAGE_TOOL_NAME
      ? []
      : extractToolResultMedia(ev.rawResult, {
          allowLegacyTextFiles: !codingOrShell,
          toolName: mediaToolName,
        });
  const extractedCards = codingOrShell ? [] : extractToolResultGhostCards(ev);
  const primaryCardId = extractedCards[0]?.callId;
  const targetPluginMeta =
    primaryCardId && cardTargetEntry
      ? resolveGhostCardPluginMeta(
          cardTargetEntry.rawToolName,
          cardTargetEntry.mcpToolName,
          cardTargetEntry.rawInput,
          state.pluginNames,
        )
      : {};
  const existingPrimaryCard = primaryCardId ? state.cardById.get(primaryCardId) : undefined;
  const tagMediaCardId =
    primaryCardId &&
    (!existingPrimaryCard || sameGhostPluginOwner(existingPrimaryCard, targetPluginMeta))
      ? primaryCardId
      : undefined;
  const media = tagMediaCardId
    ? rawMedia.map((entry) => ({ ...entry, ghostCardId: tagMediaCardId }))
    : rawMedia;
  if (targetEntry) {
    if (
      (state.currentGroup && targetEntry.group === state.currentGroup) ||
      targetEntry.group.emittedItem
    ) {
      recordGroupTimestamp(targetEntry.group, ev.timestampMs, ev.clock ?? 'host', true);
    }
    targetEntry.step.outputText = ev.outputText;
    const failedImageId = failedImageDeliveryId(ev.rawResult);
    if (failedImageId) targetEntry.step.failedImageId = failedImageId;
    else delete targetEntry.step.failedImageId;
    targetEntry.step.isError =
      ev.isError ||
      resultSaysFailed(ev, targetEntry) ||
      targetEntry.step.backgroundFailure !== undefined;
    targetEntry.step.running = false;
    const startedTask =
      targetEntry.step.isError || (!pairedById && ev.toolUseId && targetEntry.step.toolUseId)
        ? null
        : startedTaskFromTool(targetEntry.mcpToolName ?? targetEntry.rawToolName, targetEntry.rawInput, [
            ev.rawResult,
            ev.outputText,
          ]);
    if (startedTask) targetEntry.step.startedTask = startedTask;
    else delete targetEntry.step.startedTask;
    appendGroupMedia(targetEntry.group, media);
    if (!codingOrShell) {
      registerGhostCardsFromToolResult(state, ev, media, cardTargetEntry);
    }
    return;
  }
  const orphanEntry = appendOrphanToolResult(state, ev, media);
  if (!codingOrShell) {
    registerGhostCardsFromToolResult(state, ev, media, orphanEntry);
  }
}

function applyFlatEvent(state: ActivityGroupBuilderState, ev: FlatEvent): void {
  switch (ev.kind) {
    case 'history_work':
      handleHistoryWorkEvent(state, ev);
      break;
    case 'user':
      if (ev.delivery !== 'steer') {
        flushPendingToolResults(state);
        flushGroup(state, { settle: true });
        flushPendingTurnEndCards(state);
        state.turnIndex += 1;
      } else {
        flushGroup(state, { settle: true, keepUnresolvedTools: state.inTurn });
      }
      state.lastToolStep = null;
      state.items.push({
        kind: 'user',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        ...(ev.delivery ? { delivery: ev.delivery } : {}),
        ...(ev.queuedBatchHeadClientId ? { queuedBatchHeadClientId: ev.queuedBatchHeadClientId } : {}),
        text: ev.text,
        ...(ev.images ? { images: ev.images } : {}),
        ...(ev.files ? { files: ev.files } : {}),
        ...(ev.automationOrigin ? { automationOrigin: ev.automationOrigin } : {}),
        ...(ev.sender ? { sender: ev.sender } : {}),
        ...(ev.sharedAuthor ? { sharedAuthor: ev.sharedAuthor } : {}),
        ...(ev.followUpEvent ? { followUpEvent: true } : {}),
        ...(ev.fallbackRoute ? { fallbackRoute: ev.fallbackRoute } : {}),
        ...(ev.hookSource ? { hookSource: ev.hookSource } : {}),
        ...(ev.ghostDirective ? { ghostDirective: ev.ghostDirective } : {}),
      });
      break;
    case 'assistant': {
      const keepUnresolvedTools = state.inTurn && ev.turnCompleted !== true;
      closeGroupAtEvent(state, ev, keepUnresolvedTools);
      demoteUnsettledInlineGroupsForProse(state, keepUnresolvedTools);
      if (ev.turnCompleted === true) {
        settleUnsettledProseGroups(state, false);
      }
      state.items.push({
        kind: 'assistant',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        text: ev.text,
        ...(ev.isLive ? { isLive: true } : {}),
        ...(ev.stateKey ? { stateKey: ev.stateKey } : {}),
        ...(ev.usage ? { usage: ev.usage } : {}),
        ...(ev.turnCompleted ? { turnCompleted: true } : {}),
        ...(ev.failedAttempt ? { failedAttempt: true } : {}),
      });
      break;
    }
    case 'mcp_app':
      closeGroupAtEvent(state, ev, state.inTurn);
      demoteUnsettledInlineGroupsForProse(state, state.inTurn);
      state.items.push({ kind: 'mcp_app', key: ev.key, ...(ev.clientId ? { clientId: ev.clientId } : {}), app: ev.app });
      break;
    case 'auto_resume':
      flushPendingToolResults(state);
      flushGroup(state, {
        settle: true,
        closingTimestampMs: ev.closingTimestampMs,
        closingClock: ev.closingClock,
      });
      flushPendingTurnEndCards(state);
      state.turnIndex += 1;
      state.lastToolStep = null;
      state.items.push({
        kind: 'auto_resume',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        ...(ev.pending ? { pending: true } : {}),
        info: ev.info,
      });
      break;
    case 'error':
      closeGroupAtEvent(state, ev);
      state.items.push({ kind: 'error', key: ev.key, text: ev.text, ...(ev.reason ? { reason: ev.reason } : {}) });
      break;
    case 'task_move':
      closeGroupAtEvent(state, ev, state.inTurn);
      demoteUnsettledInlineGroupsForProse(state, state.inTurn);
      state.items.push({ kind: 'task_move', key: ev.key, divider: ev.divider });
      break;
    case 'route_divider':
      handleRouteDividerEvent(state, ev);
      break;
    case 'answer_reply':
      flushPendingToolResults(state);
      flushGroup(state, { settle: true });
      flushPendingTurnEndCards(state);
      state.turnIndex += 1;
      state.lastToolStep = null;
      break;
    case 'ask_user':
      closeGroupAtEvent(state, ev, state.inTurn);
      demoteUnsettledInlineGroupsForProse(state, state.inTurn);
      state.items.push({
        kind: 'ask_user',
        key: ev.key,
        ...(ev.requestId ? { requestId: ev.requestId } : {}),
        ...(ev.answerClientId ? { answerClientId: ev.answerClientId } : {}),
        ...(ev.answerText ? { answerText: ev.answerText } : {}),
        ...(ev.images ? { images: ev.images } : {}),
        classification: ev.classification,
      });
      break;
    case 'plan_review':
      closeGroupAtEvent(state, ev, state.inTurn);
      demoteUnsettledInlineGroupsForProse(state, state.inTurn);
      state.items.push({
        kind: 'plan_review',
        key: ev.key,
        ...(ev.requestId ? { requestId: ev.requestId } : {}),
        status: ev.status,
        plan: ev.plan,
        ...(ev.planFilePath ? { planFilePath: ev.planFilePath } : {}),
        ...(ev.feedback ? { feedback: ev.feedback } : {}),
      });
      break;
    case 'input_handoff_record':
      closeGroupAtEvent(state, ev, state.inTurn);
      demoteUnsettledInlineGroupsForProse(state, state.inTurn);
      state.items.push({
        kind: 'input_handoff_record',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        record: ev.record,
      });
      break;
    case 'system_card':
      if (ev.isUserTurnBoundary) {
        flushPendingToolResults(state);
        flushGroup(state, { settle: true });
        flushPendingTurnEndCards(state);
        state.turnIndex += 1;
        state.lastToolStep = null;
      } else {
        closeGroupAtEvent(state, ev, state.inTurn);
        demoteUnsettledInlineGroupsForProse(state, state.inTurn);
      }
      state.items.push({
        kind: 'system_card',
        key: ev.key,
        ...(ev.clientId ? { clientId: ev.clientId } : {}),
        ...(ev.timestampMs !== undefined ? { createdAtMs: ev.timestampMs } : {}),
        ...(ev.delivery ? { delivery: ev.delivery } : {}),
        ...(ev.queuedBatchHeadClientId ? { queuedBatchHeadClientId: ev.queuedBatchHeadClientId } : {}),
        ...(ev.isUserTurnBoundary ? { isUserTurnBoundary: true } : {}),
        card: ev.card,
      });
      break;
    case 'thinking':
      handleThinkingEvent(state, ev);
      break;
    case 'tool_use':
      handleToolUseEvent(state, ev);
      break;
    case 'tool_result':
      handleToolResultEvent(state, ev);
      break;
  }
}

function markTrailingGroupRunning(
  group: PendingActivityGroup,
  snapshotSteps?: WeakSet<ActivityStep>,
): void {
  group.running = true;
  const last = group.steps[group.steps.length - 1];
  if (last && last.category === 'thinking') {
    last.running = true;
    last.verb = 'Thinking';
    last.verbKey = 'thinking';
  }
  for (const step of group.steps) {
    if (step.category !== 'thinking' && !snapshotSteps?.has(step) && step.outputText === undefined) {
      step.running = true;
    }
  }
}

function appendAssistantRenderedMediaUrls(
  card: Extract<TranscriptItem, { kind: 'ghost_card' }>,
  urls: Iterable<string>,
): void {
  const merged = new Set(card.assistantRenderedMediaUrls ?? []);
  let changed = false;
  for (const url of urls) {
    if (!merged.has(url)) {
      merged.add(url);
      changed = true;
    }
  }
  if (changed) {
    card.assistantRenderedMediaUrls = [...merged].sort();
  }
}

function mayContainManagedMediaUrl(text: string): boolean {
  return (
    text.includes('cindy-media://') ||
    text.includes('xdt-image://') ||
    text.includes('xdt-video://') ||
    text.includes('xdt-audio://') ||
    text.includes('xdt-file://')
  );
}

function recordReplyMediaForDetails(items: readonly TranscriptItem[]): boolean {
  let deferred: Extract<TranscriptItem, { kind: 'activity' }>[] = [];
  for (const item of items) {
    if (
      (item.kind === 'user' && item.delivery !== 'steer') ||
      item.kind === 'auto_resume' ||
      (item.kind === 'system_card' && item.isUserTurnBoundary)
    ) {
      deferred = [];
    } else if (item.kind === 'activity') {
      if (item.deferredWork) deferred.push(item);
    } else if (
      item.kind === 'assistant' &&
      !item.failedAttempt &&
      deferred.length > 0 &&
      mayContainManagedMediaUrl(item.text)
    ) {
      const urls = extractAssistantRenderedMediaUrls(item.text, {
        streamKey: item.key,
        streaming: Boolean(item.isLive),
      });
      if (urls.size === 0) continue;
      for (const activity of deferred) {
        activity.replyMediaUrls = [...new Set([...(activity.replyMediaUrls ?? []), ...urls])];
      }
    }
  }
  return deferred.length > 0;
}

function deduplicateRenderedAssistantMedia(items: TranscriptItem[]): void {
  for (let i = 1; i < items.length; i += 1) {
    const next = items[i]!;
    if (next.kind !== 'assistant' || next.failedAttempt) continue;
    let hasCandidateCard = false;
    let hasMatchingPrecedingMedia = false;
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = items[j]!;
      if (prev.kind === 'ghost_card') {
        hasCandidateCard = true;
        if (prev.anchoredMedia?.some((entry) => next.text.includes(entry.url))) {
          hasMatchingPrecedingMedia = true;
        }
        continue;
      }
      if (prev.kind !== 'activity') break;
      if (!hasCandidateCard && prev.steps.some((step) => Boolean(step.ghostCardIds?.length))) {
        hasCandidateCard = true;
      }
      if (!hasMatchingPrecedingMedia && prev.media?.some((entry) => next.text.includes(entry.url))) {
        hasMatchingPrecedingMedia = true;
      }
    }
    if (!hasMatchingPrecedingMedia && !(hasCandidateCard && mayContainManagedMediaUrl(next.text))) {
      continue;
    }
    const renderedUrls = extractAssistantRenderedMediaUrls(next.text, {
      streamKey: next.key,
      streaming: Boolean(next.isLive),
    });
    if (renderedUrls.size === 0) continue;
    const affectedCardIds = new Set<string>();
    for (let j = i - 1; j >= 0; j -= 1) {
      const prev = items[j]!;
      if (prev.kind === 'ghost_card') {
        affectedCardIds.add(prev.callId);
        if (prev.anchoredMedia?.length) {
          const filteredAnchored = prev.anchoredMedia.filter(
            (entry) => !renderedUrls.has(entry.url),
          );
          if (filteredAnchored.length !== prev.anchoredMedia.length) {
            next.carriesToolMedia = true;
            if (filteredAnchored.length > 0) {
              prev.anchoredMedia = filteredAnchored;
            } else {
              delete prev.anchoredMedia;
            }
          }
        }
        continue;
      }
      if (prev.kind !== 'activity') break;
      for (const step of prev.steps) {
        if (step.ghostCardIds) {
          for (const id of step.ghostCardIds) affectedCardIds.add(id);
        }
      }
      if (!prev.media?.length) continue;
      const filtered: TranscriptToolMedia[] = [];
      for (const entry of prev.media) {
        if (renderedUrls.has(entry.url)) {
          if (entry.ghostCardId) affectedCardIds.add(entry.ghostCardId);
        } else {
          filtered.push(entry);
        }
      }
      if (filtered.length === prev.media.length) continue;
      next.carriesToolMedia = true;
      if (filtered.length > 0) {
        prev.media = filtered;
      } else {
        delete prev.media;
      }
    }
    const managedRenderedUrls = [...renderedUrls].filter(
      (url) =>
        Boolean(managedToolMediaKind(url)) ||
        url.startsWith('cindy-media://') ||
        url.startsWith('xdt-file://'),
    );
    if (affectedCardIds.size > 0 && managedRenderedUrls.length > 0) {
      let matchedCard = false;
      for (const item of items) {
        if (item.kind !== 'ghost_card' || !affectedCardIds.has(item.callId)) continue;
        matchedCard = true;
        appendAssistantRenderedMediaUrls(item, managedRenderedUrls);
        if (item.anchoredMedia?.length) {
          const filteredAnchored = item.anchoredMedia.filter(
            (entry) => !renderedUrls.has(entry.url),
          );
          if (filteredAnchored.length > 0) {
            item.anchoredMedia = filteredAnchored;
          } else {
            delete item.anchoredMedia;
          }
        }
      }
      if (matchedCard) {
        next.carriesToolMedia = true;
      }
    }
  }
}

interface PersistedTranscriptCache {
  length: number;
  first: RawMessage | undefined;
  last: RawMessage | undefined;
  inTurn: boolean;
  pendingInteractionIds: ReadonlySet<string> | undefined;
  pluginNames: PluginNames | undefined;
  autoResumePending: AutoResumeCardInfo | null | undefined;
  sessionId: string | undefined;
  assistantIds: ReadonlySet<string>;
  openGroup: boolean;
  trailingActivityHasMedia: boolean;
  trailingTurnEndCard: boolean;
  trailingTurnHasDeferredWork: boolean;
  items: readonly TranscriptItem[];
}

const persistedTranscriptCache = new WeakMap<readonly RawMessage[], PersistedTranscriptCache>();

function appendPendingAutoResume(
  flat: FlatEvent[],
  autoResumePending: AutoResumeCardInfo | null | undefined,
): void {
  if (!autoResumePending) return;
  const last = flat[flat.length - 1];
  if (last?.kind === 'auto_resume' && !last.pending && isSamePendingAutoResumeAttempt(last.info, autoResumePending)) {
    flat[flat.length - 1] = {
      ...last,
      pending: true,
      info: {
        ...cloneAutoResumeInfo(autoResumePending),
        ...cloneAutoResumeInfo(last.info),
      },
    };
    return;
  }
  flat.push({
    kind: 'auto_resume',
    key: 'auto-resume-pending',
    pending: true,
    info: cloneAutoResumeInfo(autoResumePending),
  });
}

function buildItemsFromFlat(
  flat: readonly FlatEvent[],
  inTurn: boolean,
  knownPluginNames?: PluginNames,
): {
  items: TranscriptItem[];
  openGroup: boolean;
  trailingActivityHasMedia: boolean;
  trailingTurnEndCard: boolean;
  trailingTurnHasDeferredWork: boolean;
} {
  const pluginNames = collectPluginNames(flat, knownPluginNames);
  const pluginNamesByWork = applyPluginNames(flat, pluginNames, knownPluginNames);

  const foldedFlat = foldAutoResumedErrors(flat);
  const deferredToolUseIdsByTurn: Set<string>[] = [new Set()];
  for (const ev of foldedFlat) {
    if (isToolCallTurnBoundary(ev)) {
      deferredToolUseIdsByTurn.push(new Set());
    } else if (ev.kind === 'tool_use' && ev.step.toolUseId) {
      deferredToolUseIdsByTurn[deferredToolUseIdsByTurn.length - 1]!.add(ev.step.toolUseId);
    }
  }

  const state: ActivityGroupBuilderState = {
    items: [],
    stepByToolUseId: new Map(),
    deferredToolUseIdsByTurn,
    turnIndex: 0,
    pendingResultsByToolUseId: new Map(),
    currentGroup: null,
    lastToolStep: null,
    inTurn,
    pluginNames,
    pluginNamesByWork,
    cardById: new Map(),
    turnGhostCards: [],
    pendingTurnEndCards: [],
    unsettledInlineGroups: [],
    unsettledProseGroups: [],
    ephemeralSteps: new WeakSet(),
    snapshotSteps: new WeakSet(),
  };
  for (const ev of foldedFlat) {
    applyFlatEvent(state, ev);
  }
  flushPendingToolResults(state);
  const openGroup = state.currentGroup !== null;
  if (state.currentGroup && inTurn) {
    if (
      !state.currentGroup.running &&
      state.currentGroup.deferredWork?.summary.hasRunningTools &&
      !state.currentGroup.deferredWork.summary.isStreaming
    ) {
      state.currentGroup.hasRunningTools = true;
    } else {
      markTrailingGroupRunning(state.currentGroup, state.snapshotSteps);
    }
  }
  flushGroup(state);
  settleUnsettledInlineGroups(state, inTurn);
  settleUnsettledProseGroups(state, inTurn);
  flushPendingTurnEndCards(state);
  if (state.cardById.size > 1) {
    const allExplicitCardIds = [...state.cardById.keys()];
    for (const card of state.cardById.values()) {
      const prefix = `${card.callId}::sp`;
      const anchoredChildren = allExplicitCardIds.filter((id) => id.startsWith(prefix));
      if (anchoredChildren.length > 0) {
        card.anchoredCallIds = anchoredChildren;
      }
    }
  }
  deduplicateRenderedAssistantMedia(state.items);
  const trailingTurnHasDeferredWork = recordReplyMediaForDetails(state.items);
  const lastItem = state.items[state.items.length - 1];
  let trailingActivityHasMedia = false;
  for (let j = state.items.length - 1; j >= 0; j -= 1) {
    const item = state.items[j]!;
    if (item.kind === 'ghost_card') {
      trailingActivityHasMedia = true;
      break;
    }
    if (item.kind !== 'activity') break;
    if (item.media?.length) {
      trailingActivityHasMedia = true;
      break;
    }
  }
  const trailingTurnEndCard = lastItem?.kind === 'ghost_card' && lastItem.placement === 'turn-end';
  return {
    items: state.items,
    openGroup,
    trailingActivityHasMedia,
    trailingTurnEndCard,
    trailingTurnHasDeferredWork,
  };
}

function getPersistedTranscript(
  messages: readonly RawMessage[],
  inTurn: boolean,
  pendingInteractionIds: ReadonlySet<string> | undefined,
  pluginNames: PluginNames | undefined,
  autoResumePending: AutoResumeCardInfo | null | undefined,
  sessionId: string | undefined,
): PersistedTranscriptCache {
  const cached = persistedTranscriptCache.get(messages);
  if (
    cached &&
    cached.length === messages.length &&
    cached.first === messages[0] &&
    cached.last === messages[messages.length - 1] &&
    cached.inTurn === inTurn &&
    cached.pendingInteractionIds === pendingInteractionIds &&
    cached.pluginNames === pluginNames &&
    cached.sessionId === sessionId &&
    sameOptionalAutoResumeInfo(cached.autoResumePending, autoResumePending)
  ) {
    return cached;
  }
  const { flat, index } = flattenPersistedMessages(messages, pendingInteractionIds, sessionId);
  appendPendingAutoResume(flat, autoResumePending);
  const built = buildItemsFromFlat(flat, inTurn, pluginNames);
  const entry: PersistedTranscriptCache = {
    length: messages.length,
    first: messages[0],
    last: messages[messages.length - 1],
    inTurn,
    pendingInteractionIds,
    pluginNames,
    autoResumePending: autoResumePending ? cloneAutoResumeInfo(autoResumePending) : autoResumePending,
    sessionId,
    assistantIds: new Set(index.assistantById.keys()),
    openGroup: built.openGroup,
    trailingActivityHasMedia: built.trailingActivityHasMedia,
    trailingTurnEndCard: built.trailingTurnEndCard,
    trailingTurnHasDeferredWork: built.trailingTurnHasDeferredWork,
    items: built.items,
  };
  persistedTranscriptCache.set(messages, entry);
  return entry;
}

function resolveSingleTailLiveAssistant(
  streaming: LiveStreamingInput,
): { ok: false } | { ok: true; persistId?: string; item: Extract<TranscriptItem, { kind: 'assistant' }> | null } {
  if (streaming.timeline && streaming.timeline.length > 0) {
    let item: Extract<TranscriptItem, { kind: 'assistant' }> | null = null;
    let persistId: string | undefined;
    for (const entry of streaming.timeline) {
      if (entry.kind === 'thinking') {
        if (entry.text.trim()) return { ok: false };
        continue;
      }
      if (entry.kind === 'tool_use') return { ok: false };
      if (entry.reconciled) return { ok: false };
      if (!entry.text.trim()) continue;
      if (item !== null) return { ok: false };
      const atMs = typeof entry.atMs === 'number' && Number.isFinite(entry.atMs) ? entry.atMs : undefined;
      persistId = entry.persistId ?? undefined;
      item = {
        kind: 'assistant',
        key: entry.key,
        text: entry.text,
        isLive: true,
        ...(entry.persistId ? { stateKey: entry.persistId } : {}),
        ...(atMs !== undefined ? { createdAtMs: atMs } : {}),
      };
    }
    return { ok: true, persistId, item };
  }
  if (streaming.thinking.trim() || streaming.tools.length > 0) return { ok: false };
  if (!streaming.text.trim()) return { ok: true, item: null };
  const atMs =
    typeof streaming.textStartedAtMs === 'number' && Number.isFinite(streaming.textStartedAtMs)
      ? streaming.textStartedAtMs
      : undefined;
  const persistId = streaming.persistId ?? undefined;
  return {
    ok: true,
    persistId,
    item: {
      kind: 'assistant',
      key: 'live-text',
      text: streaming.text,
      isLive: true,
      ...(persistId ? { stateKey: persistId } : {}),
      ...(atMs !== undefined ? { createdAtMs: atMs } : {}),
    },
  };
}

export function buildTranscriptItems(
  messages: readonly RawMessage[],
  streaming?: LiveStreamingInput | null,
  inTurn = false,
  options?: BuildTranscriptOptions,
): TranscriptItem[] {
  if (!streaming) {
    return getPersistedTranscript(
      messages,
      inTurn,
      options?.pendingInteractionIds,
      options?.pluginNames,
      options?.autoResumePending,
      options?.sessionId,
    ).items.slice();
  }
  const tail = resolveSingleTailLiveAssistant(streaming);
  if (tail.ok && (!options?.autoResumePending || !tail.item)) {
    const persisted = getPersistedTranscript(
      messages,
      inTurn,
      options?.pendingInteractionIds,
      options?.pluginNames,
      options?.autoResumePending,
      options?.sessionId,
    );
    if (
      !persisted.openGroup &&
      !persisted.trailingTurnEndCard &&
      (!tail.persistId || !persisted.assistantIds.has(tail.persistId))
    ) {
      if (!tail.item) return persisted.items.slice();
      const liveReplyMayRepeatDetails =
        persisted.trailingTurnHasDeferredWork && mayContainManagedMediaUrl(tail.item.text);
      if (!persisted.trailingActivityHasMedia && !liveReplyMayRepeatDetails) return [...persisted.items, tail.item];
    }
  }
  const { flat, index } = flattenPersistedMessages(
    messages,
    options?.pendingInteractionIds,
    options?.sessionId,
  );
  mergeStreamingIntoFlat(flat, index, streaming, inTurn);
  appendPendingAutoResume(flat, options?.autoResumePending);
  return buildItemsFromFlat(flat, inTurn, options?.pluginNames).items;
}

export function buildActivityStepsFromWorkMessages(
  messages: readonly RawMessage[],
  pluginNames?: PluginNames,
  opts?: { keepUnsettledRunning?: boolean },
): { steps: ActivityStep[]; media: TranscriptToolMedia[] } {
  if (messages.length === 0) return { steps: [], media: [] };
  const built = buildTranscriptItems(
    messages,
    null,
    Boolean(opts?.keepUnsettledRunning),
    pluginNames ? { pluginNames } : undefined,
  );
  const steps: ActivityStep[] = [];
  const media: TranscriptToolMedia[] = [];
  const mediaKeys = new Set<string>();
  for (const item of built) {
    if (item.kind === 'activity') {
      steps.push(...item.steps);
      if (item.media) {
        for (const m of item.media) {
          const key = `${m.kind}:${m.url}`;
          if (!mediaKeys.has(key)) {
            mediaKeys.add(key);
            media.push(m);
          }
        }
      }
    } else if (item.kind === 'assistant' && item.text.trim()) {
      const trimmed = item.text.trim();
      steps.push({
        id: `work-prose-${item.key}`,
        category: 'thinking',
        verb: item.failedAttempt ? 'Failed attempt' : 'Thought',
        verbKey: item.failedAttempt ? 'failedAttempt' : 'thought',
        target: collapseSingleLine(trimmed).slice(0, 160),
        monoTarget: false,
        outputText: trimmed,
      });
    }
  }
  return { steps, media };
}
