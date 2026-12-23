import { insertUnsentInputs } from '@cindy/maker-shared/agent-input-projection';
import { stringifyPersistedUserContent } from './attachments';
import type { FailedSend } from './failedSends';
import { buildTranscriptItems, type TranscriptItem } from './transcriptModel';
import { isTurnBoundary, type TranscriptRow } from './turnFold';
import type { ThreadInputProjection, UnsentQueuedInput } from './types';

type UserItem = Extract<TranscriptItem, { kind: 'user' }>;

export interface UnsentTimelineRow {
  kind: 'unsent';
  key: string;
  entry: UnsentQueuedInput;
  item: UserItem;
  failed?: FailedSend;
}

export type TimelineRow = TranscriptRow | UnsentTimelineRow;

export function visibleUnsentInputs(
  projection: Pick<ThreadInputProjection, 'pendingQueue' | 'unsentInputs'> | null,
  historyClientIds: ReadonlySet<string>,
): UnsentQueuedInput[] {
  if (!projection?.unsentInputs?.length) return [];
  const seen = new Set(projection.pendingQueue.map((item) => item.clientId));
  return projection.unsentInputs.filter((entry) => {
    const clientId = entry.item.clientId;
    if (historyClientIds.has(clientId) || seen.has(clientId)) return false;
    seen.add(clientId);
    return true;
  });
}

function buildUserItem(entry: UnsentQueuedInput, key: string, content: string): UserItem | undefined {
  return buildTranscriptItems([
    {
      id: key,
      clientId: entry.item.clientId,
      role: 'user',
      content,
      ...(entry.receivedAt !== undefined ? { createdAt: entry.receivedAt } : {}),
    },
  ]).find((candidate): candidate is UserItem => candidate.kind === 'user');
}

export function unsentTimelineRow(entry: UnsentQueuedInput): UnsentTimelineRow {
  const clientId = entry.item.clientId;
  const key = `unsent:${clientId}`;
  const content = entry.persistedContent ?? entry.item.text;
  const stored =
    content.trim() === entry.item.text
      ? ({
          kind: 'user',
          key,
          clientId,
          text: entry.item.text,
          ...(entry.receivedAt !== undefined ? { createdAtMs: entry.receivedAt } : {}),
        } satisfies UserItem)
      : buildUserItem(entry, key, content);
  const built =
    entry.item.files?.length && !stored?.images?.length && !stored?.files?.length
      ? buildUserItem(
          entry,
          key,
          stringifyPersistedUserContent(
            entry.item.text,
            entry.item.files,
            entry.item.slashCommandRanges,
          ),
        )
      : stored;
  const { sharedAuthor } = entry.item;
  const item: UserItem = {
    ...(built ?? { kind: 'user', text: entry.item.text }),
    key,
    clientId,
    ...(sharedAuthor ? { sharedAuthor } : {}),
  };
  return { kind: 'unsent', key, entry, item };
}

function turnStartMs(row: TimelineRow): number {
  if (row.kind !== 'item' || !isTurnBoundary(row.item)) return NaN;
  return row.item.kind === 'user' || row.item.kind === 'system_card'
    ? (row.item.createdAtMs ?? NaN)
    : NaN;
}

function unsentReceivedMs(row: TimelineRow): number {
  return row.kind === 'unsent' ? (row.entry.receivedAt ?? NaN) : NaN;
}

export function placeUnsentRows(
  rows: readonly TranscriptRow[],
  unsent: readonly UnsentTimelineRow[],
): readonly TimelineRow[] {
  const ordered = unsent
    .map((row, index) => ({ row, index, at: row.entry.receivedAt ?? Number.POSITIVE_INFINITY }))
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1))
    .map(({ row }) => row);
  return insertUnsentInputs<TimelineRow>(rows, ordered, turnStartMs, unsentReceivedMs);
}
