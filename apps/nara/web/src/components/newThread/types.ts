import type { Dispatch, SetStateAction } from 'react';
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
import type { WorktreeLaunchRequest } from '../../worktreeLaunch';
import type { useComposerAttachments, LightboxImageTarget } from '../ComposerAttachments';

export type ResolvedModelSelection = NonNullable<ReturnType<typeof resolveSelectedModel>>;

export type OpenComposerPicker = 'device' | 'workdir' | 'branch' | 'model' | 'permission' | null;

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

export interface ThreadLaunchChoice {
  branch: { place: string; request: WorktreeLaunchRequest } | null;
  planMode: boolean;
}

export interface ParkedProjectLaunchDraft {
  launch: ThreadLaunchChoice;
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
  launch: ThreadLaunchChoice;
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
  inlineHost?: HTMLElement | null;
  focusRequest?: number;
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

export interface NewThreadSetters {
  setExecutorId: StateSetter<string>;
  setPrompt: StateSetter<string>;
  applyExternalPrompt?: (nextPrompt: string) => void;
  setWorkingDir: StateSetter<string>;
  setRecentDirs: StateSetter<string[]>;
  setProjectAliases: StateSetter<RunnerProjectAliasesSnapshot | null>;
  setLoadingWorkdirs: StateSetter<boolean>;
  setRunnerMeta: StateSetter<RunnerMetaResponse | null>;
  setModelSelection: StateSetter<ModelSelectionState | null>;
  setPermissionMode: StateSetter<SharedPermissionMode | null>;
  setHasExplicitDraftPermission: StateSetter<boolean>;
  setLoadingRoster: StateSetter<boolean>;
  setLoadingRemoteCatalogs: StateSetter<boolean>;
  setRosterLoadError: StateSetter<string | null>;
  setOpenPicker: StateSetter<OpenComposerPicker>;
  setSubmitting: StateSetter<boolean>;
  setError: StateSetter<string | null>;
  setLightboxImage: StateSetter<LightboxImageTarget | null>;
  setParkedProjectDraftCount: StateSetter<number>;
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

export type { AgentOption };
