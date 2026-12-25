import { useEffect, useRef, useState } from 'react';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import { BotIdentityAvatar } from '../BuddyAvatar';

const EAGER_AVATAR_ROWS = 16;

type VisibilityCallback = () => void;

let sharedObserver: IntersectionObserver | null = null;
let sharedObserverCtor: typeof IntersectionObserver | null = null;
const observedTargets = new Map<Element, VisibilityCallback>();

function getSharedObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') return null;
  if (sharedObserver && sharedObserverCtor === IntersectionObserver) return sharedObserver;
  sharedObserver?.disconnect();
  sharedObserverCtor = IntersectionObserver;
  sharedObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const onVisible = observedTargets.get(entry.target);
      if (!onVisible) continue;
      observedTargets.delete(entry.target);
      sharedObserver?.unobserve(entry.target);
      onVisible();
    }
    if (observedTargets.size === 0 && sharedObserver) {
      sharedObserver.disconnect();
      sharedObserver = null;
      sharedObserverCtor = null;
    }
  });
  return sharedObserver;
}

function observeAvatarTarget(el: Element, onVisible: VisibilityCallback): () => void {
  const observer = getSharedObserver();
  if (!observer) {
    onVisible();
    return () => undefined;
  }
  observedTargets.set(el, onVisible);
  observer.observe(el);
  return () => {
    if (observedTargets.get(el) === onVisible) {
      observedTargets.delete(el);
      observer.unobserve(el);
      if (observedTargets.size === 0 && sharedObserver === observer) {
        observer.disconnect();
        sharedObserver = null;
        sharedObserverCtor = null;
      }
    }
  };
}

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
  const visible = seen || index < EAGER_AVATAR_ROWS || typeof IntersectionObserver === 'undefined';

  useEffect(() => {
    if (visible || !ref.current) return undefined;
    return observeAvatarTarget(ref.current, () => setSeen(true));
  }, [visible]);

  return (
    <span ref={ref} className="nara-bg-list-avatar">
      <BotIdentityAvatar
        identity={{
          name: chatGroupHumanDisplayName(member),
          ...(visible ? { avatar: member.avatar, avatarUrl: member.avatarUrl } : {}),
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
