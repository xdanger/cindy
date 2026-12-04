import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle,
  Check,
  Download,
  File as FileIcon,
  FileAudio,
  FileCode,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image as ImageIcon,
  Loader2,
  Play,
  RotateCw,
} from 'lucide-react';
import { api } from '../api';
import {
  categorizeAttachment,
  formatAttachmentBytes,
  isFetchableDesktopMediaUrl,
  type NaraAttachmentCategory,
} from '../attachments';
import {
  applyBrowserDownloadSizeCap,
  downloadDesktopMedia,
  downloadResolvedUrl,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from '../desktopMedia';
import { useI18n } from '../i18n';
import {
  buildRemoteThumbCacheKey,
  buildRemoteVideoCacheKey,
  isMediaPreflightUnsupportedError,
  parseMediaExceedsMaxBytesError,
  remoteMediaCache,
  remoteVideoCache,
  sentMediaPreviewCache,
} from '../net/browserMedia';
import type { TranscriptToolMedia } from '../transcriptModel';

/** Auto-preview cap for managed Desktop videos (`cindy-media://`, `xdt-video://`). Larger videos stay click-to-play. */
export const VIDEO_AUTO_PREVIEW_MAX_BYTES = 24 * 1024 * 1024;

export function isManagedVideoUrl(url: string | undefined | null): boolean {
  return Boolean(url && (url.startsWith('cindy-media://') || url.startsWith('xdt-video://')));
}

export interface LightboxImageTarget {
  /** Original image source URL (Desktop media URL, `https://`, `blob:`, or `data:`). */
  url: string;
  /** Optional already-loaded thumbnail/preview URL shown immediately while original loads. */
  previewUrl?: string;
  name: string;
  executorId?: string;
  executorOnline?: boolean;
  sha256?: string;
  isLocalPreview?: boolean;
}

export function MediaCategoryIcon({
  category,
  mediaKind,
  size = 13,
}: {
  category?: NaraAttachmentCategory;
  mediaKind?: 'video' | 'audio' | 'file';
  size?: number;
}) {
  if (mediaKind === 'video') return <FileVideo size={size} />;
  if (mediaKind === 'audio') return <FileAudio size={size} />;
  switch (category) {
    case 'image':
      return <ImageIcon size={size} />;
    case 'pdf':
      return <FileText size={size} />;
    case 'office':
      return <FileSpreadsheet size={size} />;
    case 'text':
      return <FileCode size={size} />;
    default:
      return <FileIcon size={size} />;
  }
}

const DIRECT_IMAGE_URL_RE = /^(?:data:image\/|blob:|https?:\/\/|\/\/[^/\\])/i;

export function useRemoteDesktopImage(opts: {
  fetchUrl: string | null;
  executorId: string;
  executorOnline: boolean;
  visible: boolean;
  enabled?: boolean;
  sha256?: string;
  cacheVersion?: string;
  hostRef: React.RefObject<HTMLElement | null>;
}) {
  const {
    fetchUrl,
    executorId,
    executorOnline,
    visible,
    enabled = true,
    sha256,
    cacheVersion,
    hostRef,
  } = opts;
  const cacheKey = fetchUrl ? buildRemoteThumbCacheKey(executorId, fetchUrl, cacheVersion) : null;
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(() => {
    if (!enabled || !fetchUrl) return null;
    const cached = sentMediaPreviewCache.lookup(fetchUrl, sha256);
    if (cached) return cached.url;
    const cachedRemote = cacheKey ? remoteMediaCache.get(cacheKey) : null;
    if (cachedRemote) return cachedRemote.url;
    if (DIRECT_IMAGE_URL_RE.test(fetchUrl)) return fetchUrl;
    return null;
  });
  const resolvedForKeyRef = useRef<string | null>(
    resolvedUrl && cacheKey ? cacheKey : null,
  );
  const [failed, setFailed] = useState(false);

  // Track viewport intersection while unresolved so offscreen rows do not burst-fetch.
  useEffect(() => {
    if (!enabled || !visible) {
      if (typeof IntersectionObserver !== 'undefined') setInView(false);
      return;
    }
    if (resolvedUrl && !failed) return;
    if (typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const el = hostRef.current;
    if (!el) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (latest) {
          setInView(latest.isIntersecting);
        }
      },
      { rootMargin: '240px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled, visible, resolvedUrl, failed, hostRef]);

  useEffect(() => {
    if (!enabled) {
      resolvedForKeyRef.current = null;
      setResolvedUrl(null);
      setFailed(false);
      return;
    }
    if (!fetchUrl || !cacheKey) {
      resolvedForKeyRef.current = null;
      setResolvedUrl(null);
      setFailed(true);
      return;
    }
    const cached = sentMediaPreviewCache.lookup(fetchUrl, sha256);
    if (cached) {
      resolvedForKeyRef.current = cacheKey;
      setResolvedUrl(cached.url);
      setFailed(false);
      return;
    }
    const cachedRemote = remoteMediaCache.get(cacheKey);
    if (cachedRemote) {
      resolvedForKeyRef.current = cacheKey;
      setResolvedUrl(cachedRemote.url);
      setFailed(false);
      return;
    }
    if (DIRECT_IMAGE_URL_RE.test(fetchUrl)) {
      resolvedForKeyRef.current = cacheKey;
      setResolvedUrl(fetchUrl);
      setFailed(false);
      return;
    }
    if (resolvedForKeyRef.current === cacheKey && !failed) {
      return;
    }
    if (!isFetchableDesktopMediaUrl(fetchUrl)) {
      setFailed(true);
      return;
    }
    if (!visible || !inView) {
      return;
    }
    if (!executorOnline) {
      setFailed(false);
      return;
    }

    const controller = new AbortController();
    let revoke: (() => void) | undefined;
    let active = true;
    setFailed(false);

    void api
      .fetchRemoteMedia(executorId, fetchUrl, {
        thumbnail: true,
        sha256,
        cacheVersion,
        signal: controller.signal,
      })
      .then((res) => {
        if (!active) {
          res.revoke?.();
          return;
        }
        revoke = res.revoke;
        resolvedForKeyRef.current = cacheKey;
        setResolvedUrl(res.url);
        setFailed(false);
      })
      .catch(() => {
        if (active && !controller.signal.aborted) {
          setFailed(true);
        }
      });

    return () => {
      active = false;
      controller.abort();
      if (revoke) {
        revoke();
        if (resolvedForKeyRef.current === cacheKey) {
          resolvedForKeyRef.current = null;
          setResolvedUrl(null);
        }
      }
    };
  }, [enabled, executorId, executorOnline, visible, inView, fetchUrl, cacheKey, sha256, cacheVersion, retryNonce]);

  const retry = useCallback(() => {
    if (cacheKey) {
      remoteMediaCache.delete(cacheKey);
    }
    resolvedForKeyRef.current = null;
    setResolvedUrl(null);
    setFailed(false);
    setRetryNonce((n) => n + 1);
  }, [cacheKey]);

  const markFailed = useCallback(() => {
    setFailed(true);
  }, []);

  return { resolvedUrl, failed, retry, markFailed };
}

export function DesktopMarkdownImage({
  fetchUrl,
  previewFetchUrl,
  directUrl,
  autoPreview = true,
  alt,
  fileName,
  executorId,
  executorOnline,
  visible,
  cacheVersion,
  insideLink = false,
  onPreviewImage,
}: {
  fetchUrl?: string;
  previewFetchUrl?: string;
  directUrl?: string;
  autoPreview?: boolean;
  alt: string;
  fileName: string;
  executorId?: string;
  executorOnline?: boolean;
  visible?: boolean;
  cacheVersion?: string;
  insideLink?: boolean;
  onPreviewImage?: (target: LightboxImageTarget) => void;
}) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const isDirect = Boolean(directUrl);
  const effectivePreviewUrl = directUrl ?? (autoPreview ? (previewFetchUrl ?? fetchUrl ?? null) : null);
  const lightboxSourceUrl = directUrl ?? fetchUrl ?? previewFetchUrl ?? null;
  const label = alt.trim() || fileName;

  const { resolvedUrl, failed, retry, markFailed } = useRemoteDesktopImage({
    fetchUrl: effectivePreviewUrl,
    executorId: executorId ?? '',
    executorOnline: executorOnline ?? true,
    visible: visible ?? true,
    enabled: isDirect || autoPreview,
    cacheVersion,
    hostRef,
  });

  // Unverified out-of-workdir or non-image local paths require an explicit user click.
  if (!isDirect && !autoPreview) {
    if (insideLink || !onPreviewImage || !lightboxSourceUrl) {
      return (
        <span ref={hostRef} className="nara-md-image-slot">
          <span className="nara-msg-attach-chip is-fallback" title={label}>
            <ImageIcon size={13} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{label}</span>
          </span>
        </span>
      );
    }
    return (
      <span ref={hostRef} className="nara-md-image-slot">
        <button
          type="button"
          className="nara-msg-attach-chip is-downloadable"
          disabled={!executorOnline}
          onClick={() =>
            onPreviewImage({
              url: lightboxSourceUrl,
              name: fileName || label,
              executorId,
              executorOnline,
              isLocalPreview: false,
            })
          }
          title={executorOnline ? label : `${label} — ${t('composer.attachOffline')}`}
          aria-label={label}
        >
          <ImageIcon size={13} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{label}</span>
        </button>
      </span>
    );
  }

  if (failed) {
    if (insideLink) {
      return (
        <span ref={hostRef} className="nara-md-image-slot">
          <span className="nara-msg-attach-chip is-fallback" title={label}>
            <ImageIcon size={13} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{label}</span>
          </span>
        </span>
      );
    }
    const canOpenOriginal = Boolean(
      onPreviewImage && lightboxSourceUrl && (isDirect || executorOnline),
    );
    if (canOpenOriginal && lightboxSourceUrl) {
      return (
        <span ref={hostRef} className="nara-md-image-slot">
          <button
            type="button"
            className="nara-msg-attach-chip is-fallback is-downloadable"
            onClick={() =>
              onPreviewImage!({
                url: lightboxSourceUrl,
                name: fileName || label,
                executorId,
                executorOnline,
                isLocalPreview: isDirect || !isFetchableDesktopMediaUrl(lightboxSourceUrl),
              })
            }
            title={label}
            aria-label={label}
          >
            <ImageIcon size={13} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{label}</span>
          </button>
          <button
            type="button"
            className="nara-msg-attach-chip-retry-btn"
            onClick={retry}
            title={t('composer.attachRetry')}
            aria-label={t('composer.attachRetry')}
          >
            <RotateCw size={11.5} aria-hidden="true" />
          </button>
        </span>
      );
    }
    return (
      <span ref={hostRef} className="nara-md-image-slot">
        <button
          type="button"
          className="nara-msg-attach-chip is-fallback is-retryable"
          onClick={retry}
          title={`${label} — ${t('composer.attachRetry')}`}
          aria-label={`${label} — ${t('composer.attachRetry')}`}
        >
          <ImageIcon size={13} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{label}</span>
          <RotateCw size={11.5} className="nara-msg-attach-chip-retry" aria-hidden="true" />
        </button>
      </span>
    );
  }

  if (!resolvedUrl) {
    return (
      <span ref={hostRef} className="nara-md-image-slot">
        <span
          className={`nara-md-image-placeholder ${executorOnline ? 'is-loading' : 'is-offline'}`}
          title={executorOnline ? t('composer.imageLoading') : t('composer.attachOffline')}
          aria-label={executorOnline ? t('composer.imageLoading') : `${label} — ${t('composer.attachOffline')}`}
        >
          {executorOnline ? (
            <span className="nara-spin" aria-hidden="true">
              <Loader2 size={14} />
            </span>
          ) : (
            <ImageIcon size={14} aria-hidden="true" />
          )}
          <span className="nara-md-image-placeholder-label">{label}</span>
        </span>
      </span>
    );
  }

  const handleOpen = () => {
    if (!onPreviewImage) return;
    onPreviewImage({
      url: lightboxSourceUrl ?? resolvedUrl,
      previewUrl: resolvedUrl,
      name: fileName || label,
      executorId,
      executorOnline,
      isLocalPreview:
        isDirect || !lightboxSourceUrl || !isFetchableDesktopMediaUrl(lightboxSourceUrl),
    });
  };

  if (insideLink || !onPreviewImage) {
    return (
      <span ref={hostRef} className="nara-md-image-slot">
        <img
          src={resolvedUrl}
          alt={alt}
          className="nara-md-image-img"
          loading="lazy"
          referrerPolicy={isDirect ? 'no-referrer' : undefined}
          onError={markFailed}
        />
      </span>
    );
  }

  return (
    <span ref={hostRef} className="nara-md-image-slot">
      <button
        type="button"
        className="nara-md-image-btn"
        onClick={handleOpen}
        title={label}
        aria-label={label}
      >
        <img
          src={resolvedUrl}
          alt={alt}
          className="nara-md-image-img"
          loading="lazy"
          referrerPolicy={isDirect ? 'no-referrer' : undefined}
          onError={markFailed}
        />
      </button>
    </span>
  );
}

type DownloadStatus = 'idle' | 'downloading' | 'done' | 'error';

export function DesktopFileDownloadButton({
  executorId,
  executorOnline,
  fetchUrl,
  fileName,
  size,
  sha256,
  mediaKind = 'file',
  variant = 'chip',
  children,
}: {
  executorId: string;
  executorOnline: boolean;
  fetchUrl: string;
  fileName: string;
  size?: number;
  sha256?: string;
  mediaKind?: 'video' | 'audio' | 'file';
  variant?: 'chip' | 'inline-link';
  children?: ReactNode;
}) {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<DownloadStatus>('idle');
  const abortRef = useRef<AbortController | null>(null);
  const doneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (doneTimerRef.current !== null) clearTimeout(doneTimerRef.current);
    };
  }, []);

  const handleDownload = useCallback(() => {
    if (status === 'downloading') return;
    if (!executorOnline && !sentMediaPreviewCache.lookup(fetchUrl, sha256)) return;

    abortRef.current?.abort();
    if (doneTimerRef.current !== null) {
      clearTimeout(doneTimerRef.current);
      doneTimerRef.current = null;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setStatus('downloading');

    void downloadDesktopMedia({
      executorId,
      fetchUrl,
      fileName,
      sha256,
      signal: controller.signal,
    })
      .then(() => {
        if (controller.signal.aborted) return;
        setStatus('done');
        doneTimerRef.current = setTimeout(() => {
          doneTimerRef.current = null;
          setStatus('idle');
        }, 1800);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setStatus('error');
      });
  }, [executorId, executorOnline, fetchUrl, fileName, sha256, status]);

  const hasLocalCached = Boolean(sentMediaPreviewCache.lookup(fetchUrl, sha256));
  const disabled = status === 'downloading' || (!executorOnline && !hasLocalCached);
  const category = categorizeAttachment(fileName);

  const tooltip =
    status === 'downloading'
      ? t('composer.attachDownloading')
      : status === 'error'
        ? t('composer.attachDownloadFailed')
        : !executorOnline && !hasLocalCached
          ? `${fileName} — ${t('composer.attachOffline')}`
          : size
            ? `${t('composer.attachDownload', { name: fileName })} · ${formatAttachmentBytes(size, locale)}`
            : t('composer.attachDownload', { name: fileName });

  const trailingIcon =
    status === 'downloading' ? (
      <span className="nara-spin nara-msg-attach-chip-action" aria-hidden="true">
        <Loader2 size={11.5} />
      </span>
    ) : status === 'done' ? (
      <span className="nara-msg-attach-chip-action is-done" aria-hidden="true">
        <Check size={11.5} />
      </span>
    ) : status === 'error' ? (
      <span className="nara-msg-attach-chip-action is-error" aria-hidden="true">
        <AlertCircle size={11.5} />
      </span>
    ) : (
      <span className="nara-msg-attach-chip-action" aria-hidden="true">
        <Download size={11.5} />
      </span>
    );

  if (variant === 'inline-link') {
    return (
      <button
        type="button"
        className={`nara-md-file-link ${status === 'error' ? 'is-error' : ''} ${status === 'downloading' ? 'is-downloading' : ''}`}
        disabled={disabled}
        onClick={handleDownload}
        title={tooltip}
        aria-label={tooltip}
      >
        <span className="nara-md-file-link-icon" aria-hidden="true">
          <MediaCategoryIcon category={category} mediaKind={mediaKind} size={12.5} />
        </span>
        <span className="nara-md-file-link-text">{children ?? fileName}</span>
        {trailingIcon}
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`nara-msg-attach-chip is-downloadable ${status === 'error' ? 'is-error' : ''} ${status === 'downloading' ? 'is-downloading' : ''}`}
      disabled={disabled}
      onClick={handleDownload}
      title={tooltip}
      aria-label={tooltip}
    >
      <span className="nara-msg-attach-chip-icon" aria-hidden="true">
        <MediaCategoryIcon category={category} mediaKind={mediaKind} size={12.5} />
      </span>
      <span className="nara-msg-attach-chip-name">{children ?? fileName}</span>
      {size ? (
        <span className="nara-msg-attach-chip-size">{formatAttachmentBytes(size, locale)}</span>
      ) : null}
      {trailingIcon}
    </button>
  );
}

type VideoPreviewPhase = 'idle' | 'loading' | 'ready' | 'oversize' | 'error';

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
  const cacheKey = buildRemoteVideoCacheKey(executorId, fetchUrl, cacheVersion);
  const displayLabel = label?.trim() || fileName;

  const releaseLease = useCallback(() => {
    const release = leaseReleaseRef.current;
    leaseReleaseRef.current = null;
    release?.();
  }, []);

  const acquireCached = useCallback((): {
    entry: { url: string; mimeType: string; size: number; expiresAt?: number };
    release: (() => void) | null;
  } | null => {
    const sent = sentMediaPreviewCache.lookup(fetchUrl);
    if (sent) {
      return {
        entry: { url: sent.url, mimeType: sent.mimeType, size: sent.size },
        release: null,
      };
    }
    const acquired = remoteVideoCache.acquire(cacheKey);
    if (acquired) {
      return {
        entry: {
          url: acquired.entry.url,
          mimeType: acquired.entry.mimeType,
          size: acquired.entry.size,
          expiresAt: acquired.entry.expiresAt,
        },
        release: acquired.release,
      };
    }
    return null;
  }, [fetchUrl, cacheKey]);

  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const [docVisible, setDocVisible] = useState(
    () => typeof document === 'undefined' || !document.hidden,
  );
  const [resolved, setResolved] = useState<{
    url: string;
    mimeType: string;
    size: number;
    expiresAt?: number;
  } | null>(null);
  const mountedRef = useRef(true);
  const currentKeyRef = useRef(cacheKey);
  currentKeyRef.current = cacheKey;
  const resolvedForKeyRef = useRef<string | null>(null);
  const manualForKeyRef = useRef<string | null>(null);
  const savedPlaybackTimeRef = useRef<{ key: string; time: number } | null>(null);
  const [phase, setPhase] = useState<VideoPreviewPhase>('idle');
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

  // Reset local state and acquire any cached lease when source changes.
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
    setAutoPlay(false);
  }, [acquireCached, cacheKey, releaseLease]);

  // Keep viewport intersection tracked even after resolving so off-screen clips release their
  // cache lease and stay within the 96 MiB video cache budget while transcript rows stay mounted.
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

  // Release the pinned video lease when a clip scrolls out of view so LRU eviction can free its blob,
  // saving the current playback timestamp so returning restores where the viewer left off.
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

  // Pause inline video when the chat panel is hidden (e.g. switching feature tabs).
  useEffect(() => {
    if (!visible) {
      videoRef.current?.pause();
    }
  }, [visible]);

  // Track browser-tab visibility: pause playing video and cancel background auto-loads when hidden.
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

  // Cancel an in-flight click-to-play preview load when the viewer leaves the panel, browser tab,
  // or viewport so it does not occupy the per-device transfer queue in the background. Any
  // independent Download consumer that joined the same in-flight transfer continues via refcounting.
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

  // Auto-load bounded managed video previews when scrolled into view; abort when leaving view/tab/unmounting.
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
      setPhase('error');
      return;
    }

    let active = true;
    const controller = new AbortController();
    setPhase('loading');
    const boundedUrl = applyBrowserDownloadSizeCap(fetchUrl, VIDEO_AUTO_PREVIEW_MAX_BYTES);

    void remoteVideoCache
      .acquireOrLoad(
        cacheKey,
        (sharedSignal) =>
          api.fetchRemoteMedia(executorId, boundedUrl, {
            thumbnail: false,
            maxBytes: VIDEO_AUTO_PREVIEW_MAX_BYTES,
            requireBoundedPreflight: true,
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
        setResolved({
          url: acquired.entry.url,
          mimeType: acquired.entry.mimeType,
          size: acquired.entry.size,
          expiresAt: acquired.entry.expiresAt,
        });
        setKnownSize(acquired.entry.size);
        setPhase('ready');
      })
      .catch((error) => {
        if (!active || !mountedRef.current || currentKeyRef.current !== cacheKey) return;
        const oversize = parseMediaExceedsMaxBytesError(error);
        if (oversize) {
          manualForKeyRef.current = cacheKey;
          setKnownSize(oversize.size);
          setPhase('oversize');
          return;
        }
        if (isMediaPreflightUnsupportedError(error)) {
          manualForKeyRef.current = cacheKey;
          setKnownSize(undefined);
          setPhase('oversize');
          return;
        }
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
      setPhase('ready');
      return;
    }
    if (!executorOnline) return;
    const targetKey = cacheKey;
    explicitAbortRef.current?.abort();
    const controller = new AbortController();
    explicitAbortRef.current = controller;
    setPhase('loading');
    setAutoPlay(true);
    const boundedUrl = applyBrowserDownloadSizeCap(fetchUrl);
    void remoteVideoCache
      .acquireOrLoad(
        targetKey,
        (sharedSignal) =>
          api.fetchRemoteMedia(executorId, boundedUrl, {
            thumbnail: false,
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
        setResolved({
          url: acquired.entry.url,
          mimeType: acquired.entry.mimeType,
          size: acquired.entry.size,
          expiresAt: acquired.entry.expiresAt,
        });
        setKnownSize(acquired.entry.size);
        setPhase('ready');
      })
      .catch(() => {
        if (
          controller.signal.aborted ||
          !mountedRef.current ||
          currentKeyRef.current !== targetKey
        ) {
          return;
        }
        setAutoPlay(false);
        setPhase('error');
      })
      .finally(() => {
        if (explicitAbortRef.current === controller) {
          explicitAbortRef.current = null;
        }
      });
  }, [phase, executorOnline, acquireCached, releaseLease, fetchUrl, cacheKey, executorId]);

  const handleRetry = useCallback(() => {
    releaseLease();
    remoteVideoCache.delete(cacheKey);
    resolvedForKeyRef.current = null;
    manualForKeyRef.current = null;
    savedPlaybackTimeRef.current = null;
    setResolved(null);
    setAutoPlay(false);
    if (shouldAutoPreview) {
      setPhase('idle');
      setRetryNonce((n) => n + 1);
    } else {
      handleExplicitPlay();
    }
  }, [cacheKey, shouldAutoPreview, handleExplicitPlay, releaseLease]);

  const handleDownload = useCallback(() => {
    if (downloadStatus === 'downloading') return;
    if (!resolved && !executorOnline && !sentMediaPreviewCache.lookup(fetchUrl)) return;

    downloadAbortRef.current?.abort();
    if (downloadDoneTimerRef.current !== null) {
      clearTimeout(downloadDoneTimerRef.current);
      downloadDoneTimerRef.current = null;
    }

    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadStatus('downloading');

    const runDownload = async () => {
      const freshDownload = () =>
        downloadDesktopMedia({
          executorId,
          fetchUrl,
          fileName,
          signal: controller.signal,
        });

      const isUnexpired = (entry: { expiresAt?: number }) =>
        entry.expiresAt === undefined || Date.now() < entry.expiresAt;

      if (resolved && isUnexpired(resolved)) {
        try {
          await downloadResolvedUrl(resolved.url, fileName, {
            mimeType: resolved.mimeType,
            signal: controller.signal,
          });
          return;
        } catch (err) {
          if (
            controller.signal.aborted ||
            resolved.url.startsWith('blob:') ||
            resolved.url.startsWith('data:')
          ) {
            throw err;
          }
          // Remote presigned OSS URL may have expired or been rejected; refresh once.
          remoteVideoCache.delete(cacheKey);
          await freshDownload();
          return;
        }
      }

      if (resolved && !isUnexpired(resolved)) {
        remoteVideoCache.delete(cacheKey);
        await freshDownload();
        return;
      }

      // Reuse a cached video entry even from an idle placeholder (e.g. after offscreen release).
      const cached = acquireCached();
      if (cached) {
        try {
          if (isUnexpired(cached.entry)) {
            await downloadResolvedUrl(cached.entry.url, fileName, {
              mimeType: cached.entry.mimeType,
              signal: controller.signal,
            });
            return;
          }
          remoteVideoCache.delete(cacheKey);
        } catch (err) {
          if (
            controller.signal.aborted ||
            cached.entry.url.startsWith('blob:') ||
            cached.entry.url.startsWith('data:')
          ) {
            throw err;
          }
          remoteVideoCache.delete(cacheKey);
        } finally {
          cached.release?.();
        }
      }

      // Join an already-running preview load before starting a duplicate full transfer.
      if (phase === 'loading') {
        try {
          const joined = await remoteVideoCache.joinInFlight(cacheKey, controller.signal);
          if (joined) {
            try {
              if (isUnexpired(joined.entry)) {
                await downloadResolvedUrl(joined.entry.url, fileName, {
                  mimeType: joined.entry.mimeType,
                  signal: controller.signal,
                });
                return;
              }
            } finally {
              joined.release();
            }
          }
        } catch (err) {
          if (controller.signal.aborted) throw err;
          // Preview failed (e.g. exceeded auto-preview cap): fall through to full download.
        }
      }

      await freshDownload();
    };

    void runDownload()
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
    resolved,
    phase,
    executorOnline,
    fetchUrl,
    fileName,
    executorId,
    cacheKey,
    acquireCached,
  ]);

  const downloadDisabled =
    downloadStatus === 'downloading' ||
    (!resolved && !executorOnline && !sentMediaPreviewCache.lookup(fetchUrl));
  const downloadTooltip =
    downloadStatus === 'downloading'
      ? t('composer.attachDownloading')
      : downloadStatus === 'error'
        ? t('composer.attachDownloadFailed')
        : !resolved && !executorOnline
          ? `${fileName} — ${t('composer.attachOffline')}`
          : t('composer.attachDownload', { name: fileName });

  const downloadIcon =
    downloadStatus === 'downloading' ? (
      <span className="nara-spin" aria-hidden="true">
        <Loader2 size={13} />
      </span>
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
                // Ignore unseekable streams.
              }
              savedPlaybackTimeRef.current = null;
            }
          }}
          onError={() => {
            releaseLease();
            remoteVideoCache.delete(cacheKey);
            resolvedForKeyRef.current = null;
            setResolved(null);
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
  const canPlay =
    executorOnline || Boolean(sentMediaPreviewCache.lookup(fetchUrl) || remoteVideoCache.get(cacheKey));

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
          <span className="nara-spin" aria-hidden="true">
            <Loader2 size={15} />
          </span>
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

export function ToolMediaStrip({
  media,
  mediaContext,
  visible,
  cacheScope,
  onPreviewImage,
}: {
  media: readonly TranscriptToolMedia[];
  mediaContext: DesktopMediaContext;
  visible: boolean;
  cacheScope?: string;
  onPreviewImage: (target: LightboxImageTarget) => void;
}) {
  if (media.length === 0) return null;

  const images = media.filter((item) => item.kind === 'image');
  const videos = media.filter((item) => item.kind === 'video');
  const files = media.filter((item) => item.kind !== 'image' && item.kind !== 'video');

  return (
    <div className="nara-tool-media">
      {images.length > 0 && (
        <div className="nara-msg-images-grid">
          {images.map((item, idx) => {
            const resolved = resolveDesktopMediaTarget(item.url, mediaContext, { kindHint: 'image' });
            const fetchUrl =
              resolved.kind === 'desktop-image' || resolved.kind === 'desktop-file'
                ? resolved.fetchUrl
                : undefined;
            const previewFetchUrl =
              resolved.kind === 'desktop-image' ? resolved.previewFetchUrl : undefined;
            const autoPreview =
              resolved.kind === 'desktop-image' ? resolved.autoPreview : true;
            const directUrl = resolved.kind === 'direct-image' ? resolved.url : undefined;
            const name =
              item.name ||
              (resolved.kind === 'desktop-image' ||
              resolved.kind === 'desktop-file' ||
              resolved.kind === 'direct-image'
                ? resolved.fileName
                : 'image');
            return (
              <DesktopMarkdownImage
                key={`${item.url}-${idx}`}
                fetchUrl={fetchUrl}
                previewFetchUrl={previewFetchUrl}
                directUrl={directUrl}
                autoPreview={autoPreview}
                alt={name}
                fileName={name}
                executorId={mediaContext.executorId}
                executorOnline={mediaContext.executorOnline}
                visible={visible}
                cacheVersion={cacheScope}
                onPreviewImage={onPreviewImage}
              />
            );
          })}
        </div>
      )}
      {videos.length > 0 && (
        <div className={`nara-msg-videos-grid ${videos.length > 1 ? 'is-multi' : ''}`}>
          {videos.map((item, idx) => {
            const resolved = resolveDesktopMediaTarget(item.url, mediaContext, { kindHint: 'file' });
            if (resolved.kind !== 'desktop-file' && resolved.kind !== 'desktop-image') {
              return null;
            }
            const name = item.name || resolved.fileName;
            return (
              <DesktopVideoPreview
                key={`${item.url}-${idx}`}
                executorId={mediaContext.executorId}
                executorOnline={mediaContext.executorOnline}
                fetchUrl={resolved.fetchUrl}
                fileName={name}
                visible={visible}
                cacheVersion={cacheScope}
              />
            );
          })}
        </div>
      )}
      {files.length > 0 && (
        <div className="nara-msg-files-row">
          {files.map((item, idx) => {
            const resolved = resolveDesktopMediaTarget(item.url, mediaContext, { kindHint: 'file' });
            if (resolved.kind !== 'desktop-file' && resolved.kind !== 'desktop-image') {
              return null;
            }
            const mediaKind =
              item.kind === 'audio'
                ? 'audio'
                : resolved.kind === 'desktop-file'
                  ? resolved.mediaKind
                  : 'file';
            return (
              <DesktopFileDownloadButton
                key={`${item.url}-${idx}`}
                executorId={mediaContext.executorId}
                executorOnline={mediaContext.executorOnline}
                fetchUrl={resolved.fetchUrl}
                fileName={item.name || resolved.fileName}
                mediaKind={mediaKind}
                variant="chip"
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
