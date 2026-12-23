import { api } from '../../api';
import { isMaintenanceRetryError, toMaintenanceRetryWireMessage } from '../../codedError';
import {
  recordResolvedModelDisplay,
  type ModelNameInvalidationGenerations,
} from '../../modelNameCache';
import type { ModelSelectionState } from '../../modelPicker';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import { newThreadDraftStore } from '../../newThreadDraftStore';
import { stageLocalAttachment } from '../../outbox';
import type { NewThreadDraftSubmission } from '../../pendingThreadCreation';
import type { SharedPermissionMode } from '../../permissionMode';
import type { CreateThreadResult, RunnerDevice } from '../../types';
import type { ResolvedSlashSendPayload, UseSlashCommandsResult } from '../../useSlashCommands';
import type { IdempotentSendController } from '../useIdempotentSend';
import { writeModelSelectionToStorage, writeSavedExecutorId } from './prefs';
import type {
  ComposerAttachmentsController,
  CreatedThreadResult,
  ResolvedModelSelection,
  RetainedAttachmentExpiryCheck,
  TranslateFn,
  NewThreadSetters,
} from './types';
import type { ThreadLaunchOptions } from './useThreadLaunchOptions';
import { readGlobalDraftTargetFields, type NewThreadSharedRefs } from './sharedRefs';

export function createNewThreadSubmitHandler({
  accountScope,
  executorId,
  submitting,
  loadingRoster,
  rosterLoadError,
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
  onClose,
  onCreated,
  onSubmitDraft,
  setters,
}: {
  accountScope: string;
  executorId: string;
  submitting: boolean;
  loadingRoster: boolean;
  rosterLoadError: string | null;
  targetReachable: boolean;
  resolvedModel: ResolvedModelSelection | null;
  modelNameGenerations: ModelNameInvalidationGenerations;
  prompt: string;
  workingDir: string;
  rememberPermissionMode: boolean;
  effectivePermissionMode: SharedPermissionMode;
  selectedRunner: RunnerDevice | null;
  resolveDirName: (dir: string) => string | null;
  attachments: ComposerAttachmentsController;
  pendingSend: IdempotentSendController;
  slash: UseSlashCommandsResult;
  isRetainedAttachmentExpired: RetainedAttachmentExpiryCheck;
  launch: Pick<ThreadLaunchOptions, 'fields' | 'reset' | 'worktree'>;
  t: TranslateFn;
  refs: NewThreadSharedRefs;
  onClose: () => void;
  onCreated?: (result: CreatedThreadResult) => void;
  onSubmitDraft?: (draft: NewThreadDraftSubmission) => void;
  setters: NewThreadSetters;
}): () => Promise<void> {
  const { setSubmitting, setError, setParkedProjectDraftCount, setHasExplicitDraftPermission, setPrompt } = setters;
  const clearDraftAfterAcceptedSubmit = (options: {
    restoreStashedOnSuccess: boolean;
    clearSubmittingBeforeClose: boolean;
  }) => {
    const submittingProjectLaunch = refs.isProjectLaunch;
    const keepGlobalDraft =
      submittingProjectLaunch || refs.preserveGlobalDraftDuringRestore;
    if (submittingProjectLaunch && refs.activeProjectDraftKey) {
      refs.projectLaunchDrafts.delete(refs.activeProjectDraftKey);
      setParkedProjectDraftCount(refs.projectLaunchDrafts.size);
    }
    pendingSend.clear();
    refs.pendingCreatedThread = null;
    launch.reset();
    if (options.restoreStashedOnSuccess && !keepGlobalDraft) {
      refs.restoreStashedOnNextOpen = Boolean(refs.stashedDraft);
    }
    refs.suppressDraftSync = true;
    if (!keepGlobalDraft) {
      refs.draftExecutorId = '';
      refs.draftWorkingDir = null;
      refs.draftModelSelection = null;
      refs.draftPermissionMode = null;
      refs.savedLocalBlobs.clear();
      refs.draftAttachmentMeta.clear();
      refs.lastPersistedAttachmentsSig = '';
    }
    setHasExplicitDraftPermission(false);
    refs.prompt = '';
    setPrompt('');
    refs.composerRef.current?.clear();
    if (options.clearSubmittingBeforeClose) {
      setSubmitting(false);
    }
    attachments.clearAll({ discardRemote: false });
    if (submittingProjectLaunch) {
      refs.activeProjectDraftKey = null;
    }
    if (refs.preserveGlobalDraftDuringRestore) {
      refs.preserveGlobalDraftDuringRestore = false;
      refs.rehydrateGlobalOnNextOpen = true;
    }
    if (accountScope && !keepGlobalDraft) {
      newThreadDraftStore.clearDraft(accountScope, { keepExecutorAndModel: true });
    }
    queueMicrotask(() => {
      refs.suppressDraftSync = false;
    });
    onClose();
  };

  return async () => {
    if (!executorId || submitting || loadingRoster) return;
    if (attachments.revalidateExpiredAttachments(isRetainedAttachmentExpired)) {
      return;
    }
    const outgoing = attachments.outgoing();
    if (!outgoing) return;
    const defersUploads = outgoing.some(({ uploaded }) => !uploaded);
    if (defersUploads && !onSubmitDraft) return;
    if (rosterLoadError) {
      setError(t('newThread.errRetryRoster'));
      return;
    }
    if (!resolvedModel) {
      setError(t('newThread.errNoAgent'));
      return;
    }
    if (
      accountScope &&
      !refs.isProjectLaunch &&
      !refs.preserveGlobalDraftDuringRestore &&
      newThreadDraftStore.isImeComposing(accountScope)
    ) {
      const prevTarget = readGlobalDraftTargetFields(refs);
      const prevAttSig = attachments.items.map((entry) => entry.localId).join('|');
      const committed = newThreadDraftStore.commitImeDraft(
        accountScope,
        { prompt, ...prevTarget },
        { onlyIfStaged: true },
      );
      if (committed) {
        pendingSend.invalidate();
        if (!onSubmitDraft && attachments.hasNonReadyItems()) {
          return;
        }
      }
      const after = newThreadDraftStore.getDraft(accountScope);
      const afterPrompt = after.cleared ? '' : after.prompt;
      const afterAttSig = after.attachments.map((att) => att.blobId).join('|');
      if (
        afterPrompt !== prompt ||
        after.executorId !== prevTarget.executorId ||
        after.workingDir !== prevTarget.workingDir ||
        (after.permissionMode ?? null) !== (prevTarget.permissionMode ?? null) ||
        JSON.stringify(after.modelSelection) !== JSON.stringify(prevTarget.modelSelection) ||
        afterAttSig !== prevAttSig
      ) {
        return;
      }
    }
    const submittedAccountScope = accountScope;
    const submittedExecutorId = executorId;
    const rawTrimmedPrompt = prompt.trim();
    if ((launch.worktree || !targetReachable) && !rawTrimmedPrompt && outgoing.length === 0) return;
    setSubmitting(true);
    setError(null);
    const resolvedSend: ResolvedSlashSendPayload =
      rawTrimmedPrompt && (!targetReachable || defersUploads)
        ? { text: rawTrimmedPrompt }
        : rawTrimmedPrompt
      ? await slash.resolveSendPayload(rawTrimmedPrompt, { isNewThread: true })
      : { text: '' };
    if (
      resolvedSend.cancelled ||
      !refs.open ||
      refs.accountScope !== submittedAccountScope ||
      refs.activeExecutorId !== submittedExecutorId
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
      ...(rememberPermissionMode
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
      ...launch.fields,
    };
    if (onSubmitDraft) {
      const draftFiles = attachments.items
        .filter((item): item is typeof item & { uploaded: NonNullable<typeof item.uploaded> } =>
          Boolean(item.uploaded),
        )
        .map((item) => ({ file: item.file, uploaded: item.uploaded }));
      const submitted = (attachments.outgoing() ?? []).map(
        ({ file, uploaded, upload }) =>
          uploaded ?? stageLocalAttachment(accountScope || 'anonymous', file!, upload),
      );
      attachments.releaseUploads();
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
        ...(trimmedPrompt || submitted.length > 0 ? { clientId } : {}),
        ...(submitted.length > 0 ? { attachments: submitted } : {}),
      });
      return;
    }
    const configKey = JSON.stringify(createConfig);
    attachments.beginSubmission(readyAttachments);
    try {
      let res: CreateThreadResult;
      const existingCreated = refs.pendingCreatedThread;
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
        refs.pendingCreatedThread = { ...createdThread, configKey };
      }
      setError(isMaintenanceRetryError(err) ? toMaintenanceRetryWireMessage(err) : msg);
    } finally {
      setSubmitting(false);
    }
  };
}
