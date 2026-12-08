import type { UnsentInputMutation } from '@cindy/device-link';
import type { ThreadInputProjection } from './types';

type RetryTarget = Pick<UnsentInputMutation, 'clientId' | 'generation'>;

export function isUnsentRetryConfirmed(
  projection: Pick<ThreadInputProjection, 'pendingQueue' | 'unsentInputs' | 'steeringQueueClientIds'> | null,
  retry: RetryTarget,
  inHistory: boolean,
): boolean {
  if (inHistory) return true;
  if (!projection) return false;
  if (
    projection.pendingQueue.some((item) => item.clientId === retry.clientId) ||
    projection.steeringQueueClientIds?.includes(retry.clientId)
  ) {
    return true;
  }
  const entry = projection.unsentInputs?.find((candidate) => candidate.item.clientId === retry.clientId);
  return Boolean(entry && entry.generation !== retry.generation);
}

export function createUnsentRetryTracker() {
  const retries = new Map<string, RetryTarget & { threadId: string; onConfirmed: () => void }>();
  return {
    begin(threadId: string, retry: RetryTarget, onConfirmed: () => void): void {
      retries.set(`${threadId}\u0000${retry.clientId}`, { threadId, ...retry, onConfirmed });
    },
    settle(
      threadId: string,
      projection: Parameters<typeof isUnsentRetryConfirmed>[0],
      inHistory: (clientId: string) => boolean,
    ): void {
      for (const [key, retry] of retries) {
        if (retry.threadId !== threadId) continue;
        if (!isUnsentRetryConfirmed(projection, retry, inHistory(retry.clientId))) continue;
        retries.delete(key);
        retry.onConfirmed();
      }
    },
  };
}
