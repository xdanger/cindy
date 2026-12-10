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
  type SharedPermissionMode,
} from '../../permissionMode';
import type { RunnerDevice } from '../../types';
import { readSavedDirPermissionMode } from './prefs';
import type {
  ComposerAttachmentsController,
  NewThreadSharedRefs,
  StateSetter,
} from './types';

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
  setPrompt,
  setWorkingDir,
  setError,
  setModelSelection,
  setHasExplicitDraftPermission,
  setPermissionMode,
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
  setPrompt: StateSetter<string>;
  setWorkingDir: StateSetter<string>;
  setError: StateSetter<string | null>;
  setModelSelection: StateSetter<ModelSelectionState | null>;
  setHasExplicitDraftPermission: StateSetter<boolean>;
  setPermissionMode: StateSetter<SharedPermissionMode | null>;
}): void {
  useEffect(() => {
    if (!open) return;
    if (restoreDraft && refs.appliedRestoreNonceRef.current !== restoreDraft.nonce) {
      const targetOnline = onlineRunners.some((r) => r.deviceId === restoreDraft.executorId);
      if (targetOnline && executorId !== restoreDraft.executorId) return;
      refs.appliedRestoreNonceRef.current = restoreDraft.nonce;
      refs.activePreferredTargetRef.current = null;
      refs.restoreStashedOnNextOpenRef.current = false;
      refs.prevExecutorIdRef.current = executorId;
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
        accountScope && refs.rehydrateGlobalOnNextOpenRef.current
          ? newThreadDraftStore.getDraft(accountScope)
          : null;
      const hasUntouchedGlobalDraft = Boolean(
        persistedGlobalDraft && hasMeaningfulNewThreadDraft(persistedGlobalDraft),
      );
      if (hasUntouchedGlobalDraft) {
        refs.preserveGlobalDraftDuringRestoreRef.current = true;
      } else if (hasExistingDraft && differsFromRestore && !refs.stashedDraftRef.current) {
        refs.stashedDraftRef.current = {
          executorId,
          prompt,
          workingDir,
          modelSelection,
          permissionMode:
            showPermissionMenu && refs.permissionSourceRef.current === 'explicit'
              ? refs.permissionModeRef.current
              : null,
          attachments: existingUploadedFiles,
        };
      }
      refs.rehydrateGlobalOnNextOpenRef.current = false;
      setPrompt(nextPrompt);
      const restoredDir = restoreDraft.workingDir ?? '';
      refs.workingDirRef.current = restoredDir;
      setWorkingDir(restoredDir);
      setError(restoreDraft.error ?? null);
      if (!refs.preserveGlobalDraftDuringRestoreRef.current) {
        refs.draftExecutorIdRef.current = executorId;
        refs.draftWorkingDirRef.current = restoredDir;
      }
      if (restoreDraft.modelSelection) {
        refs.desiredSelectionRef.current = restoreDraft.modelSelection;
        refs.selectionSourceRef.current = 'explicit';
        if (!refs.preserveGlobalDraftDuringRestoreRef.current) {
          refs.draftModelSelectionRef.current = restoreDraft.modelSelection;
        }
        refs.modelSelectionRef.current = restoreDraft.modelSelection;
        setModelSelection(restoreDraft.modelSelection);
      }
      const sameDevice = executorId === restoreDraft.executorId;
      const restoredPerm = normalizeStoredPermissionMode(restoreDraft.permissionMode);
      const appliedRestoredPerm = sameDevice ? restoredPerm : null;
      if (appliedRestoredPerm) {
        refs.permissionSourceRef.current = 'explicit';
        setHasExplicitDraftPermission(true);
        if (!refs.preserveGlobalDraftDuringRestoreRef.current) {
          refs.draftPermissionModeRef.current = appliedRestoredPerm;
        }
        refs.permissionModeRef.current = appliedRestoredPerm;
        setPermissionMode(appliedRestoredPerm);
      } else {
        setHasExplicitDraftPermission(false);
        if (!refs.preserveGlobalDraftDuringRestoreRef.current) {
          refs.draftPermissionModeRef.current = null;
        }
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, restoredDir)
          : null;
        refs.permissionSourceRef.current = dirSavedPerm ? 'dir-saved' : null;
        refs.permissionModeRef.current = dirSavedPerm;
        setPermissionMode(dirSavedPerm);
      }
      attachments.restoreReadyAttachments(restoreDraft.attachments ?? [], executorId, {
        reupload: Boolean(restoreDraft.keepProtected) || !sameDevice,
      });
      if (accountScope && !refs.preserveGlobalDraftDuringRestoreRef.current) {
        newThreadDraftStore.updateDraft(
          accountScope,
          {
            prompt: nextPrompt,
            executorId,
            workingDir: restoreDraft.workingDir ?? '',
            modelSelection: restoreDraft.modelSelection ?? modelSelection,
            permissionMode: appliedRestoredPerm,
          },
          { immediatePersist: true, immediateCloudPush: true },
        );
      }
      refs.onConsumeRestoreDraftRef.current?.();
      return;
    }

    if (
      !restoreDraft &&
      !isProjectLaunch &&
      refs.restoreStashedOnNextOpenRef.current &&
      refs.stashedDraftRef.current
    ) {
      const stashed = refs.stashedDraftRef.current;
      refs.stashedDraftRef.current = null;
      refs.restoreStashedOnNextOpenRef.current = false;
      setPrompt(stashed.prompt);
      refs.workingDirRef.current = stashed.workingDir;
      setWorkingDir(stashed.workingDir);
      refs.draftExecutorIdRef.current = executorId;
      refs.draftWorkingDirRef.current = stashed.workingDir;
      if (stashed.modelSelection) {
        refs.desiredSelectionRef.current = stashed.modelSelection;
        refs.selectionSourceRef.current = 'explicit';
        refs.draftModelSelectionRef.current = stashed.modelSelection;
        refs.modelSelectionRef.current = stashed.modelSelection;
        setModelSelection(stashed.modelSelection);
      }
      const stashedSameDevice = executorId === stashed.executorId;
      const appliedStashedPerm = stashedSameDevice ? stashed.permissionMode : null;
      if (appliedStashedPerm) {
        refs.permissionSourceRef.current = 'explicit';
        setHasExplicitDraftPermission(true);
        refs.draftPermissionModeRef.current = appliedStashedPerm;
        refs.permissionModeRef.current = appliedStashedPerm;
        setPermissionMode(appliedStashedPerm);
      } else {
        setHasExplicitDraftPermission(false);
        refs.draftPermissionModeRef.current = null;
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, stashed.workingDir)
          : null;
        refs.permissionSourceRef.current = dirSavedPerm ? 'dir-saved' : null;
        refs.permissionModeRef.current = dirSavedPerm;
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
