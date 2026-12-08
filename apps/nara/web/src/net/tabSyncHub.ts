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
import { randomUuid } from './browserCrypto';
import type { TabConnectionLeader, TabLeadershipState } from './tabLeader';

const DEFAULT_HUB_CHANNEL = 'nara_tab_hub_v1';
const DEFAULT_RPC_TIMEOUT_MS = 35_000;
const LEADER_WAIT_TIMEOUT_MS = 4_500;
const PEER_HEARTBEAT_MS = 5_000;
const PEER_EXPIRE_MS = 16_000;

export interface SerializedRpcError {
  message: string;
  code?: string;
  status?: number;
  appliedName?: string;
  uncertainDelivery?: boolean;
  deviceAnswered?: boolean;
  createdThread?: unknown;
}

/**
 * Returns true when an RPC/send error leaves Desktop delivery status uncertain
 * (e.g. request timeout or leader tab closed/changed while the write was already in flight).
 * Callers must keep uploaded attachments protected and preserve the original `clientId`.
 */
export function isUncertainDeliveryError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; uncertainDelivery?: unknown };
    if (rec.uncertainDelivery === true) return true;
    if (rec.uncertainDelivery === false) return false;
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
      method: string;
      args: unknown[];
    }
  | {
      kind: 'rpc-res';
      reqId: string;
      fromTabId: string;
      fromBuildVersion?: string;
      toTabId: string;
      ok: true;
      result: unknown;
    }
  | {
      kind: 'rpc-res';
      reqId: string;
      fromTabId: string;
      fromBuildVersion?: string;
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
      event: TEvent;
    }
  | {
      kind: 'leader-ready';
      leaderTabId: string;
      fromBuildVersion?: string;
    }
  | {
      kind: 'peer-state';
      fromTabId: string;
      subscribedThreads: string[];
      retainedConfigDevices: string[];
      visible?: boolean;
      foregroundResume?: boolean;
    }
  | {
      kind: 'peer-goodbye';
      fromTabId: string;
    };

export interface RpcHandlerContext {
  fromTabId: string;
  signal: AbortSignal;
  onProgress: (loadedBytes: number, totalBytes: number) => void;
}

export interface TabSyncHubOptions<TEvent> {
  leader: TabConnectionLeader;
  channelName?: string;
  rpcTimeoutMs?: number;
  now?: () => number;
  handleRpc: (method: string, args: unknown[], ctx: RpcHandlerContext) => Promise<unknown>;
  onRemoteEvent: (event: TEvent) => void;
  onLeaderReady?: (leaderTabId: string) => void;
  onThreadSubscriptionDiff?: (diff: { added: string[]; removed: string[] }) => void;
  onConfigRetainDiff?: (diff: { added: string[]; removed: string[] }) => void;
  onPeerForegroundResume?: (fromTabId: string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  resetTimer: () => void;
  onProgress?: (loadedBytes: number, totalBytes: number) => void;
  onLeaderResolved?: (info: { leaderTabId: string | null; leaderBuildVersion: string | null }) => void;
  cleanupAbort?: () => void;
}

export function serializeRpcError(err: unknown): SerializedRpcError {
  if (err && typeof err === 'object') {
    const e = err as {
      message?: unknown;
      code?: unknown;
      status?: unknown;
      appliedName?: unknown;
      uncertainDelivery?: unknown;
      deviceAnswered?: unknown;
      createdThread?: unknown;
    };
    return {
      message: typeof e.message === 'string' ? e.message : String(err),
      ...(typeof e.code === 'string' ? { code: e.code } : {}),
      ...(typeof e.status === 'number' ? { status: e.status } : {}),
      ...(typeof e.appliedName === 'string' ? { appliedName: e.appliedName } : {}),
      ...(typeof e.uncertainDelivery === 'boolean' ? { uncertainDelivery: e.uncertainDelivery } : {}),
      ...(e.deviceAnswered === true ? { deviceAnswered: true } : {}),
      ...(e.createdThread !== undefined ? { createdThread: e.createdThread } : {}),
    };
  }
  return { message: String(err) };
}

export function deserializeRpcError(payload: SerializedRpcError): Error {
  const err = new Error(payload.message || 'Cross-tab RPC failed');
  if (payload.code !== undefined) {
    (err as Error & { code?: string }).code = payload.code;
  }
  if (payload.status !== undefined) {
    (err as Error & { status?: number }).status = payload.status;
  }
  if (payload.appliedName !== undefined) {
    (err as Error & { appliedName?: string }).appliedName = payload.appliedName;
  }
  if (typeof payload.uncertainDelivery === 'boolean') {
    (err as Error & { uncertainDelivery?: boolean }).uncertainDelivery = payload.uncertainDelivery;
  }
  if (payload.deviceAnswered === true) {
    (err as Error & { deviceAnswered?: boolean }).deviceAnswered = true;
  }
  if (payload.createdThread !== undefined) {
    (err as Error & { createdThread?: unknown }).createdThread = payload.createdThread;
  }
  return err;
}

export class TabSyncHub<TEvent> {
  readonly tabId: string;
  private readonly leader: TabConnectionLeader;
  private readonly channelName: string;
  private readonly rpcTimeoutMs: number;
  private readonly nowFn: () => number;
  private readonly handleRpcFn: TabSyncHubOptions<TEvent>['handleRpc'];
  private readonly onRemoteEventFn: TabSyncHubOptions<TEvent>['onRemoteEvent'];
  private readonly onLeaderReadyFn: TabSyncHubOptions<TEvent>['onLeaderReady'];
  private readonly onThreadSubscriptionDiffFn: TabSyncHubOptions<TEvent>['onThreadSubscriptionDiff'];
  private readonly onConfigRetainDiffFn: TabSyncHubOptions<TEvent>['onConfigRetainDiff'];
  private readonly onPeerForegroundResumeFn: TabSyncHubOptions<TEvent>['onPeerForegroundResume'];

  private channel: BroadcastChannel | null = null;
  private started = false;
  private knownLeaderTabId: string | null = null;
  private knownLeaderBuildVersion: string | null = null;
  private leaderReadyWaiters: Array<() => void> = [];

  // Follower -> Leader pending calls
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  // Leader in-flight RPC abort controllers keyed by reqId
  private readonly activeRpcAborts = new Map<string, AbortController>();
  private rpcDrainWaiters: Array<() => void> = [];

  // Local tab's own desired subscriptions (preserved across leader failovers!)
  private readonly localSubscribedThreads = new Set<string>();
  private readonly localRetainedConfigs = new Map<string, number>();

  // Leader-side aggregated ref-count maps across ALL tabs (including self)
  private readonly peerThreads = new Map<string, Set<string>>();
  private readonly peerConfigs = new Map<string, Set<string>>();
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
    this.onThreadSubscriptionDiffFn = opts.onThreadSubscriptionDiff;
    this.onConfigRetainDiffFn = opts.onConfigRetainDiff;
    this.onPeerForegroundResumeFn = opts.onPeerForegroundResume;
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

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(this.channelName);
        this.channel.onmessage = (ev: MessageEvent<HubMessage<TEvent>>) => {
          this.handleMessage(ev.data);
        };
      } catch {
        this.channel = null;
      }
    }

    this.setKnownLeader(this.leader.getLeaderTabId(), this.leader.getLeaderBuildVersion());

    this.unsubscribeLeaderState = this.leader.onChange((state: TabLeadershipState) => {
      if (state === 'leader') {
        this.setKnownLeader(this.tabId, this.leader.getOwnBuildVersion());
        this.wakeLeaderWaiters();
        // Seed leader's peer maps with our own local subscriptions
        this.peerThreads.set(this.tabId, new Set(this.localSubscribedThreads));
        this.peerConfigs.set(this.tabId, new Set(this.localRetainedConfigs.keys()));
        this.postLeaderReady();
      } else {
        // Demoted from leader: clear remote peer maps and announce our own state to new leader
        for (const key of [...this.peerThreads.keys()]) {
          if (key !== this.tabId) this.peerThreads.delete(key);
        }
        for (const key of [...this.peerConfigs.keys()]) {
          if (key !== this.tabId) this.peerConfigs.delete(key);
        }
        this.peerVisible.clear();
        this.peerLastSeen.clear();
        this.abortAllActiveRpcs();
        this.announcePeerState();
      }
    });

    this.unsubscribeLeaderId = this.leader.onLeaderChange((nextLeaderId) => {
      const prev = this.knownLeaderTabId;
      this.setKnownLeader(
        nextLeaderId,
        nextLeaderId ? this.leader.getLeaderBuildVersion() : null,
      );
      if (prev && prev !== nextLeaderId && !this.isLeader()) {
        // Previous leader went away while RPCs may already have been dispatched to Desktop;
        // mark delivery status as uncertain so write callers preserve attachments and clientId.
        this.rejectPendingRpcs(
          Object.assign(new Error('Tab leader changed while request was in flight'), {
            code: 'LEADER_CHANGED',
            uncertainDelivery: true,
          }),
        );
      }
      if (nextLeaderId) {
        this.wakeLeaderWaiters();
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
      this.peerThreads.set(this.tabId, new Set(this.localSubscribedThreads));
      this.peerConfigs.set(this.tabId, new Set(this.localRetainedConfigs.keys()));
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

  retainLocalConfigDevice(deviceId: string): { added: boolean; release: () => { removed: boolean } } {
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
        if (released) return { removed: false };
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

  async waitForLeader(timeoutMs = LEADER_WAIT_TIMEOUT_MS): Promise<'leader' | 'follower'> {
    if (this.isLeader()) return 'leader';
    const currentLeader = this.knownLeaderTabId ?? this.leader.getLeaderTabId();
    if (currentLeader && currentLeader !== this.tabId) return 'follower';

    return new Promise<'leader' | 'follower'>((resolve, reject) => {
      let settled = false;
      const done = (role: 'leader' | 'follower') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(role);
      };
      const check = () => {
        if (this.isLeader()) {
          done('leader');
          return;
        }
        const id = this.knownLeaderTabId ?? this.leader.getLeaderTabId();
        if (id && id !== this.tabId) {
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

  async callRpc<T = unknown>(
    method: string,
    args: unknown[] = [],
    opts?: {
      timeoutMs?: number;
      signal?: AbortSignal;
      onProgress?: (loadedBytes: number, totalBytes: number) => void;
      onLeaderResolved?: (info: {
        leaderTabId: string | null;
        leaderBuildVersion: string | null;
      }) => void;
    },
  ): Promise<T> {
    if (!this.channel) {
      throw Object.assign(new Error('Cross-tab channel unavailable'), { code: 'NO_CHANNEL' });
    }
    if (opts?.signal?.aborted) {
      throw Object.assign(new Error('Aborted'), { name: 'AbortError', code: 'ABORTED' });
    }

    const role = await this.waitForLeader();
    if (role === 'leader') {
      throw Object.assign(new Error('Promoted to leader'), { code: 'PROMOTED_TO_LEADER' });
    }

    const reqId = randomUuid();
    const timeoutMs = opts?.timeoutMs ?? this.rpcTimeoutMs;

    return new Promise<T>((resolve, reject) => {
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

      const entry: PendingRpc = {
        resolve: resolve as (v: unknown) => void,
        reject,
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

      const targetLeaderTabId = this.knownLeaderTabId ?? this.leader.getLeaderTabId();
      opts?.onLeaderResolved?.({
        leaderTabId: targetLeaderTabId,
        leaderBuildVersion: this.resolveLeaderBuildVersion(targetLeaderTabId),
      });

      this.post({
        kind: 'rpc-req',
        reqId,
        fromTabId: this.tabId,
        toLeaderTabId: targetLeaderTabId,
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
      visible,
      ...(opts?.foregroundResume ? { foregroundResume: true } : {}),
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
    const waiters = this.leaderReadyWaiters;
    this.leaderReadyWaiters = [];
    for (const fn of waiters) {
      try {
        fn();
      } catch {
        // isolate errors
      }
    }
  }

  private rejectPendingRpcs(error: Error): void {
    for (const [reqId, pending] of [...this.pendingRpcs.entries()]) {
      clearTimeout(pending.timer);
      pending.cleanupAbort?.();
      this.pendingRpcs.delete(reqId);
      pending.reject(error);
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
    for (const peerId of expired) {
      this.peerLastSeen.delete(peerId);
      this.peerThreads.delete(peerId);
      this.peerConfigs.delete(peerId);
      this.peerVisible.delete(peerId);
    }
    this.emitPeerDiffs(prevThreads, prevConfigs);
  }

  private emitPeerDiffs(prevThreads: Set<string>, prevConfigs: Set<string>): void {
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
  }

  private handleMessage(msg: HubMessage<TEvent>): void {
    if (!this.started || !msg || typeof msg !== 'object') return;

    if (msg.kind === 'leader-ready') {
      if (msg.leaderTabId === this.tabId) return;
      if (!this.isLeader()) {
        this.setKnownLeader(msg.leaderTabId, msg.fromBuildVersion);
        this.wakeLeaderWaiters();
        this.announcePeerState();
        this.onLeaderReadyFn?.(msg.leaderTabId);
      }
      return;
    }

    if (msg.kind === 'event') {
      if (msg.fromLeaderTabId === this.tabId || this.isLeader()) return;
      this.setKnownLeader(msg.fromLeaderTabId, msg.fromBuildVersion);
      this.wakeLeaderWaiters();
      this.onRemoteEventFn(msg.event);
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
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(deserializeRpcError(msg.error));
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
      const prevThreads = this.getAllSubscribedThreads();
      const prevConfigs = this.getAllRetainedConfigDevices();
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
      this.emitPeerDiffs(prevThreads, prevConfigs);
      if (msg.foregroundResume) {
        this.onPeerForegroundResumeFn?.(msg.fromTabId);
      }
      return;
    }

    if (msg.kind === 'peer-goodbye') {
      if (!this.isLeader() || msg.fromTabId === this.tabId) return;
      const prevThreads = this.getAllSubscribedThreads();
      const prevConfigs = this.getAllRetainedConfigDevices();
      this.peerLastSeen.delete(msg.fromTabId);
      this.peerVisible.delete(msg.fromTabId);
      this.peerThreads.delete(msg.fromTabId);
      this.peerConfigs.delete(msg.fromTabId);
      this.emitPeerDiffs(prevThreads, prevConfigs);
      return;
    }

    if (msg.kind === 'rpc-req') {
      if (!this.isLeader() || msg.fromTabId === this.tabId) return;
      const leaderBuild = this.leader.getOwnBuildVersion();
      if (msg.toLeaderTabId && msg.toLeaderTabId !== this.tabId) {
        // Never execute an RPC addressed to an older leader (prevents double-executing writes
        // across leader handoff). Explicitly mark `uncertainDelivery: false` since it was never dispatched.
        this.post({
          kind: 'rpc-res',
          reqId: msg.reqId,
          fromTabId: this.tabId,
          ...(leaderBuild ? { fromBuildVersion: leaderBuild } : {}),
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
      void this.handleRpcFn(msg.method, msg.args, {
        fromTabId: msg.fromTabId,
        signal: ac.signal,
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
    this.abortAllActiveRpcs();
    this.rejectPendingRpcs(Object.assign(new Error('Tab hub disposed'), { code: 'HUB_DISPOSED' }));
    this.wakeLeaderWaiters();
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
