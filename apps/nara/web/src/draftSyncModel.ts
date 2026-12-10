import type { NaraSerializedAttachment } from './attachments';
import type { StashedComposerDraft } from './composerState';
import { sanitizeSerializedAttachment } from './draftStorage';
import { isRecord } from './record';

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

export interface ThreadDraftPatch {
  text?: string;
  attachments?: readonly NaraSerializedAttachment[];
  stashedDrafts?: readonly SyncedStashedDraft[];
}

export interface ThreadDraftOutboundEvent {
  scope: string;
  threadId: string;
  draft: SyncedThreadDraft;
  baseServerSeq: number;
}

export type DraftSyncMessage =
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

function cloneAttachments(list: readonly NaraSerializedAttachment[]): NaraSerializedAttachment[] {
  return list.map((item) => ({ ...item }));
}

function cloneStashedDrafts(list: readonly SyncedStashedDraft[]): SyncedStashedDraft[] {
  return list.map((item) => ({
    ...item,
    attachments: cloneAttachments(item.attachments),
  }));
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

export function isThreadDraftEmpty(
  draft: Pick<SyncedThreadDraft, 'text' | 'attachments' | 'stashedDrafts'>,
): boolean {
  return !draft.text && draft.attachments.length === 0 && draft.stashedDrafts.length === 0;
}

function sanitizeStamp(raw: unknown, fallbackRev: number, fallbackUpdatedAt: number): DraftFieldStamp {
  if (!isRecord(raw)) {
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

function isCloudStampNewer(incoming: DraftFieldStamp, current: DraftFieldStamp): boolean {
  if (incoming.updatedAt === 0 && incoming.rev === 0) return false;
  if (current.updatedAt === 0 && current.rev === 0) return true;
  if (incoming.updatedAt !== current.updatedAt) return incoming.updatedAt > current.updatedAt;
  if (incoming.rev !== current.rev) return incoming.rev > current.rev;
  return incoming.senderTabId > current.senderTabId;
}

function getFieldStamps(draft: SyncedThreadDraft): DraftFieldStamps {
  if (draft.fields) return draft.fields;
  const fallback: DraftFieldStamp = { rev: draft.rev, updatedAt: draft.updatedAt, senderTabId: '' };
  return { text: fallback, attachments: fallback, stashedDrafts: fallback };
}

function sanitizeStashedEntry(entry: unknown): SyncedStashedDraft | null {
  if (!isRecord(entry)) return null;
  const item = entry as Partial<SyncedStashedDraft>;
  if (typeof item.id !== 'string' || !item.id) return null;
  const attachments = Array.isArray(item.attachments)
    ? item.attachments
        .map((att) => sanitizeSerializedAttachment(att))
        .filter((x): x is NaraSerializedAttachment => x !== null)
    : [];
  return {
    id: item.id,
    text: typeof item.text === 'string' ? item.text : '',
    attachments,
    createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
    ...(item.reuploadOnRestore ? { reuploadOnRestore: true } : {}),
    ...(typeof item.sendClientId === 'string' && item.sendClientId ? { sendClientId: item.sendClientId } : {}),
  };
}

export function sanitizeThreadDraft(raw: unknown): SyncedThreadDraft | null {
  if (!isRecord(raw)) return null;
  const obj = raw as Partial<SyncedThreadDraft>;
  const attachments = Array.isArray(obj.attachments)
    ? obj.attachments
        .map((att) => sanitizeSerializedAttachment(att))
        .filter((x): x is NaraSerializedAttachment => x !== null)
    : [];
  const stashedDrafts = Array.isArray(obj.stashedDrafts)
    ? obj.stashedDrafts.map(sanitizeStashedEntry).filter((x): x is SyncedStashedDraft => x !== null)
    : [];
  const rev = typeof obj.rev === 'number' && Number.isFinite(obj.rev) && obj.rev >= 0 ? obj.rev : 0;
  const updatedAt =
    typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
      ? obj.updatedAt
      : 0;
  const rawFields = isRecord(obj.fields) ? (obj.fields as Partial<DraftFieldStamps>) : undefined;
  return {
    text: typeof obj.text === 'string' ? obj.text : '',
    attachments,
    stashedDrafts,
    rev,
    updatedAt,
    fields: {
      text: sanitizeStamp(rawFields?.text, rev, updatedAt),
      attachments: sanitizeStamp(rawFields?.attachments, rev, updatedAt),
      stashedDrafts: sanitizeStamp(rawFields?.stashedDrafts, rev, updatedAt),
    },
    ...(typeof obj.dirty === 'boolean' ? { dirty: obj.dirty } : {}),
  };
}

export function cloneThreadDraft(draft: SyncedThreadDraft): SyncedThreadDraft {
  const fields = getFieldStamps(draft);
  return {
    text: draft.text,
    attachments: cloneAttachments(draft.attachments),
    stashedDrafts: cloneStashedDrafts(draft.stashedDrafts),
    rev: draft.rev,
    updatedAt: draft.updatedAt,
    fields: {
      text: { ...fields.text },
      attachments: { ...fields.attachments },
      stashedDrafts: { ...fields.stashedDrafts },
    },
    ...(typeof draft.dirty === 'boolean' ? { dirty: draft.dirty } : {}),
  };
}

export function buildUpdatedThreadDraft(
  prev: SyncedThreadDraft,
  hasCachedPrev: boolean,
  patch: ThreadDraftPatch,
  nowMs: number,
  revFloor: number,
  tabId: string,
): SyncedThreadDraft {
  const prevFields = getFieldStamps(prev);
  const prevMaxUpdatedAt = Math.max(
    prev.updatedAt,
    prevFields.text.updatedAt,
    prevFields.attachments.updatedAt,
    prevFields.stashedDrafts.updatedAt,
  );
  const preserveMonotonicFloor = prevMaxUpdatedAt > 0 && (hasCachedPrev || prev.dirty === false);
  const now = Math.max(nowMs, preserveMonotonicFloor ? prevMaxUpdatedAt + 1 : 0);
  const nextStamp = (prevStamp: DraftFieldStamp): DraftFieldStamp => ({
    rev: Math.max(prevStamp.rev, revFloor) + 1,
    updatedAt: now,
    senderTabId: tabId,
  });
  return {
    text: patch.text !== undefined ? patch.text : prev.text,
    attachments: cloneAttachments(patch.attachments !== undefined ? patch.attachments : prev.attachments),
    stashedDrafts: cloneStashedDrafts(
      patch.stashedDrafts !== undefined ? patch.stashedDrafts : prev.stashedDrafts,
    ),
    rev: Math.max(prev.rev, revFloor) + 1,
    updatedAt: now,
    fields: {
      text: patch.text !== undefined ? nextStamp(prevFields.text) : { ...prevFields.text },
      attachments:
        patch.attachments !== undefined
          ? nextStamp(prevFields.attachments)
          : { ...prevFields.attachments },
      stashedDrafts:
        patch.stashedDrafts !== undefined
          ? nextStamp(prevFields.stashedDrafts)
          : { ...prevFields.stashedDrafts },
    },
    dirty: true,
  };
}

export function computeThreadAckCalibration(
  cached: SyncedThreadDraft,
  serverSeq: number,
  ackedRev: number | undefined,
  serverDraft: SyncedThreadDraft | null,
): { nextDraft: SyncedThreadDraft; changed: boolean; contentChanged: boolean } {
  const fullyAcked = ackedRev !== undefined ? cached.rev <= ackedRev : cached.dirty === false;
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
      ? cloneAttachments(serverDraft.attachments)
      : cached.attachments;
    const nextStashed = adoptStashed
      ? cloneStashedDrafts(serverDraft.stashedDrafts)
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

  return { nextDraft, changed, contentChanged };
}

export type RemoteThreadDraftMergeResult =
  | { kind: 'adopt-initial'; draft: SyncedThreadDraft }
  | {
      kind: 'noop';
      bumpRevFloor: number;
      updatedCache: SyncedThreadDraft | null;
      persistSettled: boolean;
    }
  | {
      kind: 'merged';
      draft: SyncedThreadDraft;
      anyFieldTaken: boolean;
      allFieldsTaken: boolean;
    };

export function mergeRemoteThreadDraft(
  current: SyncedThreadDraft | undefined,
  incoming: SyncedThreadDraft,
  opts: { rebroadcastCloud: boolean; useCloudMerge: boolean; seqFloor: number },
): RemoteThreadDraftMergeResult {
  const { rebroadcastCloud, useCloudMerge, seqFloor } = opts;
  if (!current) {
    const adoptedBase = cloneThreadDraft(incoming);
    return {
      kind: 'adopt-initial',
      draft: {
        ...adoptedBase,
        rev: seqFloor > adoptedBase.rev ? seqFloor : adoptedBase.rev,
        ...(useCloudMerge ? { dirty: false } : {}),
      },
    };
  }

  const curF = getFieldStamps(current);
  const incF = getFieldStamps(incoming);
  const compare = useCloudMerge ? isCloudStampNewer : isStampNewer;
  const takeText = compare(incF.text, curF.text);
  const takeAttachments = compare(incF.attachments, curF.attachments);
  const takeStashed = compare(incF.stashedDrafts, curF.stashedDrafts);
  const anyFieldTaken = takeText || takeAttachments || takeStashed;
  const allFieldsTaken = takeText && takeAttachments && takeStashed;

  const wasUnsynced = current.dirty !== false;
  const localBeatCloud =
    useCloudMerge &&
    wasUnsynced &&
    ((!takeText && isCloudStampNewer(curF.text, incF.text)) ||
      (!takeAttachments && isCloudStampNewer(curF.attachments, incF.attachments)) ||
      (!takeStashed && isCloudStampNewer(curF.stashedDrafts, incF.stashedDrafts)));

  if (!anyFieldTaken && incoming.rev <= current.rev) {
    let updatedCache: SyncedThreadDraft | null = null;
    let persistSettled = false;
    if (useCloudMerge) {
      if (localBeatCloud && current.dirty !== true) {
        updatedCache = { ...current, dirty: true };
      } else if (!localBeatCloud && current.dirty !== false) {
        const exactContentMatch =
          incoming.text === current.text &&
          JSON.stringify(incoming.attachments) === JSON.stringify(current.attachments) &&
          JSON.stringify(incoming.stashedDrafts) === JSON.stringify(current.stashedDrafts);
        if (incoming.dirty === false || (rebroadcastCloud && exactContentMatch)) {
          updatedCache = { ...current, dirty: false };
          persistSettled = rebroadcastCloud;
        }
      }
    }
    return {
      kind: 'noop',
      bumpRevFloor: seqFloor > current.rev ? seqFloor : 0,
      updatedCache,
      persistSettled,
    };
  }

  const baseRev = Math.max(current.rev, incoming.rev, seqFloor);
  const mergedRev =
    baseRev > current.rev ? baseRev : anyFieldTaken ? current.rev + 1 : current.rev;
  const nextDirty = useCloudMerge
    ? localBeatCloud
    : incoming.dirty === true || current.dirty === true;
  return {
    kind: 'merged',
    anyFieldTaken,
    allFieldsTaken,
    draft: {
      text: takeText ? incoming.text : current.text,
      attachments: cloneAttachments(takeAttachments ? incoming.attachments : current.attachments),
      stashedDrafts: cloneStashedDrafts(
        takeStashed ? incoming.stashedDrafts : current.stashedDrafts,
      ),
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
    },
  };
}
