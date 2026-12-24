import { useId, type CSSProperties } from 'react';
import { Users } from 'lucide-react';
import type { BotGroupMemberView } from '@cindy/maker-shared/botGroupChat';
import { chatGroupHumanDisplayName } from '@cindy/maker-shared/botGroupPresentation';
import { BotIdentityAvatar } from '../BuddyAvatar';

export interface BotGroupAvatarProps {
  members: readonly BotGroupMemberView[];
  groupName?: string;
  pictureUrl?: string | null;
  executorId?: string | null;
  executorOnline?: boolean;
  size?: number;
  className?: string;
}

function memberToIdentity(
  member: BotGroupMemberView,
  executorId?: string | null,
  executorOnline?: boolean,
) {
  return {
    name: chatGroupHumanDisplayName(member),
    avatar: member.avatar,
    avatarUrl: member.avatarUrl,
    avatarColor: member.avatarColor,
    executorId: member.homeDeviceId || executorId || null,
    executorOnline,
  };
}

interface CutoutHole {
  cx: number;
  cy: number;
  r: number;
}

function AvatarCutoutSvg({ id, holes }: { id: string; holes: readonly CutoutHole[] }) {
  return (
    <svg className="nara-bg-avatar-mask-svg" aria-hidden="true" width={0} height={0}>
      <defs>
        <mask id={id} maskUnits="objectBoundingBox" maskContentUnits="objectBoundingBox">
          <rect x={0} y={0} width={1} height={1} fill="white" />
          {holes.map((hole, idx) => (
            <circle key={idx} cx={hole.cx} cy={hole.cy} r={hole.r} fill="black" />
          ))}
        </mask>
      </defs>
    </svg>
  );
}

export function BotGroupAvatar({
  members,
  groupName = '',
  pictureUrl = null,
  executorId = null,
  executorOnline = true,
  size = 30,
  className,
}: BotGroupAvatarProps) {
  const rawId = useId();
  const baseMaskId = `nara-bg-mask-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  if (pictureUrl) {
    return (
      <BotIdentityAvatar
        identity={{
          name: groupName || 'G',
          avatarUrl: pictureUrl,
          executorId,
          executorOnline,
        }}
        size={size}
        className={className}
      />
    );
  }

  if (members.length === 0) {
    return (
      <span
        className={`nara-bg-avatar-fallback${className ? ` ${className}` : ''}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <Users size={Math.max(12, Math.round(size * 0.5))} strokeWidth={1.85} />
      </span>
    );
  }

  if (members.length === 1) {
    return (
      <BotIdentityAvatar
        identity={memberToIdentity(members[0]!, executorId, executorOnline)}
        size={size}
        className={className}
      />
    );
  }

  if (members.length === 2) {
    const itemSize = Math.max(12, Math.round(size * 0.66));
    const offset = size - itemSize;
    const frontCenterRel = (offset + itemSize / 2) / itemSize;
    const holeRadius = (itemSize + 3) / (2 * itemSize);
    const maskId = `${baseMaskId}-duo`;
    const maskedStyle: CSSProperties = {
      width: itemSize,
      height: itemSize,
      top: 0,
      left: 0,
      maskImage: `url(#${maskId})`,
      WebkitMaskImage: `url(#${maskId})`,
    };
    return (
      <span
        className={`nara-bg-avatar-cluster is-duo${className ? ` ${className}` : ''}`}
        style={{ width: size, height: size }}
        aria-hidden="true"
      >
        <AvatarCutoutSvg
          id={maskId}
          holes={[{ cx: frontCenterRel, cy: frontCenterRel, r: holeRadius }]}
        />
        <span className="nara-bg-avatar-slot" style={maskedStyle}>
          <BotIdentityAvatar
            identity={memberToIdentity(members[1]!, executorId, executorOnline)}
            size={itemSize}
          />
        </span>
        <span
          className="nara-bg-avatar-slot"
          style={{ width: itemSize, height: itemSize, right: 0, bottom: 0 }}
        >
          <BotIdentityAvatar
            identity={memberToIdentity(members[0]!, executorId, executorOnline)}
            size={itemSize}
          />
        </span>
      </span>
    );
  }

  const visible = members.slice(0, 5).reverse();
  const count = visible.length;
  const diameterPct = count === 3 ? 60 : count === 4 ? 55 : 50;
  const itemSize = Math.max(10, Math.round((size * diameterPct) / 100));
  const ringRadius = (size - itemSize) / 2;
  const coords = visible.map((_, index) => {
    const angle = (-3 * Math.PI) / 4 + (index * 2 * Math.PI) / count;
    const cx = size / 2 + Math.cos(angle) * ringRadius;
    const cy = size / 2 + Math.sin(angle) * ringRadius;
    return { left: cx - itemSize / 2, top: cy - itemSize / 2, cx, cy };
  });

  return (
    <span
      className={`nara-bg-avatar-cluster is-ring${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {visible.map((member, index) => {
        const pos = coords[index]!;
        const frontNeighbors = coords.slice(index + 1);
        const holes: CutoutHole[] = frontNeighbors.map((front) => ({
          cx: (front.cx - pos.left) / itemSize,
          cy: (front.cy - pos.top) / itemSize,
          r: (itemSize + 2.5) / (2 * itemSize),
        }));
        const maskId = holes.length > 0 ? `${baseMaskId}-${index}` : null;
        const slotStyle: CSSProperties = {
          width: itemSize,
          height: itemSize,
          left: pos.left,
          top: pos.top,
          ...(maskId
            ? {
                maskImage: `url(#${maskId})`,
                WebkitMaskImage: `url(#${maskId})`,
              }
            : {}),
        };
        return (
          <span key={`${member.botId}:${index}`} className="nara-bg-avatar-slot" style={slotStyle}>
            {maskId && <AvatarCutoutSvg id={maskId} holes={holes} />}
            <BotIdentityAvatar
              identity={memberToIdentity(member, executorId, executorOnline)}
              size={itemSize}
            />
          </span>
        );
      })}
    </span>
  );
}
