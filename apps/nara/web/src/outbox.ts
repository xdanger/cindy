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
import { hasUnsavedCreations } from './pendingCreationStore';
import { isRecord } from './record';
import {
  createScopedStore,
  extractCacheScope,
  getDefaultLocalStorage,
  listStorageKeys,
  registerAccountStorePrefix,
} from './scopedStorage';
import type { ThreadInputProjection } from './types';
import { unsentTimelineRow, type UnsentTimelineRow } from './unsentInputs';

const STORAGE_PREFIX = 'nara_outbox_v1::';
const FAILED_SENDS_PREFIX = 'nara_failed_sends_v1::';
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
  order?: number;
  text: string;
  attachments: NaraSerializedAttachment[];
  deviceId: string;
  reason: string;
  uncertain?: boolean;
  held?: boolean;
  hostKept?: boolean;
  steer?: boolean;
  planMode?: boolean;
  planKept?: boolean;
  approved?: boolean;
  group?: OutboxGroupSend;
}

export interface OutboxCount {
  scope: string;
  waiting: number;
  failed: number;
}

interface EntryAddress {
  scope: string;
  id: string;
  clientId: string;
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
    order: typeof raw.order === 'number' ? raw.order : raw.createdAt * 1_000,
    text: raw.text,
    attachments,
    deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    ...(raw.uncertain === true ? { uncertain: true } : {}),
    ...(raw.held === true ? { held: true } : {}),
    ...(raw.hostKept === true ? { hostKept: true } : {}),
    ...(raw.approved === true ? { approved: true } : {}),
    ...(raw.steer === true ? { steer: true } : {}),
    ...(typeof raw.planMode === 'boolean' ? { planMode: raw.planMode } : {}),
    ...(raw.planKept === true ? { planKept: true } : {}),
    ...(group ? { group } : {}),
  };
}

const uploadedFiles = new Map<
  string,
  { scope: string | null; files: readonly StashedDraftAttachment[] }
>();
const localBlobs = new LocalDraftBlobStore(false, Number.POSITIVE_INFINITY);
const unsavedBlobs = new Map<string, string | null>();
const unsavedEntries = new Map<string, EntryAddress>();
const localPreviews = new Map<string, { scope: string | null; url: string }>();
const adoptedUploads = new Map<string, Promise<NaraSerializedAttachment>>();
const blobScope = (scope: string): string => `${BLOB_SCOPE_PREFIX}:${extractCacheScope(scope) ?? scope}`;

const withdrawing = new Set<string>();
const snapshots = new Map<string, readonly OutboxEntry[]>();
const staleSnapshots = new Set<string>();
const changeListeners = new Set<() => void>();
let revision = 0;
let storageBound = false;
let failedSendsMoved = false;
let lastOrder = 0;

function emitChange(): void {
  revision += 1;
  for (const key of snapshots.keys()) staleSnapshots.add(key);
  for (const listener of [...changeListeners]) listener();
}

const conversationPrefix = (scope: string, id: string): string =>
  `${encodeScopedStorageKey(STORAGE_PREFIX, scope, id)}::`;

function readAddress(key: string): EntryAddress | null {
  const cut = key.lastIndexOf('::');
  const conversation = decodeScopedSubStorageKey(STORAGE_PREFIX, key.slice(0, cut));
  if (!conversation) return null;
  try {
    const clientId = decodeURIComponent(key.slice(cut + 2));
    return clientId ? { scope: conversation.scope, id: conversation.subKey, clientId } : null;
  } catch {
    return null;
  }
}

const ownsKey = (prefix: string) => (key: string, scope: string) => {
  const owner = decodeScopedSubStorageKey(prefix, key)?.scope;
  return Boolean(owner && matchesAccountScopePrefix(scope, owner));
};

const store = createScopedStore<OutboxEntry | null, EntryAddress>({
  key: ({ scope, id, clientId }) =>
    scope && id && clientId
      ? `${conversationPrefix(scope, id)}${encodeURIComponent(clientId)}`
      : null,
  prefix: STORAGE_PREFIX,
  scopeOf: ({ scope }) => extractCacheScope(scope),
  scopeFromKey: (key) => extractCacheScope(readAddress(key)?.scope ?? null),
  keyMatchesScope: ownsKey(STORAGE_PREFIX),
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
    for (const [blobId, owner] of unsavedBlobs) {
      if (scope === null || owner === scope) unsavedBlobs.delete(blobId);
    }
    for (const [key, address] of unsavedEntries) {
      if (scope === null || extractCacheScope(address.scope) === scope) unsavedEntries.delete(key);
    }
    void localBlobs.clearScope(scope === null ? BLOB_SCOPE_PREFIX : blobScope(scope));
    queueMicrotask(emitChange);
  },
  fallbackToMemory: true,
  defaultValue: null,
  versioned: true,
  decode: readEntry,
  encode: (entry) => entry,
});
registerAccountStorePrefix(FAILED_SENDS_PREFIX, ownsKey(FAILED_SENDS_PREFIX));

function nextOrder(): number {
  lastOrder = Math.max(lastOrder + 1, Date.now() * 1_000);
  return lastOrder;
}

function save(scope: string, id: string, entry: OutboxEntry): void {
  const address = { scope, id, clientId: entry.clientId };
  const key = store.keyOf(address);
  if (!key) return;
  store.set(address, entry);
  const raw = getDefaultLocalStorage()?.getItem(key) ?? '';
  if (raw.includes(JSON.stringify(entry))) unsavedEntries.delete(key);
  else unsavedEntries.set(key, address);
}

function erase(scope: string, id: string, clientId: string): void {
  const address = { scope, id, clientId };
  store.remove(address);
  unsavedEntries.delete(store.keyOf(address) ?? '');
}

export function moveFailedSends(): void {
  failedSendsMoved = true;
  const storage = getDefaultLocalStorage();
  for (const key of listStorageKeys(storage, (k) => k.startsWith(FAILED_SENDS_PREFIX))) {
    const conversation = decodeScopedSubStorageKey(FAILED_SENDS_PREFIX, key);
    try {
      const parsed: unknown = JSON.parse(storage?.getItem(key) ?? '');
      if (!conversation || !isRecord(parsed) || !Array.isArray(parsed.data)) {
        storage?.removeItem(key);
        continue;
      }
      const { scope, subKey: id } = conversation;
      const unsaved = parsed.data.flatMap((raw, index) => {
        const entry = readEntry(raw);
        if (!entry) return [];
        const address = { scope, id, clientId: entry.clientId };
        if (store.get(address)) {
          if (isOutboxEntrySaved(scope, id, entry.clientId)) return [];
          store.remove(address);
        }
        const moved = { ...entry, order: raw.order ?? entry.createdAt * 1_000 + index };
        save(scope, id, moved);
        return isOutboxEntrySaved(scope, id, entry.clientId) ? [] : [moved];
      });
      if (unsaved.length === 0) storage?.removeItem(key);
      else storage?.setItem(key, JSON.stringify({ ...parsed, data: unsaved }));
    } catch {
      console.warn('[nara-outbox] could not carry over older failed messages');
    }
  }
}

function listAddresses(matches: (key: string) => boolean): EntryAddress[] {
  if (!failedSendsMoved) moveFailedSends();
  const keys = new Set(listStorageKeys(getDefaultLocalStorage(), matches));
  for (const key of unsavedEntries.keys()) if (matches(key)) keys.add(key);
  return [...keys].flatMap((key) => readAddress(key) ?? []);
}

export function listOutbox(scope: string, id: string): readonly OutboxEntry[] {
  if (!scope || !id) return EMPTY_OUTBOX;
  const prefix = conversationPrefix(scope, id);
  return listAddresses((key) => key.startsWith(prefix))
    .flatMap((address) => store.get(address, { fresh: true }) ?? [])
    .sort((a, b) => a.order! - b.order! || a.clientId.localeCompare(b.clientId));
}

function readSnapshot(scope: string, id: string): readonly OutboxEntry[] {
  const key = `${scope}\u0000${id}`;
  const held = snapshots.get(key);
  if (held && !staleSnapshots.delete(key)) return held;
  const entries = listOutbox(scope, id);
  const next = held && JSON.stringify(held) === JSON.stringify(entries) ? held : entries;
  snapshots.set(key, next);
  return next;
}

export const isOutboxEntrySaved = (scope: string, id: string, clientId: string): boolean =>
  !unsavedEntries.has(store.keyOf({ scope, id, clientId }) ?? '');

export function putOutboxEntry(
  scope: string,
  id: string,
  entry: OutboxEntry,
  {
    files,
    first = false,
  }: { first?: boolean; files?: readonly StashedDraftAttachment[] } = {},
): boolean {
  const head = first ? listOutbox(scope, id)[0]?.order : undefined;
  save(scope, id, { ...entry, order: head === undefined ? nextOrder() : head - 1 });
  const saved = store.get({ scope, id, clientId: entry.clientId }, { fresh: true }) !== null;
  if (saved && files?.some((file) => file.file)) {
    uploadedFiles.set(entry.clientId, { scope: extractCacheScope(scope), files });
  }
  emitChange();
  return saved;
}

export function updateOutboxEntry(
  scope: string,
  id: string,
  clientId: string,
  patch: Partial<OutboxEntry>,
): OutboxEntry | null {
  const current = store.get({ scope, id, clientId }, { fresh: true });
  if (!current) return null;
  const next = { ...current, ...patch };
  save(scope, id, next);
  emitChange();
  return next;
}

export function removeOutboxEntries(
  scope: string,
  id: string,
  clientIds: ReadonlySet<string>,
): void {
  for (const clientId of clientIds) {
    uploadedFiles.delete(clientId);
    erase(scope, id, clientId);
  }
  emitChange();
}

export function moveOutbox(scope: string, from: string, to: string, except: string): void {
  for (const entry of listOutbox(scope, from)) {
    if (entry.clientId === except) continue;
    save(scope, to, entry);
    erase(scope, from, entry.clientId);
  }
  emitChange();
}

export function holdOutboxAfter(scope: string, id: string, clientId: string): void {
  const entries = listOutbox(scope, id);
  const from = entries.findIndex((entry) => entry.clientId === clientId);
  for (const entry of entries.slice(from + 1)) {
    if (entry.state === 'waiting') {
      save(scope, id, { ...entry, state: 'failed', held: true, reason: '' });
    }
  }
  emitChange();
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
  entries.slice(from, end).forEach((entry, index) => {
    const { held: _held, hostKept, uncertain, ...rest } = entry;
    const renamed = index === 0 && freshId;
    if (renamed) {
      const files = uploadedFiles.get(clientId);
      if (files) uploadedFiles.set(freshId, files);
      uploadedFiles.delete(clientId);
      erase(scope, id, clientId);
    }
    save(scope, id, {
      ...rest,
      ...(uncertain && !hostKept ? { uncertain } : {}),
      ...(renamed ? { clientId: freshId } : {}),
      ...(index === 0 ? { approved: true } : {}),
      state: 'waiting',
      reason: '',
      createdAt: now + index,
      order: nextOrder(),
    });
  });
  emitChange();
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

export const readOutboxFiles = (
  scope: string,
  entry: OutboxEntry,
): Promise<StashedDraftAttachment[]> =>
  Promise.all(
    entry.attachments
      .filter(isLocalAttachment)
      .map(async (uploaded) => ({ file: await readLocalAttachment(scope, uploaded), uploaded })),
  );

export function dropOutboxFiles(scope: string, files: readonly StashedDraftAttachment[]): void {
  for (const { uploaded } of files) dropLocalAttachment(scope, uploaded);
}

export function keepPlanChoice(scope: string, id: string): void {
  for (const entry of listOutbox(scope, id)) {
    if (entry.planMode) updateOutboxEntry(scope, id, entry.clientId, { planKept: true });
  }
}

export const turnsPlanOff = (scope: string, id: string, sent: OutboxEntry): boolean =>
  sent.planMode === true &&
  !(store.get({ scope, id, clientId: sent.clientId }, { fresh: true }) ?? sent).planKept;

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
  unsavedBlobs.size > 0 || unsavedEntries.size > 0 || hasUnsavedCreations();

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
  const read = useCallback(() => readSnapshot(scope, id), [scope, id]);
  return useSyncExternalStore(subscribeOutbox, read, read);
}

export const useOutboxRevision = (): number =>
  useSyncExternalStore(subscribeOutbox, () => revision, () => revision);

export function outboxCounts(scope: string): ReadonlyMap<string, OutboxCount> {
  const owner = extractCacheScope(scope);
  const counts = new Map<string, OutboxCount>();
  if (!owner) return counts;
  for (const address of listAddresses((key) => key.startsWith(STORAGE_PREFIX))) {
    if (extractCacheScope(address.scope) !== owner) continue;
    const entry = store.get(address);
    if (!entry) continue;
    const count = counts.get(address.id) ?? { scope: address.scope, waiting: 0, failed: 0 };
    counts.set(address.id, {
      ...count,
      waiting: count.waiting + Number(entry.state === 'waiting'),
      failed: count.failed + Number(entry.state === 'failed'),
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
