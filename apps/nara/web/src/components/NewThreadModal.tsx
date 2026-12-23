import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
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
import { NewThreadAttachButton, NewThreadModalBody } from './newThread/NewThreadModalBody';
import { NewThreadModalFooter } from './newThread/NewThreadModalFooter';
import { isRunnerReachable, selectableRunners } from '../runnerSelection';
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
import { useThreadLaunchOptions } from './newThread/useThreadLaunchOptions';
import { useRunnerLiveRefresh } from './newThread/useRunnerLiveRefresh';
import { useRunnerMetaHandlers } from './newThread/useRunnerMetaHandlers';
import { useRunnerMetaHydration } from './newThread/useRunnerMetaHydration';

export type { AgentOption };
export { reconcileAgentSelection };

export function NewThreadModal({
  open: modalOpen,
  inlineHost = null,
  focusRequest = 0,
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
  const [inlineArmed, setInlineArmed] = useState(!modalOpen);
  useEffect(() => setInlineArmed(!modalOpen), [modalOpen]);
  const inline = !modalOpen && inlineArmed && inlineHost !== null;
  const open = modalOpen || inline;
  const [executorId, setExecutorId] = useState<string>(() =>
    resolveInitialExecutorId(selectableRunners(runners), preferredExecutorId, preferredWorkingDir),
  );
  const availableRunners = selectableRunners(runners, [executorId, restoreDraft?.executorId]);
  const availableRunnerIdsKey = availableRunners.map((r) => r.deviceId).join(',');
  const submitTooltipId = useId();
  const [prompt, setPrompt] = useState('');
  const [promptVersion, setPromptVersion] = useState(0);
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

  const snapshot = {
    executorId,
    open,
    accountScope,
    preferredExecutorId,
    preferredWorkingDir,
    restoreDraft,
    availableRunners,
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
  };
  const refs = useNewThreadSharedRefs(snapshot);
  const applyExternalPrompt = useCallback(
    (nextPrompt: string) => {
      const changed = nextPrompt !== refs.prompt;
      refs.prompt = nextPrompt;
      setPrompt(nextPrompt);
      if (changed) {
        setPromptVersion((v) => v + 1);
      }
    },
    [refs],
  );
  const setters = useMemo(
    () => ({
      setExecutorId,
      setPrompt,
      applyExternalPrompt,
      setWorkingDir,
      setRecentDirs,
      setProjectAliases,
      setLoadingWorkdirs,
      setRunnerMeta,
      setModelSelection,
      setPermissionMode,
      setHasExplicitDraftPermission,
      setLoadingRoster,
      setLoadingRemoteCatalogs,
      setRosterLoadError,
      setOpenPicker,
      setSubmitting,
      setError,
      setLightboxImage,
      setParkedProjectDraftCount,
    }),
    [applyExternalPrompt],
  );

  const hasPendingRestore = Boolean(
    restoreDraft && refs.appliedRestoreNonce !== restoreDraft.nonce,
  );
  const isProjectLaunch = Boolean(open && preferredWorkingDir != null && !hasPendingRestore);
  const projectLaunchKey =
    preferredWorkingDir != null
      ? buildProjectLaunchKey(accountScope, preferredExecutorId, preferredWorkingDir)
      : null;
  const awaitingTargetExecutor =
    (isProjectLaunch &&
      !refs.appliedPreferredWorkdir &&
      refs.manualProjectRunnerId === null &&
      Boolean(preferredExecutorId) &&
      executorId !== preferredExecutorId) ||
    (hasPendingRestore &&
      Boolean(restoreDraft?.executorId) &&
      availableRunners.some((r) => r.deviceId === restoreDraft!.executorId) &&
      executorId !== restoreDraft!.executorId);
  const awaitingTargetWorkingDir =
    isProjectLaunch &&
    !refs.appliedPreferredWorkdir &&
    preferredWorkingDir != null &&
    normalizeWorkingDirPrefKey(workingDir) !== normalizeWorkingDirPrefKey(preferredWorkingDir);

  if (refs.prevAccountScopeForAttach !== accountScope) {
    refs.prevAccountScopeForAttach = accountScope;
    refs.lastAttachmentScopeKey =
      isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous';
  } else if (open) {
    refs.lastAttachmentScopeKey =
      isProjectLaunch && projectLaunchKey ? projectLaunchKey : accountScope || 'anonymous';
  }
  const attachmentScopeKey = refs.lastAttachmentScopeKey;

  const selectedRunner = useMemo(
    () => availableRunners.find((r) => r.deviceId === executorId) ?? null,
    [availableRunners, executorId],
  );
  const targetReachable = isRunnerReachable(selectedRunner);
  const attachments = useComposerAttachments({
    executorId: awaitingTargetExecutor ? '' : executorId,
    scopeKey: attachmentScopeKey,
    enabled: Boolean(executorId) && !awaitingTargetExecutor && targetReachable,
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
    ...snapshot,
    isProjectLaunch,
    attachments,
  });

  const hasPreservedDraft =
    submitting ||
    prompt.trim().length > 0 ||
    attachments.items.length > 0 ||
    parkedProjectDraftCount > 0;
  useEffect(() => {
    refs.onDraftBusyChange?.(hasPreservedDraft);
  }, [hasPreservedDraft, refs]);

  useEffect(() => {
    return () => {
      refs.onDraftBusyChange?.(false);
      const stashed = refs.stashedDraft;
      refs.stashedDraft = null;
      if (stashed?.attachments.length) {
        for (const item of stashed.attachments) {
          void api.discardUploadedAttachment(item.uploaded);
        }
      }
      for (const savedProject of refs.projectLaunchDrafts.values()) {
        for (const item of savedProject.readyAttachments) {
          void api.discardUploadedAttachment(item.uploaded);
        }
      }
      refs.projectLaunchDrafts.clear();
      refs.projectAttachmentUploadMeta.clear();
    };
  }, [refs]);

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
    refs,
  });

  const useNonAutoSelection =
    defaultPermissionMode !== 'auto' ||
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
  const showPermissionMenu = useNonAutoSelection || supportedPermissionModes.length > 0;
  const rememberPermissionMode =
    useNonAutoSelection ||
    (supportedPermissionModes.length > 0 && effectivePermissionMode !== 'auto');

  const launch = useThreadLaunchOptions({
    open,
    executorId: awaitingTargetExecutor ? '' : executorId,
    workingDir,
    resolvedModel,
    runnerMeta,
    restoreDraft,
    refs,
  });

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

  const openerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!modalOpen) return;
    const focused = document.activeElement;
    openerRef.current = focused instanceof HTMLElement && focused !== document.body ? focused : null;
  }, [modalOpen]);
  const dismiss = () => {
    const opener = openerRef.current;
    onClose();
    requestAnimationFrame(() => {
      if (opener?.isConnected && document.activeElement === document.body) opener.focus();
    });
  };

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
        dismiss();
      }
    },
    undefined,
    {
      enabled: modalOpen && !lightboxImage,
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
    setters,
  });

  const { isRetainedAttachmentExpired, applySyncedDraft } = useNewThreadDraftSync({
    open,
    accountScope,
    isProjectLaunch,
    submitting,
    attachments,
    refs,
    setters,
  });

  useProjectLaunchLifecycle({
    open,
    autoFocus: !inline,
    accountScope,
    executorId,
    availableRunners,
    availableRunnerIdsKey,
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
    setters,
  });

  useEffect(() => {
    if (inline && focusRequest > 0) refs.composerRef.current?.focus('end');
  }, [inline, focusRequest, refs]);

  useRunnerMetaHydration({
    open,
    accountScope,
    executorId,
    awaitingTargetExecutor,
    rosterReloadNonce,
    applyMetaState,
    t,
    refs,
    setters,
  });

  useRestoreNewThreadDraft({
    open,
    accountScope,
    restoreDraft,
    isProjectLaunch,
    executorId,
    availableRunners,
    attachments,
    prompt,
    workingDir,
    modelSelection,
    showPermissionMenu,
    refs,
    setters,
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
    setters,
  });

  const reloadsRoster = open && targetReachable && Boolean(rosterLoadError);
  const wasReachableRef = useRef(targetReachable);
  useEffect(() => {
    if (reloadsRoster && !wasReachableRef.current) setRosterReloadNonce((n) => n + 1);
    wasReachableRef.current = targetReachable;
  }, [reloadsRoster, targetReachable]);

  useEffect(() => {
    if (!showPermissionMenu && openPicker === 'permission') {
      setOpenPicker(null);
    }
  }, [showPermissionMenu, openPicker]);

  if (!open) return null;

  const deferrable = Boolean(onSubmitDraft);
  const rosterPending = targetReachable || !resolvedModel;
  const visibleRosterError = rosterPending ? rosterLoadError : null;
  const hasSendableInput =
    Boolean(prompt.trim()) ||
    (deferrable ? attachments.count > 0 : attachments.readyAttachments.length > 0);
  const canSubmit =
    Boolean(executorId) &&
    (hasSendableInput || (!launch.worktree && targetReachable)) &&
    !(rosterPending && (rosterLoadError || loadingRoster)) &&
    !submitting &&
    (deferrable ? attachments.sendable : !attachments.hasUploading && !attachments.hasFailed) &&
    Boolean(resolvedModel);

  const useModEnterShortcut = !plainEnterSends || isTouchOnly || !hasSendableInput;
  const activeSendShortcut = useModEnterShortcut ? sendShortcut : 'Enter';
  const activeSendAriaShortcut = useModEnterShortcut
    ? formatShortcutForAria('Mod+Enter', detectIsMac())
    : 'Enter';

  const submitTooltip: NewThreadSubmitTooltip = attachments.hasUploading && !deferrable
    ? { label: t('composer.attachPendingSend'), shortcut: null, ariaShortcut: null }
    : (deferrable ? !attachments.sendable : attachments.hasFailed)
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
    setters,
  });

  const handleSubmit = createNewThreadSubmitHandler({
    accountScope,
    executorId,
    submitting,
    loadingRoster: rosterPending && loadingRoster,
    rosterLoadError: visibleRosterError,
    targetReachable,
    resolvedModel,
    modelNameGenerations,
    prompt,
    workingDir,
    rememberPermissionMode,
    effectivePermissionMode,
    selectedRunner,
    resolveDirName,
    attachments,
    pendingSend,
    slash,
    isRetainedAttachmentExpired,
    launch,
    t,
    refs,
    setters,
    onClose,
    onCreated,
    onSubmitDraft,
  });

  const card = (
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
        key={attachmentScopeKey}
        t={t}
        executorId={executorId}
        prompt={prompt}
        promptVersion={promptVersion}
        submitting={submitting}
        loadingRoster={loadingRoster}
        rosterLoadError={visibleRosterError}
        error={error}
        sendMode={sendMode}
        activeSendShortcut={activeSendShortcut}
        attachments={attachments}
        slash={slash}
        fileInputRef={refs.fileInputRef}
        composerRef={refs.composerRef}
        onClose={inline ? undefined : dismiss}
        onAddFiles={(files) => {
          invalidatePendingSend();
          attachments.addFiles(files);
        }}
        onPromptChange={pickerHandlers.handlePromptChange}
        onPromptCompositionStart={pickerHandlers.handlePromptCompositionStart}
        onPromptCompositionEnd={pickerHandlers.handlePromptCompositionEnd}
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
        availableRunners={availableRunners}
        executorId={executorId}
        selectedRunner={selectedRunner}
        workingDir={workingDir}
        recentDirs={recentDirs}
        resolveDirName={resolveDirName}
        loadingWorkdirs={loadingWorkdirs}
        launch={launch}
        catalog={catalog}
        modelSelection={modelSelection}
        modelLoading={(rosterPending && loadingRoster) || (loadingRemoteCatalogs && !resolvedModel)}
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
        leadingAction={
          inline ? (
            <NewThreadAttachButton
              t={t}
              disabled={!executorId || submitting}
              onClick={() => refs.fileInputRef.current?.click()}
            />
          ) : undefined
        }
        onSubmit={() => void handleSubmit()}
      />
    </div>
  );
  const lightbox = <ImageLightbox target={lightboxImage} onClose={() => setLightboxImage(null)} />;

  if (inline) {
    return (
      <>
        {createPortal(card, inlineHost)}
        {lightbox}
      </>
    );
  }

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
        dismiss();
      }}
    >
      {card}

      {lightbox}
    </div>
  );
}
