import { api } from '../../api';
import {
  recordResolvedModelDisplay,
  type ModelNameInvalidationGenerations,
} from '../../modelNameCache';
import type { ModelSelectionState } from '../../modelPicker';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import type { NewThreadDraftSubmission } from '../../pendingThreadCreation';
import type { SharedPermissionMode } from '../../permissionMode';
import type { RunnerDevice } from '../../types';
import type { UseSlashCommandsResult } from '../../useSlashCommands';
import type { IdempotentSendController } from '../useIdempotentSend';
import { writeModelSelectionToStorage, writeSavedExecutorId } from './prefs';
import type {
  ComposerAttachmentsController,
  CreatedThreadResult,
  NewThreadSharedRefs,
  ResolvedModelSelection,
  RetainedAttachmentExpiryCheck,
  StateSetter,
  TranslateFn,
} from './types';

export function createNewThreadSubmitHandler({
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
}: {
  accountScope: string;
  executorId: string;
  submitting: boolean;
  loadingRoster: boolean;
  rosterLoadError: string | null;
  resolvedModel: ResolvedModelSelection | null;
  modelNameGenerations: ModelNameInvalidationGenerations;
  prompt: string;
  workingDir: string;
  showPermissionMenu: boolean;
  effectivePermissionMode: SharedPermissionMode;
  selectedRunner: RunnerDevice | null;
  resolveDirName: (dir: string) => string | null;
  attachments: ComposerAttachmentsController;
  pendingSend: IdempotentSendController;
  slash: UseSlashCommandsResult;
  isRetainedAttachmentExpired: RetainedAttachmentExpiryCheck;
  t: TranslateFn;
  refs: NewThreadSharedRefs;
  setSubmitting: StateSetter<boolean>;
  setError: StateSetter<string | null>;
  setParkedProjectDraftCount: StateSetter<number>;
  setHasExplicitDraftPermission: StateSetter<boolean>;
  setPrompt: StateSetter<string>;
  onClose: () => void;
  onCreated?: (result: CreatedThreadResult) => void;
  onSubmitDraft?: (draft: NewThreadDraftSubmission) => void;
}): () => Promise<void> {
  const clearDraftAfterAcceptedSubmit = (options: {
    restoreStashedOnSuccess: boolean;
    clearSubmittingBeforeClose: boolean;
  }) => {
    const submittingProjectLaunch = refs.isProjectLaunchRef.current;
    const keepGlobalDraft =
      submittingProjectLaunch || refs.preserveGlobalDraftDuringRestoreRef.current;
    if (submittingProjectLaunch && refs.activeProjectDraftKeyRef.current) {
      refs.projectLaunchDraftsRef.current.delete(refs.activeProjectDraftKeyRef.current);
      setParkedProjectDraftCount(refs.projectLaunchDraftsRef.current.size);
    }
    pendingSend.clear();
    refs.pendingCreatedThreadRef.current = null;
    if (options.restoreStashedOnSuccess && !keepGlobalDraft) {
      refs.restoreStashedOnNextOpenRef.current = Boolean(refs.stashedDraftRef.current);
    }
    refs.suppressDraftSyncRef.current = true;
    if (!keepGlobalDraft) {
      refs.draftExecutorIdRef.current = '';
      refs.draftWorkingDirRef.current = null;
      refs.draftModelSelectionRef.current = null;
      refs.draftPermissionModeRef.current = null;
      refs.savedLocalBlobsRef.current.clear();
      refs.draftAttachmentMetaRef.current.clear();
      refs.lastPersistedAttachmentsSigRef.current = '';
    }
    setHasExplicitDraftPermission(false);
    refs.promptRef.current = '';
    setPrompt('');
    refs.composerRef.current?.clear();
    if (options.clearSubmittingBeforeClose) {
      setSubmitting(false);
    }
    attachments.clearAll({ discardRemote: false });
    if (submittingProjectLaunch) {
      refs.activeProjectDraftKeyRef.current = null;
    }
    if (refs.preserveGlobalDraftDuringRestoreRef.current) {
      refs.preserveGlobalDraftDuringRestoreRef.current = false;
      refs.rehydrateGlobalOnNextOpenRef.current = true;
    }
    if (accountScope && !keepGlobalDraft) {
      newThreadDraftStore.clearDraft(accountScope, { keepExecutorAndModel: true });
    }
    queueMicrotask(() => {
      refs.suppressDraftSyncRef.current = false;
    });
    onClose();
  };

  return async () => {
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
      !refs.openRef.current ||
      refs.accountScopeRef.current !== submittedAccountScope ||
      refs.activeExecutorIdRef.current !== submittedExecutorId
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
        expectedGenerations: modelNameGenerations,
      });
      writeModelSelectionToStorage(accountScope, executorId, effectiveModelSelection);
    }
    const readyAttachments = attachments.readyAttachments;
    const clientId = pendingSend.acquire();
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
      const draftFiles = attachments.items
        .filter((item): item is typeof item & { uploaded: NonNullable<typeof item.uploaded> } =>
          Boolean(item.uploaded),
        )
        .map((item) => ({ file: item.file, uploaded: item.uploaded }));
      attachments.beginSubmission(readyAttachments);
      attachments.endSubmission(readyAttachments, { accepted: true });
      clearDraftAfterAcceptedSubmit({
        restoreStashedOnSuccess: true,
        clearSubmittingBeforeClose: true,
      });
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
      const existingCreated = refs.pendingCreatedThreadRef.current;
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
      clearDraftAfterAcceptedSubmit({
        restoreStashedOnSuccess: false,
        clearSubmittingBeforeClose: false,
      });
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
          ? (err as { createdThread?: CreatedThreadResult }).createdThread
          : undefined;
      if (createdThread) {
        refs.pendingCreatedThreadRef.current = { ...createdThread, configKey };
      }
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };
}
