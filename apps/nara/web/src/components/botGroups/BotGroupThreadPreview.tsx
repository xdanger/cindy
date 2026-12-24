import type {
  BotGroupMemberView,
  BotGroupMessageView,
  BotGroupThreadPreviewReply,
} from '@cindy/maker-shared/botGroupChat';
import { formatBotMessageGroupTime } from '@cindy/maker-shared/botTimeline';
import { useI18n } from '../../i18n';
import { assistantPlainText } from '../AssistantBody';
import { BotIdentityAvatar } from '../BuddyAvatar';
import { MediaCategoryIcon } from '../DesktopMediaViews';

export function groupAuthor(
  members: readonly BotGroupMemberView[],
  author: { authorBotId: string | null; authorName: string },
) {
  const id = author.authorBotId;
  const member = members.find((m) =>
    id ? m.botId === id || m.actorId === id : m.name === author.authorName,
  );
  return { member, name: author.authorName.trim() || member?.displayName || member?.name || '' };
}

function plainReplyText(reply: BotGroupThreadPreviewReply): string {
  if (reply.authorKind !== 'bot') return reply.text.trim();
  const lines = reply.text
    .replace(/\s*(`{3,}|~{3,})\s*(cindy-ui)\s*(?=\{)/gi, '\n$1$2\n')
    .replace(/\}(?:\s+(?=\{")|\s*(?=`{3,}|~{3,}))/g, '}\n')
    .replace(/^(`{3,}|~{3,}) *(?!cindy-ui)(?=[^\s`~])/gim, '$1\n');
  return assistantPlainText(lines)
    .replace(/(\*\*|`+)(.+?)\1/gs, '$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function ReplySummary({ reply }: { reply: BotGroupThreadPreviewReply }) {
  const { t } = useI18n();
  const plain = plainReplyText(reply);
  const first = reply.attachments[0];
  if (plain) {
    return (
      <span className="nara-bg-thread-text" title={plain}>
        {plain}
      </span>
    );
  }
  if (!first) {
    if (reply.text.trim()) return <span className="nara-bg-thread-text">…</span>;
    return (
      <span className="nara-bg-thread-text nara-bg-deleted-text">
        {t('botGroup.thread.noText')}
      </span>
    );
  }
  const extra = reply.attachments.length - 1;
  return (
    <span
      className="nara-bg-thread-text"
      title={reply.attachments.map((attachment) => attachment.name).join('\n')}
    >
      <span className="nara-bg-thread-attachment">
        <MediaCategoryIcon category={first.category} size={12.5} />
        <span>{first.name}</span>
        {extra > 0 && <b>+{extra}</b>}
      </span>
    </span>
  );
}

export function BotGroupThreadPreview({
  message,
  members,
  executorId,
  hostOnline,
}: {
  message: BotGroupMessageView;
  members: readonly BotGroupMemberView[];
  executorId: string | null;
  hostOnline: boolean;
}) {
  const { t, tp, locale } = useI18n();
  const count = message.replyCount ?? 0;
  if (count <= 0) return null;
  const unread = message.threadUnread;
  return (
    <div className="nara-bg-thread" data-thread-preview={message.id}>
      <div className="nara-bg-thread-head">
        <span>{tp(count, 'botGroup.thread.replyOne', 'botGroup.thread.replies')}</span>
        {unread?.mentioned && (
          <span className="nara-bg-unread-pill is-mention">{t('botGroup.thread.mentioned')}</span>
        )}
        {unread && (
          <span className="nara-bg-unread-pill">
            {tp(unread.count, 'botGroup.thread.newReplyOne', 'botGroup.thread.newReplies')}
          </span>
        )}
      </div>
      {message.threadPreview?.replies.map((reply) => {
        const { member, name } = groupAuthor(members, reply);
        return (
          <div key={reply.id} className="nara-bg-thread-reply">
            <BotIdentityAvatar
              identity={{
                name,
                avatar: member?.avatar,
                avatarUrl: member?.avatarUrl,
                avatarColor: member?.avatarColor,
                executorId: member?.homeDeviceId || executorId,
                executorOnline: hostOnline,
              }}
              size={16}
            />
            <span className="nara-bg-thread-author">{name}</span>
            <ReplySummary reply={reply} />
            <time
              dateTime={new Date(reply.createdAt).toISOString()}
              title={formatBotMessageGroupTime(reply.createdAt, locale)}
            >
              {formatBotMessageGroupTime(reply.createdAt, locale)}
            </time>
          </div>
        );
      })}
    </div>
  );
}
