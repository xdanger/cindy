import {
  hasBlockingQueueInteractionLock,
  isExecutionPausedLocks,
  isQueueEffectivelyPaused,
} from '@cindy/maker-shared/queue';
import type { ThreadInputProjection } from './types';

export interface QueuePauseState {
  paused: boolean;
  showPausedStrip: boolean;
  executionPaused: boolean;
  rowsLocked: boolean;
}

export function resolveQueuePauseState(
  projection: Pick<ThreadInputProjection, 'pendingQueue' | 'queuePaused' | 'queueInteractionLocks'> | null,
): QueuePauseState {
  if (!projection) {
    return { paused: false, showPausedStrip: false, executionPaused: false, rowsLocked: false };
  }
  const executionPaused = isExecutionPausedLocks(projection.queueInteractionLocks);
  return {
    paused: isQueueEffectivelyPaused(projection),
    showPausedStrip:
      projection.queuePaused || (executionPaused && projection.pendingQueue.length > 0),
    executionPaused,
    rowsLocked: hasBlockingQueueInteractionLock(projection.queueInteractionLocks),
  };
}
