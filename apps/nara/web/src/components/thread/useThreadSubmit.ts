import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import { isMaintenanceRetryError, toMaintenanceRetryWireMessage } from '../../codedError';
import {
  hasDraftContent,
  pushStashedDraft,
  type ComposerActionButtonState,
  type StashedDraftAttachment,
} from '../../composerState';
import {
  deserializeStashedDrafts,
  serializeStashedDrafts,
  threadDraftSync,
} from '../../draftSync';
import { randomUuid } from '../../net/browserCrypto';
import { isUncertainDeliveryError } from '../../net/tabSyncHub';
import { createPendingSend } from '../../pendingSends';
import { failedSendGenerations, putFailedSend, removeFailedSends } from '../../failedSends';
import { INPUT_RETAINED_UNSENT_ERROR_CODE } from '../../runtimeErrorCodes';
import type { SlashCommandRange } from '../../slashCommands';
import type { RawMessage, UnifiedThread } from '../../types';
import type { useComposerAttachments } from '../ComposerAttachments';
import type { MarkdownComposerHandle } from '../MarkdownComposer';
import type { useIdempotentSend } from '../useIdempotentSend';
import {
  formatErrorMessage,
  isCancelledByStop,
  type ThreadViewProps,
} from './types';
import type { useQueuedItemEditor } from './useQueuedItemEditor';
import type { useThreadDraftBridge } from './useThreadDraftBridge';
import type { useThreadModelSwitchQueue } from './useThreadModelSwitchQueue';
import type { useThreadScrollPagination } from './useThreadScrollPagination';

export interface UseThreadSubmitParams {
  activeThread: UnifiedThread;
  activeThreadIdRef: MutableRefObject<string>;
  accountScopeRef: MutableRefObject<string>;
  mountedRef: MutableRefObject<boolean>;
  composerRef: MutableRefObject<MarkdownComposerHandle | null>;
  messagesRef: MutableRefObject<RawMessage[]>;
  scroll: ReturnType<typeof useThreadScrollPagination>;
  modelQueue: ReturnType<typeof useThreadModelSwitchQueue>;
  draftBridge: ReturnType<typeof useThreadDraftBridge>;
  queueEditor: ReturnType<typeof useQueuedItemEditor>;
  actionButton: ComposerActionButtonState;
  attachments: ReturnType<typeof useComposerAttachments>;
  pendingSend: ReturnType<typeof useIdempotentSend>;
  isStreaming: boolean;
  aborting: boolean;
  setAborting: Dispatch<SetStateAction<boolean>>;
  setSendError: Dispatch<SetStateAction<string | null>>;
  resolveSendPayload: (rawText: string) => Promise<{
    text: string;
    cancelled?: boolean;
    slashCommandRanges?: readonly SlashCommandRange[];
  }>;
  onSend: ThreadViewProps['onSend'];
  onAbort: () => Promise<void>;
  beginSendDispatch?: (threadId: string) => void;
  endSendDispatch?: (threadId: string) => void;
}

export interface OutgoingSend {
  clientId: string;
  text: string;
  files: readonly StashedDraftAttachment[];
  uncertain?: boolean;
  steer?: boolean;
}

export type SendOutcome = 'accepted' | 'failed' | 'cancelled';

export function useThreadSubmit({
  activeThread,
  activeThreadIdRef,
  accountScopeRef,
  mountedRef,
  composerRef,
  messagesRef,
  scroll,
  modelQueue,
  draftBridge,
  queueEditor,
  actionButton,
  attachments,
  pendingSend,
  isStreaming,
  aborting,
  setAborting,
  setSendError,
  resolveSendPayload,
  onSend,
  onAbort,
  beginSendDispatch,
  endSendDispatch,
}: UseThreadSubmitParams) {
  const { nearBottomRef, scrollToBottom } = scroll;
  const {
    switchingModel,
    switchingPermission,
    inFlightModelSwitchThreadsRef,
    queuedModelSwitchesRef,
    hasPendingModelSwitch,
    inFlightPermissionSwitchThreadsRef,
    queuedPermissionSwitchesRef,
  } = modelQueue;
  const {
    draft,
    setDraft,
    draftRef,
    lastSyncedAttachmentsKeyRef,
    attachmentsItemsRef,
    setSending,
    sendingRef,
    inFlightSubmissionRef,
    historyConfirmedSendsRef,
    updatePendingSends,
    applyWithdrawnPromptToDraft,
    restoreTopStashedOrClear,
  } = draftBridge;
  const { uncertainUnsentErrorRef, wasKeptByHost, wasDiscarded } = queueEditor;

  const sendBlocked = () =>
    switchingModel ||
    switchingPermission ||
    inFlightModelSwitchThreadsRef.current.has(activeThread.id) ||
    queuedModelSwitchesRef.current.has(activeThread.id) ||
    Boolean(hasPendingModelSwitch?.(activeThread.id)) ||
    inFlightPermissionSwitchThreadsRef.current.has(activeThread.id) ||
    queuedPermissionSwitchesRef.current.has(activeThread.id);

  const deliver = async (send: OutgoingSend): Promise<SendOutcome> => {
    const { clientId } = send;
    const threadId = activeThread.id;
    const scope = accountScopeRef.current;
    const expectedGenerations = scope ? failedSendGenerations(scope) : undefined;
    const mode = !isStreaming ? 'send' : send.steer ? 'steer' : 'enqueue';
    const ready = send.files.map((entry) => entry.uploaded);
    const createdAt = Date.now();
    const pendingKey = `${scope ?? ''}\u0000${threadId}`;
    const isViewing = () =>
      mountedRef.current &&
      activeThreadIdRef.current === threadId &&
      accountScopeRef.current === scope;
    const showPending = (
      text: string,
      slashCommandRanges?: readonly { start: number; end: number }[],
    ) => {
      const pending = createPendingSend({
        clientId,
        mode,
        text,
        attachments: ready,
        slashCommandRanges,
        now: createdAt,
      });
      updatePendingSends(pendingKey, (list) => [
        ...list.filter((entry) => entry.clientId !== clientId),
        ...(pending ? [pending] : []),
      ]);
    };
    const dropPending = () =>
      updatePendingSends(pendingKey, (list) =>
        list.some((entry) => entry.clientId === clientId)
          ? list.filter((entry) => entry.clientId !== clientId)
          : list,
      );
    const settle = (): SendOutcome => {
      attachments.endSubmission(ready, { accepted: true });
      if (scope) removeFailedSends(scope, threadId, new Set([clientId]));
      return 'accepted';
    };

    beginSendDispatch?.(threadId);
    setSendError(null);
    nearBottomRef.current = true;
    attachments.beginSubmission(ready);
    showPending(send.text);
    try {
      const resolved = send.text ? await resolveSendPayload(send.text) : { text: '' };
      if (resolved.cancelled || !isViewing()) {
        attachments.endSubmission(ready, { accepted: false });
        dropPending();
        return 'cancelled';
      }
      if (resolved.text !== send.text || resolved.slashCommandRanges) {
        showPending(resolved.text, resolved.slashCommandRanges);
      }
      await onSend(resolved.text, mode, ready, {
        clientId,
        ...(resolved.slashCommandRanges ? { slashCommandRanges: resolved.slashCommandRanges } : {}),
      });
      updatePendingSends(pendingKey, (list) =>
        list.some((entry) => entry.clientId === clientId)
          ? list.map((entry) => (entry.clientId === clientId ? { ...entry, acked: true } : entry))
          : list,
      );
      return settle();
    } catch (err) {
      dropPending();
      if (
        historyConfirmedSendsRef.current.has(`${pendingKey}\u0000${clientId}`) ||
        wasDiscarded(threadId, clientId) ||
        (isViewing() && messagesRef.current.some((m) => Boolean(m.id) && m.clientId === clientId))
      ) {
        return settle();
      }
      const hostKept =
        (err as { code?: unknown } | null)?.code === INPUT_RETAINED_UNSENT_ERROR_CODE ||
        wasKeptByHost(threadId, clientId);
      const unanswered = isUncertainDeliveryError(err);
      const uncertain = unanswered || send.uncertain === true;
      attachments.endSubmission(ready, {
        accepted: false,
        keepProtected: uncertain || hostKept,
      });
      if (isCancelledByStop(err)) return 'cancelled';
      const reason = isMaintenanceRetryError(err)
        ? toMaintenanceRetryWireMessage(err)
        : formatErrorMessage(err);
      if (
        scope &&
        accountScopeRef.current === scope &&
        putFailedSend(
          scope,
          threadId,
          {
            clientId,
            createdAt,
            text: send.text,
            attachments: ready,
            deviceId: activeThread.executorId,
            reason: hostKept || unanswered ? '' : reason,
            ...(uncertain ? { uncertain: true } : {}),
            ...(hostKept ? { hostKept: true } : {}),
          },
          { files: send.files, expectedGenerations },
        )
      ) {
        return 'failed';
      }
      if (isViewing()) setSendError(reason);
      return 'cancelled';
    } finally {
      historyConfirmedSendsRef.current.delete(`${pendingKey}\u0000${clientId}`);
      endSendDispatch?.(threadId);
    }
  };
  const handleSubmit = async (options: { steer?: boolean } = {}) => {
    if (sendBlocked()) return;
    if (actionButton.kind !== 'send' || actionButton.disabled) return;
    const rawText = draft.trim();
    const ready = attachments.readyAttachments;
    if (!rawText && ready.length === 0) return;
    const targetThreadId = activeThread.id;
    const targetExecutorId = activeThread.executorId;
    const submittedScope = accountScopeRef.current;
    if (submittedScope && threadDraftSync.isImeComposing(submittedScope, targetThreadId)) {
      const sentAttachmentsKey = ready.map((a) => a.path).join('\u0000');
      const committed = threadDraftSync.commitImeDraftText(submittedScope, targetThreadId, draft, {
        onlyIfStaged: true,
      });
      if (committed) {
        pendingSend.invalidate();
        if (attachments.hasNonReadyItems()) {
          return;
        }
      }
      const afterReconcile = threadDraftSync.getDraft(submittedScope, targetThreadId);
      if (
        afterReconcile.text !== draft ||
        afterReconcile.attachments.map((a) => a.path).join('\u0000') !== sentAttachmentsKey
      ) {
        return;
      }
    }
    const submittedDraftRev = submittedScope
      ? threadDraftSync.getDraft(submittedScope, targetThreadId).rev
      : null;
    const clientId = pendingSend.acquire();
    uncertainUnsentErrorRef.current = null;
    const submittedDraft = draft;
    const submittedAttachments = attachments.items.flatMap((item) =>
      item.status === 'ready' && item.uploaded
        ? [{ file: item.file, uploaded: item.uploaded }]
        : [],
    );
    const isViewingTarget = () =>
      mountedRef.current &&
      activeThreadIdRef.current === targetThreadId &&
      accountScopeRef.current === submittedScope;
    const submittedFields = submittedScope
      ? threadDraftSync.getDraft(submittedScope, targetThreadId).fields
      : undefined;
    const restoreSubmittedDraft = () => {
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
                sendClientId: clientId,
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
        sendClientId: clientId,
      });
      pendingSend.clientIdRef.current = viewing && !(sharedChanged && composerHadWork) ? clientId : null;
    };
    const releaseComposer = () => {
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
    try {
      const outcome = await deliver({
        clientId,
        text: rawText,
        files: submittedAttachments,
        ...(options.steer ? { steer: true } : {}),
      });
      if (outcome === 'cancelled') {
        restoreSubmittedDraft();
        return;
      }
      releaseComposer();
      if (isViewingTarget()) scrollToBottom('auto');
    } finally {
      if (inFlightSubmissionRef.current?.threadId === targetThreadId) {
        inFlightSubmissionRef.current = null;
      }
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

  return { handleSubmit, handleAbort, deliver, sendBlocked };
}
