import { useEffect, useRef, useState } from 'react';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import { BotIdentityAvatar } from '../BuddyAvatar';

const EAGER_AVATAR_ROWS = 16;

export function BotGroupListAvatar({
  member,
  index,
  executorId,
  hostOnline,
  size,
}: {
  member: BotGroupMemberView;
  index: number;
  executorId: string | null;
  hostOnline: boolean;
  size: number;
}) {
  const ref = useRef<HTMLSpanElement | null>(null);
  const [seen, setSeen] = useState(
    () => index < EAGER_AVATAR_ROWS || typeof IntersectionObserver === 'undefined',
  );

  useEffect(() => {
    if (seen || !ref.current) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [seen]);

  return (
    <span ref={ref} className="nara-bg-list-avatar">
      <BotIdentityAvatar
        identity={{
          name: chatGroupHumanDisplayName(member),
          ...(seen ? { avatar: member.avatar, avatarUrl: member.avatarUrl } : {}),
          avatarColor: member.avatarColor,
          executorId: member.homeDeviceId || executorId,
          executorOnline: hostOnline,
        }}
        size={size}
      />
    </span>
  );
}

export function BotGroupListName({ member }: { member: BotGroupMemberView }) {
  const nickname = member.nickname?.trim();
  const fullName = member.displayName?.trim();
  return (
    <>
      {chatGroupHumanDisplayName(member)}
      {nickname && fullName && fullName !== nickname && (
        <span className="nara-bg-member-full-name">{fullName}</span>
      )}
    </>
  );
}
