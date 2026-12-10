import { sanitizeMimeType } from './http';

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

export type CloudNewThreadDraft = DraftSyncNewThreadRecord;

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

export interface ParsedNewThreadUpsertInput {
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
}

export interface ParsedThreadUpsertInput {
  threadId: string;
  text: string;
  attachments: DraftSyncUploadedAttachment[];
  stashedDrafts: DraftSyncStashedDraft[];
  rev: number;
  baseServerSeq: number;
  updatedAt: number;
  fields: DraftSyncThreadFieldStamps;
}

export const DRAFTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const DRAFTS_MAX_WS_FRAME_BYTES = 192 * 1024;
export const DRAFTS_MAX_HTTP_BODY_BYTES = 192 * 1024;
export const DRAFTS_MAX_PROMPT_CHARS = 100_000;
export const DRAFTS_MAX_THREAD_ID_CHARS = 256;
export const DRAFTS_MAX_ATTACHMENTS = 20;
export const DRAFTS_MAX_STASHED_DRAFTS = 100;
export const DRAFTS_MAX_BLOB_BYTES = 25 * 1024 * 1024;
export const DRAFTS_MAX_TOTAL_CLOUD_BYTES = 50 * 1024 * 1024;
export const DRAFTS_BLOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const DRAFTS_SHA256_RE = /^[a-fA-F0-9]{64}$/;

const DRAFTS_MAX_ATTACHMENT_META_BYTES = 2 * 1024 * 1024 * 1024;
const DRAFTS_MAX_PAST_MS = 30 * 24 * 60 * 60 * 1000;
const DRAFTS_MAX_FUTURE_MS = 5 * 60 * 1000;
const ALLOWED_DRAFT_PERMISSION_MODES = new Set([
  'ask',
  'acceptEdits',
  'auto',
  'plan',
  'bypassPermissions',
]);
const ALLOWED_HARNESSES = new Set(['claude-code', 'codex', 'pi', 'acp']);
const ALLOWED_CATEGORIES = new Set(['image', 'pdf', 'text', 'office', 'file']);

export function draftBlobPrefixFor(region: string, safeAccount: string): string {
  return `v1/${region}/${safeAccount}/blobs/`;
}

export function draftBlobKeyFor(region: string, safeAccount: string, blobId: string): string {
  return `${draftBlobPrefixFor(region, safeAccount)}${blobId}`;
}

export function legacyR2NewThreadKeyFor(region: string, safeAccount: string): string {
  return `v1/${region}/${safeAccount}/new-thread.json`;
}

export function normalizeDraftTimestamp(raw: unknown, nowMs: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return nowMs;
  const floored = Math.floor(raw);
  if (floored < nowMs - DRAFTS_MAX_PAST_MS || floored > nowMs + DRAFTS_MAX_FUTURE_MS) {
    return nowMs;
  }
  return floored;
}

function sanitizePermissionMode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === 'default') return 'ask';
  return ALLOWED_DRAFT_PERMISSION_MODES.has(trimmed) ? trimmed : undefined;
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
    obj.size > DRAFTS_MAX_ATTACHMENT_META_BYTES
  ) {
    return null;
  }
  const category =
    typeof obj.category === 'string' && ALLOWED_CATEGORIES.has(obj.category)
      ? (obj.category as DraftSyncUploadedAttachment['category'])
      : 'file';
  const name = obj.name.slice(0, 256);
  const originalName =
    typeof obj.originalName === 'string' && obj.originalName.trim() ? obj.originalName.slice(0, 256) : name;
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

function sanitizeUploadedAttachmentsList(raw: unknown): DraftSyncUploadedAttachment[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > DRAFTS_MAX_ATTACHMENTS) return null;
  const out: DraftSyncUploadedAttachment[] = [];
  for (const item of raw) {
    const sanitized = sanitizeUploadedAttachment(item);
    if (!sanitized) return null;
    out.push(sanitized);
  }
  return out;
}

function sanitizeNewThreadAttachments(raw: unknown): DraftSyncNewThreadAttachment[] | null {
  if (!Array.isArray(raw) || raw.length > DRAFTS_MAX_ATTACHMENTS) return null;
  const seen = new Set<string>();
  const out: DraftSyncNewThreadAttachment[] = [];
  let totalCloudBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.blobId !== 'string' || !DRAFTS_BLOB_ID_RE.test(obj.blobId)) return null;
    if (seen.has(obj.blobId)) continue;
    seen.add(obj.blobId);
    if (typeof obj.name !== 'string' || !obj.name.trim()) return null;
    if (
      typeof obj.size !== 'number' ||
      !Number.isSafeInteger(obj.size) ||
      obj.size <= 0 ||
      obj.size > DRAFTS_MAX_ATTACHMENT_META_BYTES
    ) {
      return null;
    }
    const cloudStored = obj.cloudStored === true;
    if (cloudStored) {
      if (obj.size > DRAFTS_MAX_BLOB_BYTES) return null;
      totalCloudBytes += obj.size;
      if (totalCloudBytes > DRAFTS_MAX_TOTAL_CLOUD_BYTES) return null;
    }
    const category =
      typeof obj.category === 'string' && ALLOWED_CATEGORIES.has(obj.category)
        ? (obj.category as DraftSyncNewThreadAttachment['category'])
        : 'file';
    const sha256 =
      typeof obj.sha256 === 'string' && DRAFTS_SHA256_RE.test(obj.sha256) ? obj.sha256.toLowerCase() : undefined;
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
    typeof obj.rev === 'number' && Number.isSafeInteger(obj.rev) && obj.rev >= 0 ? obj.rev : fallbackRev;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt === 0
        ? 0
        : normalizeDraftTimestamp(obj.updatedAt, nowMs)
      : fallbackUpdatedAt;
  const senderTabId = typeof obj.senderTabId === 'string' ? obj.senderTabId.slice(0, 64) : fallbackSender;
  return { rev, updatedAt, senderTabId };
}

export function parseNewThreadUpsertInput(raw: unknown, nowMs: number): ParsedNewThreadUpsertInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== 1) return null;
  if (typeof obj.prompt !== 'string' || obj.prompt.length > DRAFTS_MAX_PROMPT_CHARS) return null;
  const executorId = typeof obj.executorId === 'string' ? obj.executorId.trim().slice(0, 128) : '';
  const workingDir = typeof obj.workingDir === 'string' ? obj.workingDir.slice(0, 1024) : '';
  const modelSelection = sanitizeModelSelection(obj.modelSelection);
  const hasPermissionMode = Object.prototype.hasOwnProperty.call(obj, 'permissionMode');
  const permissionMode = sanitizePermissionMode(obj.permissionMode);
  const attachments = sanitizeNewThreadAttachments(obj.attachments ?? []);
  if (!attachments) return null;
  const updatedAt = normalizeDraftTimestamp(obj.updatedAt, nowMs);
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

export function parseThreadUpsertInput(
  raw: unknown,
  threadIdHint: string | undefined,
  senderClientId: string,
  nowMs: number,
): ParsedThreadUpsertInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawThreadId = typeof obj.threadId === 'string' ? obj.threadId : threadIdHint;
  if (typeof rawThreadId !== 'string') return null;
  const threadId = rawThreadId.trim();
  if (!threadId || threadId.length > DRAFTS_MAX_THREAD_ID_CHARS || threadId.includes('\u0000')) return null;
  if (typeof obj.text !== 'string' || obj.text.length > DRAFTS_MAX_PROMPT_CHARS) return null;
  const attachments = sanitizeUploadedAttachmentsList(obj.attachments);
  if (!attachments) return null;
  if (
    obj.stashedDrafts !== undefined &&
    (!Array.isArray(obj.stashedDrafts) || obj.stashedDrafts.length > DRAFTS_MAX_STASHED_DRAFTS)
  ) {
    return null;
  }
  const stashedDrafts: DraftSyncStashedDraft[] = [];
  if (Array.isArray(obj.stashedDrafts)) {
    for (const entry of obj.stashedDrafts) {
      if (!entry || typeof entry !== 'object') return null;
      const e = entry as Record<string, unknown>;
      if (typeof e.id !== 'string' || !e.id.trim() || e.id.length > 128) return null;
      if (e.text !== undefined && (typeof e.text !== 'string' || e.text.length > DRAFTS_MAX_PROMPT_CHARS)) {
        return null;
      }
      const stashedAtts = sanitizeUploadedAttachmentsList(e.attachments);
      if (!stashedAtts) return null;
      const createdAt =
        typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) && e.createdAt >= 0
          ? Math.floor(e.createdAt)
          : 0;
      stashedDrafts.push({
        id: e.id.trim(),
        text: typeof e.text === 'string' ? e.text : '',
        attachments: stashedAtts,
        createdAt,
        ...(e.reuploadOnRestore === true ? { reuploadOnRestore: true } : {}),
        ...(typeof e.sendClientId === 'string' && e.sendClientId.trim() && e.sendClientId.length <= 128
          ? { sendClientId: e.sendClientId.trim() }
          : {}),
      });
    }
  }
  const rev = typeof obj.rev === 'number' && Number.isSafeInteger(obj.rev) && obj.rev >= 0 ? obj.rev : 1;
  const baseServerSeq =
    typeof obj.baseServerSeq === 'number' && Number.isSafeInteger(obj.baseServerSeq) && obj.baseServerSeq >= 0
      ? obj.baseServerSeq
      : typeof obj.serverSeq === 'number' && Number.isSafeInteger(obj.serverSeq) && obj.serverSeq >= 0
        ? obj.serverSeq
        : 0;
  const updatedAt = normalizeDraftTimestamp(obj.updatedAt, nowMs);
  const rawFields =
    obj.fields && typeof obj.fields === 'object' ? (obj.fields as Record<string, unknown>) : undefined;
  return {
    threadId,
    text: obj.text,
    attachments,
    stashedDrafts,
    rev,
    baseServerSeq,
    updatedAt,
    fields: {
      text: sanitizeFieldStamp(rawFields?.text, rev, updatedAt, senderClientId, nowMs),
      attachments: sanitizeFieldStamp(rawFields?.attachments, rev, updatedAt, senderClientId, nowMs),
      stashedDrafts: sanitizeFieldStamp(rawFields?.stashedDrafts, rev, updatedAt, senderClientId, nowMs),
    },
  };
}

export function parseLegacyR2NewThreadDraft(raw: unknown): DraftSyncNewThreadRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) return null;
  const prompt = typeof obj.prompt === 'string' ? obj.prompt.slice(0, DRAFTS_MAX_PROMPT_CHARS) : '';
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
