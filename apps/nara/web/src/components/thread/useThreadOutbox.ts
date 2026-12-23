import { useEffect, useMemo } from 'react';
import { threadDraftSync } from '../../draftSync';
import {
  awaitsComputerCopy,
  deliveredOutboxEntries,
  dropOutboxFiles,
  failedTimelineRow,
  isLocalAttachment,
  isWithdrawing,
  outboxFiles,
  removeOutboxEntries,
  requeueOutboxEntry,
  withLocalPreviews,
  type OutboxEntry,
} from '../../outbox';
import {
  kickOutbox,
  readFilesToRestore,
  useOutboxSending,
  withdrawOutboxEntry,
} from '../../outboxRunner';
import { randomUuid } from '../../net/browserCrypto';
import { createPendingSend, type PendingSend } from '../../pendingSends';
import type { ThreadInputProjection, UnifiedThread } from '../../types';
import type { useComposerAttachments } from '../ComposerAttachments';
import type { useQueuedItemEditor } from './useQueuedItemEditor';
import type { useThreadDraftBridge } from './useThreadDraftBridge';

export interface OutboxActions {
  resend: (entry: OutboxEntry) => void;
  edit: (entry: OutboxEntry) => void | Promise<void>;
  discard: (entry: OutboxEntry) => void;
}

export function useThreadOutbox({
  outboxScope,
  activeThread,
  inputProjection,
  historyClientIds,
  entries,
  storedPendingSends,
  isStreaming,
  onDelivered,
}: {
  outboxScope: string;
  activeThread: UnifiedThread;
  inputProjection: ThreadInputProjection | null;
  historyClientIds: ReadonlySet<string>;
  entries: readonly OutboxEntry[];
  storedPendingSends: readonly PendingSend[] | undefined;
  isStreaming: boolean;
  onDelivered?: () => void;
}) {
  const threadId = activeThread.id;
  const sendingKey = useOutboxSending(entries);
  const sending = useMemo(() => new Set(sendingKey.split('\u0000')), [sendingKey]);

  const delivered = useMemo(
    () =>
      deliveredOutboxEntries(
        entries,
        inputProjection,
        historyClientIds,
        (entry) => sending.has(entry.clientId),
      ),
    [entries, inputProjection, historyClientIds, sending],
  );
  useEffect(() => {
    if (delivered.size === 0) return;
    onDelivered?.();
    removeOutboxEntries(outboxScope, threadId, delivered);
  }, [outboxScope, threadId, delivered, onDelivered]);

  const failedRows = useMemo(
    () =>
      entries
        .filter(
          (entry) =>
            entry.state === 'failed' &&
            !delivered.has(entry.clientId) &&
            !isWithdrawing(entry.clientId) &&
            !awaitsComputerCopy(entry, inputProjection),
        )
        .map((entry) =>
          failedTimelineRow({
            ...entry,
            attachments: withLocalPreviews(outboxScope, entry.attachments),
          }),
        ),
    [outboxScope, entries, delivered, inputProjection],
  );

  const pendingSends = useMemo<readonly PendingSend[]>(() => {
    const stored = storedPendingSends ?? [];
    const waiting = entries.filter(
      (entry) => entry.state === 'waiting' && !delivered.has(entry.clientId),
    );
    if (waiting.length === 0) return stored;
    const shown = new Map(stored.map((send) => [send.clientId, send]));
    const waitingIds = new Set(waiting.map((entry) => entry.clientId));
    return [
      ...stored.filter((send) => !waitingIds.has(send.clientId)),
      ...waiting.flatMap((entry) => {
        const inFlight = sending.has(entry.clientId);
        const send =
          shown.get(entry.clientId) ??
          createPendingSend({
            clientId: entry.clientId,
            mode: !inFlight || !isStreaming ? 'send' : entry.steer ? 'steer' : 'enqueue',
            text: entry.text,
            attachments: withLocalPreviews(outboxScope, entry.attachments),
            now: entry.createdAt,
          });
        return send ? [send.acked ? send : { ...send, entry, inFlight }] : [];
      }),
    ];
  }, [storedPendingSends, entries, delivered, sending, isStreaming, outboxScope]);

  return { failedRows, pendingSends };
}

export function useThreadOutboxActions({
  outboxScope,
  accountScope,
  activeThread,
  activeThreadIdRef,
  draftBridge,
  queueEditor,
  attachments,
  editsWholeTask,
  onEditTask,
}: {
  outboxScope: string;
  accountScope: string;
  activeThread: UnifiedThread;
  activeThreadIdRef: { readonly current: string };
  draftBridge: ReturnType<typeof useThreadDraftBridge>;
  queueEditor: ReturnType<typeof useQueuedItemEditor>;
  attachments: ReturnType<typeof useComposerAttachments>;
  editsWholeTask: boolean;
  onEditTask?: () => void;
}): OutboxActions {
  const threadId = activeThread.id;
  return {
    resend: (entry) => {
      requeueOutboxEntry(
        outboxScope,
        threadId,
        entry.clientId,
        entry.hostKept ? { freshId: randomUuid() } : {},
      );
      kickOutbox(outboxScope, threadId);
    },
    edit: async (entry) => {
      if (editsWholeTask && onEditTask) {
        onEditTask();
        return;
      }
      if (!queueEditor.composerReadyForEdit()) return;
      const files = outboxFiles(entry);
      const local = entry.attachments.some(isLocalAttachment)
        ? await readFilesToRestore(outboxScope, threadId, entry)
        : [];
      if (!local || activeThreadIdRef.current !== threadId || !queueEditor.composerReadyForEdit()) return;
      if (!attachments.hasRoomFor(files.length + local.length)) return;
      const taken = withdrawOutboxEntry(outboxScope, threadId, entry.clientId);
      if (!taken) return;
      const reused = taken.uncertain || taken.hostKept;
      const uploaded = files.map((file) => file.uploaded);
      if (reused) attachments.beginSubmission(uploaded);
      draftBridge.applyWithdrawnPromptToDraft({
        threadId,
        executorId: activeThread.executorId,
        scope: accountScope,
        text: taken.text,
        attachments: files,
      });
      if (reused) attachments.reuploadProtectedItems();
      if (local.length > 0) attachments.addFiles(local.flatMap(({ file }) => file ?? []));
      dropOutboxFiles(outboxScope, local);
    },
    discard: (entry) => {
      const inFlightElsewhere = entry.attachments.some((attachment) =>
        threadDraftSync.isAttachmentInFlight(attachment.path),
      );
      withdrawOutboxEntry(outboxScope, threadId, entry.clientId, { discard: !inFlightElsewhere });
    },
  };
}
