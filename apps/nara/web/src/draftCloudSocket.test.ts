import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DraftSyncHub,
  createDiagnosticsIngestLimiter,
  handleProxyRequest,
  type DraftSyncDurableObjectState,
  type DraftSyncHubNamespace,
  type DraftSyncWebSocket,
  type DraftsR2Bucket,
} from '../../worker/index';
import { ThreadDraftSyncStore } from './draftSync';
import { NewThreadDraftStore, makeDraftBlobId } from './newThreadDraftStore';
import { DraftCloudSocket, makeDraftScopeFromAuth, type DraftCloudWebSocketLike } from './draftCloudSocket';

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>();
  readonly name: string;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  private closed = false;

  constructor(name: string) {
    this.name = name;
    let set = FakeBroadcastChannel.channels.get(name);
    if (!set) {
      set = new Set();
      FakeBroadcastChannel.channels.set(name, set);
    }
    set.add(this);
  }

  postMessage(data: unknown): void {
    if (this.closed) return;
    const set = FakeBroadcastChannel.channels.get(this.name);
    if (!set) return;
    for (const target of [...set]) {
      if (target === this || target.closed) continue;
      target.onmessage?.({ data: structuredClone(data) } as MessageEvent);
    }
  }

  close(): void {
    this.closed = true;
    FakeBroadcastChannel.channels.get(this.name)?.delete(this);
  }

  static reset(): void {
    FakeBroadcastChannel.channels.clear();
  }
}

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value);
  }
}

interface SqlDraftRow {
  draft_key: string;
  kind: string;
  payload_json: string;
  server_seq: number;
  updated_at: number;
  expires_at: number;
  cleared: number;
}

class MemorySql {
  private readonly meta = new Map<string, string>();
  private readonly drafts = new Map<string, SqlDraftRow>();

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] } {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) return { toArray: () => [] };
    if (q.startsWith('SELECT value FROM meta WHERE key = ?')) {
      const val = this.meta.get(String(bindings[0]));
      return { toArray: () => (val !== undefined ? ([{ value: val }] as T[]) : []) };
    }
    if (q.startsWith('INSERT INTO meta')) {
      this.meta.set(String(bindings[0]), String(bindings[1]));
      return { toArray: () => [] };
    }
    if (q.startsWith('SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE draft_key = ?')) {
      const row = this.drafts.get(String(bindings[0]));
      return { toArray: () => (row ? ([{ ...row }] as T[]) : []) };
    }
    if (q.startsWith('SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE expires_at <= ?')) {
      const cutoff = Number(bindings[0]);
      return {
        toArray: () =>
          [...this.drafts.values()].filter((r) => r.expires_at <= cutoff).map((r) => ({ ...r })) as T[],
      };
    }
    if (q.startsWith('SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts ORDER BY updated_at DESC')) {
      return {
        toArray: () =>
          [...this.drafts.values()]
            .sort((a, b) => b.updated_at - a.updated_at)
            .map((r) => ({ ...r })) as T[],
      };
    }
    if (q.startsWith("SELECT draft_key FROM drafts WHERE kind = 'thread' ORDER BY updated_at DESC LIMIT -1 OFFSET ?")) {
      const offset = Number(bindings[0]);
      return {
        toArray: () =>
          [...this.drafts.values()]
            .filter((r) => r.kind === 'thread')
            .sort((a, b) => b.updated_at - a.updated_at)
            .slice(offset)
            .map((r) => ({ draft_key: r.draft_key })) as T[],
      };
    }
    if (q.startsWith('SELECT MIN(expires_at) AS next_exp FROM drafts')) {
      const all = [...this.drafts.values()];
      return {
        toArray: () => [{ next_exp: all.length > 0 ? Math.min(...all.map((r) => r.expires_at)) : null }] as T[],
      };
    }
    if (q.startsWith('DELETE FROM drafts WHERE expires_at <= ?')) {
      const cutoff = Number(bindings[0]);
      for (const [k, row] of this.drafts.entries()) {
        if (row.expires_at <= cutoff) this.drafts.delete(k);
      }
      return { toArray: () => [] };
    }
    if (q.startsWith('DELETE FROM drafts WHERE draft_key = ?')) {
      this.drafts.delete(String(bindings[0]));
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared) VALUES (?, 'new_thread'")) {
      const [draftKey, payloadJson, serverSeq, updatedAt, expiresAt, clearedBinding] = bindings;
      const key = String(draftKey);
      if (q.includes('DO NOTHING') && this.drafts.has(key)) {
        return { toArray: () => [] };
      }
      const cleared =
        typeof clearedBinding === 'number'
          ? clearedBinding
          : q.includes(', 1) ON CONFLICT')
            ? 1
            : 0;
      this.drafts.set(key, {
        draft_key: key,
        kind: 'new_thread',
        payload_json: String(payloadJson),
        server_seq: Number(serverSeq),
        updated_at: Number(updatedAt),
        expires_at: Number(expiresAt),
        cleared,
      });
      return { toArray: () => [] };
    }
    if (q.startsWith("INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared) VALUES (?, 'thread'")) {
      const [draftKey, payloadJson, serverSeq, updatedAt, expiresAt, cleared] = bindings;
      this.drafts.set(String(draftKey), {
        draft_key: String(draftKey),
        kind: 'thread',
        payload_json: String(payloadJson),
        server_seq: Number(serverSeq),
        updated_at: Number(updatedAt),
        expires_at: Number(expiresAt),
        cleared: Number(cleared),
      });
      return { toArray: () => [] };
    }
    throw new Error(`Unhandled SQL: ${q}`);
  }
}

interface PairedClientEndpoint {
  server: DraftSyncWebSocket;
  attachClient(handlers: {
    onMessage: (text: string) => void;
    onServerClose: (code: number, reason: string) => void;
  }): {
    closedByServer: { code: number; reason: string } | null;
    queued: string[];
  };
}

function createLiveDoCluster(nowFn: () => number, opts?: { maxSnapshotBytes?: number }) {
  const sql = new MemorySql();
  const r2Store = new Map<string, Uint8Array>();
  const serverSockets = new Set<DraftSyncWebSocket>();
  const waitUntilPromises: Promise<unknown>[] = [];
  let alarmAt: number | null = null;

  const origPair = (globalThis as { WebSocketPair?: unknown }).WebSocketPair;
  const origResp = globalThis.Response;
  (globalThis as { WebSocketPair?: unknown }).WebSocketPair = class {
    0: PairedClientEndpoint;
    1: DraftSyncWebSocket;
    constructor() {
      let attachment: unknown = null;
      const queuedFromServer: string[] = [];
      let closedByServer: { code: number; reason: string } | null = null;
      let attachedHandlers: {
        onMessage: (text: string) => void;
        onServerClose: (code: number, reason: string) => void;
      } | null = null;

      const server: DraftSyncWebSocket = {
        send(msg) {
          const text =
            typeof msg === 'string'
              ? msg
              : new TextDecoder().decode(
                  msg instanceof ArrayBuffer
                    ? new Uint8Array(msg)
                    : new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength),
                );
          if (attachedHandlers) {
            attachedHandlers.onMessage(text);
          } else {
            queuedFromServer.push(text);
          }
        },
        close(code, reason) {
          serverSockets.delete(server);
          const closeInfo = { code: code ?? 1000, reason: reason ?? '' };
          if (!closedByServer) {
            closedByServer = closeInfo;
          }
          attachedHandlers?.onServerClose(closeInfo.code, closeInfo.reason);
        },
        serializeAttachment(a) {
          attachment = structuredClone(a);
        },
        deserializeAttachment() {
          return attachment ? structuredClone(attachment) : null;
        },
      };

      const client: PairedClientEndpoint = {
        server,
        attachClient(handlers) {
          attachedHandlers = handlers;
          return {
            closedByServer,
            queued: queuedFromServer.splice(0),
          };
        },
      };

      this[0] = client;
      this[1] = server;
    }
  };
  globalThis.Response = class PatchedResp extends origResp {
    constructor(body?: BodyInit | null, init?: ResponseInit) {
      if (init?.status === 101) {
        super(null, { ...init, status: 200 });
        Object.defineProperty(this, 'status', { value: 101 });
        const ws = (init as { webSocket?: unknown }).webSocket;
        if (ws !== undefined) {
          Object.defineProperty(this, 'webSocket', { value: ws });
        }
        return;
      }
      super(body, init);
    }
  } as typeof Response;

  const bucket: DraftsR2Bucket = {
    async get(key) {
      const bytes = r2Store.get(key);
      if (!bytes) return null;
      const copy = new Uint8Array(bytes);
      return {
        size: copy.byteLength,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(copy);
            controller.close();
          },
        }),
        text: async () => new TextDecoder().decode(copy),
      };
    },
    async head(key) {
      const bytes = r2Store.get(key);
      return bytes ? { size: bytes.byteLength } : null;
    },
    async list(options) {
      const prefix = options?.prefix ?? '';
      return {
        objects: [...r2Store.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({ key: k, size: v.byteLength })),
        truncated: false,
      };
    },
    async put(key, value) {
      const bytes =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : value instanceof ArrayBuffer
              ? new Uint8Array(value)
              : ArrayBuffer.isView(value)
                ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
                : new Uint8Array(await new Response(value).arrayBuffer());
      r2Store.set(key, bytes);
      return { etag: 'e1' };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) r2Store.delete(k);
    },
  };

  const doState: DraftSyncDurableObjectState = {
    storage: {
      sql,
      async getAlarm() {
        return alarmAt;
      },
      async setAlarm(t) {
        alarmAt = typeof t === 'number' ? t : t.getTime();
      },
      async deleteAlarm() {
        alarmAt = null;
      },
    },
    async blockConcurrencyWhile(cb) {
      return cb();
    },
    waitUntil(p) {
      waitUntilPromises.push(p);
    },
    acceptWebSocket(ws) {
      serverSockets.add(ws);
    },
    getWebSockets() {
      return [...serverSockets];
    },
  };

  const hub = new DraftSyncHub(doState, { DRAFTS_BUCKET: bucket }, { now: nowFn, ...opts });
  const namespace: DraftSyncHubNamespace = {
    idFromName: (name) => name,
    get: () => ({ fetch: (req) => hub.fetch(req) }),
  };
  const limiter = createDiagnosticsIngestLimiter({ maxRequestsPerWindow: 200 });
  const upstream = vi.fn(async () =>
    new Response(JSON.stringify({ passportId: 'p-1', membership: { id: 'u1' } }), { status: 200 }),
  );

  // Per-browser cookie jar + WebSocket bridge that routes directly through handleProxyRequest -> DraftSyncHub
  const createBrowserTransport = () => {
    const cookies = new Map<string, string>();
    const fetchFn: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? `https://runcindy.com${input}` : String(input);
      const headers = new Headers(init?.headers);
      headers.set('origin', 'https://runcindy.com');
      if (cookies.size > 0) {
        headers.set('cookie', [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
      }
      const res = await handleProxyRequest(
        new Request(url, { ...init, headers }),
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      );
      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const pair = setCookie.split(';', 1)[0]!;
        const eq = pair.indexOf('=');
        if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
      return res;
    };

    const webSocketFactory = (wsUrl: string): DraftCloudWebSocketLike => {
      let readyState = 0;
      let closedBeforeOpen = false;
      let serverSide: DraftSyncWebSocket | null = null;

      const clientSocket: DraftCloudWebSocketLike = {
        get readyState() {
          return readyState;
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send(data: string) {
          if (readyState !== 1 || !serverSide) throw new Error('WS not open');
          void hub.webSocketMessage(serverSide, data);
        },
        close(code?: number, reason?: string) {
          if (readyState === 3) return;
          if (readyState === 0) {
            closedBeforeOpen = true;
          }
          readyState = 3;
          if (serverSide) {
            serverSockets.delete(serverSide);
            void hub.webSocketClose(serverSide, code ?? 1000, reason ?? '');
          }
          clientSocket.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
        },
      };

      const httpUrl = wsUrl.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
      const cookieHeader = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
      void handleProxyRequest(
        new Request(httpUrl, {
          method: 'GET',
          headers: {
            origin: 'https://runcindy.com',
            upgrade: 'websocket',
            ...(cookieHeader ? { cookie: cookieHeader } : {}),
          },
        }),
        { DRAFTS_BUCKET: bucket, DRAFT_SYNC_HUB: namespace },
        upstream as typeof fetch,
        undefined,
        undefined,
        limiter,
      )
        .then((res) => {
          const endpoint = (res as unknown as { webSocket?: PairedClientEndpoint }).webSocket;
          if (res.status === 101 && endpoint) {
            if (closedBeforeOpen || readyState === 3) {
              serverSockets.delete(endpoint.server);
              void hub.webSocketClose(endpoint.server, 1000, 'Closed before open');
              return;
            }
            serverSide = endpoint.server;
            const { closedByServer, queued } = endpoint.attachClient({
              onMessage(text) {
                if (readyState === 1) {
                  queueMicrotask(() => {
                    if (readyState === 1) clientSocket.onmessage?.({ data: text });
                  });
                }
              },
              onServerClose(code, reason) {
                if (readyState !== 3) {
                  readyState = 3;
                  clientSocket.onclose?.({ code, reason });
                }
              },
            });
            if (closedByServer) {
              readyState = 3;
              clientSocket.onclose?.(closedByServer);
              return;
            }
            readyState = 1;
            clientSocket.onopen?.({});
            for (const queuedMsg of queued) {
              if (readyState !== 1) break;
              clientSocket.onmessage?.({ data: queuedMsg });
            }
          } else if (readyState !== 3) {
            readyState = 3;
            clientSocket.onclose?.({ code: 1006, reason: `HTTP ${res.status}` });
          }
        })
        .catch(() => {
          if (readyState !== 3) {
            readyState = 3;
            clientSocket.onclose?.({ code: 1006 });
          }
        });

      return clientSocket;
    };

    return { fetchFn, webSocketFactory };
  };

  let disposed = false;
  return {
    hub,
    bucket,
    r2Store,
    serverSockets,
    createBrowserTransport,
    dispose() {
      if (disposed) return;
      disposed = true;
      (globalThis as { WebSocketPair?: unknown }).WebSocketPair = origPair;
      globalThis.Response = origResp;
    },
    drainWaitUntil: async () => {
      while (waitUntilPromises.length > 0) {
        await Promise.all(waitUntilPromises.splice(0));
      }
    },
  };
}

describe('DraftCloudSocket live two-browser sync over DraftSyncHub DO + R2 blobs', () => {
  const disposables: Array<{ dispose(): void }> = [];

  beforeEach(() => {
    FakeBroadcastChannel.reset();
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    vi.stubGlobal('location', new URL('https://runcindy.com'));
    vi.stubGlobal('localStorage', new MemoryStorage());
  });

  afterEach(() => {
    for (const d of disposables.splice(0)) d.dispose();
    vi.unstubAllGlobals();
  });

  // Basis: End-to-end live sync requirement: two browsers open simultaneously must see edits in
  //        BOTH any thread composer AND the new-thread modal instantaneously via DO WebSocket while
  //        R2 stores only attachment binaries, and Follower tabs must sync via BroadcastChannel with 0 extra WS.
  // Coverage gap: DraftCloudSocket + ThreadDraftSyncStore + NewThreadDraftStore integration over
  //               DraftSyncHub DO WebSocket and Leader/Follower fan-out had no regression coverage.
  // Minimal failing input: Browser A (Leader + Follower) typing in thread-1 and NewThreadModal while
  //                        Browser B (Leader + Follower) is open simultaneously, plus attachment blob + clear.
  // Tier: unit (real DraftCloudSocket + DraftSyncHub + handleProxyRequest in-memory harness).
  it('syncs per-thread composer text, new-thread drafts, R2 attachment blobs, and Follower tabs live across two browsers', async () => {
    let now = Date.now();
    const cluster = createLiveDoCluster(() => now);
    const authProvider = async () => ({
      token: 'tok-u1',
      region: 'cn' as const,
      accountScope: 'cn:u1',
    });

    // Browser A (distinct BroadcastChannel from Browser B to simulate Chrome vs Safari)
    const transA = cluster.createBrowserTransport();
    const ntA = new NewThreadDraftStore({
      tabId: 'chrome-leader',
      channelName: 'nt-chrome',
      fetchFn: transA.fetchFn,
      authProvider,
      cloudPushDebounceMs: 30,
      now: () => now,
      disableIndexedDb: true,
    });
    const tdA = new ThreadDraftSyncStore({
      tabId: 'chrome-leader',
      channelName: 'td-chrome',
      now: () => now,
    });
    const tdAFollower = new ThreadDraftSyncStore({
      tabId: 'chrome-follower',
      channelName: 'td-chrome',
      now: () => now,
    });
    const sockA = new DraftCloudSocket({
      clientId: 'chrome-client',
      newThreadStore: ntA,
      threadStore: tdA,
      authProvider,
      fetchFn: transA.fetchFn,
      webSocketFactory: transA.webSocketFactory,
      threadSendDebounceMs: 20,
      now: () => now,
    });

    // Browser B (Safari: Leader + Follower tab)
    const transB = cluster.createBrowserTransport();
    const ntB = new NewThreadDraftStore({
      tabId: 'safari-leader',
      channelName: 'nt-safari',
      fetchFn: transB.fetchFn,
      authProvider,
      cloudPushDebounceMs: 30,
      now: () => now,
      disableIndexedDb: true,
    });
    const tdB = new ThreadDraftSyncStore({
      tabId: 'safari-leader',
      channelName: 'td-safari',
      now: () => now,
    });
    const tdBFollower = new ThreadDraftSyncStore({
      tabId: 'safari-follower',
      channelName: 'td-safari',
      now: () => now,
    });
    const sockB = new DraftCloudSocket({
      clientId: 'safari-client',
      newThreadStore: ntB,
      threadStore: tdB,
      authProvider,
      fetchFn: transB.fetchFn,
      webSocketFactory: transB.webSocketFactory,
      threadSendDebounceMs: 20,
      now: () => now,
    });

    disposables.push(sockA, sockB, ntA, ntB, tdA, tdAFollower, tdB, tdBFollower, cluster);

    // Production scope split: NewThreadModal uses `region:userId:orgId` while ThreadView uses `region:userId`.
    const resolved = makeDraftScopeFromAuth({
      authenticated: true,
      region: 'cn',
      user: { id: 'u1', orgId: null },
    })!;
    expect(resolved).toEqual({ scope: 'cn:u1:', threadScope: 'cn:u1', region: 'cn' });
    const { scope, threadScope } = resolved;

    const safariThreadUpdates: string[] = [];
    const safariFollowerThreadUpdates: string[] = [];
    const safariNewThreadUpdates: string[] = [];
    tdB.subscribe(threadScope, 'thread-live-1', (d) => safariThreadUpdates.push(d.text));
    tdBFollower.subscribe(threadScope, 'thread-live-1', (d) => safariFollowerThreadUpdates.push(d.text));
    ntB.subscribe(scope, (d) => safariNewThreadUpdates.push(d.prompt));

    // Connect both browsers' Leader tabs simultaneously
    sockA.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    sockB.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => {
      expect(sockA.isConnected(scope)).toBe(true);
      expect(sockB.isConnected(scope)).toBe(true);
    });
    expect(cluster.serverSockets.size).toBe(2);

    // 1. Typing in Browser A's Follower tab on thread-live-1 -> Leader forwards over DO WS ->
    //    Browser B Leader AND Browser B Follower both update live!
    now += 100;
    tdAFollower.updateDraft(threadScope, 'thread-live-1', { text: 'Typing live in Chrome tab 2' });
    await vi.waitFor(() => {
      expect(safariThreadUpdates).toContain('Typing live in Chrome tab 2');
      expect(safariFollowerThreadUpdates).toContain('Typing live in Chrome tab 2');
    });

    // 2. Typing in Browser A's NewThreadModal + attaching a file -> R2 holds binary blob, DO WS pushes metadata live to Browser B!
    now += 100;
    const blobId = makeDraftBlobId();
    const imgFile = new File([new Uint8Array([10, 20, 30, 40])], 'diagram.png', {
      type: 'image/png',
    });
    await ntA.putLocalBlob(scope, blobId, imgFile);
    ntA.updateDraft(
      scope,
      {
        prompt: 'New task with screenshot',
        executorId: 'dev-1',
        workingDir: '/work/cindy',
        attachments: [
          {
            blobId,
            name: 'diagram.png',
            size: imgFile.size,
            mimeType: imgFile.type,
            category: 'image',
            cloudStored: false,
          },
        ],
      },
      { immediatePersist: true, immediateCloudPush: true },
    );

    await vi.waitFor(() => {
      expect(safariNewThreadUpdates).toContain('New task with screenshot');
      expect(ntB.getDraft(scope).attachments[0]?.cloudStored).toBe(true);
    });
    // Browser B downloads the binary bytes from R2
    const downloaded = await ntB.ensureAttachmentFile(scope, ntB.getDraft(scope).attachments[0]!, {
      allowCloudDownload: true,
    });
    expect(downloaded).not.toBeNull();
    expect(downloaded?.size).toBe(4);

    // 3. Sending/clearing NewThreadModal in Browser A clears Browser B live and deletes R2 blob
    now += 100;
    ntA.clearDraft(scope);
    await vi.waitFor(() => {
      expect(ntB.getDraft(scope).cleared).toBe(true);
      expect(ntB.getDraft(scope).prompt).toBe('');
    });
    await cluster.drainWaitUntil();
    expect(cluster.r2Store.has(`v1/cn/u1/blobs/${blobId}`)).toBe(false);

    // 4. Sign-out disconnects WebSocket cleanly
    sockA.disconnect();
    sockB.disconnect();
    expect(sockA.isConnected(scope)).toBe(false);
    expect(sockB.isConnected(scope)).toBe(false);
    expect(cluster.serverSockets.size).toBe(0);
  });

  // Basis: Prevent resurrecting 7-day-expired clean drafts on snapshot while replaying dirty
  //        offline edits, ensure Follower tabs reconcile cross-browser cloud updates timestamp-first
  //        even when local rev is higher, and force token refresh after 4401 close.
  // Coverage gap: Clean vs dirty replay gating on snapshot, Follower cloud merge policy with higher
  //               local rev, and forced refresh on 4401 had no regression coverage.
  // Minimal failing input: Synced draft expired in DO + dirty offline draft; Follower tab at rev 50
  //                        receiving cloud draft at rev 2 with newer updatedAt; WS closing with 4401.
  // Tier: unit (real DraftCloudSocket + ThreadDraftSyncStore + DraftSyncHub in-memory harness).
  it('skips replaying clean expired drafts on snapshot, applies timestamp-first cloud merge in Follower tabs, and refreshes auth after 4401', async () => {
    // Start 9 days ago so advancing +8 days for DO alarm expiry stays <= real Date.now() used by Worker auth expiry.
    let now = Date.now() - 9 * 24 * 60 * 60 * 1000;
    const cluster = createLiveDoCluster(() => now);
    const refreshFlags: boolean[] = [];
    const authProvider = async (opts?: { forceRefresh?: boolean }) => {
      refreshFlags.push(Boolean(opts?.forceRefresh));
      return {
        token: 'tok-u1',
        region: 'cn' as const,
        accountScope: 'cn:u1:',
      };
    };

    const transA = cluster.createBrowserTransport();
    const ntA = new NewThreadDraftStore({
      tabId: 'a-leader',
      channelName: 'nt-a2',
      fetchFn: transA.fetchFn,
      authProvider,
      now: () => now,
      disableIndexedDb: true,
    });
    const tdA = new ThreadDraftSyncStore({
      tabId: 'a-leader',
      channelName: 'td-a2',
      now: () => now,
    });
    const tdAFollower = new ThreadDraftSyncStore({
      tabId: 'a-follower',
      channelName: 'td-a2',
      now: () => now,
    });
    const sockA = new DraftCloudSocket({
      clientId: 'client-a2',
      newThreadStore: ntA,
      threadStore: tdA,
      authProvider,
      fetchFn: transA.fetchFn,
      webSocketFactory: transA.webSocketFactory,
      threadSendDebounceMs: 10,
      now: () => now,
    });
    disposables.push(sockA, ntA, tdA, tdAFollower, cluster);

    const scope = 'cn:u1:';
    const threadScope = 'cn:u1';
    sockA.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => expect(sockA.isConnected(scope)).toBe(true));

    // 1. Write & sync thread-expired so it becomes clean (`dirty: false`)
    now += 100;
    tdA.updateDraft(threadScope, 'thread-expired', { text: 'Will expire in 7d' }, { immediatePersist: true });
    await vi.waitFor(() => {
      expect(tdA.getDraft(threadScope, 'thread-expired').dirty).toBe(false);
    });

    // Disconnect, expire DO rows via 8-day alarm, and make an offline edit on thread-offline
    sockA.disconnect();
    now += 8 * 24 * 60 * 60 * 1000;
    await cluster.hub.alarm();
    await cluster.drainWaitUntil();

    now += 100;
    tdA.updateDraft(threadScope, 'thread-offline', { text: 'Edited while offline' }, { immediatePersist: true });
    expect(tdA.getDraft(threadScope, 'thread-offline').dirty).toBe(true);

    // Reconnect: snapshot must NOT resurrect thread-expired, MUST push thread-offline
    sockA.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => expect(sockA.isConnected(scope)).toBe(true));
    await vi.waitFor(() => {
      expect(tdA.getDraft(threadScope, 'thread-offline').dirty).toBe(false);
    });

    const snapRes = await transA.fetchFn('/proxy/drafts/snapshot?region=cn', {
      method: 'GET',
      headers: { authorization: 'Bearer tok-u1' },
    });
    const snap = (await snapRes.json()) as { threads: Record<string, { text: string }> };
    expect(snap.threads['thread-expired']).toBeUndefined();
    expect(snap.threads['thread-offline']?.text).toBe('Edited while offline');

    // 2. Follower tab with higher local rev (e.g. 20) still accepts cross-browser cloud update
    //    with lower rev (2) but newer updatedAt via `fromCloud: true` merge policy
    for (let i = 0; i < 15; i += 1) {
      tdAFollower.updateDraft(threadScope, 'thread-rev-test', { text: `local-${i}` });
    }
    const localHighRev = tdAFollower.getDraft(threadScope, 'thread-rev-test').rev;
    expect(localHighRev).toBeGreaterThan(10);

    now += 5_000;
    tdA.applyCloudDraft(
      threadScope,
      'thread-rev-test',
      {
        text: 'Newer from Safari',
        attachments: [],
        stashedDrafts: [],
        rev: 2,
        updatedAt: now,
        fields: {
          text: { rev: 2, updatedAt: now, senderTabId: 'safari-tab' },
          attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
          stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
        },
      },
      { serverSeq: 2 },
    );
    expect(tdAFollower.getDraft(threadScope, 'thread-rev-test').text).toBe('Newer from Safari');

    // 3. Server closing socket with 4401 forces `forceRefresh: true` on next reconnect
    refreshFlags.length = 0;
    for (const srv of [...cluster.serverSockets]) {
      srv.close(4401, 'Auth expired');
    }
    await vi.waitFor(
      () => {
        expect(refreshFlags).toContain(true);
        expect(sockA.isConnected(scope)).toBe(true);
      },
      { timeout: 3_000 },
    );
  });

  // Basis: Regression checks for PR review findings: (1) clock-ahead ack stamp calibration so
  //        subsequent edits from other browsers are never rejected, (2) failed background HTTP
  //        flush preserving pending updates for retry, (3) 4000 capacity-eviction avoiding
  //        reconnect storms until user activity, and (4) pong watchdog recycling dead sockets
  //        and re-queuing unacked thread updates.
  // Coverage gap: Clock-ahead calibration, background HTTP flush failure recovery, 4000 eviction
  //               handling, and half-open zombie socket pong timeout had no regression tests.
  // Minimal failing input: Clock +15m ahead client ack, 503 on keepalive PUT, WS close 4000,
  //                        and socket dropping pong + ack frames.
  // Tier: unit (real DraftCloudSocket + ThreadDraftSyncStore + DraftSyncHub in-memory harness).
  it('calibrates clock-ahead stamps on ack, retries failed background HTTP flushes, pauses on 4000 eviction, and recovers dead sockets via pong timeout', async () => {
    let serverNow = Date.now();
    const cluster = createLiveDoCluster(() => serverNow);
    const authProvider = async () => ({
      token: 'tok-u1',
      region: 'cn' as const,
      accountScope: 'cn:u1:',
    });

    // Browser A has a clock 15 minutes ahead of the server!
    let failHttpThreadsPut = false;
    const transA = cluster.createBrowserTransport();
    const fetchA: typeof fetch = async (input, init) => {
      if (failHttpThreadsPut && String(input).includes('/proxy/drafts/threads')) {
        return new Response('Service Unavailable', { status: 503 });
      }
      return transA.fetchFn(input, init);
    };
    const ntA = new NewThreadDraftStore({
      tabId: 'a-fast-clock',
      channelName: 'nt-a3',
      fetchFn: fetchA,
      authProvider,
      now: () => serverNow + 15 * 60 * 1000,
      disableIndexedDb: true,
    });
    const tdA = new ThreadDraftSyncStore({
      tabId: 'a-fast-clock',
      channelName: 'td-a3',
      now: () => serverNow + 15 * 60 * 1000,
    });
    const tdAFollower = new ThreadDraftSyncStore({
      tabId: 'a-fast-follower',
      channelName: 'td-a3',
      now: () => serverNow + 15 * 60 * 1000,
    });
    const sockA = new DraftCloudSocket({
      clientId: 'client-fast',
      newThreadStore: ntA,
      threadStore: tdA,
      authProvider,
      fetchFn: fetchA,
      webSocketFactory: transA.webSocketFactory,
      threadSendDebounceMs: 15,
      now: () => serverNow + 15 * 60 * 1000,
    });

    // Browser B has normal server clock
    const transB = cluster.createBrowserTransport();
    const ntB = new NewThreadDraftStore({
      tabId: 'b-normal',
      channelName: 'nt-b3',
      fetchFn: transB.fetchFn,
      authProvider,
      now: () => serverNow,
      disableIndexedDb: true,
    });
    const tdB = new ThreadDraftSyncStore({
      tabId: 'b-normal',
      channelName: 'td-b3',
      now: () => serverNow,
    });
    const sockB = new DraftCloudSocket({
      clientId: 'client-normal',
      newThreadStore: ntB,
      threadStore: tdB,
      authProvider,
      fetchFn: transB.fetchFn,
      webSocketFactory: transB.webSocketFactory,
      threadSendDebounceMs: 15,
      now: () => serverNow,
    });
    disposables.push(sockA, sockB, ntA, ntB, tdA, tdAFollower, tdB, cluster);

    const scope = 'cn:u1:';
    const threadScope = 'cn:u1';
    sockA.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    sockB.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => {
      expect(sockA.isConnected(scope)).toBe(true);
      expect(sockB.isConnected(scope)).toBe(true);
    });

    // 1. Clock-ahead Browser A (via Follower tab) writes -> DO normalizes timestamp -> ack calibrates A + Follower ->
    //    Normal-clock Browser B edits 2s later -> Browser A + Follower MUST accept B's edit!
    tdAFollower.updateDraft(threadScope, 't-clock', { text: 'From fast clock' });
    await vi.waitFor(() => {
      expect(tdB.getDraft(threadScope, 't-clock').text).toBe('From fast clock');
      expect(tdA.getDraft(threadScope, 't-clock').dirty).toBe(false);
      expect(tdAFollower.getDraft(threadScope, 't-clock').dirty).toBe(false);
    });
    expect(tdA.getDraft(threadScope, 't-clock').updatedAt).toBeLessThanOrEqual(serverNow + 1_000);
    expect(tdAFollower.getDraft(threadScope, 't-clock').updatedAt).toBeLessThanOrEqual(serverNow + 1_000);

    // 1b. Legacy pre-DO localStorage draft (no `dirty` flag) with newer content than an existing remote thread still syncs on snapshot
    const legacyStorage = new MemoryStorage();
    const legacyKey = `nara_draft_v1::${encodeURIComponent(threadScope)}::${encodeURIComponent('t-clock')}`;
    legacyStorage.setItem(
      legacyKey,
      JSON.stringify({
        text: 'Newer legacy Safari local draft',
        attachments: [],
        stashedDrafts: [],
        rev: 9,
        updatedAt: serverNow + 1_000,
        fields: {
          text: { rev: 9, updatedAt: serverNow + 1_000, senderTabId: 'legacy-safari' },
          attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
          stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
        },
      }),
    );
    const origLs = globalThis.localStorage;
    vi.stubGlobal('localStorage', legacyStorage);
    const transLegacy = cluster.createBrowserTransport();
    const ntLegacy = new NewThreadDraftStore({
      tabId: 'legacy-leader',
      channelName: 'nt-legacy3',
      fetchFn: transLegacy.fetchFn,
      authProvider,
      now: () => serverNow + 1_000,
      disableIndexedDb: true,
    });
    const tdLegacy = new ThreadDraftSyncStore({
      tabId: 'legacy-leader',
      channelName: 'td-legacy3',
      now: () => serverNow + 1_000,
    });
    const sockLegacy = new DraftCloudSocket({
      clientId: 'client-legacy',
      newThreadStore: ntLegacy,
      threadStore: tdLegacy,
      authProvider,
      fetchFn: transLegacy.fetchFn,
      webSocketFactory: transLegacy.webSocketFactory,
      threadSendDebounceMs: 10,
      now: () => serverNow + 1_000,
    });
    disposables.push(sockLegacy, ntLegacy, tdLegacy);
    sockLegacy.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => {
      expect(tdB.getDraft(threadScope, 't-clock').text).toBe('Newer legacy Safari local draft');
      expect(tdLegacy.getDraft(threadScope, 't-clock').dirty).toBe(false);
    });
    sockLegacy.disconnect();
    vi.stubGlobal('localStorage', origLs);

    serverNow += 2_000;
    tdB.updateDraft(threadScope, 't-clock', { text: 'Edited by normal clock' });
    await vi.waitFor(() => {
      expect(tdA.getDraft(threadScope, 't-clock').text).toBe('Edited by normal clock');
      expect(tdAFollower.getDraft(threadScope, 't-clock').text).toBe('Edited by normal clock');
    });

    // 2. Failed background keepalive HTTP flush preserves pending entry and succeeds on subsequent flush
    failHttpThreadsPut = true;
    tdA.updateDraft(threadScope, 't-bg-fail', { text: 'Typed right before tab switch' });
    sockA.flushPendingThreadUpdates({ keepalive: true });
    await vi.waitFor(() => {
      // Wait for failed PUT attempt to settle; draft remains dirty and unsynced on B
      expect(tdA.getDraft(threadScope, 't-bg-fail').dirty).toBe(true);
    });
    failHttpThreadsPut = false;
    sockA.flushPendingThreadUpdates({ keepalive: false });
    await vi.waitFor(() => {
      expect(tdB.getDraft(threadScope, 't-bg-fail').text).toBe('Typed right before tab switch');
      expect(tdA.getDraft(threadScope, 't-bg-fail').dirty).toBe(false);
    });

    // 3. Server eviction close code 4000 pauses background reconnect until user edits again
    let connectCount = 0;
    const transEvict = cluster.createBrowserTransport();
    const ntE = new NewThreadDraftStore({
      tabId: 'evict-leader',
      channelName: 'nt-e3',
      fetchFn: transEvict.fetchFn,
      authProvider,
      now: () => serverNow,
      disableIndexedDb: true,
    });
    const tdE = new ThreadDraftSyncStore({
      tabId: 'evict-leader',
      channelName: 'td-e3',
      now: () => serverNow,
    });
    let latestEvictSocket: DraftCloudWebSocketLike | null = null;
    const sockE = new DraftCloudSocket({
      clientId: 'client-evict',
      newThreadStore: ntE,
      threadStore: tdE,
      authProvider,
      fetchFn: transEvict.fetchFn,
      webSocketFactory: (url) => {
        connectCount += 1;
        latestEvictSocket = transEvict.webSocketFactory(url);
        return latestEvictSocket;
      },
      threadSendDebounceMs: 10,
      now: () => serverNow,
    });
    disposables.push(sockE, ntE, tdE);
    sockE.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => expect(sockE.isConnected(scope)).toBe(true));
    expect(connectCount).toBe(1);

    // Simulate server evicting oldest socket with 4000
    latestEvictSocket!.close(4000, 'Connection limit reached');
    expect(sockE.isConnected(scope)).toBe(false);
    expect(connectCount).toBe(1);
    // User edit re-arms connection cleanly
    tdE.updateDraft(threadScope, 't-evict', { text: 'Resumed on user edit' });
    await vi.waitFor(() => {
      expect(sockE.isConnected(scope)).toBe(true);
      expect(tdB.getDraft(threadScope, 't-evict').text).toBe('Resumed on user edit');
    });
    expect(connectCount).toBe(2);

    // 4. Half-open zombie socket (silently drops ping & upsert) closes via pong timeout, reconnects, and flushes unacked draft
    let zombiePhase = true;
    let zombieClosedCode: number | undefined;
    const transZ = cluster.createBrowserTransport();
    const ntZ = new NewThreadDraftStore({
      tabId: 'z-leader',
      channelName: 'nt-z3',
      fetchFn: transZ.fetchFn,
      authProvider,
      now: () => serverNow,
      disableIndexedDb: true,
    });
    const tdZ = new ThreadDraftSyncStore({
      tabId: 'z-leader',
      channelName: 'td-z3',
      now: () => serverNow,
    });
    const sockZ = new DraftCloudSocket({
      clientId: 'client-zombie',
      newThreadStore: ntZ,
      threadStore: tdZ,
      authProvider,
      fetchFn: transZ.fetchFn,
      webSocketFactory: (url) => {
        if (zombiePhase) {
          zombiePhase = false;
          let state = 1;
          const deadWs: DraftCloudWebSocketLike = {
            get readyState() {
              return state;
            },
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            send() {
              // Half-open blackhole: accepts send() without replying pong or ack
            },
            close(code, reason) {
              if (state === 3) return;
              state = 3;
              zombieClosedCode = code;
              deadWs.onclose?.({ code, reason });
            },
          };
          queueMicrotask(() => deadWs.onopen?.({}));
          return deadWs;
        }
        return transZ.webSocketFactory(url);
      },
      threadSendDebounceMs: 10,
      heartbeatIntervalMs: 60,
      pongTimeoutMs: 40,
      ackTimeoutMs: 50,
      now: () => serverNow,
    });
    disposables.push(sockZ, ntZ, tdZ);
    sockZ.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => expect(sockZ.isConnected(scope)).toBe(true));

    tdZ.updateDraft(threadScope, 't-zombie', { text: 'Sent into half-open socket' });
    await vi.waitFor(
      () => {
        expect(zombieClosedCode).toBe(4008);
        expect(tdB.getDraft(threadScope, 't-zombie').text).toBe('Sent into half-open socket');
      },
      { timeout: 3_000 },
    );
  });

  // Basis: Regression checks for newly typed drafts being wiped by cross-browser/multi-tab sync:
  //        (1) Follower HTTP DELETE echoing back over Leader WS with server arrival timestamp,
  //        (2) clock-ahead tombstones wiping slower-clock typing during reconnect/pull,
  //        (3) rapid slower-clock thread typing conflicting against clock-ahead cleared drafts, and
  //        (4) late unmatched ACKs (`ackedRev === undefined`) overwriting newer dirty thread text.
  // Coverage gap: Prior tests did not cover Follower HTTP DELETE racing new typing, slower-clock
  //               edits after a within-5-min clock-ahead clear, or late unmatched ACK arrival.
  // Minimal failing input: Delayed Follower HTTP DELETE + immediate typing, +120s peer tombstone +
  //                        normal-clock edit, and `ackCloudUpdate` with `ackedRev: undefined`.
  // Tier: unit (real DraftCloudSocket + NewThreadDraftStore + ThreadDraftSyncStore + DraftSyncHub).
  it('prevents Follower HTTP DELETE echo, clock-ahead tombstones, rapid slower-clock thread edits, and late unmatched ACKs from wiping active typing', async () => {
    let serverNow = Date.UTC(2026, 11, 1, 16, 0, 0);
    let holdNewThreadDelete = false;
    let releaseNewThreadDelete: (() => void) | null = null;
    let onNewThreadDeleteHeld: (() => void) | null = null;
    const cluster = createLiveDoCluster(() => serverNow);
    const scope = 'cn:u1:org1';
    const threadScope = 'cn:u1';
    const authProvider = async () => ({
      token: 'tok-live-1',
      region: 'cn' as const,
      accountScope: threadScope,
    });

    // Browser A (Leader + Follower) at normal clock `serverNow`
    let holdFirstRapidThreadAck = false;
    let heldRapidThreadAck: (() => void) | null = null;
    let onRapidThreadAckHeld: (() => void) | null = null;
    const transA = cluster.createBrowserTransport();
    const wrappedWsFactoryA = (url: string): DraftCloudWebSocketLike => {
      const inner = transA.webSocketFactory(url);
      let userOnMessage: ((ev: { data: unknown }) => void) | null = null;
      const proxy: DraftCloudWebSocketLike = {
        get readyState() {
          return inner.readyState;
        },
        get onopen() {
          return inner.onopen;
        },
        set onopen(fn) {
          inner.onopen = fn;
        },
        get onmessage() {
          return userOnMessage;
        },
        set onmessage(fn) {
          userOnMessage = fn;
          inner.onmessage = (ev) => {
            if (holdFirstRapidThreadAck && typeof ev.data === 'string') {
              try {
                const frame = JSON.parse(ev.data) as { type?: string; kind?: string; threadId?: string };
                if (frame.type === 'ack' && frame.kind === 'thread' && frame.threadId === 't-rapid') {
                  holdFirstRapidThreadAck = false;
                  heldRapidThreadAck = () => userOnMessage?.(ev);
                  onRapidThreadAckHeld?.();
                  onRapidThreadAckHeld = null;
                  return;
                }
              } catch {
                // non-JSON frame
              }
            }
            userOnMessage?.(ev);
          };
        },
        get onclose() {
          return inner.onclose;
        },
        set onclose(fn) {
          inner.onclose = fn;
        },
        get onerror() {
          return inner.onerror;
        },
        set onerror(fn) {
          inner.onerror = fn;
        },
        send(data: string) {
          inner.send(data);
        },
        close(code?: number, reason?: string) {
          inner.close(code, reason);
        },
      };
      return proxy;
    };
    const fetchA: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : String(input);
      if (
        holdNewThreadDelete &&
        (init?.method ?? 'GET').toUpperCase() === 'DELETE' &&
        url.includes('/proxy/drafts/new-thread')
      ) {
        holdNewThreadDelete = false;
        await new Promise<void>((resolve) => {
          releaseNewThreadDelete = resolve;
          onNewThreadDeleteHeld?.();
          onNewThreadDeleteHeld = null;
        });
      }
      return transA.fetchFn(input, init);
    };
    const ntALeader = new NewThreadDraftStore({
      tabId: 'a-leader-wipe',
      channelName: 'nt-a-wipe',
      localPersistDebounceMs: 10,
      cloudPushDebounceMs: 40,
      fetchFn: fetchA,
      authProvider,
      now: () => serverNow,
      disableIndexedDb: true,
    });
    const ntAFollower = new NewThreadDraftStore({
      tabId: 'a-follower-wipe',
      channelName: 'nt-a-wipe',
      localPersistDebounceMs: 10,
      cloudPushDebounceMs: 40,
      fetchFn: fetchA,
      authProvider,
      now: () => serverNow,
      disableIndexedDb: true,
    });
    const tdALeader = new ThreadDraftSyncStore({
      tabId: 'a-leader-wipe',
      channelName: 'td-a-wipe',
      persistDebounceMs: 10,
      now: () => serverNow,
    });
    const sockA = new DraftCloudSocket({
      clientId: 'client-a-wipe',
      newThreadStore: ntALeader,
      threadStore: tdALeader,
      authProvider,
      fetchFn: fetchA,
      webSocketFactory: wrappedWsFactoryA,
      threadSendDebounceMs: 10,
      now: () => serverNow,
    });

    // Browser B with clock 120s AHEAD of Browser A (within DO's 5-min skew window)
    const transB = cluster.createBrowserTransport();
    const ntB = new NewThreadDraftStore({
      tabId: 'b-leader-wipe',
      channelName: 'nt-b-wipe',
      localPersistDebounceMs: 10,
      cloudPushDebounceMs: 40,
      fetchFn: transB.fetchFn,
      authProvider,
      now: () => serverNow + 120_000,
      disableIndexedDb: true,
    });
    const tdB = new ThreadDraftSyncStore({
      tabId: 'b-leader-wipe',
      channelName: 'td-b-wipe',
      persistDebounceMs: 10,
      now: () => serverNow + 120_000,
    });
    const sockB = new DraftCloudSocket({
      clientId: 'client-b-wipe',
      newThreadStore: ntB,
      threadStore: tdB,
      authProvider,
      fetchFn: transB.fetchFn,
      webSocketFactory: transB.webSocketFactory,
      threadSendDebounceMs: 10,
      now: () => serverNow + 120_000,
    });
    const firstClusterDisposables = [
      sockA,
      sockB,
      ntALeader,
      ntAFollower,
      tdALeader,
      ntB,
      tdB,
      cluster,
    ];
    disposables.push(...firstClusterDisposables);

    sockA.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    sockB.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => {
      expect(sockA.isConnected(scope)).toBe(true);
      expect(sockB.isConnected(scope)).toBe(true);
    });

    // Seed an initial synced new-thread draft
    ntALeader.updateDraft(scope, { prompt: 'Old prompt before submit' });
    await vi.waitFor(() => {
      expect(ntB.getDraft(scope).prompt).toBe('Old prompt before submit');
      expect(ntB.getDraft(scope).serverRev).toBeGreaterThan(0);
      expect(ntALeader.getDraft(scope).dirty).toBe(false);
      expect(ntAFollower.getDraft(scope).serverRev).toBeGreaterThan(0);
    });

    // 1. Follower submits/clears (firing HTTP DELETE), user immediately reopens New Thread and types
    //    within the debounce window before the HTTP DELETE reaches the DO (server arrival time is later than typing time).
    holdNewThreadDelete = true;
    const deleteHeld = new Promise<void>((resolve) => {
      onNewThreadDeleteHeld = resolve;
    });
    ntAFollower.clearDraft(scope);
    await deleteHeld;
    expect(releaseNewThreadDelete).not.toBeNull();

    serverNow += 50;
    ntAFollower.updateDraft(scope, { prompt: 'Brand new prompt' });
    // Advance server clock slightly to represent network RTT before DELETE arrives at edge
    serverNow += 100;
    releaseNewThreadDelete!();
    releaseNewThreadDelete = null;

    await vi.waitFor(() => {
      expect(ntB.getDraft(scope).prompt).toBe('Brand new prompt');
    });
    expect(ntAFollower.getDraft(scope).prompt).toBe('Brand new prompt');
    expect(ntALeader.getDraft(scope).prompt).toBe('Brand new prompt');

    // 2. Clock-ahead Browser B clears the draft (+120s ahead); Browser A adopts the tombstone,
    //    then user types in Browser A (slower local clock) and a reconnect/pull happens.
    ntB.clearDraft(scope);
    await vi.waitFor(() => {
      expect(ntALeader.getDraft(scope).cleared).toBe(true);
      expect(ntALeader.getDraft(scope).dirty).toBe(false);
    });
    const clearRev = ntALeader.getDraft(scope).serverRev;
    const clearUpdatedAt = ntALeader.getDraft(scope).updatedAt;

    ntALeader.updateDraft(
      scope,
      { prompt: 'Typed on slower clock' },
      { immediatePersist: true, skipCloudPush: true },
    );
    // Simulate a reconnect snapshot or pull carrying the clock-ahead tombstone while local edit is dirty
    ntALeader.applyCloudDraft(scope, {
      schemaVersion: 1,
      incarnationId: ntALeader.getDraft(scope).incarnationId,
      prompt: '',
      executorId: '',
      workingDir: '',
      modelSelection: null,
      attachments: [],
      serverRev: clearRev + 1,
      updatedAt: clearUpdatedAt,
      cleared: true,
    });
    expect(ntALeader.getDraft(scope).prompt).toBe('Typed on slower clock');
    await ntALeader.flushCloudSync(scope);
    await vi.waitFor(() => {
      expect(ntB.getDraft(scope).prompt).toBe('Typed on slower clock');
    });

    // 3. Per-thread composer: clock-ahead Browser B clears thread draft, slower-clock Browser A
    //    types two rapid keystrokes (second overlaps before first ACK). Must not conflict-wipe!
    tdB.updateDraft(threadScope, 't-rapid', { text: 'Initial from B' });
    await vi.waitFor(() => {
      expect(tdALeader.getDraft(threadScope, 't-rapid').text).toBe('Initial from B');
    });
    tdB.updateDraft(threadScope, 't-rapid', { text: '' });
    await vi.waitFor(() => {
      expect(tdALeader.getDraft(threadScope, 't-rapid').text).toBe('');
    });

    holdFirstRapidThreadAck = true;
    const rapidAckHeld = new Promise<void>((resolve) => {
      onRapidThreadAckHeld = resolve;
    });
    tdALeader.updateDraft(threadScope, 't-rapid', { text: 'h' });
    await rapidAckHeld;
    expect(heldRapidThreadAck).not.toBeNull();
    // Type a second overlapping edit while the first ACK is still in flight
    tdALeader.updateDraft(threadScope, 't-rapid', { text: 'hello world' });
    heldRapidThreadAck!();
    heldRapidThreadAck = null;
    await vi.waitFor(() => {
      expect(tdB.getDraft(threadScope, 't-rapid').text).toBe('hello world');
      expect(tdALeader.getDraft(threadScope, 't-rapid').dirty).toBe(false);
    });
    expect(tdALeader.getDraft(threadScope, 't-rapid').text).toBe('hello world');

    // 4. Late unmatched ACK (ackedRev === undefined after ack timeout) must never overwrite newer dirty local text
    tdALeader.updateDraft(threadScope, 't-late-ack', { text: 'Newer local text' });
    const seqBefore = tdALeader.getServerSeq(threadScope, 't-late-ack');
    tdALeader.ackCloudUpdate(threadScope, 't-late-ack', seqBefore + 5, undefined, {
      text: '',
      attachments: [],
      stashedDrafts: [],
      rev: seqBefore + 5,
      updatedAt: serverNow - 1_000,
    });
    expect(tdALeader.getDraft(threadScope, 't-late-ack').text).toBe('Newer local text');
    expect(tdALeader.getDraft(threadScope, 't-late-ack').dirty).toBe(true);

    // Tear down the first cluster before creating the second so patched globals restore cleanly.
    for (const d of firstClusterDisposables) d.dispose();
    disposables.splice(0, disposables.length);
    localStorage.clear();

    // 5. Concurrent equal rev/updatedAt thread edits across two browsers converge via senderTabId tie-break
    //    even after the winning browser refreshes baseServerSeq from the losing browser's broadcast before dispatch.
    const tieNow = Date.UTC(2026, 11, 1, 17, 0, 0);
    const tieCluster = createLiveDoCluster(() => tieNow);
    const tieTransA = tieCluster.createBrowserTransport();
    const tieTransB = tieCluster.createBrowserTransport();
    const tieNtA = new NewThreadDraftStore({
      tabId: 'tab-a',
      channelName: 'nt-tie-a',
      fetchFn: tieTransA.fetchFn,
      authProvider,
      now: () => tieNow,
      disableIndexedDb: true,
    });
    const tieTdA = new ThreadDraftSyncStore({
      tabId: 'tab-a',
      channelName: 'td-tie-a',
      now: () => tieNow,
    });
    const tieSockA = new DraftCloudSocket({
      clientId: 'client-tie-a',
      newThreadStore: tieNtA,
      threadStore: tieTdA,
      authProvider,
      fetchFn: tieTransA.fetchFn,
      webSocketFactory: tieTransA.webSocketFactory,
      threadSendDebounceMs: 5,
      now: () => tieNow,
    });
    const tieNtB = new NewThreadDraftStore({
      tabId: 'tab-b',
      channelName: 'nt-tie-b',
      fetchFn: tieTransB.fetchFn,
      authProvider,
      now: () => tieNow,
      disableIndexedDb: true,
    });
    const tieTdB = new ThreadDraftSyncStore({
      tabId: 'tab-b',
      channelName: 'td-tie-b',
      now: () => tieNow,
    });
    const tieSockB = new DraftCloudSocket({
      clientId: 'client-tie-b',
      newThreadStore: tieNtB,
      threadStore: tieTdB,
      authProvider,
      fetchFn: tieTransB.fetchFn,
      webSocketFactory: tieTransB.webSocketFactory,
      // Delay B's dispatch so A's broadcast arrives and advances B's serverSeq first
      threadSendDebounceMs: 40,
      now: () => tieNow,
    });
    disposables.push(tieSockA, tieNtA, tieTdA, tieSockB, tieNtB, tieTdB, tieCluster);
    tieSockA.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    tieSockB.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(() => {
      expect(tieSockA.isConnected(scope)).toBe(true);
      expect(tieSockB.isConnected(scope)).toBe(true);
    });

    // Both edit t-tie-live at the exact same timestamp (tieNow) and same rev (1); 'tab-b' > 'tab-a'
    // Clear the shared test localStorage rev floor between calls to simulate two independent browsers.
    localStorage.clear();
    const draftA = tieTdA.updateDraft(threadScope, 't-tie-live', { text: 'from-tab-a' });
    localStorage.clear();
    const draftB = tieTdB.updateDraft(threadScope, 't-tie-live', { text: 'from-tab-b' });
    expect(draftA.rev).toBe(1);
    expect(draftB.rev).toBe(1);
    await vi.waitFor(
      () => {
        expect(tieTdA.getDraft(threadScope, 't-tie-live').text).toBe('from-tab-b');
        expect(tieTdB.getDraft(threadScope, 't-tie-live').text).toBe('from-tab-b');
        expect(tieTdB.getDraft(threadScope, 't-tie-live').dirty).toBe(false);
      },
      { timeout: 3_000 },
    );
  });

  // Basis: Blackholed `/proxy/ws-ticket` fetches or half-open WebSocket upgrades on weak networks
  // previously left `DraftCloudSocket` stuck in `connecting = true` forever and triggered spurious
  // `forceRefresh` OAuth calls on timeout.
  // Coverage gap: Prior DraftCloudSocket tests never exercised ticket timeout, connect timeout, or
  // close-time abort of an in-flight ticket fetch.
  // Minimal failing input: fetch hangs until aborted, then WebSocket stays CONNECTING past timeout.
  // Tier: unit
  it('recovers from hanging ws-ticket and WebSocket connect timeouts without forcing OAuth refresh', async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const scope = 'cn:u-timeout';
      const threadScope = 'cn:u-timeout:thread';
      const ntStore = new NewThreadDraftStore({
        tabId: 'tab-timeout',
        channelName: 'nt-timeout-test',
        disableIndexedDb: true,
      });
      const tdStore = new ThreadDraftSyncStore({
        tabId: 'tab-timeout',
        channelName: 'td-timeout-test',
      });
      const refreshFlags: boolean[] = [];
      const authProvider = async (opts?: { forceRefresh?: boolean }) => {
        refreshFlags.push(Boolean(opts?.forceRefresh));
        return {
          token: 'tok-timeout',
          region: 'cn' as const,
          accountScope: scope,
        };
      };

      let fetchCall = 0;
      const abortedSignals: boolean[] = [];
      const fetchFn = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        fetchCall += 1;
        if (fetchCall === 1) {
          // First attempt hangs until wsTicketTimeoutMs aborts it.
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => {
                abortedSignals.push(true);
                reject(new DOMException('Aborted', 'AbortError'));
              },
              { once: true },
            );
          });
        }
        return Promise.resolve(
          new Response(JSON.stringify({ ok: true, ticketId: `ticket-${fetchCall}` }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );
      }) as unknown as typeof fetch;

      const createdSockets: Array<{
        ws: DraftCloudWebSocketLike & { readyState: number };
        closedWith: Array<{ code?: number; reason?: string }>;
      }> = [];
      const webSocketFactory = vi.fn((_url: string): DraftCloudWebSocketLike => {
        const closedWith: Array<{ code?: number; reason?: string }> = [];
        const ws: DraftCloudWebSocketLike & { readyState: number } = {
          readyState: 0,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn(),
          close: vi.fn((code?: number, reason?: string) => {
            closedWith.push({ code, reason });
          }),
        };
        createdSockets.push({ ws, closedWith });
        return ws;
      });

      const sock = new DraftCloudSocket({
        clientId: 'client-timeout',
        newThreadStore: ntStore,
        threadStore: tdStore,
        authProvider,
        fetchFn,
        webSocketFactory,
        wsTicketTimeoutMs: 500,
        wsConnectTimeoutMs: 800,
      });
      disposables.push(sock, ntStore, tdStore);

      sock.setSession({ scope, threadScope, region: 'cn', isLeader: true });
      await vi.advanceTimersByTimeAsync(500);
      expect(abortedSignals).toEqual([true]);
      // Ticket timeout must NOT force an OAuth refresh.
      expect(refreshFlags).toEqual([false]);
      expect(createdSockets).toHaveLength(0);

      // Reconnect timer fires at exact 1000ms (zero jitter) and opens socket #1, which hangs in CONNECTING.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(createdSockets).toHaveLength(1);
      expect(refreshFlags).toEqual([false, false]);

      // Connect timeout fires at 800ms, closes socket #1 with 4008, and schedules reconnect without forceRefresh.
      await vi.advanceTimersByTimeAsync(800);
      expect(createdSockets[0]!.closedWith).toEqual([{ code: 4008, reason: 'Connect timeout' }]);

      // Next reconnect fires at exact 2000ms (zero jitter) and opens socket #2 with full connect budget left.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(createdSockets).toHaveLength(2);
      expect(refreshFlags).toEqual([false, false, false]);
      createdSockets[1]!.ws.readyState = 1;
      createdSockets[1]!.ws.onopen?.({});
      expect(sock.isConnected(scope)).toBe(true);
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  // Basis: `CindyAuthClient.refresh()` intentionally runs without an HTTP abort timer so late
  // rotated refresh tokens still persist; `DraftCloudSocket` must bound its own wait on
  // `authProvider` so a stalled refresh cannot permanently wedge `connecting = true`.
  // Coverage gap: Prior tests only mocked an immediate `authProvider` and stalled `/proxy/ws-ticket`.
  // Minimal failing input: first `authProvider()` promise never resolves, second resolves cleanly.
  // Tier: unit
  it('unblocks on stalled authProvider, avoids stacking duplicate lookups, and connects once refresh completes', async () => {
    vi.useFakeTimers();
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const scope = 'cn:u-auth-stall';
      const threadScope = 'cn:u-auth-stall:thread';
      const ntStore = new NewThreadDraftStore({
        tabId: 'tab-auth-stall',
        channelName: 'nt-auth-stall-test',
        disableIndexedDb: true,
      });
      const tdStore = new ThreadDraftSyncStore({
        tabId: 'tab-auth-stall',
        channelName: 'td-auth-stall-test',
      });
      let authCalls = 0;
      let resolveFirstAuth!: (
        val: { token: string; region: 'cn'; accountScope: string } | null,
      ) => void;
      const authProvider = vi.fn(async (opts?: { forceRefresh?: boolean }) => {
        authCalls += 1;
        expect(Boolean(opts?.forceRefresh)).toBe(false);
        if (authCalls === 1) {
          return new Promise<{ token: string; region: 'cn'; accountScope: string } | null>(
            (resolve) => {
              resolveFirstAuth = resolve;
            },
          );
        }
        return {
          token: 'tok-recovered',
          region: 'cn' as const,
          accountScope: scope,
        };
      });
      const fetchFn = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ ok: true, ticketId: 'ticket-recovered' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        ),
      ) as unknown as typeof fetch;
      const createdSockets: Array<DraftCloudWebSocketLike & { readyState: number }> = [];
      const webSocketFactory = vi.fn((_url: string): DraftCloudWebSocketLike => {
        const ws: DraftCloudWebSocketLike & { readyState: number } = {
          readyState: 0,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        createdSockets.push(ws);
        return ws;
      });

      const sock = new DraftCloudSocket({
        clientId: 'client-auth-stall',
        newThreadStore: ntStore,
        threadStore: tdStore,
        authProvider,
        fetchFn,
        webSocketFactory,
        wsAuthTimeoutMs: 600,
      });
      disposables.push(sock, ntStore, tdStore);

      sock.setSession({ scope, threadScope, region: 'cn', isLeader: true });
      await vi.advanceTimersByTimeAsync(600);
      expect(authCalls).toBe(1);
      expect(fetchFn).not.toHaveBeenCalled();

      // Even if online/visibility triggers another connect attempt while the first lookup is still
      // pending, DraftCloudSocket does not invoke authProvider a second time or stack waiters.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(authCalls).toBe(1);
      expect(createdSockets).toHaveLength(0);

      // Once the late first auth lookup resolves, its single completion handler resumes immediately,
      // reads the now-cached token, mints the ticket, and opens the WebSocket cleanly.
      resolveFirstAuth({ token: 'tok-late', region: 'cn', accountScope: scope });
      await vi.advanceTimersByTimeAsync(0);
      expect(authCalls).toBe(2);
      expect(createdSockets).toHaveLength(1);
      createdSockets[0]!.readyState = 1;
      createdSockets[0]!.onopen?.({});
      expect(sock.isConnected(scope)).toBe(true);
    } finally {
      randomSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('replays a persisted offline thread clear when the thread arrives via a split snapshot overflow frame', async () => {
    let serverNow = Date.UTC(2026, 11, 2, 10, 0, 0);
    const cluster = createLiveDoCluster(() => serverNow, { maxSnapshotBytes: 720 });
    const scope = 'cn:u1:';
    const threadScope = 'cn:u1';
    const authProvider = async () => ({ token: 'tok-u1', region: 'cn' as const, accountScope: scope });
    const seedTrans = cluster.createBrowserTransport();

    for (let i = 0; i < 3; i += 1) {
      serverNow += 100;
      const res = await seedTrans.fetchFn('/proxy/drafts/threads?region=cn&clientId=seed-browser', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok-u1' },
        body: JSON.stringify({
          threadId: `t-split-${i}`,
          text: `remote-text-${i}-${'m'.repeat(160)}`,
          attachments: [],
          stashedDrafts: [],
          rev: 1,
          baseServerSeq: 0,
          updatedAt: serverNow,
        }),
      });
      expect(res.status).toBe(200);
    }

    serverNow += 1_000;
    const offlineTd = new ThreadDraftSyncStore({
      tabId: 'tab-offline',
      channelName: 'td-split-offline',
      persistDebounceMs: 0,
      now: () => serverNow,
    });
    offlineTd.updateDraft(threadScope, 't-split-0', { text: '' });
    offlineTd.dispose();

    const reloadedTrans = cluster.createBrowserTransport();
    const reloadedNt = new NewThreadDraftStore({
      tabId: 'tab-reloaded',
      channelName: 'nt-split-reloaded',
      fetchFn: reloadedTrans.fetchFn,
      authProvider,
      now: () => serverNow,
      disableIndexedDb: true,
    });
    const reloadedTd = new ThreadDraftSyncStore({
      tabId: 'tab-reloaded',
      channelName: 'td-split-reloaded',
      persistDebounceMs: 5,
      now: () => serverNow,
    });
    const observedOverflowThreadIds: string[] = [];
    let observedSnapshotTruncated = false;
    const observingWsFactory: typeof reloadedTrans.webSocketFactory = (wsUrl) => {
      const inner = reloadedTrans.webSocketFactory(wsUrl);
      const proxy: DraftCloudWebSocketLike = {
        get readyState() {
          return inner.readyState;
        },
        get onopen() {
          return inner.onopen;
        },
        set onopen(fn) {
          inner.onopen = fn;
        },
        get onclose() {
          return inner.onclose;
        },
        set onclose(fn) {
          inner.onclose = fn;
        },
        get onerror() {
          return inner.onerror;
        },
        set onerror(fn) {
          inner.onerror = fn;
        },
        get onmessage() {
          return inner.onmessage;
        },
        set onmessage(fn) {
          inner.onmessage = (ev) => {
            if (typeof ev.data === 'string' && ev.data.startsWith('{')) {
              const frame = JSON.parse(ev.data) as {
                type?: string;
                senderClientId?: string;
                threadId?: string;
                snapshotTruncated?: boolean;
              };
              if (frame.type === 'thread-updated' && frame.senderClientId === 'snapshot:sync' && frame.threadId) {
                observedOverflowThreadIds.push(frame.threadId);
              }
              if (frame.type === 'snapshot' && frame.snapshotTruncated === true) {
                observedSnapshotTruncated = true;
              }
            }
            fn?.(ev);
          };
        },
        send(data) {
          inner.send(data);
        },
        close(code, reason) {
          inner.close(code, reason);
        },
      };
      return proxy;
    };
    const reloadedSock = new DraftCloudSocket({
      clientId: 'client-reloaded',
      newThreadStore: reloadedNt,
      threadStore: reloadedTd,
      authProvider,
      fetchFn: reloadedTrans.fetchFn,
      webSocketFactory: observingWsFactory,
      threadSendDebounceMs: 5,
      now: () => serverNow,
    });
    disposables.push(reloadedSock, reloadedNt, reloadedTd, cluster);

    reloadedSock.setSession({ scope, threadScope, region: 'cn', isLeader: true });
    await vi.waitFor(async () => {
      const snapRes = await seedTrans.fetchFn('/proxy/drafts/snapshot?region=cn', {
        headers: { authorization: 'Bearer tok-u1' },
      });
      const snap = (await snapRes.json()) as { threads: Record<string, { text: string }> };
      expect(snap.threads['t-split-0']?.text).toBe('');
      expect(snap.threads['t-split-2']?.text).toContain('remote-text-2-');
    });
    expect(observedSnapshotTruncated).toBe(false);
    expect(observedOverflowThreadIds).toContain('t-split-0');
  });

  it('retries truncated thread snapshot hydration honoring Retry-After without overwriting newThread or newer live threads', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.UTC(2026, 11, 2, 11, 0, 0);
      const scope = 'cn:u1:';
      const threadScope = 'cn:u1';
      let snapshotCalls = 0;
      let socket: DraftCloudWebSocketLike | null = null;
      const fetchFn: typeof fetch = async (input) => {
        const url = String(input);
        if (url === '/proxy/ws-ticket') {
          return new Response(JSON.stringify({ ok: true, ticketId: 'abcd1234' }), { status: 200 });
        }
        if (url.startsWith('/proxy/drafts/snapshot')) {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            return new Response('busy', { status: 503, headers: { 'retry-after': '1' } });
          }
          return new Response(
            JSON.stringify({
              serverSeq: 5,
              newThread: {
                schemaVersion: 1,
                incarnationId: 'inc-stale',
                prompt: 'Stale prompt that must not resurrect',
                executorId: '',
                workingDir: '',
                modelSelection: null,
                attachments: [],
                serverRev: 1,
                updatedAt: now + 500,
                cleared: false,
              },
              threads: {
                't-huge-1': {
                  schemaVersion: 1,
                  threadId: 't-huge-1',
                  text: 'Recovered oversized body',
                  attachments: [],
                  stashedDrafts: [],
                  rev: 4,
                  serverSeq: 4,
                  updatedAt: now,
                  fields: {
                    text: { rev: 4, updatedAt: now, senderTabId: 'other' },
                    attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
                    stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
                  },
                },
                't-huge-live': {
                  schemaVersion: 1,
                  threadId: 't-huge-live',
                  text: 'Stale snapshot copy',
                  attachments: [],
                  stashedDrafts: [],
                  rev: 4,
                  serverSeq: 4,
                  updatedAt: now + 500,
                  fields: {
                    text: { rev: 4, updatedAt: now + 500, senderTabId: 'other' },
                    attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
                    stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        return new Response('not found', { status: 404 });
      };
      const nt = new NewThreadDraftStore({
        tabId: 'tab-trunc',
        channelName: 'nt-trunc',
        fetchFn,
        now: () => now,
        disableIndexedDb: true,
      });
      const td = new ThreadDraftSyncStore({
        tabId: 'tab-trunc',
        channelName: 'td-trunc',
        now: () => now,
      });
      const sock = new DraftCloudSocket({
        clientId: 'client-trunc',
        newThreadStore: nt,
        threadStore: td,
        authProvider: async () => ({ token: 'tok-u1', region: 'cn', accountScope: scope }),
        fetchFn,
        webSocketFactory: () => {
          socket = {
            readyState: 1,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            send: vi.fn(),
            close: vi.fn(),
          };
          return socket;
        },
        now: () => now,
      });
      disposables.push(sock, nt, td);

      sock.setSession({ scope, threadScope, region: 'cn', isLeader: true });
      await vi.advanceTimersByTimeAsync(0);
      socket!.onopen?.({});
      socket!.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          serverSeq: 5,
          newThread: {
            schemaVersion: 1,
            incarnationId: 'inc-live',
            prompt: '',
            executorId: '',
            workingDir: '',
            modelSelection: null,
            attachments: [],
            serverRev: 2,
            updatedAt: now,
            cleared: true,
          },
          threads: {},
          overflowThreadUpdatedAt: { 't-huge-1': now, 't-huge-live': now },
          snapshotTruncated: true,
          truncatedThreadIds: ['t-huge-1', 't-huge-live'],
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshotCalls).toBe(1);

      socket!.onmessage?.({
        data: JSON.stringify({
          type: 'thread-updated',
          senderClientId: 'other-client',
          threadId: 't-huge-live',
          serverSeq: 6,
          draft: {
            schemaVersion: 1,
            threadId: 't-huge-live',
            text: 'Newer live update',
            attachments: [],
            stashedDrafts: [],
            rev: 6,
            serverSeq: 6,
            updatedAt: now + 100,
            fields: {
              text: { rev: 6, updatedAt: now + 100, senderTabId: 'other' },
              attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
              stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
            },
          },
        }),
      });

      await vi.advanceTimersByTimeAsync(999);
      expect(snapshotCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(snapshotCalls).toBe(2);
      expect(td.getDraft(threadScope, 't-huge-1').text).toBe('Recovered oversized body');
      expect(td.getDraft(threadScope, 't-huge-live').text).toBe('Newer live update');
      expect(nt.getDraft(scope).cleared).toBe(true);
      expect(nt.getDraft(scope).prompt).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores stale truncated snapshot hydration across same-session reconnect and honors Retry-After above 30s', async () => {
    vi.useFakeTimers();
    try {
      const now = 1_700_000_000_000;
      const scope = 'cn:u-hyd-gen';
      const threadScope = 'cn:u-hyd-gen:';
      let resolveFirstSnapshot!: (res: Response) => void;
      let snapshotCalls = 0;
      const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/proxy/ws-ticket')) {
          return new Response(JSON.stringify({ ok: true, ticketId: `tk-${snapshotCalls}` }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('/proxy/drafts/snapshot')) {
          snapshotCalls += 1;
          if (snapshotCalls === 1) {
            return new Promise<Response>((resolve) => {
              resolveFirstSnapshot = resolve;
            });
          }
          if (snapshotCalls === 2) {
            return new Response(JSON.stringify({ error: 'rate limited' }), {
              status: 429,
              headers: { 'content-type': 'application/json', 'retry-after': '60' },
            });
          }
          return new Response(
            JSON.stringify({
              threads: {
                't-second': {
                  schemaVersion: 1,
                  threadId: 't-second',
                  text: 'Fresh after reconnect',
                  attachments: [],
                  stashedDrafts: [],
                  rev: 9,
                  serverSeq: 9,
                  updatedAt: now + 500,
                  fields: {
                    text: { rev: 9, updatedAt: now + 500, senderTabId: 'other' },
                    attachments: { rev: 0, updatedAt: 0, senderTabId: '' },
                    stashedDrafts: { rev: 0, updatedAt: 0, senderTabId: '' },
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }) as unknown as typeof fetch;

      const sockets: DraftCloudWebSocketLike[] = [];
      const nt = new NewThreadDraftStore({
        tabId: 'tab-hyd-gen',
        channelName: 'nt-hyd-gen',
        fetchFn,
        now: () => now,
        disableIndexedDb: true,
      });
      const td = new ThreadDraftSyncStore({
        tabId: 'tab-hyd-gen',
        channelName: 'td-hyd-gen',
        now: () => now,
      });
      const sock = new DraftCloudSocket({
        clientId: 'client-hyd-gen',
        newThreadStore: nt,
        threadStore: td,
        authProvider: async () => ({ token: 'tok-u1', region: 'cn', accountScope: scope }),
        fetchFn,
        webSocketFactory: () => {
          const s: DraftCloudWebSocketLike = {
            readyState: 1,
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            send: vi.fn(),
            close: vi.fn(),
          };
          sockets.push(s);
          return s;
        },
        heartbeatIntervalMs: 120_000,
        now: () => now,
      });
      disposables.push(sock, nt, td);

      sock.setSession({ scope, threadScope, region: 'cn', isLeader: true });
      await vi.advanceTimersByTimeAsync(0);
      sockets[0]!.onopen?.({});
      sockets[0]!.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          serverSeq: 5,
          newThread: null,
          threads: {},
          overflowThreadUpdatedAt: { 't-first': now },
          snapshotTruncated: true,
          truncatedThreadIds: ['t-first'],
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshotCalls).toBe(1);

      sockets[0]!.onclose?.({ code: 1006, reason: 'drop' });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sockets.length).toBe(2);
      sockets[1]!.onopen?.({});
      sockets[1]!.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          serverSeq: 8,
          newThread: null,
          threads: {},
          overflowThreadUpdatedAt: { 't-second': now + 400 },
          snapshotTruncated: true,
          truncatedThreadIds: ['t-second'],
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(snapshotCalls).toBe(2);

      resolveFirstSnapshot(
        new Response(JSON.stringify({ threads: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
      await vi.advanceTimersByTimeAsync(59_999);
      expect(snapshotCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(snapshotCalls).toBe(3);
      expect(td.getDraft(threadScope, 't-second').text).toBe('Fresh after reconnect');
    } finally {
      vi.useRealTimers();
    }
  });
});
