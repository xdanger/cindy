import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { ChevronDown } from 'lucide-react';
import type {
  BotGroupMemberView,
  BotGroupMessageView,
  BotGroupThreadPreviewReply,
} from '@cindy/maker-shared/botGroupChat';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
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
  const trimmedName = author.authorName.trim();
  const member = id
    ? members.find((m) => m.botId === id || m.actorId === id)
    : trimmedName
      ? members.find((m) => m.name === author.authorName)
      : undefined;
  return { member, name: trimmedName || (member ? chatGroupHumanDisplayName(member) : '') };
}

const HOST_PREVIEW_CHARS = 280;
const CINDY_UI_FENCE_RE = /(?:`{3,}|~{3,})\s*cindy-ui/i;

const INLINE_CODE_SPAN_RE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/gs;
const INLINE_MARKDOWN_RE = /(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)|\*\*(.+?)\*\*/gs;

function plainReplyText(reply: BotGroupThreadPreviewReply): string {
  let plain = reply.text.trim();
  if (reply.authorKind === 'bot') {
    if (CINDY_UI_FENCE_RE.test(plain)) {
      const lines = plain
        .replace(/\s*(`{3,}|~{3,})\s*(cindy-ui)\s*(?=\{)/gi, '\n$1$2\n')
        .replace(/\}(?:\s+(?=\{")|\s*(?=`{3,}|~{3,}))/g, '}\n')
        .replace(/^(`{3,}|~{3,}) *(?!cindy-ui)(?=[^\s`~])/gim, '$1\n');
      plain = assistantPlainText(lines);
    }
    plain = plain
      .replace(
        INLINE_MARKDOWN_RE,
        (_match, _ticks: string | undefined, code: string | undefined, bold: string | undefined) =>
          code ?? (bold ? bold.replace(INLINE_CODE_SPAN_RE, '$2') : ''),
      )
      .replace(/[^\S\n]+/g, ' ')
      .replace(/\n{2,}/g, '\n')
      .trim();
  }
  const clipped = reply.text.length >= HOST_PREVIEW_CHARS - 1;
  return (clipped || (reply.text.trim() && !plain)) && !plain.endsWith('…') ? `${plain}…` : plain;
}

function isCut(row: HTMLElement): boolean {
  return [...row.querySelectorAll<HTMLElement>('[data-cut]')].some(
    (el) => el.scrollWidth > el.clientWidth,
  );
}

function ThreadReply({
  reply,
  members,
  executorId,
  hostOnline,
}: {
  reply: BotGroupThreadPreviewReply;
  members: readonly BotGroupMemberView[];
  executorId: string | null;
  hostOnline: boolean;
}) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [cut, setCut] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const bodyId = useId();
  const { member, name } = groupAuthor(members, reply);
  const plain = plainReplyText(reply);
  const text = plain === '…' && reply.attachments.length > 0 ? '' : plain;
  const time = formatBotMessageGroupTime(reply.createdAt, locale);
  const shown = expanded ? reply.attachments : text ? [] : reply.attachments.slice(0, 1);
  const hiddenFiles = reply.attachments.length > (text ? 0 : 1);
  const expandable = expanded || cut || hiddenFiles;

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row || expanded) return undefined;
    const measure = () => setCut(isCut(row));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(row);
    return () => observer.disconnect();
  }, [expanded, name, text, time, reply.attachments]);

  const toggle = () => setExpanded((value) => !value);
  const onRowClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest('a, button')) return;
    if (expanded && target.closest('.nara-bg-thread-body')) return;
    const selection = window.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      selection.getRangeAt(0).intersectsNode(event.currentTarget)
    ) {
      return;
    }
    toggle();
  };
  const author = (
    <>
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
      <span className="nara-bg-thread-author" data-cut="">
        {name}
      </span>
    </>
  );
  return (
    <div
      ref={rowRef}
      className={`nara-bg-thread-reply ${expandable ? 'is-expandable' : ''} ${expanded ? 'is-expanded' : ''}`}
      onClick={expandable ? onRowClick : undefined}
    >
      {expandable ? (
        <button
          type="button"
          className="nara-bg-thread-toggle"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={toggle}
        >
          {author}
          <ChevronDown size={12} aria-hidden="true" />
        </button>
      ) : (
        <span className="nara-bg-thread-toggle">{author}</span>
      )}
      <div id={bodyId} className="nara-bg-thread-body">
        {text ? (
          <span className="nara-bg-thread-text" data-cut="">
            {text}
          </span>
        ) : (
          reply.attachments.length === 0 && (
            <span className="nara-bg-thread-text nara-bg-deleted-text">
              {t('botGroup.thread.noText')}
            </span>
          )
        )}
        {shown.map((attachment, index) => (
          <span key={index} className="nara-bg-thread-attachment">
            <MediaCategoryIcon category={attachment.category} size={12.5} />
            <span data-cut="">{attachment.name}</span>
          </span>
        ))}
        {!expanded && hiddenFiles && <b>+{reply.attachments.length - shown.length}</b>}
      </div>
      <time dateTime={new Date(reply.createdAt).toISOString()} title={time} data-cut="">
        {time}
      </time>
    </div>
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
  const { t, tp } = useI18n();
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
      {message.threadPreview?.replies.map((reply) => (
        <ThreadReply
          key={reply.id}
          reply={reply}
          members={members}
          executorId={executorId}
          hostOnline={hostOnline}
        />
      ))}
    </div>
  );
}
