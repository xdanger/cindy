import { isDeliveryProseText } from '@cindy/maker-shared/message-render';
import {
  messageSenderDisplay,
  ORCA_AUTO_BRIDGE_FAILURE_MARKER,
  type MessageSender,
} from '@cindy/maker-shared/message-sender';
import type { TranscriptItem } from './transcriptModel';
import { headlineOf, isTurnBoundary, type TranscriptRow } from './turnFold';
import type { TimelineRow } from './unsentInputs';

type AgentMessageItem = Extract<TranscriptItem, { kind: 'user' }> & { sender: MessageSender };
type ActivityItem = Extract<TranscriptItem, { kind: 'activity' }>;

/**
 * Turns started by another agent's message that end on a short reply, folded into one line.
 * In a team, workers report to the lead all the time and most of those exchanges are bookkeeping.
 */
export interface RelayFoldRow {
  kind: 'relay';
  key: string;
  /**
   * One key per turn in the fold, and the keys of the work folds inside it. The fold is open while
   * any of them is marked open, so it stays open when older history extends it from above, when
   * newer turns join it from below, and when a turn whose steps were being read settles into it.
   */
  turnKeys: string[];
  rows: TranscriptRow[];
  /** Who sent the messages, each once, in the order they first wrote. */
  senders: MessageSender[];
  /** Reports received, a batch counted by the reports it carries. */
  messages: number;
  /** The opening line of the latest reply, else of the latest message. */
  latest?: string;
}

export type DisplayRow = TimelineRow | RelayFoldRow;

function isAgentMessage(item: TranscriptItem): item is AgentMessageItem {
  return item.kind === 'user' && item.sender !== undefined;
}

const DRAWS_PICTURE = /!\[[^\]\n]*\]|<img\b/i;
const LINK_DESTINATIONS = /\]\(\s*<?([^)\s>]+)|^\s*\[[^\]\n]+\]:\s*<?(\S+?)>?\s*$/gm;
const FILE_DESTINATION = /^(?:file:|cindy-media:|xdt-[a-z]+:|[a-z]:[\\/]|~|\.{0,2}\/(?!\/)|[^:#?\s]+\.[a-z0-9]{1,8}$)/i;

/** Whether the text carries something to look at: a picture, or a link the reader opens as a file. */
function carriesFiles(text: string): boolean {
  if (DRAWS_PICTURE.test(text)) return true;
  for (const match of text.matchAll(LINK_DESTINATIONS)) {
    if (FILE_DESTINATION.test(match[1] ?? match[2] ?? '')) return true;
  }
  return false;
}

/** A report with nothing in it that needs a look: no failure, no reroute, no picture, no file. */
function isQuietMessage(item: TranscriptItem): item is AgentMessageItem {
  return (
    isAgentMessage(item) &&
    !item.images?.length &&
    !item.files?.length &&
    !item.fallbackRoute &&
    !item.text.includes(ORCA_AUTO_BRIDGE_FAILURE_MARKER) &&
    !carriesFiles(item.text)
  );
}

function isQuietReply(item: TranscriptItem): boolean {
  return (
    item.kind === 'assistant' &&
    !item.isLive &&
    !item.carriesToolMedia &&
    !isDeliveryProseText(item.text) &&
    !carriesFiles(item.text)
  );
}

function isQuietActivity(item: ActivityItem): boolean {
  return !item.running && !item.media?.length && !item.steps.some((step) => step.isError);
}

function isLateThinking(row: TimelineRow): boolean {
  return (
    row.kind === 'item' &&
    row.item.kind === 'activity' &&
    isQuietActivity(row.item) &&
    row.item.steps.length > 0 &&
    row.item.steps.every((step) => step.category === 'thinking')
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
      row.children.every((child) => (child.item.kind === 'activity' ? isQuietActivity(child.item) : !child.item.failedAttempt))
    );
  }
  const item = row.item;
  if (keepsOut(item.key)) return false;
  return (item.kind === 'activity' && isQuietActivity(item)) || isQuietReply(item) || isQuietMessage(item);
}

export function relayTurnKey(anchor: TranscriptItem): string {
  return `relay-${anchor.key}`;
}

function senderIdentity(sender: MessageSender): string {
  switch (sender.kind) {
    case 'lead':
      return `lead:${sender.sessionId ?? ''}`;
    case 'worker':
      return `worker:${sender.sessionId ?? sender.role ?? ''}`;
    case 'workers':
      return 'workers';
    default:
      return `task:${sender.sessionId ?? sender.title ?? ''}`;
  }
}

function relayRow(rows: TranscriptRow[]): RelayFoldRow {
  const senders: MessageSender[] = [];
  const turnKeys: string[] = [];
  const seen = new Set<string>();
  let messages = 0;
  let latestReply: string | undefined;
  let latestMessage: string | undefined;
  for (const row of rows) {
    if (row.kind === 'item' && isTurnBoundary(row.item)) turnKeys.push(relayTurnKey(row.item));
    if (row.kind === 'work') turnKeys.push(row.key);
    const items = row.kind === 'work' ? row.children.map((child) => child.item) : [row.item];
    for (const item of items) {
      if (isAgentMessage(item)) {
        messages += item.sender.kind === 'workers' ? item.sender.count : 1;
        const identity = senderIdentity(item.sender);
        if (!seen.has(identity)) {
          seen.add(identity);
          senders.push(item.sender);
        } else if (item.sender.kind === 'workers') {
          const batch = item.sender;
          const index = senders.findIndex((known) => known.kind === 'workers');
          const known = senders[index]!;
          if (known.kind === 'workers' && batch.count > known.count) senders[index] = batch;
        }
        latestMessage = headlineOf(messageSenderDisplay(item.sender, item.text).text) ?? latestMessage;
      } else if (item.kind === 'assistant' && !item.failedAttempt && row.kind === 'item') {
        latestReply = headlineOf(item.text) ?? latestReply;
      }
    }
  }
  const latest = latestReply ?? latestMessage;
  return {
    kind: 'relay',
    key: turnKeys[0]!,
    turnKeys,
    rows,
    senders,
    messages,
    ...(latest ? { latest } : {}),
  };
}

/**
 * Folds runs of turns that another agent started and the reply settled quietly. A turn stays out
 * when the person wrote in it; when it holds a failure, a reroute, a picture or file, a delivery,
 * a card or an error; when `keepsOut` names one of its rows; and while it is the turn still running.
 */
export function foldRelayRounds(
  rows: readonly TimelineRow[],
  inTurn: boolean,
  keepsOut: (key: string) => boolean = () => false,
): DisplayRow[] {
  let lastTurnStart = -1;
  rows.forEach((row, index) => {
    if (row.kind === 'item' && isTurnBoundary(row.item)) lastTurnStart = index;
  });

  const out: DisplayRow[] = [];
  let pending: TranscriptRow[] = [];
  const flushPending = () => {
    if (pending.length > 0) out.push(relayRow(pending));
    pending = [];
  };

  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (!(row.kind === 'item' && isTurnBoundary(row.item))) {
      flushPending();
      out.push(row);
      i += 1;
      continue;
    }
    let end = i + 1;
    while (end < rows.length) {
      const next = rows[end]!;
      if (next.kind === 'unsent' || (next.kind === 'item' && isTurnBoundary(next.item))) break;
      end += 1;
    }
    const round = rows.slice(i, end);
    let replyAt = round.length - 1;
    while (replyAt > 0 && isLateThinking(round[replyAt]!)) replyAt -= 1;
    const reply = round[replyAt]!;
    const foldable =
      isQuietMessage(row.item) &&
      !keepsOut(row.item.key) &&
      replyAt > 0 &&
      !(inTurn && i === lastTurnStart) &&
      reply.kind === 'item' &&
      isQuietReply(reply.item) &&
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

export function isRelayFoldOpen(row: RelayFoldRow, openKeys: ReadonlySet<string>): boolean {
  return row.turnKeys.some((key) => openKeys.has(key));
}

function rowHoldsClientId(row: TranscriptRow, clientId: string): boolean {
  const items = row.kind === 'work' ? row.children.map((child) => child.item) : [row.item];
  return items.some((item) => 'clientId' in item && item.clientId === clientId);
}

/**
 * The fold holding a message, for opening it when a link points at that message: the key of the
 * message's own turn, unless the fold is already open.
 */
export function findRelayFoldKeyForClientId(
  rows: readonly DisplayRow[],
  clientId: string,
  openKeys: ReadonlySet<string>,
): string | null {
  for (const row of rows) {
    if (row.kind !== 'relay') continue;
    let turnKey: string | null = null;
    for (const inner of row.rows) {
      if (inner.kind === 'item' && isTurnBoundary(inner.item)) turnKey = relayTurnKey(inner.item);
      if (rowHoldsClientId(inner, clientId)) return isRelayFoldOpen(row, openKeys) ? null : turnKey;
    }
  }
  return null;
}
