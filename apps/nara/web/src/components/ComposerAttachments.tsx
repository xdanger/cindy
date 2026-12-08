import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  AlertCircle,
  Check,
  Download,
  ExternalLink,
  File as FileIcon,
  FileCode,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Loader2,
  RotateCw,
  X,
} from 'lucide-react';
import { api } from '../api';
import { threadDraftSync } from '../draftSync';
import { makeDraftBlobId } from '../newThreadDraftStore';
import {
  MAX_ATTACHMENTS,
  OSS_ATTACHMENT_MAX_BYTES,
  categorizeAttachment,
  formatAttachmentBytes,
  isFetchableDesktopMediaUrl,
  sanitizeAttachmentFilename,
  type NaraAttachmentCategory,
  type NaraSerializedAttachment,
} from '../attachments';
import {
  applyBrowserDownloadSizeCap,
  downloadDesktopMedia,
  downloadResolvedUrl,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from '../desktopMedia';
import { useI18n, type MessageKey } from '../i18n';
import {
  mediaSizeKey,
  mediaStripScrollTarget,
  mediaTileHeight,
  recallMediaSize,
  rememberMediaSize,
  resolveMediaTileGeometry,
} from '../messageMedia';
import {
  formatMediaUploadError,
  isTransientAgentNetMediaError,
  sentMediaPreviewCache,
} from '../net/browserMedia';
import type { TranscriptUserFile, TranscriptUserImage } from '../transcriptModel';
import { useHorizontalScrollStrip } from '../useHorizontalScrollStrip';
import {
  DesktopFileDownloadButton,
  useRemoteDesktopImage,
  type LightboxImageTarget,
} from './DesktopMediaViews';

export type { LightboxImageTarget };

const MAX_CONCURRENT_UPLOADS = 2;

export type ComposerAttachmentStatus = 'queued' | 'uploading' | 'ready' | 'error';

export interface ComposerAttachmentItem {
  localId: string;
  file: File | null;
  name: string;
  size: number;
  category: NaraAttachmentCategory;
  previewUrl: string | null;
  status: ComposerAttachmentStatus;
  progress: number;
  error: string | null;
  uploaded: NaraSerializedAttachment | null;
  targetDeviceId: string;
}

export interface HydratableDraftAttachment {
  blobId: string;
  name: string;
  size: number;
  mimeType: string;
  category: NaraAttachmentCategory;
  file: File | null;
  uploaded: NaraSerializedAttachment | null;
  uploadedTargetDeviceId?: string;
  staleUploadedPath?: string;
  needsUpload: boolean;
  loadingRemoteBlob?: boolean;
}

function classifyUploadErrorKey(error: unknown): MessageKey | null {
  const errObj = typeof error === 'object' && error !== null ? (error as { code?: unknown; message?: unknown }) : null;
  const code = typeof errObj?.code === 'string' ? errObj.code : '';
  const msg = typeof errObj?.message === 'string' ? errObj.message : '';
  if (code === 'MEDIA_QUOTA' || msg === 'MEDIA_QUOTA') {
    return 'composer.attachErrQuota';
  }
  if (code === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE' || msg === 'AGENT_NET_MEDIA_PEER_UNAVAILABLE') {
    return 'composer.attachErrPeerUnavailable';
  }
  if (isTransientAgentNetMediaError(error)) {
    return 'composer.attachErrNetwork';
  }
  return null;
}

function makeLocalAttachmentId(): string {
  return makeDraftBlobId();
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

export function hasDraggedFiles(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;
  if (dataTransfer.types) {
    for (let i = 0; i < dataTransfer.types.length; i += 1) {
      if (dataTransfer.types[i] === 'Files') return true;
    }
  }
  return Boolean(dataTransfer.files && dataTransfer.files.length > 0);
}

function AttachmentCategoryIcon({
  category,
  size = 14,
}: {
  category: NaraAttachmentCategory;
  size?: number;
}) {
  switch (category) {
    case 'image':
      return <ImageIcon size={size} />;
    case 'pdf':
      return <FileText size={size} />;
    case 'office':
      return <FileSpreadsheet size={size} />;
    case 'text':
      return <FileCode size={size} />;
    default:
      return <FileIcon size={size} />;
  }
}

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

  const controllersRef = useRef<Map<string, { controller: AbortController; releaseSlot: () => void }>>(
    new Map(),
  );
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

  const revokePreview = (url: string | null) => {
    if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  };

  const pumpQueueRef = useRef<() => void>(() => undefined);

  const startUploadForItem = useCallback((localId: string) => {
    const currentItem = itemsRef.current.find((item) => item.localId === localId);
    if (!currentItem || currentItem.status !== 'queued') {
      return;
    }
    const targetDeviceId = currentItem.targetDeviceId || executorIdRef.current;
    if (!currentItem.file || !targetDeviceId || !enabledRef.current) {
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
    controllersRef.current.set(localId, { controller: abortController, releaseSlot });
    activeCountRef.current += 1;

    setItems((prev) =>
      prev.map((item) =>
        item.localId === localId
          ? { ...item, status: 'uploading', progress: 0.04, error: null, targetDeviceId }
          : item,
      ),
    );

    void api
      .uploadAttachment(targetDeviceId, currentItem.file, {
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
      })
      .then((uploaded) => {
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
        if (generationRef.current !== gen || abortController.signal.aborted) return;
        const rawDiag = formatMediaUploadError(err, t('composer.attachErrFailed'));
        const reasonKey = classifyUploadErrorKey(err);
        const visibleNotice = reasonKey
          ? t('composer.attachErrDetail', { name: currentItem.name, reason: t(reasonKey) })
          : t('composer.attachErrNamed', { name: currentItem.name });
        setItems((prev) =>
          prev.map((item) =>
            item.localId === localId ? { ...item, status: 'error', progress: 0, error: rawDiag } : item,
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
  }, [t]);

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
      submittedPathsRef.current.add(item.path);
      paths.push(item.path);
    }
    threadDraftSync.retainInFlightAttachments(paths);
  }, []);

  const endSubmission = useCallback(
    (submitted: readonly NaraSerializedAttachment[], opts: { accepted: boolean; keepProtected?: boolean }) => {
      if (opts.accepted || !opts.keepProtected) {
        const paths: string[] = [];
        for (const item of submitted) {
          submittedPathsRef.current.delete(item.path);
          paths.push(item.path);
        }
        threadDraftSync.releaseInFlightAttachments(paths);
      }
    },
    [],
  );

  /**
   * Re-uploads retained ready items whose remote objects belonged to an uncertain submission
   * (so Desktop may already have accepted and deleted them) before sending an edited draft
   * under a fresh clientId. Leaves the old remote objects untouched.
   */
  const reuploadProtectedItems = useCallback(() => {
    const protectedSet = submittedPathsRef.current;
    if (protectedSet.size === 0) return;
    const current = itemsRef.current;
    const idsToQueue: string[] = [];
    let changed = false;
    const next = current.map((item) => {
      if (item.status === 'ready' && item.uploaded && item.file && protectedSet.has(item.uploaded.path)) {
        changed = true;
        idsToQueue.push(item.localId);
        return {
          ...item,
          status: executorIdRef.current ? ('queued' as const) : ('error' as const),
          progress: 0,
          error: executorIdRef.current ? null : t('composer.attachErrFailed'),
          uploaded: null,
          targetDeviceId: executorIdRef.current,
        };
      }
      return item;
    });
    if (!changed) return;
    itemsRef.current = next;
    setItems(next);
    if (executorIdRef.current && enabledRef.current) {
      for (const id of idsToQueue) {
        if (!queueRef.current.includes(id)) queueRef.current.push(id);
      }
      pumpQueueRef.current();
    }
  }, [t]);

  const clearAll = useCallback(
    (opts: { discardRemote?: boolean } = {}) => {
      const discardRemote = opts.discardRemote !== false;
      generationRef.current += 1;
      queueRef.current = [];
      abortAllInFlight();
      const prevItems = itemsRef.current;
      // Clear ref synchronously so no same-commit effect can observe stale draft items.
      itemsRef.current = [];
      for (const item of prevItems) {
        revokePreview(item.previewUrl);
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

  // Reconcile scope resets (switching threads / closing modal) and same-scope executor switches
  // in a single effect so a direct switch across threads on different Runners can never copy
  // the previous thread's draft attachments into the new thread.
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

    // When executorId transitions from empty -> online Runner (e.g. restored draft waiting for runners
    // to load), preserve already-ready attachments targeting this Runner and upload queued ones.
    if (!prevExec) {
      if (!executorId) return;
      let changed = false;
      const toQueue: string[] = [];
      const updated: ComposerAttachmentItem[] = current.map((item) => {
        if (item.status === 'ready' && item.uploaded && (!item.targetDeviceId || item.targetDeviceId === executorId)) {
          if (item.targetDeviceId !== executorId) {
            changed = true;
            return { ...item, targetDeviceId: executorId };
          }
          return item;
        }
        if (item.status === 'uploading' && !controllersRef.current.has(item.localId)) {
          // Waiting for remote cloud blob download to finish; attachResolvedFile will enqueue.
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
      if (changed) {
        itemsRef.current = updated;
        setItems(updated);
      }
      if (toQueue.length > 0 && enabledRef.current) {
        for (const id of toQueue) {
          if (!queueRef.current.includes(id)) queueRef.current.push(id);
        }
        pumpQueueRef.current();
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

  // Clear the upload-error banner automatically once every failed attachment has been retried or removed.
  useEffect(() => {
    if (items.some((item) => item.status === 'error')) return;
    const tracked = uploadErrorNoticeRef.current;
    if (!tracked) return;
    uploadErrorNoticeRef.current = null;
    setNotice((curr) => (curr === tracked ? null : curr));
  }, [items]);

  // Cleanup on unmount (never deletes attachments currently in flight to the Runner)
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
        revokePreview(item.previewUrl);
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
      if (!incoming || !enabledRef.current || !executorIdRef.current) return;
      const list = Array.from(incoming);
      if (list.length === 0) return;

      const currentCount = itemsRef.current.length;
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
        const previewUrl =
          category === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : null;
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
          targetDeviceId: executorIdRef.current,
        });
      }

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

  const removeItem = useCallback((localId: string) => {
    const target = itemsRef.current.find((item) => item.localId === localId);
    queueRef.current = queueRef.current.filter((id) => id !== localId);
    const entry = controllersRef.current.get(localId);
    if (entry) {
      entry.controller.abort();
      entry.releaseSlot();
      controllersRef.current.delete(localId);
    }
    if (target) {
      revokePreview(target.previewUrl);
      discardIfUnsubmitted(target.uploaded);
    }
    const next = itemsRef.current.filter((item) => item.localId !== localId);
    itemsRef.current = next;
    setItems(next);
    if (next.length < MAX_ATTACHMENTS) {
      setNotice(null);
    }
    pumpQueueRef.current();
  }, []);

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
      const restored: ComposerAttachmentItem[] = entries.slice(0, MAX_ATTACHMENTS).map(({ file, uploaded }) => {
        const fallbackName = file ? sanitizeAttachmentFilename(file.name, file.type || undefined) : 'file';
        const displayName = uploaded.name || uploaded.originalName || fallbackName;
        const category = uploaded.category ?? categorizeAttachment(displayName, uploaded.mimeType || file?.type || undefined);
        const previewUrl =
          file && category === 'image' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : null;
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
      itemsRef.current = restored;
      setItems(restored);
      if (shouldReupload && targetDeviceId && enabledRef.current) {
        const toQueue = restored.filter((item) => item.status === 'queued').map((item) => item.localId);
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
      const current = itemsRef.current;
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
      if (sameReady) return;

      for (const [path, item] of existingReadyByPath.entries()) {
        if (!incomingPaths.has(path)) {
          revokePreview(item.previewUrl);
        }
      }

      const nextReady: ComposerAttachmentItem[] = incomingReady.slice(0, MAX_ATTACHMENTS).map((uploaded) => {
        const existing = existingReadyByPath.get(uploaded.path);
        if (existing) {
          return { ...existing, uploaded, targetDeviceId };
        }
        const displayName = uploaded.name || uploaded.originalName || 'file';
        const category = uploaded.category ?? categorizeAttachment(displayName, uploaded.mimeType || undefined);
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

      const merged = [...nextReady, ...inFlightOrError].slice(0, MAX_ATTACHMENTS);
      itemsRef.current = merged;
      setItems(merged);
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
          queueRef.current = queueRef.current.filter((id) => id !== item.localId);
          const ctrl = controllersRef.current.get(item.localId);
          if (ctrl) {
            ctrl.controller.abort();
            ctrl.releaseSlot();
            controllersRef.current.delete(item.localId);
          }
          revokePreview(item.previewUrl);
        }
      }

      const toQueue: string[] = [];
      const nextItems: ComposerAttachmentItem[] = entries.slice(0, MAX_ATTACHMENTS).map((entry) => {
        const existing = existingById.get(entry.blobId);
        const file = existing?.file ?? entry.file;
        const previewUrl =
          existing?.previewUrl ??
          (file &&
          entry.category === 'image' &&
          typeof URL !== 'undefined' &&
          typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : null);

        if (existing) {
          if (controllersRef.current.has(existing.localId)) {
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
              targetDeviceId: entry.uploadedTargetDeviceId || targetDeviceId || existing.targetDeviceId,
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

      itemsRef.current = nextItems;
      setItems(nextItems);
      if (toQueue.length > 0 && targetDeviceId && enabledRef.current) {
        for (const id of toQueue) {
          if (!queueRef.current.includes(id)) queueRef.current.push(id);
        }
        pumpQueueRef.current();
      }
    },
    [t],
  );

  const attachResolvedFile = useCallback(
    (localId: string, file: File | null, targetDeviceId: string) => {
      const current = itemsRef.current;
      const idx = current.findIndex((item) => item.localId === localId);
      if (idx < 0) return;
      const item = current[idx]!;
      const activeExec = targetDeviceId || executorIdRef.current;

      if (!file) {
        if (!item.uploaded && item.status === 'uploading' && !controllersRef.current.has(localId)) {
          const updated = current.map((entry) =>
            entry.localId === localId
              ? { ...entry, status: 'error' as const, progress: 0, error: t('composer.attachErrFailed') }
              : entry,
          );
          itemsRef.current = updated;
          setItems(updated);
        }
        return;
      }

      const previewUrl =
        item.previewUrl ??
        (item.category === 'image' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function'
          ? URL.createObjectURL(file)
          : null);
      const needsUpload =
        !controllersRef.current.has(localId) &&
        (!item.uploaded || (Boolean(activeExec) && Boolean(item.targetDeviceId) && item.targetDeviceId !== activeExec));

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

      const updated = current.map((entry) => (entry.localId === localId ? nextItem : entry));
      itemsRef.current = updated;
      setItems(updated);

      if (needsUpload && activeExec && enabledRef.current) {
        if (!queueRef.current.includes(localId)) queueRef.current.push(localId);
        pumpQueueRef.current();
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
      const current = itemsRef.current;
      const toQueue: string[] = [];
      let changed = false;
      const activeExec = executorIdRef.current;
      const updated = current.map((item) => {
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
      if (!changed) return false;
      itemsRef.current = updated;
      setItems(updated);
      if (toQueue.length > 0 && activeExec && enabledRef.current) {
        for (const id of toQueue) {
          if (!queueRef.current.includes(id)) queueRef.current.push(id);
        }
        pumpQueueRef.current();
      }
      return true;
    },
    [t],
  );

  const hasUploading = items.some((item) => item.status === 'queued' || item.status === 'uploading');
  const hasFailed = items.some((item) => item.status === 'error');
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
    readyAttachments,
    addFiles,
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

export function ComposerAttachmentTray({
  items,
  disabled = false,
  onRemove,
  onRetry,
  onPreviewImage,
}: {
  items: readonly ComposerAttachmentItem[];
  disabled?: boolean;
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  onPreviewImage?: (target: LightboxImageTarget) => void;
}) {
  const { t, locale } = useI18n();
  if (items.length === 0) return null;

  return (
    <div className="nara-attach-tray" role="list">
      {items.map((item) => {
        const isUploading = item.status === 'queued' || item.status === 'uploading';
        const isError = item.status === 'error';
        const progressPct = Math.round(item.progress * 100);

        if (item.category === 'image' && item.previewUrl) {
          return (
            <div
              key={item.localId}
              className={`nara-attach-thumb ${isUploading ? 'is-uploading' : ''} ${isError ? 'is-error' : ''}`}
              role="listitem"
              title={isError && item.error ? `${item.name} — ${item.error}` : `${item.name} · ${formatAttachmentBytes(item.size, locale)}`}
            >
              <button
                type="button"
                className="nara-attach-thumb-trigger"
                onClick={() => {
                  if (isError) {
                    onRetry(item.localId);
                  } else if (onPreviewImage && item.previewUrl) {
                    onPreviewImage({
                      url: item.previewUrl,
                      name: item.name,
                      isLocalPreview: true,
                    });
                  }
                }}
                aria-label={isError ? t('composer.attachRetry') : item.name}
              >
                <img src={item.previewUrl} alt={item.name} className="nara-attach-thumb-img" />
                {isUploading && (
                  <span className="nara-attach-thumb-overlay" aria-label={t('composer.attachUploading')}>
                    <span className="nara-spin" aria-hidden="true">
                      <Loader2 size={15} />
                    </span>
                  </span>
                )}
                {isError && (
                  <span className="nara-attach-thumb-overlay is-error" aria-label={t('composer.attachRetry')}>
                    <RotateCw size={14} />
                  </span>
                )}
                {isUploading && (
                  <span className="nara-attach-progress-track" aria-hidden="true">
                    <span
                      className="nara-attach-progress-fill"
                      style={{ width: `${Math.max(10, progressPct)}%` }}
                    />
                  </span>
                )}
              </button>
              <button
                type="button"
                className="nara-attach-remove"
                disabled={disabled}
                onClick={() => onRemove(item.localId)}
                title={t('composer.attachRemove', { name: item.name })}
                aria-label={t('composer.attachRemove', { name: item.name })}
              >
                <X size={10} />
              </button>
            </div>
          );
        }

        return (
          <div
            key={item.localId}
            className={`nara-attach-chip ${isUploading ? 'is-uploading' : ''} ${isError ? 'is-error' : ''}`}
            role="listitem"
            title={isError && item.error ? `${item.name} — ${item.error}` : `${item.name} · ${formatAttachmentBytes(item.size, locale)}`}
          >
            <span className="nara-attach-chip-icon" aria-hidden="true">
              {isUploading ? (
                <span className="nara-spin">
                  <Loader2 size={13} />
                </span>
              ) : isError ? (
                <AlertCircle size={13} />
              ) : (
                <AttachmentCategoryIcon category={item.category} size={13} />
              )}
            </span>
            <span className="nara-attach-chip-meta">
              <span className="nara-attach-chip-name">{item.name}</span>
              <span className="nara-attach-chip-sub">
                {isError
                  ? t('composer.attachErrFailed')
                  : isUploading
                    ? t('composer.attachUploading')
                    : formatAttachmentBytes(item.size, locale)}
              </span>
            </span>
            {isError && (
              <button
                type="button"
                className="nara-attach-chip-action"
                disabled={disabled}
                onClick={() => onRetry(item.localId)}
                title={t('composer.attachRetry')}
                aria-label={t('composer.attachRetry')}
              >
                <RotateCw size={12} />
              </button>
            )}
            <button
              type="button"
              className="nara-attach-chip-action"
              disabled={disabled}
              onClick={() => onRemove(item.localId)}
              title={t('composer.attachRemove', { name: item.name })}
              aria-label={t('composer.attachRemove', { name: item.name })}
            >
              <X size={12} />
            </button>
            {isUploading && (
              <span className="nara-attach-progress-track" aria-hidden="true">
                <span
                  className="nara-attach-progress-fill"
                  style={{ width: `${Math.max(10, progressPct)}%` }}
                />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RemoteImageThumb({
  image,
  mediaContext,
  visible,
  cacheScope,
  tileHeight,
  onOpen,
}: {
  image: TranscriptUserImage;
  mediaContext: DesktopMediaContext;
  visible: boolean;
  cacheScope?: string;
  tileHeight: number;
  onOpen: (target: LightboxImageTarget) => void;
}) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const { executorId, executorOnline } = mediaContext;
  const sizeKey = mediaSizeKey({ sha256: image.sha256, url: image.url, executorId, scope: cacheScope });
  // A size seen before only shapes the tile; whether this image is on screen is tracked on its own.
  const [recalledSize] = useState(() => recallMediaSize(sizeKey));
  const [naturalSize, setNaturalSize] = useState(recalledSize);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const geometry = resolveMediaTileGeometry(naturalSize, tileHeight);

  const sentCached = sentMediaPreviewCache.lookup(image.url, image.sha256);
  const target = resolveDesktopMediaTarget(image.url, mediaContext, { kindHint: 'image' });
  const autoPreview =
    Boolean(sentCached) ||
    target.kind === 'direct-image' ||
    (target.kind === 'desktop-image' ? target.autoPreview : false);
  const previewUrl = sentCached
    ? image.url
    : target.kind === 'desktop-image'
      ? (target.previewFetchUrl ?? null)
      : target.kind === 'direct-image'
        ? target.url
        : null;
  const fullSourceUrl = sentCached
    ? image.url
    : target.kind === 'desktop-image' || target.kind === 'desktop-file'
      ? target.fetchUrl
      : target.kind === 'direct-image'
        ? target.url
        : null;
  const isDirectOrLocal =
    Boolean(sentCached) ||
    target.kind === 'direct-image' ||
    (fullSourceUrl !== null && !isFetchableDesktopMediaUrl(fullSourceUrl));

  const { resolvedUrl, failed, retry, markFailed } = useRemoteDesktopImage({
    fetchUrl: autoPreview ? previewUrl : null,
    executorId,
    executorOnline,
    visible,
    enabled: autoPreview && previewUrl !== null,
    sha256: image.sha256,
    cacheVersion: cacheScope,
    hostRef,
  });

  // Unverified out-of-workdir or non-image local paths require an explicit user click.
  if (!sentCached && target.kind === 'desktop-image' && !target.autoPreview) {
    return (
      <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
        <button
          type="button"
          className="nara-msg-attach-chip is-downloadable"
          disabled={!executorOnline}
          onClick={() =>
            onOpen({
              url: target.fetchUrl,
              name: image.name,
              executorId,
              executorOnline,
              sha256: image.sha256,
              isLocalPreview: false,
            })
          }
          title={executorOnline ? image.name : `${image.name} — ${t('composer.attachOffline')}`}
          aria-label={image.name}
        >
          <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{image.name}</span>
        </button>
      </span>
    );
  }

  if (failed || (!autoPreview && !fullSourceUrl)) {
    if (!previewUrl) {
      return (
        <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
          <span className="nara-msg-attach-chip is-fallback" title={image.name}>
            <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{image.name}</span>
          </span>
        </span>
      );
    }
    const canOpenOriginal = Boolean(fullSourceUrl && (isDirectOrLocal || executorOnline));
    if (canOpenOriginal && fullSourceUrl) {
      return (
        <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
          <button
            type="button"
            className="nara-msg-attach-chip is-fallback is-downloadable"
            onClick={() =>
              onOpen({
                url: fullSourceUrl,
                name: image.name,
                executorId,
                executorOnline,
                sha256: image.sha256,
                isLocalPreview: isDirectOrLocal,
              })
            }
            title={image.name}
            aria-label={image.name}
          >
            <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{image.name}</span>
          </button>
          <button
            type="button"
            className="nara-msg-attach-chip-retry-btn"
            onClick={retry}
            title={t('composer.attachRetry')}
            aria-label={t('composer.attachRetry')}
          >
            <RotateCw size={11.5} aria-hidden="true" />
          </button>
        </span>
      );
    }
    return (
      <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
        <button
          type="button"
          className="nara-msg-attach-chip is-fallback is-retryable"
          onClick={retry}
          title={`${image.name} — ${t('composer.attachRetry')}`}
          aria-label={`${image.name} — ${t('composer.attachRetry')}`}
        >
          <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{image.name}</span>
          <RotateCw size={11.5} className="nara-msg-attach-chip-retry" aria-hidden="true" />
        </button>
      </span>
    );
  }

  // Still on its way: either the bytes are being fetched or the browser has yet to decode them.
  // A preview taken back (its bytes released while the device is away) is no longer on screen.
  const loaded = resolvedUrl !== null && loadedUrl === resolvedUrl;
  const pending = !loaded && (Boolean(resolvedUrl) || executorOnline);
  return (
    <span
      ref={hostRef}
      className="nara-msg-image-slot"
      style={{ '--nara-media-ratio': String(Number(geometry.ratio.toFixed(4))) } as CSSProperties}
    >
      <button
        type="button"
        className={`nara-msg-image-btn ${resolvedUrl ? '' : 'is-loading'} ${pending ? 'is-pending' : ''} ${loaded ? 'is-ready' : ''} ${recalledSize ? 'is-recalled' : ''} ${geometry.fit === 'natural' ? 'is-natural' : ''} ${geometry.anchor === 'top' ? 'is-top' : ''}`}
        disabled={!resolvedUrl && !executorOnline}
        onClick={() =>
          onOpen({
            url: fullSourceUrl ?? resolvedUrl ?? '',
            previewUrl: resolvedUrl ?? undefined,
            name: image.name,
            executorId,
            executorOnline,
            sha256: image.sha256,
            isLocalPreview: isDirectOrLocal,
          })
        }
        title={image.name}
        aria-label={image.name}
      >
        {resolvedUrl && (
          <img
            src={resolvedUrl}
            alt={image.name}
            className="nara-msg-image-img"
            loading="lazy"
            onLoad={(event) => {
              const size = {
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              };
              rememberMediaSize(sizeKey, size);
              setNaturalSize(size);
              setLoadedUrl(resolvedUrl);
            }}
            onError={markFailed}
          />
        )}
        {!loaded &&
          (pending ? (
            <span className="nara-msg-image-skeleton" role="status" aria-label={t('composer.imageLoading')}>
              <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            </span>
          ) : (
            <span className="nara-msg-image-skeleton" aria-hidden="true">
              <ImageIcon size={16} strokeWidth={1.7} />
            </span>
          ))}
      </button>
    </span>
  );
}

/** One row of equal-height tiles: they narrow to fit, and scroll sideways only past that. */
function MessageMediaStrip({
  images,
  mediaContext,
  visible,
  cacheScope,
  onOpen,
}: {
  images: readonly TranscriptUserImage[];
  mediaContext: DesktopMediaContext;
  visible: boolean;
  cacheScope?: string;
  onOpen: (target: LightboxImageTarget) => void;
}) {
  const { t } = useI18n();
  const tileHeight = mediaTileHeight(images.length);
  const strip = useHorizontalScrollStrip<HTMLDivElement>(String(images.length), { wheel: false });
  // A row that scrolls is a tab stop of its own: its tiles may all be names that cannot take focus,
  // and then the arrow keys are the only way to reach the ones past the edge.
  const scrollable = strip.edges.left || strip.edges.right;
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = event.currentTarget;
    const left = mediaStripScrollTarget(event.key, row);
    if (left === null) return;
    event.preventDefault();
    const still =
      event.repeat || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
    row.scrollTo({ left, behavior: still ? 'auto' : 'smooth' });
  };
  return (
    <div
      ref={strip.ref}
      onScroll={strip.onScroll}
      role={scrollable ? 'group' : undefined}
      aria-label={scrollable ? t('composer.imageStrip') : undefined}
      tabIndex={scrollable ? 0 : undefined}
      onKeyDown={scrollable ? onKeyDown : undefined}
      className={`nara-msg-media-strip ${strip.edgeClassName}`}
      style={{ '--nara-media-h': `${tileHeight}px` } as CSSProperties}
    >
      {images.map((img, idx) => (
        <RemoteImageThumb
          key={`${img.url}-${idx}`}
          image={img}
          mediaContext={mediaContext}
          visible={visible}
          cacheScope={cacheScope}
          tileHeight={tileHeight}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

export function UserMessageAttachments({
  images,
  files,
  executorId,
  executorOnline = true,
  workingDir,
  projectDir,
  sessionId,
  remoteHostId,
  cacheScope,
  visible = true,
  onPreviewImage,
}: {
  images?: readonly TranscriptUserImage[];
  files?: readonly TranscriptUserFile[];
  executorId: string;
  executorOnline?: boolean;
  workingDir?: string | null;
  projectDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  cacheScope?: string;
  visible?: boolean;
  onPreviewImage: (target: LightboxImageTarget) => void;
}) {
  const { locale } = useI18n();
  const hasImages = Boolean(images && images.length > 0);
  const hasFiles = Boolean(files && files.length > 0);
  if (!hasImages && !hasFiles) return null;

  const mediaContext: DesktopMediaContext = {
    executorId,
    executorOnline,
    workingDir,
    projectDir,
    sessionId,
    remoteHostId,
  };

  return (
    <div className="nara-msg-attachments">
      {hasImages && (
        <MessageMediaStrip
          images={images!}
          mediaContext={mediaContext}
          visible={visible}
          cacheScope={cacheScope}
          onOpen={onPreviewImage}
        />
      )}
      {hasFiles && (
        <div className="nara-msg-files-row">
          {files!.map((file, idx) => {
            const resolved = resolveDesktopMediaTarget(file.path, mediaContext, { kindHint: 'file' });
            if (resolved.kind === 'desktop-file' || resolved.kind === 'desktop-image') {
              return (
                <DesktopFileDownloadButton
                  key={`${file.path || file.name}-${idx}`}
                  executorId={executorId}
                  executorOnline={executorOnline}
                  fetchUrl={resolved.fetchUrl}
                  fileName={file.name}
                  size={file.size}
                  sha256={file.sha256}
                  mediaKind={resolved.kind === 'desktop-file' ? resolved.mediaKind : 'file'}
                  variant="chip"
                />
              );
            }
            const category = categorizeAttachment(file.name);
            return (
              <div
                key={`${file.path || file.name}-${idx}`}
                className="nara-msg-attach-chip"
                title={file.size ? `${file.name} · ${formatAttachmentBytes(file.size, locale)}` : file.name}
              >
                <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                  <AttachmentCategoryIcon category={category} size={12.5} />
                </span>
                <span className="nara-msg-attach-chip-name">{file.name}</span>
                {file.size ? (
                  <span className="nara-msg-attach-chip-size">{formatAttachmentBytes(file.size, locale)}</span>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ImageLightbox({
  target,
  onClose,
}: {
  target: LightboxImageTarget | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hadTargetRef = useRef(false);
  const [src, setSrc] = useState<string | null>(null);
  const [fullResSrc, setFullResSrc] = useState<{ url: string; mimeType?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState<'idle' | 'downloading' | 'done' | 'error'>('idle');
  const downloadAbortRef = useRef<AbortController | null>(null);
  const downloadDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightFullResRef = useRef<Promise<{ url: string; mimeType?: string }> | null>(null);

  useEffect(() => {
    if (!target) {
      if (hadTargetRef.current) {
        hadTargetRef.current = false;
        downloadAbortRef.current?.abort();
        downloadAbortRef.current = null;
        if (downloadDoneTimerRef.current !== null) {
          clearTimeout(downloadDoneTimerRef.current);
          downloadDoneTimerRef.current = null;
        }
        setSrc(null);
        setFullResSrc(null);
        setLoading(false);
        setFailed(false);
        setDownloadStatus('idle');
      }
      return;
    }
    hadTargetRef.current = true;
    setDownloadStatus('idle');

    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) {
          e.preventDefault();
          return;
        }
        const focusables = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !dialog.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (opener && opener.isConnected) {
        opener.focus();
      }
    };
  }, [target]);

  useEffect(() => {
    if (!target) return;
    setFullResSrc(null);
    inFlightFullResRef.current = null;

    // Resolve locally uploaded attachment bytes first so Download always receives a real blob URL
    // rather than an un-fetchable Desktop scheme URL.
    const cached = sentMediaPreviewCache.lookup(target.url, target.sha256);
    if (cached) {
      setSrc(cached.url);
      setFullResSrc({ url: cached.url, mimeType: cached.mimeType });
      setLoading(false);
      setFailed(false);
      return;
    }

    const isDirectBrowserUrl = /^(?:data:image\/|blob:|https?:\/\/|\/\/[^/\\])/i.test(target.url);
    if (target.isLocalPreview || isDirectBrowserUrl) {
      const displayUrl = target.previewUrl || (isDirectBrowserUrl ? target.url : null);
      const downloadableUrl = isDirectBrowserUrl ? target.url : displayUrl;
      setSrc(displayUrl);
      setFullResSrc(downloadableUrl ? { url: downloadableUrl } : null);
      setLoading(false);
      setFailed(!displayUrl);
      return;
    }

    const hasPreview = Boolean(target.previewUrl);
    if (hasPreview) {
      setSrc(target.previewUrl!);
      setLoading(false);
      setFailed(false);
    }

    if (!target.executorId || !isFetchableDesktopMediaUrl(target.url)) {
      if (!hasPreview) {
        setSrc(null);
        setLoading(false);
        setFailed(true);
      }
      return;
    }

    if (target.executorOnline === false) {
      if (!hasPreview) {
        setSrc(null);
        setLoading(false);
        setFailed(true);
      }
      return;
    }

    const controller = new AbortController();
    let revoke: (() => void) | undefined;
    let active = true;
    if (!hasPreview) {
      setLoading(true);
      setFailed(false);
    }

    // Fetch full-resolution original bytes over E2EE Agent-Net (or authenticated fallback).
    // When a thumbnail `previewUrl` is already shown, it stays visible immediately and upgrades
    // smoothly once full-resolution bytes arrive. Share the in-flight promise with Download so
    // clicking Download mid-upgrade never starts a duplicate relay transfer.
    const fullResWork = api
      .fetchRemoteMedia(target.executorId, applyBrowserDownloadSizeCap(target.url), {
        thumbnail: false,
        sha256: target.sha256,
        signal: controller.signal,
      })
      .then((res) => {
        if (!active) {
          res.revoke?.();
          throw new DOMException('Aborted', 'AbortError');
        }
        revoke = res.revoke;
        const resolved = { url: res.url, mimeType: res.mimeType };
        setSrc(res.url);
        setFullResSrc(resolved);
        setLoading(false);
        setFailed(false);
        return resolved;
      });

    inFlightFullResRef.current = fullResWork;

    void fullResWork
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        // If full-res fails when no preview is displayed, fall back once to a bounded thumbnail request.
        if (!hasPreview) {
          void api
            .fetchRemoteMedia(target.executorId!, applyBrowserDownloadSizeCap(target.url), {
              thumbnail: true,
              sha256: target.sha256,
              signal: controller.signal,
            })
            .then((thumb) => {
              if (!active) {
                thumb.revoke?.();
                return;
              }
              revoke = thumb.revoke;
              setSrc(thumb.url);
              setLoading(false);
              setFailed(false);
            })
            .catch(() => {
              if (active && !controller.signal.aborted) {
                setLoading(false);
                setFailed(true);
              }
            });
        }
      })
      .finally(() => {
        if (inFlightFullResRef.current === fullResWork) {
          inFlightFullResRef.current = null;
        }
      });

    return () => {
      active = false;
      if (inFlightFullResRef.current === fullResWork) {
        inFlightFullResRef.current = null;
      }
      controller.abort();
      revoke?.();
    };
  }, [target]);

  const handleDownload = useCallback(() => {
    if (!target || downloadStatus === 'downloading') return;
    downloadAbortRef.current?.abort();
    if (downloadDoneTimerRef.current !== null) {
      clearTimeout(downloadDoneTimerRef.current);
      downloadDoneTimerRef.current = null;
    }

    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadStatus('downloading');

    const awaitWithAbort = <T,>(promise: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        if (controller.signal.aborted) {
          reject(controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () =>
          reject(controller.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        controller.signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
          (val) => {
            controller.signal.removeEventListener('abort', onAbort);
            resolve(val);
          },
          (err) => {
            controller.signal.removeEventListener('abort', onAbort);
            reject(err);
          },
        );
      });

    const isRemoteDesktopSource = Boolean(
      target.executorId && isFetchableDesktopMediaUrl(target.url),
    );
    const canFetchOriginalFromDesktop = isRemoteDesktopSource && target.executorOnline !== false;

    const work = fullResSrc
      ? downloadResolvedUrl(fullResSrc.url, target.name, {
          mimeType: fullResSrc.mimeType,
          signal: controller.signal,
        }).catch((err) => {
          // If a legacy signed OSS URL expired while the lightbox stayed open, refresh it once.
          if (
            !controller.signal.aborted &&
            canFetchOriginalFromDesktop &&
            /^https?:\/\//i.test(fullResSrc.url)
          ) {
            setFullResSrc(null);
            return downloadDesktopMedia({
              executorId: target.executorId!,
              fetchUrl: target.url,
              fileName: target.name,
              sha256: target.sha256,
              signal: controller.signal,
            });
          }
          throw err;
        })
      : inFlightFullResRef.current
        ? awaitWithAbort(inFlightFullResRef.current).then((resolved) =>
            downloadResolvedUrl(resolved.url, target.name, {
              mimeType: resolved.mimeType,
              signal: controller.signal,
            }),
          )
        : canFetchOriginalFromDesktop
          ? downloadDesktopMedia({
              executorId: target.executorId!,
              fetchUrl: target.url,
              fileName: target.name,
              sha256: target.sha256,
              signal: controller.signal,
            })
          : !isRemoteDesktopSource && src
            ? downloadResolvedUrl(src, target.name, { signal: controller.signal })
            : Promise.reject(new Error('Original image unavailable'));

    void work
      .then(() => {
        if (controller.signal.aborted) return;
        setDownloadStatus('done');
        downloadDoneTimerRef.current = setTimeout(() => {
          downloadDoneTimerRef.current = null;
          setDownloadStatus('idle');
        }, 1800);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setDownloadStatus('error');
      });
  }, [target, fullResSrc, src, downloadStatus]);

  if (!target) return null;

  const isRemoteDesktopSource = Boolean(
    target.executorId && isFetchableDesktopMediaUrl(target.url),
  );
  const isExternalWebSource = /^(?:https?:\/\/|\/\/[^/\\])/i.test(target.url);
  const canDownload = Boolean(
    fullResSrc ||
      (isRemoteDesktopSource ? target.executorOnline !== false : src),
  );
  const downloadLabel =
    downloadStatus === 'downloading'
      ? t('composer.attachDownloading')
      : downloadStatus === 'error'
        ? t('composer.attachDownloadFailed')
        : isRemoteDesktopSource && !fullResSrc && target.executorOnline === false
          ? t('composer.attachOffline')
          : t('composer.imageDownload');

  return (
    <div
      ref={dialogRef}
      className="nara-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={target.name}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nara-lightbox-header">
        <span className="nara-lightbox-title">{target.name}</span>
        <div className="nara-lightbox-actions">
          {isExternalWebSource && (
            <a
              href={target.url}
              target="_blank"
              rel="noreferrer noopener"
              className="nara-lightbox-action"
              title={t('composer.imageOpenOriginal')}
              aria-label={t('composer.imageOpenOriginal')}
            >
              <ExternalLink size={15} />
            </a>
          )}
          <button
            type="button"
            className={`nara-lightbox-action ${downloadStatus === 'error' ? 'is-error' : ''}`}
            disabled={!canDownload || downloadStatus === 'downloading'}
            onClick={handleDownload}
            title={downloadLabel}
            aria-label={downloadLabel}
          >
            {downloadStatus === 'downloading' ? (
              <span className="nara-spin" aria-hidden="true">
                <Loader2 size={15} />
              </span>
            ) : downloadStatus === 'done' ? (
              <Check size={15} />
            ) : downloadStatus === 'error' ? (
              <AlertCircle size={15} />
            ) : (
              <Download size={15} />
            )}
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="nara-lightbox-close"
            onClick={onClose}
            title={t('composer.imagePreviewClose')}
            aria-label={t('composer.imagePreviewClose')}
          >
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="nara-lightbox-stage" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
        {loading ? (
          <div className="nara-lightbox-status">
            <span className="nara-spin" aria-hidden="true">
              <Loader2 size={20} />
            </span>
          </div>
        ) : failed || !src ? (
          <div className="nara-lightbox-status">{t('composer.imageLoadFailed')}</div>
        ) : (
          <img
            src={src}
            alt={target.name}
            className="nara-lightbox-img"
            referrerPolicy={/^(https?:\/\/)/i.test(src) ? 'no-referrer' : undefined}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  );
}
