import {
  DraftSyncHub,
  type DraftSyncDurableObjectState,
  type DraftSyncHubNamespace,
  type DraftSyncWebSocket,
  type DraftsR2Bucket,
} from './index';

interface StoredDraftRow {
  draft_key: string;
  kind: string;
  payload_json: string;
  server_seq: number;
  updated_at: number;
  expires_at: number;
  cleared: number;
}

export class InMemorySqlStorage {
  private readonly meta = new Map<string, string>();
  private readonly drafts = new Map<string, StoredDraftRow>();

  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): { toArray(): T[] } {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q.startsWith('CREATE TABLE') || q.startsWith('CREATE INDEX')) {
      return { toArray: () => [] };
    }
    if (q.startsWith('SELECT value FROM meta WHERE key = ?')) {
      const val = this.meta.get(String(bindings[0]));
      return { toArray: () => (val !== undefined ? ([{ value: val }] as T[]) : []) };
    }
    if (q.startsWith('INSERT INTO meta')) {
      this.meta.set(String(bindings[0]), String(bindings[1]));
      return { toArray: () => [] };
    }
    if (
      q.startsWith(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE draft_key = ?',
      )
    ) {
      const row = this.drafts.get(String(bindings[0]));
      return { toArray: () => (row ? ([{ ...row }] as T[]) : []) };
    }
    if (
      q.startsWith(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE expires_at <= ?',
      )
    ) {
      const cutoff = Number(bindings[0]);
      const rows = [...this.drafts.values()].filter((r) => r.expires_at <= cutoff).map((r) => ({ ...r }));
      return { toArray: () => rows as T[] };
    }
    if (
      q.startsWith(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts ORDER BY updated_at DESC',
      )
    ) {
      const rows = [...this.drafts.values()]
        .sort((a, b) => b.updated_at - a.updated_at)
        .map((r) => ({ ...r }));
      return { toArray: () => rows as T[] };
    }
    if (q.startsWith("SELECT draft_key FROM drafts WHERE kind = 'thread' ORDER BY updated_at DESC LIMIT -1 OFFSET ?")) {
      const offset = Number(bindings[0]);
      const rows = [...this.drafts.values()]
        .filter((r) => r.kind === 'thread')
        .sort((a, b) => b.updated_at - a.updated_at)
        .slice(offset)
        .map((r) => ({ draft_key: r.draft_key }));
      return { toArray: () => rows as T[] };
    }
    if (q.startsWith('SELECT MIN(expires_at) AS next_exp FROM drafts')) {
      const all = [...this.drafts.values()];
      const nextExp = all.length > 0 ? Math.min(...all.map((r) => r.expires_at)) : null;
      return { toArray: () => [{ next_exp: nextExp }] as T[] };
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
    if (
      q.startsWith(
        "INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared) VALUES (?, 'new_thread'",
      )
    ) {
      const [draftKey, payloadJson, serverSeq, updatedAt, expiresAt, clearedBinding] = bindings;
      const key = String(draftKey);
      if (q.includes('DO NOTHING') && this.drafts.has(key)) {
        return { toArray: () => [] };
      }
      const cleared =
        typeof clearedBinding === 'number' ? clearedBinding : q.includes(', 1) ON CONFLICT') ? 1 : 0;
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
    if (
      q.startsWith(
        "INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared) VALUES (?, 'thread'",
      )
    ) {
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
    throw new Error(`Unexpected SQL in test harness: ${q}`);
  }
}

export class FakeDoWebSocket implements DraftSyncWebSocket {
  readonly sent: string[] = [];
  closed = false;
  closeCode?: number;
  closeReason?: string;
  throwOnSend = false;
  private attachment: unknown = null;
  peer: FakeDoWebSocket | null = null;
  onCloseCallback: (() => void) | null = null;

  send(message: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closed || this.throwOnSend) throw new Error('WebSocket closed');
    const text =
      typeof message === 'string'
        ? message
        : new TextDecoder().decode(
            message instanceof ArrayBuffer
              ? new Uint8Array(message)
              : new Uint8Array(message.buffer, message.byteOffset, message.byteLength),
          );
    this.sent.push(text);
  }

  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
    this.onCloseCallback?.();
  }

  serializeAttachment(attachment: unknown): void {
    this.attachment = structuredClone(attachment);
  }

  deserializeAttachment(): unknown {
    return this.attachment ? structuredClone(this.attachment) : null;
  }
}

export function createInMemoryDraftsBucket() {
  const r2Store = new Map<string, Uint8Array>();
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
      const objects: Array<{ key: string; size: number }> = [];
      for (const [k, v] of r2Store.entries()) {
        if (k.startsWith(prefix)) objects.push({ key: k, size: v.byteLength });
      }
      return { objects, truncated: false };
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
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) r2Store.delete(k);
    },
  };
  return { bucket, r2Store };
}

export function createFakeDoHarness(opts?: {
  now?: () => number;
  maxSnapshotBytes?: number;
  bucket?: DraftsR2Bucket;
}) {
  const sql = new InMemorySqlStorage();
  const sockets = new Set<FakeDoWebSocket>();
  const waitUntilPromises: Promise<unknown>[] = [];
  let alarmAt: number | null = null;
  const created = opts?.bucket ? null : createInMemoryDraftsBucket();
  const bucket = opts?.bucket ?? created!.bucket;
  const r2Store = created?.r2Store ?? new Map<string, Uint8Array>();

  const state: DraftSyncDurableObjectState = {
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
    async blockConcurrencyWhile<T>(cb: () => Promise<T>): Promise<T> {
      return cb();
    },
    waitUntil(promise) {
      waitUntilPromises.push(promise);
    },
    acceptWebSocket(ws) {
      const fake = ws as FakeDoWebSocket;
      sockets.add(fake);
      fake.onCloseCallback = () => sockets.delete(fake);
    },
    getWebSockets() {
      return [...sockets];
    },
  };

  const hub = new DraftSyncHub(state, { DRAFTS_BUCKET: bucket }, opts);
  const drainWaitUntil = async () => {
    while (waitUntilPromises.length > 0) {
      const batch = waitUntilPromises.splice(0, waitUntilPromises.length);
      await Promise.all(batch);
    }
  };

  return {
    hub,
    state,
    bucket,
    r2Store,
    sockets,
    getAlarmAt: () => alarmAt,
    setAlarmAt: (value: number | null) => {
      alarmAt = value;
    },
    drainWaitUntil,
  };
}

export function createFakeDoNamespace(
  bucket: DraftsR2Bucket,
  opts?: { now?: () => number; maxSnapshotBytes?: number },
) {
  const hubs = new Map<string, ReturnType<typeof createFakeDoHarness>>();
  const getHarness = (name: string) => {
    let entry = hubs.get(name);
    if (!entry) {
      entry = createFakeDoHarness({ ...opts, bucket });
      hubs.set(name, entry);
    }
    return entry;
  };
  const namespace: DraftSyncHubNamespace = {
    idFromName(name) {
      return name;
    },
    get(id) {
      const harness = getHarness(String(id));
      return {
        fetch: (request) => harness.hub.fetch(request),
      };
    },
  };
  const drainAll = async () => {
    for (const harness of hubs.values()) {
      await harness.drainWaitUntil();
    }
  };
  return { namespace, hubs, getHarness, drainAll };
}
