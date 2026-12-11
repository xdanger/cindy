import { useRef } from 'react';
import type { ModelSelectionState } from '../../modelPicker';
import type { SharedPermissionMode } from '../../permissionMode';
import type { NewThreadDraftRestore } from '../../pendingThreadCreation';
import type { RunnerDevice, UnifiedThread } from '../../types';
import type { MarkdownComposerHandle } from '../MarkdownComposer';
import { buildProjectLaunchKey } from './prefs';
import type {
  ArmedDirPickShownModel,
  ComposerAttachmentsController,
  DeferredSyncedModelDraft,
  DraftAttachmentMeta,
  ModelSelectionSource,
  OpenComposerPicker,
  ParkedProjectLaunchDraft,
  PendingCreatedThread,
  PendingProjectAttachmentRestore,
  PermissionSelectionSource,
  ProjectAttachmentUploadMeta,
  StashedModalDraft,
  WorkingDirSource,
} from './types';

export interface NewThreadSnapshot {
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

const noop: (...args: never[]) => void = () => {};
const noopFalse = () => false;

function createNewThreadRefs(initial: NewThreadSnapshot) {
  const initialIsProjectLaunch = Boolean(
    initial.open && initial.preferredWorkingDir != null && !initial.restoreDraft,
  );
  const initialProjectLaunchKey =
    initial.preferredWorkingDir != null
      ? buildProjectLaunchKey(
          initial.accountScope,
          initial.preferredExecutorId,
          initial.preferredWorkingDir,
        )
      : null;
  return {
    backdropRef: { current: null as HTMLDivElement | null },
    composerRef: { current: null as MarkdownComposerHandle | null },
    composerCardRef: { current: null as HTMLDivElement | null },
    fileInputRef: { current: null as HTMLInputElement | null },
    dirPickShownModel: null as ArmedDirPickShownModel | null,
    pendingCreatedThread: null as PendingCreatedThread | null,
    prevExecutorId: initial.executorId,
    activeExecutorId: initial.executorId,
    onlineRunners: initial.onlineRunners,
    workingDir: initial.workingDir,
    workingDirSource: null as WorkingDirSource,
    modelSelection: initial.modelSelection,
    deferredSyncedModelDraft: null as DeferredSyncedModelDraft | null,
    prompt: initial.prompt,
    appliedSavedWorkdirKey: '',
    appliedPreferredWorkdir: false,
    activePreferredTarget: null as { executorId: string; workingDir: string } | null,
    launchedAsProject: false,
    activeProjectDraftKey: null as string | null,
    manualProjectRunnerId: null as string | null,
    projectExplicitModel: null as ModelSelectionState | null,
    projectExplicitPerm: null as SharedPermissionMode | null,
    rehydrateGlobalOnNextOpen: false,
    preserveGlobalDraftDuringRestore: false,
    projectAttachmentUploadMeta: new Map<string, ProjectAttachmentUploadMeta>(),
    pendingProjectAttachmentRestore: null as PendingProjectAttachmentRestore | null,
    previousAttachmentScopeKey: null as string | null,
    projectLaunchDrafts: new Map<string, ParkedProjectLaunchDraft>(),
    restoreDraft: initial.restoreDraft ?? null,
    preferredTargetProp: {
      executorId: initial.preferredExecutorId ?? null,
      workingDir: initial.preferredWorkingDir ?? null,
    },
    appliedRestoreNonce: null as number | null,
    isProjectLaunch: initialIsProjectLaunch,
    lastAttachmentScopeKey:
      initialIsProjectLaunch && initialProjectLaunchKey
        ? initialProjectLaunchKey
        : initial.accountScope || 'anonymous',
    prevAccountScopeForAttach: initial.accountScope,
    openPicker: initial.openPicker,
    loadingRoster: initial.loadingRoster,
    onRefreshRunners: initial.onRefreshRunners,
    onDraftBusyChange: initial.onDraftBusyChange,
    onConsumeRestoreDraft: initial.onConsumeRestoreDraft,
    desiredSelection: null as ModelSelectionState | null,
    selectionSource: null as ModelSelectionSource,
    permissionMode: initial.permissionMode,
    permissionSource: null as PermissionSelectionSource,
    draftPermissionMode: null as SharedPermissionMode | null,
    threads: initial.threads,
    draftExecutorId: '',
    draftWorkingDir: null as string | null,
    draftModelSelection: null as ModelSelectionState | null,
    open: initial.open,
    accountScope: initial.accountScope,
    suppressDraftSync: false,
    hydrationGen: 0,
    savedLocalBlobs: new Set<string>(),
    draftAttachmentMeta: new Map<string, DraftAttachmentMeta>(),
    lastPersistedAttachmentsSig: '',
    wasOpen: initial.open,
    stashedDraft: null as StashedModalDraft | null,
    restoreStashedOnNextOpen: false,
    hydrateDraftAttachments: noop as ComposerAttachmentsController['hydrateDraftAttachments'],
    attachResolvedFile: noop as ComposerAttachmentsController['attachResolvedFile'],
    revalidateExpiredAttachments:
      noopFalse as ComposerAttachmentsController['revalidateExpiredAttachments'],
  };
}

export type NewThreadSharedRefs = ReturnType<typeof createNewThreadRefs>;

export function useNewThreadSharedRefs(initial: NewThreadSnapshot): NewThreadSharedRefs {
  const bagRef = useRef<NewThreadSharedRefs | null>(null);
  if (bagRef.current === null) {
    bagRef.current = createNewThreadRefs(initial);
  }
  return bagRef.current;
}

export function syncNewThreadSharedRefs(
  refs: NewThreadSharedRefs,
  snapshot: NewThreadSnapshot & {
    isProjectLaunch: boolean;
    attachments: ComposerAttachmentsController;
  },
): void {
  const {
    executorId,
    preferredExecutorId,
    preferredWorkingDir,
    restoreDraft,
    attachments,
    ...direct
  } = snapshot;
  Object.assign(refs, direct, {
    activeExecutorId: executorId,
    restoreDraft: restoreDraft ?? null,
    preferredTargetProp: {
      executorId: preferredExecutorId ?? null,
      workingDir: preferredWorkingDir ?? null,
    },
    hydrateDraftAttachments: attachments.hydrateDraftAttachments,
    attachResolvedFile: attachments.attachResolvedFile,
    revalidateExpiredAttachments: attachments.revalidateExpiredAttachments,
  });
}

export function readGlobalDraftTargetFields(refs: NewThreadSharedRefs): {
  executorId: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  permissionMode: SharedPermissionMode | null;
} {
  const retainOfflineTarget =
    Boolean(refs.draftExecutorId) && refs.draftExecutorId !== refs.activeExecutorId;
  const hasDeferredSyncedModel =
    refs.deferredSyncedModelDraft != null &&
    refs.deferredSyncedModelDraft.targetExec === refs.activeExecutorId;
  return {
    executorId: retainOfflineTarget ? refs.draftExecutorId : refs.activeExecutorId,
    workingDir: retainOfflineTarget ? (refs.draftWorkingDir ?? '') : refs.workingDir,
    modelSelection:
      retainOfflineTarget || hasDeferredSyncedModel
        ? (refs.draftModelSelection ?? null)
        : refs.selectionSource === 'explicit'
          ? refs.modelSelection
          : null,
    permissionMode: retainOfflineTarget
      ? (refs.draftPermissionMode ?? null)
      : refs.permissionSource === 'explicit'
        ? refs.permissionMode
        : null,
  };
}
