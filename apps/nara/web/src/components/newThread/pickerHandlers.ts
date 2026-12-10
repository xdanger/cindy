import {
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
  type ModelPickerCatalog,
  type ModelSelectionState,
} from '../../modelPicker';
import { normalizeWorkingDirPrefKey } from '../../net/localCache';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import type { SharedPermissionMode } from '../../permissionMode';
import type { UnifiedThread } from '../../types';
import {
  readSavedDirModelSelection,
  readSavedWorkingDir,
  resolveDirPermissionPreference,
  writeSavedExecutorId,
  writeSavedModelSelection,
  writeSavedPermissionMode,
  writeSavedWorkingDir,
} from './prefs';
import { readGlobalDraftTargetFields } from './sharedRefs';
import type {
  ComposerAttachmentsController,
  NewThreadSharedRefs,
  ShownModelSnapshot,
  StateSetter,
} from './types';

export interface NewThreadPickerHandlers {
  handlePromptChange: (nextValue: string) => void;
  handleRetryAttachment: (id: string) => void;
  handleSelectDevice: (nextId: string) => void;
  handleSelectWorkdir: (nextDir: string) => void;
  handleSelectModel: (next: ModelSelectionState) => void;
  handleSelectPermissionMode: (next: SharedPermissionMode) => void;
}

export function createNewThreadPickerHandlers({
  accountScope,
  executorId,
  submitting,
  catalog,
  threads,
  currentShownModel,
  attachments,
  invalidatePendingSend,
  clearPendingSend,
  refs,
  setPrompt,
  setExecutorId,
  setWorkingDir,
  setModelSelection,
  setPermissionMode,
  setHasExplicitDraftPermission,
}: {
  accountScope: string;
  executorId: string;
  submitting: boolean;
  catalog: ModelPickerCatalog;
  threads: readonly UnifiedThread[];
  currentShownModel: ShownModelSnapshot | null;
  attachments: ComposerAttachmentsController;
  invalidatePendingSend: () => void;
  clearPendingSend: () => void;
  refs: NewThreadSharedRefs;
  setPrompt: StateSetter<string>;
  setExecutorId: StateSetter<string>;
  setWorkingDir: StateSetter<string>;
  setModelSelection: StateSetter<ModelSelectionState | null>;
  setPermissionMode: StateSetter<SharedPermissionMode | null>;
  setHasExplicitDraftPermission: StateSetter<boolean>;
}): NewThreadPickerHandlers {
  const canPersistGlobalDraft = () =>
    Boolean(
      accountScope &&
        !refs.suppressDraftSyncRef.current &&
        !refs.isProjectLaunchRef.current &&
        !refs.preserveGlobalDraftDuringRestoreRef.current,
    );

  const hasNonEmptyDraftContent = () =>
    refs.promptRef.current.trim().length > 0 ||
    refs.workingDirRef.current.trim().length > 0 ||
    attachments.items.length > 0;

  const handleSelectModel = (next: ModelSelectionState) => {
    refs.dirPickShownModelRef.current = null;
    refs.desiredSelectionRef.current = next;
    refs.selectionSourceRef.current = 'explicit';
    if (refs.isProjectLaunchRef.current) {
      refs.projectExplicitModelRef.current = next;
    } else if (!refs.preserveGlobalDraftDuringRestoreRef.current) {
      refs.draftModelSelectionRef.current = next;
    }
    refs.pendingCreatedThreadRef.current = null;
    refs.modelSelectionRef.current = next;
    setModelSelection(next);
    if (executorId) writeSavedModelSelection(accountScope, executorId, refs.workingDirRef.current, next);
    if (canPersistGlobalDraft() && hasNonEmptyDraftContent()) {
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId,
          workingDir: refs.workingDirRef.current,
          modelSelection: next,
        },
        { immediatePersist: true },
      );
    }
  };

  const handleSelectPermissionMode = (next: SharedPermissionMode) => {
    refs.permissionSourceRef.current = 'explicit';
    setHasExplicitDraftPermission(true);
    if (refs.isProjectLaunchRef.current) {
      refs.projectExplicitPermRef.current = next;
    } else if (!refs.preserveGlobalDraftDuringRestoreRef.current) {
      refs.draftPermissionModeRef.current = next;
    }
    refs.pendingCreatedThreadRef.current = null;
    refs.permissionModeRef.current = next;
    setPermissionMode(next);
    if (executorId) writeSavedPermissionMode(executorId, refs.workingDirRef.current, next);
    if (canPersistGlobalDraft() && hasNonEmptyDraftContent()) {
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId,
          workingDir: refs.workingDirRef.current,
          permissionMode: next,
        },
        { immediatePersist: true },
      );
    }
  };

  const handlePromptChange = (nextValue: string) => {
    if (submitting) return;
    invalidatePendingSend();
    setPrompt(nextValue);
    if (canPersistGlobalDraft()) {
      newThreadDraftStore.updateDraft(accountScope, {
        prompt: nextValue,
        ...readGlobalDraftTargetFields(refs),
      });
    }
  };

  const handleRetryAttachment = (id: string) => {
    const target = attachments.items.find((entry) => entry.localId === id);
    if (target && !target.file && accountScope) {
      const currentDraft = newThreadDraftStore.getDraft(accountScope);
      const draftAtt = currentDraft.attachments.find((a) => a.blobId === id);
      if (draftAtt && draftAtt.cloudStored) {
        attachments.markDownloading(id);
        const gen = refs.hydrationGenRef.current;
        void newThreadDraftStore
          .ensureAttachmentFile(accountScope, draftAtt, { allowCloudDownload: true })
          .then((file) => {
            if (refs.hydrationGenRef.current !== gen) return;
            if (file) refs.savedLocalBlobsRef.current.add(id);
            refs.attachResolvedFileRef.current(id, file, refs.activeExecutorIdRef.current);
          });
        return;
      }
    }
    attachments.retryItem(id);
  };

  const handleSelectDevice = (nextId: string) => {
    const changed = nextId !== executorId;
    if (changed) {
      refs.activePreferredTargetRef.current = null;
      if (refs.isProjectLaunchRef.current) {
        refs.manualProjectRunnerIdRef.current = nextId;
        refs.projectExplicitModelRef.current = null;
        refs.projectExplicitPermRef.current = null;
      }
      clearPendingSend();
      refs.pendingCreatedThreadRef.current = null;
      if (!refs.isProjectLaunchRef.current && !refs.preserveGlobalDraftDuringRestoreRef.current) {
        refs.draftExecutorIdRef.current = nextId;
        refs.draftWorkingDirRef.current = null;
        refs.draftModelSelectionRef.current = null;
        refs.draftPermissionModeRef.current = null;
      }
      setWorkingDir('');
    }
    setExecutorId(nextId);
    if (!refs.isProjectLaunchRef.current && !refs.preserveGlobalDraftDuringRestoreRef.current) {
      writeSavedExecutorId(nextId);
    }
    if (changed && canPersistGlobalDraft() && hasNonEmptyDraftContent()) {
      const nextDir = readSavedWorkingDir(nextId);
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId: nextId,
          workingDir: nextDir,
          modelSelection: null,
          permissionMode: null,
        },
        { immediatePersist: true },
      );
    }
  };

  const handleSelectWorkdir = (nextDir: string) => {
    refs.activePreferredTargetRef.current = null;
    const prevDir = refs.workingDirRef.current;
    const dirChanged =
      normalizeWorkingDirPrefKey(nextDir) !== normalizeWorkingDirPrefKey(prevDir);
    if (nextDir !== prevDir) {
      refs.pendingCreatedThreadRef.current = null;
    }
    refs.workingDirRef.current = nextDir;
    setWorkingDir(nextDir);
    writeSavedWorkingDir(executorId, nextDir);

    if (dirChanged) {
      if (refs.isProjectLaunchRef.current) {
        refs.projectExplicitModelRef.current = null;
        refs.projectExplicitPermRef.current = null;
      }
      refs.dirPickShownModelRef.current = {
        executorId,
        shown: currentShownModel ?? refs.dirPickShownModelRef.current?.shown ?? null,
      };
    }

    let nextModel = refs.modelSelectionRef.current;
    if (dirChanged && executorId) {
      const dirSaved = readSavedDirModelSelection(executorId, nextDir);
      if (dirSaved) {
        const reconciled =
          catalog.allItems.length > 0
            ? reconcileModelSelection(dirSaved, catalog, { allowFallback: false })
            : dirSaved;
        refs.desiredSelectionRef.current = dirSaved;
        refs.selectionSourceRef.current = 'dir-saved';
        refs.draftModelSelectionRef.current = null;
        nextModel = reconciled;
        refs.modelSelectionRef.current = reconciled;
        setModelSelection(reconciled);
      } else if (catalog.allItems.length > 0) {
        const threadMatch = findLastThreadModelSelectionForDir({
          threads,
          executorId,
          workingDir: nextDir,
          catalog,
        });
        if (threadMatch) {
          refs.desiredSelectionRef.current = threadMatch;
          refs.selectionSourceRef.current = 'dir-thread';
          refs.draftModelSelectionRef.current = null;
          nextModel = threadMatch;
          refs.modelSelectionRef.current = threadMatch;
          setModelSelection(threadMatch);
        } else {
          const carried = refs.modelSelectionRef.current;
          refs.draftModelSelectionRef.current = null;
          if (carried && usesUnavailableSourceCopy(carried, catalog)) {
            const replacement = reconcileModelSelection(null, catalog);
            nextModel = replacement;
            refs.modelSelectionRef.current = replacement;
            setModelSelection(replacement);
          }
          refs.desiredSelectionRef.current = refs.modelSelectionRef.current;
          refs.selectionSourceRef.current = 'fallback';
        }
      } else {
        refs.draftModelSelectionRef.current = null;
        refs.desiredSelectionRef.current = refs.modelSelectionRef.current;
        refs.selectionSourceRef.current = 'fallback';
      }

      refs.draftPermissionModeRef.current = null;
      setHasExplicitDraftPermission(false);
      const resolvedPerm = resolveDirPermissionPreference(threads, executorId, nextDir);
      refs.permissionSourceRef.current = resolvedPerm.source;
      refs.permissionModeRef.current = resolvedPerm.mode;
      setPermissionMode(resolvedPerm.mode);
    }

    if (canPersistGlobalDraft()) {
      refs.draftExecutorIdRef.current = refs.activeExecutorIdRef.current;
      refs.draftWorkingDirRef.current = nextDir;
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          workingDir: nextDir,
          executorId: refs.activeExecutorIdRef.current,
          modelSelection: refs.selectionSourceRef.current === 'explicit' ? nextModel : null,
          ...(dirChanged ? { permissionMode: null } : {}),
        },
        { immediatePersist: true },
      );
    }
  };

  return {
    handlePromptChange,
    handleRetryAttachment,
    handleSelectDevice,
    handleSelectWorkdir,
    handleSelectModel,
    handleSelectPermissionMode,
  };
}
