import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type QueueMoveDirection = 'up' | 'down';

export interface QueueMovePending {
  threadId: string;
  clientId: string;
  direction: QueueMoveDirection;
}

export function isQueueMoveUnsupportedError(error: unknown): boolean {
  return Boolean(
    error && typeof error === 'object' && (error as { code?: unknown }).code === 'QUEUE_MOVE_UNSUPPORTED',
  );
}

function findQueueMoveButton(clientId: string, direction: QueueMoveDirection): HTMLButtonElement | null {
  for (const button of document.querySelectorAll<HTMLButtonElement>(`[data-queue-move="${direction}"]`)) {
    if (button.dataset.queueMoveId === clientId) return button;
  }
  return null;
}

export function syncTruncatedTitle(element: HTMLElement, fullText: string): void {
  if (fullText && element.scrollWidth > element.clientWidth) element.title = fullText;
  else element.removeAttribute('title');
}

export function useQueueMove(opts: {
  threadId: string;
  executorId: string;
  executorOnline: boolean;
  queueOrderKey: string;
  onMove?: (clientId: string, anchorId: string, direction: QueueMoveDirection) => Promise<void>;
  reportFailure: (failed: boolean) => void;
}) {
  const { threadId, executorId, executorOnline, queueOrderKey, onMove } = opts;
  const [pending, setPending] = useState<QueueMovePending | null>(null);
  const [unsupportedExecutorIds, setUnsupportedExecutorIds] = useState<ReadonlySet<string>>(() => new Set());
  const pendingRef = useRef<QueueMovePending | null>(null);
  const focusRef = useRef<QueueMovePending | null>(null);
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const reportFailureRef = useRef(opts.reportFailure);
  reportFailureRef.current = opts.reportFailure;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (executorOnline) return;
    setUnsupportedExecutorIds((current) => {
      if (!current.has(executorId)) return current;
      const next = new Set(current);
      next.delete(executorId);
      return next;
    });
  }, [executorId, executorOnline]);

  useEffect(() => {
    if (pendingRef.current && pendingRef.current.threadId !== threadId) {
      pendingRef.current = null;
      focusRef.current = null;
      setPending(null);
    }
  }, [threadId]);

  useLayoutEffect(() => {
    const target = focusRef.current;
    if (!target || target.threadId !== threadId) return;
    if (pendingRef.current === null) focusRef.current = null;
    const active = document.activeElement;
    const ownButtonFocused =
      active instanceof HTMLElement && active.dataset.queueMoveId === target.clientId;
    if (active && active !== document.body && !ownButtonFocused) return;
    const preferred = findQueueMoveButton(target.clientId, target.direction);
    const fallback = findQueueMoveButton(target.clientId, target.direction === 'up' ? 'down' : 'up');
    const next = [preferred, fallback].find((button) => button && !button.disabled);
    if (next && next !== active) next.focus();
  }, [queueOrderKey, pending, threadId]);

  const available =
    Boolean(onMove) && executorOnline && !unsupportedExecutorIds.has(executorId);

  const move = useCallback(
    async (clientId: string, anchorId: string, direction: QueueMoveDirection, restoreFocus: boolean) => {
      if (!onMove || pendingRef.current) return;
      const request: QueueMovePending = { threadId, clientId, direction };
      pendingRef.current = request;
      focusRef.current = restoreFocus ? request : null;
      setPending(request);
      reportFailureRef.current(false);
      try {
        await onMove(clientId, anchorId, direction);
      } catch (err) {
        if (!mountedRef.current || pendingRef.current !== request || threadIdRef.current !== request.threadId) {
          return;
        }
        if (isQueueMoveUnsupportedError(err)) {
          focusRef.current = null;
          setUnsupportedExecutorIds((current) => new Set(current).add(executorId));
        } else {
          reportFailureRef.current(true);
        }
      } finally {
        if (pendingRef.current === request) {
          pendingRef.current = null;
          if (mountedRef.current) setPending(null);
        }
      }
    },
    [executorId, onMove, threadId],
  );

  return { available, pending: pending?.threadId === threadId ? pending : null, move };
}
