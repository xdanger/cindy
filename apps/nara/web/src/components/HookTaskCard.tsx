import { useState, type ReactNode } from 'react';
import {
  ChevronRight,
  Hash,
  MessageCircle,
  MessageSquare,
  Send,
  Smartphone,
  Sparkles,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { TranscriptHookSource } from '../transcript/userOrigins';
import { UserMessageMarkdown } from './MarkdownProse';

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  slack: 'Slack',
  telegram: 'Telegram',
  x: 'X',
  twitter: 'X',
  feishu: 'Feishu',
  lark: 'Lark',
  discord: 'Discord',
  wechat: 'WeChat',
  wecom: 'WeCom',
  dingtalk: 'DingTalk',
  imessage: 'iMessage',
};

function platformIcon(im: string): ReactNode {
  switch (im.toLowerCase()) {
    case 'slack':
    case 'discord':
      return <Hash size={12} strokeWidth={1.9} aria-hidden="true" />;
    case 'telegram':
      return <Send size={12} strokeWidth={1.9} aria-hidden="true" />;
    case 'imessage':
      return <Smartphone size={12} strokeWidth={1.9} aria-hidden="true" />;
    case 'wechat':
    case 'wecom':
    case 'feishu':
    case 'lark':
    case 'dingtalk':
      return <MessageCircle size={12} strokeWidth={1.9} aria-hidden="true" />;
    case 'x':
    case 'twitter':
      return <Sparkles size={12} strokeWidth={1.9} aria-hidden="true" />;
    default:
      return <MessageSquare size={12} strokeWidth={1.9} aria-hidden="true" />;
  }
}

function platformDisplayName(source: TranscriptHookSource): string {
  const key = source.im.toLowerCase();
  if (source.channelName) return source.channelName;
  return PLATFORM_LABELS[key] ?? source.im.toUpperCase();
}

export function HookTaskCard({
  itemKey,
  clientId,
  source,
  text,
  fallbackNotice,
  attachments,
  actionBar,
}: {
  itemKey: string;
  clientId?: string;
  source: TranscriptHookSource;
  text: string;
  fallbackNotice?: ReactNode;
  attachments?: ReactNode;
  actionBar?: ReactNode;
}) {
  const { t } = useI18n();
  const [contextExpanded, setContextExpanded] = useState(false);

  const platform = platformDisplayName(source);
  const displayText = source.userText?.trim() || text.trim();
  const originParts: string[] = [platform];
  if (source.chatKind === 'group' && source.chatName) {
    originParts.push(source.chatName);
  } else if (source.chatKind === 'dm') {
    originParts.push(t('hookCard.directMessage'));
  }
  if (source.senderName) {
    originParts.push(source.senderName);
  }
  const heading = originParts.join(' · ');

  const contextSections: Array<{ label: string; content: string }> = [];
  if (source.replyContext) {
    contextSections.push({
      label: source.replyMessageCount
        ? t('hookCard.replyContextCount', { count: source.replyMessageCount })
        : t('hookCard.replyContext'),
      content: source.replyContext,
    });
  }
  if (source.groupContext) {
    contextSections.push({
      label: source.groupMessageCount
        ? t('hookCard.groupContextCount', { count: source.groupMessageCount })
        : t('hookCard.groupContext'),
      content: source.groupContext,
    });
  }
  if (source.threadContext) {
    contextSections.push({
      label: t('hookCard.threadContext'),
      content: source.threadContext,
    });
  }
  const hasContext = contextSections.length > 0;

  return (
    <div
      className="nara-hook-row"
      data-transcript-key={itemKey}
      data-message-client-id={clientId}
      data-message-origin="hook"
      data-hook-im={source.im}
    >
      {fallbackNotice}
      <div className="nara-hook-card">
        <div className="nara-hook-head">
          {hasContext ? (
            <button
              type="button"
              className="nara-hook-toggle"
              aria-expanded={contextExpanded}
              title={heading}
              onClick={() => setContextExpanded((v) => !v)}
            >
              <span className="nara-hook-icon">{platformIcon(source.im)}</span>
              <span className="nara-hook-title">{heading}</span>
              <span className="nara-hook-ctx-pill">{t('hookCard.contextLabel')}</span>
              <ChevronRight
                size={12}
                className={`nara-syscard-chevron ${contextExpanded ? 'is-open' : ''}`}
                aria-hidden="true"
              />
            </button>
          ) : (
            <div className="nara-hook-static-head" title={heading}>
              <span className="nara-hook-icon">{platformIcon(source.im)}</span>
              <span className="nara-hook-title">{heading}</span>
            </div>
          )}
        </div>
        {hasContext && contextExpanded && (
          <div className="nara-hook-context">
            {contextSections.map((section) => (
              <div key={section.label} className="nara-hook-context-section">
                <div className="nara-hook-context-label">{section.label}</div>
                <pre className="nara-syscard-pre">{section.content}</pre>
              </div>
            ))}
          </div>
        )}
        {attachments && <div className="nara-hook-attachments">{attachments}</div>}
        {displayText && (
          <div className="nara-hook-body nara-msg-user-text">
            <UserMessageMarkdown text={displayText} />
          </div>
        )}
      </div>
      {actionBar}
    </div>
  );
}
