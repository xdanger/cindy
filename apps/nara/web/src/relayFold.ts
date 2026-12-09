import { isDeliveryProseText } from '@cindy/maker-shared/message-render';
import { messageSenderDisplay, sameMessageSender, type MessageSender } from '@cindy/maker-shared/message-sender';
import type { TranscriptItem } from './transcriptModel';
import { headlineOf, isTurnBoundary, type TranscriptRow } from './turnFold';
import type { TimelineRow } from './unsentInputs';

/**
 * Turns started by another agent's message that end on a short reply, folded into one line.
 * In a team, workers report to the lead all the time and most of those exchanges are bookkeeping.
 */
export interface RelayFoldRow {
  kind: 'relay';
  key: string;
  rows: TranscriptRow[];
  /** Who sent the messages, each once, in the order they first wrote. */
  senders: MessageSender[];
  messages: number;
  /** The opening line of the latest reply, else of the latest message. */
  latest?: string;
}

export type DisplayRow = TimelineRow | RelayFoldRow;

function isAgentMessage(item: TranscriptItem): item is Extract<TranscriptItem, { kind: 'user' }> & { sender: MessageSender } {
  return item.kind === 'user' && item.sender !== undefined;
}

function isQuietReply(item: TranscriptItem): boolean {
  return (
    item.kind === 'assistant' &&
    !item.isLive &&
    !item.carriesToolMedia &&
    !isDeliveryProseText(item.text)
  );
}

/** Whether a row can go into the fold: the process, a short reply, or another agent's message. */
function isQuietRow(row: TimelineRow, keepsOut: (key: string) => boolean): boolean {
  if (row.kind === 'unsent') return false;
  if (row.kind === 'work') {
    return (
      !keepsOut(row.key) &&
      !row.running &&
      row.openTail === 0 &&
      !row.children.some((child) => child.item.kind === 'activity' && child.item.media?.length)
    );
  }
  const item = row.item;
  if (keepsOut(item.key)) return false;
  return (item.kind === 'activity' && !item.running && !item.media?.length) || isQuietReply(item) || isAgentMessage(item);
}

function relayRow(rows: TranscriptRow[]): RelayFoldRow {
  const senders: MessageSender[] = [];
  let messages = 0;
  let latestReply: string | undefined;
  let latestMessage: string | undefined;
  for (const row of rows) {
    const items = row.kind === 'work' ? row.children.map((child) => child.item) : [row.item];
    for (const item of items) {
      if (isAgentMessage(item)) {
        messages += 1;
        if (!senders.some((known) => sameMessageSender(known, item.sender))) senders.push(item.sender);
        latestMessage = headlineOf(messageSenderDisplay(item.sender, item.text).text) ?? latestMessage;
      } else if (item.kind === 'assistant' && !item.failedAttempt && row.kind === 'item') {
        latestReply = headlineOf(item.text) ?? latestReply;
      }
    }
  }
  const latest = latestReply ?? latestMessage;
  return {
    kind: 'relay',
    key: `relay-${rows[0]!.kind === 'work' ? rows[0]!.key : rows[0]!.item.key}`,
    rows,
    senders,
    messages,
    ...(latest ? { latest } : {}),
  };
}

/**
 * Folds runs of turns that another agent started and the reply settled quietly. A turn stays out
 * when the person wrote in it, when it ends on a delivery, a card, an error or anything a step
 * produced, when `keepsOut` names one of its rows, and while it is the turn still running.
 */
export function foldRelayRounds(
  rows: readonly TimelineRow[],
  inTurn: boolean,
  keepsOut: (key: string) => boolean = () => false,
): DisplayRow[] {
  const out: DisplayRow[] = [];
  let pending: TranscriptRow[] = [];
  const flushPending = () => {
    if (pending.length > 0) out.push(relayRow(pending));
    pending = [];
  };

  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    const opens = row.kind === 'item' && isTurnBoundary(row.item);
    if (!opens) {
      flushPending();
      out.push(row);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < rows.length) {
      const next = rows[end]!;
      if (next.kind === 'item' && isTurnBoundary(next.item)) break;
      if (next.kind === 'unsent') break;
      end += 1;
    }
    const round = rows.slice(i, end);
    const last = round[round.length - 1]!;
    const foldable =
      isAgentMessage(row.item) &&
      !keepsOut(row.item.key) &&
      round.length > 1 &&
      !(inTurn && end === rows.length) &&
      last.kind === 'item' &&
      isQuietReply(last.item) &&
      round.slice(1).every((candidate) => isQuietRow(candidate, keepsOut));
    if (foldable) {
      pending.push(...(round as TranscriptRow[]));
    } else {
      flushPending();
      out.push(...round);
    }
    i = end;
  }
  flushPending();
  return out;
}

function rowHoldsClientId(row: TranscriptRow, clientId: string): boolean {
  const items = row.kind === 'work' ? row.children.map((child) => child.item) : [row.item];
  return items.some((item) => 'clientId' in item && item.clientId === clientId);
}

/** The fold holding a message, for opening it when a link points at that message. */
export function findRelayFoldKeyForClientId(rows: readonly DisplayRow[], clientId: string): string | null {
  for (const row of rows) {
    if (row.kind === 'relay' && row.rows.some((inner) => rowHoldsClientId(inner, clientId))) return row.key;
  }
  return null;
}
