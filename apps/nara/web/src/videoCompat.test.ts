// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { providerShareHostPeer, sharedTaskHostPeer } from '@cindy/device-link';
import {
  browserNeedsWebmMp4Compat,
  isCompatibleCachedMediaMime,
  isWebmPathOrUrl,
  resolveBrowserVideoCompat,
  resolvePeerVideoCompat,
} from './videoCompat';

describe('videoCompat', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('detects webm paths and query-encoded xdt-file URLs', () => {
    expect(isWebmPathOrUrl('cindy-media://blobs/abc.webm')).toBe(true);
    expect(isWebmPathOrUrl('xdt-file://open?path=%2Ftmp%2Fclip.WEBM&maxBytes=100')).toBe(true);
    expect(isWebmPathOrUrl('/tmp/recording.webm')).toBe(true);
    expect(isWebmPathOrUrl('cindy-media://blobs/abc.mp4')).toBe(false);
    expect(isWebmPathOrUrl('xdt-file://open?path=%2Ftmp%2Fclip.mp4')).toBe(false);
    expect(isWebmPathOrUrl('')).toBe(false);
    expect(isWebmPathOrUrl(null)).toBe(false);
  });

  it('returns false in jsdom where both mp4 and webm canPlayType return empty string', () => {
    expect(browserNeedsWebmMp4Compat()).toBe(false);
    expect(resolveBrowserVideoCompat('cindy-media://blobs/abc.webm')).toBeUndefined();
  });

  it('requests mp4 compat on Safari/WebKit where mp4 is playable and webm is not, and skips on Chromium', () => {
    const canPlaySpy = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType');

    canPlaySpy.mockImplementation((type: string) => (type.startsWith('video/mp4') ? 'maybe' : ''));
    expect(browserNeedsWebmMp4Compat()).toBe(true);
    expect(resolveBrowserVideoCompat('cindy-media://blobs/clip.webm')).toBe('mp4');
    expect(resolveBrowserVideoCompat('xdt-video://opaque-id', 'demo.webm')).toBe('mp4');
    expect(resolveBrowserVideoCompat('cindy-media://blobs/clip.mp4', 'clip.mp4')).toBeUndefined();
    expect(
      resolveBrowserVideoCompat(
        'cindy-media://blobs/clip.webm',
        'clip.webm',
        sharedTaskHostPeer('task-1', 'dev-1'),
      ),
    ).toBeUndefined();
    expect(
      resolvePeerVideoCompat(providerShareHostPeer('share-1', 'dev-1'), 'mp4'),
    ).toBeUndefined();
    expect(resolvePeerVideoCompat('dev-1', 'mp4')).toBe('mp4');

    canPlaySpy.mockImplementation((type: string) =>
      type.startsWith('video/mp4') || type.startsWith('video/webm') ? 'maybe' : '',
    );
    expect(browserNeedsWebmMp4Compat()).toBe(false);
    expect(resolveBrowserVideoCompat('cindy-media://blobs/clip.webm')).toBeUndefined();
  });

  it('checks cached mime compatibility for mp4 compat requests', () => {
    expect(isCompatibleCachedMediaMime('video/webm', undefined)).toBe(true);
    expect(isCompatibleCachedMediaMime('video/webm', 'mp4')).toBe(false);
    expect(isCompatibleCachedMediaMime('video/mp4', 'mp4')).toBe(true);
    expect(isCompatibleCachedMediaMime('video/mp4; codecs="avc1.42E01E"', 'mp4')).toBe(true);
  });
});
