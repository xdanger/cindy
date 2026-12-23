import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { BotGroupMention, BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import { api } from './api';
import {
  categorizeAttachment,
  extractFileExt,
  resolveUploadMimeType,
  sanitizeAttachmentFilename,
  type NaraSerializedAttachment,
} from './attachments';
import type { StashedDraftAttachment } from './composerState';
import {
  decodeScopedSubStorageKey,
  encodeScopedStorageKey,
  matchesAccountScopePrefix,
  sanitizeSerializedAttachment,
} from './draftStorage';
import { LocalDraftBlobStore, makeDraftBlobId } from './newThreadDraftBlobStore';
import { isRecord } from './record';
import {
  createScopedStore,
  extractCacheScope,
  getDefaultLocalStorage,
  listStorageKeys,
  readInvalidationGenerations,
  type CacheInvalidationGenerations,
} from './scopedStorage';
import type { ThreadInputProjection } from './types';
import { unsentTimelineRow, type UnsentTimelineRow } from './unsentInputs';

const STORAGE_PREFIX = 'nara_failed_sends_v1::';
const LOCAL_ATTACHMENT_PREFIX = 'nara-local:';
const BLOB_SCOPE_PREFIX = 'outbox';
export const ATTACHMENT_LOST = 'OUTBOX_ATTACHMENT_LOST';

export type OutboxState = 'waiting' | 'failed' | 'withdrawn';

export interface OutboxGroupSend {
  mentions: BotGroupMention;
  trackedMentions: BotGroupTrackedMention[];
  quote: BotGroupMessageView | null;
  afterSequence: number;
  placedAfter: number;
}

export interface OutboxEntry {
  clientId: string;
  state: OutboxState;
  createdAt: number;
  text: string;
  attachments: NaraSerializedAttachment[];
  deviceId: string;
  reason: string;
  uncertain?: boolean;
  held?: boolean;
  hostKept?: boolean;
  steer?: boolean;
  planMode?: boolean;
  group?: OutboxGroupSend;
}

export interface OutboxCount {
  scope: string;
  waiting: number;
  failed: number;
}

interface Conversation {
  scope: string;
  id: string;
}

const EMPTY_OUTBOX: readonly OutboxEntry[] = [];

export const groupConversationId = (groupId: string): string => `group:${groupId}`;

export const conversationGroupId = (id: string): string | null =>
  id.startsWith('group:') ? id.slice('group:'.length) : null;

function readGroupSend(raw: unknown): OutboxGroupSend | undefined {
  if (!isRecord(raw) || !isRecord(raw.mentions)) return undefined;
  return {
    mentions: raw.mentions as unknown as BotGroupMention,
    trackedMentions: Array.isArray(raw.trackedMentions)
      ? (raw.trackedMentions as BotGroupTrackedMention[])
      : [],
    quote: isRecord(raw.quote) ? (raw.quote as unknown as BotGroupMessageView) : null,
    afterSequence: typeof raw.afterSequence === 'number' ? raw.afterSequence : 0,
    placedAfter: typeof raw.placedAfter === 'number' ? raw.placedAfter : 0,
  };
}

function readEntry(raw: unknown): OutboxEntry | null {
  if (
    !isRecord(raw) ||
    typeof raw.clientId !== 'string' ||
    !raw.clientId ||
    typeof raw.text !== 'string' ||
    typeof raw.createdAt !== 'number'
  ) {
    return null;
  }
  const attachments = (Array.isArray(raw.attachments) ? raw.attachments : []).flatMap((entry) => {
    const attachment = sanitizeSerializedAttachment(entry);
    return attachment ? [attachment] : [];
  });
  if (!raw.text.trim() && attachments.length === 0) return null;
  const group = readGroupSend(raw.group);
  return {
    clientId: raw.clientId,
    state: raw.state === 'waiting' || raw.state === 'withdrawn' ? raw.state : 'failed',
    createdAt: raw.createdAt,
    text: raw.text,
    attachments,
    deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    ...(raw.uncertain === true ? { uncertain: true } : {}),
    ...(raw.held === true ? { held: true } : {}),
    ...(raw.hostKept === true ? { hostKept: true } : {}),
    ...(raw.steer === true ? { steer: true } : {}),
    ...(typeof raw.planMode === 'boolean' ? { planMode: raw.planMode } : {}),
    ...(group ? { group } : {}),
  };
}

const uploadedFiles = new Map<
  string,
  { scope: string | null; files: readonly StashedDraftAttachment[] }
>();
const localBlobs = new LocalDraftBlobStore(false, Number.POSITIVE_INFINITY);
const unsavedBlobs = new Map<string, string | null>();
const unsavedConversations = new Map<string, string | null>();
const localPreviews = new Map<string, { scope: string | null; url: string }>();
const adoptedUploads = new Map<string, Promise<NaraSerializedAttachment>>();
const blobScope = (scope: string): string => `${BLOB_SCOPE_PREFIX}:${extractCacheScope(scope) ?? scope}`;

const withdrawing = new Set<string>();
const memoryConversations = new Map<string, Conversation>();
const changeListeners = new Set<() => void>();
let revision = 0;
let storageBound = false;

function emitChange(): void {
  revision += 1;
  for (const listener of [...changeListeners]) listener();
}

const store = createScopedStore<readonly OutboxEntry[], Conversation>({
  key: ({ scope, id }) => (scope && id ? encodeScopedStorageKey(STORAGE_PREFIX, scope, id) : null),
  prefix: STORAGE_PREFIX,
  scopeOf: ({ scope }) => extractCacheScope(scope),
  scopeFromKey: (key) =>
    extractCacheScope(decodeScopedSubStorageKey(STORAGE_PREFIX, key)?.scope ?? null),
  keyMatchesScope: (key, scope) => {
    const owner = decodeScopedSubStorageKey(STORAGE_PREFIX, key)?.scope;
    return Boolean(owner && matchesAccountScopePrefix(scope, owner));
  },
  accountScoped: true,
  onClear: (scope, onlyIfStale) => {
    if (onlyIfStale) return;
    for (const [clientId, entry] of uploadedFiles) {
      if (scope === null || entry.scope === scope) uploadedFiles.delete(clientId);
    }
    for (const [path, preview] of localPreviews) {
      if (scope !== null && preview.scope !== scope) continue;
      URL.revokeObjectURL?.(preview.url);
      localPreviews.delete(path);
    }
    for (const unsaved of [unsavedBlobs, unsavedConversations]) {
      for (const [key, owner] of unsaved) if (scope === null || owner === scope) unsaved.delete(key);
    }
    void localBlobs.clearScope(scope === null ? BLOB_SCOPE_PREFIX : blobScope(scope));
    queueMicrotask(emitChange);
  },
  fallbackToMemory: true,
  defaultValue: EMPTY_OUTBOX,
  versioned: true,
  decode: (data) =>
    Array.isArray(data)
      ? data.flatMap((raw) => {
          const entry = readEntry(raw);
          return entry ? [entry] : [];
        })
      : EMPTY_OUTBOX,
  encode: (entries) => (entries.length > 0 ? entries : null),
});

export function listOutbox(scope: string, id: string): readonly OutboxEntry[] {
  return store.get({ scope, id }, { fresh: true });
}

export const outboxGenerations = (scope: string): CacheInvalidationGenerations =>
  readInvalidationGenerations(extractCacheScope(scope));

function write(
  scope: string,
  id: string,
  entries: readonly OutboxEntry[],
  expectedGenerations?: CacheInvalidationGenerations,
): void {
  memoryConversations.set(`${scope}\u0000${id}`, { scope, id });
  store.set({ scope, id }, entries, { expectedGenerations });
  const key = store.keyOf({ scope, id });
  if (key) {
    const saved = getDefaultLocalStorage()?.getItem(key) ?? '';
    if (entries.every((entry) => saved.includes(JSON.stringify(entry.clientId)))) {
      unsavedConversations.delete(key);
    } else {
      unsavedConversations.set(key, extractCacheScope(scope));
    }
  }
  emitChange();
}

export function putOutboxEntry(
  scope: string,
  id: string,
  entry: OutboxEntry,
  {
    files,
    first = false,
    expectedGenerations,
  }: {
    first?: boolean;
    files?: readonly StashedDraftAttachment[];
    expectedGenerations?: CacheInvalidationGenerations;
  } = {},
): boolean {
  const kept = listOutbox(scope, id).filter((other) => other.clientId !== entry.clientId);
  write(scope, id, first ? [entry, ...kept] : [...kept, entry], expectedGenerations);
  const saved = listOutbox(scope, id).some((other) => other.clientId === entry.clientId);
  if (saved && files?.some((file) => file.file)) {
    uploadedFiles.set(entry.clientId, { scope: extractCacheScope(scope), files });
  }
  return saved;
}

export function updateOutboxEntry(
  scope: string,
  id: string,
  clientId: string,
  patch: Partial<OutboxEntry>,
): OutboxEntry | null {
  const entries = listOutbox(scope, id);
  const current = entries.find((entry) => entry.clientId === clientId);
  if (!current) return null;
  const next = { ...current, ...patch };
  write(scope, id, entries.map((entry) => (entry === current ? next : entry)));
  return next;
}

export function removeOutboxEntries(
  scope: string,
  id: string,
  clientIds: ReadonlySet<string>,
): void {
  const current = listOutbox(scope, id);
  const kept = current.filter((entry) => !clientIds.has(entry.clientId));
  for (const clientId of clientIds) uploadedFiles.delete(clientId);
  if (kept.length !== current.length) write(scope, id, kept);
}

export function moveOutbox(scope: string, from: string, to: string, except: string): void {
  const moving = listOutbox(scope, from).filter((entry) => entry.clientId !== except);
  if (moving.length === 0) return;
  write(scope, to, [...listOutbox(scope, to), ...moving]);
  write(scope, from, listOutbox(scope, from).filter((entry) => !moving.includes(entry)));
}

export function holdOutboxAfter(scope: string, id: string, clientId: string): void {
  const entries = listOutbox(scope, id);
  const from = entries.findIndex((entry) => entry.clientId === clientId);
  const next = entries.map((entry, index) =>
    index > from && entry.state === 'waiting'
      ? { ...entry, state: 'failed' as const, held: true, reason: '' }
      : entry,
  );
  if (next.some((entry, index) => entry !== entries[index])) write(scope, id, next);
}

export function requeueOutboxEntry(
  scope: string,
  id: string,
  clientId: string,
  { freshId, now = Date.now() }: { freshId?: string; now?: number } = {},
): boolean {
  const entries = listOutbox(scope, id);
  const from = entries.findIndex((entry) => entry.clientId === clientId);
  if (from < 0 || entries[from]!.state !== 'failed') return false;
  let end = from + 1;
  while (entries[end]?.state === 'failed' && entries[end]?.held) end += 1;
  const resent = entries.slice(from, end).map((entry, index): OutboxEntry => {
    const { held: _held, hostKept, uncertain, ...rest } = entry;
    const renamed = index === 0 && freshId;
    if (renamed) {
      const files = uploadedFiles.get(clientId);
      if (files) uploadedFiles.set(freshId, files);
      uploadedFiles.delete(clientId);
    }
    return {
      ...rest,
      ...(uncertain && !hostKept ? { uncertain } : {}),
      ...(renamed ? { clientId: freshId } : {}),
      state: 'waiting',
      reason: '',
      createdAt: now + index,
    };
  });
  write(scope, id, [...entries.slice(0, from), ...entries.slice(end), ...resent]);
  return true;
}

export function outboxFiles(entry: OutboxEntry): readonly StashedDraftAttachment[] {
  const files = new Map(
    uploadedFiles.get(entry.clientId)?.files.map((file) => [file.uploaded.path, file.file]),
  );
  return entry.attachments
    .filter((attachment) => !isLocalAttachment(attachment))
    .map((uploaded) => ({ file: files.get(uploaded.path) ?? null, uploaded }));
}

export const isLocalAttachment = (attachment: Pick<NaraSerializedAttachment, 'path'>): boolean =>
  attachment.path.startsWith(LOCAL_ATTACHMENT_PREFIX);

const localBlobId = (attachment: NaraSerializedAttachment): string =>
  attachment.path.slice(LOCAL_ATTACHMENT_PREFIX.length);

export function stageLocalAttachment(
  scope: string,
  file: File,
  upload?: Promise<NaraSerializedAttachment>,
): NaraSerializedAttachment {
  const blobId = makeDraftBlobId();
  const mimeType = resolveUploadMimeType(file.name, file.type);
  const name = sanitizeAttachmentFilename(file.name, mimeType);
  const category = categorizeAttachment(name, mimeType);
  const path = `${LOCAL_ATTACHMENT_PREFIX}${blobId}`;
  unsavedBlobs.set(blobId, extractCacheScope(scope));
  void localBlobs.put(blobScope(scope), blobId, file).then((saved) => {
    if (saved) unsavedBlobs.delete(blobId);
  });
  if (upload) {
    adoptedUploads.set(blobId, upload);
    upload.catch(() => undefined);
  }
  if (category === 'image' && typeof URL.createObjectURL === 'function') {
    localPreviews.set(path, { scope: extractCacheScope(scope), url: URL.createObjectURL(file) });
  }
  return {
    id: blobId,
    name,
    path,
    ext: extractFileExt(name),
    size: file.size,
    sha256: '',
    category,
    mimeType,
    originalName: name,
  };
}

export function readLocalAttachment(
  scope: string,
  attachment: NaraSerializedAttachment,
): Promise<File | null> {
  return localBlobs.get(blobScope(scope), localBlobId(attachment), {
    name: attachment.name,
    mimeType: attachment.mimeType,
  });
}

export function dropLocalAttachment(scope: string, attachment: NaraSerializedAttachment): void {
  if (!isLocalAttachment(attachment)) return;
  adoptedUploads.delete(localBlobId(attachment));
  unsavedBlobs.delete(localBlobId(attachment));
  const preview = localPreviews.get(attachment.path);
  if (preview) {
    localPreviews.delete(attachment.path);
    window.setTimeout(() => URL.revokeObjectURL?.(preview.url), 30_000);
  }
  void localBlobs.delete(blobScope(scope), localBlobId(attachment));
}

export async function uploadLocalAttachment(
  scope: string,
  deviceId: string,
  attachment: NaraSerializedAttachment,
): Promise<NaraSerializedAttachment> {
  const blobId = localBlobId(attachment);
  const adopted = adoptedUploads.get(blobId);
  adoptedUploads.delete(blobId);
  const settled = await adopted?.catch(() => null);
  if (settled) return settled;
  const file = await readLocalAttachment(scope, attachment);
  if (!file) {
    throw Object.assign(new Error(`Attachment is no longer available: ${attachment.name}`), {
      code: ATTACHMENT_LOST,
      uncertainDelivery: false,
    });
  }
  return api.uploadAttachment(deviceId, file);
}

export async function takeOutboxFiles(
  scope: string,
  entry: OutboxEntry,
): Promise<StashedDraftAttachment[]> {
  const local = entry.attachments.filter(isLocalAttachment);
  const taken = await Promise.all(
    local.map(async (uploaded) => ({ file: await readLocalAttachment(scope, uploaded), uploaded })),
  );
  for (const attachment of local) dropLocalAttachment(scope, attachment);
  return taken.filter(({ file }) => file !== null);
}

export function withLocalPreviews(
  scope: string,
  attachments: readonly NaraSerializedAttachment[],
): NaraSerializedAttachment[] {
  return attachments.map((attachment) => {
    if (!isLocalAttachment(attachment) || attachment.category !== 'image') return attachment;
    const preview = localPreviews.get(attachment.path);
    if (preview) return { ...attachment, url: preview.url };
    void readLocalAttachment(scope, attachment).then((file) => {
      if (!file || localPreviews.has(attachment.path) || typeof URL.createObjectURL !== 'function') {
        return;
      }
      localPreviews.set(attachment.path, {
        scope: extractCacheScope(scope),
        url: URL.createObjectURL(file),
      });
      emitChange();
    });
    return attachment;
  });
}

export const leavingLosesOutbox = (): boolean =>
  unsavedBlobs.size > 0 || unsavedConversations.size > 0;

function bindStorage(): void {
  if (storageBound || typeof window === 'undefined') return;
  storageBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key.startsWith(STORAGE_PREFIX)) emitChange();
  });
  window.addEventListener('beforeunload', (event) => {
    if (leavingLosesOutbox()) event.preventDefault();
  });
}

export function subscribeOutbox(listener: () => void): () => void {
  bindStorage();
  changeListeners.add(listener);
  return () => void changeListeners.delete(listener);
}

export function useOutbox(scope: string, id: string): readonly OutboxEntry[] {
  const read = useCallback(() => store.get({ scope, id }), [scope, id]);
  return useSyncExternalStore(subscribeOutbox, read, read);
}

export const useOutboxRevision = (): number =>
  useSyncExternalStore(subscribeOutbox, () => revision, () => revision);

export function outboxCounts(scope: string): ReadonlyMap<string, OutboxCount> {
  const owner = extractCacheScope(scope);
  const counts = new Map<string, OutboxCount>();
  if (!owner) return counts;
  const conversations = new Map(memoryConversations);
  for (const key of listStorageKeys(getDefaultLocalStorage(), (k) => k.startsWith(STORAGE_PREFIX))) {
    const decoded = decodeScopedSubStorageKey(STORAGE_PREFIX, key);
    if (decoded) {
      conversations.set(`${decoded.scope}\u0000${decoded.subKey}`, {
        scope: decoded.scope,
        id: decoded.subKey,
      });
    }
  }
  for (const conversation of conversations.values()) {
    if (extractCacheScope(conversation.scope) !== owner) continue;
    const entries = store.get(conversation);
    if (entries.length === 0) continue;
    counts.set(conversation.id, {
      scope: conversation.scope,
      waiting: entries.filter((entry) => entry.state === 'waiting').length,
      failed: entries.filter((entry) => entry.state === 'failed').length,
    });
  }
  return counts;
}

export function useOutboxCounts(scope: string): ReadonlyMap<string, OutboxCount> {
  const current = useOutboxRevision();
  return useMemo(() => outboxCounts(scope), [scope, current]);
}

export function backUpWithdrawal(scope: string, id: string, entry: OutboxEntry): () => void {
  withdrawing.add(entry.clientId);
  putOutboxEntry(scope, id, entry);
  return () => void withdrawing.delete(entry.clientId);
}

export const isWithdrawing = (clientId: string): boolean => withdrawing.has(clientId);

export function awaitsComputerCopy(entry: OutboxEntry, projection: ThreadInputProjection | null): boolean {
  return Boolean(
    entry.hostKept &&
      (projection?.queueInteractionLocks?.some((lock) => lock.startsWith('unsent-retry:')) ||
        projection?.unsentInputs?.some((unsent) => unsent.item.clientId === entry.clientId)),
  );
}

export function deliveredOutboxEntries(
  entries: readonly OutboxEntry[],
  projection: ThreadInputProjection | null,
  history: ReadonlySet<string>,
  isSending: (entry: OutboxEntry) => boolean = () => false,
): ReadonlySet<string> {
  return new Set(
    entries.flatMap((entry) => {
      const { clientId, state, hostKept, uncertain } = entry;
      const queued =
        projection?.queueSnapshot?.dispatchClientId === clientId ||
        projection?.pendingQueue.some((item) => item.clientId === clientId) ||
        projection?.steeringQueueClientIds?.includes(clientId);
      return state !== 'withdrawn' &&
        (history.has(clientId) ||
          (queued && !isSending(entry)) ||
          (!(hostKept && uncertain) &&
            projection?.unsentInputs?.some((unsent) => unsent.item.clientId === clientId)))
        ? [clientId]
        : [];
    }),
  );
}

export function failedTimelineRow(entry: OutboxEntry): UnsentTimelineRow {
  return {
    ...unsentTimelineRow({
      generation: '',
      receivedAt: entry.createdAt,
      item: {
        clientId: entry.clientId,
        text: entry.text,
        ...(entry.attachments.length > 0 ? { files: entry.attachments } : {}),
      },
    }),
    failed: entry,
  };
}
