/**
 * Cross-tab RPC & real-time event hub for Nara.
 *
 * All same-origin browser windows share a single network connection owned by the sticky
 * `TabConnectionLeader`:
 * - The **Leader** tab executes remote RPCs (WebSocket / Agent-Net / WebRTC / Auth), tracks
 *   ref-counted `session:*` thread subscriptions and `deviceConfig` retainers across all open
 *   windows, and broadcasts every live runtime event to Followers over `BroadcastChannel`.
 * - **Follower** tabs transparently forward RPC calls (including `File` uploads with progress +
 *   abort, and binary remote media downloads as `Blob`) to the Leader and receive real-time
 *   pushes as if they held the connection directly.
 */
import { openBroadcastChannel } from '../browserUtils';
import { randomUuid } from './browserCrypto';
import type { TabConnectionLeader, TabLeadershipState } from './tabLeader';

const DEFAULT_HUB_CHANNEL = 'nara_tab_hub_v1';
const DEFAULT_RPC_TIMEOUT_MS = 35_000;
const LEADER_WAIT_TIMEOUT_MS = 4_500;
const PEER_HEARTBEAT_MS = 5_000;
const PEER_EXPIRE_MS = 16_000;

export interface RpcEndpoint<
  TArgs extends readonly unknown[] = readonly unknown[],
  TResult = unknown,
> {
  args: TArgs;
  result: TResult;
}

export type RpcSchema = Record<string, RpcEndpoint>;

export type RpcHandlerMap<TSchema extends RpcSchema> = {
  [K in keyof TSchema]: (
    args: TSchema[K]['args'],
    ctx: RpcHandlerContext,
  ) => Promise<TSchema[K]['result']> | TSchema[K]['result'];
};

export interface RpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  onLeaderResolved?: (info: {
    leaderTabId: string | null;
    leaderBuildVersion: string | null;
  }) => void;
}

export interface SerializedRpcError {
  name?: string;
  message: string;
  code?: string;
  status?: number;
  requestId?: string;
  size?: number;
  maxBytes?: number;
  appliedName?: string;
  uncertainDelivery?: boolean;
  deviceAnswered?: boolean;
  createdThread?: unknown;
  extra?: Record<string, unknown>;
}

const UNSERIALIZABLE = Symbol('unserializable');
const MAX_RPC_ERROR_EXTRA_DEPTH = 4;

const FORBIDDEN_ERROR_EXTRA_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'prototype',
  'constructor',
]);

type KnownScalarRpcErrorKey = Exclude<
  keyof SerializedRpcError,
  'message' | 'createdThread' | 'extra'
>;

const RPC_ERROR_FIELD_GUARDS: ReadonlyArray<
  readonly [KnownScalarRpcErrorKey, (value: unknown) => boolean]
> = [
  ['name', (v) => typeof v === 'string' && v.length > 0 && v !== 'Error'],
  ['code', (v) => typeof v === 'string'],
  ['status', (v) => typeof v === 'number' && Number.isFinite(v)],
  ['requestId', (v) => typeof v === 'string'],
  ['size', (v) => typeof v === 'number' && Number.isFinite(v)],
  ['maxBytes', (v) => typeof v === 'number' && Number.isFinite(v)],
  ['appliedName', (v) => typeof v === 'string'],
  ['uncertainDelivery', (v) => typeof v === 'boolean'],
  ['deviceAnswered', (v) => v === true],
];

const RESERVED_RPC_ERROR_KEYS: ReadonlySet<string> = new Set([
  ...RPC_ERROR_FIELD_GUARDS.map(([key]) => key),
  'message',
  'stack',
  'cause',
  'createdThread',
  'extra',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeRpcErrorValue(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : UNSERIALIZABLE;
  if (depth >= MAX_RPC_ERROR_EXTRA_DEPTH || typeof value !== 'object' || seen.has(value)) {
    return UNSERIALIZABLE;
  }
  if (Array.isArray(value)) {
    seen.add(value);
    const out: unknown[] = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) {
      const sanitized = sanitizeRpcErrorValue(value[i], depth + 1, seen);
      out[i] = sanitized === UNSERIALIZABLE ? undefined : sanitized;
    }
    seen.delete(value);
    return out;
  }
  if (!isPlainRecord(value)) return UNSERIALIZABLE;
  seen.add(value);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_ERROR_EXTRA_KEYS.has(key) || entry === undefined) continue;
    const sanitized = sanitizeRpcErrorValue(entry, depth + 1, seen);
    if (sanitized !== UNSERIALIZABLE) out[key] = sanitized;
  }
  seen.delete(value);
  return out;
}

function copyKnownRpcErrorFields(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
): void {
  for (const [key, guard] of RPC_ERROR_FIELD_GUARDS) {
    const value = source[key];
    if (guard(value)) target[key] = value;
  }
  if (source.createdThread !== undefined) {
    const createdThread = sanitizeRpcErrorValue(source.createdThread);
    if (createdThread !== UNSERIALIZABLE) target.createdThread = createdThread;
  }
}

function copySanitizedRpcErrorExtra(
  source: object,
  assign: (key: string, value: unknown) => void,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (
      FORBIDDEN_ERROR_EXTRA_KEYS.has(key) ||
      RESERVED_RPC_ERROR_KEYS.has(key) ||
      value === undefined
    ) {
      continue;
    }
    const sanitized = sanitizeRpcErrorValue(value);
    if (sanitized !== UNSERIALIZABLE) assign(key, sanitized);
  }
}

/**
 * Returns true when an RPC/send error leaves Desktop delivery status uncertain
 * (e.g. request timeout or leader tab closed/changed while the write was already in flight).
 * Callers must keep uploaded attachments protected and preserve the original `clientId`.
 */
export function isUncertainDeliveryError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; uncertainDelivery?: unknown; inFlight?: unknown };
    if (rec.uncertainDelivery === true) return true;
    if (rec.uncertainDelivery === false) return false;
    if (typeof rec.inFlight === 'boolean') return rec.inFlight;
    if (rec.code === 'INVOKE_TIMEOUT') return false;
    if (rec.code === 'RPC_TIMEOUT' || rec.code === 'LEADER_CHANGED') return true;
  }
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /timed?\s*out|timeout/i.test(msg);
}

type HubMessage<TEvent> =
  | {
      kind: 'rpc-req';
      reqId: string;
      fromTabId: string;
      toLeaderTabId: string | null;
      toLeaderTerm?: number;
      accountScope?: string | null;
      originScoped?: true;
      method: string;
      args: readonly unknown[];
    }
  | {
      kind: 'rpc-res';
      reqId: string;
      fromTabId: string;
      fromBuildVersion?: string;
      fromLeaderTerm?: number;
      toTabId: string;
      ok: true;
      result: unknown;
    }
  | {
      kind: 'rpc-res';
      reqId: string;
      fromTabId: string;
      fromBuildVersion?: string;
      fromLeaderTerm?: number;
      toTabId: string;
      ok: false;
      error: SerializedRpcError;
    }
  | {
      kind: 'rpc-progress';
      reqId: string;
      fromTabId: string;
      toTabId: string;
      loadedBytes: number;
      totalBytes: number;
    }
  | {
      kind: 'rpc-abort';
      reqId: string;
      fromTabId: string;
    }
  | {
      kind: 'event';
      fromLeaderTabId: string;
      fromBuildVersion?: string;
      accountScope?: string | null;
      event: TEvent;
    }
  | {
      kind: 'leader-ready';
      leaderTabId: string;
      fromBuildVersion?: string;
      leaderTerm?: number;
    }
  | {
      kind: 'peer-state';
      fromTabId: string;
      subscribedThreads: string[];
      retainedConfigDevices: string[];
      botGroupViews?: string[];
      visible?: boolean;
      foregroundResume?: boolean;
      accountScope?: string | null;
    }
  | {
      kind: 'peer-goodbye';
      fromTabId: string;
    };

export interface RpcHandlerContext {
  fromTabId: string;
  signal: AbortSignal;
  onProgress: (loadedBytes: number, totalBytes: number) => void;
  hasAccountScope?: boolean;
  hasOriginAccountScope?: boolean;
  accountScope?: string | null;
}

export interface TabSyncHubOptions<TEvent> {
  leader: TabConnectionLeader;
  channelName?: string;
  rpcTimeoutMs?: number;
  now?: () => number;
  handleRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown>;
  onRemoteEvent: (
    event: TEvent,
    meta?: {
      fromLeaderTabId: string;
      hasAccountScope?: boolean;
      accountScope?: string | null;
      isReplay?: boolean;
    },
  ) => void;
  onLeaderReady?: (leaderTabId: string) => void;
  onLeaderConfirmed?: (
    leaderTabId: string,
    info?: { bufferOverflowed?: boolean; replacementConfirmed?: boolean },
  ) => void;
  onThreadSubscriptionDiff?: (diff: { added: string[]; removed: string[] }) => void;
  onConfigRetainDiff?: (diff: { added: string[]; removed: string[] }) => void;
  onBotGroupViewDiff?: (diff: { added: string[]; removed: string[] }) => void;
  onPeerForegroundResume?: (fromTabId: string) => void;
  getAccountScope?: () => string | null;
  getAccountScopeGeneration?: () => number;
  isUnscopedRpcMethod?: (method: string) => boolean;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  targetLeaderTabId: string | null;
  dispatchedLeaderTerm: number;
  dispatchedElectionSeq: number;
  timer: ReturnType<typeof setTimeout>;
  resetTimer: () => void;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  onLeaderResolved?: (info: { leaderTabId: string | null; leaderBuildVersion: string | null }) => void;
  cleanupAbort?: () => void;
}

function safeErrorFallbackMessage(err: unknown): string {
  try {
    return String(err);
  } catch {
    return 'Cross-tab RPC failed';
  }
}

export function serializeRpcError(err: unknown): SerializedRpcError {
  if (!err || typeof err !== 'object') {
    return { message: safeErrorFallbackMessage(err) };
  }
  try {
    const source = err as Record<string, unknown>;
    const out: SerializedRpcError = {
      message: typeof source.message === 'string' ? source.message : safeErrorFallbackMessage(err),
    };
    copyKnownRpcErrorFields(source, out as unknown as Record<string, unknown>);
    const extra: Record<string, unknown> = {};
    let hasExtra = false;
    copySanitizedRpcErrorExtra(source, (key, value) => {
      extra[key] = value;
      hasExtra = true;
    });
    if (hasExtra) out.extra = extra;
    return out;
  } catch {
    return { message: safeErrorFallbackMessage(err) };
  }
}

export function deserializeRpcError(payload: SerializedRpcError): Error {
  const err = new Error(payload.message || 'Cross-tab RPC failed');
  const target = err as unknown as Record<string, unknown>;
  copyKnownRpcErrorFields(payload as unknown as Record<string, unknown>, target);
  if (isPlainRecord(payload.extra)) {
    copySanitizedRpcErrorExtra(payload.extra, (key, value) => {
      target[key] = value;
    });
  }
  return err;
}

export class TabSyncHub<TEvent, TRpcSchema extends RpcSchema = RpcSchema> {
  readonly tabId: string;
  private readonly leader: TabConnectionLeader;
  private readonly channelName: string;
  private readonly rpcTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly handleRpcFn: TabSyncHubOptions<TEvent>['handleRpc'];
  private readonly onRemoteEventFn: TabSyncHubOptions<TEvent>['onRemoteEvent'];
  private readonly onLeaderReadyFn: TabSyncHubOptions<TEvent>['onLeaderReady'];
  private readonly onLeaderConfirmedFn: TabSyncHubOptions<TEvent>['onLeaderConfirmed'];
  private readonly onThreadSubscriptionDiffFn: TabSyncHubOptions<TEvent>['onThreadSubscriptionDiff'];
  private readonly onConfigRetainDiffFn: TabSyncHubOptions<TEvent>['onConfigRetainDiff'];
  private readonly onBotGroupViewDiffFn: TabSyncHubOptions<TEvent>['onBotGroupViewDiff'];
  private readonly onPeerForegroundResumeFn: TabSyncHubOptions<TEvent>['onPeerForegroundResume'];
  private readonly getAccountScopeFn: TabSyncHubOptions<TEvent>['getAccountScope'];
  private readonly getAccountScopeGenerationFn: TabSyncHubOptions<TEvent>['getAccountScopeGeneration'];
  private readonly isUnscopedRpcMethodFn: TabSyncHubOptions<TEvent>['isUnscopedRpcMethod'];

  private channel: BroadcastChannel | null = null;
  private started = false;
  private knownLeaderTabId: string | null = null;
  private knownLeaderBuildVersion: string | null = null;
  private lastElectedLeaderTabId: string | null = null;
  private departedLeaderTabId: string | null = null;
  private announcedReplacementLeaderTabId: string | null = null;
  private pendingReplacementEvents: {
    leaderTabId: string;
    events: Array<{ event: TEvent; hasAccountScope: boolean; accountScope: string | null }>;
    overflowed: boolean;
  } | null = null;
  private leaderTerm = 0;
  private leaderElectionSeq = 0;
  private readonly leaderTermByTab = new Map<string, number>();
  private readonly leaderTermElectionSeqByTab = new Map<string, number>();
  private readonly leaderElectionSeqByTab = new Map<string, number>();
  private leaderReadyWaiters: Array<() => void> = [];

  // Follower -> Leader pending calls
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  // Leader in-flight RPC abort controllers keyed by reqId
  private readonly activeRpcAborts = new Map<string, AbortController>();
  private rpcDrainWaiters: Array<() => void> = [];

  // Local tab's own desired subscriptions (preserved across leader failovers!)
  private readonly localSubscribedThreads = new Set<string>();
  private readonly localRetainedConfigs = new Map<string, number>();
  private readonly localBotGroupViews = new Map<string, number>();
  private configRetainGeneration = 0;
  private botGroupViewGeneration = 0;
  private accountBoundaryCrossed = false;

  // Leader-side aggregated ref-count maps across ALL tabs (including self)
  private readonly peerThreads = new Map<string, Set<string>>();
  private readonly peerConfigs = new Map<string, Set<string>>();
  private readonly peerBotGroupViews = new Map<string, Set<string>>();
  private readonly peerVisible = new Map<string, boolean>();
  private readonly peerLastSeen = new Map<string, number>();

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeLeaderState: (() => void) | null = null;
  private unsubscribeLeaderId: (() => void) | null = null;
  private boundUnloadHandler: (() => void) | null = null;
  private boundPageShowHandler: ((event: Event) => void) | null = null;
  private boundVisibilityHandler: (() => void) | null = null;

  constructor(opts: TabSyncHubOptions<TEvent>) {
    this.leader = opts.leader;
    this.tabId = opts.leader.tabId;
    this.channelName = opts.channelName ?? DEFAULT_HUB_CHANNEL;
    this.rpcTimeoutMs = opts.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.nowFn = opts.now ?? (() => Date.now());
    this.handleRpcFn = opts.handleRpc;
    this.onRemoteEventFn = opts.onRemoteEvent;
    this.onLeaderReadyFn = opts.onLeaderReady;
    this.onLeaderConfirmedFn = opts.onLeaderConfirmed;
    this.onThreadSubscriptionDiffFn = opts.onThreadSubscriptionDiff;
    this.onConfigRetainDiffFn = opts.onConfigRetainDiff;
    this.onBotGroupViewDiffFn = opts.onBotGroupViewDiff;
    this.onPeerForegroundResumeFn = opts.onPeerForegroundResume;
    this.getAccountScopeFn = opts.getAccountScope;
    this.getAccountScopeGenerationFn = opts.getAccountScopeGeneration;
    this.isUnscopedRpcMethodFn = opts.isUnscopedRpcMethod;
  }

  isLeader(): boolean {
    return this.leader.getState() === 'leader';
  }

  hasChannel(): boolean {
    return this.channel !== null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    this.channel = openBroadcastChannel<HubMessage<TEvent>>(this.channelName, (data) => {
      this.handleMessage(data);
    });

    this.lastElectedLeaderTabId = this.leader.getLeaderTabId();
    this.setKnownLeader(this.lastElectedLeaderTabId, this.leader.getLeaderBuildVersion());

    this.unsubscribeLeaderState = this.leader.onChange((state: TabLeadershipState) => {
      if (state === 'leader') {
        this.announcedReplacementLeaderTabId = null;
        this.pendingReplacementEvents = null;
        this.leaderTerm += 1;
        this.setKnownLeader(this.tabId, this.leader.getOwnBuildVersion());
        this.wakeLeaderWaiters();
        // Seed leader's peer maps with our own local subscriptions
        this.peerThreads.set(this.tabId, new Set(this.localSubscribedThreads));
        this.peerConfigs.set(this.tabId, new Set(this.localRetainedConfigs.keys()));
        this.peerBotGroupViews.set(this.tabId, new Set(this.localBotGroupViews.keys()));
        this.postLeaderReady();
      } else {
        // Demoted from leader: clear remote peer maps and announce our own state to new leader
        for (const key of [...this.peerThreads.keys()]) {
          if (key !== this.tabId) this.peerThreads.delete(key);
        }
        for (const key of [...this.peerConfigs.keys()]) {
          if (key !== this.tabId) this.peerConfigs.delete(key);
        }
        for (const key of [...this.peerBotGroupViews.keys()]) {
          if (key !== this.tabId) this.peerBotGroupViews.delete(key);
        }
        this.peerVisible.clear();
        this.peerLastSeen.clear();
        this.abortAllActiveRpcs();
        this.announcePeerState();
      }
    });

    this.unsubscribeLeaderId = this.leader.onLeaderChange((nextLeaderId) => {
      const prev = this.knownLeaderTabId;
      const prevElected = this.lastElectedLeaderTabId;
      this.lastElectedLeaderTabId = nextLeaderId;
      if (prevElected !== nextLeaderId) {
        const prevElectionSeq = this.leaderElectionSeq;
        this.leaderElectionSeq += 1;
        if (nextLeaderId) {
          this.leaderElectionSeqByTab.set(nextLeaderId, this.leaderElectionSeq);
          if (this.leaderTermElectionSeqByTab.get(nextLeaderId) === prevElectionSeq) {
            this.leaderTermElectionSeqByTab.set(nextLeaderId, this.leaderElectionSeq);
          }
        }
      }
      const departingLeaderId = prevElected ?? prev;
      if (nextLeaderId) {
        this.departedLeaderTabId = null;
      } else if (departingLeaderId) {
        this.departedLeaderTabId = departingLeaderId;
      }
      if (nextLeaderId || !prev || prev === prevElected) {
        this.setKnownLeader(
          nextLeaderId,
          nextLeaderId ? this.leader.getLeaderBuildVersion() : null,
        );
      }
      if (nextLeaderId) {
        let bufferedToReplay: Array<{
          event: TEvent;
          hasAccountScope: boolean;
          accountScope: string | null;
        }> | null = null;
        let bufferOverflowed = false;
        const replacementConfirmed = this.announcedReplacementLeaderTabId === nextLeaderId;
        this.announcedReplacementLeaderTabId = null;
        if (this.pendingReplacementEvents) {
          if (!this.isLeader() && this.pendingReplacementEvents.leaderTabId === nextLeaderId) {
            bufferOverflowed = this.pendingReplacementEvents.overflowed;
            if (!bufferOverflowed) {
              bufferedToReplay = this.pendingReplacementEvents.events;
            }
          }
          this.pendingReplacementEvents = null;
        }
        if (!this.isLeader()) {
          this.rejectPendingRpcs(
            Object.assign(new Error('Tab leader changed while request was in flight'), {
              code: 'LEADER_CHANGED',
              uncertainDelivery: true,
            }),
            (pending) => pending.targetLeaderTabId !== nextLeaderId,
          );
        }
        this.wakeLeaderWaiters();
        if (bufferedToReplay) {
          for (const item of bufferedToReplay) {
            if (this.isLeader() || this.leader.getLeaderTabId() !== nextLeaderId) break;
            this.onRemoteEventFn(item.event, {
              fromLeaderTabId: nextLeaderId,
              hasAccountScope: item.hasAccountScope,
              accountScope: item.accountScope,
              isReplay: true,
            });
          }
        }
        if (!this.isLeader() && nextLeaderId !== this.tabId) {
          this.onLeaderConfirmedFn?.(
            nextLeaderId,
            bufferOverflowed || replacementConfirmed
              ? {
                  ...(bufferOverflowed ? { bufferOverflowed: true } : {}),
                  ...(replacementConfirmed ? { replacementConfirmed: true } : {}),
                }
              : undefined,
          );
        }
      } else if (departingLeaderId && !this.isLeader()) {
        this.rejectPendingRpcs(
          Object.assign(new Error('Tab leader changed while request was in flight'), {
            code: 'LEADER_CHANGED',
            uncertainDelivery: true,
          }),
          (pending) => !pending.targetLeaderTabId || pending.targetLeaderTabId === departingLeaderId,
        );
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.boundUnloadHandler = () => {
        if (!this.isLeader()) {
          this.post({ kind: 'peer-goodbye', fromTabId: this.tabId });
        }
      };
      window.addEventListener('pagehide', this.boundUnloadHandler);
      window.addEventListener('beforeunload', this.boundUnloadHandler);
      this.boundPageShowHandler = (event: Event) => {
        if (!this.isLeader() && Boolean((event as { persisted?: unknown } | undefined)?.persisted)) {
          this.announcePeerState({ foregroundResume: true });
        }
      };
      window.addEventListener('pageshow', this.boundPageShowHandler);
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.boundVisibilityHandler = () => {
        if (!this.isLeader()) {
          const becameVisible = document.visibilityState === 'visible';
          this.announcePeerState(becameVisible ? { foregroundResume: true } : undefined);
        }
      };
      document.addEventListener('visibilitychange', this.boundVisibilityHandler);
    }

    this.heartbeatTimer = setInterval(() => {
      if (!this.started) return;
      if (this.isLeader()) {
        this.pruneExpiredPeers();
      } else {
        this.announcePeerState();
      }
    }, PEER_HEARTBEAT_MS);

    if (this.isLeader()) {
      this.leaderTerm += 1;
      this.peerThreads.set(this.tabId, new Set(this.localSubscribedThreads));
      this.peerConfigs.set(this.tabId, new Set(this.localRetainedConfigs.keys()));
      this.peerBotGroupViews.set(this.tabId, new Set(this.localBotGroupViews.keys()));
      this.postLeaderReady();
    } else {
      this.announcePeerState();
    }
  }

  private setKnownLeader(tabId: string | null, buildVersion?: string | null): void {
    const cleanBuild =
      typeof buildVersion === 'string' && buildVersion.trim() ? buildVersion.trim() : null;
    if (this.knownLeaderTabId !== tabId) {
      this.knownLeaderTabId = tabId;
      this.knownLeaderBuildVersion = cleanBuild;
      return;
    }
    if (cleanBuild !== null) {
      this.knownLeaderBuildVersion = cleanBuild;
    }
  }

  private resolveLeaderBuildVersion(targetLeaderTabId: string | null): string | null {
    if (!targetLeaderTabId) return null;
    if (this.knownLeaderTabId === targetLeaderTabId && this.knownLeaderBuildVersion) {
      return this.knownLeaderBuildVersion;
    }
    if (this.leader.getLeaderTabId() === targetLeaderTabId) {
      return this.leader.getLeaderBuildVersion();
    }
    return null;
  }

  private postLeaderReady(): void {
    const ownBuild = this.leader.getOwnBuildVersion();
    this.post({
      kind: 'leader-ready',
      leaderTabId: this.tabId,
      ...(ownBuild ? { fromBuildVersion: ownBuild } : {}),
      ...(this.leaderTerm > 0 ? { leaderTerm: this.leaderTerm } : {}),
    });
  }

  announceLeaderReady(): void {
    if (!this.started || !this.isLeader()) return;
    this.postLeaderReady();
  }

  broadcastEvent(event: TEvent): void {
    if (!this.started || !this.isLeader()) return;
    const ownBuild = this.leader.getOwnBuildVersion();
    this.post({
      kind: 'event',
      fromLeaderTabId: this.tabId,
      ...(ownBuild ? { fromBuildVersion: ownBuild } : {}),
      ...(this.getAccountScopeFn ? { accountScope: this.getAccountScopeFn() } : {}),
      event,
    });
  }

  /**
   * Registers a local thread subscription for this tab and returns whether the leader
   * should issue a remote subscribe (first viewer) or unsubscribe (last viewer left).
   */
  setLocalThreadSubscription(
    threadId: string | null,
    previousThreadId?: string | null,
  ): { added: string[]; removed: string[] } {
    const prevAgg = this.isLeader() ? this.getAllSubscribedThreads() : null;

    if (previousThreadId && previousThreadId !== threadId) {
      this.localSubscribedThreads.delete(previousThreadId);
    }
    if (threadId) {
      this.localSubscribedThreads.add(threadId);
    }

    if (this.isLeader()) {
      this.peerThreads.set(this.tabId, new Set(this.localSubscribedThreads));
      const nextAgg = this.getAllSubscribedThreads();
      return diffSets(prevAgg!, nextAgg);
    }

    this.announcePeerState();
    return { added: threadId ? [threadId] : [], removed: [] };
  }

  removeLocalThreadSubscription(threadId: string): { removed: string[] } {
    const prevAgg = this.isLeader() ? this.getAllSubscribedThreads() : null;
    this.localSubscribedThreads.delete(threadId);

    if (this.isLeader()) {
      this.peerThreads.set(this.tabId, new Set(this.localSubscribedThreads));
      const nextAgg = this.getAllSubscribedThreads();
      return { removed: diffSets(prevAgg!, nextAgg).removed };
    }

    this.announcePeerState();
    return { removed: [] };
  }

  hasCrossedAccountBoundary(): boolean {
    return this.accountBoundaryCrossed;
  }

  clearAccountScopedSubscriptions(opts?: { markBoundary?: boolean }): void {
    const hadLocal =
      this.localSubscribedThreads.size > 0 ||
      this.localRetainedConfigs.size > 0 ||
      this.localBotGroupViews.size > 0;
    if (opts?.markBoundary !== false) {
      this.accountBoundaryCrossed = true;
    }
    this.localSubscribedThreads.clear();
    this.localRetainedConfigs.clear();
    this.localBotGroupViews.clear();
    this.peerThreads.clear();
    this.peerConfigs.clear();
    this.peerBotGroupViews.clear();
    this.announcedReplacementLeaderTabId = null;
    this.pendingReplacementEvents = null;
    this.configRetainGeneration += 1;
    this.botGroupViewGeneration += 1;
    if (!this.isLeader() && hadLocal) {
      this.announcePeerState();
    }
  }

  retainLocalConfigDevice(deviceId: string): { added: boolean; release: () => { removed: boolean } } {
    const retainGen = this.configRetainGeneration;
    const prevHas = this.isLeader() ? this.isConfigDeviceRetained(deviceId) : false;
    const prevCount = this.localRetainedConfigs.get(deviceId) ?? 0;
    this.localRetainedConfigs.set(deviceId, prevCount + 1);
    let added = false;

    if (this.isLeader()) {
      this.peerConfigs.set(this.tabId, new Set(this.localRetainedConfigs.keys()));
      added = !prevHas;
    } else if (prevCount === 0) {
      this.announcePeerState();
    }

    let released = false;
    return {
      added,
      release: () => {
        if (released || retainGen !== this.configRetainGeneration) return { removed: false };
        released = true;
        const cur = this.localRetainedConfigs.get(deviceId) ?? 0;
        if (cur <= 1) {
          this.localRetainedConfigs.delete(deviceId);
        } else {
          this.localRetainedConfigs.set(deviceId, cur - 1);
        }
        if (this.isLeader()) {
          this.peerConfigs.set(this.tabId, new Set(this.localRetainedConfigs.keys()));
          return { removed: !this.isConfigDeviceRetained(deviceId) };
        }
        if (cur <= 1) {
          this.announcePeerState();
        }
        return { removed: false };
      },
    };
  }

  getAllSubscribedThreads(): Set<string> {
    const result = new Set<string>(this.localSubscribedThreads);
    for (const set of this.peerThreads.values()) {
      for (const id of set) result.add(id);
    }
    return result;
  }

  getAllRetainedConfigDevices(): Set<string> {
    const result = new Set<string>(this.localRetainedConfigs.keys());
    for (const set of this.peerConfigs.values()) {
      for (const id of set) result.add(id);
    }
    return result;
  }

  retainLocalBotGroupView(viewKey: string): { added: boolean; release: () => { removed: boolean } } {
    const retainGen = this.botGroupViewGeneration;
    const prevHas = this.isLeader() ? this.isBotGroupViewRetained(viewKey) : false;
    const prevCount = this.localBotGroupViews.get(viewKey) ?? 0;
    this.localBotGroupViews.set(viewKey, prevCount + 1);
    let added = false;

    if (this.isLeader()) {
      this.peerBotGroupViews.set(this.tabId, new Set(this.localBotGroupViews.keys()));
      added = !prevHas;
    } else if (prevCount === 0) {
      this.announcePeerState();
    }

    let released = false;
    return {
      added,
      release: () => {
        if (released || retainGen !== this.botGroupViewGeneration) return { removed: false };
        released = true;
        const cur = this.localBotGroupViews.get(viewKey) ?? 0;
        if (cur <= 1) {
          this.localBotGroupViews.delete(viewKey);
        } else {
          this.localBotGroupViews.set(viewKey, cur - 1);
        }
        if (this.isLeader()) {
          this.peerBotGroupViews.set(this.tabId, new Set(this.localBotGroupViews.keys()));
          return { removed: !this.isBotGroupViewRetained(viewKey) };
        }
        if (cur <= 1) {
          this.announcePeerState();
        }
        return { removed: false };
      },
    };
  }

  getAllBotGroupViews(): Set<string> {
    const result = new Set<string>(this.localBotGroupViews.keys());
    for (const set of this.peerBotGroupViews.values()) {
      for (const id of set) result.add(id);
    }
    return result;
  }

  isBotGroupViewRetained(viewKey: string): boolean {
    if (this.localBotGroupViews.has(viewKey)) return true;
    for (const set of this.peerBotGroupViews.values()) {
      if (set.has(viewKey)) return true;
    }
    return false;
  }

  isThreadSubscribed(threadId: string): boolean {
    if (this.localSubscribedThreads.has(threadId)) return true;
    for (const set of this.peerThreads.values()) {
      if (set.has(threadId)) return true;
    }
    return false;
  }

  isConfigDeviceRetained(deviceId: string): boolean {
    if (this.localRetainedConfigs.has(deviceId)) return true;
    for (const set of this.peerConfigs.values()) {
      if (set.has(deviceId)) return true;
    }
    return false;
  }

  isAnyConfigRetainerVisible(deviceId: string): boolean {
    const localVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    if (this.localRetainedConfigs.has(deviceId) && localVisible) return true;
    for (const [peerId, set] of this.peerConfigs.entries()) {
      if (peerId === this.tabId) continue;
      if (set.has(deviceId) && this.peerVisible.get(peerId) !== false) {
        return true;
      }
    }
    return false;
  }

  getLocalSubscribedThreads(): string[] {
    return [...this.localSubscribedThreads];
  }

  async waitForLeader(
    timeoutMs = LEADER_WAIT_TIMEOUT_MS,
    opts?: {
      excludeLeaderTabId?: string | null;
      excludeLeaderTerm?: number;
      excludeElectionSeq?: number;
    },
  ): Promise<'leader' | 'follower'> {
    const excluded = opts?.excludeLeaderTabId ?? null;
    const excludedTerm =
      opts?.excludeLeaderTerm !== undefined
        ? opts.excludeLeaderTerm > 0
          ? opts.excludeLeaderTerm
          : 0
        : opts?.excludeElectionSeq !== undefined
          ? 0
          : excluded
            ? (this.leaderTermByTab.get(excluded) ?? 0)
            : 0;
    const excludedElectionSeq =
      typeof opts?.excludeElectionSeq === 'number'
        ? opts.excludeElectionSeq
        : this.leaderElectionSeq;
    const hasAcceptableLeader = (): boolean => {
      const id = this.knownLeaderTabId ?? this.leader.getLeaderTabId();
      if (!id || id === this.tabId) return false;
      if (id !== excluded) return true;
      if (excludedTerm > 0) {
        return (this.leaderTermByTab.get(id) ?? 0) > excludedTerm;
      }
      return (this.leaderElectionSeqByTab.get(id) ?? 0) > excludedElectionSeq;
    };
    if (this.isLeader()) return 'leader';
    if (hasAcceptableLeader()) return 'follower';

    return new Promise<'leader' | 'follower'>((resolve, reject) => {
      let settled = false;
      const done = (role: 'leader' | 'follower') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.leaderReadyWaiters = this.leaderReadyWaiters.filter((fn) => fn !== check);
        resolve(role);
      };
      const check = () => {
        if (this.isLeader()) {
          done('leader');
          return;
        }
        if (hasAcceptableLeader()) {
          done('follower');
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.leaderReadyWaiters = this.leaderReadyWaiters.filter((fn) => fn !== check);
        reject(Object.assign(new Error('Timed out waiting for tab leader'), { code: 'LEADER_TIMEOUT' }));
      }, timeoutMs);
      this.leaderReadyWaiters.push(check);
      check();
    });
  }

  async callRpc<K extends keyof TRpcSchema & string>(
    method: K,
    args: TRpcSchema[K]['args'],
    opts?: RpcCallOptions,
  ): Promise<TRpcSchema[K]['result']>;
  async callRpc<TResult>(
    method: string extends keyof TRpcSchema ? string : never,
    args?: readonly unknown[],
    opts?: RpcCallOptions,
  ): Promise<TResult>;
  async callRpc(
    method: string,
    args: readonly unknown[] = [],
    opts?: RpcCallOptions,
  ): Promise<unknown> {
    if (!this.channel) {
      throw Object.assign(new Error('Cross-tab channel unavailable'), { code: 'NO_CHANNEL' });
    }
    if (opts?.signal?.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' });
    }
    const hasCapturedScope = Boolean(this.getAccountScopeFn);
    const capturedAccountScope = this.getAccountScopeFn ? this.getAccountScopeFn() : null;
    const capturedScopeGeneration = this.getAccountScopeGenerationFn?.();
    const enforceOriginScope =
      hasCapturedScope &&
      (this.isUnscopedRpcMethodFn
        ? !this.isUnscopedRpcMethodFn(method)
        : method !== 'getFullSyncState');

    const role = await this.waitForLeader();
    if (opts?.signal?.aborted) {
      throw Object.assign(new Error('Aborted'), {
        name: 'AbortError',
        code: 'ABORTED',
        uncertainDelivery: false,
      });
    }
    if (
      enforceOriginScope &&
      ((this.getAccountScopeFn && this.getAccountScopeFn() !== capturedAccountScope) ||
        (capturedScopeGeneration !== undefined &&
          this.getAccountScopeGenerationFn &&
          this.getAccountScopeGenerationFn() !== capturedScopeGeneration))
    ) {
      throw Object.assign(new Error('Account scope changed before RPC dispatch'), {
        code: 'ACCOUNT_SCOPE_CHANGED',
        uncertainDelivery: false,
      });
    }
    if (role === 'leader') {
      throw Object.assign(new Error('Promoted to leader'), { code: 'PROMOTED_TO_LEADER' });
    }

    const reqId = randomUuid();
    const timeoutMs = opts?.timeoutMs ?? this.rpcTimeoutMs;

    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        const pending = this.pendingRpcs.get(reqId);
        if (pending) {
          clearTimeout(pending.timer);
          pending.cleanupAbort?.();
          this.pendingRpcs.delete(reqId);
        }
      };

      const armTimer = () =>
        setTimeout(() => {
          cleanup();
          // Abort the leader-side operation so timed-out uploads/calls cannot complete in the background.
          this.post({ kind: 'rpc-abort', reqId, fromTabId: this.tabId });
          reject(
            Object.assign(new Error(`Cross-tab RPC timed out (${method})`), {
              code: 'RPC_TIMEOUT',
              uncertainDelivery: true,
            }),
          );
        }, timeoutMs);

      const timer = armTimer();

      let cleanupAbort: (() => void) | undefined;
      if (opts?.signal) {
        const onAbort = () => {
          cleanup();
          this.post({ kind: 'rpc-abort', reqId, fromTabId: this.tabId });
          reject(Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' }));
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => opts.signal?.removeEventListener('abort', onAbort);
      }

      const targetLeaderTabId = this.knownLeaderTabId ?? this.leader.getLeaderTabId();
      const observedTermElectionSeq = targetLeaderTabId
        ? this.leaderTermElectionSeqByTab.get(targetLeaderTabId)
        : undefined;
      const dispatchedLeaderTerm =
        targetLeaderTabId && observedTermElectionSeq === this.leaderElectionSeq
          ? (this.leaderTermByTab.get(targetLeaderTabId) ?? 0)
          : 0;
      const entry: PendingRpc = {
        resolve: resolve as (v: unknown) => void,
        reject,
        targetLeaderTabId,
        dispatchedLeaderTerm,
        dispatchedElectionSeq: this.leaderElectionSeq,
        timer,
        resetTimer: () => {
          clearTimeout(entry.timer);
          entry.timer = armTimer();
        },
        onProgress: opts?.onProgress,
        onLeaderResolved: opts?.onLeaderResolved,
        cleanupAbort,
      };
      this.pendingRpcs.set(reqId, entry);

      opts?.onLeaderResolved?.({
        leaderTabId: targetLeaderTabId,
        leaderBuildVersion: this.resolveLeaderBuildVersion(targetLeaderTabId),
      });

      this.post({
        kind: 'rpc-req',
        reqId,
        fromTabId: this.tabId,
        toLeaderTabId: targetLeaderTabId,
        ...(dispatchedLeaderTerm > 0 ? { toLeaderTerm: dispatchedLeaderTerm } : {}),
        ...(hasCapturedScope
          ? { accountScope: capturedAccountScope, originScoped: true as const }
          : {}),
        method,
        args,
      });
    });
  }

  private announcePeerState(opts?: { foregroundResume?: boolean }): void {
    if (!this.started || this.isLeader()) return;
    const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
    this.post({
      kind: 'peer-state',
      fromTabId: this.tabId,
      subscribedThreads: [...this.localSubscribedThreads],
      retainedConfigDevices: [...this.localRetainedConfigs.keys()],
      botGroupViews: [...this.localBotGroupViews.keys()],
      visible,
      ...(opts?.foregroundResume ? { foregroundResume: true } : {}),
      ...(this.getAccountScopeFn ? { accountScope: this.getAccountScopeFn() } : {}),
    });
  }

  private post(msg: HubMessage<TEvent>): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      // Ignore closed channel or cloning errors
    }
  }

  private wakeLeaderWaiters(): void {
    for (const fn of [...this.leaderReadyWaiters]) {
      try {
        fn();
      } catch {
      }
    }
  }

  private rejectPendingRpcs(error: Error, shouldReject?: (pending: PendingRpc) => boolean): void {
    const code = (error as { code?: unknown }).code;
    for (const [reqId, pending] of [...this.pendingRpcs.entries()]) {
      if (shouldReject && !shouldReject(pending)) {
        continue;
      }
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pendingRpcs.delete(reqId);
      if (
        (code === 'LEADER_CHANGED' || code === 'LEADER_CHANGED_BEFORE_DISPATCH') &&
        pending.targetLeaderTabId
      ) {
        const tagged = Object.assign(new Error(error.message), error, {
          attemptedLeaderTabId: pending.targetLeaderTabId,
          attemptedElectionSeq: pending.dispatchedElectionSeq,
          ...(pending.dispatchedLeaderTerm > 0
            ? { attemptedLeaderTerm: pending.dispatchedLeaderTerm }
            : {}),
        });
        pending.reject(tagged);
      } else {
        pending.reject(error);
      }
    }
  }

  hasActiveRpcs(): boolean {
    return this.activeRpcAborts.size > 0;
  }

  /**
   * Resolves to `true` once all currently executing leader-side proxied RPCs settle, or `false`
   * if active RPCs are still running when `timeoutMs` elapses. Used by voluntary build-upgrade
   * handoff so in-flight sibling uploads/sends are postponed rather than aborted.
   */
  waitForActiveRpcsToDrain(timeoutMs = 15_000): Promise<boolean> {
    if (this.activeRpcAborts.size === 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (drained: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = this.rpcDrainWaiters.indexOf(onDrained);
        if (idx >= 0) this.rpcDrainWaiters.splice(idx, 1);
        resolve(drained);
      };
      const onDrained = () => finish(true);
      const timer = setTimeout(() => finish(this.activeRpcAborts.size === 0), timeoutMs);
      this.rpcDrainWaiters.push(onDrained);
    });
  }

  private notifyRpcDrainedIfEmpty(): void {
    if (this.activeRpcAborts.size > 0 || this.rpcDrainWaiters.length === 0) return;
    const waiters = this.rpcDrainWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private abortAllActiveRpcs(): void {
    for (const ac of this.activeRpcAborts.values()) {
      try {
        ac.abort();
      } catch {
        // ignore
      }
    }
    this.activeRpcAborts.clear();
    this.notifyRpcDrainedIfEmpty();
  }

  private pruneExpiredPeers(): void {
    const now = this.nowFn();
    const expired: string[] = [];
    for (const [peerId, lastSeen] of this.peerLastSeen.entries()) {
      if (peerId === this.tabId) continue;
      if (now - lastSeen > PEER_EXPIRE_MS) {
        expired.push(peerId);
      }
    }
    if (expired.length === 0) return;

    const prevThreads = this.getAllSubscribedThreads();
    const prevConfigs = this.getAllRetainedConfigDevices();
    const prevBotGroupViews = this.getAllBotGroupViews();
    for (const peerId of expired) {
      this.peerLastSeen.delete(peerId);
      this.peerThreads.delete(peerId);
      this.peerConfigs.delete(peerId);
      this.peerBotGroupViews.delete(peerId);
      this.peerVisible.delete(peerId);
    }
    this.emitPeerDiffs(prevThreads, prevConfigs, prevBotGroupViews);
  }

  private emitPeerDiffs(
    prevThreads: Set<string>,
    prevConfigs: Set<string>,
    prevBotGroupViews: Set<string>,
  ): void {
    const nextThreads = this.getAllSubscribedThreads();
    const threadDiff = diffSets(prevThreads, nextThreads);
    if (threadDiff.added.length > 0 || threadDiff.removed.length > 0) {
      this.onThreadSubscriptionDiffFn?.(threadDiff);
    }
    const nextConfigs = this.getAllRetainedConfigDevices();
    const configDiff = diffSets(prevConfigs, nextConfigs);
    if (configDiff.added.length > 0 || configDiff.removed.length > 0) {
      this.onConfigRetainDiffFn?.(configDiff);
    }
    const nextBotGroupViews = this.getAllBotGroupViews();
    const botGroupViewDiff = diffSets(prevBotGroupViews, nextBotGroupViews);
    if (botGroupViewDiff.added.length > 0 || botGroupViewDiff.removed.length > 0) {
      this.onBotGroupViewDiffFn?.(botGroupViewDiff);
    }
  }

  private handleMessage(msg: HubMessage<TEvent>): void {
    if (!this.started || !msg || typeof msg !== 'object') return;

    if (msg.kind === 'leader-ready') {
      if (msg.leaderTabId === this.tabId) return;
      if (!this.isLeader()) {
        const electedLeaderId = this.leader.getLeaderTabId();
        let termAdvanced = false;
        if (typeof msg.leaderTerm === 'number' && Number.isFinite(msg.leaderTerm) && msg.leaderTerm > 0) {
          const prevTerm = this.leaderTermByTab.get(msg.leaderTabId) ?? 0;
          if (msg.leaderTerm > prevTerm) {
            this.leaderTermByTab.set(msg.leaderTabId, msg.leaderTerm);
            this.leaderTermElectionSeqByTab.set(msg.leaderTabId, this.leaderElectionSeq);
            termAdvanced = prevTerm > 0;
          }
        }
        if (
          !electedLeaderId &&
          msg.leaderTabId === this.departedLeaderTabId &&
          !termAdvanced
        ) {
          return;
        }
        if (
          electedLeaderId &&
          msg.leaderTabId === electedLeaderId &&
          this.announcedReplacementLeaderTabId &&
          this.announcedReplacementLeaderTabId !== msg.leaderTabId &&
          !termAdvanced
        ) {
          return;
        }
        if (
          electedLeaderId === msg.leaderTabId ||
          (msg.leaderTabId === this.departedLeaderTabId && termAdvanced)
        ) {
          this.departedLeaderTabId = null;
        }
        if (
          this.pendingReplacementEvents &&
          this.pendingReplacementEvents.leaderTabId !== msg.leaderTabId
        ) {
          this.pendingReplacementEvents = null;
        }
        if (electedLeaderId && msg.leaderTabId !== electedLeaderId) {
          this.announcedReplacementLeaderTabId = msg.leaderTabId;
        } else if (electedLeaderId === msg.leaderTabId) {
          this.announcedReplacementLeaderTabId = null;
        }
        this.setKnownLeader(msg.leaderTabId, msg.fromBuildVersion);
        this.wakeLeaderWaiters();
        this.announcePeerState();
        this.onLeaderReadyFn?.(msg.leaderTabId);
      }
      return;
    }

    if (msg.kind === 'event') {
      if (msg.fromLeaderTabId === this.tabId || this.isLeader()) return;
      const electedLeaderId = this.leader.getLeaderTabId();
      const hasAccountScope = 'accountScope' in msg;
      const accountScope = hasAccountScope ? (msg.accountScope ?? null) : null;
      const bufferReplacementEvent = () => {
        if (
          !this.pendingReplacementEvents ||
          this.pendingReplacementEvents.leaderTabId !== msg.fromLeaderTabId
        ) {
          this.pendingReplacementEvents = {
            leaderTabId: msg.fromLeaderTabId,
            events: [],
            overflowed: false,
          };
        }
        if (this.pendingReplacementEvents.events.length >= 256) {
          this.pendingReplacementEvents.events.shift();
          this.pendingReplacementEvents.overflowed = true;
        }
        this.pendingReplacementEvents.events.push({
          event: msg.event,
          hasAccountScope,
          accountScope,
        });
      };
      if (electedLeaderId && msg.fromLeaderTabId !== electedLeaderId) {
        if (
          msg.fromLeaderTabId === this.announcedReplacementLeaderTabId &&
          msg.fromLeaderTabId !== this.departedLeaderTabId
        ) {
          bufferReplacementEvent();
        }
        return;
      }
      if (
        !electedLeaderId &&
        (msg.fromLeaderTabId === this.departedLeaderTabId ||
          (this.knownLeaderTabId && msg.fromLeaderTabId !== this.knownLeaderTabId))
      ) {
        return;
      }
      if (
        this.pendingReplacementEvents?.leaderTabId === msg.fromLeaderTabId ||
        (!electedLeaderId && this.announcedReplacementLeaderTabId === msg.fromLeaderTabId)
      ) {
        bufferReplacementEvent();
        return;
      }
      this.setKnownLeader(msg.fromLeaderTabId, msg.fromBuildVersion);
      this.wakeLeaderWaiters();
      this.onRemoteEventFn(msg.event, {
        fromLeaderTabId: msg.fromLeaderTabId,
        hasAccountScope,
        accountScope,
      });
      return;
    }

    if (msg.kind === 'rpc-res') {
      if (msg.toTabId !== this.tabId) return;
      const pending = this.pendingRpcs.get(msg.reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pendingRpcs.delete(msg.reqId);
      pending.onLeaderResolved?.({
        leaderTabId: msg.fromTabId,
        leaderBuildVersion:
          typeof msg.fromBuildVersion === 'string' && msg.fromBuildVersion.trim()
            ? msg.fromBuildVersion.trim()
            : null,
      });
      const replyTerm =
        typeof msg.fromLeaderTerm === 'number' &&
        Number.isFinite(msg.fromLeaderTerm) &&
        msg.fromLeaderTerm > 0
          ? msg.fromLeaderTerm
          : 0;
      if (msg.ok) {
        if (replyTerm > 0 && msg.fromTabId && msg.fromTabId !== this.tabId) {
          const prevTerm = this.leaderTermByTab.get(msg.fromTabId) ?? 0;
          if (replyTerm > prevTerm) {
            this.leaderTermByTab.set(msg.fromTabId, replyTerm);
            this.leaderTermElectionSeqByTab.set(msg.fromTabId, pending.dispatchedElectionSeq);
            this.wakeLeaderWaiters();
          } else if (
            replyTerm === prevTerm &&
            pending.dispatchedElectionSeq === this.leaderElectionSeq &&
            (this.leaderTermElectionSeqByTab.get(msg.fromTabId) ?? 0) < pending.dispatchedElectionSeq
          ) {
            this.leaderTermElectionSeqByTab.set(msg.fromTabId, pending.dispatchedElectionSeq);
          }
        }
        pending.resolve(msg.result);
      } else {
        const err = deserializeRpcError(msg.error);
        const code = (err as { code?: unknown }).code;
        if (replyTerm > 0 && msg.fromTabId && msg.fromTabId !== this.tabId) {
          const prevTerm = this.leaderTermByTab.get(msg.fromTabId) ?? 0;
          if (replyTerm > prevTerm) {
            this.leaderTermByTab.set(msg.fromTabId, replyTerm);
            this.leaderTermElectionSeqByTab.set(msg.fromTabId, this.leaderElectionSeq);
            this.wakeLeaderWaiters();
          }
        }
        const isDifferentLeader = Boolean(
          msg.fromTabId && msg.fromTabId !== pending.targetLeaderTabId,
        );
        const isNewerTermFromSameLeader =
          msg.fromTabId === pending.targetLeaderTabId &&
          pending.dispatchedLeaderTerm > 0 &&
          replyTerm > pending.dispatchedLeaderTerm;
        if (
          code === 'LEADER_CHANGED_BEFORE_DISPATCH' &&
          (isDifferentLeader || isNewerTermFromSameLeader) &&
          !this.isLeader() &&
          msg.fromTabId &&
          msg.fromTabId !== this.tabId &&
          this.leader.getLeaderTabId() === msg.fromTabId
        ) {
          this.setKnownLeader(msg.fromTabId, msg.fromBuildVersion);
          this.wakeLeaderWaiters();
        }
        if (
          (code === 'LEADER_CHANGED' || code === 'LEADER_CHANGED_BEFORE_DISPATCH') &&
          pending.targetLeaderTabId
        ) {
          const attemptedLeaderTerm =
            msg.fromTabId === pending.targetLeaderTabId &&
            !isNewerTermFromSameLeader &&
            replyTerm > 0
              ? replyTerm
              : pending.dispatchedLeaderTerm;
          Object.assign(err, {
            attemptedLeaderTabId: pending.targetLeaderTabId,
            attemptedElectionSeq: pending.dispatchedElectionSeq,
            ...(attemptedLeaderTerm > 0 ? { attemptedLeaderTerm } : {}),
          });
        }
        pending.reject(err);
      }
      return;
    }

    if (msg.kind === 'rpc-progress') {
      if (msg.toTabId !== this.tabId) return;
      const pending = this.pendingRpcs.get(msg.reqId);
      if (pending) {
        // Keep long-running transfers alive as long as bytes are actively progressing.
        pending.resetTimer();
        pending.onProgress?.(msg.loadedBytes, msg.totalBytes);
      }
      return;
    }

    if (msg.kind === 'rpc-abort') {
      if (!this.isLeader()) return;
      const ac = this.activeRpcAborts.get(msg.reqId);
      if (ac) {
        // Keep the RPC entry counted until its handler's `finally` settles so cleanup work
        // (such as presigned-object DELETE on a cancelled upload) drains before leadership yields.
        try {
          ac.abort();
        } catch {
          // ignore
        }
      }
      return;
    }

    if (msg.kind === 'peer-state') {
      if (!this.isLeader() || msg.fromTabId === this.tabId) return;
      if (this.getAccountScopeFn) {
        const scopeMismatch =
          'accountScope' in msg
            ? msg.accountScope !== this.getAccountScopeFn()
            : this.accountBoundaryCrossed;
        if (scopeMismatch) {
          if (
            this.peerThreads.has(msg.fromTabId) ||
            this.peerConfigs.has(msg.fromTabId) ||
            this.peerBotGroupViews.has(msg.fromTabId)
          ) {
            const prevThreads = this.getAllSubscribedThreads();
            const prevConfigs = this.getAllRetainedConfigDevices();
            const prevBotGroupViews = this.getAllBotGroupViews();
            this.peerLastSeen.delete(msg.fromTabId);
            this.peerVisible.delete(msg.fromTabId);
            this.peerThreads.delete(msg.fromTabId);
            this.peerConfigs.delete(msg.fromTabId);
            this.peerBotGroupViews.delete(msg.fromTabId);
            this.emitPeerDiffs(prevThreads, prevConfigs, prevBotGroupViews);
          }
          return;
        }
      }
      const prevThreads = this.getAllSubscribedThreads();
      const prevConfigs = this.getAllRetainedConfigDevices();
      const prevBotGroupViews = this.getAllBotGroupViews();
      this.peerLastSeen.set(msg.fromTabId, this.nowFn());
      this.peerVisible.set(msg.fromTabId, msg.visible !== false);
      this.peerThreads.set(
        msg.fromTabId,
        new Set(Array.isArray(msg.subscribedThreads) ? msg.subscribedThreads : []),
      );
      this.peerConfigs.set(
        msg.fromTabId,
        new Set(Array.isArray(msg.retainedConfigDevices) ? msg.retainedConfigDevices : []),
      );
      this.peerBotGroupViews.set(
        msg.fromTabId,
        new Set(Array.isArray(msg.botGroupViews) ? msg.botGroupViews : []),
      );
      this.emitPeerDiffs(prevThreads, prevConfigs, prevBotGroupViews);
      if (msg.foregroundResume) {
        this.onPeerForegroundResumeFn?.(msg.fromTabId);
      }
      return;
    }

    if (msg.kind === 'peer-goodbye') {
      if (!this.isLeader() || msg.fromTabId === this.tabId) return;
      const prevThreads = this.getAllSubscribedThreads();
      const prevConfigs = this.getAllRetainedConfigDevices();
      const prevBotGroupViews = this.getAllBotGroupViews();
      this.peerLastSeen.delete(msg.fromTabId);
      this.peerVisible.delete(msg.fromTabId);
      this.peerThreads.delete(msg.fromTabId);
      this.peerConfigs.delete(msg.fromTabId);
      this.peerBotGroupViews.delete(msg.fromTabId);
      this.emitPeerDiffs(prevThreads, prevConfigs, prevBotGroupViews);
      return;
    }

    if (msg.kind === 'rpc-req') {
      if (!this.isLeader() || msg.fromTabId === this.tabId) return;
      const leaderBuild = this.leader.getOwnBuildVersion();
      const reqLeaderTerm = this.leaderTerm;
      if (
        (msg.toLeaderTabId && msg.toLeaderTabId !== this.tabId) ||
        (typeof msg.toLeaderTerm === 'number' &&
          Number.isFinite(msg.toLeaderTerm) &&
          msg.toLeaderTerm > 0 &&
          this.leaderTerm > 0 &&
          msg.toLeaderTerm !== this.leaderTerm)
      ) {
        // Never execute an RPC addressed to an older leader (prevents double-executing writes
        // across leader handoff). Explicitly mark `uncertainDelivery: false` since it was never dispatched.
        this.post({
          kind: 'rpc-res',
          reqId: msg.reqId,
          fromTabId: this.tabId,
          ...(leaderBuild ? { fromBuildVersion: leaderBuild } : {}),
          ...(reqLeaderTerm > 0 ? { fromLeaderTerm: reqLeaderTerm } : {}),
          toTabId: msg.fromTabId,
          ok: false,
          error: {
            message: 'Tab leader changed before dispatch',
            code: 'LEADER_CHANGED_BEFORE_DISPATCH',
            uncertainDelivery: false,
          },
        });
        return;
      }
      const ac = new AbortController();
      this.activeRpcAborts.set(msg.reqId, ac);
      const hasAccountScope = 'accountScope' in msg;
      const hasOriginAccountScope = hasAccountScope && msg.originScoped === true;
      void this.handleRpcFn(msg.method, msg.args as unknown[], {
        fromTabId: msg.fromTabId,
        signal: ac.signal,
        ...(hasAccountScope
          ? {
              hasAccountScope: true,
              hasOriginAccountScope,
              accountScope: msg.accountScope ?? null,
            }
          : {}),
        onProgress: (loadedBytes, totalBytes) => {
          this.post({
            kind: 'rpc-progress',
            reqId: msg.reqId,
            fromTabId: this.tabId,
            toTabId: msg.fromTabId,
            loadedBytes,
            totalBytes,
          });
        },
      })
        .then((result) => {
          this.post({
            kind: 'rpc-res',
            reqId: msg.reqId,
            fromTabId: this.tabId,
            ...(leaderBuild ? { fromBuildVersion: leaderBuild } : {}),
            ...(reqLeaderTerm > 0 ? { fromLeaderTerm: reqLeaderTerm } : {}),
            toTabId: msg.fromTabId,
            ok: true,
            result,
          });
        })
        .catch((err) => {
          this.post({
            kind: 'rpc-res',
            reqId: msg.reqId,
            fromTabId: this.tabId,
            ...(leaderBuild ? { fromBuildVersion: leaderBuild } : {}),
            ...(reqLeaderTerm > 0 ? { fromLeaderTerm: reqLeaderTerm } : {}),
            toTabId: msg.fromTabId,
            ok: false,
            error: serializeRpcError(err),
          });
        })
        .finally(() => {
          if (this.activeRpcAborts.get(msg.reqId) === ac) {
            this.activeRpcAborts.delete(msg.reqId);
            this.notifyRpcDrainedIfEmpty();
          }
        });
    }
  }

  dispose(): void {
    if (!this.started) return;
    if (!this.isLeader()) {
      this.post({ kind: 'peer-goodbye', fromTabId: this.tabId });
    }
    this.started = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.unsubscribeLeaderState?.();
    this.unsubscribeLeaderState = null;
    this.unsubscribeLeaderId?.();
    this.unsubscribeLeaderId = null;
    if (typeof window !== 'undefined' && this.boundUnloadHandler) {
      window.removeEventListener('pagehide', this.boundUnloadHandler);
      window.removeEventListener('beforeunload', this.boundUnloadHandler);
    }
    this.boundUnloadHandler = null;
    if (typeof window !== 'undefined' && this.boundPageShowHandler) {
      window.removeEventListener('pageshow', this.boundPageShowHandler);
    }
    this.boundPageShowHandler = null;
    if (typeof document !== 'undefined' && this.boundVisibilityHandler) {
      document.removeEventListener('visibilitychange', this.boundVisibilityHandler);
    }
    this.boundVisibilityHandler = null;
    this.lastElectedLeaderTabId = null;
    this.departedLeaderTabId = null;
    this.announcedReplacementLeaderTabId = null;
    this.pendingReplacementEvents = null;
    this.leaderTerm = 0;
    this.leaderElectionSeq = 0;
    this.leaderTermByTab.clear();
    this.leaderTermElectionSeqByTab.clear();
    this.leaderElectionSeqByTab.clear();
    this.abortAllActiveRpcs();
    this.rejectPendingRpcs(Object.assign(new Error('Tab hub disposed'), { code: 'HUB_DISPOSED' }));
    this.wakeLeaderWaiters();
    this.leaderReadyWaiters = [];
    try {
      this.channel?.close();
    } catch {
      // ignore
    }
    this.channel = null;
  }
}

function diffSets(prev: Set<string>, next: Set<string>): { added: string[]; removed: string[] } {
  const added: string[] = [];
  const removed: string[] = [];
  for (const id of next) {
    if (!prev.has(id)) added.push(id);
  }
  for (const id of prev) {
    if (!next.has(id)) removed.push(id);
  }
  return { added, removed };
}
