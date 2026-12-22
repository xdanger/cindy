import { useEffect, useMemo } from 'react';
import { api } from '../../api';
import { threadDraftSync } from '../../draftSync';
import {
  awaitsComputerCopy,
  deliveredFailedSends,
  failedSendFiles,
  failedSendTimelineRow,
  isWithdrawing,
  putFailedSend,
  removeFailedSends,
  type FailedSend,
} from '../../failedSends';
import { randomUuid } from '../../net/browserCrypto';
import type { PendingSend } from '../../pendingSends';
import type { ThreadInputProjection, UnifiedThread } from '../../types';
import type { useComposerAttachments } from '../ComposerAttachments';
import type { useIdempotentSend } from '../useIdempotentSend';
import type { useQueuedItemEditor } from './useQueuedItemEditor';
import type { useThreadDraftBridge } from './useThreadDraftBridge';
import type { useThreadSubmit } from './useThreadSubmit';

export function discardFailedAttachments(send: FailedSend): void {
  if (send.uncertain || send.hostKept) return;
  for (const attachment of send.attachments) {
    if (attachment.pathOrigin === 'desktop-host' && !send.group) continue;
    if (threadDraftSync.isAttachmentInFlight(attachment.path)) continue;
    void api.discardUploadedAttachment(attachment).catch(() => undefined);
  }
}

export function useFailedSends({
  accountScope,
  activeThread,
  inputProjection,
  historyClientIds,
  stored,
  pendingSends,
  retryBlocked,
  editBlocked,
  submit,
  draftBridge,
  queueEditor,
  pendingSend,
  attachments,
}: {
  accountScope: string;
  activeThread: UnifiedThread;
  inputProjection: ThreadInputProjection | null;
  historyClientIds: ReadonlySet<string>;
  stored: readonly FailedSend[];
  pendingSends: readonly PendingSend[] | undefined;
  retryBlocked: boolean;
  editBlocked: boolean;
  submit: ReturnType<typeof useThreadSubmit>;
  draftBridge: ReturnType<typeof useThreadDraftBridge>;
  queueEditor: ReturnType<typeof useQueuedItemEditor>;
  pendingSend: ReturnType<typeof useIdempotentSend>;
  attachments: ReturnType<typeof useComposerAttachments>;
}) {
  const threadId = activeThread.id;
  const { endSubmission } = attachments;
  const delivered = useMemo(
    () => deliveredFailedSends(stored, inputProjection, historyClientIds),
    [stored, inputProjection, historyClientIds],
  );
  useEffect(() => {
    if (delivered.size === 0) return;
    for (const send of stored) {
      if (delivered.has(send.clientId)) endSubmission(send.attachments, { accepted: true });
    }
    removeFailedSends(accountScope, threadId, delivered);
  }, [accountScope, threadId, delivered, stored, endSubmission]);

  const rows = useMemo(() => {
    const sending = new Set(pendingSends?.map((entry) => entry.clientId));
    return stored
      .filter(
        (send) =>
          !delivered.has(send.clientId) &&
          !sending.has(send.clientId) &&
          !isWithdrawing(send.clientId) &&
          !awaitsComputerCopy(send, inputProjection),
      )
      .map(failedSendTimelineRow);
  }, [stored, delivered, pendingSends, inputProjection]);

  const drop = (send: FailedSend) =>
    removeFailedSends(accountScope, threadId, new Set([send.clientId]));

  const retry = async (send: FailedSend) => {
    if (retryBlocked || submit.sendBlocked()) return;
    const files = failedSendFiles(send);
    let clientId = send.clientId;
    if (send.hostKept) {
      clientId = randomUuid();
      const { hostKept: _hostKept, uncertain: _uncertain, ...rest } = send;
      if (!putFailedSend(accountScope, threadId, { ...rest, clientId }, { files })) return;
      drop(send);
    }
    await submit.deliver({
      clientId,
      text: send.text,
      files,
      uncertain: send.uncertain && !send.hostKept,
    });
  };

  const edit = (send: FailedSend) => {
    if (
      editBlocked ||
      draftBridge.sendingRef.current ||
      !queueEditor.composerReadyForEdit()
    ) {
      return;
    }
    if (send.uncertain || send.hostKept) attachments.beginSubmission(send.attachments);
    draftBridge.applyWithdrawnPromptToDraft({
      threadId,
      executorId: activeThread.executorId,
      scope: accountScope,
      text: send.text,
      attachments: failedSendFiles(send),
    });
    pendingSend.clientIdRef.current = send.clientId;
    if (send.hostKept) pendingSend.invalidateIfMatches(send.clientId);
    drop(send);
  };

  const discard = (send: FailedSend) => {
    drop(send);
    discardFailedAttachments(send);
  };

  return { rows, retryBlocked, editBlocked, retry, edit, discard };
}
