/**
 * Per-membership SQLite Durable Object (`DraftSyncHub`) for real-time cross-browser
 * draft synchronization across Nara (`runcindy.com`).
 *
 * Responsibilities:
 * - Coordinates both the New Thread modal draft (`__new_thread__`) and per-thread
 *   composer drafts (`thread:<threadId>`, capped at 50 LRU rows) in embedded DO SQLite.
 * - Uses Cloudflare Workers WebSocket Hibernation (`ctx.acceptWebSocket` + auto-response
 *   `ping`/`pong`) so idle connected browsers consume zero DO duration.
 * - Broadcasts incremental updates immediately to all other connected browsers of the same
 *   verified `(region, membership)` while R2 (`nara-drafts`) stores only binary attachment blobs.
 * - Cleans up removed / cleared / 7-day-expired attachment blobs in R2 via `waitUntil` & `alarm()`.
 */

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

export interface DraftSyncModelSelection {
  itemId: string;
  harness: 'claude-code' | 'codex' | 'pi' | 'acp';
  effort: string;
  speed: boolean | 'ultrafast';
}

export interface DraftSyncUploadedAttachment {
  id: string;
  name: string;
  path: string;
  ext: string;
  size: number;
  sha256: string;
  category: 'image' | 'pdf' | 'text' | 'office' | 'file';
  mimeType: string;
  originalName: string;
  url?: string;
  pathOrigin?: 'desktop-host';
}

export interface DraftSyncNewThreadAttachment {
  blobId: string;
  name: string;
  size: number;
  mimeType: string;
  category: 'image' | 'pdf' | 'text' | 'office' | 'file';
  sha256?: string;
  cloudStored: boolean;
  uploaded?: DraftSyncUploadedAttachment | null;
  uploadedTargetDeviceId?: string;
  uploadedAt?: number;
}

export interface DraftSyncNewThreadRecord {
  schemaVersion: 1;
  incarnationId?: string;
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: DraftSyncModelSelection | null;
  permissionMode?: string;
  attachments: DraftSyncNewThreadAttachment[];
  serverRev: number;
  updatedAt: number;
  cleared: boolean;
}

const ALLOWED_DRAFT_PERMISSION_MODES = new Set([
  'ask',
  'acceptEdits',
  'auto',
  'plan',
  'bypassPermissions',
]);

function sanitizePermissionMode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === 'default') return 'ask';
  return ALLOWED_DRAFT_PERMISSION_MODES.has(trimmed) ? trimmed : undefined;
}

export interface DraftSyncThreadFieldStamp {
  rev: number;
  updatedAt: number;
  senderTabId: string;
}

export interface DraftSyncThreadFieldStamps {
  text: DraftSyncThreadFieldStamp;
  attachments: DraftSyncThreadFieldStamp;
  stashedDrafts: DraftSyncThreadFieldStamp;
}

export interface DraftSyncStashedDraft {
  id: string;
  text: string;
  attachments: DraftSyncUploadedAttachment[];
  createdAt: number;
  reuploadOnRestore?: boolean;
  sendClientId?: string;
}

export interface DraftSyncThreadRecord {
  schemaVersion: 1;
  threadId: string;
  text: string;
  attachments: DraftSyncUploadedAttachment[];
  stashedDrafts: DraftSyncStashedDraft[];
  rev: number;
  serverSeq: number;
  updatedAt: number;
  fields: DraftSyncThreadFieldStamps;
}

export interface DraftSyncSnapshot {
  serverSeq: number;
  newThread: DraftSyncNewThreadRecord | null;
  threads: Record<string, DraftSyncThreadRecord>;
}

interface SocketAttachment {
  clientId: string;
  connectedAt: number;
  authExpiresAt: number;
  region: 'cn' | 'global';
  safeAccount: string;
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

const NEW_THREAD_KEY = '__new_thread__';
const THREAD_KEY_PREFIX = 'thread:';
const DRAFTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SOCKET_AUTH_TTL_MS = 60 * 60 * 1000;
const MAX_THREAD_DRAFTS = 50;
const MAX_CONCURRENT_SOCKETS = 16;
const MAX_WS_FRAME_BYTES = 192 * 1024;
const MAX_HTTP_BODY_BYTES = 192 * 1024;
const MAX_PROMPT_CHARS = 100_000;
const MAX_THREAD_ID_CHARS = 256;
const MAX_ATTACHMENTS = 20;
const MAX_STASHED_DRAFTS = 100;
const MAX_BLOB_BYTES = 25 * 1024 * 1024;
const MAX_TOTAL_CLOUD_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENT_META_BYTES = 2 * 1024 * 1024 * 1024;
const WS_RATE_WINDOW_MS = 10_000;
const WS_RATE_MAX_MESSAGES = 120;

const BLOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SHA256_RE = /^[a-fA-F0-9]{64}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9._-]{4,64}$/;
const ALLOWED_HARNESSES = new Set(['claude-code', 'codex', 'pi', 'acp']);
const ALLOWED_CATEGORIES = new Set(['image', 'pdf', 'text', 'office', 'file']);

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function sanitizeMimeType(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return 'application/octet-stream';
  const base = raw.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (/^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/.test(base)) {
    return base;
  }
  return 'application/octet-stream';
}

function normalizeTimestamp(raw: unknown, nowMs: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return nowMs;
  const floored = Math.floor(raw);
  const maxPast = nowMs - 30 * 24 * 60 * 60 * 1000;
  const maxFuture = nowMs + 5 * 60 * 1000;
  if (floored < maxPast || floored > maxFuture) return nowMs;
  return floored;
}

function sanitizeModelSelection(raw: unknown): DraftSyncModelSelection | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.itemId !== 'string' || !obj.itemId.trim() || obj.itemId.length > 256) return null;
  if (typeof obj.harness !== 'string' || !ALLOWED_HARNESSES.has(obj.harness)) return null;
  return {
    itemId: obj.itemId.trim(),
    harness: obj.harness as DraftSyncModelSelection['harness'],
    effort: typeof obj.effort === 'string' ? obj.effort.slice(0, 64) : '',
    speed: obj.speed === true || obj.speed === 'ultrafast' ? obj.speed : false,
  };
}

function sanitizeUploadedAttachment(raw: unknown): DraftSyncUploadedAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.name !== 'string' ||
    !obj.name.trim() ||
    typeof obj.path !== 'string' ||
    !obj.path.trim() ||
    obj.path.length > 2048 ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.size !== 'number' ||
    !Number.isSafeInteger(obj.size) ||
    obj.size <= 0 ||
    obj.size > MAX_ATTACHMENT_META_BYTES
  ) {
    return null;
  }
  const category =
    typeof obj.category === 'string' && ALLOWED_CATEGORIES.has(obj.category)
      ? (obj.category as DraftSyncUploadedAttachment['category'])
      : 'file';
  const name = obj.name.slice(0, 256);
  const originalName =
    typeof obj.originalName === 'string' && obj.originalName.trim()
      ? obj.originalName.slice(0, 256)
      : name;
  return {
    id: typeof obj.id === 'string' && obj.id.trim() ? obj.id.slice(0, 256) : obj.path.slice(0, 256),
    name,
    path: obj.path,
    ext: typeof obj.ext === 'string' ? obj.ext.slice(0, 32) : '',
    size: obj.size,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256.slice(0, 128) : '',
    category,
    mimeType: sanitizeMimeType(obj.mimeType),
    originalName,
    ...(typeof obj.url === 'string' && obj.url.trim() && obj.url.length <= 2048 ? { url: obj.url } : {}),
    ...(obj.pathOrigin === 'desktop-host' ? { pathOrigin: 'desktop-host' as const } : {}),
  };
}

function sanitizeNewThreadAttachments(raw: unknown): DraftSyncNewThreadAttachment[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ATTACHMENTS) return null;
  const seen = new Set<string>();
  const out: DraftSyncNewThreadAttachment[] = [];
  let totalCloudBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.blobId !== 'string' || !BLOB_ID_RE.test(obj.blobId)) return null;
    if (seen.has(obj.blobId)) continue;
    seen.add(obj.blobId);
    if (typeof obj.name !== 'string' || !obj.name.trim()) return null;
    if (
      typeof obj.size !== 'number' ||
      !Number.isSafeInteger(obj.size) ||
      obj.size <= 0 ||
      obj.size > MAX_ATTACHMENT_META_BYTES
    ) {
      return null;
    }
    const cloudStored = obj.cloudStored === true;
    if (cloudStored) {
      if (obj.size > MAX_BLOB_BYTES) return null;
      totalCloudBytes += obj.size;
      if (totalCloudBytes > MAX_TOTAL_CLOUD_BYTES) return null;
    }
    const category =
      typeof obj.category === 'string' && ALLOWED_CATEGORIES.has(obj.category)
        ? (obj.category as DraftSyncNewThreadAttachment['category'])
        : 'file';
    const sha256 =
      typeof obj.sha256 === 'string' && SHA256_RE.test(obj.sha256)
        ? obj.sha256.toLowerCase()
        : undefined;
    const uploaded = obj.uploaded ? sanitizeUploadedAttachment(obj.uploaded) : null;
    const uploadedTargetDeviceId =
      typeof obj.uploadedTargetDeviceId === 'string' && obj.uploadedTargetDeviceId.trim()
        ? obj.uploadedTargetDeviceId.trim().slice(0, 128)
        : undefined;
    const uploadedAt =
      typeof obj.uploadedAt === 'number' && Number.isFinite(obj.uploadedAt) && obj.uploadedAt > 0
        ? Math.floor(obj.uploadedAt)
        : undefined;
    out.push({
      blobId: obj.blobId,
      name: obj.name.slice(0, 256),
      size: obj.size,
      mimeType: sanitizeMimeType(obj.mimeType),
      category,
      ...(sha256 ? { sha256 } : {}),
      cloudStored,
      ...(uploaded ? { uploaded } : {}),
      ...(uploaded && uploadedTargetDeviceId ? { uploadedTargetDeviceId } : {}),
      ...(uploaded && uploadedAt ? { uploadedAt } : {}),
    });
  }
  return out;
}

function sanitizeFieldStamp(
  raw: unknown,
  fallbackRev: number,
  fallbackUpdatedAt: number,
  fallbackSender: string,
  nowMs: number,
): DraftSyncThreadFieldStamp {
  if (!raw || typeof raw !== 'object') {
    return { rev: fallbackRev, updatedAt: fallbackUpdatedAt, senderTabId: fallbackSender };
  }
  const obj = raw as Record<string, unknown>;
  const rev =
    typeof obj.rev === 'number' && Number.isSafeInteger(obj.rev) && obj.rev >= 0
      ? obj.rev
      : fallbackRev;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt === 0
        ? 0
        : normalizeTimestamp(obj.updatedAt, nowMs)
      : fallbackUpdatedAt;
  const senderTabId =
    typeof obj.senderTabId === 'string' ? obj.senderTabId.slice(0, 64) : fallbackSender;
  return { rev, updatedAt, senderTabId };
}

function parseNewThreadUpsertInput(
  raw: unknown,
  nowMs: number,
): {
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: DraftSyncModelSelection | null;
  hasPermissionMode: boolean;
  permissionMode?: string;
  attachments: DraftSyncNewThreadAttachment[];
  updatedAt: number;
  expectedServerRev?: number;
  force: boolean;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) return null;
  if (typeof obj.prompt !== 'string' || obj.prompt.length > MAX_PROMPT_CHARS) return null;
  const executorId = typeof obj.executorId === 'string' ? obj.executorId.trim().slice(0, 128) : '';
  const workingDir = typeof obj.workingDir === 'string' ? obj.workingDir.slice(0, 1024) : '';
  const modelSelection = sanitizeModelSelection(obj.modelSelection);
  const hasPermissionMode = Object.prototype.hasOwnProperty.call(obj, 'permissionMode');
  const permissionMode = sanitizePermissionMode(obj.permissionMode);
  const attachments = sanitizeNewThreadAttachments(obj.attachments ?? []);
  if (!attachments) return null;
  const updatedAt = normalizeTimestamp(obj.updatedAt, nowMs);
  let expectedServerRev: number | undefined;
  if (obj.expectedServerRev !== undefined && obj.expectedServerRev !== null) {
    if (
      typeof obj.expectedServerRev !== 'number' ||
      !Number.isSafeInteger(obj.expectedServerRev) ||
      obj.expectedServerRev < 0
    ) {
      return null;
    }
    expectedServerRev = obj.expectedServerRev;
  }
  return {
    prompt: obj.prompt,
    executorId,
    workingDir,
    modelSelection,
    hasPermissionMode,
    ...(permissionMode ? { permissionMode } : {}),
    attachments,
    updatedAt,
    expectedServerRev,
    force: obj.force === true,
  };
}

function parseThreadUpsertInput(
  raw: unknown,
  threadIdHint: string | undefined,
  senderClientId: string,
  nowMs: number,
): {
  threadId: string;
  text: string;
  attachments: DraftSyncUploadedAttachment[];
  stashedDrafts: DraftSyncStashedDraft[];
  rev: number;
  baseServerSeq: number;
  updatedAt: number;
  fields: DraftSyncThreadFieldStamps;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawThreadId = typeof obj.threadId === 'string' ? obj.threadId : threadIdHint;
  if (typeof rawThreadId !== 'string') return null;
  const threadId = rawThreadId.trim();
  if (!threadId || threadId.length > MAX_THREAD_ID_CHARS || threadId.includes('\u0000')) return null;
  if (typeof obj.text !== 'string' || obj.text.length > MAX_PROMPT_CHARS) return null;
  if (obj.attachments !== undefined && (!Array.isArray(obj.attachments) || obj.attachments.length > MAX_ATTACHMENTS)) {
    return null;
  }
  const attachments: DraftSyncUploadedAttachment[] = [];
  if (Array.isArray(obj.attachments)) {
    for (const item of obj.attachments) {
      const sanitized = sanitizeUploadedAttachment(item);
      if (!sanitized) return null;
      attachments.push(sanitized);
    }
  }
  if (
    obj.stashedDrafts !== undefined &&
    (!Array.isArray(obj.stashedDrafts) || obj.stashedDrafts.length > MAX_STASHED_DRAFTS)
  ) {
    return null;
  }
  const stashedDrafts: DraftSyncStashedDraft[] = [];
  if (Array.isArray(obj.stashedDrafts)) {
    for (const entry of obj.stashedDrafts) {
      if (!entry || typeof entry !== 'object') return null;
      const e = entry as Record<string, unknown>;
      if (typeof e.id !== 'string' || !e.id.trim() || e.id.length > 128) return null;
      if (e.text !== undefined && (typeof e.text !== 'string' || e.text.length > MAX_PROMPT_CHARS)) {
        return null;
      }
      const text = typeof e.text === 'string' ? e.text : '';
      if (e.attachments !== undefined && (!Array.isArray(e.attachments) || e.attachments.length > MAX_ATTACHMENTS)) {
        return null;
      }
      const stashedAtts: DraftSyncUploadedAttachment[] = [];
      if (Array.isArray(e.attachments)) {
        for (const attItem of e.attachments) {
          const sanitizedAtt = sanitizeUploadedAttachment(attItem);
          if (!sanitizedAtt) return null;
          stashedAtts.push(sanitizedAtt);
        }
      }
      const createdAt =
        typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) && e.createdAt >= 0
          ? Math.floor(e.createdAt)
          : 0;
      stashedDrafts.push({
        id: e.id.trim(),
        text,
        attachments: stashedAtts,
        createdAt,
        ...(e.reuploadOnRestore === true ? { reuploadOnRestore: true } : {}),
        ...(typeof e.sendClientId === 'string' && e.sendClientId.trim() && e.sendClientId.length <= 128
          ? { sendClientId: e.sendClientId.trim() }
          : {}),
      });
    }
  }
  const rev =
    typeof obj.rev === 'number' && Number.isSafeInteger(obj.rev) && obj.rev >= 0 ? obj.rev : 1;
  const baseServerSeq =
    typeof obj.baseServerSeq === 'number' &&
    Number.isSafeInteger(obj.baseServerSeq) &&
    obj.baseServerSeq >= 0
      ? obj.baseServerSeq
      : typeof obj.serverSeq === 'number' &&
          Number.isSafeInteger(obj.serverSeq) &&
          obj.serverSeq >= 0
        ? obj.serverSeq
        : 0;
  const updatedAt = normalizeTimestamp(obj.updatedAt, nowMs);
  const rawFields = obj.fields && typeof obj.fields === 'object' ? (obj.fields as Record<string, unknown>) : undefined;
  const fields: DraftSyncThreadFieldStamps = {
    text: sanitizeFieldStamp(rawFields?.text, rev, updatedAt, senderClientId, nowMs),
    attachments: sanitizeFieldStamp(rawFields?.attachments, rev, updatedAt, senderClientId, nowMs),
    stashedDrafts: sanitizeFieldStamp(rawFields?.stashedDrafts, rev, updatedAt, senderClientId, nowMs),
  };
  return {
    threadId,
    text: obj.text,
    attachments,
    stashedDrafts,
    rev,
    baseServerSeq,
    updatedAt,
    fields,
  };
}

/**
 * Compares two per-field stamps across browsers where local `rev` counters originate from
 * independent devices. When the sender is caught up with the DO (`baseServerSeq >= existingSeq`),
 * a newer field `rev` wins even if the writer's local clock lags behind another device.
 */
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

function parseLegacyR2NewThreadDraft(raw: unknown): DraftSyncNewThreadRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  const prompt = typeof obj.prompt === 'string' ? obj.prompt.slice(0, MAX_PROMPT_CHARS) : '';
  const executorId = typeof obj.executorId === 'string' ? obj.executorId.trim().slice(0, 128) : '';
  const workingDir = typeof obj.workingDir === 'string' ? obj.workingDir.slice(0, 1024) : '';
  const modelSelection = sanitizeModelSelection(obj.modelSelection);
  const permissionMode = sanitizePermissionMode(obj.permissionMode);
  const attachments = sanitizeNewThreadAttachments(obj.attachments ?? []) ?? [];
  const serverRev =
    typeof obj.serverRev === 'number' && Number.isSafeInteger(obj.serverRev) && obj.serverRev >= 0
      ? obj.serverRev
      : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? Math.floor(obj.updatedAt)
      : 0;
  const incarnationId =
    typeof obj.incarnationId === 'string' && obj.incarnationId.trim().length > 0 && obj.incarnationId.length <= 128
      ? obj.incarnationId.trim()
      : undefined;
  return {
    schemaVersion: 1,
    ...(incarnationId ? { incarnationId } : {}),
    prompt,
    executorId,
    workingDir,
    modelSelection,
    ...(permissionMode ? { permissionMode } : {}),
    attachments,
    serverRev,
    updatedAt,
    cleared: obj.cleared === true,
  };
}

function isEmptyThreadRecord(rec: Pick<DraftSyncThreadRecord, 'text' | 'attachments' | 'stashedDrafts'>): boolean {
  return !rec.text && rec.attachments.length === 0 && rec.stashedDrafts.length === 0;
}

async function readTextWithLimit(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: 'too-large' | 'read-error' }> {
  const rawLen = request.headers.get('content-length');
  if (rawLen !== null) {
    const declared = Number(rawLen);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, reason: 'too-large' };
    }
  }
  try {
    const buf = await request.arrayBuffer();
    if (buf.byteLength > maxBytes) return { ok: false, reason: 'too-large' };
    return { ok: true, text: new TextDecoder().decode(buf) };
  } catch {
    return { ok: false, reason: 'read-error' };
  }
}

export class DraftSyncHub {
  private readonly ctx: DraftSyncDurableObjectState;
  private readonly env: DraftSyncHubEnv;
  private readonly nowFn: () => number;
  private readonly socketRateWindows = new WeakMap<DraftSyncWebSocket, number[]>();
  private legacyImportPromise: Promise<boolean> | null = null;

  constructor(
    ctx: DraftSyncDurableObjectState,
    env: DraftSyncHubEnv,
    opts?: { now?: () => number },
  ) {
    this.ctx = ctx;
    this.env = env;
    this.nowFn = opts?.now ?? (() => Date.now());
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

  private persistIdentity(region: 'cn' | 'global', safeAccount: string): void {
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

  private blobKeyFor(region: string, safeAccount: string, blobId: string): string {
    return `v1/${region}/${safeAccount}/blobs/${blobId}`;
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
      // ignore corrupted row
    }
    return null;
  }

  private parseThreadRow(row: DraftRow | null): DraftSyncThreadRecord | null {
    if (!row) return null;
    try {
      const parsed = JSON.parse(row.payload_json) as DraftSyncThreadRecord;
      if (parsed && parsed.schemaVersion === 1 && typeof parsed.threadId === 'string') return parsed;
    } catch {
      // ignore corrupted row
    }
    return null;
  }

  private purgeExpiredSync(nowMs: number): string[] {
    const expired = this.ctx.storage.sql
      .exec<DraftRow>(
        'SELECT draft_key, kind, payload_json, server_seq, updated_at, expires_at, cleared FROM drafts WHERE expires_at <= ?',
        nowMs,
      )
      .toArray();
    if (expired.length === 0) return [];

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
      // Mint a fresh incarnationId after the 7-day lifecycle clears the new-thread row.
      this.setMeta('incarnation_id', crypto.randomUUID());
    }
    return [...blobIdsToDelete];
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
          // non-fatal alarm scheduling error
        }
      })(),
    );
  }

  private scheduleR2BlobCleanup(blobIds: readonly string[], regionHint?: string, accountHint?: string): void {
    if (!this.env.DRAFTS_BUCKET || blobIds.length === 0) return;
    const region = regionHint ?? this.getMeta('region');
    const safeAccount = accountHint ?? this.getMeta('safe_account');
    if (!region || !safeAccount) return;

    const candidateIds = [...new Set(blobIds.filter((id) => BLOB_ID_RE.test(id)))];
    if (candidateIds.length === 0) return;

    this.ctx.waitUntil(
      (async () => {
        // Re-check live SQLite state before deleting from R2 so a subsequent write referencing
        // one of these blobIds can never lose its attachment bytes.
        const liveRow = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));
        const liveIds = new Set(
          liveRow && !liveRow.cleared ? liveRow.attachments.map((att) => att.blobId) : [],
        );
        const keys = candidateIds
          .filter((id) => !liveIds.has(id))
          .map((id) => this.blobKeyFor(region, safeAccount, id));
        if (keys.length > 0) {
          await this.env.DRAFTS_BUCKET!.delete(keys).catch(() => undefined);
        }
      })(),
    );
  }

  private legacyR2NewThreadKeyFor(region: string, safeAccount: string): string {
    return `v1/${region}/${safeAccount}/new-thread.json`;
  }

  private async ensureLegacyR2Imported(
    region: 'cn' | 'global',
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
        const obj = await this.env.DRAFTS_BUCKET!.get!(
          this.legacyR2NewThreadKeyFor(region, safeAccount),
        );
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
        // Fail closed on transient R2 errors so callers return retryable 503 instead of
        // exposing an empty draft or allowing writes to permanently mask the legacy R2 draft.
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

  private readNewThreadOnly(nowMs: number): DraftSyncNewThreadRecord | null {
    const row = this.readDraftRow(NEW_THREAD_KEY);
    if (!row) return null;
    if (row.expires_at <= nowMs) {
      const expired = this.parseNewThreadRow(row);
      this.ctx.storage.sql.exec('DELETE FROM drafts WHERE draft_key = ?', NEW_THREAD_KEY);
      this.setMeta('incarnation_id', crypto.randomUUID());
      if (expired?.attachments.length) {
        this.scheduleR2BlobCleanup(expired.attachments.map((att) => att.blobId));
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
    const expiredBlobs = this.purgeExpiredSync(nowMs);
    if (expiredBlobs.length > 0) {
      this.scheduleR2BlobCleanup(expiredBlobs);
      this.scheduleNextAlarm();
    }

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

  private broadcast(payload: unknown, excludeWs?: DraftSyncWebSocket): void {
    const encoded = JSON.stringify(payload);
    const nowMs = this.nowFn();
    for (const ws of this.ctx.getWebSockets()) {
      if (excludeWs && ws === excludeWs) continue;
      if (this.isSocketAuthExpired(ws, nowMs)) {
        try {
          ws.close(4401, 'Auth expired');
        } catch {
          // ignore
        }
        continue;
      }
      try {
        ws.send(encoded);
      } catch {
        try {
          ws.close(1011, 'Send failed');
        } catch {
          // ignore
        }
      }
    }
  }

  private sendJson(ws: DraftSyncWebSocket, payload: unknown): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore closed socket
    }
  }

  private checkSocketRateLimit(ws: DraftSyncWebSocket, nowMs: number): boolean {
    const cutoff = nowMs - WS_RATE_WINDOW_MS;
    const recent = (this.socketRateWindows.get(ws) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= WS_RATE_MAX_MESSAGES) {
      this.socketRateWindows.set(ws, recent);
      return false;
    }
    recent.push(nowMs);
    this.socketRateWindows.set(ws, recent);
    return true;
  }

  private async upsertNewThread(
    rawInput: unknown,
    senderClientId: string,
    opts: { region: 'cn' | 'global'; safeAccount: string; excludeWs?: DraftSyncWebSocket },
  ): Promise<
    | { ok: true; draft: DraftSyncNewThreadRecord; serverSeq: number }
    | { ok: false; status: number; error: string; draft?: DraftSyncNewThreadRecord | null }
  > {
    const input = parseNewThreadUpsertInput(rawInput, this.nowFn());
    if (!input) {
      return { ok: false, status: 400, error: 'Invalid draft payload schema' };
    }

    // Verify any claimed `cloudStored` R2 blobs exist BEFORE the synchronous SQLite transaction
    // so the read-check-write below remains atomic inside the DO.
    if (this.env.DRAFTS_BUCKET?.head && input.attachments.some((att) => att.cloudStored)) {
      await Promise.all(
        input.attachments.map(async (att) => {
          if (!att.cloudStored) return;
          try {
            const head = await this.env.DRAFTS_BUCKET!.head!(
              this.blobKeyFor(opts.region, opts.safeAccount, att.blobId),
            );
            if (!head) {
              att.cloudStored = false;
            }
          } catch {
            // Preserve `cloudStored` on transient R2 head failures.
          }
        }),
      );
    }

    const nowMs = this.nowFn();
    const expiredBlobs = this.purgeExpiredSync(nowMs);
    const existing = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));
    const currentRev = existing?.serverRev ?? 0;

    if (!input.force && input.expectedServerRev !== undefined && input.expectedServerRev !== currentRev) {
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
    const removedBlobs = [...expiredBlobs];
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

  private clearNewThread(
    opts: {
      expectedServerRev?: number;
      updatedAt?: number;
      extraBlobIds?: readonly string[];
      senderClientId: string;
      region: 'cn' | 'global';
      safeAccount: string;
      excludeWs?: DraftSyncWebSocket;
    },
  ):
    | { ok: true; draft: DraftSyncNewThreadRecord; serverSeq: number }
    | { ok: false; status: number; error: string; draft?: DraftSyncNewThreadRecord | null } {
    const nowMs = this.nowFn();
    const expiredBlobs = this.purgeExpiredSync(nowMs);
    const existing = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));

    if (
      opts.expectedServerRev !== undefined &&
      existing &&
      !existing.cleared &&
      existing.serverRev !== opts.expectedServerRev
    ) {
      return { ok: false, status: 409, error: 'Draft conflict', draft: existing };
    }

    const blobsToDelete = new Set<string>(expiredBlobs);
    if (existing?.attachments.length) {
      for (const att of existing.attachments) blobsToDelete.add(att.blobId);
    }
    if (opts.extraBlobIds) {
      for (const rawId of opts.extraBlobIds.slice(0, MAX_ATTACHMENTS)) {
        const trimmed = rawId.trim();
        if (BLOB_ID_RE.test(trimmed)) blobsToDelete.add(trimmed);
      }
    }

    if (existing?.cleared && blobsToDelete.size === 0) {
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
      updatedAt: normalizeTimestamp(opts.updatedAt, nowMs),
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

    const expiredBlobs = this.purgeExpiredSync(nowMs);
    if (expiredBlobs.length > 0) {
      this.scheduleR2BlobCleanup(expiredBlobs);
    }

    const draftKey = `${THREAD_KEY_PREFIX}${input.threadId}`;
    const existing = this.parseThreadRow(this.readDraftRow(draftKey));

    let merged: DraftSyncThreadRecord;
    let changed = true;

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

    this.pruneOldThreads();
    this.scheduleNextAlarm();

    if (changed) {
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
    }

    return { ok: true, draft: merged, serverSeq: merged.serverSeq, changed };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const rawRegion = request.headers.get('x-nara-region');
    const region: 'cn' | 'global' = rawRegion === 'cn' ? 'cn' : 'global';
    const safeAccount = request.headers.get('x-nara-account')?.trim() || 'unknown';
    const rawClientId = request.headers.get('x-nara-client-id')?.trim() || '';
    const clientId = CLIENT_ID_RE.test(rawClientId) ? rawClientId : crypto.randomUUID().slice(0, 24);
    this.persistIdentity(region, safeAccount);

    if (url.pathname === '/ws') {
      const upgrade = request.headers.get('upgrade')?.toLowerCase();
      if (upgrade !== 'websocket') {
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

      // Enforce per-membership socket cap by evicting the oldest active connections.
      const existingSockets = this.ctx.getWebSockets();
      if (existingSockets.length >= MAX_CONCURRENT_SOCKETS) {
        const sorted = [...existingSockets].sort((a, b) => {
          const attA = (a.deserializeAttachment() as Partial<SocketAttachment> | null)?.connectedAt ?? 0;
          const attB = (b.deserializeAttachment() as Partial<SocketAttachment> | null)?.connectedAt ?? 0;
          return attA - attB;
        });
        const toEvict = sorted.slice(0, existingSockets.length - MAX_CONCURRENT_SOCKETS + 1);
        for (const oldWs of toEvict) {
          try {
            oldWs.close(4000, 'Connection limit reached');
          } catch {
            // ignore
          }
        }
      }

      const attachment: SocketAttachment = {
        clientId,
        connectedAt: this.nowFn(),
        authExpiresAt,
        region,
        safeAccount,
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
      this.sendJson(server, { type: 'snapshot', ...snapshot });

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
        return jsonResponse(200, { draft: this.readNewThreadOnly(this.nowFn()) });
      }
      if (request.method === 'PUT') {
        const read = await readTextWithLimit(request, MAX_HTTP_BODY_BYTES);
        if (!read.ok) {
          return read.reason === 'too-large'
            ? jsonResponse(413, { error: 'Draft payload exceeds limit' })
            : jsonResponse(400, { error: 'Failed to read draft body' });
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(read.text);
        } catch {
          return jsonResponse(400, { error: 'Invalid JSON body' });
        }
        const res = await this.upsertNewThread(parsed, clientId, { region, safeAccount });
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
      if (!BLOB_ID_RE.test(blobId)) {
        return jsonResponse(400, { error: 'Invalid blobId' });
      }
      if (!(await this.ensureLegacyR2Imported(region, safeAccount, this.nowFn()))) {
        return jsonResponse(503, { error: 'Draft storage temporarily unavailable' });
      }
      const existing = this.parseNewThreadRow(this.readDraftRow(NEW_THREAD_KEY));
      if (existing && !existing.cleared && existing.attachments.some((att) => att.blobId === blobId)) {
        return jsonResponse(409, { error: 'Draft attachment still referenced', blobId });
      }
      if (!this.env.DRAFTS_BUCKET) {
        return jsonResponse(503, { error: 'Draft storage not configured' });
      }
      try {
        await this.env.DRAFTS_BUCKET.delete(this.blobKeyFor(region, safeAccount, blobId));
      } catch {
        return jsonResponse(503, { error: 'Failed to delete draft attachment' });
      }
      return jsonResponse(200, { ok: true, blobId });
    }

    if (url.pathname === '/thread' && request.method === 'PUT') {
      const read = await readTextWithLimit(request, MAX_HTTP_BODY_BYTES);
      if (!read.ok) {
        return read.reason === 'too-large'
          ? jsonResponse(413, { error: 'Thread draft payload exceeds limit' })
          : jsonResponse(400, { error: 'Failed to read thread draft body' });
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(read.text);
      } catch {
        return jsonResponse(400, { error: 'Invalid JSON body' });
      }
      const res = this.upsertThreadDraft(parsed, undefined, clientId, {});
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
      try {
        ws.close(4401, 'Auth expired');
      } catch {
        // ignore
      }
      return;
    }
    if (!this.checkSocketRateLimit(ws, nowMs)) {
      this.sendJson(ws, { type: 'error', code: 'rate_limited', error: 'Too many draft updates' });
      return;
    }

    const text =
      typeof message === 'string'
        ? message
        : new TextDecoder().decode(new Uint8Array(message));
    if (text === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore
      }
      return;
    }
    if (new TextEncoder().encode(text).byteLength > MAX_WS_FRAME_BYTES) {
      this.sendJson(ws, { type: 'error', code: 'payload_too_large', error: 'Frame exceeds size limit' });
      return;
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

    const att = (ws.deserializeAttachment() as Partial<SocketAttachment> | null) ?? {};
    const clientId = typeof att.clientId === 'string' && att.clientId ? att.clientId : 'ws-client';
    const region: 'cn' | 'global' = att.region === 'cn' ? 'cn' : (this.getMeta('region') === 'cn' ? 'cn' : 'global');
    const safeAccount =
      typeof att.safeAccount === 'string' && att.safeAccount
        ? att.safeAccount
        : this.getMeta('safe_account') ?? 'unknown';
    const clientMutationId =
      typeof frame.clientMutationId === 'string' && frame.clientMutationId.length <= 128
        ? frame.clientMutationId
        : undefined;

    if (frame.type === 'request-snapshot') {
      const snapshot = this.buildSnapshot(nowMs);
      this.sendJson(ws, { type: 'snapshot', ...snapshot });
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
        typeof frame.updatedAt === 'number' && Number.isFinite(frame.updatedAt)
          ? frame.updatedAt
          : undefined;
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
    try {
      ws.close(code, reason);
    } catch {
      // ignore already closed socket
    }
  }

  async webSocketError(ws: DraftSyncWebSocket): Promise<void> {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // ignore
    }
  }

  async alarm(): Promise<void> {
    const expiredBlobs = this.purgeExpiredSync(this.nowFn());
    if (expiredBlobs.length > 0) {
      this.scheduleR2BlobCleanup(expiredBlobs);
    }
    this.scheduleNextAlarm();
  }
}
