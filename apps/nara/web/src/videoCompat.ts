import {
  isScopedPeer,
  parseFilePeerVideoCompat,
  type FilePeerVideoCompat,
} from '@cindy/device-link';

export function isWebmPathOrUrl(pathOrUrl: string | null | undefined): boolean {
  if (!pathOrUrl) return false;
  const trimmed = pathOrUrl.trim();
  if (!trimmed) return false;
  if (/\.webm(?:$|[?#])/i.test(trimmed)) return true;
  const match = /[?&]path=([^&#]+)/i.exec(trimmed);
  if (!match) return false;
  try {
    return /\.webm$/i.test(decodeURIComponent(match[1]!));
  } catch {
    return /\.webm$/i.test(match[1]!);
  }
}

export function browserNeedsWebmMp4Compat(): boolean {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
    return false;
  }
  const video = document.createElement('video');
  if (typeof video?.canPlayType !== 'function') {
    return false;
  }
  const canPlayMp4 = video.canPlayType('video/mp4') !== '';
  if (!canPlayMp4) {
    return false;
  }
  const canPlayWebm =
    video.canPlayType('video/webm') !== '' ||
    video.canPlayType('video/webm; codecs="vp8, vorbis"') !== '' ||
    video.canPlayType('video/webm; codecs="vp9, opus"') !== '';
  return !canPlayWebm;
}

export function resolvePeerVideoCompat(
  deviceId: string | null | undefined,
  videoCompat: unknown,
): FilePeerVideoCompat | undefined {
  if (isScopedPeer(deviceId)) return undefined;
  return parseFilePeerVideoCompat(videoCompat);
}

export function resolveBrowserVideoCompat(
  fetchUrl: string | null | undefined,
  fileName?: string | null,
  deviceId?: string | null,
): FilePeerVideoCompat | undefined {
  if (isScopedPeer(deviceId)) return undefined;
  if (!isWebmPathOrUrl(fetchUrl) && !isWebmPathOrUrl(fileName)) {
    return undefined;
  }
  return browserNeedsWebmMp4Compat() ? 'mp4' : undefined;
}

export function isCompatibleCachedMediaMime(
  mimeType: string | null | undefined,
  videoCompat?: FilePeerVideoCompat,
): boolean {
  if (!videoCompat) return true;
  const normalized = mimeType?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (videoCompat === 'mp4') {
    return normalized === 'video/mp4';
  }
  return true;
}
