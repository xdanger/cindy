/**
 * Persistent local + cross-browser draft synchronization for Nara's New Thread modal.
 *
 * Three-tier persistence:
 * 1. Instant cross-tab sync within the same browser (`BroadcastChannel` + `localStorage`).
 * 2. Local binary attachment persistence in IndexedDB (`nara_new_thread_draft_blobs_v1`) so
 *    closing the modal, refreshing the page, switching target Runners, or retrying failed
 *    uploads preserves both image previews and original file bytes offline.
 * 3. Cross-browser cloud sync via Nara Worker's dedicated `nara-drafts` R2 bucket
 *    (`/proxy/drafts/new-thread` + `/proxy/drafts/new-thread/blobs/:blobId`), isolated per
 *    verified `(region, accountId)`, with optimistic concurrency (`serverRev`), deletion on
 *    send/clear, and a 7-day R2 expiry lifecycle.
 */
import type { NaraAttachmentCategory, NaraSerializedAttachment } from './attachments';
import type { ModelSelectionState } from './modelPicker';
import { normalizeStoredPermissionMode, type SharedPermissionMode } from './permissionMode';
import { randomUuid } from './net/browserCrypto';
import { getOrCreateShellSingleton } from './shellHost';

const DEFAULT_CHANNEL_NAME = 'nara_new_thread_draft_sync_v1';
const STORAGE_PREFIX = 'nara_new_thread_draft_v1::';
const BLOB_DB_NAME = 'nara_new_thread_draft_blobs_v1';
const BLOB_DB_VERSION = 1;
const BLOB_STORE_NAME = 'blobs';
const BLOB_SCOPE_INDEX = 'by_scope';

export const NEW_THREAD_DRAFT_MAX_ATTACHMENTS = 20;
export const NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES = 25 * 1024 * 1024;
export const NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const NEW_THREAD_DRAFT_LOCAL_MAX_BLOB_BYTES = 50 * 1024 * 1024;
export const NEW_THREAD_DRAFT_LOCAL_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** Reuse an already-uploaded Agent-Net/OSS attachment ref for up to 20h (relay TTL is 24h). */
export const AGENT_NET_UPLOAD_REUSE_TTL_MS = 20 * 60 * 60 * 1000;

const DEFAULT_LOCAL_PERSIST_DEBOUNCE_MS = 180;
const DEFAULT_CLOUD_PUSH_DEBOUNCE_MS = 1000;
const DEFAULT_LIVE_WS_PUSH_DEBOUNCE_MS = 200;
const DEFAULT_CLOUD_PULL_COOLDOWN_MS = 10_000;
const BLOB_RETRY_BASE_DELAY_MS = 5_000;
const BLOB_RETRY_MAX_DELAY_MS = 120_000;
const BLOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export interface NewThreadDraftAttachment {
  blobId: string;
  name: string;
  size: number;
  mimeType: string;
  category: NaraAttachmentCategory;
  sha256?: string;
  cloudStored: boolean;
  uploaded?: NaraSerializedAttachment | null;
  uploadedTargetDeviceId?: string;
  uploadedAt?: number;
}

export interface NewThreadDraft {
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  permissionMode?: SharedPermissionMode | null;
  attachments: NewThreadDraftAttachment[];
  rev: number;
  serverRev: number;
  incarnationId?: string;
  mutationId?: string;
  cleared: boolean;
  updatedAt: number;
  dirty: boolean;
  pendingClearBlobIds?: string[];
}

export const EMPTY_NEW_THREAD_DRAFT: NewThreadDraft = {
  prompt: '',
  executorId: '',
  workingDir: '',
  modelSelection: null,
  attachments: [],
  rev: 0,
  serverRev: 0,
  cleared: false,
  updatedAt: 0,
  dirty: false,
};

export interface DraftCloudAuthContext {
  token: string;
  region: 'cn' | 'global';
  accountScope: string | null;
}

export type DraftCloudAuthProvider = (opts?: {
  forceRefresh?: boolean;
}) => Promise<DraftCloudAuthContext | null>;

export interface NewThreadDraftStoreOptions {
  tabId?: string;
  channelName?: string;
  localPersistDebounceMs?: number;
  cloudPushDebounceMs?: number;
  cloudPullCooldownMs?: number;
  endpointBase?: string;
  now?: () => number;
  fetchFn?: typeof fetch;
  authProvider?: DraftCloudAuthProvider;
  disableIndexedDb?: boolean;
}

export interface NewThreadDraftLiveTransport {
  readonly clientId?: string;
  isConnected(scope: string): boolean;
  upsertNewThread(
    scope: string,
    payload: {
      schemaVersion: 1;
      prompt: string;
      executorId: string;
      workingDir: string;
      modelSelection: ModelSelectionState | null;
      permissionMode?: SharedPermissionMode | null;
      attachments: NewThreadDraftAttachment[];
      updatedAt: number;
      expectedServerRev: number;
    },
  ): Promise<{ status: number; draft: unknown } | null>;
  clearNewThread(
    scope: string,
    opts: { expectedServerRev: number; updatedAt: number; blobIds?: string[] },
  ): Promise<{ status: number; draft: unknown } | null>;
}

type SyncChannelMessage =
  | {
      type: 'draft-update';
      senderTabId: string;
      scope: string;
      draft: NewThreadDraft;
      fromCloud?: boolean;
    }
  | {
      type: 'server-ack';
      senderTabId: string;
      scope: string;
      ackedRev: number;
      ackedMutationId?: string;
      serverRev: number;
      incarnationId?: string;
      cleared: boolean;
      cloudStoredBlobIds: string[];
      clearedCloudBlobIds?: string[];
      stillDirty?: boolean;
    }
  | {
      type: 'draft-sync-request';
      senderTabId: string;
      scope: string;
    }
  | {
      type: 'clear-scope';
      senderTabId: string;
      scope: string;
    };

interface StoredBlobEntry {
  key: string;
  scope: string;
  blobId: string;
  blob: Blob;
  name: string;
  mimeType: string;
  size: number;
  savedAt: number;
}

interface CloudDraftPayload {
  schemaVersion: 1;
  incarnationId?: string;
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  permissionMode?: SharedPermissionMode | null;
  attachments: NewThreadDraftAttachment[];
  serverRev: number;
  updatedAt: number;
  cleared: boolean;
}

export function makeDraftBlobId(): string {
  return `nd_${randomUuid().replace(/-/g, '')}`;
}

export function isValidDraftBlobId(id: string): boolean {
  return BLOB_ID_RE.test(id);
}

export function hasMeaningfulNewThreadDraft(
  draft: Pick<NewThreadDraft, 'prompt' | 'workingDir' | 'attachments' | 'cleared'>,
): boolean {
  if (draft.cleared) return false;
  return (
    draft.prompt.trim().length > 0 ||
    draft.workingDir.trim().length > 0 ||
    draft.attachments.length > 0
  );
}

export function isUploadedRefReusable(
  att: Pick<NewThreadDraftAttachment, 'uploaded' | 'uploadedTargetDeviceId' | 'uploadedAt'>,
  targetDeviceId: string,
  nowMs: number = Date.now(),
): boolean {
  if (!att.uploaded || !targetDeviceId) return false;
  if (att.uploadedTargetDeviceId && att.uploadedTargetDeviceId !== targetDeviceId) return false;
  if (typeof att.uploadedAt === 'number' && Number.isFinite(att.uploadedAt) && att.uploadedAt > 0) {
    if (nowMs - att.uploadedAt >= AGENT_NET_UPLOAD_REUSE_TTL_MS) return false;
  }
  return true;
}

function makeStorageKey(scope: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(scope)}`;
}

function parseStorageKey(key: string): string | null {
  if (!key.startsWith(STORAGE_PREFIX)) return null;
  try {
    const scope = decodeURIComponent(key.slice(STORAGE_PREFIX.length));
    return scope || null;
  } catch {
    return null;
  }
}

function makeBlobKey(scope: string, blobId: string): string {
  return `${scope}\u0000${blobId}`;
}

function sanitizeModelSelection(raw: unknown): ModelSelectionState | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = raw as Partial<ModelSelectionState>;
  if (
    typeof parsed.itemId === 'string' &&
    parsed.itemId.trim().length > 0 &&
    (parsed.harness === 'claude-code' ||
      parsed.harness === 'codex' ||
      parsed.harness === 'pi' ||
      parsed.harness === 'acp')
  ) {
    return {
      itemId: parsed.itemId.trim(),
      harness: parsed.harness,
      effort: typeof parsed.effort === 'string' ? parsed.effort : '',
      speed: parsed.speed === true || parsed.speed === 'ultrafast' ? parsed.speed : false,
    };
  }
  return null;
}

function sanitizeUploadedAttachment(raw: unknown): NaraSerializedAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<NaraSerializedAttachment>;
  if (
    typeof obj.name !== 'string' ||
    typeof obj.path !== 'string' ||
    !obj.path ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.size !== 'number' ||
    !Number.isSafeInteger(obj.size) ||
    obj.size <= 0
  ) {
    return null;
  }
  const category: NaraAttachmentCategory =
    obj.category === 'image' ||
    obj.category === 'pdf' ||
    obj.category === 'text' ||
    obj.category === 'office' ||
    obj.category === 'file'
      ? obj.category
      : 'file';
  return {
    id: typeof obj.id === 'string' && obj.id ? obj.id : obj.path,
    name: obj.name,
    path: obj.path,
    ext: typeof obj.ext === 'string' ? obj.ext : '',
    size: obj.size,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256 : '',
    category,
    mimeType: obj.mimeType,
    originalName:
      typeof obj.originalName === 'string' && obj.originalName ? obj.originalName : obj.name,
    ...(typeof obj.url === 'string' && obj.url ? { url: obj.url } : {}),
    ...(obj.pathOrigin === 'desktop-host' ? { pathOrigin: 'desktop-host' as const } : {}),
  };
}

function sanitizeDraftAttachment(raw: unknown): NewThreadDraftAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<NewThreadDraftAttachment>;
  if (
    typeof obj.blobId !== 'string' ||
    !BLOB_ID_RE.test(obj.blobId) ||
    typeof obj.name !== 'string' ||
    !obj.name.trim() ||
    typeof obj.size !== 'number' ||
    !Number.isSafeInteger(obj.size) ||
    obj.size <= 0
  ) {
    return null;
  }
  const category: NaraAttachmentCategory =
    obj.category === 'image' ||
    obj.category === 'pdf' ||
    obj.category === 'text' ||
    obj.category === 'office' ||
    obj.category === 'file'
      ? obj.category
      : 'file';
  const uploaded = obj.uploaded ? sanitizeUploadedAttachment(obj.uploaded) : null;
  return {
    blobId: obj.blobId,
    name: obj.name,
    size: obj.size,
    mimeType: typeof obj.mimeType === 'string' && obj.mimeType ? obj.mimeType : 'application/octet-stream',
    category,
    ...(typeof obj.sha256 === 'string' && obj.sha256 ? { sha256: obj.sha256 } : {}),
    cloudStored: obj.cloudStored === true,
    ...(uploaded ? { uploaded } : {}),
    ...(uploaded && typeof obj.uploadedTargetDeviceId === 'string' && obj.uploadedTargetDeviceId
      ? { uploadedTargetDeviceId: obj.uploadedTargetDeviceId }
      : {}),
    ...(uploaded && typeof obj.uploadedAt === 'number' && Number.isFinite(obj.uploadedAt) && obj.uploadedAt > 0
      ? { uploadedAt: Math.floor(obj.uploadedAt) }
      : {}),
  };
}

function sanitizeDraft(raw: unknown): NewThreadDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<NewThreadDraft>;
  const attachments = Array.isArray(obj.attachments)
    ? obj.attachments
        .map(sanitizeDraftAttachment)
        .filter((item): item is NewThreadDraftAttachment => item !== null)
        .slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS)
    : [];
  const rev =
    typeof obj.rev === 'number' && Number.isSafeInteger(obj.rev) && obj.rev >= 0 ? obj.rev : 0;
  const serverRev =
    typeof obj.serverRev === 'number' && Number.isSafeInteger(obj.serverRev) && obj.serverRev >= 0
      ? obj.serverRev
      : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? Math.floor(obj.updatedAt)
      : 0;
  const pendingClearBlobIds = Array.isArray(obj.pendingClearBlobIds)
    ? obj.pendingClearBlobIds
        .filter((id): id is string => typeof id === 'string' && BLOB_ID_RE.test(id))
        .slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS)
    : undefined;
  const incarnationId =
    typeof obj.incarnationId === 'string' && obj.incarnationId.trim().length > 0 && obj.incarnationId.length <= 128
      ? obj.incarnationId.trim()
      : undefined;
  const mutationId =
    typeof obj.mutationId === 'string' && obj.mutationId.trim().length > 0 && obj.mutationId.length <= 128
      ? obj.mutationId.trim()
      : undefined;
  const permissionMode = normalizeStoredPermissionMode(obj.permissionMode);
  return {
    prompt: typeof obj.prompt === 'string' ? obj.prompt : '',
    executorId: typeof obj.executorId === 'string' ? obj.executorId : '',
    workingDir: typeof obj.workingDir === 'string' ? obj.workingDir : '',
    modelSelection: sanitizeModelSelection(obj.modelSelection),
    ...(permissionMode ? { permissionMode } : {}),
    attachments,
    rev,
    serverRev,
    ...(incarnationId ? { incarnationId } : {}),
    ...(mutationId ? { mutationId } : {}),
    cleared: obj.cleared === true,
    updatedAt,
    dirty: obj.dirty === true,
    ...(pendingClearBlobIds && pendingClearBlobIds.length > 0 ? { pendingClearBlobIds } : {}),
  };
}

function sanitizeCloudPayload(raw: unknown): CloudDraftPayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<CloudDraftPayload>;
  if (obj.schemaVersion !== 1) return null;
  const sanitized = sanitizeDraft(obj);
  if (!sanitized) return null;
  return {
    schemaVersion: 1,
    ...(sanitized.incarnationId ? { incarnationId: sanitized.incarnationId } : {}),
    prompt: sanitized.prompt,
    executorId: sanitized.executorId,
    workingDir: sanitized.workingDir,
    modelSelection: sanitized.modelSelection,
    ...(sanitized.permissionMode ? { permissionMode: sanitized.permissionMode } : {}),
    attachments: sanitized.attachments,
    serverRev: sanitized.serverRev,
    updatedAt: sanitized.updatedAt,
    cleared: sanitized.cleared,
  };
}

function cloneDraft(d: NewThreadDraft): NewThreadDraft {
  return {
    prompt: d.prompt,
    executorId: d.executorId,
    workingDir: d.workingDir,
    modelSelection: d.modelSelection ? { ...d.modelSelection } : null,
    ...(d.permissionMode ? { permissionMode: d.permissionMode } : {}),
    attachments: d.attachments.map((att) => ({
      ...att,
      ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
    })),
    rev: d.rev,
    serverRev: d.serverRev,
    ...(d.incarnationId ? { incarnationId: d.incarnationId } : {}),
    ...(d.mutationId ? { mutationId: d.mutationId } : {}),
    cleared: d.cleared,
    updatedAt: d.updatedAt,
    dirty: d.dirty,
    ...(d.pendingClearBlobIds && d.pendingClearBlobIds.length > 0
      ? { pendingClearBlobIds: [...d.pendingClearBlobIds] }
      : {}),
  };
}

/**
 * Matches App.tsx's `region:userId:orgId` scope format (including personal `region:userId:`)
 * against `browserRuntime.getDiagnosticsAuthContext()`'s `region:userId` scope format.
 */
export function matchesDraftAuthScope(authScope: string | null, draftScope: string): boolean {
  if (!authScope) return true;
  return draftScope === authScope || draftScope.startsWith(`${authScope}:`);
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 15_000;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(120_000, Math.max(1_000, Math.ceil(seconds * 1000)));
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.min(120_000, Math.max(1_000, dateMs - Date.now()));
  }
  return 15_000;
}

function toFile(blob: Blob, name: string, mimeType: string): File {
  if (typeof File !== 'undefined') {
    if (blob instanceof File && blob.name === name) return blob;
    return new File([blob], name, { type: mimeType || blob.type || 'application/octet-stream' });
  }
  return Object.assign(blob, {
    name,
    lastModified: Date.now(),
    webkitRelativePath: '',
  }) as File;
}

class LocalDraftBlobStore {
  private readonly mem = new Map<string, File>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly disabled: boolean;

  constructor(disabled = false) {
    this.disabled = disabled;
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (this.disabled || typeof indexedDB === 'undefined') {
      return Promise.resolve(null);
    }
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(BLOB_DB_NAME, BLOB_DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(BLOB_STORE_NAME)) {
            const store = db.createObjectStore(BLOB_STORE_NAME, { keyPath: 'key' });
            store.createIndex(BLOB_SCOPE_INDEX, 'scope', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    return this.dbPromise;
  }

  peekMemory(scope: string, blobId: string): File | null {
    return this.mem.get(makeBlobKey(scope, blobId)) ?? null;
  }

  async put(scope: string, blobId: string, file: File): Promise<void> {
    if (!scope || !isValidDraftBlobId(blobId)) return;
    const key = makeBlobKey(scope, blobId);
    this.mem.set(key, file);
    if (file.size > NEW_THREAD_DRAFT_LOCAL_MAX_BLOB_BYTES) return;
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
        const store = tx.objectStore(BLOB_STORE_NAME);
        const entry: StoredBlobEntry = {
          key,
          scope,
          blobId,
          blob: file,
          name: file.name,
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          savedAt: Date.now(),
        };
        store.put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async get(
    scope: string,
    blobId: string,
    fallback?: { name: string; mimeType: string },
  ): Promise<File | null> {
    if (!scope || !isValidDraftBlobId(blobId)) return null;
    const key = makeBlobKey(scope, blobId);
    const inMem = this.mem.get(key);
    if (inMem) return inMem;
    const db = await this.openDb();
    if (!db) return null;
    const entry = await new Promise<StoredBlobEntry | null>((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE_NAME, 'readonly');
        const req = tx.objectStore(BLOB_STORE_NAME).get(key);
        req.onsuccess = () => resolve((req.result as StoredBlobEntry | undefined) ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (!entry?.blob) return null;
    const file = toFile(
      entry.blob,
      fallback?.name || entry.name || 'attachment',
      fallback?.mimeType || entry.mimeType || 'application/octet-stream',
    );
    this.mem.set(key, file);
    return file;
  }

  async delete(scope: string, blobId: string): Promise<void> {
    if (!scope || !blobId) return;
    const key = makeBlobKey(scope, blobId);
    this.mem.delete(key);
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
        tx.objectStore(BLOB_STORE_NAME).delete(key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async pruneScopeExcept(scope: string, keepBlobIds: ReadonlySet<string>): Promise<void> {
    if (!scope) return;
    const prefix = `${scope}\u0000`;
    for (const k of [...this.mem.keys()]) {
      if (k.startsWith(prefix)) {
        const id = k.slice(prefix.length);
        if (!keepBlobIds.has(id)) this.mem.delete(k);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
        const idx = tx.objectStore(BLOB_STORE_NAME).index(BLOB_SCOPE_INDEX);
        const req = idx.openCursor(IDBKeyRange.only(scope));
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const val = cursor.value as StoredBlobEntry | undefined;
          if (val && !keepBlobIds.has(val.blobId)) {
            cursor.delete();
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async clearScope(scope: string): Promise<void> {
    if (!scope) return;
    const matchesScope = (candidate: string) =>
      candidate === scope || candidate.startsWith(`${scope}:`);
    for (const k of [...this.mem.keys()]) {
      const sep = k.indexOf('\u0000');
      if (sep > 0 && matchesScope(k.slice(0, sep))) {
        this.mem.delete(k);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
        const store = tx.objectStore(BLOB_STORE_NAME);
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          const val = cursor.value as StoredBlobEntry | undefined;
          if (val && matchesScope(val.scope)) {
            cursor.delete();
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export class NewThreadDraftStore {
  readonly tabId: string;
  private readonly channelName: string;
  private readonly localPersistDebounceMs: number;
  private readonly cloudPushDebounceMs: number;
  private readonly cloudPullCooldownMs: number;
  private readonly endpointBase: string;
  private readonly nowFn: () => number;
  private readonly fetchFn: typeof fetch;
  private authProvider: DraftCloudAuthProvider | null;
  private liveTransport: NewThreadDraftLiveTransport | null = null;
  private readonly blobStore: LocalDraftBlobStore;

  private readonly cache = new Map<string, NewThreadDraft>();
  private readonly listeners = new Map<string, Set<(draft: NewThreadDraft) => void>>();
  private readonly localPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cloudPushTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cloudPushInFlight = new Map<string, Promise<void>>();
  private readonly cloudPushReschedule = new Set<string>();
  private readonly cloudPullInFlight = new Map<string, Promise<NewThreadDraft | null>>();
  private readonly lastCloudPullAt = new Map<string, number>();
  private readonly blobDownloadInFlight = new Map<string, Promise<File | null>>();
  private readonly blobUploadInFlight = new Map<string, Promise<boolean>>();
  private readonly blobUploadBackoff = new Map<string, { attempts: number; nextRetryAt: number }>();
  private readonly pendingOrphanBlobIds = new Map<string, Set<string>>();
  private readonly uncommittedReboundBlobIds = new Map<string, Set<string>>();
  private readonly cloudBackoffUntil = new Map<string, number>();
  private readonly scopeGeneration = new Map<string, number>();

  private channel: BroadcastChannel | null = null;
  private boundStorageHandler: ((e: StorageEvent) => void) | null = null;
  private boundFlushHandler: (() => void) | null = null;
  private started = false;

  constructor(opts: NewThreadDraftStoreOptions = {}) {
    this.tabId = opts.tabId ?? randomUuid();
    this.channelName = opts.channelName ?? DEFAULT_CHANNEL_NAME;
    this.localPersistDebounceMs = opts.localPersistDebounceMs ?? DEFAULT_LOCAL_PERSIST_DEBOUNCE_MS;
    this.cloudPushDebounceMs = opts.cloudPushDebounceMs ?? DEFAULT_CLOUD_PUSH_DEBOUNCE_MS;
    this.cloudPullCooldownMs = opts.cloudPullCooldownMs ?? DEFAULT_CLOUD_PULL_COOLDOWN_MS;
    this.endpointBase = (opts.endpointBase ?? '/proxy/drafts/new-thread').replace(/\/+$/, '');
    this.nowFn = opts.now ?? (() => Date.now());
    this.fetchFn =
      opts.fetchFn ??
      ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    this.authProvider = opts.authProvider ?? null;
    this.blobStore = new LocalDraftBlobStore(opts.disableIndexedDb === true);
  }

  setAuthProvider(provider: DraftCloudAuthProvider | null): void {
    this.authProvider = provider;
  }

  setLiveTransport(transport: NewThreadDraftLiveTransport | null): void {
    this.liveTransport = transport;
  }

  private resolveOwnLiveClientId(scope: string): string | null {
    // Only attach our own live WS clientId on HTTP fallbacks/keepalives from the tab that owns
    // the socket (so Leader keepalives do not self-echo, while Follower HTTP writes that win a
    // race are still delivered authoritatively to Leader over WS).
    if (this.liveTransport?.isConnected(scope) && this.liveTransport.clientId) {
      return this.liveTransport.clientId;
    }
    return null;
  }

  /**
   * Reconciles a live `DraftSyncHub` WebSocket snapshot or `new-thread-updated` event into
   * local cache, `localStorage`, sibling tabs, and open modal listeners.
   */
  applyCloudDraft(scope: string, rawCloud: unknown): NewThreadDraft | null {
    if (!scope) return null;
    this.ensureStarted();
    const local = this.cache.get(scope) ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;
    if (rawCloud === null || rawCloud === undefined) {
      if (local.dirty && hasMeaningfulNewThreadDraft(local)) {
        this.scheduleCloudPush(scope);
      }
      return cloneDraft(local);
    }
    const cloud = sanitizeCloudPayload(rawCloud);
    if (!cloud) return null;
    return this.reconcileWithCloud(scope, local, cloud);
  }

  private getScopeGen(scope: string): number {
    const existing = this.scopeGeneration.get(scope);
    if (existing !== undefined) return existing;
    this.scopeGeneration.set(scope, 0);
    return 0;
  }

  private bumpScopeGen(scope: string): number {
    const next = this.getScopeGen(scope) + 1;
    this.scopeGeneration.set(scope, next);
    return next;
  }

  private invalidateMatchingScopes(scope: string): void {
    const matchesScope = (candidate: string) =>
      candidate === scope || candidate.startsWith(`${scope}:`);
    const matched = new Set<string>([scope]);
    for (const k of this.cache.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.scopeGeneration.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.cloudPullInFlight.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.cloudPushInFlight.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.localPersistTimers.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.cloudPushTimers.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.cloudPushReschedule) if (matchesScope(k)) matched.add(k);
    for (const k of this.lastCloudPullAt.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.cloudBackoffUntil.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.pendingOrphanBlobIds.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.uncommittedReboundBlobIds.keys()) if (matchesScope(k)) matched.add(k);
    for (const k of this.listeners.keys()) if (matchesScope(k)) matched.add(k);

    for (const k of matched) {
      const hadCachedOrListener = this.cache.has(k) || this.listeners.has(k);
      this.bumpScopeGen(k);
      this.cancelLocalPersistTimer(k);
      this.cancelCloudPushTimer(k);
      this.cloudPushReschedule.delete(k);
      this.lastCloudPullAt.delete(k);
      this.cloudBackoffUntil.delete(k);
      this.pendingOrphanBlobIds.delete(k);
      this.uncommittedReboundBlobIds.delete(k);
      this.cache.delete(k);
      if (hadCachedOrListener) {
        this.emitToListeners(k, EMPTY_NEW_THREAD_DRAFT);
      }
    }
    for (const k of [...this.blobUploadBackoff.keys()]) {
      const sep = k.indexOf('\u0000');
      if (sep > 0 && matchesScope(k.slice(0, sep))) {
        this.blobUploadBackoff.delete(k);
      }
    }
  }

  private ensureStarted(): void {
    if (this.started) return;
    this.started = true;

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(this.channelName);
        this.channel.onmessage = (ev: MessageEvent<SyncChannelMessage>) => {
          this.handleChannelMessage(ev.data);
        };
      } catch {
        this.channel = null;
      }
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.boundStorageHandler = (ev: StorageEvent) => {
        if (!ev.key || !ev.newValue) return;
        const scope = parseStorageKey(ev.key);
        if (!scope) return;
        try {
          const parsed = sanitizeDraft(JSON.parse(ev.newValue));
          if (parsed) {
            this.applySiblingDraft(scope, parsed);
          }
        } catch {
          // ignore malformed entries
        }
      };
      this.boundFlushHandler = () => {
        this.flushPendingLocalPersists();
        for (const [scope, draft] of this.cache.entries()) {
          if (draft.dirty && (draft.cleared || hasMeaningfulNewThreadDraft(draft))) {
            this.cancelCloudPushTimer(scope);
            void this.pushToCloud(scope, { keepalive: true });
          }
        }
      };
      window.addEventListener('storage', this.boundStorageHandler);
      window.addEventListener('pagehide', this.boundFlushHandler);
      window.addEventListener('beforeunload', this.boundFlushHandler);
    }
  }

  getDraft(scope: string): NewThreadDraft {
    if (!scope) return cloneDraft(EMPTY_NEW_THREAD_DRAFT);
    this.ensureStarted();
    const cached = this.cache.get(scope);
    if (cached) return cloneDraft(cached);
    const loaded = this.readFromStorage(scope);
    if (loaded) {
      this.cache.set(scope, loaded);
      return cloneDraft(loaded);
    }
    return cloneDraft(EMPTY_NEW_THREAD_DRAFT);
  }

  subscribe(scope: string, listener: (draft: NewThreadDraft) => void): () => void {
    if (!scope) return () => undefined;
    this.ensureStarted();
    let set = this.listeners.get(scope);
    if (!set) {
      set = new Set();
      this.listeners.set(scope, set);
    }
    set.add(listener);
    if (!this.cache.has(scope)) {
      this.broadcast({ type: 'draft-sync-request', senderTabId: this.tabId, scope });
    }
    return () => {
      const cur = this.listeners.get(scope);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) this.listeners.delete(scope);
    };
  }

  async putLocalBlob(scope: string, blobId: string, file: File): Promise<void> {
    if (!scope || !isValidDraftBlobId(blobId)) return;
    await this.blobStore.put(scope, blobId, file);
  }

  peekLocalBlob(scope: string, blobId: string): File | null {
    if (!scope || !isValidDraftBlobId(blobId)) return null;
    return this.blobStore.peekMemory(scope, blobId);
  }

  async getLocalBlob(
    scope: string,
    blobId: string,
    fallback?: { name: string; mimeType: string },
  ): Promise<File | null> {
    if (!scope || !isValidDraftBlobId(blobId)) return null;
    return this.blobStore.get(scope, blobId, fallback);
  }

  async ensureAttachmentFile(
    scope: string,
    att: Pick<NewThreadDraftAttachment, 'blobId' | 'name' | 'mimeType' | 'cloudStored'>,
    opts?: { allowCloudDownload?: boolean },
  ): Promise<File | null> {
    if (!scope || !isValidDraftBlobId(att.blobId)) return null;
    const local = await this.blobStore.get(scope, att.blobId, {
      name: att.name,
      mimeType: att.mimeType,
    });
    if (local) return local;
    if (!att.cloudStored || opts?.allowCloudDownload === false) return null;

    const inflightKey = makeBlobKey(scope, att.blobId);
    const existing = this.blobDownloadInFlight.get(inflightKey);
    if (existing) return existing;

    const gen = this.getScopeGen(scope);
    const task = (async (): Promise<File | null> => {
      const res = await this.authedFetch(
        scope,
        (region) =>
          `${this.endpointBase}/blobs/${encodeURIComponent(att.blobId)}?region=${encodeURIComponent(region)}`,
        { method: 'GET' },
      );
      if (!res || !res.ok) return null;
      const blob = await res.blob();
      if (this.getScopeGen(scope) !== gen || blob.size <= 0) return null;
      const file = toFile(blob, att.name, att.mimeType || blob.type || 'application/octet-stream');
      await this.blobStore.put(scope, att.blobId, file);
      return file;
    })()
      .catch(() => null)
      .finally(() => {
        if (this.blobDownloadInFlight.get(inflightKey) === task) {
          this.blobDownloadInFlight.delete(inflightKey);
        }
      });
    this.blobDownloadInFlight.set(inflightKey, task);
    return task;
  }

  updateDraft(
    scope: string,
    patch: {
      prompt?: string;
      executorId?: string;
      workingDir?: string;
      modelSelection?: ModelSelectionState | null;
      permissionMode?: SharedPermissionMode | null;
      attachments?: readonly NewThreadDraftAttachment[];
    },
    opts?: { immediatePersist?: boolean; immediateCloudPush?: boolean; skipCloudPush?: boolean },
  ): NewThreadDraft {
    if (!scope) return cloneDraft(EMPTY_NEW_THREAD_DRAFT);
    this.ensureStarted();
    const cachedPrev = this.cache.get(scope);
    const prev = cachedPrev ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;
    // Keep local edit timestamps strictly monotonic above an already-observed/synced draft so a
    // slower local clock editing on top of a clock-ahead peer's draft/tombstone preserves strict
    // ordering across successive keystrokes (preventing an earlier in-flight HTTP PUT from
    // matching and overwriting newer typing). `clearDraft` still uses real wall-clock time so
    // uncommitted edits can never synthetically authorize deleting an unseen peer save.
    const rawNow = this.nowFn();
    const preserveMonotonicFloor = prev.updatedAt > 0 && (cachedPrev !== undefined || !prev.dirty);
    const now = Math.max(rawNow, preserveMonotonicFloor ? prev.updatedAt + 1 : 0);
    const prevByBlobId = new Map(prev.attachments.map((att) => [att.blobId, att]));
    const nextAttachments =
      patch.attachments !== undefined
        ? patch.attachments
            .slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS)
            .map((att) => ({
              ...att,
              cloudStored: att.cloudStored || prevByBlobId.get(att.blobId)?.cloudStored === true,
              ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
            }))
        : prev.attachments.map((att) => ({
            ...att,
            ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
          }));
    const nextPermissionMode =
      patch.permissionMode !== undefined
        ? normalizeStoredPermissionMode(patch.permissionMode)
        : normalizeStoredPermissionMode(prev.permissionMode);
    const next: NewThreadDraft = {
      prompt: patch.prompt !== undefined ? patch.prompt : prev.prompt,
      executorId: patch.executorId !== undefined ? patch.executorId : prev.executorId,
      workingDir: patch.workingDir !== undefined ? patch.workingDir : prev.workingDir,
      modelSelection:
        patch.modelSelection !== undefined
          ? patch.modelSelection
            ? { ...patch.modelSelection }
            : null
          : prev.modelSelection
            ? { ...prev.modelSelection }
            : null,
      ...(nextPermissionMode ? { permissionMode: nextPermissionMode } : {}),
      attachments: nextAttachments,
      rev: prev.rev + 1,
      serverRev: prev.serverRev,
      ...(prev.incarnationId ? { incarnationId: prev.incarnationId } : {}),
      mutationId: randomUuid(),
      cleared: false,
      updatedAt: now,
      dirty: true,
    };

    const keepIds = new Set(next.attachments.map((a) => a.blobId));
    for (const prevAtt of prev.attachments) {
      if (!keepIds.has(prevAtt.blobId)) {
        void this.blobStore.delete(scope, prevAtt.blobId);
      }
    }

    this.cache.set(scope, next);
    this.broadcast({ type: 'draft-update', senderTabId: this.tabId, scope, draft: next });

    if (opts?.immediatePersist) {
      this.cancelLocalPersistTimer(scope);
      this.writeToStorage(scope, next);
    } else {
      this.scheduleLocalPersist(scope);
    }

    if (!opts?.skipCloudPush) {
      if (hasMeaningfulNewThreadDraft(next)) {
        if (opts?.immediateCloudPush) {
          this.cancelCloudPushTimer(scope);
          void this.pushToCloud(scope);
        } else {
          this.scheduleCloudPush(scope);
        }
      } else if (prev.serverRev > 0 || hasMeaningfulNewThreadDraft(prev)) {
        // User manually deleted all content/attachments from a previously synced draft:
        // convert to a pending cloud clear serialized through the single cloud mutation queue.
        // Use real wall-clock time so uncommitted edits never synthetically authorize deleting an unseen peer save.
        const clearedDraft: NewThreadDraft = {
          ...next,
          cleared: true,
          dirty: true,
          updatedAt: rawNow,
          pendingClearBlobIds: prev.attachments.map((a) => a.blobId),
        };
        this.cache.set(scope, clearedDraft);
        this.writeToStorage(scope, clearedDraft);
        this.broadcast({ type: 'draft-update', senderTabId: this.tabId, scope, draft: clearedDraft });
        this.cancelCloudPushTimer(scope);
        void this.pushToCloud(scope);
        return cloneDraft(clearedDraft);
      }
    }

    return cloneDraft(next);
  }

  clearDraft(
    scope: string,
    opts?: { syncCloud?: boolean; keepExecutorAndModel?: boolean },
  ): NewThreadDraft {
    if (!scope) return cloneDraft(EMPTY_NEW_THREAD_DRAFT);
    this.ensureStarted();
    const prev = this.cache.get(scope) ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;
    const prevBlobIds = [
      ...new Set([
        ...prev.attachments.map((a) => a.blobId),
        ...(prev.pendingClearBlobIds ?? []),
      ]),
    ];
    // Use real wall-clock time for clears so synthetic edit timestamps never authorize rebasing
    // a DELETE over an unseen draft committed by another browser.
    const now = this.nowFn();
    const shouldSyncCloud = opts?.syncCloud !== false;
    const next: NewThreadDraft = {
      prompt: '',
      executorId: opts?.keepExecutorAndModel ? prev.executorId : '',
      workingDir: '',
      modelSelection: opts?.keepExecutorAndModel && prev.modelSelection ? { ...prev.modelSelection } : null,
      attachments: [],
      rev: prev.rev + 1,
      serverRev: prev.serverRev,
      ...(prev.incarnationId ? { incarnationId: prev.incarnationId } : {}),
      mutationId: randomUuid(),
      cleared: true,
      updatedAt: now,
      dirty: shouldSyncCloud,
      ...(shouldSyncCloud && prevBlobIds.length > 0 ? { pendingClearBlobIds: prevBlobIds } : {}),
    };
    this.cancelLocalPersistTimer(scope);
    this.cancelCloudPushTimer(scope);
    this.cache.set(scope, next);
    this.writeToStorage(scope, next);
    void this.blobStore.pruneScopeExcept(scope, new Set());
    this.broadcast({ type: 'draft-update', senderTabId: this.tabId, scope, draft: next });

    if (shouldSyncCloud) {
      void this.pushToCloud(scope);
    }
    return cloneDraft(next);
  }

  async flushCloudSync(scope: string): Promise<void> {
    if (!scope) return;
    this.flushPendingLocalPersists();
    const draft = this.cache.get(scope);
    if (!draft || !draft.dirty) return;
    this.cancelCloudPushTimer(scope);
    if (!draft.cleared && !hasMeaningfulNewThreadDraft(draft)) return;
    await this.pushToCloud(scope);
    const followUp = this.cloudPushInFlight.get(scope);
    if (followUp) {
      await followUp;
    }
  }

  pullFromCloud(scope: string, opts?: { force?: boolean }): Promise<NewThreadDraft | null> {
    if (!scope || !this.authProvider) return Promise.resolve(null);
    this.ensureStarted();
    const now = this.nowFn();
    const backoffUntil = this.cloudBackoffUntil.get(scope) ?? 0;
    if (backoffUntil > now) return Promise.resolve(null);

    const existing = this.cloudPullInFlight.get(scope);
    if (existing) return existing;

    const lastPull = this.lastCloudPullAt.get(scope) ?? 0;
    if (!opts?.force && now - lastPull < this.cloudPullCooldownMs) {
      return Promise.resolve(this.getDraft(scope));
    }

    const gen = this.getScopeGen(scope);
    const initialLocal = this.cache.get(scope) ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;
    const pullStartedRev = initialLocal.rev;
    const pullStartedMutationId = initialLocal.mutationId;
    const task = (async (): Promise<NewThreadDraft | null> => {
      this.lastCloudPullAt.set(scope, this.nowFn());
      const res = await this.authedFetch(
        scope,
        (region) => `${this.endpointBase}?region=${encodeURIComponent(region)}`,
        { method: 'GET' },
      );
      if (!res || !res.ok || this.getScopeGen(scope) !== gen) return null;
      const body = (await res.json().catch(() => null)) as { draft?: unknown } | null;
      if (this.getScopeGen(scope) !== gen) return null;

      const cloud = body?.draft ? sanitizeCloudPayload(body.draft) : null;
      const local = this.cache.get(scope) ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;

      if (!cloud) {
        const noInterveningMutation =
          local.rev === pullStartedRev && local.mutationId === pullStartedMutationId;
        if (
          local.dirty &&
          local.cleared &&
          noInterveningMutation &&
          !this.cloudPushInFlight.has(scope)
        ) {
          // Server has no draft at all and no local edit/clear/push raced our GET -> pending clear is satisfied.
          const settled: NewThreadDraft = {
            ...cloneDraft(local),
            dirty: false,
            pendingClearBlobIds: undefined,
          };
          this.cache.set(scope, settled);
          this.writeToStorage(scope, settled);
          return cloneDraft(settled);
        }
        if (local.dirty && hasMeaningfulNewThreadDraft(local)) {
          this.scheduleCloudPush(scope);
        }
        return cloneDraft(local);
      }

      return this.reconcileWithCloud(scope, local, cloud);
    })()
      .catch(() => null)
      .finally(() => {
        if (this.cloudPullInFlight.get(scope) === task) {
          this.cloudPullInFlight.delete(scope);
        }
      });

    this.cloudPullInFlight.set(scope, task);
    return task;
  }

  clearScope(scope: string): void {
    if (!scope) return;
    this.ensureStarted();
    this.invalidateMatchingScopes(scope);
    this.clearStorageScope(scope);
    void this.blobStore.clearScope(scope);
    this.broadcast({ type: 'clear-scope', senderTabId: this.tabId, scope });
  }

  flushPendingLocalPersists(): void {
    for (const [scope, timer] of [...this.localPersistTimers.entries()]) {
      clearTimeout(timer);
      this.localPersistTimers.delete(scope);
      const draft = this.cache.get(scope);
      if (draft) {
        this.writeToStorage(scope, draft);
      }
    }
  }

  dispose(): void {
    this.flushPendingLocalPersists();
    for (const timer of this.cloudPushTimers.values()) clearTimeout(timer);
    this.cloudPushTimers.clear();
    this.cloudPushReschedule.clear();
    this.started = false;
    try {
      this.channel?.close();
    } catch {
      // ignore
    }
    this.channel = null;
    if (typeof window !== 'undefined') {
      if (this.boundStorageHandler) {
        window.removeEventListener('storage', this.boundStorageHandler);
      }
      if (this.boundFlushHandler) {
        window.removeEventListener('pagehide', this.boundFlushHandler);
        window.removeEventListener('beforeunload', this.boundFlushHandler);
      }
    }
    this.boundStorageHandler = null;
    this.boundFlushHandler = null;
  }

  private reconcileWithCloud(
    scope: string,
    local: NewThreadDraft,
    cloud: CloudDraftPayload,
  ): NewThreadDraft {
    const localHasContent = hasMeaningfulNewThreadDraft(local);
    const isNewIncarnation = Boolean(
      cloud.incarnationId &&
        ((local.incarnationId && cloud.incarnationId !== local.incarnationId) ||
          (!local.incarnationId && local.serverRev > 0 && cloud.serverRev < local.serverRev)),
    );
    const cloudIsNewerRev = !isNewIncarnation && cloud.serverRev > local.serverRev;
    const cloudNewerOrLocalClean = !local.dirty || cloud.updatedAt >= local.updatedAt;
    // Handle R2 7-day lifecycle expiration: when the server object expires and another browser
    // recreates a fresh draft or tombstone starting back at `serverRev: 1` (with a new
    // `incarnationId`), a clean local browser holding an older `serverRev` must adopt the
    // strictly newer cloud state rather than ignoring it forever.
    const cloudRecreatedAfterExpiry =
      !local.dirty &&
      cloud.updatedAt > local.updatedAt &&
      (isNewIncarnation || cloud.serverRev <= local.serverRev);
    const nextRebasedServerRev = isNewIncarnation
      ? cloud.serverRev
      : Math.max(local.serverRev, cloud.serverRev);
    const nextIncarnationId = cloud.incarnationId ?? local.incarnationId;

    if (cloud.cleared) {
      if (local.cleared && local.dirty) {
        // Only settle a pending local clear when the cloud tombstone actually covers or supersedes
        // the pending clear's revision & timestamp (prevents an older in-flight GET from cancelling a newer clear).
        const tombstoneCoversClear = isNewIncarnation
          ? cloud.updatedAt >= local.updatedAt
          : cloud.serverRev > local.serverRev ||
            (cloud.serverRev === local.serverRev && cloud.updatedAt >= local.updatedAt);
        if (tombstoneCoversClear) {
          const settled: NewThreadDraft = {
            ...cloneDraft(local),
            serverRev: nextRebasedServerRev,
            ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
            dirty: false,
            pendingClearBlobIds: undefined,
          };
          this.cache.set(scope, settled);
          this.writeToStorage(scope, settled);
          return cloneDraft(settled);
        }
        return cloneDraft(local);
      }
      if (
        (cloudIsNewerRev || cloudRecreatedAfterExpiry || (isNewIncarnation && cloudNewerOrLocalClean)) &&
        (!local.dirty || !localHasContent || cloud.updatedAt > local.updatedAt)
      ) {
        const adopted: NewThreadDraft = {
          prompt: '',
          executorId: local.executorId,
          workingDir: '',
          modelSelection: local.modelSelection ? { ...local.modelSelection } : null,
          attachments: [],
          rev: local.rev + 1,
          serverRev: cloud.serverRev,
          ...(cloud.incarnationId ? { incarnationId: cloud.incarnationId } : {}),
          cleared: true,
          updatedAt: cloud.updatedAt,
          dirty: false,
        };
        this.commitAdoptedDraft(scope, adopted);
        return cloneDraft(adopted);
      }
      if (local.dirty && localHasContent) {
        const rebased: NewThreadDraft = {
          ...cloneDraft(local),
          serverRev: nextRebasedServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
        };
        this.cache.set(scope, rebased);
        this.writeToStorage(scope, rebased);
        this.scheduleCloudPush(scope);
        return cloneDraft(rebased);
      }
      return cloneDraft(local);
    }

    // Reconcile a pending local clear against a non-cleared cloud draft:
    // - If we already observed the cloud draft (`local.serverRev > 0`) and the cloud revision is
    //   equal (in the same incarnation) OR older than our clear, advance serverRev and retry DELETE
    //   so sent drafts don't linger.
    // - If `local.serverRev === 0` (never observed cloud) or another browser wrote a strictly newer
    //   draft AFTER our clear, fall through and preserve their draft.
    if (local.cleared && local.dirty && local.serverRev > 0) {
      if (
        (!isNewIncarnation && cloud.serverRev === local.serverRev) ||
        cloud.updatedAt < local.updatedAt
      ) {
        const rebasedClear: NewThreadDraft = {
          ...cloneDraft(local),
          serverRev: nextRebasedServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
        };
        this.cache.set(scope, rebasedClear);
        this.writeToStorage(scope, rebasedClear);
        this.scheduleCloudPush(scope);
        return cloneDraft(rebasedClear);
      }
    }

    if (
      (cloudIsNewerRev && cloudNewerOrLocalClean) ||
      cloudRecreatedAfterExpiry ||
      (isNewIncarnation && cloudNewerOrLocalClean) ||
      (!localHasContent && !local.cleared && (isNewIncarnation || cloud.serverRev >= local.serverRev))
    ) {
      const adopted: NewThreadDraft = {
        prompt: cloud.prompt,
        executorId: cloud.executorId,
        workingDir: cloud.workingDir,
        modelSelection: cloud.modelSelection ? { ...cloud.modelSelection } : null,
        ...(cloud.permissionMode ? { permissionMode: cloud.permissionMode } : {}),
        attachments: cloud.attachments.map((att) => ({
          ...att,
          ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
        })),
        rev: local.rev + 1,
        serverRev: cloud.serverRev,
        ...(cloud.incarnationId ? { incarnationId: cloud.incarnationId } : {}),
        cleared: false,
        updatedAt: cloud.updatedAt,
        dirty: false,
      };
      this.commitAdoptedDraft(scope, adopted);
      return cloneDraft(adopted);
    }

    if (local.dirty && localHasContent) {
      const rebased: NewThreadDraft = {
        ...cloneDraft(local),
        serverRev: nextRebasedServerRev,
        ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
      };
      this.cache.set(scope, rebased);
      this.writeToStorage(scope, rebased);
      this.scheduleCloudPush(scope);
      return cloneDraft(rebased);
    }

    return cloneDraft(local);
  }

  private commitAdoptedDraft(scope: string, adopted: NewThreadDraft): void {
    this.cancelLocalPersistTimer(scope);
    this.cancelCloudPushTimer(scope);
    this.cache.set(scope, adopted);
    this.writeToStorage(scope, adopted);
    const keepIds = new Set(adopted.attachments.map((a) => a.blobId));
    void this.blobStore.pruneScopeExcept(scope, keepIds);
    this.broadcast({
      type: 'draft-update',
      senderTabId: this.tabId,
      scope,
      draft: adopted,
      fromCloud: true,
    });
    this.emitToListeners(scope, adopted);
  }

  /**
   * Returns `null` when no eligible unuploaded local blobs remain within the 50 MiB cloud quota,
   * `0` when at least one eligible blob is ready to upload immediately, or a positive delay (ms)
   * until the earliest failed blob's backoff window expires.
   */
  private nextEligibleBlobDelayMs(
    scope: string,
    attachments: readonly NewThreadDraftAttachment[],
    nowMs: number,
  ): number | null {
    let totalCloudBytes = attachments
      .filter((att) => att.cloudStored)
      .reduce((sum, att) => sum + att.size, 0);
    let minDelay: number | null = null;
    for (const att of attachments) {
      if (att.cloudStored) continue;
      if (att.size > NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES) continue;
      if (totalCloudBytes + att.size > NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES) continue;
      totalCloudBytes += att.size;
      if (!this.blobStore.peekMemory(scope, att.blobId)) continue;
      const backoff = this.blobUploadBackoff.get(makeBlobKey(scope, att.blobId));
      const delay = backoff && backoff.nextRetryAt > nowMs ? backoff.nextRetryAt - nowMs : 0;
      if (minDelay === null || delay < minDelay) {
        minDelay = delay;
      }
    }
    return minDelay;
  }

  private async pushToCloud(scope: string, opts?: { keepalive?: boolean }): Promise<void> {
    if (!scope || !this.authProvider) return;
    const now = this.nowFn();
    const backoffUntil = this.cloudBackoffUntil.get(scope) ?? 0;
    if (backoffUntil > now) {
      const pending = this.cache.get(scope);
      if (pending?.dirty && (pending.cleared || hasMeaningfulNewThreadDraft(pending))) {
        this.scheduleCloudPush(scope, Math.max(this.cloudPushDebounceMs, backoffUntil - now));
      }
      return;
    }

    if (this.cloudPushInFlight.has(scope)) {
      this.cloudPushReschedule.add(scope);
      return this.cloudPushInFlight.get(scope)!;
    }

    const gen = this.getScopeGen(scope);
    const task = (async () => {
      const snapshot = this.cache.get(scope);
      if (!snapshot || !snapshot.dirty) {
        return;
      }

      // Serialized cloud clear path: runs in the same queue after any in-flight PUT finishes.
      if (snapshot.cleared) {
        await this.executeSerializedCloudClear(scope, gen, snapshot, opts);
        return;
      }

      if (!hasMeaningfulNewThreadDraft(snapshot)) {
        return;
      }

      // Clean up any previously orphaned mid-upload blobs first so they do not eat into R2 quota.
      if (!opts?.keepalive) {
        await this.flushOrphanCloudBlobs(scope, gen);
        if (this.getScopeGen(scope) !== gen) return;
      }

      // Upload any eligible local attachment blobs that fit within the cloud R2 caps first.
      const attachmentsToSync = snapshot.attachments.map((att) => ({
        ...att,
        ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
      }));
      let totalCloudBytes = attachmentsToSync
        .filter((att) => att.cloudStored)
        .reduce((sum, att) => sum + att.size, 0);
      const newlyUploadedIds: string[] = [];

      if (!opts?.keepalive) {
        for (const att of attachmentsToSync) {
          if (this.getScopeGen(scope) !== gen) return;
          if (att.cloudStored) continue;
          if (att.size > NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES) continue;
          if (totalCloudBytes + att.size > NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES) continue;
          const failKey = makeBlobKey(scope, att.blobId);
          const backoff = this.blobUploadBackoff.get(failKey);
          if (backoff && backoff.nextRetryAt > this.nowFn()) continue;
          const file = await this.blobStore.get(scope, att.blobId, {
            name: att.name,
            mimeType: att.mimeType,
          });
          if (!file || this.getScopeGen(scope) !== gen) continue;
          const ok = await this.uploadCloudBlob(scope, att.blobId, file, att.sha256);
          if (this.getScopeGen(scope) !== gen) return;
          if (ok) {
            att.cloudStored = true;
            totalCloudBytes += att.size;
            newlyUploadedIds.push(att.blobId);
            this.blobUploadBackoff.delete(failKey);
          } else {
            const attempts = (backoff?.attempts ?? 0) + 1;
            const retryDelay = Math.min(
              BLOB_RETRY_MAX_DELAY_MS,
              BLOB_RETRY_BASE_DELAY_MS * Math.pow(3, Math.min(attempts - 1, 4)),
            );
            this.blobUploadBackoff.set(failKey, {
              attempts,
              nextRetryAt: this.nowFn() + retryDelay,
            });
          }
        }
      }

      if (this.getScopeGen(scope) !== gen) return;

      // Reflect cloudStored flags back into latest cached draft before metadata PUT,
      // then re-snapshot latest draft so any edits, removals, or clears made during blob upload are respected.
      // Any freshly uploaded blob that was removed from the draft while its upload was in flight
      // must be deleted from R2 so it does not leak against the 50 MiB / 20-blob account quota.
      if (newlyUploadedIds.length > 0) {
        const latestBeforePut = this.cache.get(scope);
        const liveIds = new Set(
          latestBeforePut && !latestBeforePut.cleared
            ? latestBeforePut.attachments.map((a) => a.blobId)
            : [],
        );
        const orphanIds = newlyUploadedIds.filter((id) => !liveIds.has(id));
        if (orphanIds.length > 0) {
          let orphanSet = this.pendingOrphanBlobIds.get(scope);
          if (!orphanSet) {
            orphanSet = new Set();
            this.pendingOrphanBlobIds.set(scope, orphanSet);
          }
          for (const id of orphanIds) orphanSet.add(id);
        }
        if (latestBeforePut && !latestBeforePut.cleared) {
          const uploadedSet = new Set(newlyUploadedIds);
          const updatedLatest: NewThreadDraft = {
            ...latestBeforePut,
            attachments: latestBeforePut.attachments.map((a) => ({
              ...a,
              cloudStored: a.cloudStored || uploadedSet.has(a.blobId),
            })),
          };
          this.cache.set(scope, updatedLatest);
          this.writeToStorage(scope, updatedLatest);
        } else if (latestBeforePut?.cleared && orphanIds.length > 0) {
          const withOrphans: NewThreadDraft = {
            ...latestBeforePut,
            pendingClearBlobIds: [
              ...new Set([...(latestBeforePut.pendingClearBlobIds ?? []), ...orphanIds]),
            ],
          };
          this.cache.set(scope, withOrphans);
          this.writeToStorage(scope, withOrphans);
        }
        if (orphanIds.length > 0 && !opts?.keepalive) {
          await this.flushOrphanCloudBlobs(scope, gen);
          if (this.getScopeGen(scope) !== gen) return;
        }
      }

      const currentForPut = this.cache.get(scope);
      if (!currentForPut) return;
      if (currentForPut.cleared) {
        if (currentForPut.dirty) {
          this.cloudPushReschedule.add(scope);
        }
        return;
      }
      if (!hasMeaningfulNewThreadDraft(currentForPut)) return;

      const putRev = currentForPut.rev;
      const putMutationId = currentForPut.mutationId;
      const putAttachments = currentForPut.attachments.map((att) => ({
        ...att,
        ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
      }));

      const sendPut = async (
        expectedServerRev: number,
      ): Promise<{ ok: boolean; status: number; draft: unknown } | null> => {
        const putPayload = {
          schemaVersion: 1 as const,
          prompt: currentForPut.prompt,
          executorId: currentForPut.executorId,
          workingDir: currentForPut.workingDir,
          modelSelection: currentForPut.modelSelection,
          permissionMode: currentForPut.permissionMode ?? null,
          attachments: putAttachments,
          updatedAt: currentForPut.updatedAt,
          expectedServerRev,
        };
        if (!opts?.keepalive && this.liveTransport?.isConnected(scope)) {
          const wsRes = await this.liveTransport.upsertNewThread(scope, putPayload);
          if (wsRes) {
            return {
              ok: wsRes.status >= 200 && wsRes.status < 300,
              status: wsRes.status,
              draft: wsRes.draft,
            };
          }
        }
        const httpClientId = this.resolveOwnLiveClientId(scope);
        const httpRes = await this.authedFetch(
          scope,
          (region) => {
            const params = new URLSearchParams({ region });
            if (httpClientId) params.set('clientId', httpClientId);
            return `${this.endpointBase}?${params.toString()}`;
          },
          {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            keepalive: opts?.keepalive === true,
            body: JSON.stringify(putPayload),
          },
        );
        if (!httpRes) return null;
        const parsed = (await httpRes.json().catch(() => null)) as { draft?: unknown } | null;
        return { ok: httpRes.ok, status: httpRes.status, draft: parsed?.draft ?? null };
      };

      let res = await sendPut(currentForPut.serverRev);
      if (!res || this.getScopeGen(scope) !== gen) return;

      if (res.status === 409) {
        if (this.getScopeGen(scope) !== gen) return;
        const remote = res.draft ? sanitizeCloudPayload(res.draft) : null;
        if (!remote) {
          res = await sendPut(0);
          if (!res || this.getScopeGen(scope) !== gen) return;
        } else {
          const latestLocal = this.cache.get(scope) ?? currentForPut;
          const newlyUploadedSet = new Set(newlyUploadedIds);
          if (latestLocal.cleared) {
            // Local draft was cleared while PUT was in flight; enqueue any newly uploaded blobs
            // for deletion and let the serialized clear reconcile next.
            if (newlyUploadedIds.length > 0) {
              let orphanSet = this.pendingOrphanBlobIds.get(scope);
              if (!orphanSet) {
                orphanSet = new Set();
                this.pendingOrphanBlobIds.set(scope, orphanSet);
              }
              for (const id of newlyUploadedIds) orphanSet.add(id);
            }
            this.cloudPushReschedule.add(scope);
            return;
          }
          if (remote.updatedAt > latestLocal.updatedAt) {
            this.reconcileWithCloud(scope, latestLocal, remote);
            if (newlyUploadedIds.length > 0) {
              const adoptedIds = new Set(remote.attachments.map((att) => att.blobId));
              const orphanedByConflict = newlyUploadedIds.filter((id) => !adoptedIds.has(id));
              if (orphanedByConflict.length > 0) {
                let orphanSet = this.pendingOrphanBlobIds.get(scope);
                if (!orphanSet) {
                  orphanSet = new Set();
                  this.pendingOrphanBlobIds.set(scope, orphanSet);
                }
                for (const id of orphanedByConflict) orphanSet.add(id);
                if (!opts?.keepalive) {
                  await this.flushOrphanCloudBlobs(scope, gen);
                }
              }
            }
            return;
          }
          // If the remote draft removed (or never referenced) a previously stored blob that we still
          // mark cloudStored, the remote writer's cleanup may have deleted or be about to delete that
          // blobId. Re-upload retained local bytes under a fresh blobId before publishing rebased metadata.
          // (Skip blobs freshly uploaded in this same push, which the remote writer never referenced.)
          const remoteBlobIds = new Set(remote.attachments.map((att) => att.blobId));
          const priorUncommittedRebounds = this.uncommittedReboundBlobIds.get(scope);
          const reboundMap = new Map<string, string>();
          let anyAttachmentChanged = false;
          for (const att of putAttachments) {
            if (
              !att.cloudStored ||
              remoteBlobIds.has(att.blobId) ||
              newlyUploadedSet.has(att.blobId) ||
              priorUncommittedRebounds?.has(att.blobId)
            ) {
              continue;
            }
            if (!opts?.keepalive) {
              const localFile = await this.blobStore.get(scope, att.blobId, {
                name: att.name,
                mimeType: att.mimeType,
              });
              if (this.getScopeGen(scope) !== gen) return;
              if (localFile) {
                const freshBlobId = makeDraftBlobId();
                await this.blobStore.put(scope, freshBlobId, localFile);
                if (this.getScopeGen(scope) !== gen) return;
                const reuploaded = await this.uploadCloudBlob(scope, freshBlobId, localFile, att.sha256);
                if (this.getScopeGen(scope) !== gen) return;
                if (reuploaded) {
                  reboundMap.set(att.blobId, freshBlobId);
                  let reboundSet = this.uncommittedReboundBlobIds.get(scope);
                  if (!reboundSet) {
                    reboundSet = new Set();
                    this.uncommittedReboundBlobIds.set(scope, reboundSet);
                  }
                  reboundSet.add(freshBlobId);
                  att.blobId = freshBlobId;
                  att.cloudStored = true;
                  anyAttachmentChanged = true;
                  continue;
                }
              }
            }
            att.cloudStored = false;
            anyAttachmentChanged = true;
          }
          if (anyAttachmentChanged) {
            const curAfterRebind = this.cache.get(scope);
            if (curAfterRebind && !curAfterRebind.cleared) {
              const updatedLocal: NewThreadDraft = {
                ...curAfterRebind,
                attachments: curAfterRebind.attachments.map((a) => {
                  const freshId = reboundMap.get(a.blobId);
                  if (freshId) return { ...a, blobId: freshId, cloudStored: true };
                  if (a.cloudStored && !remoteBlobIds.has(a.blobId)) {
                    return { ...a, cloudStored: false };
                  }
                  return a;
                }),
              };
              this.cache.set(scope, updatedLocal);
              this.writeToStorage(scope, updatedLocal);
              if (reboundMap.size > 0) {
                for (const oldId of reboundMap.keys()) {
                  void this.blobStore.delete(scope, oldId);
                }
                this.broadcast({
                  type: 'draft-update',
                  senderTabId: this.tabId,
                  scope,
                  draft: updatedLocal,
                });
                this.emitToListeners(scope, updatedLocal);
              }
            }
          }
          res = await sendPut(remote.serverRev);
          if (!res || this.getScopeGen(scope) !== gen) return;
          if (res.status === 409) {
            const remoteRetry = res.draft ? sanitizeCloudPayload(res.draft) : null;
            const latestAfterRetry = this.cache.get(scope);
            if (!latestAfterRetry) return;
            if (latestAfterRetry.cleared) {
              // Keep the pending clear's original expectedServerRev so the queued DELETE detects
              // and reconciles against another browser's newer draft instead of erasing it.
              // Only queue pre-PUT `newlyUploadedIds` (never broadcast to siblings); rebound IDs
              // stay tracked for DO-verified cleanup on clearNewThread.
              if (newlyUploadedIds.length > 0) {
                let orphanSet = this.pendingOrphanBlobIds.get(scope);
                if (!orphanSet) {
                  orphanSet = new Set();
                  this.pendingOrphanBlobIds.set(scope, orphanSet);
                }
                for (const id of newlyUploadedIds) orphanSet.add(id);
              }
              if (latestAfterRetry.dirty && !opts?.keepalive) {
                this.cloudPushReschedule.add(scope);
              }
              return;
            }
            if (remoteRetry && remoteRetry.updatedAt > latestAfterRetry.updatedAt) {
              this.reconcileWithCloud(scope, latestAfterRetry, remoteRetry);
              // Server DELETE /blobs/:id verifies current committed draft references (returning 409
              // if a sibling tab committed the blob in the meantime), and flushOrphanCloudBlobs also
              // checks both in-memory cache and localStorage before requesting deletion.
              this.uncommittedReboundBlobIds.delete(scope);
              if (newlyUploadedIds.length > 0) {
                const adoptedIds = new Set(remoteRetry.attachments.map((att) => att.blobId));
                const orphanedByConflict = newlyUploadedIds.filter((id) => !adoptedIds.has(id));
                if (orphanedByConflict.length > 0) {
                  let orphanSet = this.pendingOrphanBlobIds.get(scope);
                  if (!orphanSet) {
                    orphanSet = new Set();
                    this.pendingOrphanBlobIds.set(scope, orphanSet);
                  }
                  for (const id of orphanedByConflict) orphanSet.add(id);
                  if (!opts?.keepalive) {
                    await this.flushOrphanCloudBlobs(scope, gen);
                  }
                }
              }
              return;
            }
            // Do not skip attachment blob rebinding by advancing `serverRev` directly here;
            // reschedule a debounced push so the full conflict-recovery path rechecks blobs
            // against the latest remote state before committing.
            if (latestAfterRetry.dirty && !opts?.keepalive) {
              this.cloudPushReschedule.add(scope);
            }
            return;
          }
        }
      }

      if (!res.ok) return;
      if (this.getScopeGen(scope) !== gen) return;
      const stored = res.draft ? sanitizeCloudPayload(res.draft) : null;
      if (!stored) return;
      this.uncommittedReboundBlobIds.delete(scope);

      const latest = this.cache.get(scope);
      if (!latest) return;
      // If user submitted/cleared while our own PUT was in flight, advance serverRev on the
      // cleared draft so the queued DELETE uses the exact serverRev we just committed!
      if (latest.cleared) {
        const isNewIncarnation = Boolean(
          stored.incarnationId && latest.incarnationId && stored.incarnationId !== latest.incarnationId,
        );
        const advancedClear: NewThreadDraft = {
          ...latest,
          serverRev: isNewIncarnation ? stored.serverRev : Math.max(latest.serverRev, stored.serverRev),
          ...(stored.incarnationId ? { incarnationId: stored.incarnationId } : {}),
          pendingClearBlobIds: [
            ...new Set([
              ...(latest.pendingClearBlobIds ?? []),
              ...putAttachments.map((a) => a.blobId),
            ]),
          ],
        };
        this.cache.set(scope, advancedClear);
        this.writeToStorage(scope, advancedClear);
        this.broadcast({
          type: 'server-ack',
          senderTabId: this.tabId,
          scope,
          ackedRev: putRev,
          ...(putMutationId ? { ackedMutationId: putMutationId } : {}),
          serverRev: advancedClear.serverRev,
          ...(advancedClear.incarnationId ? { incarnationId: advancedClear.incarnationId } : {}),
          cleared: false,
          cloudStoredBlobIds: newlyUploadedIds,
          stillDirty: true,
        });
        if (advancedClear.dirty) {
          this.cloudPushReschedule.add(scope);
        }
        return;
      }

      // Reconcile authoritative server `cloudStored` flags (e.g., if a previously uploaded blob
      // expired in R2 and the Worker cleared `cloudStored` on commit, allow local re-upload).
      const storedCloudById = new Map(stored.attachments.map((att) => [att.blobId, att.cloudStored]));
      const reconciledAttachments = latest.attachments.map((att) => {
        if (storedCloudById.has(att.blobId) && storedCloudById.get(att.blobId) === false && att.cloudStored) {
          return { ...att, cloudStored: false };
        }
        return att;
      });

      const nowAfterPut = this.nowFn();
      const blobDelayMs = this.nextEligibleBlobDelayMs(scope, reconciledAttachments, nowAfterPut);
      const stillHasEligibleBlobs = blobDelayMs !== null;
      const unchangedWhileInFlight =
        latest.rev === putRev &&
        latest.mutationId === putMutationId &&
        !stillHasEligibleBlobs;
      const updated: NewThreadDraft = {
        ...latest,
        attachments: reconciledAttachments,
        serverRev: stored.serverRev,
        ...(stored.incarnationId ? { incarnationId: stored.incarnationId } : {}),
        ...(unchangedWhileInFlight && stored.updatedAt > 0 ? { updatedAt: stored.updatedAt } : {}),
        dirty: !unchangedWhileInFlight,
      };
      this.cache.set(scope, updated);
      this.writeToStorage(scope, updated);
      const clearedCloudBlobIds = stored.attachments
        .filter((a) => !a.cloudStored)
        .map((a) => a.blobId);
      this.broadcast({
        type: 'server-ack',
        senderTabId: this.tabId,
        scope,
        ackedRev: putRev,
        ...(putMutationId ? { ackedMutationId: putMutationId } : {}),
        serverRev: updated.serverRev,
        ...(updated.incarnationId ? { incarnationId: updated.incarnationId } : {}),
        cleared: false,
        cloudStoredBlobIds: stored.attachments.filter((a) => a.cloudStored).map((a) => a.blobId),
        ...(clearedCloudBlobIds.length > 0 ? { clearedCloudBlobIds } : {}),
        stillDirty: !unchangedWhileInFlight,
      });
      if (!unchangedWhileInFlight && !opts?.keepalive) {
        if (latest.rev !== putRev || latest.mutationId !== putMutationId || blobDelayMs === 0) {
          this.cloudPushReschedule.add(scope);
        } else if (blobDelayMs !== null && blobDelayMs > 0) {
          this.scheduleCloudPush(scope, blobDelayMs);
        }
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (this.cloudPushInFlight.get(scope) === task) {
          this.cloudPushInFlight.delete(scope);
        }
        if (this.cloudPushReschedule.delete(scope) && this.getScopeGen(scope) === gen) {
          const latestAfter = this.cache.get(scope);
          const backoffUntilAfter = this.cloudBackoffUntil.get(scope) ?? 0;
          const nowAfter = this.nowFn();
          if (backoffUntilAfter > nowAfter) {
            this.scheduleCloudPush(scope, Math.max(this.cloudPushDebounceMs, backoffUntilAfter - nowAfter));
          } else if (latestAfter?.cleared && latestAfter.dirty) {
            void this.pushToCloud(scope);
          } else {
            this.scheduleCloudPush(scope);
          }
        }
      });

    this.cloudPushInFlight.set(scope, task);
    return task;
  }

  private async executeSerializedCloudClear(
    scope: string,
    gen: number,
    snapshot: NewThreadDraft,
    opts?: { keepalive?: boolean },
  ): Promise<void> {
    const orphanExtras = [
      ...(this.pendingOrphanBlobIds.get(scope) ?? []),
      ...(this.uncommittedReboundBlobIds.get(scope) ?? []),
    ];
    const validBlobIds = [
      ...new Set([...(snapshot.pendingClearBlobIds ?? []), ...orphanExtras]),
    ]
      .filter(isValidDraftBlobId)
      .slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS);
    let res: { ok: boolean; status: number; draft: unknown } | null = null;
    if (!opts?.keepalive && this.liveTransport?.isConnected(scope)) {
      const wsRes = await this.liveTransport.clearNewThread(scope, {
        expectedServerRev: snapshot.serverRev,
        updatedAt: snapshot.updatedAt,
        blobIds: validBlobIds,
      });
      if (wsRes) {
        res = {
          ok: wsRes.status >= 200 && wsRes.status < 300,
          status: wsRes.status,
          draft: wsRes.draft,
        };
      }
    }
    if (!res) {
      const httpClientId = this.resolveOwnLiveClientId(scope);
      const httpRes = await this.authedFetch(
        scope,
        (region) => {
          const params = new URLSearchParams({ region });
          // Always pass expectedServerRev (including 0) so an unseen cloud draft from another browser
          // is never unconditionally wiped before being observed.
          params.set('expectedServerRev', String(snapshot.serverRev));
          if (snapshot.updatedAt > 0) params.set('updatedAt', String(snapshot.updatedAt));
          if (httpClientId) params.set('clientId', httpClientId);
          if (validBlobIds.length > 0) params.set('blobIds', validBlobIds.join(','));
          return `${this.endpointBase}?${params.toString()}`;
        },
        { method: 'DELETE', keepalive: opts?.keepalive === true },
      );
      if (httpRes) {
        const parsed = (await httpRes.json().catch(() => null)) as { draft?: unknown } | null;
        res = { ok: httpRes.ok, status: httpRes.status, draft: parsed?.draft ?? null };
      }
    }
    if (!res || this.getScopeGen(scope) !== gen) return;
    if (res.status === 409) {
      if (this.getScopeGen(scope) !== gen) return;
      const remote = res.draft ? sanitizeCloudPayload(res.draft) : null;
      const latestLocal = this.cache.get(scope);
      if (remote && !remote.cleared) {
        if (!latestLocal || latestLocal.cleared) {
          this.reconcileWithCloud(scope, latestLocal ?? EMPTY_NEW_THREAD_DRAFT, remote);
        }
      } else if (latestLocal && latestLocal.cleared) {
        const isNewInc = Boolean(
          remote?.incarnationId && latestLocal.incarnationId && remote.incarnationId !== latestLocal.incarnationId,
        );
        const settled: NewThreadDraft = {
          ...latestLocal,
          serverRev: isNewInc
            ? (remote?.serverRev ?? latestLocal.serverRev)
            : Math.max(latestLocal.serverRev, remote?.serverRev ?? latestLocal.serverRev),
          ...(remote?.incarnationId ? { incarnationId: remote.incarnationId } : {}),
          dirty: false,
          pendingClearBlobIds: undefined,
        };
        this.cache.set(scope, settled);
        this.writeToStorage(scope, settled);
      }
      return;
    }
    if (!res.ok) return;
    if (orphanExtras.length > 0) {
      const remaining = this.pendingOrphanBlobIds.get(scope);
      if (remaining) {
        for (const id of validBlobIds) remaining.delete(id);
        if (remaining.size === 0) this.pendingOrphanBlobIds.delete(scope);
      }
      const remainingRebounds = this.uncommittedReboundBlobIds.get(scope);
      if (remainingRebounds) {
        for (const id of validBlobIds) remainingRebounds.delete(id);
        if (remainingRebounds.size === 0) this.uncommittedReboundBlobIds.delete(scope);
      }
    }
    if (this.getScopeGen(scope) !== gen) return;
    const tombstone = res.draft ? sanitizeCloudPayload(res.draft) : null;
    const latest = this.cache.get(scope);
    if (tombstone && latest) {
      const nextServerRev = tombstone.serverRev;
      const nextIncarnationId = tombstone.incarnationId ?? latest.incarnationId;
      if (
        latest.cleared &&
        latest.rev === snapshot.rev &&
        latest.mutationId === snapshot.mutationId
      ) {
        const settled: NewThreadDraft = {
          ...latest,
          serverRev: nextServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
          ...(tombstone.updatedAt > 0 ? { updatedAt: tombstone.updatedAt } : {}),
          dirty: false,
          pendingClearBlobIds: undefined,
        };
        this.cache.set(scope, settled);
        this.writeToStorage(scope, settled);
        this.broadcast({
          type: 'server-ack',
          senderTabId: this.tabId,
          scope,
          ackedRev: snapshot.rev,
          ...(snapshot.mutationId ? { ackedMutationId: snapshot.mutationId } : {}),
          serverRev: nextServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
          cleared: true,
          cloudStoredBlobIds: [],
        });
      } else {
        const rebased: NewThreadDraft = {
          ...latest,
          serverRev: nextServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
        };
        this.cache.set(scope, rebased);
        this.writeToStorage(scope, rebased);
        this.broadcast({
          type: 'server-ack',
          senderTabId: this.tabId,
          scope,
          ackedRev: snapshot.rev,
          ...(snapshot.mutationId ? { ackedMutationId: snapshot.mutationId } : {}),
          serverRev: nextServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
          cleared: true,
          cloudStoredBlobIds: [],
          stillDirty: rebased.dirty,
        });
        if (rebased.dirty) {
          this.cloudPushReschedule.add(scope);
        }
      }
    }
  }

  private async deleteCloudBlob(scope: string, blobId: string): Promise<boolean> {
    if (!isValidDraftBlobId(blobId)) return true;
    const res = await this.authedFetch(
      scope,
      (region) =>
        `${this.endpointBase}/blobs/${encodeURIComponent(blobId)}?region=${encodeURIComponent(region)}`,
      { method: 'DELETE' },
    );
    // 409 means the blob is currently referenced by the committed cloud draft (e.g. saved by a
    // sibling tab), so treat it as settled and let subsequent draft updates/clears manage its lifecycle.
    return Boolean(res && (res.ok || res.status === 404 || res.status === 409));
  }

  private async flushOrphanCloudBlobs(scope: string, gen: number): Promise<void> {
    const orphans = this.pendingOrphanBlobIds.get(scope);
    if (!orphans || orphans.size === 0) return;
    for (const blobId of [...orphans]) {
      if (this.getScopeGen(scope) !== gen) return;
      const latest = this.cache.get(scope);
      const stored = this.readFromStorage(scope);
      const referencedLocally =
        (latest && !latest.cleared && latest.attachments.some((a) => a.blobId === blobId)) ||
        (stored && !stored.cleared && stored.attachments.some((a) => a.blobId === blobId));
      if (referencedLocally) {
        orphans.delete(blobId);
        continue;
      }
      const deleted = await this.deleteCloudBlob(scope, blobId);
      if (this.getScopeGen(scope) !== gen) return;
      if (deleted) {
        orphans.delete(blobId);
      }
    }
    if (orphans.size === 0) {
      this.pendingOrphanBlobIds.delete(scope);
    }
  }

  private async uploadCloudBlob(
    scope: string,
    blobId: string,
    file: File,
    sha256?: string,
  ): Promise<boolean> {
    const key = makeBlobKey(scope, blobId);
    const existing = this.blobUploadInFlight.get(key);
    if (existing) return existing;

    const task = (async (): Promise<boolean> => {
      const headers: Record<string, string> = {
        'content-type': file.type || 'application/octet-stream',
      };
      if (sha256 && /^[a-fA-F0-9]{64}$/.test(sha256)) {
        headers['x-nara-sha256'] = sha256.toLowerCase();
      }
      const res = await this.authedFetch(
        scope,
        (region) =>
          `${this.endpointBase}/blobs/${encodeURIComponent(blobId)}?region=${encodeURIComponent(region)}`,
        {
          method: 'PUT',
          headers,
          body: file,
        },
      );
      return Boolean(res && res.ok);
    })()
      .catch(() => false)
      .finally(() => {
        if (this.blobUploadInFlight.get(key) === task) {
          this.blobUploadInFlight.delete(key);
        }
      });
    this.blobUploadInFlight.set(key, task);
    return task;
  }

  private async authedFetch(
    scope: string,
    buildUrl: (region: 'cn' | 'global') => string,
    init: RequestInit,
  ): Promise<Response | null> {
    if (!this.authProvider) return null;
    const now = this.nowFn();
    if ((this.cloudBackoffUntil.get(scope) ?? 0) > now) return null;

    const doFetch = async (forceRefresh: boolean): Promise<Response | null> => {
      const auth = await this.authProvider!({ forceRefresh }).catch(() => null);
      if (!auth || !auth.token) return null;
      if (!matchesDraftAuthScope(auth.accountScope, scope)) return null;
      const headers = new Headers(init.headers);
      headers.set('authorization', `Bearer ${auth.token}`);
      return this.fetchFn(buildUrl(auth.region), {
        ...init,
        headers,
        credentials: 'same-origin',
      });
    };

    try {
      let res = await doFetch(false);
      if (!res) return null;
      if (res.status === 401) {
        res = await doFetch(true);
        if (!res) return null;
      }
      if (res.status === 429) {
        const retryMs = parseRetryAfterMs(res.headers.get('retry-after'));
        this.cloudBackoffUntil.set(scope, this.nowFn() + retryMs);
        const pending = this.cache.get(scope);
        if (pending?.dirty && (pending.cleared || hasMeaningfulNewThreadDraft(pending))) {
          this.scheduleCloudPush(scope, Math.max(this.cloudPushDebounceMs, retryMs));
        }
      }
      return res;
    } catch {
      return null;
    }
  }

  private handleChannelMessage(msg: SyncChannelMessage): void {
    if (!msg || typeof msg !== 'object' || msg.senderTabId === this.tabId) return;
    if (msg.type === 'clear-scope' && typeof msg.scope === 'string') {
      this.invalidateMatchingScopes(msg.scope);
      return;
    }
    if (msg.type === 'draft-sync-request' && typeof msg.scope === 'string') {
      const existing = this.cache.get(msg.scope);
      if (existing) {
        this.broadcast({
          type: 'draft-update',
          senderTabId: this.tabId,
          scope: msg.scope,
          draft: existing,
        });
      }
      return;
    }
    if (msg.type === 'server-ack' && typeof msg.scope === 'string') {
      const current = this.cache.get(msg.scope);
      if (!current) return;
      const isNewInc = Boolean(
        msg.incarnationId &&
          ((current.incarnationId && msg.incarnationId !== current.incarnationId) ||
            (!current.incarnationId && current.serverRev > 0 && msg.serverRev < current.serverRev)),
      );
      const nextServerRev = isNewInc
        ? msg.serverRev
        : Math.max(current.serverRev, msg.serverRev);
      const nextIncarnationId = msg.incarnationId ?? current.incarnationId;
      const ackIsCurrentForRev = isNewInc || msg.serverRev >= current.serverRev;
      const storedSet = new Set(Array.isArray(msg.cloudStoredBlobIds) ? msg.cloudStoredBlobIds : []);
      const clearedSet = new Set(Array.isArray(msg.clearedCloudBlobIds) ? msg.clearedCloudBlobIds : []);
      const nextAttachments =
        ackIsCurrentForRev && (storedSet.size > 0 || clearedSet.size > 0)
          ? current.attachments.map((att) => ({
              ...att,
              cloudStored: clearedSet.has(att.blobId)
                ? false
                : att.cloudStored || storedSet.has(att.blobId),
            }))
          : current.attachments;
      const ackMatchesMutation = msg.ackedMutationId
        ? current.mutationId === msg.ackedMutationId
        : current.rev <= msg.ackedRev;
      const ackCoversCurrent =
        ackMatchesMutation &&
        current.rev <= msg.ackedRev &&
        current.cleared === msg.cleared &&
        !msg.stillDirty;
      if (ackCoversCurrent) {
        this.cancelCloudPushTimer(msg.scope);
      }
      const updated: NewThreadDraft = {
        ...current,
        serverRev: nextServerRev,
        ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
        attachments: nextAttachments,
        dirty: ackCoversCurrent ? false : current.dirty,
        ...(ackCoversCurrent ? { pendingClearBlobIds: undefined } : {}),
      };
      this.cache.set(msg.scope, updated);
      return;
    }
    if (msg.type === 'draft-update' && typeof msg.scope === 'string') {
      const sanitized = sanitizeDraft(msg.draft);
      if (sanitized) {
        const adopted = this.applySiblingDraft(msg.scope, sanitized);
        // When a sibling Follower tab edits the draft, the Leader tab holding the live DO WS
        // forwards it immediately over the socket (never echo cloud-originated updates).
        if (
          adopted &&
          !msg.fromCloud &&
          sanitized.dirty &&
          (sanitized.cleared || hasMeaningfulNewThreadDraft(sanitized)) &&
          this.liveTransport?.isConnected(msg.scope)
        ) {
          this.scheduleCloudPush(msg.scope);
        }
      }
    }
  }

  private applySiblingDraft(scope: string, incoming: NewThreadDraft): boolean {
    const current = this.cache.get(scope);
    if (current) {
      // A causally newer clear (`incoming.rev > current.rev && incoming.cleared`) from a sibling
      // tab in this same browser must always supersede a local dirty edit even when that edit
      // inherited a clock-ahead peer's future timestamp.
      const isCausallyNewerSiblingClear = incoming.cleared && incoming.rev > current.rev;
      // Never let an older sibling snapshot clobber a newer local dirty edit solely because
      // the sibling's earlier autosave completed with a higher serverRev.
      if (!isCausallyNewerSiblingClear && current.dirty && current.updatedAt > incoming.updatedAt) {
        if (incoming.serverRev > current.serverRev) {
          this.cache.set(scope, { ...current, serverRev: incoming.serverRev });
        }
        return false;
      }
      const incomingNewer =
        incoming.rev > current.rev ||
        (incoming.rev === current.rev && incoming.updatedAt > current.updatedAt) ||
        (!current.dirty && incoming.serverRev > current.serverRev);
      if (!incomingNewer) {
        if (incoming.serverRev > current.serverRev) {
          this.cache.set(scope, { ...current, serverRev: incoming.serverRev });
        }
        return false;
      }
    }
    this.cancelLocalPersistTimer(scope);
    this.cancelCloudPushTimer(scope);
    this.cache.set(scope, incoming);
    this.emitToListeners(scope, incoming);
    return true;
  }

  private emitToListeners(scope: string, draft: NewThreadDraft): void {
    const set = this.listeners.get(scope);
    if (!set || set.size === 0) return;
    const copy = cloneDraft(draft);
    for (const listener of [...set]) {
      try {
        listener(copy);
      } catch {
        // isolate listener errors
      }
    }
  }

  private broadcast(msg: SyncChannelMessage): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      // ignore closed channel
    }
  }

  private cancelLocalPersistTimer(scope: string): void {
    const existing = this.localPersistTimers.get(scope);
    if (existing) {
      clearTimeout(existing);
      this.localPersistTimers.delete(scope);
    }
  }

  private scheduleLocalPersist(scope: string): void {
    this.cancelLocalPersistTimer(scope);
    const timer = setTimeout(() => {
      this.localPersistTimers.delete(scope);
      const draft = this.cache.get(scope);
      if (draft) this.writeToStorage(scope, draft);
    }, this.localPersistDebounceMs);
    this.localPersistTimers.set(scope, timer);
  }

  private cancelCloudPushTimer(scope: string): void {
    const existing = this.cloudPushTimers.get(scope);
    if (existing) {
      clearTimeout(existing);
      this.cloudPushTimers.delete(scope);
    }
  }

  private scheduleCloudPush(scope: string, delayMs?: number): void {
    this.cancelCloudPushTimer(scope);
    const defaultDelay = this.liveTransport?.isConnected(scope)
      ? Math.min(this.cloudPushDebounceMs, DEFAULT_LIVE_WS_PUSH_DEBOUNCE_MS)
      : this.cloudPushDebounceMs;
    const baseDelay =
      typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
        ? delayMs
        : defaultDelay;
    const backoffRemaining = Math.max(0, (this.cloudBackoffUntil.get(scope) ?? 0) - this.nowFn());
    const effectiveDelay = Math.max(baseDelay, backoffRemaining);
    const timer = setTimeout(() => {
      this.cloudPushTimers.delete(scope);
      void this.pushToCloud(scope);
    }, effectiveDelay);
    this.cloudPushTimers.set(scope, timer);
  }

  private readFromStorage(scope: string): NewThreadDraft | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(makeStorageKey(scope));
      if (!raw) return null;
      return sanitizeDraft(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private writeToStorage(scope: string, draft: NewThreadDraft): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(makeStorageKey(scope), JSON.stringify(draft));
    } catch {
      // ignore quota / security errors
    }
  }

  private clearStorageScope(scope: string): void {
    if (typeof localStorage === 'undefined') return;
    const matchesScope = (candidate: string) =>
      candidate === scope || candidate.startsWith(`${scope}:`);
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key) continue;
        const parsed = parseStorageKey(key);
        if (parsed && matchesScope(parsed)) {
          toRemove.push(key);
        }
      }
      for (const key of toRemove) {
        localStorage.removeItem(key);
      }
    } catch {
      // ignore storage errors
    }
  }
}

export const newThreadDraftStore = getOrCreateShellSingleton(
  'newThreadDraftStore',
  () => new NewThreadDraftStore(),
);
