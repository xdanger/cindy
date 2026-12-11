import { SingleFlight } from './asyncPrimitives';
import { parseRetryAfterMs as parseRetryAfterHeader } from './browserUtils';
import {
  CrossTabDraftTransport,
  DebouncedKeyedScheduler,
  ImeDraftHoldMap,
  addKeyedListener,
  decodeScopedStorageKey,
  emitToKeyedListeners,
  encodeScopedStorageKey,
  makeCompositeKey,
  matchesAccountScopePrefix,
  mergeDeferredAttachments,
  readJsonFromLocalStorage,
  removeLocalStorageKeys,
  splitCompositeKey,
  writeJsonToLocalStorage,
} from './draftStorage';
import { randomUuid } from './net/browserCrypto';
import {
  LocalDraftBlobStore,
  isValidDraftBlobId,
  makeDraftBlobId,
  toDraftFile,
} from './newThreadDraftBlobStore';
import {
  EMPTY_NEW_THREAD_DRAFT,
  NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES,
  NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES,
  NEW_THREAD_DRAFT_MAX_ATTACHMENTS,
  applyServerAckToDraft,
  buildNewThreadPutPayload,
  cloneDraftAttachments,
  cloneNewThreadDraft,
  computeCloudReconciliation,
  evaluateSiblingDraft,
  hasMeaningfulNewThreadDraft,
  isNewCloudIncarnation,
  matchesDraftAuthScope,
  sanitizeCloudDraftPayload,
  sanitizeNewThreadDraft,
  type CloudDraftPayload,
  type DraftCloudAuthProvider,
  type NewThreadDraft,
  type NewThreadDraftAttachment,
  type NewThreadDraftLiveTransport,
  type NewThreadDraftPatch,
  type NewThreadDraftStoreOptions,
  type NewThreadSyncChannelMessage,
} from './newThreadDraftModel';
import { normalizeStoredPermissionMode } from './permissionMode';
import { getOrCreateShellSingleton } from './shellHost';

export {
  NEW_THREAD_DRAFT_LOCAL_MAX_BLOB_BYTES,
  isValidDraftBlobId,
  makeDraftBlobId,
} from './newThreadDraftBlobStore';
export {
  AGENT_NET_UPLOAD_REUSE_TTL_MS,
  EMPTY_NEW_THREAD_DRAFT,
  NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES,
  NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES,
  NEW_THREAD_DRAFT_LOCAL_MAX_TOTAL_BYTES,
  NEW_THREAD_DRAFT_MAX_ATTACHMENTS,
  hasMeaningfulNewThreadDraft,
  isUploadedRefReusable,
  matchesDraftAuthScope,
  type DraftCloudAuthContext,
  type DraftCloudAuthProvider,
  type NewThreadDraft,
  type NewThreadDraftAttachment,
  type NewThreadDraftLiveTransport,
  type NewThreadDraftStoreOptions,
} from './newThreadDraftModel';

const DEFAULT_CHANNEL_NAME = 'nara_new_thread_draft_sync_v1';
const STORAGE_PREFIX = 'nara_new_thread_draft_v1::';
const DEFAULT_LOCAL_PERSIST_DEBOUNCE_MS = 180;
const DEFAULT_CLOUD_PUSH_DEBOUNCE_MS = 1000;
const DEFAULT_LIVE_WS_PUSH_DEBOUNCE_MS = 200;
const DEFAULT_CLOUD_PULL_COOLDOWN_MS = 10_000;
const BLOB_RETRY_BASE_DELAY_MS = 5_000;
const BLOB_RETRY_MAX_DELAY_MS = 120_000;

interface CloudMutationResponse {
  ok: boolean;
  status: number;
  draft: unknown;
}

function parseDraftRetryAfterMs(header: string | null): number {
  return (
    parseRetryAfterHeader(header, {
      minMs: 1_000,
      maxMs: 120_000,
      roundUpSeconds: true,
    }) ?? 15_000
  );
}

function normalizeWsResponse(res: { status: number; draft: unknown }): CloudMutationResponse {
  return {
    ok: res.status >= 200 && res.status < 300,
    status: res.status,
    draft: res.draft,
  };
}

function addIdsToScopedSet(map: Map<string, Set<string>>, scope: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  let set = map.get(scope);
  if (!set) {
    set = new Set();
    map.set(scope, set);
  }
  for (const id of ids) {
    set.add(id);
  }
}

function removeIdsFromScopedSet(
  map: Map<string, Set<string>>,
  scope: string,
  ids: readonly string[],
): void {
  const set = map.get(scope);
  if (!set) return;
  for (const id of ids) {
    set.delete(id);
  }
  if (set.size === 0) {
    map.delete(scope);
  }
}

export class NewThreadDraftStore {
  readonly tabId: string;
  private readonly localPersistDebounceMs: number;
  private readonly cloudPushDebounceMs: number;
  private readonly cloudPullCooldownMs: number;
  private readonly endpointBase: string;
  private readonly nowFn: () => number;
  private readonly fetchFn: typeof fetch;
  private authProvider: DraftCloudAuthProvider | null;
  private liveTransport: NewThreadDraftLiveTransport | null = null;
  private readonly blobStore: LocalDraftBlobStore;
  private readonly transport: CrossTabDraftTransport<NewThreadSyncChannelMessage>;

  private readonly cache = new Map<string, NewThreadDraft>();
  private readonly listeners = new Map<string, Set<(draft: NewThreadDraft) => void>>();
  private readonly localPersistScheduler = new DebouncedKeyedScheduler();
  private readonly cloudPushScheduler = new DebouncedKeyedScheduler();
  private readonly cloudPushInFlight = new SingleFlight<string, void>();
  private readonly cloudPushReschedule = new Set<string>();
  private readonly cloudPullInFlight = new SingleFlight<string, NewThreadDraft | null>();
  private readonly lastCloudPullAt = new Map<string, number>();
  private readonly blobDownloadInFlight = new SingleFlight<string, File | null>();
  private readonly blobUploadInFlight = new SingleFlight<string, boolean>();
  private readonly blobUploadBackoff = new Map<string, { attempts: number; nextRetryAt: number }>();
  private readonly pendingOrphanBlobIds = new Map<string, Set<string>>();
  private readonly uncommittedReboundBlobIds = new Map<string, Set<string>>();
  private readonly cloudBackoffUntil = new Map<string, number>();
  private readonly scopeGeneration = new Map<string, number>();
  private readonly imeHolds = new ImeDraftHoldMap<{
    scope: string;
    patch: NewThreadDraftPatch;
  }>();

  constructor(opts: NewThreadDraftStoreOptions = {}) {
    this.tabId = opts.tabId ?? randomUuid();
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
    this.transport = new CrossTabDraftTransport<NewThreadSyncChannelMessage>({
      channelName: opts.channelName ?? DEFAULT_CHANNEL_NAME,
      onMessage: (data) => this.handleChannelMessage(data),
      onStorageValue: (key, newValue) => this.handleStorageValue(key, newValue),
      onPageFlush: () => this.handlePageFlush(),
    });
  }

  setAuthProvider(provider: DraftCloudAuthProvider | null): void {
    this.authProvider = provider;
  }

  setLiveTransport(transport: NewThreadDraftLiveTransport | null): void {
    this.liveTransport = transport;
  }

  applyCloudDraft(scope: string, rawCloud: unknown): NewThreadDraft | null {
    if (!scope) return null;
    this.transport.start();
    const local = this.readCurrentDraft(scope);
    if (rawCloud === null || rawCloud === undefined) {
      if (local.dirty && hasMeaningfulNewThreadDraft(local)) {
        this.scheduleCloudPush(scope);
      }
      return cloneNewThreadDraft(local);
    }
    const cloud = sanitizeCloudDraftPayload(rawCloud);
    if (!cloud) return null;
    return this.reconcileWithCloud(scope, local, cloud);
  }

  getDraft(scope: string): NewThreadDraft {
    if (!scope) return cloneNewThreadDraft(EMPTY_NEW_THREAD_DRAFT);
    this.transport.start();
    const cached = this.cache.get(scope);
    if (cached) return cloneNewThreadDraft(cached);
    const loaded = this.readFromStorage(scope);
    if (loaded) {
      this.cache.set(scope, loaded);
      return cloneNewThreadDraft(loaded);
    }
    return cloneNewThreadDraft(EMPTY_NEW_THREAD_DRAFT);
  }

  subscribe(scope: string, listener: (draft: NewThreadDraft) => void): () => void {
    if (!scope) return () => undefined;
    this.transport.start();
    const unsubscribe = addKeyedListener(this.listeners, scope, listener);
    if (!this.cache.has(scope)) {
      this.transport.broadcast({ type: 'draft-sync-request', senderTabId: this.tabId, scope });
    }
    return unsubscribe;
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

    return this.blobDownloadInFlight.run(makeCompositeKey(scope, att.blobId), async () => {
      const gen = this.getScopeGen(scope);
      try {
        const res = await this.authedFetch(
          scope,
          (region) =>
            `${this.endpointBase}/blobs/${encodeURIComponent(att.blobId)}?region=${encodeURIComponent(region)}`,
          { method: 'GET' },
        );
        if (!res || !res.ok) return null;
        const blob = await res.blob();
        if (this.getScopeGen(scope) !== gen || blob.size <= 0) return null;
        const file = toDraftFile(
          blob,
          att.name,
          att.mimeType || blob.type || 'application/octet-stream',
        );
        await this.blobStore.put(scope, att.blobId, file);
        return file;
      } catch {
        return null;
      }
    });
  }

  isImeComposing(scope: string): boolean {
    return Boolean(scope && this.imeHolds.isHeld(scope));
  }

  hasDeferredImeRemote(scope: string): boolean {
    return Boolean(scope && this.imeHolds.hasDeferredRemote(scope));
  }

  setImeComposing(scope: string, active: boolean): void {
    if (!scope) return;
    if (active) {
      this.imeHolds.begin(scope);
      return;
    }
    this.cancelImeDraft(scope);
  }

  stageImeDraft(scope: string, patch: NewThreadDraftPatch): boolean {
    if (!scope) return false;
    this.transport.start();
    return this.imeHolds.stage(scope, { scope, patch });
  }

  clearStagedImeDraft(scope: string): boolean {
    if (!scope) return false;
    return this.imeHolds.clearStaged(scope);
  }

  commitImeDraft(
    scope: string,
    patch: NewThreadDraftPatch,
    opts?: { onlyIfStaged?: boolean },
  ): boolean {
    if (!scope) return false;
    const released = this.imeHolds.release(scope);
    if (!released) return false;
    if (opts?.onlyIfStaged && released.staged === null && !released.flushed) {
      if (released.hasDeferredRemote) {
        const latest = this.cache.get(scope);
        if (latest) {
          emitToKeyedListeners(this.listeners, scope, latest, cloneNewThreadDraft);
        }
      }
      return false;
    }
    const effectivePatch: NewThreadDraftPatch = released.hasDeferredRemote
      ? { prompt: patch.prompt }
      : patch;
    const existing = this.cache.get(scope);
    const next =
      existing &&
      !existing.cleared &&
      effectivePatch.prompt !== undefined &&
      existing.prompt === effectivePatch.prompt
        ? existing
        : this.applyLocalUpdate(scope, effectivePatch, undefined, true);
    if (released.hasDeferredRemote) {
      emitToKeyedListeners(this.listeners, scope, next, cloneNewThreadDraft);
    }
    return true;
  }

  cancelImeDraft(scope: string): void {
    if (!scope) return;
    const released = this.imeHolds.release(scope);
    if (!released) return;
    if (released.flushed && released.authoritativeText !== undefined) {
      const current = this.cache.get(scope);
      const currentText = current && !current.cleared ? current.prompt : '';
      if (currentText !== released.authoritativeText) {
        const restored = this.applyLocalUpdate(
          scope,
          { prompt: released.authoritativeText },
          undefined,
          true,
        );
        if (released.hasDeferredRemote) {
          emitToKeyedListeners(this.listeners, scope, restored, cloneNewThreadDraft);
        }
        return;
      }
    }
    if (released.hasDeferredRemote) {
      const latest = this.cache.get(scope);
      if (latest) {
        emitToKeyedListeners(this.listeners, scope, latest, cloneNewThreadDraft);
      }
    }
  }

  updateDraft(
    scope: string,
    patch: NewThreadDraftPatch,
    opts?: { immediatePersist?: boolean; immediateCloudPush?: boolean; skipCloudPush?: boolean },
  ): NewThreadDraft {
    return this.applyLocalUpdate(scope, patch, opts, false);
  }

  private applyLocalUpdate(
    scope: string,
    patch: NewThreadDraftPatch,
    opts: { immediatePersist?: boolean; immediateCloudPush?: boolean; skipCloudPush?: boolean } | undefined,
    preserveImeHold: boolean,
  ): NewThreadDraft {
    if (!scope) return cloneNewThreadDraft(EMPTY_NEW_THREAD_DRAFT);
    this.transport.start();
    if (!preserveImeHold && patch.prompt !== undefined) {
      this.imeHolds.release(scope);
    }
    const cachedPrev = this.cache.get(scope);
    const prev = cachedPrev ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;
    const rawNow = this.nowFn();
    const preserveMonotonicFloor = prev.updatedAt > 0 && (cachedPrev !== undefined || !prev.dirty);
    const now = Math.max(rawNow, preserveMonotonicFloor ? prev.updatedAt + 1 : 0);
    const prevByBlobId = new Map(prev.attachments.map((att) => [att.blobId, att]));
    const baselineAttachmentKeys =
      !preserveImeHold && patch.prompt === undefined && patch.attachments !== undefined
        ? this.imeHolds.getBaselineAttachmentKeys(scope)
        : undefined;
    const mergedIncomingAttachments =
      baselineAttachmentKeys && patch.attachments !== undefined
        ? mergeDeferredAttachments(
            baselineAttachmentKeys,
            prev.attachments,
            patch.attachments,
            (att) => att.blobId,
          )
        : patch.attachments;
    const nextAttachments =
      mergedIncomingAttachments !== undefined
        ? mergedIncomingAttachments.slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS).map((att) => ({
            ...att,
            cloudStored: att.cloudStored || prevByBlobId.get(att.blobId)?.cloudStored === true,
            ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
          }))
        : cloneDraftAttachments(prev.attachments);
    const nextPermissionMode = normalizeStoredPermissionMode(
      patch.permissionMode !== undefined ? patch.permissionMode : prev.permissionMode,
    );
    const nextModelSelection =
      patch.modelSelection !== undefined ? patch.modelSelection : prev.modelSelection;
    const next: NewThreadDraft = {
      prompt: patch.prompt !== undefined ? patch.prompt : prev.prompt,
      executorId: patch.executorId !== undefined ? patch.executorId : prev.executorId,
      workingDir: patch.workingDir !== undefined ? patch.workingDir : prev.workingDir,
      modelSelection: nextModelSelection ? { ...nextModelSelection } : null,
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

    const keepIds = new Set(next.attachments.map((att) => att.blobId));
    for (const prevAtt of prev.attachments) {
      if (!keepIds.has(prevAtt.blobId)) {
        void this.blobStore.delete(scope, prevAtt.blobId);
      }
    }

    this.cache.set(scope, next);
    this.broadcastDraftUpdate(scope, next);

    if (opts?.immediatePersist) {
      this.localPersistScheduler.cancel(scope);
      this.writeToStorage(scope, next);
    } else {
      this.scheduleLocalPersist(scope);
    }

    if (!hasMeaningfulNewThreadDraft(next) && (prev.serverRev > 0 || hasMeaningfulNewThreadDraft(prev))) {
      if (!opts?.skipCloudPush || preserveImeHold) {
        const clearedDraft: NewThreadDraft = {
          ...next,
          cleared: true,
          dirty: true,
          updatedAt: rawNow,
          pendingClearBlobIds: prev.attachments.map((att) => att.blobId),
        };
        this.localPersistScheduler.cancel(scope);
        this.cacheAndPersist(scope, clearedDraft);
        this.broadcastDraftUpdate(scope, clearedDraft);
        if (!opts?.skipCloudPush) {
          this.cloudPushScheduler.cancel(scope);
          void this.pushToCloud(scope);
        }
        return cloneNewThreadDraft(clearedDraft);
      }
    } else if (!opts?.skipCloudPush && hasMeaningfulNewThreadDraft(next)) {
      if (opts?.immediateCloudPush) {
        this.cloudPushScheduler.cancel(scope);
        void this.pushToCloud(scope);
      } else {
        this.scheduleCloudPush(scope);
      }
    }

    return cloneNewThreadDraft(next);
  }

  clearDraft(
    scope: string,
    opts?: { syncCloud?: boolean; keepExecutorAndModel?: boolean },
  ): NewThreadDraft {
    if (!scope) return cloneNewThreadDraft(EMPTY_NEW_THREAD_DRAFT);
    this.transport.start();
    this.imeHolds.release(scope);
    const prev = this.readCurrentDraft(scope);
    const prevBlobIds = [
      ...new Set([
        ...prev.attachments.map((att) => att.blobId),
        ...(prev.pendingClearBlobIds ?? []),
      ]),
    ];
    const shouldSyncCloud = opts?.syncCloud !== false;
    const next: NewThreadDraft = {
      prompt: '',
      executorId: opts?.keepExecutorAndModel ? prev.executorId : '',
      workingDir: '',
      modelSelection:
        opts?.keepExecutorAndModel && prev.modelSelection ? { ...prev.modelSelection } : null,
      attachments: [],
      rev: prev.rev + 1,
      serverRev: prev.serverRev,
      ...(prev.incarnationId ? { incarnationId: prev.incarnationId } : {}),
      mutationId: randomUuid(),
      cleared: true,
      updatedAt: this.nowFn(),
      dirty: shouldSyncCloud,
      ...(shouldSyncCloud && prevBlobIds.length > 0 ? { pendingClearBlobIds: prevBlobIds } : {}),
    };
    this.localPersistScheduler.cancel(scope);
    this.cloudPushScheduler.cancel(scope);
    this.cacheAndPersist(scope, next);
    void this.blobStore.pruneScopeExcept(scope, new Set());
    this.broadcastDraftUpdate(scope, next);

    if (shouldSyncCloud) {
      void this.pushToCloud(scope);
    }
    return cloneNewThreadDraft(next);
  }

  async flushCloudSync(scope: string): Promise<void> {
    if (!scope) return;
    this.flushPendingLocalPersists();
    const draft = this.cache.get(scope);
    if (!draft || !draft.dirty) return;
    this.cloudPushScheduler.cancel(scope);
    if (!draft.cleared && !hasMeaningfulNewThreadDraft(draft)) return;
    await this.pushToCloud(scope);
    const followUp = this.cloudPushInFlight.get(scope);
    if (followUp) {
      await followUp;
    }
  }

  pullFromCloud(scope: string, opts?: { force?: boolean }): Promise<NewThreadDraft | null> {
    if (!scope || !this.authProvider) return Promise.resolve(null);
    this.transport.start();
    const now = this.nowFn();
    if ((this.cloudBackoffUntil.get(scope) ?? 0) > now) return Promise.resolve(null);

    const existing = this.cloudPullInFlight.get(scope);
    if (existing) return existing;
    const lastPull = this.lastCloudPullAt.get(scope) ?? 0;
    if (!opts?.force && now - lastPull < this.cloudPullCooldownMs) {
      return Promise.resolve(this.getDraft(scope));
    }
    return this.cloudPullInFlight.run(scope, async () => {
      const gen = this.getScopeGen(scope);
      const initialLocal = this.readCurrentDraft(scope);
      this.lastCloudPullAt.set(scope, this.nowFn());
      try {
        const res = await this.authedFetch(
          scope,
          (region) => `${this.endpointBase}?region=${encodeURIComponent(region)}`,
          { method: 'GET' },
        );
        if (!res || !res.ok || this.getScopeGen(scope) !== gen) return null;
        const body = (await res.json().catch(() => null)) as { draft?: unknown } | null;
        if (this.getScopeGen(scope) !== gen) return null;

        const cloud = body?.draft ? sanitizeCloudDraftPayload(body.draft) : null;
        const local = this.readCurrentDraft(scope);
        if (!cloud) {
          const noInterveningMutation =
            local.rev === initialLocal.rev && local.mutationId === initialLocal.mutationId;
          if (
            local.dirty &&
            local.cleared &&
            noInterveningMutation &&
            !this.cloudPushInFlight.has(scope)
          ) {
            const settled: NewThreadDraft = {
              ...cloneNewThreadDraft(local),
              dirty: false,
              pendingClearBlobIds: undefined,
            };
            this.cacheAndPersist(scope, settled);
            return cloneNewThreadDraft(settled);
          }
          if (local.dirty && hasMeaningfulNewThreadDraft(local)) {
            this.scheduleCloudPush(scope);
          }
          return cloneNewThreadDraft(local);
        }

        return this.reconcileWithCloud(scope, local, cloud);
      } catch {
        return null;
      }
    });
  }

  clearScope(scope: string): void {
    if (!scope) return;
    this.transport.start();
    this.invalidateMatchingScopes(scope);
    this.clearStorageScope(scope);
    void this.blobStore.clearScope(scope);
    this.transport.broadcast({ type: 'clear-scope', senderTabId: this.tabId, scope });
  }

  flushPendingLocalPersists(): void {
    this.localPersistScheduler.flush((scope) => {
      const draft = this.cache.get(scope);
      if (draft) {
        this.writeToStorage(scope, draft);
      }
    });
  }

  dispose(): void {
    this.imeHolds.clear();
    this.flushPendingLocalPersists();
    this.cloudPushScheduler.clearAll();
    this.cloudPushReschedule.clear();
    this.transport.stop();
  }

  private emitListenerOrDefer(
    scope: string,
    draft: NewThreadDraft,
    previousDraft: NewThreadDraft | undefined,
  ): void {
    const prevKeys = (previousDraft?.attachments ?? []).map((att) => att.blobId);
    const remoteText = draft.cleared ? '' : draft.prompt;
    if (this.imeHolds.deferRemoteIfHeld(scope, remoteText, prevKeys)) return;
    emitToKeyedListeners(this.listeners, scope, draft, cloneNewThreadDraft);
  }

  private readCurrentDraft(scope: string): NewThreadDraft {
    return this.cache.get(scope) ?? this.readFromStorage(scope) ?? EMPTY_NEW_THREAD_DRAFT;
  }

  private cacheAndPersist(scope: string, draft: NewThreadDraft): void {
    this.cache.set(scope, draft);
    this.writeToStorage(scope, draft);
  }

  private broadcastDraftUpdate(scope: string, draft: NewThreadDraft, fromCloud = false): void {
    this.transport.broadcast({
      type: 'draft-update',
      senderTabId: this.tabId,
      scope,
      draft,
      ...(fromCloud ? { fromCloud: true } : {}),
    });
  }

  private resolveOwnLiveClientId(scope: string): string | null {
    if (this.liveTransport?.isConnected(scope) && this.liveTransport.clientId) {
      return this.liveTransport.clientId;
    }
    return null;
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
    const matched = new Set<string>([scope]);
    const scopeIterables: Array<Iterable<string>> = [
      this.cache.keys(),
      this.scopeGeneration.keys(),
      this.cloudPullInFlight.keys(),
      this.cloudPushInFlight.keys(),
      this.localPersistScheduler.keys(),
      this.cloudPushScheduler.keys(),
      this.cloudPushReschedule,
      this.lastCloudPullAt.keys(),
      this.cloudBackoffUntil.keys(),
      this.pendingOrphanBlobIds.keys(),
      this.uncommittedReboundBlobIds.keys(),
      this.listeners.keys(),
    ];
    for (const iterable of scopeIterables) {
      for (const candidate of iterable) {
        if (matchesAccountScopePrefix(scope, candidate)) {
          matched.add(candidate);
        }
      }
    }
    for (const key of matched) {
      const hadCachedOrListener = this.cache.has(key) || this.listeners.has(key);
      this.bumpScopeGen(key);
      this.localPersistScheduler.cancel(key);
      this.cloudPushScheduler.cancel(key);
      this.cloudPushReschedule.delete(key);
      this.lastCloudPullAt.delete(key);
      this.cloudBackoffUntil.delete(key);
      this.pendingOrphanBlobIds.delete(key);
      this.uncommittedReboundBlobIds.delete(key);
      this.imeHolds.release(key);
      this.cache.delete(key);
      if (hadCachedOrListener) {
        emitToKeyedListeners(this.listeners, key, EMPTY_NEW_THREAD_DRAFT, cloneNewThreadDraft);
      }
    }
    for (const key of [...this.blobUploadBackoff.keys()]) {
      const parts = splitCompositeKey(key);
      if (parts && matchesAccountScopePrefix(scope, parts.scope)) {
        this.blobUploadBackoff.delete(key);
      }
    }
  }

  private handleStorageValue(key: string, newValue: string): void {
    const scope = decodeScopedStorageKey(STORAGE_PREFIX, key);
    if (!scope) return;
    try {
      const parsed = sanitizeNewThreadDraft(JSON.parse(newValue));
      if (parsed) {
        this.applySiblingDraft(scope, parsed);
      }
    } catch {
      return;
    }
  }

  private handlePageFlush(): void {
    for (const [, drained] of this.imeHolds.drainStaged((key) => {
      const current = this.readCurrentDraft(key);
      return current.cleared ? '' : current.prompt;
    })) {
      const effectivePatch: NewThreadDraftPatch = drained.hasDeferredRemote
        ? { prompt: drained.payload.patch.prompt }
        : drained.payload.patch;
      this.applyLocalUpdate(
        drained.payload.scope,
        effectivePatch,
        { immediatePersist: true, skipCloudPush: true },
        true,
      );
    }
    this.flushPendingLocalPersists();
    for (const [scope, draft] of this.cache.entries()) {
      if (draft.dirty && (draft.cleared || hasMeaningfulNewThreadDraft(draft))) {
        this.cloudPushScheduler.cancel(scope);
        void this.pushToCloud(scope, { keepalive: true });
      }
    }
  }

  private reconcileWithCloud(
    scope: string,
    local: NewThreadDraft,
    cloud: CloudDraftPayload,
  ): NewThreadDraft {
    const decision = computeCloudReconciliation(local, cloud);
    if (decision.action === 'settle') {
      this.cacheAndPersist(scope, decision.draft);
    } else if (decision.action === 'adopt') {
      this.commitAdoptedDraft(scope, decision.draft);
    } else if (decision.action === 'rebase') {
      this.cacheAndPersist(scope, decision.draft);
      this.scheduleCloudPush(scope);
    }
    return cloneNewThreadDraft(decision.draft);
  }

  private commitAdoptedDraft(scope: string, adopted: NewThreadDraft): void {
    const previousDraft = this.cache.get(scope);
    this.localPersistScheduler.cancel(scope);
    this.cloudPushScheduler.cancel(scope);
    this.cacheAndPersist(scope, adopted);
    const keepIds = new Set(adopted.attachments.map((att) => att.blobId));
    void this.blobStore.pruneScopeExcept(scope, keepIds);
    this.broadcastDraftUpdate(scope, adopted, true);
    this.emitListenerOrDefer(scope, adopted, previousDraft);
  }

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
      const backoff = this.blobUploadBackoff.get(makeCompositeKey(scope, att.blobId));
      const delay = backoff && backoff.nextRetryAt > nowMs ? backoff.nextRetryAt - nowMs : 0;
      if (minDelay === null || delay < minDelay) {
        minDelay = delay;
      }
    }
    return minDelay;
  }

  private pushToCloud(scope: string, opts?: { keepalive?: boolean }): Promise<void> {
    if (!scope || !this.authProvider) return Promise.resolve();
    const now = this.nowFn();
    const backoffUntil = this.cloudBackoffUntil.get(scope) ?? 0;
    if (backoffUntil > now) {
      const pending = this.cache.get(scope);
      if (pending?.dirty && (pending.cleared || hasMeaningfulNewThreadDraft(pending))) {
        this.scheduleCloudPush(scope, Math.max(this.cloudPushDebounceMs, backoffUntil - now));
      }
      return Promise.resolve();
    }

    const existing = this.cloudPushInFlight.get(scope);
    if (existing) {
      this.cloudPushReschedule.add(scope);
      return existing;
    }
    const gen = this.getScopeGen(scope);
    return this.cloudPushInFlight
      .run(scope, () => this.runCloudPush(scope, gen, opts?.keepalive === true).catch(() => undefined))
      .finally(() => {
        if (this.cloudPushReschedule.delete(scope) && this.getScopeGen(scope) === gen) {
          this.scheduleFollowUpCloudPush(scope);
        }
      });
  }

  private scheduleFollowUpCloudPush(scope: string): void {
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

  private async runCloudPush(scope: string, gen: number, keepalive: boolean): Promise<void> {
    const snapshot = this.cache.get(scope);
    if (!snapshot || !snapshot.dirty) return;
    if (snapshot.cleared) {
      await this.executeSerializedCloudClear(scope, gen, snapshot, keepalive);
      return;
    }
    if (!hasMeaningfulNewThreadDraft(snapshot)) return;

    let newlyUploadedIds: string[] = [];
    if (!keepalive) {
      await this.flushOrphanCloudBlobs(scope, gen);
      if (this.getScopeGen(scope) !== gen) return;
      const uploaded = await this.uploadPendingBlobs(scope, gen, snapshot);
      if (!uploaded || this.getScopeGen(scope) !== gen) return;
      newlyUploadedIds = uploaded;
      await this.recordUploadedBlobs(scope, gen, newlyUploadedIds);
      if (this.getScopeGen(scope) !== gen) return;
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

    const putAttachments = cloneDraftAttachments(currentForPut.attachments);
    const sendPut = (expectedServerRev: number) =>
      this.sendDraftPut(scope, currentForPut, putAttachments, expectedServerRev, keepalive);

    let res = await sendPut(currentForPut.serverRev);
    if (!res || this.getScopeGen(scope) !== gen) return;
    if (res.status === 409) {
      res = await this.resolvePutConflict(
        scope,
        gen,
        currentForPut,
        putAttachments,
        newlyUploadedIds,
        res,
        sendPut,
        keepalive,
      );
      if (!res || this.getScopeGen(scope) !== gen) return;
    }
    if (!res.ok) return;
    const stored = res.draft ? sanitizeCloudDraftPayload(res.draft) : null;
    if (!stored) return;

    this.commitSuccessfulPut(
      scope,
      currentForPut.rev,
      currentForPut.mutationId,
      putAttachments,
      newlyUploadedIds,
      stored,
      keepalive,
    );
  }

  private async uploadPendingBlobs(
    scope: string,
    gen: number,
    snapshot: NewThreadDraft,
  ): Promise<string[] | null> {
    const attachmentsToSync = cloneDraftAttachments(snapshot.attachments);
    let totalCloudBytes = attachmentsToSync
      .filter((att) => att.cloudStored)
      .reduce((sum, att) => sum + att.size, 0);
    const newlyUploadedIds: string[] = [];

    for (const att of attachmentsToSync) {
      if (this.getScopeGen(scope) !== gen) return null;
      if (att.cloudStored) continue;
      if (att.size > NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES) continue;
      if (totalCloudBytes + att.size > NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES) continue;
      const failKey = makeCompositeKey(scope, att.blobId);
      const backoff = this.blobUploadBackoff.get(failKey);
      if (backoff && backoff.nextRetryAt > this.nowFn()) continue;
      const file = await this.blobStore.get(scope, att.blobId, {
        name: att.name,
        mimeType: att.mimeType,
      });
      if (this.getScopeGen(scope) !== gen) return null;
      if (!file) continue;
      const ok = await this.uploadCloudBlob(scope, att.blobId, file, att.sha256);
      if (this.getScopeGen(scope) !== gen) return null;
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
        this.blobUploadBackoff.set(failKey, { attempts, nextRetryAt: this.nowFn() + retryDelay });
      }
    }
    return newlyUploadedIds;
  }

  private async recordUploadedBlobs(
    scope: string,
    gen: number,
    newlyUploadedIds: readonly string[],
  ): Promise<void> {
    if (newlyUploadedIds.length === 0 || this.getScopeGen(scope) !== gen) return;
    const latestBeforePut = this.cache.get(scope);
    const liveIds = new Set(
      latestBeforePut && !latestBeforePut.cleared
        ? latestBeforePut.attachments.map((att) => att.blobId)
        : [],
    );
    const orphanIds = newlyUploadedIds.filter((id) => !liveIds.has(id));
    addIdsToScopedSet(this.pendingOrphanBlobIds, scope, orphanIds);
    if (latestBeforePut && !latestBeforePut.cleared) {
      const uploadedSet = new Set(newlyUploadedIds);
      this.cacheAndPersist(scope, {
        ...latestBeforePut,
        attachments: latestBeforePut.attachments.map((att) => ({
          ...att,
          cloudStored: att.cloudStored || uploadedSet.has(att.blobId),
        })),
      });
    } else if (latestBeforePut?.cleared && orphanIds.length > 0) {
      this.cacheAndPersist(scope, {
        ...latestBeforePut,
        pendingClearBlobIds: [
          ...new Set([...(latestBeforePut.pendingClearBlobIds ?? []), ...orphanIds]),
        ],
      });
    }
    if (orphanIds.length > 0) {
      await this.flushOrphanCloudBlobs(scope, gen);
    }
  }

  private async sendDraftPut(
    scope: string,
    draft: NewThreadDraft,
    attachments: NewThreadDraftAttachment[],
    expectedServerRev: number,
    keepalive: boolean,
  ): Promise<CloudMutationResponse | null> {
    const putPayload = buildNewThreadPutPayload(draft, attachments, expectedServerRev);
    if (!keepalive && this.liveTransport?.isConnected(scope)) {
      const wsRes = await this.liveTransport.upsertNewThread(scope, putPayload);
      if (wsRes) return normalizeWsResponse(wsRes);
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
        keepalive,
        body: JSON.stringify(putPayload),
      },
    );
    if (!httpRes) return null;
    const parsed = (await httpRes.json().catch(() => null)) as { draft?: unknown } | null;
    return { ok: httpRes.ok, status: httpRes.status, draft: parsed?.draft ?? null };
  }

  private async enqueueAndFlushConflictOrphans(
    scope: string,
    gen: number,
    newlyUploadedIds: readonly string[],
    remoteAttachments: readonly NewThreadDraftAttachment[],
    keepalive: boolean,
  ): Promise<void> {
    if (newlyUploadedIds.length === 0 || this.getScopeGen(scope) !== gen) return;
    const adoptedIds = new Set(remoteAttachments.map((att) => att.blobId));
    const orphaned = newlyUploadedIds.filter((id) => !adoptedIds.has(id));
    if (orphaned.length === 0) return;
    addIdsToScopedSet(this.pendingOrphanBlobIds, scope, orphaned);
    if (!keepalive) {
      await this.flushOrphanCloudBlobs(scope, gen);
    }
  }

  private async rebindMissingCloudBlobs(
    scope: string,
    gen: number,
    putAttachments: NewThreadDraftAttachment[],
    remoteAttachments: readonly NewThreadDraftAttachment[],
    newlyUploadedIds: readonly string[],
    keepalive: boolean,
  ): Promise<boolean> {
    const remoteBlobIds = new Set(remoteAttachments.map((att) => att.blobId));
    const newlyUploadedSet = new Set(newlyUploadedIds);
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
      if (!keepalive) {
        const localFile = await this.blobStore.get(scope, att.blobId, {
          name: att.name,
          mimeType: att.mimeType,
        });
        if (this.getScopeGen(scope) !== gen) return false;
        if (localFile) {
          const freshBlobId = makeDraftBlobId();
          await this.blobStore.put(scope, freshBlobId, localFile);
          if (this.getScopeGen(scope) !== gen) return false;
          const reuploaded = await this.uploadCloudBlob(scope, freshBlobId, localFile, att.sha256);
          if (this.getScopeGen(scope) !== gen) return false;
          if (reuploaded) {
            reboundMap.set(att.blobId, freshBlobId);
            addIdsToScopedSet(this.uncommittedReboundBlobIds, scope, [freshBlobId]);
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
          attachments: curAfterRebind.attachments.map((att) => {
            const freshId = reboundMap.get(att.blobId);
            if (freshId) return { ...att, blobId: freshId, cloudStored: true };
            if (att.cloudStored && !remoteBlobIds.has(att.blobId)) {
              return { ...att, cloudStored: false };
            }
            return att;
          }),
        };
        this.cacheAndPersist(scope, updatedLocal);
        if (reboundMap.size > 0) {
          for (const oldId of reboundMap.keys()) {
            void this.blobStore.delete(scope, oldId);
          }
          this.broadcastDraftUpdate(scope, updatedLocal);
          this.emitListenerOrDefer(scope, updatedLocal, curAfterRebind);
        }
      }
    }
    return true;
  }

  private async resolvePutConflict(
    scope: string,
    gen: number,
    currentForPut: NewThreadDraft,
    putAttachments: NewThreadDraftAttachment[],
    newlyUploadedIds: readonly string[],
    initialRes: CloudMutationResponse,
    sendPut: (expectedServerRev: number) => Promise<CloudMutationResponse | null>,
    keepalive: boolean,
  ): Promise<CloudMutationResponse | null> {
    const remote = initialRes.draft ? sanitizeCloudDraftPayload(initialRes.draft) : null;
    if (!remote) {
      return sendPut(0);
    }
    const latestLocal = this.cache.get(scope) ?? currentForPut;
    if (latestLocal.cleared) {
      addIdsToScopedSet(this.pendingOrphanBlobIds, scope, newlyUploadedIds);
      this.cloudPushReschedule.add(scope);
      return null;
    }
    if (remote.updatedAt > latestLocal.updatedAt) {
      this.reconcileWithCloud(scope, latestLocal, remote);
      await this.enqueueAndFlushConflictOrphans(
        scope,
        gen,
        newlyUploadedIds,
        remote.attachments,
        keepalive,
      );
      return null;
    }

    const reboundOk = await this.rebindMissingCloudBlobs(
      scope,
      gen,
      putAttachments,
      remote.attachments,
      newlyUploadedIds,
      keepalive,
    );
    if (!reboundOk || this.getScopeGen(scope) !== gen) return null;

    const retryRes = await sendPut(remote.serverRev);
    if (!retryRes || this.getScopeGen(scope) !== gen) return null;
    if (retryRes.status !== 409) return retryRes;

    const remoteRetry = retryRes.draft ? sanitizeCloudDraftPayload(retryRes.draft) : null;
    const latestAfterRetry = this.cache.get(scope);
    if (!latestAfterRetry) return null;
    if (latestAfterRetry.cleared) {
      addIdsToScopedSet(this.pendingOrphanBlobIds, scope, newlyUploadedIds);
      if (latestAfterRetry.dirty && !keepalive) {
        this.cloudPushReschedule.add(scope);
      }
      return null;
    }
    if (remoteRetry && remoteRetry.updatedAt > latestAfterRetry.updatedAt) {
      this.reconcileWithCloud(scope, latestAfterRetry, remoteRetry);
      this.uncommittedReboundBlobIds.delete(scope);
      await this.enqueueAndFlushConflictOrphans(
        scope,
        gen,
        newlyUploadedIds,
        remoteRetry.attachments,
        keepalive,
      );
      return null;
    }
    if (latestAfterRetry.dirty && !keepalive) {
      this.cloudPushReschedule.add(scope);
    }
    return null;
  }

  private commitSuccessfulPut(
    scope: string,
    putRev: number,
    putMutationId: string | undefined,
    putAttachments: readonly NewThreadDraftAttachment[],
    newlyUploadedIds: string[],
    stored: CloudDraftPayload,
    keepalive: boolean,
  ): void {
    this.uncommittedReboundBlobIds.delete(scope);
    const latest = this.cache.get(scope);
    if (!latest) return;

    if (latest.cleared) {
      const isNewInc = isNewCloudIncarnation(
        latest.serverRev,
        latest.incarnationId,
        stored.serverRev,
        stored.incarnationId,
      );
      const advancedClear: NewThreadDraft = {
        ...latest,
        serverRev: isNewInc ? stored.serverRev : Math.max(latest.serverRev, stored.serverRev),
        ...(stored.incarnationId ? { incarnationId: stored.incarnationId } : {}),
        pendingClearBlobIds: [
          ...new Set([
            ...(latest.pendingClearBlobIds ?? []),
            ...putAttachments.map((att) => att.blobId),
          ]),
        ],
      };
      this.cacheAndPersist(scope, advancedClear);
      this.transport.broadcast({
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

    const storedCloudById = new Map(stored.attachments.map((att) => [att.blobId, att.cloudStored]));
    const reconciledAttachments = latest.attachments.map((att) =>
      storedCloudById.get(att.blobId) === false && att.cloudStored
        ? { ...att, cloudStored: false }
        : att,
    );
    const blobDelayMs = this.nextEligibleBlobDelayMs(scope, reconciledAttachments, this.nowFn());
    const unchangedWhileInFlight =
      latest.rev === putRev && latest.mutationId === putMutationId && blobDelayMs === null;
    const updated: NewThreadDraft = {
      ...latest,
      attachments: reconciledAttachments,
      serverRev: stored.serverRev,
      ...(stored.incarnationId ? { incarnationId: stored.incarnationId } : {}),
      ...(unchangedWhileInFlight && stored.updatedAt > 0 ? { updatedAt: stored.updatedAt } : {}),
      dirty: !unchangedWhileInFlight,
    };
    this.cacheAndPersist(scope, updated);
    const clearedCloudBlobIds = stored.attachments
      .filter((att) => !att.cloudStored)
      .map((att) => att.blobId);
    this.transport.broadcast({
      type: 'server-ack',
      senderTabId: this.tabId,
      scope,
      ackedRev: putRev,
      ...(putMutationId ? { ackedMutationId: putMutationId } : {}),
      serverRev: updated.serverRev,
      ...(updated.incarnationId ? { incarnationId: updated.incarnationId } : {}),
      cleared: false,
      cloudStoredBlobIds: stored.attachments
        .filter((att) => att.cloudStored)
        .map((att) => att.blobId),
      ...(clearedCloudBlobIds.length > 0 ? { clearedCloudBlobIds } : {}),
      stillDirty: !unchangedWhileInFlight,
    });
    if (!unchangedWhileInFlight && !keepalive) {
      if (latest.rev !== putRev || latest.mutationId !== putMutationId || blobDelayMs === 0) {
        this.cloudPushReschedule.add(scope);
      } else if (blobDelayMs !== null && blobDelayMs > 0) {
        this.scheduleCloudPush(scope, blobDelayMs);
      }
    }
  }

  private async sendDraftClear(
    scope: string,
    snapshot: NewThreadDraft,
    validBlobIds: string[],
    keepalive: boolean,
  ): Promise<CloudMutationResponse | null> {
    if (!keepalive && this.liveTransport?.isConnected(scope)) {
      const wsRes = await this.liveTransport.clearNewThread(scope, {
        expectedServerRev: snapshot.serverRev,
        updatedAt: snapshot.updatedAt,
        blobIds: validBlobIds,
      });
      if (wsRes) return normalizeWsResponse(wsRes);
    }
    const httpClientId = this.resolveOwnLiveClientId(scope);
    const httpRes = await this.authedFetch(
      scope,
      (region) => {
        const params = new URLSearchParams({
          region,
          expectedServerRev: String(snapshot.serverRev),
        });
        if (snapshot.updatedAt > 0) params.set('updatedAt', String(snapshot.updatedAt));
        if (httpClientId) params.set('clientId', httpClientId);
        if (validBlobIds.length > 0) params.set('blobIds', validBlobIds.join(','));
        return `${this.endpointBase}?${params.toString()}`;
      },
      { method: 'DELETE', keepalive },
    );
    if (!httpRes) return null;
    const parsed = (await httpRes.json().catch(() => null)) as { draft?: unknown } | null;
    return { ok: httpRes.ok, status: httpRes.status, draft: parsed?.draft ?? null };
  }

  private async executeSerializedCloudClear(
    scope: string,
    gen: number,
    snapshot: NewThreadDraft,
    keepalive: boolean,
  ): Promise<void> {
    const orphanExtras = [
      ...(this.pendingOrphanBlobIds.get(scope) ?? []),
      ...(this.uncommittedReboundBlobIds.get(scope) ?? []),
    ];
    const validBlobIds = [...new Set([...(snapshot.pendingClearBlobIds ?? []), ...orphanExtras])]
      .filter(isValidDraftBlobId)
      .slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS);
    const res = await this.sendDraftClear(scope, snapshot, validBlobIds, keepalive);
    if (!res || this.getScopeGen(scope) !== gen) return;

    if (res.status === 409) {
      const remote = res.draft ? sanitizeCloudDraftPayload(res.draft) : null;
      const latestLocal = this.cache.get(scope);
      if (remote && !remote.cleared) {
        if (!latestLocal || latestLocal.cleared) {
          this.reconcileWithCloud(scope, latestLocal ?? EMPTY_NEW_THREAD_DRAFT, remote);
        }
      } else if (latestLocal && latestLocal.cleared) {
        const isNewInc = isNewCloudIncarnation(
          latestLocal.serverRev,
          latestLocal.incarnationId,
          remote?.serverRev ?? latestLocal.serverRev,
          remote?.incarnationId,
        );
        this.cacheAndPersist(scope, {
          ...latestLocal,
          serverRev: isNewInc
            ? (remote?.serverRev ?? latestLocal.serverRev)
            : Math.max(latestLocal.serverRev, remote?.serverRev ?? latestLocal.serverRev),
          ...(remote?.incarnationId ? { incarnationId: remote.incarnationId } : {}),
          dirty: false,
          pendingClearBlobIds: undefined,
        });
      }
      return;
    }
    if (!res.ok) return;

    if (orphanExtras.length > 0) {
      removeIdsFromScopedSet(this.pendingOrphanBlobIds, scope, validBlobIds);
      removeIdsFromScopedSet(this.uncommittedReboundBlobIds, scope, validBlobIds);
    }
    const tombstone = res.draft ? sanitizeCloudDraftPayload(res.draft) : null;
    const latest = this.cache.get(scope);
    if (!tombstone || !latest) return;

    const nextServerRev = tombstone.serverRev;
    const nextIncarnationId = tombstone.incarnationId ?? latest.incarnationId;
    const matchesSnapshot =
      latest.cleared && latest.rev === snapshot.rev && latest.mutationId === snapshot.mutationId;
    const nextDraft: NewThreadDraft = matchesSnapshot
      ? {
          ...latest,
          serverRev: nextServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
          ...(tombstone.updatedAt > 0 ? { updatedAt: tombstone.updatedAt } : {}),
          dirty: false,
          pendingClearBlobIds: undefined,
        }
      : {
          ...latest,
          serverRev: nextServerRev,
          ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
        };
    this.cacheAndPersist(scope, nextDraft);
    this.transport.broadcast({
      type: 'server-ack',
      senderTabId: this.tabId,
      scope,
      ackedRev: snapshot.rev,
      ...(snapshot.mutationId ? { ackedMutationId: snapshot.mutationId } : {}),
      serverRev: nextServerRev,
      ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
      cleared: true,
      cloudStoredBlobIds: [],
      ...(!matchesSnapshot ? { stillDirty: nextDraft.dirty } : {}),
    });
    if (!matchesSnapshot && nextDraft.dirty) {
      this.cloudPushReschedule.add(scope);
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
        (latest && !latest.cleared && latest.attachments.some((att) => att.blobId === blobId)) ||
        (stored && !stored.cleared && stored.attachments.some((att) => att.blobId === blobId));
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

  private uploadCloudBlob(
    scope: string,
    blobId: string,
    file: File,
    sha256?: string,
  ): Promise<boolean> {
    return this.blobUploadInFlight.run(makeCompositeKey(scope, blobId), async () => {
      try {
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
          { method: 'PUT', headers, body: file },
        );
        return Boolean(res && res.ok);
      } catch {
        return false;
      }
    });
  }

  private async authedFetch(
    scope: string,
    buildUrl: (region: 'cn' | 'global') => string,
    init: RequestInit,
  ): Promise<Response | null> {
    if (!this.authProvider) return null;
    if ((this.cloudBackoffUntil.get(scope) ?? 0) > this.nowFn()) return null;

    const doFetch = async (forceRefresh: boolean): Promise<Response | null> => {
      const auth = await this.authProvider!({ forceRefresh }).catch(() => null);
      if (!auth || !auth.token || !matchesDraftAuthScope(auth.accountScope, scope)) return null;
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
        const retryMs = parseDraftRetryAfterMs(res.headers.get('retry-after'));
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

  private handleChannelMessage(msg: NewThreadSyncChannelMessage): void {
    if (!msg || typeof msg !== 'object' || msg.senderTabId === this.tabId || typeof msg.scope !== 'string') {
      return;
    }
    if (msg.type === 'clear-scope') {
      this.invalidateMatchingScopes(msg.scope);
      return;
    }
    if (msg.type === 'draft-sync-request') {
      const existing = this.cache.get(msg.scope);
      if (existing) {
        this.broadcastDraftUpdate(msg.scope, existing);
      }
      return;
    }
    if (msg.type === 'server-ack') {
      const current = this.cache.get(msg.scope);
      if (!current) return;
      const { updated, cancelCloudPush } = applyServerAckToDraft(current, msg);
      if (cancelCloudPush) {
        this.cloudPushScheduler.cancel(msg.scope);
      }
      this.cache.set(msg.scope, updated);
      return;
    }
    if (msg.type === 'draft-update') {
      const sanitized = sanitizeNewThreadDraft(msg.draft);
      if (!sanitized) return;
      const adopted = this.applySiblingDraft(msg.scope, sanitized);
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

  private applySiblingDraft(scope: string, incoming: NewThreadDraft): boolean {
    const previousDraft = this.cache.get(scope);
    const decision = evaluateSiblingDraft(previousDraft, incoming);
    if (decision.action === 'bump-server-rev') {
      this.cache.set(scope, decision.updated);
      return false;
    }
    if (decision.action === 'ignore') {
      return false;
    }
    this.localPersistScheduler.cancel(scope);
    this.cloudPushScheduler.cancel(scope);
    this.cache.set(scope, incoming);
    this.emitListenerOrDefer(scope, incoming, previousDraft);
    return true;
  }

  private scheduleLocalPersist(scope: string): void {
    this.localPersistScheduler.schedule(scope, this.localPersistDebounceMs, () => {
      const draft = this.cache.get(scope);
      if (draft) {
        this.writeToStorage(scope, draft);
      }
    });
  }

  private scheduleCloudPush(scope: string, delayMs?: number): void {
    const defaultDelay = this.liveTransport?.isConnected(scope)
      ? Math.min(this.cloudPushDebounceMs, DEFAULT_LIVE_WS_PUSH_DEBOUNCE_MS)
      : this.cloudPushDebounceMs;
    const baseDelay =
      typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
        ? delayMs
        : defaultDelay;
    const backoffRemaining = Math.max(0, (this.cloudBackoffUntil.get(scope) ?? 0) - this.nowFn());
    this.cloudPushScheduler.schedule(scope, Math.max(baseDelay, backoffRemaining), () => {
      void this.pushToCloud(scope);
    });
  }

  private readFromStorage(scope: string): NewThreadDraft | null {
    return readJsonFromLocalStorage(
      encodeScopedStorageKey(STORAGE_PREFIX, scope),
      sanitizeNewThreadDraft,
    );
  }

  private writeToStorage(scope: string, draft: NewThreadDraft): void {
    writeJsonToLocalStorage(encodeScopedStorageKey(STORAGE_PREFIX, scope), draft);
  }

  private clearStorageScope(scope: string): void {
    removeLocalStorageKeys((key) => {
      const parsed = decodeScopedStorageKey(STORAGE_PREFIX, key);
      return Boolean(parsed && matchesAccountScopePrefix(scope, parsed));
    });
  }
}

export const newThreadDraftStore = getOrCreateShellSingleton(
  'newThreadDraftStore',
  () => new NewThreadDraftStore(),
);
