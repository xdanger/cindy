import type { FilePeerVideoCompat } from '@cindy/device-link';
import {
  acquireCachedRemoteVideo,
  downloadDesktopMedia,
  downloadResolvedUrl,
  evictCachedRemoteVideo,
  joinInFlightRemoteVideo,
  lookupSentMediaPreview,
} from '../../desktopMedia';
import { isCompatibleCachedMediaMime } from '../../videoCompat';

export type VideoPreviewPhase = 'idle' | 'loading' | 'ready' | 'oversize' | 'error';

export interface ResolvedVideoEntry {
  url: string;
  mimeType: string;
  size: number;
  expiresAt?: number;
}

export interface AcquiredVideoEntry {
  entry: ResolvedVideoEntry;
  release: (() => void) | null;
}

export function toResolvedVideoEntry(entry: ResolvedVideoEntry): ResolvedVideoEntry {
  return {
    url: entry.url,
    mimeType: entry.mimeType,
    size: entry.size,
    expiresAt: entry.expiresAt,
  };
}

export function acquireCachedVideoEntry(
  fetchUrl: string,
  cacheKey: string,
  videoCompat?: FilePeerVideoCompat,
): AcquiredVideoEntry | null {
  const sent = lookupSentMediaPreview(fetchUrl);
  if (sent && isCompatibleCachedMediaMime(sent.mimeType, videoCompat)) {
    return {
      entry: { url: sent.url, mimeType: sent.mimeType, size: sent.size },
      release: null,
    };
  }
  const acquired = acquireCachedRemoteVideo(cacheKey);
  if (acquired) {
    return {
      entry: toResolvedVideoEntry(acquired.entry),
      release: acquired.release,
    };
  }
  return null;
}

export function isVideoEntryUnexpired(entry: { expiresAt?: number }): boolean {
  return entry.expiresAt === undefined || Date.now() < entry.expiresAt;
}

export async function downloadVideoEntry({
  executorId,
  fetchUrl,
  fileName,
  cacheKey,
  resolved,
  phase,
  isCompatTranscoded = false,
  signal,
}: {
  executorId: string;
  fetchUrl: string;
  fileName: string;
  cacheKey: string;
  resolved: ResolvedVideoEntry | null;
  phase: VideoPreviewPhase;
  isCompatTranscoded?: boolean;
  signal: AbortSignal;
}): Promise<void> {
  const freshDownload = () =>
    downloadDesktopMedia({
      executorId,
      fetchUrl,
      fileName,
      signal,
    });

  const reusableResolved = isCompatTranscoded ? null : resolved;

  if (reusableResolved && isVideoEntryUnexpired(reusableResolved)) {
    try {
      await downloadResolvedUrl(reusableResolved.url, fileName, {
        mimeType: reusableResolved.mimeType,
        signal,
      });
      return;
    } catch (err) {
      if (
        signal.aborted ||
        reusableResolved.url.startsWith('blob:') ||
        reusableResolved.url.startsWith('data:')
      ) {
        throw err;
      }
      evictCachedRemoteVideo(cacheKey);
      await freshDownload();
      return;
    }
  }

  if (reusableResolved && !isVideoEntryUnexpired(reusableResolved)) {
    evictCachedRemoteVideo(cacheKey);
    await freshDownload();
    return;
  }

  const cached = acquireCachedVideoEntry(fetchUrl, cacheKey);
  if (cached) {
    try {
      if (isVideoEntryUnexpired(cached.entry)) {
        await downloadResolvedUrl(cached.entry.url, fileName, {
          mimeType: cached.entry.mimeType,
          signal,
        });
        return;
      }
      evictCachedRemoteVideo(cacheKey);
    } catch (err) {
      if (
        signal.aborted ||
        cached.entry.url.startsWith('blob:') ||
        cached.entry.url.startsWith('data:')
      ) {
        throw err;
      }
      evictCachedRemoteVideo(cacheKey);
    } finally {
      cached.release?.();
    }
  }

  if (!isCompatTranscoded && phase === 'loading') {
    try {
      const joined = await joinInFlightRemoteVideo(cacheKey, signal);
      if (joined) {
        try {
          if (isVideoEntryUnexpired(joined.entry)) {
            await downloadResolvedUrl(joined.entry.url, fileName, {
              mimeType: joined.entry.mimeType,
              signal,
            });
            return;
          }
        } finally {
          joined.release();
        }
      }
    } catch (err) {
      if (signal.aborted) throw err;
    }
  }

  await freshDownload();
}
