import type {
  BotGroupMessageView,
  BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import {
  findFirstUnreadBotGroupMessageId,
  hasUnreadBotGroupMessages,
  type BotGroupUnreadBoundary,
} from '@cindy/maker-shared/botGroupPresentation';
import type { BotGroupLocalReadState } from '../../net/botGroups';

const SEQUENCE_RE = /^\d+$/;

function latestSequence(values: readonly (string | number | undefined)[]): bigint {
  return values.reduce<bigint>((latest, value) => {
    const text = String(value ?? '');
    if (!SEQUENCE_RE.test(text)) return latest;
    const sequence = BigInt(text);
    return sequence > latest ? sequence : latest;
  }, 0n);
}

const latestMessageSequence = (messages: readonly BotGroupMessageView[]) =>
  latestSequence(messages.map((msg) => msg.serverSequence ?? msg.sequence));

export interface BotGroupDismissedUnread {
  sequence: string;
  at: number;
}

export function dismissBotGroupUnread(
  messages: readonly BotGroupMessageView[],
): BotGroupDismissedUnread {
  return {
    sequence: String(latestMessageSequence(messages)),
    at: messages.reduce((latest, msg) => Math.max(latest, msg.createdAt), 0),
  };
}

export function resolveBotGroupUnreadBoundary({
  group,
  hostReadAt,
  localRead,
  dismissed,
}: {
  group: BotGroupRemoteChatData;
  hostReadAt: number | undefined;
  localRead: BotGroupLocalReadState | undefined;
  dismissed?: BotGroupDismissedUnread;
}): BotGroupUnreadBoundary | null {
  const throughSequence = latestMessageSequence(group.messages);
  let boundary: BotGroupUnreadBoundary;
  if (group.serverBacked) {
    if (group.readSequence === undefined || group.serverUnread?.count === 0) return null;
    const read = latestSequence([group.readSequence, localRead?.lastReadSeq, dismissed?.sequence]);
    boundary = { kind: 'sequence', sequence: String(read), throughSequence };
  } else {
    const readAt = Math.max(hostReadAt ?? 0, localRead?.lastReadAt ?? 0);
    if (readAt <= 0) return null;
    boundary = { kind: 'time', at: Math.max(readAt, dismissed?.at ?? 0), throughSequence };
  }
  return hasUnreadBotGroupMessages(group.messages, boundary) ? boundary : null;
}

export function resolveBotGroupUnreadEntry(
  messages: readonly BotGroupMessageView[],
  boundary: BotGroupUnreadBoundary | null,
  hasMoreBefore: boolean,
): { landingId: string | null; dividerId: string | null } {
  return {
    landingId: findFirstUnreadBotGroupMessageId(messages, boundary, undefined, true),
    dividerId: findFirstUnreadBotGroupMessageId(messages, boundary, undefined, hasMoreBefore),
  };
}
