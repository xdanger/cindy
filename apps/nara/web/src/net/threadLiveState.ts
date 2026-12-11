/**
 * Authoritative per-thread live execution state store (`streaming`, `inTurn`,
 * `pendingInteractions`, `inputProjection`).
 *
 * Maintained inside `BrowserNaraRuntime` on the Leader tab and mirrored to Follower tabs
 * so any window opening a thread mid-turn immediately sees identical streaming text,
 * thinking blocks, tool calls, pending approvals, and queued input projection.
 */
import {
  EMPTY_STREAMING,
  applyStreamingText,
  applyStreamingThinking,
  applyStreamingToolUse,
  reconcileStreamingWithMessages,
  type StreamingState,
} from '../streamingReconcile';
import { unwrapMessages } from '../messageOrder';
import { asRecord } from '../record';
import { resolveRemotePush, type DecodedRemotePush } from './remoteEvents';
import {
  endsMakerTurn,
  isBackgroundMakerEvent,
  settlesMakerTurn,
  isModelRetryRecoveryOutput,
  readErrorRetryProgress,
  type ModelRetryProgress,
} from '../modelRetry';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import type {
  PendingInteractionEntry,
  ThreadInputProjection,
  ThreadMessagesResponse,
} from '../types';

export interface ThreadLiveSnapshot {
  threadId: string;
  streaming: StreamingState;
  inTurn: boolean;
  pendingInteractions: PendingInteractionEntry[];
  inputProjection: ThreadInputProjection | null;
  modelRetry?: ModelRetryProgress | null;
  generation?: LiveGeneration | null;
  turnSettled?: boolean;
  updatedAt: number;
}

function cloneStreaming(s: StreamingState): StreamingState {
  return {
    text: s.text,
    thinking: s.thinking,
    tools: s.tools.map((t) => ({ ...t })),
    ...(s.timeline ? { timeline: s.timeline.map((e) => (e.kind === 'tool_use' ? { ...e, tool: { ...e.tool } } : { ...e })) } : {}),
    ...(s.nextTimelineSeq !== undefined ? { nextTimelineSeq: s.nextTimelineSeq } : {}),
    persistId: s.persistId ?? null,
    ...(s.startedAtMs !== undefined ? { startedAtMs: s.startedAtMs } : {}),
    ...(s.textStartedAtMs !== undefined ? { textStartedAtMs: s.textStartedAtMs } : {}),
    ...(s.thinkingAtTail !== undefined ? { thinkingAtTail: s.thinkingAtTail } : {}),
  };
}

function cloneProjection(p: ThreadInputProjection): ThreadInputProjection {
  return {
    ...p,
    pendingQueue: [...p.pendingQueue],
    ...(p.unsentInputs ? { unsentInputs: [...p.unsentInputs] } : {}),
    ...(p.queueEditLocks ? { queueEditLocks: [...p.queueEditLocks] } : {}),
    ...(p.steeringQueueClientIds ? { steeringQueueClientIds: [...p.steeringQueueClientIds] } : {}),
    ...(p.queueInteractionLocks ? { queueInteractionLocks: [...p.queueInteractionLocks] } : {}),
    ...(p.queueSnapshot ? { queueSnapshot: { ...p.queueSnapshot } } : {}),
    ...(p.autoResumeRecovery ? { autoResumeRecovery: { ...p.autoResumeRecovery } } : {}),
    ...(p.usageLimitWait ? { usageLimitWait: { ...p.usageLimitWait } } : {}),
    ...(p.networkRecoveryWait ? { networkRecoveryWait: { ...p.networkRecoveryWait } } : {}),
    ...(p.tailRecovery ? { tailRecovery: { ...p.tailRecovery } } : {}),
  };
}

function cloneSnapshot(entry: ThreadLiveSnapshot): ThreadLiveSnapshot {
  return {
    threadId: entry.threadId,
    streaming: cloneStreaming(entry.streaming),
    inTurn: entry.inTurn,
    pendingInteractions: entry.pendingInteractions.map((p) => ({ ...p })),
    inputProjection: entry.inputProjection ? cloneProjection(entry.inputProjection) : null,
    modelRetry: entry.modelRetry ? { ...entry.modelRetry } : null,
    ...(entry.generation ? { generation: entry.generation } : {}),
    ...(entry.turnSettled ? { turnSettled: true } : {}),
    updatedAt: entry.updatedAt,
  };
}

function streamingChanged(before: StreamingState, after: StreamingState): boolean {
  const newBlock = Boolean(before.persistId) && Boolean(after.persistId) && before.persistId !== after.persistId;
  return newBlock || before.text !== after.text || before.thinking !== after.thinking;
}

const MAX_TRACKED_THREADS = 80;

export class ThreadLiveStateStore {
  private readonly entries = new Map<string, ThreadLiveSnapshot>();
  private readonly eventSeqs = new Map<string, number>();
  private readonly projectionVersions = new Map<string, number>();
  private readonly turnVersions = new Map<string, number>();
  private readonly clearListeners = new Map<string, Set<() => void>>();
  private nextProjectionVersion = 0;
  private nextTurnVersion = 0;

  getEventSeq(threadId: string): number {
    return this.eventSeqs.get(threadId) ?? 0;
  }

  getProjectionVersion(threadId: string): number {
    return this.projectionVersions.get(threadId) ?? 0;
  }

  getTurnVersion(threadId: string): number {
    return this.turnVersions.get(threadId) ?? 0;
  }

  onThreadCleared(threadId: string, listener: () => void): () => void {
    let listeners = this.clearListeners.get(threadId);
    if (!listeners) {
      listeners = new Set();
      this.clearListeners.set(threadId, listeners);
    }
    listeners.add(listener);
    return () => {
      const current = this.clearListeners.get(threadId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.clearListeners.delete(threadId);
    };
  }

  private bumpProjectionVersion(threadId: string): void {
    this.nextProjectionVersion += 1;
    this.projectionVersions.set(threadId, this.nextProjectionVersion);
  }

  private bumpTurnVersion(threadId: string): void {
    this.nextTurnVersion += 1;
    this.turnVersions.set(threadId, this.nextTurnVersion);
  }

  private notifyThreadCleared(threadId?: string): void {
    if (threadId !== undefined) {
      const listeners = this.clearListeners.get(threadId);
      if (!listeners) return;
      for (const listener of [...listeners]) listener();
      return;
    }
    for (const listeners of [...this.clearListeners.values()]) {
      for (const listener of [...listeners]) listener();
    }
  }

  private bumpEventSeq(threadId: string): number {
    const next = (this.eventSeqs.get(threadId) ?? 0) + 1;
    this.eventSeqs.set(threadId, next);
    return next;
  }

  private markSettled(entry: ThreadLiveSnapshot): void {
    entry.inTurn = false;
    entry.streaming = cloneStreaming(EMPTY_STREAMING);
    entry.modelRetry = null;
    entry.generation = null;
    entry.turnSettled = true;
    if (entry.inputProjection?.turnInProgress) {
      entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
    }
    this.bumpTurnVersion(entry.threadId);
  }

  private clearIdleBackgroundStream(entry: ThreadLiveSnapshot, ev: { turnScope?: unknown }): boolean {
    if (!isBackgroundMakerEvent(ev) || entry.inTurn) return false;
    entry.streaming = cloneStreaming(EMPTY_STREAMING);
    return true;
  }

  private getOrCreate(threadId: string): ThreadLiveSnapshot {
    let entry = this.entries.get(threadId);
    if (!entry) {
      entry = {
        threadId,
        streaming: cloneStreaming(EMPTY_STREAMING),
        inTurn: false,
        pendingInteractions: [],
        inputProjection: null,
        modelRetry: null,
        updatedAt: Date.now(),
      };
      this.entries.set(threadId, entry);
      this.pruneIfNeeded();
    }
    return entry;
  }

  private pruneIfNeeded(): void {
    if (this.entries.size <= MAX_TRACKED_THREADS) return;
    const candidates = [...this.entries.values()]
      .filter((e) => !e.inTurn && e.pendingInteractions.length === 0 && !e.streaming.text && !e.streaming.thinking && e.streaming.tools.length === 0)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const item of candidates) {
      if (this.entries.size <= MAX_TRACKED_THREADS) break;
      this.entries.delete(item.threadId);
      this.projectionVersions.delete(item.threadId);
      this.turnVersions.delete(item.threadId);
    }
  }

  getSnapshot(threadId: string): ThreadLiveSnapshot | null {
    const entry = this.entries.get(threadId);
    return entry ? cloneSnapshot(entry) : null;
  }

  exportAll(): ThreadLiveSnapshot[] {
    return [...this.entries.values()].map(cloneSnapshot);
  }

  snapshotEventSeqs(): Map<string, number> {
    return new Map(this.eventSeqs);
  }

  hydrateAll(
    snapshots: readonly ThreadLiveSnapshot[],
    opts?: { baselineSeqs?: ReadonlyMap<string, number> },
  ): void {
    const incomingIds = new Set<string>();
    const baseline = opts?.baselineSeqs;
    for (const snap of snapshots) {
      if (!snap || typeof snap.threadId !== 'string' || !snap.threadId) continue;
      incomingIds.add(snap.threadId);
      const currentSeq = this.eventSeqs.get(snap.threadId) ?? 0;
      const baseSeq = baseline ? (baseline.get(snap.threadId) ?? 0) : currentSeq;
      if (baseline && currentSeq > baseSeq) {
        // Newer live push events arrived for this thread after the full sync began; keep live state.
        continue;
      }
      this.entries.set(snap.threadId, cloneSnapshot(snap));
      this.bumpProjectionVersion(snap.threadId);
      this.bumpTurnVersion(snap.threadId);
    }
    for (const existingId of [...this.entries.keys()]) {
      if (incomingIds.has(existingId)) continue;
      const currentSeq = this.eventSeqs.get(existingId) ?? 0;
      const baseSeq = baseline ? (baseline.get(existingId) ?? 0) : currentSeq;
      if (!baseline || currentSeq <= baseSeq) {
        this.entries.delete(existingId);
        this.projectionVersions.delete(existingId);
        this.turnVersions.delete(existingId);
      }
    }
    this.pruneIfNeeded();
  }

  applySnapshot(snapshot: ThreadLiveSnapshot): void {
    if (!snapshot?.threadId) return;
    this.entries.set(snapshot.threadId, cloneSnapshot(snapshot));
    this.bumpProjectionVersion(snapshot.threadId);
    this.bumpTurnVersion(snapshot.threadId);
    this.pruneIfNeeded();
  }

  dropGenerations(deviceId?: string): string[] {
    const dropped: string[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.generation) continue;
      if (deviceId !== undefined && !entry.threadId.startsWith(`${deviceId}::`)) continue;
      entry.generation = null;
      dropped.push(entry.threadId);
    }
    return dropped;
  }

  dropGeneration(threadId: string): boolean {
    const entry = this.entries.get(threadId);
    if (!entry?.generation) return false;
    entry.generation = null;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.eventSeqs.clear();
    this.projectionVersions.clear();
    this.turnVersions.clear();
    this.notifyThreadCleared();
  }

  clearThread(threadId: string): void {
    this.entries.delete(threadId);
    this.eventSeqs.delete(threadId);
    this.projectionVersions.delete(threadId);
    this.turnVersions.delete(threadId);
    this.notifyThreadCleared(threadId);
  }

  applyMessagesResponse(
    threadId: string,
    data: ThreadMessagesResponse,
    opts?: { startedAtSeq?: number },
  ): ThreadLiveSnapshot {
    const entry = this.getOrCreate(threadId);
    const msgs = unwrapMessages(data.messages);
    const hasNewerLiveEvents =
      opts?.startedAtSeq !== undefined && this.getEventSeq(threadId) > opts.startedAtSeq;
    const nextInTurn = hasNewerLiveEvents ? entry.inTurn : Boolean(data.inTurn);
    entry.inTurn = nextInTurn;
    if (!nextInTurn) {
      entry.modelRetry = null;
      entry.generation = null;
    } else if (!hasNewerLiveEvents) {
      entry.turnSettled = false;
    }
    if (!hasNewerLiveEvents) {
      if (nextInTurn) this.bumpTurnVersion(threadId);
      entry.pendingInteractions = Array.isArray(data.pendingInteractions)
        ? data.pendingInteractions.map((p) => ({ ...p }))
        : [];
    }
    entry.streaming = reconcileStreamingWithMessages(entry.streaming, msgs, nextInTurn);
    entry.updatedAt = Date.now();
    return cloneSnapshot(entry);
  }

  applyInputProjection(
    threadId: string,
    projection: ThreadInputProjection | null,
    opts?: { bumpVersion?: boolean; preserveTurnState?: boolean },
  ): ThreadLiveSnapshot | null {
    if (!projection) return null;
    const entry = this.getOrCreate(threadId);
    if (!this.mergeProjection(entry, projection)) return null;
    if (opts?.bumpVersion !== false) this.bumpProjectionVersion(threadId);
    if (opts?.preserveTurnState) {
      if (entry.inTurn && entry.inputProjection?.turnInProgress === false) {
        entry.inputProjection = { ...entry.inputProjection, turnInProgress: true };
      } else if (!entry.inTurn && entry.turnSettled && entry.inputProjection?.turnInProgress === true) {
        entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
      }
    } else if (projection.turnInProgress === false) {
      entry.inTurn = false;
      entry.modelRetry = null;
      entry.generation = null;
      entry.turnSettled = true;
    }
    this.bumpEventSeq(threadId);
    entry.updatedAt = Date.now();
    return cloneSnapshot(entry);
  }

  findSessionIdForInteraction(executorId: string, requestId: string): string | null {
    const prefix = `${executorId}::`;
    for (const [threadId, entry] of this.entries.entries()) {
      if (!threadId.startsWith(prefix)) continue;
      if (
        entry.pendingInteractions.some(
          (x) => (x.request?.requestId ?? x.requestId) === requestId,
        )
      ) {
        return threadId.slice(prefix.length);
      }
    }
    return null;
  }

  markInteractionResolved(threadId: string, requestId: string): ThreadLiveSnapshot | null {
    const entry = this.entries.get(threadId);
    if (!entry) return null;
    const next = entry.pendingInteractions.filter(
      (x) => (x.request?.requestId ?? x.requestId) !== requestId,
    );
    if (next.length === entry.pendingInteractions.length) return null;
    entry.pendingInteractions = next;
    this.bumpEventSeq(threadId);
    entry.updatedAt = Date.now();
    return cloneSnapshot(entry);
  }

  private mergeProjection(entry: ThreadLiveSnapshot, next: ThreadInputProjection | null): boolean {
    if (!next) return false;
    const prev = entry.inputProjection;
    if (
      prev?.queueSnapshot &&
      next.queueSnapshot &&
      prev.queueSnapshot.host === next.queueSnapshot.host &&
      next.queueSnapshot.sequence < prev.queueSnapshot.sequence
    ) {
      return false;
    }
    entry.inputProjection = cloneProjection(next);
    return true;
  }

  applyRemotePush(push: DecodedRemotePush): ThreadLiveSnapshot | null;
  applyRemotePush(deviceId: string, channel: string, rawPayload: unknown): ThreadLiveSnapshot | null;
  applyRemotePush(
    pushOrDeviceId: DecodedRemotePush | string,
    channel?: string,
    rawPayload?: unknown,
  ): ThreadLiveSnapshot | null {
    const push = resolveRemotePush(pushOrDeviceId, channel, rawPayload);

    if (push.kind === 'interaction-dismissed') {
      if (push.threadId) {
        return this.markInteractionResolved(push.threadId, push.requestId);
      }
      for (const entry of this.entries.values()) {
        const filtered = entry.pendingInteractions.filter(
          (x) => (x.request?.requestId ?? x.requestId) !== push.requestId,
        );
        if (filtered.length !== entry.pendingInteractions.length) {
          entry.pendingInteractions = filtered;
          entry.updatedAt = Date.now();
          return cloneSnapshot(entry);
        }
      }
      return null;
    }

    switch (push.kind) {
      case 'maker-event': {
        const { threadId, persistId, event: ev } = push;
        if (ev.type === 'error' && !endsMakerTurn(ev)) {
          if (isBackgroundMakerEvent(ev)) return null;
          const progress = readErrorRetryProgress(ev.data);
          const existing = this.entries.get(threadId);
          if (!progress) {
            if (ev.data?.willRetry !== true || !existing?.inTurn || !existing.modelRetry) return null;
            existing.modelRetry = null;
            existing.updatedAt = Date.now();
            this.bumpEventSeq(threadId);
            return cloneSnapshot(existing);
          }
          const running = this.getOrCreate(threadId);
          if (!running.inTurn && running.inputProjection?.turnInProgress !== true && running.turnSettled) {
            return null;
          }
          running.inTurn = true;
          running.turnSettled = false;
          this.bumpTurnVersion(threadId);
          running.modelRetry = progress;
          running.updatedAt = Date.now();
          this.bumpEventSeq(threadId);
          return cloneSnapshot(running);
        }
        const entry = this.getOrCreate(threadId);
        const streamingBefore = entry.streaming;
        const retryRecovered =
          Boolean(entry.modelRetry) &&
          isModelRetryRecoveryOutput(ev) &&
          ev.type !== 'text' &&
          ev.type !== 'thinking';
        if (retryRecovered) entry.modelRetry = null;

        if (ev.type === 'text' && typeof ev.data?.text === 'string') {
          entry.streaming = applyStreamingText(entry.streaming, {
            chunk: ev.data.text,
            full: Boolean(ev.data.isFullText),
            final: ev.data.isFinal === true,
            persistId,
          });
          if (!isBackgroundMakerEvent(ev)) {
            entry.inTurn = true;
            this.bumpTurnVersion(threadId);
          }
        } else if (
          ev.type === 'thinking' &&
          (typeof ev.data?.text === 'string' || typeof ev.data?.thinking === 'string')
        ) {
          const rawBlockId = ev.data.blockId;
          entry.streaming = applyStreamingThinking(entry.streaming, {
            chunk: String(ev.data.text ?? ev.data.thinking ?? ''),
            full: Boolean(ev.data.isFullText) || ev.data.stage === 'final',
            blockId: typeof rawBlockId === 'string' && rawBlockId.trim() ? rawBlockId.trim() : null,
          });
          if (!isBackgroundMakerEvent(ev)) {
            entry.inTurn = true;
            this.bumpTurnVersion(threadId);
          }
        } else if (ev.type === 'tool_use') {
          const input = ev.data?.input ?? ev.data?.arguments ?? ev.data;
          const mcpToolName =
            typeof ev.data?.mcpToolName === 'string' && ev.data.mcpToolName.trim()
              ? ev.data.mcpToolName.trim()
              : undefined;
          const rawToolUseId = ev.data?.toolUseId ?? ev.data?.id ?? ev.data?.callId;
          const toolUseId =
            typeof rawToolUseId === 'string' && rawToolUseId.trim() ? rawToolUseId.trim() : undefined;
          const agentMeta = asRecord(ev.agentMeta);
          entry.streaming = applyStreamingToolUse(entry.streaming, {
            tool: {
              name: String(ev.data?.name ?? ev.data?.toolName ?? 'tool'),
              input,
              acpKind: typeof ev.data?.acpKind === 'string' ? ev.data.acpKind : undefined,
              ...(mcpToolName ? { mcpToolName } : {}),
              detail: JSON.stringify(input ?? {}, null, 2),
              ...(toolUseId ? { toolUseId } : {}),
              ...(agentMeta ? { agentMeta } : {}),
            },
          });
          if (!isBackgroundMakerEvent(ev)) {
            entry.inTurn = true;
            this.bumpTurnVersion(threadId);
          }
        } else if (ev.type === 'status' && typeof ev.data?.isRunning === 'boolean') {
          if (ev.data.isRunning) {
            if (isBackgroundMakerEvent(ev)) return null;
            entry.generation = applyLiveGenerationStatus(entry.inTurn ? (entry.generation ?? null) : null, ev.data);
            entry.inTurn = true;
            this.bumpTurnVersion(threadId);
          } else if (settlesMakerTurn(ev)) {
            this.markSettled(entry);
          } else if (!this.clearIdleBackgroundStream(entry, ev)) {
            return null;
          }
        } else if (endsMakerTurn(ev)) {
          this.markSettled(entry);
        } else if (ev.type === 'done' && this.clearIdleBackgroundStream(entry, ev)) {
          entry.updatedAt = Date.now();
        } else if (!retryRecovered) {
          return null;
        }
        if (
          entry.modelRetry &&
          (ev.type === 'text' || ev.type === 'thinking') &&
          isModelRetryRecoveryOutput(ev) &&
          streamingChanged(streamingBefore, entry.streaming)
        ) {
          entry.modelRetry = null;
        }
        entry.updatedAt = Date.now();
        this.bumpEventSeq(threadId);
        return cloneSnapshot(entry);
      }
      case 'session-sync': {
        const entry = this.getOrCreate(push.threadId);
        if (push.resyncRequired) entry.generation = null;
        if (push.textEvent) {
          const before = entry.streaming;
          entry.streaming = applyStreamingText(entry.streaming, {
            chunk: push.textEvent.text,
            full: true,
            persistId: push.persistId,
          });
          const stillRunning = !push.textEvent.isFinal;
          entry.inTurn = stillRunning;
          this.bumpTurnVersion(push.threadId);
          const hadBaseline = Boolean(before.persistId) || before.text.length > 0;
          const showsNewOutput =
            hadBaseline &&
            isModelRetryRecoveryOutput(push.textEvent.raw) &&
            ((Boolean(before.persistId) && push.persistId !== null && push.persistId !== before.persistId) ||
              entry.streaming.text !== before.text);
          if (!stillRunning) {
            entry.turnSettled = true;
            entry.generation = null;
            if (entry.inputProjection?.turnInProgress) {
              entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
            }
          }
          if (!stillRunning || showsNewOutput) entry.modelRetry = null;
        } else if (push.resyncRequired) {
          entry.streaming = cloneStreaming(EMPTY_STREAMING);
        } else {
          return null;
        }
        entry.updatedAt = Date.now();
        this.bumpEventSeq(push.threadId);
        return cloneSnapshot(entry);
      }
      case 'interaction-request': {
        const entry = this.getOrCreate(push.threadId);
        const req = push.request;
        const existing = entry.pendingInteractions.find(
          (x) => (x.request?.requestId ?? x.requestId) === req.requestId,
        );
        if (existing) {
          const prevRev = existing.request?.revision;
          const nextRev = req.revision;
          if (typeof prevRev === 'number' && typeof nextRev === 'number' && nextRev < prevRev) {
            return null;
          }
          entry.pendingInteractions = entry.pendingInteractions.map((x) =>
            (x.request?.requestId ?? x.requestId) === req.requestId ? { request: req } : x,
          );
        } else {
          entry.pendingInteractions = [...entry.pendingInteractions, { request: req }];
        }
        entry.updatedAt = Date.now();
        this.bumpEventSeq(push.threadId);
        return cloneSnapshot(entry);
      }
      case 'input-projection':
        return this.applyInputProjection(push.threadId, push.projection);
      case 'message-created': {
        const msg = push.message;
        const entry = this.entries.get(push.threadId);
        if (entry && msg.role === 'assistant') {
          const matchesPersist =
            !entry.streaming.persistId ||
            !(msg.clientId || msg.id) ||
            msg.clientId === entry.streaming.persistId ||
            msg.id === entry.streaming.persistId;
          if (matchesPersist && (entry.streaming.text || entry.streaming.thinking || entry.streaming.tools.length > 0)) {
            entry.streaming = cloneStreaming(EMPTY_STREAMING);
            entry.updatedAt = Date.now();
            return cloneSnapshot(entry);
          }
        }
        return null;
      }
      case 'running-status-changed': {
        const entry = this.getOrCreate(push.threadId);
        entry.inTurn = push.running;
        this.bumpTurnVersion(push.threadId);
        if (!push.running) {
          entry.modelRetry = null;
          entry.generation = null;
          entry.turnSettled = true;
          if (entry.inputProjection?.turnInProgress) {
            entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
          }
        }
        entry.updatedAt = Date.now();
        this.bumpEventSeq(push.threadId);
        return cloneSnapshot(entry);
      }
      default:
        return null;
    }
  }
}
