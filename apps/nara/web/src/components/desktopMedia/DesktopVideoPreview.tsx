import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Download, Play, RotateCw } from 'lucide-react';
import { api } from '../../api';
import { formatAttachmentBytes, isFetchableDesktopMediaUrl } from '../../attachments';
import {
  acquireOrLoadRemoteVideo,
  applyBrowserDownloadSizeCap,
  buildRemoteVideoCacheKey,
  evictCachedRemoteVideo,
  isMediaPreflightUnsupportedError,
  lookupSentMediaPreview,
  parseMediaExceedsMaxBytesError,
  peekCachedRemoteVideo,
} from '../../desktopMedia';
import { useI18n } from '../../i18n';
import { isCompatibleCachedMediaMime, resolveBrowserVideoCompat } from '../../videoCompat';
import { Spinner } from '../Spinner';
import {
  VIDEO_AUTO_PREVIEW_MAX_BYTES,
  isManagedVideoUrl,
  type DownloadStatus,
} from './helpers';
import {
  isPermanentRemoteMediaError,
  useRemoteMediaAutoRetry,
} from './useRemoteMediaAutoRetry';
import {
  acquireCachedVideoEntry,
  downloadVideoEntry,
  toResolvedVideoEntry,
  type ResolvedVideoEntry,
  type VideoPreviewPhase,
} from './videoHelpers';

export function DesktopVideoPreview({
  executorId,
  executorOnline,
  fetchUrl,
  fileName,
  label,
  visible = true,
  autoPreview,
  cacheVersion,
  className,
}: {
  executorId: string;
  executorOnline: boolean;
  fetchUrl: string;
  fileName: string;
  label?: string;
  visible?: boolean;
  autoPreview?: boolean;
  cacheVersion?: string;
  className?: string;
}) {
  const { t, locale } = useI18n();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const leaseReleaseRef = useRef<(() => void) | null>(null);
  const explicitAbortRef = useRef<AbortController | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const downloadDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const shouldAutoPreview = autoPreview ?? isManagedVideoUrl(fetchUrl);
  const videoCompat = resolveBrowserVideoCompat(fetchUrl, fileName, executorId);
  const cacheKey = buildRemoteVideoCacheKey(executorId, fetchUrl, cacheVersion, videoCompat);
  const originalCacheKey = buildRemoteVideoCacheKey(executorId, fetchUrl, cacheVersion);
  const displayLabel = label?.trim() || fileName;

  const releaseLease = useCallback(() => {
    const release = leaseReleaseRef.current;
    leaseReleaseRef.current = null;
    release?.();
  }, []);

  const acquireCached = useCallback(
    () => acquireCachedVideoEntry(fetchUrl, cacheKey, videoCompat),
    [fetchUrl, cacheKey, videoCompat],
  );

  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden,
  );
  const [resolved, setResolved] = useState<ResolvedVideoEntry | null>(null);
  const mountedRef = useRef(true);
  const currentKeyRef = useRef(cacheKey);
  currentKeyRef.current = cacheKey;
  const resolvedForKeyRef = useRef<string | null>(null);
  const manualForKeyRef = useRef<string | null>(null);
  const savedPlaybackTimeRef = useRef<{ key: string; time: number } | null>(null);
  const retryModeRef = useRef<'auto' | 'explicit'>(shouldAutoPreview ? 'auto' : 'explicit');
  const wasOfflineRef = useRef(!executorOnline);
  const [phase, setPhase] = useState<VideoPreviewPhase>('idle');
  const [retryableError, setRetryableError] = useState(false);
  const [knownSize, setKnownSize] = useState<number | undefined>(undefined);
  const [autoPlay, setAutoPlay] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [downloadStatus, setDownloadStatus] = useState<DownloadStatus>('idle');

  const isReady = phase === 'ready' && resolved !== null;
  const effectivelyVisible = visible && docVisible;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      explicitAbortRef.current?.abort();
      explicitAbortRef.current = null;
      downloadAbortRef.current?.abort();
      if (downloadDoneTimerRef.current !== null) clearTimeout(downloadDoneTimerRef.current);
      releaseLease();
    };
  }, [releaseLease]);

  useEffect(() => {
    explicitAbortRef.current?.abort();
    explicitAbortRef.current = null;
    releaseLease();
    if (savedPlaybackTimeRef.current?.key !== cacheKey) {
      savedPlaybackTimeRef.current = null;
    }
    const hit = acquireCached();
    if (hit) {
      leaseReleaseRef.current = hit.release;
      resolvedForKeyRef.current = cacheKey;
      manualForKeyRef.current = null;
      setResolved(hit.entry);
      setPhase('ready');
      setKnownSize(hit.entry.size);
    } else {
      resolvedForKeyRef.current = null;
      manualForKeyRef.current = null;
      setResolved(null);
      setPhase('idle');
      setKnownSize(undefined);
    }
    retryModeRef.current = shouldAutoPreview ? 'auto' : 'explicit';
    setRetryableError(false);
    setAutoPlay(false);
  }, [acquireCached, cacheKey, releaseLease, shouldAutoPreview]);

  useEffect(() => {
    if (!visible) {
      if (typeof IntersectionObserver !== 'undefined') setInView(false);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (latest) setInView(latest.isIntersecting);
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible, isReady]);

  useEffect(() => {
    if (inView || !resolved) return;
    const el = videoRef.current;
    if (el) {
      if (Number.isFinite(el.currentTime) && el.currentTime > 0) {
        savedPlaybackTimeRef.current = { key: cacheKey, time: el.currentTime };
      }
      el.pause();
    }
    releaseLease();
    resolvedForKeyRef.current = null;
    setResolved(null);
    setPhase('idle');
    setAutoPlay(false);
  }, [inView, resolved, cacheKey, releaseLease]);

  useEffect(() => {
    if (!visible) {
      videoRef.current?.pause();
    }
  }, [visible]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      const nextVisible = !document.hidden;
      setDocVisible(nextVisible);
      if (!nextVisible) videoRef.current?.pause();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (effectivelyVisible && inView) return;
    if (!explicitAbortRef.current) return;
    explicitAbortRef.current.abort();
    explicitAbortRef.current = null;
    setAutoPlay(false);
    setPhase((prev) =>
      prev === 'loading' ? (manualForKeyRef.current === cacheKey ? 'oversize' : 'idle') : prev,
    );
  }, [effectivelyVisible, inView, cacheKey]);

  useEffect(() => {
    if (!shouldAutoPreview || !effectivelyVisible || !inView || !executorOnline) return;
    if (resolvedForKeyRef.current === cacheKey || manualForKeyRef.current === cacheKey) return;
    const hit = acquireCached();
    if (hit) {
      releaseLease();
      leaseReleaseRef.current = hit.release;
      resolvedForKeyRef.current = cacheKey;
      setResolved(hit.entry);
      setKnownSize(hit.entry.size);
      setPhase('ready');
      return;
    }
    if (!isFetchableDesktopMediaUrl(fetchUrl)) {
      setRetryableError(false);
      setPhase('error');
      return;
    }

    let active = true;
    const controller = new AbortController();
    retryModeRef.current = 'auto';
    setRetryableError(false);
    setPhase('loading');
    const boundedUrl = applyBrowserDownloadSizeCap(fetchUrl, VIDEO_AUTO_PREVIEW_MAX_BYTES);

    void acquireOrLoadRemoteVideo(
      cacheKey,
      (sharedSignal) =>
        api.fetchRemoteMedia(executorId, boundedUrl, {
          thumbnail: false,
          maxBytes: VIDEO_AUTO_PREVIEW_MAX_BYTES,
          requireBoundedPreflight: true,
          ...(videoCompat ? { videoCompat } : {}),
          signal: sharedSignal,
        }),
      controller.signal,
    )
      .then((acquired) => {
        if (!active || !mountedRef.current || currentKeyRef.current !== cacheKey) {
          acquired.release();
          return;
        }
        releaseLease();
        leaseReleaseRef.current = acquired.release;
        resolvedForKeyRef.current = cacheKey;
        setResolved(toResolvedVideoEntry(acquired.entry));
        setKnownSize(acquired.entry.size);
        setRetryableError(false);
        setPhase('ready');
      })
      .catch((error) => {
        if (!active || !mountedRef.current || currentKeyRef.current !== cacheKey) return;
        const oversize = parseMediaExceedsMaxBytesError(error);
        if (oversize) {
          manualForKeyRef.current = cacheKey;
          setKnownSize(oversize.size);
          setRetryableError(false);
          setPhase('oversize');
          return;
        }
        if (isMediaPreflightUnsupportedError(error)) {
          manualForKeyRef.current = cacheKey;
          setKnownSize(undefined);
          setRetryableError(false);
          setPhase('oversize');
          return;
        }
        setRetryableError(!isPermanentRemoteMediaError(error));
        setPhase('error');
      });

    return () => {
      active = false;
      controller.abort();
      setPhase((prev) => (prev === 'loading' ? 'idle' : prev));
    };
  }, [
    shouldAutoPreview,
    effectivelyVisible,
    inView,
    executorOnline,
    fetchUrl,
    cacheKey,
    videoCompat,
    executorId,
    acquireCached,
    releaseLease,
    retryNonce,
  ]);

  const handleExplicitPlay = useCallback(() => {
    if (phase === 'loading') return;
    const hit = acquireCached();
    if (hit) {
      releaseLease();
      leaseReleaseRef.current = hit.release;
      resolvedForKeyRef.current = cacheKey;
      setResolved(hit.entry);
      setKnownSize(hit.entry.size);
      setAutoPlay(true);
      setRetryableError(false);
      setPhase('ready');
      return;
    }
    if (!executorOnline) return;
    const targetKey = cacheKey;
    explicitAbortRef.current?.abort();
    const controller = new AbortController();
    explicitAbortRef.current = controller;
    retryModeRef.current = 'explicit';
    setRetryableError(false);
    setPhase('loading');
    setAutoPlay(true);
    const boundedUrl = applyBrowserDownloadSizeCap(fetchUrl);
    void acquireOrLoadRemoteVideo(
      targetKey,
      (sharedSignal) =>
        api.fetchRemoteMedia(executorId, boundedUrl, {
          thumbnail: false,
          ...(videoCompat ? { videoCompat } : {}),
          signal: sharedSignal,
        }),
      controller.signal,
    )
      .then((acquired) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          currentKeyRef.current !== targetKey
        ) {
          acquired.release();
          return;
        }
        releaseLease();
        leaseReleaseRef.current = acquired.release;
        resolvedForKeyRef.current = targetKey;
        manualForKeyRef.current = null;
        setResolved(toResolvedVideoEntry(acquired.entry));
        setKnownSize(acquired.entry.size);
        setRetryableError(false);
        setPhase('ready');
      })
      .catch((error) => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          currentKeyRef.current !== targetKey
        ) {
          return;
        }
        setAutoPlay(false);
        setRetryableError(!isPermanentRemoteMediaError(error));
        setPhase('error');
      })
      .finally(() => {
        if (explicitAbortRef.current === controller) {
          explicitAbortRef.current = null;
        }
      });
  }, [phase, executorOnline, acquireCached, releaseLease, fetchUrl, cacheKey, videoCompat, executorId]);

  const triggerRetry = useCallback(() => {
    releaseLease();
    evictCachedRemoteVideo(cacheKey);
    resolvedForKeyRef.current = null;
    manualForKeyRef.current = null;
    savedPlaybackTimeRef.current = null;
    setResolved(null);
    setAutoPlay(false);
    setRetryableError(false);
    if (retryModeRef.current === 'auto' && shouldAutoPreview) {
      setPhase('idle');
      setRetryNonce((n) => n + 1);
    } else {
      handleExplicitPlay();
    }
  }, [cacheKey, shouldAutoPreview, handleExplicitPlay, releaseLease]);

  const { resetRetryCount } = useRemoteMediaAutoRetry({
    targetKey: cacheKey,
    canRetry: Boolean(
      fetchUrl &&
        isFetchableDesktopMediaUrl(fetchUrl) &&
        executorOnline &&
        effectivelyVisible &&
        inView,
    ),
    errored: phase === 'error',
    retryableError,
    onRetry: triggerRetry,
  });

  useEffect(() => {
    const wasOffline = wasOfflineRef.current;
    wasOfflineRef.current = !executorOnline;
    if (!wasOffline || !executorOnline) return;
    resetRetryCount();
    const handledByAutoPreviewEffect =
      shouldAutoPreview &&
      retryModeRef.current === 'auto' &&
      resolvedForKeyRef.current !== cacheKey &&
      manualForKeyRef.current !== cacheKey;
    if (
      !handledByAutoPreviewEffect &&
      phase === 'error' &&
      retryableError &&
      effectivelyVisible &&
      inView
    ) {
      triggerRetry();
    }
  }, [
    executorOnline,
    shouldAutoPreview,
    cacheKey,
    phase,
    retryableError,
    effectivelyVisible,
    inView,
    resetRetryCount,
    triggerRetry,
  ]);

  const handleRetry = useCallback(() => {
    resetRetryCount();
    triggerRetry();
  }, [resetRetryCount, triggerRetry]);

  const reusableDownloadEntry = videoCompat ? null : resolved;
  const hasCachedOriginal = Boolean(
    reusableDownloadEntry ||
      lookupSentMediaPreview(fetchUrl) ||
      peekCachedRemoteVideo(originalCacheKey),
  );

  const handleDownload = useCallback(() => {
    if (downloadStatus === 'downloading') return;
    if (!hasCachedOriginal && !executorOnline) return;

    downloadAbortRef.current?.abort();
    if (downloadDoneTimerRef.current !== null) {
      clearTimeout(downloadDoneTimerRef.current);
      downloadDoneTimerRef.current = null;
    }

    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadStatus('downloading');

    void downloadVideoEntry({
      executorId,
      fetchUrl,
      fileName,
      cacheKey: originalCacheKey,
      resolved: reusableDownloadEntry,
      phase: videoCompat ? 'idle' : phase,
      isCompatTranscoded: Boolean(videoCompat),
      signal: controller.signal,
    })
      .then(() => {
        if (controller.signal.aborted) return;
        setDownloadStatus('done');
        downloadDoneTimerRef.current = setTimeout(() => {
          downloadDoneTimerRef.current = null;
          setDownloadStatus('idle');
        }, 1800);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setDownloadStatus('error');
      });
  }, [
    downloadStatus,
    hasCachedOriginal,
    reusableDownloadEntry,
    videoCompat,
    phase,
    executorOnline,
    fetchUrl,
    fileName,
    executorId,
    originalCacheKey,
  ]);

  const downloadDisabled =
    downloadStatus === 'downloading' || (!hasCachedOriginal && !executorOnline);
  const downloadTooltip =
    downloadStatus === 'downloading'
      ? t('composer.attachDownloading')
      : downloadStatus === 'error'
        ? t('composer.attachDownloadFailed')
        : !hasCachedOriginal && !executorOnline
          ? `${fileName} — ${t('composer.attachOffline')}`
          : t('composer.attachDownload', { name: fileName });

  const downloadIcon =
    downloadStatus === 'downloading' ? (
      <Spinner size={13} />
    ) : downloadStatus === 'done' ? (
      <Check size={13} aria-hidden="true" />
    ) : downloadStatus === 'error' ? (
      <AlertCircle size={13} aria-hidden="true" />
    ) : (
      <Download size={13} aria-hidden="true" />
    );

  if (phase === 'ready' && resolved) {
    return (
      <div ref={hostRef} className={`nara-video-card ${className ?? ''}`}>
        <video
          ref={videoRef}
          className="nara-video-el"
          controls
          playsInline
          preload="metadata"
          autoPlay={autoPlay}
          src={resolved.url}
          aria-label={displayLabel}
          onLoadedMetadata={(e) => {
            const saved = savedPlaybackTimeRef.current;
            if (saved && saved.key === cacheKey && saved.time > 0) {
              try {
                e.currentTarget.currentTime = saved.time;
              } catch {
                void 0;
              }
              savedPlaybackTimeRef.current = null;
            }
          }}
          onLoadedData={() => {
            resetRetryCount();
          }}
          onCanPlay={() => {
            resetRetryCount();
          }}
          onError={() => {
            const wasHttpUrl = /^https?:\/\//i.test(resolved.url);
            releaseLease();
            evictCachedRemoteVideo(cacheKey);
            resolvedForKeyRef.current = null;
            setResolved(null);
            setRetryableError(wasHttpUrl);
            setPhase('error');
          }}
        />
        <button
          type="button"
          className={`nara-video-action-btn ${downloadStatus === 'error' ? 'is-error' : ''} ${downloadStatus === 'done' ? 'is-done' : ''}`}
          disabled={downloadDisabled}
          onClick={handleDownload}
          title={downloadTooltip}
          aria-label={downloadTooltip}
        >
          {downloadIcon}
        </button>
      </div>
    );
  }

  const isLoading = phase === 'loading';
  const isError = phase === 'error';
  const sentPreview = lookupSentMediaPreview(fetchUrl);
  const hasCompatibleSentPreview = Boolean(
    sentPreview && isCompatibleCachedMediaMime(sentPreview.mimeType, videoCompat),
  );
  const canPlay =
    executorOnline || Boolean(hasCompatibleSentPreview || peekCachedRemoteVideo(cacheKey));

  return (
    <div
      ref={hostRef}
      className={`nara-video-placeholder ${isError ? 'is-error' : ''} ${!executorOnline ? 'is-offline' : ''} ${className ?? ''}`}
    >
      <button
        type="button"
        className="nara-video-play-btn"
        disabled={isLoading || (!isError && !canPlay)}
        onClick={isError ? handleRetry : handleExplicitPlay}
        title={isError ? t('composer.attachRetry') : t('richAnswer.playVideo')}
        aria-label={
          isError
            ? `${displayLabel} — ${t('composer.attachRetry')}`
            : `${t('richAnswer.playVideo')} — ${displayLabel}`
        }
      >
        {isLoading ? (
          <Spinner size={15} />
        ) : isError ? (
          <RotateCw size={14} aria-hidden="true" />
        ) : (
          <Play size={14} aria-hidden="true" />
        )}
      </button>
      <div className="nara-video-placeholder-meta" title={displayLabel}>
        <span className="nara-video-placeholder-name">{displayLabel}</span>
        {knownSize ? (
          <span className="nara-video-placeholder-size">
            {formatAttachmentBytes(knownSize, locale)}
          </span>
        ) : !executorOnline ? (
          <span className="nara-video-placeholder-size">{t('composer.attachOffline')}</span>
        ) : null}
      </div>
      <button
        type="button"
        className={`nara-video-placeholder-dl ${downloadStatus === 'error' ? 'is-error' : ''} ${downloadStatus === 'done' ? 'is-done' : ''}`}
        disabled={downloadDisabled}
        onClick={handleDownload}
        title={downloadTooltip}
        aria-label={downloadTooltip}
      >
        {downloadIcon}
      </button>
    </div>
  );
}
