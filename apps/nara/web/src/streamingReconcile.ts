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

export const EMPTY_STREAMING: StreamingState = {
  text: '',
  thinking: '',
  tools: [],
  timeline: [],
  nextTimelineSeq: 0,
  persistId: null,
  startedAtMs: null,
  textStartedAtMs: null,
  thinkingAtTail: false,
};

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
 * Appends or updates a live assistant text delta while preserving exact event order
 * relative to preceding and subsequent tool calls or reasoning blocks.
 * When `persistId` matches an existing text block, updates that block in place without
 * duplicating or moving it past subsequent thinking/tool rows.
 */
export function applyStreamingText(
  prev: StreamingState,
  opts: { chunk: string; full: boolean; persistId?: string | null; now?: number },
): StreamingState {
  const now = opts.now ?? Date.now();
  const persistId = opts.persistId ?? null;
  const nextText =
    opts.full || (persistId && prev.persistId && prev.persistId !== persistId)
      ? opts.chunk
      : prev.text + opts.chunk;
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
      const updatedText = opts.full ? opts.chunk : existing.text + opts.chunk;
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
      const updatedText = opts.full ? opts.chunk : last.text + opts.chunk;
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

  let mergedTool = opts.tool;
  if (existingIdx >= 0) {
    const existing = timeline[existingIdx]!;
    if (existing.kind === 'tool_use') {
      mergedTool = {
        ...opts.tool,
        ...(opts.tool.persistId === undefined && existing.tool.persistId !== undefined
          ? { persistId: existing.tool.persistId }
          : {}),
        ...(opts.tool.agentMeta === undefined && existing.tool.agentMeta !== undefined
          ? { agentMeta: existing.tool.agentMeta }
          : {}),
      };
      timeline[existingIdx] = { ...existing, tool: mergedTool, updatedLive: true };
    }
  } else {
    const isPlanSnapshot = opts.tool.name === 'update_plan';
    timeline.push({
      kind: 'tool_use',
      key: opts.tool.toolUseId ? `live-tool-${opts.tool.toolUseId}` : `live-tool-${seq}`,
      tool: mergedTool,
      atMs: now,
      ...(isPlanSnapshot ? { updatedLive: true } : {}),
    });
    if (!opts.tool.toolUseId) seq += 1;
  }

  const nextTools =
    mergedTool.toolUseId && prev.tools.some((t) => t.toolUseId === mergedTool.toolUseId)
      ? prev.tools.map((t) => (t.toolUseId === mergedTool.toolUseId ? mergedTool : t))
      : [...prev.tools, mergedTool];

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
 * Marks matching live tool call(s) settled when a `tool_result` / `tool_result_full` event arrives,
 * attaching optional output/error details without disturbing chronological order.
 */
export function applyStreamingToolResult(
  prev: StreamingState,
  opts: { toolUseIds: readonly string[]; outputText?: string; isError?: boolean },
): StreamingState {
  if (!hasStreamingPayload(prev) || opts.toolUseIds.length === 0) return prev;
  const idSet = new Set(opts.toolUseIds.filter((id) => typeof id === 'string' && id.trim().length > 0));
  if (idSet.size === 0) return prev;

  let changed = false;
  const updateTool = (tool: LiveStreamingTool): LiveStreamingTool => {
    if (!tool.toolUseId || !idSet.has(tool.toolUseId)) return tool;
    const nextSettled = true;
    const nextIsError = opts.isError !== undefined ? opts.isError : tool.isError;
    const nextOutputText =
      opts.outputText !== undefined && opts.outputText.length > 0 ? opts.outputText : tool.outputText;
    if (
      tool.settled === nextSettled &&
      tool.isError === nextIsError &&
      tool.outputText === nextOutputText
    ) {
      return tool;
    }
    changed = true;
    return {
      ...tool,
      settled: nextSettled,
      ...(nextIsError !== undefined ? { isError: nextIsError } : {}),
      ...(nextOutputText !== undefined ? { outputText: nextOutputText } : {}),
    };
  };

  const nextTools = prev.tools.map(updateTool);
  const nextTimeline = prev.timeline
    ? prev.timeline.map((entry) => {
        if (entry.kind !== 'tool_use') return entry;
        const updated = updateTool(entry.tool);
        return updated === entry.tool ? entry : { ...entry, tool: updated };
      })
    : undefined;

  if (!changed) return prev;
  return {
    ...prev,
    tools: nextTools,
    ...(nextTimeline !== undefined ? { timeline: nextTimeline } : {}),
  };
}

function deriveStreamingFieldsFromTimeline(
  timeline: LiveStreamingEntry[],
  preservedSeq: number,
): StreamingState {
  const hasLiveEntries = timeline.some((e) => !(e.kind === 'text' && e.reconciled));
  if (!hasLiveEntries) return EMPTY_STREAMING;

  const liveTools = timeline
    .filter((e): e is Extract<LiveStreamingEntry, { kind: 'tool_use' }> => e.kind === 'tool_use')
    .map((e) => e.tool);
  const liveThinking = timeline
    .filter((e): e is Extract<LiveStreamingEntry, { kind: 'thinking' }> => e.kind === 'thinking')
    .map((e) => e.text)
    .join('\n');
  let latestTextEntry: Extract<LiveStreamingEntry, { kind: 'text' }> | null = null;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i]!;
    if (entry.kind === 'text' && !entry.reconciled) {
      latestTextEntry = entry;
      break;
    }
  }
  const firstActivityAtMs =
    timeline.find(
      (e) => (e.kind === 'thinking' || e.kind === 'tool_use') && typeof e.atMs === 'number',
    )?.atMs ?? null;
  let lastLiveKind: LiveStreamingEntry['kind'] | null = null;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const entry = timeline[i]!;
    if (entry.kind === 'text' && entry.reconciled) continue;
    lastLiveKind = entry.kind;
    break;
  }
  return {
    text: latestTextEntry?.text ?? '',
    thinking: liveThinking,
    tools: liveTools,
    timeline,
    nextTimelineSeq: preservedSeq,
    persistId: latestTextEntry?.persistId ?? null,
    startedAtMs: firstActivityAtMs,
    textStartedAtMs: latestTextEntry?.atMs ?? null,
    thinkingAtTail: lastLiveKind === 'thinking',
  };
}

/**
 * Drops a live assistant text block once its persisted `assistant` row arrives via push,
 * while keeping any other live thinking/tool/text entries in the turn intact.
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

  if (timeline.length === 0) {
    if (!prev.text) return prev;
    if (prev.persistId && msgIds.size > 0 && !msgIds.has(prev.persistId)) return prev;
    if (!prev.thinking && prev.tools.length === 0) return EMPTY_STREAMING;
    return {
      ...prev,
      text: '',
      persistId: null,
      textStartedAtMs: null,
    };
  }

  let matchedTextIdx = -1;
  if (prev.persistId && msgIds.size > 0 && !msgIds.has(prev.persistId)) {
    matchedTextIdx = timeline.findIndex(
      (entry) => entry.kind === 'text' && !entry.reconciled && Boolean(entry.persistId) && msgIds.has(entry.persistId!),
    );
    if (matchedTextIdx < 0) return prev;
  } else {
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const entry = timeline[i]!;
      if (entry.kind !== 'text' || entry.reconciled) continue;
      if (!entry.persistId || msgIds.size === 0 || msgIds.has(entry.persistId) || entry.persistId === prev.persistId) {
        matchedTextIdx = i;
        break;
      }
    }
  }

  if (matchedTextIdx < 0) {
    if (!prev.text) return prev;
    return {
      ...prev,
      text: '',
      persistId: null,
      textStartedAtMs: null,
    };
  }

  const matched = timeline[matchedTextIdx] as Extract<LiveStreamingEntry, { kind: 'text' }>;
  const hasEarlierLiveEntry = timeline
    .slice(0, matchedTextIdx)
    .some((e) => !(e.kind === 'text' && e.reconciled));
  const anchorPersistId = matched.persistId ?? (msg.clientId || msg.id || null);
  const remaining: LiveStreamingEntry[] =
    hasEarlierLiveEntry && anchorPersistId
      ? timeline.map((entry, idx) =>
          idx === matchedTextIdx
            ? {
                kind: 'text',
                key: matched.key,
                text: '',
                persistId: anchorPersistId,
                reconciled: true,
              }
            : entry,
        )
      : timeline.filter((_, idx) => idx !== matchedTextIdx);

  return deriveStreamingFieldsFromTimeline(remaining, preservedSeq);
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
  opts?: { preserveNewerLiveTools?: boolean },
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
      if (
        !opts?.preserveNewerLiveTools &&
        entry.tool.toolUseId &&
        persistedToolUseIds.has(entry.tool.toolUseId)
      ) {
        // Fresh history snapshot supersedes any pre-refresh live snapshot for this toolUseId.
        if (entry.updatedLive !== false) {
          remainingTimeline.push({ ...entry, updatedLive: false });
          timelineChanged = true;
        } else {
          remainingTimeline.push(entry);
        }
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
