import { projectSlashCommandsInText } from '@cindy/maker-shared/composer-palette';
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
  status: 'creating' | 'sending' | 'error';
  /** True once `maker:create-session` has succeeded so Retry only re-runs message enqueue. */
  sessionCreated: boolean;
  /** True when the last failure was an uncertain timeout (keep remote attachment objects intact). */
  uncertainTimeout: boolean;
  error: string | null;
  createdAt: number;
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
        running: entry.status !== 'error' && Boolean(entry.optimisticMessage),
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

function sameOptionalValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function parseOptionalTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 0 && value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function asContentRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function isEmptyToolInput(input: unknown): boolean {
  if (input == null) return true;
  if (typeof input === 'string') return input.trim().length === 0;
  if (Array.isArray(input)) return input.length === 0;
  if (typeof input === 'object') return Object.keys(input as Record<string, unknown>).length === 0;
  return false;
}

function isTerminalCardStatus(status: unknown): boolean {
  return (
    status === 'approved' ||
    status === 'revised' ||
    status === 'cancelled' ||
    status === 'expired' ||
    status === 'answered' ||
    status === 'dismissed'
  );
}

/**
 * Resolves same-ID conflicts when merging a mid-flight push captured while
 * `local-db:messages:list` was in flight against the authoritative DB snapshot.
 * A mid-flight push may predate the host's SQLite read (e.g. initial `update_plan`
 * create broadcast before an in-place `updateDbMessageContent` update that the
 * subsequent DB snapshot already includes), so only replace an existing DB row
 * when the buffered push carries strictly newer monotonic state.
 */
function isMidFlightPushStrictlyNewer(existing: RawMessage, incoming: RawMessage): boolean {
  if (!existing.id && incoming.id) return true;

  const existingUpdated = parseOptionalTimestamp(
    (existing as unknown as Record<string, unknown>).updatedAt,
  );
  const incomingUpdated = parseOptionalTimestamp(
    (incoming as unknown as Record<string, unknown>).updatedAt,
  );
  if (existingUpdated !== null && incomingUpdated !== null && incomingUpdated !== existingUpdated) {
    return incomingUpdated > existingUpdated;
  }

  const existingRec = asContentRecord(existing.content);
  const incomingRec = asContentRecord(incoming.content);

  if (existingRec && incomingRec) {
    const existingSealed = existingRec.terminalPlanSnapshot === true;
    const incomingSealed = incomingRec.terminalPlanSnapshot === true;
    if (incomingSealed && !existingSealed) return true;
    if (existingSealed && !incomingSealed) return false;
    if (incomingSealed && existingSealed) {
      const existingAt =
        typeof existingRec.terminalPlanAtMs === 'number' ? existingRec.terminalPlanAtMs : 0;
      const incomingAt =
        typeof incomingRec.terminalPlanAtMs === 'number' ? incomingRec.terminalPlanAtMs : 0;
      if (incomingAt !== existingAt) return incomingAt > existingAt;
    }
    if (incomingRec.turnCompleted === false && existingRec.turnCompleted !== false && !existingSealed) {
      return true;
    }

    if (incomingRec.dismissed === true && existingRec.dismissed !== true) return true;
    if (isTerminalCardStatus(incomingRec.status) && !isTerminalCardStatus(existingRec.status)) {
      return true;
    }

    const toolName = String(incomingRec.toolName ?? incomingRec.name ?? existingRec.toolName ?? existingRec.name ?? '');
    if (
      existing.role === 'tool_use' &&
      toolName !== 'update_plan' &&
      isEmptyToolInput(existingRec.input) &&
      !isEmptyToolInput(incomingRec.input)
    ) {
      return true;
    }
  }

  if (
    existing.role === 'tool_result' &&
    typeof existing.content === 'string' &&
    typeof incoming.content === 'string' &&
    incoming.content.length > existing.content.length
  ) {
    return true;
  }

  return false;
}

/**
 * Merges a pushed authoritative message into the current transcript, replacing any
 * optimistic placeholder that shares the same `clientId` (optimistic items lack `id`),
 * or updating an existing persisted row in place when Desktop re-broadcasts an updated
 * `local-db:messages:created` row (e.g. ACP `acpInputPatch`, `update_plan`, `ask_user` /
 * `plan_review` status transitions).
 */
export function upsertPushedMessage(
  prev: readonly RawMessage[],
  incoming: RawMessage,
  opts?: { preserveNewerExisting?: boolean; onAmbiguousConflict?: () => void },
): RawMessage[] {
  const idx = incoming.id
    ? prev.findIndex(
        (m) => m.id === incoming.id || (Boolean(incoming.clientId) && m.clientId === incoming.clientId),
      )
    : incoming.clientId
      ? prev.findIndex((m) => m.clientId === incoming.clientId)
      : -1;
  if (idx >= 0) {
    const existing = prev[idx]!;
    if (existing.id && !incoming.id) {
      return prev as RawMessage[];
    }
    const merged: RawMessage =
      incoming.rowid === undefined && existing.rowid !== undefined
        ? { ...incoming, rowid: existing.rowid }
        : incoming;
    if (
      existing.id === merged.id &&
      existing.clientId === merged.clientId &&
      existing.role === merged.role &&
      existing.toolUseId === merged.toolUseId &&
      existing.createdAt === merged.createdAt &&
      existing.rowid === merged.rowid &&
      sameOptionalValue(existing.content, merged.content) &&
      sameOptionalValue(existing.agentMeta, merged.agentMeta)
    ) {
      return prev as RawMessage[];
    }
    if (opts?.preserveNewerExisting && existing.id && !isMidFlightPushStrictlyNewer(existing, incoming)) {
      opts.onAmbiguousConflict?.();
      return prev as RawMessage[];
    }
    const next = [...prev];
    next[idx] = merged;
    return next;
  }
  return [...prev, incoming];
}
