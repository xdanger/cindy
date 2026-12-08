import type { UnsentInputMutation } from '@cindy/device-link';
import type { ThreadInputProjection } from './types';

type RetryTarget = Pick<UnsentInputMutation, 'clientId' | 'generation'>;

export function isUnsentRetryConfirmed(
  projection: Pick<
    ThreadInputProjection,
    'pendingQueue' | 'unsentInputs' | 'steeringQueueClientIds' | 'queueInteractionLocks'
  > | null,
  retry: RetryTarget,
  inHistory: boolean,
): boolean {
  if (inHistory) return true;
  if (!projection || projection.queueInteractionLocks?.includes(`unsent-retry:${retry.generation}`)) {
    return false;
  }
  return (
    projection.pendingQueue.some((item) => item.clientId === retry.clientId) ||
    Boolean(projection.steeringQueueClientIds?.includes(retry.clientId))
  );
}

export function createUnsentRetryTracker() {
  const retries = new Map<string, RetryTarget & { threadId: string; onConfirmed: () => void }>();
  return {
    begin(
      threadId: string,
      retry: RetryTarget,
      onConfirmed: () => void,
    ): {
      cancel: () => void;
      settle: (projection: Parameters<typeof isUnsentRetryConfirmed>[0], inHistory: boolean) => void;
    } {
      const key = `${threadId}\u0000${retry.clientId}`;
      const entry = { threadId, ...retry, onConfirmed };
      retries.set(key, entry);
      const cancel = () => {
        if (retries.get(key) === entry) retries.delete(key);
      };
      return {
        cancel,
        settle: (projection, inHistory) => {
          if (retries.get(key) !== entry) return;
          if (isUnsentRetryConfirmed(projection, retry, inHistory)) {
            retries.delete(key);
            onConfirmed();
          } else if (
            !projection ||
            projection.unsentInputs?.some((candidate) => candidate.item.clientId === retry.clientId)
          ) {
            cancel();
          }
        },
      };
    },
    settle(
      threadId: string,
      projection: Parameters<typeof isUnsentRetryConfirmed>[0],
      inHistory: (clientId: string) => boolean,
    ): void {
      for (const [key, retry] of retries) {
        if (retry.threadId !== threadId) continue;
        const delivered = inHistory(retry.clientId);
        if (isUnsentRetryConfirmed(projection, retry, delivered)) {
          retries.delete(key);
          retry.onConfirmed();
        } else if (
          projection?.unsentInputs?.some(
            (entry) => entry.item.clientId === retry.clientId && entry.generation !== retry.generation,
          )
        ) {
          retries.delete(key);
        }
      }
    },
  };
}
