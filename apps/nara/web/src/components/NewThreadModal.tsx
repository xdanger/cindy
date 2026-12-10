import { useEffect, useId, useMemo, useState } from 'react';
import { Paperclip } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import {
  buildModelPickerCatalog,
  resolveSelectedModel,
  type AgentOption,
  type ModelSelectionState,
} from '../modelPicker';
import { normalizeWorkingDirPrefKey } from '../net/localCache';
import {
  DEFAULT_PERMISSION_MODE,
  getSupportedPermissionModes,
  resolveEffectivePermissionMode,
  shouldShowPermissionMenu,
  type SharedPermissionMode,
} from '../permissionMode';
import { isMobileViewportWidth, MOBILE_MEDIA_QUERY } from '../responsive';
import {
  DEFAULT_COMPOSER_SEND_MODE,
  detectIsMac,
  formatShortcutForAria,
} from '../shortcuts';
import type { RunnerMetaResponse, RunnerProjectAliasesSnapshot } from '../types';
import { useSlashCommands } from '../useSlashCommands';
import {
  ImageLightbox,
  useComposerAttachments,
  type LightboxImageTarget,
} from './ComposerAttachments';
import { useVirtualKeyboardActive } from './MarkdownComposer';
import { SlashCommandPalette } from './SlashCommandPalette';
import { useFileDropZone } from './useFileDropZone';
import { useIdempotentSend } from './useIdempotentSend';
import { useModalFocusScope } from './useModalFocusScope';
import { useRecordRunnerModelNames } from './useRecordRunnerModelNames';
import { NewThreadModalBody } from './newThread/NewThreadModalBody';
import { NewThreadModalFooter } from './newThread/NewThreadModalFooter';
import { createNewThreadPickerHandlers } from './newThread/pickerHandlers';
import {
  buildProjectLaunchKey,
  EMPTY_CATALOG,
  reconcileAgentSelection,
  resolveInitialExecutorId,
} from './newThread/prefs';
import { syncNewThreadSharedRefs, useNewThreadSharedRefs } from './newThread/sharedRefs';
import { createNewThreadSubmitHandler } from './newThread/submitHandler';
import type {
  NewThreadModalProps,
  NewThreadSubmitTooltip,
  OpenComposerPicker,
} from './newThread/types';
import { useModelChangeCue } from './newThread/useModelChangeCue';
import { useNewThreadDraftSync } from './newThread/useNewThreadDraftSync';
import { useProjectDirNames } from './newThread/useProjectDirNames';
import { useProjectLaunchLifecycle } from './newThread/useProjectLaunchLifecycle';
import { useRestoreNewThreadDraft } from './newThread/useRestoreNewThreadDraft';
import { useRunnerLiveRefresh } from './newThread/useRunnerLiveRefresh';
import { useRunnerMetaHandlers } from './newThread/useRunnerMetaHandlers';
import { useRunnerMetaHydration } from './newThread/useRunnerMetaHydration';

export type { AgentOption };
export { reconcileAgentSelection };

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
}: NewThreadModalProps) {
  const { t } = useI18n();
  const onlineRunners = runners.filter((r) => r.online && r.remoteControlEnabled);
  const onlineRunnerIdsKey = onlineRunners.map((r) => r.deviceId).join(',');
  const [executorId, setExecutorId] = useState<string>(() =>
    resolveInitialExecutorId(onlineRunners, preferredExecutorId, preferredWorkingDir),
  );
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
  const [permissionMode, setPermissionMode] = useState<SharedPermissionMode | null>(null);
  const [hasExplicitDraftPermission, setHasExplicitDraftPermission] = useState(false);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [loadingRemoteCatalogs, setLoadingRemoteCatalogs] = useState(false);
  const [rosterLoadError, setRosterLoadError] = useState<string | null>(null);
  const [rosterReloadNonce, setRosterReloadNonce] = useState(0);
  const [openPicker, setOpenPicker] = useState<OpenComposerPicker>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageTarget | null>(null);
  const [parkedProjectDraftCount, setParkedProjectDraftCount] = useState(0);

  const refs = useNewThreadSharedRefs({
    executorId,
    open,
    accountScope,
    preferredExecutorId,
    preferredWorkingDir,
    restoreDraft,
    onlineRunners,
    workingDir,
    modelSelection,
    prompt,
    permissionMode,
    threads,
    openPicker,
    loadingRoster,
    onRefreshRunners,
    onDraftBusyChange,
    onConsumeRestoreDraft,
  });

  const hasPendingRestore = Boolean(
    restoreDraft && refs.appliedRestoreNonceRef.current !== restoreDraft.nonce,
  );
  const isProjectLaunch = Boolean(open && preferredWorkingDir != null && !hasPendingRestore);
  const projectLaunchKey =
    preferredWorkingDir != null
      ? buildProjectLaunchKey(accountScope, preferredExecutorId, preferredWorkingDir)
      : null;
  const awaitingTargetExecutor =
    (isProjectLaunch &&
      !refs.appliedPreferredWorkdirRef.current &&
      refs.manualProjectRunnerIdRef.current === null &&
      Boolean(preferredExecutorId) &&
      executorId !== preferredExecutorId) ||
    (hasPendingRestore &&
      Boolean(restoreDraft?.executorId) &&
      onlineRunners.some((r) => r.deviceId === restoreDraft!.executorId) &&
      executorId !== restoreDraft!.executorId);
  const awaitingTargetWorkingDir =
    isProjectLaunch &&
    !refs.appliedPreferredWorkdirRef.current &&
    preferredWorkingDir != null &&
    normalizeWorkingDirPrefKey(workingDir) !== normalizeWorkingDirPrefKey(preferredWorkingDir);

  if (refs.prevAccountScopeForAttachRef.current !== accountScope) {
    refs.prevAccountScopeForAttachRef.current = accountScope;
    refs.lastAttachmentScopeKeyRef.current =
      isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous';
  } else if (open) {
    refs.lastAttachmentScopeKeyRef.current =
      isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous';
  }
  const attachmentScopeKey = refs.lastAttachmentScopeKeyRef.current;

  const attachments = useComposerAttachments({
    executorId: awaitingTargetExecutor ? '' : executorId,
    scopeKey: attachmentScopeKey,
    enabled: Boolean(executorId) && !awaitingTargetExecutor,
    discardOnScopeChange: false,
  });
  const pendingSend = useIdempotentSend(attachments.reuploadProtectedItems);
  const { invalidate: invalidatePendingSend } = pendingSend;
  const dropZone = useFileDropZone({
    enabled: Boolean(executorId) && !submitting,
    onDropFiles: (files) => {
      pendingSend.invalidate();
      attachments.addFiles(files);
    },
  });
  const { isDragOver } = dropZone;

  syncNewThreadSharedRefs(refs, {
    executorId,
    open,
    accountScope,
    preferredExecutorId,
    preferredWorkingDir,
    restoreDraft,
    onlineRunners,
    workingDir,
    modelSelection,
    prompt,
    permissionMode,
    threads,
    openPicker,
    loadingRoster,
    onRefreshRunners,
    onDraftBusyChange,
    onConsumeRestoreDraft,
    isProjectLaunch,
    attachments,
  });

  const hasPreservedDraft =
    submitting ||
    prompt.trim().length > 0 ||
    attachments.items.length > 0 ||
    parkedProjectDraftCount > 0;
  useEffect(() => {
    refs.onDraftBusyChangeRef.current?.(hasPreservedDraft);
  }, [hasPreservedDraft, refs]);

  useEffect(() => {
    return () => {
      refs.onDraftBusyChangeRef.current?.(false);
      const stashed = refs.stashedDraftRef.current;
      refs.stashedDraftRef.current = null;
      if (stashed?.attachments.length) {
        for (const item of stashed.attachments) {
          void api.discardUploadedAttachment(item.uploaded);
        }
      }
      for (const savedProject of refs.projectLaunchDraftsRef.current.values()) {
        for (const item of savedProject.readyAttachments) {
          void api.discardUploadedAttachment(item.uploaded);
        }
      }
      refs.projectLaunchDraftsRef.current.clear();
      refs.projectAttachmentUploadMetaRef.current.clear();
    };
  }, [refs]);

  const selectedRunner = useMemo(
    () => onlineRunners.find((r) => r.deviceId === executorId) ?? null,
    [onlineRunners, executorId],
  );
  const catalog = useMemo(
    () => (runnerMeta ? buildModelPickerCatalog(runnerMeta) : EMPTY_CATALOG),
    [runnerMeta],
  );
  const modelNameGenerations = useRecordRunnerModelNames(accountScope, executorId, runnerMeta);
  const resolvedModel = useMemo(
    () => resolveSelectedModel(modelSelection, catalog),
    [modelSelection, catalog],
  );
  const { modelChangeCue, currentShownModel } = useModelChangeCue({
    executorId,
    resolvedModel,
    isModelPickerOpen: openPicker === 'model',
    dirPickShownModelRef: refs.dirPickShownModelRef,
  });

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
    composerRef: refs.composerRef,
  });

  useModalFocusScope(
    refs.backdropRef,
    () => {
      if (lightboxImage) {
        setLightboxImage(null);
      } else if (slash.open) {
        slash.onClosePalette();
      } else if (openPicker) {
        setOpenPicker(null);
      } else {
        onClose();
      }
    },
    undefined,
    {
      enabled: open && !lightboxImage,
      initialFocus: 'none',
      restoreFocus: false,
      capture: false,
      ignoreDefaultPrevented: true,
      stopEscapePropagation: false,
    },
  );

  const resolveDirName = useProjectDirNames({
    threads,
    executorId,
    projectAliases,
    platform: selectedRunner?.platform || 'darwin',
    workingDir,
    recentDirs,
  });

  const { applyMetaState, triggerWorkdirRefresh } = useRunnerMetaHandlers({
    accountScope,
    t,
    refs,
    setRecentDirs,
    setProjectAliases,
    setLoadingWorkdirs,
    setRunnerMeta,
    setModelSelection,
    setRosterLoadError,
  });

  const { isRetainedAttachmentExpired, applySyncedDraft } = useNewThreadDraftSync({
    open,
    accountScope,
    isProjectLaunch,
    submitting,
    attachments,
    refs,
    setPrompt,
    setExecutorId,
    setWorkingDir,
    setPermissionMode,
    setHasExplicitDraftPermission,
    setModelSelection,
  });

  useProjectLaunchLifecycle({
    open,
    accountScope,
    executorId,
    onlineRunners,
    onlineRunnerIdsKey,
    isProjectLaunch,
    projectLaunchKey,
    attachmentScopeKey,
    awaitingTargetExecutor,
    preferredExecutorId,
    restoreDraft,
    attachments,
    resetDropZone: dropZone.reset,
    clearPendingSend: pendingSend.clear,
    applySyncedDraft,
    isRetainedAttachmentExpired,
    refs,
    setOpenPicker,
    setParkedProjectDraftCount,
    setError,
    setPrompt,
    setWorkingDir,
    setExecutorId,
    setLightboxImage,
  });

  useRunnerMetaHydration({
    open,
    accountScope,
    executorId,
    awaitingTargetExecutor,
    rosterReloadNonce,
    applyMetaState,
    t,
    refs,
    setWorkingDir,
    setRosterLoadError,
    setError,
    setRunnerMeta,
    setLoadingRemoteCatalogs,
    setRecentDirs,
    setProjectAliases,
    setModelSelection,
    setHasExplicitDraftPermission,
    setPermissionMode,
    setLoadingRoster,
  });

  useRestoreNewThreadDraft({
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
  });

  useRunnerLiveRefresh({
    open,
    openPicker,
    accountScope,
    executorId,
    awaitingTargetExecutor,
    threads,
    catalog,
    triggerWorkdirRefresh,
    applyMetaState,
    refs,
    setProjectAliases,
    setLoadingRoster,
    setModelSelection,
  });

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

  const submitTooltip: NewThreadSubmitTooltip = attachments.hasUploading
    ? { label: t('composer.attachPendingSend'), shortcut: null, ariaShortcut: null }
    : attachments.hasFailed
      ? { label: t('composer.attachFailedSend'), shortcut: null, ariaShortcut: null }
      : {
          label: t('newThread.submitHint'),
          shortcut: activeSendShortcut,
          ariaShortcut: activeSendAriaShortcut,
        };

  const pickerHandlers = createNewThreadPickerHandlers({
    accountScope,
    executorId,
    submitting,
    catalog,
    threads,
    currentShownModel,
    attachments,
    invalidatePendingSend,
    clearPendingSend: pendingSend.clear,
    refs,
    setPrompt,
    setExecutorId,
    setWorkingDir,
    setModelSelection,
    setPermissionMode,
    setHasExplicitDraftPermission,
  });

  const handleSubmit = createNewThreadSubmitHandler({
    accountScope,
    executorId,
    submitting,
    loadingRoster,
    rosterLoadError,
    resolvedModel,
    modelNameGenerations,
    prompt,
    workingDir,
    showPermissionMenu,
    effectivePermissionMode,
    selectedRunner,
    resolveDirName,
    attachments,
    pendingSend,
    slash,
    isRetainedAttachmentExpired,
    t,
    refs,
    setSubmitting,
    setError,
    setParkedProjectDraftCount,
    setHasExplicitDraftPermission,
    setPrompt,
    onClose,
    onCreated,
    onSubmitDraft,
  });

  return (
    <div
      ref={refs.backdropRef}
      className="nara-modal-backdrop nara-new-thread-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('newThread.title')}
      tabIndex={-1}
      onClick={(e) => {
        if (e.target !== e.currentTarget) return;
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
    >
      <div
        ref={refs.composerCardRef}
        className={`nara-command-card ${isDragOver ? 'is-drag-over' : ''}`}
        {...dropZone.handlers}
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
            composerContainerRef={refs.composerCardRef}
            maxHeight={300}
          />
        )}
        {isDragOver && (
          <div className="nara-composer-drop-overlay is-card" aria-hidden="true">
            <Paperclip size={16} />
            <span>{t('composer.attachDropHint')}</span>
          </div>
        )}
        <NewThreadModalBody
          t={t}
          executorId={executorId}
          prompt={prompt}
          submitting={submitting}
          loadingRoster={loadingRoster}
          rosterLoadError={rosterLoadError}
          error={error}
          sendMode={sendMode}
          activeSendShortcut={activeSendShortcut}
          attachments={attachments}
          slash={slash}
          fileInputRef={refs.fileInputRef}
          composerRef={refs.composerRef}
          onClose={onClose}
          onAddFiles={(files) => {
            invalidatePendingSend();
            attachments.addFiles(files);
          }}
          onPromptChange={pickerHandlers.handlePromptChange}
          onPlainEnterSendChange={setPlainEnterSends}
          onRemoveAttachment={(id) => {
            invalidatePendingSend();
            attachments.removeItem(id);
          }}
          onRetryAttachment={pickerHandlers.handleRetryAttachment}
          onPreviewImage={setLightboxImage}
          onRetryRoster={() => setRosterReloadNonce((n) => n + 1)}
          onSubmit={() => {
            void handleSubmit();
          }}
        />
        <NewThreadModalFooter
          t={t}
          onlineRunners={onlineRunners}
          executorId={executorId}
          selectedRunner={selectedRunner}
          workingDir={workingDir}
          recentDirs={recentDirs}
          resolveDirName={resolveDirName}
          loadingWorkdirs={loadingWorkdirs}
          catalog={catalog}
          modelSelection={modelSelection}
          modelLoading={loadingRoster || (loadingRemoteCatalogs && !resolvedModel)}
          modelChangeCue={modelChangeCue}
          showPermissionMenu={showPermissionMenu}
          supportedPermissionModes={supportedPermissionModes}
          effectivePermissionMode={effectivePermissionMode}
          openPicker={openPicker}
          onOpenPickerChange={setOpenPicker}
          onSelectDevice={pickerHandlers.handleSelectDevice}
          onSelectWorkdir={pickerHandlers.handleSelectWorkdir}
          onSelectModel={pickerHandlers.handleSelectModel}
          onSelectPermissionMode={pickerHandlers.handleSelectPermissionMode}
          hasSendableInput={hasSendableInput}
          submitting={submitting}
          canSubmit={canSubmit}
          submitTooltipId={submitTooltipId}
          submitTooltip={submitTooltip}
          onSubmit={() => void handleSubmit()}
        />
      </div>

      <ImageLightbox target={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}
