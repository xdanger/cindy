import type { NaraAttachmentCategory, NaraSerializedAttachment } from './attachments';
import {
  matchesAccountScopePrefix,
  sanitizeAttachmentCategory,
  sanitizeSerializedAttachment,
} from './draftStorage';
import type { ModelSelectionState } from './modelPicker';
import { isValidDraftBlobId } from './newThreadDraftBlobStore';
import { normalizeStoredPermissionMode, type SharedPermissionMode } from './permissionMode';
import { isRecord } from './record';

export const NEW_THREAD_DRAFT_MAX_ATTACHMENTS = 20;
export const NEW_THREAD_DRAFT_CLOUD_MAX_BLOB_BYTES = 25 * 1024 * 1024;
export const NEW_THREAD_DRAFT_CLOUD_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const NEW_THREAD_DRAFT_LOCAL_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
export const AGENT_NET_UPLOAD_REUSE_TTL_MS = 20 * 60 * 60 * 1000;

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

export interface NewThreadDraftPatch {
  prompt?: string;
  executorId?: string;
  workingDir?: string;
  modelSelection?: ModelSelectionState | null;
  permissionMode?: SharedPermissionMode | null;
  attachments?: readonly NewThreadDraftAttachment[];
}

export interface NewThreadPutPayload {
  schemaVersion: 1;
  prompt: string;
  executorId: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  permissionMode?: SharedPermissionMode | null;
  attachments: NewThreadDraftAttachment[];
  updatedAt: number;
  expectedServerRev: number;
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
    payload: NewThreadPutPayload,
  ): Promise<{ status: number; draft: unknown } | null>;
  clearNewThread(
    scope: string,
    opts: { expectedServerRev: number; updatedAt: number; blobIds?: string[] },
  ): Promise<{ status: number; draft: unknown } | null>;
}

export interface ServerAckChannelMessage {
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

export type NewThreadSyncChannelMessage =
  | {
      type: 'draft-update';
      senderTabId: string;
      scope: string;
      draft: NewThreadDraft;
      fromCloud?: boolean;
    }
  | ServerAckChannelMessage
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

export interface CloudDraftPayload {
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

export function matchesDraftAuthScope(authScope: string | null, draftScope: string): boolean {
  if (!authScope) return true;
  return matchesAccountScopePrefix(authScope, draftScope);
}

export function isNewCloudIncarnation(
  currentServerRev: number,
  currentIncarnationId: string | undefined,
  incomingServerRev: number,
  incomingIncarnationId: string | undefined,
  inferWithoutLocalId = false,
): boolean {
  if (!incomingIncarnationId) return false;
  if (currentIncarnationId && incomingIncarnationId !== currentIncarnationId) return true;
  return Boolean(
    inferWithoutLocalId &&
      !currentIncarnationId &&
      currentServerRev > 0 &&
      incomingServerRev < currentServerRev,
  );
}

function sanitizeModelSelection(raw: unknown): ModelSelectionState | null {
  if (!isRecord(raw)) return null;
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

function sanitizeDraftAttachment(raw: unknown): NewThreadDraftAttachment | null {
  if (!isRecord(raw)) return null;
  const obj = raw as Partial<NewThreadDraftAttachment>;
  if (
    typeof obj.blobId !== 'string' ||
    !isValidDraftBlobId(obj.blobId) ||
    typeof obj.name !== 'string' ||
    !obj.name.trim() ||
    typeof obj.size !== 'number' ||
    !Number.isSafeInteger(obj.size) ||
    obj.size <= 0
  ) {
    return null;
  }
  const uploaded = obj.uploaded
    ? sanitizeSerializedAttachment(obj.uploaded, { requirePositiveSafeSize: true })
    : null;
  return {
    blobId: obj.blobId,
    name: obj.name,
    size: obj.size,
    mimeType:
      typeof obj.mimeType === 'string' && obj.mimeType ? obj.mimeType : 'application/octet-stream',
    category: sanitizeAttachmentCategory(obj.category),
    ...(typeof obj.sha256 === 'string' && obj.sha256 ? { sha256: obj.sha256 } : {}),
    cloudStored: obj.cloudStored === true,
    ...(uploaded ? { uploaded } : {}),
    ...(uploaded && typeof obj.uploadedTargetDeviceId === 'string' && obj.uploadedTargetDeviceId
      ? { uploadedTargetDeviceId: obj.uploadedTargetDeviceId }
      : {}),
    ...(uploaded &&
    typeof obj.uploadedAt === 'number' &&
    Number.isFinite(obj.uploadedAt) &&
    obj.uploadedAt > 0
      ? { uploadedAt: Math.floor(obj.uploadedAt) }
      : {}),
  };
}

function sanitizeOpaqueId(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim().length > 0 && raw.length <= 128
    ? raw.trim()
    : undefined;
}

export function sanitizeNewThreadDraft(raw: unknown): NewThreadDraft | null {
  if (!isRecord(raw)) return null;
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
        .filter((id): id is string => typeof id === 'string' && isValidDraftBlobId(id))
        .slice(0, NEW_THREAD_DRAFT_MAX_ATTACHMENTS)
    : undefined;
  const incarnationId = sanitizeOpaqueId(obj.incarnationId);
  const mutationId = sanitizeOpaqueId(obj.mutationId);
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

export function sanitizeCloudDraftPayload(raw: unknown): CloudDraftPayload | null {
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== 1) return null;
  const sanitized = sanitizeNewThreadDraft(raw);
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

export function cloneDraftAttachments(
  attachments: readonly NewThreadDraftAttachment[],
): NewThreadDraftAttachment[] {
  return attachments.map((att) => ({
    ...att,
    ...(att.uploaded ? { uploaded: { ...att.uploaded } } : {}),
  }));
}

export function cloneNewThreadDraft(draft: NewThreadDraft): NewThreadDraft {
  return {
    prompt: draft.prompt,
    executorId: draft.executorId,
    workingDir: draft.workingDir,
    modelSelection: draft.modelSelection ? { ...draft.modelSelection } : null,
    ...(draft.permissionMode ? { permissionMode: draft.permissionMode } : {}),
    attachments: cloneDraftAttachments(draft.attachments),
    rev: draft.rev,
    serverRev: draft.serverRev,
    ...(draft.incarnationId ? { incarnationId: draft.incarnationId } : {}),
    ...(draft.mutationId ? { mutationId: draft.mutationId } : {}),
    cleared: draft.cleared,
    updatedAt: draft.updatedAt,
    dirty: draft.dirty,
    ...(draft.pendingClearBlobIds && draft.pendingClearBlobIds.length > 0
      ? { pendingClearBlobIds: [...draft.pendingClearBlobIds] }
      : {}),
  };
}

export function buildNewThreadPutPayload(
  draft: NewThreadDraft,
  attachments: NewThreadDraftAttachment[],
  expectedServerRev: number,
): NewThreadPutPayload {
  return {
    schemaVersion: 1,
    prompt: draft.prompt,
    executorId: draft.executorId,
    workingDir: draft.workingDir,
    modelSelection: draft.modelSelection,
    permissionMode: draft.permissionMode ?? null,
    attachments,
    updatedAt: draft.updatedAt,
    expectedServerRev,
  };
}

export type CloudReconciliationDecision =
  | { action: 'keep'; draft: NewThreadDraft }
  | { action: 'settle'; draft: NewThreadDraft }
  | { action: 'adopt'; draft: NewThreadDraft }
  | { action: 'rebase'; draft: NewThreadDraft };

function makeRebasedDraft(
  local: NewThreadDraft,
  serverRev: number,
  incarnationId: string | undefined,
): NewThreadDraft {
  return {
    ...cloneNewThreadDraft(local),
    serverRev,
    ...(incarnationId ? { incarnationId } : {}),
  };
}

export function computeCloudReconciliation(
  local: NewThreadDraft,
  cloud: CloudDraftPayload,
): CloudReconciliationDecision {
  const localHasContent = hasMeaningfulNewThreadDraft(local);
  const isNewIncarnation = isNewCloudIncarnation(
    local.serverRev,
    local.incarnationId,
    cloud.serverRev,
    cloud.incarnationId,
    true,
  );
  const cloudIsNewerRev = !isNewIncarnation && cloud.serverRev > local.serverRev;
  const cloudNewerOrLocalClean = !local.dirty || cloud.updatedAt >= local.updatedAt;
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
      const tombstoneCoversClear = isNewIncarnation
        ? cloud.updatedAt >= local.updatedAt
        : cloud.serverRev > local.serverRev ||
          (cloud.serverRev === local.serverRev && cloud.updatedAt >= local.updatedAt);
      if (!tombstoneCoversClear) {
        return { action: 'keep', draft: local };
      }
      return {
        action: 'settle',
        draft: {
          ...makeRebasedDraft(local, nextRebasedServerRev, nextIncarnationId),
          dirty: false,
          pendingClearBlobIds: undefined,
        },
      };
    }
    if (
      (cloudIsNewerRev || cloudRecreatedAfterExpiry || (isNewIncarnation && cloudNewerOrLocalClean)) &&
      (!local.dirty || !localHasContent || cloud.updatedAt > local.updatedAt)
    ) {
      return {
        action: 'adopt',
        draft: {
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
        },
      };
    }
    if (local.dirty && localHasContent) {
      return {
        action: 'rebase',
        draft: makeRebasedDraft(local, nextRebasedServerRev, nextIncarnationId),
      };
    }
    return { action: 'keep', draft: local };
  }

  if (
    local.cleared &&
    local.dirty &&
    local.serverRev > 0 &&
    ((!isNewIncarnation && cloud.serverRev === local.serverRev) || cloud.updatedAt < local.updatedAt)
  ) {
    return {
      action: 'rebase',
      draft: makeRebasedDraft(local, nextRebasedServerRev, nextIncarnationId),
    };
  }

  if (
    (cloudIsNewerRev && cloudNewerOrLocalClean) ||
    cloudRecreatedAfterExpiry ||
    (isNewIncarnation && cloudNewerOrLocalClean) ||
    (!localHasContent && !local.cleared && (isNewIncarnation || cloud.serverRev >= local.serverRev))
  ) {
    return {
      action: 'adopt',
      draft: {
        prompt: cloud.prompt,
        executorId: cloud.executorId,
        workingDir: cloud.workingDir,
        modelSelection: cloud.modelSelection ? { ...cloud.modelSelection } : null,
        ...(cloud.permissionMode ? { permissionMode: cloud.permissionMode } : {}),
        attachments: cloneDraftAttachments(cloud.attachments),
        rev: local.rev + 1,
        serverRev: cloud.serverRev,
        ...(cloud.incarnationId ? { incarnationId: cloud.incarnationId } : {}),
        cleared: false,
        updatedAt: cloud.updatedAt,
        dirty: false,
      },
    };
  }

  if (local.dirty && localHasContent) {
    return {
      action: 'rebase',
      draft: makeRebasedDraft(local, nextRebasedServerRev, nextIncarnationId),
    };
  }

  return { action: 'keep', draft: local };
}

export function applyServerAckToDraft(
  current: NewThreadDraft,
  msg: ServerAckChannelMessage,
): { updated: NewThreadDraft; cancelCloudPush: boolean } {
  const isNewInc = isNewCloudIncarnation(
    current.serverRev,
    current.incarnationId,
    msg.serverRev,
    msg.incarnationId,
    true,
  );
  const nextServerRev = isNewInc ? msg.serverRev : Math.max(current.serverRev, msg.serverRev);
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
  return {
    cancelCloudPush: ackCoversCurrent,
    updated: {
      ...current,
      serverRev: nextServerRev,
      ...(nextIncarnationId ? { incarnationId: nextIncarnationId } : {}),
      attachments: nextAttachments,
      dirty: ackCoversCurrent ? false : current.dirty,
      ...(ackCoversCurrent ? { pendingClearBlobIds: undefined } : {}),
    },
  };
}

export function evaluateSiblingDraft(
  current: NewThreadDraft | undefined,
  incoming: NewThreadDraft,
): { action: 'adopt' } | { action: 'bump-server-rev'; updated: NewThreadDraft } | { action: 'ignore' } {
  if (!current) return { action: 'adopt' };
  const isCausallyNewerSiblingClear = incoming.cleared && incoming.rev > current.rev;
  const blockedByNewerLocalEdit =
    !isCausallyNewerSiblingClear && current.dirty && current.updatedAt > incoming.updatedAt;
  const incomingNewer =
    incoming.rev > current.rev ||
    (incoming.rev === current.rev && incoming.updatedAt > current.updatedAt) ||
    (!current.dirty && incoming.serverRev > current.serverRev);
  if (blockedByNewerLocalEdit || !incomingNewer) {
    if (incoming.serverRev > current.serverRev) {
      return { action: 'bump-server-rev', updated: { ...current, serverRev: incoming.serverRev } };
    }
    return { action: 'ignore' };
  }
  return { action: 'adopt' };
}
