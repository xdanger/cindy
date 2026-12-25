import { isThreadOnDevice } from './threadKey';
import type { UnsentInputMutation } from '@cindy/device-link';
import { createHostTurnTracker } from '@cindy/maker-shared';
import { applyLivePlanRewrite, type LivePlanRewrite } from './agentPlan';
import { api } from './api';
import {
  applyHistoryWorkPatchToMessages,
  HISTORY_WORK_ROLE,
  isBufferedPushCoveredByHistoryWork,
  isMessageCoveredByHistoryWork,
} from './historyView';
import { shouldOptimisticallyDropInteraction } from './interactionQuestionModel';
import { sameLiveGeneration, type LiveGeneration } from './liveGeneration';
import {
  applyRevalidatedOlderPage,
  parseMessageTimestamp,
  removeDeletedMessages,
} from './messageOrder';
import {
  sameBackgroundToolWaitStatus,
  type BackgroundToolWaitStatus,
} from './backgroundToolWait';
import { sameModelRetryProgress, settlesMakerTurn, type ModelRetryProgress } from './modelRetry';
import {
  resolveSessionPatchModelSwitchIntent,
  shouldAcceptInputProjection,
} from './net/browserRuntime';
import {
  isHostTurnPushAccepted,
  observeForegroundHostTurn,
  readRemotePush,
  type RemotePushInput,
} from './net/remoteEvents';
import {
  sameSessionUsage,
  type ThreadLiveSnapshot,
  type ThreadSessionUsageSnapshot,
} from './net/threadLiveState';
import { toolProcessMediaCount, upsertPushedMessage } from './pendingThreadCreation';
import { classifyActivityPhase, type ClassifiedActivityPhase } from './pwa';
import type { ReadReceiptGate } from './readReceipt';
import {
  applyStreamingText,
  EMPTY_STREAMING,
  markStreamingSettling,
  reconcileStreamingOnAssistantMessage,
  reconcileStreamingWithMessages,
  sameStreamingState,
  sameStructuredValue,
  type StreamingState,
} from './streamingReconcile';
import { parsePluginPageActivityPhase, type PluginPageActivityPhase } from './pluginPageActivity';
import { parseThreadTaskMove } from './taskMoveRecord';
import { applyTurnCostPatchToMessages } from './transcriptModel';
import type {
  InteractionRequest,
  PendingInteractionEntry,
  QueuedInputItem,
  RawMessage,
  ThreadInputProjection,
  ThreadModelSwitchIntent,
  UnifiedThread,
} from './types';

export interface ThreadSessionModelRetry {
  threadId: string;
  progress: ModelRetryProgress;
}

export interface ThreadSessionBackgroundToolWait {
  threadId: string;
  status: BackgroundToolWaitStatus;
}

export interface ThreadSessionLiveGeneration {
  threadId: string;
  generation: LiveGeneration;
}

export interface ThreadLiveTelemetrySource {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => ThreadSessionLiveGeneration | null;
}

export interface ThreadSessionUsage {
  threadId: string;
  usage: ThreadSessionUsageSnapshot;
}

export interface ThreadSessionSnapshot {
  threadId: string | null;
  messages: RawMessage[];
  streaming: StreamingState;
  pendingInteractions: PendingInteractionEntry[];
  pendingInteractionsKnown: boolean;
  inputProjection: ThreadInputProjection | null;
  modelSwitchIntent: ThreadModelSwitchIntent | null;
  inTurn: boolean;
  modelRetry: ThreadSessionModelRetry | null;
  backgroundToolWait: ThreadSessionBackgroundToolWait | null;
  sessionUsage: ThreadSessionUsage | null;
  awaitingTurnStart: boolean;
  loadingMessages: boolean;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  freshHistoryThreadId: string | null;
  freshHistoryRev: number;
  historyLoadsRev: number;
  workDetailsInvalidationRev: number;
}

export type ThreadSessionPatch = Partial<ThreadSessionSnapshot> & {
  liveGeneration?: ThreadSessionLiveGeneration | null;
};

export type ThreadSessionRemotePushInput = RemotePushInput;

export interface ThreadSessionActivityInfo {
  classified: ClassifiedActivityPhase;
  running: boolean;
  attention: boolean | undefined;
  completionToken: string | undefined;
}

export interface ThreadSessionRemotePushCallbacks {
  bumpInteractionLiveRev?: boolean;
  bumpInputProjectionLiveRev?: boolean;
  acceptActivityPhaseAliases?: boolean;
  markIdleOnTurnStop?: boolean;
  matchMissingThreadKeyOnDismiss?: boolean;
  onModelSwitchIntent?: (threadId: string, intent: ThreadModelSwitchIntent | null) => void;
  onSessionCleared?: (threadId: string, nextClearedAt: number | null) => void;
  onActivity?: (threadId: string, info: ThreadSessionActivityInfo) => void;
  onBeforeMessagesDeleted?: (threadId: string) => void;
  onReloadMessages: (
    threadId: string,
    reason: string,
    opts: { silent: boolean; forceReplace?: boolean },
  ) => void;
  onScheduleCoalescedRefresh: (threadId: string, reason: string) => void;
  onTurnSettled?: (threadId: string, reason: string) => void;
  onClearAwaitingTurnStart: () => void;
}

export interface ThreadHistoryRevalidationInput {
  threadId: string;
  anchorId: string;
  previousIds: string[];
  messages: RawMessage[];
  hasMoreOlder: boolean;
}

const SESSION_MODEL_FIELDS = [
  'agentKind',
  'model',
  'providerId',
  'agentDeviceId',
  'effort',
  'fastMode',
  'permissionMode',
  'remoteHostId',
  'source',
  'taskMove',
  'pluginPageActivityPhase',
] as const;

export type SessionModelField = (typeof SESSION_MODEL_FIELDS)[number];

const TRIMMED_STRING_MODEL_FIELDS = [
  'agentKind',
  'model',
  'providerId',
  'agentDeviceId',
  'effort',
  'permissionMode',
  'remoteHostId',
  'source',
] as const;

function readTrimmedStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export class SessionModelFieldRevisions {
  private readonly patchRevs = new Map<string, number>();
  private readonly fieldRevs = new Map<string, Map<string, number>>();
  private readonly pluginPagePhases = new Map<string, PluginPageActivityPhase>();
  private nextRev = 0;

  getPatchRev(threadId: string): number {
    return this.patchRevs.get(threadId) ?? 0;
  }

  getFieldRev(threadId: string, field: SessionModelField): number {
    return this.fieldRevs.get(threadId)?.get(field) ?? 0;
  }

  delete(threadId: string): void {
    this.patchRevs.delete(threadId);
    this.fieldRevs.delete(threadId);
    this.pluginPagePhases.delete(threadId);
  }

  deleteDevice(deviceId: string, exceptThreadIds?: ReadonlySet<string>): void {
    for (const threadId of this.patchRevs.keys()) {
      if (!exceptThreadIds?.has(threadId) && isThreadOnDevice(threadId, deviceId)) {
        this.patchRevs.delete(threadId);
      }
    }
    for (const threadId of this.fieldRevs.keys()) {
      if (!exceptThreadIds?.has(threadId) && isThreadOnDevice(threadId, deviceId)) {
        this.fieldRevs.delete(threadId);
      }
    }
    for (const threadId of this.pluginPagePhases.keys()) {
      if (!exceptThreadIds?.has(threadId) && isThreadOnDevice(threadId, deviceId)) {
        this.pluginPagePhases.delete(threadId);
      }
    }
  }

  clear(): void {
    this.patchRevs.clear();
    this.fieldRevs.clear();
    this.pluginPagePhases.clear();
  }

  preparePatch(
    targetThreadId: string,
    rawPatch: Record<string, unknown> | null | undefined,
    opts?: {
      authoritative?: boolean;
      readStartedAtRev?: number;
      freshRead?: true;
      sessionKnown?: boolean;
      sideChatCreatedAt?: number;
    },
  ): ((thread: UnifiedThread) => UnifiedThread) | null {
    if (!rawPatch || typeof rawPatch !== 'object') return null;
    const patch: Record<string, unknown> =
      opts?.freshRead && !('taskMove' in rawPatch) ? { ...rawPatch, taskMove: null } : rawPatch;
    const presentFields = SESSION_MODEL_FIELDS.filter((field) => field in patch);
    const sideChatCreatedAt = opts?.sideChatCreatedAt;
    if (presentFields.length === 0 && sideChatCreatedAt === undefined) return null;

    let perField = this.fieldRevs.get(targetThreadId);
    if (opts?.authoritative) {
      const nextRev = ++this.nextRev;
      this.patchRevs.set(targetThreadId, nextRev);
      if (!perField) {
        perField = new Map();
        this.fieldRevs.set(targetThreadId, perField);
      }
      for (const field of presentFields) {
        perField.set(field, nextRev);
      }
    }

    const patchedPluginPagePhase = parsePluginPageActivityPhase(patch.pluginPageActivityPhase);
    if (opts?.authoritative && patchedPluginPagePhase) {
      this.pluginPagePhases.set(targetThreadId, patchedPluginPagePhase);
    }

    const canApplyField = (field: SessionModelField): boolean => {
      if (!(field in patch)) return false;
      if (opts?.readStartedAtRev === undefined || !perField) return true;
      return (perField.get(field) ?? 0) <= opts.readStartedAtRev;
    };

    return (thread: UnifiedThread): UnifiedThread => {
      if (thread.id !== targetThreadId) return thread;
      const next: UnifiedThread = { ...thread };
      let changed = false;
      for (const field of TRIMMED_STRING_MODEL_FIELDS) {
        if (!canApplyField(field)) continue;
        const val = readTrimmedStringOrNull(patch[field]);
        if ((next[field] ?? null) !== val) {
          next[field] = val;
          changed = true;
        }
      }
      if (canApplyField('fastMode')) {
        const val =
          patch.fastMode === true || patch.fastMode === 'ultrafast' ? patch.fastMode : false;
        if ((next.fastMode ?? false) !== val) {
          next.fastMode = val;
          changed = true;
        }
      }
      if (canApplyField('taskMove')) {
        const val = parseThreadTaskMove(patch.taskMove);
        if (JSON.stringify(next.taskMove ?? null) !== JSON.stringify(val)) {
          next.taskMove = val;
          changed = true;
        }
      }
      if (opts?.authoritative || (opts?.freshRead && opts.sessionKnown !== false)) {
        const val = canApplyField('pluginPageActivityPhase')
          ? patchedPluginPagePhase
          : 'pluginPageActivityPhase' in patch
            ? this.pluginPagePhases.get(targetThreadId)
            : undefined;
        if (val && next.pluginPageActivityPhase !== val) {
          next.pluginPageActivityPhase = val;
          changed = true;
        }
      }
      if (sideChatCreatedAt !== undefined && next.sideChatCreatedAt !== sideChatCreatedAt) {
        next.sideChatCreatedAt = sideChatCreatedAt;
        changed = true;
      }
      return changed ? next : thread;
    };
  }
}

export function createEmptyThreadSessionSnapshot(
  initialPendingInteractionsKnown = false,
): ThreadSessionSnapshot {
  return {
    threadId: null,
    messages: [],
    streaming: EMPTY_STREAMING,
    pendingInteractions: [],
    pendingInteractionsKnown: initialPendingInteractionsKnown,
    inputProjection: null,
    modelSwitchIntent: null,
    inTurn: false,
    modelRetry: null,
    backgroundToolWait: null,
    sessionUsage: null,
    awaitingTurnStart: false,
    loadingMessages: false,
    hasMoreOlder: false,
    loadingOlder: false,
    freshHistoryThreadId: null,
    freshHistoryRev: 0,
    historyLoadsRev: 0,
    workDetailsInvalidationRev: 0,
  };
}

export function isLiveSnapshotActive(snap: ThreadLiveSnapshot): boolean {
  return Boolean(snap.inTurn || (hasStreamingContent(snap.streaming) && !snap.streaming.settling));
}

function hasStreamingContent(streaming: StreamingState): boolean {
  return Boolean(
    streaming.text ||
      streaming.thinking ||
      streaming.tools.length > 0 ||
      (streaming.timeline?.length ?? 0) > 0,
  );
}

function samePendingInteractions(
  prev: readonly PendingInteractionEntry[],
  next: readonly PendingInteractionEntry[],
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]!;
    const b = next[i]!;
    if (a === b) continue;
    if (a.request && a.request === b.request && a.requestId === b.requestId) continue;
    if (!sameStructuredValue(a, b)) return false;
  }
  return true;
}

function sameSessionLiveGeneration(
  prev: ThreadSessionLiveGeneration | null,
  next: ThreadSessionLiveGeneration | null,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return prev.threadId === next.threadId && sameLiveGeneration(prev.generation, next.generation);
}

function sameModelRetry(
  prev: ThreadSessionModelRetry | null,
  nextThreadId: string,
  next: ModelRetryProgress | null | undefined,
): boolean {
  if (!next) return prev === null;
  return (
    prev !== null &&
    prev.threadId === nextThreadId &&
    sameModelRetryProgress(prev.progress, next)
  );
}

function sameSessionBackgroundToolWait(
  prev: ThreadSessionBackgroundToolWait | null,
  nextThreadId: string,
  next: BackgroundToolWaitStatus | null | undefined,
): boolean {
  if (!next) return prev === null;
  return (
    prev !== null &&
    prev.threadId === nextThreadId &&
    sameBackgroundToolWaitStatus(prev.status, next)
  );
}

export function upsertPendingInteraction(
  prev: PendingInteractionEntry[],
  request: InteractionRequest,
  persistId?: string,
): PendingInteractionEntry[] {
  const existingIndex = prev.findIndex(
    (entry) => (entry.request?.requestId ?? entry.requestId) === request.requestId,
  );
  const existing = prev[existingIndex];
  const entryPersistId = persistId ?? existing?.persistId;
  const nextEntry = { request, ...(entryPersistId ? { persistId: entryPersistId } : {}) };
  if (existingIndex < 0) return [...prev, nextEntry];
  if (
    typeof existing?.request?.revision === 'number' &&
    typeof request.revision === 'number' &&
    request.revision < existing.request.revision
  ) {
    return prev;
  }
  return prev.map((entry, index) => (index === existingIndex ? nextEntry : entry));
}

export function dismissPendingInteraction(
  prev: PendingInteractionEntry[],
  requestId: string,
): PendingInteractionEntry[] {
  const next = prev.filter((entry) => (entry.request?.requestId ?? entry.requestId) !== requestId);
  return next.length === prev.length ? prev : next;
}

export { shouldOptimisticallyDropInteraction };

export function recordLivePlanRewrite(
  prev: readonly LivePlanRewrite[],
  threadId: string,
  rev: number,
  data: Record<string, unknown> | undefined,
): LivePlanRewrite[] {
  if (!data || (data.name ?? data.toolName) !== 'update_plan') {
    return prev as LivePlanRewrite[];
  }
  const toolUseId = data.toolUseId ?? data.id ?? data.callId;
  return [
    ...prev.filter(
      (held) =>
        held.threadId === threadId &&
        (held.event.toolUseId ?? held.event.id ?? held.event.callId) !== toolUseId,
    ),
    { threadId, rev, event: data },
  ];
}

export function filterMessagesAfterClear(
  messages: RawMessage[],
  clearedAt: number | null,
): RawMessage[] {
  if (clearedAt === null) return messages;
  return messages.filter((message) => {
    const ts = parseMessageTimestamp(message.createdAt);
    return ts !== null && ts > clearedAt;
  });
}

export function trimMessagesToWindow(
  messages: RawMessage[],
  minMessages: number,
  keepMessages: number,
): RawMessage[] | null {
  if (messages.length <= minMessages) return null;
  return messages.slice(messages.length - keepMessages);
}

export function classifyThreadActivityPhase(
  phase: string,
  includeAliases = false,
): ClassifiedActivityPhase {
  const canonical = classifyActivityPhase(phase);
  if (canonical !== 'other' || !includeAliases) return canonical;
  const lower = phase.toLowerCase();
  const normalizedCanonical = classifyActivityPhase(lower);
  if (normalizedCanonical !== 'other') return normalizedCanonical;
  if (lower === 'streaming' || lower === 'tool' || lower === 'thinking') {
    return 'running';
  }
  if (lower === 'awaiting_interaction' || lower === 'interaction') {
    return 'interaction';
  }
  if (lower === 'done' || lower === 'idle') {
    return 'completed';
  }
  if (lower === 'failed') {
    return 'error';
  }
  return 'other';
}

export function observeActivityReadReceipt(
  gate: ReadReceiptGate,
  threadId: string,
  classified: ClassifiedActivityPhase,
  attention: boolean | undefined,
  completionToken: string | undefined,
): boolean {
  if (classified === 'running' || classified === 'interaction') {
    gate.releaseManualUnreadHold(threadId);
  }
  const releasedForError =
    classified === 'error' &&
    attention === true &&
    gate.releaseManualUnreadHold(threadId, { oweIfAttention: true });
  const listNeedsAttention = classified === 'interaction' || attention === true;
  const attentionRose =
    (listNeedsAttention || attention === false || classified !== 'other') &&
    gate.observeAttention(threadId, listNeedsAttention);
  const newResult =
    completionToken !== undefined && gate.observeResult(threadId, completionToken);
  return releasedForError || attentionRose || newResult;
}

export function createSharedThreadInputActions(
  getActiveThreadId: () => string | null,
  applyInputProjection: (threadId: string, next: ThreadInputProjection | null) => boolean,
) {
  return {
    onClearInputError: async (expectedTailRecoveryId?: string) => {
      const targetId = getActiveThreadId();
      if (!targetId) return;
      const proj = await api.clearThreadInputError(targetId, expectedTailRecoveryId);
      if (proj) applyInputProjection(targetId, proj);
    },
    onCancelAutoContinue: async () => {
      const targetId = getActiveThreadId();
      if (!targetId) return;
      const proj = await api.cancelThreadAutoContinue(targetId);
      if (proj) applyInputProjection(targetId, proj);
    },
    onRemoveQueuedInput: async (clientId: string) => {
      const targetId = getActiveThreadId();
      if (!targetId) return;
      const proj = await api.removeQueuedInput(targetId, clientId);
      if (proj) applyInputProjection(targetId, proj);
    },
    onMoveQueuedInput: async (clientId: string, anchorId: string, direction: 'up' | 'down') => {
      const targetId = getActiveThreadId();
      if (!targetId) return;
      const proj = await api.moveQueuedInput(targetId, clientId, anchorId, direction);
      if (proj) applyInputProjection(targetId, proj);
    },
    onWithdrawQueuedInput: async (
      targetThreadId: string,
      clientId: string,
      opts?: { hadEditLock?: boolean },
    ) => {
      const res = await api.withdrawQueuedInput(targetThreadId, clientId, opts);
      if (res.inputProjection) applyInputProjection(targetThreadId, res.inputProjection);
      return res;
    },
    onGetQueuedInputReceipt: async (
      targetThreadId: string,
      clientId: string,
      opts?: { hadEditLock?: boolean; sinceTimestamp?: number },
    ) => {
      const res = await api.getQueuedInputReceipt(targetThreadId, clientId, opts);
      if (res.inputProjection) applyInputProjection(targetThreadId, res.inputProjection);
      return res;
    },
    onSetQueuedInputEditLock: async (
      targetThreadId: string,
      clientId: string,
      locked: boolean,
      options?: { editLockId?: string },
    ) => {
      const proj = await api.setQueuedInputEditLock(targetThreadId, clientId, locked, options);
      if (proj) applyInputProjection(targetThreadId, proj);
      return proj;
    },
    onSteerQueuedInput: async (item: QueuedInputItem) => {
      const targetId = getActiveThreadId();
      if (!targetId) return false;
      const res = await api.steerQueuedInput(targetId, {
        clientId: item.clientId,
        text: item.text,
        files: item.files,
        slashCommandRanges: item.slashCommandRanges,
      });
      if (res.inputProjection) applyInputProjection(targetId, res.inputProjection);
      return res.steered;
    },
    onMutateUnsentInputSimple: async (mutation: UnsentInputMutation) => {
      const targetId = getActiveThreadId();
      if (!targetId) return;
      const proj = await api.mutateUnsentInput(targetId, mutation);
      if (proj) applyInputProjection(targetId, proj);
    },
  };
}

export class ThreadSessionStore {
  private snapshot: ThreadSessionSnapshot;
  private structuralSnapshot: ThreadSessionSnapshot;
  private telemetrySnapshot: ThreadSessionLiveGeneration | null = null;
  private targetThreadId: string | null = null;
  private readonly hostTurns = createHostTurnTracker();
  private readonly listeners = new Set<() => void>();
  private readonly telemetryListeners = new Set<() => void>();
  private batchDepth = 0;
  private dirty = false;
  private immediateDirty = false;
  private telemetryDirty = false;
  private emitFrame: number | null = null;

  readonly telemetrySource: ThreadLiveTelemetrySource;
  clearedAt: number | null = null;
  liveRevision = 0;
  freshRevision = 0;
  livePlanRewrites: LivePlanRewrite[] = [];
  readonly historyLoadsInFlight = new Map<string, number>();

  constructor(initialPendingInteractionsKnown = false) {
    const initial = createEmptyThreadSessionSnapshot(initialPendingInteractionsKnown);
    this.snapshot = initial;
    this.structuralSnapshot = initial;
    this.telemetrySource = {
      subscribe: this.subscribeTelemetry,
      getSnapshot: this.getTelemetrySnapshot,
    };
  }

  getSnapshot = (): ThreadSessionSnapshot => this.snapshot;

  getStructuralSnapshot = (): ThreadSessionSnapshot => this.structuralSnapshot;

  getTelemetrySnapshot = (): ThreadSessionLiveGeneration | null => this.telemetrySnapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.emitFrame !== null) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(this.emitFrame);
        }
        this.emitFrame = null;
        this.dirty = false;
        this.immediateDirty = false;
      }
    };
  };

  subscribeTelemetry = (listener: () => void): (() => void) => {
    this.telemetryListeners.add(listener);
    return () => {
      this.telemetryListeners.delete(listener);
    };
  };

  flush = (): void => {
    if (this.emitFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.emitFrame);
    }
    this.emitFrame = null;
    if (this.dirty) {
      this.dirty = false;
      this.immediateDirty = false;
      this.emit();
    }
    this.flushTelemetry();
  };

  getTargetThreadId(): string | null {
    return this.targetThreadId;
  }

  setTargetThreadIdSilently(threadId: string | null): void {
    if (this.targetThreadId && this.targetThreadId !== threadId) {
      this.hostTurns.forget(this.targetThreadId);
    }
    this.targetThreadId = threadId;
  }

  setThreadId(threadId: string | null): void {
    if (this.targetThreadId && this.targetThreadId !== threadId) {
      this.hostTurns.forget(this.targetThreadId);
    }
    this.targetThreadId = threadId;
    if (this.telemetrySnapshot && this.telemetrySnapshot.threadId !== threadId) {
      this.patch({ threadId, liveGeneration: null });
    } else {
      this.patch({ threadId });
    }
  }

  batch(fn: () => void): void {
    this.batchDepth += 1;
    try {
      fn();
    } finally {
      this.batchDepth -= 1;
      if (this.batchDepth === 0) {
        if (this.dirty) {
          this.scheduleOrFlushEmit();
        }
        if (this.telemetryDirty) {
          this.flushTelemetry();
        }
      }
    }
  }

  patch(partial: ThreadSessionPatch): void {
    let changed = false;
    let structuralChanged = false;
    let needsImmediate = false;
    const current = this.snapshot;
    let next: Record<string, unknown> | null = null;
    if ('liveGeneration' in partial) {
      const nextTelemetry = partial.liveGeneration ?? null;
      if (!sameSessionLiveGeneration(this.telemetrySnapshot, nextTelemetry)) {
        this.telemetrySnapshot = nextTelemetry;
        this.telemetryDirty = true;
      }
    }
    for (const key of Object.keys(partial) as Array<keyof ThreadSessionPatch>) {
      if (key === 'liveGeneration') continue;
      const value = partial[key];
      if (key === 'streaming') {
        if (value === undefined || sameStreamingState(current.streaming, value as StreamingState)) {
          continue;
        }
        if (!next) next = { ...current };
        next[key] = value;
        changed = true;
        if (
          hasStreamingContent(current.streaming) !== hasStreamingContent(value as StreamingState) ||
          Boolean(current.streaming.settling) !== Boolean((value as StreamingState).settling)
        ) {
          needsImmediate = true;
        }
        continue;
      }
      if (!Object.is(current[key], value)) {
        if (!next) next = { ...current };
        next[key] = value;
        changed = true;
        structuralChanged = true;
        needsImmediate = true;
      }
    }
    if (changed && next) {
      const committed = next as unknown as ThreadSessionSnapshot;
      this.snapshot = committed;
      if (structuralChanged) {
        this.structuralSnapshot = committed;
      }
      this.dirty = true;
      if (needsImmediate) {
        this.immediateDirty = true;
      }
    }
    if (this.batchDepth === 0) {
      if (this.dirty) {
        this.scheduleOrFlushEmit();
      }
      if (this.telemetryDirty) {
        this.flushTelemetry();
      }
    }
  }

  setMessages(messages: RawMessage[]): void {
    this.patch({ messages });
  }

  updateMessages(updater: (prev: RawMessage[]) => RawMessage[]): void {
    const prev = this.snapshot.messages;
    const next = updater(prev);
    if (next !== prev) {
      this.patch({ messages: next });
    }
  }

  setStreaming(streaming: StreamingState): void {
    this.patch({ streaming });
  }

  updateStreaming(updater: (prev: StreamingState) => StreamingState): void {
    const prev = this.snapshot.streaming;
    const next = updater(prev);
    if (next !== prev) {
      this.patch({ streaming: next });
    }
  }

  setPendingInteractions(pendingInteractions: PendingInteractionEntry[]): void {
    this.patch({ pendingInteractions });
  }

  updatePendingInteractions(
    updater: (prev: PendingInteractionEntry[]) => PendingInteractionEntry[],
  ): void {
    const prev = this.snapshot.pendingInteractions;
    const next = updater(prev);
    if (next !== prev) {
      this.patch({ pendingInteractions: next });
    }
  }

  applyInputProjection = (
    targetThreadId: string,
    next: ThreadInputProjection | null,
  ): boolean => {
    if (this.targetThreadId !== targetThreadId || !next) return false;
    if (!shouldAcceptInputProjection(this.snapshot.inputProjection, next)) return false;
    this.patch({ inputProjection: next });
    return true;
  };

  markInputProjectionTurnIdle = (targetThreadId: string): void => {
    if (this.targetThreadId !== targetThreadId) return;
    const cur = this.snapshot.inputProjection;
    if (!cur || cur.turnInProgress !== true) return;
    this.patch({ inputProjection: { ...cur, turnInProgress: false } });
  };

  clearLiveGenerationFor(threadIds: readonly string[]): void {
    const current = this.telemetrySnapshot;
    if (!current || !threadIds.includes(current.threadId)) return;
    this.patch({ liveGeneration: null });
  }

  beginHistoryLoad(threadId: string): void {
    this.historyLoadsInFlight.set(threadId, (this.historyLoadsInFlight.get(threadId) ?? 0) + 1);
    this.patch({ historyLoadsRev: this.snapshot.historyLoadsRev + 1 });
  }

  endHistoryLoad(threadId: string): number {
    const remaining = (this.historyLoadsInFlight.get(threadId) ?? 1) - 1;
    if (remaining <= 0) {
      this.historyLoadsInFlight.delete(threadId);
    } else {
      this.historyLoadsInFlight.set(threadId, remaining);
    }
    this.patch({ historyLoadsRev: this.snapshot.historyLoadsRev + 1 });
    return remaining;
  }

  markFreshHistory(threadId: string): void {
    this.patch({
      freshHistoryThreadId: threadId,
      freshHistoryRev: this.snapshot.freshHistoryRev + 1,
    });
  }

  invalidateWorkDetails(): void {
    this.patch({ workDetailsInvalidationRev: this.snapshot.workDetailsInvalidationRev + 1 });
  }

  trimMessages(minMessages: number, keepMessages: number): boolean {
    const trimmed = trimMessagesToWindow(this.snapshot.messages, minMessages, keepMessages);
    if (!trimmed) return false;
    this.patch({ messages: trimmed, hasMoreOlder: true });
    return true;
  }

  applyLiveStateSnapshot(
    snap: ThreadLiveSnapshot,
    opts: { setInteractionsKnown: boolean; onClearAwaitingTurnStart: () => void },
  ): boolean {
    if (snap.threadId !== this.targetThreadId) return false;
    this.liveRevision += 1;
    this.freshRevision += 1;
    this.batch(() => {
      const current = this.snapshot;
      const currentTelemetry = this.telemetrySnapshot;
      let candidateStreaming = snap.streaming;
      const canRetainUnpersistedStreaming =
        !snap.backgroundStreamCleared &&
        (snap.inTurn ||
          current.inTurn ||
          Boolean(current.streaming.settling) ||
          snap.turnSettled === true);
      if (
        canRetainUnpersistedStreaming &&
        hasStreamingContent(current.streaming) &&
        !hasStreamingContent(snap.streaming) &&
        !(current.streaming.settling && snap.inTurn)
      ) {
        const unpersisted = reconcileStreamingWithMessages(
          current.streaming,
          current.messages,
          true,
        );
        if (hasStreamingContent(unpersisted)) {
          candidateStreaming = snap.inTurn ? unpersisted : markStreamingSettling(unpersisted);
        }
      }
      const nextStreaming = sameStreamingState(current.streaming, candidateStreaming)
        ? current.streaming
        : candidateStreaming;
      const nextModelRetry = sameModelRetry(current.modelRetry, snap.threadId, snap.modelRetry)
        ? current.modelRetry
        : snap.modelRetry
          ? { threadId: snap.threadId, progress: snap.modelRetry }
          : null;
      const nextBackgroundToolWait = sameSessionBackgroundToolWait(
        current.backgroundToolWait,
        snap.threadId,
        snap.backgroundToolWait,
      )
        ? current.backgroundToolWait
        : snap.backgroundToolWait
          ? { threadId: snap.threadId, status: snap.backgroundToolWait }
          : null;
      const nextLiveGeneration = !snap.generation
        ? null
        : currentTelemetry?.threadId === snap.threadId &&
            sameLiveGeneration(currentTelemetry.generation, snap.generation)
          ? currentTelemetry
          : { threadId: snap.threadId, generation: snap.generation };
      const nextSessionUsage = !snap.sessionUsage
        ? current.sessionUsage?.threadId === snap.threadId
          ? current.sessionUsage
          : null
        : current.sessionUsage?.threadId === snap.threadId &&
            sameSessionUsage(current.sessionUsage.usage, snap.sessionUsage)
          ? current.sessionUsage
          : { threadId: snap.threadId, usage: snap.sessionUsage };
      const nextPendingInteractions = samePendingInteractions(
        current.pendingInteractions,
        snap.pendingInteractions,
      )
        ? current.pendingInteractions
        : snap.pendingInteractions;
      this.patch({
        streaming: nextStreaming,
        inTurn: snap.inTurn,
        modelRetry: nextModelRetry,
        backgroundToolWait: nextBackgroundToolWait,
        liveGeneration: nextLiveGeneration,
        sessionUsage: nextSessionUsage,
        pendingInteractions: nextPendingInteractions,
        ...(opts.setInteractionsKnown ? { pendingInteractionsKnown: true } : {}),
      });
      if (isLiveSnapshotActive(snap)) {
        opts.onClearAwaitingTurnStart();
      }
      if (
        snap.inputProjection &&
        !sameStructuredValue(current.inputProjection, snap.inputProjection)
      ) {
        this.applyInputProjection(snap.threadId, snap.inputProjection);
      }
    });
    return true;
  }

  applyHistoryRevalidation(
    reval: ThreadHistoryRevalidationInput,
    beforeApply?: () => void,
  ): boolean {
    if (reval.threadId !== this.targetThreadId) return false;
    const applied = applyRevalidatedOlderPage(this.snapshot.messages, reval);
    if (!applied) return false;
    beforeApply?.();
    this.patch({
      messages: applied.messages,
      ...(applied.syncHasMoreOlder ? { hasMoreOlder: applied.hasMoreOlder } : {}),
    });
    return true;
  }

  applyRemotePush(
    rawPush: ThreadSessionRemotePushInput,
    callbacks: ThreadSessionRemotePushCallbacks,
  ): boolean {
    const activeId = this.targetThreadId;
    if (!activeId) return false;
    const push = readRemotePush(rawPush);
    if (!push) return false;

    if (push.kind === 'interaction-dismissed') {
      const matches =
        push.threadId === activeId ||
        (callbacks.matchMissingThreadKeyOnDismiss === true &&
          push.threadId === null &&
          isThreadOnDevice(activeId, push.deviceId));
      if (!matches) return false;
      if (callbacks.bumpInteractionLiveRev) this.liveRevision += 1;
      this.freshRevision += 1;
      this.updatePendingInteractions((prev) => dismissPendingInteraction(prev, push.requestId));
      return true;
    }

    if (push.threadId !== activeId) return false;

    switch (push.kind) {
      case 'message-turn-cost':
      case 'message-model-mismatch':
        this.updateMessages(
          (prev) => applyTurnCostPatchToMessages(prev, push.clientId, push.patch) ?? prev,
        );
        return true;
      case 'session-patched': {
        if (push.status === 'deleted') {
          this.hostTurns.forget(activeId);
        }
        const patch = push.patch;
        if (!patch) return false;
        let shouldReloadCleared = false;
        this.batch(() => {
          const intentUpdate = resolveSessionPatchModelSwitchIntent(patch);
          if (intentUpdate.present) {
            if (callbacks.onModelSwitchIntent) {
              callbacks.onModelSwitchIntent(activeId, intentUpdate.intent);
            } else {
              this.patch({ modelSwitchIntent: intentUpdate.intent });
            }
          }
          if (push.hasClearedAt && push.clearedAt !== this.clearedAt) {
            this.clearedAt = push.clearedAt;
            callbacks.onSessionCleared?.(activeId, push.clearedAt);
            this.patch({
              hasMoreOlder: false,
              messages: filterMessagesAfterClear(this.snapshot.messages, push.clearedAt),
              ...(this.snapshot.streaming.settling ? { streaming: EMPTY_STREAMING } : {}),
            });
            shouldReloadCleared = true;
          }
        });
        if (shouldReloadCleared) {
          callbacks.onReloadMessages(activeId, 'sessions:cleared', {
            silent: true,
            forceReplace: true,
          });
        }
        return true;
      }
      case 'session-activity': {
        this.liveRevision += 1;
        this.freshRevision += 1;
        const classified = callbacks.acceptActivityPhaseAliases
          ? classifyThreadActivityPhase(push.phase, true)
          : push.classified;
        const running = classified === 'running';
        this.batch(() => {
          callbacks.onClearAwaitingTurnStart();
          this.patch({
            inTurn: running,
            ...(!running ? { backgroundToolWait: null } : {}),
          });
          if (!running && callbacks.markIdleOnTurnStop) {
            this.markInputProjectionTurnIdle(activeId);
          }
        });
        callbacks.onActivity?.(activeId, {
          classified,
          running,
          attention: push.attention,
          completionToken: push.completionToken,
        });
        return true;
      }
      case 'session-sync':
        this.batch(() => {
          if (push.textEvent) {
            this.liveRevision += 1;
            this.freshRevision += 1;
            const snapshotText = push.textEvent.text;
            this.updateStreaming((prev) =>
              applyStreamingText(prev, { chunk: snapshotText, full: true, persistId: push.persistId }),
            );
            const stillRunning = !push.textEvent.isFinal;
            callbacks.onClearAwaitingTurnStart();
            this.patch({
              inTurn: stillRunning,
              ...(!stillRunning ? { backgroundToolWait: null } : {}),
            });
            if (!stillRunning && callbacks.markIdleOnTurnStop) {
              this.markInputProjectionTurnIdle(activeId);
            }
          } else if (push.resyncRequired) {
            this.liveRevision += 1;
            this.freshRevision += 1;
            this.setStreaming(EMPTY_STREAMING);
          }
        });
        if (push.resyncRequired) {
          callbacks.onReloadMessages(activeId, 'session-sync:resync', { silent: true });
        }
        return true;
      case 'interaction-request':
        if (callbacks.bumpInteractionLiveRev) this.liveRevision += 1;
        this.freshRevision += 1;
        this.batch(() => {
          this.updatePendingInteractions((prev) =>
            upsertPendingInteraction(prev, push.request, push.persistId),
          );
          this.patch({ pendingInteractionsKnown: true });
        });
        return true;
      case 'input-projection':
        if (callbacks.bumpInputProjectionLiveRev) this.liveRevision += 1;
        this.batch(() => {
          if (push.projection && this.applyInputProjection(activeId, push.projection)) {
            if (push.projection.turnInProgress === false) {
              callbacks.onClearAwaitingTurnStart();
              this.patch({ inTurn: false, backgroundToolWait: null });
            }
          }
        });
        return true;
      case 'messages-deleted': {
        const hasFoldedWork = this.snapshot.messages.some((message) => message.role === HISTORY_WORK_ROLE);
        this.batch(() => {
          callbacks.onBeforeMessagesDeleted?.(activeId);
          if (hasFoldedWork) this.invalidateWorkDetails();
          if (push.deletedIds.size > 0) {
            const filtered = removeDeletedMessages(this.snapshot.messages, push.deletedIds);
            if (filtered !== this.snapshot.messages) this.setMessages(filtered);
          }
          if (this.snapshot.streaming.settling) {
            this.setStreaming(EMPTY_STREAMING);
          }
        });
        callbacks.onReloadMessages(activeId, 'messages:deleted', {
          silent: true,
          forceReplace: !(push.deletedIds.size > 0 && !hasFoldedWork),
        });
        return true;
      }
      case 'history-work-patch': {
        this.freshRevision += 1;
        const applied = applyHistoryWorkPatchToMessages(this.snapshot.messages, push.patch);
        if (applied.matched) {
          this.setMessages(applied.messages);
        } else {
          callbacks.onScheduleCoalescedRefresh(activeId, 'history-work-patch-resync');
        }
        return true;
      }
      case 'history-view-changed':
        this.freshRevision += 1;
        callbacks.onScheduleCoalescedRefresh(activeId, 'history-view-changed');
        return true;
      case 'message-created': {
        const msg = push.message;
        this.freshRevision += 1;
        let needsMediaRefresh = false;
        this.batch(() => {
          this.updateMessages((prev) => {
            const hasProcessMedia = msg.role === 'tool_result' && toolProcessMediaCount(msg.content) > 0;
            const heldOrPaired =
              hasProcessMedia &&
              prev.some(
                (m) =>
                  (Boolean(msg.id) && m.id === msg.id) ||
                  (Boolean(msg.toolUseId) && m.role === 'tool_use' && m.toolUseId === msg.toolUseId),
              );
            if (
              isMessageCoveredByHistoryWork(msg, prev) ||
              (hasProcessMedia && !heldOrPaired && isBufferedPushCoveredByHistoryWork(msg, prev))
            ) {
              if (hasProcessMedia) {
                needsMediaRefresh = true;
              }
              return prev;
            }
            if (hasProcessMedia && !heldOrPaired && prev.some((m) => m.role === HISTORY_WORK_ROLE)) {
              const hasLiveToolUse =
                Boolean(msg.toolUseId) &&
                (this.snapshot.streaming.timeline?.some(
                  (entry) => entry.kind === 'tool_use' && entry.tool.toolUseId === msg.toolUseId,
                ) ||
                  this.snapshot.streaming.tools.some((tool) => tool.toolUseId === msg.toolUseId));
              if (!hasLiveToolUse) {
                needsMediaRefresh = true;
              }
            }
            return upsertPushedMessage(prev, msg);
          });
          if (msg.role === 'assistant') {
            this.updateStreaming((prev) => reconcileStreamingOnAssistantMessage(prev, msg));
          } else if (msg.role === 'user' && this.snapshot.streaming.settling) {
            this.patch({ streaming: EMPTY_STREAMING });
          }
        });
        if (needsMediaRefresh) {
          callbacks.onScheduleCoalescedRefresh(activeId, 'tool-process-media');
        }
        return true;
      }
      case 'maker-event': {
        const ev = push.event;
        if (!isHostTurnPushAccepted(push) && observeForegroundHostTurn(this.hostTurns, activeId, ev) === 'stale') {
          return false;
        }
        this.liveRevision += 1;
        this.freshRevision += 1;
        if (ev.type === 'tool_use') {
          this.livePlanRewrites = recordLivePlanRewrite(
            this.livePlanRewrites,
            activeId,
            this.liveRevision,
            ev.data,
          );
          this.updateMessages((prev) => applyLivePlanRewrite(prev, ev.data) as RawMessage[]);
        } else if (settlesMakerTurn(ev)) {
          this.livePlanRewrites = [];
          this.batch(() => {
            callbacks.onClearAwaitingTurnStart();
            if (callbacks.markIdleOnTurnStop) {
              this.markInputProjectionTurnIdle(activeId);
            }
          });
          const reason = ev.type === 'status' ? 'maker:status-idle' : `maker:${ev.type}`;
          if (callbacks.onTurnSettled) {
            callbacks.onTurnSettled(activeId, reason);
          } else {
            callbacks.onReloadMessages(activeId, reason, { silent: true });
          }
        }
        return true;
      }
      default:
        return false;
    }
  }

  private scheduleOrFlushEmit(): void {
    if (!this.dirty) return;
    if (this.listeners.size === 0) {
      this.dirty = false;
      this.immediateDirty = false;
      return;
    }
    if (this.immediateDirty || typeof requestAnimationFrame !== 'function') {
      this.flush();
      return;
    }
    if (this.emitFrame !== null) return;
    this.emitFrame = requestAnimationFrame(() => {
      this.emitFrame = null;
      if (!this.dirty) return;
      this.dirty = false;
      this.immediateDirty = false;
      this.emit();
    });
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private flushTelemetry(): void {
    if (!this.telemetryDirty) return;
    this.telemetryDirty = false;
    if (this.telemetryListeners.size === 0) return;
    for (const listener of [...this.telemetryListeners]) {
      listener();
    }
  }
}
