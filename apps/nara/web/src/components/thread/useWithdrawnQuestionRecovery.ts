import { useEffect, useRef } from 'react';
import { api } from '../../api';
import { warnQuestionFailure } from '../../questionDiagnostics';
import type { PendingInteractionEntry, RawMessage } from '../../types';
import { withdrawnQuestionStore } from '../../withdrawnQuestionStore';

const MAX_LOOKUPS = 3;
const RETRY_BASE_MS = 5_000;

export function useWithdrawnQuestionRecovery({
  accountScope,
  threadId,
  online,
  ready,
  messages,
  pendingInteractions,
}: {
  accountScope: string;
  threadId: string;
  online: boolean;
  ready: boolean;
  messages: readonly RawMessage[];
  pendingInteractions: readonly PendingInteractionEntry[];
}): void {
  const lookupsRef = useRef(new Map<string, number>());
  const timersRef = useRef(new Set<number>());

  useEffect(
    () => () => {
      lookupsRef.current = new Map();
      for (const timer of timersRef.current) window.clearTimeout(timer);
      timersRef.current.clear();
    },
    [accountScope, threadId, online],
  );

  useEffect(() => {
    withdrawnQuestionStore.syncFromMessages(threadId, messages);
  }, [messages, threadId]);

  useEffect(() => {
    if (!ready || !online) return;
    const lookups = lookupsRef.current;
    for (const { requestId, persistId } of withdrawnQuestionStore.missingSources(
      threadId,
      pendingInteractions,
    )) {
      if (lookups.has(requestId)) continue;
      const lookUp = () => {
        const attempt = (lookups.get(requestId) ?? 0) + 1;
        lookups.set(requestId, attempt);
        api.getMessagesAroundClientId(threadId, persistId, 0).then(
          (rows) => {
            if (lookupsRef.current === lookups) withdrawnQuestionStore.syncFromMessages(threadId, rows);
          },
          (error: unknown) => {
            if (lookupsRef.current !== lookups) return;
            warnQuestionFailure('question_draft_recovery', 'history', error);
            if (attempt >= MAX_LOOKUPS) return;
            const timer = window.setTimeout(() => {
              timersRef.current.delete(timer);
              lookUp();
            }, RETRY_BASE_MS * 2 ** (attempt - 1));
            timersRef.current.add(timer);
          },
        );
      };
      lookUp();
    }
  }, [accountScope, messages, online, pendingInteractions, ready, threadId]);
}
