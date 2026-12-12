import type { LiveStreamingEntry, LiveStreamingTool } from './transcriptModel';
import type { RawMessage } from './types';

export interface StreamingState {
  text: string;
  thinking: string;
  tools: LiveStreamingTool[];
  timeline?: LiveStreamingEntry[];
  nextTimelineSeq?: number;
  persistId?: string | null;
  startedAtMs?: number | null;
  textStartedAtMs?: number | null;
  thinkingAtTail?: boolean;
}

export const EMPTY_STREAMING: StreamingState = Object.freeze({
  text: '',
  thinking: '',
  tools: Object.freeze([]) as unknown as LiveStreamingTool[],
  timeline: Object.freeze([]) as unknown as LiveStreamingEntry[],
  nextTimelineSeq: 0,
  persistId: null,
  startedAtMs: null,
  textStartedAtMs: null,
  thinkingAtTail: false,
});

export function sameStructuredValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const seen = new WeakMap<object, WeakSet<object>>();
  const stack: Array<[unknown, unknown]> = [[a, b]];
  while (stack.length > 0) {
    const [curA, curB] = stack.pop()!;
    if (Object.is(curA, curB)) continue;
    if (
      curA === null ||
      curB === null ||
      typeof curA !== 'object' ||
      typeof curB !== 'object'
    ) {
      return false;
    }
    let matched = seen.get(curA);
    if (matched?.has(curB)) continue;
    if (!matched) {
      matched = new WeakSet<object>();
      seen.set(curA, matched);
    }
    matched.add(curB);
    if (Array.isArray(curA)) {
      if (!Array.isArray(curB) || curA.length !== curB.length) return false;
      for (let i = 0; i < curA.length; i += 1) {
        stack.push([curA[i], curB[i]]);
      }
      continue;
    }
    if (Array.isArray(curB)) return false;
    const protoA = Object.getPrototypeOf(curA);
    const protoB = Object.getPrototypeOf(curB);
    if ((protoA !== Object.prototype && protoA !== null) || protoA !== protoB) return false;
    const keysA = Object.keys(curA as Record<string, unknown>);
    const keysB = Object.keys(curB as Record<string, unknown>);
    if (keysA.length !== keysB.length) return false;
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(curB, key)) return false;
      stack.push([
        (curA as Record<string, unknown>)[key],
        (curB as Record<string, unknown>)[key],
      ]);
    }
  }
  return true;
}

function sameLiveStreamingTool(a: LiveStreamingTool, b: LiveStreamingTool): boolean {
  if (a === b) return true;
  return (
    a.name === b.name &&
    a.acpKind === b.acpKind &&
    a.mcpToolName === b.mcpToolName &&
    a.detail === b.detail &&
    a.toolUseId === b.toolUseId &&
    sameStructuredValue(a.input, b.input) &&
    sameStructuredValue(a.agentMeta, b.agentMeta)
  );
}

function sameLiveStreamingEntry(a: LiveStreamingEntry, b: LiveStreamingEntry): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.key !== b.key || a.atMs !== b.atMs) return false;
  if (a.kind === 'thinking' && b.kind === 'thinking') {
    return a.text === b.text && (a.blockId ?? null) === (b.blockId ?? null);
  }
  if (a.kind === 'text' && b.kind === 'text') {
    return (
      a.text === b.text &&
      (a.persistId ?? null) === (b.persistId ?? null) &&
      Boolean(a.reconciled) === Boolean(b.reconciled)
    );
  }
  if (a.kind === 'tool_use' && b.kind === 'tool_use') {
    return Boolean(a.updatedLive) === Boolean(b.updatedLive) && sameLiveStreamingTool(a.tool, b.tool);
  }
  return false;
}

export function sameStreamingState(a: StreamingState, b: StreamingState): boolean {
  if (a === b) return true;
  if (
    a.text !== b.text ||
    a.thinking !== b.thinking ||
    (a.persistId ?? null) !== (b.persistId ?? null) ||
    (a.nextTimelineSeq ?? 0) !== (b.nextTimelineSeq ?? 0) ||
    (a.startedAtMs ?? null) !== (b.startedAtMs ?? null) ||
    (a.textStartedAtMs ?? null) !== (b.textStartedAtMs ?? null) ||
    Boolean(a.thinkingAtTail) !== Boolean(b.thinkingAtTail)
  ) {
    return false;
  }
  if (a.tools !== b.tools) {
    if (a.tools.length !== b.tools.length) return false;
    for (let i = 0; i < a.tools.length; i += 1) {
      if (!sameLiveStreamingTool(a.tools[i]!, b.tools[i]!)) return false;
    }
  }
  const timelineA = a.timeline;
  const timelineB = b.timeline;
  if (timelineA !== timelineB) {
    const lenA = timelineA?.length ?? 0;
    const lenB = timelineB?.length ?? 0;
    if (lenA !== lenB) return false;
    for (let i = 0; i < lenA; i += 1) {
      if (!sameLiveStreamingEntry(timelineA![i]!, timelineB![i]!)) return false;
    }
  }
  return true;
}

function hasStreamingPayload(streaming: StreamingState): boolean {
  return Boolean(
    streaming.text ||
      streaming.thinking ||
      streaming.tools.length > 0 ||
      (streaming.timeline?.length ?? 0) > 0,
  );
}

function nextSeq(prev: StreamingState): number {
  return Math.max(prev.nextTimelineSeq ?? 0, prev.timeline?.length ?? 0);
}

/**
 * A final event without `isFullText` confirms one already-streamed text block, so it must not
 * be appended as another delta. It may only extend the streamed text (a lost delta tail).
 */
function mergeFinalText(current: string, final: string): string {
  return !current || final.startsWith(current) ? final : current;
}

/**
 * Appends or updates a live assistant text delta while preserving exact event order
 * relative to preceding and subsequent tool calls or reasoning blocks.
 * When `persistId` matches an existing text block, updates that block in place without
 * duplicating or moving it past subsequent thinking/tool rows.
 */
export function applyStreamingText(
  prev: StreamingState,
  opts: { chunk: string; full: boolean; final?: boolean; persistId?: string | null; now?: number },
): StreamingState {
  const now = opts.now ?? Date.now();
  const persistId = opts.persistId ?? null;
  const merge = (current: string): string =>
    opts.full ? opts.chunk : opts.final ? mergeFinalText(current, opts.chunk) : current + opts.chunk;
  const nextText =
    persistId && prev.persistId && prev.persistId !== persistId ? opts.chunk : merge(prev.text);
  const timeline: LiveStreamingEntry[] = [...(prev.timeline ?? [])];
  let seq = nextSeq(prev);

  const existingByIdIdx = persistId
    ? timeline.findIndex((entry) => entry.kind === 'text' && entry.persistId === persistId)
    : -1;
  const hasNewerTextEntry =
    existingByIdIdx >= 0 &&
    timeline.slice(existingByIdIdx + 1).some((entry) => entry.kind === 'text');

  if (existingByIdIdx >= 0) {
    const existing = timeline[existingByIdIdx]!;
    if (existing.kind === 'text') {
      const updatedText = merge(existing.text);
      timeline[existingByIdIdx] = {
        ...existing,
        text: updatedText,
        reconciled: false,
        atMs: updatedText.trim() ? (existing.atMs ?? now) : existing.atMs,
      };
    }
  } else {
    const last = timeline[timeline.length - 1];
    const canUpdateLast =
      last?.kind === 'text' && (!persistId || !last.persistId || last.persistId === persistId);

    if (canUpdateLast && last.kind === 'text') {
      const updatedText = merge(last.text);
      timeline[timeline.length - 1] = {
        ...last,
        text: updatedText,
        reconciled: false,
        persistId: persistId ?? last.persistId ?? null,
        atMs: updatedText.trim() ? (last.atMs ?? now) : last.atMs,
      };
    } else if (opts.chunk) {
      timeline.push({
        kind: 'text',
        key: `live-text-${seq}`,
        text: opts.chunk,
        persistId,
        ...(opts.chunk.trim() ? { atMs: now } : {}),
      });
      seq += 1;
    }
  }

  return {
    ...prev,
    text: hasNewerTextEntry ? prev.text : nextText,
    timeline,
    nextTimelineSeq: seq,
    persistId: hasNewerTextEntry ? prev.persistId : (persistId ?? prev.persistId ?? null),
    textStartedAtMs: nextText.trim() ? (prev.textStartedAtMs ?? now) : (prev.textStartedAtMs ?? null),
  };
}

/**
 * Appends or updates a live thinking block at its exact chronological position in the turn.
 */
export function applyStreamingThinking(
  prev: StreamingState,
  opts: { chunk: string; full: boolean; blockId?: string | null; now?: number },
): StreamingState {
  const now = opts.now ?? Date.now();
  const blockId = opts.blockId ?? null;
  const timeline: LiveStreamingEntry[] = [...(prev.timeline ?? [])];
  let seq = nextSeq(prev);

  const existingByBlockIdIdx = blockId
    ? timeline.findIndex((entry) => entry.kind === 'thinking' && entry.blockId === blockId)
    : -1;

  if (existingByBlockIdIdx >= 0) {
    const existing = timeline[existingByBlockIdIdx]!;
    if (existing.kind === 'thinking') {
      timeline[existingByBlockIdIdx] = {
        ...existing,
        text: opts.full ? opts.chunk : existing.text + opts.chunk,
      };
    }
  } else {
    const last = timeline[timeline.length - 1];
    const canUpdateLast =
      last?.kind === 'thinking' && (!blockId || !last.blockId || last.blockId === blockId);

    if (canUpdateLast && last.kind === 'thinking') {
      timeline[timeline.length - 1] = {
        ...last,
        text: opts.full ? opts.chunk : last.text + opts.chunk,
        blockId: blockId ?? last.blockId ?? null,
      };
    } else if (opts.chunk) {
      timeline.push({
        kind: 'thinking',
        key: blockId ? `live-thinking-${blockId}` : `live-thinking-${seq}`,
        text: opts.chunk,
        blockId,
        atMs: now,
      });
      if (!blockId) seq += 1;
    }
  }

  return {
    ...prev,
    thinking: opts.full ? opts.chunk : prev.thinking + opts.chunk,
    timeline,
    nextTimelineSeq: seq,
    startedAtMs: prev.startedAtMs ?? now,
    thinkingAtTail: true,
  };
}

/**
 * Appends (or updates by toolUseId) a live tool call at its exact chronological position.
 */
export function applyStreamingToolUse(
  prev: StreamingState,
  opts: { tool: LiveStreamingTool; now?: number },
): StreamingState {
  const now = opts.now ?? Date.now();
  const timeline: LiveStreamingEntry[] = [...(prev.timeline ?? [])];
  let seq = nextSeq(prev);
  const existingIdx = opts.tool.toolUseId
    ? timeline.findIndex(
        (entry) => entry.kind === 'tool_use' && entry.tool.toolUseId === opts.tool.toolUseId,
      )
    : -1;

  if (existingIdx >= 0) {
    const existing = timeline[existingIdx]!;
    if (existing.kind === 'tool_use') {
      timeline[existingIdx] = { ...existing, tool: opts.tool, updatedLive: true };
    }
  } else {
    timeline.push({
      kind: 'tool_use',
      key: opts.tool.toolUseId ? `live-tool-${opts.tool.toolUseId}` : `live-tool-${seq}`,
      tool: opts.tool,
      atMs: now,
    });
    if (!opts.tool.toolUseId) seq += 1;
  }

  const nextTools =
    opts.tool.toolUseId && prev.tools.some((t) => t.toolUseId === opts.tool.toolUseId)
      ? prev.tools.map((t) => (t.toolUseId === opts.tool.toolUseId ? opts.tool : t))
      : [...prev.tools, opts.tool];

  return {
    ...prev,
    tools: nextTools,
    timeline,
    nextTimelineSeq: seq,
    startedAtMs: prev.startedAtMs ?? now,
    thinkingAtTail: false,
  };
}

/**
 * Drops a live assistant text block once its persisted `assistant` row arrives via push,
 * while keeping any newer live thinking/tool entries that already started after an intermediate
 * progress message.
 */
export function reconcileStreamingOnAssistantMessage(
  prev: StreamingState,
  msg: Pick<RawMessage, 'id' | 'clientId'>,
): StreamingState {
  if (!hasStreamingPayload(prev)) return prev;
  const msgIds = new Set<string>();
  if (typeof msg.clientId === 'string' && msg.clientId) msgIds.add(msg.clientId);
  if (typeof msg.id === 'string' && msg.id) msgIds.add(msg.id);

  const timeline = prev.timeline ?? [];
  const preservedSeq = nextSeq(prev);

  if (prev.persistId && msgIds.size > 0 && !msgIds.has(prev.persistId)) {
    const matchedIdx = timeline.findIndex(
      (entry) => entry.kind === 'text' && entry.persistId && msgIds.has(entry.persistId),
    );
    if (matchedIdx < 0) return prev;
    const remaining = timeline.filter((_, idx) => idx !== matchedIdx);
    return remaining.length === 0
      ? EMPTY_STREAMING
      : { ...prev, timeline: remaining, nextTimelineSeq: preservedSeq };
  }

  let matchedTextIdx = -1;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i]!;
    if (entry.kind !== 'text') continue;
    if (!entry.persistId || msgIds.size === 0 || msgIds.has(entry.persistId) || entry.persistId === prev.persistId) {
      matchedTextIdx = i;
      break;
    }
  }

  if (matchedTextIdx >= 0 && matchedTextIdx < timeline.length - 1) {
    const trailing = timeline.slice(matchedTextIdx + 1);
    const trailingTools = trailing
      .filter((e): e is Extract<LiveStreamingEntry, { kind: 'tool_use' }> => e.kind === 'tool_use')
      .map((e) => e.tool);
    const trailingThinking = trailing
      .filter((e): e is Extract<LiveStreamingEntry, { kind: 'thinking' }> => e.kind === 'thinking')
      .map((e) => e.text)
      .join('\n');
    const firstTrailingAtMs = trailing.find((e) => typeof e.atMs === 'number')?.atMs ?? null;
    return {
      text: '',
      thinking: trailingThinking,
      tools: trailingTools,
      timeline: trailing,
      nextTimelineSeq: preservedSeq,
      persistId: null,
      startedAtMs: firstTrailingAtMs,
      textStartedAtMs: null,
      thinkingAtTail: trailing[trailing.length - 1]?.kind === 'thinking',
    };
  }

  return EMPTY_STREAMING;
}

/**
 * Reconciles live in-flight streaming state against refreshed persisted message
 * history (e.g. after `maker:session-sync` with `resyncRequired: true`).
 *
 * - Removes the live text block once its persisted counterpart (`persistId`) is present.
 * - Clears all stale streaming output when the host reports the turn is no longer active.
 * - Preserves genuinely in-flight streaming output while `inTurn` is true and not yet persisted.
 */
export function reconcileStreamingWithMessages(
  streaming: StreamingState,
  messages: readonly RawMessage[],
  inTurn: boolean,
): StreamingState {
  if (!hasStreamingPayload(streaming)) return streaming;

  if (!inTurn) {
    return EMPTY_STREAMING;
  }

  const persistedIds = new Set<string>();
  const persistedToolUseIds = new Set<string>();
  for (const m of messages) {
    if (typeof m.clientId === 'string' && m.clientId) persistedIds.add(m.clientId);
    if (typeof m.id === 'string' && m.id) persistedIds.add(m.id);
    if (typeof m.toolUseId === 'string' && m.toolUseId) persistedToolUseIds.add(m.toolUseId);
  }

  const timeline = streaming.timeline ?? [];
  const activePersisted = Boolean(streaming.persistId && persistedIds.has(streaming.persistId));
  let timelineChanged = false;
  let sawEarlierUnreconciledEntry = false;
  const remainingTimeline: LiveStreamingEntry[] = [];

  for (const entry of timeline) {
    if (entry.kind === 'tool_use') {
      sawEarlierUnreconciledEntry = true;
      if (entry.updatedLive && entry.tool.toolUseId && persistedToolUseIds.has(entry.tool.toolUseId)) {
        // Fresh history snapshot supersedes any pre-refresh live snapshot for this toolUseId.
        remainingTimeline.push({ ...entry, updatedLive: false });
        timelineChanged = true;
      } else {
        remainingTimeline.push(entry);
      }
      continue;
    }
    if (entry.kind === 'thinking') {
      sawEarlierUnreconciledEntry = true;
      remainingTimeline.push(entry);
      continue;
    }
    // Text entry
    const entryPersisted =
      (entry.persistId && persistedIds.has(entry.persistId)) || (activePersisted && !entry.persistId);
    if (entryPersisted) {
      if (sawEarlierUnreconciledEntry && entry.persistId) {
        // Preserve a lightweight positional anchor so earlier unpersisted thinking/tools stay
        // ahead of this persisted assistant row without overwriting its authoritative text.
        if (!entry.reconciled || entry.text !== '') {
          timelineChanged = true;
        }
        remainingTimeline.push({
          kind: 'text',
          key: entry.key,
          text: '',
          persistId: entry.persistId,
          reconciled: true,
        });
      } else {
        timelineChanged = true;
      }
      continue;
    }
    sawEarlierUnreconciledEntry = true;
    remainingTimeline.push(entry);
  }

  if (activePersisted || timelineChanged) {
    const preservedSeq = nextSeq(streaming);
    const hasLiveEntries = remainingTimeline.some((e) => !(e.kind === 'text' && e.reconciled));
    if (activePersisted && !streaming.thinking && streaming.tools.length === 0 && !hasLiveEntries) {
      return EMPTY_STREAMING;
    }
    return {
      ...streaming,
      text: activePersisted ? '' : streaming.text,
      timeline: hasLiveEntries ? remainingTimeline : [],
      nextTimelineSeq: preservedSeq,
      persistId: activePersisted ? null : streaming.persistId,
      textStartedAtMs: activePersisted ? null : streaming.textStartedAtMs,
    };
  }

  return streaming;
}
