import { useCallback, useSyncExternalStore } from 'react';
import type { BotGroupMention, BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import type { BotGroupTrackedMention } from '@cindy/maker-shared/botGroupMentions';
import type { NaraSerializedAttachment } from './attachments';
import type { StashedDraftAttachment } from './composerState';
import {
  decodeScopedSubStorageKey,
  encodeScopedStorageKey,
  matchesAccountScopePrefix,
  sanitizeSerializedAttachment,
} from './draftStorage';
import { isRecord } from './record';
import {
  createScopedStore,
  extractCacheScope,
  readInvalidationGenerations,
  type CacheInvalidationGenerations,
} from './scopedStorage';
import type { ThreadInputProjection } from './types';
import { unsentTimelineRow, type UnsentTimelineRow } from './unsentInputs';

const STORAGE_PREFIX = 'nara_failed_sends_v1::';

export interface FailedGroupSend {
  mentions: BotGroupMention;
  trackedMentions: BotGroupTrackedMention[];
  quote: BotGroupMessageView | null;
  afterSequence: number;
  placedAfter: number;
}

export interface FailedSend {
  clientId: string;
  createdAt: number;
  text: string;
  attachments: NaraSerializedAttachment[];
  deviceId: string;
  reason: string;
  uncertain?: boolean;
  hostKept?: boolean;
  group?: FailedGroupSend;
}

interface Conversation {
  scope: string;
  id: string;
}

const NO_FAILED_SENDS: readonly FailedSend[] = [];

export const groupConversationId = (groupId: string): string => `group:${groupId}`;

function readGroupSend(raw: unknown): FailedGroupSend | undefined {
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

function readFailedSend(raw: unknown): FailedSend | null {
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
    createdAt: raw.createdAt,
    text: raw.text,
    attachments,
    deviceId: typeof raw.deviceId === 'string' ? raw.deviceId : '',
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    ...(raw.uncertain === true ? { uncertain: true } : {}),
    ...(raw.hostKept === true ? { hostKept: true } : {}),
    ...(group ? { group } : {}),
  };
}

const localFiles = new Map<
  string,
  { scope: string | null; files: readonly StashedDraftAttachment[] }
>();

const withdrawing = new Set<string>();

const store = createScopedStore<readonly FailedSend[], Conversation>({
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
    for (const [clientId, entry] of localFiles) {
      if (scope === null || entry.scope === scope) localFiles.delete(clientId);
    }
  },
  fallbackToMemory: true,
  defaultValue: NO_FAILED_SENDS,
  versioned: true,
  decode: (data) =>
    Array.isArray(data)
      ? data.flatMap((entry) => {
          const send = readFailedSend(entry);
          return send ? [send] : [];
        })
      : NO_FAILED_SENDS,
  encode: (sends) => (sends.length > 0 ? sends : null),
});

export function listFailedSends(scope: string, id: string): readonly FailedSend[] {
  return store.get({ scope, id }, { fresh: true });
}

export const failedSendGenerations = (scope: string): CacheInvalidationGenerations =>
  readInvalidationGenerations(extractCacheScope(scope));

export function putFailedSend(
  scope: string,
  id: string,
  send: FailedSend,
  {
    files,
    expectedGenerations,
  }: {
    files?: readonly StashedDraftAttachment[];
    expectedGenerations?: CacheInvalidationGenerations;
  } = {},
): boolean {
  const kept = listFailedSends(scope, id).filter((entry) => entry.clientId !== send.clientId);
  store.set({ scope, id }, [...kept, send], { expectedGenerations });
  const saved = listFailedSends(scope, id).some((entry) => entry.clientId === send.clientId);
  if (saved && files?.some((entry) => entry.file)) {
    localFiles.set(send.clientId, { scope: extractCacheScope(scope), files });
  }
  return saved;
}

export function removeFailedSends(
  scope: string,
  id: string,
  clientIds: ReadonlySet<string>,
): void {
  const current = listFailedSends(scope, id);
  const kept = current.filter((entry) => !clientIds.has(entry.clientId));
  for (const clientId of clientIds) localFiles.delete(clientId);
  if (kept.length !== current.length) store.set({ scope, id }, kept);
}

export function failedSendFiles(send: FailedSend): readonly StashedDraftAttachment[] {
  return (
    localFiles.get(send.clientId)?.files ?? send.attachments.map((uploaded) => ({ file: null, uploaded }))
  );
}

export function useStoredFailedSends(scope: string, id: string): readonly FailedSend[] {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe({ scope, id }, listener),
    [scope, id],
  );
  const read = useCallback(() => store.get({ scope, id }), [scope, id]);
  return useSyncExternalStore(subscribe, read, read);
}

export function backUpWithdrawal(scope: string, id: string, send: FailedSend): () => void {
  withdrawing.add(send.clientId);
  putFailedSend(scope, id, send);
  return () => void withdrawing.delete(send.clientId);
}

export const isWithdrawing = (clientId: string): boolean => withdrawing.has(clientId);

export function awaitsComputerCopy(send: FailedSend, projection: ThreadInputProjection | null): boolean {
  return Boolean(
    send.hostKept &&
      (projection?.queueInteractionLocks?.some((lock) => lock.startsWith('unsent-retry:')) ||
        projection?.unsentInputs?.some((entry) => entry.item.clientId === send.clientId)),
  );
}

export function deliveredFailedSends(
  sends: readonly FailedSend[],
  projection: ThreadInputProjection | null,
  history: ReadonlySet<string>,
): ReadonlySet<string> {
  return new Set(
    sends.flatMap(({ clientId, hostKept, uncertain }) =>
      history.has(clientId) ||
      projection?.queueSnapshot?.dispatchClientId === clientId ||
      projection?.pendingQueue.some((item) => item.clientId === clientId) ||
      projection?.steeringQueueClientIds?.includes(clientId) ||
      (!(hostKept && uncertain) &&
        projection?.unsentInputs?.some((entry) => entry.item.clientId === clientId))
        ? [clientId]
        : [],
    ),
  );
}

export function failedSendTimelineRow(send: FailedSend): UnsentTimelineRow {
  return {
    ...unsentTimelineRow({
      generation: '',
      receivedAt: send.createdAt,
      item: {
        clientId: send.clientId,
        text: send.text,
        ...(send.attachments.length > 0 ? { files: send.attachments } : {}),
      },
    }),
    failed: send,
  };
}
