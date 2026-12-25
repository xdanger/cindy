// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../api';
import { ExecutorPresenceContext } from '../executorPresence';
import { buddyAvatarCache } from '../net/avatarCache';
import { buildRemoteThumbCacheKey, remoteMediaCache } from '../net/browserMedia';
import type { BuddyProfile } from '../types';
import { BotGroupAvatar } from './botGroups/BotGroupAvatar';
import { BuddyAvatar } from './BuddyAvatar';

const BLOB_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;

function makeBuddy(overrides: Partial<BuddyProfile> = {}): BuddyProfile {
  return {
    id: 'exec-1::bot-lise',
    botId: 'bot-lise',
    executorId: 'exec-1',
    executorName: 'siena',
    executorOnline: true,
    name: 'Lise',
    description: null,
    avatar: null,
    avatarColor: 'violet',
    status: 'active',
    canonicalSessionId: 'sess-1',
    canonicalThreadId: 'exec-1::sess-1',
    sessionIds: ['sess-1'],
    lastActivityAt: 1000,
    running: false,
    needsYou: false,
    ...overrides,
  };
}

describe('BuddyAvatar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    buddyAvatarCache.clear();
    remoteMediaCache.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    buddyAvatarCache.clear();
    remoteMediaCache.clear();
    vi.restoreAllMocks();
  });

  it('renders bundled preset sentinels case-insensitively without fetching remote media', () => {
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia');
    act(() => {
      root.render(
        <>
          <BuddyAvatar buddy={makeBuddy({ name: 'Cindy', avatar: 'cindy://avatar/preset/cindy' })} />
          <BuddyAvatar buddy={makeBuddy({ name: 'LiZi', avatar: 'CINDY://AVATAR/PRESET/LIZI' })} />
        </>,
      );
    });

    const imgs = [...container.querySelectorAll('img.nara-buddy-avatar-img')];
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute('src')).toBeTruthy();
    expect(imgs[1]?.getAttribute('src')).toBeTruthy();
    expect(imgs[0]?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fetches managed cindy-media blob avatars as thumbnails, keeps a loading initial indicator while pending, and releases the lease on unmount', async () => {
    const revoke = vi.fn();
    let resolveFetch!: (value: { url: string; mimeType: string; size: number; revoke: () => void }) => void;
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL })} size={36} />);
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('exec-1');
    expect(fetchSpy.mock.calls[0]?.[1]).toBe(BLOB_URL);
    expect(fetchSpy.mock.calls[0]?.[2]).toMatchObject({ thumbnail: true });
    const loadingEl = container.querySelector('.nara-buddy-avatar');
    expect(loadingEl?.textContent).toBe('L');
    expect(loadingEl?.classList.contains('is-loading')).toBe(true);
    expect(container.querySelector('img')).toBeNull();

    await act(async () => {
      resolveFetch({ url: 'blob:lise-thumb', mimeType: 'image/webp', size: 128, revoke });
    });

    const img = container.querySelector('img.nara-buddy-avatar-img');
    expect(img?.getAttribute('src')).toBe('blob:lise-thumb');
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(container.querySelector('.nara-buddy-avatar')?.classList.contains('has-image')).toBe(true);
    expect(container.querySelector('.nara-buddy-avatar')?.classList.contains('is-loading')).toBe(false);

    act(() => {
      root.unmount();
    });
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('keeps displaying an active managed avatar when evicted from cache before the runner goes offline', () => {
    const cacheKey = buildRemoteThumbCacheKey('exec-1', BLOB_URL);
    const revoke = vi.fn();
    remoteMediaCache
      .storeWithLeases(cacheKey, {
        url: 'blob:cached-lise',
        mimeType: 'image/webp',
        size: 64,
        revoke,
      })
      .releaseBase();
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia');

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: true })} />);
    });
    remoteMediaCache.delete(cacheKey);

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: false })} />);
    });

    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBe(
      'blob:cached-lise',
    );
    expect(revoke).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('waits until executor presence is online before fetching an uncached managed avatar', async () => {
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:online-lise',
      mimeType: 'image/webp',
      size: 64,
    });
    const buddy = makeBuddy({ avatar: BLOB_URL, executorOnline: false });

    act(() => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'offline'}>
          <BuddyAvatar buddy={buddy} />
        </ExecutorPresenceContext.Provider>,
      );
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('.nara-buddy-avatar')?.textContent).toBe('L');

    await act(async () => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'online'}>
          <BuddyAvatar buddy={buddy} />
        </ExecutorPresenceContext.Provider>,
      );
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBe(
      'blob:online-lise',
    );
  });

  it('fetches a GIF avatar like any other managed picture', async () => {
    const gif = `cindy-media://blobs/${'c'.repeat(64)}.gif`;
    vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:gif-lise',
      mimeType: 'image/gif',
      size: 64,
    });
    await act(async () => {
      root.render(<BuddyAvatar buddy={makeBuddy({ avatar: gif })} />);
    });
    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBe(
      'blob:gif-lise',
    );
  });

  it('falls back to the initial when managed fetch rejects or the image fails to decode', async () => {
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      root.render(<BuddyAvatar buddy={makeBuddy({ name: 'Amelia', avatar: BLOB_URL })} />);
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.nara-buddy-avatar')?.textContent).toBe('A');

    const secondBlob = `cindy-media://blobs/${'b'.repeat(64)}.webp`;
    const secondKey = buildRemoteThumbCacheKey('exec-1', secondBlob);
    const revokeBroken = vi.fn();
    remoteMediaCache
      .storeWithLeases(secondKey, {
        url: 'blob:broken-nora',
        mimeType: 'image/webp',
        size: 32,
        revoke: revokeBroken,
      })
      .releaseBase();

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ name: 'Nora', avatar: secondBlob })} />);
    });
    const img = container.querySelector('img.nara-buddy-avatar-img')!;
    expect(img.getAttribute('src')).toBe('blob:broken-nora');

    act(() => {
      img.dispatchEvent(new Event('error'));
    });

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.nara-buddy-avatar')?.textContent).toBe('N');
    expect(remoteMediaCache.get(secondKey)).toBeNull();
    expect(revokeBroken).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('renders direct image URLs with fallback on error and recovers on URL change', () => {
    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ name: 'Nora', avatar: 'https://cdn.example.com/a.png' })} />);
    });
    const img = container.querySelector('img.nara-buddy-avatar-img')!;
    expect(img.getAttribute('src')).toBe('https://cdn.example.com/a.png');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');

    act(() => {
      img.dispatchEvent(new Event('error'));
    });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.nara-buddy-avatar')?.textContent).toBe('N');

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ name: 'Nora', avatar: 'https://cdn.example.com/b.png' })} />);
    });
    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBe(
      'https://cdn.example.com/b.png',
    );
  });

  it('maps desktop hue tokens via data-hue, preserves hex colors, and handles single-grapheme emoji', () => {
    act(() => {
      root.render(
        <>
          <BuddyAvatar buddy={makeBuddy({ name: 'Lise', avatar: 'sparkles', avatarColor: 'violet' })} />
          <BuddyAvatar buddy={makeBuddy({ name: 'Dev', avatar: '🧑‍💻', avatarColor: 'graphite' })} />
          <BuddyAvatar buddy={makeBuddy({ name: 'Hex', avatar: null, avatarColor: '#6366f1' })} />
        </>,
      );
    });

    const avatars = [...container.querySelectorAll<HTMLElement>('.nara-buddy-avatar')];
    expect(avatars[0]?.dataset.hue).toBe('violet');
    expect(avatars[0]?.style.background).toBe('');
    expect(avatars[0]?.textContent).toBe('L');

    expect(avatars[1]?.dataset.hue).toBe('graphite');
    expect(avatars[1]?.textContent).toBe('🧑‍💻');

    expect(avatars[2]?.dataset.hue).toBeUndefined();
    expect(avatars[2]?.style.background).toBe('rgb(99, 102, 241)');
    expect(avatars[2]?.textContent).toBe('H');
  });

  it('renders pre-hydrated persistent avatars synchronously without flash or remote fetch, even offline', () => {
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia');
    buddyAvatarCache.setScope('global:u1');
    const stored = buddyAvatarCache.storeBytes(
      'global:u1',
      'exec-1',
      BLOB_URL,
      new Uint8Array([137, 80, 78, 71]).buffer,
      'image/png',
    );
    expect(stored?.url).toBeTruthy();

    act(() => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'offline'}>
          <BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: false })} />
          <BotGroupAvatar
            members={[
              {
                botId: 'bot-lise',
                name: 'Lise',
                avatar: BLOB_URL,
                avatarColor: 'violet',
                homeDeviceId: 'exec-1',
                status: 'ready',
              },
            ]}
            executorId="exec-1"
            executorOnline={false}
          />
        </ExecutorPresenceContext.Provider>,
      );
    });

    const imgs = [...container.querySelectorAll('img.nara-buddy-avatar-img')];
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute('src')).toBe(stored!.url);
    expect(imgs[1]?.getAttribute('src')).toBe(stored!.url);
    expect(container.querySelector('.nara-buddy-avatar.is-loading')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('loads persistent cache offline via loadCachedAvatar and switches immediately when avatar hash changes', async () => {
    const nextBlob = `cindy-media://blobs/${'f'.repeat(64)}.webp`;
    buddyAvatarCache.setScope('global:u1');
    const loadSpy = vi.spyOn(api, 'loadCachedAvatar').mockImplementation(async (deviceId, url) => {
      if (url !== BLOB_URL) return null;
      return buddyAvatarCache.storeBytes(
        'global:u1',
        deviceId,
        url,
        new Uint8Array([1, 2, 3, 4]).buffer,
        'image/png',
      );
    });
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:fresh-next-avatar',
      mimeType: 'image/webp',
      size: 64,
    });

    await act(async () => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'offline'}>
          <BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: false })} />
        </ExecutorPresenceContext.Provider>,
      );
    });

    expect(loadSpy).toHaveBeenCalledWith('exec-1', BLOB_URL);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBeTruthy();

    await act(async () => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'online'}>
          <BuddyAvatar buddy={makeBuddy({ avatar: nextBlob, executorOnline: true })} />
        </ExecutorPresenceContext.Provider>,
      );
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]).toBe(nextBlob);
    expect(fetchSpy.mock.calls[0]?.[2]).toMatchObject({ thumbnail: true, persistAvatar: true });
    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBe(
      'blob:fresh-next-avatar',
    );
  });

  it('invalidates a corrupt persistent avatar and self-heals once from remote without looping even when remote repopulates cache', async () => {
    buddyAvatarCache.setScope('global:u1');
    buddyAvatarCache.storeBytes(
      'global:u1',
      'exec-1',
      BLOB_URL,
      new Uint8Array([9, 9, 9]).buffer,
      'image/png',
    );
    const invalidateSpy = vi.spyOn(api, 'invalidateCachedAvatar').mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockImplementation(async (deviceId, url) => {
      const stored = buddyAvatarCache.storeBytes(
        'global:u1',
        deviceId,
        url,
        new Uint8Array([8, 8, 8]).buffer,
        'image/webp',
      );
      return {
        url: stored?.url ?? 'blob:healed-lise',
        mimeType: 'image/webp',
        size: 96,
      };
    });

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: true })} />);
    });
    const initialImg = container.querySelector('img.nara-buddy-avatar-img')!;
    expect(initialImg).toBeTruthy();

    await act(async () => {
      initialImg.dispatchEvent(new Event('error'));
    });

    expect(invalidateSpy).toHaveBeenCalledWith('exec-1', BLOB_URL);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const healedImg = container.querySelector('img.nara-buddy-avatar-img')!;
    expect(healedImg).toBeTruthy();

    await act(async () => {
      healedImg.dispatchEvent(new Event('error'));
    });

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.nara-buddy-avatar')?.textContent).toBe('L');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledTimes(2);
  });

  it('touches persistent LRU recency when displaying a hydrated avatar past the throttle window', () => {
    buddyAvatarCache.setScope('global:u1');
    buddyAvatarCache.storeBytes(
      'global:u1',
      'exec-1',
      BLOB_URL,
      new Uint8Array([1, 2, 3]).buffer,
      'image/png',
      0,
    );
    const touchSpy = vi.spyOn(api, 'touchCachedAvatar').mockResolvedValue(undefined);

    act(() => {
      root.render(<BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: false })} />);
    });

    expect(touchSpy).toHaveBeenCalledTimes(1);
    expect(touchSpy).toHaveBeenCalledWith('exec-1', BLOB_URL);
  });

  it('recovers a corrupt persisted avatar once the executor reconnects after failing offline', async () => {
    buddyAvatarCache.setScope('global:u1');
    buddyAvatarCache.storeBytes(
      'global:u1',
      'exec-1',
      BLOB_URL,
      new Uint8Array([7, 7, 7]).buffer,
      'image/png',
    );
    const invalidateSpy = vi.spyOn(api, 'invalidateCachedAvatar').mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(api, 'fetchRemoteMedia').mockResolvedValue({
      url: 'blob:reconnected-lise',
      mimeType: 'image/webp',
      size: 64,
    });

    act(() => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'offline'}>
          <BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: false })} />
        </ExecutorPresenceContext.Provider>,
      );
    });

    const img = container.querySelector('img.nara-buddy-avatar-img')!;
    await act(async () => {
      img.dispatchEvent(new Event('error'));
    });
    expect(invalidateSpy).toHaveBeenCalledWith('exec-1', BLOB_URL);
    expect(fetchSpy).not.toHaveBeenCalled();

    await act(async () => {
      root.render(
        <ExecutorPresenceContext.Provider value={() => 'online'}>
          <BuddyAvatar buddy={makeBuddy({ avatar: BLOB_URL, executorOnline: true })} />
        </ExecutorPresenceContext.Provider>,
      );
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('img.nara-buddy-avatar-img')?.getAttribute('src')).toBe(
      'blob:reconnected-lise',
    );
  });
});
