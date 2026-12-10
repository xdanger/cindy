import { makeDraftBlobId } from '../../newThreadDraftStore';
import {
  MAX_ATTACHMENTS,
  OSS_ATTACHMENT_MAX_BYTES,
  categorizeAttachment,
  sanitizeAttachmentFilename,
  type NaraAttachmentCategory,
  type NaraSerializedAttachment,
} from '../../attachments';
import { isTransientAgentNetMediaError } from '../../desktopMedia';
import type { I18nContextValue, MessageKey } from '../../i18n';
import type { ComposerAttachmentItem, HydratableDraftAttachment } from './types';

export const MAX_CONCURRENT_UPLOADS = 2;

type TranslateFn = I18nContextValue['t'];

export function classifyUploadErrorKey(error: unknown): MessageKey | null {
  const errObj =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : null;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const msg = typeof errObj?.message === 'string' ? errObj.message : '';
  if (code === 'MEDIA_QUOTA' || msg === 'MEDIA_QUOTA') {
    return 'composer.attachErrQuota';
  }
  if (
    code === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE' ||
    msg === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE'
  ) {
    return 'composer.attachErrPeerUnavailable';
  }
  if (isTransientAgentNetMediaError(error)) {
    return 'composer.attachErrNetwork';
  }
  return null;
}

export function makeLocalAttachmentId(): string {
  return makeDraftBlobId();
}

export function createImagePreviewUrl(
  file: File | null,
  category: NaraAttachmentCategory,
): string | null {
  if (
    file &&
    category === 'image' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    return URL.createObjectURL(file);
  }
  return null;
}

export function revokePreviewUrl(url: string | null): void {
  if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

export function extractClipboardFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];
  const files: File[] = [];
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (!item || item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) files.push(file);
    }
  }
  if (files.length === 0 && dataTransfer.files && dataTransfer.files.length > 0) {
    for (let i = 0; i < dataTransfer.files.length; i += 1) {
      const file = dataTransfer.files[i];
      if (file) files.push(file);
    }
  }
  return files;
}

export function reconcileProtectedAttachments(
  current: readonly ComposerAttachmentItem[],
  protectedSet: ReadonlySet<string>,
  activeExec: string,
  t: TranslateFn,
): { items: ComposerAttachmentItem[]; toQueue: string[]; changed: boolean } {
  const toQueue: string[] = [];
  let changed = false;
  const items = current.map((item) => {
    if (
      item.status === 'ready' &&
      item.uploaded &&
      item.file &&
      protectedSet.has(item.uploaded.path)
    ) {
      changed = true;
      toQueue.push(item.localId);
      return {
        ...item,
        status: activeExec ? ('queued' as const) : ('error' as const),
        progress: 0,
        error: activeExec ? null : t('composer.attachErrFailed'),
        uploaded: null,
        targetDeviceId: activeExec,
      };
    }
    return item;
  });
  return { items, toQueue, changed };
}

export function reconcileInitialExecutorAttachments(
  current: readonly ComposerAttachmentItem[],
  executorId: string,
  activeControllers: ReadonlyMap<string, unknown>,
  t: TranslateFn,
): { items: ComposerAttachmentItem[]; toQueue: string[]; changed: boolean } {
  let changed = false;
  const toQueue: string[] = [];
  const items: ComposerAttachmentItem[] = current.map((item) => {
    if (
      item.status === 'ready' &&
      item.uploaded &&
      (!item.targetDeviceId || item.targetDeviceId === executorId)
    ) {
      if (item.targetDeviceId !== executorId) {
        changed = true;
        return { ...item, targetDeviceId: executorId };
      }
      return item;
    }
    if (item.status === 'uploading' && !activeControllers.has(item.localId)) {
      changed = true;
      return { ...item, targetDeviceId: executorId };
    }
    if (item.file) {
      changed = true;
      toQueue.push(item.localId);
      return {
        ...item,
        status: 'queued',
        progress: 0,
        error: null,
        uploaded: null,
        targetDeviceId: executorId,
      };
    }
    if (item.status === 'ready' && item.uploaded && item.targetDeviceId !== executorId) {
      changed = true;
      return {
        ...item,
        status: 'error',
        progress: 0,
        error: t('composer.attachErrFailed'),
        uploaded: null,
        targetDeviceId: executorId,
      };
    }
    return item;
  });
  return { items, toQueue, changed };
}

export function prepareIncomingAttachments(
  list: readonly File[],
  currentCount: number,
  targetDeviceId: string,
  t: TranslateFn,
): { accepted: ComposerAttachmentItem[]; nextNotice: string | null } {
  let remainingSlots = MAX_ATTACHMENTS - currentCount;
  const accepted: ComposerAttachmentItem[] = [];
  let nextNotice: string | null = null;

  for (const file of list) {
    const displayName = sanitizeAttachmentFilename(file.name, file.type || undefined);
    if (!Number.isSafeInteger(file.size) || file.size <= 0) {
      nextNotice = t('composer.attachErrEmpty', { name: displayName });
      continue;
    }
    if (file.size > OSS_ATTACHMENT_MAX_BYTES) {
      nextNotice = t('composer.attachErrTooLarge', { name: displayName });
      continue;
    }
    if (remainingSlots <= 0) {
      nextNotice = t('composer.attachErrLimit', { max: MAX_ATTACHMENTS });
      break;
    }
    remainingSlots -= 1;
    const category = categorizeAttachment(displayName, file.type || undefined);
    const previewUrl = createImagePreviewUrl(file, category);
    accepted.push({
      localId: makeLocalAttachmentId(),
      file,
      name: displayName,
      size: file.size,
      category,
      previewUrl,
      status: 'queued',
      progress: 0,
      error: null,
      uploaded: null,
      targetDeviceId,
    });
  }

  return { accepted, nextNotice };
}

export function buildRestoredReadyAttachments(
  entries: readonly { file: File | null; uploaded: NaraSerializedAttachment }[],
  targetDeviceId: string,
  shouldReupload: boolean,
  t: TranslateFn,
): ComposerAttachmentItem[] {
  return entries.slice(0, MAX_ATTACHMENTS).map(({ file, uploaded }) => {
    const fallbackName = file
      ? sanitizeAttachmentFilename(file.name, file.type || undefined)
      : 'file';
    const displayName = uploaded.name || uploaded.originalName || fallbackName;
    const category =
      uploaded.category ??
      categorizeAttachment(displayName, uploaded.mimeType || file?.type || undefined);
    const previewUrl = createImagePreviewUrl(file, category);
    const needsReupload = shouldReupload && file !== null;
    return {
      localId: makeLocalAttachmentId(),
      file,
      name: displayName,
      size: uploaded.size || file?.size || 0,
      category,
      previewUrl,
      status: needsReupload ? (targetDeviceId ? 'queued' : 'error') : 'ready',
      progress: needsReupload ? 0 : 1,
      error: needsReupload && !targetDeviceId ? t('composer.attachErrFailed') : null,
      uploaded: needsReupload ? null : uploaded,
      targetDeviceId,
    };
  });
}

export function buildSyncedReadyAttachments(
  current: readonly ComposerAttachmentItem[],
  incomingReady: readonly NaraSerializedAttachment[],
  targetDeviceId: string,
): { merged: ComposerAttachmentItem[]; removedPreviewUrls: (string | null)[] } | null {
  const inFlightOrError = current.filter((item) => item.status !== 'ready');
  const existingReadyByPath = new Map<string, ComposerAttachmentItem>();
  for (const item of current) {
    if (item.status === 'ready' && item.uploaded?.path) {
      existingReadyByPath.set(item.uploaded.path, item);
    }
  }

  const incomingPaths = new Set(incomingReady.map((a) => a.path));
  const sameReady =
    existingReadyByPath.size === incomingReady.length &&
    incomingReady.every((a) => existingReadyByPath.has(a.path));
  if (sameReady) return null;

  const removedPreviewUrls: (string | null)[] = [];
  for (const [path, item] of existingReadyByPath.entries()) {
    if (!incomingPaths.has(path)) {
      removedPreviewUrls.push(item.previewUrl);
    }
  }

  const nextReady: ComposerAttachmentItem[] = incomingReady
    .slice(0, MAX_ATTACHMENTS)
    .map((uploaded) => {
      const existing = existingReadyByPath.get(uploaded.path);
      if (existing) {
        return { ...existing, uploaded, targetDeviceId };
      }
      const displayName = uploaded.name || uploaded.originalName || 'file';
      const category =
        uploaded.category ?? categorizeAttachment(displayName, uploaded.mimeType || undefined);
      return {
        localId: makeLocalAttachmentId(),
        file: null,
        name: displayName,
        size: uploaded.size || 0,
        category,
        previewUrl: null,
        status: 'ready',
        progress: 1,
        error: null,
        uploaded,
        targetDeviceId,
      };
    });

  return {
    merged: [...nextReady, ...inFlightOrError].slice(0, MAX_ATTACHMENTS),
    removedPreviewUrls,
  };
}

export function buildHydratedDraftAttachments(
  entries: readonly HydratableDraftAttachment[],
  existingById: ReadonlyMap<string, ComposerAttachmentItem>,
  activeControllers: ReadonlyMap<string, unknown>,
  targetDeviceId: string,
  t: TranslateFn,
): { nextItems: ComposerAttachmentItem[]; toQueue: string[] } {
  const toQueue: string[] = [];
  const nextItems: ComposerAttachmentItem[] = entries.slice(0, MAX_ATTACHMENTS).map((entry) => {
    const existing = existingById.get(entry.blobId);
    const file = existing?.file ?? entry.file;
    const previewUrl = existing?.previewUrl ?? createImagePreviewUrl(file, entry.category);

    if (existing) {
      if (activeControllers.has(existing.localId)) {
        return { ...existing, file, previewUrl };
      }
      if (entry.uploaded && !entry.needsUpload) {
        return {
          ...existing,
          file,
          previewUrl,
          status: 'ready',
          progress: 1,
          error: null,
          uploaded: entry.uploaded,
          targetDeviceId:
            entry.uploadedTargetDeviceId || targetDeviceId || existing.targetDeviceId,
        };
      }
      if (
        existing.status === 'ready' &&
        existing.uploaded &&
        (!entry.staleUploadedPath || existing.uploaded.path !== entry.staleUploadedPath) &&
        (!targetDeviceId || existing.targetDeviceId === targetDeviceId)
      ) {
        return { ...existing, file, previewUrl };
      }
    }

    if (entry.uploaded && !entry.needsUpload) {
      return {
        localId: entry.blobId,
        file,
        name: entry.name,
        size: entry.size,
        category: entry.category,
        previewUrl,
        status: 'ready',
        progress: 1,
        error: null,
        uploaded: entry.uploaded,
        targetDeviceId: entry.uploadedTargetDeviceId || targetDeviceId,
      };
    }

    if (file) {
      if (targetDeviceId) {
        toQueue.push(entry.blobId);
      }
      return {
        localId: entry.blobId,
        file,
        name: entry.name,
        size: entry.size,
        category: entry.category,
        previewUrl,
        status: 'queued',
        progress: 0,
        error: null,
        uploaded: null,
        targetDeviceId,
      };
    }

    if (entry.loadingRemoteBlob) {
      return {
        localId: entry.blobId,
        file: null,
        name: entry.name,
        size: entry.size,
        category: entry.category,
        previewUrl,
        status: 'uploading',
        progress: 0.08,
        error: null,
        uploaded: null,
        targetDeviceId,
      };
    }

    return {
      localId: entry.blobId,
      file: null,
      name: entry.name,
      size: entry.size,
      category: entry.category,
      previewUrl,
      status: 'error',
      progress: 0,
      error: t('composer.attachErrFailed'),
      uploaded: null,
      targetDeviceId,
    };
  });

  return { nextItems, toQueue };
}

export function buildResolvedFileUpdate(
  current: readonly ComposerAttachmentItem[],
  localId: string,
  file: File | null,
  activeExec: string,
  activeControllers: ReadonlyMap<string, unknown>,
  t: TranslateFn,
): { updated: ComposerAttachmentItem[]; needsUpload: boolean } | null {
  const idx = current.findIndex((item) => item.localId === localId);
  if (idx < 0) return null;
  const item = current[idx]!;

  if (!file) {
    if (!item.uploaded && item.status === 'uploading' && !activeControllers.has(localId)) {
      const updated = current.map((entry) =>
        entry.localId === localId
          ? {
              ...entry,
              status: 'error' as const,
              progress: 0,
              error: t('composer.attachErrFailed'),
            }
          : entry,
      );
      return { updated, needsUpload: false };
    }
    return null;
  }

  const previewUrl = item.previewUrl ?? createImagePreviewUrl(file, item.category);
  const needsUpload =
    !activeControllers.has(localId) &&
    (!item.uploaded ||
      (Boolean(activeExec) && Boolean(item.targetDeviceId) && item.targetDeviceId !== activeExec));

  const nextItem: ComposerAttachmentItem = needsUpload
    ? {
        ...item,
        file,
        previewUrl,
        status: 'queued',
        progress: 0,
        error: null,
        uploaded: null,
        targetDeviceId: activeExec,
      }
    : {
        ...item,
        file,
        previewUrl,
      };

  return {
    updated: current.map((entry) => (entry.localId === localId ? nextItem : entry)),
    needsUpload,
  };
}

export function reconcileExpiredAttachments(
  current: readonly ComposerAttachmentItem[],
  activeExec: string,
  isExpired: (localId: string, uploaded: NaraSerializedAttachment) => boolean,
  t: TranslateFn,
): { items: ComposerAttachmentItem[]; toQueue: string[]; changed: boolean } {
  const toQueue: string[] = [];
  let changed = false;
  const items = current.map((item) => {
    if (item.status !== 'ready' || !item.uploaded) return item;
    if (!isExpired(item.localId, item.uploaded)) return item;
    changed = true;
    if (item.file) {
      if (activeExec) toQueue.push(item.localId);
      return {
        ...item,
        status: 'queued' as const,
        progress: 0,
        error: null,
        uploaded: null,
        targetDeviceId: activeExec,
      };
    }
    return {
      ...item,
      status: 'error' as const,
      progress: 0,
      error: t('composer.attachErrFailed'),
      uploaded: null,
    };
  });
  return { items, toQueue, changed };
}
