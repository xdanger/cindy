import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { threadDraftSync } from '../../draftSync';
import { MAX_ATTACHMENTS, type NaraSerializedAttachment } from '../../attachments';
import { useI18n } from '../../i18n';
import {
  MAX_CONCURRENT_UPLOADS,
  buildHydratedDraftAttachments,
  buildResolvedFileUpdate,
  buildRestoredReadyAttachments,
  buildSyncedReadyAttachments,
  classifyUploadErrorKey,
  prepareIncomingAttachments,
  reconcileExpiredAttachments,
  reconcileInitialExecutorAttachments,
  reconcileProtectedAttachments,
  revokePreviewUrl,
} from './helpers';
import type { ComposerAttachmentItem, HydratableDraftAttachment } from './types';

export function useComposerAttachments({
  executorId,
  scopeKey,
  enabled = true,
  discardOnScopeChange = true,
}: {
  executorId: string;
  scopeKey: string;
  enabled?: boolean;
  discardOnScopeChange?: boolean;
}) {
  const { t } = useI18n();
  const [items, setItems] = useState<ComposerAttachmentItem[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const itemsRef = useRef<ComposerAttachmentItem[]>(items);
  itemsRef.current = items;
  const executorIdRef = useRef(executorId);
  executorIdRef.current = executorId;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const controllersRef = useRef<
    Map<
      string,
      {
        controller: AbortController;
        releaseSlot: () => void;
        upload: Promise<NaraSerializedAttachment>;
      }
    >
  >(new Map());
  const releasedUploadsRef = useRef<Set<string>>(new Set());
  const submittedPathsRef = useRef<Set<string>>(new Set());
  const activeCountRef = useRef(0);
  const queueRef = useRef<string[]>([]);
  const prevScopeKeyRef = useRef(scopeKey);
  const prevExecutorIdRef = useRef(executorId);
  const generationRef = useRef(0);
  const uploadErrorNoticeRef = useRef<string | null>(null);

  const discardIfUnsubmitted = useCallback((uploaded: NaraSerializedAttachment | null) => {
    if (!uploaded) return;
    if (uploaded.pathOrigin === 'desktop-host') return;
    if (submittedPathsRef.current.has(uploaded.path)) return;
    if (threadDraftSync.isAttachmentInFlight(uploaded.path)) return;
    void api.discardUploadedAttachment(uploaded);
  }, []);

  const pumpQueueRef = useRef<() => void>(() => undefined);

  const enqueueUniqueAndPump = (ids: readonly string[]) => {
    for (const id of ids) {
      if (!queueRef.current.includes(id)) queueRef.current.push(id);
    }
    pumpQueueRef.current();
  };

  const cancelQueuedOrActiveUpload = (localId: string) => {
    queueRef.current = queueRef.current.filter((id) => id !== localId);
    const entry = controllersRef.current.get(localId);
    if (entry) {
      entry.controller.abort();
      entry.releaseSlot();
      controllersRef.current.delete(localId);
    }
  };

  const startUploadForItem = useCallback(
    (localId: string) => {
      const currentItem = itemsRef.current.find((item) => item.localId === localId);
      if (!currentItem || currentItem.status !== 'queued') {
        return;
      }
      const targetDeviceId = currentItem.targetDeviceId || executorIdRef.current;
      if (currentItem.file && targetDeviceId && !enabledRef.current) return;
      if (!currentItem.file || !targetDeviceId) {
        setItems((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'error', error: t('composer.attachErrFailed') }
              : item,
          ),
        );
        return;
      }

      const gen = generationRef.current;
      const abortController = new AbortController();
      let slotReleased = false;
      const releaseSlot = () => {
        if (slotReleased) return;
        slotReleased = true;
        activeCountRef.current = Math.max(0, activeCountRef.current - 1);
      };
      activeCountRef.current += 1;

      setItems((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: 'uploading', progress: 0.04, error: null, targetDeviceId }
            : item,
        ),
      );

      const upload = api.uploadAttachment(targetDeviceId, currentItem.file, {
          signal: abortController.signal,
          onProgress: (loaded, total) => {
            if (generationRef.current !== gen || abortController.signal.aborted) return;
            const ratio = total > 0 ? Math.min(0.98, Math.max(0.05, loaded / total)) : 0.5;
            setItems((prev) =>
              prev.map((item) =>
                item.localId === localId && item.status === 'uploading'
                  ? { ...item, progress: ratio }
                  : item,
              ),
            );
          },
        });
      controllersRef.current.set(localId, { controller: abortController, releaseSlot, upload });
      void upload
        .then((uploaded) => {
          if (releasedUploadsRef.current.delete(localId)) return;
          const stillPresent =
            generationRef.current === gen &&
            !abortController.signal.aborted &&
            itemsRef.current.some(
              (item) => item.localId === localId && item.targetDeviceId === targetDeviceId,
            );
          if (!stillPresent) {
            void api.discardUploadedAttachment(uploaded);
            return;
          }
          setItems((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? { ...item, status: 'ready', progress: 1, error: null, uploaded }
                : item,
            ),
          );
        })
        .catch((err) => {
          if (releasedUploadsRef.current.delete(localId)) return;
          if (generationRef.current !== gen || abortController.signal.aborted) return;
          const reasonKey = classifyUploadErrorKey(err);
          const localizedReason = reasonKey ? t(reasonKey) : t('composer.attachErrFailed');
          const visibleNotice = reasonKey
            ? t('composer.attachErrDetail', { name: currentItem.name, reason: localizedReason })
            : t('composer.attachErrNamed', { name: currentItem.name });
          setItems((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? { ...item, status: 'error', progress: 0, error: localizedReason }
                : item,
            ),
          );
          uploadErrorNoticeRef.current = visibleNotice;
          setNotice(visibleNotice);
        })
        .finally(() => {
          if (controllersRef.current.get(localId)?.controller === abortController) {
            controllersRef.current.delete(localId);
          }
          releaseSlot();
          pumpQueueRef.current();
        });
    },
    [t],
  );

  const pumpQueue = useCallback(() => {
    while (activeCountRef.current < MAX_CONCURRENT_UPLOADS && queueRef.current.length > 0) {
      const nextId = queueRef.current.shift()!;
      const exists = itemsRef.current.some(
        (item) => item.localId === nextId && item.status === 'queued',
      );
      if (!exists) continue;
      startUploadForItem(nextId);
    }
  }, [startUploadForItem]);

  pumpQueueRef.current = pumpQueue;

  useEffect(() => {
    if (!enabled) return;
    const queued = itemsRef.current.filter((item) => item.status === 'queued');
    if (queued.length > 0) enqueueUniqueAndPump(queued.map((item) => item.localId));
  }, [enabled]);

  const outgoing = useCallback(():
    | {
        file: File | null;
        uploaded: NaraSerializedAttachment | null;
        upload?: Promise<NaraSerializedAttachment>;
      }[]
    | null => {
    if (itemsRef.current.some((item) => !item.uploaded && !item.file)) return null;
    return itemsRef.current.map((item) => ({
      file: item.file,
      uploaded: item.uploaded,
      upload: controllersRef.current.get(item.localId)?.upload,
    }));
  }, []);

  const releaseUploads = useCallback(() => {
    for (const [localId, entry] of controllersRef.current) {
      releasedUploadsRef.current.add(localId);
      entry.releaseSlot();
    }
    controllersRef.current.clear();
  }, []);

  const abortAllInFlight = () => {
    for (const entry of controllersRef.current.values()) {
      entry.controller.abort();
      entry.releaseSlot();
    }
    controllersRef.current.clear();
  };

  const beginSubmission = useCallback((submitted: readonly NaraSerializedAttachment[]) => {
    const paths: string[] = [];
    for (const item of submitted) {
      if (submittedPathsRef.current.has(item.path)) continue;
      submittedPathsRef.current.add(item.path);
      paths.push(item.path);
    }
    threadDraftSync.retainInFlightAttachments(paths);
  }, []);

  const endSubmission = useCallback(
    (
      submitted: readonly NaraSerializedAttachment[],
      opts: { accepted: boolean; keepProtected?: boolean },
    ) => {
      if (opts.accepted || !opts.keepProtected) {
        const paths: string[] = [];
        for (const item of submitted) {
          if (submittedPathsRef.current.delete(item.path)) paths.push(item.path);
        }
        threadDraftSync.releaseInFlightAttachments(paths);
      }
    },
    [],
  );

  const reuploadProtectedItems = useCallback(() => {
    const protectedSet = submittedPathsRef.current;
    if (protectedSet.size === 0) return;
    const activeExec = executorIdRef.current;
    const result = reconcileProtectedAttachments(itemsRef.current, protectedSet, activeExec, t);
    if (!result.changed) return;
    itemsRef.current = result.items;
    setItems(result.items);
    if (activeExec && enabledRef.current) {
      enqueueUniqueAndPump(result.toQueue);
    }
  }, [t]);

  const clearAll = useCallback(
    (opts: { discardRemote?: boolean } = {}) => {
      const discardRemote = opts.discardRemote !== false;
      generationRef.current += 1;
      queueRef.current = [];
      abortAllInFlight();
      const prevItems = itemsRef.current;
      itemsRef.current = [];
      for (const item of prevItems) {
        revokePreviewUrl(item.previewUrl);
        if (discardRemote) {
          discardIfUnsubmitted(item.uploaded);
        }
      }
      setItems([]);
      uploadErrorNoticeRef.current = null;
      setNotice(null);
    },
    [discardIfUnsubmitted],
  );

  useEffect(() => {
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    const prevExec = prevExecutorIdRef.current;
    prevScopeKeyRef.current = scopeKey;
    prevExecutorIdRef.current = executorId;

    if (scopeChanged) {
      clearAll({ discardRemote: discardOnScopeChange });
      return;
    }

    if (prevExec === executorId) return;
    const current = itemsRef.current;
    if (current.length === 0) return;

    if (!prevExec) {
      if (!executorId) return;
      const result = reconcileInitialExecutorAttachments(
        current,
        executorId,
        controllersRef.current,
        t,
      );
      if (result.changed) {
        itemsRef.current = result.items;
        setItems(result.items);
      }
      if (result.toQueue.length > 0 && enabledRef.current) {
        enqueueUniqueAndPump(result.toQueue);
      }
      return;
    }

    generationRef.current += 1;
    queueRef.current = [];
    abortAllInFlight();

    const reQueued: ComposerAttachmentItem[] = current.map((item) => {
      if (item.status === 'ready' && item.uploaded && item.targetDeviceId === executorId) {
        return item;
      }
      discardIfUnsubmitted(item.uploaded);
      if (!item.file && item.status === 'uploading') {
        return { ...item, targetDeviceId: executorId };
      }
      return {
        ...item,
        status: executorId && item.file ? 'queued' : 'error',
        progress: 0,
        error: executorId && item.file ? null : t('composer.attachErrFailed'),
        uploaded: null,
        targetDeviceId: executorId,
      };
    });
    itemsRef.current = reQueued;
    setItems(reQueued);
    uploadErrorNoticeRef.current = null;
    setNotice(null);
    if (executorId && enabledRef.current) {
      queueRef.current = reQueued
        .filter((item) => item.status === 'queued')
        .map((item) => item.localId);
      pumpQueueRef.current();
    }
  }, [scopeKey, executorId, t, clearAll, discardIfUnsubmitted]);

  useEffect(() => {
    if (items.some((item) => item.status === 'error')) return;
    const tracked = uploadErrorNoticeRef.current;
    if (!tracked) return;
    uploadErrorNoticeRef.current = null;
    setNotice((curr) => (curr === tracked ? null : curr));
  }, [items]);

  const discardOnScopeChangeRef = useRef(discardOnScopeChange);
  discardOnScopeChangeRef.current = discardOnScopeChange;
  useEffect(() => {
    return () => {
      generationRef.current += 1;
      queueRef.current = [];
      abortAllInFlight();
      const prevItems = itemsRef.current;
      itemsRef.current = [];
      for (const item of prevItems) {
        revokePreviewUrl(item.previewUrl);
        if (discardOnScopeChangeRef.current) {
          discardIfUnsubmitted(item.uploaded);
        }
      }
      if (submittedPathsRef.current.size > 0) {
        threadDraftSync.releaseInFlightAttachments([...submittedPathsRef.current]);
        submittedPathsRef.current.clear();
      }
    };
  }, [discardIfUnsubmitted]);

  const addFiles = useCallback(
    (incoming: Iterable<File> | FileList | null) => {
      if (!incoming || !executorIdRef.current) return;
      const list = Array.from(incoming);
      if (list.length === 0) return;

      const { accepted, nextNotice } = prepareIncomingAttachments(
        list,
        itemsRef.current.length,
        executorIdRef.current,
        t,
      );

      setNotice(nextNotice);
      if (accepted.length === 0) return;

      const nextItems = [...itemsRef.current, ...accepted];
      itemsRef.current = nextItems;
      setItems(nextItems);
      queueRef.current.push(...accepted.map((item) => item.localId));
      pumpQueue();
    },
    [pumpQueue, t],
  );

  const hasRoomFor = useCallback(
    (fileCount: number) => {
      const fits = fileCount === 0 || itemsRef.current.length + fileCount <= MAX_ATTACHMENTS;
      if (!fits) setNotice(t('composer.attachErrLimit', { max: MAX_ATTACHMENTS }));
      return fits;
    },
    [t],
  );

  const removeItem = useCallback(
    (localId: string) => {
      const target = itemsRef.current.find((item) => item.localId === localId);
      cancelQueuedOrActiveUpload(localId);
      if (target) {
        revokePreviewUrl(target.previewUrl);
        discardIfUnsubmitted(target.uploaded);
      }
      const next = itemsRef.current.filter((item) => item.localId !== localId);
      itemsRef.current = next;
      setItems(next);
      if (next.length < MAX_ATTACHMENTS) {
        setNotice(null);
      }
      pumpQueueRef.current();
    },
    [discardIfUnsubmitted],
  );

  const retryItem = useCallback(
    (localId: string) => {
      const target = itemsRef.current.find((item) => item.localId === localId);
      if (!target || target.status !== 'error') return;
      const updated = itemsRef.current.map((item) =>
        item.localId === localId
          ? {
              ...item,
              status: 'queued' as const,
              progress: 0,
              error: null,
              targetDeviceId: executorIdRef.current,
            }
          : item,
      );
      itemsRef.current = updated;
      setItems(updated);
      uploadErrorNoticeRef.current = null;
      setNotice(null);
      queueRef.current.push(localId);
      pumpQueue();
    },
    [pumpQueue],
  );

  const restoreReadyAttachments = useCallback(
    (
      entries: readonly { file: File | null; uploaded: NaraSerializedAttachment }[],
      targetDeviceId: string,
      opts?: { reupload?: boolean },
    ) => {
      clearAll({ discardRemote: false });
      if (entries.length === 0) return;
      const shouldReupload = Boolean(opts?.reupload);
      const restored = buildRestoredReadyAttachments(entries, targetDeviceId, shouldReupload, t);
      itemsRef.current = restored;
      setItems(restored);
      if (shouldReupload && targetDeviceId && enabledRef.current) {
        const toQueue = restored
          .filter((item) => item.status === 'queued')
          .map((item) => item.localId);
        if (toQueue.length > 0) {
          queueRef.current = toQueue;
          pumpQueueRef.current();
        }
      }
    },
    [clearAll, t],
  );

  const syncReadyAttachments = useCallback(
    (incomingReady: readonly NaraSerializedAttachment[], targetDeviceId: string) => {
      const result = buildSyncedReadyAttachments(itemsRef.current, incomingReady, targetDeviceId);
      if (!result) return;
      for (const previewUrl of result.removedPreviewUrls) {
        revokePreviewUrl(previewUrl);
      }
      itemsRef.current = result.merged;
      setItems(result.merged);
    },
    [],
  );

  const hydrateDraftAttachments = useCallback(
    (entries: readonly HydratableDraftAttachment[], targetDeviceId: string) => {
      const current = itemsRef.current;
      const existingById = new Map(current.map((item) => [item.localId, item]));
      const incomingIds = new Set(entries.map((entry) => entry.blobId));

      for (const item of current) {
        if (!incomingIds.has(item.localId)) {
          cancelQueuedOrActiveUpload(item.localId);
          revokePreviewUrl(item.previewUrl);
        }
      }

      const { nextItems, toQueue } = buildHydratedDraftAttachments(
        entries,
        existingById,
        controllersRef.current,
        targetDeviceId,
        t,
      );

      itemsRef.current = nextItems;
      setItems(nextItems);
      if (toQueue.length > 0 && targetDeviceId && enabledRef.current) {
        enqueueUniqueAndPump(toQueue);
      }
    },
    [t],
  );

  const attachResolvedFile = useCallback(
    (localId: string, file: File | null, targetDeviceId: string) => {
      const activeExec = targetDeviceId || executorIdRef.current;
      const result = buildResolvedFileUpdate(
        itemsRef.current,
        localId,
        file,
        activeExec,
        controllersRef.current,
        t,
      );
      if (!result) return;

      itemsRef.current = result.updated;
      setItems(result.updated);

      if (result.needsUpload && activeExec && enabledRef.current) {
        enqueueUniqueAndPump([localId]);
      }
    },
    [t],
  );

  const markDownloading = useCallback((localId: string) => {
    const updated = itemsRef.current.map((item) =>
      item.localId === localId
        ? {
            ...item,
            status: 'uploading' as const,
            progress: 0.08,
            error: null,
          }
        : item,
    );
    itemsRef.current = updated;
    setItems(updated);
    uploadErrorNoticeRef.current = null;
    setNotice(null);
  }, []);

  const revalidateExpiredAttachments = useCallback(
    (isExpired: (localId: string, uploaded: NaraSerializedAttachment) => boolean): boolean => {
      const activeExec = executorIdRef.current;
      const result = reconcileExpiredAttachments(itemsRef.current, activeExec, isExpired, t);
      if (!result.changed) return false;
      itemsRef.current = result.items;
      setItems(result.items);
      if (result.toQueue.length > 0 && activeExec && enabledRef.current) {
        enqueueUniqueAndPump(result.toQueue);
      }
      return true;
    },
    [t],
  );

  const hasUploading = items.some(
    (item) => item.status === 'queued' || item.status === 'uploading',
  );
  const hasFailed = items.some((item) => item.status === 'error');
  const sendable = items.every((item) => item.uploaded !== null || item.file !== null);
  const readyAttachments: NaraSerializedAttachment[] = items
    .map((item) => item.uploaded)
    .filter((att): att is NaraSerializedAttachment => att !== null);

  return {
    items,
    count: items.length,
    notice,
    clearNotice: () => {
      uploadErrorNoticeRef.current = null;
      setNotice(null);
    },
    hasUploading,
    hasFailed,
    sendable,
    outgoing,
    releaseUploads,
    hasNonReadyItems: () => itemsRef.current.some((entry) => entry.status !== 'ready'),
    readyAttachments,
    addFiles,
    hasRoomFor,
    removeItem,
    retryItem,
    beginSubmission,
    endSubmission,
    reuploadProtectedItems,
    restoreReadyAttachments,
    syncReadyAttachments,
    hydrateDraftAttachments,
    attachResolvedFile,
    markDownloading,
    revalidateExpiredAttachments,
    clearAll,
  };
}
