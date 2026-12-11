import { api } from '../../api';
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
  markCustomWorkdir,
  readRestorableWorkingDir,
  readSavedDirModelSelection,
  resolveDirPermissionPreference,
  unmarkCustomWorkdir,
  writeSavedExecutorId,
  writeSavedModelSelection,
  writeSavedWorkingDir,
} from './prefs';
import {readGlobalDraftTargetFields, type NewThreadSharedRefs } from './sharedRefs';
import type {
  MarkdownComposerChangeMeta,
  MarkdownComposerCompositionEnd,
} from '../MarkdownComposer';
import type {
  ComposerAttachmentsController,
  ShownModelSnapshot,
  NewThreadSetters,
} from './types';

export interface NewThreadPickerHandlers {
  handlePromptChange: (nextValue: string, meta?: MarkdownComposerChangeMeta) => void;
  handlePromptCompositionStart: () => void;
  handlePromptCompositionEnd: (result: MarkdownComposerCompositionEnd) => boolean;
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
  setters,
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
  setters: NewThreadSetters;
}): NewThreadPickerHandlers {
  const { setPrompt, setExecutorId, setWorkingDir, setModelSelection, setPermissionMode, setHasExplicitDraftPermission } = setters;
  const renderedAsProjectLaunch = refs.isProjectLaunch;
  const renderedPreserveGlobal = refs.preserveGlobalDraftDuringRestore;
  const renderedTargetFields = readGlobalDraftTargetFields(refs);
  const canPersistGlobalDraft = () =>
    Boolean(
      accountScope &&
        !refs.suppressDraftSync &&
        !refs.isProjectLaunch &&
        !renderedAsProjectLaunch &&
        !refs.preserveGlobalDraftDuringRestore &&
        !renderedPreserveGlobal,
    );

  const hasNonEmptyDraftContent = () =>
    refs.prompt.trim().length > 0 ||
    refs.workingDir.trim().length > 0 ||
    attachments.items.length > 0;

  const handleSelectModel = (next: ModelSelectionState) => {
    refs.deferredSyncedModelDraft = null;
    refs.dirPickShownModel = null;
    refs.desiredSelection = next;
    refs.selectionSource = 'explicit';
    if (refs.isProjectLaunch) {
      refs.projectExplicitModel = next;
    } else if (!refs.preserveGlobalDraftDuringRestore) {
      refs.draftModelSelection = next;
    }
    refs.pendingCreatedThread = null;
    refs.modelSelection = next;
    setModelSelection(next);
    if (executorId) writeSavedModelSelection(accountScope, executorId, refs.workingDir, next);
    if (canPersistGlobalDraft() && hasNonEmptyDraftContent()) {
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId,
          workingDir: refs.workingDir,
          modelSelection: next,
        },
        { immediatePersist: true },
      );
    }
  };

  const handleSelectPermissionMode = (next: SharedPermissionMode) => {
    refs.permissionSource = 'explicit';
    setHasExplicitDraftPermission(true);
    if (refs.isProjectLaunch) {
      refs.projectExplicitPerm = next;
    } else if (!refs.preserveGlobalDraftDuringRestore) {
      refs.draftPermissionMode = next;
    }
    refs.pendingCreatedThread = null;
    refs.permissionMode = next;
    setPermissionMode(next);
    if (canPersistGlobalDraft() && hasNonEmptyDraftContent()) {
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId,
          workingDir: refs.workingDir,
          permissionMode: next,
        },
        { immediatePersist: true },
      );
    }
  };

  const handlePromptCompositionStart = () => {
    if (submitting || !canPersistGlobalDraft()) return;
    newThreadDraftStore.setImeComposing(accountScope, true);
  };

  const handlePromptCompositionEnd = (result: MarkdownComposerCompositionEnd): boolean => {
    if (!accountScope || renderedAsProjectLaunch || renderedPreserveGlobal) {
      if (result.committed && refs.open && refs.accountScope === accountScope) {
        invalidatePendingSend();
      }
      return true;
    }
    if (!result.committed) {
      newThreadDraftStore.cancelImeDraft(accountScope);
      if (
        !refs.isProjectLaunch &&
        !refs.preserveGlobalDraftDuringRestore &&
        (!refs.open || refs.accountScope === accountScope)
      ) {
        const authoritative = newThreadDraftStore.getDraft(accountScope);
        const restoredPrompt = authoritative.cleared ? '' : authoritative.prompt;
        refs.prompt = restoredPrompt;
        setPrompt(restoredPrompt);
      }
      return true;
    }
    const committed = newThreadDraftStore.commitImeDraft(accountScope, {
      prompt: result.value,
      ...renderedTargetFields,
    });
    if (
      committed &&
      refs.open &&
      refs.accountScope === accountScope &&
      !refs.isProjectLaunch &&
      !refs.preserveGlobalDraftDuringRestore
    ) {
      invalidatePendingSend();
    }
    return committed;
  };

  const handlePromptChange = (nextValue: string, meta?: MarkdownComposerChangeMeta) => {
    if (submitting) return;
    if (meta?.composing) {
      if (canPersistGlobalDraft()) {
        const stillHeld = meta.dirty
          ? newThreadDraftStore.stageImeDraft(accountScope, {
              prompt: nextValue,
              ...readGlobalDraftTargetFields(refs),
            })
          : newThreadDraftStore.clearStagedImeDraft(accountScope);
        if (!stillHeld) return;
      }
      refs.prompt = nextValue;
      setPrompt(nextValue);
      return;
    }
    refs.prompt = nextValue;
    setPrompt(nextValue);
    invalidatePendingSend();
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
        const gen = refs.hydrationGen;
        void newThreadDraftStore
          .ensureAttachmentFile(accountScope, draftAtt, { allowCloudDownload: true })
          .then((file) => {
            if (refs.hydrationGen !== gen) return;
            if (file) refs.savedLocalBlobs.add(id);
            refs.attachResolvedFile(id, file, refs.activeExecutorId);
          });
        return;
      }
    }
    attachments.retryItem(id);
  };

  const handleSelectDevice = (nextId: string) => {
    const changed = nextId !== executorId;
    if (changed) {
      refs.activePreferredTarget = null;
      if (refs.isProjectLaunch) {
        refs.manualProjectRunnerId = nextId;
        refs.projectExplicitModel = null;
        refs.projectExplicitPerm = null;
      }
      clearPendingSend();
      refs.pendingCreatedThread = null;
      if (!refs.isProjectLaunch && !refs.preserveGlobalDraftDuringRestore) {
        refs.draftExecutorId = nextId;
        refs.draftWorkingDir = null;
        refs.draftModelSelection = null;
        refs.draftPermissionMode = null;
      }
      refs.workingDirSource = null;
      setWorkingDir('');
    }
    setExecutorId(nextId);
    if (!refs.isProjectLaunch && !refs.preserveGlobalDraftDuringRestore) {
      writeSavedExecutorId(nextId);
    }
    if (changed && canPersistGlobalDraft() && hasNonEmptyDraftContent()) {
      const nextDir = readRestorableWorkingDir(accountScope, nextId);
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
    refs.activePreferredTarget = null;
    const prevDir = refs.workingDir;
    const dirChanged =
      normalizeWorkingDirPrefKey(nextDir) !== normalizeWorkingDirPrefKey(prevDir);
    if (nextDir !== prevDir) {
      refs.pendingCreatedThread = null;
    }
    refs.workingDir = nextDir;
    refs.workingDirSource = nextDir.trim() ? 'user' : null;
    if (executorId && nextDir.trim()) {
      const nextKey = normalizeWorkingDirPrefKey(nextDir);
      const knownDirs = api.peekCachedRunnerWorkdirs(executorId) ?? [];
      if (knownDirs.some((dir) => normalizeWorkingDirPrefKey(dir) === nextKey)) {
        unmarkCustomWorkdir(accountScope, executorId, nextDir);
      } else {
        markCustomWorkdir(accountScope, executorId, nextDir);
      }
    }
    setWorkingDir(nextDir);
    writeSavedWorkingDir(executorId, nextDir);

    if (dirChanged) {
      if (refs.isProjectLaunch) {
        refs.projectExplicitModel = null;
        refs.projectExplicitPerm = null;
      }
      refs.dirPickShownModel = {
        executorId,
        shown: currentShownModel ?? refs.dirPickShownModel?.shown ?? null,
      };
    }

    let nextModel = refs.modelSelection;
    if (dirChanged && executorId) {
      const dirSaved = readSavedDirModelSelection(executorId, nextDir);
      if (dirSaved) {
        const reconciled =
          catalog.allItems.length > 0
            ? reconcileModelSelection(dirSaved, catalog, { allowFallback: false })
            : dirSaved;
        refs.desiredSelection = dirSaved;
        refs.selectionSource = 'dir-saved';
        refs.draftModelSelection = null;
        nextModel = reconciled;
        refs.modelSelection = reconciled;
        setModelSelection(reconciled);
      } else if (catalog.allItems.length > 0) {
        const threadMatch = findLastThreadModelSelectionForDir({
          threads,
          executorId,
          workingDir: nextDir,
          catalog,
        });
        if (threadMatch) {
          refs.desiredSelection = threadMatch;
          refs.selectionSource = 'dir-thread';
          refs.draftModelSelection = null;
          nextModel = threadMatch;
          refs.modelSelection = threadMatch;
          setModelSelection(threadMatch);
        } else {
          const carried = refs.modelSelection;
          refs.draftModelSelection = null;
          if (carried && usesUnavailableSourceCopy(carried, catalog)) {
            const replacement = reconcileModelSelection(null, catalog);
            nextModel = replacement;
            refs.modelSelection = replacement;
            setModelSelection(replacement);
          }
          refs.desiredSelection = refs.modelSelection;
          refs.selectionSource = 'fallback';
        }
      } else {
        refs.draftModelSelection = null;
        refs.desiredSelection = refs.modelSelection;
        refs.selectionSource = 'fallback';
      }

      refs.draftPermissionMode = null;
      setHasExplicitDraftPermission(false);
      const resolvedPerm = resolveDirPermissionPreference(threads, executorId, nextDir);
      refs.permissionSource = resolvedPerm.source;
      refs.permissionMode = resolvedPerm.mode;
      setPermissionMode(resolvedPerm.mode);
    }

    if (canPersistGlobalDraft()) {
      refs.draftExecutorId = refs.activeExecutorId;
      refs.draftWorkingDir = nextDir;
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          workingDir: nextDir,
          executorId: refs.activeExecutorId,
          modelSelection: refs.selectionSource === 'explicit' ? nextModel : null,
          ...(dirChanged ? { permissionMode: null } : {}),
        },
        { immediatePersist: true },
      );
    }
  };

  return {
    handlePromptChange,
    handlePromptCompositionStart,
    handlePromptCompositionEnd,
    handleRetryAttachment,
    handleSelectDevice,
    handleSelectWorkdir,
    handleSelectModel,
    handleSelectPermissionMode,
  };
}
