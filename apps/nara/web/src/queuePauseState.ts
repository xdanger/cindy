import {
  hasBlockingQueueInteractionLock,
  isExecutionPausedLocks,
  isQueueEffectivelyPaused,
} from '@cindy/maker-shared/queue';
import { isRemoteExecBackgroundWakeupClientId } from '@cindy/maker-shared/synthetic-trigger';
import type { ThreadInputProjection } from './types';

export interface QueuePauseState {
  paused: boolean;
  showPausedStrip: boolean;
  executionPaused: boolean;
  rowsLocked: boolean;
}

export function withoutHiddenQueueItems<
  T extends Pick<ThreadInputProjection, 'pendingQueue' | 'hasHiddenQueuedInput'>,
>(projection: T | null): T | null {
  if (!projection?.pendingQueue.some((item) => isRemoteExecBackgroundWakeupClientId(item.clientId))) {
    return projection;
  }
  return {
    ...projection,
    pendingQueue: projection.pendingQueue.filter(
      (item) => !isRemoteExecBackgroundWakeupClientId(item.clientId),
    ),
    hasHiddenQueuedInput: true,
  };
}

export function resolveQueuePauseState(
  projection: Pick<
    ThreadInputProjection,
    'pendingQueue' | 'queuePaused' | 'queueInteractionLocks' | 'hasHiddenQueuedInput'
  > | null,
): QueuePauseState {
  if (!projection) {
    return { paused: false, showPausedStrip: false, executionPaused: false, rowsLocked: false };
  }
  const executionPaused = isExecutionPausedLocks(projection.queueInteractionLocks);
  return {
    paused: isQueueEffectivelyPaused(projection),
    showPausedStrip:
      projection.queuePaused ||
      (executionPaused &&
        (projection.pendingQueue.length > 0 || projection.hasHiddenQueuedInput === true)),
    executionPaused,
    rowsLocked: hasBlockingQueueInteractionLock(projection.queueInteractionLocks),
  };
}
