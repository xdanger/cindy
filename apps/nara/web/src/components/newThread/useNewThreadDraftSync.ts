import { useCallback, useEffect, useMemo } from 'react';
import { api } from '../../api';
import {
  buildModelPickerCatalog,
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
  type ModelSelectionState,
} from '../../modelPicker';
import { normalizeWorkingDirPrefKey } from '../../net/localCache';
import {
  hasMeaningfulNewThreadDraft,
  isUploadedRefReusable,
  newThreadDraftStore,
  type NewThreadDraft,
  type NewThreadDraftAttachment,
} from '../../newThreadDraftStore';
import {
  normalizeStoredPermissionMode,
  type SharedPermissionMode,
} from '../../permissionMode';
import type { HydratableDraftAttachment } from '../ComposerAttachments';
import {
  readSavedDirModelSelection,
  readSavedWorkingDir,
  resolveDirPermissionPreference,
} from './prefs';
import { readGlobalDraftTargetFields } from './sharedRefs';
import type {
  ComposerAttachmentsController,
  DraftAttachmentMeta,
  NewThreadSharedRefs,
  RetainedAttachmentExpiryCheck,
  StateSetter,
} from './types';

export function useNewThreadDraftSync({
  open,
  accountScope,
  isProjectLaunch,
  submitting,
  attachments,
  refs,
  setPrompt,
  setExecutorId,
  setWorkingDir,
  setPermissionMode,
  setHasExplicitDraftPermission,
  setModelSelection,
}: {
  open: boolean;
  accountScope: string;
  isProjectLaunch: boolean;
  submitting: boolean;
  attachments: ComposerAttachmentsController;
  refs: NewThreadSharedRefs;
  setPrompt: StateSetter<string>;
  setExecutorId: StateSetter<string>;
  setWorkingDir: StateSetter<string>;
  setPermissionMode: StateSetter<SharedPermissionMode | null>;
  setHasExplicitDraftPermission: StateSetter<boolean>;
  setModelSelection: StateSetter<ModelSelectionState | null>;
}): {
  isRetainedAttachmentExpired: RetainedAttachmentExpiryCheck;
  applySyncedDraft: (synced: NewThreadDraft, targetScope: string) => void;
} {
  const isRetainedAttachmentExpired = useCallback<RetainedAttachmentExpiryCheck>(
    (localId, uploaded) => {
      const meta =
        refs.draftAttachmentMetaRef.current.get(localId) ??
        refs.projectAttachmentUploadMetaRef.current.get(uploaded.path);
      if (!meta) return false;
      return !isUploadedRefReusable(
        {
          uploaded,
          uploadedTargetDeviceId: meta.uploadedTargetDeviceId,
          uploadedAt: meta.uploadedAt,
        },
        refs.activeExecutorIdRef.current,
        Date.now(),
      );
    },
    [refs],
  );

  const applySyncedDraft = useCallback(
    (synced: NewThreadDraft, targetScope: string) => {
      if (
        refs.isProjectLaunchRef.current ||
        refs.launchedAsProjectRef.current ||
        refs.preserveGlobalDraftDuringRestoreRef.current
      ) {
        return;
      }
      const gen = (refs.hydrationGenRef.current += 1);
      refs.suppressDraftSyncRef.current = true;
      refs.dirPickShownModelRef.current = null;

      const meaningful = hasMeaningfulNewThreadDraft(synced);
      const savedExec = synced.executorId || '';
      const savedDir = synced.cleared ? '' : synced.workingDir;
      refs.draftExecutorIdRef.current = meaningful ? savedExec : '';
      refs.draftWorkingDirRef.current = meaningful ? savedDir : null;
      refs.draftModelSelectionRef.current = meaningful ? synced.modelSelection : null;

      setPrompt(synced.cleared ? '' : synced.prompt);

      const prevTargetExec = refs.activeExecutorIdRef.current;
      const prevDir = refs.workingDirRef.current;
      let targetExec = prevTargetExec;
      if (
        !synced.cleared &&
        savedExec &&
        refs.onlineRunnersRef.current.some((r) => r.deviceId === savedExec)
      ) {
        targetExec = savedExec;
        refs.prevExecutorIdRef.current = savedExec;
        if (refs.activeExecutorIdRef.current !== savedExec) {
          setExecutorId(savedExec);
        }
      }
      const dirMatchesActiveRunner = !savedExec || !targetExec || targetExec === savedExec;
      let resolvedDir = '';
      if (synced.cleared || !meaningful) {
        resolvedDir = targetExec ? readSavedWorkingDir(targetExec) : '';
      } else if (dirMatchesActiveRunner) {
        resolvedDir = savedDir;
      } else if (targetExec) {
        resolvedDir = readSavedWorkingDir(targetExec);
      }
      const targetUnchanged =
        !synced.cleared &&
        Boolean(targetExec) &&
        targetExec === prevTargetExec &&
        normalizeWorkingDirPrefKey(resolvedDir) === normalizeWorkingDirPrefKey(prevDir);
      refs.workingDirRef.current = resolvedDir;
      setWorkingDir(resolvedDir);
      const syncedPerm = meaningful
        ? normalizeStoredPermissionMode(synced.permissionMode)
        : null;
      refs.draftPermissionModeRef.current = syncedPerm;

      if (!synced.cleared && syncedPerm && dirMatchesActiveRunner) {
        refs.permissionSourceRef.current = 'explicit';
        setHasExplicitDraftPermission(true);
        refs.permissionModeRef.current = syncedPerm;
        setPermissionMode(syncedPerm);
      } else if (targetUnchanged && refs.permissionSourceRef.current !== 'explicit') {
        setHasExplicitDraftPermission(false);
      } else if (targetExec) {
        setHasExplicitDraftPermission(false);
        const resolvedPerm = resolveDirPermissionPreference(
          refs.threadsRef.current,
          targetExec,
          resolvedDir,
        );
        refs.permissionSourceRef.current = resolvedPerm.source;
        refs.permissionModeRef.current = resolvedPerm.mode;
        setPermissionMode(resolvedPerm.mode);
      } else {
        setHasExplicitDraftPermission(false);
        refs.permissionSourceRef.current = null;
        refs.permissionModeRef.current = null;
        setPermissionMode(null);
      }

      if (!synced.cleared && synced.modelSelection && dirMatchesActiveRunner) {
        refs.desiredSelectionRef.current = synced.modelSelection;
        refs.selectionSourceRef.current = 'explicit';
        refs.modelSelectionRef.current = synced.modelSelection;
        setModelSelection(synced.modelSelection);
      } else if (targetExec) {
        const dirSaved = readSavedDirModelSelection(targetExec, resolvedDir);
        if (dirSaved) {
          refs.desiredSelectionRef.current = dirSaved;
          refs.selectionSourceRef.current = 'dir-saved';
          refs.modelSelectionRef.current = dirSaved;
          setModelSelection(dirSaved);
        } else {
          const snapMeta =
            api.getDeviceConfigSnapshot(targetExec)?.meta ??
            api.peekCachedRunnerMeta(targetExec);
          const snapCatalog =
            snapMeta && !snapMeta.agentsLoadError ? buildModelPickerCatalog(snapMeta) : null;
          const threadMatch = snapCatalog
            ? findLastThreadModelSelectionForDir({
                threads: refs.threadsRef.current,
                executorId: targetExec,
                workingDir: resolvedDir,
                catalog: snapCatalog,
              })
            : null;
          if (threadMatch) {
            refs.desiredSelectionRef.current = threadMatch;
            refs.selectionSourceRef.current = 'dir-thread';
            refs.modelSelectionRef.current = threadMatch;
            setModelSelection(threadMatch);
          } else {
            refs.desiredSelectionRef.current = null;
            refs.selectionSourceRef.current = null;
            const carried = refs.modelSelectionRef.current;
            if (carried && snapCatalog && usesUnavailableSourceCopy(carried, snapCatalog)) {
              const replacement = reconcileModelSelection(null, snapCatalog);
              refs.modelSelectionRef.current = replacement;
              setModelSelection(replacement);
            }
          }
        }
      }

      const metaMap = new Map<string, DraftAttachmentMeta>();
      const activeAtts = synced.cleared ? [] : synced.attachments;
      const nowMs = Date.now();
      const allowCloudDownload = refs.openRef.current;
      const hydratable: HydratableDraftAttachment[] = [];
      const toFetchFiles: NewThreadDraftAttachment[] = [];

      for (const att of activeAtts) {
        metaMap.set(att.blobId, {
          cloudStored: att.cloudStored,
          uploadedPath: att.uploaded?.path,
          uploadedAt: att.uploadedAt,
          uploadedTargetDeviceId: att.uploadedTargetDeviceId,
          mimeType: att.mimeType,
        });
        const memFile = newThreadDraftStore.peekLocalBlob(targetScope, att.blobId);
        const reuseCheckDevice = targetExec || att.uploadedTargetDeviceId || savedExec;
        const reusable = isUploadedRefReusable(att, reuseCheckDevice, nowMs);
        if (memFile) {
          refs.savedLocalBlobsRef.current.add(att.blobId);
        } else {
          toFetchFiles.push(att);
        }
        hydratable.push({
          blobId: att.blobId,
          name: att.name,
          size: att.size,
          mimeType: att.mimeType,
          category: att.category,
          file: memFile,
          uploaded: reusable ? att.uploaded ?? null : null,
          uploadedTargetDeviceId: att.uploadedTargetDeviceId,
          staleUploadedPath: !reusable ? att.uploaded?.path : undefined,
          needsUpload: !reusable,
          loadingRemoteBlob: !memFile && !reusable && (allowCloudDownload || !att.cloudStored),
        });
      }

      refs.draftAttachmentMetaRef.current = metaMap;
      refs.lastPersistedAttachmentsSigRef.current = hydratable
        .map((entry) => {
          const effectiveUploadedPath =
            entry.uploaded && !entry.needsUpload ? entry.uploaded.path : '';
          const effectiveTargetDeviceId =
            entry.uploaded && !entry.needsUpload
              ? entry.uploadedTargetDeviceId || targetExec
              : targetExec;
          return `${entry.blobId}:${effectiveUploadedPath}:${effectiveTargetDeviceId}`;
        })
        .join('|');
      refs.hydrateDraftAttachmentsRef.current(hydratable, targetExec);

      for (const att of toFetchFiles) {
        void newThreadDraftStore
          .ensureAttachmentFile(targetScope, att, { allowCloudDownload })
          .then((file) => {
            if (refs.hydrationGenRef.current !== gen) return;
            if (file) {
              refs.savedLocalBlobsRef.current.add(att.blobId);
              refs.attachResolvedFileRef.current(att.blobId, file, refs.activeExecutorIdRef.current);
            } else if (allowCloudDownload) {
              refs.attachResolvedFileRef.current(att.blobId, null, refs.activeExecutorIdRef.current);
            }
          });
      }

      queueMicrotask(() => {
        if (refs.hydrationGenRef.current === gen) {
          refs.suppressDraftSyncRef.current = false;
        }
      });
    },
    [
      refs,
      setPrompt,
      setExecutorId,
      setWorkingDir,
      setHasExplicitDraftPermission,
      setPermissionMode,
      setModelSelection,
    ],
  );

  useEffect(() => {
    refs.savedLocalBlobsRef.current.clear();
    refs.draftAttachmentMetaRef.current.clear();
    refs.lastPersistedAttachmentsSigRef.current = '';
    if (!accountScope) return;
    applySyncedDraft(newThreadDraftStore.getDraft(accountScope), accountScope);
    const unsub = newThreadDraftStore.subscribe(accountScope, (remote) => {
      applySyncedDraft(remote, accountScope);
    });
    return unsub;
  }, [accountScope, applySyncedDraft, refs]);

  const attachmentsPersistSig = useMemo(
    () =>
      attachments.items
        .map((item) => `${item.localId}:${item.uploaded?.path ?? ''}:${item.targetDeviceId}`)
        .join('|'),
    [attachments.items],
  );

  useEffect(() => {
    if (!isProjectLaunch) return;
    const nowMs = Date.now();
    for (const item of attachments.items) {
      if (
        item.uploaded?.path &&
        !refs.projectAttachmentUploadMetaRef.current.has(item.uploaded.path)
      ) {
        refs.projectAttachmentUploadMetaRef.current.set(item.uploaded.path, {
          uploadedAt: nowMs,
          uploadedTargetDeviceId: item.targetDeviceId || refs.activeExecutorIdRef.current,
        });
      }
    }
  }, [isProjectLaunch, attachments.items, refs]);

  useEffect(() => {
    if (
      !accountScope ||
      refs.suppressDraftSyncRef.current ||
      submitting ||
      refs.isProjectLaunchRef.current ||
      refs.launchedAsProjectRef.current ||
      refs.rehydrateGlobalOnNextOpenRef.current ||
      refs.preserveGlobalDraftDuringRestoreRef.current
    ) {
      return;
    }
    if (attachmentsPersistSig === refs.lastPersistedAttachmentsSigRef.current) return;
    refs.lastPersistedAttachmentsSigRef.current = attachmentsPersistSig;

    const nowMs = Date.now();
    const nextDraftAtts: NewThreadDraftAttachment[] = attachments.items.map((item) => {
      if (item.file && !refs.savedLocalBlobsRef.current.has(item.localId)) {
        refs.savedLocalBlobsRef.current.add(item.localId);
        void newThreadDraftStore.putLocalBlob(accountScope, item.localId, item.file);
      }
      const prevMeta = refs.draftAttachmentMetaRef.current.get(item.localId);
      const uploadedPath = item.uploaded?.path;
      const uploadedAt =
        uploadedPath && prevMeta?.uploadedPath === uploadedPath && prevMeta.uploadedAt
          ? prevMeta.uploadedAt
          : uploadedPath
            ? nowMs
            : undefined;
      const uploadedTargetDeviceId = uploadedPath
        ? item.targetDeviceId || prevMeta?.uploadedTargetDeviceId || refs.activeExecutorIdRef.current
        : undefined;
      const mimeType =
        item.uploaded?.mimeType ||
        item.file?.type ||
        prevMeta?.mimeType ||
        'application/octet-stream';
      const cloudStored = prevMeta?.cloudStored === true;
      refs.draftAttachmentMetaRef.current.set(item.localId, {
        cloudStored,
        uploadedPath,
        uploadedAt,
        uploadedTargetDeviceId,
        mimeType,
      });
      return {
        blobId: item.localId,
        name: item.name,
        size: item.size,
        mimeType,
        category: item.category,
        ...(item.uploaded?.sha256 ? { sha256: item.uploaded.sha256 } : {}),
        cloudStored,
        ...(item.uploaded ? { uploaded: item.uploaded } : {}),
        ...(uploadedTargetDeviceId ? { uploadedTargetDeviceId } : {}),
        ...(uploadedAt ? { uploadedAt } : {}),
      };
    });

    const keepIds = new Set(nextDraftAtts.map((a) => a.blobId));
    for (const id of [...refs.savedLocalBlobsRef.current]) {
      if (!keepIds.has(id)) refs.savedLocalBlobsRef.current.delete(id);
    }
    for (const id of [...refs.draftAttachmentMetaRef.current.keys()]) {
      if (!keepIds.has(id)) refs.draftAttachmentMetaRef.current.delete(id);
    }

    newThreadDraftStore.updateDraft(
      accountScope,
      {
        prompt: refs.promptRef.current,
        ...readGlobalDraftTargetFields(refs),
        attachments: nextDraftAtts,
      },
      { immediatePersist: true, immediateCloudPush: true },
    );
  }, [accountScope, attachmentsPersistSig, attachments.items, submitting, refs]);

  useEffect(() => {
    if (open) {
      refs.onRefreshRunnersRef.current?.();
      if (accountScope && !isProjectLaunch) {
        refs.revalidateExpiredAttachmentsRef.current(isRetainedAttachmentExpired);
        const currentDraft = newThreadDraftStore.getDraft(accountScope);
        const gen = refs.hydrationGenRef.current;
        if (!currentDraft.cleared) {
          for (const att of currentDraft.attachments) {
            if (!refs.savedLocalBlobsRef.current.has(att.blobId) && att.cloudStored) {
              void newThreadDraftStore
                .ensureAttachmentFile(accountScope, att, { allowCloudDownload: true })
                .then((file) => {
                  if (refs.hydrationGenRef.current !== gen || refs.isProjectLaunchRef.current) {
                    return;
                  }
                  if (file) refs.savedLocalBlobsRef.current.add(att.blobId);
                  refs.attachResolvedFileRef.current(
                    att.blobId,
                    file,
                    refs.activeExecutorIdRef.current,
                  );
                });
            }
          }
        }
        if (!api.isDraftCloudSocketConnected(accountScope)) {
          void newThreadDraftStore.pullFromCloud(accountScope);
        }
      }
    } else if (refs.wasOpenRef.current && accountScope) {
      void newThreadDraftStore.flushCloudSync(accountScope);
    }
    refs.wasOpenRef.current = open;
  }, [open, accountScope, isProjectLaunch, isRetainedAttachmentExpired, refs]);

  return { isRetainedAttachmentExpired, applySyncedDraft };
}
