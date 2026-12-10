import { isValidSafeAccountSegment } from './auth';
import {
  DRAFTS_BLOB_ID_RE,
  DRAFTS_MAX_ATTACHMENTS,
  DRAFTS_MAX_HTTP_BODY_BYTES,
  DRAFTS_MAX_WS_FRAME_BYTES,
  DRAFTS_TTL_MS,
  draftBlobKeyFor,
  legacyR2NewThreadKeyFor,
  normalizeDraftTimestamp,
  parseLegacyR2NewThreadDraft,
  parseNewThreadUpsertInput,
  parseThreadUpsertInput,
  type DraftSyncModelSelection,
  type DraftSyncNewThreadAttachment,
  type DraftSyncNewThreadRecord,
  type DraftSyncSnapshot,
  type DraftSyncStashedDraft,
  type DraftSyncThreadFieldStamp,
  type DraftSyncThreadFieldStamps,
  type DraftSyncThreadRecord,
  type DraftSyncUploadedAttachment,
} from './draftSchema';
import { TEXT_DECODER, TEXT_ENCODER, jsonResponse, readJsonWithByteLimit } from './http';
import { consumeWindowTimestamps } from './rateLimit';
import type { ProxyRegion } from './types';

export type {
  DraftSyncModelSelection,
  DraftSyncNewThreadAttachment,
  DraftSyncNewThreadRecord,
  DraftSyncSnapshot,
  DraftSyncStashedDraft,
  DraftSyncThreadFieldStamp,
  DraftSyncThreadFieldStamps,
  DraftSyncThreadRecord,
  DraftSyncUploadedAttachment,
};

export interface DraftSyncR2Bucket {
  get?(key: string): Promise<{ text(): Promise<string> } | null>;
  head?(key: string): Promise<{ size: number; etag?: string } | null>;
  delete(keys: string | string[]): Promise<unknown>;
}

export interface DraftSyncSqlCursor<T = Record<string, unknown>> {
  toArray(): T[];
}

export interface DraftSyncSqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): DraftSyncSqlCursor<T>;
}

export interface DraftSyncStorage {
  sql: DraftSyncSqlStorage;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DraftSyncWebSocket {
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(attachment: unknown): void;
  deserializeAttachment(): unknown;
}

export interface DraftSyncDurableObjectState {
  storage: DraftSyncStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  acceptWebSocket(ws: DraftSyncWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): DraftSyncWebSocket[];
  setWebSocketAutoResponse?(pair: unknown): void;
}

export interface DraftSyncHubEnv {
  DRAFTS_BUCKET?: DraftSyncR2Bucket;
}

interface SocketAttachment {
  clientId: string;
  connectedAt: number;
  authExpiresAt: number;
  region: ProxyRegion;
  safeAccount: string;
  supportsSplitSnapshot?: boolean;
}

interface DraftRow {
  draft_key: string;
  kind: string;
  payload_json: string;
  server_seq: number;
  updated_at: number;
  expires_at: number;
  cleared: number;
}

interface PurgeResult {
  removedCount: number;
  expiredBlobs: string[];
}

const NEW_THREAD_KEY = '__new_thread__';
const THREAD_KEY_PREFIX = 'thread:';
const SNAPSHOT_SENDER_CLIENT_ID = 'snapshot:sync';
const DEFAULT_SOCKET_AUTH_TTL_MS = 60 * 60 * 1000;
const MAX_THREAD_DRAFTS = 50;
const MAX_CONCURRENT_SOCKETS = 16;
const DEFAULT_MAX_OUTBOUND_WS_SNAPSHOT_BYTES = 512 * 1024;
const WS_RATE_WINDOW_MS = 10_000;
const WS_RATE_MAX_MESSAGES = 120;
const OVERFLOW_UPDATED_AT_PREFIX = ',"overflowThreadUpdatedAt":{';
const OVERFLOW_UPDATED_AT_PREFIX_BYTES = utf8ByteLength(OVERFLOW_UPDATED_AT_PREFIX);
const SNAPSHOT_TRUNCATED_PREFIX = ',"snapshotTruncated":true,"truncatedThreadIds":';
const SNAPSHOT_TRUNCATED_PREFIX_BYTES = utf8ByteLength(SNAPSHOT_TRUNCATED_PREFIX);

function commaSeparatedBytes(totalItemBytes: number, count: number): number {
  return count > 0 ? totalItemBytes + (count - 1) : 0;
}

function shouldTakeThreadField(
  incoming: DraftSyncThreadFieldStamp,
  existing: DraftSyncThreadFieldStamp,
  senderCaughtUp: boolean,
): boolean {
  if (incoming.updatedAt === 0 && incoming.rev === 0) return false;
  if (existing.updatedAt === 0 && existing.rev === 0) return true;
  if (senderCaughtUp) {
    if (incoming.rev > existing.rev) return true;
    if (incoming.updatedAt > existing.updatedAt) return true;
    if (incoming.rev === existing.rev && incoming.updatedAt === existing.updatedAt) {
      return incoming.senderTabId > existing.senderTabId;
    }
    return false;
  }
  if (incoming.updatedAt !== existing.updatedAt) return incoming.updatedAt > existing.updatedAt;
  if (incoming.rev !== existing.rev) return incoming.rev > existing.rev;
  return incoming.senderTabId > existing.senderTabId;
}

function isEmptyThreadRecord(rec: Pick<DraftSyncThreadRecord, 'text' | 'attachments' | 'stashedDrafts'>): boolean {
  return !rec.text && rec.attachments.length === 0 && rec.stashedDrafts.length === 0;
}

function closeSocketQuietly(ws: DraftSyncWebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    return;
  }
}

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).byteLength;
}

function parseInternalRegion(raw: unknown): ProxyRegion | null {
  return raw === 'cn' || raw === 'global' ? raw : null;
}

function parseInternalSafeAccount(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return isValidSafeAccountSegment(trimmed) ? trimmed : null;
}

const CLIENT_ID_RE = /^[A-Za-z0-9._-]{4,64}$/;

export class DraftSyncHub {
  private readonly ctx: DraftSyncDurableObjectState;
  private readonly env: DraftSyncHubEnv;
  private readonly nowFn: () => number;
  private readonly maxSnapshotBytes: number;
  private readonly socketRateWindows = new WeakMap<DraftSyncWebSocket, number[]>();
  private legacyImportPromise: Promise<boolean> | null = null;

  constructor(
    ctx: DraftSyncDurableObjectState,
    env: DraftSyncHubEnv,
    opts?: { now?: () => number; maxSnapshotBytes?: number },
  ) {
    this.ctx = ctx;
    this.env = env;
    this.nowFn = opts?.now ?? (() => Date.now());
    this.maxSnapshotBytes = opts?.maxSnapshotBytes ?? DEFAULT_MAX_OUTBOUND_WS_SNAPSHOT_BYTES;
    this.ctx.blockConcurrencyWhile(async () => {
      this.initSchema();
    });
  }

  private initSchema(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drafts (
        draft_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        server_seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        cleared INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_drafts_kind_updated ON drafts(kind, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_drafts_expires ON drafts(expires_at ASC);
    `);
  }

  private getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.ctx.storage.sql.exec(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  private persistIdentity(region: ProxyRegion, safeAccount: string): void {
    if (this.getMeta('region') !== region) this.setMeta('region', region);
    if (this.getMeta('safe_account') !== safeAccount) this.setMeta('safe_account', safeAccount);
  }

  private getServerSeq(): number {
    const raw = this.getMeta('server_seq');
    const parsed = raw ? Number(raw) : 0;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  private nextServerSeq(): number {
    const next = this.getServerSeq() + 1;
    this.setMeta('server_seq', String(next));
    return next;
  }

  private getOrCreateIncarnationId(): string {
    const existing = this.getMeta('incarnation_id');
    if (existing) return existing;
    const created = crypto.randomUUID();
    this.setMeta('incarnation_id', created);
    return created;
  }

  private readDraftRow(draftKey: string): DraftRow | null {
    const rows = this.ctx.storage.sql
      .exec<DraftRow>(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE draft_key = ?',
        draftKey,
      )
      .toArray();
    return rows[0] ?? null;
  }

  private parseNewThreadRow(row: DraftRow | null): DraftSyncNewThreadRecord | null {
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as DraftSyncNewThreadRecord;
      if (parsed && parsed.schemaVersion === 1) return parsed;
    } catch {
      return null;
    }
    return null;
  }

  private parseThreadRow(row: DraftRow | null): DraftSyncThreadRecord | null {
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as DraftSyncThreadRecord;
      if (parsed && parsed.schemaVersion === 1 && typeof parsed.threadId === 'string') return parsed;
    } catch {
      return null;
    }
    return null;
  }

  private purgeExpiredSync(nowMs: number): PurgeResult {
    const expired = this.ctx.storage.sql
      .exec<DraftRow>(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE expires_at <= ?',
        nowMs,
      )
      .toArray();
    if (expired.length === 0) return { removedCount: 0, expiredBlobs: [] };

    const blobIdsToDelete = new Set<string>();
    let expiredNewThread = false;
    for (const row of expired) {
      if (row.kind === 'new_thread') {
        expiredNewThread = true;
        const parsed = this.parseNewThreadRow(row);
        if (parsed) {
          for (const att of parsed.attachments) blobIdsToDelete.add(att.blobId);
        }
      }
    }
    this.ctx.storage.sql.exec('DELETE FROM drafts WHERE expires_at <= ?', nowMs);
    if (expiredNewThread) {
      this.setMeta('incarnation_id', crypto.randomUUID());
    }
    return { removedCount: expired.length, expiredBlobs: [...blobIdsToDelete] };
  }

  private flushExpiredCleanup(purged: PurgeResult, regionHint?: string, accountHint?: string): void {
    if (purged.expiredBlobs.length > 0) {
      this.scheduleR2BlobCleanup(purged.expiredBlobs, regionHint, accountHint);
    }
    if (purged.removedCount > 0) {
      this.scheduleNextAlarm();
    }
  }

  private scheduleNextAlarm(): void {
    const rows = this.ctx.storage.sql
      .exec<{ next_exp: number | null }>('SELECT MIN(expires_at) AS next_exp FROM drafts')
      .toArray();
    const nextExp = rows[0]?.next_exp;
    this.ctx.waitUntil(
      (async () => {
        try {
          if (typeof nextExp === 'number' && Number.isFinite(nextExp) && nextExp > 0) {
            const currentAlarm = await this.ctx.storage.getAlarm();
            if (currentAlarm === null || Math.abs(currentAlarm - nextExp) > 60_000) {
              await this.ctx.storage.setAlarm(nextExp);
            }
          } else {
            await this.ctx.storage.deleteAlarm();
          }
        } catch {
          return;
        }
      })(),
    );
  }

  private scheduleR2BlobCleanup(blobIds: readonly string[], regionHint?: string, accountHint?: string): void {
    if (!this.env.DRAFTS_BUCKET || blobIds.length === 0) return;
    const region = regionHint ?? this.getMeta('region');
    const safeAccount = accountHint ?? this.getMeta('safe_account');
    if (!region || !safeAccount) return;

    const candidateIds = [...new Set(blobIds.filter((id) => DRAFTS_BLOB_ID_RE.test(id)))];
    if (candidateIds.length === 0) return;

    this.ctx.waitUntil(
      (async () => {
        const liveRow = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));
        const liveIds = new Set(liveRow && !liveRow.cleared ? liveRow.attachments.map((att) => att.blobId) : []);
        const keys = candidateIds
          .filter((id) => !liveIds.has(id))
          .map((id) => draftBlobKeyFor(region, safeAccount, id));
        if (keys.length > 0) {
          await this.env.DRAFTS_BUCKET!.delete(keys).catch(() => undefined);
        }
      })(),
    );
  }

  private async ensureLegacyR2Imported(
    region: ProxyRegion,
    safeAccount: string,
    nowMs: number,
  ): Promise<boolean> {
    if (this.getMeta('legacy_r2_imported') === '1') return true;
    if (!this.env.DRAFTS_BUCKET?.get) {
      this.setMeta('legacy_r2_imported', '1');
      return true;
    }
    if (this.readDraftRow(NEW_THREAD_KEY)) {
      this.setMeta('legacy_r2_imported', '1');
      return true;
    }
    if (this.legacyImportPromise) {
      return this.legacyImportPromise;
    }
    const task = (async (): Promise<boolean> => {
      try {
        const obj = await this.env.DRAFTS_BUCKET!.get!(legacyR2NewThreadKeyFor(region, safeAccount));
        if (this.getMeta('legacy_r2_imported') === '1' || this.readDraftRow(NEW_THREAD_KEY)) {
          this.setMeta('legacy_r2_imported', '1');
          return true;
        }
        if (obj) {
          const text = await obj.text();
          let parsed: DraftSyncNewThreadRecord | null = null;
          try {
            parsed = parseLegacyR2NewThreadDraft(JSON.parse(text));
          } catch {
            parsed = null;
          }
          if (parsed) {
            const effectiveUpdatedAt = parsed.updatedAt > 0 ? parsed.updatedAt : nowMs;
            const expiresAt = effectiveUpdatedAt + DRAFTS_TTL_MS;
            if (expiresAt <= nowMs) {
              if (parsed.attachments.length > 0) {
                this.scheduleR2BlobCleanup(
                  parsed.attachments.map((att) => att.blobId),
                  region,
                  safeAccount,
                );
              }
            } else {
              const incarnationId = parsed.incarnationId ?? this.getOrCreateIncarnationId();
              this.setMeta('incarnation_id', incarnationId);
              const serverSeq = this.nextServerSeq();
              const migrated: DraftSyncNewThreadRecord = {
                ...parsed,
                incarnationId,
              };
              this.ctx.storage.sql.exec(
                `INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared)
                 VALUES (?, 'new_thread', ?, ?, ?, ?, ?)
                 ON CONFLICT(draft_key) DO NOTHING`,
                NEW_THREAD_KEY,
                JSON.stringify(migrated),
                serverSeq,
                migrated.updatedAt,
                expiresAt,
                migrated.cleared ? 1 : 0,
              );
              this.scheduleNextAlarm();
            }
          }
        }
        this.setMeta('legacy_r2_imported', '1');
        return true;
      } catch {
        return false;
      }
    })();
    this.legacyImportPromise = task;
    try {
      return await task;
    } finally {
      if (this.legacyImportPromise === task) {
        this.legacyImportPromise = null;
      }
    }
  }

  private readNewThreadOnly(
    nowMs: number,
    regionHint?: string,
    accountHint?: string,
  ): DraftSyncNewThreadRecord | null {
    const row = this.readDraftRow(NEW_THREAD_KEY);
    if (!row) return null;
    if (row.expires_at <= nowMs) {
      const expired = this.parseNewThreadRow(row);
      this.ctx.storage.sql.exec('DELETE FROM drafts WHERE draft_key = ?', NEW_THREAD_KEY);
      this.setMeta('incarnation_id', crypto.randomUUID());
      if (expired?.attachments.length) {
        this.scheduleR2BlobCleanup(
          expired.attachments.map((att) => att.blobId),
          regionHint,
          accountHint,
        );
      }
      this.scheduleNextAlarm();
      return null;
    }
    return this.parseNewThreadRow(row);
  }

  private isSocketAuthExpired(ws: DraftSyncWebSocket, nowMs: number): boolean {
    const att = ws.deserializeAttachment() as Partial<SocketAttachment> | null;
    const exp = att?.authExpiresAt;
    return typeof exp === 'number' && Number.isFinite(exp) && exp <= nowMs;
  }

  private buildSnapshot(nowMs: number): DraftSyncSnapshot {
    this.flushExpiredCleanup(this.purgeExpiredSync(nowMs));

    const rows = this.ctx.storage.sql
      .exec<DraftRow>(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts ORDER BY updated_at DESC',
      )
      .toArray();
    let newThread: DraftSyncNewThreadRecord | null = null;
    const threads: Record<string, DraftSyncThreadRecord> = {};
    let threadCount = 0;

    for (const row of rows) {
      if (row.draft_key === NEW_THREAD_KEY && row.kind === 'new_thread') {
        newThread = this.parseNewThreadRow(row);
      } else if (row.kind === 'thread' && threadCount < MAX_THREAD_DRAFTS) {
        const parsed = this.parseThreadRow(row);
        if (parsed) {
          threads[parsed.threadId] = parsed;
          threadCount += 1;
        }
      }
    }

    return {
      serverSeq: this.getServerSeq(),
      newThread,
      threads,
    };
  }

  private pruneOldThreads(): void {
    const rows = this.ctx.storage.sql
      .exec<{ draft_key: string }>(
        "SELECT draft_key FROM drafts WHERE kind = 'thread' ORDER BY updated_at DESC LIMIT -1 OFFSET ?",
        MAX_THREAD_DRAFTS,
      )
      .toArray();
    for (const row of rows) {
      this.ctx.storage.sql.exec('DELETE FROM drafts WHERE draft_key = ?', row.draft_key);
    }
  }

  private sendRaw(ws: DraftSyncWebSocket, encoded: string): boolean {
    try {
      ws.send(encoded);
      return true;
    } catch {
      closeSocketQuietly(ws, 1011, 'Send failed');
      return false;
    }
  }

  private sendJson(ws: DraftSyncWebSocket, payload: unknown): boolean {
    return this.sendRaw(ws, JSON.stringify(payload));
  }

  private buildSplitSnapshotFrames(snapshot: DraftSyncSnapshot): string[] | null {
    const baseHeadJson = JSON.stringify({
      type: 'snapshot',
      serverSeq: snapshot.serverSeq,
      newThread: snapshot.newThread,
      threads: {},
    });
    const basePrefix = baseHeadJson.slice(0, -3);
    const baseBytes = utf8ByteLength(baseHeadJson);

    const prepared = Object.entries(snapshot.threads).map(([threadId, thread]) => {
      const keyJson = JSON.stringify(threadId);
      const draftJson = JSON.stringify(thread);
      const threadEntryJson = `${keyJson}:${draftJson}`;
      const metaEntryJson = `${keyJson}:${thread.updatedAt}`;
      const overflowFrame = `{"type":"thread-updated","senderClientId":"${SNAPSHOT_SENDER_CLIENT_ID}","threadId":${keyJson},"serverSeq":${thread.serverSeq},"draft":${draftJson}}`;
      return {
        threadId,
        keyJson,
        threadEntryJson,
        threadEntryBytes: utf8ByteLength(threadEntryJson),
        metaEntryJson,
        metaEntryBytes: utf8ByteLength(metaEntryJson),
        overflowFrame,
        fitsOverflowFrame: utf8ByteLength(overflowFrame) <= this.maxSnapshotBytes,
      };
    });

    const truncatedIds: string[] = [];
    let overflowCount = 0;
    let overflowMetaBytesSum = 0;
    for (const item of prepared) {
      overflowCount += 1;
      overflowMetaBytesSum += item.metaEntryBytes;
      if (!item.fitsOverflowFrame) {
        truncatedIds.push(item.keyJson);
      }
    }
    const truncatedSuffix =
      truncatedIds.length > 0 ? `${SNAPSHOT_TRUNCATED_PREFIX}[${truncatedIds.join(',')}]` : '';
    const truncatedSuffixBytes =
      truncatedIds.length > 0 ? SNAPSHOT_TRUNCATED_PREFIX_BYTES + utf8ByteLength(`[${truncatedIds.join(',')}]`) : 0;

    const headEntryParts: string[] = [];
    const overflowMetaParts: string[] = [];
    const frames: string[] = [];
    let headCount = 0;
    let headEntriesBytesSum = 0;

    for (const item of prepared) {
      if (!item.fitsOverflowFrame) {
        overflowMetaParts.push(item.metaEntryJson);
        continue;
      }
      const nextHeadCount = headCount + 1;
      const nextHeadBytesSum = headEntriesBytesSum + item.threadEntryBytes;
      const nextOverflowCount = overflowCount - 1;
      const nextOverflowMetaBytesSum = overflowMetaBytesSum - item.metaEntryBytes;
      const nextOverflowSectionBytes =
        nextOverflowCount > 0
          ? OVERFLOW_UPDATED_AT_PREFIX_BYTES + commaSeparatedBytes(nextOverflowMetaBytesSum, nextOverflowCount) + 1
          : 0;
      const candidateBytes =
        baseBytes +
        commaSeparatedBytes(nextHeadBytesSum, nextHeadCount) +
        nextOverflowSectionBytes +
        truncatedSuffixBytes;
      if (candidateBytes <= this.maxSnapshotBytes) {
        headCount = nextHeadCount;
        headEntriesBytesSum = nextHeadBytesSum;
        overflowCount = nextOverflowCount;
        overflowMetaBytesSum = nextOverflowMetaBytesSum;
        headEntryParts.push(item.threadEntryJson);
      } else {
        overflowMetaParts.push(item.metaEntryJson);
        frames.push(item.overflowFrame);
      }
    }

    const overflowSection =
      overflowMetaParts.length > 0 ? `${OVERFLOW_UPDATED_AT_PREFIX}${overflowMetaParts.join(',')}}` : '';
    const headFrame = `${basePrefix}{${headEntryParts.join(',')}}${overflowSection}${truncatedSuffix}}`;
    if (utf8ByteLength(headFrame) > this.maxSnapshotBytes) {
      return null;
    }
    frames.push(headFrame);
    return frames;
  }

  private sendSnapshot(
    ws: DraftSyncWebSocket,
    snapshot: DraftSyncSnapshot,
    supportsSplitSnapshot: boolean,
  ): boolean {
    const fullEncoded = JSON.stringify({ type: 'snapshot', ...snapshot });
    if (!supportsSplitSnapshot || utf8ByteLength(fullEncoded) <= this.maxSnapshotBytes) {
      return this.sendRaw(ws, fullEncoded);
    }
    const frames = this.buildSplitSnapshotFrames(snapshot);
    if (!frames) {
      closeSocketQuietly(ws, 1011, 'Snapshot exceeds frame limit');
      return false;
    }
    for (const frame of frames) {
      if (!this.sendRaw(ws, frame)) return false;
    }
    return true;
  }

  private broadcast(payload: unknown, excludeWs?: DraftSyncWebSocket): void {
    const encoded = JSON.stringify(payload);
    const nowMs = this.nowFn();
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      if (this.isSocketAuthExpired(ws, nowMs)) {
        closeSocketQuietly(ws, 4401, 'Auth expired');
        continue;
      }
      this.sendRaw(ws, encoded);
    }
  }

  private checkSocketRateLimit(ws: DraftSyncWebSocket, nowMs: number): boolean {
    const outcome = consumeWindowTimestamps(
      this.socketRateWindows.get(ws),
      WS_RATE_MAX_MESSAGES,
      WS_RATE_WINDOW_MS,
      nowMs,
    );
    this.socketRateWindows.set(ws, outcome.timestamps);
    return outcome.allowed;
  }

  private async upsertNewThread(
    rawInput: unknown,
    senderClientId: string,
    opts: { region: ProxyRegion; safeAccount: string; excludeWs?: DraftSyncWebSocket },
  ): Promise<
    | { ok: true; draft: DraftSyncNewThreadRecord; serverSeq: number }
    | { ok: false; status: number; error: string; draft?: DraftSyncNewThreadRecord | null }
  > {
    const input = parseNewThreadUpsertInput(rawInput, this.nowFn());
    if (!input) {
      return { ok: false, status: 400, error: 'Invalid draft payload schema' };
    }

    if (this.env.DRAFTS_BUCKET?.head && input.attachments.some((att) => att.cloudStored)) {
      await Promise.all(
        input.attachments.map(async (att) => {
          if (!att.cloudStored) return;
          try {
            const head = await this.env.DRAFTS_BUCKET!.head!(
              draftBlobKeyFor(opts.region, opts.safeAccount, att.blobId),
            );
            if (!head) {
              att.cloudStored = false;
            }
          } catch {
            return;
          }
        }),
      );
    }

    const nowMs = this.nowFn();
    const purged = this.purgeExpiredSync(nowMs);
    const existing = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));
    const currentRev = existing?.serverRev ?? 0;

    if (!input.force && input.expectedServerRev !== undefined && input.expectedServerRev !== currentRev) {
      this.flushExpiredCleanup(purged, opts.region, opts.safeAccount);
      return { ok: false, status: 409, error: 'Draft conflict', draft: existing };
    }

    const serverSeq = this.nextServerSeq();
    const incarnationId = existing?.incarnationId ?? this.getOrCreateIncarnationId();
    const preservedPermissionMode = input.hasPermissionMode
      ? input.permissionMode
      : existing &&
          !existing.cleared &&
          existing.executorId === input.executorId &&
          existing.workingDir === input.workingDir
        ? existing.permissionMode
        : undefined;
    const stored: DraftSyncNewThreadRecord = {
      schemaVersion: 1,
      incarnationId,
      prompt: input.prompt,
      executorId: input.executorId,
      workingDir: input.workingDir,
      modelSelection: input.modelSelection,
      ...(preservedPermissionMode ? { permissionMode: preservedPermissionMode } : {}),
      attachments: input.attachments,
      serverRev: currentRev + 1,
      updatedAt: Math.max(existing?.updatedAt ?? 0, input.updatedAt),
      cleared: false,
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared)
       VALUES (?, 'new_thread', ?, ?, ?, ?, 0)
       ON CONFLICT(draft_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         server_seq = excluded.server_seq,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at,
         cleared = excluded.cleared`,
      NEW_THREAD_KEY,
      JSON.stringify(stored),
      serverSeq,
      stored.updatedAt,
      nowMs + DRAFTS_TTL_MS,
    );

    const nextBlobIds = new Set(stored.attachments.map((att) => att.blobId));
    const removedBlobs = [...purged.expiredBlobs];
    if (existing?.attachments.length) {
      for (const att of existing.attachments) {
        if (!nextBlobIds.has(att.blobId)) removedBlobs.push(att.blobId);
      }
    }
    if (removedBlobs.length > 0) {
      this.scheduleR2BlobCleanup(removedBlobs, opts.region, opts.safeAccount);
    }
    this.scheduleNextAlarm();

    this.broadcast(
      {
        type: 'new-thread-updated',
        senderClientId,
        serverSeq,
        draft: stored,
      },
      opts.excludeWs,
    );

    return { ok: true, draft: stored, serverSeq };
  }

  private clearNewThread(opts: {
    expectedServerRev?: number;
    updatedAt?: number;
    extraBlobIds?: readonly string[];
    senderClientId: string;
    region: ProxyRegion;
    safeAccount: string;
    excludeWs?: DraftSyncWebSocket;
  }):
    | { ok: true; draft: DraftSyncNewThreadRecord; serverSeq: number }
    | { ok: false; status: number; error: string; draft?: DraftSyncNewThreadRecord | null } {
    const nowMs = this.nowFn();
    const purged = this.purgeExpiredSync(nowMs);
    const existing = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));

    if (
      opts.expectedServerRev !== undefined &&
      existing &&
      !existing.cleared &&
      existing.serverRev !== opts.expectedServerRev
    ) {
      this.flushExpiredCleanup(purged, opts.region, opts.safeAccount);
      return { ok: false, status: 409, error: 'Draft conflict', draft: existing };
    }

    const blobsToDelete = new Set<string>(purged.expiredBlobs);
    if (existing?.attachments.length) {
      for (const att of existing.attachments) blobsToDelete.add(att.blobId);
    }
    if (opts.extraBlobIds) {
      for (const rawId of opts.extraBlobIds.slice(0, DRAFTS_MAX_ATTACHMENTS)) {
        const trimmed = rawId.trim();
        if (DRAFTS_BLOB_ID_RE.test(trimmed)) blobsToDelete.add(trimmed);
      }
    }

    if (existing?.cleared && blobsToDelete.size === 0) {
      this.flushExpiredCleanup(purged, opts.region, opts.safeAccount);
      return { ok: true, draft: existing, serverSeq: this.getServerSeq() };
    }

    const serverSeq = this.nextServerSeq();
    const incarnationId = existing?.incarnationId ?? this.getOrCreateIncarnationId();
    const tombstone: DraftSyncNewThreadRecord = {
      schemaVersion: 1,
      incarnationId,
      prompt: '',
      executorId: '',
      workingDir: '',
      modelSelection: null,
      attachments: [],
      serverRev: (existing?.serverRev ?? 0) + 1,
      updatedAt: normalizeDraftTimestamp(opts.updatedAt, nowMs),
      cleared: true,
    };

    this.ctx.storage.sql.exec(
      `INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared)
       VALUES (?, 'new_thread', ?, ?, ?, ?, 1)
       ON CONFLICT(draft_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         server_seq = excluded.server_seq,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at,
         cleared = excluded.cleared`,
      NEW_THREAD_KEY,
      JSON.stringify(tombstone),
      serverSeq,
      tombstone.updatedAt,
      nowMs + DRAFTS_TTL_MS,
    );

    if (blobsToDelete.size > 0) {
      this.scheduleR2BlobCleanup([...blobsToDelete], opts.region, opts.safeAccount);
    }
    this.scheduleNextAlarm();

    this.broadcast(
      {
        type: 'new-thread-updated',
        senderClientId: opts.senderClientId,
        serverSeq,
        draft: tombstone,
      },
      opts.excludeWs,
    );

    return { ok: true, draft: tombstone, serverSeq };
  }

  private upsertThreadDraft(
    rawInput: unknown,
    threadIdHint: string | undefined,
    senderClientId: string,
    opts: { excludeWs?: DraftSyncWebSocket },
  ):
    | { ok: true; draft: DraftSyncThreadRecord; serverSeq: number; changed: boolean }
    | { ok: false; status: number; error: string } {
    const nowMs = this.nowFn();
    const input = parseThreadUpsertInput(rawInput, threadIdHint, senderClientId, nowMs);
    if (!input) {
      return { ok: false, status: 400, error: 'Invalid thread draft payload' };
    }

    const purged = this.purgeExpiredSync(nowMs);
    const draftKey = `${THREAD_KEY_PREFIX}${input.threadId}`;
    const existing = this.parseThreadRow(this.readDraftRow(draftKey));

    let merged: DraftSyncThreadRecord;
    if (!existing) {
      const serverSeq = this.nextServerSeq();
      const bumpStamp = (stamp: DraftSyncThreadFieldStamp): DraftSyncThreadFieldStamp =>
        stamp.rev === 0 && stamp.updatedAt === 0
          ? { rev: 0, updatedAt: 0, senderTabId: '' }
          : { ...stamp, rev: Math.max(stamp.rev, serverSeq) };
      merged = {
        schemaVersion: 1,
        threadId: input.threadId,
        text: input.text,
        attachments: input.attachments,
        stashedDrafts: input.stashedDrafts,
        rev: Math.max(input.rev, serverSeq),
        serverSeq,
        updatedAt: input.updatedAt,
        fields: {
          text: bumpStamp(input.fields.text),
          attachments: bumpStamp(input.fields.attachments),
          stashedDrafts: bumpStamp(input.fields.stashedDrafts),
        },
      };
    } else {
      const senderCaughtUp = input.baseServerSeq >= existing.serverSeq;
      const takeText = shouldTakeThreadField(input.fields.text, existing.fields.text, senderCaughtUp);
      const takeAttachments = shouldTakeThreadField(
        input.fields.attachments,
        existing.fields.attachments,
        senderCaughtUp,
      );
      const takeStashed = shouldTakeThreadField(
        input.fields.stashedDrafts,
        existing.fields.stashedDrafts,
        senderCaughtUp,
      );

      if (!takeText && !takeAttachments && !takeStashed) {
        this.flushExpiredCleanup(purged);
        return { ok: true, draft: existing, serverSeq: existing.serverSeq, changed: false };
      }

      const serverSeq = this.nextServerSeq();
      const nextRev = Math.max(existing.rev, input.rev, serverSeq);
      const mergeTakenStamp = (
        inc: DraftSyncThreadFieldStamp,
        cur: DraftSyncThreadFieldStamp,
      ): DraftSyncThreadFieldStamp => ({
        ...inc,
        rev: Math.max(inc.rev, cur.rev + 1, serverSeq),
        updatedAt: Math.max(cur.updatedAt, inc.updatedAt),
      });
      merged = {
        schemaVersion: 1,
        threadId: input.threadId,
        text: takeText ? input.text : existing.text,
        attachments: takeAttachments ? input.attachments : existing.attachments,
        stashedDrafts: takeStashed ? input.stashedDrafts : existing.stashedDrafts,
        rev: nextRev,
        serverSeq,
        updatedAt: Math.max(existing.updatedAt, input.updatedAt),
        fields: {
          text: takeText ? mergeTakenStamp(input.fields.text, existing.fields.text) : existing.fields.text,
          attachments: takeAttachments
            ? mergeTakenStamp(input.fields.attachments, existing.fields.attachments)
            : existing.fields.attachments,
          stashedDrafts: takeStashed
            ? mergeTakenStamp(input.fields.stashedDrafts, existing.fields.stashedDrafts)
            : existing.fields.stashedDrafts,
        },
      };
    }

    const clearedFlag = isEmptyThreadRecord(merged) ? 1 : 0;
    this.ctx.storage.sql.exec(
      `INSERT INTO drafts (draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared)
       VALUES (?, 'thread', ?, ?, ?, ?, ?)
       ON CONFLICT(draft_key) DO UPDATE SET
         payload_json = excluded.payload_json,
         server_seq = excluded.server_seq,
         updated_at = excluded.updated_at,
         expires_at = excluded.expires_at,
         cleared = excluded.cleared`,
      draftKey,
      JSON.stringify(merged),
      merged.serverSeq,
      nowMs,
      nowMs + DRAFTS_TTL_MS,
      clearedFlag,
    );

    if (purged.expiredBlobs.length > 0) {
      this.scheduleR2BlobCleanup(purged.expiredBlobs);
    }
    this.pruneOldThreads();
    this.scheduleNextAlarm();

    this.broadcast(
      {
        type: 'thread-updated',
        senderClientId,
        threadId: merged.threadId,
        serverSeq: merged.serverSeq,
        draft: merged,
      },
      opts.excludeWs,
    );

    return { ok: true, draft: merged, serverSeq: merged.serverSeq, changed: true };
  }

  private evictExcessSockets(): void {
    const existingSockets = this.ctx.getWebSockets();
    if (existingSockets.length < MAX_CONCURRENT_SOCKETS) return;
    const sorted = [...existingSockets].sort((a, b) => {
      const attA = (a.deserializeAttachment() as Partial<SocketAttachment> | null)?.connectedAt ?? 0;
      const attB = (b.deserializeAttachment() as Partial<SocketAttachment> | null)?.connectedAt ?? 0;
      return attA - attB;
    });
    const toEvict = sorted.slice(0, existingSockets.length - MAX_CONCURRENT_SOCKETS + 1);
    for (const oldWs of toEvict) {
      closeSocketQuietly(oldWs, 4000, 'Connection limit reached');
    }
  }

  async fetch(request: Request): Promise<Response> {
    const region = parseInternalRegion(request.headers.get('x-nara-region'));
    const safeAccount = parseInternalSafeAccount(request.headers.get('x-nara-account'));
    if (!region || !safeAccount) {
      return jsonResponse(400, { error: 'Missing or invalid internal draft identity headers' });
    }
    const url = new URL(request.url);
    const rawClientId = request.headers.get('x-nara-client-id')?.trim() || '';
    const clientId = CLIENT_ID_RE.test(rawClientId) ? rawClientId : crypto.randomUUID().slice(0, 24);
    this.persistIdentity(region, safeAccount);

    if (url.pathname === '/ws') {
      if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse(426, { error: 'WebSocket upgrade required' });
      }
      const nowMs = this.nowFn();
      const rawAuthExp = request.headers.get('x-nara-auth-exp');
      const parsedAuthExp = rawAuthExp ? Number(rawAuthExp) : NaN;
      const authExpiresAt =
        Number.isFinite(parsedAuthExp) && parsedAuthExp > 0
          ? Math.floor(parsedAuthExp)
          : nowMs + DEFAULT_SOCKET_AUTH_TTL_MS;
      if (authExpiresAt <= nowMs) {
        return jsonResponse(401, { error: 'Expired account token' });
      }
      if (!(await this.ensureLegacyR2Imported(region, safeAccount, nowMs))) {
        return jsonResponse(503, { error: 'Draft storage temporarily unavailable' });
      }

      const WebSocketPairCtor = (
        globalThis as unknown as {
          WebSocketPair: new () => { 0: DraftSyncWebSocket; 1: DraftSyncWebSocket };
        }
      ).WebSocketPair;
      const pair = new WebSocketPairCtor();
      const client = pair[0];
      const server = pair[1];

      this.evictExcessSockets();

      const supportsSplitSnapshot = request.headers.get('x-nara-snapshot-version') === '2';
      const attachment: SocketAttachment = {
        clientId,
        connectedAt: this.nowFn(),
        authExpiresAt,
        region,
        safeAccount,
        supportsSplitSnapshot,
      };
      this.ctx.acceptWebSocket(server, [clientId]);
      server.serializeAttachment(attachment);

      const PairCtor = (
        globalThis as unknown as {
          WebSocketRequestResponsePair?: new (req: string, res: string) => unknown;
        }
      ).WebSocketRequestResponsePair;
      if (typeof this.ctx.setWebSocketAutoResponse === 'function' && typeof PairCtor === 'function') {
        this.ctx.setWebSocketAutoResponse(new PairCtor('ping', 'pong'));
      }

      const snapshot = this.buildSnapshot(this.nowFn());
      if (!this.sendSnapshot(server, snapshot, supportsSplitSnapshot)) {
        return jsonResponse(503, { error: 'Failed to deliver draft snapshot' });
      }

      return new Response(null, {
        status: 101,
        webSocket: client as unknown as WebSocket,
      } as ResponseInit);
    }

    if (url.pathname === '/snapshot' && request.method === 'GET') {
      if (!(await this.ensureLegacyR2Imported(region, safeAccount, this.nowFn()))) {
        return jsonResponse(503, { error: 'Draft storage temporarily unavailable' });
      }
      return jsonResponse(200, this.buildSnapshot(this.nowFn()));
    }

    if (url.pathname === '/new-thread') {
      if (!(await this.ensureLegacyR2Imported(region, safeAccount, this.nowFn()))) {
        return jsonResponse(503, { error: 'Draft storage temporarily unavailable' });
      }
      if (request.method === 'GET') {
        return jsonResponse(200, { draft: this.readNewThreadOnly(this.nowFn(), region, safeAccount) });
      }
      if (request.method === 'PUT') {
        const read = await readJsonWithByteLimit(request, DRAFTS_MAX_HTTP_BODY_BYTES);
        if (!read.ok) {
          if (read.reason === 'too-large') {
            return jsonResponse(413, { error: 'Draft payload exceeds limit' });
          }
          return jsonResponse(400, {
            error: read.reason === 'invalid-json' ? 'Invalid JSON body' : 'Failed to read draft body',
          });
        }
        const res = await this.upsertNewThread(read.value, clientId, { region, safeAccount });
        if (!res.ok) {
          return jsonResponse(res.status, {
            error: res.error,
            ...(res.draft !== undefined ? { draft: res.draft } : {}),
          });
        }
        return jsonResponse(200, { ok: true, draft: res.draft, serverSeq: res.serverSeq });
      }
      if (request.method === 'DELETE') {
        const rawExpectedRev = url.searchParams.get('expectedServerRev');
        let expectedServerRev: number | undefined;
        if (rawExpectedRev !== null && rawExpectedRev !== '') {
          const parsedRev = Number(rawExpectedRev);
          if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) {
            return jsonResponse(400, { error: 'Invalid expectedServerRev' });
          }
          expectedServerRev = parsedRev;
        }
        const rawBlobIds = url.searchParams.get('blobIds');
        const extraBlobIds = rawBlobIds ? rawBlobIds.split(',') : undefined;
        const rawUpdatedAt = url.searchParams.get('updatedAt');
        let updatedAt: number | undefined;
        if (rawUpdatedAt !== null && rawUpdatedAt !== '') {
          const parsedUpdatedAt = Number(rawUpdatedAt);
          if (Number.isFinite(parsedUpdatedAt) && parsedUpdatedAt > 0) {
            updatedAt = Math.floor(parsedUpdatedAt);
          }
        }
        const res = this.clearNewThread({
          expectedServerRev,
          updatedAt,
          extraBlobIds,
          senderClientId: clientId,
          region,
          safeAccount,
        });
        if (!res.ok) {
          return jsonResponse(res.status, {
            error: res.error,
            ...(res.draft !== undefined ? { draft: res.draft } : {}),
          });
        }
        return jsonResponse(200, { ok: true, draft: res.draft, serverSeq: res.serverSeq });
      }
      return jsonResponse(405, { error: 'Method not allowed' });
    }

    if (url.pathname.startsWith('/blobs/') && request.method === 'DELETE') {
      let blobId = '';
      try {
        blobId = decodeURIComponent(url.pathname.slice('/blobs/'.length));
      } catch {
        return jsonResponse(400, { error: 'Invalid blobId' });
      }
      if (!DRAFTS_BLOB_ID_RE.test(blobId)) {
        return jsonResponse(400, { error: 'Invalid blobId' });
      }
      const nowMs = this.nowFn();
      if (!(await this.ensureLegacyR2Imported(region, safeAccount, nowMs))) {
        return jsonResponse(503, { error: 'Draft storage temporarily unavailable' });
      }
      const existing = this.readNewThreadOnly(nowMs, region, safeAccount);
      if (existing && !existing.cleared && existing.attachments.some((att) => att.blobId === blobId)) {
        return jsonResponse(409, { error: 'Draft attachment still referenced', blobId });
      }
      if (!this.env.DRAFTS_BUCKET) {
        return jsonResponse(503, { error: 'Draft storage not configured' });
      }
      try {
        await this.env.DRAFTS_BUCKET.delete(draftBlobKeyFor(region, safeAccount, blobId));
      } catch {
        return jsonResponse(503, { error: 'Failed to delete draft attachment' });
      }
      return jsonResponse(200, { ok: true, blobId });
    }

    if (url.pathname === '/thread' && request.method === 'PUT') {
      const read = await readJsonWithByteLimit(request, DRAFTS_MAX_HTTP_BODY_BYTES);
      if (!read.ok) {
        if (read.reason === 'too-large') {
          return jsonResponse(413, { error: 'Thread draft payload exceeds limit' });
        }
        return jsonResponse(400, {
          error: read.reason === 'invalid-json' ? 'Invalid JSON body' : 'Failed to read thread draft body',
        });
      }
      const res = this.upsertThreadDraft(read.value, undefined, clientId, {});
      if (!res.ok) {
        return jsonResponse(res.status, { error: res.error });
      }
      return jsonResponse(200, { ok: true, draft: res.draft, serverSeq: res.serverSeq });
    }

    return jsonResponse(404, { error: 'Not found' });
  }

  async webSocketMessage(ws: DraftSyncWebSocket, message: string | ArrayBuffer): Promise<void> {
    const nowMs = this.nowFn();
    if (this.isSocketAuthExpired(ws, nowMs)) {
      closeSocketQuietly(ws, 4401, 'Auth expired');
      return;
    }
    const att = (ws.deserializeAttachment() as Partial<SocketAttachment> | null) ?? null;
    const region = parseInternalRegion(att?.region);
    const safeAccount = parseInternalSafeAccount(att?.safeAccount);
    if (!region || !safeAccount) {
      closeSocketQuietly(ws, 4401, 'Missing socket identity');
      return;
    }
    if (!this.checkSocketRateLimit(ws, nowMs)) {
      this.sendJson(ws, { type: 'error', code: 'rate_limited', error: 'Too many draft updates' });
      return;
    }

    let text: string;
    if (typeof message === 'string') {
      if (message === 'ping') {
        this.sendRaw(ws, 'pong');
        return;
      }
      if (message.length > DRAFTS_MAX_WS_FRAME_BYTES || utf8ByteLength(message) > DRAFTS_MAX_WS_FRAME_BYTES) {
        this.sendJson(ws, { type: 'error', code: 'payload_too_large', error: 'Frame exceeds size limit' });
        return;
      }
      text = message;
    } else {
      if (message.byteLength > DRAFTS_MAX_WS_FRAME_BYTES) {
        this.sendJson(ws, { type: 'error', code: 'payload_too_large', error: 'Frame exceeds size limit' });
        return;
      }
      text = TEXT_DECODER.decode(new Uint8Array(message));
      if (text === 'ping') {
        this.sendRaw(ws, 'pong');
        return;
      }
    }

    let frame: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object') {
        this.sendJson(ws, { type: 'error', code: 'invalid_json', error: 'Invalid frame' });
        return;
      }
      frame = parsed as Record<string, unknown>;
    } catch {
      this.sendJson(ws, { type: 'error', code: 'invalid_json', error: 'Invalid JSON frame' });
      return;
    }

    const clientId = typeof att?.clientId === 'string' && att.clientId ? att.clientId : 'ws-client';
    const clientMutationId =
      typeof frame.clientMutationId === 'string' && frame.clientMutationId.length <= 128
        ? frame.clientMutationId
        : undefined;

    if (frame.type === 'request-snapshot') {
      this.sendSnapshot(ws, this.buildSnapshot(nowMs), att?.supportsSplitSnapshot === true);
      return;
    }

    if (frame.type === 'upsert-new-thread') {
      const res = await this.upsertNewThread(frame.draft, clientId, {
        region,
        safeAccount,
        excludeWs: ws,
      });
      if (!res.ok) {
        this.sendJson(ws, {
          type: res.status === 409 ? 'conflict' : 'error',
          ...(clientMutationId ? { clientMutationId } : {}),
          kind: 'new_thread',
          error: res.error,
          ...(res.draft !== undefined ? { draft: res.draft } : {}),
        });
        return;
      }
      this.sendJson(ws, {
        type: 'ack',
        ...(clientMutationId ? { clientMutationId } : {}),
        kind: 'new_thread',
        serverSeq: res.serverSeq,
        draft: res.draft,
      });
      return;
    }

    if (frame.type === 'clear-new-thread') {
      const expectedServerRev =
        typeof frame.expectedServerRev === 'number' &&
        Number.isSafeInteger(frame.expectedServerRev) &&
        frame.expectedServerRev >= 0
          ? frame.expectedServerRev
          : undefined;
      const updatedAt =
        typeof frame.updatedAt === 'number' && Number.isFinite(frame.updatedAt) ? frame.updatedAt : undefined;
      const extraBlobIds = Array.isArray(frame.blobIds)
        ? frame.blobIds.filter((id): id is string => typeof id === 'string')
        : undefined;
      const res = this.clearNewThread({
        expectedServerRev,
        updatedAt,
        extraBlobIds,
        senderClientId: clientId,
        region,
        safeAccount,
        excludeWs: ws,
      });
      if (!res.ok) {
        this.sendJson(ws, {
          type: res.status === 409 ? 'conflict' : 'error',
          ...(clientMutationId ? { clientMutationId } : {}),
          kind: 'new_thread',
          error: res.error,
          ...(res.draft !== undefined ? { draft: res.draft } : {}),
        });
        return;
      }
      this.sendJson(ws, {
        type: 'ack',
        ...(clientMutationId ? { clientMutationId } : {}),
        kind: 'new_thread',
        serverSeq: res.serverSeq,
        draft: res.draft,
      });
      return;
    }

    if (frame.type === 'upsert-thread') {
      const threadIdHint = typeof frame.threadId === 'string' ? frame.threadId : undefined;
      const res = this.upsertThreadDraft(frame.draft, threadIdHint, clientId, { excludeWs: ws });
      if (!res.ok) {
        this.sendJson(ws, {
          type: 'error',
          ...(clientMutationId ? { clientMutationId } : {}),
          kind: 'thread',
          ...(threadIdHint ? { threadId: threadIdHint } : {}),
          error: res.error,
        });
        return;
      }
      this.sendJson(ws, {
        type: res.changed ? 'ack' : 'conflict',
        ...(clientMutationId ? { clientMutationId } : {}),
        kind: 'thread',
        threadId: res.draft.threadId,
        serverSeq: res.serverSeq,
        draft: res.draft,
      });
      return;
    }

    this.sendJson(ws, { type: 'error', code: 'unknown_type', error: 'Unsupported draft message type' });
  }

  async webSocketClose(ws: DraftSyncWebSocket, code: number, reason: string): Promise<void> {
    closeSocketQuietly(ws, code, reason);
  }

  async webSocketError(ws: DraftSyncWebSocket): Promise<void> {
    closeSocketQuietly(ws, 1011, 'WebSocket error');
  }

  async alarm(): Promise<void> {
    const purged = this.purgeExpiredSync(this.nowFn());
    if (purged.expiredBlobs.length > 0) {
      this.scheduleR2BlobCleanup(purged.expiredBlobs);
    }
    this.scheduleNextAlarm();
  }
}
