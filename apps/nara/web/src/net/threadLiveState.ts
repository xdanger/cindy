/**
 * Authoritative per-thread live execution state store (`streaming`, `inTurn`,
 * `pendingInteractions`, `inputProjection`).
 *
 * Maintained inside `BrowserNaraRuntime` on the Leader tab and mirrored to Follower tabs
 * so any window opening a thread mid-turn immediately sees identical streaming text,
 * thinking blocks, tool calls, pending approvals, and queued input projection.
 */
import { SESSION_SYNC_CHANNEL } from '@cindy/device-link';
import {
  EMPTY_STREAMING,
  applyStreamingText,
  applyStreamingThinking,
  applyStreamingToolUse,
  reconcileStreamingWithMessages,
  type StreamingState,
} from '../streamingReconcile';
import { unwrapMessages } from '../messageOrder';
import { makeThreadKey } from './threads';
import {
  endsMakerTurn,
  isBackgroundMakerEvent,
  settlesMakerTurn,
  isModelRetryRecoveryOutput,
  readAutoResumeRecovery,
  readErrorRetryProgress,
  type ModelRetryProgress,
} from '../modelRetry';
import { readNetworkRecoveryWait, readUsageLimitWait } from '../autoContinueWait';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import type {
  InteractionRequest,
  PendingInteractionEntry,
  RawMessage,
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

function normalizeProjection(raw: unknown): ThreadInputProjection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.pendingQueue)) return null;
  const rawSnap = obj.queueSnapshot;
  const queueSnapshot =
    rawSnap &&
    typeof rawSnap === 'object' &&
    typeof (rawSnap as { host?: unknown }).host === 'string' &&
    typeof (rawSnap as { sequence?: unknown }).sequence === 'number'
      ? {
          host: (rawSnap as { host: string }).host,
          sequence: (rawSnap as { sequence: number }).sequence,
        }
      : null;
  const autoResumeRecovery = readAutoResumeRecovery(obj.autoResumePending);
  const usageLimitWait = readUsageLimitWait(obj.usageLimitWait);
  const networkRecoveryWait = readNetworkRecoveryWait(obj.networkRecoveryWait);
  return {
    pendingQueue: obj.pendingQueue as ThreadInputProjection['pendingQueue'],
    queuePaused: Boolean(obj.queuePaused),
    ...(typeof obj.turnInProgress === 'boolean' ? { turnInProgress: obj.turnInProgress } : {}),
    ...(typeof obj.steerUnsupported === 'boolean' ? { steerUnsupported: obj.steerUnsupported } : {}),
    ...(Array.isArray(obj.steeringQueueClientIds)
      ? {
          steeringQueueClientIds: obj.steeringQueueClientIds.filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          ),
        }
      : {}),
    ...(Array.isArray(obj.queueEditLocks)
      ? {
          queueEditLocks: obj.queueEditLocks.filter(
            (id): id is string => typeof id === 'string' && id.trim().length > 0,
          ),
        }
      : {}),
    ...(Array.isArray(obj.queueInteractionLocks)
      ? {
          queueInteractionLocks: obj.queueInteractionLocks
            .map((id) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id) => id.length > 0),
        }
      : {}),
    error: typeof obj.error === 'string' && obj.error.trim() ? obj.error.trim() : null,
    errorRetryText:
      typeof obj.errorRetryText === 'string' && obj.errorRetryText.trim() ? obj.errorRetryText : null,
    ...(typeof obj.errorPersistId === 'string' ? { errorPersistId: obj.errorPersistId } : {}),
    ...(queueSnapshot ? { queueSnapshot } : {}),
    ...(autoResumeRecovery ? { autoResumeRecovery } : {}),
    ...(usageLimitWait ? { usageLimitWait } : {}),
    ...(networkRecoveryWait ? { networkRecoveryWait } : {}),
  };
}

function streamingChanged(before: StreamingState, after: StreamingState): boolean {
  const newBlock = Boolean(before.persistId) && Boolean(after.persistId) && before.persistId !== after.persistId;
  return newBlock || before.text !== after.text || before.thinking !== after.thinking;
}

function extractSessionId(payload: Record<string, unknown>): string | null {
  const candidates = [
    payload.sessionId,
    payload.id,
    (payload.session as { id?: unknown } | undefined)?.id,
    (payload.message as { sessionId?: unknown } | undefined)?.sessionId,
    (payload.request as { sessionId?: unknown } | undefined)?.sessionId,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return null;
}

const MAX_TRACKED_THREADS = 80;

export class ThreadLiveStateStore {
  private readonly entries = new Map<string, ThreadLiveSnapshot>();
  private readonly eventSeqs = new Map<string, number>();
  private readonly normalizeProjectionFn: (raw: unknown) => ThreadInputProjection | null;

  constructor(opts?: { normalizeProjection?: (raw: unknown) => ThreadInputProjection | null }) {
    this.normalizeProjectionFn = opts?.normalizeProjection ?? normalizeProjection;
  }

  getEventSeq(threadId: string): number {
    return this.eventSeqs.get(threadId) ?? 0;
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
    }
    for (const existingId of [...this.entries.keys()]) {
      if (incomingIds.has(existingId)) continue;
      const currentSeq = this.eventSeqs.get(existingId) ?? 0;
      const baseSeq = baseline ? (baseline.get(existingId) ?? 0) : currentSeq;
      if (!baseline || currentSeq <= baseSeq) {
        this.entries.delete(existingId);
      }
    }
    this.pruneIfNeeded();
  }

  applySnapshot(snapshot: ThreadLiveSnapshot): void {
    if (!snapshot?.threadId) return;
    this.entries.set(snapshot.threadId, cloneSnapshot(snapshot));
    this.pruneIfNeeded();
  }

  dropGenerations(deviceId?: string): ThreadLiveSnapshot[] {
    const dropped: ThreadLiveSnapshot[] = [];
    for (const entry of this.entries.values()) {
      if (!entry.generation) continue;
      if (deviceId !== undefined && !entry.threadId.startsWith(`${deviceId}::`)) continue;
      entry.generation = null;
      dropped.push(cloneSnapshot(entry));
    }
    return dropped;
  }

  dropGeneration(threadId: string): ThreadLiveSnapshot | null {
    const entry = this.entries.get(threadId);
    if (!entry?.generation) return null;
    entry.generation = null;
    return cloneSnapshot(entry);
  }

  clear(): void {
    this.entries.clear();
    this.eventSeqs.clear();
  }

  clearThread(threadId: string): void {
    this.entries.delete(threadId);
    this.eventSeqs.delete(threadId);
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
    }
    if (!hasNewerLiveEvents) {
      entry.pendingInteractions = Array.isArray(data.pendingInteractions)
        ? data.pendingInteractions.map((p) => ({ ...p }))
        : [];
    }
    entry.streaming = reconcileStreamingWithMessages(entry.streaming, msgs, nextInTurn);
    entry.updatedAt = Date.now();
    return cloneSnapshot(entry);
  }

  applyInputProjection(threadId: string, projection: ThreadInputProjection | null): ThreadLiveSnapshot | null {
    if (!projection) return null;
    const entry = this.getOrCreate(threadId);
    if (!this.mergeProjection(entry, projection)) return null;
    if (projection.turnInProgress === false) {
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

  applyRemotePush(
    deviceId: string,
    channel: string,
    rawPayload: unknown,
  ): ThreadLiveSnapshot | null {
    if (!rawPayload || typeof rawPayload !== 'object') return null;
    const payload = rawPayload as Record<string, unknown>;
    const sessionId = extractSessionId(payload);
    const threadId = sessionId ? makeThreadKey(deviceId, sessionId) : null;

    if (channel === 'maker:interaction-dismissed' && typeof payload.requestId === 'string') {
      const reqId = payload.requestId;
      if (threadId) {
        return this.markInteractionResolved(threadId, reqId);
      }
      // Fallback: find thread containing this requestId
      for (const entry of this.entries.values()) {
        const filtered = entry.pendingInteractions.filter(
          (x) => (x.request?.requestId ?? x.requestId) !== reqId,
        );
        if (filtered.length !== entry.pendingInteractions.length) {
          entry.pendingInteractions = filtered;
          entry.updatedAt = Date.now();
          return cloneSnapshot(entry);
        }
      }
      return null;
    }

    if (!threadId) return null;

    if (channel === 'maker:event' && payload.event && typeof payload.event === 'object') {
      const ev = payload.event as { type?: string; turnScope?: unknown; data?: Record<string, unknown> };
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
      const persistId =
        typeof payload.persistId === 'string' && payload.persistId.trim()
          ? payload.persistId.trim()
          : null;

      if (ev.type === 'text' && typeof ev.data?.text === 'string') {
        const chunk = ev.data.text;
        const full = Boolean(ev.data.isFullText);
        const final = ev.data.isFinal === true;
        entry.streaming = applyStreamingText(entry.streaming, { chunk, full, final, persistId });
        if (!isBackgroundMakerEvent(ev)) entry.inTurn = true;
      } else if (
        ev.type === 'thinking' &&
        (typeof ev.data?.text === 'string' || typeof ev.data?.thinking === 'string')
      ) {
        const chunk = String(ev.data.text ?? ev.data.thinking ?? '');
        const full = Boolean(ev.data.isFullText) || ev.data.stage === 'final';
        const rawBlockId = ev.data.blockId;
        const blockId =
          typeof rawBlockId === 'string' && rawBlockId.trim() ? rawBlockId.trim() : null;
        entry.streaming = applyStreamingThinking(entry.streaming, { chunk, full, blockId });
        if (!isBackgroundMakerEvent(ev)) entry.inTurn = true;
      } else if (ev.type === 'tool_use') {
        const name = String(ev.data?.name ?? ev.data?.toolName ?? 'tool');
        const input = ev.data?.input ?? ev.data?.arguments ?? ev.data;
        const acpKind = typeof ev.data?.acpKind === 'string' ? ev.data.acpKind : undefined;
        const mcpToolName =
          typeof ev.data?.mcpToolName === 'string' && ev.data.mcpToolName.trim() ? ev.data.mcpToolName.trim() : undefined;
        const rawToolUseId = ev.data?.toolUseId ?? ev.data?.id ?? ev.data?.callId;
        const toolUseId =
          typeof rawToolUseId === 'string' && rawToolUseId.trim()
            ? rawToolUseId.trim()
            : undefined;
        const detail = JSON.stringify(input ?? {}, null, 2);
        const rawAgentMeta = (payload.event as { agentMeta?: unknown }).agentMeta;
        const agentMeta =
          rawAgentMeta && typeof rawAgentMeta === 'object' && !Array.isArray(rawAgentMeta)
            ? (rawAgentMeta as Record<string, unknown>)
            : null;
        entry.streaming = applyStreamingToolUse(entry.streaming, {
          tool: {
            name,
            input,
            acpKind,
            ...(mcpToolName ? { mcpToolName } : {}),
            detail,
            ...(toolUseId ? { toolUseId } : {}),
            ...(agentMeta ? { agentMeta } : {}),
          },
        });
        if (!isBackgroundMakerEvent(ev)) entry.inTurn = true;
      } else if (ev.type === 'status' && typeof ev.data?.isRunning === 'boolean') {
        if (ev.data.isRunning) {
          if (isBackgroundMakerEvent(ev)) return null;
          entry.generation = applyLiveGenerationStatus(entry.inTurn ? (entry.generation ?? null) : null, ev.data);
          entry.inTurn = true;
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

    if (channel === SESSION_SYNC_CHANNEL) {
      const entry = this.getOrCreate(threadId);
      if (payload.resyncRequired === true) entry.generation = null;
      const ev =
        payload.event && typeof payload.event === 'object'
          ? (payload.event as { type?: string; data?: Record<string, unknown> })
          : null;
      const persistId =
        typeof payload.persistId === 'string' && payload.persistId.trim()
          ? payload.persistId.trim()
          : null;
      if (ev?.type === 'text' && typeof ev.data?.text === 'string') {
        const before = entry.streaming;
        entry.streaming = applyStreamingText(entry.streaming, {
          chunk: ev.data.text,
          full: true,
          persistId,
        });
        const stillRunning = ev.data.isFinal !== true;
        entry.inTurn = stillRunning;
        const hadBaseline = Boolean(before.persistId) || before.text.length > 0;
        const showsNewOutput =
          hadBaseline &&
          isModelRetryRecoveryOutput(ev) &&
          ((Boolean(before.persistId) && persistId !== null && persistId !== before.persistId) ||
            entry.streaming.text !== before.text);
        if (!stillRunning) {
          entry.turnSettled = true;
          entry.generation = null;
        }
        if (!stillRunning || showsNewOutput) entry.modelRetry = null;
        if (!stillRunning && entry.inputProjection?.turnInProgress) {
          entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
        }
      } else if (payload.resyncRequired === true) {
        entry.streaming = cloneStreaming(EMPTY_STREAMING);
      } else {
        return null;
      }
      entry.updatedAt = Date.now();
      this.bumpEventSeq(threadId);
      return cloneSnapshot(entry);
    }

    if (channel === 'maker:interaction-request' && payload.request) {
      const entry = this.getOrCreate(threadId);
      const req = payload.request as InteractionRequest;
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
      this.bumpEventSeq(threadId);
      return cloneSnapshot(entry);
    }

    if (channel === 'maker:input:projection') {
      const normalized = this.normalizeProjectionFn(payload);
      return this.applyInputProjection(threadId, normalized);
    }

    if (channel === 'local-db:messages:created' && payload.message) {
      const msg = payload.message as RawMessage;
      const entry = this.entries.get(threadId);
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

    if (channel === 'maker:running-status-changed') {
      const status = typeof payload.status === 'string' ? payload.status : '';
      const running =
        typeof payload.isRunning === 'boolean'
          ? payload.isRunning
          : status === 'running' || status === 'busy';
      const entry = this.getOrCreate(threadId);
      entry.inTurn = running;
      if (!running) {
        entry.modelRetry = null;
        entry.generation = null;
        entry.turnSettled = true;
      }
      if (!running && entry.inputProjection?.turnInProgress) {
        entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
      }
      entry.updatedAt = Date.now();
      this.bumpEventSeq(threadId);
      return cloneSnapshot(entry);
    }

    return null;
  }
}
