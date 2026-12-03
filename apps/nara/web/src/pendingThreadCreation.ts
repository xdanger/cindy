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
  permissionMode?: string | null;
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

/**
 * Merges a pushed authoritative message into the current transcript, replacing any
 * optimistic placeholder that shares the same `clientId` (optimistic items lack `id`).
 */
export function upsertPushedMessage(
  prev: readonly RawMessage[],
  incoming: RawMessage,
): RawMessage[] {
  if (incoming.id && prev.some((m) => m.id === incoming.id)) {
    return prev as RawMessage[];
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
