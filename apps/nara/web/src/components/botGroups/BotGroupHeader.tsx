import { useMemo, useRef, useState, type ReactNode } from 'react';
import { Users } from 'lucide-react';
import type {
  BotGroupMemberView,
  BotGroupRemoteChatData,
} from '@cindy/maker-shared/botGroupChat';
import {
  canMentionBotGroupMember,
  chatGroupHumanDisplayName,
  sortBotGroupMembers,
} from '@cindy/maker-shared/botGroupPresentation';
import { useI18n } from '../../i18n';
import { BotIdentityAvatar } from '../BuddyAvatar';
import { useDismissableLayer } from '../useDismissableLayer';
import { BotGroupAvatar } from './BotGroupAvatar';

function memberDisplayName(member: BotGroupMemberView): string {
  return member.displayName?.trim() || chatGroupHumanDisplayName(member) || member.name;
}

export function BotGroupHeader({
  group,
  fallbackTitle,
  fallbackMembers,
  fallbackPictureUrl,
  fallbackExternal,
  executorId,
  hostOnline,
  canMention,
  isMobile,
  leadingControl,
  onMentionMember,
}: {
  group: BotGroupRemoteChatData | null;
  fallbackTitle: string;
  fallbackMembers: readonly BotGroupMemberView[];
  fallbackPictureUrl: string | null;
  fallbackExternal: boolean;
  executorId: string | null;
  hostOnline: boolean;
  canMention: boolean;
  isMobile: boolean;
  leadingControl?: ReactNode;
  onMentionMember?: (member: BotGroupMemberView) => void;
}) {
  const { t, tp } = useI18n();
  const [membersOpen, setMembersOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useDismissableLayer({
    enabled: membersOpen,
    refs: [triggerRef, popoverRef],
    onDismiss: () => setMembersOpen(false),
  });

  const title = group?.name || fallbackTitle;
  const members = group?.members ?? fallbackMembers;
  const pictureUrl = group?.avatarUrl ?? fallbackPictureUrl;
  const isExternal = group?.external === true || fallbackExternal;

  const sortedMembers = useMemo(
    () => (group ? sortBotGroupMembers(group.members) : [...members]),
    [group, members],
  );

  const activeSpeakers = useMemo(() => {
    if (!group || group.archived || group.dissolvedAt) return [];
    const byId = new Map(group.members.map((m) => [m.botId, memberDisplayName(m)]));
    return group.round.speakers.map((speaker) => byId.get(speaker.botId) ?? speaker.botId);
  }, [group]);

  const memberCountLabel = tp(
    members.length,
    'botGroup.members.countOne',
    'botGroup.members.countOther',
  );
  const statusLabel =
    activeSpeakers.length > 0
      ? t('botGroup.status.replying', { names: activeSpeakers.join(', ') })
      : memberCountLabel;
  const isLive = activeSpeakers.length > 0;

  const popoverNode = membersOpen ? (
    <div
      ref={popoverRef}
      className="nara-bg-members-popover"
      role="dialog"
      aria-label={t('botGroup.members.title')}
    >
      <div className="nara-bg-members-popover-head">
        <span>{t('botGroup.members.title')}</span>
        <span className="nara-bg-members-popover-count">{sortedMembers.length}</span>
      </div>
      <div className="nara-bg-members-list">
        {sortedMembers.map((member) => {
          const name = memberDisplayName(member);
          const mentionable =
            canMention &&
            Boolean(onMentionMember) &&
            (group
              ? canMentionBotGroupMember(member, {
                  assistantEnabled: group.assistantEnabled !== false,
                  direct: group.conversationKind === 'direct',
                })
              : member.status === 'active');
          const badges: Array<{ label: string; tone?: 'accent' | 'muted' | 'external' }> = [];
          if (member.assistant) {
            badges.push({ label: t('botGroup.role.assistant'), tone: 'accent' });
          } else if (member.actorKind === 'bot') {
            badges.push({
              label:
                group?.organizerBotId === member.botId
                  ? t('botGroup.role.organizer')
                  : t('botGroup.role.buddy'),
            });
          } else if (member.role === 'owner') {
            badges.push({ label: t('botGroup.role.creator') });
          } else if (member.role === 'admin') {
            badges.push({ label: t('botGroup.role.admin') });
          }
          if (member.external) {
            badges.push({ label: t('botGroup.external'), tone: 'external' });
          }
          if (member.status === 'paused') {
            badges.push({ label: t('botGroup.memberStatus.paused'), tone: 'muted' });
          } else if (member.status !== 'active') {
            badges.push({ label: t('botGroup.memberStatus.unavailable'), tone: 'muted' });
          }
          return (
            <button
              key={member.actorId || member.botId}
              type="button"
              className={`nara-bg-member-row ${mentionable ? 'is-clickable' : ''}`}
              disabled={!mentionable}
              onClick={() => {
                if (!mentionable) return;
                onMentionMember?.(member);
                setMembersOpen(false);
              }}
              title={mentionable ? `@${name}` : name}
            >
              <BotIdentityAvatar
                identity={{
                  name,
                  avatar: member.avatar,
                  avatarUrl: member.avatarUrl,
                  avatarColor: member.avatarColor,
                  executorId: member.homeDeviceId || executorId,
                  executorOnline: hostOnline,
                }}
                size={26}
              />
              <span className="nara-bg-member-name">{name}</span>
              {badges.length > 0 && (
                <span className="nara-bg-member-badges">
                  {badges.map((badge, idx) => (
                    <span
                      key={idx}
                      className={`nara-bg-member-badge ${badge.tone ? `is-${badge.tone}` : ''}`}
                    >
                      {badge.label}
                    </span>
                  ))}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  ) : null;

  if (isMobile) {
    return (
      <header className="nara-mobile-topbar nara-bg-mobile-header">
        <div className="nara-bg-mobile-left">
          {leadingControl}
          <BotGroupAvatar
            members={members}
            groupName={title}
            pictureUrl={pictureUrl}
            executorId={executorId}
            executorOnline={hostOnline}
            size={28}
          />
          <div className="nara-bg-mobile-meta">
            <div className="nara-bg-header-title-line">
              <h1 className="nara-bg-header-title">{title}</h1>
              {isExternal && <span className="nara-bg-ext-badge">{t('botGroup.external')}</span>}
            </div>
            <div className={`nara-bg-header-status ${isLive ? 'is-live' : ''}`}>
              {isLive && <span className="nara-bg-live-dot" aria-hidden="true" />}
              <span>{statusLabel}</span>
            </div>
          </div>
        </div>
        <div className="nara-bg-header-actions">
          <button
            ref={triggerRef}
            type="button"
            className={`nara-mobile-icon-btn ${membersOpen ? 'active' : ''}`}
            onClick={() => setMembersOpen((open) => !open)}
            aria-expanded={membersOpen}
            aria-label={t('botGroup.members.title')}
            title={t('botGroup.members.title')}
          >
            <Users size={16} />
          </button>
          {popoverNode}
        </div>
      </header>
    );
  }

  return (
    <header className="nara-tabbar nara-bg-header">
      <div className="nara-bg-header-left">
        {leadingControl && (
          <>
            {leadingControl}
            <span className="nara-tabbar-sep" aria-hidden="true" />
          </>
        )}
        <BotGroupAvatar
          members={members}
          groupName={title}
          pictureUrl={pictureUrl}
          executorId={executorId}
          executorOnline={hostOnline}
          size={26}
        />
        <div className="nara-bg-header-title-line">
          <h1 className="nara-bg-header-title">{title}</h1>
          {isExternal && <span className="nara-bg-ext-badge">{t('botGroup.external')}</span>}
        </div>
        <span className="nara-bg-header-dot" aria-hidden="true">
          ·
        </span>
        <span className={`nara-bg-header-status ${isLive ? 'is-live' : ''}`}>
          {isLive && <span className="nara-bg-live-dot" aria-hidden="true" />}
          <span>{statusLabel}</span>
        </span>
      </div>
      <div className="nara-bg-header-actions">
        <button
          ref={triggerRef}
          type="button"
          className={`nara-icon-btn nara-bg-members-trigger ${membersOpen ? 'active' : ''}`}
          onClick={() => setMembersOpen((open) => !open)}
          aria-expanded={membersOpen}
          aria-label={t('botGroup.members.title')}
          title={t('botGroup.members.title')}
        >
          <Users size={15} />
          <span className="nara-bg-members-trigger-count">{members.length}</span>
        </button>
        {popoverNode}
      </div>
    </header>
  );
}
