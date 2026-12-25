import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  CornerDownRight,
  ExternalLink,
  FileText,
  ListTodo,
  Play,
  Reply,
} from 'lucide-react';
import {
  isBotGroupMessageQuotable,
  parseBotGroupSelectionQuotes,
  resolveBotGroupQuote,
  type BotGroupAttachment,
  type BotGroupMemberView,
  type BotGroupMessageView,
  type BotGroupPlanView,
  type BotGroupRemoteChatData,
  type BotGroupThreadShareView,
} from '@cindy/maker-shared/botGroupChat';
import { splitBotGroupMentionSegments } from '@cindy/maker-shared/botGroupMentions';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import { formatBotMessageGroupTime, formatBotTimelineClock } from '@cindy/maker-shared/botTimeline';
import type { PendingBotGroupSend } from '../../groupOutbox';
import { api } from '../../api';
import {
  categorizeAttachment,
  formatAttachmentBytes,
  isFetchableDesktopMediaUrl,
} from '../../attachments';
import { resolveDesktopMediaTarget, type DesktopMediaContext } from '../../desktopMedia';
import { resolveLinkedFilePreviewTarget, type FilePreviewTarget } from '../../filePreview';
import { useI18n } from '../../i18n';
import { RichAnswerHostProvider, useRichAnswerHost } from '../../richAnswerHost';
import { buildRemoteThumbCacheKey, remoteMediaCache } from '../../net/browserMedia';
import { AssistantBody, assistantPlainText } from '../AssistantBody';
import { BotIdentityAvatar } from '../BuddyAvatar';
import {
  DesktopFileDownloadButton,
  MediaCategoryIcon,
  type LightboxImageTarget,
} from '../DesktopMediaViews';
import { BotGroupPlanCard } from './BotGroupPlanCard';
import { BotGroupSelectionQuoteBlock } from './BotGroupSelectionQuotes';
import { BotGroupThreadPreview, groupAuthor } from './BotGroupThreadPreview';
import { botGroupNoticeText, isBotGroupRuntimeFailureNotice } from './botGroupNoticeText';

const DIRECT_URL_RE = /^(?:https?:\/\/|data:image\/|blob:|\/)/i;
const DIRECT_FILE_LINK_RE = /^https?:\/\//i;

function MentionHighlightedText({
  text,
  mentionLabels,
}: {
  text: string;
  mentionLabels: readonly string[];
}) {
  const segments = useMemo(
    () => (mentionLabels.length > 0 ? splitBotGroupMentionSegments(text, mentionLabels) : [{ text, mention: false }]),
    [text, mentionLabels],
  );
  return (
    <>
      {segments.map((segment, idx) =>
        segment.mention ? (
          <span key={idx} className="nara-bg-mention-token">
            {segment.text}
          </span>
        ) : (
          <span key={idx}>{segment.text}</span>
        ),
      )}
    </>
  );
}

function HumanMessageText({
  content,
  authorName,
  mentionLabels,
}: {
  content: string;
  authorName: string | undefined;
  mentionLabels: readonly string[];
}) {
  const { quotes, body } = useMemo(
    () => parseBotGroupSelectionQuotes(content),
    [content],
  );
  return (
    <>
      {quotes.map((quote, index) => (
        <BotGroupSelectionQuoteBlock key={index} quote={quote} />
      ))}
      {body.trim() && (
        <div
          className="nara-bg-plain-text"
          data-selection-quote-author={authorName || undefined}
        >
          <MentionHighlightedText text={body} mentionLabels={mentionLabels} />
        </div>
      )}
    </>
  );
}

function GroupImageAttachment({
  attachment,
  executorId,
  hostOnline,
  onOpenLightbox,
}: {
  attachment: BotGroupAttachment;
  executorId: string | null;
  hostOnline: boolean;
  onOpenLightbox: (target: LightboxImageTarget) => void;
}) {
  const rawUrl = attachment.url?.trim() ?? '';
  const isDirect = Boolean(rawUrl && DIRECT_URL_RE.test(rawUrl));
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(isDirect ? rawUrl : null);
  const [failed, setFailed] = useState(false);
  const leaseRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    setFailed(false);
    if (isDirect) {
      setResolvedUrl(rawUrl);
      return undefined;
    }
    if (!rawUrl || !executorId) {
      setResolvedUrl(null);
      return undefined;
    }
    const cacheKey = buildRemoteThumbCacheKey(executorId, rawUrl);
    const cached = remoteMediaCache.acquire(cacheKey);
    if (cached) {
      leaseRef.current = cached.release;
      setResolvedUrl(cached.entry.url);
      return () => {
        leaseRef.current?.();
        leaseRef.current = null;
      };
    }
    if (!hostOnline) {
      setResolvedUrl(null);
      return undefined;
    }
    let active = true;
    const controller = new AbortController();
    void api
      .fetchRemoteMedia(executorId, rawUrl, { thumbnail: true, signal: controller.signal })
      .then((res) => {
        if (!active) {
          res.revoke?.();
          return;
        }
        leaseRef.current = res.revoke ?? null;
        setResolvedUrl(res.url);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
      controller.abort();
      leaseRef.current?.();
      leaseRef.current = null;
    };
  }, [rawUrl, isDirect, executorId, hostOnline]);

  if (!resolvedUrl || failed || attachment.state === 'unavailable') {
    return (
      <span className="nara-bg-attach-chip">
        <FileText size={13} aria-hidden="true" />
        <span className="nara-bg-attach-chip-name">{attachment.name}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="nara-bg-attach-image-btn"
      onClick={() =>
        onOpenLightbox({
          url: isDirect ? resolvedUrl : rawUrl,
          previewUrl: resolvedUrl,
          name: attachment.name,
          executorId: executorId ?? undefined,
          executorOnline: hostOnline,
        })
      }
      title={attachment.name}
    >
      <img
        src={resolvedUrl}
        alt={attachment.name}
        className="nara-bg-attach-image"
        loading="lazy"
        onError={() => setFailed(true)}
      />
    </button>
  );
}

function GroupMessageAttachments({
  attachments,
  executorId,
  hostOnline,
  onOpenLightbox,
  onOpenFile,
}: {
  attachments: readonly BotGroupAttachment[];
  executorId: string | null;
  hostOnline: boolean;
  onOpenLightbox: (target: LightboxImageTarget) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const { locale } = useI18n();
  if (attachments.length === 0) return null;
  const images = attachments.filter((a) => a.category === 'image');
  const files = attachments.filter((a) => a.category !== 'image');
  const mediaContext: DesktopMediaContext | null = executorId
    ? { executorId, executorOnline: hostOnline }
    : null;

  return (
    <div className="nara-bg-attachments">
      {images.length > 0 && (
        <div className="nara-bg-attach-images">
          {images.map((att) => (
            <GroupImageAttachment
              key={att.id}
              attachment={att}
              executorId={executorId}
              hostOnline={hostOnline}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="nara-bg-attach-files">
          {files.map((att) => {
            const rawUrl = att.url?.trim() ?? '';
            const sizeLabel = att.size > 0 ? formatAttachmentBytes(att.size, locale) : '';
            const titleText = sizeLabel ? `${att.name} · ${sizeLabel}` : att.name;
            if (rawUrl && DIRECT_FILE_LINK_RE.test(rawUrl)) {
              return (
                <a
                  key={att.id}
                  href={rawUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  download={att.name}
                  className="nara-msg-attach-chip is-downloadable"
                  title={titleText}
                >
                  <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                    <MediaCategoryIcon category={categorizeAttachment(att.name)} size={12.5} />
                  </span>
                  <span className="nara-msg-attach-chip-name">{att.name}</span>
                  {sizeLabel && <span className="nara-msg-attach-chip-size">{sizeLabel}</span>}
                </a>
              );
            }
            if (rawUrl && mediaContext && executorId) {
              const resolved = resolveDesktopMediaTarget(rawUrl, mediaContext, {
                kindHint: 'file',
              });
              if (resolved.kind === 'desktop-file' || resolved.kind === 'desktop-image') {
                const mediaKind = resolved.kind === 'desktop-file' ? resolved.mediaKind : 'file';
                const previewTarget =
                  onOpenFile && resolved.kind === 'desktop-file'
                    ? resolveLinkedFilePreviewTarget(
                        { fetchUrl: resolved.fetchUrl, fileName: att.name, mediaKind },
                        mediaContext,
                      )
                    : null;
                if (previewTarget && previewTarget.kind !== 'binary' && onOpenFile) {
                  return (
                    <button
                      key={att.id}
                      type="button"
                      className="nara-msg-attach-chip is-downloadable"
                      onClick={() => onOpenFile(previewTarget)}
                      title={titleText}
                    >
                      <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                        <MediaCategoryIcon
                          category={categorizeAttachment(att.name)}
                          mediaKind={mediaKind}
                          size={12.5}
                        />
                      </span>
                      <span className="nara-msg-attach-chip-name">{att.name}</span>
                      {sizeLabel && <span className="nara-msg-attach-chip-size">{sizeLabel}</span>}
                    </button>
                  );
                }
                return (
                  <DesktopFileDownloadButton
                    key={att.id}
                    executorId={executorId}
                    executorOnline={hostOnline}
                    fetchUrl={resolved.fetchUrl}
                    fileName={att.name}
                    size={att.size > 0 ? att.size : undefined}
                    mediaKind={mediaKind}
                    variant="chip"
                  />
                );
              }
              if (resolved.kind === 'external-link') {
                return (
                  <a
                    key={att.id}
                    href={resolved.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    download={att.name}
                    className="nara-msg-attach-chip is-downloadable"
                    title={titleText}
                  >
                    <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                      <MediaCategoryIcon category={categorizeAttachment(att.name)} size={12.5} />
                    </span>
                    <span className="nara-msg-attach-chip-name">{att.name}</span>
                    {sizeLabel && <span className="nara-msg-attach-chip-size">{sizeLabel}</span>}
                  </a>
                );
              }
              if (isFetchableDesktopMediaUrl(rawUrl)) {
                return (
                  <DesktopFileDownloadButton
                    key={att.id}
                    executorId={executorId}
                    executorOnline={hostOnline}
                    fetchUrl={rawUrl}
                    fileName={att.name}
                    size={att.size > 0 ? att.size : undefined}
                    mediaKind="file"
                    variant="chip"
                  />
                );
              }
            }
            return (
              <span key={att.id} className="nara-bg-attach-chip" title={titleText}>
                <FileText size={13} aria-hidden="true" />
                <span className="nara-bg-attach-chip-name">{att.name}</span>
                {sizeLabel && <span className="nara-bg-attach-chip-size">{sizeLabel}</span>}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function ThreadShareContent({
  share,
  messageKey,
  members,
  mentionLabels,
  mediaContext,
  executorId,
  hostOnline,
  onOpenLightbox,
  onOpenFile,
}: {
  share: BotGroupThreadShareView;
  messageKey: string;
  members: readonly BotGroupMemberView[];
  mentionLabels: readonly string[];
  mediaContext?: DesktopMediaContext;
  executorId: string | null;
  hostOnline: boolean;
  onOpenLightbox: (target: LightboxImageTarget) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const { t, locale } = useI18n();
  const host = useRichAnswerHost();
  const readOnlyHost = useMemo(() => ({ ...host, send: null, callPlugin: null }), [host]);
  if (share.status === 'loading' && hostOnline) {
    return (
      <span
        className="nara-bg-live-dot"
        role="status"
        aria-label={t('botGroup.thread.loading')}
        title={t('botGroup.thread.loading')}
      />
    );
  }
  if (share.status !== 'available') {
    return <span className="nara-bg-deleted-text">{t('botGroup.thread.unavailable')}</span>;
  }
  const { name } = groupAuthor(members, share);
  return (
    <div className="nara-bg-thread-share">
      <div className="nara-bg-thread-share-label">
        <CornerDownRight size={12} aria-hidden="true" />
        <span>
          {share.sharedByAuthor
            ? t('botGroup.thread.alsoSent')
            : t('botGroup.thread.sharedFrom', { name })}
        </span>
        {share.createdAt !== null && (
          <time dateTime={new Date(share.createdAt).toISOString()}>
            {formatBotMessageGroupTime(share.createdAt, locale)}
          </time>
        )}
      </div>
      {share.authorKind === 'bot' ? (
        share.content.trim() && (
          <div className="nara-bg-bot-text" data-selection-quote-author={name || undefined}>
            <RichAnswerHostProvider value={readOnlyHost}>
              <AssistantBody
                text={share.content}
                streaming={false}
                messageKey={messageKey}
                mediaContext={mediaContext}
              />
            </RichAnswerHostProvider>
          </div>
        )
      ) : (
        <HumanMessageText content={share.content} authorName={name} mentionLabels={mentionLabels} />
      )}
      <GroupMessageAttachments
        attachments={share.attachments}
        executorId={executorId}
        hostOnline={hostOnline}
        onOpenLightbox={onOpenLightbox}
        onOpenFile={onOpenFile}
      />
    </div>
  );
}

function taskStateLabel(state: string, t: ReturnType<typeof useI18n>['t']): string {
  switch (state) {
    case 'started':
    case 'running':
      return t('botGroup.task.state.started');
    case 'waiting':
      return t('botGroup.task.state.waiting');
    case 'completed':
      return t('botGroup.task.state.completed');
    case 'failed':
      return t('botGroup.task.state.failed');
    case 'cancelled':
      return t('botGroup.task.state.cancelled');
    case 'timed-out':
      return t('botGroup.task.state.timedOut');
    default:
      return t('botGroup.task.state.idle');
  }
}

export function BotGroupMessageRow({
  group,
  message,
  pending,
  failed = false,
  marker,
  continued,
  mentionLabels,
  selfName,
  executorId,
  hostOnline,
  canExecute,
  canQuote,
  busyAction,
  highlighted,
  onQuote,
  onJumpToMessage,
  onMentionAuthor,
  onContinueRound,
  onStartPlan,
  onDismissPlan,
  onSetPlanAutoContinue,
  onSkipPlanStep,
  onOpenLightbox,
  onOpenFile,
}: {
  group: BotGroupRemoteChatData;
  message: BotGroupMessageView;
  pending?: PendingBotGroupSend;
  failed?: boolean;
  marker?: ReactNode;
  continued: boolean;
  mentionLabels: readonly string[];
  selfName?: string;
  executorId: string | null;
  hostOnline: boolean;
  canExecute: boolean;
  canQuote: boolean;
  busyAction: string | null;
  highlighted: boolean;
  onQuote: (message: BotGroupMessageView) => void;
  onJumpToMessage: (messageId: string) => void;
  onMentionAuthor: (member: BotGroupMemberView) => void;
  onContinueRound: () => void;
  onStartPlan: (planId: string) => void;
  onDismissPlan: (planId: string) => void;
  onSetPlanAutoContinue: (planId: string, next: boolean) => void;
  onSkipPlanStep: (planId: string, position: number, executionId?: string) => void;
  onOpenLightbox: (target: LightboxImageTarget) => void;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const { t, locale } = useI18n();

  if (message.kind === 'round-end') {
    const canContinue = canExecute && group.round.canContinue;
    return (
      <div className="nara-bg-divider" data-bot-group-msg-id={message.id}>
        <span className="nara-bg-divider-line" />
        {canContinue ? (
          <button
            type="button"
            className="nara-bg-btn-quiet nara-bg-btn-xs"
            disabled={busyAction !== null}
            onClick={onContinueRound}
          >
            <Play size={11} />
            <span>{t('botGroup.timeline.continueRound')}</span>
          </button>
        ) : (
          <span className="nara-bg-divider-label">·</span>
        )}
        <span className="nara-bg-divider-line" />
      </div>
    );
  }

  if (message.kind === 'plan-end') {
    return (
      <div className="nara-bg-divider" data-bot-group-msg-id={message.id}>
        <span className="nara-bg-divider-line" />
        <span className="nara-bg-divider-label">{t('botGroup.plan.done')}</span>
        <span className="nara-bg-divider-line" />
      </div>
    );
  }

  if (message.kind === 'notice') {
    if (message.deleted) {
      return (
        <div className="nara-bg-divider" data-bot-group-msg-id={message.id}>
          <span className="nara-bg-divider-line" />
          <span className="nara-bg-divider-label is-notice">{t('botGroup.timeline.deleted')}</span>
          <span className="nara-bg-divider-line" />
        </div>
      );
    }
    const noticeText = botGroupNoticeText(message, group.members, t);
    if (message.capabilityNoticeCode) {
      return (
        <div className="nara-bg-notice is-warn" data-bot-group-msg-id={message.id}>
          <AlertCircle size={14} aria-hidden="true" />
          <span>{noticeText}</span>
        </div>
      );
    }
    if (isBotGroupRuntimeFailureNotice(message)) {
      return (
        <div className="nara-bg-notice is-error" data-bot-group-msg-id={message.id}>
          <AlertCircle size={14} aria-hidden="true" />
          <span>{noticeText}</span>
        </div>
      );
    }
    return (
      <div className="nara-bg-divider" data-bot-group-msg-id={message.id}>
        <span className="nara-bg-divider-line" />
        <span className="nara-bg-divider-label is-notice">{noticeText}</span>
        <span className="nara-bg-divider-line" />
      </div>
    );
  }

  const timeLabel = formatBotTimelineClock(message.createdAt, locale);
  const resolvedQuote = message.quote ? resolveBotGroupQuote(message.quote, group.messages) : null;
  const quotable = canQuote && !failed && isBotGroupMessageQuotable(message);
  const isSelf = message.authorKind === 'user' && message.isSelf !== false;

  const quoteNode =
    resolvedQuote && message.quote ? (
      <button
        type="button"
        className={`nara-bg-quote-block ${resolvedQuote.state === 'deleted' ? 'is-deleted' : ''}`}
        onClick={() => onJumpToMessage(message.quote!.messageId)}
      >
        <span className="nara-bg-quote-author">{resolvedQuote.authorName}</span>
        <span className="nara-bg-quote-preview">
          {resolvedQuote.state === 'deleted'
            ? t('botGroup.timeline.deleted')
            : assistantPlainText(resolvedQuote.excerpt || '') ||
              resolvedQuote.attachmentName ||
              '…'}
        </span>
      </button>
    ) : null;

  const mediaContext = executorId
    ? { executorId, executorOnline: hostOnline, onPreviewFile: onOpenFile }
    : undefined;
  const shareNode = message.threadShare ? (
    <ThreadShareContent
      share={message.threadShare}
      messageKey={`bg:${group.id}:${message.id}`}
      members={group.members}
      mentionLabels={mentionLabels}
      mediaContext={mediaContext}
      executorId={executorId}
      hostOnline={hostOnline}
      onOpenLightbox={onOpenLightbox}
      onOpenFile={onOpenFile}
    />
  ) : null;
  const threadNode = (
    <BotGroupThreadPreview
      message={message}
      members={group.members}
      executorId={executorId}
      hostOnline={hostOnline}
    />
  );

  if (isSelf) {
    return (
      <div
        aria-busy={pending && !pending.acked || undefined}
        className={`nara-bg-msg is-self ${failed ? 'is-failed' : ''} ${pending ? 'is-pending' : ''} ${pending?.acked ? 'is-acked' : ''} ${continued ? 'is-continued' : ''} ${highlighted ? 'is-locate-flash' : ''}`}
        data-bot-group-msg-id={message.id}
      >
        <div className="nara-msg-user-row nara-bg-self-row">
          <div className="nara-bg-self-stack">
            {!continued && <div className="nara-bg-self-meta">{timeLabel}</div>}
            <div className="nara-bg-self-bubble-wrap">
              {marker}
              {quotable && (
                <div className="nara-bg-msg-actions" inert={Boolean(pending)}>
                  <button
                    type="button"
                    className="nara-icon-btn nara-bg-msg-action-btn"
                    onClick={() => onQuote(message)}
                    title={t('botGroup.quote.action')}
                    aria-label={t('botGroup.quote.action')}
                  >
                    <Reply size={13} />
                  </button>
                </div>
              )}
              <div className="nara-msg-user-bubble nara-bg-self-bubble">
                {quoteNode}
                {message.deleted ? (
                  <span className="nara-bg-deleted-text">{t('botGroup.timeline.deleted')}</span>
                ) : (
                  shareNode ?? <>
                    {message.title && <h3 className="nara-bg-topic-title">{message.title}</h3>}
                    <HumanMessageText
                      content={message.content}
                      authorName={message.authorName || selfName}
                      mentionLabels={mentionLabels}
                    />
                    <GroupMessageAttachments
                      attachments={message.attachments}
                      executorId={executorId}
                      hostOnline={hostOnline}
                      onOpenLightbox={onOpenLightbox}
                      onOpenFile={onOpenFile}
                    />
                  </>
                )}
              </div>
            </div>
            {threadNode}
          </div>
        </div>
      </div>
    );
  }

  const authorMember = groupAuthor(group.members, message).member ?? null;
  const displayName =
    (authorMember && chatGroupHumanDisplayName(authorMember)) ||
    message.authorName ||
    t('botGroup.role.buddy');
  const plan: BotGroupPlanView | null =
    message.kind === 'plan' && message.planId
      ? (group.plans.find((p) => p.id === message.planId) ?? null)
      : null;
  const hasHumans = group.members.some((m) => m.actorKind === 'human');

  return (
    <div
      className={`nara-bg-msg is-other ${continued ? 'is-continued' : ''} ${highlighted ? 'is-locate-flash' : ''}`}
      data-bot-group-msg-id={message.id}
    >
      <div className="nara-bg-avatar-gutter">
        {!continued && (
          <button
            type="button"
            className="nara-bg-avatar-btn"
            disabled={!authorMember || !canExecute}
            onClick={() => {
              if (authorMember && canExecute) onMentionAuthor(authorMember);
            }}
            title={authorMember && canExecute ? `@${displayName}` : displayName}
          >
            <BotIdentityAvatar
              identity={{
                name: displayName,
                avatar: authorMember?.avatar,
                avatarUrl: authorMember?.avatarUrl,
                avatarColor: authorMember?.avatarColor,
                executorId: authorMember?.homeDeviceId || executorId,
                executorOnline: hostOnline,
              }}
              size={28}
            />
          </button>
        )}
      </div>
      <div className="nara-bg-other-col">
        {!continued && (
          <div className="nara-bg-author-head">
            <button
              type="button"
              className="nara-bg-author-name"
              disabled={!authorMember || !canExecute}
              onClick={() => {
                if (authorMember && canExecute) onMentionAuthor(authorMember);
              }}
            >
              {displayName}
            </button>
            {message.authorKind === 'bot' && hasHumans && (
              <span className="nara-bg-member-badge">
                {group.organizerBotId === message.authorBotId
                  ? t('botGroup.role.organizer')
                  : t('botGroup.role.buddy')}
              </span>
            )}
            {authorMember?.external && (
              <span className="nara-bg-ext-badge">{t('botGroup.external')}</span>
            )}
            <span className="nara-bg-msg-time">{timeLabel}</span>
            {quotable && (
              <div className="nara-bg-msg-actions">
                <button
                  type="button"
                  className="nara-icon-btn nara-bg-msg-action-btn"
                  onClick={() => onQuote(message)}
                  title={t('botGroup.quote.action')}
                  aria-label={t('botGroup.quote.action')}
                >
                  <Reply size={13} />
                </button>
              </div>
            )}
          </div>
        )}
        <div className="nara-bg-other-body-wrap">
          {continued && quotable && (
            <div className="nara-bg-msg-actions is-continued-actions">
              <button
                type="button"
                className="nara-icon-btn nara-bg-msg-action-btn"
                onClick={() => onQuote(message)}
                title={t('botGroup.quote.action')}
                aria-label={t('botGroup.quote.action')}
              >
                <Reply size={13} />
              </button>
            </div>
          )}
          {quoteNode}
          {message.deleted ? (
            <div className="nara-bg-deleted-text">{t('botGroup.timeline.deleted')}</div>
          ) : plan ? (
            <BotGroupPlanCard
              plan={plan}
              members={group.members}
              executorId={executorId}
              hostOnline={hostOnline}
              canExecute={canExecute}
              busyAction={busyAction}
              onStart={onStartPlan}
              onDismiss={onDismissPlan}
              onSetAutoContinue={onSetPlanAutoContinue}
              onSkipStep={onSkipPlanStep}
            />
          ) : shareNode ? (
            <div className="nara-bg-other-bubble">{shareNode}</div>
          ) : message.authorKind === 'bot' ? (
            <div className="nara-bg-bot-content">
              {message.title && <h3 className="nara-bg-topic-title">{message.title}</h3>}
              {message.content.trim() && (
                <div
                  className="nara-bg-bot-text"
                  data-selection-quote-author={displayName}
                >
                  <AssistantBody
                    text={message.content}
                    streaming={false}
                    messageKey={`bg:${group.id}:${message.id}`}
                    mediaContext={mediaContext}
                  />
                </div>
              )}
              {message.task && (
                <div className="nara-bg-task-card">
                  <div className="nara-bg-task-head">
                    <ListTodo size={14} aria-hidden="true" />
                    <span className="nara-bg-task-title">
                      {message.task.title || t('botGroup.task.label')}
                    </span>
                    <span className={`nara-bg-task-state is-${message.task.state}`}>
                      {message.task.state === 'started' && (
                        <span className="nara-bg-live-dot" aria-hidden="true" />
                      )}
                      <span>{taskStateLabel(message.task.state, t)}</span>
                    </span>
                  </div>
                  {message.task.summary && (
                    <div className="nara-bg-task-summary">{message.task.summary}</div>
                  )}
                </div>
              )}
              {message.liveTasks && message.liveTasks.length > 0 && (
                <div className="nara-bg-live-tasks">
                  {message.liveTasks.map((lt) => (
                    <div key={lt.taskId} className="nara-bg-task-card">
                      <div className="nara-bg-task-head">
                        <ListTodo size={14} aria-hidden="true" />
                        <span className="nara-bg-task-title">
                          {lt.title || t('botGroup.task.label')}
                        </span>
                        <span className={`nara-bg-task-state is-${lt.state}`}>
                          {lt.state === 'running' && (
                            <span className="nara-bg-live-dot" aria-hidden="true" />
                          )}
                          <span>{taskStateLabel(lt.state, t)}</span>
                        </span>
                      </div>
                      {lt.summary && <div className="nara-bg-task-summary">{lt.summary}</div>}
                      {lt.prUrl && (
                        <a
                          href={lt.prUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="nara-bg-task-pr"
                        >
                          <span>PR</span>
                          <ExternalLink size={11} />
                        </a>
                      )}
                    </div>
                  ))}
                </div>
              )}
              <GroupMessageAttachments
                attachments={message.attachments}
                executorId={executorId}
                hostOnline={hostOnline}
                onOpenLightbox={onOpenLightbox}
                onOpenFile={onOpenFile}
              />
            </div>
          ) : (
            <div className="nara-bg-other-bubble">
              {message.title && <h3 className="nara-bg-topic-title">{message.title}</h3>}
              <HumanMessageText
                content={message.content}
                authorName={displayName}
                mentionLabels={mentionLabels}
              />
              <GroupMessageAttachments
                attachments={message.attachments}
                executorId={executorId}
                hostOnline={hostOnline}
                onOpenLightbox={onOpenLightbox}
                onOpenFile={onOpenFile}
              />
            </div>
          )}
          {threadNode}
        </div>
      </div>
    </div>
  );
}
