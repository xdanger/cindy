import { asRecord } from './record';
import { normalizeAgentTaskTerminalStatus } from '@cindy/maker-shared/agent-task';
import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
import { parseMcpAppHistory, parseMcpAppRecord } from '@cindy/maker-shared/mcp-apps';
import { readToolProcessMedia } from '@cindy/maker-shared/tool-process-media';
import type { api } from './api';
import { stringifyPersistedUserContent, type NaraSerializedAttachment } from './attachments';
import type { ModelSelectionState } from './modelPicker';
import type { CreateThreadPayload, RawMessage, UnifiedThread } from './types';

export interface PreservedDraftAttachment {
  file: File | null;
  uploaded: NaraSerializedAttachment;
}

export interface NewThreadDraftRestore {
  nonce: number;
  executorId: string;
  workingDir?: string;
  prompt?: string;
  modelSelection?: ModelSelectionState | null;
  permissionMode?: string | null;
  worktree?: CreateThreadPayload['worktree'];
  planMode?: boolean;
  attachments?: readonly PreservedDraftAttachment[];
  keepProtected?: boolean;
  error?: string | null;
}

export interface PendingThreadCreation {
  threadId: string;
  executorId: string;
  sessionId: string;
  clientId: string;
  payload: CreateThreadPayload;
  modelSelection?: ModelSelectionState | null;
  draftFiles?: readonly PreservedDraftAttachment[];
  optimisticThread: UnifiedThread;
  optimisticMessage: RawMessage | null;
  status: 'waiting' | 'creating' | 'sending' | 'error';
  /** True once `maker:create-session` has succeeded so Retry only re-runs message enqueue. */
  sessionCreated: boolean;
  createdThreadId?: string;
  /** True when the last failure was an uncertain timeout (keep remote attachment objects intact). */
  uncertainTimeout: boolean;
  error: string | null;
  createdAt: number;
}

export const isCreationRunning = (
  creation: Pick<PendingThreadCreation, 'status' | 'optimisticMessage'>,
): boolean =>
  (creation.status === 'creating' || creation.status === 'sending') &&
  Boolean(creation.optimisticMessage);

export function withoutFirstMessage(payload: CreateThreadPayload): CreateThreadPayload {
  const { prompt: _prompt, attachments: _files, slashCommandRanges: _ranges, clientId: _id, ...rest } =
    payload;
  return rest;
}

export async function resendFirstMessage(
  client: Pick<typeof api, 'sendMessage' | 'setThreadPlanMode'>,
  { threadId, clientId, payload }: Pick<PendingThreadCreation, 'threadId' | 'clientId' | 'payload'>,
): Promise<void> {
  await client.sendMessage(threadId, payload.prompt ?? '', 'send', payload.attachments ?? [], {
    clientId,
    ...(payload.slashCommandRanges ? { slashCommandRanges: payload.slashCommandRanges } : {}),
    ...(payload.planMode ? { planMode: true } : {}),
  });
  if (payload.planMode) await client.setThreadPlanMode(threadId, false).catch(() => undefined);
}

export interface NewThreadDraftSubmission extends CreateThreadPayload {
  runnerName: string;
  projectName?: string | null;
  modelSelection?: ModelSelectionState | null;
  draftFiles?: readonly PreservedDraftAttachment[];
}

export function buildOptimisticThread(input: {
  threadId: string;
  sessionId: string;
  executorId: string;
  executorName: string;
  workingDir?: string;
  projectName?: string | null;
  agentKind?: string;
  model?: string;
  providerId?: string | null;
  agentDeviceId?: string | null;
  effort?: string | null;
  fastMode?: import('./types').ModelSpeed;
  permissionMode?: string | null;
  prompt?: string;
  attachments?: readonly NaraSerializedAttachment[];
  slashCommandRanges?: readonly { start: number; end: number }[];
  fallbackTitle: string;
  now?: number;
}): UnifiedThread {
  const now = input.now ?? Date.now();
  const rawTrimmedPrompt = input.prompt?.trim() ?? '';
  const trimmedPrompt =
    rawTrimmedPrompt && input.slashCommandRanges?.length
      ? projectSlashCommandsInText(rawTrimmedPrompt, input.slashCommandRanges)
      : rawTrimmedPrompt;
  const firstAttachmentName = input.attachments?.[0]?.name?.trim() ?? '';
  const rawTitle = trimmedPrompt || firstAttachmentName || input.fallbackTitle;
  const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 64) || input.fallbackTitle;
  const preview = trimmedPrompt
    ? trimmedPrompt.replace(/\s+/g, ' ').trim().slice(0, 140)
    : firstAttachmentName
      ? firstAttachmentName.slice(0, 140)
      : null;
  const workingDir = input.workingDir?.trim() || null;
  const projectName =
    (input.projectName && input.projectName.trim()) ||
    (workingDir ? workingDir.split(/[\\/]/).filter(Boolean).pop() ?? null : null);
  const hasInitialInput = Boolean(trimmedPrompt || (input.attachments && input.attachments.length > 0));

  return {
    id: input.threadId,
    sessionId: input.sessionId,
    executorId: input.executorId,
    executorName: input.executorName || input.executorId.slice(0, 8),
    executorOnline: true,
    title,
    preview,
    workingDir,
    projectDir: workingDir,
    projectName,
    agentKind: input.agentKind ?? null,
    model: input.model ?? null,
    ...(input.providerId !== undefined ? { providerId: input.providerId } : {}),
    ...(input.agentDeviceId !== undefined ? { agentDeviceId: input.agentDeviceId } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
    ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
    status: 'active',
    pinned: false,
    running: hasInitialInput,
    needsYou: false,
    waitingOn: 'none',
    pendingInteractionCount: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function buildOptimisticUserMessage(input: {
  clientId: string;
  prompt?: string;
  attachments?: readonly NaraSerializedAttachment[];
  slashCommandRanges?: readonly { start: number; end: number }[];
  now?: number;
}): RawMessage | null {
  const trimmedPrompt = input.prompt?.trim() ?? '';
  const attachments = input.attachments ?? [];
  if (!trimmedPrompt && attachments.length === 0) return null;
  const now = input.now ?? Date.now();
  return {
    clientId: input.clientId,
    role: 'user',
    content: stringifyPersistedUserContent(trimmedPrompt, attachments, input.slashCommandRanges),
    createdAt: new Date(now).toISOString(),
  };
}

export function mergeThreadsWithPendingCreations(
  threads: readonly UnifiedThread[],
  pendingById: Readonly<Record<string, PendingThreadCreation>>,
  statusMode: 'active' | 'archived',
): UnifiedThread[] {
  const entries = Object.values(pendingById);
  if (entries.length === 0 || statusMode !== 'active') return threads as UnifiedThread[];

  const existingIds = new Set(threads.map((t) => t.id));
  const pendingOverlays: UnifiedThread[] = [];
  for (const entry of entries) {
    if (!existingIds.has(entry.threadId)) {
      pendingOverlays.push({
        ...entry.optimisticThread,
        running: isCreationRunning(entry),
      });
    }
  }
  if (pendingOverlays.length === 0) return threads as UnifiedThread[];
  pendingOverlays.sort((a, b) => b.createdAt - a.createdAt);
  return [...pendingOverlays, ...threads];
}

export function mergeMessagesWithPendingCreation(
  messages: readonly RawMessage[],
  pending: PendingThreadCreation | null | undefined,
): RawMessage[] {
  if (!pending?.optimisticMessage) return messages as RawMessage[];
  const cid = pending.optimisticMessage.clientId;
  if (cid && messages.some((m) => m.clientId === cid)) {
    return messages as RawMessage[];
  }
  return [...messages, pending.optimisticMessage];
}

export function isPendingCreationConfirmedByMessage(
  pending: PendingThreadCreation | null | undefined,
  message: RawMessage | null | undefined,
): boolean {
  if (!pending?.optimisticMessage || !message) return false;
  return Boolean(message.id && message.clientId && message.clientId === pending.clientId);
}

/**
 * The host re-sends a stored plan row once, when its turn ends: closed after a successful turn
 * (`terminalPlanSnapshot`) or marked as stopped short (`turnCompleted: false`). Nothing writes
 * that row afterwards, so this version can never be older than the one already held.
 */
function isClosingPlanRow(message: RawMessage): boolean {
  if (message.role !== 'tool_use') return false;
  let content: unknown = message.content;
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return false;
    }
  }
  if (!content || typeof content !== 'object') return false;
  const record = content as Record<string, unknown>;
  return record.terminalPlanSnapshot === true || record.turnCompleted === false;
}

/**
 * Returns `prev` with the held row of `incoming.id` replaced by `incoming`, when `incoming` is a
 * plan row's closing version; `null` when it is not, or no row holds that id.
 */
export function replaceWithClosingPlanRow(
  prev: readonly RawMessage[],
  incoming: RawMessage,
): RawMessage[] | null {
  if (!incoming.id || !isClosingPlanRow(incoming)) return null;
  const heldIdx = prev.findIndex((m) => m.id === incoming.id);
  if (heldIdx < 0) return null;
  const next = [...prev];
  next[heldIdx] = { ...prev[heldIdx], ...incoming };
  return next;
}

function isFailedAttemptRow(message: RawMessage | undefined): boolean {
  if (message?.role !== 'assistant') return false;
  const meta = message.agentMeta;
  return Boolean(meta && typeof meta === 'object' && (meta as Record<string, unknown>).failedSamplingAttempt);
}

function replaceWithFailedAttemptRow(
  prev: readonly RawMessage[],
  incoming: RawMessage,
): RawMessage[] | null {
  if (!incoming.id || !isFailedAttemptRow(incoming)) return null;
  const heldIdx = prev.findIndex((m) => m.id === incoming.id);
  const held = prev[heldIdx];
  if (held?.role !== 'assistant' || isFailedAttemptRow(held)) return null;
  const next = [...prev];
  next[heldIdx] = { ...held, ...incoming, agentMeta: { ...(held.agentMeta ?? {}), ...(incoming.agentMeta ?? {}) } };
  return next;
}

function mcpAppProgress(message: RawMessage | undefined): number {
  if (message?.role !== 'assistant') return 0;
  const meta = message.agentMeta;
  if (!meta || typeof meta !== 'object' || (meta as Record<string, unknown>).mcpApp !== true) return 0;
  let content: unknown = message.content;
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return 0;
    }
  }
  const record = parseMcpAppRecord(content);
  if (record) return record.result || record.cancelled ? 2 : 1;
  return parseMcpAppHistory(content) ? 2 : 0;
}

function replaceWithMcpAppResultRow(prev: readonly RawMessage[], incoming: RawMessage): RawMessage[] | null {
  const progress = mcpAppProgress(incoming);
  if (!incoming.id || progress === 0) return null;
  const heldIdx = prev.findIndex((m) => m.id === incoming.id);
  const held = prev[heldIdx];
  if (held?.role !== 'assistant') return null;
  if (progress < mcpAppProgress(held)) return null;
  if (JSON.stringify(held.content) === JSON.stringify(incoming.content)) return null;
  const next = [...prev];
  next[heldIdx] = { ...held, ...incoming };
  return next;
}

function agentSwitchResumed(message: RawMessage): boolean | null {
  let content: unknown = message.content;
  if (typeof content === 'string') {
    try {
      content = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (!content || typeof content !== 'object' || Array.isArray(content)) return null;
  return (content as Record<string, unknown>).resumed === true;
}

function replaceWithAgentSwitchRow(prev: readonly RawMessage[], incoming: RawMessage): RawMessage[] | null {
  if (!incoming.id || incoming.role !== 'agent_switch') return null;
  const heldIdx = prev.findIndex((m) => m.id === incoming.id);
  const held = prev[heldIdx];
  if (held?.role !== 'agent_switch') return null;
  const truncated = (message: RawMessage) => message.agentMeta?.remoteContentTruncated === true;
  const completes = truncated(held) && !truncated(incoming);
  if (!completes && (agentSwitchResumed(held) !== true || agentSwitchResumed(incoming) !== false)) return null;
  const next = [...prev];
  next[heldIdx] = { ...held, ...incoming };
  return next;
}

export function toolProcessMediaCount(content: unknown): number {
  if (typeof content === 'string') {
    return readToolProcessMedia(content).length;
  }
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const record = content as Record<string, unknown>;
    if (!Array.isArray(record.cindy_process_media)) return 0;
    try {
      return readToolProcessMedia(JSON.stringify(record)).length;
    } catch {
      return 0;
    }
  }
  return 0;
}

function replaceWithToolProcessMediaRow(prev: readonly RawMessage[], incoming: RawMessage): RawMessage[] | null {
  if (!incoming.id || incoming.role !== 'tool_result') return null;
  const incomingCount = toolProcessMediaCount(incoming.content);
  if (incomingCount === 0) return null;
  const heldIdx = prev.findIndex((m) => m.id === incoming.id);
  const held = prev[heldIdx];
  if (held?.role !== 'tool_result') return null;
  if (incomingCount <= toolProcessMediaCount(held.content)) return null;
  try {
    if (JSON.stringify(held.content) === JSON.stringify(incoming.content)) return null;
  } catch {
    return null;
  }
  const next = [...prev];
  next[heldIdx] = { ...held, ...incoming };
  return next;
}

function backgroundTaskEnd(message: RawMessage | undefined): Record<string, unknown> | null {
  const meta = message?.role === 'tool_use' ? asRecord(message.agentMeta) : null;
  if (!meta || !normalizeAgentTaskTerminalStatus(meta.agentTaskStatus)) return null;
  return asRecord(meta.backgroundBashResult);
}

function hasNonEmptySummary(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function samePlainValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => samePlainValue(item, b[i]));
  }
  const recA = asRecord(a);
  const recB = asRecord(b);
  if (!recA || !recB) return false;
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined);
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined);
  return keysA.length === keysB.length && keysA.every((k) => samePlainValue(recA[k], recB[k]));
}

function replaceWithBackgroundTaskEndRow(
  prev: readonly RawMessage[],
  incoming: RawMessage,
): RawMessage[] | null {
  const latest = backgroundTaskEnd(incoming);
  if (!incoming.id || !latest) return null;
  const heldIdx = prev.findIndex((m) => m.id === incoming.id);
  const held = prev[heldIdx];
  if (held?.role !== 'tool_use') return null;
  const heldMeta = asRecord(held.agentMeta);
  const incomingMeta = asRecord(incoming.agentMeta)!;
  const known = asRecord(heldMeta?.backgroundBashResult);
  const sameTaskId =
    typeof known?.taskId === 'string' &&
    known.taskId.length > 0 &&
    known.taskId === latest.taskId;
  const mergedResult: Record<string, unknown> = { ...latest };
  if (mergedResult.summary === undefined) delete mergedResult.summary;
  if (sameTaskId && !hasNonEmptySummary(mergedResult.summary) && hasNonEmptySummary(known.summary)) {
    mergedResult.summary = known.summary;
  }
  const nextAgentMeta: Record<string, unknown> = {
    ...(heldMeta ?? {}),
    ...incomingMeta,
    backgroundBashResult: mergedResult,
  };
  if (samePlainValue(heldMeta, nextAgentMeta)) return null;
  const next = [...prev];
  next[heldIdx] = {
    ...held,
    agentMeta: nextAgentMeta,
  };
  return next;
}

export function replaceWithSettledRow(prev: readonly RawMessage[], incoming: RawMessage): RawMessage[] | null {
  return (
    replaceWithClosingPlanRow(prev, incoming) ??
    replaceWithFailedAttemptRow(prev, incoming) ??
    replaceWithMcpAppResultRow(prev, incoming) ??
    replaceWithAgentSwitchRow(prev, incoming) ??
    replaceWithToolProcessMediaRow(prev, incoming) ??
    replaceWithBackgroundTaskEndRow(prev, incoming)
  );
}

/**
 * Merges a pushed authoritative message into the current transcript, replacing any
 * optimistic placeholder that shares the same `clientId` (optimistic items lack `id`).
 * A row already held is kept as is, except for a plan row's closing version.
 */
export function upsertPushedMessage(
  prev: readonly RawMessage[],
  incoming: RawMessage,
): RawMessage[] {
  if (incoming.id && prev.some((m) => m.id === incoming.id)) {
    return replaceWithSettledRow(prev, incoming) ?? (prev as RawMessage[]);
  }
  if (incoming.clientId) {
    const idx = prev.findIndex((m) => m.clientId === incoming.clientId);
    if (idx >= 0) {
      const existing = prev[idx]!;
      // Replace optimistic placeholder (no server `id`) with the authoritative persisted row.
      if (!existing.id && incoming.id) {
        const next = [...prev];
        next[idx] = incoming;
        return next;
      }
      return prev as RawMessage[];
    }
  }
  return [...prev, incoming];
}
