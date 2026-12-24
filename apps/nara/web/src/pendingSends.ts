import { resolveQueuePauseState } from './queuePauseState';
import type { NaraSerializedAttachment } from './attachments';
import type { OutboxEntry } from './outbox';
import { buildOptimisticUserMessage } from './pendingThreadCreation';
import { buildTranscriptItems, type TranscriptItem } from './transcriptModel';
import type { QueuedInputItem, ThreadInputProjection } from './types';

export const SEND_RECEIPT_DELAY_MS = 10_000;

type UserItem = Extract<TranscriptItem, { kind: 'user' }>;

export interface PendingSend {
  clientId: string;
  mode: 'send' | 'enqueue' | 'steer';
  item: QueuedInputItem;
  userItem: UserItem;
  acked: boolean;
  observed?: boolean;
  entry?: OutboxEntry;
  inFlight?: boolean;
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

export function reconcilePendingSends(
  sends: readonly PendingSend[],
  projection: ThreadInputProjection | null,
  history: ReadonlySet<string>,
): readonly PendingSend[] {
  const next: PendingSend[] = [];
  for (const send of sends) {
    const { clientId } = send;
    if (history.has(clientId)) continue;
    const queued = projection?.pendingQueue.find((item) => item.clientId === clientId);
    const observed = queued || projection?.queueSnapshot?.dispatchClientId === clientId ||
      projection?.steeringQueueClientIds?.includes(clientId) ||
      projection?.unsentInputs?.some((entry) => entry.item.clientId === clientId);
    if (queued && queued !== send.item) {
      const refreshed = createPendingSend({
        clientId,
        mode: send.mode,
        text: queued.text,
        attachments: queued.files ?? [],
        slashCommandRanges: queued.slashCommandRanges,
        now: send.userItem.createdAtMs,
      });
      next.push({
        ...send,
        observed: true,
        item: queued,
        userItem: refreshed?.userItem ?? send.userItem,
      });
    } else {
      next.push(observed && !send.observed ? { ...send, observed: true } : send);
    }
  }
  return next.length === sends.length && next.every((entry, i) => entry === sends[i]) ? sends : next;
}

export function presentPendingSends(
  sends: readonly PendingSend[],
  projection: ThreadInputProjection | null,
  history: ReadonlySet<string>,
) {
  const retained = reconcilePendingSends(sends, projection, history);
  const queuedPendingSends: PendingSend[] = [];
  const tailPendingSends: PendingSend[] = [];
  const queue = projection?.pendingQueue.filter(({ clientId }) => {
    if (history.has(clientId)) return false;
    const local = retained.find((entry) => entry.clientId === clientId);
    if (!local) return true;
    if (projection.queueSnapshot?.dispatchClientId === clientId) return false;
    const refused =
      Boolean(projection.error) &&
      projection.recoveryKind === 'queue-head' &&
      projection.recoveryClientId === clientId;
    return local.mode === 'enqueue' || refused || resolveQueuePauseState(projection).paused;
  });
  for (const entry of retained) {
    const { clientId } = entry;
    if (queue?.some((item) => item.clientId === clientId) ||
        projection?.unsentInputs?.some((row) => row.item.clientId === clientId)) continue;
    if (projection && entry.mode === 'enqueue' && !entry.observed) {
      queuedPendingSends.push(entry);
    } else {
      tailPendingSends.push(entry);
    }
  }
  return {
    retained,
    queuedPendingSends,
    tailPendingSends,
    composerProjection: projection && queue && queue.length !== projection.pendingQueue.length
      ? { ...projection, pendingQueue: queue }
      : projection,
  };
}
