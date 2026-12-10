import { parseRetryAfterMs } from './browserUtils';
import { diagnosticsReporter } from './diagnosticsReporter';
import {
  buildThreadDraftWirePayload,
  defaultBuildWsUrl,
  defaultWebSocketFactory,
  hasAnyThreadDraftContent,
  normalizeDraftCloudSession,
  requestDraftWsTicket,
  waitForAuthLookup,
  type DraftCloudSession,
  type DraftCloudSocketOptions,
  type DraftCloudWebSocketLike,
  type DraftWsTicketResult,
  type NormalizedDraftCloudSession,
  type PendingThreadEntry,
} from './draftCloudTicket';
import { DebouncedKeyedScheduler } from './draftStorage';
import { threadDraftSync, type ThreadDraftSyncStore } from './draftSync';
import type { ModelSelectionState } from './modelPicker';
import { randomUuid } from './net/browserCrypto';
import {
  matchesDraftAuthScope,
  newThreadDraftStore,
  type DraftCloudAuthProvider,
  type NewThreadDraftAttachment,
  type NewThreadDraftLiveTransport,
  type NewThreadDraftStore,
} from './newThreadDraftStore';
import { asRecord, hasOwn, ownGet } from './record';
import { getOrCreateShellSingleton } from './shellHost';

export {
  makeDraftScopeFromAuth,
  type DraftCloudSession,
  type DraftCloudSocketOptions,
  type DraftCloudWebSocketLike,
} from './draftCloudTicket';

const DEFAULT_THREAD_SEND_DEBOUNCE_MS = 180;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const DEFAULT_ACK_TIMEOUT_MS = 6_000;
const DEFAULT_WS_TICKET_TIMEOUT_MS = 12_000;
const DEFAULT_WS_AUTH_TIMEOUT_MS = 25_000;
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;
const MAX_TRUNCATED_HYDRATE_RETRY_AFTER_MS = 5 * 60_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const WS_OPEN = 1;

interface PendingRpc {
  resolve: (value: { status: number; draft: unknown } | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingThreadAck {
  entry: PendingThreadEntry;
  rev: number;
  sentBaseServerSeq: number;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAuthLookup {
  gen: number;
  forceRefresh: boolean;
  promise: Promise<Awaited<ReturnType<DraftCloudAuthProvider>> | null>;
}

function computeBackoffDelayMs(attempts: number): number {
  const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.min(attempts, 5)));
  return base + Math.floor(base * (0.15 * Math.random()));
}

function closeSocketQuietly(socket: DraftCloudWebSocketLike, code: number, reason: string): void {
  try {
    socket.close(code, reason);
  } catch {
    return;
  }
}

function detachAndCloseSocket(socket: DraftCloudWebSocketLike, code: number, reason: string): void {
  socket.onopen = null;
  socket.onmessage = null;
  socket.onclose = null;
  socket.onerror = null;
  closeSocketQuietly(socket, code, reason);
}

export class DraftCloudSocket implements NewThreadDraftLiveTransport {
  readonly clientId: string;
  private readonly newThreadStore: NewThreadDraftStore;
  private readonly threadStore: ThreadDraftSyncStore;
  private readonly fetchFn: typeof fetch;
  private readonly webSocketFactory: (url: string) => DraftCloudWebSocketLike;
  private readonly buildWsUrl: (region: 'cn' | 'global', ticketId: string, clientId: string) => string;
  private readonly threadSendDebounceMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly wsTicketTimeoutMs: number;
  private readonly wsAuthTimeoutMs: number;
  private readonly wsConnectTimeoutMs: number;

  private authProvider: DraftCloudAuthProvider | null;
  private session: NormalizedDraftCloudSession | null = null;
  private sessionGen = 0;
  private ws: DraftCloudWebSocketLike | null = null;
  private wsOpen = false;
  private connecting = false;
  private forceRefreshNextConnect = false;
  private evictedByLimit = false;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private ticketAbort: AbortController | null = null;
  private pendingAuthLookup: PendingAuthLookup | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly pendingThreadAcks = new Map<string, PendingThreadAck>();
  private readonly threadSendScheduler = new DebouncedKeyedScheduler();
  private readonly pendingThreadUpdates = new Map<string, PendingThreadEntry>();
  private readonly threadConflictRetries = new Map<string, number>();
  private readonly pendingTruncatedThreadIds = new Set<string>();
  private truncatedHydrateTimer: ReturnType<typeof setTimeout> | null = null;
  private truncatedHydrateAttempts = 0;
  private truncatedHydrateGen = 0;

  private unsubThreadOutbound: (() => void) | null = null;
  private boundOnlineHandler: (() => void) | null = null;
  private boundVisibilityHandler: (() => void) | null = null;
  private boundUnloadHandler: (() => void) | null = null;
  private started = false;

  constructor(opts: DraftCloudSocketOptions) {
    this.clientId = opts.clientId ?? randomUuid().replace(/-/g, '').slice(0, 24);
    this.newThreadStore = opts.newThreadStore;
    this.threadStore = opts.threadStore;
    this.authProvider = opts.authProvider ?? null;
    this.fetchFn =
      opts.fetchFn ??
      ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    this.webSocketFactory = opts.webSocketFactory ?? defaultWebSocketFactory;
    this.buildWsUrl = opts.buildWsUrl ?? defaultBuildWsUrl;
    this.threadSendDebounceMs = opts.threadSendDebounceMs ?? DEFAULT_THREAD_SEND_DEBOUNCE_MS;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.pongTimeoutMs = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
    this.ackTimeoutMs = opts.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.wsTicketTimeoutMs = opts.wsTicketTimeoutMs ?? DEFAULT_WS_TICKET_TIMEOUT_MS;
    this.wsAuthTimeoutMs = opts.wsAuthTimeoutMs ?? DEFAULT_WS_AUTH_TIMEOUT_MS;
    this.wsConnectTimeoutMs = opts.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
  }

  setAuthProvider(provider: DraftCloudAuthProvider | null): void {
    this.authProvider = provider;
    if (provider && this.session?.isLeader && !this.ws && !this.connecting) {
      this.scheduleConnect(0);
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.newThreadStore.setLiveTransport(this);
    this.unsubThreadOutbound = this.threadStore.onOutboundUpdate((event) => {
      this.handleOutboundThreadUpdate(event);
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.boundOnlineHandler = () => {
        if (this.session?.isLeader && !this.wsOpen && !this.connecting && !this.evictedByLimit) {
          this.reconnectAttempts = 0;
          this.scheduleConnect(0);
        }
      };
      this.boundUnloadHandler = () => {
        this.flushPendingThreadUpdates({ keepalive: true });
      };
      window.addEventListener('online', this.boundOnlineHandler);
      window.addEventListener('pagehide', this.boundUnloadHandler);
      window.addEventListener('beforeunload', this.boundUnloadHandler);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this.boundVisibilityHandler = () => {
        if (document.visibilityState === 'hidden') {
          this.flushPendingThreadUpdates({ keepalive: true });
        } else if (document.visibilityState === 'visible' && this.session?.isLeader) {
          this.evictedByLimit = false;
          if (!this.wsOpen && !this.connecting) {
            this.reconnectAttempts = 0;
            this.scheduleConnect(0);
          } else if (this.wsOpen) {
            this.retryPendingAndDirtyThreads();
          }
        }
      };
      document.addEventListener('visibilitychange', this.boundVisibilityHandler);
    }
  }

  setSession(next: DraftCloudSession | null): void {
    this.start();
    const normalized = normalizeDraftCloudSession(next);
    const prev = this.session;
    const sameScopeAndRegion =
      prev !== null &&
      normalized !== null &&
      prev.scope === normalized.scope &&
      prev.threadScope === normalized.threadScope &&
      prev.region === normalized.region;

    if (sameScopeAndRegion && prev.isLeader === normalized.isLeader) {
      if (
        normalized.isLeader &&
        !this.wsOpen &&
        !this.connecting &&
        !this.reconnectTimer &&
        !this.evictedByLimit
      ) {
        this.scheduleConnect(0);
      }
      return;
    }

    this.session = normalized;
    if (!sameScopeAndRegion) {
      this.teardownConnection({ clearPendingThreadQueue: true });
    } else if (!normalized?.isLeader) {
      this.teardownConnection({ clearPendingThreadQueue: false });
    }

    if (normalized?.isLeader) {
      this.reconnectAttempts = 0;
      this.scheduleConnect(0);
    }
  }

  disconnect(): void {
    this.session = null;
    this.teardownConnection({ clearPendingThreadQueue: true });
  }

  dispose(): void {
    this.disconnect();
    this.newThreadStore.setLiveTransport(null);
    this.unsubThreadOutbound?.();
    this.unsubThreadOutbound = null;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      if (this.boundOnlineHandler) window.removeEventListener('online', this.boundOnlineHandler);
      if (this.boundUnloadHandler) {
        window.removeEventListener('pagehide', this.boundUnloadHandler);
        window.removeEventListener('beforeunload', this.boundUnloadHandler);
      }
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      if (this.boundVisibilityHandler) {
        document.removeEventListener('visibilitychange', this.boundVisibilityHandler);
      }
    }
    this.boundOnlineHandler = null;
    this.boundVisibilityHandler = null;
    this.boundUnloadHandler = null;
    this.started = false;
  }

  private isSocketReady(): boolean {
    return Boolean(this.ws && this.wsOpen && this.ws.readyState === WS_OPEN);
  }

  isConnected(scope: string): boolean {
    return Boolean(this.isSocketReady() && this.session?.isLeader && this.session.scope === scope);
  }

  private resumeAfterEvictionIfLeader(scope: string): void {
    if (this.evictedByLimit && this.session?.isLeader && this.session.scope === scope) {
      this.evictedByLimit = false;
      this.reconnectAttempts = 0;
      this.scheduleConnect(0);
    }
  }

  upsertNewThread(
    scope: string,
    payload: {
      schemaVersion: 1;
      prompt: string;
      executorId: string;
      workingDir: string;
      modelSelection: ModelSelectionState | null;
      permissionMode?: string | null;
      attachments: NewThreadDraftAttachment[];
      updatedAt: number;
      expectedServerRev: number;
    },
  ): Promise<{ status: number; draft: unknown } | null> {
    if (!this.isConnected(scope)) {
      this.resumeAfterEvictionIfLeader(scope);
      return Promise.resolve(null);
    }
    return this.sendRpc({ type: 'upsert-new-thread', draft: payload });
  }

  clearNewThread(
    scope: string,
    opts: { expectedServerRev: number; updatedAt: number; blobIds?: string[] },
  ): Promise<{ status: number; draft: unknown } | null> {
    if (!this.isConnected(scope)) {
      this.resumeAfterEvictionIfLeader(scope);
      return Promise.resolve(null);
    }
    return this.sendRpc({
      type: 'clear-new-thread',
      expectedServerRev: opts.expectedServerRev,
      updatedAt: opts.updatedAt,
      ...(opts.blobIds && opts.blobIds.length > 0 ? { blobIds: opts.blobIds } : {}),
    });
  }

  private sendRpc(
    frame: Record<string, unknown>,
  ): Promise<{ status: number; draft: unknown } | null> {
    const socket = this.ws;
    if (!socket || !this.isSocketReady()) {
      return Promise.resolve(null);
    }
    const clientMutationId = randomUuid().replace(/-/g, '').slice(0, 20);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(clientMutationId);
        resolve(null);
      }, this.ackTimeoutMs);
      this.pendingRpcs.set(clientMutationId, { resolve, timer });
      try {
        socket.send(JSON.stringify({ ...frame, clientMutationId }));
      } catch {
        clearTimeout(timer);
        this.pendingRpcs.delete(clientMutationId);
        resolve(null);
      }
    });
  }

  private scheduleThreadDispatch(threadId: string): void {
    this.threadSendScheduler.schedule(threadId, this.threadSendDebounceMs, () => {
      this.dispatchPendingThreadUpdate(threadId);
    });
  }

  private handleOutboundThreadUpdate(event: PendingThreadEntry): void {
    if (!this.session || !this.session.isLeader || event.scope !== this.session.threadScope) {
      return;
    }
    if (this.evictedByLimit) {
      this.evictedByLimit = false;
      if (!this.wsOpen && !this.connecting && !this.reconnectTimer) {
        this.reconnectAttempts = 0;
        this.scheduleConnect(0);
      }
    }
    this.threadConflictRetries.delete(event.threadId);
    this.pendingThreadUpdates.set(event.threadId, event);
    this.scheduleThreadDispatch(event.threadId);
  }

  private requeuePendingThreadEntry(entry: PendingThreadEntry): void {
    const existing = this.pendingThreadUpdates.get(entry.threadId);
    if (!existing || entry.draft.rev > existing.draft.rev) {
      this.pendingThreadUpdates.set(entry.threadId, entry);
    }
  }

  private dispatchReadyPendingThreads(): void {
    for (const threadId of [...this.pendingThreadUpdates.keys()]) {
      if (!this.threadSendScheduler.has(threadId)) {
        this.dispatchPendingThreadUpdate(threadId);
      }
    }
  }

  private retryPendingAndDirtyThreads(): void {
    const session = this.session;
    if (!session || !session.isLeader) return;
    const inFlightThreads = new Set<string>();
    for (const pending of this.pendingThreadAcks.values()) {
      inFlightThreads.add(pending.entry.threadId);
    }
    for (const localEntry of this.threadStore.listLocalDrafts(session.threadScope)) {
      if (localEntry.draft.dirty !== true) continue;
      if (this.threadSendScheduler.has(localEntry.threadId) || inFlightThreads.has(localEntry.threadId)) {
        continue;
      }
      this.requeuePendingThreadEntry({ scope: session.threadScope, ...localEntry });
    }
    this.dispatchReadyPendingThreads();
  }

  private resolveCurrentThreadEntry(entry: PendingThreadEntry): PendingThreadEntry | null {
    const liveDraft = this.threadStore.getDraft(entry.scope, entry.threadId);
    if (liveDraft.rev >= entry.draft.rev) {
      if (liveDraft.dirty === false) return null;
      return {
        scope: entry.scope,
        threadId: entry.threadId,
        draft: liveDraft,
        baseServerSeq: this.threadStore.getServerSeq(entry.scope, entry.threadId),
      };
    }
    return entry;
  }

  private dispatchPendingThreadUpdate(threadId: string): void {
    const queuedEntry = this.pendingThreadUpdates.get(threadId);
    if (!queuedEntry) return;
    if (!this.session || !this.session.isLeader || queuedEntry.scope !== this.session.threadScope) {
      this.pendingThreadUpdates.delete(threadId);
      return;
    }
    const socket = this.ws;
    if (!socket || !this.isSocketReady()) {
      if (!this.connecting && !this.reconnectTimer && !this.evictedByLimit) {
        this.scheduleConnect(0);
      }
      return;
    }
    this.pendingThreadUpdates.delete(threadId);
    const entry = this.resolveCurrentThreadEntry(queuedEntry);
    if (!entry) return;
    const clientMutationId = randomUuid().replace(/-/g, '').slice(0, 20);
    const ackTimer = setTimeout(() => {
      const pending = this.pendingThreadAcks.get(clientMutationId);
      if (!pending) return;
      this.pendingThreadAcks.delete(clientMutationId);
      this.requeuePendingThreadEntry(pending.entry);
      if (this.ws === socket && this.wsOpen) {
        this.sendHeartbeatPing(socket);
      }
    }, this.ackTimeoutMs);
    this.pendingThreadAcks.set(clientMutationId, {
      entry,
      rev: entry.draft.rev,
      sentBaseServerSeq: entry.baseServerSeq,
      timer: ackTimer,
    });
    try {
      socket.send(
        JSON.stringify({
          type: 'upsert-thread',
          clientMutationId,
          threadId: entry.threadId,
          draft: buildThreadDraftWirePayload(entry),
        }),
      );
    } catch {
      clearTimeout(ackTimer);
      this.pendingThreadAcks.delete(clientMutationId);
      this.requeuePendingThreadEntry(entry);
    }
  }

  flushPendingThreadUpdates(opts?: { keepalive?: boolean }): void {
    const canSendLive = !opts?.keepalive && this.isSocketReady();
    this.threadSendScheduler.flush((threadId) => {
      if (canSendLive) {
        this.dispatchPendingThreadUpdate(threadId);
      }
    });
    if (!this.session || !this.session.isLeader) return;

    if (canSendLive) {
      for (const entry of [...this.pendingThreadUpdates.values()]) {
        this.dispatchPendingThreadUpdate(entry.threadId);
      }
      return;
    }

    const toFlush = new Map<string, PendingThreadEntry>();
    for (const pending of this.pendingThreadAcks.values()) {
      if (pending.entry.scope !== this.session.threadScope) continue;
      const cur = toFlush.get(pending.entry.threadId);
      if (!cur || pending.entry.draft.rev > cur.draft.rev) {
        toFlush.set(pending.entry.threadId, pending.entry);
      }
    }
    for (const entry of this.pendingThreadUpdates.values()) {
      if (entry.scope !== this.session.threadScope) continue;
      const cur = toFlush.get(entry.threadId);
      if (!cur || entry.draft.rev >= cur.draft.rev) {
        toFlush.set(entry.threadId, entry);
      }
    }
    if (toFlush.size === 0 || !this.authProvider) return;

    const session = this.session;
    for (const entry of toFlush.values()) {
      void this.pushThreadViaHttp(session, entry, opts?.keepalive === true);
    }
  }

  private async pushThreadViaHttp(
    session: NormalizedDraftCloudSession,
    queuedEntry: PendingThreadEntry,
    keepalive: boolean,
  ): Promise<void> {
    if (!this.authProvider) return;
    const entry = this.resolveCurrentThreadEntry(queuedEntry);
    if (!entry) return;
    const auth = await this.authProvider({ forceRefresh: false }).catch(() => null);
    if (!auth || !auth.token || !matchesDraftAuthScope(auth.accountScope, session.scope)) return;
    try {
      const res = await this.fetchFn(
        `/proxy/drafts/threads?region=${encodeURIComponent(auth.region)}&clientId=${encodeURIComponent(this.clientId)}`,
        {
          method: 'PUT',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${auth.token}`,
          },
          credentials: 'same-origin',
          keepalive,
          body: JSON.stringify(buildThreadDraftWirePayload(entry)),
        },
      );
      if (!res.ok) {
        this.requeuePendingThreadEntry(entry);
        return;
      }
      const queued = this.pendingThreadUpdates.get(entry.threadId);
      if (queued && queued.draft.rev <= entry.draft.rev) {
        this.pendingThreadUpdates.delete(entry.threadId);
      }
      const body = (await res.json().catch(() => null)) as {
        serverSeq?: unknown;
        draft?: unknown;
      } | null;
      if (typeof body?.serverSeq === 'number' && body.serverSeq > 0) {
        this.threadStore.ackCloudUpdate(
          entry.scope,
          entry.threadId,
          body.serverSeq,
          entry.draft.rev,
          body.draft,
        );
      }
    } catch {
      this.requeuePendingThreadEntry(entry);
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongTimer();
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearPendingInFlight(requeueThreads: boolean): void {
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingRpcs.clear();
    for (const pending of this.pendingThreadAcks.values()) {
      clearTimeout(pending.timer);
      if (requeueThreads) {
        this.requeuePendingThreadEntry(pending.entry);
      }
    }
    this.pendingThreadAcks.clear();
    this.threadConflictRetries.clear();
  }

  private sendHeartbeatPing(socket: DraftCloudWebSocketLike): void {
    if (this.ws !== socket || !this.isSocketReady() || this.pongTimer) return;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.ws === socket && this.wsOpen) {
        closeSocketQuietly(socket, 4008, 'Heartbeat timeout');
      }
    }, this.pongTimeoutMs);
    try {
      socket.send('ping');
    } catch {
      this.clearPongTimer();
      closeSocketQuietly(socket, 4008, 'Heartbeat send failed');
    }
  }

  private clearTruncatedHydration(): void {
    this.truncatedHydrateGen += 1;
    this.pendingTruncatedThreadIds.clear();
    this.truncatedHydrateAttempts = 0;
    if (this.truncatedHydrateTimer) {
      clearTimeout(this.truncatedHydrateTimer);
      this.truncatedHydrateTimer = null;
    }
  }

  private teardownConnection(opts: { clearPendingThreadQueue: boolean }): void {
    this.sessionGen += 1;
    this.connecting = false;
    this.wsOpen = false;
    this.forceRefreshNextConnect = false;
    this.evictedByLimit = false;
    if (this.ticketAbort) {
      this.ticketAbort.abort();
      this.ticketAbort = null;
    }
    this.pendingAuthLookup = null;
    this.clearConnectTimer();
    this.clearReconnectTimer();
    this.clearHeartbeatTimers();
    this.clearPendingInFlight(!opts.clearPendingThreadQueue);
    this.clearTruncatedHydration();
    if (opts.clearPendingThreadQueue) {
      this.threadSendScheduler.clearAll();
      this.pendingThreadUpdates.clear();
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      detachAndCloseSocket(old, 1000, 'Session changed');
    }
  }

  private scheduleConnect(delayMs: number): void {
    this.clearReconnectTimer();
    if (!this.session?.isLeader || !this.authProvider) return;
    if (delayMs <= 0) {
      void this.connectNow();
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectNow();
    }, delayMs);
  }

  private scheduleReconnect(): void {
    if (!this.session?.isLeader || !this.authProvider) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const delayMs = computeBackoffDelayMs(this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.scheduleConnect(delayMs);
  }

  private releaseTicketAbort(controller: AbortController | null): void {
    if (this.ticketAbort === controller) {
      this.ticketAbort = null;
    }
  }

  private async mintWsTicket(
    session: NormalizedDraftCloudSession,
    forceRefresh: boolean,
    gen: number,
  ): Promise<DraftWsTicketResult> {
    if (!this.authProvider) return { status: 'failed' };
    const existingLookup = this.pendingAuthLookup;
    if (
      existingLookup &&
      existingLookup.gen === gen &&
      (!forceRefresh || existingLookup.forceRefresh)
    ) {
      return { status: 'pending-auth' };
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    this.ticketAbort = controller;
    const entry: PendingAuthLookup = {
      gen,
      forceRefresh,
      promise: Promise.resolve(this.authProvider({ forceRefresh })).catch(() => null),
    };
    this.pendingAuthLookup = entry;
    void entry.promise.finally(() => {
      if (this.pendingAuthLookup === entry) {
        this.pendingAuthLookup = null;
        if (this.sessionGen === gen && !this.ws && !this.connecting && !this.evictedByLimit) {
          this.scheduleConnect(0);
        }
      }
    });

    try {
      const authOutcome = await waitForAuthLookup(
        entry.promise,
        this.wsAuthTimeoutMs,
        controller?.signal,
      );
      if (this.sessionGen !== gen || authOutcome.kind === 'aborted') {
        return { status: 'failed' };
      }
      if (authOutcome.kind === 'timeout') {
        return { status: 'pending-auth' };
      }
      const auth = authOutcome.value;
      if (!auth || !auth.token) {
        return { status: 'unauthorized' };
      }
      if (!matchesDraftAuthScope(auth.accountScope, session.scope)) {
        return { status: 'failed' };
      }
      return await requestDraftWsTicket({
        fetchFn: this.fetchFn,
        token: auth.token,
        region: auth.region,
        forceRefresh,
        timeoutMs: this.wsTicketTimeoutMs,
        controller,
        shouldReportNetworkError: () => this.sessionGen === gen && Boolean(this.session),
      });
    } finally {
      this.releaseTicketAbort(controller);
    }
  }

  private async acquireWsTicket(
    session: NormalizedDraftCloudSession,
    preferForceRefresh: boolean,
    gen: number,
  ): Promise<DraftWsTicketResult | null> {
    let ticket = await this.mintWsTicket(session, preferForceRefresh, gen);
    if (this.sessionGen !== gen) return null;
    if (ticket.status === 'unauthorized' && !preferForceRefresh) {
      ticket = await this.mintWsTicket(session, true, gen);
      if (this.sessionGen !== gen) return null;
    }
    return ticket;
  }

  private armConnectTimeout(socket: DraftCloudWebSocketLike, gen: number): void {
    this.clearConnectTimer();
    if (this.wsConnectTimeoutMs <= 0) return;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.sessionGen !== gen || this.ws !== socket || this.wsOpen) return;
      this.ws = null;
      this.connecting = false;
      detachAndCloseSocket(socket, 4008, 'Connect timeout');
      diagnosticsReporter.record({
        level: 'warn',
        category: 'sync-error',
        code: 'DRAFT_WS_CONNECT_TIMEOUT',
        message: 'Draft sync WebSocket connect timed out',
        meta: { timeoutMs: this.wsConnectTimeoutMs },
      });
      this.scheduleReconnect();
    }, this.wsConnectTimeoutMs);
  }

  private handleSocketClose(
    socket: DraftCloudWebSocketLike,
    gen: number,
    ev: { code?: number; reason?: string } | undefined,
  ): void {
    if (this.ws !== socket) return;
    this.clearConnectTimer();
    const wasOpen = this.wsOpen;
    this.ws = null;
    this.wsOpen = false;
    this.connecting = false;
    this.clearHeartbeatTimers();
    this.clearPendingInFlight(true);
    this.clearTruncatedHydration();
    if (ev?.code === 4000) {
      this.evictedByLimit = true;
      return;
    }
    if (ev?.code === 4401 || (!wasOpen && ev?.code !== 4008)) {
      this.forceRefreshNextConnect = true;
      if (ev?.code === 4401) {
        this.reconnectAttempts = 0;
      }
    }
    if (ev?.code !== 1000 && ev?.code !== 1001 && ev?.code !== 4401) {
      diagnosticsReporter.record({
        level: 'warn',
        category: 'sync-error',
        code: 'DRAFT_WS_CLOSED',
        message: 'Draft sync WebSocket closed unexpectedly',
        meta: { code: ev?.code ?? 0, wasOpen },
      });
    }
    if (this.sessionGen === gen && this.session?.isLeader) {
      this.scheduleReconnect();
    }
  }

  private attachSocketHandlers(
    socket: DraftCloudWebSocketLike,
    session: NormalizedDraftCloudSession,
    gen: number,
  ): void {
    socket.onopen = () => {
      if (this.sessionGen !== gen || this.ws !== socket) {
        closeSocketQuietly(socket, 1000, 'Stale socket');
        return;
      }
      this.clearConnectTimer();
      this.connecting = false;
      this.wsOpen = true;
      this.evictedByLimit = false;
      this.reconnectAttempts = 0;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = setInterval(() => {
        this.sendHeartbeatPing(socket);
      }, this.heartbeatIntervalMs);
    };
    socket.onmessage = (ev) => {
      if (this.sessionGen !== gen || this.ws !== socket) return;
      this.clearPongTimer();
      this.handleWsMessage(session, gen, ev.data);
    };
    socket.onclose = (ev) => {
      this.handleSocketClose(socket, gen, ev);
    };
    socket.onerror = () => undefined;
  }

  private async connectNow(): Promise<void> {
    const session = this.session;
    if (!session || !session.isLeader || !this.authProvider) return;
    if (this.connecting || (this.ws && this.wsOpen)) return;

    const gen = this.sessionGen;
    const preferForceRefresh = this.forceRefreshNextConnect;
    this.forceRefreshNextConnect = false;
    this.connecting = true;
    try {
      const ticket = await this.acquireWsTicket(session, preferForceRefresh, gen);
      if (!ticket || this.sessionGen !== gen) return;
      if (ticket.status === 'pending-auth') {
        this.connecting = false;
        return;
      }
      if (ticket.status !== 'ok') {
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }
      const socket = this.webSocketFactory(
        this.buildWsUrl(ticket.region, ticket.ticketId, this.clientId),
      );
      this.ws = socket;
      this.armConnectTimeout(socket, gen);
      this.attachSocketHandlers(socket, session, gen);
    } catch {
      this.connecting = false;
      if (this.sessionGen === gen && this.session?.isLeader) {
        this.scheduleReconnect();
      }
    }
  }

  private handleWsMessage(
    session: NormalizedDraftCloudSession,
    gen: number,
    rawData: unknown,
  ): void {
    if (typeof rawData !== 'string' || rawData === 'pong') return;
    let frame: Record<string, unknown> | null = null;
    try {
      frame = asRecord(JSON.parse(rawData));
    } catch {
      return;
    }
    if (!frame) return;

    if (frame.type === 'snapshot') {
      this.handleSnapshotFrame(session, gen, frame);
      return;
    }
    if (frame.type === 'new-thread-updated') {
      if (frame.senderClientId !== this.clientId) {
        this.newThreadStore.applyCloudDraft(session.scope, frame.draft ?? null);
      }
      return;
    }
    if (frame.type === 'thread-updated') {
      if (frame.senderClientId !== this.clientId && typeof frame.threadId === 'string' && frame.threadId) {
        this.pendingTruncatedThreadIds.delete(frame.threadId);
        const seq = typeof frame.serverSeq === 'number' ? frame.serverSeq : undefined;
        this.threadStore.applyCloudDraft(session.threadScope, frame.threadId, frame.draft, {
          serverSeq: seq,
        });
      }
      return;
    }
    if (frame.type === 'ack' || frame.type === 'conflict' || frame.type === 'error') {
      this.handleMutationOutcomeFrame(session.threadScope, frame);
    }
  }

  private applySnapshotPayload(
    session: NormalizedDraftCloudSession,
    newThreadRaw: unknown,
    remoteThreads: Record<string, unknown>,
    overflowUpdatedAt: Record<string, unknown>,
  ): void {
    const { scope, threadScope } = session;
    this.newThreadStore.applyCloudDraft(scope, newThreadRaw);
    for (const [threadId, rawThread] of Object.entries(remoteThreads)) {
      const cloudThread = asRecord(rawThread);
      if (!threadId || !cloudThread) continue;
      const seq = typeof cloudThread.serverSeq === 'number' ? cloudThread.serverSeq : undefined;
      this.threadStore.applyCloudDraft(threadScope, threadId, cloudThread, { serverSeq: seq });
    }

    for (const localEntry of this.threadStore.listLocalDrafts(threadScope)) {
      const remote = asRecord(ownGet(remoteThreads, localEntry.threadId));
      const hasOverflow = hasOwn.call(overflowUpdatedAt, localEntry.threadId);
      const hasRemote = Boolean(remote) || hasOverflow;
      if (localEntry.draft.dirty === false) continue;
      const overflowRaw = hasOverflow ? ownGet(overflowUpdatedAt, localEntry.threadId) : undefined;
      const remoteUpdatedAt =
        remote && typeof remote.updatedAt === 'number'
          ? remote.updatedAt
          : typeof overflowRaw === 'number'
            ? overflowRaw
            : 0;
      const shouldReplay =
        localEntry.draft.dirty === undefined
          ? !hasRemote && hasAnyThreadDraftContent(localEntry.draft)
          : !hasRemote
            ? hasAnyThreadDraftContent(localEntry.draft)
            : localEntry.draft.updatedAt >= remoteUpdatedAt;
      if (shouldReplay) {
        this.pendingThreadUpdates.set(localEntry.threadId, { scope: threadScope, ...localEntry });
      }
    }

    this.dispatchReadyPendingThreads();
    if (this.newThreadStore.getDraft(scope).dirty) {
      void this.newThreadStore.flushCloudSync(scope);
    }
  }

  private scheduleTruncatedSnapshotHydration(
    session: NormalizedDraftCloudSession,
    gen: number,
    hydrateGen: number,
    retryAfterHeader?: string | null,
  ): void {
    if (
      this.sessionGen !== gen ||
      this.truncatedHydrateGen !== hydrateGen ||
      !this.wsOpen ||
      this.pendingTruncatedThreadIds.size === 0
    ) {
      return;
    }
    if (this.truncatedHydrateTimer) return;
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader ?? null, {
      maxMs: MAX_TRUNCATED_HYDRATE_RETRY_AFTER_MS,
      roundUpSeconds: true,
      ignorePastDate: true,
    });
    const delayMs = retryAfterMs ?? computeBackoffDelayMs(this.truncatedHydrateAttempts);
    this.truncatedHydrateAttempts += 1;
    this.truncatedHydrateTimer = setTimeout(() => {
      this.truncatedHydrateTimer = null;
      void this.hydrateTruncatedSnapshotViaHttp(session, gen, hydrateGen);
    }, delayMs);
  }

  private async hydrateTruncatedSnapshotViaHttp(
    session: NormalizedDraftCloudSession,
    gen: number,
    hydrateGen: number,
  ): Promise<void> {
    if (
      !this.authProvider ||
      this.sessionGen !== gen ||
      this.truncatedHydrateGen !== hydrateGen ||
      !this.wsOpen ||
      this.pendingTruncatedThreadIds.size === 0
    ) {
      return;
    }
    if (this.truncatedHydrateTimer) {
      clearTimeout(this.truncatedHydrateTimer);
      this.truncatedHydrateTimer = null;
    }
    const auth = await this.authProvider({ forceRefresh: false }).catch(() => null);
    if (this.sessionGen !== gen || this.truncatedHydrateGen !== hydrateGen || !this.wsOpen) return;
    if (!auth || !auth.token || !matchesDraftAuthScope(auth.accountScope, session.scope)) {
      this.scheduleTruncatedSnapshotHydration(session, gen, hydrateGen);
      return;
    }
    try {
      const res = await this.fetchFn(
        `/proxy/drafts/snapshot?region=${encodeURIComponent(auth.region)}`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${auth.token}` },
          credentials: 'same-origin',
        },
      );
      if (this.sessionGen !== gen || this.truncatedHydrateGen !== hydrateGen || !this.wsOpen) return;
      if (!res.ok) {
        this.scheduleTruncatedSnapshotHydration(
          session,
          gen,
          hydrateGen,
          res.headers?.get?.('retry-after') ?? null,
        );
        return;
      }
      const body = (await res.json().catch(() => null)) as { threads?: unknown } | null;
      if (this.sessionGen !== gen || this.truncatedHydrateGen !== hydrateGen || !this.wsOpen) return;
      const remoteThreads = body ? asRecord(body.threads) : null;
      if (!remoteThreads) {
        this.scheduleTruncatedSnapshotHydration(session, gen, hydrateGen);
        return;
      }
      this.truncatedHydrateAttempts = 0;
      const { threadScope } = session;
      for (const threadId of [...this.pendingTruncatedThreadIds]) {
        this.pendingTruncatedThreadIds.delete(threadId);
        const cloudThread = asRecord(ownGet(remoteThreads, threadId));
        if (!cloudThread) continue;
        const seq = typeof cloudThread.serverSeq === 'number' ? cloudThread.serverSeq : undefined;
        const currentSeq = this.threadStore.getServerSeq(threadScope, threadId);
        if (seq !== undefined && seq <= currentSeq) continue;
        this.threadStore.applyCloudDraft(threadScope, threadId, cloudThread, { serverSeq: seq });
        const localDraft = this.threadStore.getDraft(threadScope, threadId);
        const remoteUpdatedAt = typeof cloudThread.updatedAt === 'number' ? cloudThread.updatedAt : 0;
        if (localDraft.dirty === true && localDraft.updatedAt >= remoteUpdatedAt) {
          this.requeuePendingThreadEntry({
            scope: threadScope,
            threadId,
            draft: localDraft,
            baseServerSeq: this.threadStore.getServerSeq(threadScope, threadId),
          });
          if (!this.threadSendScheduler.has(threadId)) {
            this.dispatchPendingThreadUpdate(threadId);
          }
        }
      }
    } catch {
      this.scheduleTruncatedSnapshotHydration(session, gen, hydrateGen);
    }
  }

  private handleSnapshotFrame(
    session: NormalizedDraftCloudSession,
    gen: number,
    frame: Record<string, unknown>,
  ): void {
    const newThreadRaw = 'newThread' in frame ? frame.newThread : null;
    const remoteThreads = asRecord(frame.threads) ?? {};
    const overflowUpdatedAt = asRecord(frame.overflowThreadUpdatedAt) ?? {};
    this.applySnapshotPayload(session, newThreadRaw, remoteThreads, overflowUpdatedAt);
    if (Array.isArray(frame.truncatedThreadIds)) {
      for (const id of frame.truncatedThreadIds) {
        if (typeof id === 'string' && id) {
          this.pendingTruncatedThreadIds.add(id);
        }
      }
    }
    if (this.pendingTruncatedThreadIds.size > 0) {
      this.truncatedHydrateGen += 1;
      const hydrateGen = this.truncatedHydrateGen;
      this.truncatedHydrateAttempts = 0;
      void this.hydrateTruncatedSnapshotViaHttp(session, gen, hydrateGen);
    }
  }

  private handleThreadConflict(
    threadScope: string,
    threadId: string,
    serverSeq: number,
    remoteDraft: unknown,
    pendingThreadAck: PendingThreadAck | undefined,
  ): void {
    if (remoteDraft) {
      this.pendingTruncatedThreadIds.delete(threadId);
      this.threadStore.applyCloudDraft(threadScope, threadId, remoteDraft, { serverSeq });
    }
    const latestAfterConflict = this.threadStore.getDraft(threadScope, threadId);
    if (latestAfterConflict.dirty !== true) {
      this.threadConflictRetries.delete(threadId);
      this.threadStore.ackCloudUpdate(
        threadScope,
        threadId,
        serverSeq,
        pendingThreadAck?.rev,
        undefined,
      );
      return;
    }
    const nextServerSeq = this.threadStore.getServerSeq(threadScope, threadId);
    const madeProgress =
      pendingThreadAck !== undefined && nextServerSeq > pendingThreadAck.sentBaseServerSeq;
    if (madeProgress && this.threadConflictRetries.get(threadId) !== latestAfterConflict.rev) {
      this.threadConflictRetries.set(threadId, latestAfterConflict.rev);
      this.requeuePendingThreadEntry({
        scope: threadScope,
        threadId,
        draft: latestAfterConflict,
        baseServerSeq: nextServerSeq,
      });
      if (!this.threadSendScheduler.has(threadId)) {
        this.scheduleThreadDispatch(threadId);
      }
    }
  }

  private handleMutationOutcomeFrame(threadScope: string, frame: Record<string, unknown>): void {
    const mutationId = typeof frame.clientMutationId === 'string' ? frame.clientMutationId : null;
    const pendingThreadAck = mutationId ? this.pendingThreadAcks.get(mutationId) : undefined;
    if (mutationId && pendingThreadAck) {
      clearTimeout(pendingThreadAck.timer);
      this.pendingThreadAcks.delete(mutationId);
    }
    if (
      frame.kind === 'thread' &&
      typeof frame.threadId === 'string' &&
      typeof frame.serverSeq === 'number'
    ) {
      if (frame.type === 'conflict') {
        this.handleThreadConflict(
          threadScope,
          frame.threadId,
          frame.serverSeq,
          frame.draft,
          pendingThreadAck,
        );
      } else if (frame.type === 'ack') {
        this.pendingTruncatedThreadIds.delete(frame.threadId);
        this.threadConflictRetries.delete(frame.threadId);
        this.threadStore.ackCloudUpdate(
          threadScope,
          frame.threadId,
          frame.serverSeq,
          pendingThreadAck?.rev,
          frame.draft,
        );
      }
    }
    if (mutationId) {
      const pending = this.pendingRpcs.get(mutationId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(mutationId);
        pending.resolve({
          status: frame.type === 'ack' ? 200 : frame.type === 'conflict' ? 409 : 400,
          draft: frame.draft ?? null,
        });
      }
    }
  }
}

export const draftCloudSocket = getOrCreateShellSingleton(
  'draftCloudSocket',
  () =>
    new DraftCloudSocket({
      newThreadStore: newThreadDraftStore,
      threadStore: threadDraftSync,
    }),
);
