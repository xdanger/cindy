import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, Loader2, Paperclip, X } from 'lucide-react';
import { api } from '../api';
import { isUncertainDeliveryError } from '../net/tabSyncHub';
import { useI18n } from '../i18n';
import {
  readModelNameInvalidationGenerations,
  recordResolvedModelDisplay,
  recordRunnerMetaModelNames,
  type ModelNameInvalidationGenerations,
} from '../modelNameCache';
import {
  buildModelPickerCatalog,
  findLastThreadModelSelectionForDir,
  reconcileModelSelection,
  usesUnavailableSourceCopy,
  resolveSelectedModel,
  type AgentOption,
  type ModelPickerCatalog,
  type ModelSelectionState,
} from '../modelPicker';
import { extractVisibleWorkdirs } from '../net/browserRuntime';
import {
  getSavedModelForDir,
  getSavedPermissionModeForDir,
  normalizeWorkingDirPrefKey,
} from '../net/localCache';
import {
  DEFAULT_PERMISSION_MODE,
  findLastThreadPermissionModeForDir,
  getSupportedPermissionModes,
  normalizeStoredPermissionMode,
  resolveEffectivePermissionMode,
  shouldShowPermissionMenu,
  type DefaultPermissionMode,
  type SharedPermissionMode,
} from '../permissionMode';
import { randomUuid } from '../net/browserCrypto';
import {
  hasMeaningfulNewThreadDraft,
  isUploadedRefReusable,
  newThreadDraftStore,
  type NewThreadDraft,
  type NewThreadDraftAttachment,
} from '../newThreadDraftStore';
import { draftCloudSocket } from '../draftCloudSocket';
import {
  buildHostProjectKey,
  collapseWorktreeDir,
  projectComparisonKey,
  resolveRunnerProjectNames,
  resolveWorkdirDisplayName,
  toProjectAliasMap,
} from '../net/projectNaming';
import type {
  NewThreadDraftRestore,
  NewThreadDraftSubmission,
  PreservedDraftAttachment,
} from '../pendingThreadCreation';
import type {
  ModelSpeed,
  RunnerDevice,
  RunnerMetaResponse,
  RunnerProjectAliasesSnapshot,
  UnifiedThread,
} from '../types';
import {
  ComposerAttachmentTray,
  ImageLightbox,
  hasDraggedFiles,
  useComposerAttachments,
  type HydratableDraftAttachment,
  type LightboxImageTarget,
} from './ComposerAttachments';
import { DevicePicker, WorkdirPicker } from './ComposerPickers';
import { isImeComposing } from '../ime';
import { isMobileViewportWidth, MOBILE_MEDIA_QUERY } from '../responsive';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  detectIsMac,
  formatShortcutForAria,
  type ComposerSendMode,
} from '../shortcuts';
import {
  MarkdownComposer,
  useVirtualKeyboardActive,
  type MarkdownComposerHandle,
} from './MarkdownComposer';
import { ModelPicker, type ModelChangeCue } from './ModelPicker';
import { PermissionPicker } from './PermissionPicker';
import { SlashCommandPalette } from './SlashCommandPalette';
import { useSlashCommands } from '../useSlashCommands';

type OpenComposerPicker = 'device' | 'workdir' | 'model' | 'permission' | null;

interface ShownModelSnapshot {
  routeKey: string;
  displayName: string;
  effort: string;
  speed: ModelSpeed;
}

export type { AgentOption };

const LAST_MODEL_STORAGE_PREFIX = 'nara_last_model_selection_v2:';

const EMPTY_CATALOG: ModelPickerCatalog = {
  primaryItems: [],
  otherItems: [],
  allItems: [],
  hasPrimarySplit: false,
  availableAgents: [],
};

export function reconcileAgentSelection(
  currentAgentKind: string,
  roster: readonly AgentOption[],
): string {
  if (roster.length === 0) return '';
  if (roster.some((a) => a.id === currentAgentKind)) return currentAgentKind;
  return roster[0]!.id;
}

function modelStorageKey(accountScope: string, executorId: string): string {
  return `${LAST_MODEL_STORAGE_PREFIX}${accountScope}:${executorId}`;
}

function readSavedExecutorId(): string | null {
  const fromDb = api.getLastScopePrefs()?.lastExecutorId?.trim();
  if (fromDb) return fromDb;
  try {
    const legacy = localStorage.getItem('nara_last_executor_id')?.trim();
    return legacy || null;
  } catch {
    return null;
  }
}

function writeSavedExecutorId(executorId: string): void {
  const trimmed = executorId.trim();
  if (!trimmed) return;
  void api.saveScopePrefs({ lastExecutorId: trimmed });
  try {
    localStorage.setItem('nara_last_executor_id', trimmed);
  } catch {
    // ignore storage errors
  }
}

function readSavedWorkingDir(executorId: string): string {
  if (!executorId) return '';
  const saved = api.getLastExecutorComposerPrefs(executorId)?.lastWorkingDir;
  return typeof saved === 'string' ? saved : '';
}

function writeSavedWorkingDir(executorId: string, workingDir: string): void {
  if (!executorId) return;
  void api.saveExecutorComposerPrefs(executorId, { lastWorkingDir: workingDir.trim() });
}

function normalizeSavedModelSelection(
  raw: Partial<ModelSelectionState> | null | undefined,
): ModelSelectionState | null {
  if (
    typeof raw?.itemId === 'string' &&
    raw.itemId.trim() &&
    (raw.harness === 'claude-code' ||
      raw.harness === 'codex' ||
      raw.harness === 'pi' ||
      raw.harness === 'acp')
  ) {
    return {
      itemId: raw.itemId,
      harness: raw.harness,
      effort: typeof raw.effort === 'string' ? raw.effort : '',
      speed: raw.speed === true || raw.speed === 'ultrafast' ? raw.speed : false,
    };
  }
  return null;
}

function readSavedDirModelSelection(
  executorId: string,
  workingDir: string,
): ModelSelectionState | null {
  if (!executorId) return null;
  return normalizeSavedModelSelection(
    getSavedModelForDir(api.getLastExecutorComposerPrefs(executorId), workingDir),
  );
}

function readSavedDirPermissionMode(
  executorId: string,
  workingDir: string,
): SharedPermissionMode | null {
  if (!executorId) return null;
  return normalizeStoredPermissionMode(
    getSavedPermissionModeForDir(api.getLastExecutorComposerPrefs(executorId), workingDir),
  );
}

function writeSavedPermissionMode(
  executorId: string,
  workingDir: string,
  mode: SharedPermissionMode,
): void {
  if (!executorId) return;
  void api.saveExecutorComposerPrefs(executorId, {
    lastPermissionMode: mode,
    lastPermissionModeForDir: {
      workingDir: workingDir.trim(),
      permissionMode: mode,
    },
  });
}

function readSavedExecutorFallbackModelSelection(
  accountScope: string,
  executorId: string,
): ModelSelectionState | null {
  if (!executorId) return null;
  const fromDb = normalizeSavedModelSelection(
    api.getLastExecutorComposerPrefs(executorId)?.lastModel,
  );
  if (fromDb) return fromDb;
  if (!accountScope) return null;
  try {
    const raw = localStorage.getItem(modelStorageKey(accountScope, executorId));
    if (!raw) return null;
    return normalizeSavedModelSelection(JSON.parse(raw) as Partial<ModelSelectionState>);
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeSavedModelSelection(
  accountScope: string,
  executorId: string,
  workingDir: string,
  selection: ModelSelectionState,
): void {
  if (!executorId) return;
  void api.saveExecutorComposerPrefs(executorId, {
    lastModel: selection,
    lastModelForDir: {
      workingDir: workingDir.trim(),
      model: selection,
    },
  });
  if (!accountScope) return;
  try {
    localStorage.setItem(
      modelStorageKey(accountScope, executorId),
      JSON.stringify(selection),
    );
  } catch {
    // ignore storage errors
  }
}

export function NewThreadModal({
  open,
  accountScope = '',
  runners,
  threads = [],
  preferredExecutorId,
  preferredWorkingDir,
  restoreDraft,
  sendShortcut,
  sendMode = DEFAULT_COMPOSER_SEND_MODE,
  defaultPermissionMode = DEFAULT_PERMISSION_MODE,
  onRefreshRunners,
  onDraftBusyChange,
  onConsumeRestoreDraft,
  onClose,
  onCreated,
  onSubmitDraft,
}: {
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
  onCreated?: (result: { threadId: string; executorId: string; sessionId: string }) => void;
  onSubmitDraft?: (draft: NewThreadDraftSubmission) => void;
}) {
  const { t } = useI18n();
  const onlineRunners = runners.filter((r) => r.online && r.remoteControlEnabled);
  const onlineRunnerIdsKey = onlineRunners.map((r) => r.deviceId).join(',');
  const [executorId, setExecutorId] = useState<string>(() => {
    if (preferredWorkingDir != null && preferredExecutorId) {
      return onlineRunners.some((r) => r.deviceId === preferredExecutorId)
        ? preferredExecutorId
        : '';
    }
    if (preferredExecutorId && onlineRunners.some((r) => r.deviceId === preferredExecutorId)) {
      return preferredExecutorId;
    }
    const saved = readSavedExecutorId();
    if (saved && onlineRunners.some((r) => r.deviceId === saved)) return saved;
    return onlineRunners[0]?.deviceId ?? '';
  });
  const submitTooltipId = useId();
  const [prompt, setPrompt] = useState('');
  const [plainEnterSends, setPlainEnterSends] = useState(() => sendMode !== 'mod-enter');
  const isTouchOnly = useVirtualKeyboardActive();
  const [workingDir, setWorkingDir] = useState('');
  const [recentDirs, setRecentDirs] = useState<string[]>([]);
  const [projectAliases, setProjectAliases] = useState<RunnerProjectAliasesSnapshot | null>(null);
  const [loadingWorkdirs, setLoadingWorkdirs] = useState(false);
  const [runnerMeta, setRunnerMeta] = useState<RunnerMetaResponse | null>(null);
  const [modelSelection, setModelSelection] = useState<ModelSelectionState | null>(null);
  // Emitted when a directory pick ends up swapping model/effort/speed, so the model pill can
  // spotlight only the part(s) that changed.
  const [modelChangeCue, setModelChangeCue] = useState<ModelChangeCue | null>(null);
  const modelChangeCueSeqRef = useRef(0);
  // Armed by a directory pick with the device it was made on and what the model pill showed just
  // before it; null while disarmed.
  const dirPickShownModelRef = useRef<{
    executorId: string;
    shown: ShownModelSnapshot | null;
  } | null>(null);
  const [permissionMode, setPermissionMode] = useState<SharedPermissionMode | null>(null);
  const [hasExplicitDraftPermission, setHasExplicitDraftPermission] = useState(false);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [loadingRemoteCatalogs, setLoadingRemoteCatalogs] = useState(false);
  const [rosterLoadError, setRosterLoadError] = useState<string | null>(null);
  const [rosterReloadNonce, setRosterReloadNonce] = useState(0);
  const [openPicker, setOpenPicker] = useState<OpenComposerPicker>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null);
  const composerRef = useRef<MarkdownComposerHandle | null>(null);
  const composerCardRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const pendingSendClientIdRef = useRef<string | null>(null);
  const pendingCreatedThreadRef = useRef<{
    threadId: string;
    executorId: string;
    sessionId: string;
    configKey: string;
  } | null>(null);
  const prevExecutorIdRef = useRef<string>(executorId);
  const activeExecutorIdRef = useRef<string>(executorId);
  const onlineRunnersRef = useRef<RunnerDevice[]>(onlineRunners);
  onlineRunnersRef.current = onlineRunners;
  const workingDirRef = useRef<string>(workingDir);
  workingDirRef.current = workingDir;
  const modelSelectionRef = useRef<ModelSelectionState | null>(modelSelection);
  modelSelectionRef.current = modelSelection;
  const promptRef = useRef<string>(prompt);
  promptRef.current = prompt;
  const appliedSavedWorkdirKeyRef = useRef<string>('');
  const appliedPreferredWorkdirRef = useRef<boolean>(false);
  const activePreferredTargetRef = useRef<{ executorId: string; workingDir: string } | null>(null);
  const launchedAsProjectRef = useRef<boolean>(false);
  const activeProjectDraftKeyRef = useRef<string | null>(null);
  const manualProjectRunnerIdRef = useRef<string | null>(null);
  const projectExplicitModelRef = useRef<ModelSelectionState | null>(null);
  const projectExplicitPermRef = useRef<SharedPermissionMode | null>(null);
  const rehydrateGlobalOnNextOpenRef = useRef<boolean>(false);
  const preserveGlobalDraftDuringRestoreRef = useRef<boolean>(false);
  const [parkedProjectDraftCount, setParkedProjectDraftCount] = useState(0);
  const projectAttachmentUploadMetaRef = useRef<
    Map<string, { uploadedAt: number; uploadedTargetDeviceId: string }>
  >(new Map());
  const pendingProjectAttachmentRestoreRef = useRef<{
    targetExecutorId: string;
    readyAttachments: Array<
      PreservedDraftAttachment & {
        uploadedAt?: number;
        uploadedTargetDeviceId?: string;
      }
    >;
    pendingFiles: File[];
  } | null>(null);
  const previousAttachmentScopeKeyRef = useRef<string | null>(null);
  const projectLaunchDraftsRef = useRef<
    Map<
      string,
      {
        prompt: string;
        executorId: string;
        manualRunnerId: string | null;
        workingDir: string;
        modelSelection: ModelSelectionState | null;
        explicitModel: boolean;
        permissionMode: SharedPermissionMode | null;
        explicitPermission: boolean;
        readyAttachments: Array<
          PreservedDraftAttachment & {
            uploadedAt?: number;
            uploadedTargetDeviceId?: string;
          }
        >;
        pendingFiles: File[];
      }
    >
  >(new Map());
  const restoreDraftRef = useRef<NewThreadDraftRestore | null>(restoreDraft ?? null);
  restoreDraftRef.current = restoreDraft ?? null;
  const preferredTargetPropRef = useRef<{
    executorId: string | null;
    workingDir: string | null;
  }>({
    executorId: preferredExecutorId ?? null,
    workingDir: preferredWorkingDir ?? null,
  });
  preferredTargetPropRef.current = {
    executorId: preferredExecutorId ?? null,
    workingDir: preferredWorkingDir ?? null,
  };
  const appliedRestoreNonceRef = useRef<number | null>(null);
  const hasPendingRestore = Boolean(
    restoreDraft && appliedRestoreNonceRef.current !== restoreDraft.nonce,
  );
  const isProjectLaunch = Boolean(open && preferredWorkingDir != null && !hasPendingRestore);
  const isProjectLaunchRef = useRef(isProjectLaunch);
  isProjectLaunchRef.current = isProjectLaunch;
  const projectLaunchKey =
    preferredWorkingDir != null
      ? `${accountScope || 'anonymous'}::project::${preferredExecutorId ?? ''}::${preferredWorkingDir}`
      : null;
  const awaitingTargetExecutor =
    (isProjectLaunch &&
      !appliedPreferredWorkdirRef.current &&
      manualProjectRunnerIdRef.current === null &&
      Boolean(preferredExecutorId) &&
      executorId !== preferredExecutorId) ||
    (hasPendingRestore &&
      Boolean(restoreDraft?.executorId) &&
      onlineRunners.some((r) => r.deviceId === restoreDraft!.executorId) &&
      executorId !== restoreDraft!.executorId);
  const awaitingTargetWorkingDir =
    isProjectLaunch &&
    !appliedPreferredWorkdirRef.current &&
    preferredWorkingDir != null &&
    normalizeWorkingDirPrefKey(workingDir) !== normalizeWorkingDirPrefKey(preferredWorkingDir);

  // Isolate project-header launches from the global draft attachment scope so opening or
  // dismissing a project on Runner B never discards, re-uploads, or overwrites an unsent global
  // draft's attachments from Runner A. Keep the last scope while closed so dismissing a project
  // modal does not prematurely switch attachments back to the global scope before rehydration.
  const lastAttachmentScopeKeyRef = useRef<string>(
    isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous',
  );
  const prevAccountScopeForAttachRef = useRef(accountScope);
  if (prevAccountScopeForAttachRef.current !== accountScope) {
    prevAccountScopeForAttachRef.current = accountScope;
    lastAttachmentScopeKeyRef.current =
      isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous';
  } else if (open) {
    lastAttachmentScopeKeyRef.current =
      isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous';
  }
  const attachmentScopeKey = lastAttachmentScopeKeyRef.current;
  const attachments = useComposerAttachments({
    executorId: awaitingTargetExecutor ? '' : executorId,
    scopeKey: attachmentScopeKey,
    enabled: Boolean(executorId) && !awaitingTargetExecutor,
    discardOnScopeChange: false,
  });
  const openPickerRef = useRef<OpenComposerPicker>(openPicker);
  const loadingRosterRef = useRef<boolean>(loadingRoster);
  const onRefreshRunnersRef = useRef(onRefreshRunners);
  const onDraftBusyChangeRef = useRef(onDraftBusyChange);
  // Preserves the user's saved or explicitly picked model across stale cached previews
  // and progressive live/remote catalog arrivals so an auto-fallback never overwrites user intent.
  const desiredSelectionRef = useRef<ModelSelectionState | null>(null);
  const selectionSourceRef = useRef<'explicit' | 'dir-saved' | 'dir-thread' | 'fallback' | null>(
    null,
  );
  const permissionModeRef = useRef<SharedPermissionMode | null>(permissionMode);
  permissionModeRef.current = permissionMode;
  const permissionSourceRef = useRef<'explicit' | 'dir-saved' | 'dir-thread' | null>(null);
  const draftPermissionModeRef = useRef<SharedPermissionMode | null>(null);
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const draftExecutorIdRef = useRef<string>('');
  const draftWorkingDirRef = useRef<string | null>(null);
  const draftModelSelectionRef = useRef<ModelSelectionState | null>(null);
  const chosenModelSelection = (): ModelSelectionState | null =>
    selectionSourceRef.current === 'explicit' ? modelSelectionRef.current : null;
  const openRef = useRef(open);
  openRef.current = open;
  const accountScopeRef = useRef(accountScope);
  accountScopeRef.current = accountScope;
  const suppressDraftSyncRef = useRef(false);
  const hydrationGenRef = useRef(0);
  const savedLocalBlobsRef = useRef<Set<string>>(new Set());
  const draftAttachmentMetaRef = useRef<
    Map<
      string,
      {
        cloudStored: boolean;
        uploadedPath?: string;
        uploadedAt?: number;
        uploadedTargetDeviceId?: string;
        mimeType?: string;
      }
    >
  >(new Map());
  const lastPersistedAttachmentsSigRef = useRef<string>('');
  const wasOpenRef = useRef(open);
  const stashedDraftRef = useRef<{
    executorId: string;
    prompt: string;
    workingDir: string;
    modelSelection: ModelSelectionState | null;
    permissionMode: SharedPermissionMode | null;
    attachments: PreservedDraftAttachment[];
  } | null>(null);
  const restoreStashedOnNextOpenRef = useRef(false);
  const onConsumeRestoreDraftRef = useRef(onConsumeRestoreDraft);
  activeExecutorIdRef.current = executorId;
  openPickerRef.current = openPicker;
  loadingRosterRef.current = loadingRoster;
  onRefreshRunnersRef.current = onRefreshRunners;
  onDraftBusyChangeRef.current = onDraftBusyChange;
  onConsumeRestoreDraftRef.current = onConsumeRestoreDraft;

  const hydrateDraftAttachmentsRef = useRef(attachments.hydrateDraftAttachments);
  hydrateDraftAttachmentsRef.current = attachments.hydrateDraftAttachments;
  const attachResolvedFileRef = useRef(attachments.attachResolvedFile);
  attachResolvedFileRef.current = attachments.attachResolvedFile;
  const revalidateExpiredAttachmentsRef = useRef(attachments.revalidateExpiredAttachments);
  revalidateExpiredAttachmentsRef.current = attachments.revalidateExpiredAttachments;

  const hasPreservedDraft =
    submitting ||
    prompt.trim().length > 0 ||
    attachments.items.length > 0 ||
    parkedProjectDraftCount > 0;
  useEffect(() => {
    onDraftBusyChangeRef.current?.(hasPreservedDraft);
  }, [hasPreservedDraft]);

  useEffect(() => {
    return () => {
      onDraftBusyChangeRef.current?.(false);
      const stashed = stashedDraftRef.current;
      stashedDraftRef.current = null;
      if (stashed?.attachments.length) {
        for (const item of stashed.attachments) {
          void api.discardUploadedAttachment(item.uploaded);
        }
      }
      for (const savedProject of projectLaunchDraftsRef.current.values()) {
        for (const item of savedProject.readyAttachments) {
          void api.discardUploadedAttachment(item.uploaded);
        }
      }
      projectLaunchDraftsRef.current.clear();
      projectAttachmentUploadMetaRef.current.clear();
    };
  }, []);

  const selectedRunner = useMemo(
    () => onlineRunners.find((r) => r.deviceId === executorId) ?? null,
    [onlineRunners, executorId],
  );

  const catalog = useMemo(
    () => (runnerMeta ? buildModelPickerCatalog(runnerMeta) : EMPTY_CATALOG),
    [runnerMeta],
  );
  const modelNameGenRef = useRef<{
    scope: string;
    gens: ModelNameInvalidationGenerations;
  } | null>(null);
  if (!modelNameGenRef.current || modelNameGenRef.current.scope !== accountScope) {
    modelNameGenRef.current = {
      scope: accountScope,
      gens: readModelNameInvalidationGenerations(accountScope),
    };
  }
  useEffect(() => {
    if (
      accountScope &&
      executorId &&
      runnerMeta &&
      runnerMeta.deviceId === executorId &&
      !runnerMeta.agentsLoadError
    ) {
      recordRunnerMetaModelNames(accountScope, runnerMeta, {
        deviceId: executorId,
        expectedGenerations: modelNameGenRef.current?.gens,
        replaceRemoteCatalogs: false,
      });
    }
  }, [accountScope, executorId, runnerMeta]);
  const resolvedModel = useMemo(
    () => resolveSelectedModel(modelSelection, catalog),
    [modelSelection, catalog],
  );
  // What the model pill shows and the next thread would run on. A favourite and the regular
  // catalog row for the same route share one routeKey; an unresolved selection has none.
  const shownModelRouteKey = useMemo(
    () =>
      resolvedModel
        ? JSON.stringify([
            resolvedModel.item.displayName,
            resolvedModel.item.providerId,
            resolvedModel.item.agentDeviceId ?? '',
            resolvedModel.item.modelId,
            resolvedModel.harness.id,
          ])
        : null,
    [resolvedModel],
  );
  const shownModelName = resolvedModel?.item.displayName ?? '';
  const shownModelEffort = resolvedModel
    ? resolvedModel.harness.efforts.length > 0
      ? resolvedModel.effort
      : ''
    : '';
  const shownModelSpeed: ModelSpeed = resolvedModel?.speed ?? false;
  // After the user picks a directory, any part of the pill that changes is that directory's doing,
  // whether its saved model applies at once or its history only arrives later. A device change,
  // picked or automatic, brings its own model and ends that. While the model picker is open we
  // hold off on comparing so batched updates coalesce against the pre-open baseline and a device
  // switch or manual pick disarms cleanly before close.
  const isModelPickerOpen = openPicker === 'model';
  // Switching Runners invalidates any in-flight spotlight from the previous device's directory.
  useEffect(() => {
    setModelChangeCue(null);
  }, [executorId]);
  useEffect(() => {
    const armed = dirPickShownModelRef.current;
    if (!armed) return;
    if (armed.executorId !== executorId) {
      dirPickShownModelRef.current = null;
      return;
    }
    if (shownModelRouteKey === null) {
      setModelChangeCue(null);
      return;
    }
    if (isModelPickerOpen) return;
    const nextShown: ShownModelSnapshot = {
      routeKey: shownModelRouteKey,
      displayName: shownModelName,
      effort: shownModelEffort,
      speed: shownModelSpeed,
    };
    if (armed.shown !== null) {
      const nameChanged = armed.shown.displayName !== nextShown.displayName;
      const effortChanged = armed.shown.effort !== nextShown.effort;
      const speedChanged = armed.shown.speed !== nextShown.speed;
      // Only fall back to highlighting the model name for an invisible route/harness change when
      // no visible segment changed, so e.g. same-name harness+effort swap still highlights effort only.
      const routeOnlyChanged =
        armed.shown.routeKey !== nextShown.routeKey &&
        !nameChanged &&
        !effortChanged &&
        !speedChanged;
      const modelChanged = nameChanged || routeOnlyChanged;
      if (modelChanged || effortChanged || speedChanged) {
        modelChangeCueSeqRef.current += 1;
        setModelChangeCue({
          id: modelChangeCueSeqRef.current,
          model: modelChanged,
          effort: effortChanged,
          speed: speedChanged,
        });
      }
    }
    armed.shown = nextShown;
  }, [
    shownModelRouteKey,
    shownModelName,
    shownModelEffort,
    shownModelSpeed,
    executorId,
    isModelPickerOpen,
  ]);
  const useNonAutoSelection =
    shouldShowPermissionMenu(defaultPermissionMode) ||
    (hasExplicitDraftPermission && permissionMode !== null && permissionMode !== 'auto');
  const supportedPermissionModes = useMemo(
    () =>
      getSupportedPermissionModes({
        harness: resolvedModel?.harness.id ?? modelSelection?.harness,
        providerId: resolvedModel?.item.providerId,
        agentDeviceId: resolvedModel?.item.agentDeviceId,
        localDeviceId: executorId,
        itemPermissionModes: resolvedModel?.item.permissionModes,
        runnerMeta,
      }),
    [resolvedModel, modelSelection?.harness, executorId, runnerMeta],
  );
  const engineSupportsAuto = supportedPermissionModes.includes('auto');
  const requestedPermissionMode: SharedPermissionMode = useMemo(() => {
    if (useNonAutoSelection) {
      return permissionMode ?? defaultPermissionMode;
    }
    if (supportedPermissionModes.length > 0 && !engineSupportsAuto && permissionMode) {
      return permissionMode;
    }
    return 'auto';
  }, [
    useNonAutoSelection,
    permissionMode,
    defaultPermissionMode,
    supportedPermissionModes.length,
    engineSupportsAuto,
  ]);
  const effectivePermissionMode = useMemo(
    () =>
      resolveEffectivePermissionMode({
        requested: requestedPermissionMode,
        supportedModes: supportedPermissionModes,
        fallback: resolvedModel?.item.defaultPermissionMode ?? null,
      }),
    [requestedPermissionMode, supportedPermissionModes, resolvedModel?.item.defaultPermissionMode],
  );
  const showPermissionMenu =
    useNonAutoSelection ||
    (supportedPermissionModes.length > 0 &&
      shouldShowPermissionMenu(defaultPermissionMode, effectivePermissionMode));

  const slash = useSlashCommands({
    enabled:
      open &&
      Boolean(executorId) &&
      !awaitingTargetExecutor &&
      !awaitingTargetWorkingDir,
    accountScope,
    executorId,
    agentKind: resolvedModel?.harness.id ?? 'claude-code',
    workingDir: workingDir.trim() || null,
    pluginEngineActive: resolvedModel?.item.kind === 'plugin',
    agentDeviceId: resolvedModel?.item.agentDeviceId ?? null,
    composerRef,
  });

  const parsedProjectAliases = useMemo(
    () => toProjectAliasMap(projectAliases, selectedRunner?.platform || 'darwin'),
    [projectAliases, selectedRunner?.platform],
  );
  const runnerSessions = useMemo(
    () =>
      threads
        .filter((th) => th.executorId === executorId)
        .map((th) => ({
          projectDir: th.projectDir ?? th.workingDir,
          remoteHostId: th.remoteHostId ?? null,
          createdAt: th.createdAt,
        })),
    [threads, executorId],
  );
  const fallbackThreadNamesByCompKey = useMemo(() => {
    if (projectAliases !== null) return null;
    const map = new Map<string, string>();
    const platform = parsedProjectAliases.platform;
    for (const th of threads) {
      if (th.executorId !== executorId || th.remoteHostId) continue;
      const name = th.projectName?.trim();
      if (!name) continue;
      const collapsed = collapseWorktreeDir(th.projectDir ?? th.workingDir);
      if (!collapsed) continue;
      const compKey = projectComparisonKey(buildHostProjectKey(collapsed, null), platform);
      if (compKey && !map.has(compKey)) {
        map.set(compKey, name);
      }
    }
    return map;
  }, [projectAliases, threads, executorId, parsedProjectAliases.platform]);
  const resolvedProjectNames = useMemo(
    () =>
      resolveRunnerProjectNames({
        platform: parsedProjectAliases.platform,
        aliases: parsedProjectAliases.aliases,
        persistentDirs: workingDir.trim() ? [workingDir.trim(), ...recentDirs] : recentDirs,
        sessions: runnerSessions,
      }),
    [parsedProjectAliases, recentDirs, workingDir, runnerSessions],
  );
  const resolveDirName = useCallback(
    (dir: string): string | null => {
      if (fallbackThreadNamesByCompKey) {
        const collapsed = collapseWorktreeDir(dir);
        if (collapsed) {
          const compKey = projectComparisonKey(
            buildHostProjectKey(collapsed, null),
            parsedProjectAliases.platform,
          );
          const fromThread = compKey ? fallbackThreadNamesByCompKey.get(compKey) : undefined;
          if (fromThread) return fromThread;
        }
      }
      return resolveWorkdirDisplayName(dir, {
        resolvedNames: resolvedProjectNames,
        aliases: parsedProjectAliases.aliases,
        platform: parsedProjectAliases.platform,
      });
    },
    [fallbackThreadNamesByCompKey, resolvedProjectNames, parsedProjectAliases],
  );

  const applyMetaState = useCallback(
    (meta: RunnerMetaResponse, targetExecutorId: string, opts: { isLive: boolean }) => {
      if (activeExecutorIdRef.current !== targetExecutorId) return;
      setRecentDirs(extractVisibleWorkdirs(meta.workdirs));
      if (meta.projectAliases !== undefined) {
        setProjectAliases(meta.projectAliases);
      }

      if (meta.agentsLoadError) {
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.agentsLoadError }));
        return;
      }

      setRunnerMeta(meta);
      const nextCatalog = buildModelPickerCatalog(meta);
      let nextSelection: ModelSelectionState | null;
      const rejectedItemIds = new Set<string>();
      const source = selectionSourceRef.current;
      if (source === 'explicit' || source === 'dir-saved') {
        const desired = desiredSelectionRef.current;
        nextSelection = reconcileModelSelection(desired, nextCatalog, {
          allowFallback: desired === null,
        });
      } else {
        const dirSaved = readSavedDirModelSelection(targetExecutorId, workingDirRef.current);
        if (dirSaved) {
          desiredSelectionRef.current = dirSaved;
          selectionSourceRef.current = 'dir-saved';
          nextSelection = reconcileModelSelection(dirSaved, nextCatalog, {
            allowFallback: false,
          });
        } else {
          const threadMatch = findLastThreadModelSelectionForDir({
            threads: threadsRef.current,
            executorId: targetExecutorId,
            workingDir: workingDirRef.current,
            catalog: nextCatalog,
          });
          if (threadMatch) {
            desiredSelectionRef.current = threadMatch;
            selectionSourceRef.current = 'dir-thread';
            nextSelection = threadMatch;
          } else if (
            (source === 'dir-thread' || source === 'fallback') &&
            desiredSelectionRef.current &&
            !usesUnavailableSourceCopy(desiredSelectionRef.current, nextCatalog)
          ) {
            nextSelection = reconcileModelSelection(desiredSelectionRef.current, nextCatalog, {
              allowFallback: false,
            });
          } else {
            if ((source === 'dir-thread' || source === 'fallback') && desiredSelectionRef.current) {
              rejectedItemIds.add(desiredSelectionRef.current.itemId);
            }
            const savedExecutorFallback = readSavedExecutorFallbackModelSelection(
              accountScope,
              targetExecutorId,
            );
            const executorFallback =
              savedExecutorFallback && !usesUnavailableSourceCopy(savedExecutorFallback, nextCatalog)
                ? savedExecutorFallback
                : null;
            if (savedExecutorFallback && !executorFallback) {
              rejectedItemIds.add(savedExecutorFallback.itemId);
            }
            // Only auto-pick a default model when the user has no saved/explicit route yet.
            // Once a live draft acquires a usable default route, pin it in memory (without writing
            // to storage) so later background/remote discovery adds choices without changing
            // the route the open draft submits.
            nextSelection = reconcileModelSelection(executorFallback, nextCatalog, {
              allowFallback: executorFallback === null,
            });
            if (opts.isLive) {
              const pinned = executorFallback ?? nextSelection;
              if (pinned !== null) {
                desiredSelectionRef.current = pinned;
                selectionSourceRef.current = 'fallback';
              }
            }
          }
        }
      }
      modelSelectionRef.current = nextSelection;
      setModelSelection(nextSelection);
      const draftOnTarget = (draftExecutorIdRef.current || targetExecutorId) === targetExecutorId;
      if (
        draftOnTarget &&
        draftModelSelectionRef.current &&
        rejectedItemIds.has(draftModelSelectionRef.current.itemId)
      ) {
        draftModelSelectionRef.current = null;
      }
      if (
        desiredSelectionRef.current &&
        rejectedItemIds.has(desiredSelectionRef.current.itemId)
      ) {
        desiredSelectionRef.current = null;
        selectionSourceRef.current = null;
      }
      if (
        rejectedItemIds.size > 0 &&
        accountScope &&
        !suppressDraftSyncRef.current &&
        !isProjectLaunchRef.current &&
        !preserveGlobalDraftDuringRestoreRef.current
      ) {
        const draft = newThreadDraftStore.getDraft(accountScope);
        if (
          draft.executorId === targetExecutorId &&
          draft.modelSelection &&
          rejectedItemIds.has(draft.modelSelection.itemId)
        ) {
          newThreadDraftStore.updateDraft(
            accountScope,
            { modelSelection: null },
            { immediatePersist: true },
          );
        }
      }
      if (nextCatalog.allItems.length === 0 && meta.providersLoadError) {
        setRosterLoadError(t('newThread.errLoadRoster', { error: meta.providersLoadError }));
      } else if (opts.isLive) {
        setRosterLoadError(null);
      }
    },
    [accountScope, t],
  );

  const triggerWorkdirRefresh = useCallback((targetExecutorId: string) => {
    if (!targetExecutorId) return;
    setLoadingWorkdirs(true);
    const snap = api.getDeviceConfigSnapshot(targetExecutorId);
    if (!snap || snap.hasStaleProjectAliases) {
      void api
        .getRunnerProjectAliases(targetExecutorId)
        .then((aliases) => {
          if (activeExecutorIdRef.current !== targetExecutorId || !aliases) return;
          setProjectAliases(aliases);
        })
        .catch(() => {
          // Keep existing aliases on transient error
        });
    }
    void api
      .getRunnerWorkdirs(targetExecutorId)
      .then((dirs) => {
        if (activeExecutorIdRef.current !== targetExecutorId) return;
        setRecentDirs(dirs);
      })
      .catch(() => {
        // Keep existing workdirs on transient error
      })
      .finally(() => {
        if (activeExecutorIdRef.current === targetExecutorId) {
          setLoadingWorkdirs(false);
        }
      });
  }, []);

  const isRetainedAttachmentExpired = useCallback(
    (localId: string, uploaded: import('../attachments').NaraSerializedAttachment): boolean => {
      const meta =
        draftAttachmentMetaRef.current.get(localId) ??
        projectAttachmentUploadMetaRef.current.get(uploaded.path);
      if (!meta) return false;
      return !isUploadedRefReusable(
        {
          uploaded,
          uploadedTargetDeviceId: meta.uploadedTargetDeviceId,
          uploadedAt: meta.uploadedAt,
        },
        activeExecutorIdRef.current,
        Date.now(),
      );
    },
    [],
  );

  const applySyncedDraft = useCallback(
    (synced: NewThreadDraft, targetScope: string) => {
      // Keep explicit project launches and retries preserving a stashed global draft isolated
      // from global draft sync; the global draft is rehydrated on the next global modal open.
      if (
        isProjectLaunchRef.current ||
        launchedAsProjectRef.current ||
        preserveGlobalDraftDuringRestoreRef.current
      ) {
        return;
      }
      const gen = (hydrationGenRef.current += 1);
      suppressDraftSyncRef.current = true;
      // A draft synced from another tab carries choices made there, not this tab's directory pick.
      dirPickShownModelRef.current = null;

      const meaningful = hasMeaningfulNewThreadDraft(synced);
      const savedExec = synced.executorId || '';
      const savedDir = synced.cleared ? '' : synced.workingDir;
      draftExecutorIdRef.current = meaningful ? savedExec : '';
      draftWorkingDirRef.current = meaningful ? savedDir : null;
      draftModelSelectionRef.current = meaningful ? synced.modelSelection : null;

      setPrompt(synced.cleared ? '' : synced.prompt);

      const prevTargetExec = activeExecutorIdRef.current;
      const prevDir = workingDirRef.current;
      let targetExec = prevTargetExec;
      if (!synced.cleared && savedExec && onlineRunnersRef.current.some((r) => r.deviceId === savedExec)) {
        targetExec = savedExec;
        prevExecutorIdRef.current = savedExec;
        if (activeExecutorIdRef.current !== savedExec) {
          setExecutorId(savedExec);
        }
      }
      // Keep a restored work directory strictly tied to its Runner: if the saved Runner is
      // offline and another Runner is active, hold the path in draftWorkingDirRef until the
      // saved Runner is selected instead of passing it to a different computer.
      // When a meaningful draft targets the active Runner, preserve an explicitly empty
      // working directory (`""`) instead of falling back to another browser's saved workdir.
      const dirMatchesActiveRunner = !savedExec || !targetExec || targetExec === savedExec;
      let resolvedDir = '';
      if (synced.cleared || !meaningful) {
        resolvedDir = targetExec ? readSavedWorkingDir(targetExec) : '';
      } else if (dirMatchesActiveRunner) {
        resolvedDir = savedDir;
      } else if (targetExec) {
        resolvedDir = readSavedWorkingDir(targetExec);
      }
      const targetUnchanged =
        !synced.cleared &&
        Boolean(targetExec) &&
        targetExec === prevTargetExec &&
        normalizeWorkingDirPrefKey(resolvedDir) === normalizeWorkingDirPrefKey(prevDir);
      workingDirRef.current = resolvedDir;
      setWorkingDir(resolvedDir);
      const syncedPerm = meaningful
        ? normalizeStoredPermissionMode(synced.permissionMode)
        : null;
      draftPermissionModeRef.current = syncedPerm;

      if (!synced.cleared && syncedPerm && dirMatchesActiveRunner) {
        permissionSourceRef.current = 'explicit';
        setHasExplicitDraftPermission(true);
        permissionModeRef.current = syncedPerm;
        setPermissionMode(syncedPerm);
      } else if (targetUnchanged && permissionSourceRef.current !== 'explicit') {
        // Text-only sync on the same Runner and directory without an explicit permission:
        // keep the current draft's permission stable instead of re-running history lookup.
        setHasExplicitDraftPermission(false);
      } else if (targetExec) {
        setHasExplicitDraftPermission(false);
        const dirSavedPerm = readSavedDirPermissionMode(targetExec, resolvedDir);
        if (dirSavedPerm) {
          permissionSourceRef.current = 'dir-saved';
          permissionModeRef.current = dirSavedPerm;
          setPermissionMode(dirSavedPerm);
        } else {
          const threadPerm = findLastThreadPermissionModeForDir({
            threads: threadsRef.current,
            executorId: targetExec,
            workingDir: resolvedDir,
          });
          permissionSourceRef.current = threadPerm ? 'dir-thread' : null;
          permissionModeRef.current = threadPerm;
          setPermissionMode(threadPerm);
        }
      } else {
        setHasExplicitDraftPermission(false);
        permissionSourceRef.current = null;
        permissionModeRef.current = null;
        setPermissionMode(null);
      }

      if (!synced.cleared && synced.modelSelection && dirMatchesActiveRunner) {
        desiredSelectionRef.current = synced.modelSelection;
        selectionSourceRef.current = 'explicit';
        modelSelectionRef.current = synced.modelSelection;
        setModelSelection(synced.modelSelection);
      } else if (targetExec) {
        const dirSaved = readSavedDirModelSelection(targetExec, resolvedDir);
        if (dirSaved) {
          desiredSelectionRef.current = dirSaved;
          selectionSourceRef.current = 'dir-saved';
          modelSelectionRef.current = dirSaved;
          setModelSelection(dirSaved);
        } else {
          const snapMeta =
            api.getDeviceConfigSnapshot(targetExec)?.meta ??
            api.peekCachedRunnerMeta(targetExec);
          const snapCatalog =
            snapMeta && !snapMeta.agentsLoadError ? buildModelPickerCatalog(snapMeta) : null;
          const threadMatch = snapCatalog
            ? findLastThreadModelSelectionForDir({
                threads: threadsRef.current,
                executorId: targetExec,
                workingDir: resolvedDir,
                catalog: snapCatalog,
              })
            : null;
          if (threadMatch) {
            desiredSelectionRef.current = threadMatch;
            selectionSourceRef.current = 'dir-thread';
            modelSelectionRef.current = threadMatch;
            setModelSelection(threadMatch);
          } else {
            desiredSelectionRef.current = null;
            selectionSourceRef.current = null;
            const carried = modelSelectionRef.current;
            if (carried && snapCatalog && usesUnavailableSourceCopy(carried, snapCatalog)) {
              const replacement = reconcileModelSelection(null, snapCatalog);
              modelSelectionRef.current = replacement;
              setModelSelection(replacement);
            }
          }
        }
      }

      const metaMap = new Map<
        string,
        {
          cloudStored: boolean;
          uploadedPath?: string;
          uploadedAt?: number;
          uploadedTargetDeviceId?: string;
          mimeType?: string;
        }
      >();
      const activeAtts = synced.cleared ? [] : synced.attachments;
      const nowMs = Date.now();
      const allowCloudDownload = openRef.current;
      const hydratable: HydratableDraftAttachment[] = [];
      const toFetchFiles: NewThreadDraftAttachment[] = [];

      for (const att of activeAtts) {
        metaMap.set(att.blobId, {
          cloudStored: att.cloudStored,
          uploadedPath: att.uploaded?.path,
          uploadedAt: att.uploadedAt,
          uploadedTargetDeviceId: att.uploadedTargetDeviceId,
          mimeType: att.mimeType,
        });
        const memFile = newThreadDraftStore.peekLocalBlob(targetScope, att.blobId);
        // When runners haven't loaded yet (`targetExec === ''`), preserve a fresh uploaded ref
        // against its original device so it is reused without re-upload once that Runner loads
        // (and automatically re-uploaded by useComposerAttachments if a different Runner is chosen).
        const reuseCheckDevice = targetExec || att.uploadedTargetDeviceId || savedExec;
        const reusable = isUploadedRefReusable(att, reuseCheckDevice, nowMs);
        if (memFile) {
          savedLocalBlobsRef.current.add(att.blobId);
        } else {
          toFetchFiles.push(att);
        }
        hydratable.push({
          blobId: att.blobId,
          name: att.name,
          size: att.size,
          mimeType: att.mimeType,
          category: att.category,
          file: memFile,
          uploaded: reusable ? att.uploaded ?? null : null,
          uploadedTargetDeviceId: att.uploadedTargetDeviceId,
          staleUploadedPath: !reusable ? att.uploaded?.path : undefined,
          needsUpload: !reusable,
          loadingRemoteBlob: !memFile && !reusable && (allowCloudDownload || !att.cloudStored),
        });
      }

      draftAttachmentMetaRef.current = metaMap;
      lastPersistedAttachmentsSigRef.current = hydratable
        .map((entry) => {
          const effectiveUploadedPath =
            entry.uploaded && !entry.needsUpload ? entry.uploaded.path : '';
          const effectiveTargetDeviceId =
            entry.uploaded && !entry.needsUpload
              ? entry.uploadedTargetDeviceId || targetExec
              : targetExec;
          return `${entry.blobId}:${effectiveUploadedPath}:${effectiveTargetDeviceId}`;
        })
        .join('|');
      hydrateDraftAttachmentsRef.current(hydratable, targetExec);

      for (const att of toFetchFiles) {
        void newThreadDraftStore
          .ensureAttachmentFile(targetScope, att, { allowCloudDownload })
          .then((file) => {
            if (hydrationGenRef.current !== gen) return;
            if (file) {
              savedLocalBlobsRef.current.add(att.blobId);
              attachResolvedFileRef.current(att.blobId, file, activeExecutorIdRef.current);
            } else if (allowCloudDownload) {
              attachResolvedFileRef.current(att.blobId, null, activeExecutorIdRef.current);
            }
          });
      }

      queueMicrotask(() => {
        if (hydrationGenRef.current === gen) {
          suppressDraftSyncRef.current = false;
        }
      });
    },
    [],
  );

  // Hydrate persisted local draft + subscribe to cross-tab & cloud draft updates.
  // Cloud network reads (`pullFromCloud` and R2 blob downloads) are deferred until `open === true`.
  useEffect(() => {
    savedLocalBlobsRef.current.clear();
    draftAttachmentMetaRef.current.clear();
    lastPersistedAttachmentsSigRef.current = '';
    if (!accountScope) return;
    applySyncedDraft(newThreadDraftStore.getDraft(accountScope), accountScope);
    const unsub = newThreadDraftStore.subscribe(accountScope, (remote) => {
      applySyncedDraft(remote, accountScope);
    });
    return unsub;
  }, [accountScope, applySyncedDraft]);

  // Persist attachment additions, uploads, and removals into local IndexedDB + cloud R2 draft.
  const attachmentsPersistSig = useMemo(
    () =>
      attachments.items
        .map((item) => `${item.localId}:${item.uploaded?.path ?? ''}:${item.targetDeviceId}`)
        .join('|'),
    [attachments.items],
  );
  // Record upload timestamps for project-launch attachments so relay TTL expiry is enforced
  // when reopening or submitting a parked project draft.
  useEffect(() => {
    if (!isProjectLaunch) return;
    const nowMs = Date.now();
    for (const item of attachments.items) {
      if (item.uploaded?.path && !projectAttachmentUploadMetaRef.current.has(item.uploaded.path)) {
        projectAttachmentUploadMetaRef.current.set(item.uploaded.path, {
          uploadedAt: nowMs,
          uploadedTargetDeviceId: item.targetDeviceId || activeExecutorIdRef.current,
        });
      }
    }
  }, [isProjectLaunch, attachments.items]);

  useEffect(() => {
    if (
      !accountScope ||
      suppressDraftSyncRef.current ||
      submitting ||
      isProjectLaunchRef.current ||
      launchedAsProjectRef.current ||
      rehydrateGlobalOnNextOpenRef.current ||
      preserveGlobalDraftDuringRestoreRef.current
    ) {
      return;
    }
    if (attachmentsPersistSig === lastPersistedAttachmentsSigRef.current) return;
    lastPersistedAttachmentsSigRef.current = attachmentsPersistSig;

    const nowMs = Date.now();
    const nextDraftAtts: NewThreadDraftAttachment[] = attachments.items.map((item) => {
      if (item.file && !savedLocalBlobsRef.current.has(item.localId)) {
        savedLocalBlobsRef.current.add(item.localId);
        void newThreadDraftStore.putLocalBlob(accountScope, item.localId, item.file);
      }
      const prevMeta = draftAttachmentMetaRef.current.get(item.localId);
      const uploadedPath = item.uploaded?.path;
      const uploadedAt =
        uploadedPath && prevMeta?.uploadedPath === uploadedPath && prevMeta.uploadedAt
          ? prevMeta.uploadedAt
          : uploadedPath
            ? nowMs
            : undefined;
      const uploadedTargetDeviceId = uploadedPath
        ? item.targetDeviceId || prevMeta?.uploadedTargetDeviceId || activeExecutorIdRef.current
        : undefined;
      const mimeType =
        item.uploaded?.mimeType ||
        item.file?.type ||
        prevMeta?.mimeType ||
        'application/octet-stream';
      const cloudStored = prevMeta?.cloudStored === true;
      draftAttachmentMetaRef.current.set(item.localId, {
        cloudStored,
        uploadedPath,
        uploadedAt,
        uploadedTargetDeviceId,
        mimeType,
      });
      return {
        blobId: item.localId,
        name: item.name,
        size: item.size,
        mimeType,
        category: item.category,
        ...(item.uploaded?.sha256 ? { sha256: item.uploaded.sha256 } : {}),
        cloudStored,
        ...(item.uploaded ? { uploaded: item.uploaded } : {}),
        ...(uploadedTargetDeviceId ? { uploadedTargetDeviceId } : {}),
        ...(uploadedAt ? { uploadedAt } : {}),
      };
    });

    const keepIds = new Set(nextDraftAtts.map((a) => a.blobId));
    for (const id of [...savedLocalBlobsRef.current]) {
      if (!keepIds.has(id)) savedLocalBlobsRef.current.delete(id);
    }
    for (const id of [...draftAttachmentMetaRef.current.keys()]) {
      if (!keepIds.has(id)) draftAttachmentMetaRef.current.delete(id);
    }

    // If the draft belongs to a currently offline Runner while another Runner is displayed as a
    // fallback, preserve the saved Runner / workingDir / modelSelection during automatic attachment
    // hydration or re-uploads until the user explicitly changes the target.
    const retainOfflineTarget =
      Boolean(draftExecutorIdRef.current) &&
      draftExecutorIdRef.current !== activeExecutorIdRef.current;

    newThreadDraftStore.updateDraft(
      accountScope,
      {
        prompt: promptRef.current,
        executorId: retainOfflineTarget ? draftExecutorIdRef.current : activeExecutorIdRef.current,
        workingDir: retainOfflineTarget
          ? (draftWorkingDirRef.current ?? '')
          : workingDirRef.current,
        modelSelection: retainOfflineTarget
          ? draftModelSelectionRef.current
          : chosenModelSelection(),
        permissionMode: retainOfflineTarget
          ? draftPermissionModeRef.current
          : permissionSourceRef.current === 'explicit'
            ? permissionModeRef.current
            : null,
        attachments: nextDraftAtts,
      },
      { immediatePersist: true, immediateCloudPush: true },
    );
  }, [accountScope, attachmentsPersistSig, attachments.items, submitting]);

  useEffect(() => {
    if (open) {
      onRefreshRunnersRef.current?.();
      if (accountScope && !isProjectLaunch) {
        // Revalidate retained attachment references in case the tab sat open past Agent-Net media TTL.
        revalidateExpiredAttachmentsRef.current(isRetainedAttachmentExpired);
        // Download any cloud-backed attachment blobs that were deferred while the modal was closed.
        const currentDraft = newThreadDraftStore.getDraft(accountScope);
        const gen = hydrationGenRef.current;
        if (!currentDraft.cleared) {
          for (const att of currentDraft.attachments) {
            if (!savedLocalBlobsRef.current.has(att.blobId) && att.cloudStored) {
              void newThreadDraftStore
                .ensureAttachmentFile(accountScope, att, { allowCloudDownload: true })
                .then((file) => {
                  if (hydrationGenRef.current !== gen || isProjectLaunchRef.current) return;
                  if (file) savedLocalBlobsRef.current.add(att.blobId);
                  attachResolvedFileRef.current(att.blobId, file, activeExecutorIdRef.current);
                });
            }
          }
        }
        if (!draftCloudSocket.isConnected(accountScope)) {
          void newThreadDraftStore.pullFromCloud(accountScope);
        }
      }
    } else if (wasOpenRef.current && accountScope) {
      void newThreadDraftStore.flushCloudSync(accountScope);
    }
    wasOpenRef.current = open;
  }, [open, accountScope, isProjectLaunch, isRetainedAttachmentExpired]);

  useEffect(() => {
    if (!open) {
      setOpenPicker(null);
      setIsDragOver(false);
      dragDepthRef.current = 0;
      pendingSendClientIdRef.current = null;
      pendingCreatedThreadRef.current = null;
      appliedSavedWorkdirKeyRef.current = '';
      appliedPreferredWorkdirRef.current = false;
      activePreferredTargetRef.current = null;
      pendingProjectAttachmentRestoreRef.current = null;
      previousAttachmentScopeKeyRef.current = attachmentScopeKey;
      const prevManualRunnerId = manualProjectRunnerIdRef.current;
      manualProjectRunnerIdRef.current = null;
      projectExplicitModelRef.current = null;
      projectExplicitPermRef.current = null;
      if (launchedAsProjectRef.current) {
        const key = activeProjectDraftKeyRef.current;
        if (key) {
          const readyAttachments = attachments.items
            .filter((item): item is typeof item & { uploaded: NonNullable<typeof item.uploaded> } =>
              Boolean(item.uploaded),
            )
            .map((item) => {
              const meta = projectAttachmentUploadMetaRef.current.get(item.uploaded.path);
              return {
                file: item.file,
                uploaded: item.uploaded,
                uploadedAt: meta?.uploadedAt,
                uploadedTargetDeviceId:
                  meta?.uploadedTargetDeviceId || item.targetDeviceId || activeExecutorIdRef.current,
              };
            });
          const pendingFiles = attachments.items
            .filter((item): item is typeof item & { file: File } => !item.uploaded && Boolean(item.file))
            .map((item) => item.file);
          if (
            promptRef.current.trim().length > 0 ||
            readyAttachments.length > 0 ||
            pendingFiles.length > 0
          ) {
            projectLaunchDraftsRef.current.set(key, {
              prompt: promptRef.current,
              executorId: activeExecutorIdRef.current,
              manualRunnerId: prevManualRunnerId,
              workingDir: workingDirRef.current,
              modelSelection: modelSelectionRef.current,
              explicitModel: selectionSourceRef.current === 'explicit',
              permissionMode: permissionModeRef.current,
              explicitPermission: permissionSourceRef.current === 'explicit',
              readyAttachments,
              pendingFiles,
            });
          } else {
            projectLaunchDraftsRef.current.delete(key);
          }
          setParkedProjectDraftCount(projectLaunchDraftsRef.current.size);
        }
        activeProjectDraftKeyRef.current = null;
        launchedAsProjectRef.current = false;
        rehydrateGlobalOnNextOpenRef.current = true;
      }
      if (preserveGlobalDraftDuringRestoreRef.current) {
        const retryExec = activeExecutorIdRef.current;
        const retryDir = workingDirRef.current.trim();
        if (retryExec && retryDir) {
          const retryKey = `${accountScope || 'anonymous'}::project::${retryExec}::${retryDir}`;
          const retryReadyAttachments = attachments.items
            .filter((item): item is typeof item & { uploaded: NonNullable<typeof item.uploaded> } =>
              Boolean(item.uploaded),
            )
            .map((item) => {
              const meta = projectAttachmentUploadMetaRef.current.get(item.uploaded.path);
              return {
                file: item.file,
                uploaded: item.uploaded,
                uploadedAt: meta?.uploadedAt,
                uploadedTargetDeviceId: meta?.uploadedTargetDeviceId || item.targetDeviceId || retryExec,
              };
            });
          const retryPendingFiles = attachments.items
            .filter((item): item is typeof item & { file: File } => !item.uploaded && Boolean(item.file))
            .map((item) => item.file);
          if (
            promptRef.current.trim().length > 0 ||
            retryReadyAttachments.length > 0 ||
            retryPendingFiles.length > 0
          ) {
            projectLaunchDraftsRef.current.set(retryKey, {
              prompt: promptRef.current,
              executorId: retryExec,
              manualRunnerId: null,
              workingDir: retryDir,
              modelSelection: modelSelectionRef.current,
              explicitModel: selectionSourceRef.current === 'explicit',
              permissionMode: permissionModeRef.current,
              explicitPermission: permissionSourceRef.current === 'explicit',
              readyAttachments: retryReadyAttachments,
              pendingFiles: retryPendingFiles,
            });
            setParkedProjectDraftCount(projectLaunchDraftsRef.current.size);
          }
        }
        preserveGlobalDraftDuringRestoreRef.current = false;
        rehydrateGlobalOnNextOpenRef.current = true;
      }
      dirPickShownModelRef.current = null;
      setLightboxImage(null);
      return;
    }
    if (!restoreDraft || appliedRestoreNonceRef.current === restoreDraft.nonce) {
      setError(null);
    }
    const saved = readSavedExecutorId();
    const restoreTarget =
      restoreDraft && appliedRestoreNonceRef.current !== restoreDraft.nonce
        ? onlineRunners.find((r) => r.deviceId === restoreDraft.executorId)
        : undefined;
    const preferred = preferredExecutorId
      ? onlineRunners.find((r) => r.deviceId === preferredExecutorId)
      : undefined;

    if (isProjectLaunch) {
      if (!launchedAsProjectRef.current) {
        launchedAsProjectRef.current = true;
        activeProjectDraftKeyRef.current = projectLaunchKey;
        const savedProjectDraft = projectLaunchKey
          ? projectLaunchDraftsRef.current.get(projectLaunchKey) ?? null
          : null;
        if (savedProjectDraft) {
          setPrompt(savedProjectDraft.prompt);
          manualProjectRunnerIdRef.current = savedProjectDraft.manualRunnerId;
          projectExplicitModelRef.current = savedProjectDraft.explicitModel
            ? savedProjectDraft.modelSelection
            : null;
          projectExplicitPermRef.current = savedProjectDraft.explicitPermission
            ? savedProjectDraft.permissionMode
            : null;
          const desiredRunnerId = savedProjectDraft.manualRunnerId ?? preferredExecutorId ?? savedProjectDraft.executorId;
          const targetOnlineRunner = desiredRunnerId
            ? onlineRunners.find((r) => r.deviceId === desiredRunnerId)
            : undefined;
          const targetExecForRestore = targetOnlineRunner?.deviceId ?? '';
          if (targetExecForRestore) {
            activePreferredTargetRef.current = {
              executorId: targetExecForRestore,
              workingDir: savedProjectDraft.workingDir,
            };
            appliedPreferredWorkdirRef.current = true;
            workingDirRef.current = savedProjectDraft.workingDir;
            setWorkingDir(savedProjectDraft.workingDir);
            const hasSavedAttachments =
              savedProjectDraft.readyAttachments.length > 0 ||
              savedProjectDraft.pendingFiles.length > 0;
            const sameLiveAttachmentScope =
              previousAttachmentScopeKeyRef.current === attachmentScopeKey &&
              executorId === targetExecForRestore &&
              attachments.items.length > 0;
            if (sameLiveAttachmentScope) {
              // The attachment hook never left this project scope, so ready and in-flight
              // items are still live in memory; only revalidate relay TTL expiry without re-adding.
              revalidateExpiredAttachmentsRef.current(isRetainedAttachmentExpired);
            } else if (hasSavedAttachments) {
              // Defer attachment restore until `useComposerAttachments` is bound and enabled
              // on `targetExecForRestore` (avoids dropping pendingFiles while awaitingTargetExecutor).
              pendingProjectAttachmentRestoreRef.current = {
                targetExecutorId: targetExecForRestore,
                readyAttachments: savedProjectDraft.readyAttachments,
                pendingFiles: savedProjectDraft.pendingFiles,
              };
            }
          }
        } else {
          projectExplicitModelRef.current = null;
          projectExplicitPermRef.current = null;
          setPrompt('');
          composerRef.current?.clear();
        }
      }
      if (manualProjectRunnerIdRef.current !== null) {
        // Keep the user's manually chosen Runner bound through disconnects and reconnects;
        // disable sending while offline instead of silently moving prompt/attachments elsewhere.
        const chosenRunner = onlineRunners.find(
          (r) => r.deviceId === manualProjectRunnerIdRef.current,
        );
        const nextExec = chosenRunner ? chosenRunner.deviceId : '';
        if (nextExec !== executorId) {
          setExecutorId(nextExec);
        }
      } else if (preferredExecutorId) {
        // Explicit project launches stay bound to their Runner and never silently fall back
        // to another online machine if that Runner just went offline.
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
      setTimeout(() => composerRef.current?.focus('end'), 20);
      return;
    }

    const returningFromProjectLaunch = rehydrateGlobalOnNextOpenRef.current;
    if (returningFromProjectLaunch && !restoreTarget) {
      rehydrateGlobalOnNextOpenRef.current = false;
      if (accountScope) {
        applySyncedDraft(newThreadDraftStore.getDraft(accountScope), accountScope);
      }
    }

    const draftTarget = draftExecutorIdRef.current
      ? onlineRunners.find((r) => r.deviceId === draftExecutorIdRef.current)
      : undefined;
    const savedRunner = saved ? onlineRunners.find((r) => r.deviceId === saved) : undefined;
    const currentRunner = onlineRunners.find((r) => r.deviceId === executorId);
    const valid = returningFromProjectLaunch
      ? (restoreTarget ?? preferred ?? draftTarget ?? savedRunner ?? currentRunner ?? onlineRunners[0])
      : (restoreTarget ?? preferred ?? draftTarget ?? currentRunner ?? savedRunner ?? onlineRunners[0]);
    if (valid && valid.deviceId !== executorId) {
      if (draftTarget && valid.deviceId === draftTarget.deviceId) {
        prevExecutorIdRef.current = valid.deviceId;
      }
      setExecutorId(valid.deviceId);
    }
    setTimeout(() => composerRef.current?.focus('end'), 20);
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

  // Flush any deferred parked-project attachment restore once `useComposerAttachments` is bound
  // and enabled on the project's target Runner (after `awaitingTargetExecutor` settles).
  useEffect(() => {
    if (!open || !isProjectLaunch || !executorId || awaitingTargetExecutor) return;
    const pending = pendingProjectAttachmentRestoreRef.current;
    if (!pending || pending.targetExecutorId !== executorId) return;
    pendingProjectAttachmentRestoreRef.current = null;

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
      attachments.restoreReadyAttachments(
        pending.readyAttachments.map((att) => ({
          file: att.file,
          uploaded: att.uploaded,
        })),
        executorId,
        { reupload: !allReusable },
      );
    } else {
      attachments.clearAll({ discardRemote: false });
    }
    if (pending.pendingFiles.length > 0) {
      attachments.addFiles(pending.pendingFiles);
    }
  }, [
    open,
    isProjectLaunch,
    executorId,
    awaitingTargetExecutor,
    attachments.clearAll,
    attachments.restoreReadyAttachments,
    attachments.addFiles,
  ]);

  useEffect(() => {
    if (!open || !executorId || awaitingTargetExecutor) return;
    let active = true;
    let liveSettled = false;
    const releaseDevice = api.retainDeviceConfig(executorId);

    prevExecutorIdRef.current = executorId;
    // Apply an explicit project target from the caller (e.g. sidebar project new-thread action)
    // once per modal open and preserve it across roster retries; otherwise apply the draft's
    // Runner-bound working directory if it belongs to this Runner, or fall back to saved workdir.
    const workdirKey = `${accountScope}::${executorId}`;
    const currentRestoreDraft = restoreDraftRef.current;
    const hasPendingRestoreDraft = Boolean(
      currentRestoreDraft && appliedRestoreNonceRef.current !== currentRestoreDraft.nonce,
    );
    const {
      executorId: propPreferredExec,
      workingDir: propPreferredDir,
    } = preferredTargetPropRef.current;
    const preferredDirForExecutor =
      !hasPendingRestoreDraft &&
      !appliedPreferredWorkdirRef.current &&
      propPreferredDir != null &&
      (!propPreferredExec || executorId === propPreferredExec)
        ? propPreferredDir
        : null;
    const activeProjectDir =
      activePreferredTargetRef.current &&
      activePreferredTargetRef.current.executorId === executorId
        ? activePreferredTargetRef.current.workingDir
        : null;
    let resolvedWorkingDir = workingDirRef.current;
    if (preferredDirForExecutor !== null) {
      appliedPreferredWorkdirRef.current = true;
      activePreferredTargetRef.current = {
        executorId,
        workingDir: preferredDirForExecutor,
      };
      appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = preferredDirForExecutor;
      if (workingDirRef.current !== resolvedWorkingDir) {
        workingDirRef.current = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (activeProjectDir !== null) {
      appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = activeProjectDir;
      if (workingDirRef.current !== resolvedWorkingDir) {
        workingDirRef.current = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (
      !isProjectLaunchRef.current &&
      draftExecutorIdRef.current &&
      executorId === draftExecutorIdRef.current &&
      draftWorkingDirRef.current !== null
    ) {
      appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = draftWorkingDirRef.current;
      if (workingDirRef.current !== resolvedWorkingDir) {
        workingDirRef.current = resolvedWorkingDir;
        setWorkingDir(resolvedWorkingDir);
      }
    } else if (appliedSavedWorkdirKeyRef.current !== workdirKey) {
      appliedSavedWorkdirKeyRef.current = workdirKey;
      resolvedWorkingDir = readSavedWorkingDir(executorId);
      workingDirRef.current = resolvedWorkingDir;
      setWorkingDir(resolvedWorkingDir);
    }

    const draftMatchesTarget =
      !isProjectLaunchRef.current &&
      (!draftExecutorIdRef.current || draftExecutorIdRef.current === executorId);
    const projectExplicitModel = isProjectLaunchRef.current
      ? projectExplicitModelRef.current
      : null;
    const draftModel =
      projectExplicitModel ??
      (draftModelSelectionRef.current && draftMatchesTarget
        ? draftModelSelectionRef.current
        : null);
    const dirSaved = draftModel
      ? null
      : readSavedDirModelSelection(executorId, resolvedWorkingDir);
    const initialSelection =
      draftModel ?? dirSaved ?? readSavedExecutorFallbackModelSelection(accountScope, executorId);
    if (draftModel) {
      desiredSelectionRef.current = draftModel;
      selectionSourceRef.current = 'explicit';
    } else if (dirSaved) {
      desiredSelectionRef.current = dirSaved;
      selectionSourceRef.current = 'dir-saved';
    } else {
      desiredSelectionRef.current = null;
      selectionSourceRef.current = null;
    }
    setRosterLoadError(null);
    setError(null);
    setRunnerMeta(null);
    setLoadingRemoteCatalogs(false);
    setRecentDirs(api.peekCachedRunnerWorkdirs(executorId) ?? []);
    setProjectAliases(api.peekCachedRunnerProjectAliases(executorId));
    modelSelectionRef.current = initialSelection;
    setModelSelection(initialSelection);

    const projectExplicitPerm = isProjectLaunchRef.current
      ? projectExplicitPermRef.current
      : null;
    const draftPerm =
      projectExplicitPerm ??
      (draftPermissionModeRef.current && draftMatchesTarget
        ? draftPermissionModeRef.current
        : null);
    if (draftPerm) {
      permissionSourceRef.current = 'explicit';
      setHasExplicitDraftPermission(true);
      permissionModeRef.current = draftPerm;
      setPermissionMode(draftPerm);
    } else {
      setHasExplicitDraftPermission(false);
      const dirSavedPerm = readSavedDirPermissionMode(executorId, resolvedWorkingDir);
      if (dirSavedPerm) {
        permissionSourceRef.current = 'dir-saved';
        permissionModeRef.current = dirSavedPerm;
        setPermissionMode(dirSavedPerm);
      } else {
        const threadPerm = findLastThreadPermissionModeForDir({
          threads: threadsRef.current,
          executorId,
          workingDir: resolvedWorkingDir,
        });
        permissionSourceRef.current = threadPerm ? 'dir-thread' : null;
        permissionModeRef.current = threadPerm;
        setPermissionMode(threadPerm);
      }
    }

    // If the persistent DeviceConfigSyncStore already holds a clean live primary snapshot for
    // this runner (and this is not an explicit Retry), reuse it with 0 duplicate primary RPCs
    // and independently refresh remote catalogs only if they are missing, stale, or expired.
    const existingSnap = api.getDeviceConfigSnapshot(executorId);
    const isExplicitRetry = rosterReloadNonce > 0;
    const hasCleanPrimary = Boolean(
      !isExplicitRetry &&
        existingSnap &&
        existingSnap.primaryLoaded &&
        !existingSnap.hasStalePrimary &&
        !existingSnap.meta.agentsLoadError,
    );

    if (hasCleanPrimary && existingSnap) {
      liveSettled = true;
      applyMetaState(existingSnap.meta, executorId, { isLive: true });
      setLoadingRoster(false);
      if (existingSnap.hasStaleProjectAliases) {
        void api
          .getRunnerProjectAliases(executorId)
          .then((aliases) => {
            if (active && aliases) setProjectAliases(aliases);
          })
          .catch(() => undefined);
      }
      if (!existingSnap.remoteCatalogsFresh) {
        setLoadingRemoteCatalogs(true);
        void api
          .getRunnerRemoteCatalogs(executorId)
          .catch(() => undefined)
          .finally(() => {
            if (active) setLoadingRemoteCatalogs(false);
          });
      }
      return () => {
        active = false;
        releaseDevice();
      };
    }

    if (
      !isExplicitRetry &&
      existingSnap &&
      (existingSnap.primaryLoaded || existingSnap.coreReady) &&
      !existingSnap.meta.agentsLoadError
    ) {
      applyMetaState(existingSnap.meta, executorId, { isLive: true });
      setLoadingRoster(false);
    } else {
      setLoadingRoster(true);
      const memCached = api.peekCachedRunnerMeta(executorId);
      if (memCached && !memCached.agentsLoadError) {
        applyMetaState(memCached, executorId, { isLive: false });
      } else {
        void api.getCachedRunnerMeta(executorId).then((cached) => {
          if (!active || liveSettled || !cached || cached.agentsLoadError) return;
          applyMetaState(cached, executorId, { isLive: false });
        });
      }
    }

    // Load missing or invalidated primary domains via DeviceConfigSyncStore (single-flight).
    // Submission unlocks as soon as agents + providers answer; remote discovery runs only
    // when stale, expired, or explicitly retried.
    const needsRemote = isExplicitRetry || !existingSnap || !existingSnap.remoteCatalogsFresh;
    void api
      .getRunnerMeta(executorId, { onlyStale: !isExplicitRetry })
      .then((meta) => {
        if (!active) return;
        liveSettled = true;
        applyMetaState(meta, executorId, { isLive: true });
        if (!meta.agentsLoadError && needsRemote) {
          setLoadingRemoteCatalogs(true);
          void api
            .getRunnerRemoteCatalogs(executorId)
            .catch(() => undefined)
            .finally(() => {
              if (active) setLoadingRemoteCatalogs(false);
            });
        }
      })
      .catch((err) => {
        if (!active) return;
        liveSettled = true;
        setRosterLoadError(
          t('newThread.errLoadRoster', {
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      })
      .finally(() => {
        if (active) {
          setLoadingRoster(false);
        }
      });

    return () => {
      active = false;
      releaseDevice();
    };
  }, [open, accountScope, executorId, awaitingTargetExecutor, rosterReloadNonce, applyMetaState, t]);

  // Restore a failed new-task draft into the modal once the target executor is active,
  // or restore any previously stashed modal draft the next time the modal opens normally.
  useEffect(() => {
    if (!open) return;
    if (restoreDraft && appliedRestoreNonceRef.current !== restoreDraft.nonce) {
      const targetOnline = onlineRunners.some((r) => r.deviceId === restoreDraft.executorId);
      if (targetOnline && executorId !== restoreDraft.executorId) return;
      appliedRestoreNonceRef.current = restoreDraft.nonce;
      activePreferredTargetRef.current = null;
      restoreStashedOnNextOpenRef.current = false;
      prevExecutorIdRef.current = executorId;
      // Preserve any existing unsent modal draft (including attachments) before replacing it.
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
        accountScope && rehydrateGlobalOnNextOpenRef.current
          ? newThreadDraftStore.getDraft(accountScope)
          : null;
      const hasUntouchedGlobalDraft = Boolean(
        persistedGlobalDraft && hasMeaningfulNewThreadDraft(persistedGlobalDraft),
      );
      if (hasUntouchedGlobalDraft) {
        // Failed project send opened for Edit while an unrelated global draft still lives in
        // newThreadDraftStore: keep the retry isolated so editing/resubmitting never overwrites
        // or clears that global draft, and rehydrate it on the next global open.
        preserveGlobalDraftDuringRestoreRef.current = true;
      } else if (hasExistingDraft && differsFromRestore && !stashedDraftRef.current) {
        stashedDraftRef.current = {
          executorId,
          prompt,
          workingDir,
          modelSelection,
          permissionMode:
            showPermissionMenu && permissionSourceRef.current === 'explicit'
              ? permissionModeRef.current
              : null,
          attachments: existingUploadedFiles,
        };
      }
      rehydrateGlobalOnNextOpenRef.current = false;
      setPrompt(nextPrompt);
      const restoredDir = restoreDraft.workingDir ?? '';
      workingDirRef.current = restoredDir;
      setWorkingDir(restoredDir);
      setError(restoreDraft.error ?? null);
      if (!preserveGlobalDraftDuringRestoreRef.current) {
        draftExecutorIdRef.current = executorId;
        draftWorkingDirRef.current = restoredDir;
      }
      if (restoreDraft.modelSelection) {
        desiredSelectionRef.current = restoreDraft.modelSelection;
        selectionSourceRef.current = 'explicit';
        if (!preserveGlobalDraftDuringRestoreRef.current) {
          draftModelSelectionRef.current = restoreDraft.modelSelection;
        }
        modelSelectionRef.current = restoreDraft.modelSelection;
        setModelSelection(restoreDraft.modelSelection);
      }
      const sameDevice = executorId === restoreDraft.executorId;
      const restoredPerm = normalizeStoredPermissionMode(restoreDraft.permissionMode);
      const appliedRestoredPerm = sameDevice ? restoredPerm : null;
      if (appliedRestoredPerm) {
        permissionSourceRef.current = 'explicit';
        setHasExplicitDraftPermission(true);
        if (!preserveGlobalDraftDuringRestoreRef.current) {
          draftPermissionModeRef.current = appliedRestoredPerm;
        }
        permissionModeRef.current = appliedRestoredPerm;
        setPermissionMode(appliedRestoredPerm);
      } else {
        setHasExplicitDraftPermission(false);
        if (!preserveGlobalDraftDuringRestoreRef.current) {
          draftPermissionModeRef.current = null;
        }
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, restoredDir)
          : null;
        permissionSourceRef.current = dirSavedPerm ? 'dir-saved' : null;
        permissionModeRef.current = dirSavedPerm;
        setPermissionMode(dirSavedPerm);
      }
      attachments.restoreReadyAttachments(restoreDraft.attachments ?? [], executorId, {
        reupload: Boolean(restoreDraft.keepProtected) || !sameDevice,
      });
      if (accountScope && !preserveGlobalDraftDuringRestoreRef.current) {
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
      onConsumeRestoreDraftRef.current?.();
      return;
    }

    if (!restoreDraft && !isProjectLaunch && restoreStashedOnNextOpenRef.current && stashedDraftRef.current) {
      const stashed = stashedDraftRef.current;
      stashedDraftRef.current = null;
      restoreStashedOnNextOpenRef.current = false;
      setPrompt(stashed.prompt);
      workingDirRef.current = stashed.workingDir;
      setWorkingDir(stashed.workingDir);
      draftExecutorIdRef.current = executorId;
      draftWorkingDirRef.current = stashed.workingDir;
      if (stashed.modelSelection) {
        desiredSelectionRef.current = stashed.modelSelection;
        selectionSourceRef.current = 'explicit';
        draftModelSelectionRef.current = stashed.modelSelection;
        modelSelectionRef.current = stashed.modelSelection;
        setModelSelection(stashed.modelSelection);
      }
      const stashedSameDevice = executorId === stashed.executorId;
      const appliedStashedPerm = stashedSameDevice ? stashed.permissionMode : null;
      if (appliedStashedPerm) {
        permissionSourceRef.current = 'explicit';
        setHasExplicitDraftPermission(true);
        draftPermissionModeRef.current = appliedStashedPerm;
        permissionModeRef.current = appliedStashedPerm;
        setPermissionMode(appliedStashedPerm);
      } else {
        setHasExplicitDraftPermission(false);
        draftPermissionModeRef.current = null;
        const dirSavedPerm = executorId
          ? readSavedDirPermissionMode(executorId, stashed.workingDir)
          : null;
        permissionSourceRef.current = dirSavedPerm ? 'dir-saved' : null;
        permissionModeRef.current = dirSavedPerm;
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
  }, [open, accountScope, restoreDraft, executorId, onlineRunners, attachments, prompt, workingDir, modelSelection, showPermissionMenu]);

  // Refresh the matching list when opening a popover only when stale/expired or not yet fresh,
  // avoiding duplicate Device Link traffic while the store is already synced via live pushes.
  useEffect(() => {
    if (!open) return;
    let active = true;
    if (openPicker === 'device') {
      onRefreshRunnersRef.current?.();
    } else if (openPicker === 'workdir' && executorId) {
      triggerWorkdirRefresh(executorId);
    } else if (openPicker === 'model' && executorId && !loadingRosterRef.current) {
      const snap = api.getDeviceConfigSnapshot(executorId);
      const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
      const needsRemote = !snap || !snap.remoteCatalogsFresh;
      // Cindy Desktop does not forward `maker:plugin-engines-changed` over Device Link
      // (async `PUT /harnesses` model discovery and Settings → Model Providers toggles),
      // so always trigger a lightweight single-flight plugin check (+ cooldown-gated
      // `maker:refresh-plugin-engines`) when opening the model picker.
      void api.refreshRunnerPluginsForPicker(executorId).catch(() => undefined);
      if (needsPrimary) {
        void api
          .getRunnerMeta(executorId, { onlyStale: true })
          .then((meta) => {
            if (!active || meta.agentsLoadError || !needsRemote) return;
            void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
          })
          .catch(() => undefined);
      } else if (needsRemote) {
        void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
      }
    }
    return () => {
      active = false;
    };
  }, [open, openPicker, executorId, triggerWorkdirRefresh]);

  // Re-check plugin engines, domains invalidated while backgrounded/link-closed, and cloud drafts
  // when returning to an open modal; flush unsynced draft edits immediately when backgrounded.
  useEffect(() => {
    if (!open) return;
    let active = true;
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        if (accountScope) {
          void newThreadDraftStore.flushCloudSync(accountScope);
        }
        return;
      }
      if (accountScope) {
        if (!draftCloudSocket.isConnected(accountScope)) {
          void newThreadDraftStore.pullFromCloud(accountScope);
        }
      }
      if (!executorId) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      const needsPrimary = !snap || !snap.primaryLoaded || snap.hasStalePrimary;
      const needsRemote = !snap || !snap.remoteCatalogsFresh;
      if (needsPrimary) {
        void api
          .getRunnerMeta(executorId, { onlyStale: true })
          .then((meta) => {
            if (!active || meta.agentsLoadError || !needsRemote) return;
            void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
          })
          .catch(() => undefined);
      } else {
        void api.refreshRunnerPluginsIfStale(executorId, 2_000).catch(() => undefined);
        if (
          openPickerRef.current === 'workdir' &&
          (!snap || snap.hasStaleWorkdirs || snap.hasStaleProjectAliases)
        ) {
          triggerWorkdirRefresh(executorId);
        } else if (!snap || snap.hasStaleProjectAliases) {
          void api
            .getRunnerProjectAliases(executorId)
            .then((aliases) => {
              if (active && aliases) setProjectAliases(aliases);
            })
            .catch(() => undefined);
        }
        if (!loadingRosterRef.current && needsRemote) {
          void api.getRunnerRemoteCatalogs(executorId).catch(() => undefined);
        }
      }
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      active = false;
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [open, accountScope, executorId, triggerWorkdirRefresh]);

  // Subscribe to real-time DeviceConfigSyncStore updates (driven by persistent `sessions`
  // push channels: provider, agents, favorites, model-catalog, plugins, draft, workdirs).
  useEffect(() => {
    if (!open || !executorId || awaitingTargetExecutor) return;
    return api.subscribeEvents((event) => {
      if (event.type !== 'device-config' || event.data.deviceId !== executorId) return;
      const snap = api.getDeviceConfigSnapshot(executorId);
      if (!snap) return;
      const isLiveReady = snap.primaryLoaded || snap.coreReady;
      applyMetaState(snap.meta, executorId, { isLive: isLiveReady });
      // Unlock submission as soon as agents + providers have answered live; slow optional
      // reads (favorites/plugins/workdirs) continue in the background without blocking Send.
      if (isLiveReady) {
        setLoadingRoster(false);
      }
    });
  }, [open, executorId, awaitingTargetExecutor, applyMetaState]);

  // Re-evaluate directory thread history when `threads` finishes syncing after the model
  // catalog is already loaded (e.g. cold boot with cached runner meta), without overriding
  // an explicit user pick or a saved per-directory preference.
  useEffect(() => {
    if (!open || !executorId || catalog.allItems.length === 0) return;
    const source = selectionSourceRef.current;
    if (source === 'explicit' || source === 'dir-saved') return;
    const dirSaved = readSavedDirModelSelection(executorId, workingDirRef.current);
    if (dirSaved) {
      const reconciled = reconcileModelSelection(dirSaved, catalog, { allowFallback: false });
      desiredSelectionRef.current = dirSaved;
      selectionSourceRef.current = 'dir-saved';
      modelSelectionRef.current = reconciled;
      setModelSelection(reconciled);
      return;
    }
    const threadMatch = findLastThreadModelSelectionForDir({
      threads,
      executorId,
      workingDir: workingDirRef.current,
      catalog,
    });
    if (!threadMatch) {
      const inferred = modelSelectionRef.current;
      if (inferred && usesUnavailableSourceCopy(inferred, catalog)) {
        const replacement = reconcileModelSelection(null, catalog);
        desiredSelectionRef.current = replacement;
        selectionSourceRef.current = replacement ? 'fallback' : null;
        modelSelectionRef.current = replacement;
        setModelSelection(replacement);
      }
      return;
    }
    desiredSelectionRef.current = threadMatch;
    selectionSourceRef.current = 'dir-thread';
    const prev = modelSelectionRef.current;
    if (
      prev &&
      prev.itemId === threadMatch.itemId &&
      prev.harness === threadMatch.harness &&
      prev.effort === threadMatch.effort &&
      prev.speed === threadMatch.speed
    ) {
      return;
    }
    modelSelectionRef.current = threadMatch;
    setModelSelection(threadMatch);
  }, [open, executorId, threads, catalog]);

  // Do NOT re-evaluate permission mode from late-arriving `threads` history while the modal
  // is already open: a background history sync must never silently elevate an open draft's
  // permission mode (e.g. from Default permissions to Full access) before the user clicks Send.

  useEffect(() => {
    if (!showPermissionMenu && openPicker === 'permission') {
      setOpenPicker(null);
    }
  }, [showPermissionMenu, openPicker]);

  if (!open) return null;

  const canSubmit =
    Boolean(executorId) &&
    !rosterLoadError &&
    !loadingRoster &&
    !submitting &&
    !attachments.hasUploading &&
    !attachments.hasFailed &&
    Boolean(resolvedModel);

  const hasSendableInput = Boolean(prompt.trim()) || attachments.readyAttachments.length > 0;
  const useModEnterShortcut = !plainEnterSends || isTouchOnly || !hasSendableInput;
  const activeSendShortcut = useModEnterShortcut ? sendShortcut : 'Enter';
  const activeSendAriaShortcut = useModEnterShortcut
    ? formatShortcutForAria('Mod+Enter', detectIsMac())
    : 'Enter';

  const submitTooltip: { label: string; shortcut: string | null; ariaShortcut: string | null } =
    attachments.hasUploading
      ? { label: t('composer.attachPendingSend'), shortcut: null, ariaShortcut: null }
      : attachments.hasFailed
        ? { label: t('composer.attachFailedSend'), shortcut: null, ariaShortcut: null }
        : {
            label: t('newThread.submitHint'),
            shortcut: activeSendShortcut,
            ariaShortcut: activeSendAriaShortcut,
          };

  const handleSelectModel = (next: ModelSelectionState) => {
    dirPickShownModelRef.current = null;
    desiredSelectionRef.current = next;
    selectionSourceRef.current = 'explicit';
    if (isProjectLaunchRef.current) {
      projectExplicitModelRef.current = next;
    } else if (!preserveGlobalDraftDuringRestoreRef.current) {
      draftModelSelectionRef.current = next;
    }
    pendingCreatedThreadRef.current = null;
    modelSelectionRef.current = next;
    setModelSelection(next);
    if (executorId) writeSavedModelSelection(accountScope, executorId, workingDirRef.current, next);
    if (
      accountScope &&
      !suppressDraftSyncRef.current &&
      !isProjectLaunchRef.current &&
      !preserveGlobalDraftDuringRestoreRef.current &&
      (promptRef.current.trim().length > 0 ||
        workingDirRef.current.trim().length > 0 ||
        attachments.items.length > 0)
    ) {
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId,
          workingDir: workingDirRef.current,
          modelSelection: next,
        },
        { immediatePersist: true },
      );
    }
  };

  const handleSelectPermissionMode = (next: SharedPermissionMode) => {
    permissionSourceRef.current = 'explicit';
    setHasExplicitDraftPermission(true);
    if (isProjectLaunchRef.current) {
      projectExplicitPermRef.current = next;
    } else if (!preserveGlobalDraftDuringRestoreRef.current) {
      draftPermissionModeRef.current = next;
    }
    pendingCreatedThreadRef.current = null;
    permissionModeRef.current = next;
    setPermissionMode(next);
    if (executorId) writeSavedPermissionMode(executorId, workingDirRef.current, next);
    if (
      accountScope &&
      !suppressDraftSyncRef.current &&
      !isProjectLaunchRef.current &&
      !preserveGlobalDraftDuringRestoreRef.current &&
      (promptRef.current.trim().length > 0 ||
        workingDirRef.current.trim().length > 0 ||
        attachments.items.length > 0)
    ) {
      newThreadDraftStore.updateDraft(
        accountScope,
        {
          executorId,
          workingDir: workingDirRef.current,
          permissionMode: next,
        },
        { immediatePersist: true },
      );
    }
  };

  const handleSubmit = async () => {
    if (!executorId || submitting || loadingRoster) return;
    if (attachments.revalidateExpiredAttachments(isRetainedAttachmentExpired)) {
      return;
    }
    if (attachments.hasUploading || attachments.hasFailed) return;
    if (rosterLoadError) {
      setError(t('newThread.errRetryRoster'));
      return;
    }
    if (!resolvedModel) {
      setError(t('newThread.errNoAgent'));
      return;
    }
    const submittedAccountScope = accountScope;
    const submittedExecutorId = executorId;
    const rawTrimmedPrompt = prompt.trim();
    setSubmitting(true);
    setError(null);
    const resolvedSend = rawTrimmedPrompt
      ? await slash.resolveSendPayload(rawTrimmedPrompt, { isNewThread: true })
      : { text: '' };
    if (
      resolvedSend.cancelled ||
      !openRef.current ||
      accountScopeRef.current !== submittedAccountScope ||
      activeExecutorIdRef.current !== submittedExecutorId
    ) {
      setSubmitting(false);
      return;
    }
    const trimmedPrompt = resolvedSend.text;
    const slashCommandRanges = resolvedSend.slashCommandRanges;
    writeSavedExecutorId(executorId);
    const effectiveModelSelection: ModelSelectionState = {
      itemId: resolvedModel.item.id,
      harness: resolvedModel.harness.id,
      effort: resolvedModel.effort,
      speed: resolvedModel.item.kind === 'plugin' ? false : resolvedModel.speed,
    };
    const trimmedWorkingDir = workingDir.trim();
    void api.saveExecutorComposerPrefs(executorId, {
      lastModel: effectiveModelSelection,
      lastModelForDir: {
        workingDir: trimmedWorkingDir,
        model: effectiveModelSelection,
      },
      ...(showPermissionMenu
        ? {
            lastPermissionMode: effectivePermissionMode,
            lastPermissionModeForDir: {
              workingDir: trimmedWorkingDir,
              permissionMode: effectivePermissionMode,
            },
          }
        : {}),
      lastWorkingDir: trimmedWorkingDir,
    });
    if (accountScope) {
      recordResolvedModelDisplay(accountScope, resolvedModel, {
        executorId,
        expectedGenerations: modelNameGenRef.current?.gens,
      });
      try {
        localStorage.setItem(
          modelStorageKey(accountScope, executorId),
          JSON.stringify(effectiveModelSelection),
        );
      } catch {
        // ignore storage errors
      }
    }
    const readyAttachments = attachments.readyAttachments;
    const clientId = pendingSendClientIdRef.current ?? randomUuid();
    pendingSendClientIdRef.current = clientId;
    const createConfig = {
      executorId,
      workingDir: workingDir.trim() || undefined,
      agentKind: resolvedModel.harness.id,
      ...(resolvedModel.harness.wireModelId ? { model: resolvedModel.harness.wireModelId } : {}),
      ...(resolvedModel.item.providerId ? { providerId: resolvedModel.item.providerId } : {}),
      ...(resolvedModel.item.agentDeviceId
        ? { agentDeviceId: resolvedModel.item.agentDeviceId }
        : {}),
      effort: resolvedModel.effort || undefined,
      fastMode: resolvedModel.item.kind === 'plugin' ? false : resolvedModel.speed,
      permissionMode: effectivePermissionMode,
    };
    if (onSubmitDraft) {
      // Attachments are already uploaded to OSS/Agent-Net; hand off creation + first-message
      // delivery to the conversation view immediately instead of blocking inside the modal.
      const draftFiles = attachments.items
        .filter((item): item is typeof item & { uploaded: NonNullable<typeof item.uploaded> } =>
          Boolean(item.uploaded),
        )
        .map((item) => ({ file: item.file, uploaded: item.uploaded }));
      attachments.beginSubmission(readyAttachments);
      attachments.endSubmission(readyAttachments, { accepted: true });
      const submittingProjectLaunch = isProjectLaunchRef.current;
      const keepGlobalDraft = submittingProjectLaunch || preserveGlobalDraftDuringRestoreRef.current;
      if (submittingProjectLaunch && activeProjectDraftKeyRef.current) {
        projectLaunchDraftsRef.current.delete(activeProjectDraftKeyRef.current);
        setParkedProjectDraftCount(projectLaunchDraftsRef.current.size);
      }
      pendingSendClientIdRef.current = null;
      pendingCreatedThreadRef.current = null;
      if (!keepGlobalDraft) {
        restoreStashedOnNextOpenRef.current = Boolean(stashedDraftRef.current);
      }
      suppressDraftSyncRef.current = true;
      if (!keepGlobalDraft) {
        draftExecutorIdRef.current = '';
        draftWorkingDirRef.current = null;
        draftModelSelectionRef.current = null;
        draftPermissionModeRef.current = null;
        savedLocalBlobsRef.current.clear();
        draftAttachmentMetaRef.current.clear();
        lastPersistedAttachmentsSigRef.current = '';
      }
      setHasExplicitDraftPermission(false);
      promptRef.current = '';
      setPrompt('');
      composerRef.current?.clear();
      setSubmitting(false);
      attachments.clearAll({ discardRemote: false });
      if (submittingProjectLaunch) {
        activeProjectDraftKeyRef.current = null;
      }
      if (preserveGlobalDraftDuringRestoreRef.current) {
        preserveGlobalDraftDuringRestoreRef.current = false;
        rehydrateGlobalOnNextOpenRef.current = true;
      }
      if (accountScope && !keepGlobalDraft) {
        newThreadDraftStore.clearDraft(accountScope, { keepExecutorAndModel: true });
      }
      queueMicrotask(() => {
        suppressDraftSyncRef.current = false;
      });
      onClose();
      onSubmitDraft({
        ...createConfig,
        runnerName: selectedRunner?.name ?? executorId.slice(0, 8),
        projectName: createConfig.workingDir ? resolveDirName(createConfig.workingDir) : null,
        modelSelection: effectiveModelSelection,
        ...(draftFiles.length > 0 ? { draftFiles } : {}),
        prompt: trimmedPrompt || undefined,
        ...(slashCommandRanges ? { slashCommandRanges } : {}),
        ...(trimmedPrompt || readyAttachments.length > 0 ? { clientId } : {}),
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      });
      return;
    }
    const configKey = JSON.stringify(createConfig);
    attachments.beginSubmission(readyAttachments);
    try {
      let res: { threadId: string | null; executorId: string; sessionId: string };
      const existingCreated = pendingCreatedThreadRef.current;
      if (existingCreated && existingCreated.configKey === configKey) {
        await api.sendMessage(
          existingCreated.threadId,
          trimmedPrompt,
          'send',
          readyAttachments,
          { clientId, ...(slashCommandRanges ? { slashCommandRanges } : {}) },
        );
        res = existingCreated;
      } else {
        res = await api.createThread({
          ...createConfig,
          prompt: trimmedPrompt || undefined,
          ...(slashCommandRanges ? { slashCommandRanges } : {}),
          ...(trimmedPrompt || readyAttachments.length > 0 ? { clientId } : {}),
          ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
        });
      }
      attachments.endSubmission(readyAttachments, { accepted: true });
      const submittingProjectLaunch = isProjectLaunchRef.current;
      const keepGlobalDraft = submittingProjectLaunch || preserveGlobalDraftDuringRestoreRef.current;
      if (submittingProjectLaunch && activeProjectDraftKeyRef.current) {
        projectLaunchDraftsRef.current.delete(activeProjectDraftKeyRef.current);
        setParkedProjectDraftCount(projectLaunchDraftsRef.current.size);
      }
      pendingSendClientIdRef.current = null;
      pendingCreatedThreadRef.current = null;
      suppressDraftSyncRef.current = true;
      if (!keepGlobalDraft) {
        draftExecutorIdRef.current = '';
        draftWorkingDirRef.current = null;
        draftModelSelectionRef.current = null;
        draftPermissionModeRef.current = null;
        savedLocalBlobsRef.current.clear();
        draftAttachmentMetaRef.current.clear();
        lastPersistedAttachmentsSigRef.current = '';
      }
      setHasExplicitDraftPermission(false);
      promptRef.current = '';
      setPrompt('');
      composerRef.current?.clear();
      attachments.clearAll({ discardRemote: false });
      if (submittingProjectLaunch) {
        activeProjectDraftKeyRef.current = null;
      }
      if (preserveGlobalDraftDuringRestoreRef.current) {
        preserveGlobalDraftDuringRestoreRef.current = false;
        rehydrateGlobalOnNextOpenRef.current = true;
      }
      if (accountScope && !keepGlobalDraft) {
        newThreadDraftStore.clearDraft(accountScope, { keepExecutorAndModel: true });
      }
      queueMicrotask(() => {
        suppressDraftSyncRef.current = false;
      });
      onClose();
      if (res.threadId) {
        onCreated?.({
          threadId: res.threadId,
          executorId: res.executorId,
          sessionId: res.sessionId,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isUncertainTimeout = isUncertainDeliveryError(err);
      attachments.endSubmission(readyAttachments, {
        accepted: false,
        keepProtected: isUncertainTimeout,
      });
      const createdThread =
        err && typeof err === 'object'
          ? (err as { createdThread?: { threadId: string; executorId: string; sessionId: string } })
              .createdThread
          : undefined;
      if (createdThread) {
        pendingCreatedThreadRef.current = { ...createdThread, configKey };
      }
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!executorId || submitting || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!executorId || submitting || !hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragOver(false);
    }
  };

  const invalidatePendingSend = () => {
    if (pendingSendClientIdRef.current) {
      pendingSendClientIdRef.current = null;
      attachments.reuploadProtectedItems();
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsDragOver(false);
    if (!executorId || submitting) return;
    const dropped = e.dataTransfer.files;
    if (dropped && dropped.length > 0) {
      invalidatePendingSend();
      attachments.addFiles(dropped);
    }
  };

  return (
    <div
      className="nara-modal-backdrop nara-new-thread-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('newThread.title')}
      tabIndex={-1}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
        // On mobile the backdrop is an opaque full-screen shell surface; avoid accidental
        // tap-below-card dismissal that would clear an in-progress draft or attachments,
        // while keeping focus inside the dialog so Escape stays functional without popping
        // the on-screen keyboard back up.
        const isMobile =
          typeof window !== 'undefined' &&
          (typeof window.matchMedia === 'function'
            ? window.matchMedia(MOBILE_MEDIA_QUERY).matches
            : isMobileViewportWidth(window.innerWidth));
        if (isMobile) {
          e.currentTarget.focus({ preventScroll: true });
          return;
        }
        onClose();
      }}
      onKeyDown={(e) => {
        if (isImeComposing(e) || e.defaultPrevented) return;
        if (e.key === 'Tab') {
          const focusables = Array.from(
            e.currentTarget.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [contenteditable="true"], [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.offsetParent !== null);
          if (focusables.length === 0) {
            e.preventDefault();
            return;
          }
          const first = focusables[0]!;
          const last = focusables[focusables.length - 1]!;
          const active = document.activeElement as HTMLElement | null;
          if (e.shiftKey) {
            if (
              !active ||
              active === e.currentTarget ||
              active === first ||
              !e.currentTarget.contains(active)
            ) {
              e.preventDefault();
              last.focus();
            }
          } else if (!active || active === last || !e.currentTarget.contains(active)) {
            e.preventDefault();
            first.focus();
          }
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          if (lightboxImage) {
            setLightboxImage(null);
          } else if (slash.open) {
            slash.onClosePalette();
          } else if (openPicker) {
            setOpenPicker(null);
          } else {
            onClose();
          }
        }
      }}
    >
      <div
        ref={composerCardRef}
        className={`nara-command-card ${isDragOver ? 'is-drag-over' : ''}`}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {slash.open && slash.trigger.kind === 'slash' && (
          <SlashCommandPalette
            query={slash.trigger.query}
            commands={slash.filteredCommands}
            loading={slash.loading}
            focusedIndex={slash.focusedIndex}
            listboxId={slash.listboxId}
            onFocusedIndexChange={slash.setFocusedIndex}
            onSelect={slash.onSelectCommand}
            onClose={slash.onClosePalette}
            composerContainerRef={composerCardRef}
            maxHeight={300}
          />
        )}
        {isDragOver && (
          <div className="nara-composer-drop-overlay is-card" aria-hidden="true">
            <Paperclip size={16} />
            <span>{t('composer.attachDropHint')}</span>
          </div>
        )}
        <div className="nara-command-body">
          <div className="nara-command-head">
            <button
              type="button"
              className="nara-command-close"
              onClick={onClose}
            >
              <X size={14} aria-hidden="true" />
              <span>{t('newThread.close')}</span>
            </button>
            <span className="nara-command-shortcut">
              <span className="nara-kbd">{activeSendShortcut}</span> {t('newThread.submitHint')}
            </span>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            multiple
            hidden
            tabIndex={-1}
            disabled={submitting}
            onChange={(e) => {
              if (!submitting && e.target.files && e.target.files.length > 0) {
                invalidatePendingSend();
                attachments.addFiles(e.target.files);
              }
              e.target.value = '';
            }}
          />

          <MarkdownComposer
            ref={composerRef}
            className="nara-command-textarea"
            placeholder={t('newThread.promptPlaceholder')}
            ariaLabel={t('newThread.promptPlaceholder')}
            value={prompt}
            disabled={submitting}
            sendMode={sendMode}
            hasAttachments={attachments.readyAttachments.length > 0}
            ariaExpanded={slash.open}
            ariaControls={slash.open ? slash.listboxId : undefined}
            ariaActiveDescendant={slash.activeOptionId}
            slashCommands={slash.availableCommands}
            onSlashTriggerChange={slash.onTriggerChange}
            onKeyDownIntercept={slash.onKeyDownIntercept}
            onChange={(nextValue) => {
              if (submitting) return;
              invalidatePendingSend();
              setPrompt(nextValue);
              if (
                accountScope &&
                !suppressDraftSyncRef.current &&
                !isProjectLaunchRef.current &&
                !preserveGlobalDraftDuringRestoreRef.current
              ) {
                const retainOfflineTarget =
                  Boolean(draftExecutorIdRef.current) &&
                  draftExecutorIdRef.current !== activeExecutorIdRef.current;
                newThreadDraftStore.updateDraft(accountScope, {
                  prompt: nextValue,
                  executorId: retainOfflineTarget
                    ? draftExecutorIdRef.current
                    : activeExecutorIdRef.current,
                  workingDir: retainOfflineTarget
                    ? (draftWorkingDirRef.current ?? '')
                    : workingDirRef.current,
                  modelSelection: retainOfflineTarget
                    ? draftModelSelectionRef.current
                    : chosenModelSelection(),
                  permissionMode: retainOfflineTarget
                    ? draftPermissionModeRef.current
                    : permissionSourceRef.current === 'explicit'
                      ? permissionModeRef.current
                      : null,
                });
              }
            }}
            onPlainEnterSendChange={setPlainEnterSends}
            onPasteFiles={(files) => {
              if (submitting) return;
              invalidatePendingSend();
              attachments.addFiles(files);
            }}
            onSubmit={() => {
              void handleSubmit();
            }}
          />

          <ComposerAttachmentTray
            items={attachments.items}
            disabled={submitting}
            onRemove={(id) => {
              invalidatePendingSend();
              attachments.removeItem(id);
            }}
            onRetry={(id) => {
              const target = attachments.items.find((entry) => entry.localId === id);
              if (target && !target.file && accountScope) {
                const currentDraft = newThreadDraftStore.getDraft(accountScope);
                const draftAtt = currentDraft.attachments.find((a) => a.blobId === id);
                if (draftAtt && draftAtt.cloudStored) {
                  attachments.markDownloading(id);
                  const gen = hydrationGenRef.current;
                  void newThreadDraftStore
                    .ensureAttachmentFile(accountScope, draftAtt, { allowCloudDownload: true })
                    .then((file) => {
                      if (hydrationGenRef.current !== gen) return;
                      if (file) savedLocalBlobsRef.current.add(id);
                      attachResolvedFileRef.current(id, file, activeExecutorIdRef.current);
                    });
                  return;
                }
              }
              attachments.retryItem(id);
            }}
            onPreviewImage={setLightboxImage}
          />

          <div className="nara-command-body-tools">
            <button
              type="button"
              className="nara-attach-btn nara-command-attach-btn"
              disabled={!executorId || submitting}
              onClick={() => fileInputRef.current?.click()}
              title={t('composer.attach')}
              aria-label={t('composer.attach')}
            >
              <Paperclip size={16} />
            </button>
          </div>

          {rosterLoadError && (
            <div
              className="nara-msg-error"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}
            >
              <span>{rosterLoadError}</span>
              <button
                type="button"
                className="nara-btn-secondary"
                style={{ height: 24, padding: '0 8px', fontSize: 11.5, flexShrink: 0 }}
                disabled={loadingRoster}
                onClick={() => setRosterReloadNonce((n) => n + 1)}
              >
                {t('newThread.retry')}
              </button>
            </div>
          )}

          {(error || attachments.notice) && <div className="nara-msg-error">{error || attachments.notice}</div>}
        </div>

        <div className="nara-command-footer">
          <div className="nara-command-pills">
            <DevicePicker
              runners={onlineRunners}
              value={executorId}
              open={openPicker === 'device'}
              onOpenChange={(next) => setOpenPicker(next ? 'device' : null)}
              onSelect={(nextId) => {
                const changed = nextId !== executorId;
                if (changed) {
                  activePreferredTargetRef.current = null;
                  if (isProjectLaunchRef.current) {
                    manualProjectRunnerIdRef.current = nextId;
                    projectExplicitModelRef.current = null;
                    projectExplicitPermRef.current = null;
                  }
                  pendingSendClientIdRef.current = null;
                  pendingCreatedThreadRef.current = null;
                  if (!isProjectLaunchRef.current && !preserveGlobalDraftDuringRestoreRef.current) {
                    draftExecutorIdRef.current = nextId;
                    draftWorkingDirRef.current = null;
                    draftModelSelectionRef.current = null;
                    draftPermissionModeRef.current = null;
                  }
                  setWorkingDir('');
                }
                setExecutorId(nextId);
                if (!isProjectLaunchRef.current && !preserveGlobalDraftDuringRestoreRef.current) {
                  writeSavedExecutorId(nextId);
                }
                if (
                  changed &&
                  accountScope &&
                  !suppressDraftSyncRef.current &&
                  !isProjectLaunchRef.current &&
                  !preserveGlobalDraftDuringRestoreRef.current &&
                  (promptRef.current.trim().length > 0 ||
                    workingDirRef.current.trim().length > 0 ||
                    attachments.items.length > 0)
                ) {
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
              }}
            />

            <WorkdirPicker
              value={workingDir}
              recentDirs={recentDirs}
              resolveDirName={resolveDirName}
              deviceName={selectedRunner?.name}
              loading={loadingWorkdirs}
              disabled={!executorId}
              open={openPicker === 'workdir'}
              onOpenChange={(next) => setOpenPicker(next ? 'workdir' : null)}
              onSelect={(nextDir) => {
                activePreferredTargetRef.current = null;
                const prevDir = workingDirRef.current;
                const dirChanged =
                  normalizeWorkingDirPrefKey(nextDir) !== normalizeWorkingDirPrefKey(prevDir);
                if (nextDir !== prevDir) {
                  pendingCreatedThreadRef.current = null;
                }
                workingDirRef.current = nextDir;
                setWorkingDir(nextDir);
                writeSavedWorkingDir(executorId, nextDir);

                if (dirChanged) {
                  if (isProjectLaunchRef.current) {
                    projectExplicitModelRef.current = null;
                    projectExplicitPermRef.current = null;
                  }
                  const currentShown: ShownModelSnapshot | null =
                    shownModelRouteKey !== null
                      ? {
                          routeKey: shownModelRouteKey,
                          displayName: shownModelName,
                          effort: shownModelEffort,
                          speed: shownModelSpeed,
                        }
                      : null;
                  dirPickShownModelRef.current = {
                    executorId,
                    shown: currentShown ?? dirPickShownModelRef.current?.shown ?? null,
                  };
                }

                let nextModel = modelSelectionRef.current;
                if (dirChanged && executorId) {
                  const dirSaved = readSavedDirModelSelection(executorId, nextDir);
                  if (dirSaved) {
                    const reconciled =
                      catalog.allItems.length > 0
                        ? reconcileModelSelection(dirSaved, catalog, { allowFallback: false })
                        : dirSaved;
                    desiredSelectionRef.current = dirSaved;
                    selectionSourceRef.current = 'dir-saved';
                    draftModelSelectionRef.current = null;
                    nextModel = reconciled;
                    modelSelectionRef.current = reconciled;
                    setModelSelection(reconciled);
                  } else if (catalog.allItems.length > 0) {
                    const threadMatch = findLastThreadModelSelectionForDir({
                      threads,
                      executorId,
                      workingDir: nextDir,
                      catalog,
                    });
                    if (threadMatch) {
                      desiredSelectionRef.current = threadMatch;
                      selectionSourceRef.current = 'dir-thread';
                      draftModelSelectionRef.current = null;
                      nextModel = threadMatch;
                      modelSelectionRef.current = threadMatch;
                      setModelSelection(threadMatch);
                    } else {
                      const carried = modelSelectionRef.current;
                      draftModelSelectionRef.current = null;
                      if (carried && usesUnavailableSourceCopy(carried, catalog)) {
                        const replacement = reconcileModelSelection(null, catalog);
                        nextModel = replacement;
                        modelSelectionRef.current = replacement;
                        setModelSelection(replacement);
                      }
                      desiredSelectionRef.current = modelSelectionRef.current;
                      selectionSourceRef.current = 'fallback';
                    }
                  } else {
                    draftModelSelectionRef.current = null;
                    desiredSelectionRef.current = modelSelectionRef.current;
                    selectionSourceRef.current = 'fallback';
                  }

                  draftPermissionModeRef.current = null;
                  setHasExplicitDraftPermission(false);
                  const dirSavedPerm = readSavedDirPermissionMode(executorId, nextDir);
                  if (dirSavedPerm) {
                    permissionSourceRef.current = 'dir-saved';
                    permissionModeRef.current = dirSavedPerm;
                    setPermissionMode(dirSavedPerm);
                  } else {
                    const threadPerm = findLastThreadPermissionModeForDir({
                      threads,
                      executorId,
                      workingDir: nextDir,
                    });
                    permissionSourceRef.current = threadPerm ? 'dir-thread' : null;
                    permissionModeRef.current = threadPerm;
                    setPermissionMode(threadPerm);
                  }
                }

                if (
                  accountScope &&
                  !suppressDraftSyncRef.current &&
                  !isProjectLaunchRef.current &&
                  !preserveGlobalDraftDuringRestoreRef.current
                ) {
                  draftExecutorIdRef.current = activeExecutorIdRef.current;
                  draftWorkingDirRef.current = nextDir;
                  newThreadDraftStore.updateDraft(
                    accountScope,
                    {
                      workingDir: nextDir,
                      executorId: activeExecutorIdRef.current,
                      modelSelection: selectionSourceRef.current === 'explicit' ? nextModel : null,
                      ...(dirChanged ? { permissionMode: null } : {}),
                    },
                    { immediatePersist: true },
                  );
                }
              }}
            />

            <ModelPicker
              catalog={catalog}
              selection={modelSelection}
              loading={loadingRoster || (loadingRemoteCatalogs && !resolvedModel)}
              disabled={!executorId}
              changeCue={modelChangeCue}
              homeDeviceName={selectedRunner?.name || null}
              homeDeviceId={executorId || null}
              open={openPicker === 'model'}
              onOpenChange={(next) => setOpenPicker(next ? 'model' : null)}
              onSelect={handleSelectModel}
            />

            {showPermissionMenu && (
              <PermissionPicker
                modes={supportedPermissionModes}
                value={effectivePermissionMode}
                disabled={!executorId || submitting}
                open={openPicker === 'permission'}
                onOpenChange={(next) => setOpenPicker(next ? 'permission' : null)}
                onSelect={handleSelectPermissionMode}
              />
            )}
          </div>

          <div className="nara-command-footer-actions">
            <div className="nara-send-tooltip-wrap">
              <button
                type="button"
                className={`nara-send-circle${!hasSendableInput && !submitting ? ' is-empty' : ''}`}
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
                aria-label={t('newThread.submitHint')}
                aria-describedby={submitTooltipId}
                aria-keyshortcuts={submitTooltip.ariaShortcut ?? undefined}
              >
                {submitting ? (
                  <span className="nara-spin" aria-hidden="true">
                    <Loader2 size={14} />
                  </span>
                ) : (
                  <ArrowRight size={15} />
                )}
              </button>
              <div id={submitTooltipId} className="nara-send-tooltip" role="tooltip">
                <span>{submitTooltip.label}</span>
                {submitTooltip.shortcut && (
                  <kbd className="nara-update-kbd" aria-hidden="true">
                    {submitTooltip.shortcut}
                  </kbd>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      <ImageLightbox target={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}
