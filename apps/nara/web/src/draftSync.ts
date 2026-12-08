/**
 * Real-time cross-window per-thread composer draft synchronization for Nara.
 *
 * Syncs draft Markdown text, ready uploaded attachments, and stashed drafts across all
 * same-origin browser windows viewing the same `accountScope + threadId`:
 * - Instant updates over `BroadcastChannel` (sub-millisecond latency while typing).
 * - Debounced persistence in `localStorage` (with LRU cap) so refreshing or opening a
 *   brand-new window immediately restores the latest draft.
 * - Monotonic Lamport revision (`rev`) + `senderTabId` prevent echo loops and stale overwrites.
 */
import type { NaraSerializedAttachment } from './attachments';
import type { StashedComposerDraft } from './composerState';
import { randomUuid } from './net/browserCrypto';
import { getOrCreateShellSingleton } from './shellHost';

const DEFAULT_CHANNEL_NAME = 'nara_draft_sync_v1';
const STORAGE_PREFIX = 'nara_draft_v1::';
const REV_FLOOR_PREFIX = 'nara_draft_rev_floor_v1::';
const MAX_STORED_DRAFTS_PER_SCOPE = 40;
const DEFAULT_PERSIST_DEBOUNCE_MS = 180;

export interface DraftFieldStamp {
  rev: number;
  updatedAt: number;
  senderTabId: string;
}

export interface DraftFieldStamps {
  text: DraftFieldStamp;
  attachments: DraftFieldStamp;
  stashedDrafts: DraftFieldStamp;
}

export interface SyncedStashedDraft {
  id: string;
  text: string;
  attachments: NaraSerializedAttachment[];
  createdAt: number;
  reuploadOnRestore?: boolean;
  sendClientId?: string;
}

export interface SyncedThreadDraft {
  text: string;
  attachments: NaraSerializedAttachment[];
  stashedDrafts: SyncedStashedDraft[];
  rev: number;
  updatedAt: number;
  fields?: DraftFieldStamps;
  dirty?: boolean;
}

const ZERO_STAMP: DraftFieldStamp = { rev: 0, updatedAt: 0, senderTabId: '' };

export const EMPTY_SYNCED_DRAFT: SyncedThreadDraft = {
  text: '',
  attachments: [],
  stashedDrafts: [],
  rev: 0,
  updatedAt: 0,
  fields: {
    text: ZERO_STAMP,
    attachments: ZERO_STAMP,
    stashedDrafts: ZERO_STAMP,
  },
  dirty: false,
};

type DraftSyncMessage =
  | {
      type: 'draft-update';
      senderTabId: string;
      scope: string;
      threadId: string;
      draft: SyncedThreadDraft;
      fromCloud?: boolean;
    }
  | {
      type: 'draft-ack';
      senderTabId: string;
      scope: string;
      threadId: string;
      serverSeq: number;
      ackedRev?: number;
      serverDraft?: SyncedThreadDraft | null;
    }
  | {
      type: 'draft-sync-request';
      senderTabId: string;
      scope: string;
      threadId: string;
    }
  | {
      type: 'clear-scope';
      senderTabId: string;
      scope: string;
    }
  | {
      type: 'inflight-attachments';
      senderTabId: string;
      paths: string[];
    }
  | {
      type: 'inflight-attachments-query';
      senderTabId: string;
    };

export interface ThreadDraftSyncOptions {
  tabId?: string;
  channelName?: string;
  persistDebounceMs?: number;
  maxStoredPerScope?: number;
  now?: () => number;
}

export function serializeStashedDrafts(
  list: readonly StashedComposerDraft[],
): SyncedStashedDraft[] {
  return list.map((item) => ({
    id: item.id,
    text: item.text,
    attachments: item.attachments.map((att) => ({ ...att.uploaded })),
    createdAt: item.createdAt,
    ...(item.reuploadOnRestore ? { reuploadOnRestore: true } : {}),
    ...(item.sendClientId ? { sendClientId: item.sendClientId } : {}),
  }));
}

export function deserializeStashedDrafts(
  list: readonly SyncedStashedDraft[],
): StashedComposerDraft[] {
  return list.map((item) => ({
    id: item.id,
    text: item.text,
    attachments: item.attachments.map((uploaded) => ({ file: null, uploaded: { ...uploaded } })),
    createdAt: item.createdAt,
    ...(item.reuploadOnRestore ? { reuploadOnRestore: true } : {}),
    ...(item.sendClientId ? { sendClientId: item.sendClientId } : {}),
  }));
}

function isDraftEmpty(draft: Pick<SyncedThreadDraft, 'text' | 'attachments' | 'stashedDrafts'>): boolean {
  return !draft.text && draft.attachments.length === 0 && draft.stashedDrafts.length === 0;
}

function makeStorageKey(scope: string, threadId: string): string {
  return `${STORAGE_PREFIX}${encodeURIComponent(scope)}::${encodeURIComponent(threadId)}`;
}

function parseStorageKey(key: string): { scope: string; threadId: string } | null {
  if (!key.startsWith(STORAGE_PREFIX)) return null;
  const rest = key.slice(STORAGE_PREFIX.length);
  const sep = rest.indexOf('::');
  if (sep <= 0) return null;
  try {
    const scope = decodeURIComponent(rest.slice(0, sep));
    const threadId = decodeURIComponent(rest.slice(sep + 2));
    if (!scope || !threadId) return null;
    return { scope, threadId };
  } catch {
    return null;
  }
}

function sanitizeAttachment(raw: unknown): NaraSerializedAttachment | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<NaraSerializedAttachment>;
  if (
    typeof obj.name !== 'string' ||
    typeof obj.path !== 'string' ||
    !obj.path ||
    typeof obj.mimeType !== 'string' ||
    typeof obj.size !== 'number'
  ) {
    return null;
  }
  const category =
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
    originalName: typeof obj.originalName === 'string' && obj.originalName ? obj.originalName : obj.name,
    ...(typeof obj.url === 'string' && obj.url ? { url: obj.url } : {}),
    ...(obj.pathOrigin === 'desktop-host' ? { pathOrigin: 'desktop-host' } : {}),
  };
}

function sanitizeStamp(raw: unknown, fallbackRev: number, fallbackUpdatedAt: number): DraftFieldStamp {
  if (!raw || typeof raw !== 'object') {
    return { rev: fallbackRev, updatedAt: fallbackUpdatedAt, senderTabId: '' };
  }
  const s = raw as Partial<DraftFieldStamp>;
  return {
    rev: typeof s.rev === 'number' && Number.isFinite(s.rev) && s.rev >= 0 ? s.rev : fallbackRev,
    updatedAt:
      typeof s.updatedAt === 'number' && Number.isFinite(s.updatedAt) && s.updatedAt >= 0
        ? s.updatedAt
        : fallbackUpdatedAt,
    senderTabId: typeof s.senderTabId === 'string' ? s.senderTabId : '',
  };
}

function isStampNewer(incoming: DraftFieldStamp, current: DraftFieldStamp): boolean {
  if (incoming.rev !== current.rev) return incoming.rev > current.rev;
  if (incoming.updatedAt !== current.updatedAt) return incoming.updatedAt > current.updatedAt;
  return incoming.senderTabId > current.senderTabId;
}

/**
 * Cross-browser cloud reconciliation compares wall-clock `updatedAt` first because
 * independent browsers maintain independent local `rev` floors until synchronized.
 */
function isCloudStampNewer(incoming: DraftFieldStamp, current: DraftFieldStamp): boolean {
  if (incoming.updatedAt === 0 && incoming.rev === 0) return false;
  if (current.updatedAt === 0 && current.rev === 0) return true;
  if (incoming.updatedAt !== current.updatedAt) return incoming.updatedAt > current.updatedAt;
  if (incoming.rev !== current.rev) return incoming.rev > current.rev;
  return incoming.senderTabId > current.senderTabId;
}

function getFieldStamps(d: SyncedThreadDraft): DraftFieldStamps {
  if (d.fields) return d.fields;
  const fallback: DraftFieldStamp = { rev: d.rev, updatedAt: d.updatedAt, senderTabId: '' };
  return { text: fallback, attachments: fallback, stashedDrafts: fallback };
}

function sanitizeDraft(raw: unknown): SyncedThreadDraft | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<SyncedThreadDraft>;
  const text = typeof obj.text === 'string' ? obj.text : '';
  const attachments = Array.isArray(obj.attachments)
    ? obj.attachments.map(sanitizeAttachment).filter((x): x is NaraSerializedAttachment => x !== null)
    : [];
  const stashedDrafts: SyncedStashedDraft[] = Array.isArray(obj.stashedDrafts)
    ? obj.stashedDrafts
        .map((entry): SyncedStashedDraft | null => {
          if (!entry || typeof entry !== 'object') return null;
          const e = entry as Partial<SyncedStashedDraft>;
          if (typeof e.id !== 'string' || !e.id) return null;
          const stashedAtts = Array.isArray(e.attachments)
            ? e.attachments
                .map(sanitizeAttachment)
                .filter((x): x is NaraSerializedAttachment => x !== null)
            : [];
          return {
            id: e.id,
            text: typeof e.text === 'string' ? e.text : '',
            attachments: stashedAtts,
            createdAt: typeof e.createdAt === 'number' && Number.isFinite(e.createdAt) ? e.createdAt : 0,
            ...(e.reuploadOnRestore ? { reuploadOnRestore: true } : {}),
            ...(typeof e.sendClientId === 'string' && e.sendClientId ? { sendClientId: e.sendClientId } : {}),
          };
        })
        .filter((x): x is SyncedStashedDraft => x !== null)
    : [];
  const rev = typeof obj.rev === 'number' && Number.isFinite(obj.rev) && obj.rev >= 0 ? obj.rev : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt
      : 0;
  const rawFields = obj.fields && typeof obj.fields === 'object' ? obj.fields : undefined;
  const fields: DraftFieldStamps = {
    text: sanitizeStamp(rawFields?.text, rev, updatedAt),
    attachments: sanitizeStamp(rawFields?.attachments, rev, updatedAt),
    stashedDrafts: sanitizeStamp(rawFields?.stashedDrafts, rev, updatedAt),
  };
  return {
    text,
    attachments,
    stashedDrafts,
    rev,
    updatedAt,
    fields,
    ...(typeof obj.dirty === 'boolean' ? { dirty: obj.dirty } : {}),
  };
}

function cloneDraft(d: SyncedThreadDraft): SyncedThreadDraft {
  const f = getFieldStamps(d);
  return {
    text: d.text,
    attachments: d.attachments.map((a) => ({ ...a })),
    stashedDrafts: d.stashedDrafts.map((s) => ({
      ...s,
      attachments: s.attachments.map((a) => ({ ...a })),
    })),
    rev: d.rev,
    updatedAt: d.updatedAt,
    fields: {
      text: { ...f.text },
      attachments: { ...f.attachments },
      stashedDrafts: { ...f.stashedDrafts },
    },
    ...(typeof d.dirty === 'boolean' ? { dirty: d.dirty } : {}),
  };
}

function mapKey(scope: string, threadId: string): string {
  return `${scope}\u0000${threadId}`;
}

export class ThreadDraftSyncStore {
  readonly tabId: string;
  private readonly channelName: string;
  private readonly persistDebounceMs: number;
  private readonly maxStoredPerScope: number;
  private readonly nowFn: () => number;

  private readonly cache = new Map<string, SyncedThreadDraft>();
  private readonly listeners = new Map<string, Set<(draft: SyncedThreadDraft) => void>>();
  private readonly outboundListeners = new Set<
    (event: {
      scope: string;
      threadId: string;
      draft: SyncedThreadDraft;
      baseServerSeq: number;
    }) => void
  >();
  private readonly cloudSeqByKey = new Map<string, number>();
  private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly localInFlightAttachments = new Map<string, number>();
  private readonly remoteInFlightAttachments = new Map<string, Set<string>>();

  private channel: BroadcastChannel | null = null;
  private boundStorageHandler: ((e: StorageEvent) => void) | null = null;
  private boundFlushHandler: (() => void) | null = null;
  private started = false;

  constructor(opts: ThreadDraftSyncOptions = {}) {
    this.tabId = opts.tabId ?? randomUuid();
    this.channelName = opts.channelName ?? DEFAULT_CHANNEL_NAME;
    this.persistDebounceMs = opts.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;
    this.maxStoredPerScope = opts.maxStoredPerScope ?? MAX_STORED_DRAFTS_PER_SCOPE;
    this.nowFn = opts.now ?? (() => Date.now());
  }

  private ensureStarted(): void {
    if (this.started) return;
    this.started = true;

    if (typeof BroadcastChannel !== 'undefined') {
      try {
        this.channel = new BroadcastChannel(this.channelName);
        this.channel.onmessage = (ev: MessageEvent<DraftSyncMessage>) => {
          this.handleMessage(ev.data);
        };
        this.broadcast({ type: 'inflight-attachments-query', senderTabId: this.tabId });
      } catch {
        this.channel = null;
      }
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      this.boundStorageHandler = (ev: StorageEvent) => {
        if (!ev.key) return;
        const parsedKey = parseStorageKey(ev.key);
        if (!parsedKey) return;
        // Ignore raw `localStorage.removeItem` events (which also fire on LRU eviction)
        // when this tab already has an in-memory draft; intentional clears and sign-outs
        // propagate with explicit versioned `BroadcastChannel` messages (`draft-update`/`clear-scope`).
        if (!ev.newValue) {
          return;
        }
        try {
          const parsed = sanitizeDraft(JSON.parse(ev.newValue));
          if (parsed) {
            this.applyRemoteDraft(parsedKey.scope, parsedKey.threadId, parsed, {
              useCloudMerge: parsed.dirty === false,
            });
          }
        } catch {
          // ignore malformed storage entries
        }
      };
      this.boundFlushHandler = () => {
        this.flushPendingPersists();
        if (this.localInFlightAttachments.size > 0) {
          this.localInFlightAttachments.clear();
          this.broadcast({ type: 'inflight-attachments', senderTabId: this.tabId, paths: [] });
        }
      };
      window.addEventListener('storage', this.boundStorageHandler);
      window.addEventListener('pagehide', this.boundFlushHandler);
      window.addEventListener('beforeunload', this.boundFlushHandler);
    }
  }

  getDraft(scope: string, threadId: string): SyncedThreadDraft {
    if (!scope || !threadId) return cloneDraft(EMPTY_SYNCED_DRAFT);
    this.ensureStarted();
    const k = mapKey(scope, threadId);
    const cached = this.cache.get(k);
    if (cached) return cloneDraft(cached);

    const loaded = this.readFromStorage(scope, threadId);
    if (loaded) {
      this.cache.set(k, loaded);
      return cloneDraft(loaded);
    }
    return cloneDraft(EMPTY_SYNCED_DRAFT);
  }

  subscribe(
    scope: string,
    threadId: string,
    listener: (draft: SyncedThreadDraft) => void,
  ): () => void {
    if (!scope || !threadId) return () => undefined;
    this.ensureStarted();
    const k = mapKey(scope, threadId);
    let set = this.listeners.get(k);
    if (!set) {
      set = new Set();
      this.listeners.set(k, set);
    }
    set.add(listener);
    if (!this.cache.has(k)) {
      this.broadcast({ type: 'draft-sync-request', senderTabId: this.tabId, scope, threadId });
    }
    return () => {
      const cur = this.listeners.get(k);
      if (!cur) return;
      cur.delete(listener);
      if (cur.size === 0) {
        this.listeners.delete(k);
      }
    };
  }

  updateDraft(
    scope: string,
    threadId: string,
    patch: {
      text?: string;
      attachments?: readonly NaraSerializedAttachment[];
      stashedDrafts?: readonly SyncedStashedDraft[];
    },
    opts?: { immediatePersist?: boolean },
  ): SyncedThreadDraft {
    if (!scope || !threadId) return cloneDraft(EMPTY_SYNCED_DRAFT);
    this.ensureStarted();
    const k = mapKey(scope, threadId);
    const cachedPrev = this.cache.get(k);
    const prev = cachedPrev ?? this.readFromStorage(scope, threadId) ?? EMPTY_SYNCED_DRAFT;
    const prevFields = getFieldStamps(prev);
    const prevMaxUpdatedAt = Math.max(
      prev.updatedAt,
      prevFields.text.updatedAt,
      prevFields.attachments.updatedAt,
      prevFields.stashedDrafts.updatedAt,
    );
    const preserveMonotonicFloor =
      prevMaxUpdatedAt > 0 && (cachedPrev !== undefined || prev.dirty === false);
    const now = Math.max(this.nowFn(), preserveMonotonicFloor ? prevMaxUpdatedAt + 1 : 0);
    const floor = this.readScopeRevFloor(scope);
    const nextRev = Math.max(prev.rev, floor) + 1;
    const nextStamp = (prevStamp: DraftFieldStamp): DraftFieldStamp => ({
      rev: Math.max(prevStamp.rev, floor) + 1,
      updatedAt: now,
      senderTabId: this.tabId,
    });
    const nextFields: DraftFieldStamps = {
      text: patch.text !== undefined ? nextStamp(prevFields.text) : { ...prevFields.text },
      attachments:
        patch.attachments !== undefined
          ? nextStamp(prevFields.attachments)
          : { ...prevFields.attachments },
      stashedDrafts:
        patch.stashedDrafts !== undefined
          ? nextStamp(prevFields.stashedDrafts)
          : { ...prevFields.stashedDrafts },
    };
    const next: SyncedThreadDraft = {
      text: patch.text !== undefined ? patch.text : prev.text,
      attachments:
        patch.attachments !== undefined
          ? patch.attachments.map((a) => ({ ...a }))
          : prev.attachments.map((a) => ({ ...a })),
      stashedDrafts:
        patch.stashedDrafts !== undefined
          ? patch.stashedDrafts.map((s) => ({
              ...s,
              attachments: s.attachments.map((a) => ({ ...a })),
            }))
          : prev.stashedDrafts.map((s) => ({
              ...s,
              attachments: s.attachments.map((a) => ({ ...a })),
            })),
      rev: nextRev,
      updatedAt: now,
      fields: nextFields,
      dirty: true,
    };
    this.cache.set(k, next);
    this.bumpScopeRevFloor(scope, nextRev);

    this.broadcast({
      type: 'draft-update',
      senderTabId: this.tabId,
      scope,
      threadId,
      draft: next,
    });

    if (opts?.immediatePersist || isDraftEmpty(next)) {
      this.cancelPersistTimer(k);
      this.writeToStorage(scope, threadId, next);
    } else {
      this.schedulePersist(scope, threadId, k);
    }

    this.emitOutboundUpdate(scope, threadId, next);
    return cloneDraft(next);
  }

  onOutboundUpdate(
    listener: (event: {
      scope: string;
      threadId: string;
      draft: SyncedThreadDraft;
      baseServerSeq: number;
    }) => void,
  ): () => void {
    this.ensureStarted();
    this.outboundListeners.add(listener);
    return () => {
      this.outboundListeners.delete(listener);
    };
  }

  getServerSeq(scope: string, threadId: string): number {
    if (!scope || !threadId) return 0;
    return this.cloudSeqByKey.get(mapKey(scope, threadId)) ?? 0;
  }

  ackCloudUpdate(
    scope: string,
    threadId: string,
    serverSeq: number,
    ackedRev?: number,
    rawServerDraft?: unknown,
  ): void {
    if (!scope || !threadId || !Number.isFinite(serverSeq) || serverSeq <= 0) return;
    const serverDraft = rawServerDraft ? sanitizeDraft(rawServerDraft) : null;
    this.applyAckCalibration(scope, threadId, serverSeq, ackedRev, serverDraft, true);
    this.broadcast({
      type: 'draft-ack',
      senderTabId: this.tabId,
      scope,
      threadId,
      serverSeq,
      ...(ackedRev !== undefined ? { ackedRev } : {}),
      ...(serverDraft ? { serverDraft } : {}),
    });
  }

  private applyAckCalibration(
    scope: string,
    threadId: string,
    serverSeq: number,
    ackedRev: number | undefined,
    serverDraft: SyncedThreadDraft | null,
    persist: boolean,
  ): void {
    const k = mapKey(scope, threadId);
    const prev = this.cloudSeqByKey.get(k) ?? 0;
    if (serverSeq > prev) {
      this.cloudSeqByKey.set(k, serverSeq);
    }
    this.bumpScopeRevFloor(scope, serverSeq);
    const cached = this.cache.get(k);
    if (!cached) return;

    const fullyAcked =
      ackedRev !== undefined ? cached.rev <= ackedRev : cached.dirty === false;
    let nextDraft = cached;
    let changed = false;
    let contentChanged = false;

    if (serverDraft) {
      const curF = getFieldStamps(cached);
      const srvF = getFieldStamps(serverDraft);
      const shouldAdoptField = (cur: DraftFieldStamp, srv: DraftFieldStamp): boolean => {
        if (ackedRev === undefined && cached.dirty !== false) return false;
        if (ackedRev !== undefined && cur.rev > ackedRev) return false;
        if (srv.updatedAt === 0 && srv.rev === 0 && (cur.updatedAt > 0 || cur.rev > 0)) return false;
        return true;
      };
      const adoptText = shouldAdoptField(curF.text, srvF.text);
      const adoptAttachments = shouldAdoptField(curF.attachments, srvF.attachments);
      const adoptStashed = shouldAdoptField(curF.stashedDrafts, srvF.stashedDrafts);

      const nextText = adoptText ? serverDraft.text : cached.text;
      const nextAttachments = adoptAttachments
        ? serverDraft.attachments.map((a) => ({ ...a }))
        : cached.attachments;
      const nextStashed = adoptStashed
        ? serverDraft.stashedDrafts.map((s) => ({
            ...s,
            attachments: s.attachments.map((a) => ({ ...a })),
          }))
        : cached.stashedDrafts;

      contentChanged =
        (adoptText && nextText !== cached.text) ||
        (adoptAttachments && JSON.stringify(nextAttachments) !== JSON.stringify(cached.attachments)) ||
        (adoptStashed && JSON.stringify(nextStashed) !== JSON.stringify(cached.stashedDrafts));

      const nextFields: DraftFieldStamps = {
        text: adoptText ? { ...srvF.text } : { ...curF.text },
        attachments: adoptAttachments ? { ...srvF.attachments } : { ...curF.attachments },
        stashedDrafts: adoptStashed ? { ...srvF.stashedDrafts } : { ...curF.stashedDrafts },
      };
      const nextUpdatedAt = fullyAcked
        ? serverDraft.updatedAt
        : Math.max(
            serverDraft.updatedAt,
            nextFields.text.updatedAt,
            nextFields.attachments.updatedAt,
            nextFields.stashedDrafts.updatedAt,
          );
      const nextRev = Math.max(cached.rev, serverDraft.rev, serverSeq);
      const metadataChanged =
        nextFields.text.updatedAt !== curF.text.updatedAt ||
        nextFields.text.rev !== curF.text.rev ||
        nextFields.attachments.updatedAt !== curF.attachments.updatedAt ||
        nextFields.attachments.rev !== curF.attachments.rev ||
        nextFields.stashedDrafts.updatedAt !== curF.stashedDrafts.updatedAt ||
        nextFields.stashedDrafts.rev !== curF.stashedDrafts.rev ||
        nextUpdatedAt !== cached.updatedAt ||
        nextRev !== cached.rev;
      if (metadataChanged || contentChanged) {
        nextDraft = {
          ...nextDraft,
          text: nextText,
          attachments: nextAttachments,
          stashedDrafts: nextStashed,
          rev: nextRev,
          updatedAt: nextUpdatedAt,
          fields: nextFields,
        };
        changed = true;
      }
    }

    if (fullyAcked && nextDraft.dirty !== false) {
      nextDraft = { ...nextDraft, dirty: false };
      changed = true;
    }

    if (changed) {
      this.cache.set(k, nextDraft);
      this.bumpScopeRevFloor(scope, nextDraft.rev);
      if (persist && !this.persistTimers.has(k)) {
        this.writeToStorage(scope, threadId, nextDraft);
      }
      if (contentChanged) {
        this.emitToListeners(k, nextDraft);
      }
    }
  }

  /**
   * Applies an incoming cross-browser draft snapshot/delta from the `DraftSyncHub` Durable Object.
   * Reconciles per-field timestamps, persists locally, updates local listeners, and fans out to
   * sibling tabs in the same browser via `BroadcastChannel` (`fromCloud: true`) without echoing
   * back to the cloud socket.
   */
  applyCloudDraft(
    scope: string,
    threadId: string,
    rawDraft: unknown,
    opts?: { serverSeq?: number },
  ): SyncedThreadDraft | null {
    if (!scope || !threadId) return null;
    this.ensureStarted();
    const incoming = sanitizeDraft(rawDraft);
    if (!incoming) return null;
    const k = mapKey(scope, threadId);
    const serverSeq =
      typeof opts?.serverSeq === 'number' && Number.isFinite(opts.serverSeq) && opts.serverSeq > 0
        ? Math.floor(opts.serverSeq)
        : 0;
    if (serverSeq > (this.cloudSeqByKey.get(k) ?? 0)) {
      this.cloudSeqByKey.set(k, serverSeq);
    }
    const existing = this.cache.get(k) ?? this.readFromStorage(scope, threadId);
    if (existing && !this.cache.has(k)) {
      this.cache.set(k, existing);
    }
    const merged = this.applyRemoteDraft(scope, threadId, incoming, {
      fromCloud: true,
      serverSeq,
    });
    return merged ? cloneDraft(merged) : cloneDraft(this.cache.get(k) ?? incoming);
  }

  /**
   * Lists cached and `localStorage`-persisted drafts for `scope` so the Leader tab can push
   * any newer offline edits to the `DraftSyncHub` DO after receiving an initial snapshot.
   */
  listLocalDrafts(
    scope: string,
  ): Array<{ threadId: string; draft: SyncedThreadDraft; baseServerSeq: number }> {
    if (!scope) return [];
    this.ensureStarted();
    const byThread = new Map<string, SyncedThreadDraft>();
    for (const [k, draft] of this.cache.entries()) {
      const sep = k.indexOf('\u0000');
      if (sep <= 0) continue;
      if (k.slice(0, sep) !== scope) continue;
      byThread.set(k.slice(sep + 1), draft);
    }
    if (typeof localStorage !== 'undefined') {
      const prefix = `${STORAGE_PREFIX}${encodeURIComponent(scope)}::`;
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(prefix)) continue;
        const parsedKey = parseStorageKey(key);
        if (!parsedKey || parsedKey.scope !== scope || byThread.has(parsedKey.threadId)) continue;
        const loaded = this.readFromStorage(scope, parsedKey.threadId);
        if (loaded) {
          this.cache.set(mapKey(scope, parsedKey.threadId), loaded);
          byThread.set(parsedKey.threadId, loaded);
        }
      }
    }
    const out: Array<{ threadId: string; draft: SyncedThreadDraft; baseServerSeq: number }> = [];
    for (const [threadId, draft] of byThread.entries()) {
      out.push({
        threadId,
        draft: cloneDraft(draft),
        baseServerSeq: this.getServerSeq(scope, threadId),
      });
    }
    return out;
  }

  /**
   * Updates the draft only if its current revision still matches `expectedRev` (used when
   * clearing or popping a stashed draft after a send completes, so newer edits typed in
   * another window while the send was in flight are never wiped out).
   */
  updateDraftIfRevisionMatches(
    scope: string,
    threadId: string,
    expectedRev: number,
    patch: {
      text?: string;
      attachments?: readonly NaraSerializedAttachment[];
      stashedDrafts?: readonly SyncedStashedDraft[];
    },
    opts?: { immediatePersist?: boolean },
  ): { applied: boolean; draft: SyncedThreadDraft } {
    const current = this.getDraft(scope, threadId);
    if (current.rev !== expectedRev) {
      return { applied: false, draft: current };
    }
    return {
      applied: true,
      draft: this.updateDraft(scope, threadId, patch, opts),
    };
  }

  clearScope(scope: string): void {
    if (!scope) return;
    this.ensureStarted();
    const matchesScope = (candidate: string) =>
      candidate === scope || candidate.startsWith(`${scope}:`);
    for (const k of [...this.cache.keys()]) {
      const sep = k.indexOf('\u0000');
      if (sep <= 0) continue;
      const candidateScope = k.slice(0, sep);
      if (matchesScope(candidateScope)) {
        this.cancelPersistTimer(k);
        this.cache.delete(k);
        this.cloudSeqByKey.delete(k);
        this.emitToListeners(k, EMPTY_SYNCED_DRAFT);
      }
    }
    for (const k of [...this.cloudSeqByKey.keys()]) {
      const sep = k.indexOf('\u0000');
      if (sep > 0 && matchesScope(k.slice(0, sep))) {
        this.cloudSeqByKey.delete(k);
      }
    }
    this.clearStorageScope(scope);
    this.broadcast({
      type: 'clear-scope',
      senderTabId: this.tabId,
      scope,
    });
  }

  flushPendingPersists(): void {
    for (const [k, timer] of [...this.persistTimers.entries()]) {
      clearTimeout(timer);
      this.persistTimers.delete(k);
      const sep = k.indexOf('\u0000');
      if (sep <= 0) continue;
      const scope = k.slice(0, sep);
      const threadId = k.slice(sep + 1);
      const draft = this.cache.get(k);
      if (draft) {
        this.writeToStorage(scope, threadId, draft);
      }
    }
  }

  retainInFlightAttachments(paths: readonly string[]): void {
    if (paths.length === 0) return;
    this.ensureStarted();
    let changed = false;
    for (const path of paths) {
      if (!path) continue;
      const prev = this.localInFlightAttachments.get(path) ?? 0;
      this.localInFlightAttachments.set(path, prev + 1);
      if (prev === 0) changed = true;
    }
    if (changed) {
      this.broadcastLocalInFlightAttachments();
    }
  }

  releaseInFlightAttachments(paths: readonly string[]): void {
    if (paths.length === 0) return;
    let changed = false;
    for (const path of paths) {
      if (!path) continue;
      const prev = this.localInFlightAttachments.get(path) ?? 0;
      if (prev <= 1) {
        if (this.localInFlightAttachments.delete(path)) changed = true;
      } else {
        this.localInFlightAttachments.set(path, prev - 1);
      }
    }
    if (changed) {
      this.broadcastLocalInFlightAttachments();
    }
  }

  isAttachmentInFlight(path: string): boolean {
    if (!path) return false;
    if ((this.localInFlightAttachments.get(path) ?? 0) > 0) return true;
    for (const set of this.remoteInFlightAttachments.values()) {
      if (set.has(path)) return true;
    }
    return false;
  }

  private broadcastLocalInFlightAttachments(): void {
    this.broadcast({
      type: 'inflight-attachments',
      senderTabId: this.tabId,
      paths: [...this.localInFlightAttachments.keys()],
    });
  }

  dispose(): void {
    this.flushPendingPersists();
    if (this.localInFlightAttachments.size > 0) {
      this.localInFlightAttachments.clear();
      this.broadcastLocalInFlightAttachments();
    }
    this.remoteInFlightAttachments.clear();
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

  private handleMessage(msg: DraftSyncMessage): void {
    if (!msg || typeof msg !== 'object' || msg.senderTabId === this.tabId) return;
    if (msg.type === 'clear-scope' && typeof msg.scope === 'string') {
      const matchesScope = (candidate: string) =>
        candidate === msg.scope || candidate.startsWith(`${msg.scope}:`);
      for (const k of [...this.cache.keys()]) {
        const sep = k.indexOf('\u0000');
        if (sep <= 0) continue;
        if (matchesScope(k.slice(0, sep))) {
          this.cancelPersistTimer(k);
          this.cache.delete(k);
          this.cloudSeqByKey.delete(k);
          this.emitToListeners(k, EMPTY_SYNCED_DRAFT);
        }
      }
      for (const k of [...this.cloudSeqByKey.keys()]) {
        const sep = k.indexOf('\u0000');
        if (sep > 0 && matchesScope(k.slice(0, sep))) {
          this.cloudSeqByKey.delete(k);
        }
      }
      return;
    }
    if (msg.type === 'inflight-attachments-query') {
      if (this.localInFlightAttachments.size > 0) {
        this.broadcastLocalInFlightAttachments();
      }
      return;
    }
    if (msg.type === 'inflight-attachments' && Array.isArray(msg.paths)) {
      const nextPaths = msg.paths.filter((p): p is string => typeof p === 'string' && p.length > 0);
      if (nextPaths.length === 0) {
        this.remoteInFlightAttachments.delete(msg.senderTabId);
      } else {
        this.remoteInFlightAttachments.set(msg.senderTabId, new Set(nextPaths));
      }
      return;
    }
    if (
      msg.type === 'draft-sync-request' &&
      typeof msg.scope === 'string' &&
      typeof msg.threadId === 'string'
    ) {
      const existing = this.cache.get(mapKey(msg.scope, msg.threadId));
      if (existing) {
        this.broadcast({
          type: 'draft-update',
          senderTabId: this.tabId,
          scope: msg.scope,
          threadId: msg.threadId,
          draft: existing,
        });
      }
      return;
    }
    if (
      msg.type === 'draft-ack' &&
      typeof msg.scope === 'string' &&
      typeof msg.threadId === 'string' &&
      typeof msg.serverSeq === 'number' &&
      msg.serverSeq > 0
    ) {
      const serverDraft = msg.serverDraft ? sanitizeDraft(msg.serverDraft) : null;
      this.applyAckCalibration(
        msg.scope,
        msg.threadId,
        msg.serverSeq,
        typeof msg.ackedRev === 'number' ? msg.ackedRev : undefined,
        serverDraft,
        false,
      );
      return;
    }
    if (
      msg.type === 'draft-update' &&
      typeof msg.scope === 'string' &&
      typeof msg.threadId === 'string'
    ) {
      const sanitized = sanitizeDraft(msg.draft);
      if (sanitized) {
        const applied = this.applyRemoteDraft(msg.scope, msg.threadId, sanitized, {
          useCloudMerge: msg.fromCloud === true,
        });
        // When a sibling Follower tab in this same browser edits a thread draft, notify the
        // Leader's cloud socket so it forwards the edit to the DO (never echo cloud-originated updates).
        if (applied && !msg.fromCloud) {
          this.emitOutboundUpdate(msg.scope, msg.threadId, applied);
        }
      }
    }
  }

  private emitOutboundUpdate(scope: string, threadId: string, draft: SyncedThreadDraft): void {
    if (this.outboundListeners.size === 0) return;
    const copy = cloneDraft(draft);
    const baseServerSeq = this.getServerSeq(scope, threadId);
    for (const listener of [...this.outboundListeners]) {
      try {
        listener({ scope, threadId, draft: copy, baseServerSeq });
      } catch {
        // isolate listener errors
      }
    }
  }

  private applyRemoteDraft(
    scope: string,
    threadId: string,
    incoming: SyncedThreadDraft,
    opts?: { fromCloud?: boolean; useCloudMerge?: boolean; serverSeq?: number },
  ): SyncedThreadDraft | null {
    const k = mapKey(scope, threadId);
    const current = this.cache.get(k);
    const rebroadcastCloud = opts?.fromCloud === true;
    const useCloudMerge = rebroadcastCloud || opts?.useCloudMerge === true;
    const seqFloor = opts?.serverSeq ?? 0;

    if (!current) {
      this.cancelPersistTimer(k);
      const adoptedBase = cloneDraft(incoming);
      const adopted: SyncedThreadDraft = {
        ...adoptedBase,
        rev: seqFloor > adoptedBase.rev ? seqFloor : adoptedBase.rev,
        ...(useCloudMerge ? { dirty: false } : {}),
      };
      this.cache.set(k, adopted);
      this.bumpScopeRevFloor(scope, adopted.rev);
      if (rebroadcastCloud) {
        this.writeToStorage(scope, threadId, adopted);
        this.broadcast({
          type: 'draft-update',
          senderTabId: this.tabId,
          scope,
          threadId,
          draft: adopted,
          fromCloud: true,
        });
      }
      this.emitToListeners(k, adopted);
      return adopted;
    }

    const curF = getFieldStamps(current);
    const incF = getFieldStamps(incoming);
    const compare = useCloudMerge ? isCloudStampNewer : isStampNewer;
    const takeText = compare(incF.text, curF.text);
    const takeAttachments = compare(incF.attachments, curF.attachments);
    const takeStashed = compare(incF.stashedDrafts, curF.stashedDrafts);

    const wasUnsynced = current.dirty !== false;
    const localBeatCloud =
      useCloudMerge &&
      wasUnsynced &&
      ((!takeText && isCloudStampNewer(curF.text, incF.text)) ||
        (!takeAttachments && isCloudStampNewer(curF.attachments, incF.attachments)) ||
        (!takeStashed && isCloudStampNewer(curF.stashedDrafts, incF.stashedDrafts)));

    if (!takeText && !takeAttachments && !takeStashed && incoming.rev <= current.rev) {
      if (seqFloor > current.rev) {
        this.bumpScopeRevFloor(scope, seqFloor);
      }
      if (useCloudMerge) {
        if (localBeatCloud && current.dirty !== true) {
          this.cache.set(k, { ...current, dirty: true });
        } else if (!localBeatCloud && current.dirty !== false) {
          const exactContentMatch =
            incoming.text === current.text &&
            JSON.stringify(incoming.attachments) === JSON.stringify(current.attachments) &&
            JSON.stringify(incoming.stashedDrafts) === JSON.stringify(current.stashedDrafts);
          if (incoming.dirty === false || (rebroadcastCloud && exactContentMatch)) {
            const settled = { ...current, dirty: false };
            this.cache.set(k, settled);
            if (rebroadcastCloud && !this.persistTimers.has(k)) {
              this.writeToStorage(scope, threadId, settled);
            }
          }
        }
      }
      return null;
    }

    const baseRev = Math.max(current.rev, incoming.rev, seqFloor);
    const mergedRev =
      baseRev > current.rev
        ? baseRev
        : takeText || takeAttachments || takeStashed
          ? current.rev + 1
          : current.rev;
    const nextDirty = useCloudMerge
      ? localBeatCloud
      : incoming.dirty === true || current.dirty === true;
    const merged: SyncedThreadDraft = {
      text: takeText ? incoming.text : current.text,
      attachments: takeAttachments
        ? incoming.attachments.map((a) => ({ ...a }))
        : current.attachments.map((a) => ({ ...a })),
      stashedDrafts: takeStashed
        ? incoming.stashedDrafts.map((s) => ({
            ...s,
            attachments: s.attachments.map((a) => ({ ...a })),
          }))
        : current.stashedDrafts.map((s) => ({
            ...s,
            attachments: s.attachments.map((a) => ({ ...a })),
          })),
      rev: mergedRev,
      updatedAt: Math.max(current.updatedAt, incoming.updatedAt),
      fields: {
        text: takeText ? { ...incF.text, rev: Math.max(incF.text.rev, seqFloor) } : { ...curF.text },
        attachments: takeAttachments
          ? { ...incF.attachments, rev: Math.max(incF.attachments.rev, seqFloor) }
          : { ...curF.attachments },
        stashedDrafts: takeStashed
          ? { ...incF.stashedDrafts, rev: Math.max(incF.stashedDrafts.rev, seqFloor) }
          : { ...curF.stashedDrafts },
      },
      dirty: nextDirty,
    };
    const hadPendingLocalPersist = this.persistTimers.has(k);
    const mergedWithLocalField =
      (takeText || takeAttachments || takeStashed) &&
      (!takeText || !takeAttachments || !takeStashed);
    this.cancelPersistTimer(k);
    this.cache.set(k, merged);
    this.bumpScopeRevFloor(scope, merged.rev);
    if (rebroadcastCloud && (takeText || takeAttachments || takeStashed)) {
      this.writeToStorage(scope, threadId, merged);
      this.broadcast({
        type: 'draft-update',
        senderTabId: this.tabId,
        scope,
        threadId,
        draft: merged,
        fromCloud: true,
      });
    } else if (
      mergedWithLocalField ||
      (hadPendingLocalPersist && (!takeText || !takeAttachments || !takeStashed))
    ) {
      this.schedulePersist(scope, threadId, k);
    }
    if (takeText || takeAttachments || takeStashed) {
      this.emitToListeners(k, merged);
      return merged;
    }
    return null;
  }

  private emitToListeners(k: string, draft: SyncedThreadDraft): void {
    const set = this.listeners.get(k);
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

  private broadcast(msg: DraftSyncMessage): void {
    try {
      this.channel?.postMessage(msg);
    } catch {
      // ignore closed channel
    }
  }

  private cancelPersistTimer(k: string): void {
    const existing = this.persistTimers.get(k);
    if (existing) {
      clearTimeout(existing);
      this.persistTimers.delete(k);
    }
  }

  private schedulePersist(scope: string, threadId: string, k: string): void {
    this.cancelPersistTimer(k);
    const timer = setTimeout(() => {
      this.persistTimers.delete(k);
      const draft = this.cache.get(k);
      if (draft) {
        this.writeToStorage(scope, threadId, draft);
      }
    }, this.persistDebounceMs);
    this.persistTimers.set(k, timer);
  }

  private readFromStorage(scope: string, threadId: string): SyncedThreadDraft | null {
    if (typeof localStorage === 'undefined') return null;
    try {
      const raw = localStorage.getItem(makeStorageKey(scope, threadId));
      if (!raw) return null;
      return sanitizeDraft(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  private writeToStorage(scope: string, threadId: string, draft: SyncedThreadDraft): void {
    if (typeof localStorage === 'undefined') return;
    const key = makeStorageKey(scope, threadId);
    try {
      // Persist even cleared drafts as lightweight version tombstones so newly opened windows
      // start from `rev + 1` instead of `rev = 1` (which existing windows with higher `rev` would reject).
      // Account sign-out still removes all keys via `clearStorageScope()`.
      localStorage.setItem(key, JSON.stringify(draft));
      this.pruneStorageScope(scope);
    } catch {
      // Ignore storage quota / security errors
    }
  }

  private pruneStorageScope(scope: string): void {
    if (typeof localStorage === 'undefined') return;
    const prefix = `${STORAGE_PREFIX}${encodeURIComponent(scope)}::`;
    const entries: Array<{ key: string; updatedAt: number }> = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith(prefix)) continue;
      let updatedAt = 0;
      try {
        const parsed = JSON.parse(localStorage.getItem(key) ?? '') as { updatedAt?: unknown };
        if (typeof parsed?.updatedAt === 'number') updatedAt = parsed.updatedAt;
      } catch {
        updatedAt = 0;
      }
      entries.push({ key, updatedAt });
    }
    if (entries.length <= this.maxStoredPerScope) return;
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    for (let i = this.maxStoredPerScope; i < entries.length; i += 1) {
      try {
        localStorage.removeItem(entries[i]!.key);
      } catch {
        // ignore
      }
    }
  }

  private readScopeRevFloor(scope: string): number {
    if (typeof localStorage === 'undefined') return 0;
    try {
      const raw = localStorage.getItem(`${REV_FLOOR_PREFIX}${encodeURIComponent(scope)}`);
      const n = raw ? Number(raw) : 0;
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  private bumpScopeRevFloor(scope: string, rev: number): void {
    if (typeof localStorage === 'undefined' || rev <= 0) return;
    try {
      const cur = this.readScopeRevFloor(scope);
      if (rev > cur) {
        localStorage.setItem(`${REV_FLOOR_PREFIX}${encodeURIComponent(scope)}`, String(rev));
      }
    } catch {
      // Ignore storage quota errors
    }
  }

  private clearStorageScope(scope: string): void {
    if (typeof localStorage === 'undefined') return;
    const toDelete: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (key.startsWith(REV_FLOOR_PREFIX)) {
        try {
          const floorScope = decodeURIComponent(key.slice(REV_FLOOR_PREFIX.length));
          if (floorScope === scope || floorScope.startsWith(`${scope}:`)) {
            toDelete.push(key);
          }
        } catch {
          // ignore
        }
        continue;
      }
      const parsed = parseStorageKey(key);
      if (parsed && (parsed.scope === scope || parsed.scope.startsWith(`${scope}:`))) {
        toDelete.push(key);
      }
    }
    for (const key of toDelete) {
      try {
        localStorage.removeItem(key);
      } catch {
        // ignore
      }
    }
  }
}

export const threadDraftSync = getOrCreateShellSingleton(
  'threadDraftSync',
  () => new ThreadDraftSyncStore(),
);
