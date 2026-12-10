import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { UnsentInputMutation } from '@cindy/device-link';
import {
  hasDraftContent,
  pushStashedDraft,
  type ComposerActionButtonState,
  type StashedComposerDraft,
} from '../../composerState';
import {
  deserializeStashedDrafts,
  serializeStashedDrafts,
  threadDraftSync,
} from '../../draftSync';
import type { MessageKey } from '../../i18n';
import { randomUuid } from '../../net/browserCrypto';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import {
  ACKED_PENDING_SEND_TTL_MS,
  createPendingSend,
  type PendingSend,
} from '../../pendingSends';
import { INPUT_RETAINED_UNSENT_ERROR_CODE } from '../../runtimeErrorCodes';
import type { SlashCommandRange } from '../../slashCommands';
import type { RawMessage, UnifiedThread } from '../../types';
import type { useComposerAttachments } from '../ComposerAttachments';
import type { MarkdownComposerHandle } from '../MarkdownComposer';
import type { useIdempotentSend } from '../useIdempotentSend';
import {
  EMPTY_STASHED_DRAFTS,
  formatErrorMessage,
  isCancelledByStop,
  type ApplyWithdrawnPromptArgs,
  type InFlightSubmission,
  type ThreadViewProps,
} from './types';

type ComposerAttachmentsHandle = ReturnType<typeof useComposerAttachments>;
type IdempotentSendHandle = ReturnType<typeof useIdempotentSend>;

export interface UseThreadSubmitParams {
  activeThread: UnifiedThread;
  activeThreadIdRef: MutableRefObject<string>;
  accountScopeRef: MutableRefObject<string>;
  mountedRef: MutableRefObject<boolean>;
  composerRef: MutableRefObject<MarkdownComposerHandle | null>;
  messagesRef: MutableRefObject<RawMessage[]>;
  nearBottomRef: MutableRefObject<boolean>;
  scrollToBottom: (behavior?: ScrollBehavior) => void;
  switchingModel: boolean;
  switchingPermission: boolean;
  inFlightModelSwitchThreadsRef: MutableRefObject<Set<string>>;
  inFlightPermissionSwitchThreadsRef: MutableRefObject<Set<string>>;
  queuedPermissionSwitchesRef: MutableRefObject<Map<string, unknown>>;
  actionButton: ComposerActionButtonState;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  draftRef: MutableRefObject<string>;
  lastSyncedAttachmentsKeyRef: MutableRefObject<string>;
  attachments: ComposerAttachmentsHandle;
  attachmentsItemsRef: MutableRefObject<ComposerAttachmentsHandle['items']>;
  pendingSend: IdempotentSendHandle;
  isStreaming: boolean;
  setSending: Dispatch<SetStateAction<boolean>>;
  sendingRef: MutableRefObject<boolean>;
  aborting: boolean;
  setAborting: Dispatch<SetStateAction<boolean>>;
  inFlightSubmissionRef: MutableRefObject<InFlightSubmission | null>;
  historyConfirmedSendsRef: MutableRefObject<Set<string>>;
  updatePendingSends: (
    key: string,
    update: (list: readonly PendingSend[]) => readonly PendingSend[],
  ) => void;
  stashedDraftsRef: MutableRefObject<Record<string, StashedComposerDraft[]>>;
  uncertainUnsentErrorRef: MutableRefObject<
    (UnsentInputMutation & { threadId: string; message: string }) | null
  >;
  setSendError: Dispatch<SetStateAction<string | null>>;
  applyWithdrawnPromptToDraft: (opts: ApplyWithdrawnPromptArgs) => void;
  restoreTopStashedOrClear: (
    targetThreadId: string,
    targetExecutorId: string,
    focusAfter?: boolean,
    opts?: { expectedRev?: number | null; scope?: string; hydrateIfDiverged?: boolean },
  ) => void;
  resolveSendPayload: (rawText: string) => Promise<{
    text: string;
    cancelled?: boolean;
    slashCommandRanges?: readonly SlashCommandRange[];
  }>;
  onSend: ThreadViewProps['onSend'];
  onAbort: () => Promise<void>;
  t: (key: MessageKey) => string;
}

export function useThreadSubmit({
  activeThread,
  activeThreadIdRef,
  accountScopeRef,
  mountedRef,
  composerRef,
  messagesRef,
  nearBottomRef,
  scrollToBottom,
  switchingModel,
  switchingPermission,
  inFlightModelSwitchThreadsRef,
  inFlightPermissionSwitchThreadsRef,
  queuedPermissionSwitchesRef,
  actionButton,
  draft,
  setDraft,
  draftRef,
  lastSyncedAttachmentsKeyRef,
  attachments,
  attachmentsItemsRef,
  pendingSend,
  isStreaming,
  setSending,
  sendingRef,
  aborting,
  setAborting,
  inFlightSubmissionRef,
  historyConfirmedSendsRef,
  updatePendingSends,
  stashedDraftsRef,
  uncertainUnsentErrorRef,
  setSendError,
  applyWithdrawnPromptToDraft,
  restoreTopStashedOrClear,
  resolveSendPayload,
  onSend,
  onAbort,
  t,
}: UseThreadSubmitParams) {
  const handleSubmit = async () => {
    if (
      switchingModel ||
      switchingPermission ||
      inFlightModelSwitchThreadsRef.current.has(activeThread.id) ||
      inFlightPermissionSwitchThreadsRef.current.has(activeThread.id) ||
      queuedPermissionSwitchesRef.current.has(activeThread.id)
    ) {
      return;
    }
    if (actionButton.kind !== 'send' || actionButton.disabled) return;
    const rawText = draft.trim();
    const ready = attachments.readyAttachments;
    if (!rawText && ready.length === 0) return;
    const targetThreadId = activeThread.id;
    const targetExecutorId = activeThread.executorId;
    const submittedScope = accountScopeRef.current;
    const submittedDraftRev = submittedScope
      ? threadDraftSync.getDraft(submittedScope, targetThreadId).rev
      : null;
    const effectiveMode = isStreaming ? 'enqueue' : 'send';
    const clientId = pendingSend.acquire();
    uncertainUnsentErrorRef.current = null;
    const submittedDraft = draft;
    const submittedAttachments = attachments.items.flatMap((item) =>
      item.status === 'ready' && item.uploaded
        ? [{ file: item.file, uploaded: item.uploaded }]
        : [],
    );
    const pendingKey = `${submittedScope ?? ''}\u0000${targetThreadId}`;
    const showPendingSend = (
      text: string,
      slashCommandRanges?: readonly { start: number; end: number }[],
    ) => {
      const pending = createPendingSend({
        clientId,
        mode: effectiveMode,
        text,
        attachments: ready,
        slashCommandRanges,
      });
      updatePendingSends(pendingKey, (list) => [
        ...list.filter((entry) => entry.clientId !== clientId),
        ...(pending ? [pending] : []),
      ]);
    };
    const dropPendingSend = () =>
      updatePendingSends(pendingKey, (list) =>
        list.some((entry) => entry.clientId === clientId)
          ? list.filter((entry) => entry.clientId !== clientId)
          : list,
      );
    const isViewingTarget = () =>
      mountedRef.current &&
      activeThreadIdRef.current === targetThreadId &&
      accountScopeRef.current === submittedScope;
    const submittedFields = submittedScope
      ? threadDraftSync.getDraft(submittedScope, targetThreadId).fields
      : undefined;
    const restoreSubmittedDraft = (keepSendId = true) => {
      if (!mountedRef.current || accountScopeRef.current !== submittedScope) return;
      const viewing = activeThreadIdRef.current === targetThreadId;
      const shared = submittedScope
        ? threadDraftSync.getDraft(submittedScope, targetThreadId)
        : null;
      const sharedChanged =
        shared !== null &&
        (shared.text !== submittedDraft ||
          shared.attachments.map((a) => a.path).join('\u0000') !==
            ready.map((a) => a.path).join('\u0000'));
      if (!viewing && shared && !sharedChanged) return;
      sendingRef.current = false;
      if (
        !viewing &&
        shared &&
        submittedScope &&
        (shared.text.trim().length > 0 || shared.attachments.length > 0)
      ) {
        threadDraftSync.updateDraft(
          submittedScope,
          targetThreadId,
          {
            stashedDrafts: serializeStashedDrafts(
              pushStashedDraft(deserializeStashedDrafts(shared.stashedDrafts), {
                id: randomUuid(),
                text: submittedDraft,
                attachments: submittedAttachments,
                createdAt: Date.now(),
                ...(keepSendId ? { sendClientId: clientId } : { reuploadOnRestore: true }),
              }),
            ),
          },
          { immediatePersist: true },
        );
        return;
      }
      const composerHadWork =
        viewing && hasDraftContent(draftRef.current, attachmentsItemsRef.current);
      applyWithdrawnPromptToDraft({
        threadId: targetThreadId,
        executorId: targetExecutorId,
        scope: submittedScope ?? undefined,
        text: submittedDraft,
        attachments: submittedAttachments,
        focusAfter: viewing,
        fromRecovery: sharedChanged,
        ...(keepSendId ? { sendClientId: clientId } : { reuploadOnRestore: true }),
      });
      pendingSend.clientIdRef.current = viewing && !(sharedChanged && composerHadWork) ? clientId : null;
    };
    const settleAccepted = () => {
      attachments.endSubmission(ready, { accepted: true });
      pendingSend.clearIfMatches(clientId);
      const revBeforeSettle = submittedScope
        ? threadDraftSync.getDraft(submittedScope, targetThreadId).rev
        : null;
      restoreTopStashedOrClear(targetThreadId, targetExecutorId, true, {
        expectedRev: submittedDraftRev,
        scope: submittedScope,
      });
      const sharedAfterSettle = submittedScope
        ? threadDraftSync.getDraft(submittedScope, targetThreadId)
        : null;
      if (
        submittedScope &&
        sharedAfterSettle &&
        sharedAfterSettle.rev === revBeforeSettle &&
        sharedAfterSettle.fields?.text.rev === submittedFields?.text.rev &&
        sharedAfterSettle.fields?.attachments.rev === submittedFields?.attachments.rev
      ) {
        if (isViewingTarget()) {
          restoreTopStashedOrClear(targetThreadId, targetExecutorId, true, {
            expectedRev: sharedAfterSettle.rev,
            scope: submittedScope,
          });
        } else {
          threadDraftSync.updateDraft(
            submittedScope,
            targetThreadId,
            { text: '', attachments: [] },
            { immediatePersist: true },
          );
        }
      }
    };
    setSending(true);
    sendingRef.current = true;
    setSendError(null);
    nearBottomRef.current = true;
    attachments.beginSubmission(ready);
    inFlightSubmissionRef.current = {
      scope: submittedScope,
      threadId: targetThreadId,
      clientId,
      text: submittedDraft,
      attachmentsKey: ready.map((a) => a.path).join('\u0000'),
    };
    draftRef.current = '';
    setDraft('');
    composerRef.current?.clear();
    lastSyncedAttachmentsKeyRef.current = '';
    attachments.clearAll({ discardRemote: false });
    showPendingSend(rawText);
    try {
      const resolvedSend = rawText ? await resolveSendPayload(rawText) : { text: '' };
      if (
        resolvedSend.cancelled ||
        !mountedRef.current ||
        activeThreadIdRef.current !== targetThreadId ||
        accountScopeRef.current !== submittedScope
      ) {
        attachments.endSubmission(ready, { accepted: false });
        dropPendingSend();
        restoreSubmittedDraft();
        return;
      }
      const text = resolvedSend.text;
      if (text !== rawText || resolvedSend.slashCommandRanges) {
        showPendingSend(text, resolvedSend.slashCommandRanges);
      }
      await onSend(text, effectiveMode, ready, {
        clientId,
        ...(resolvedSend.slashCommandRanges
          ? { slashCommandRanges: resolvedSend.slashCommandRanges }
          : {}),
      });
      updatePendingSends(pendingKey, (list) =>
        list.some((entry) => entry.clientId === clientId)
          ? list.map((entry) => (entry.clientId === clientId ? { ...entry, acked: true } : entry))
          : list,
      );
      window.setTimeout(dropPendingSend, ACKED_PENDING_SEND_TTL_MS);
      settleAccepted();
      if (isViewingTarget()) {
        scrollToBottom('auto');
      }
    } catch (err) {
      dropPendingSend();
      if (
        historyConfirmedSendsRef.current.has(`${pendingKey}\u0000${clientId}`) ||
        (isViewingTarget() &&
          messagesRef.current.some((m) => Boolean(m.id) && m.clientId === clientId))
      ) {
        settleAccepted();
        return;
      }
      const viewing = isViewingTarget();
      const msg = formatErrorMessage(err);
      const isUncertainTimeout = isUncertainDeliveryError(err);
      const retainedUnsent =
        err &&
        typeof err === 'object' &&
        (err as { code?: unknown }).code === INPUT_RETAINED_UNSENT_ERROR_CODE;
      attachments.endSubmission(ready, {
        accepted: false,
        keepProtected: isUncertainTimeout || Boolean(retainedUnsent),
      });
      if (submittedScope) {
        const currentStashed = stashedDraftsRef.current[targetThreadId] ?? EMPTY_STASHED_DRAFTS;
        const syncedStashed = threadDraftSync.getDraft(submittedScope, targetThreadId).stashedDrafts;
        if (currentStashed.length !== syncedStashed.length) {
          threadDraftSync.updateDraft(
            submittedScope,
            targetThreadId,
            { stashedDrafts: serializeStashedDrafts(currentStashed) },
            { immediatePersist: true },
          );
        }
      }
      restoreSubmittedDraft(!retainedUnsent);
      if (retainedUnsent) {
        pendingSend.invalidateIfMatches(clientId);
        if (viewing) {
          setSendError(t('thread.unsentLabel'));
        }
      } else if (!isCancelledByStop(err) && viewing) {
        setSendError(msg);
      }
    } finally {
      if (inFlightSubmissionRef.current?.threadId === targetThreadId) {
        inFlightSubmissionRef.current = null;
      }
      historyConfirmedSendsRef.current.delete(`${pendingKey}\u0000${clientId}`);
      sendingRef.current = false;
      setSending(false);
    }
  };

  const handleAbort = async () => {
    if (aborting || !activeThread.executorOnline) return;
    setAborting(true);
    setSendError(null);
    try {
      await onAbort();
    } catch (err) {
      if (!isCancelledByStop(err)) {
        setSendError(formatErrorMessage(err));
      }
    } finally {
      setAborting(false);
    }
  };

  return { handleSubmit, handleAbort };
}
