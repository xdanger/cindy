/**
 * Authoritative per-thread live execution state store (`streaming`, `inTurn`,
 * `pendingInteractions`, `inputProjection`).
 *
 * Maintained inside `BrowserNaraRuntime` on the Leader tab and mirrored to Follower tabs
 * so any window opening a thread mid-turn immediately sees identical streaming text,
 * thinking blocks, tool calls, pending approvals, and queued input projection.
 */
import { unwrapInteractionRequest } from '../interactionQuestionModel';
import {
  createHostTurnTracker,
  MAX_RETIRED_HOST_TURN_RUNTIMES,
  readHostTurn,
  type HostTurnObservation,
} from '@cindy/maker-shared';
import {
  normalizeUsageCostMoney,
  type UsageCostMoney,
} from '@cindy/maker-shared/usage-cost-details';
import {
  EMPTY_STREAMING,
  applyStreamingText,
  applyStreamingThinking,
  applyStreamingToolUse,
  reconcileStreamingOnAssistantMessage,
  reconcileStreamingWithMessages,
  sameStreamingState,
  type StreamingState,
} from '../streamingReconcile';
import { cloneAutoResumeInfo } from '../autoResume';
import { unwrapMessages } from '../messageOrder';
import { asRecord } from '../record';
import {
  observeForegroundHostTurn,
  resolveRemotePush,
  type DecodedRemotePush,
  type MakerPushEvent,
} from './remoteEvents';
import {
  endsMakerTurn,
  isBackgroundMakerEvent,
  isTerminalMakerErrorEvent,
  settlesMakerTurn,
  isModelRetryRecoveryOutput,
  readErrorRetryProgress,
  type ModelRetryProgress,
} from '../modelRetry';
import { applyLiveGenerationStatus, type LiveGeneration } from '../liveGeneration';
import {
  parseBackgroundToolWaitStatus,
  sameBackgroundToolWaitStatus,
  type BackgroundToolWaitStatus,
} from '../backgroundToolWait';
import type {
  PendingInteractionEntry,
  ThreadInputProjection,
  ThreadMessagesResponse,
} from '../types';

export interface ThreadHostTurnState {
  runtime: string;
  seq: number;
  ended: boolean;
  retiredRuntimes?: string[];
}

export interface ThreadLivePushResult {
  snapshot: ThreadLiveSnapshot | null;
  stale: boolean;
}

export interface ThreadSessionUsageSnapshot {
  contextTokens: number;
  contextWindow: number;
  contextWindowFromRuntime?: boolean;
  totalTokenUsage: number;
  totalMoney: UsageCostMoney | null;
  totalCostUsd: number;
  totalCostUsdIsApproximate?: boolean;
  compacting: boolean;
  claudeRoute?: 'gateway' | 'subscription' | null;
  claudeRouteSeq?: number;
}

export interface ThreadLiveSnapshot {
  threadId: string;
  streaming: StreamingState;
  inTurn: boolean;
  pendingInteractions: PendingInteractionEntry[];
  inputProjection: ThreadInputProjection | null;
  modelRetry?: ModelRetryProgress | null;
  backgroundToolWait?: BackgroundToolWaitStatus | null;
  generation?: LiveGeneration | null;
  sessionUsage?: ThreadSessionUsageSnapshot;
  turnSettled?: boolean;
  backgroundStreamCleared?: boolean;
  hostTurn?: ThreadHostTurnState;
  updatedAt: number;
}

const ADOPTED_IMMUTABLE_OBJECTS = new WeakSet<object>();

function freezeStructuredValue<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (ADOPTED_IMMUTABLE_OBJECTS.has(value)) return value;
  const seen = new WeakMap<object, object>();
  const created: object[] = [];
  const stack: Array<{ source: object; target: object; isArray: boolean }> = [];

  const resolveChild = (child: unknown): unknown => {
    if (child === null || typeof child !== 'object') return child;
    if (ADOPTED_IMMUTABLE_OBJECTS.has(child)) return child;
    const cached = seen.get(child);
    if (cached !== undefined) return cached;
    if (Array.isArray(child)) {
      const target: unknown[] = new Array(child.length);
      seen.set(child, target);
      created.push(target);
      stack.push({ source: child, target, isArray: true });
      return target;
    }
    const proto = Object.getPrototypeOf(child);
    if (proto !== Object.prototype && proto !== null) return child;
    const target: Record<string, unknown> = proto === null ? Object.create(null) : {};
    seen.set(child, target);
    created.push(target);
    stack.push({ source: child, target, isArray: false });
    return target;
  };

  const root = resolveChild(value);
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.isArray) {
      const src = frame.source as unknown[];
      const dst = frame.target as unknown[];
      for (let i = 0; i < src.length; i += 1) {
        dst[i] = resolveChild(src[i]);
      }
    } else {
      const src = frame.source as Record<string, unknown>;
      const dst = frame.target as Record<string, unknown>;
      for (const key of Object.keys(src)) {
        Object.defineProperty(dst, key, {
          value: resolveChild(src[key]),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
  }

  for (let i = created.length - 1; i >= 0; i -= 1) {
    const obj = created[i]!;
    Object.freeze(obj);
    ADOPTED_IMMUTABLE_OBJECTS.add(obj);
  }
  return root as T;
}

function freezeTool(
  tool: StreamingState['tools'][number],
): StreamingState['tools'][number] {
  if (ADOPTED_IMMUTABLE_OBJECTS.has(tool)) return tool;
  const frozen = Object.freeze({
    ...tool,
    ...(tool.input !== undefined ? { input: freezeStructuredValue(tool.input) } : {}),
    ...(tool.agentMeta !== undefined ? { agentMeta: freezeStructuredValue(tool.agentMeta) } : {}),
  });
  ADOPTED_IMMUTABLE_OBJECTS.add(frozen);
  return frozen;
}

function freezeStreaming(s: StreamingState): StreamingState {
  if (ADOPTED_IMMUTABLE_OBJECTS.has(s)) return s;
  const frozenTools = new WeakMap<
    StreamingState['tools'][number],
    StreamingState['tools'][number]
  >();
  const freezeToolCached = (
    tool: StreamingState['tools'][number],
  ): StreamingState['tools'][number] => {
    if (ADOPTED_IMMUTABLE_OBJECTS.has(tool)) return tool;
    const cached = frozenTools.get(tool);
    if (cached) return cached;
    const frozen = freezeTool(tool);
    frozenTools.set(tool, frozen);
    return frozen;
  };
  const tools = ADOPTED_IMMUTABLE_OBJECTS.has(s.tools)
    ? s.tools
    : (Object.freeze(s.tools.map(freezeToolCached)) as unknown as StreamingState['tools']);
  ADOPTED_IMMUTABLE_OBJECTS.add(tools);
  const timeline = s.timeline
    ? ADOPTED_IMMUTABLE_OBJECTS.has(s.timeline)
      ? s.timeline
      : (Object.freeze(
          s.timeline.map((e) => {
            if (ADOPTED_IMMUTABLE_OBJECTS.has(e)) return e;
            const frozenEntry =
              e.kind === 'tool_use'
                ? Object.freeze({ ...e, tool: freezeToolCached(e.tool) })
                : Object.freeze({ ...e });
            ADOPTED_IMMUTABLE_OBJECTS.add(frozenEntry);
            return frozenEntry;
          }),
        ) as unknown as NonNullable<StreamingState['timeline']>)
    : undefined;
  if (timeline) ADOPTED_IMMUTABLE_OBJECTS.add(timeline);
  const frozen = Object.freeze({
    text: s.text,
    thinking: s.thinking,
    tools,
    ...(timeline ? { timeline } : {}),
    ...(s.nextTimelineSeq !== undefined ? { nextTimelineSeq: s.nextTimelineSeq } : {}),
    persistId: s.persistId ?? null,
    ...(s.startedAtMs !== undefined ? { startedAtMs: s.startedAtMs } : {}),
    ...(s.textStartedAtMs !== undefined ? { textStartedAtMs: s.textStartedAtMs } : {}),
    ...(s.thinkingAtTail !== undefined ? { thinkingAtTail: s.thinkingAtTail } : {}),
    ...(s.settling ? { settling: true } : {}),
  });
  ADOPTED_IMMUTABLE_OBJECTS.add(frozen);
  return frozen;
}

function adoptStreaming(
  current: StreamingState | undefined,
  next: StreamingState,
): StreamingState {
  if (current && sameStreamingState(current, next)) return current;
  if (sameStreamingState(EMPTY_STREAMING, next)) return EMPTY_STREAMING;
  return freezeStreaming(next);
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
    ...(p.autoResumePending ? { autoResumePending: cloneAutoResumeInfo(p.autoResumePending) } : {}),
    ...(p.usageLimitWait ? { usageLimitWait: { ...p.usageLimitWait } } : {}),
    ...(p.networkRecoveryWait ? { networkRecoveryWait: { ...p.networkRecoveryWait } } : {}),
    ...(p.tailRecovery ? { tailRecovery: { ...p.tailRecovery } } : {}),
  };
}

function normalizeHostTurnState(raw: unknown): ThreadHostTurnState | undefined {
  const mark = readHostTurn({ hostTurn: raw });
  if (!mark) return undefined;
  const record = raw as { ended?: unknown; retiredRuntimes?: unknown };
  const retired: string[] = [];
  if (Array.isArray(record.retiredRuntimes)) {
    const seen = new Set<string>([mark.runtime]);
    for (const item of record.retiredRuntimes) {
      if (typeof item !== 'string' || seen.has(item)) continue;
      if (!readHostTurn({ hostTurn: { runtime: item, seq: 1 } })) continue;
      seen.add(item);
      retired.push(item);
    }
  }
  const bounded = retired.slice(-MAX_RETIRED_HOST_TURN_RUNTIMES);
  return {
    runtime: mark.runtime,
    seq: mark.seq,
    ended: record.ended === true,
    ...(bounded.length > 0 ? { retiredRuntimes: bounded } : {}),
  };
}

function nextHostTurnState(
  prev: ThreadHostTurnState | undefined,
  event: MakerPushEvent,
  observation: HostTurnObservation,
): ThreadHostTurnState | null {
  if (observation === 'unstamped' || observation === 'stale' || observation === 'unordered') {
    return null;
  }
  const mark = readHostTurn(event);
  if (!mark) return null;
  const endsTurn = settlesMakerTurn(event);
  if (observation === 'first') {
    return { runtime: mark.runtime, seq: mark.seq, ended: endsTurn };
  }
  if (observation === 'current') {
    const startsTurn = event.type === 'status' && event.data?.isRunning === true;
    const prevEnded = prev?.ended === true;
    const ended = endsTurn ? true : startsTurn ? false : prevEnded;
    if (prev && prev.runtime === mark.runtime && prev.seq === mark.seq && prevEnded === ended) {
      return null;
    }
    return {
      runtime: mark.runtime,
      seq: mark.seq,
      ended,
      ...(prev?.retiredRuntimes?.length ? { retiredRuntimes: [...prev.retiredRuntimes] } : {}),
    };
  }
  const retired =
    prev && prev.runtime !== mark.runtime
      ? [...(prev.retiredRuntimes ?? []), prev.runtime].slice(-MAX_RETIRED_HOST_TURN_RUNTIMES)
      : prev?.retiredRuntimes
        ? [...prev.retiredRuntimes]
        : undefined;
  return {
    runtime: mark.runtime,
    seq: mark.seq,
    ended: endsTurn,
    ...(retired && retired.length > 0 ? { retiredRuntimes: retired } : {}),
  };
}

const BASELINE_IDENTITY_SEQS = new WeakMap<ReadonlyMap<string, number>, Map<string, number>>();

function canAdoptHostTurn(
  current: ThreadHostTurnState | undefined,
  incoming: ThreadHostTurnState | undefined,
  allowUnorderedRuntime: boolean,
): boolean {
  if (!current || !incoming) return true;
  if (current.runtime === incoming.runtime) {
    return incoming.seq >= current.seq;
  }
  if (current.retiredRuntimes?.includes(incoming.runtime)) return false;
  return allowUnorderedRuntime || Boolean(incoming.retiredRuntimes?.includes(current.runtime));
}

function isStrictlyNewerHostTurn(
  current: ThreadHostTurnState | undefined,
  incoming: ThreadHostTurnState,
): boolean {
  if (!current) return true;
  if (current.runtime === incoming.runtime) {
    return incoming.seq > current.seq;
  }
  return (
    !current.retiredRuntimes?.includes(incoming.runtime) &&
    Boolean(incoming.retiredRuntimes?.includes(current.runtime))
  );
}

function mergeHostTurnState(
  current: ThreadHostTurnState | undefined,
  incoming: ThreadHostTurnState,
): ThreadHostTurnState {
  if (!current) return incoming;
  const merged: string[] = [];
  const seen = new Set<string>([incoming.runtime]);
  const push = (runtime: string) => {
    if (seen.has(runtime)) return;
    seen.add(runtime);
    merged.push(runtime);
  };
  for (const runtime of current.retiredRuntimes ?? []) push(runtime);
  for (const runtime of incoming.retiredRuntimes ?? []) push(runtime);
  const retiredRuntimes = merged.slice(-MAX_RETIRED_HOST_TURN_RUNTIMES);
  return {
    runtime: incoming.runtime,
    seq: incoming.seq,
    ended: incoming.ended,
    ...(retiredRuntimes.length > 0 ? { retiredRuntimes } : {}),
  };
}

function sameHostTurnState(
  a: ThreadHostTurnState | undefined,
  b: ThreadHostTurnState | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  if (a.runtime !== b.runtime || a.seq !== b.seq || a.ended !== b.ended) return false;
  const ra = a.retiredRuntimes ?? [];
  const rb = b.retiredRuntimes ?? [];
  return ra.length === rb.length && ra.every((item, index) => item === rb[index]);
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function readNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function cloneSessionUsage(usage: ThreadSessionUsageSnapshot): ThreadSessionUsageSnapshot {
  return {
    contextTokens: usage.contextTokens,
    contextWindow: usage.contextWindow,
    ...(usage.contextWindowFromRuntime ? { contextWindowFromRuntime: true } : {}),
    totalTokenUsage: usage.totalTokenUsage,
    totalMoney: usage.totalMoney ? { ...usage.totalMoney } : null,
    totalCostUsd: usage.totalCostUsd,
    ...(usage.totalCostUsdIsApproximate ? { totalCostUsdIsApproximate: true } : {}),
    compacting: usage.compacting,
    ...(usage.claudeRoute !== undefined ? { claudeRoute: usage.claudeRoute } : {}),
    ...(usage.claudeRouteSeq !== undefined ? { claudeRouteSeq: usage.claudeRouteSeq } : {}),
  };
}

function createEmptySessionUsage(): ThreadSessionUsageSnapshot {
  return {
    contextTokens: 0,
    contextWindow: 0,
    totalTokenUsage: 0,
    totalMoney: null,
    totalCostUsd: 0,
    compacting: false,
  };
}

function mergeSessionUsageFromRecord(
  raw: unknown,
  prev: ThreadSessionUsageSnapshot | undefined,
  keep: {
    contextTokens: boolean;
    contextWindow: boolean;
    tokens: boolean;
    spend: boolean;
    compacting: boolean;
  },
  reconcileIdleCompacting: boolean,
): ThreadSessionUsageSnapshot | undefined {
  const rec = asRecord(raw);
  const contextTokens = rec ? readNonNegativeInt(rec.contextTokens) : undefined;
  const contextWindow = rec ? readNonNegativeInt(rec.contextWindow) : undefined;
  const totalTokenUsage = rec ? readNonNegativeInt(rec.totalTokenUsage) : undefined;
  const totalMoney = rec ? normalizeUsageCostMoney(rec.totalMoney) : null;
  const totalCostUsd = rec ? readNonNegativeNumber(rec.totalCostUsd) : undefined;
  const totalCostUsdIsApproximate =
    rec && typeof rec.totalCostUsdIsApproximate === 'boolean'
      ? rec.totalCostUsdIsApproximate
      : undefined;
  const hasAny =
    contextTokens !== undefined ||
    contextWindow !== undefined ||
    totalTokenUsage !== undefined ||
    totalMoney !== null ||
    totalCostUsd !== undefined;
  if (!hasAny) {
    if (!prev) return undefined;
    if (reconcileIdleCompacting && !keep.compacting && prev.compacting) {
      return { ...cloneSessionUsage(prev), compacting: false };
    }
    return cloneSessionUsage(prev);
  }
  const base = prev ? cloneSessionUsage(prev) : createEmptySessionUsage();
  const nextContextTokens =
    !keep.contextTokens && contextTokens !== undefined ? contextTokens : base.contextTokens;
  const nextContextWindow =
    !keep.contextWindow && contextWindow !== undefined ? contextWindow : base.contextWindow;
  const nextContextWindowFromRuntime =
    !keep.contextWindow && contextWindow !== undefined ? undefined : base.contextWindowFromRuntime;
  const nextTotalTokenUsage =
    !keep.tokens && totalTokenUsage !== undefined ? totalTokenUsage : base.totalTokenUsage;
  const nextTotalMoney = !keep.spend
    ? (totalMoney ??
      (totalCostUsd !== undefined && totalCostUsd > 0
        ? {
            amount: totalCostUsd,
            currency: 'USD' as const,
            kind: 'actual-cost' as const,
            approximate: totalCostUsdIsApproximate === true,
          }
        : base.totalMoney))
    : base.totalMoney;
  const nextTotalCostUsd =
    !keep.spend && totalCostUsd !== undefined ? totalCostUsd : base.totalCostUsd;
  const nextTotalCostUsdIsApproximate =
    !keep.spend && totalCostUsdIsApproximate !== undefined
      ? totalCostUsdIsApproximate
      : base.totalCostUsdIsApproximate;
  const nextCompacting = !keep.compacting && reconcileIdleCompacting ? false : base.compacting;
  return {
    contextTokens: nextContextTokens,
    contextWindow: nextContextWindow,
    ...(nextContextWindowFromRuntime ? { contextWindowFromRuntime: true } : {}),
    totalTokenUsage: nextTotalTokenUsage,
    totalMoney: nextTotalMoney,
    totalCostUsd: nextTotalCostUsd,
    ...(nextTotalCostUsdIsApproximate ? { totalCostUsdIsApproximate: true } : {}),
    compacting: nextCompacting,
    ...(base.claudeRoute !== undefined ? { claudeRoute: base.claudeRoute } : {}),
    ...(base.claudeRouteSeq !== undefined ? { claudeRouteSeq: base.claudeRouteSeq } : {}),
  };
}

export function extractSessionUsageFromRecord(
  raw: unknown,
  prev?: ThreadSessionUsageSnapshot,
): ThreadSessionUsageSnapshot | undefined {
  return mergeSessionUsageFromRecord(
    raw,
    prev,
    { contextTokens: false, contextWindow: false, tokens: false, spend: false, compacting: false },
    false,
  );
}

export function sameSessionUsage(
  a: ThreadSessionUsageSnapshot | null | undefined,
  b: ThreadSessionUsageSnapshot | null | undefined,
): boolean {
  if (!a || !b) return !a && !b;
  if (
    a.contextTokens !== b.contextTokens ||
    a.contextWindow !== b.contextWindow ||
    Boolean(a.contextWindowFromRuntime) !== Boolean(b.contextWindowFromRuntime) ||
    a.totalTokenUsage !== b.totalTokenUsage ||
    a.totalCostUsd !== b.totalCostUsd ||
    Boolean(a.totalCostUsdIsApproximate) !== Boolean(b.totalCostUsdIsApproximate) ||
    a.compacting !== b.compacting ||
    a.claudeRoute !== b.claudeRoute ||
    a.claudeRouteSeq !== b.claudeRouteSeq
  ) {
    return false;
  }
  if (!a.totalMoney || !b.totalMoney) return !a.totalMoney && !b.totalMoney;
  return (
    a.totalMoney.amount === b.totalMoney.amount &&
    a.totalMoney.currency === b.totalMoney.currency &&
    a.totalMoney.kind === b.totalMoney.kind &&
    a.totalMoney.approximate === b.totalMoney.approximate
  );
}

function cloneSnapshotWithStreaming(
  entry: ThreadLiveSnapshot,
  streaming: StreamingState,
): ThreadLiveSnapshot {
  const hostTurn = normalizeHostTurnState(entry.hostTurn);
  return {
    threadId: entry.threadId,
    streaming,
    inTurn: entry.inTurn,
    pendingInteractions: entry.pendingInteractions.map((p) => ({ ...p })),
    inputProjection: entry.inputProjection ? cloneProjection(entry.inputProjection) : null,
    modelRetry: entry.modelRetry ? { ...entry.modelRetry } : null,
    backgroundToolWait: entry.backgroundToolWait ? { ...entry.backgroundToolWait } : null,
    ...(entry.generation ? { generation: entry.generation } : {}),
    ...(entry.sessionUsage ? { sessionUsage: cloneSessionUsage(entry.sessionUsage) } : {}),
    ...(entry.turnSettled ? { turnSettled: true } : {}),
    ...(hostTurn ? { hostTurn } : {}),
    updatedAt: entry.updatedAt,
  };
}

function cloneSnapshot(entry: ThreadLiveSnapshot): ThreadLiveSnapshot {
  return cloneSnapshotWithStreaming(entry, entry.streaming);
}

function cloneExternalSnapshot(
  snapshot: ThreadLiveSnapshot,
  existingStreaming?: StreamingState,
): ThreadLiveSnapshot {
  return cloneSnapshotWithStreaming(snapshot, adoptStreaming(existingStreaming, snapshot.streaming));
}

function streamingChanged(before: StreamingState, after: StreamingState): boolean {
  const newBlock = Boolean(before.persistId) && Boolean(after.persistId) && before.persistId !== after.persistId;
  return newBlock || before.text !== after.text || before.thinking !== after.thinking;
}

const MAX_TRACKED_THREADS = 80;
const MAX_TRACKED_INTERACTION_CHANGES = 500;

function interactionRequestId(item: PendingInteractionEntry): string {
  return unwrapInteractionRequest(item)?.requestId ?? '';
}

function interactionRevision(item: PendingInteractionEntry): number {
  return unwrapInteractionRequest(item)?.revision ?? 0;
}

function interactionChangeKey(threadOrDeviceId: string, requestId: string): string {
  return JSON.stringify([threadOrDeviceId.split('::')[0], requestId]);
}

interface ThreadUsageSeqs {
  max: number;
  contextTokens: number;
  contextWindow: number;
  tokens: number;
  spend: number;
  route: number;
  compacting: number;
}

type ThreadUsageField = Exclude<keyof ThreadUsageSeqs, 'max'>;

export function readListedInteractions(
  data: Pick<ThreadMessagesResponse, 'pendingInteractions' | 'pendingInteractionsKnown'>,
): PendingInteractionEntry[] | null {
  if (data.pendingInteractionsKnown === false) return null;
  return Array.isArray(data.pendingInteractions) ? data.pendingInteractions : [];
}

export class ThreadLiveStateStore {
  private readonly entries = new Map<string, ThreadLiveSnapshot>();
  private readonly eventSeqs = new Map<string, number>();
  private readonly usageSeqs = new Map<string, ThreadUsageSeqs>();
  private readonly projectionVersions = new Map<string, number>();
  private readonly turnVersions = new Map<string, number>();
  private readonly clearListeners = new Map<string, Set<() => void>>();
  private readonly syncSeqs = new Map<string, number>();
  private readonly identitySeqs = new Map<string, number>();
  private readonly hostTurns = createHostTurnTracker();
  private readonly hostTurnStates = new Map<string, ThreadHostTurnState>();
  private readonly clearedSettledThreads = new Set<string>();
  private readonly rejectedStaleSeqs = new Map<string, number>();
  private readonly preservedStartTimes = new Map<string, number>();
  private readonly interactionChangeSeqs = new Map<string, number>();

  private nextProjectionVersion = 0;
  private nextTurnVersion = 0;
  private nextSyncSeq = 0;
  private nextIdentitySeq = 0;
  private nextUsageSeq = 0;
  private nextInteractionSeq = 0;

  getEventSeq(threadId: string): number {
    return this.eventSeqs.get(threadId) ?? 0;
  }

  getUsageSeq(threadId: string): number {
    return this.usageSeqs.get(threadId)?.max ?? 0;
  }

  getInteractionSeq(): number {
    return this.nextInteractionSeq;
  }

  reconcilePendingInteractions(
    threadId: string,
    listed: PendingInteractionEntry[] | null,
    startedAtInteractionSeq: number,
  ): PendingInteractionEntry[] {
    const current = this.entries.get(threadId)?.pendingInteractions ?? [];
    if (!listed) return current.map((item) => ({ ...item }));
    const changedSinceRead = (item: PendingInteractionEntry) =>
      (this.interactionChangeSeqs.get(interactionChangeKey(threadId, interactionRequestId(item))) ?? 0) >
      startedAtInteractionSeq;
    const listedById = new Map(listed.map((item) => [interactionRequestId(item), item] as const));
    const shown = current.flatMap((item) => {
      const fresh = listedById.get(interactionRequestId(item));
      if (!fresh) return changedSinceRead(item) ? [item] : [];
      const ahead = interactionRevision(item) - interactionRevision(fresh);
      return [ahead > 0 || (ahead === 0 && changedSinceRead(item)) ? item : fresh];
    });
    const shownIds = new Set(shown.map(interactionRequestId));
    const added = listed.filter((item) => !shownIds.has(interactionRequestId(item)) && !changedSinceRead(item));
    return [...shown, ...added].map((item) => ({ ...item }));
  }

  private recordInteractionChange(threadOrDeviceId: string, requestId: string): void {
    const key = interactionChangeKey(threadOrDeviceId, requestId);
    this.nextInteractionSeq += 1;
    this.interactionChangeSeqs.delete(key);
    this.interactionChangeSeqs.set(key, this.nextInteractionSeq);
    if (this.interactionChangeSeqs.size > MAX_TRACKED_INTERACTION_CHANGES) {
      const oldest = this.interactionChangeSeqs.keys().next().value;
      if (oldest !== undefined) this.interactionChangeSeqs.delete(oldest);
    }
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

  private bumpIdentitySeq(threadId: string): number {
    const next = ++this.nextIdentitySeq;
    this.identitySeqs.set(threadId, next);
    return next;
  }

  private bumpSyncSeq(threadId: string): number {
    const next = ++this.nextSyncSeq;
    this.syncSeqs.set(threadId, next);
    return next;
  }

  private bumpEventSeq(threadId: string): number {
    const next = (this.eventSeqs.get(threadId) ?? 0) + 1;
    this.eventSeqs.set(threadId, next);
    this.bumpSyncSeq(threadId);
    return next;
  }

  private bumpUsageFieldSeq(threadId: string, ...fields: ThreadUsageField[]): number {
    const next = ++this.nextUsageSeq;
    const cur = this.usageSeqs.get(threadId) ?? {
      max: 0,
      contextTokens: 0,
      contextWindow: 0,
      tokens: 0,
      spend: 0,
      route: 0,
      compacting: 0,
    };
    cur.max = next;
    for (const field of fields) cur[field] = next;
    this.usageSeqs.set(threadId, cur);
    return next;
  }

  private markUsageField(threadId: string, ...fields: ThreadUsageField[]): number {
    const next = this.bumpUsageFieldSeq(threadId, ...fields);
    this.bumpSyncSeq(threadId);
    return next;
  }

  private clearTurnTrackingGuards(threadId: string): void {
    this.clearedSettledThreads.delete(threadId);
    this.rejectedStaleSeqs.delete(threadId);
    this.preservedStartTimes.delete(threadId);
  }

  private markSettled(entry: ThreadLiveSnapshot): void {
    entry.inTurn = false;
    entry.streaming = EMPTY_STREAMING;
    entry.modelRetry = null;
    entry.backgroundToolWait = null;
    entry.generation = null;
    entry.turnSettled = true;
    if (entry.sessionUsage?.compacting) {
      entry.sessionUsage = { ...entry.sessionUsage, compacting: false };
    }
    this.clearTurnTrackingGuards(entry.threadId);
    if (entry.inputProjection?.turnInProgress) {
      entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
    }
    this.bumpTurnVersion(entry.threadId);
  }

  markThreadCompacting(threadId: string, compacting: boolean): ThreadLiveSnapshot | null {
    const entry = this.getOrCreate(threadId);
    const current = entry.sessionUsage ?? createEmptySessionUsage();
    if (current.compacting === compacting) return null;
    entry.sessionUsage = { ...current, compacting };
    entry.updatedAt = Date.now();
    this.markUsageField(threadId, 'compacting');
    return cloneSnapshot(entry);
  }

  private setHostTurnState(
    threadId: string,
    state: ThreadHostTurnState,
    opts?: { bumpIdentity?: boolean },
  ): void {
    this.hostTurnStates.delete(threadId);
    this.hostTurnStates.set(threadId, state);
    const entry = this.entries.get(threadId);
    if (entry) entry.hostTurn = state;
    if (opts?.bumpIdentity !== false) {
      this.bumpIdentitySeq(threadId);
    }
    this.pruneHostTurnStates();
  }

  private forgetHostTurn(threadId: string): void {
    this.hostTurnStates.delete(threadId);
    this.hostTurns.forget(threadId);
    this.clearTurnTrackingGuards(threadId);
    if (!this.entries.has(threadId)) {
      this.syncSeqs.delete(threadId);
      this.identitySeqs.delete(threadId);
    }
  }

  private reconcileLegacyTurnFields(
    threadId: string,
    cloned: ThreadLiveSnapshot,
    currentHostTurn: ThreadHostTurnState | undefined,
    preserveRejectedStale: boolean,
    preserveClearedSettled: boolean,
  ): void {
    const existing = this.entries.get(threadId);
    if (
      preserveRejectedStale &&
      !cloned.inTurn &&
      existing?.inTurn &&
      currentHostTurn &&
      !currentHostTurn.ended
    ) {
      cloned.inTurn = true;
      cloned.streaming = existing.streaming;
      cloned.generation = existing.generation ?? null;
      cloned.modelRetry = existing.modelRetry ? { ...existing.modelRetry } : null;
      cloned.backgroundToolWait = existing.backgroundToolWait
        ? { ...existing.backgroundToolWait }
        : null;
      cloned.turnSettled = false;
      return;
    }
    if (!preserveRejectedStale) {
      this.rejectedStaleSeqs.delete(threadId);
    }
    if (preserveClearedSettled && this.clearedSettledThreads.has(threadId)) {
      cloned.turnSettled = false;
    }
  }

  private pruneHostTurnStates(): void {
    if (this.hostTurnStates.size <= MAX_TRACKED_THREADS) return;
    let orphanCount = 0;
    for (const threadId of this.hostTurnStates.keys()) {
      if (!this.entries.has(threadId)) orphanCount += 1;
    }
    for (const threadId of this.hostTurnStates.keys()) {
      if (orphanCount <= MAX_TRACKED_THREADS) break;
      if (this.entries.has(threadId)) continue;
      this.forgetHostTurn(threadId);
      orphanCount -= 1;
    }
  }

  private hydrateHostTurn(threadId: string, state: ThreadHostTurnState | undefined): void {
    this.hostTurns.forget(threadId);
    if (!state) return;
    for (const runtime of state.retiredRuntimes ?? []) {
      this.hostTurns.observe(
        threadId,
        { type: 'status', data: { isRunning: true }, hostTurn: { runtime, seq: 1 } },
        false,
      );
    }
    this.hostTurns.observe(
      threadId,
      { type: 'status', data: { isRunning: true }, hostTurn: { runtime: state.runtime, seq: state.seq } },
      false,
    );
    if (state.ended) {
      this.hostTurns.observe(
        threadId,
        { type: 'done', data: {}, hostTurn: { runtime: state.runtime, seq: state.seq } },
        true,
      );
    }
  }

  private resetForNewHostTurn(entry: ThreadLiveSnapshot, hostTurn: HostTurnObservation): boolean {
    const hadState =
      Boolean(entry.generation) || Boolean(entry.modelRetry) || Boolean(entry.backgroundToolWait);
    if (hostTurn === 'next' && entry.generation?.startedAt !== undefined) {
      this.preservedStartTimes.set(entry.threadId, entry.generation.startedAt);
    } else if (hostTurn === 'replaced') {
      this.preservedStartTimes.delete(entry.threadId);
    }
    if (entry.turnSettled) {
      this.clearedSettledThreads.add(entry.threadId);
    }
    entry.generation = null;
    entry.modelRetry = null;
    entry.backgroundToolWait = null;
    entry.turnSettled = false;
    return hadState;
  }

  private clearIdleBackgroundStream(entry: ThreadLiveSnapshot, ev: { turnScope?: unknown }): boolean {
    if (!isBackgroundMakerEvent(ev) || entry.inTurn) return false;
    entry.streaming = EMPTY_STREAMING;
    return true;
  }

  private getOrCreate(threadId: string, opts?: { deferPrune?: boolean }): ThreadLiveSnapshot {
    let entry = this.entries.get(threadId);
    if (!entry) {
      const hostTurn = this.hostTurnStates.get(threadId);
      entry = {
        threadId,
        streaming: EMPTY_STREAMING,
        inTurn: false,
        pendingInteractions: [],
        inputProjection: null,
        modelRetry: null,
        backgroundToolWait: null,
        ...(hostTurn ? { hostTurn } : {}),
        updatedAt: Date.now(),
      };
      this.entries.set(threadId, entry);
      if (!opts?.deferPrune) this.pruneIfNeeded();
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
      this.forgetHostTurn(item.threadId);
    }
  }

  getSnapshot(threadId: string): ThreadLiveSnapshot | null {
    const entry = this.entries.get(threadId);
    return entry ? cloneSnapshot(entry) : null;
  }

  exportAll(): ThreadLiveSnapshot[] {
    return [...this.entries.values()].map(cloneSnapshot);
  }

  exportHostTurns(): Array<[string, ThreadHostTurnState]> {
    const exported: Array<[string, ThreadHostTurnState]> = [];
    for (const [threadId, state] of this.hostTurnStates.entries()) {
      const normalized = normalizeHostTurnState(state);
      if (normalized) exported.push([threadId, normalized]);
    }
    return exported;
  }

  snapshotEventSeqs(): Map<string, number> {
    const snapshot = new Map(this.syncSeqs);
    BASELINE_IDENTITY_SEQS.set(snapshot, new Map(this.identitySeqs));
    return snapshot;
  }

  hydrateAll(
    snapshots: readonly ThreadLiveSnapshot[],
    opts?: {
      baselineSeqs?: ReadonlyMap<string, number>;
      hostTurns?: ReadonlyArray<readonly [string, ThreadHostTurnState]>;
    },
  ): void {
    const incomingIds = new Set<string>();
    const incomingHostTurnIds = new Set<string>();
    if (Array.isArray(opts?.hostTurns)) {
      for (const [threadId] of opts.hostTurns) {
        if (typeof threadId === 'string' && threadId) incomingHostTurnIds.add(threadId);
      }
    }
    const baseline = opts?.baselineSeqs;
    const baselineIdentity = baseline ? BASELINE_IDENTITY_SEQS.get(baseline) : undefined;
    const mergeWatermark = (threadId: string, incomingHostTurn: ThreadHostTurnState, strictlyNewerOnly: boolean) => {
      const currentHostTurn = this.hostTurnStates.get(threadId);
      const allowed = strictlyNewerOnly
        ? isStrictlyNewerHostTurn(currentHostTurn, incomingHostTurn)
        : canAdoptHostTurn(currentHostTurn, incomingHostTurn, true);
      if (!allowed) return;
      const mergedHostTurn = mergeHostTurnState(currentHostTurn, incomingHostTurn);
      if (!sameHostTurnState(currentHostTurn, mergedHostTurn)) {
        const advancedTurn =
          currentHostTurn !== undefined &&
          (currentHostTurn.runtime !== mergedHostTurn.runtime || currentHostTurn.seq !== mergedHostTurn.seq);
        if (advancedTurn) {
          const entry = this.entries.get(threadId);
          if (entry) {
            if (this.resetForNewHostTurn(entry, currentHostTurn.ended ? 'next' : 'replaced')) {
              entry.updatedAt = Date.now();
            }
            if (mergedHostTurn.ended && !entry.inTurn) {
              entry.turnSettled = true;
              this.bumpTurnVersion(threadId);
              this.clearTurnTrackingGuards(threadId);
            }
          } else if (!currentHostTurn.ended) {
            this.preservedStartTimes.delete(threadId);
          }
          this.rejectedStaleSeqs.delete(threadId);
        }
        this.setHostTurnState(threadId, mergedHostTurn, { bumpIdentity: false });
        this.hydrateHostTurn(threadId, mergedHostTurn);
      }
    };
    for (const snap of snapshots) {
      if (!snap || typeof snap.threadId !== 'string' || !snap.threadId) continue;
      incomingIds.add(snap.threadId);
      const currentSeq = this.syncSeqs.get(snap.threadId) ?? 0;
      const baseSeq = baseline ? (baseline.get(snap.threadId) ?? 0) : currentSeq;
      if (baseline && currentSeq > baseSeq) {
        // Newer live push events arrived for this thread after the full sync began; keep live state.
        const incomingHostTurn = normalizeHostTurnState(snap.hostTurn);
        if (incomingHostTurn) mergeWatermark(snap.threadId, incomingHostTurn, true);
        continue;
      }
      const currentHostTurn = this.hostTurnStates.get(snap.threadId);
      const cloned = cloneExternalSnapshot(snap, this.entries.get(snap.threadId)?.streaming);
      const incomingHostTurn = cloned.hostTurn;
      if (!canAdoptHostTurn(currentHostTurn, incomingHostTurn, true)) {
        continue;
      }
      const mergedHostTurn = incomingHostTurn
        ? mergeHostTurnState(currentHostTurn, incomingHostTurn)
        : currentHostTurn;
      if (mergedHostTurn) {
        cloned.hostTurn = mergedHostTurn;
      }
      if (!incomingHostTurn) {
        const rejectedSeq = this.rejectedStaleSeqs.get(snap.threadId);
        const preserveRejectedStale =
          rejectedSeq !== undefined &&
          baselineIdentity !== undefined &&
          rejectedSeq > (baselineIdentity.get(snap.threadId) ?? 0);
        this.reconcileLegacyTurnFields(
          snap.threadId,
          cloned,
          currentHostTurn,
          preserveRejectedStale,
          Boolean(baseline),
        );
      } else {
        this.rejectedStaleSeqs.delete(snap.threadId);
        const turnChanged =
          currentHostTurn !== undefined &&
          (currentHostTurn.runtime !== incomingHostTurn.runtime || currentHostTurn.seq !== incomingHostTurn.seq);
        if (cloned.turnSettled || turnChanged) this.clearTurnTrackingGuards(snap.threadId);
      }
      this.entries.set(snap.threadId, cloned);
      this.bumpProjectionVersion(snap.threadId);
      this.bumpTurnVersion(snap.threadId);
      if (mergedHostTurn && !sameHostTurnState(currentHostTurn, mergedHostTurn)) {
        this.setHostTurnState(snap.threadId, mergedHostTurn, { bumpIdentity: false });
        this.hydrateHostTurn(snap.threadId, mergedHostTurn);
      }
    }
    for (const existingId of [...this.entries.keys()]) {
      if (incomingIds.has(existingId)) continue;
      const currentSeq = this.syncSeqs.get(existingId) ?? 0;
      const baseSeq = baseline ? (baseline.get(existingId) ?? 0) : currentSeq;
      if (!baseline || currentSeq <= baseSeq) {
        this.entries.delete(existingId);
        this.projectionVersions.delete(existingId);
        this.turnVersions.delete(existingId);
        const identityAdvanced =
          baselineIdentity !== undefined &&
          (this.identitySeqs.get(existingId) ?? 0) > (baselineIdentity.get(existingId) ?? 0);
        if (!incomingHostTurnIds.has(existingId) && !identityAdvanced) {
          this.forgetHostTurn(existingId);
        }
      }
    }
    if (Array.isArray(opts?.hostTurns)) {
      for (const [threadId, rawState] of opts.hostTurns) {
        if (typeof threadId !== 'string' || !threadId) continue;
        const incomingHostTurn = normalizeHostTurnState(rawState);
        if (!incomingHostTurn) continue;
        const currentSeq = this.syncSeqs.get(threadId) ?? 0;
        const baseSeq = baseline ? (baseline.get(threadId) ?? 0) : currentSeq;
        mergeWatermark(threadId, incomingHostTurn, Boolean(baseline && currentSeq > baseSeq));
      }
    }
    this.pruneIfNeeded();
    this.pruneHostTurnStates();
  }

  applySnapshot(snapshot: ThreadLiveSnapshot): boolean {
    if (!snapshot?.threadId) return false;
    const currentHostTurn = this.hostTurnStates.get(snapshot.threadId);
    const cloned = cloneExternalSnapshot(snapshot, this.entries.get(snapshot.threadId)?.streaming);
    const incomingHostTurn = cloned.hostTurn;
    if (!canAdoptHostTurn(currentHostTurn, incomingHostTurn, false)) {
      return false;
    }
    const mergedHostTurn = incomingHostTurn
      ? mergeHostTurnState(currentHostTurn, incomingHostTurn)
      : currentHostTurn;
    if (mergedHostTurn) {
      cloned.hostTurn = mergedHostTurn;
    }
    if (!incomingHostTurn) {
      this.reconcileLegacyTurnFields(
        snapshot.threadId,
        cloned,
        currentHostTurn,
        this.rejectedStaleSeqs.has(snapshot.threadId),
        true,
      );
    } else {
      this.rejectedStaleSeqs.delete(snapshot.threadId);
      const turnChanged =
        currentHostTurn !== undefined &&
        (currentHostTurn.runtime !== incomingHostTurn.runtime || currentHostTurn.seq !== incomingHostTurn.seq);
      if (cloned.turnSettled || turnChanged) this.clearTurnTrackingGuards(snapshot.threadId);
    }
    this.entries.set(snapshot.threadId, cloned);
    this.bumpProjectionVersion(snapshot.threadId);
    this.bumpTurnVersion(snapshot.threadId);
    if (mergedHostTurn && !sameHostTurnState(currentHostTurn, mergedHostTurn)) {
      this.setHostTurnState(snapshot.threadId, mergedHostTurn);
      this.hydrateHostTurn(snapshot.threadId, mergedHostTurn);
      this.bumpSyncSeq(snapshot.threadId);
    }
    this.pruneIfNeeded();
    return true;
  }

  dropGenerations(deviceId?: string): string[] {
    const dropped = new Set<string>();
    for (const threadId of [...this.preservedStartTimes.keys()]) {
      if (deviceId === undefined || threadId.startsWith(`${deviceId}::`)) {
        this.preservedStartTimes.delete(threadId);
        dropped.add(threadId);
      }
    }
    for (const entry of this.entries.values()) {
      if (!entry.generation) continue;
      if (deviceId !== undefined && !entry.threadId.startsWith(`${deviceId}::`)) continue;
      entry.generation = null;
      dropped.add(entry.threadId);
    }
    return [...dropped];
  }

  dropGeneration(threadId: string): boolean {
    const clearedSavedStart = this.preservedStartTimes.delete(threadId);
    const entry = this.entries.get(threadId);
    if (!entry?.generation) return clearedSavedStart;
    entry.generation = null;
    return true;
  }

  clear(): void {
    this.entries.clear();
    this.eventSeqs.clear();
    this.projectionVersions.clear();
    this.turnVersions.clear();
    this.syncSeqs.clear();
    this.usageSeqs.clear();
    this.identitySeqs.clear();
    this.hostTurnStates.clear();
    this.clearedSettledThreads.clear();
    this.rejectedStaleSeqs.clear();
    this.preservedStartTimes.clear();
    this.interactionChangeSeqs.clear();
    this.hostTurns.clear();
    this.notifyThreadCleared();
  }

  clearThread(threadId: string): void {
    this.entries.delete(threadId);
    this.eventSeqs.delete(threadId);
    this.usageSeqs.delete(threadId);
    this.projectionVersions.delete(threadId);
    this.turnVersions.delete(threadId);
    this.syncSeqs.delete(threadId);
    this.identitySeqs.delete(threadId);
    this.forgetHostTurn(threadId);
    this.notifyThreadCleared(threadId);
  }

  applyMessagesResponse(
    threadId: string,
    data: ThreadMessagesResponse,
    opts?: { startedAtSeq?: number; startedAtUsageSeq?: number; startedAtInteractionSeq?: number },
  ): ThreadLiveSnapshot {
    const entry = this.getOrCreate(threadId);
    const msgs = unwrapMessages(data.messages);
    const hasNewerLiveEvents =
      opts?.startedAtSeq !== undefined && this.getEventSeq(threadId) > opts.startedAtSeq;
    const nextInTurn = hasNewerLiveEvents ? entry.inTurn : Boolean(data.inTurn);
    entry.inTurn = nextInTurn;
    if (!nextInTurn) {
      entry.modelRetry = null;
      entry.backgroundToolWait = null;
      entry.generation = null;
      this.preservedStartTimes.delete(threadId);
    } else if (!hasNewerLiveEvents) {
      entry.turnSettled = false;
    }
    if (!hasNewerLiveEvents && nextInTurn) this.bumpTurnVersion(threadId);
    entry.pendingInteractions = this.reconcilePendingInteractions(
      threadId,
      readListedInteractions(data),
      opts?.startedAtInteractionSeq ?? this.nextInteractionSeq,
    );
    const sessionAuthoritative = data.sessionKnown !== false;
    if (!sessionAuthoritative) {
      if (!entry.sessionUsage) {
        const fallbackUsage = extractSessionUsageFromRecord(data.session);
        if (fallbackUsage) {
          entry.sessionUsage = fallbackUsage;
        }
      }
    } else {
      const uSeq = this.usageSeqs.get(threadId);
      const startUsage = opts?.startedAtUsageSeq;
      const keepUsage = {
        contextTokens:
          startUsage !== undefined ? (uSeq?.contextTokens ?? 0) > startUsage : hasNewerLiveEvents,
        contextWindow:
          startUsage !== undefined ? (uSeq?.contextWindow ?? 0) > startUsage : hasNewerLiveEvents,
        tokens: startUsage !== undefined ? (uSeq?.tokens ?? 0) > startUsage : false,
        spend: startUsage !== undefined ? (uSeq?.spend ?? 0) > startUsage : false,
        compacting:
          startUsage !== undefined ? (uSeq?.compacting ?? 0) > startUsage : hasNewerLiveEvents,
      };
      const reconcileIdleCompacting =
        !nextInTurn && !hasNewerLiveEvents && entry.inputProjection?.turnInProgress !== true;
      const hydratedUsage = mergeSessionUsageFromRecord(
        data.session,
        entry.sessionUsage,
        keepUsage,
        reconcileIdleCompacting,
      );
      if (hydratedUsage) {
        entry.sessionUsage = hydratedUsage;
      }
    }
    entry.streaming = adoptStreaming(
      entry.streaming,
      reconcileStreamingWithMessages(entry.streaming, msgs, nextInTurn),
    );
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
      entry.backgroundToolWait = null;
      entry.generation = null;
      entry.turnSettled = true;
      this.clearTurnTrackingGuards(threadId);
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
    this.recordInteractionChange(threadId, requestId);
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

  applyRemotePushResult(push: DecodedRemotePush): ThreadLivePushResult {
    if (push.kind === 'maker-event') {
      const hostTurn = observeForegroundHostTurn(this.hostTurns, push.threadId, push.event);
      if (hostTurn === 'stale') {
        this.rejectedStaleSeqs.set(push.threadId, this.bumpIdentitySeq(push.threadId));
        return { snapshot: null, stale: true };
      }
      const hadEntry = this.entries.has(push.threadId);
      const nextHostTurn = nextHostTurnState(this.hostTurnStates.get(push.threadId), push.event, hostTurn);
      if (nextHostTurn) {
        this.setHostTurnState(push.threadId, nextHostTurn);
      }
      const snapshot = this.applyDecodedRemotePush(push, hostTurn);
      if (!hadEntry && this.entries.has(push.threadId)) {
        this.pruneIfNeeded();
      }
      return { snapshot, stale: false };
    }
    return { snapshot: this.applyDecodedRemotePush(push, 'unstamped'), stale: false };
  }

  applyRemotePush(push: DecodedRemotePush): ThreadLiveSnapshot | null;
  applyRemotePush(deviceId: string, channel: string, rawPayload: unknown): ThreadLiveSnapshot | null;
  applyRemotePush(
    pushOrDeviceId: DecodedRemotePush | string,
    channel?: string,
    rawPayload?: unknown,
  ): ThreadLiveSnapshot | null {
    return this.applyRemotePushResult(resolveRemotePush(pushOrDeviceId, channel, rawPayload)).snapshot;
  }

  private applyDecodedRemotePush(
    push: DecodedRemotePush,
    hostTurn: HostTurnObservation,
  ): ThreadLiveSnapshot | null {

    if (push.kind === 'interaction-dismissed') {
      if (push.threadId) {
        return this.markInteractionResolved(push.threadId, push.requestId);
      }
      const sessionId = this.findSessionIdForInteraction(push.deviceId, push.requestId);
      if (sessionId) return this.markInteractionResolved(`${push.deviceId}::${sessionId}`, push.requestId);
      this.recordInteractionChange(push.deviceId, push.requestId);
      return null;
    }

    switch (push.kind) {
      case 'maker-event': {
        const { threadId, persistId, event: ev } = push;
        const newHostTurn = hostTurn === 'replaced' || hostTurn === 'next';
        if (ev.type === 'error' && !endsMakerTurn(ev)) {
          if (isBackgroundMakerEvent(ev)) return null;
          const progress = readErrorRetryProgress(ev.data, ev.source);
          const existing = this.entries.get(threadId);
          const hostTurnReset = newHostTurn && existing ? this.resetForNewHostTurn(existing, hostTurn) : false;
          if (!progress) {
            if (ev.data?.willRetry === true && !isTerminalMakerErrorEvent(ev) && newHostTurn) {
              const running = existing ?? this.getOrCreate(threadId, { deferPrune: true });
              running.inTurn = true;
              running.turnSettled = false;
              this.bumpTurnVersion(threadId);
              running.modelRetry = null;
              running.generation = null;
              running.updatedAt = Date.now();
              this.bumpEventSeq(threadId);
              return cloneSnapshot(running);
            }
            if (ev.data?.willRetry !== true || !existing?.inTurn || !existing.modelRetry) {
              if (!hostTurnReset || !existing) return null;
              existing.updatedAt = Date.now();
              this.bumpEventSeq(threadId);
              return cloneSnapshot(existing);
            }
            existing.modelRetry = null;
            existing.updatedAt = Date.now();
            this.bumpEventSeq(threadId);
            return cloneSnapshot(existing);
          }
          const running = existing ?? this.getOrCreate(threadId, { deferPrune: true });
          if (!newHostTurn && !running.inTurn && running.inputProjection?.turnInProgress !== true && running.turnSettled) {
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
        const entry = this.getOrCreate(threadId, { deferPrune: true });
        const hostTurnReset = newHostTurn ? this.resetForNewHostTurn(entry, hostTurn) : false;
        const streamingBefore = entry.streaming;
        let backgroundStreamCleared = false;
        const retryRecovered =
          Boolean(entry.modelRetry) &&
          isModelRetryRecoveryOutput(ev) &&
          ev.type !== 'text' &&
          ev.type !== 'thinking';
        if (retryRecovered) entry.modelRetry = null;

        if (ev.type === 'text' && typeof ev.data?.text === 'string') {
          entry.streaming = adoptStreaming(
            entry.streaming,
            applyStreamingText(entry.streaming, {
              chunk: ev.data.text,
              full: Boolean(ev.data.isFullText),
              final: ev.data.isFinal === true,
              persistId,
            }),
          );
          if (!isBackgroundMakerEvent(ev)) {
            entry.inTurn = true;
            entry.backgroundToolWait = null;
            this.bumpTurnVersion(threadId);
          }
        } else if (
          ev.type === 'thinking' &&
          (typeof ev.data?.text === 'string' || typeof ev.data?.thinking === 'string')
        ) {
          const rawBlockId = ev.data.blockId;
          entry.streaming = adoptStreaming(
            entry.streaming,
            applyStreamingThinking(entry.streaming, {
              chunk: String(ev.data.text ?? ev.data.thinking ?? ''),
              full: Boolean(ev.data.isFullText) || ev.data.stage === 'final',
              blockId: typeof rawBlockId === 'string' && rawBlockId.trim() ? rawBlockId.trim() : null,
            }),
          );
          if (!isBackgroundMakerEvent(ev)) {
            entry.inTurn = true;
            entry.backgroundToolWait = null;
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
          entry.streaming = adoptStreaming(
            entry.streaming,
            applyStreamingToolUse(entry.streaming, {
              tool: {
                name: String(ev.data?.name ?? ev.data?.toolName ?? 'tool'),
                input,
                acpKind: typeof ev.data?.acpKind === 'string' ? ev.data.acpKind : undefined,
                ...(mcpToolName ? { mcpToolName } : {}),
                detail: JSON.stringify(input ?? {}, null, 2),
                ...(toolUseId ? { toolUseId } : {}),
                ...(agentMeta ? { agentMeta } : {}),
              },
            }),
          );
          if (!isBackgroundMakerEvent(ev)) {
            entry.inTurn = true;
            if (ev.data?.acpInputPatch !== true) {
              entry.backgroundToolWait = null;
            }
            this.bumpTurnVersion(threadId);
          }
        } else if (ev.type === 'status') {
          let usageUpdated = false;
          let waitStatusUpdated = false;
          const rawStatusText = typeof ev.data?.status === 'string' ? ev.data.status : null;
          if (!isBackgroundMakerEvent(ev)) {
            const rawCtxTokens = readNonNegativeInt(ev.data?.contextTokens);
            const ctxWindow = readPositiveInt(ev.data?.contextWindow);
            const ctxAuthoritative = ev.data?.contextSnapshotAuthoritative === true;
            const manualCompact = ev.data?.manualCompact === true;
            const isTurnComplete = ev.data?.isRunning === false && settlesMakerTurn(ev);
            const hasContextSnapshot = ctxWindow !== undefined && rawCtxTokens !== undefined;
            const ctxTokens =
              (rawCtxTokens !== undefined && rawCtxTokens > 0) ||
              (hasContextSnapshot && (isTurnComplete || ctxAuthoritative))
                ? rawCtxTokens
                : undefined;
            if (ctxTokens !== undefined || ctxWindow !== undefined || manualCompact) {
              const observedFields: ThreadUsageField[] = [];
              if (ctxTokens !== undefined) {
                observedFields.push('contextTokens');
              }
              if (ctxWindow !== undefined) {
                observedFields.push('contextWindow');
              }
              if (manualCompact) {
                observedFields.push('compacting');
              }
              if (observedFields.length > 0) {
                this.bumpUsageFieldSeq(threadId, ...observedFields);
              }
              const prevUsage = entry.sessionUsage ?? createEmptySessionUsage();
              const nextUsage: ThreadSessionUsageSnapshot = {
                ...prevUsage,
                ...(ctxTokens !== undefined ? { contextTokens: ctxTokens } : {}),
                ...(ctxWindow !== undefined
                  ? {
                      contextWindow: ctxWindow,
                      ...(ctxAuthoritative || prevUsage.contextWindowFromRuntime
                        ? { contextWindowFromRuntime: true }
                        : {}),
                    }
                  : {}),
                ...(manualCompact ? { compacting: true } : {}),
              };
              if (!sameSessionUsage(prevUsage, nextUsage) || !entry.sessionUsage) {
                entry.sessionUsage = nextUsage;
                usageUpdated = true;
                this.bumpSyncSeq(threadId);
              }
            }
          }
          if (typeof ev.data?.isRunning === 'boolean') {
            if (ev.data.isRunning) {
              if (isBackgroundMakerEvent(ev)) return null;
              const preservedStartedAt = this.preservedStartTimes.get(threadId);
              this.preservedStartTimes.delete(threadId);
              const nextGeneration = applyLiveGenerationStatus(entry.inTurn ? (entry.generation ?? null) : null, ev.data);
              entry.generation =
                preservedStartedAt !== undefined && !entry.generation
                  ? { ...nextGeneration, startedAt: preservedStartedAt }
                  : nextGeneration;
              if (rawStatusText !== null) {
                entry.backgroundToolWait = parseBackgroundToolWaitStatus(rawStatusText);
              }
              entry.inTurn = true;
              this.bumpTurnVersion(threadId);
            } else if (settlesMakerTurn(ev)) {
              this.markSettled(entry);
            } else if (this.clearIdleBackgroundStream(entry, ev)) {
              backgroundStreamCleared = true;
            } else if (!hostTurnReset) {
              if (!usageUpdated) return null;
              entry.updatedAt = Date.now();
              return cloneSnapshot(entry);
            }
          } else {
            if (!isBackgroundMakerEvent(ev) && entry.inTurn && rawStatusText !== null) {
              const nextWait = parseBackgroundToolWaitStatus(rawStatusText);
              if (!sameBackgroundToolWaitStatus(entry.backgroundToolWait, nextWait)) {
                entry.backgroundToolWait = nextWait;
                waitStatusUpdated = true;
              }
            }
            if (!retryRecovered && !hostTurnReset && !waitStatusUpdated) {
              if (!usageUpdated) return null;
              entry.updatedAt = Date.now();
              return cloneSnapshot(entry);
            }
          }
        } else if (ev.type === 'compact_boundary') {
          const postTokens = readNonNegativeInt(ev.data?.postTokens);
          const prevUsage = entry.sessionUsage;
          if (postTokens !== undefined || prevUsage?.compacting) {
            const base = prevUsage ?? createEmptySessionUsage();
            entry.sessionUsage = {
              ...base,
              ...(postTokens !== undefined ? { contextTokens: postTokens } : {}),
              compacting: false,
            };
            this.markUsageField(
              threadId,
              ...(postTokens !== undefined ? (['contextTokens', 'compacting'] as const) : (['compacting'] as const)),
            );
            if (!retryRecovered && !hostTurnReset) {
              entry.updatedAt = Date.now();
              return cloneSnapshot(entry);
            }
          } else if (!retryRecovered && !hostTurnReset) {
            return null;
          }
        } else if (endsMakerTurn(ev)) {
          this.markSettled(entry);
        } else if (ev.type === 'done' && this.clearIdleBackgroundStream(entry, ev)) {
          backgroundStreamCleared = true;
          entry.updatedAt = Date.now();
        } else if (!retryRecovered && !hostTurnReset) {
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
        const out = cloneSnapshot(entry);
        return backgroundStreamCleared ? { ...out, backgroundStreamCleared: true } : out;
      }
      case 'session-sync': {
        const entry = this.getOrCreate(push.threadId);
        if (push.resyncRequired) {
          entry.generation = null;
          this.preservedStartTimes.delete(push.threadId);
        }
        if (push.textEvent) {
          const before = entry.streaming;
          entry.streaming = adoptStreaming(
            entry.streaming,
            applyStreamingText(entry.streaming, {
              chunk: push.textEvent.text,
              full: true,
              persistId: push.persistId,
            }),
          );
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
            this.clearTurnTrackingGuards(push.threadId);
            entry.generation = null;
            if (entry.inputProjection?.turnInProgress) {
              entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
            }
          }
          if (!stillRunning || showsNewOutput) {
            entry.modelRetry = null;
            entry.backgroundToolWait = null;
          }
        } else if (push.resyncRequired) {
          entry.streaming = EMPTY_STREAMING;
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
        const item: PendingInteractionEntry = {
          request: req,
          ...(push.persistId ? { persistId: push.persistId } : {}),
        };
        const existing = entry.pendingInteractions.find(
          (x) => (x.request?.requestId ?? x.requestId) === req.requestId,
        );
        if (existing) {
          const prevRev = unwrapInteractionRequest(existing)?.revision;
          const nextRev = req.revision;
          if (typeof prevRev === 'number' && typeof nextRev === 'number' && nextRev < prevRev) {
            return null;
          }
          entry.pendingInteractions = entry.pendingInteractions.map((x) =>
            (x.request?.requestId ?? x.requestId) === req.requestId
              ? { ...(x.persistId ? { persistId: x.persistId } : {}), ...item }
              : x,
          );
        } else {
          entry.pendingInteractions = [...entry.pendingInteractions, item];
        }
        if (req.requestId) this.recordInteractionChange(push.threadId, req.requestId);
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
          const nextStreaming = reconcileStreamingOnAssistantMessage(entry.streaming, msg);
          if (!sameStreamingState(entry.streaming, nextStreaming)) {
            entry.streaming = adoptStreaming(entry.streaming, nextStreaming);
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
          entry.backgroundToolWait = null;
          entry.generation = null;
          entry.turnSettled = true;
          if (entry.sessionUsage?.compacting) {
            entry.sessionUsage = { ...entry.sessionUsage, compacting: false };
          }
          this.clearTurnTrackingGuards(push.threadId);
          if (entry.inputProjection?.turnInProgress) {
            entry.inputProjection = { ...entry.inputProjection, turnInProgress: false };
          }
        }
        entry.updatedAt = Date.now();
        this.bumpEventSeq(push.threadId);
        return cloneSnapshot(entry);
      }
      case 'session-spend-changed': {
        const entry = this.getOrCreate(push.threadId);
        const prev = entry.sessionUsage ?? createEmptySessionUsage();
        const nextTotalMoney =
          push.totalMoney ??
          (push.totalCostUsd !== undefined && push.totalCostUsd > 0
            ? {
                amount: push.totalCostUsd,
                currency: 'USD' as const,
                kind: 'actual-cost' as const,
                approximate: push.totalCostUsdIsApproximate === true,
              }
            : prev.totalMoney);
        const nextUsage: ThreadSessionUsageSnapshot = {
          ...prev,
          totalMoney: nextTotalMoney,
          totalCostUsd: push.totalCostUsd ?? prev.totalCostUsd,
          ...(push.totalCostUsdIsApproximate ?? prev.totalCostUsdIsApproximate
            ? { totalCostUsdIsApproximate: true }
            : {}),
        };
        this.bumpUsageFieldSeq(push.threadId, 'spend');
        if (entry.sessionUsage && sameSessionUsage(prev, nextUsage)) return null;
        entry.sessionUsage = nextUsage;
        entry.updatedAt = Date.now();
        this.bumpSyncSeq(push.threadId);
        return cloneSnapshot(entry);
      }
      case 'session-tokens-changed': {
        const entry = this.getOrCreate(push.threadId);
        const prev = entry.sessionUsage ?? createEmptySessionUsage();
        this.bumpUsageFieldSeq(push.threadId, 'tokens');
        if (entry.sessionUsage && prev.totalTokenUsage === push.totalTokens) return null;
        entry.sessionUsage = { ...prev, totalTokenUsage: push.totalTokens };
        entry.updatedAt = Date.now();
        this.bumpSyncSeq(push.threadId);
        return cloneSnapshot(entry);
      }
      case 'claude-session-route-changed': {
        const entry = this.getOrCreate(push.threadId);
        const prev = entry.sessionUsage ?? createEmptySessionUsage();
        const routeSeq = this.markUsageField(push.threadId, 'route');
        entry.sessionUsage = { ...prev, claudeRoute: push.route, claudeRouteSeq: routeSeq };
        entry.updatedAt = Date.now();
        return cloneSnapshot(entry);
      }
      case 'session-patched': {
        if (!push.threadId || !push.patch) return null;
        const ctxTokens = readNonNegativeInt(push.patch.contextTokens);
        const ctxWindow = readPositiveInt(push.patch.contextWindow);
        if (ctxTokens === undefined && ctxWindow === undefined && !push.hasClearedAt) return null;
        const entry = this.entries.get(push.threadId);
        if (!entry && ctxTokens === undefined && ctxWindow === undefined) return null;
        const target = entry ?? this.getOrCreate(push.threadId);
        const prev = target.sessionUsage ?? createEmptySessionUsage();
        const nextUsage: ThreadSessionUsageSnapshot = {
          ...prev,
          ...(push.hasClearedAt ? { contextTokens: 0, compacting: false, claudeRoute: undefined } : {}),
          ...(ctxTokens !== undefined ? { contextTokens: ctxTokens } : {}),
          ...(ctxWindow !== undefined ? { contextWindow: ctxWindow } : {}),
        };
        if (target.sessionUsage && sameSessionUsage(prev, nextUsage)) return null;
        target.sessionUsage = nextUsage;
        target.updatedAt = Date.now();
        const patchedFields: ThreadUsageField[] = [];
        if (push.hasClearedAt || ctxTokens !== undefined) patchedFields.push('contextTokens');
        if (ctxWindow !== undefined) patchedFields.push('contextWindow');
        if (push.hasClearedAt) patchedFields.push('compacting', 'route');
        const nextSeq = this.markUsageField(push.threadId, ...patchedFields);
        if (push.hasClearedAt) {
          target.sessionUsage = { ...nextUsage, claudeRouteSeq: nextSeq };
        }
        return cloneSnapshot(target);
      }
      default:
        return null;
    }
  }
}
