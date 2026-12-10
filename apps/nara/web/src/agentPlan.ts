import { asRecord } from './record';
import {
  getLatestMessageTodoState,
  isAgentPlanToolName,
  isPlanUserBoundary,
  type MessageRenderSourceMessageLike,
  type MessageRenderTodoItem,
} from '@cindy/maker-shared/message-render';
import { parseContent, type LiveStreamingInput, type LiveStreamingTool } from './transcriptModel';
import type { RawMessage } from './types';

export type AgentPlanTodo = MessageRenderTodoItem;

/** The task list the agent is working through right now, shown above the composer. */
export interface ThreadPlan {
  /** Stable per plan: a new plan gets a new key, updates to one plan keep it. */
  key: string;
  todos: AgentPlanTodo[];
  /**
   * The plan no longer describes ongoing work: the host closed it with its turn, a later user
   * message took over, or every step is done. The dock shows a retired plan only briefly, and only
   * when it was on screen while still open.
   */
  retired: boolean;
}

export interface DeriveThreadPlanOptions {
  inTurn?: boolean;
  /** Older pages are not loaded yet, so Claude `Task*` lists may miss their first tasks. */
  taskHistoryMayBeIncomplete?: boolean;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function createdAtOf(msg: RawMessage): string | undefined {
  return typeof msg.createdAt === 'string' ? msg.createdAt : undefined;
}

/** One identity for a tool call whether it is still streaming or already stored. */
function toolRowId(toolUseId: string | undefined, fallback: string): string {
  return toolUseId ? `tool-${toolUseId}` : fallback;
}

/**
 * Rows the shared plan scanner reads: user messages (turn boundaries), tool calls, and tool
 * results. Tool blocks nested in an assistant message become rows of their own.
 */
function toPlanSources(messages: readonly RawMessage[]): MessageRenderSourceMessageLike[] {
  const out: MessageRenderSourceMessageLike[] = [];
  messages.forEach((msg, idx) => {
    const fallbackId = msg.clientId || msg.id || `msg-${idx}`;
    const agentMeta = asRecord(msg.agentMeta);
    if (msg.role === 'user') {
      out.push({ id: msg.id, clientId: fallbackId, role: 'user', content: msg.content, agentMeta });
      return;
    }
    const parsed = parseContent(msg.content);
    const rowToolUseId = nonEmptyString(msg.toolUseId);
    if (msg.role === 'tool_result') {
      const obj = asRecord(parsed);
      out.push({
        id: msg.id,
        clientId: fallbackId,
        role: 'tool_result',
        toolUseId: rowToolUseId ?? nonEmptyString(obj?.toolUseId) ?? nonEmptyString(obj?.tool_use_id),
        // Raw, not parsed: `Task*` results are JSON text the shared scanner parses itself.
        content: msg.content,
      });
      return;
    }
    if (Array.isArray(parsed)) {
      parsed.forEach((block, blockIdx) => {
        const obj = asRecord(block);
        if (!obj) return;
        if (obj.type === 'tool_use') {
          const toolUseId = nonEmptyString(obj.id) ?? nonEmptyString(obj.toolUseId);
          const rowId = toolRowId(toolUseId, `${fallbackId}:${blockIdx}`);
          out.push({
            id: rowId,
            clientId: rowId,
            role: 'tool_use',
            toolName: nonEmptyString(obj.name) ?? nonEmptyString(obj.toolName),
            toolInput: obj.input,
            toolUseId,
            content: obj,
            agentMeta,
            createdAt: createdAtOf(msg),
          });
        } else if (obj.type === 'tool_result') {
          out.push({
            clientId: `${fallbackId}:${blockIdx}`,
            role: 'tool_result',
            toolUseId: nonEmptyString(obj.tool_use_id) ?? nonEmptyString(obj.toolUseId),
            content: obj,
          });
        }
      });
      return;
    }
    const obj = asRecord(parsed);
    if (!obj) return;
    const toolName = nonEmptyString(obj.toolName) ?? nonEmptyString(obj.name);
    if (msg.role !== 'tool_use' && !toolName) return;
    const toolUseId = rowToolUseId ?? nonEmptyString(obj.toolUseId) ?? nonEmptyString(obj.id);
    const rowId = toolRowId(toolUseId, fallbackId);
    out.push({
      id: rowId,
      clientId: rowId,
      role: 'tool_use',
      toolName,
      toolInput: obj.input ?? obj.arguments ?? obj.args,
      toolUseId,
      content: obj,
      agentMeta,
      createdAt: createdAtOf(msg),
    });
  });
  return out;
}

interface LivePlanTool {
  tool: LiveStreamingTool;
  /** The call's input changed after it was first announced (Codex rewrites one `update_plan`). */
  updated: boolean;
}

function livePlanTools(streaming: LiveStreamingInput | null | undefined): LivePlanTool[] {
  if (!streaming) return [];
  const entries: LivePlanTool[] = streaming.timeline?.length
    ? streaming.timeline.flatMap((entry) =>
        entry.kind === 'tool_use' ? [{ tool: entry.tool, updated: entry.updatedLive === true }] : [],
      )
    : streaming.tools.map((tool) => ({ tool, updated: false }));
  return entries.filter((entry) => isAgentPlanToolName(entry.tool.name));
}

interface CachedPlanEntry {
  length: number;
  first: RawMessage | undefined;
  last: RawMessage | undefined;
  sources: readonly MessageRenderSourceMessageLike[];
  byFlags: Map<number, ThreadPlan | null>;
}

const persistedPlanCache = new WeakMap<readonly RawMessage[], CachedPlanEntry>();

function getCachedPlanEntry(messages: readonly RawMessage[]): CachedPlanEntry {
  const cached = persistedPlanCache.get(messages);
  if (
    cached &&
    cached.length === messages.length &&
    cached.first === messages[0] &&
    cached.last === messages[messages.length - 1]
  ) {
    return cached;
  }
  const entry: CachedPlanEntry = {
    length: messages.length,
    first: messages[0],
    last: messages[messages.length - 1],
    sources: toPlanSources(messages),
    byFlags: new Map(),
  };
  persistedPlanCache.set(messages, entry);
  return entry;
}

function mergeLivePlanTools(
  sources: MessageRenderSourceMessageLike[],
  liveTools: readonly LivePlanTool[],
): void {
  const storedIndexByToolUseId = new Map<string, number>();
  sources.forEach((source, idx) => {
    if (source.role === 'tool_use' && source.toolUseId) storedIndexByToolUseId.set(source.toolUseId, idx);
  });
  liveTools.forEach(({ tool, updated }, idx) => {
    const input = tool.input !== undefined ? tool.input : parseContent(tool.detail ?? null);
    const storedIdx = tool.toolUseId ? storedIndexByToolUseId.get(tool.toolUseId) : undefined;
    if (storedIdx !== undefined) {
      if (!updated) return;
      const stored = sources[storedIdx]!;
      sources[storedIdx] = {
        ...stored,
        toolInput: input,
        content: { ...asRecord(stored.content), input },
        terminalPlanSnapshot: false,
      };
      return;
    }
    const rowId = toolRowId(tool.toolUseId, `live-plan-${idx}`);
    sources.push({
      id: rowId,
      clientId: rowId,
      role: 'tool_use',
      toolName: tool.name,
      toolInput: input,
      toolUseId: tool.toolUseId,
      agentMeta: tool.agentMeta ?? null,
    });
  });
}

function computeThreadPlan(
  sources: readonly MessageRenderSourceMessageLike[],
  options: DeriveThreadPlanOptions,
): ThreadPlan | null {
  const state = getLatestMessageTodoState(sources as MessageRenderSourceMessageLike[], {
    taskHistoryMayBeIncomplete: options.taskHistoryMayBeIncomplete === true,
  });
  const insertion = state.insertion;
  if (!insertion || insertion.todos.length < 2) return null;

  let latestUserBoundaryIndex = -1;
  for (let index = sources.length - 1; index >= 0; index -= 1) {
    if (isPlanUserBoundary(sources[index]!)) {
      latestUserBoundaryIndex = index;
      break;
    }
  }
  const ownsLatestTurn = latestUserBoundaryIndex <= state.latestInsertionIndex;
  const allDone = insertion.todos.every((todo) => todo.status === 'completed');
  const codexPlanOpen =
    insertion.source === 'codex' &&
    insertion.sealed !== true &&
    ownsLatestTurn &&
    (options.inTurn === true || insertion.turnFailed === true);
  return {
    key: insertion.key,
    todos: insertion.todos,
    retired: insertion.sealed === true || !ownsLatestTurn || (allDone && !codexPlanOpen),
  };
}

export function deriveThreadPlan(
  messages: readonly RawMessage[],
  streaming?: LiveStreamingInput | null,
  options: DeriveThreadPlanOptions = {},
): ThreadPlan | null {
  const entry = getCachedPlanEntry(messages);
  const liveTools = livePlanTools(streaming);
  if (liveTools.length === 0) {
    const flags = (options.inTurn === true ? 1 : 0) | (options.taskHistoryMayBeIncomplete === true ? 2 : 0);
    if (entry.byFlags.has(flags)) return entry.byFlags.get(flags)!;
    const plan = computeThreadPlan(entry.sources, options);
    entry.byFlags.set(flags, plan);
    return plan;
  }
  const sources = [...entry.sources];
  mergeLivePlanTools(sources, liveTools);
  return computeThreadPlan(sources, options);
}

/**
 * Codex keeps one `update_plan` row per turn and rewrites it in place; the host announces each
 * rewrite only as a live event. This mirrors that write onto the row held here, so the plan does
 * not fall back to an older version once the live stream moves on. A rewrite also reopens a row
 * the host had closed.
 */
export function applyLivePlanRewrite(
  messages: readonly RawMessage[],
  event: Record<string, unknown> | null | undefined,
): readonly RawMessage[] {
  const toolName = nonEmptyString(event?.name) ?? nonEmptyString(event?.toolName);
  const toolUseId = nonEmptyString(event?.toolUseId) ?? nonEmptyString(event?.id) ?? nonEmptyString(event?.callId);
  const input = event?.input ?? event?.arguments;
  if (toolName !== 'update_plan' || !toolUseId || input === undefined) return messages;
  const index = messages.findIndex((msg) => msg.role === 'tool_use' && msg.toolUseId === toolUseId);
  if (index < 0) return messages;
  const held = asRecord(parseContent(messages[index]!.content));
  if (!held) return messages;
  const { terminalPlanSnapshot, terminalPlanAtMs, turnCompleted, ...rest } = held;
  const wasClosed = terminalPlanSnapshot !== undefined || turnCompleted !== undefined;
  if (!wasClosed && JSON.stringify(held.input) === JSON.stringify(input)) return messages;
  const next = [...messages];
  next[index] = { ...messages[index]!, content: { ...rest, input } };
  return next;
}

/** A live plan rewrite, stamped with the live-event revision it arrived at. */
export interface LivePlanRewrite {
  threadId: string;
  rev: number;
  event: Record<string, unknown>;
}

/**
 * A history read that was in flight when a rewrite arrived may answer with the row as it was
 * before. Rewrites newer than the read's start are applied again on top of its result.
 */
export function replayLivePlanRewrites<T extends readonly RawMessage[]>(
  messages: T,
  rewrites: readonly LivePlanRewrite[],
  threadId: string,
  readStartedAtRev: number,
): T {
  let next: readonly RawMessage[] = messages;
  for (const rewrite of rewrites) {
    if (rewrite.threadId !== threadId || rewrite.rev <= readStartedAtRev) continue;
    next = applyLivePlanRewrite(next, rewrite.event);
  }
  return next as T;
}
