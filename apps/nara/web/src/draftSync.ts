import {
  CrossTabDraftTransport,
  DebouncedKeyedScheduler,
  ImeDraftHoldMap,
  addKeyedListener,
  decodeScopedStorageKey,
  decodeScopedSubStorageKey,
  emitToKeyedListeners,
  encodeScopedStorageKey,
  listLocalStorageKeys,
  makeCompositeKey,
  matchesAccountScopePrefix,
  mergeDeferredAttachments,
  readJsonFromLocalStorage,
  removeLocalStorageKeys,
  splitCompositeKey,
  writeJsonToLocalStorage,
} from './draftStorage';
import {
  EMPTY_SYNCED_DRAFT,
  buildUpdatedThreadDraft,
  cloneThreadDraft,
  computeThreadAckCalibration,
  isThreadDraftEmpty,
  mergeRemoteThreadDraft,
  sanitizeThreadDraft,
  type DraftSyncMessage,
  type SyncedThreadDraft,
  type ThreadDraftOutboundEvent,
  type ThreadDraftPatch,
  type ThreadDraftSyncOptions,
} from './draftSyncModel';
import { randomUuid } from './net/browserCrypto';
import { getDefaultLocalStorage, readStorageItem } from './scopedStorage';
import { getOrCreateShellSingleton } from './shellHost';

export {
  EMPTY_SYNCED_DRAFT,
  deserializeStashedDrafts,
  serializeStashedDrafts,
  type DraftFieldStamp,
  type DraftFieldStamps,
  type SyncedStashedDraft,
  type SyncedThreadDraft,
  type ThreadDraftSyncOptions,
} from './draftSyncModel';

const DEFAULT_CHANNEL_NAME = 'nara_draft_sync_v1';
const STORAGE_PREFIX = 'nara_draft_v1::';
const REV_FLOOR_PREFIX = 'nara_draft_rev_floor_v1::';
const MAX_STORED_DRAFTS_PER_SCOPE = 40;
const DEFAULT_PERSIST_DEBOUNCE_MS = 180;

export class ThreadDraftSyncStore {
  readonly tabId: string;
  private readonly persistDebounceMs: number;
  private readonly maxStoredPerScope: number;
  private readonly nowFn: () => number;
  private readonly transport: CrossTabDraftTransport<DraftSyncMessage>;

  private readonly cache = new Map<string, SyncedThreadDraft>();
  private readonly listeners = new Map<string, Set<(draft: SyncedThreadDraft) => void>>();
  private readonly outboundListeners = new Set<(event: ThreadDraftOutboundEvent) => void>();
  private readonly cloudSeqByKey = new Map<string, number>();
  private readonly persistScheduler = new DebouncedKeyedScheduler();
  private readonly localInFlightAttachments = new Map<string, number>();
  private readonly remoteInFlightAttachments = new Map<string, Set<string>>();
  private readonly imeHolds = new ImeDraftHoldMap<{
    scope: string;
    threadId: string;
    text: string;
  }>();

  constructor(opts: ThreadDraftSyncOptions = {}) {
    this.tabId = opts.tabId ?? randomUuid();
    this.persistDebounceMs = opts.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;
    this.maxStoredPerScope = opts.maxStoredPerScope ?? MAX_STORED_DRAFTS_PER_SCOPE;
    this.nowFn = opts.now ?? (() => Date.now());
    this.transport = new CrossTabDraftTransport<DraftSyncMessage>({
      channelName: opts.channelName ?? DEFAULT_CHANNEL_NAME,
      onMessage: (data) => this.handleMessage(data),
      onChannelOpen: () => {
        this.transport.broadcast({ type: 'inflight-attachments-query', senderTabId: this.tabId });
      },
      onStorageValue: (key, newValue) => this.handleStorageValue(key, newValue),
      onPageFlush: () => {
        for (const [, drained] of this.imeHolds.drainStaged((key) => {
          const parts = splitCompositeKey(key);
          if (!parts) return '';
          return (this.cache.get(key) ?? this.readFromStorage(parts.scope, parts.id))?.text ?? '';
        })) {
          this.applyLocalUpdate(
            drained.payload.scope,
            drained.payload.threadId,
            { text: drained.payload.text },
            undefined,
            true,
          );
        }
        this.flushPendingPersists();
        if (this.localInFlightAttachments.size > 0) {
          this.localInFlightAttachments.clear();
          this.broadcastLocalInFlightAttachments();
        }
      },
    });
  }

  private handleStorageValue(key: string, newValue: string): void {
    const parsedKey = decodeScopedSubStorageKey(STORAGE_PREFIX, key);
    if (!parsedKey) return;
    try {
      const parsed = sanitizeThreadDraft(JSON.parse(newValue));
      if (parsed) {
        this.applyRemoteDraft(parsedKey.scope, parsedKey.subKey, parsed, {
          useCloudMerge: parsed.dirty === false,
        });
      }
    } catch {
      return;
    }
  }

  getDraft(scope: string, threadId: string): SyncedThreadDraft {
    if (!scope || !threadId) return cloneThreadDraft(EMPTY_SYNCED_DRAFT);
    this.transport.start();
    const key = makeCompositeKey(scope, threadId);
    const cached = this.cache.get(key);
    if (cached) return cloneThreadDraft(cached);

    const loaded = this.readFromStorage(scope, threadId);
    if (loaded) {
      this.cache.set(key, loaded);
      return cloneThreadDraft(loaded);
    }
    return cloneThreadDraft(EMPTY_SYNCED_DRAFT);
  }

  subscribe(
    scope: string,
    threadId: string,
    listener: (draft: SyncedThreadDraft) => void,
  ): () => void {
    if (!scope || !threadId) return () => undefined;
    this.transport.start();
    const key = makeCompositeKey(scope, threadId);
    const unsubscribe = addKeyedListener(this.listeners, key, listener);
    if (!this.cache.has(key)) {
      this.transport.broadcast({
        type: 'draft-sync-request',
        senderTabId: this.tabId,
        scope,
        threadId,
      });
    }
    return unsubscribe;
  }

  isImeComposing(scope: string, threadId: string): boolean {
    return Boolean(scope && threadId && this.imeHolds.isHeld(makeCompositeKey(scope, threadId)));
  }

  setImeComposing(scope: string, threadId: string, active: boolean): void {
    if (!scope || !threadId) return;
    const key = makeCompositeKey(scope, threadId);
    if (active) {
      this.imeHolds.begin(key);
      return;
    }
    this.cancelImeDraft(scope, threadId);
  }

  stageImeDraftText(scope: string, threadId: string, text: string): boolean {
    if (!scope || !threadId) return false;
    this.transport.start();
    return this.imeHolds.stage(makeCompositeKey(scope, threadId), { scope, threadId, text });
  }

  clearStagedImeDraft(scope: string, threadId: string): boolean {
    if (!scope || !threadId) return false;
    return this.imeHolds.clearStaged(makeCompositeKey(scope, threadId));
  }

  commitImeDraftText(
    scope: string,
    threadId: string,
    text: string,
    opts?: { onlyIfStaged?: boolean },
  ): boolean {
    if (!scope || !threadId) return false;
    const key = makeCompositeKey(scope, threadId);
    const released = this.imeHolds.release(key);
    if (!released) return false;
    if (opts?.onlyIfStaged && released.staged === null && !released.flushed) {
      if (released.hasDeferredRemote) {
        const latest = this.cache.get(key);
        if (latest) {
          emitToKeyedListeners(this.listeners, key, latest, cloneThreadDraft);
        }
      }
      return false;
    }
    const existing = this.cache.get(key);
    const next =
      existing && existing.text === text
        ? existing
        : this.applyLocalUpdate(scope, threadId, { text }, undefined, true);
    if (released.hasDeferredRemote) {
      emitToKeyedListeners(this.listeners, key, next, cloneThreadDraft);
    }
    return true;
  }

  cancelImeDraft(scope: string, threadId: string): void {
    if (!scope || !threadId) return;
    const key = makeCompositeKey(scope, threadId);
    const released = this.imeHolds.release(key);
    if (!released) return;
    if (released.flushed && released.authoritativeText !== undefined) {
      const currentText = this.cache.get(key)?.text ?? '';
      if (currentText !== released.authoritativeText) {
        const restored = this.applyLocalUpdate(
          scope,
          threadId,
          { text: released.authoritativeText },
          undefined,
          true,
        );
        if (released.hasDeferredRemote) {
          emitToKeyedListeners(this.listeners, key, restored, cloneThreadDraft);
        }
        return;
      }
    }
    if (released.hasDeferredRemote) {
      const latest = this.cache.get(key);
      if (latest) {
        emitToKeyedListeners(this.listeners, key, latest, cloneThreadDraft);
      }
    }
  }

  updateDraft(
    scope: string,
    threadId: string,
    patch: ThreadDraftPatch,
    opts?: { immediatePersist?: boolean },
  ): SyncedThreadDraft {
    return this.applyLocalUpdate(scope, threadId, patch, opts, false);
  }

  private applyLocalUpdate(
    scope: string,
    threadId: string,
    patch: ThreadDraftPatch,
    opts: { immediatePersist?: boolean } | undefined,
    preserveImeHold: boolean,
  ): SyncedThreadDraft {
    if (!scope || !threadId) return cloneThreadDraft(EMPTY_SYNCED_DRAFT);
    this.transport.start();
    const key = makeCompositeKey(scope, threadId);
    if (!preserveImeHold && patch.text !== undefined) {
      this.imeHolds.release(key);
    }
    const cachedPrev = this.cache.get(key);
    const prev = cachedPrev ?? this.readFromStorage(scope, threadId) ?? EMPTY_SYNCED_DRAFT;
    const baselineAttachmentKeys =
      !preserveImeHold && patch.text === undefined && patch.attachments !== undefined
        ? this.imeHolds.getBaselineAttachmentKeys(key)
        : undefined;
    const effectivePatch =
      baselineAttachmentKeys && patch.attachments !== undefined
        ? {
            ...patch,
            attachments: mergeDeferredAttachments(
              baselineAttachmentKeys,
              prev.attachments,
              patch.attachments,
              (att) => att.path,
            ),
          }
        : patch;
    const next = buildUpdatedThreadDraft(
      prev,
      cachedPrev !== undefined,
      effectivePatch,
      this.nowFn(),
      this.readScopeRevFloor(scope),
      this.tabId,
    );
    this.cache.set(key, next);
    this.bumpScopeRevFloor(scope, next.rev);

    this.transport.broadcast({
      type: 'draft-update',
      senderTabId: this.tabId,
      scope,
      threadId,
      draft: next,
    });

    if (opts?.immediatePersist || isThreadDraftEmpty(next)) {
      this.persistScheduler.cancel(key);
      this.writeToStorage(scope, threadId, next);
    } else {
      this.schedulePersist(scope, threadId, key);
    }

    this.emitOutboundUpdate(scope, threadId, next);
    return cloneThreadDraft(next);
  }

  onOutboundUpdate(listener: (event: ThreadDraftOutboundEvent) => void): () => void {
    this.transport.start();
    this.outboundListeners.add(listener);
    return () => {
      this.outboundListeners.delete(listener);
    };
  }

  getServerSeq(scope: string, threadId: string): number {
    if (!scope || !threadId) return 0;
    return this.cloudSeqByKey.get(makeCompositeKey(scope, threadId)) ?? 0;
  }

  ackCloudUpdate(
    scope: string,
    threadId: string,
    serverSeq: number,
    ackedRev?: number,
    rawServerDraft?: unknown,
  ): void {
    if (!scope || !threadId || !Number.isFinite(serverSeq) || serverSeq <= 0) return;
    const serverDraft = rawServerDraft ? sanitizeThreadDraft(rawServerDraft) : null;
    this.applyAckCalibration(scope, threadId, serverSeq, ackedRev, serverDraft, true);
    this.transport.broadcast({
      type: 'draft-ack',
      senderTabId: this.tabId,
      scope,
      threadId,
      serverSeq,
      ...(ackedRev !== undefined ? { ackedRev } : {}),
      ...(serverDraft ? { serverDraft } : {}),
    });
  }

  applyCloudDraft(
    scope: string,
    threadId: string,
    rawDraft: unknown,
    opts?: { serverSeq?: number },
  ): SyncedThreadDraft | null {
    if (!scope || !threadId) return null;
    this.transport.start();
    const incoming = sanitizeThreadDraft(rawDraft);
    if (!incoming) return null;
    const key = makeCompositeKey(scope, threadId);
    const serverSeq =
      typeof opts?.serverSeq === 'number' && Number.isFinite(opts.serverSeq) && opts.serverSeq > 0
        ? Math.floor(opts.serverSeq)
        : 0;
    if (serverSeq > (this.cloudSeqByKey.get(key) ?? 0)) {
      this.cloudSeqByKey.set(key, serverSeq);
    }
    const existing = this.cache.get(key) ?? this.readFromStorage(scope, threadId);
    if (existing && !this.cache.has(key)) {
      this.cache.set(key, existing);
    }
    const merged = this.applyRemoteDraft(scope, threadId, incoming, {
      fromCloud: true,
      serverSeq,
    });
    return cloneThreadDraft(merged ?? this.cache.get(key) ?? incoming);
  }

  listLocalDrafts(
    scope: string,
  ): Array<{ threadId: string; draft: SyncedThreadDraft; baseServerSeq: number }> {
    if (!scope) return [];
    this.transport.start();
    const byThread = new Map<string, SyncedThreadDraft>();
    for (const [key, draft] of this.cache.entries()) {
      const parts = splitCompositeKey(key);
      if (parts && parts.scope === scope) {
        byThread.set(parts.id, draft);
      }
    }
    const prefix = `${STORAGE_PREFIX}${encodeURIComponent(scope)}::`;
    for (const storageKey of listLocalStorageKeys((key) => key.startsWith(prefix))) {
      const parsedKey = decodeScopedSubStorageKey(STORAGE_PREFIX, storageKey);
      if (!parsedKey || parsedKey.scope !== scope || byThread.has(parsedKey.subKey)) continue;
      const loaded = this.readFromStorage(scope, parsedKey.subKey);
      if (loaded) {
        this.cache.set(makeCompositeKey(scope, parsedKey.subKey), loaded);
        byThread.set(parsedKey.subKey, loaded);
      }
    }
    return [...byThread.entries()].map(([threadId, draft]) => ({
      threadId,
      draft: cloneThreadDraft(draft),
      baseServerSeq: this.getServerSeq(scope, threadId),
    }));
  }

  updateDraftIfRevisionMatches(
    scope: string,
    threadId: string,
    expectedRev: number,
    patch: ThreadDraftPatch,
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
    this.transport.start();
    this.clearInMemoryScope(scope);
    this.clearStorageScope(scope);
    this.transport.broadcast({
      type: 'clear-scope',
      senderTabId: this.tabId,
      scope,
    });
  }

  flushPendingPersists(): void {
    this.persistScheduler.flush((key) => {
      const parts = splitCompositeKey(key);
      const draft = parts ? this.cache.get(key) : undefined;
      if (parts && draft) {
        this.writeToStorage(parts.scope, parts.id, draft);
      }
    });
  }

  retainInFlightAttachments(paths: readonly string[]): void {
    if (paths.length === 0) return;
    this.transport.start();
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

  dispose(): void {
    this.flushPendingPersists();
    if (this.localInFlightAttachments.size > 0) {
      this.localInFlightAttachments.clear();
      this.broadcastLocalInFlightAttachments();
    }
    this.imeHolds.clear();
    this.remoteInFlightAttachments.clear();
    this.transport.stop();
  }

  private emitListenerOrDefer(
    key: string,
    draft: SyncedThreadDraft,
    previousDraft: SyncedThreadDraft | undefined,
  ): void {
    const prevKeys = (previousDraft?.attachments ?? []).map((att) => att.path);
    if (this.imeHolds.deferRemoteIfHeld(key, draft.text, prevKeys)) return;
    emitToKeyedListeners(this.listeners, key, draft, cloneThreadDraft);
  }

  private clearInMemoryScope(scope: string): void {
    this.imeHolds.deleteMatching((key) => {
      const parts = splitCompositeKey(key);
      return Boolean(parts && matchesAccountScopePrefix(scope, parts.scope));
    });
    for (const key of [...this.cache.keys()]) {
      const parts = splitCompositeKey(key);
      if (parts && matchesAccountScopePrefix(scope, parts.scope)) {
        this.persistScheduler.cancel(key);
        this.cache.delete(key);
        this.cloudSeqByKey.delete(key);
        emitToKeyedListeners(this.listeners, key, EMPTY_SYNCED_DRAFT, cloneThreadDraft);
      }
    }
    for (const key of [...this.cloudSeqByKey.keys()]) {
      const parts = splitCompositeKey(key);
      if (parts && matchesAccountScopePrefix(scope, parts.scope)) {
        this.cloudSeqByKey.delete(key);
      }
    }
  }

  private applyAckCalibration(
    scope: string,
    threadId: string,
    serverSeq: number,
    ackedRev: number | undefined,
    serverDraft: SyncedThreadDraft | null,
    persist: boolean,
  ): void {
    const key = makeCompositeKey(scope, threadId);
    const prev = this.cloudSeqByKey.get(key) ?? 0;
    if (serverSeq > prev) {
      this.cloudSeqByKey.set(key, serverSeq);
    }
    this.bumpScopeRevFloor(scope, serverSeq);
    const cached = this.cache.get(key);
    if (!cached) return;

    const { nextDraft, changed, contentChanged } = computeThreadAckCalibration(
      cached,
      serverSeq,
      ackedRev,
      serverDraft,
    );
    if (!changed) return;

    this.cache.set(key, nextDraft);
    this.bumpScopeRevFloor(scope, nextDraft.rev);
    if (persist && !this.persistScheduler.has(key)) {
      this.writeToStorage(scope, threadId, nextDraft);
    }
    if (contentChanged) {
      this.emitListenerOrDefer(key, nextDraft, cached);
    }
  }

  private broadcastLocalInFlightAttachments(): void {
    this.transport.broadcast({
      type: 'inflight-attachments',
      senderTabId: this.tabId,
      paths: [...this.localInFlightAttachments.keys()],
    });
  }

  private handleMessage(msg: DraftSyncMessage): void {
    if (!msg || typeof msg !== 'object' || msg.senderTabId === this.tabId) return;
    if (msg.type === 'clear-scope') {
      if (typeof msg.scope === 'string') {
        this.clearInMemoryScope(msg.scope);
      }
      return;
    }
    if (msg.type === 'inflight-attachments-query') {
      if (this.localInFlightAttachments.size > 0) {
        this.broadcastLocalInFlightAttachments();
      }
      return;
    }
    if (msg.type === 'inflight-attachments') {
      if (!Array.isArray(msg.paths)) return;
      const nextPaths = msg.paths.filter((p): p is string => typeof p === 'string' && p.length > 0);
      if (nextPaths.length === 0) {
        this.remoteInFlightAttachments.delete(msg.senderTabId);
      } else {
        this.remoteInFlightAttachments.set(msg.senderTabId, new Set(nextPaths));
      }
      return;
    }
    if (typeof msg.scope !== 'string' || typeof msg.threadId !== 'string') return;
    if (msg.type === 'draft-sync-request') {
      const existing = this.cache.get(makeCompositeKey(msg.scope, msg.threadId));
      if (existing) {
        this.transport.broadcast({
          type: 'draft-update',
          senderTabId: this.tabId,
          scope: msg.scope,
          threadId: msg.threadId,
          draft: existing,
        });
      }
      return;
    }
    if (msg.type === 'draft-ack' && typeof msg.serverSeq === 'number' && msg.serverSeq > 0) {
      const serverDraft = msg.serverDraft ? sanitizeThreadDraft(msg.serverDraft) : null;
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
    if (msg.type === 'draft-update') {
      const sanitized = sanitizeThreadDraft(msg.draft);
      if (!sanitized) return;
      const applied = this.applyRemoteDraft(msg.scope, msg.threadId, sanitized, {
        useCloudMerge: msg.fromCloud === true,
      });
      if (applied && !msg.fromCloud) {
        this.emitOutboundUpdate(msg.scope, msg.threadId, applied);
      }
    }
  }

  private emitOutboundUpdate(scope: string, threadId: string, draft: SyncedThreadDraft): void {
    if (this.outboundListeners.size === 0) return;
    const copy = cloneThreadDraft(draft);
    const baseServerSeq = this.getServerSeq(scope, threadId);
    for (const listener of [...this.outboundListeners]) {
      try {
        listener({ scope, threadId, draft: copy, baseServerSeq });
      } catch {
        continue;
      }
    }
  }

  private applyRemoteDraft(
    scope: string,
    threadId: string,
    incoming: SyncedThreadDraft,
    opts?: { fromCloud?: boolean; useCloudMerge?: boolean; serverSeq?: number },
  ): SyncedThreadDraft | null {
    const key = makeCompositeKey(scope, threadId);
    const previousDraft = this.cache.get(key);
    const rebroadcastCloud = opts?.fromCloud === true;
    const result = mergeRemoteThreadDraft(previousDraft, incoming, {
      rebroadcastCloud,
      useCloudMerge: rebroadcastCloud || opts?.useCloudMerge === true,
      seqFloor: opts?.serverSeq ?? 0,
    });

    if (result.kind === 'adopt-initial') {
      this.persistScheduler.cancel(key);
      this.cache.set(key, result.draft);
      this.bumpScopeRevFloor(scope, result.draft.rev);
      if (rebroadcastCloud) {
        this.persistAndBroadcastCloudDraft(scope, threadId, result.draft);
      }
      this.emitListenerOrDefer(key, result.draft, previousDraft);
      return result.draft;
    }

    if (result.kind === 'noop') {
      if (result.bumpRevFloor > 0) {
        this.bumpScopeRevFloor(scope, result.bumpRevFloor);
      }
      if (result.updatedCache) {
        this.cache.set(key, result.updatedCache);
        if (result.persistSettled && !this.persistScheduler.has(key)) {
          this.writeToStorage(scope, threadId, result.updatedCache);
        }
      }
      return null;
    }

    const hadPendingLocalPersist = this.persistScheduler.has(key);
    const mergedWithLocalField = result.anyFieldTaken && !result.allFieldsTaken;
    this.persistScheduler.cancel(key);
    this.cache.set(key, result.draft);
    this.bumpScopeRevFloor(scope, result.draft.rev);
    if (rebroadcastCloud && result.anyFieldTaken) {
      this.persistAndBroadcastCloudDraft(scope, threadId, result.draft);
    } else if (mergedWithLocalField || (hadPendingLocalPersist && !result.allFieldsTaken)) {
      this.schedulePersist(scope, threadId, key);
    }
    if (result.anyFieldTaken) {
      this.emitListenerOrDefer(key, result.draft, previousDraft);
      return result.draft;
    }
    return null;
  }

  private persistAndBroadcastCloudDraft(
    scope: string,
    threadId: string,
    draft: SyncedThreadDraft,
  ): void {
    this.writeToStorage(scope, threadId, draft);
    this.transport.broadcast({
      type: 'draft-update',
      senderTabId: this.tabId,
      scope,
      threadId,
      draft,
      fromCloud: true,
    });
  }

  private schedulePersist(scope: string, threadId: string, key: string): void {
    this.persistScheduler.schedule(key, this.persistDebounceMs, () => {
      const draft = this.cache.get(key);
      if (draft) {
        this.writeToStorage(scope, threadId, draft);
      }
    });
  }

  private readFromStorage(scope: string, threadId: string): SyncedThreadDraft | null {
    return readJsonFromLocalStorage(
      encodeScopedStorageKey(STORAGE_PREFIX, scope, threadId),
      sanitizeThreadDraft,
    );
  }

  private writeToStorage(scope: string, threadId: string, draft: SyncedThreadDraft): void {
    if (writeJsonToLocalStorage(encodeScopedStorageKey(STORAGE_PREFIX, scope, threadId), draft)) {
      this.pruneStorageScope(scope);
    }
  }

  private pruneStorageScope(scope: string): void {
    const storage = getDefaultLocalStorage();
    if (!storage) return;
    const prefix = `${STORAGE_PREFIX}${encodeURIComponent(scope)}::`;
    const entries = listLocalStorageKeys((key) => key.startsWith(prefix)).map((key) => {
      let updatedAt = 0;
      try {
        const parsed = JSON.parse(storage.getItem(key) ?? '') as { updatedAt?: unknown };
        if (typeof parsed?.updatedAt === 'number') updatedAt = parsed.updatedAt;
      } catch {
        updatedAt = 0;
      }
      return { key, updatedAt };
    });
    if (entries.length <= this.maxStoredPerScope) return;
    entries.sort((a, b) => b.updatedAt - a.updatedAt);
    for (let i = this.maxStoredPerScope; i < entries.length; i += 1) {
      try {
        storage.removeItem(entries[i]!.key);
      } catch {
        continue;
      }
    }
  }

  private readScopeRevFloor(scope: string): number {
    const raw = readStorageItem(
      getDefaultLocalStorage(),
      encodeScopedStorageKey(REV_FLOOR_PREFIX, scope),
    );
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  private bumpScopeRevFloor(scope: string, rev: number): void {
    const storage = getDefaultLocalStorage();
    if (!storage || rev <= 0) return;
    try {
      if (rev > this.readScopeRevFloor(scope)) {
        storage.setItem(encodeScopedStorageKey(REV_FLOOR_PREFIX, scope), String(rev));
      }
    } catch {
      return;
    }
  }

  private clearStorageScope(scope: string): void {
    removeLocalStorageKeys((key) => {
      const floorScope = decodeScopedStorageKey(REV_FLOOR_PREFIX, key);
      if (floorScope) return matchesAccountScopePrefix(scope, floorScope);
      const draftKey = decodeScopedSubStorageKey(STORAGE_PREFIX, key);
      return Boolean(draftKey && matchesAccountScopePrefix(scope, draftKey.scope));
    });
  }
}

export const threadDraftSync = getOrCreateShellSingleton(
  'threadDraftSync',
  () => new ThreadDraftSyncStore(),
);
