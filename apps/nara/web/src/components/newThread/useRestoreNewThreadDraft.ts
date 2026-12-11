import { useEffect } from 'react';
import type { ModelSelectionState } from '../../modelPicker';
import {
  hasMeaningfulNewThreadDraft,
  newThreadDraftStore,
} from '../../newThreadDraftStore';
import type {
  NewThreadDraftRestore,
  PreservedDraftAttachment,
} from '../../pendingThreadCreation';
import {
  normalizeStoredPermissionMode,
} from '../../permissionMode';
import type { RunnerDevice } from '../../types';
import { readSavedDirPermissionMode } from './prefs';
import type {
  ComposerAttachmentsController,
  NewThreadSetters,
} from './types';
import type { NewThreadSharedRefs } from './sharedRefs';

export function useRestoreNewThreadDraft({
  open,
  accountScope,
  restoreDraft,
  isProjectLaunch,
  executorId,
  onlineRunners,
  attachments,
  prompt,
  workingDir,
  modelSelection,
  showPermissionMenu,
  refs,
  setters,
}: {
  open: boolean;
  accountScope: string;
  restoreDraft: NewThreadDraftRestore | null | undefined;
  isProjectLaunch: boolean;
  executorId: string;
  onlineRunners: readonly RunnerDevice[];
  attachments: ComposerAttachmentsController;
  prompt: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  showPermissionMenu: boolean;
  refs: NewThreadSharedRefs;
  setters: NewThreadSetters;
}): void {
  const { setPrompt, setWorkingDir, setError, setModelSelection, setHasExplicitDraftPermission, setPermissionMode } = setters;
  useEffect(() => {
    if (!open) return;
    if (restoreDraft && refs.appliedRestoreNonce !== restoreDraft.nonce) {
      const targetOnline = onlineRunners.some((r) => r.deviceId === restoreDraft.executorId);
      if (targetOnline && executorId !== restoreDraft.executorId) return;
      refs.appliedRestoreNonce = restoreDraft.nonce;
      refs.activePreferredTarget = null;
      refs.restoreStashedOnNextOpen = false;
      refs.prevExecutorId = executorId;
      const nextPrompt = restoreDraft.prompt ?? '';
      const existingUploadedFiles: PreservedDraftAttachment[] = attachments.items
        .filter((item): item is typeof item & { uploaded: NonNullable<typeof item.uploaded> } =>
          Boolean(item.uploaded),
        )
        .map((item) => ({ file: item.file, uploaded: item.uploaded }));
      const hasExistingDraft = prompt.trim().length > 0 || existingUploadedFiles.length > 0;
      const differsFromRestore =
        prompt.trim() !== nextPrompt.trim() || existingUploadedFiles.length > 0;
      const persistedGlobalDraft =
        accountScope && refs.rehydrateGlobalOnNextOpen
          ? newThreadDraftStore.getDraft(accountScope)
          : null;
      const hasUntouchedGlobalDraft = Boolean(
        persistedGlobalDraft && hasMeaningfulNewThreadDraft(persistedGlobalDraft),
      );
      if (hasUntouchedGlobalDraft) {
        refs.preserveGlobalDraftDuringRestore = true;
      } else if (hasExistingDraft && differsFromRestore && !refs.stashedDraft) {
        refs.stashedDraft = {
          executorId,
          prompt,
          workingDir,
          modelSelection,
          permissionMode:
            showPermissionMenu && refs.permissionSource === 'explicit'
              ? refs.permissionMode
              : null,
          attachments: existingUploadedFiles,
        };
      }
      refs.rehydrateGlobalOnNextOpen = false;
      setPrompt(nextPrompt);
      const restoredDir = restoreDraft.workingDir ?? '';
      refs.workingDir = restoredDir;
      refs.workingDirSource = restoredDir.trim() ? 'user' : null;
      setWorkingDir(restoredDir);
      setError(restoreDraft.error ?? null);
      if (!refs.preserveGlobalDraftDuringRestore) {
        refs.draftExecutorId = executorId;
        refs.draftWorkingDir = restoredDir;
      }
      if (restoreDraft.modelSelection) {
        refs.desiredSelection = restoreDraft.modelSelection;
        refs.selectionSource = 'explicit';
        if (!refs.preserveGlobalDraftDuringRestore) {
          refs.draftModelSelection = restoreDraft.modelSelection;
        }
        refs.modelSelection = restoreDraft.modelSelection;
        setModelSelection(restoreDraft.modelSelection);
      }
      const sameDevice = executorId === restoreDraft.executorId;
      const restoredPerm = normalizeStoredPermissionMode(restoreDraft.permissionMode);
      const appliedRestoredPerm = sameDevice ? restoredPerm : null;
      const isExplicitRestoredPerm =
        appliedRestoredPerm !== null && restoreDraft.rememberPermissionMode !== false;
      if (isExplicitRestoredPerm) {
        refs.permissionSource = 'explicit';
        setHasExplicitDraftPermission(true);
        if (!refs.preserveGlobalDraftDuringRestore) {
          refs.draftPermissionMode = appliedRestoredPerm;
        }
        refs.permissionMode = appliedRestoredPerm;
        setPermissionMode(appliedRestoredPerm);
      } else if (appliedRestoredPerm) {
        setHasExplicitDraftPermission(appliedRestoredPerm !== 'auto');
        if (!refs.preserveGlobalDraftDuringRestore) {
          refs.draftPermissionMode = null;
        }
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, restoredDir)
          : null;
        refs.permissionSource = dirSavedPerm === appliedRestoredPerm ? 'dir-saved' : 'dir-thread';
        refs.permissionMode = appliedRestoredPerm;
        setPermissionMode(appliedRestoredPerm);
      } else {
        setHasExplicitDraftPermission(false);
        if (!refs.preserveGlobalDraftDuringRestore) {
          refs.draftPermissionMode = null;
        }
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, restoredDir)
          : null;
        refs.permissionSource = dirSavedPerm ? 'dir-saved' : null;
        refs.permissionMode = dirSavedPerm;
        setPermissionMode(dirSavedPerm);
      }
      attachments.restoreReadyAttachments(restoreDraft.attachments ?? [], executorId, {
        reupload: Boolean(restoreDraft.keepProtected) || !sameDevice,
      });
      if (accountScope && !refs.preserveGlobalDraftDuringRestore) {
        newThreadDraftStore.updateDraft(
          accountScope,
          {
            prompt: nextPrompt,
            executorId,
            workingDir: restoreDraft.workingDir ?? '',
            modelSelection: restoreDraft.modelSelection ?? modelSelection,
            permissionMode: isExplicitRestoredPerm ? appliedRestoredPerm : null,
          },
          { immediatePersist: true, immediateCloudPush: true },
        );
      }
      refs.onConsumeRestoreDraft?.();
      return;
    }

    if (
      !restoreDraft &&
      !isProjectLaunch &&
      refs.restoreStashedOnNextOpen &&
      refs.stashedDraft
    ) {
      const stashed = refs.stashedDraft;
      refs.stashedDraft = null;
      refs.restoreStashedOnNextOpen = false;
      setPrompt(stashed.prompt);
      refs.workingDir = stashed.workingDir;
      refs.workingDirSource = stashed.workingDir.trim() ? 'user' : null;
      setWorkingDir(stashed.workingDir);
      refs.draftExecutorId = executorId;
      refs.draftWorkingDir = stashed.workingDir;
      if (stashed.modelSelection) {
        refs.desiredSelection = stashed.modelSelection;
        refs.selectionSource = 'explicit';
        refs.draftModelSelection = stashed.modelSelection;
        refs.modelSelection = stashed.modelSelection;
        setModelSelection(stashed.modelSelection);
      }
      const stashedSameDevice = executorId === stashed.executorId;
      const appliedStashedPerm = stashedSameDevice ? stashed.permissionMode : null;
      if (appliedStashedPerm) {
        refs.permissionSource = 'explicit';
        setHasExplicitDraftPermission(true);
        refs.draftPermissionMode = appliedStashedPerm;
        refs.permissionMode = appliedStashedPerm;
        setPermissionMode(appliedStashedPerm);
      } else {
        setHasExplicitDraftPermission(false);
        refs.draftPermissionMode = null;
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, stashed.workingDir)
          : null;
        refs.permissionSource = dirSavedPerm ? 'dir-saved' : null;
        refs.permissionMode = dirSavedPerm;
        setPermissionMode(dirSavedPerm);
      }
      if (stashed.attachments.length > 0) {
        attachments.restoreReadyAttachments(stashed.attachments, executorId, {
          reupload: !stashedSameDevice,
        });
      }
      if (accountScope) {
        newThreadDraftStore.updateDraft(
          accountScope,
          {
            prompt: stashed.prompt,
            executorId,
            workingDir: stashed.workingDir,
            modelSelection: stashed.modelSelection ?? modelSelection,
            permissionMode: appliedStashedPerm,
          },
          { immediatePersist: true, immediateCloudPush: true },
        );
      }
    }
  }, [
    open,
    accountScope,
    restoreDraft,
    executorId,
    onlineRunners,
    attachments,
    prompt,
    workingDir,
    modelSelection,
    showPermissionMenu,
  ]);
}
