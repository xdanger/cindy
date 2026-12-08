import type { NaraSerializedAttachment } from './attachments';
import { buildOptimisticUserMessage } from './pendingThreadCreation';
import { buildTranscriptItems, type TranscriptItem } from './transcriptModel';
import type { QueuedInputItem, ThreadInputProjection } from './types';

export const ACKED_PENDING_SEND_TTL_MS = 15_000;

type UserItem = Extract<TranscriptItem, { kind: 'user' }>;

export interface PendingSend {
  clientId: string;
  mode: 'send' | 'enqueue' | 'steer';
  item: QueuedInputItem;
  userItem: UserItem;
  acked: boolean;
}

export function createPendingSend(input: {
  clientId: string;
  mode: PendingSend['mode'];
  text: string;
  attachments: readonly NaraSerializedAttachment[];
  slashCommandRanges?: readonly { start: number; end: number }[];
  now?: number;
}): PendingSend | null {
  const message = buildOptimisticUserMessage({
    clientId: input.clientId,
    prompt: input.text,
    attachments: input.attachments,
    slashCommandRanges: input.slashCommandRanges,
    now: input.now,
  });
  if (!message) return null;
  const built = buildTranscriptItems([message]).find(
    (candidate): candidate is UserItem => candidate.kind === 'user',
  );
  const key = `pending:${input.clientId}`;
  const text = input.text.trim();
  return {
    clientId: input.clientId,
    mode: input.mode,
    item: {
      clientId: input.clientId,
      text,
      ...(input.attachments.length > 0 ? { filesCount: input.attachments.length } : {}),
      ...(input.slashCommandRanges ? { slashCommandRanges: [...input.slashCommandRanges] } : {}),
    },
    userItem: built
      ? { ...built, key, clientId: input.clientId }
      : { kind: 'user', key, clientId: input.clientId, text },
    acked: false,
  };
}

export function isPendingSendSettled(
  clientId: string,
  projection: Pick<
    ThreadInputProjection,
    'pendingQueue' | 'unsentInputs' | 'steeringQueueClientIds'
  > | null,
  historyClientIds: ReadonlySet<string>,
): boolean {
  return (
    historyClientIds.has(clientId) ||
    Boolean(projection?.pendingQueue.some((item) => item.clientId === clientId)) ||
    Boolean(projection?.steeringQueueClientIds?.includes(clientId)) ||
    Boolean(projection?.unsentInputs?.some((entry) => entry.item.clientId === clientId))
  );
}
