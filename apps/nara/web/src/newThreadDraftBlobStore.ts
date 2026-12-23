import { makeCompositeKey, matchesAccountScopePrefix, splitCompositeKey } from './draftStorage';
import { randomUuid } from './net/browserCrypto';

const BLOB_DB_NAME = 'nara_new_thread_draft_blobs_v1';
const BLOB_DB_VERSION = 1;
const BLOB_STORE_NAME = 'blobs';
const BLOB_SCOPE_INDEX = 'by_scope';
const BLOB_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const NEW_THREAD_DRAFT_LOCAL_MAX_BLOB_BYTES = 50 * 1024 * 1024;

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

export function makeDraftBlobId(): string {
  return `nd_${randomUuid().replace(/-/g, '')}`;
}

export function isValidDraftBlobId(id: string): boolean {
  return BLOB_ID_RE.test(id);
}

export function toDraftFile(blob: Blob, name: string, mimeType: string): File {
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

function runIdbWrite(db: IDBDatabase, work: (store: IDBObjectStore) => void): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    try {
      const tx = db.transaction(BLOB_STORE_NAME, 'readwrite');
      work(tx.objectStore(BLOB_STORE_NAME));
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
      tx.onabort = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function deleteMatchingCursorEntries(
  request: IDBRequest<IDBCursorWithValue | null>,
  shouldDelete: (entry: StoredBlobEntry) => boolean,
): void {
  request.onsuccess = () => {
    const cursor = request.result;
    if (!cursor) return;
    const value = cursor.value as StoredBlobEntry | undefined;
    if (value && shouldDelete(value)) {
      cursor.delete();
    }
    cursor.continue();
  };
}

export class LocalDraftBlobStore {
  private readonly mem = new Map<string, File>();
  private dbPromise: Promise<IDBDatabase | null> | null = null;
  private readonly disabled: boolean;

  constructor(
    disabled = false,
    private readonly maxBytes = NEW_THREAD_DRAFT_LOCAL_MAX_BLOB_BYTES,
  ) {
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
    return this.mem.get(makeCompositeKey(scope, blobId)) ?? null;
  }

  async put(scope: string, blobId: string, file: File): Promise<boolean> {
    if (!scope || !isValidDraftBlobId(blobId)) return false;
    const key = makeCompositeKey(scope, blobId);
    this.mem.set(key, file);
    if (file.size > this.maxBytes) return false;
    const db = await this.openDb();
    if (!db) return false;
    return runIdbWrite(db, (store) => {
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
    });
  }

  async get(
    scope: string,
    blobId: string,
    fallback?: { name: string; mimeType: string },
  ): Promise<File | null> {
    if (!scope || !isValidDraftBlobId(blobId)) return null;
    const key = makeCompositeKey(scope, blobId);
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
    const file = toDraftFile(
      entry.blob,
      fallback?.name || entry.name || 'attachment',
      fallback?.mimeType || entry.mimeType || 'application/octet-stream',
    );
    this.mem.set(key, file);
    return file;
  }

  async delete(scope: string, blobId: string): Promise<void> {
    if (!scope || !blobId) return;
    const key = makeCompositeKey(scope, blobId);
    this.mem.delete(key);
    const db = await this.openDb();
    if (!db) return;
    await runIdbWrite(db, (store) => {
      store.delete(key);
    });
  }

  async pruneScopeExcept(scope: string, keepBlobIds: ReadonlySet<string>): Promise<void> {
    if (!scope) return;
    const prefix = `${scope}\u0000`;
    for (const key of [...this.mem.keys()]) {
      if (key.startsWith(prefix) && !keepBlobIds.has(key.slice(prefix.length))) {
        this.mem.delete(key);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await runIdbWrite(db, (store) => {
      const request = store.index(BLOB_SCOPE_INDEX).openCursor(IDBKeyRange.only(scope));
      deleteMatchingCursorEntries(request, (entry) => !keepBlobIds.has(entry.blobId));
    });
  }

  async clearScope(scope: string): Promise<void> {
    if (!scope) return;
    for (const key of [...this.mem.keys()]) {
      const parts = splitCompositeKey(key);
      if (parts && matchesAccountScopePrefix(scope, parts.scope)) {
        this.mem.delete(key);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await runIdbWrite(db, (store) => {
      deleteMatchingCursorEntries(store.openCursor(), (entry) =>
        matchesAccountScopePrefix(scope, entry.scope),
      );
    });
  }
}
