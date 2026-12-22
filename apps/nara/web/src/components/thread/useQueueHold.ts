import { useCallback, useRef, useState } from 'react';
import { api } from '../../api';
import type { QueuedInputItem, ThreadInputProjection } from '../../types';
import { formatErrorMessage } from './types';

export interface QueueHoldControl {
  available: boolean;
  pendingId: string | null;
  toggle: (item: QueuedInputItem) => void;
}

export function queueMoveLimit(
  projection: Pick<ThreadInputProjection, 'pendingQueue' | 'queueHoldPerMessage'>,
): number {
  const held = projection.queueHoldPerMessage
    ? -1
    : projection.pendingQueue.findIndex((entry) => entry.held);
  return held >= 0 ? held : projection.pendingQueue.length;
}

export function useQueueHold({
  threadId,
  projection,
  enabled,
  onError,
}: {
  threadId: string;
  projection: ThreadInputProjection | null;
  enabled: boolean;
  onError: (message: string | null) => void;
}): QueueHoldControl {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const perMessage = projection?.queueHoldPerMessage === true;
  const toggle = useCallback(
    (item: QueuedInputItem) => {
      if (pendingRef.current) return;
      pendingRef.current = true;
      setPendingId(item.clientId);
      onError(null);
      void api
        .setQueuedInputHold(threadId, item.clientId, !item.held, perMessage)
        .catch((err) => onError(formatErrorMessage(err)))
        .finally(() => {
          pendingRef.current = false;
          setPendingId(null);
        });
    },
    [onError, perMessage, threadId],
  );
  return { available: enabled, pendingId, toggle };
}
