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
 * Turns started by another agent's message that end on a short reply. In a team, workers report to
 * the lead all the time and most of those exchanges are bookkeeping. Like a turn's process, the
 * latest exchanges stay in view at the end of the task and the earlier ones fold into one line; a
 * run the task has moved on from folds whole.
 */
export interface RelayFoldRow {
  kind: 'relay';
  key: string;
  /**
   * One key per turn in the run. The fold is open while any of them is marked open, so it stays
   * open when older history extends the run from above.
   */
  turnKeys: string[];
  /** The turns of the run, oldest first, each as its rows. */
  rounds: TranscriptRow[][];
  /** How many of the latest turns stay in view while the rest is folded. */
  openTail: number;
}

/** What the line over a run's folded turns says. */
export interface RelaySummary {
  /** Who sent the messages, each once, in the order they first wrote. */
  senders: MessageSender[];
  /** Reports received, a batch counted by the reports it carries. */
  messages: number;
  /** The opening line of the latest reply, else of the latest message. */
  latest?: string;
}

/** How many of the latest exchanges stay in view at the end of a task. */
export const RELAY_OPEN_TAIL = 2;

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

/** Whether a row of the turn still running can be drawn in the run: no card, no error, nothing failed. */
function isLiveRow(row: TimelineRow): boolean {
  if (row.kind === 'unsent') return false;
  if (row.kind === 'work') {
    return row.children.every((child) =>
      child.item.kind === 'activity' ? !child.item.media?.length && !child.item.steps.some((step) => step.isError) : !child.item.failedAttempt,
    );
  }
  const item = row.item;
  if (item.kind === 'activity') return !item.media?.length && !item.steps.some((step) => step.isError);
  return item.kind === 'assistant' || isQuietMessage(item);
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

export function summarizeRelayRounds(rounds: readonly (readonly TranscriptRow[])[]): RelaySummary {
  const senders: MessageSender[] = [];
  const seen = new Set<string>();
  let messages = 0;
  let latestReply: string | undefined;
  let latestMessage: string | undefined;
  for (const row of rounds.flat()) {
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
  return { senders, messages, ...(latest ? { latest } : {}) };
}

function relayRow(rounds: TranscriptRow[][], openTail: number): RelayFoldRow {
  const turnKeys = rounds.map((round) => relayTurnKey((round[0] as Extract<TranscriptRow, { kind: 'item' }>).item));
  return { kind: 'relay', key: turnKeys[0]!, turnKeys, rounds, openTail };
}

/**
 * Groups runs of turns that another agent started and the reply settled quietly. A turn stays out
 * when the person wrote in it; when it holds a failure, a reroute, a picture or file, a delivery,
 * a card or an error; and when `keepsOut` names one of its rows. The turn still running joins the
 * run when another agent started it, and stays in view.
 *
 * At the end of the task the latest `RELAY_OPEN_TAIL` turns of the run stay in view; a run the
 * task has moved on from folds whole. The run at the end is always a relay row, even with nothing
 * folded yet, so its turns stay where they are when the oldest of them folds away.
 */
export function foldRelayRounds(
  rows: readonly TimelineRow[],
  inTurn: boolean,
  keepsOut: (key: string) => boolean = () => false,
): DisplayRow[] {
  let lastTurnStart = -1;
  let trailingUnsent = rows.length;
  rows.forEach((row, index) => {
    if (row.kind === 'item' && isTurnBoundary(row.item)) lastTurnStart = index;
  });
  while (trailingUnsent > 0 && rows[trailingUnsent - 1]!.kind === 'unsent') trailingUnsent -= 1;

  const out: DisplayRow[] = [];
  let pending: TranscriptRow[][] = [];
  const flushPending = (at: number) => {
    if (pending.length > 0) {
      out.push(relayRow(pending, at >= trailingUnsent ? Math.min(RELAY_OPEN_TAIL, pending.length) : 0));
    }
    pending = [];
  };

  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (!(row.kind === 'item' && isTurnBoundary(row.item))) {
      flushPending(i);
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
    const opensQuietly = isQuietMessage(row.item) && !keepsOut(row.item.key);
    let joins: boolean;
    if (inTurn && i === lastTurnStart) {
      joins = opensQuietly && round.slice(1).every(isLiveRow);
    } else {
      let replyAt = round.length - 1;
      while (replyAt > 0 && isLateThinking(round[replyAt]!)) replyAt -= 1;
      const reply = round[replyAt]!;
      joins =
        opensQuietly &&
        replyAt > 0 &&
        reply.kind === 'item' &&
        isQuietReply(reply.item) &&
        round.slice(1).every((candidate) => isQuietRow(candidate, keepsOut));
    }
    if (joins) {
      pending.push(round as TranscriptRow[]);
    } else {
      flushPending(i);
      out.push(...round);
    }
    i = end;
  }
  flushPending(rows.length);
  return out;
}

/**
 * What the run is drawn as. The run at the end of a task keeps one identity while older history
 * extends it from above, so what the reader opened in it is not drawn afresh; only one run can
 * end the task.
 */
export function relayElementKey(row: RelayFoldRow): string {
  return row.openTail > 0 ? 'relay-end' : row.key;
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
 * message's own turn, unless the turn is in view or the fold is already open.
 */
export function findRelayFoldKeyForClientId(
  rows: readonly DisplayRow[],
  clientId: string,
  openKeys: ReadonlySet<string>,
): string | null {
  for (const row of rows) {
    if (row.kind !== 'relay') continue;
    const folded = row.rounds.length - row.openTail;
    for (let index = 0; index < folded; index += 1) {
      if (row.rounds[index]!.some((inner) => rowHoldsClientId(inner, clientId))) {
        return isRelayFoldOpen(row, openKeys) ? null : row.turnKeys[index]!;
      }
    }
  }
  return null;
}
