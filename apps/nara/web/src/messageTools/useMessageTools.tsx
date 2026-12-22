import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { randomUuid } from '../net/browserCrypto';
import type { ThreadFeatureTab } from '../threadTabs';
import type { NaraAgentCapabilitySnapshot, RawMessage, UnifiedThread } from '../types';
import type { ApplyWithdrawnPromptArgs } from '../components/thread/types';
import type { RewindCommitOptions, RewindPreview } from '../rewind/rewindModel';
import { RewindDialog } from './RewindDialog';
import { editAndResend, type ResendOutcome } from './editAndResend';
import {
  MessageEditContext,
  type MessageEditSubmission,
  type MessageEditValue,
} from './messageEditContext';
import {
  MessageToolsContext,
  clientIdsFrom,
  lastUserMessageClientId,
  rewoundDraftText,
  threadSupportsRewind,
  type MessageSubject,
  type MessageToolsValue,
} from './messageTools';

export interface UseMessageToolsParams {
  activeThread: UnifiedThread;
  accountScope: string | undefined;
  messages: readonly RawMessage[];
  busy: boolean;
  acceptsInput: boolean;
  composerLocked: boolean;
  queuedCount: number;
  capabilities:
    | Partial<Record<'claude-code' | 'codex' | 'pi', NaraAgentCapabilitySnapshot>>
    | undefined;
  deliver: (send: { clientId: string; text: string; files: [] }) => Promise<ResendOutcome>;
  applyDraft: (args: ApplyWithdrawnPromptArgs) => void;
  insertQuote: (markdown: string) => boolean;
  onStop: () => Promise<void>;
  onOpenTab?: (tab: ThreadFeatureTab) => void;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}

export function useMessageTools(params: UseMessageToolsParams): {
  wrap: (children: ReactNode) => ReactNode;
  dialog: ReactNode;
} {
  const { activeThread, messages, busy, acceptsInput, composerLocked, queuedCount } = params;
  const { t } = useI18n();
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const [rewinding, setRewinding] = useState<MessageSubject | null>(null);
  const [editingClientId, setEditingClientId] = useState<string | null>(null);
  const editingRef = useRef<string | null>(null);
  editingRef.current = editingClientId;
  const threadId = activeThread.id;
  const online = activeThread.executorOnline;

  const unsentEditRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const keepEditAsDraft = useCallback(
    (thread: UnifiedThread, scope: string | undefined, text: string) => {
      paramsRef.current.applyDraft({
        threadId: thread.id,
        executorId: thread.executorId,
        scope,
        text,
        attachments: [],
      });
    },
    [],
  );

  useEffect(() => {
    const { activeThread: thread, accountScope: scope } = paramsRef.current;
    setRewinding(null);
    setEditingClientId(null);
    return () => {
      const text = unsentEditRef.current;
      unsentEditRef.current = null;
      if (text) keepEditAsDraft(thread, scope, text);
    };
  }, [threadId, keepEditAsDraft]);

  const canRewind =
    acceptsInput && online && threadSupportsRewind(activeThread, params.capabilities);
  const lastUserClientId = useMemo(() => lastUserMessageClientId(messages), [messages]);
  const editable = canRewind && !busy && queuedCount === 0 && !composerLocked;
  const canQuote = acceptsInput && !composerLocked;

  useEffect(() => {
    if (!editingClientId || lastUserClientId === editingClientId) return;
    setEditingClientId(null);
    const text = unsentEditRef.current;
    unsentEditRef.current = null;
    if (!text) return;
    const at = paramsRef.current;
    keepEditAsDraft(at.activeThread, at.accountScope, text);
    at.onToast?.(t('messageTools.keptAsDraft'));
  }, [editingClientId, lastUserClientId, keepEditAsDraft, t]);

  const onQuote = useCallback((text: string) => {
    paramsRef.current.insertQuote(text);
  }, []);
  const onRewind = useCallback((subject: MessageSubject) => {
    setEditingClientId(null);
    setRewinding(subject);
  }, []);

  const value = useMemo<MessageToolsValue>(
    () => ({
      threadId,
      online,
      openTab: params.onOpenTab,
      canQuote,
      canRewind,
      editableClientId: editable ? lastUserClientId : null,
      editingClientId,
      onQuote,
      onRewind,
      onEdit: setEditingClientId,
    }),
    [
      threadId,
      online,
      params.onOpenTab,
      canQuote,
      canRewind,
      editable,
      lastUserClientId,
      editingClientId,
      onQuote,
      onRewind,
    ],
  );

  const submitEdit = useCallback(
    async ({ clientId, text, restoreFiles, batchClientIds }: MessageEditSubmission) => {
      const at = paramsRef.current;
      const thread = at.activeThread;
      unsentEditRef.current = null;
      const result = await editAndResend(
        {
          commit: (opts) =>
            api.commitRewind(thread.id, clientId, opts, [
              ...batchClientIds,
              ...clientIdsFrom(at.messages, clientId),
            ]),
          onCommitted: () => setEditingClientId(null),
          resend: () => at.deliver({ clientId: randomUuid(), text, files: [] }),
          keepAsDraft: () => keepEditAsDraft(thread, at.accountScope, text),
        },
        restoreFiles,
        batchClientIds,
      );
      if (result.error) {
        const stillEditing =
          mountedRef.current &&
          paramsRef.current.activeThread.id === thread.id &&
          editingRef.current === clientId;
        if (stillEditing) unsentEditRef.current = text;
        else keepEditAsDraft(thread, at.accountScope, text);
      }
      if (result.keptAsDraft) at.onToast?.(t('messageTools.keptAsDraft'), 'error');
      return result.error;
    },
    [keepEditAsDraft, t],
  );

  const editValue = useMemo<MessageEditValue>(
    () => ({
      blocked: !editable,
      submit: submitEdit,
      cancel: () => {
        unsentEditRef.current = null;
        setEditingClientId(null);
      },
      noteText: (text) => {
        unsentEditRef.current = text;
      },
    }),
    [editable, submitEdit],
  );

  const commitRewind = async (
    subject: MessageSubject,
    preview: RewindPreview,
    opts: RewindCommitOptions,
  ) => {
    const at = paramsRef.current;
    const thread = at.activeThread;
    await api.commitRewind(thread.id, subject.clientId!, opts);
    const text = rewoundDraftText(subject.text, preview.batch);
    if (text.trim()) {
      paramsRef.current.applyDraft({
        threadId: thread.id,
        executorId: thread.executorId,
        scope: at.accountScope,
        text,
        attachments: [],
        focusAfter: true,
      });
    }
    if (subject.hasAttachments) at.onToast?.(t('rewind.attachmentsDropped'));
  };

  return {
    wrap: (children) => (
      <MessageToolsContext.Provider value={value}>
        <MessageEditContext.Provider value={editValue}>{children}</MessageEditContext.Provider>
      </MessageToolsContext.Provider>
    ),
    dialog: rewinding?.clientId ? (
      <RewindDialog
        key={`${threadId}:${rewinding.clientId}`}
        threadId={threadId}
        rootDir={activeThread.workingDir ?? undefined}
        clientId={rewinding.clientId}
        running={busy}
        onStop={params.onStop}
        onCommit={(preview, opts) => commitRewind(rewinding, preview, opts)}
        onClose={() => setRewinding(null)}
      />
    ) : null,
  };
}
