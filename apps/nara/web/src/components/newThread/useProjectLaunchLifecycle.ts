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
  RetainedAttachmentExpiryCheck,
  NewThreadSetters,
} from './types';
import { EMPTY_LAUNCH_CHOICE, type NewThreadSharedRefs } from './sharedRefs';

export function useProjectLaunchLifecycle({
  open,
  autoFocus = true,
  accountScope,
  executorId,
  availableRunners,
  availableRunnerIdsKey,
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
  setters,
}: {
  open: boolean;
  autoFocus?: boolean;
  accountScope: string;
  executorId: string;
  availableRunners: readonly RunnerDevice[];
  availableRunnerIdsKey: string;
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
  setters: NewThreadSetters;
}): void {
  const {
    setOpenPicker,
    setParkedProjectDraftCount,
    setError,
    setPrompt,
    applyExternalPrompt,
    setWorkingDir,
    setExecutorId,
    setLightboxImage,
  } = setters;
  const setExternalPrompt = (nextPrompt: string) => {
    if (applyExternalPrompt) {
      applyExternalPrompt(nextPrompt);
    } else {
      refs.prompt = nextPrompt;
      setPrompt(nextPrompt);
    }
  };
  const focusTriggerKey = open && autoFocus
    ? isProjectLaunch
      ? `project:${projectLaunchKey ?? ''}`
      : `global:${restoreDraft?.nonce ?? ''}`
    : null;
  useEffect(() => {
    if (!focusTriggerKey) return;
    const timer = setTimeout(() => refs.composerRef.current?.focus('end'), 20);
    return () => clearTimeout(timer);
  }, [focusTriggerKey, refs]);
  useEffect(() => {
    if (!open) {
      setOpenPicker(null);
      resetDropZone();
      clearPendingSend();
      refs.pendingCreatedThread = null;
      refs.appliedSavedWorkdirKey = '';
      refs.appliedPreferredWorkdir = false;
      refs.activePreferredTarget = null;
      refs.pendingProjectAttachmentRestore = null;
      refs.previousAttachmentScopeKey = attachmentScopeKey;
      const prevManualRunnerId = refs.manualProjectRunnerId;
      refs.manualProjectRunnerId = null;
      refs.projectExplicitModel = null;
      refs.projectExplicitPerm = null;
      if (refs.launchedAsProject) {
        const key = refs.activeProjectDraftKey;
        if (key) {
          const { readyAttachments, pendingFiles } = collectAttachmentsForParking(
            attachments.items,
            refs.projectAttachmentUploadMeta,
            refs.activeExecutorId,
          );
          if (
            refs.prompt.trim().length > 0 ||
            readyAttachments.length > 0 ||
            pendingFiles.length > 0
          ) {
            refs.projectLaunchDrafts.set(key, {
              launch: refs.launchChoice,
              prompt: refs.prompt,
              executorId: refs.activeExecutorId,
              manualRunnerId: prevManualRunnerId,
              workingDir: refs.workingDir,
              modelSelection: refs.modelSelection,
              explicitModel: refs.selectionSource === 'explicit',
              permissionMode: refs.permissionMode,
              explicitPermission: refs.permissionSource === 'explicit',
              readyAttachments,
              pendingFiles,
            });
          } else {
            refs.projectLaunchDrafts.delete(key);
          }
          setParkedProjectDraftCount(refs.projectLaunchDrafts.size);
        }
        refs.activeProjectDraftKey = null;
        refs.launchedAsProject = false;
        refs.rehydrateGlobalOnNextOpen = true;
      }
      if (refs.preserveGlobalDraftDuringRestore) {
        const retryExec = refs.activeExecutorId;
        const retryDir = refs.workingDir.trim();
        if (retryExec && retryDir) {
          const retryKey = buildProjectLaunchKey(accountScope, retryExec, retryDir);
          const {
            readyAttachments: retryReadyAttachments,
            pendingFiles: retryPendingFiles,
          } = collectAttachmentsForParking(
            attachments.items,
            refs.projectAttachmentUploadMeta,
            retryExec,
          );
          if (
            refs.prompt.trim().length > 0 ||
            retryReadyAttachments.length > 0 ||
            retryPendingFiles.length > 0
          ) {
            refs.projectLaunchDrafts.set(retryKey, {
              launch: refs.launchChoice,
              prompt: refs.prompt,
              executorId: retryExec,
              manualRunnerId: null,
              workingDir: retryDir,
              modelSelection: refs.modelSelection,
              explicitModel: refs.selectionSource === 'explicit',
              permissionMode: refs.permissionMode,
              explicitPermission: refs.permissionSource === 'explicit',
              readyAttachments: retryReadyAttachments,
              pendingFiles: retryPendingFiles,
            });
            setParkedProjectDraftCount(refs.projectLaunchDrafts.size);
          }
        }
        refs.preserveGlobalDraftDuringRestore = false;
        refs.rehydrateGlobalOnNextOpen = true;
      }
      refs.dirPickShownModel = null;
      setLightboxImage(null);
      return;
    }
    if (!restoreDraft || refs.appliedRestoreNonce === restoreDraft.nonce) {
      setError(null);
    }
    const saved = readSavedExecutorId();
    const restoreTarget =
      restoreDraft && refs.appliedRestoreNonce !== restoreDraft.nonce
        ? availableRunners.find((r) => r.deviceId === restoreDraft.executorId)
        : undefined;
    const preferred = preferredExecutorId
      ? availableRunners.find((r) => r.deviceId === preferredExecutorId)
      : undefined;

    if (isProjectLaunch) {
      if (!refs.launchedAsProject) {
        refs.launchedAsProject = true;
        if (!refs.rehydrateGlobalOnNextOpen) refs.globalLaunchChoice = refs.launchChoice;
        refs.activeProjectDraftKey = projectLaunchKey;
        const savedProjectDraft = projectLaunchKey
          ? refs.projectLaunchDrafts.get(projectLaunchKey) ?? null
          : null;
        refs.applyLaunchChoice(savedProjectDraft?.launch ?? EMPTY_LAUNCH_CHOICE);
        if (savedProjectDraft) {
          setExternalPrompt(savedProjectDraft.prompt);
          refs.manualProjectRunnerId = savedProjectDraft.manualRunnerId;
          refs.projectExplicitModel = savedProjectDraft.explicitModel
            ? savedProjectDraft.modelSelection
            : null;
          refs.projectExplicitPerm = savedProjectDraft.explicitPermission
            ? savedProjectDraft.permissionMode
            : null;
          const desiredRunnerId =
            savedProjectDraft.manualRunnerId ?? preferredExecutorId ?? savedProjectDraft.executorId;
          const targetOnlineRunner = desiredRunnerId
            ? availableRunners.find((r) => r.deviceId === desiredRunnerId)
            : undefined;
          const targetExecForRestore = targetOnlineRunner?.deviceId ?? '';
          if (targetExecForRestore) {
            refs.activePreferredTarget = {
              executorId: targetExecForRestore,
              workingDir: savedProjectDraft.workingDir,
            };
            refs.appliedPreferredWorkdir = true;
            refs.workingDir = savedProjectDraft.workingDir;
            setWorkingDir(savedProjectDraft.workingDir);
            const hasSavedAttachments =
              savedProjectDraft.readyAttachments.length > 0 ||
              savedProjectDraft.pendingFiles.length > 0;
            const sameLiveAttachmentScope =
              refs.previousAttachmentScopeKey === attachmentScopeKey &&
              executorId === targetExecForRestore &&
              attachments.items.length > 0;
            if (sameLiveAttachmentScope) {
              refs.revalidateExpiredAttachments(isRetainedAttachmentExpired);
            } else if (hasSavedAttachments) {
              refs.pendingProjectAttachmentRestore = {
                targetExecutorId: targetExecForRestore,
                readyAttachments: savedProjectDraft.readyAttachments,
                pendingFiles: savedProjectDraft.pendingFiles,
              };
            }
          }
        } else {
          refs.projectExplicitModel = null;
          refs.projectExplicitPerm = null;
          setExternalPrompt('');
          refs.composerRef.current?.clear();
        }
      }
      if (refs.manualProjectRunnerId !== null) {
        const chosenRunner = availableRunners.find(
          (r) => r.deviceId === refs.manualProjectRunnerId,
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
          availableRunners.find((r) => r.deviceId === executorId) ??
          availableRunners.find((r) => r.deviceId === saved) ??
          availableRunners[0];
        if (fallback && fallback.deviceId !== executorId) {
          setExecutorId(fallback.deviceId);
        }
      }
      return;
    }

    const returningFromProjectLaunch = refs.rehydrateGlobalOnNextOpen;
    if (returningFromProjectLaunch && !restoreTarget) {
      refs.rehydrateGlobalOnNextOpen = false;
      refs.applyLaunchChoice(refs.globalLaunchChoice);
      if (accountScope) {
        applySyncedDraft(newThreadDraftStore.getDraft(accountScope), accountScope);
      }
    }

    const draftTarget = refs.draftExecutorId
      ? availableRunners.find((r) => r.deviceId === refs.draftExecutorId)
      : undefined;
    const savedRunner = saved ? availableRunners.find((r) => r.deviceId === saved) : undefined;
    const currentRunner = availableRunners.find((r) => r.deviceId === executorId);
    const valid = returningFromProjectLaunch
      ? (restoreTarget ?? preferred ?? draftTarget ?? savedRunner ?? currentRunner ?? availableRunners[0])
      : (restoreTarget ?? preferred ?? draftTarget ?? currentRunner ?? savedRunner ?? availableRunners[0]);
    if (valid && valid.deviceId !== executorId) {
      if (draftTarget && valid.deviceId === draftTarget.deviceId) {
        refs.prevExecutorId = valid.deviceId;
      }
      setExecutorId(valid.deviceId);
    }
  }, [
    open,
    accountScope,
    isProjectLaunch,
    projectLaunchKey,
    attachmentScopeKey,
    preferredExecutorId,
    restoreDraft,
    availableRunnerIdsKey,
    applySyncedDraft,
    isRetainedAttachmentExpired,
  ]);

  const { clearAll, restoreReadyAttachments, addFiles } = attachments;
  useEffect(() => {
    if (!open || !isProjectLaunch || !executorId || awaitingTargetExecutor) return;
    const pending = refs.pendingProjectAttachmentRestore;
    if (!pending || pending.targetExecutorId !== executorId) return;
    refs.pendingProjectAttachmentRestore = null;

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
