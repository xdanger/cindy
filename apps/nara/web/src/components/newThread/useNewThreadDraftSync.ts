import { useCallback, useEffect, useMemo } from 'react';
import { api } from '../../api';
import {
  buildModelPickerCatalog,
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
} from '../../modelPicker';
import { normalizeWorkingDirPrefKey } from '../../net/localCache';
import {
  hasMeaningfulNewThreadDraft,
  isUploadedRefReusable,
  newThreadDraftStore,
  type NewThreadDraft,
  type NewThreadDraftAttachment,
} from '../../newThreadDraftStore';
import { normalizeStoredPermissionMode } from '../../permissionMode';
import type { HydratableDraftAttachment } from '../ComposerAttachments';
import {
  clearSavedWorkingDirIfMatch,
  clearStaleDraftWorkingDir,
  hasAuthoritativeWorkdirsSnapshot,
  isKnownRemovedOrListedWorkdir,
  isWorkdirUnavailable,
  noteKnownListedWorkdirs,
  readSavedDirModelSelection,
  readSavedWorkingDir,
  resolveDirPermissionPreference,
} from './prefs';
import {readGlobalDraftTargetFields, type NewThreadSharedRefs } from './sharedRefs';
import type {
  ComposerAttachmentsController,
  DraftAttachmentMeta,
  OpenComposerPicker,
  RetainedAttachmentExpiryCheck,
  NewThreadSetters,
} from './types';

export function useNewThreadDraftSync({
  open,
  openPicker,
  accountScope,
  isProjectLaunch,
  submitting,
  attachments,
  refs,
  setters,
}: {
  open: boolean;
  openPicker: OpenComposerPicker;
  accountScope: string;
  isProjectLaunch: boolean;
  submitting: boolean;
  attachments: ComposerAttachmentsController;
  refs: NewThreadSharedRefs;
  setters: NewThreadSetters;
}): {
  isRetainedAttachmentExpired: RetainedAttachmentExpiryCheck;
  applySyncedDraft: (synced: NewThreadDraft, targetScope: string) => void;
} {
  const {
    setPrompt,
    setExecutorId,
    setWorkingDir,
    setPermissionMode,
    setHasExplicitDraftPermission,
    setModelSelection,
  } = setters;
  const isRetainedAttachmentExpired = useCallback<RetainedAttachmentExpiryCheck>(
    (localId, uploaded) => {
      const meta =
        refs.draftAttachmentMeta.get(localId) ??
        refs.projectAttachmentUploadMeta.get(uploaded.path);
      if (!meta) return false;
      return !isUploadedRefReusable(
        {
          uploaded,
          uploadedTargetDeviceId: meta.uploadedTargetDeviceId,
          uploadedAt: meta.uploadedAt,
        },
        refs.activeExecutorId,
        Date.now(),
      );
    },
    [refs],
  );

  const applySyncedModelSelection = useCallback(
    (
      synced: NewThreadDraft,
      targetExec: string,
      resolvedDir: string,
      dirMatchesActiveRunner: boolean,
    ) => {
      if (!synced.cleared && synced.modelSelection && dirMatchesActiveRunner) {
        refs.desiredSelection = synced.modelSelection;
        refs.selectionSource = 'explicit';
        refs.modelSelection = synced.modelSelection;
        setModelSelection(synced.modelSelection);
      } else if (targetExec) {
        const dirSaved = readSavedDirModelSelection(targetExec, resolvedDir);
        if (dirSaved) {
          refs.desiredSelection = dirSaved;
          refs.selectionSource = 'dir-saved';
          refs.modelSelection = dirSaved;
          setModelSelection(dirSaved);
        } else {
          const snapMeta =
            api.getDeviceConfigSnapshot(targetExec)?.meta ??
            api.peekCachedRunnerMeta(targetExec);
          const snapCatalog =
            snapMeta && !snapMeta.agentsLoadError ? buildModelPickerCatalog(snapMeta) : null;
          const threadMatch = snapCatalog
            ? findLastThreadModelSelectionForDir({
                threads: refs.threads,
                executorId: targetExec,
                workingDir: resolvedDir,
                catalog: snapCatalog,
              })
            : null;
          if (threadMatch) {
            refs.desiredSelection = threadMatch;
            refs.selectionSource = 'dir-thread';
            refs.modelSelection = threadMatch;
            setModelSelection(threadMatch);
          } else {
            refs.desiredSelection = null;
            refs.selectionSource = null;
            const carried = refs.modelSelection;
            if (carried && snapCatalog && usesUnavailableSourceCopy(carried, snapCatalog)) {
              const replacement = reconcileModelSelection(null, snapCatalog);
              refs.modelSelection = replacement;
              setModelSelection(replacement);
            }
          }
        }
      }
    },
    [refs, setModelSelection],
  );

  const applySyncedDraft = useCallback(
    (synced: NewThreadDraft, targetScope: string, opts?: { deferIfModelPickerOpen?: boolean }) => {
      if (
        refs.isProjectLaunch ||
        refs.launchedAsProject ||
        refs.preserveGlobalDraftDuringRestore
      ) {
        return;
      }
      const gen = (refs.hydrationGen += 1);
      refs.suppressDraftSync = true;

      const meaningful = hasMeaningfulNewThreadDraft(synced);
      const savedExec = synced.executorId || '';
      const savedDir = synced.cleared ? '' : synced.workingDir;
      refs.draftExecutorId = meaningful ? savedExec : '';
      refs.draftWorkingDir = meaningful ? savedDir : null;

      setPrompt(synced.cleared ? '' : synced.prompt);

      const prevTargetExec = refs.activeExecutorId;
      const prevDir = refs.workingDir;
      let targetExec = prevTargetExec;
      if (
        !synced.cleared &&
        savedExec &&
        refs.onlineRunners.some((r) => r.deviceId === savedExec)
      ) {
        targetExec = savedExec;
        refs.prevExecutorId = savedExec;
        if (refs.activeExecutorId !== savedExec) {
          setExecutorId(savedExec);
        }
      }
      const dirMatchesActiveRunner = !savedExec || !targetExec || targetExec === savedExec;
      let resolvedDir = '';
      let resolvedDirSource: 'saved' | 'draft' = 'saved';
      if (synced.cleared || !meaningful) {
        resolvedDir = targetExec ? readSavedWorkingDir(targetExec) : '';
      } else if (dirMatchesActiveRunner) {
        resolvedDir = savedDir;
        resolvedDirSource = 'draft';
      } else if (targetExec) {
        resolvedDir = readSavedWorkingDir(targetExec);
      }
      const currentSnap = targetExec ? api.getDeviceConfigSnapshot(targetExec) : null;
      let droppedIncomingDir = false;
      if (
        targetExec &&
        resolvedDir.trim() &&
        hasAuthoritativeWorkdirsSnapshot(currentSnap) &&
        currentSnap
      ) {
        noteKnownListedWorkdirs(targetScope, targetExec, currentSnap.meta.workdirs);
        const dropIfAbsent = isKnownRemovedOrListedWorkdir(targetScope, targetExec, resolvedDir);
        if (isWorkdirUnavailable(resolvedDir, currentSnap.meta.workdirs, dropIfAbsent)) {
          droppedIncomingDir = true;
          const staleDir = resolvedDir;
          resolvedDir = '';
          clearSavedWorkingDirIfMatch(targetScope, targetExec, staleDir);
          clearStaleDraftWorkingDir(refs, targetScope, targetExec, staleDir);
        }
      }
      const targetUnchanged =
        !synced.cleared &&
        Boolean(targetExec) &&
        targetExec === prevTargetExec &&
        normalizeWorkingDirPrefKey(resolvedDir) === normalizeWorkingDirPrefKey(prevDir);
      refs.workingDir = resolvedDir;
      if (!targetUnchanged || refs.workingDirSource !== 'user') {
        refs.workingDirSource = resolvedDir.trim() ? resolvedDirSource : null;
      }
      setWorkingDir(resolvedDir);
      const syncedPerm =
        meaningful && !droppedIncomingDir
          ? normalizeStoredPermissionMode(synced.permissionMode)
          : null;
      refs.draftPermissionMode = syncedPerm;

      if (!synced.cleared && syncedPerm && dirMatchesActiveRunner) {
        refs.permissionSource = 'explicit';
        setHasExplicitDraftPermission(true);
        refs.permissionMode = syncedPerm;
        setPermissionMode(syncedPerm);
      } else if (targetUnchanged && refs.permissionSource === 'retry') {
        setHasExplicitDraftPermission(
          refs.permissionMode !== null && refs.permissionMode !== 'auto',
        );
      } else if (targetUnchanged && refs.permissionSource !== 'explicit') {
        setHasExplicitDraftPermission(false);
      } else if (targetExec) {
        setHasExplicitDraftPermission(false);
        const resolvedPerm = resolveDirPermissionPreference(
          refs.threads,
          targetExec,
          resolvedDir,
        );
        refs.permissionSource = resolvedPerm.source;
        refs.permissionMode = resolvedPerm.mode;
        setPermissionMode(resolvedPerm.mode);
      } else {
        setHasExplicitDraftPermission(false);
        refs.permissionSource = null;
        refs.permissionMode = null;
        setPermissionMode(null);
      }

      const deferModel = Boolean(
        opts?.deferIfModelPickerOpen &&
          refs.openPicker === 'model' &&
          targetExec === prevTargetExec,
      );
      if (deferModel) {
        refs.draftModelSelection = meaningful ? synced.modelSelection : null;
        refs.deferredSyncedModelDraft = {
          targetScope,
          synced,
          targetExec,
          resolvedDir,
          dirMatchesActiveRunner,
        };
      } else {
        refs.deferredSyncedModelDraft = null;
        refs.dirPickShownModel = null;
        refs.draftModelSelection = meaningful ? synced.modelSelection : null;
        applySyncedModelSelection(synced, targetExec, resolvedDir, dirMatchesActiveRunner);
      }

      const metaMap = new Map<string, DraftAttachmentMeta>();
      const activeAtts = synced.cleared ? [] : synced.attachments;
      const nowMs = Date.now();
      const allowCloudDownload = refs.open;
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
          refs.savedLocalBlobs.add(att.blobId);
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

      refs.draftAttachmentMeta = metaMap;
      refs.lastPersistedAttachmentsSig = hydratable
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
      refs.hydrateDraftAttachments(hydratable, targetExec);

      for (const att of toFetchFiles) {
        void newThreadDraftStore
          .ensureAttachmentFile(targetScope, att, { allowCloudDownload })
          .then((file) => {
            if (refs.hydrationGen !== gen) return;
            if (file) {
              refs.savedLocalBlobs.add(att.blobId);
              refs.attachResolvedFile(att.blobId, file, refs.activeExecutorId);
            } else if (allowCloudDownload) {
              refs.attachResolvedFile(att.blobId, null, refs.activeExecutorId);
            }
          });
      }

      queueMicrotask(() => {
        if (refs.hydrationGen === gen) {
          refs.suppressDraftSync = false;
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
      applySyncedModelSelection,
    ],
  );

  useEffect(() => {
    if (openPicker === 'model') return;
    const pending = refs.deferredSyncedModelDraft;
    if (!pending) return;
    refs.deferredSyncedModelDraft = null;
    if (
      pending.targetScope !== accountScope ||
      refs.isProjectLaunch ||
      refs.launchedAsProject ||
      refs.preserveGlobalDraftDuringRestore ||
      refs.activeExecutorId !== pending.targetExec ||
      normalizeWorkingDirPrefKey(refs.workingDir) !==
        normalizeWorkingDirPrefKey(pending.resolvedDir)
    ) {
      return;
    }
    refs.dirPickShownModel = null;
    refs.draftModelSelection = hasMeaningfulNewThreadDraft(pending.synced)
      ? pending.synced.modelSelection
      : null;
    applySyncedModelSelection(
      pending.synced,
      pending.targetExec,
      pending.resolvedDir,
      pending.dirMatchesActiveRunner,
    );
  }, [openPicker, accountScope, applySyncedModelSelection, refs]);

  useEffect(() => {
    refs.deferredSyncedModelDraft = null;
    refs.savedLocalBlobs.clear();
    refs.draftAttachmentMeta.clear();
    refs.lastPersistedAttachmentsSig = '';
    if (!accountScope) return;
    applySyncedDraft(newThreadDraftStore.getDraft(accountScope), accountScope);
    const unsub = newThreadDraftStore.subscribe(accountScope, (remote) => {
      applySyncedDraft(remote, accountScope, { deferIfModelPickerOpen: true });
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
        !refs.projectAttachmentUploadMeta.has(item.uploaded.path)
      ) {
        refs.projectAttachmentUploadMeta.set(item.uploaded.path, {
          uploadedAt: nowMs,
          uploadedTargetDeviceId: item.targetDeviceId || refs.activeExecutorId,
        });
      }
    }
  }, [isProjectLaunch, attachments.items, refs]);

  useEffect(() => {
    if (
      !accountScope ||
      refs.suppressDraftSync ||
      submitting ||
      refs.isProjectLaunch ||
      refs.launchedAsProject ||
      refs.rehydrateGlobalOnNextOpen ||
      refs.preserveGlobalDraftDuringRestore
    ) {
      return;
    }
    if (attachmentsPersistSig === refs.lastPersistedAttachmentsSig) return;
    refs.lastPersistedAttachmentsSig = attachmentsPersistSig;

    const nowMs = Date.now();
    const nextDraftAtts: NewThreadDraftAttachment[] = attachments.items.map((item) => {
      if (item.file && !refs.savedLocalBlobs.has(item.localId)) {
        refs.savedLocalBlobs.add(item.localId);
        void newThreadDraftStore.putLocalBlob(accountScope, item.localId, item.file);
      }
      const prevMeta = refs.draftAttachmentMeta.get(item.localId);
      const uploadedPath = item.uploaded?.path;
      const uploadedAt =
        uploadedPath && prevMeta?.uploadedPath === uploadedPath && prevMeta.uploadedAt
          ? prevMeta.uploadedAt
          : uploadedPath
            ? nowMs
            : undefined;
      const uploadedTargetDeviceId = uploadedPath
        ? item.targetDeviceId || prevMeta?.uploadedTargetDeviceId || refs.activeExecutorId
        : undefined;
      const mimeType =
        item.uploaded?.mimeType ||
        item.file?.type ||
        prevMeta?.mimeType ||
        'application/octet-stream';
      const cloudStored = prevMeta?.cloudStored === true;
      refs.draftAttachmentMeta.set(item.localId, {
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
    for (const id of [...refs.savedLocalBlobs]) {
      if (!keepIds.has(id)) refs.savedLocalBlobs.delete(id);
    }
    for (const id of [...refs.draftAttachmentMeta.keys()]) {
      if (!keepIds.has(id)) refs.draftAttachmentMeta.delete(id);
    }

    newThreadDraftStore.updateDraft(
      accountScope,
      {
        ...(newThreadDraftStore.isImeComposing(accountScope) ? {} : { prompt: refs.prompt }),
        ...(newThreadDraftStore.hasDeferredImeRemote(accountScope)
          ? {}
          : readGlobalDraftTargetFields(refs)),
        attachments: nextDraftAtts,
      },
      { immediatePersist: true, immediateCloudPush: true },
    );
  }, [accountScope, attachmentsPersistSig, attachments.items, submitting, refs]);

  useEffect(() => {
    if (open) {
      refs.onRefreshRunners?.();
      if (accountScope && !isProjectLaunch) {
        refs.revalidateExpiredAttachments(isRetainedAttachmentExpired);
        const currentDraft = newThreadDraftStore.getDraft(accountScope);
        const gen = refs.hydrationGen;
        if (!currentDraft.cleared) {
          for (const att of currentDraft.attachments) {
            if (!refs.savedLocalBlobs.has(att.blobId) && att.cloudStored) {
              void newThreadDraftStore
                .ensureAttachmentFile(accountScope, att, { allowCloudDownload: true })
                .then((file) => {
                  if (refs.hydrationGen !== gen || refs.isProjectLaunch) {
                    return;
                  }
                  if (file) refs.savedLocalBlobs.add(att.blobId);
                  refs.attachResolvedFile(
                    att.blobId,
                    file,
                    refs.activeExecutorId,
                  );
                });
            }
          }
        }
        if (!api.isDraftCloudSocketConnected(accountScope)) {
          void newThreadDraftStore.pullFromCloud(accountScope);
        }
      }
    } else if (refs.wasOpen && accountScope) {
      void newThreadDraftStore.flushCloudSync(accountScope);
    }
    refs.wasOpen = open;
  }, [open, accountScope, isProjectLaunch, isRetainedAttachmentExpired, refs]);

  return { isRetainedAttachmentExpired, applySyncedDraft };
}
