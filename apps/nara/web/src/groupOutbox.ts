import {
  botGroupQuoteFromMessage,
  type BotGroupMention,
  type BotGroupMessageView,
} from '@cindy/maker-shared/botGroupChat';
import type { NaraSerializedAttachment } from './attachments';
import {
  getRemoteBotGroupOnDevice,
  invokeRemoteBotGroupAction,
  resolveBotGroupErrorKey,
} from './net/botGroups';
import { withLocalPreviews, type OutboxEntry } from './outbox';
import { outboxNotReady, type OutboxRoute } from './outboxRunner';

export interface PendingBotGroupSend {
  clientId: string;
  message: BotGroupMessageView;
  afterSequence: number;
  acked: boolean;
  entry?: OutboxEntry;
  inFlight?: boolean;
}

export interface GroupOutbox {
  pendingSends: PendingBotGroupSend[];
  messageKeys: ReadonlyMap<string, string>;
}

export const EMPTY_GROUP_OUTBOX: GroupOutbox = { pendingSends: [], messageKeys: new Map() };

export function reconcileGroupSends(
  outbox: GroupOutbox,
  messages: readonly BotGroupMessageView[],
): GroupOutbox {
  const messageKeys = new Map<string, string>();
  for (const message of messages) {
    const key = outbox.messageKeys.get(message.id);
    if (key) messageKeys.set(message.id, key);
  }
  const pendingSends = outbox.pendingSends.filter(({ message, afterSequence }) => {
    const echo = messages.find((candidate) =>
      candidate.sequence > afterSequence &&
      (!messageKeys.has(candidate.id) || messageKeys.get(candidate.id) === message.id) &&
      !candidate.threadRootId &&
      candidate.authorKind === 'user' &&
      candidate.isSelf !== false &&
      candidate.content.trim() === message.content &&
      (!candidate.quote || candidate.quote.messageId === message.quote?.messageId) &&
      candidate.attachments.length === message.attachments.length,
    );
    if (!echo) return true;
    messageKeys.set(echo.id, message.id);
    return false;
  });
  return { pendingSends, messageKeys };
}

export function groupSendMessage({
  clientId,
  text,
  mentions,
  quote,
  attachments,
  placedAfter,
  createdAt,
  self,
}: {
  clientId: string;
  text: string;
  mentions: BotGroupMention;
  quote: BotGroupMessageView | null;
  attachments: readonly NaraSerializedAttachment[];
  placedAfter: number;
  createdAt: number;
  self: BotGroupMessageView | undefined;
}): BotGroupMessageView {
  return {
    id: `pending:${clientId}`,
    sequence: placedAfter + 1,
    kind: 'message',
    authorKind: 'user',
    authorName: self?.authorName ?? '',
    authorBotId: self?.authorBotId ?? null,
    isSelf: true,
    content: text,
    mentions,
    ...(quote ? { quote: botGroupQuoteFromMessage(quote) } : {}),
    attachments: attachments.map((item) => ({ ...item, url: item.url ?? null })),
    noticeCode: null,
    planId: null,
    files: [],
    createdAt,
  };
}

export function pendingGroupSend(
  scope: string,
  entry: OutboxEntry,
  self: BotGroupMessageView | undefined,
  placedAfter = entry.group?.placedAfter ?? 0,
): PendingBotGroupSend {
  return {
    clientId: entry.clientId,
    afterSequence: entry.group?.afterSequence ?? 0,
    acked: false,
    message: groupSendMessage({
      clientId: entry.clientId,
      text: entry.text,
      mentions: entry.group?.mentions ?? { all: false, botIds: [] },
      quote: entry.group?.quote ?? null,
      attachments: withLocalPreviews(scope, entry.attachments),
      placedAfter,
      createdAt: entry.createdAt,
      self,
    }),
  };
}

export function groupOutboxRoute({
  scope,
  groupId,
  deviceFor,
  locale,
}: {
  scope: string;
  groupId: string;
  deviceFor: (boundId: string | null) => string | null;
  locale: () => string;
}): OutboxRoute {
  const deviceOf = (entry: OutboxEntry): string | null => {
    const bound = entry.uncertain === true || entry.attachments.length > 0;
    const boundId = bound ? entry.deviceId || null : null;
    const deviceId = deviceFor(boundId);
    return boundId && boundId !== deviceId ? null : deviceId;
  };
  return {
    ready: (entry) => deviceOf(entry) !== null,
    target: deviceOf,
    describeError: (error) => resolveBotGroupErrorKey(error, 'send'),
    send: async (entry) => {
      const deviceId = deviceOf(entry);
      if (!deviceId) throw outboxNotReady();
      const quote = entry.group?.quote;
      await invokeRemoteBotGroupAction(deviceId, groupId, 'send', locale(), {
        text: entry.text,
        mentions: entry.group?.mentions ?? { all: false, botIds: [] },
        clientId: entry.clientId,
        ...(quote ? { quote: { messageId: quote.id } } : {}),
        ...(entry.attachments.length > 0 ? { attachments: entry.attachments } : {}),
      });
    },
    withdraw: async (entry) => {
      const deviceId = deviceOf(entry);
      if (!deviceId) throw outboxNotReady();
      const detail = await getRemoteBotGroupOnDevice(deviceId, groupId, locale());
      if (!detail) return false;
      const sent = { pendingSends: [pendingGroupSend(scope, entry, undefined)], messageKeys: new Map() };
      return reconcileGroupSends(sent, detail.data.messages).pendingSends.length > 0
        ? 'unconfirmed'
        : false;
    },
  };
}
