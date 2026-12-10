import { useRef } from 'react';
import type { ModelSelectionState } from '../../modelPicker';
import type { SharedPermissionMode } from '../../permissionMode';
import type { NewThreadDraftRestore } from '../../pendingThreadCreation';
import type { RunnerDevice, UnifiedThread } from '../../types';
import { buildProjectLaunchKey } from './prefs';
import type {
  ComposerAttachmentsController,
  NewThreadSharedRefs,
  OpenComposerPicker,
} from './types';

interface InitialSharedRefsInput {
  executorId: string;
  open: boolean;
  accountScope: string;
  preferredExecutorId: string | null | undefined;
  preferredWorkingDir: string | null | undefined;
  restoreDraft: NewThreadDraftRestore | null | undefined;
  onlineRunners: RunnerDevice[];
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  prompt: string;
  permissionMode: SharedPermissionMode | null;
  threads: readonly UnifiedThread[];
  openPicker: OpenComposerPicker;
  loadingRoster: boolean;
  onRefreshRunners: (() => void) | undefined;
  onDraftBusyChange: ((busy: boolean) => void) | undefined;
  onConsumeRestoreDraft: (() => void) | undefined;
}

interface SyncSharedRefsInput extends InitialSharedRefsInput {
  isProjectLaunch: boolean;
  attachments: ComposerAttachmentsController;
}

const noopHydrateDraftAttachments: ComposerAttachmentsController['hydrateDraftAttachments'] = () => {};
const noopAttachResolvedFile: ComposerAttachmentsController['attachResolvedFile'] = () => {};
const noopRevalidateExpiredAttachments: ComposerAttachmentsController['revalidateExpiredAttachments'] =
  () => false;

export function useNewThreadSharedRefs(initial: InitialSharedRefsInput): NewThreadSharedRefs {
  const bagRef = useRef<NewThreadSharedRefs | null>(null);
  if (bagRef.current === null) {
    const initialHasPendingRestore = Boolean(initial.restoreDraft);
    const initialIsProjectLaunch = Boolean(
      initial.open && initial.preferredWorkingDir != null && !initialHasPendingRestore,
    );
    const initialProjectLaunchKey =
      initial.preferredWorkingDir != null
        ? buildProjectLaunchKey(
            initial.accountScope,
            initial.preferredExecutorId,
            initial.preferredWorkingDir,
          )
        : null;
    bagRef.current = {
      backdropRef: { current: null },
      composerRef: { current: null },
      composerCardRef: { current: null },
      fileInputRef: { current: null },
      dirPickShownModelRef: { current: null },
      pendingCreatedThreadRef: { current: null },
      prevExecutorIdRef: { current: initial.executorId },
      activeExecutorIdRef: { current: initial.executorId },
      onlineRunnersRef: { current: initial.onlineRunners },
      workingDirRef: { current: initial.workingDir },
      modelSelectionRef: { current: initial.modelSelection },
      promptRef: { current: initial.prompt },
      appliedSavedWorkdirKeyRef: { current: '' },
      appliedPreferredWorkdirRef: { current: false },
      activePreferredTargetRef: { current: null },
      launchedAsProjectRef: { current: false },
      activeProjectDraftKeyRef: { current: null },
      manualProjectRunnerIdRef: { current: null },
      projectExplicitModelRef: { current: null },
      projectExplicitPermRef: { current: null },
      rehydrateGlobalOnNextOpenRef: { current: false },
      preserveGlobalDraftDuringRestoreRef: { current: false },
      projectAttachmentUploadMetaRef: { current: new Map() },
      pendingProjectAttachmentRestoreRef: { current: null },
      previousAttachmentScopeKeyRef: { current: null },
      projectLaunchDraftsRef: { current: new Map() },
      restoreDraftRef: { current: initial.restoreDraft ?? null },
      preferredTargetPropRef: {
        current: {
          executorId: initial.preferredExecutorId ?? null,
          workingDir: initial.preferredWorkingDir ?? null,
        },
      },
      appliedRestoreNonceRef: { current: null },
      isProjectLaunchRef: { current: initialIsProjectLaunch },
      lastAttachmentScopeKeyRef: {
        current:
          initialIsProjectLaunch && initialProjectLaunchKey
            ? initialProjectLaunchKey
            : initial.accountScope || 'anonymous',
      },
      prevAccountScopeForAttachRef: { current: initial.accountScope },
      openPickerRef: { current: initial.openPicker },
      loadingRosterRef: { current: initial.loadingRoster },
      onRefreshRunnersRef: { current: initial.onRefreshRunners },
      onDraftBusyChangeRef: { current: initial.onDraftBusyChange },
      onConsumeRestoreDraftRef: { current: initial.onConsumeRestoreDraft },
      desiredSelectionRef: { current: null },
      selectionSourceRef: { current: null },
      permissionModeRef: { current: initial.permissionMode },
      permissionSourceRef: { current: null },
      draftPermissionModeRef: { current: null },
      threadsRef: { current: initial.threads },
      draftExecutorIdRef: { current: '' },
      draftWorkingDirRef: { current: null },
      draftModelSelectionRef: { current: null },
      openRef: { current: initial.open },
      accountScopeRef: { current: initial.accountScope },
      suppressDraftSyncRef: { current: false },
      hydrationGenRef: { current: 0 },
      savedLocalBlobsRef: { current: new Set() },
      draftAttachmentMetaRef: { current: new Map() },
      lastPersistedAttachmentsSigRef: { current: '' },
      wasOpenRef: { current: initial.open },
      stashedDraftRef: { current: null },
      restoreStashedOnNextOpenRef: { current: false },
      hydrateDraftAttachmentsRef: { current: noopHydrateDraftAttachments },
      attachResolvedFileRef: { current: noopAttachResolvedFile },
      revalidateExpiredAttachmentsRef: { current: noopRevalidateExpiredAttachments },
    };
  }
  return bagRef.current;
}

export function syncNewThreadSharedRefs(
  refs: NewThreadSharedRefs,
  snapshot: SyncSharedRefsInput,
): void {
  refs.onlineRunnersRef.current = snapshot.onlineRunners;
  refs.workingDirRef.current = snapshot.workingDir;
  refs.modelSelectionRef.current = snapshot.modelSelection;
  refs.promptRef.current = snapshot.prompt;
  refs.restoreDraftRef.current = snapshot.restoreDraft ?? null;
  refs.preferredTargetPropRef.current = {
    executorId: snapshot.preferredExecutorId ?? null,
    workingDir: snapshot.preferredWorkingDir ?? null,
  };
  refs.isProjectLaunchRef.current = snapshot.isProjectLaunch;
  refs.permissionModeRef.current = snapshot.permissionMode;
  refs.threadsRef.current = snapshot.threads;
  refs.openRef.current = snapshot.open;
  refs.accountScopeRef.current = snapshot.accountScope;
  refs.activeExecutorIdRef.current = snapshot.executorId;
  refs.openPickerRef.current = snapshot.openPicker;
  refs.loadingRosterRef.current = snapshot.loadingRoster;
  refs.onRefreshRunnersRef.current = snapshot.onRefreshRunners;
  refs.onDraftBusyChangeRef.current = snapshot.onDraftBusyChange;
  refs.onConsumeRestoreDraftRef.current = snapshot.onConsumeRestoreDraft;
  refs.hydrateDraftAttachmentsRef.current = snapshot.attachments.hydrateDraftAttachments;
  refs.attachResolvedFileRef.current = snapshot.attachments.attachResolvedFile;
  refs.revalidateExpiredAttachmentsRef.current = snapshot.attachments.revalidateExpiredAttachments;
}

export function readGlobalDraftTargetFields(refs: NewThreadSharedRefs): {
  executorId: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  permissionMode: SharedPermissionMode | null;
} {
  const retainOfflineTarget =
    Boolean(refs.draftExecutorIdRef.current) &&
    refs.draftExecutorIdRef.current !== refs.activeExecutorIdRef.current;
  return {
    executorId: retainOfflineTarget
      ? refs.draftExecutorIdRef.current
      : refs.activeExecutorIdRef.current,
    workingDir: retainOfflineTarget
      ? (refs.draftWorkingDirRef.current ?? '')
      : refs.workingDirRef.current,
    modelSelection: retainOfflineTarget
      ? refs.draftModelSelectionRef.current
      : refs.selectionSourceRef.current === 'explicit'
        ? refs.modelSelectionRef.current
        : null,
    permissionMode: retainOfflineTarget
      ? refs.draftPermissionModeRef.current
      : refs.permissionSourceRef.current === 'explicit'
        ? refs.permissionModeRef.current
        : null,
  };
}
