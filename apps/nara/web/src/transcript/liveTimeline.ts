import { isLiveToolCoveredByWorkLines } from '../historyView';
import type { RawMessage } from '../types';
import { describeToolCall } from './activitySummary';
import { parseContent } from './contentParsing';
import { adoptLivePluginCall, isSavedPluginCall } from './flatten';
import type {
  ActivityStep,
  FlatEvent,
  LiveStreamingEntry,
  LiveStreamingInput,
  LiveStreamingTool,
} from './types';

type AssistantFlatEvent = Extract<FlatEvent, { kind: 'assistant' }>;
type ToolUseFlatEvent = Extract<FlatEvent, { kind: 'tool_use' }>;
type ThinkingFlatEvent = Extract<FlatEvent, { kind: 'thinking' }>;
type HistoryWorkFlatEvent = Extract<FlatEvent, { kind: 'history_work' }>;
type ActivityAnchorEvent = ThinkingFlatEvent | ToolUseFlatEvent;

type ResolvedTimelineSlot =
  | { kind: 'matched_activity'; anchor: ActivityAnchorEvent }
  | { kind: 'matched_text'; anchor: AssistantFlatEvent }
  | { kind: 'insert'; event: FlatEvent };

export interface PersistedTurnIndex {
  assistantById: Map<string, AssistantFlatEvent>;
  toolByIdSinceUser: Map<string, ToolUseFlatEvent>;
  toolsBySigSinceUser: Map<string, ToolUseFlatEvent[]>;
  thinkingByIdSinceUser: Map<string, ThinkingFlatEvent>;
}

export function createPersistedTurnIndex(): PersistedTurnIndex {
  return {
    assistantById: new Map(),
    toolByIdSinceUser: new Map(),
    toolsBySigSinceUser: new Map(),
    thinkingByIdSinceUser: new Map(),
  };
}

function toolSignature(step: Pick<ActivityStep, 'category' | 'verb' | 'target'>): string {
  return `${step.category}\0${step.verb}\0${step.target}`;
}

export function clearPersistedTurnSinceUser(index: PersistedTurnIndex): void {
  index.toolByIdSinceUser.clear();
  index.toolsBySigSinceUser.clear();
  index.thinkingByIdSinceUser.clear();
}

export function clearPersistedTurnSignaturesSinceUser(index: PersistedTurnIndex): void {
  index.toolsBySigSinceUser.clear();
}

export function indexPersistedAssistant(index: PersistedTurnIndex, msg: RawMessage, ev: AssistantFlatEvent): void {
  if (typeof msg.id === 'string' && msg.id) index.assistantById.set(msg.id, ev);
  if (typeof msg.clientId === 'string' && msg.clientId) index.assistantById.set(msg.clientId, ev);
}

export function indexPersistedToolUse(index: PersistedTurnIndex, ev: ToolUseFlatEvent): void {
  if (ev.step.toolUseId) {
    index.toolByIdSinceUser.set(ev.step.toolUseId, ev);
  }
  const sig = toolSignature(ev.step);
  const list = index.toolsBySigSinceUser.get(sig);
  if (list) list.push(ev);
  else index.toolsBySigSinceUser.set(sig, [ev]);
}

export function indexPersistedThinking(index: PersistedTurnIndex, msg: RawMessage, ev: ThinkingFlatEvent): void {
  if (typeof msg.id === 'string' && msg.id) index.thinkingByIdSinceUser.set(msg.id, ev);
  if (typeof msg.clientId === 'string' && msg.clientId) index.thinkingByIdSinceUser.set(msg.clientId, ev);
}

function attachLocalAtMs(ev: ThinkingFlatEvent | ToolUseFlatEvent | HistoryWorkFlatEvent, atMs?: number): void {
  if (atMs === undefined || !Number.isFinite(atMs)) return;
  ev.localAtMs = ev.localAtMs === undefined ? atMs : Math.min(ev.localAtMs, atMs);
}

function readFiniteTimestamp(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function syncChangedFiles(persisted: ActivityStep, source: ActivityStep): void {
  if (source.changedFiles?.length) persisted.changedFiles = source.changedFiles;
  else delete persisted.changedFiles;
}

function syncToolInput(persisted: ActivityStep, source: ActivityStep): void {
  if (source.toolInput !== undefined) persisted.toolInput = source.toolInput;
  else delete persisted.toolInput;
}

function applyStepClassification(persisted: ActivityStep, source: ActivityStep): void {
  persisted.category = source.category;
  persisted.verb = source.verb;
  persisted.verbKey = source.verbKey;
  persisted.monoTarget = source.monoTarget;
  if (source.target) persisted.target = source.target;
  persisted.filePath = source.filePath;
  syncChangedFiles(persisted, source);
  syncToolInput(persisted, source);
}

function fallbackAcpKindForCategory(category: ActivityStep['category']): string | undefined {
  switch (category) {
    case 'command':
      return 'execute';
    case 'edit':
      return 'edit';
    case 'read':
      return 'read';
    case 'search':
      return 'search';
    default:
      return undefined;
  }
}

function mergeToolClassification(
  matched: ToolUseFlatEvent,
  live: ActivityStep,
  liveTool: LiveStreamingTool,
  liveRawInput: unknown,
  liveUpdated = false,
): void {
  const persisted = matched.step;
  const canAdoptLiveInput = liveUpdated || !persisted.inputText;
  const canAdoptLiveAcpKind = Boolean(liveTool.acpKind) && (liveUpdated || !matched.acpKind);
  const hasLiveInput =
    Boolean(live.inputText) || (typeof liveRawInput === 'string' && liveRawInput.trim().length > 0);
  const adoptInput = canAdoptLiveInput && hasLiveInput;
  const shouldReclassify =
    live.category !== 'other' &&
    (liveUpdated || !matched.acpKind) &&
    (persisted.category === 'other' ||
      (canAdoptLiveAcpKind &&
        persisted.category !== live.category &&
        (liveUpdated || persisted.category === 'command')));
  const adoptSameCategoryAcpKind =
    canAdoptLiveAcpKind &&
    persisted.category === live.category &&
    liveTool.acpKind !== matched.acpKind;

  const persistedName = matched.rawToolName?.trim() ?? '';
  const persistedIsPlaceholder = !persistedName || persistedName.toLowerCase() === 'tool';
  const liveName = liveTool.name.trim();
  const liveHasSpecificName = Boolean(liveName) && liveName.toLowerCase() !== 'tool';
  const shouldAdoptLiveName =
    liveHasSpecificName &&
    (persistedIsPlaceholder ||
      (canAdoptLiveInput && (persisted.category === live.category || shouldReclassify)));
  const adoptNewLiveName = shouldAdoptLiveName && liveTool.name !== matched.rawToolName;

  if (!adoptInput && !shouldReclassify && !adoptSameCategoryAcpKind && !adoptNewLiveName) return;

  const effectiveToolName = shouldAdoptLiveName
    ? liveTool.name
    : (matched.rawToolName ?? liveTool.name);
  const adoptAcpKind =
    canAdoptLiveAcpKind && (shouldReclassify || persisted.category === live.category);

  const rebuilt = describeToolCall({
    id: persisted.id,
    toolName: effectiveToolName,
    input: adoptInput ? liveRawInput : matched.rawInput,
    acpKind: adoptAcpKind
      ? liveTool.acpKind
      : shouldReclassify
        ? fallbackAcpKindForCategory(live.category)
        : matched.acpKind,
    toolUseId: persisted.toolUseId,
    running: persisted.running,
    mcpToolName: matched.mcpToolName,
  });

  if (
    adoptInput &&
    rebuilt.inputText === undefined &&
    !shouldReclassify &&
    !adoptSameCategoryAcpKind &&
    !adoptNewLiveName
  ) {
    return;
  }
  if (adoptAcpKind) matched.acpKind = liveTool.acpKind;
  if (adoptInput && rebuilt.inputText !== undefined) matched.rawInput = liveRawInput;
  if (shouldAdoptLiveName) {
    matched.rawToolName = liveTool.name;
  }

  applyStepClassification(persisted, rebuilt);
  if (rebuilt.inputText !== undefined) persisted.inputText = rebuilt.inputText;
}

function reconcileLiveTool(
  index: PersistedTurnIndex,
  step: ActivityStep,
  tool: LiveStreamingTool,
  liveRawInput: unknown,
  liveUpdated = false,
): ToolUseFlatEvent | null {
  let matched: ToolUseFlatEvent | null = null;
  if (step.toolUseId) {
    matched = index.toolByIdSinceUser.get(step.toolUseId) ?? null;
    if (!matched) return null;
    const persistedSig = toolSignature(matched.step);
    const list = index.toolsBySigSinceUser.get(persistedSig);
    if (list) {
      const idx = list.indexOf(matched);
      if (idx >= 0) list.splice(idx, 1);
    }
  } else {
    const sig = toolSignature(step);
    const list = index.toolsBySigSinceUser.get(sig);
    matched = list && list.length > 0 ? list.shift()! : null;
  }
  if (!matched) return null;
  const adoptedPlugin = adoptLivePluginCall(matched, step, tool, liveRawInput, liveUpdated);
  if (!adoptedPlugin && !isSavedPluginCall(matched)) {
    mergeToolClassification(matched, step, tool, liveRawInput, liveUpdated);
  }
  return matched;
}

function findTrailingFoldedLiveWork(flat: readonly FlatEvent[], inTurn: boolean): HistoryWorkFlatEvent | null {
  const lastFlatEvent = flat[flat.length - 1];
  return inTurn &&
    lastFlatEvent?.kind === 'history_work' &&
    lastFlatEvent.summary.isStreaming &&
    Array.isArray(lastFlatEvent.summary.lines) &&
    lastFlatEvent.summary.lines.length > 0
    ? lastFlatEvent
    : null;
}

function resolveTimelineSlots(
  index: PersistedTurnIndex,
  timeline: readonly LiveStreamingEntry[],
  trailingFoldedLiveWork: HistoryWorkFlatEvent | null,
): ResolvedTimelineSlot[] {
  const resolvedSlots: ResolvedTimelineSlot[] = [];
  let suppressLiveActivityForFoldedWork = Boolean(trailingFoldedLiveWork);

  for (const entry of timeline) {
    const atMs = readFiniteTimestamp(entry.atMs);
    if (entry.kind === 'thinking') {
      if (!entry.text.trim()) continue;
      const matchedThinking = entry.blockId ? index.thinkingByIdSinceUser.get(entry.blockId) : undefined;
      if (matchedThinking) {
        attachLocalAtMs(matchedThinking, atMs);
        resolvedSlots.push({ kind: 'matched_activity', anchor: matchedThinking });
        continue;
      }
      if (suppressLiveActivityForFoldedWork && trailingFoldedLiveWork) {
        attachLocalAtMs(trailingFoldedLiveWork, atMs);
        continue;
      }
      resolvedSlots.push({
        kind: 'insert',
        event: {
          kind: 'thinking',
          key: entry.key,
          text: entry.text,
          running: false,
          ...(atMs !== undefined ? { timestampMs: atMs, clock: 'local' as const } : {}),
        },
      });
    } else if (entry.kind === 'tool_use') {
      const parsedInput =
        entry.tool.input !== undefined ? entry.tool.input : parseContent(entry.tool.detail ?? null);
      const step = describeToolCall({
        id: entry.key,
        toolName: entry.tool.name,
        input: parsedInput,
        acpKind: entry.tool.acpKind,
        toolUseId: entry.tool.toolUseId,
        running: false,
        mcpToolName: entry.tool.mcpToolName,
      });
      const matchedTool = reconcileLiveTool(
        index,
        step,
        entry.tool,
        parsedInput,
        Boolean(entry.updatedLive),
      );
      if (matchedTool) {
        attachLocalAtMs(matchedTool, atMs);
        resolvedSlots.push({ kind: 'matched_activity', anchor: matchedTool });
        continue;
      }
      if (
        suppressLiveActivityForFoldedWork &&
        trailingFoldedLiveWork &&
        isLiveToolCoveredByWorkLines(entry.tool.name, step.target, trailingFoldedLiveWork.summary)
      ) {
        attachLocalAtMs(trailingFoldedLiveWork, atMs);
        continue;
      }
      resolvedSlots.push({
        kind: 'insert',
        event: {
          kind: 'tool_use',
          key: entry.key,
          step,
          rawToolName: entry.tool.name,
          rawInput: parsedInput,
          ephemeralLive: true,
          ...(entry.tool.name === 'update_plan' ? { snapshotOnly: true as const } : {}),
          ...(entry.tool.mcpToolName ? { mcpToolName: entry.tool.mcpToolName } : {}),
          ...(atMs !== undefined ? { timestampMs: atMs, clock: 'local' as const } : {}),
        },
      });
    } else if (entry.kind === 'text') {
      const matchedAssistant = entry.persistId ? index.assistantById.get(entry.persistId) : undefined;
      if (entry.reconciled) {
        if (matchedAssistant) {
          resolvedSlots.push({ kind: 'matched_text', anchor: matchedAssistant });
        }
        continue;
      }
      if (!entry.text.trim()) continue;
      if (matchedAssistant) {
        if (matchedAssistant.text !== entry.text) {
          matchedAssistant.text = entry.text;
        }
        resolvedSlots.push({ kind: 'matched_text', anchor: matchedAssistant });
        continue;
      }
      suppressLiveActivityForFoldedWork = false;
      resolvedSlots.push({
        kind: 'insert',
        event: {
          kind: 'assistant',
          key: entry.key,
          text: entry.text,
          isLive: true,
          ...(entry.persistId ? { stateKey: entry.persistId } : {}),
          ...(atMs !== undefined ? { timestampMs: atMs, clock: 'local' as const } : {}),
        },
      });
    }
  }

  return resolvedSlots;
}

function computeTimelineInsertAnchors(
  flat: FlatEvent[],
  resolvedSlots: readonly ResolvedTimelineSlot[],
): Array<FlatEvent | null> {
  let nextAnyAnchor: FlatEvent | null = null;
  let nextActivityAnchor: ActivityAnchorEvent | null = null;
  const nextAnchors: Array<FlatEvent | null> = new Array(resolvedSlots.length).fill(null);

  for (let i = resolvedSlots.length - 1; i >= 0; i -= 1) {
    const slot = resolvedSlots[i]!;
    if (slot.kind === 'matched_activity') {
      if (
        slot.anchor.kind === 'thinking' &&
        nextActivityAnchor &&
        nextActivityAnchor.kind === 'tool_use' &&
        slot.anchor.timestampMs !== undefined &&
        nextActivityAnchor.timestampMs !== undefined &&
        slot.anchor.timestampMs <= nextActivityAnchor.timestampMs
      ) {
        const thIdx = flat.indexOf(slot.anchor);
        const toolIdx = flat.indexOf(nextActivityAnchor);
        if (thIdx > toolIdx && toolIdx >= 0) {
          flat.splice(thIdx, 1);
          flat.splice(toolIdx, 0, slot.anchor);
        }
      }
      nextActivityAnchor = slot.anchor;
      nextAnyAnchor = slot.anchor;
    } else if (slot.kind === 'matched_text') {
      nextActivityAnchor = null;
      nextAnyAnchor = slot.anchor;
    } else if (slot.event.kind === 'thinking' || slot.event.kind === 'tool_use') {
      nextAnchors[i] = nextAnyAnchor;
    } else {
      nextAnchors[i] = nextActivityAnchor;
    }
  }

  return nextAnchors;
}

function mergeTimelineStreaming(
  flat: FlatEvent[],
  index: PersistedTurnIndex,
  timeline: readonly LiveStreamingEntry[],
  trailingFoldedLiveWork: HistoryWorkFlatEvent | null,
): void {
  const resolvedSlots = resolveTimelineSlots(index, timeline, trailingFoldedLiveWork);
  const nextAnchors = computeTimelineInsertAnchors(flat, resolvedSlots);
  for (let i = 0; i < resolvedSlots.length; i += 1) {
    const slot = resolvedSlots[i]!;
    if (slot.kind !== 'insert') continue;
    const anchor = nextAnchors[i];
    if (anchor) {
      const anchorIdx = flat.indexOf(anchor);
      if (anchorIdx >= 0) {
        flat.splice(anchorIdx, 0, slot.event);
        continue;
      }
    }
    flat.push(slot.event);
  }
}

function appendLegacyStreaming(
  flat: FlatEvent[],
  index: PersistedTurnIndex,
  streaming: LiveStreamingInput,
  trailingFoldedLiveWork: HistoryWorkFlatEvent | null,
): void {
  const hasLiveText = Boolean(streaming.text.trim());
  const liveTs = readFiniteTimestamp(streaming.startedAtMs);
  const liveTextTs = readFiniteTimestamp(streaming.textStartedAtMs);
  const textPrecedesActivity =
    hasLiveText && liveTs !== undefined && liveTextTs !== undefined && liveTextTs < liveTs;
  let attachedLiveStartTs = false;
  const nextLiveTs = (): number | undefined => {
    if (liveTs === undefined || attachedLiveStartTs) return undefined;
    attachedLiveStartTs = true;
    return liveTs;
  };

  const pushLiveText = () => {
    if (!hasLiveText) return;
    const matchedAssistant = streaming.persistId
      ? index.assistantById.get(streaming.persistId)
      : undefined;
    if (matchedAssistant) {
      if (matchedAssistant.text !== streaming.text) {
        matchedAssistant.text = streaming.text;
      }
      return;
    }
    flat.push({
      kind: 'assistant',
      key: 'live-text',
      text: streaming.text,
      isLive: true,
      ...(streaming.persistId ? { stateKey: streaming.persistId } : {}),
      ...(liveTextTs !== undefined ? { timestampMs: liveTextTs, clock: 'local' as const } : {}),
    });
  };

  const pushLiveThinking = () => {
    if (!streaming.thinking.trim()) return;
    const ts = nextLiveTs();
    if (trailingFoldedLiveWork && !textPrecedesActivity) {
      attachLocalAtMs(trailingFoldedLiveWork, ts);
      return;
    }
    flat.push({
      kind: 'thinking',
      key: 'live-thinking',
      text: streaming.thinking,
      running: false,
      ...(ts !== undefined ? { timestampMs: ts, clock: 'local' as const } : {}),
    });
  };

  const pushLiveTools = () => {
    if (trailingFoldedLiveWork && !textPrecedesActivity) {
      attachLocalAtMs(trailingFoldedLiveWork, nextLiveTs());
      return;
    }
    streaming.tools.forEach((tool, idx) => {
      const parsedInput = tool.input !== undefined ? tool.input : parseContent(tool.detail ?? null);
      const step = describeToolCall({
        id: `live-tool-${idx}`,
        toolName: tool.name,
        input: parsedInput,
        acpKind: tool.acpKind,
        toolUseId: tool.toolUseId,
        running: false,
        mcpToolName: tool.mcpToolName,
      });
      const matched = reconcileLiveTool(index, step, tool, parsedInput, false);
      if (matched) {
        attachLocalAtMs(matched, nextLiveTs());
        return;
      }
      const ts = nextLiveTs();
      flat.push({
        kind: 'tool_use',
        key: `live-tool-${idx}`,
        step,
        rawToolName: tool.name,
        rawInput: parsedInput,
        ephemeralLive: true,
        ...(tool.name === 'update_plan' ? { snapshotOnly: true as const } : {}),
        ...(tool.mcpToolName ? { mcpToolName: tool.mcpToolName } : {}),
        ...(ts !== undefined ? { timestampMs: ts, clock: 'local' as const } : {}),
      });
    });
  };

  if (textPrecedesActivity) {
    pushLiveText();
  }
  if (streaming.thinkingAtTail) {
    pushLiveTools();
    pushLiveThinking();
  } else {
    pushLiveThinking();
    pushLiveTools();
  }
  if (!textPrecedesActivity) {
    pushLiveText();
  }
}

export function mergeStreamingIntoFlat(
  flat: FlatEvent[],
  index: PersistedTurnIndex,
  streaming: LiveStreamingInput,
  inTurn: boolean,
): void {
  const trailingFoldedLiveWork = findTrailingFoldedLiveWork(flat, inTurn);
  if (streaming.timeline && streaming.timeline.length > 0) {
    mergeTimelineStreaming(flat, index, streaming.timeline, trailingFoldedLiveWork);
    return;
  }
  appendLegacyStreaming(flat, index, streaming, trailingFoldedLiveWork);
}
