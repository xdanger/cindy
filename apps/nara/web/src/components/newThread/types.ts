import type { Dispatch, RefObject, SetStateAction } from 'react';
import type { NaraSerializedAttachment } from '../../attachments';
import type { useI18n } from '../../i18n';
import type { AgentOption, ModelSelectionState, resolveSelectedModel } from '../../modelPicker';
import type { DefaultPermissionMode, SharedPermissionMode } from '../../permissionMode';
import type {
  NewThreadDraftRestore,
  NewThreadDraftSubmission,
  PreservedDraftAttachment,
} from '../../pendingThreadCreation';
import type { ComposerSendMode } from '../../shortcuts';
import type {
  ModelSpeed,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  UnifiedThread,
} from '../../types';
import type { useComposerAttachments, LightboxImageTarget } from '../ComposerAttachments';
import type { MarkdownComposerHandle } from '../MarkdownComposer';

export type ResolvedModelSelection = NonNullable<ReturnType<typeof resolveSelectedModel>>;

export type OpenComposerPicker = 'device' | 'workdir' | 'model' | 'permission' | null;

export type ModelSelectionSource = 'explicit' | 'dir-saved' | 'dir-thread' | 'fallback' | null;

export type PermissionSelectionSource = 'explicit' | 'dir-saved' | 'dir-thread' | null;

export type ComposerAttachmentsController = ReturnType<typeof useComposerAttachments>;

export type TranslateFn = ReturnType<typeof useI18n>['t'];

export interface ShownModelSnapshot {
  routeKey: string;
  displayName: string;
  effort: string;
  speed: ModelSpeed;
}

export interface ArmedDirPickShownModel {
  executorId: string;
  shown: ShownModelSnapshot | null;
}

export interface PendingCreatedThread {
  threadId: string;
  executorId: string;
  sessionId: string;
  configKey: string;
}

export interface ProjectAttachmentUploadMeta {
  uploadedAt: number;
  uploadedTargetDeviceId: string;
}

export interface ParkedDraftAttachment extends PreservedDraftAttachment {
  uploadedAt?: number;
  uploadedTargetDeviceId?: string;
}

export interface PendingProjectAttachmentRestore {
  targetExecutorId: string;
  readyAttachments: ParkedDraftAttachment[];
  pendingFiles: File[];
}

export interface ParkedProjectLaunchDraft {
  prompt: string;
  executorId: string;
  manualRunnerId: string | null;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  explicitModel: boolean;
  permissionMode: SharedPermissionMode | null;
  explicitPermission: boolean;
  readyAttachments: ParkedDraftAttachment[];
  pendingFiles: File[];
}

export interface DraftAttachmentMeta {
  cloudStored: boolean;
  uploadedPath?: string;
  uploadedAt?: number;
  uploadedTargetDeviceId?: string;
  mimeType?: string;
}

export interface StashedModalDraft {
  executorId: string;
  prompt: string;
  workingDir: string;
  modelSelection: ModelSelectionState | null;
  permissionMode: SharedPermissionMode | null;
  attachments: PreservedDraftAttachment[];
}

export interface NewThreadSubmitTooltip {
  label: string;
  shortcut: string | null;
  ariaShortcut: string | null;
}

export interface CreatedThreadResult {
  threadId: string;
  executorId: string;
  sessionId: string;
}

export interface NewThreadModalProps {
  open: boolean;
  accountScope?: string;
  runners: RunnerDevice[];
  threads?: readonly UnifiedThread[];
  preferredExecutorId?: string | null;
  preferredWorkingDir?: string | null;
  restoreDraft?: NewThreadDraftRestore | null;
  sendShortcut: string;
  sendMode?: ComposerSendMode;
  defaultPermissionMode?: DefaultPermissionMode;
  onRefreshRunners?: () => void;
  onDraftBusyChange?: (busy: boolean) => void;
  onConsumeRestoreDraft?: () => void;
  onClose: () => void;
  onCreated?: (result: CreatedThreadResult) => void;
  onSubmitDraft?: (draft: NewThreadDraftSubmission) => void;
}

export interface NewThreadSharedRefs {
  backdropRef: RefObject<HTMLDivElement | null>;
  composerRef: RefObject<MarkdownComposerHandle | null>;
  composerCardRef: RefObject<HTMLDivElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  dirPickShownModelRef: { current: ArmedDirPickShownModel | null };
  pendingCreatedThreadRef: { current: PendingCreatedThread | null };
  prevExecutorIdRef: { current: string };
  activeExecutorIdRef: { current: string };
  onlineRunnersRef: { current: RunnerDevice[] };
  workingDirRef: { current: string };
  modelSelectionRef: { current: ModelSelectionState | null };
  promptRef: { current: string };
  appliedSavedWorkdirKeyRef: { current: string };
  appliedPreferredWorkdirRef: { current: boolean };
  activePreferredTargetRef: { current: { executorId: string; workingDir: string } | null };
  launchedAsProjectRef: { current: boolean };
  activeProjectDraftKeyRef: { current: string | null };
  manualProjectRunnerIdRef: { current: string | null };
  projectExplicitModelRef: { current: ModelSelectionState | null };
  projectExplicitPermRef: { current: SharedPermissionMode | null };
  rehydrateGlobalOnNextOpenRef: { current: boolean };
  preserveGlobalDraftDuringRestoreRef: { current: boolean };
  projectAttachmentUploadMetaRef: { current: Map<string, ProjectAttachmentUploadMeta> };
  pendingProjectAttachmentRestoreRef: { current: PendingProjectAttachmentRestore | null };
  previousAttachmentScopeKeyRef: { current: string | null };
  projectLaunchDraftsRef: { current: Map<string, ParkedProjectLaunchDraft> };
  restoreDraftRef: { current: NewThreadDraftRestore | null };
  preferredTargetPropRef: { current: { executorId: string | null; workingDir: string | null } };
  appliedRestoreNonceRef: { current: number | null };
  isProjectLaunchRef: { current: boolean };
  lastAttachmentScopeKeyRef: { current: string };
  prevAccountScopeForAttachRef: { current: string };
  openPickerRef: { current: OpenComposerPicker };
  loadingRosterRef: { current: boolean };
  onRefreshRunnersRef: { current: (() => void) | undefined };
  onDraftBusyChangeRef: { current: ((busy: boolean) => void) | undefined };
  onConsumeRestoreDraftRef: { current: (() => void) | undefined };
  desiredSelectionRef: { current: ModelSelectionState | null };
  selectionSourceRef: { current: ModelSelectionSource };
  permissionModeRef: { current: SharedPermissionMode | null };
  permissionSourceRef: { current: PermissionSelectionSource };
  draftPermissionModeRef: { current: SharedPermissionMode | null };
  threadsRef: { current: readonly UnifiedThread[] };
  draftExecutorIdRef: { current: string };
  draftWorkingDirRef: { current: string | null };
  draftModelSelectionRef: { current: ModelSelectionState | null };
  openRef: { current: boolean };
  accountScopeRef: { current: string };
  suppressDraftSyncRef: { current: boolean };
  hydrationGenRef: { current: number };
  savedLocalBlobsRef: { current: Set<string> };
  draftAttachmentMetaRef: { current: Map<string, DraftAttachmentMeta> };
  lastPersistedAttachmentsSigRef: { current: string };
  wasOpenRef: { current: boolean };
  stashedDraftRef: { current: StashedModalDraft | null };
  restoreStashedOnNextOpenRef: { current: boolean };
  hydrateDraftAttachmentsRef: { current: ComposerAttachmentsController['hydrateDraftAttachments'] };
  attachResolvedFileRef: { current: ComposerAttachmentsController['attachResolvedFile'] };
  revalidateExpiredAttachmentsRef: {
    current: ComposerAttachmentsController['revalidateExpiredAttachments'];
  };
}

export type ApplyMetaStateFn = (
  meta: RunnerMetaResponse,
  targetExecutorId: string,
  opts: { isLive: boolean },
) => void;

export type RetainedAttachmentExpiryCheck = (
  localId: string,
  uploaded: NaraSerializedAttachment,
) => boolean;

export type StateSetter<T> = Dispatch<SetStateAction<T>>;

export type RunnerAliasesSetter = StateSetter<RunnerProjectAliasesSnapshot | null>;

export type LightboxSetter = StateSetter<LightboxImageTarget | null>;

export type { AgentOption };
