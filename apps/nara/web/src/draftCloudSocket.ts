/**
 * Leader-tab real-time WebSocket client bridging Nara's `NewThreadDraftStore` and
 * `ThreadDraftSyncStore` to the per-membership `DraftSyncHub` SQLite Durable Object.
 *
 * Design invariants:
 * - Only the browser's active Leader tab opens a WebSocket (`/proxy/drafts/ws`); sibling
 *   Follower tabs stay in sync instantaneously via existing `BroadcastChannel` fan-out.
 * - Authenticates via Nara's short-lived `HttpOnly; SameSite=Strict` cookie ticket
 *   (`/proxy/ws-ticket` with `service: 'draft-sync'`) so Bearer tokens never appear in URLs.
 * - Sends plain `'ping'` heartbeats every 30s (answered by the DO's Hibernation auto-response
 *   without waking the DO) and reconnects with jittered exponential backoff.
 * - Flushes pending per-thread draft updates over `keepalive` HTTP (`PUT /proxy/drafts/threads`)
 *   on `pagehide` / `beforeunload` when the WebSocket may close before flushing.
 */
import { randomUuid } from './net/browserCrypto';
import { getOrCreateShellSingleton } from './shellHost';
import { diagnosticsReporter } from './diagnosticsReporter';
import {
  matchesDraftAuthScope,
  newThreadDraftStore,
  type DraftCloudAuthProvider,
  type NewThreadDraftAttachment,
  type NewThreadDraftLiveTransport,
  type NewThreadDraftStore,
} from './newThreadDraftStore';
import { threadDraftSync, type SyncedThreadDraft, type ThreadDraftSyncStore } from './draftSync';
import type { ModelSelectionState } from './modelPicker';

const DEFAULT_THREAD_SEND_DEBOUNCE_MS = 180;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_PONG_TIMEOUT_MS = 10_000;
const DEFAULT_ACK_TIMEOUT_MS = 6_000;
const DEFAULT_WS_TICKET_TIMEOUT_MS = 12_000;
const DEFAULT_WS_AUTH_TIMEOUT_MS = 25_000;
const DEFAULT_WS_CONNECT_TIMEOUT_MS = 15_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;

export interface DraftCloudSession {
  scope: string;
  threadScope?: string;
  region: 'cn' | 'global';
  isLeader: boolean;
}

interface NormalizedDraftCloudSession {
  scope: string;
  threadScope: string;
  region: 'cn' | 'global';
  isLeader: boolean;
}

export interface DraftCloudWebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface DraftCloudSocketOptions {
  clientId?: string;
  newThreadStore: NewThreadDraftStore;
  threadStore: ThreadDraftSyncStore;
  authProvider?: DraftCloudAuthProvider | null;
  fetchFn?: typeof fetch;
  webSocketFactory?: (url: string) => DraftCloudWebSocketLike;
  buildWsUrl?: (region: 'cn' | 'global', ticketId: string, clientId: string) => string;
  threadSendDebounceMs?: number;
  heartbeatIntervalMs?: number;
  pongTimeoutMs?: number;
  ackTimeoutMs?: number;
  wsTicketTimeoutMs?: number;
  wsAuthTimeoutMs?: number;
  wsConnectTimeoutMs?: number;
  now?: () => number;
}

interface PendingRpc {
  resolve: (value: { status: number; draft: unknown } | null) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingThreadEntry {
  scope: string;
  threadId: string;
  draft: SyncedThreadDraft;
  baseServerSeq: number;
}

interface PendingThreadAck {
  entry: PendingThreadEntry;
  rev: number;
  sentBaseServerSeq: number;
  timer: ReturnType<typeof setTimeout>;
}

const WS_OPEN = 1;

function defaultBuildWsUrl(region: 'cn' | 'global', ticketId: string, clientId: string): string {
  if (typeof window === 'undefined' || !window.location?.host) {
    return `wss://runcindy.com/proxy/drafts/ws?region=${encodeURIComponent(region)}&ws_ticket=${encodeURIComponent(ticketId)}&clientId=${encodeURIComponent(clientId)}&snapshotV=2`;
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/proxy/drafts/ws?region=${encodeURIComponent(region)}&ws_ticket=${encodeURIComponent(ticketId)}&clientId=${encodeURIComponent(clientId)}&snapshotV=2`;
}

function defaultWebSocketFactory(url: string): DraftCloudWebSocketLike {
  return new WebSocket(url) as unknown as DraftCloudWebSocketLike;
}

function hasAnyThreadDraftContent(draft: SyncedThreadDraft): boolean {
  return Boolean(draft.text || draft.attachments.length > 0 || draft.stashedDrafts.length > 0);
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
  private readonly nowFn: () => number;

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
  private pendingAuthLookup: {
    gen: number;
    forceRefresh: boolean;
    promise: Promise<Awaited<ReturnType<DraftCloudAuthProvider>> | null>;
  } | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly pendingThreadAcks = new Map<string, PendingThreadAck>();
  private readonly threadSendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingThreadUpdates = new Map<string, PendingThreadEntry>();
  private readonly threadConflictRetries = new Map<string, number>();
  private readonly pendingTruncatedThreadIds = new Set<string>();
  private truncatedHydrateTimer: ReturnType<typeof setTimeout> | null = null;
  private truncatedHydrateAttempts = 0;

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
    this.nowFn = opts.now ?? (() => Date.now());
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
    const normalized: NormalizedDraftCloudSession | null =
      next && next.scope && (next.region === 'cn' || next.region === 'global')
        ? {
            scope: next.scope,
            threadScope: next.threadScope?.trim() || next.scope,
            region: next.region,
            isLeader: Boolean(next.isLeader),
          }
        : null;

    const prev = this.session;
    const sameScopeAndRegion =
      prev !== null &&
      normalized !== null &&
      prev.scope === normalized.scope &&
      prev.threadScope === normalized.threadScope &&
      prev.region === normalized.region;

    if (sameScopeAndRegion && prev!.isLeader === normalized!.isLeader) {
      if (
        normalized!.isLeader &&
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

  isConnected(scope: string): boolean {
    return Boolean(
      this.ws &&
        this.wsOpen &&
        this.ws.readyState === WS_OPEN &&
        this.session?.isLeader &&
        this.session.scope === scope,
    );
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
      if (this.evictedByLimit && this.session?.isLeader && this.session.scope === scope) {
        this.evictedByLimit = false;
        this.reconnectAttempts = 0;
        this.scheduleConnect(0);
      }
      return Promise.resolve(null);
    }
    return this.sendRpc({
      type: 'upsert-new-thread',
      draft: payload,
    });
  }

  clearNewThread(
    scope: string,
    opts: { expectedServerRev: number; updatedAt: number; blobIds?: string[] },
  ): Promise<{ status: number; draft: unknown } | null> {
    if (!this.isConnected(scope)) {
      if (this.evictedByLimit && this.session?.isLeader && this.session.scope === scope) {
        this.evictedByLimit = false;
        this.reconnectAttempts = 0;
        this.scheduleConnect(0);
      }
      return Promise.resolve(null);
    }
    return this.sendRpc({
      type: 'clear-new-thread',
      expectedServerRev: opts.expectedServerRev,
      updatedAt: opts.updatedAt,
      ...(opts.blobIds && opts.blobIds.length > 0 ? { blobIds: opts.blobIds } : {}),
    });
  }

  private sendRpc(frame: Record<string, unknown>): Promise<{ status: number; draft: unknown } | null> {
    const socket = this.ws;
    if (!socket || !this.wsOpen || socket.readyState !== WS_OPEN) {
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
    const existingTimer = this.threadSendTimers.get(event.threadId);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      this.threadSendTimers.delete(event.threadId);
      this.dispatchPendingThreadUpdate(event.threadId);
    }, this.threadSendDebounceMs);
    this.threadSendTimers.set(event.threadId, timer);
  }

  private requeuePendingThreadEntry(entry: PendingThreadEntry): void {
    const existing = this.pendingThreadUpdates.get(entry.threadId);
    if (!existing || entry.draft.rev > existing.draft.rev) {
      this.pendingThreadUpdates.set(entry.threadId, entry);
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
      if (this.threadSendTimers.has(localEntry.threadId) || inFlightThreads.has(localEntry.threadId)) {
        continue;
      }
      this.requeuePendingThreadEntry({ scope: session.threadScope, ...localEntry });
    }
    for (const threadId of [...this.pendingThreadUpdates.keys()]) {
      if (!this.threadSendTimers.has(threadId)) {
        this.dispatchPendingThreadUpdate(threadId);
      }
    }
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
    if (!socket || !this.wsOpen || socket.readyState !== WS_OPEN) {
      // Keep queued in `pendingThreadUpdates` so reconnect or unload flush sends it.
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
      // Probe or recycle a potentially half-open socket when an upsert goes unacknowledged.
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
          draft: {
            threadId: entry.threadId,
            text: entry.draft.text,
            attachments: entry.draft.attachments,
            stashedDrafts: entry.draft.stashedDrafts,
            rev: entry.draft.rev,
            baseServerSeq: entry.baseServerSeq,
            updatedAt: entry.draft.updatedAt,
            fields: entry.draft.fields,
          },
        }),
      );
    } catch {
      clearTimeout(ackTimer);
      this.pendingThreadAcks.delete(clientMutationId);
      this.requeuePendingThreadEntry(entry);
    }
  }

  flushPendingThreadUpdates(opts?: { keepalive?: boolean }): void {
    for (const [threadId, timer] of [...this.threadSendTimers.entries()]) {
      clearTimeout(timer);
      this.threadSendTimers.delete(threadId);
      if (!opts?.keepalive && this.ws && this.wsOpen && this.ws.readyState === WS_OPEN) {
        this.dispatchPendingThreadUpdate(threadId);
      }
    }
    if (!this.session || !this.session.isLeader) return;

    if (!opts?.keepalive && this.ws && this.wsOpen && this.ws.readyState === WS_OPEN) {
      for (const entry of [...this.pendingThreadUpdates.values()]) {
        this.dispatchPendingThreadUpdate(entry.threadId);
      }
      return;
    }

    // Collect queued updates plus any unacknowledged in-flight WS updates so a half-open
    // socket during tab hide / page unload still flushes durably via keepalive HTTP.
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
          body: JSON.stringify({
            threadId: entry.threadId,
            text: entry.draft.text,
            attachments: entry.draft.attachments,
            stashedDrafts: entry.draft.stashedDrafts,
            rev: entry.draft.rev,
            baseServerSeq: entry.baseServerSeq,
            updatedAt: entry.draft.updatedAt,
            fields: entry.draft.fields,
          }),
        },
      );
      if (res.ok) {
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
      } else {
        this.requeuePendingThreadEntry(entry);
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

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private sendHeartbeatPing(socket: DraftCloudWebSocketLike): void {
    if (this.ws !== socket || !this.wsOpen || socket.readyState !== WS_OPEN) return;
    if (this.pongTimer) return;
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.ws === socket && this.wsOpen) {
        try {
          socket.close(4008, 'Heartbeat timeout');
        } catch {
          // ignore
        }
      }
    }, this.pongTimeoutMs);
    try {
      socket.send('ping');
    } catch {
      this.clearPongTimer();
      try {
        socket.close(4008, 'Heartbeat send failed');
      } catch {
        // ignore
      }
    }
  }

  private clearTruncatedHydration(): void {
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.clearPongTimer();
    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingRpcs.clear();
    for (const pending of this.pendingThreadAcks.values()) {
      clearTimeout(pending.timer);
      if (!opts.clearPendingThreadQueue) {
        this.requeuePendingThreadEntry(pending.entry);
      }
    }
    this.pendingThreadAcks.clear();
    this.threadConflictRetries.clear();
    this.clearTruncatedHydration();
    if (opts.clearPendingThreadQueue) {
      for (const timer of this.threadSendTimers.values()) clearTimeout(timer);
      this.threadSendTimers.clear();
      this.pendingThreadUpdates.clear();
    }
    if (this.ws) {
      const old = this.ws;
      this.ws = null;
      old.onopen = null;
      old.onmessage = null;
      old.onclose = null;
      old.onerror = null;
      try {
        old.close(1000, 'Session changed');
      } catch {
        // ignore
      }
    }
  }

  private scheduleConnect(delayMs: number): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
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
    const base = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * Math.pow(2, Math.min(this.reconnectAttempts, 5)));
    this.reconnectAttempts += 1;
    const jitter = Math.floor(base * (0.15 * Math.random()));
    this.scheduleConnect(base + jitter);
  }

  private async mintWsTicket(
    session: NormalizedDraftCloudSession,
    forceRefresh: boolean,
    gen: number,
  ): Promise<
    | { status: 'ok'; ticketId: string; region: 'cn' | 'global' }
    | { status: 'unauthorized' }
    | { status: 'pending-auth' }
    | { status: 'failed' }
  > {
    if (!this.authProvider) return { status: 'failed' };
    // Reuse a single in-flight auth lookup per session so timed-out retries never stack duplicate
    // `authProvider` calls or `.then()` callbacks on an unresolved refresh; when the late lookup
    // settles while disconnected, its single completion handler immediately resumes connection.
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
    const provider = this.authProvider;
    const entry: NonNullable<typeof this.pendingAuthLookup> = {
      gen,
      forceRefresh,
      promise: Promise.resolve(provider({ forceRefresh })).catch(() => null),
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
    // Bound waiting on `authProvider` (whose underlying `/api/auth/refresh` intentionally omits an
    // HTTP abort timer so late rotated refresh tokens can still persist) without cancelling the
    // refresh itself.
    let authTimedOut = false;
    let authTimer: ReturnType<typeof setTimeout> | null = null;
    let onAuthAbort: (() => void) | null = null;
    const auth = await new Promise<Awaited<ReturnType<DraftCloudAuthProvider>> | null>((resolve) => {
      let settled = false;
      const finish = (value: Awaited<ReturnType<DraftCloudAuthProvider>> | null) => {
        if (settled) return;
        settled = true;
        if (authTimer !== null) {
          clearTimeout(authTimer);
          authTimer = null;
        }
        if (onAuthAbort && controller) {
          controller.signal.removeEventListener('abort', onAuthAbort);
          onAuthAbort = null;
        }
        resolve(value);
      };
      if (controller) {
        onAuthAbort = () => finish(null);
        if (controller.signal.aborted) {
          finish(null);
          return;
        }
        controller.signal.addEventListener('abort', onAuthAbort, { once: true });
      }
      if (this.wsAuthTimeoutMs > 0) {
        authTimer = setTimeout(() => {
          authTimedOut = true;
          finish(null);
        }, this.wsAuthTimeoutMs);
      }
      void entry.promise.then(
        (res) => finish(res),
        () => finish(null),
      );
    });
    if (this.sessionGen !== gen) {
      if (this.ticketAbort === controller) this.ticketAbort = null;
      return { status: 'failed' };
    }
    if (authTimedOut) {
      if (this.ticketAbort === controller) this.ticketAbort = null;
      return { status: 'pending-auth' };
    }
    if (!auth || !auth.token) {
      if (this.ticketAbort === controller) this.ticketAbort = null;
      return { status: 'unauthorized' };
    }
    if (!matchesDraftAuthScope(auth.accountScope, session.scope)) {
      if (this.ticketAbort === controller) this.ticketAbort = null;
      return { status: 'failed' };
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let ticketTimedOut = false;
    if (controller && this.wsTicketTimeoutMs > 0) {
      timer = setTimeout(() => {
        ticketTimedOut = true;
        controller.abort();
      }, this.wsTicketTimeoutMs);
    }
    try {
      const res = await this.fetchFn('/proxy/ws-ticket', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({
          authorization: `Bearer ${auth.token}`,
          service: 'draft-sync',
        }),
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (res.status === 401 || res.status === 403) {
        if (res.status === 403 || forceRefresh) {
          diagnosticsReporter.record({
            level: 'warn',
            category: 'sync-error',
            code: 'DRAFT_WS_TICKET_FAILED',
            message: `Draft sync ticket unauthorized (${res.status})`,
            meta: { status: res.status },
          });
        }
        return { status: 'unauthorized' };
      }
      if (!res.ok) {
        diagnosticsReporter.record({
          level: 'warn',
          category: 'sync-error',
          code: 'DRAFT_WS_TICKET_FAILED',
          message: `Draft sync ticket failed (${res.status})`,
          meta: { status: res.status },
        });
        return { status: 'failed' };
      }
      let body: { ok?: boolean; ticketId?: string } | null = null;
      try {
        body = (await res.json()) as { ok?: boolean; ticketId?: string } | null;
      } catch (jsonError) {
        if (!(jsonError instanceof SyntaxError) || ticketTimedOut || controller?.signal.aborted) {
          throw jsonError;
        }
      }
      if (!body?.ok || typeof body.ticketId !== 'string' || !body.ticketId) {
        diagnosticsReporter.record({
          level: 'warn',
          category: 'sync-error',
          code: 'DRAFT_WS_TICKET_INVALID',
          message: 'Draft sync ticket response was invalid',
        });
        return { status: 'failed' };
      }
      return { status: 'ok', ticketId: body.ticketId, region: auth.region };
    } catch {
      if (this.sessionGen === gen && this.session) {
        diagnosticsReporter.record({
          level: 'warn',
          category: 'sync-error',
          code: ticketTimedOut ? 'DRAFT_WS_TICKET_TIMEOUT' : 'DRAFT_WS_TICKET_NETWORK_ERROR',
          message: ticketTimedOut
            ? 'Draft sync ticket request timed out'
            : 'Draft sync ticket request rejected by network',
        });
      }
      return { status: 'failed' };
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (this.ticketAbort === controller) {
        this.ticketAbort = null;
      }
    }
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
      let ticket = await this.mintWsTicket(session, preferForceRefresh, gen);
      if (this.sessionGen !== gen) return;
      if (ticket.status === 'unauthorized' && !preferForceRefresh) {
        ticket = await this.mintWsTicket(session, true, gen);
        if (this.sessionGen !== gen) return;
      }
      if (ticket.status === 'pending-auth') {
        this.connecting = false;
        return;
      }
      if (ticket.status !== 'ok') {
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }

      const wsUrl = this.buildWsUrl(ticket.region, ticket.ticketId, this.clientId);
      const socket = this.webSocketFactory(wsUrl);
      this.ws = socket;
      this.clearConnectTimer();
      if (this.wsConnectTimeoutMs > 0) {
        this.connectTimer = setTimeout(() => {
          this.connectTimer = null;
          if (this.sessionGen !== gen || this.ws !== socket || this.wsOpen) return;
          this.ws = null;
          this.connecting = false;
          socket.onopen = null;
          socket.onmessage = null;
          socket.onclose = null;
          socket.onerror = null;
          try {
            socket.close(4008, 'Connect timeout');
          } catch {
            // ignore
          }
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

      socket.onopen = () => {
        if (this.sessionGen !== gen || this.ws !== socket) {
          try {
            socket.close(1000, 'Stale socket');
          } catch {
            // ignore
          }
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
        if (this.ws !== socket) return;
        this.clearConnectTimer();
        const wasOpen = this.wsOpen;
        this.ws = null;
        this.wsOpen = false;
        this.connecting = false;
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        this.clearPongTimer();
        for (const pending of this.pendingRpcs.values()) {
          clearTimeout(pending.timer);
          pending.resolve(null);
        }
        this.pendingRpcs.clear();
        for (const pending of this.pendingThreadAcks.values()) {
          clearTimeout(pending.timer);
          this.requeuePendingThreadEntry(pending.entry);
        }
        this.pendingThreadAcks.clear();
        this.threadConflictRetries.clear();
        this.clearTruncatedHydration();
        if (ev?.code === 4000) {
          // Server evicted this older connection because the account reached the 16-socket cap.
          // Stay disconnected in the background to avoid tug-of-war; reconnect on visibility or edit.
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
      };

      socket.onerror = () => {
        // `onclose` handles cleanup and reconnect backoff.
      };
    } catch {
      this.connecting = false;
      if (this.sessionGen === gen && this.session?.isLeader) {
        this.scheduleReconnect();
      }
    }
  }

  private applySnapshotPayload(
    session: NormalizedDraftCloudSession,
    newThreadRaw: unknown,
    remoteThreads: Record<string, Record<string, unknown>>,
    overflowUpdatedAt: Record<string, number>,
  ): void {
    const { scope, threadScope } = session;
    this.newThreadStore.applyCloudDraft(scope, newThreadRaw);

    for (const [threadId, cloudThread] of Object.entries(remoteThreads)) {
      if (!threadId || !cloudThread || typeof cloudThread !== 'object') continue;
      const seq = typeof cloudThread.serverSeq === 'number' ? cloudThread.serverSeq : undefined;
      this.threadStore.applyCloudDraft(threadScope, threadId, cloudThread, { serverSeq: seq });
    }

    const localDrafts = this.threadStore.listLocalDrafts(threadScope);
    for (const localEntry of localDrafts) {
      const remote = remoteThreads[localEntry.threadId];
      const hasOverflow = Object.prototype.hasOwnProperty.call(overflowUpdatedAt, localEntry.threadId);
      const hasRemote = Boolean(remote) || hasOverflow;
      if (localEntry.draft.dirty === false) continue;
      if (localEntry.draft.dirty === undefined) {
        if (!hasRemote && hasAnyThreadDraftContent(localEntry.draft)) {
          this.pendingThreadUpdates.set(localEntry.threadId, {
            scope: threadScope,
            ...localEntry,
          });
        }
        continue;
      }
      const remoteUpdatedAt =
        remote && typeof remote.updatedAt === 'number'
          ? remote.updatedAt
          : hasOverflow && typeof overflowUpdatedAt[localEntry.threadId] === 'number'
            ? overflowUpdatedAt[localEntry.threadId]!
            : 0;
      if (!hasRemote) {
        if (hasAnyThreadDraftContent(localEntry.draft)) {
          this.pendingThreadUpdates.set(localEntry.threadId, {
            scope: threadScope,
            ...localEntry,
          });
        }
      } else if (localEntry.draft.updatedAt >= remoteUpdatedAt) {
        this.pendingThreadUpdates.set(localEntry.threadId, {
          scope: threadScope,
          ...localEntry,
        });
      }
    }

    for (const threadId of [...this.pendingThreadUpdates.keys()]) {
      if (!this.threadSendTimers.has(threadId)) {
        this.dispatchPendingThreadUpdate(threadId);
      }
    }

    const currentNewThread = this.newThreadStore.getDraft(scope);
    if (currentNewThread.dirty) {
      void this.newThreadStore.flushCloudSync(scope);
    }
  }

  private scheduleTruncatedSnapshotHydration(
    session: NormalizedDraftCloudSession,
    gen: number,
    retryAfterHeader?: string | null,
  ): void {
    if (this.sessionGen !== gen || !this.wsOpen || this.pendingTruncatedThreadIds.size === 0) return;
    if (this.truncatedHydrateTimer) return;
    const parsedRetryAfter = retryAfterHeader ? Number(retryAfterHeader.trim()) : NaN;
    let delayMs: number;
    if (Number.isFinite(parsedRetryAfter) && parsedRetryAfter > 0) {
      delayMs = Math.min(RECONNECT_MAX_MS, Math.ceil(parsedRetryAfter * 1000));
    } else {
      const base = Math.min(
        RECONNECT_MAX_MS,
        RECONNECT_BASE_MS * Math.pow(2, Math.min(this.truncatedHydrateAttempts, 5)),
      );
      delayMs = base + Math.floor(base * (0.15 * Math.random()));
    }
    this.truncatedHydrateAttempts += 1;
    this.truncatedHydrateTimer = setTimeout(() => {
      this.truncatedHydrateTimer = null;
      void this.hydrateTruncatedSnapshotViaHttp(session, gen);
    }, delayMs);
  }

  private async hydrateTruncatedSnapshotViaHttp(
    session: NormalizedDraftCloudSession,
    gen: number,
  ): Promise<void> {
    if (!this.authProvider || this.sessionGen !== gen || this.pendingTruncatedThreadIds.size === 0) return;
    if (this.truncatedHydrateTimer) {
      clearTimeout(this.truncatedHydrateTimer);
      this.truncatedHydrateTimer = null;
    }
    const auth = await this.authProvider({ forceRefresh: false }).catch(() => null);
    if (this.sessionGen !== gen) return;
    if (!auth || !auth.token || !matchesDraftAuthScope(auth.accountScope, session.scope)) {
      this.scheduleTruncatedSnapshotHydration(session, gen);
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
      if (this.sessionGen !== gen) return;
      if (!res.ok) {
        this.scheduleTruncatedSnapshotHydration(session, gen, res.headers.get('retry-after'));
        return;
      }
      const body = (await res.json().catch(() => null)) as { threads?: unknown } | null;
      if (this.sessionGen !== gen || !this.wsOpen) return;
      if (!body || !body.threads || typeof body.threads !== 'object') {
        this.scheduleTruncatedSnapshotHydration(session, gen);
        return;
      }
      this.truncatedHydrateAttempts = 0;
      const { threadScope } = session;
      const remoteThreads = body.threads as Record<string, Record<string, unknown>>;
      for (const threadId of [...this.pendingTruncatedThreadIds]) {
        this.pendingTruncatedThreadIds.delete(threadId);
        const cloudThread = remoteThreads[threadId];
        if (!cloudThread || typeof cloudThread !== 'object') continue;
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
          if (!this.threadSendTimers.has(threadId)) {
            this.dispatchPendingThreadUpdate(threadId);
          }
        }
      }
    } catch {
      this.scheduleTruncatedSnapshotHydration(session, gen);
    }
  }

  private handleWsMessage(session: NormalizedDraftCloudSession, gen: number, rawData: unknown): void {
    const { scope, threadScope } = session;
    if (typeof rawData !== 'string') return;
    if (rawData === 'pong') return;
    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawData) as unknown;
      if (!parsed || typeof parsed !== 'object') return;
      frame = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    if (frame.type === 'snapshot') {
      const newThreadRaw = 'newThread' in frame ? frame.newThread : null;
      const remoteThreads =
        frame.threads && typeof frame.threads === 'object'
          ? (frame.threads as Record<string, Record<string, unknown>>)
          : {};
      const overflowUpdatedAt =
        frame.overflowThreadUpdatedAt && typeof frame.overflowThreadUpdatedAt === 'object'
          ? (frame.overflowThreadUpdatedAt as Record<string, number>)
          : {};
      this.applySnapshotPayload(session, newThreadRaw, remoteThreads, overflowUpdatedAt);
      if (Array.isArray(frame.truncatedThreadIds)) {
        for (const id of frame.truncatedThreadIds) {
          if (typeof id === 'string' && id) this.pendingTruncatedThreadIds.add(id);
        }
      }
      if (this.pendingTruncatedThreadIds.size > 0) {
        this.truncatedHydrateAttempts = 0;
        void this.hydrateTruncatedSnapshotViaHttp(session, gen);
      }
      return;
    }

    if (frame.type === 'new-thread-updated') {
      if (frame.senderClientId === this.clientId) return;
      this.newThreadStore.applyCloudDraft(scope, frame.draft ?? null);
      return;
    }

    if (frame.type === 'thread-updated') {
      if (frame.senderClientId === this.clientId) return;
      if (typeof frame.threadId === 'string' && frame.threadId) {
        this.pendingTruncatedThreadIds.delete(frame.threadId);
        const seq = typeof frame.serverSeq === 'number' ? frame.serverSeq : undefined;
        this.threadStore.applyCloudDraft(threadScope, frame.threadId, frame.draft, { serverSeq: seq });
      }
      return;
    }

    if (frame.type === 'ack' || frame.type === 'conflict' || frame.type === 'error') {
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
        const threadId = frame.threadId;
        if (frame.type === 'conflict') {
          if (frame.draft) {
            this.pendingTruncatedThreadIds.delete(threadId);
            this.threadStore.applyCloudDraft(threadScope, threadId, frame.draft, {
              serverSeq: frame.serverSeq,
            });
          }
          const latestAfterConflict = this.threadStore.getDraft(threadScope, threadId);
          if (latestAfterConflict.dirty === true) {
            const nextServerSeq = this.threadStore.getServerSeq(threadScope, threadId);
            const lastRetriedRev = this.threadConflictRetries.get(threadId);
            const madeProgress =
              pendingThreadAck !== undefined && nextServerSeq > pendingThreadAck.sentBaseServerSeq;
            // Retry at most once per local `draftRev` (independent of `serverSeq`) when `serverSeq`
            // advanced, so an unchanged local edit can never loop or exhaust the DO socket rate limit.
            if (madeProgress && lastRetriedRev !== latestAfterConflict.rev) {
              this.threadConflictRetries.set(threadId, latestAfterConflict.rev);
              this.requeuePendingThreadEntry({
                scope: threadScope,
                threadId,
                draft: latestAfterConflict,
                baseServerSeq: nextServerSeq,
              });
              if (!this.threadSendTimers.has(threadId)) {
                const retryTimer = setTimeout(() => {
                  this.threadSendTimers.delete(threadId);
                  this.dispatchPendingThreadUpdate(threadId);
                }, this.threadSendDebounceMs);
                this.threadSendTimers.set(threadId, retryTimer);
              }
            }
          } else {
            this.threadConflictRetries.delete(threadId);
            this.threadStore.ackCloudUpdate(
              threadScope,
              threadId,
              frame.serverSeq,
              pendingThreadAck?.rev,
              undefined,
            );
          }
        } else if (frame.type === 'ack') {
          this.pendingTruncatedThreadIds.delete(threadId);
          this.threadConflictRetries.delete(threadId);
          this.threadStore.ackCloudUpdate(
            threadScope,
            threadId,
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
}

export function makeDraftScopeFromAuth(auth: {
  authenticated?: boolean;
  region?: string | null;
  user?: { id?: string | null; orgId?: string | null } | null;
} | null | undefined): { scope: string; threadScope: string; region: 'cn' | 'global' } | null {
  if (!auth?.authenticated) return null;
  if (auth.region !== 'cn' && auth.region !== 'global') return null;
  const userId = auth.user?.id?.trim();
  if (!userId) return null;
  const orgId = auth.user?.orgId?.trim() ?? '';
  return {
    scope: `${auth.region}:${userId}:${orgId}`,
    threadScope: `${auth.region}:${userId}`,
    region: auth.region,
  };
}

export const draftCloudSocket = getOrCreateShellSingleton(
  'draftCloudSocket',
  () =>
    new DraftCloudSocket({
      newThreadStore: newThreadDraftStore,
      threadStore: threadDraftSync,
    }),
);
