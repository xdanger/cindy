import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import cindyPresetAvatar from '../assets/bot-presets/cindy.webp';
import dashPresetAvatar from '../assets/bot-presets/dash.webp';
import liziPresetAvatar from '../assets/bot-presets/lizi.webp';
import { api } from '../api';
import { useExecutorPresence } from '../executorPresence';
import {
  buildRemoteThumbCacheKey,
  isTransientAgentNetMediaError,
  remoteMediaCache,
} from '../net/browserMedia';
import type { BuddyProfile } from '../types';

export const BOT_AVATAR_PRESETS = [
  { id: 'cindy', value: 'cindy://avatar/preset/cindy', src: cindyPresetAvatar },
  { id: 'dash', value: 'cindy://avatar/preset/dash', src: dashPresetAvatar },
  { id: 'lizi', value: 'cindy://avatar/preset/lizi', src: liziPresetAvatar },
] as const;

const PRESET_AVATARS: Readonly<Record<string, string>> = Object.fromEntries(
  BOT_AVATAR_PRESETS.map((preset) => [preset.value, preset.src]),
);

export const BOT_AVATAR_HUES = [
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
  'graphite',
] as const;

export type BotAvatarHue = (typeof BOT_AVATAR_HUES)[number];

const MANAGED_BLOB_AVATAR_RE = /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.(?:png|jpe?g|webp)$/;
const DIRECT_IMAGE_AVATAR_RE = /^(?:https?:\/\/|data:image\/|\/)/i;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const TRANSIENT_RETRY_DELAY_MS = 3_000;

function hashHueSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function resolveHue(value: string | null): BotAvatarHue | null {
  const candidate = value?.trim().toLowerCase() ?? '';
  if (!candidate) return null;
  if ((BOT_AVATAR_HUES as readonly string[]).includes(candidate)) {
    return candidate as BotAvatarHue;
  }
  return BOT_AVATAR_HUES[hashHueSeed(candidate) % BOT_AVATAR_HUES.length]!;
}

function isSingleEmojiGrapheme(value: string): boolean {
  if (!value || /[\u0000-\u001f\u007f]/.test(value) || /^[a-zA-Z0-9_-]+$/.test(value)) {
    return false;
  }
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const iterator = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      .segment(value)
      [Symbol.iterator]();
    return !iterator.next().done && iterator.next().done === true;
  }
  return value.length <= 4;
}

export function resolveBuddyInitial(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return 'B';
  const first =
    typeof Intl !== 'undefined' && 'Segmenter' in Intl
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
          .segment(trimmed)
          [Symbol.iterator]()
          .next().value?.segment
      : trimmed[Symbol.iterator]().next().value;
  return (first ?? 'B').toUpperCase();
}

function useManagedBuddyAvatar(
  executorId: string,
  managedUrl: string | null,
  executorOnline: boolean,
): { url: string | null; pending: boolean; invalidate: () => void } {
  const cacheKey = managedUrl && executorId ? buildRemoteThumbCacheKey(executorId, managedUrl) : null;
  const leaseRef = useRef<{ key: string; url: string; release?: () => void } | null>(null);
  const retriedKeyRef = useRef<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [state, setState] = useState<{ key: string; url: string | null; pending: boolean } | null>(
    null,
  );

  const releaseLease = useCallback(() => {
    const active = leaseRef.current;
    if (!active) return;
    leaseRef.current = null;
    active.release?.();
  }, []);

  const invalidate = useCallback(() => {
    const active = leaseRef.current;
    releaseLease();
    if (active && remoteMediaCache.get(active.key)?.url === active.url) {
      remoteMediaCache.delete(active.key);
    }
    if (cacheKey) {
      setState({ key: cacheKey, url: null, pending: false });
    }
  }, [cacheKey, releaseLease]);

  useEffect(() => releaseLease, [releaseLease]);

  useEffect(() => {
    if (!cacheKey || !managedUrl) {
      releaseLease();
      return undefined;
    }
    if (leaseRef.current?.key === cacheKey) {
      setState((prev) =>
        prev?.key === cacheKey && prev.url === leaseRef.current!.url && !prev.pending
          ? prev
          : { key: cacheKey, url: leaseRef.current!.url, pending: false },
      );
      return undefined;
    }
    releaseLease();
    const cached = remoteMediaCache.acquire(cacheKey);
    if (cached) {
      leaseRef.current = { key: cacheKey, url: cached.entry.url, release: cached.release };
      setState({ key: cacheKey, url: cached.entry.url, pending: false });
      return undefined;
    }
    if (!executorOnline) {
      setState({ key: cacheKey, url: null, pending: false });
      return undefined;
    }

    let active = true;
    let retryTimer: number | undefined;
    const controller = new AbortController();
    setState({ key: cacheKey, url: null, pending: true });

    void api
      .fetchRemoteMedia(executorId, managedUrl, { thumbnail: true, signal: controller.signal })
      .then((res) => {
        if (!active) {
          res.revoke?.();
          return;
        }
        releaseLease();
        leaseRef.current = { key: cacheKey, url: res.url, release: res.revoke };
        setState({ key: cacheKey, url: res.url, pending: false });
      })
      .catch((error: unknown) => {
        if (!active || controller.signal.aborted) return;
        setState({ key: cacheKey, url: null, pending: false });
        if (isTransientAgentNetMediaError(error) && retriedKeyRef.current !== cacheKey) {
          retriedKeyRef.current = cacheKey;
          retryTimer = window.setTimeout(() => {
            if (active) setRetryNonce((count) => count + 1);
          }, TRANSIENT_RETRY_DELAY_MS);
        }
      });

    return () => {
      active = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      controller.abort();
    };
  }, [cacheKey, executorId, managedUrl, executorOnline, retryNonce, releaseLease]);

  const matching = cacheKey && state?.key === cacheKey ? state : null;
  return {
    url: matching?.url ?? null,
    pending: Boolean(cacheKey && executorOnline && (matching ? matching.pending : true)),
    invalidate,
  };
}

export function selectStackedBuddies(
  buddies: readonly BuddyProfile[],
  activeBuddyId: string | null = null,
  maxVisible = 3,
): BuddyProfile[] {
  if (buddies.length <= 1) return [...buddies];
  const ordered: BuddyProfile[] = [];
  if (activeBuddyId) {
    const active = buddies.find((b) => b.id === activeBuddyId);
    if (active) ordered.push(active);
  }
  for (const buddy of buddies) {
    if (ordered.length >= maxVisible) break;
    if (ordered.some((entry) => entry.id === buddy.id)) continue;
    ordered.push(buddy);
  }
  return ordered;
}

export function BuddyAvatarStack({
  buddies,
  activeBuddyId = null,
  size = 32,
}: {
  buddies: readonly BuddyProfile[];
  activeBuddyId?: string | null;
  size?: number;
}) {
  const visible = selectStackedBuddies(buddies, activeBuddyId, 3);
  if (visible.length === 0) return null;
  if (visible.length === 1) {
    return <BuddyAvatar buddy={visible[0]!} size={size} />;
  }
  const count = visible.length === 2 ? 2 : 3;
  const frontSize = Math.max(12, Math.round(size * (count === 2 ? 0.68 : 0.62)));
  const backSize = Math.max(11, Math.round(size * (count === 2 ? 0.62 : 0.56)));
  const stackStyle: CSSProperties = { width: size, height: size };

  return (
    <span
      className={`nara-buddy-stack count-${count}`}
      style={stackStyle}
      aria-hidden="true"
    >
      {visible
        .slice()
        .reverse()
        .map((buddy, revIdx) => {
          const slot = count - 1 - revIdx;
          const itemSize = slot === 0 ? frontSize : backSize;
          return (
            <span
              key={buddy.id}
              className={`nara-buddy-stack-item slot-${slot}`}
            >
              <BuddyAvatar buddy={buddy} size={itemSize} />
            </span>
          );
        })}
    </span>
  );
}

export interface BotAvatarIdentity {
  name: string;
  avatar?: string | null;
  avatarUrl?: string | null;
  avatarColor?: string | null;
  executorId?: string | null;
  executorOnline?: boolean;
}

export function BotIdentityAvatar({
  identity,
  size = 32,
  className,
}: {
  identity: BotAvatarIdentity;
  size?: number;
  className?: string;
}) {
  const resolvePresence = useExecutorPresence();
  const executorId = identity.executorId?.trim() ?? '';
  const executorOnline = executorId
    ? resolvePresence(executorId, identity.executorOnline !== false) === 'online'
    : identity.executorOnline !== false;
  const rawAvatarUrl = identity.avatarUrl?.trim() ?? '';
  const rawAvatar = identity.avatar?.trim() ?? '';
  const presetArtwork = PRESET_AVATARS[rawAvatar.toLowerCase()] ?? null;
  const directArtwork =
    rawAvatarUrl && DIRECT_IMAGE_AVATAR_RE.test(rawAvatarUrl)
      ? rawAvatarUrl
      : !presetArtwork && rawAvatar && DIRECT_IMAGE_AVATAR_RE.test(rawAvatar)
        ? rawAvatar
        : null;
  const staticArtwork = presetArtwork ?? directArtwork;
  const managedUrl =
    !staticArtwork && MANAGED_BLOB_AVATAR_RE.test(rawAvatar) ? rawAvatar : null;
  const hasImageSource = Boolean(staticArtwork || managedUrl);
  const managed = useManagedBuddyAvatar(executorId, managedUrl, executorOnline);

  const [failedStaticArtwork, setFailedStaticArtwork] = useState<string | null>(null);
  const retriedStaticArtworkRef = useRef<string | null>(null);

  useEffect(() => {
    setFailedStaticArtwork(null);
    retriedStaticArtworkRef.current = null;
  }, [staticArtwork]);

  useEffect(() => {
    if (
      !staticArtwork ||
      failedStaticArtwork !== staticArtwork ||
      retriedStaticArtworkRef.current === staticArtwork
    ) {
      return undefined;
    }
    const handleOnline = () => {
      retriedStaticArtworkRef.current = staticArtwork;
      setFailedStaticArtwork((prev) => (prev === staticArtwork ? null : prev));
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [staticArtwork, failedStaticArtwork]);
  const visibleArtwork = staticArtwork
    ? staticArtwork !== failedStaticArtwork
      ? staticArtwork
      : null
    : managed.url;

  const isLoading = !visibleArtwork && managed.pending;
  const isEmoji = !hasImageSource && isSingleEmojiGrapheme(rawAvatar);
  const label = visibleArtwork ? '' : isEmoji ? rawAvatar : resolveBuddyInitial(identity.name);

  const rawColor = identity.avatarColor?.trim() ?? '';
  const hexColor = !visibleArtwork && HEX_COLOR_RE.test(rawColor) ? rawColor : null;
  const hue = !visibleArtwork && !hexColor ? resolveHue(rawColor || identity.name) : null;

  const style: CSSProperties = {
    width: size,
    height: size,
    ...(!visibleArtwork
      ? { fontSize: Math.max(10, Math.round(size * (isEmoji ? 0.54 : 0.44))) }
      : {}),
    ...(hexColor ? { background: hexColor, color: '#ffffff' } : {}),
  };

  return (
    <span
      className={`nara-buddy-avatar${visibleArtwork ? ' has-image' : ''}${isLoading ? ' is-loading' : ''}${className ? ` ${className}` : ''}`}
      data-hue={hue ?? undefined}
      style={style}
      aria-hidden="true"
    >
      {visibleArtwork ? (
        <img
          src={visibleArtwork}
          alt=""
          className="nara-buddy-avatar-img"
          draggable={false}
          referrerPolicy="no-referrer"
          onError={() => {
            if (staticArtwork) {
              setFailedStaticArtwork(staticArtwork);
            } else {
              managed.invalidate();
            }
          }}
        />
      ) : (
        label
      )}
    </span>
  );
}

export function BuddyAvatar({
  buddy,
  size = 32,
}: {
  buddy: BuddyProfile;
  size?: number;
}) {
  return (
    <BotIdentityAvatar
      identity={{
        name: buddy.name,
        avatar: buddy.avatar,
        avatarColor: buddy.avatarColor,
        executorId: buddy.executorId,
        executorOnline: buddy.executorOnline,
      }}
      size={size}
    />
  );
}
