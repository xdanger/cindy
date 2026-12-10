import { useEffect } from 'react';
import {
  isUploadedRefReusable,
  newThreadDraftStore,
  type NewThreadDraft,
} from '../../newThreadDraftStore';
import type { NewThreadDraftRestore } from '../../pendingThreadCreation';
import type { RunnerDevice } from '../../types';
import {
  buildProjectLaunchKey,
  collectAttachmentsForParking,
  readSavedExecutorId,
} from './prefs';
import type {
  ComposerAttachmentsController,
  LightboxSetter,
  NewThreadSharedRefs,
  OpenComposerPicker,
  RetainedAttachmentExpiryCheck,
  StateSetter,
} from './types';

export function useProjectLaunchLifecycle({
  open,
  accountScope,
  executorId,
  onlineRunners,
  onlineRunnerIdsKey,
  isProjectLaunch,
  projectLaunchKey,
  attachmentScopeKey,
  awaitingTargetExecutor,
  preferredExecutorId,
  restoreDraft,
  attachments,
  resetDropZone,
  clearPendingSend,
  applySyncedDraft,
  isRetainedAttachmentExpired,
  refs,
  setOpenPicker,
  setParkedProjectDraftCount,
  setError,
  setPrompt,
  setWorkingDir,
  setExecutorId,
  setLightboxImage,
}: {
  open: boolean;
  accountScope: string;
  executorId: string;
  onlineRunners: readonly RunnerDevice[];
  onlineRunnerIdsKey: string;
  isProjectLaunch: boolean;
  projectLaunchKey: string | null;
  attachmentScopeKey: string;
  awaitingTargetExecutor: boolean;
  preferredExecutorId: string | null | undefined;
  restoreDraft: NewThreadDraftRestore | null | undefined;
  attachments: ComposerAttachmentsController;
  resetDropZone: () => void;
  clearPendingSend: () => void;
  applySyncedDraft: (synced: NewThreadDraft, targetScope: string) => void;
  isRetainedAttachmentExpired: RetainedAttachmentExpiryCheck;
  refs: NewThreadSharedRefs;
  setOpenPicker: StateSetter<OpenComposerPicker>;
  setParkedProjectDraftCount: StateSetter<number>;
  setError: StateSetter<string | null>;
  setPrompt: StateSetter<string>;
  setWorkingDir: StateSetter<string>;
  setExecutorId: StateSetter<string>;
  setLightboxImage: LightboxSetter;
}): void {
  useEffect(() => {
    if (!open) {
      setOpenPicker(null);
      resetDropZone();
      clearPendingSend();
      refs.pendingCreatedThreadRef.current = null;
      refs.appliedSavedWorkdirKeyRef.current = '';
      refs.appliedPreferredWorkdirRef.current = false;
      refs.activePreferredTargetRef.current = null;
      refs.pendingProjectAttachmentRestoreRef.current = null;
      refs.previousAttachmentScopeKeyRef.current = attachmentScopeKey;
      const prevManualRunnerId = refs.manualProjectRunnerIdRef.current;
      refs.manualProjectRunnerIdRef.current = null;
      refs.projectExplicitModelRef.current = null;
      refs.projectExplicitPermRef.current = null;
      if (refs.launchedAsProjectRef.current) {
        const key = refs.activeProjectDraftKeyRef.current;
        if (key) {
          const { readyAttachments, pendingFiles } = collectAttachmentsForParking(
            attachments.items,
            refs.projectAttachmentUploadMetaRef.current,
            refs.activeExecutorIdRef.current,
          );
          if (
            refs.promptRef.current.trim().length > 0 ||
            readyAttachments.length > 0 ||
            pendingFiles.length > 0
          ) {
            refs.projectLaunchDraftsRef.current.set(key, {
              prompt: refs.promptRef.current,
              executorId: refs.activeExecutorIdRef.current,
              manualRunnerId: prevManualRunnerId,
              workingDir: refs.workingDirRef.current,
              modelSelection: refs.modelSelectionRef.current,
              explicitModel: refs.selectionSourceRef.current === 'explicit',
              permissionMode: refs.permissionModeRef.current,
              explicitPermission: refs.permissionSourceRef.current === 'explicit',
              readyAttachments,
              pendingFiles,
            });
          } else {
            refs.projectLaunchDraftsRef.current.delete(key);
          }
          setParkedProjectDraftCount(refs.projectLaunchDraftsRef.current.size);
        }
        refs.activeProjectDraftKeyRef.current = null;
        refs.launchedAsProjectRef.current = false;
        refs.rehydrateGlobalOnNextOpenRef.current = true;
      }
      if (refs.preserveGlobalDraftDuringRestoreRef.current) {
        const retryExec = refs.activeExecutorIdRef.current;
        const retryDir = refs.workingDirRef.current.trim();
        if (retryExec && retryDir) {
          const retryKey = buildProjectLaunchKey(accountScope, retryExec, retryDir);
          const {
            readyAttachments: retryReadyAttachments,
            pendingFiles: retryPendingFiles,
          } = collectAttachmentsForParking(
            attachments.items,
            refs.projectAttachmentUploadMetaRef.current,
            retryExec,
          );
          if (
            refs.promptRef.current.trim().length > 0 ||
            retryReadyAttachments.length > 0 ||
            retryPendingFiles.length > 0
          ) {
            refs.projectLaunchDraftsRef.current.set(retryKey, {
              prompt: refs.promptRef.current,
              executorId: retryExec,
              manualRunnerId: null,
              workingDir: retryDir,
              modelSelection: refs.modelSelectionRef.current,
              explicitModel: refs.selectionSourceRef.current === 'explicit',
              permissionMode: refs.permissionModeRef.current,
              explicitPermission: refs.permissionSourceRef.current === 'explicit',
              readyAttachments: retryReadyAttachments,
              pendingFiles: retryPendingFiles,
            });
            setParkedProjectDraftCount(refs.projectLaunchDraftsRef.current.size);
          }
        }
        refs.preserveGlobalDraftDuringRestoreRef.current = false;
        refs.rehydrateGlobalOnNextOpenRef.current = true;
      }
      refs.dirPickShownModelRef.current = null;
      setLightboxImage(null);
      return;
    }
    if (!restoreDraft || refs.appliedRestoreNonceRef.current === restoreDraft.nonce) {
      setError(null);
    }
    const saved = readSavedExecutorId();
    const restoreTarget =
      restoreDraft && refs.appliedRestoreNonceRef.current !== restoreDraft.nonce
        ? onlineRunners.find((r) => r.deviceId === restoreDraft.executorId)
        : undefined;
    const preferred = preferredExecutorId
      ? onlineRunners.find((r) => r.deviceId === preferredExecutorId)
      : undefined;

    if (isProjectLaunch) {
      if (!refs.launchedAsProjectRef.current) {
        refs.launchedAsProjectRef.current = true;
        refs.activeProjectDraftKeyRef.current = projectLaunchKey;
        const savedProjectDraft = projectLaunchKey
          ? refs.projectLaunchDraftsRef.current.get(projectLaunchKey) ?? null
          : null;
        if (savedProjectDraft) {
          setPrompt(savedProjectDraft.prompt);
          refs.manualProjectRunnerIdRef.current = savedProjectDraft.manualRunnerId;
          refs.projectExplicitModelRef.current = savedProjectDraft.explicitModel
            ? savedProjectDraft.modelSelection
            : null;
          refs.projectExplicitPermRef.current = savedProjectDraft.explicitPermission
            ? savedProjectDraft.permissionMode
            : null;
          const desiredRunnerId =
            savedProjectDraft.manualRunnerId ?? preferredExecutorId ?? savedProjectDraft.executorId;
          const targetOnlineRunner = desiredRunnerId
            ? onlineRunners.find((r) => r.deviceId === desiredRunnerId)
            : undefined;
          const targetExecForRestore = targetOnlineRunner?.deviceId ?? '';
          if (targetExecForRestore) {
            refs.activePreferredTargetRef.current = {
              executorId: targetExecForRestore,
              workingDir: savedProjectDraft.workingDir,
            };
            refs.appliedPreferredWorkdirRef.current = true;
            refs.workingDirRef.current = savedProjectDraft.workingDir;
            setWorkingDir(savedProjectDraft.workingDir);
            const hasSavedAttachments =
              savedProjectDraft.readyAttachments.length > 0 ||
              savedProjectDraft.pendingFiles.length > 0;
            const sameLiveAttachmentScope =
              refs.previousAttachmentScopeKeyRef.current === attachmentScopeKey &&
              executorId === targetExecForRestore &&
              attachments.items.length > 0;
            if (sameLiveAttachmentScope) {
              refs.revalidateExpiredAttachmentsRef.current(isRetainedAttachmentExpired);
            } else if (hasSavedAttachments) {
              refs.pendingProjectAttachmentRestoreRef.current = {
                targetExecutorId: targetExecForRestore,
                readyAttachments: savedProjectDraft.readyAttachments,
                pendingFiles: savedProjectDraft.pendingFiles,
              };
            }
          }
        } else {
          refs.projectExplicitModelRef.current = null;
          refs.projectExplicitPermRef.current = null;
          setPrompt('');
          refs.composerRef.current?.clear();
        }
      }
      if (refs.manualProjectRunnerIdRef.current !== null) {
        const chosenRunner = onlineRunners.find(
          (r) => r.deviceId === refs.manualProjectRunnerIdRef.current,
        );
        const nextExec = chosenRunner ? chosenRunner.deviceId : '';
        if (nextExec !== executorId) {
          setExecutorId(nextExec);
        }
      } else if (preferredExecutorId) {
        const nextExec = preferred ? preferred.deviceId : '';
        if (nextExec !== executorId) {
          setExecutorId(nextExec);
        }
      } else {
        const fallback =
          onlineRunners.find((r) => r.deviceId === executorId) ??
          onlineRunners.find((r) => r.deviceId === saved) ??
          onlineRunners[0];
        if (fallback && fallback.deviceId !== executorId) {
          setExecutorId(fallback.deviceId);
        }
      }
      setTimeout(() => refs.composerRef.current?.focus('end'), 20);
      return;
    }

    const returningFromProjectLaunch = refs.rehydrateGlobalOnNextOpenRef.current;
    if (returningFromProjectLaunch && !restoreTarget) {
      refs.rehydrateGlobalOnNextOpenRef.current = false;
      if (accountScope) {
        applySyncedDraft(newThreadDraftStore.getDraft(accountScope), accountScope);
      }
    }

    const draftTarget = refs.draftExecutorIdRef.current
      ? onlineRunners.find((r) => r.deviceId === refs.draftExecutorIdRef.current)
      : undefined;
    const savedRunner = saved ? onlineRunners.find((r) => r.deviceId === saved) : undefined;
    const currentRunner = onlineRunners.find((r) => r.deviceId === executorId);
    const valid = returningFromProjectLaunch
      ? (restoreTarget ?? preferred ?? draftTarget ?? savedRunner ?? currentRunner ?? onlineRunners[0])
      : (restoreTarget ?? preferred ?? draftTarget ?? currentRunner ?? savedRunner ?? onlineRunners[0]);
    if (valid && valid.deviceId !== executorId) {
      if (draftTarget && valid.deviceId === draftTarget.deviceId) {
        refs.prevExecutorIdRef.current = valid.deviceId;
      }
      setExecutorId(valid.deviceId);
    }
    setTimeout(() => refs.composerRef.current?.focus('end'), 20);
  }, [
    open,
    accountScope,
    isProjectLaunch,
    projectLaunchKey,
    attachmentScopeKey,
    preferredExecutorId,
    restoreDraft,
    onlineRunnerIdsKey,
    applySyncedDraft,
    isRetainedAttachmentExpired,
  ]);

  const { clearAll, restoreReadyAttachments, addFiles } = attachments;
  useEffect(() => {
    if (!open || !isProjectLaunch || !executorId || awaitingTargetExecutor) return;
    const pending = refs.pendingProjectAttachmentRestoreRef.current;
    if (!pending || pending.targetExecutorId !== executorId) return;
    refs.pendingProjectAttachmentRestoreRef.current = null;

    if (pending.readyAttachments.length > 0) {
      const nowMs = Date.now();
      const allReusable = pending.readyAttachments.every((att) =>
        isUploadedRefReusable(
          {
            uploaded: att.uploaded,
            uploadedTargetDeviceId: att.uploadedTargetDeviceId,
            uploadedAt: att.uploadedAt,
          },
          executorId,
          nowMs,
        ),
      );
      restoreReadyAttachments(
        pending.readyAttachments.map((att) => ({
          file: att.file,
          uploaded: att.uploaded,
        })),
        executorId,
        { reupload: !allReusable },
      );
    } else {
      clearAll({ discardRemote: false });
    }
    if (pending.pendingFiles.length > 0) {
      addFiles(pending.pendingFiles);
    }
  }, [
    open,
    isProjectLaunch,
    executorId,
    awaitingTargetExecutor,
    clearAll,
    restoreReadyAttachments,
    addFiles,
  ]);
}
