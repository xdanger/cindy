import type { BuddyProfile } from '../types';

function isImageAvatar(avatar: string | null): boolean {
  if (!avatar) return false;
  return /^(https?:\/\/|data:image\/|\/)/i.test(avatar);
}

export function BuddyAvatar({
  buddy,
  size = 32,
}: {
  buddy: BuddyProfile;
  size?: number;
}) {
  const initials = buddy.name.trim().slice(0, 2).toUpperCase() || 'B';
  const style = buddy.avatarColor
    ? { width: size, height: size, background: buddy.avatarColor, color: '#ffffff' }
    : { width: size, height: size };

  if (isImageAvatar(buddy.avatar)) {
    return (
      <img
        src={buddy.avatar!}
        alt={buddy.name}
        className="nara-buddy-avatar-img"
        style={{ width: size, height: size }}
      />
    );
  }

  const looksLikeEmoji =
    buddy.avatar && buddy.avatar.length <= 4 && !/^[a-zA-Z0-9_-]+$/.test(buddy.avatar);

  return (
    <span className="nara-buddy-avatar-fallback" style={style}>
      {looksLikeEmoji ? buddy.avatar : initials}
    </span>
  );
}
