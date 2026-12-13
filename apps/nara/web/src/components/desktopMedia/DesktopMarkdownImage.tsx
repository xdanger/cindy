import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { Image as ImageIcon, RotateCw } from 'lucide-react';
import { api } from '../../api';
import { isFetchableDesktopMediaUrl } from '../../attachments';
import {
  acquireCachedRemoteMedia,
  buildRemoteThumbCacheKey,
  evictCachedRemoteMedia,
  lookupSentMediaPreview,
  peekCachedRemoteMedia,
} from '../../desktopMedia';
import { useI18n } from '../../i18n';
import { Spinner } from '../Spinner';
import type { LightboxImageTarget } from './helpers';
import {
  isPermanentRemoteMediaError,
  useRemoteMediaAutoRetry,
} from './useRemoteMediaAutoRetry';

const DIRECT_IMAGE_URL_RE = /^(?:data:image\/|blob:|https?:\/\/|\/\/[^/\\])/i;

export function useRemoteDesktopImage(opts: {
  fetchUrl: string | null;
  executorId: string;
  executorOnline: boolean;
  visible: boolean;
  enabled?: boolean;
  sha256?: string;
  cacheVersion?: string;
  hostRef: RefObject<HTMLElement | null>;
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
  const cacheKey = fetchUrl
    ? buildRemoteThumbCacheKey(executorId, fetchUrl, cacheVersion, sha256)
    : null;
  const [inView, setInView] = useState(
    () => typeof IntersectionObserver === 'undefined',
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const [resolved, setResolved] = useState<{
    url: string | null;
    source: 'sent-cache' | 'remote' | 'direct' | null;
  }>(() => {
    if (!enabled || !fetchUrl) return { url: null, source: null };
    const cached = lookupSentMediaPreview(fetchUrl, sha256);
    if (cached) return { url: cached.url, source: 'sent-cache' };
    const cachedRemote = cacheKey ? peekCachedRemoteMedia(cacheKey) : null;
    if (cachedRemote && !cachedRemote.revoke) return { url: cachedRemote.url, source: 'remote' };
    if (DIRECT_IMAGE_URL_RE.test(fetchUrl)) return { url: fetchUrl, source: 'direct' };
    return { url: null, source: null };
  });
  const resolvedUrl = resolved.url;
  const resolvedForKeyRef = useRef<string | null>(
    resolved.url && cacheKey ? cacheKey : null,
  );
  const decodeFailedKeyRef = useRef<string | null>(null);
  const autoRetriedKeyRef = useRef<string | null>(null);
  const leaseRef = useRef<{ key: string; release: () => void } | null>(null);
  const wasOfflineRef = useRef(!executorOnline);
  const [isRevocable, setIsRevocable] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryableError, setRetryableError] = useState(false);

  const releaseActiveLease = useCallback(() => {
    const active = leaseRef.current;
    if (!active) return;
    leaseRef.current = null;
    active.release();
    setIsRevocable(false);
    if (resolvedForKeyRef.current === active.key) {
      resolvedForKeyRef.current = null;
      setResolved({ url: null, source: null });
    }
  }, []);

  useEffect(() => releaseActiveLease, [releaseActiveLease]);

  useEffect(() => {
    if (!enabled || !visible) {
      if (typeof IntersectionObserver !== 'undefined') setInView(false);
      return;
    }
    if (resolvedUrl && !failed && !isRevocable) return;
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
  }, [enabled, visible, resolvedUrl, failed, isRevocable, hostRef]);

  useEffect(() => {
    if (!enabled) {
      releaseActiveLease();
      resolvedForKeyRef.current = null;
      decodeFailedKeyRef.current = null;
      autoRetriedKeyRef.current = null;
      setResolved({ url: null, source: null });
      setIsRevocable(false);
      setFailed(false);
      setRetryableError(false);
      return;
    }
    if (!fetchUrl || !cacheKey) {
      releaseActiveLease();
      resolvedForKeyRef.current = null;
      decodeFailedKeyRef.current = null;
      autoRetriedKeyRef.current = null;
      setResolved({ url: null, source: null });
      setIsRevocable(false);
      setFailed(true);
      setRetryableError(false);
      return;
    }
    if (leaseRef.current && leaseRef.current.key !== cacheKey) {
      releaseActiveLease();
    }
    if (resolvedForKeyRef.current !== null && resolvedForKeyRef.current !== cacheKey) {
      resolvedForKeyRef.current = null;
      setResolved({ url: null, source: null });
      setIsRevocable(false);
      setFailed(false);
      setRetryableError(false);
    }
    if (decodeFailedKeyRef.current !== null && decodeFailedKeyRef.current !== cacheKey) {
      decodeFailedKeyRef.current = null;
      setFailed(false);
      setRetryableError(false);
    }
    if (autoRetriedKeyRef.current !== null && autoRetriedKeyRef.current !== cacheKey) {
      autoRetriedKeyRef.current = null;
    }
    if (decodeFailedKeyRef.current === cacheKey) {
      return;
    }
    const cached = lookupSentMediaPreview(fetchUrl, sha256);
    if (cached) {
      releaseActiveLease();
      resolvedForKeyRef.current = cacheKey;
      setResolved({ url: cached.url, source: 'sent-cache' });
      setIsRevocable(false);
      setFailed(false);
      return;
    }
    if (visible && inView) {
      if (leaseRef.current?.key === cacheKey) {
        return;
      }
      const cachedRemote = acquireCachedRemoteMedia(cacheKey);
      if (cachedRemote) {
        resolvedForKeyRef.current = cacheKey;
        setResolved({ url: cachedRemote.entry.url, source: 'remote' });
        setFailed(false);
        if (cachedRemote.entry.revoke) {
          leaseRef.current = { key: cacheKey, release: cachedRemote.release };
          setIsRevocable(true);
          return;
        }
        setIsRevocable(false);
        cachedRemote.release();
        return;
      }
    } else {
      releaseActiveLease();
      const cachedNonRevocable = peekCachedRemoteMedia(cacheKey);
      if (cachedNonRevocable && !cachedNonRevocable.revoke) {
        resolvedForKeyRef.current = cacheKey;
        setResolved({ url: cachedNonRevocable.url, source: 'remote' });
        setIsRevocable(false);
        setFailed(false);
        return;
      }
    }
    if (DIRECT_IMAGE_URL_RE.test(fetchUrl)) {
      releaseActiveLease();
      resolvedForKeyRef.current = cacheKey;
      setResolved({ url: fetchUrl, source: 'direct' });
      setIsRevocable(false);
      setFailed(false);
      return;
    }
  }, [enabled, visible, inView, fetchUrl, cacheKey, sha256, retryNonce, releaseActiveLease]);

  useEffect(() => {
    if (!enabled || !fetchUrl || !cacheKey) return;
    if (resolvedForKeyRef.current === cacheKey || decodeFailedKeyRef.current === cacheKey) {
      return;
    }
    if (!isFetchableDesktopMediaUrl(fetchUrl)) {
      setFailed(true);
      setRetryableError(false);
      return;
    }
    if (!visible || !inView) {
      return;
    }
    if (!executorOnline) {
      setFailed(false);
      setRetryableError(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setFailed(false);
    setRetryableError(false);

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
        releaseActiveLease();
        if (res.revoke) {
          leaseRef.current = { key: cacheKey, release: res.revoke };
          setIsRevocable(true);
        } else {
          setIsRevocable(false);
        }
        resolvedForKeyRef.current = cacheKey;
        setResolved({ url: res.url, source: 'remote' });
        setFailed(false);
        setRetryableError(false);
      })
      .catch((error) => {
        if (active && !controller.signal.aborted) {
          setFailed(true);
          setRetryableError(!isPermanentRemoteMediaError(error));
        }
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, executorId, executorOnline, visible, inView, fetchUrl, cacheKey, sha256, cacheVersion, retryNonce, releaseActiveLease]);

  const triggerRetry = useCallback(() => {
    releaseActiveLease();
    if (cacheKey) {
      evictCachedRemoteMedia(cacheKey);
    }
    resolvedForKeyRef.current = null;
    decodeFailedKeyRef.current = null;
    setResolved({ url: null, source: null });
    setIsRevocable(false);
    setFailed(false);
    setRetryableError(false);
    setRetryNonce((n) => n + 1);
  }, [cacheKey, releaseActiveLease]);

  const canAutoRetry = Boolean(
    enabled &&
      fetchUrl &&
      cacheKey &&
      isFetchableDesktopMediaUrl(fetchUrl) &&
      !DIRECT_IMAGE_URL_RE.test(fetchUrl) &&
      executorOnline &&
      visible &&
      inView,
  );
  const { resetRetryCount } = useRemoteMediaAutoRetry({
    targetKey: cacheKey,
    canRetry: canAutoRetry,
    errored: failed,
    retryableError,
    onRetry: triggerRetry,
  });

  useEffect(() => {
    const wasOffline = wasOfflineRef.current;
    wasOfflineRef.current = !executorOnline;
    if (wasOffline && executorOnline) {
      resetRetryCount();
    }
  }, [executorOnline, resetRetryCount]);

  const markLoaded = useCallback(() => {
    autoRetriedKeyRef.current = null;
    resetRetryCount();
  }, [resetRetryCount]);

  const retry = useCallback(() => {
    autoRetriedKeyRef.current = null;
    resetRetryCount();
    triggerRetry();
  }, [resetRetryCount, triggerRetry]);

  const markFailed = useCallback(() => {
    setFailed(true);
    if (!cacheKey) {
      setRetryableError(false);
      return;
    }
    const isRemoteDesktopMedia =
      Boolean(fetchUrl) &&
      isFetchableDesktopMediaUrl(fetchUrl!) &&
      !DIRECT_IMAGE_URL_RE.test(fetchUrl!);
    if (!isRemoteDesktopMedia) {
      setRetryableError(false);
      return;
    }

    const isExpiredPresignedUrl =
      resolved.source === 'remote' &&
      Boolean(resolved.url) &&
      /^https?:\/\//i.test(resolved.url!);
    const isEvictedSentPreview =
      resolved.source === 'sent-cache' &&
      lookupSentMediaPreview(fetchUrl!, sha256)?.url !== resolved.url;

    if ((isExpiredPresignedUrl || isEvictedSentPreview) && autoRetriedKeyRef.current !== cacheKey) {
      autoRetriedKeyRef.current = cacheKey;
      releaseActiveLease();
      if (isExpiredPresignedUrl && peekCachedRemoteMedia(cacheKey)?.url === resolved.url) {
        evictCachedRemoteMedia(cacheKey);
      }
      if (resolvedForKeyRef.current === cacheKey) {
        resolvedForKeyRef.current = null;
      }
      setResolved({ url: null, source: null });
      setRetryableError(false);
      setRetryNonce((n) => n + 1);
      return;
    }

    if (isExpiredPresignedUrl) {
      releaseActiveLease();
      if (peekCachedRemoteMedia(cacheKey)?.url === resolved.url) {
        evictCachedRemoteMedia(cacheKey);
      }
      if (resolvedForKeyRef.current === cacheKey) {
        resolvedForKeyRef.current = null;
      }
      setResolved({ url: null, source: null });
      setRetryableError(true);
      return;
    }

    decodeFailedKeyRef.current = cacheKey;
    setRetryableError(false);
    releaseActiveLease();
  }, [cacheKey, fetchUrl, releaseActiveLease, resolved, sha256]);

  return { resolvedUrl, failed, retry, markFailed, markLoaded };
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
  const imgRef = useRef<HTMLImageElement | null>(null);
  const isDirect = Boolean(directUrl);
  const effectivePreviewUrl = directUrl ?? (autoPreview ? (previewFetchUrl ?? fetchUrl ?? null) : null);
  const lightboxSourceUrl = directUrl ?? fetchUrl ?? previewFetchUrl ?? null;
  const label = alt.trim() || fileName;
  const [measuredFootprint, setMeasuredFootprint] = useState<{
    key: string;
    aspectWidth: number;
    aspectHeight: number;
    preferredWidth: number;
  } | null>(null);
  const measureImgBox = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img || !effectivePreviewUrl) return;
      const rect = img.getBoundingClientRect();
      const renderedWidth = Math.round(rect.width || img.clientWidth || 0);
      const renderedHeight = Math.round(rect.height || img.clientHeight || 0);
      const aspectWidth =
        renderedWidth > 0 && renderedHeight > 0
          ? renderedWidth
          : Math.round(img.naturalWidth || 0);
      const aspectHeight =
        renderedWidth > 0 && renderedHeight > 0
          ? renderedHeight
          : Math.round(img.naturalHeight || 0);
      if (aspectWidth <= 0 || aspectHeight <= 0) return;
      const preferredWidth = Math.max(1, aspectWidth);
      setMeasuredFootprint((prev) =>
        prev &&
        prev.key === effectivePreviewUrl &&
        prev.aspectWidth === aspectWidth &&
        prev.aspectHeight === aspectHeight &&
        prev.preferredWidth === preferredWidth
          ? prev
          : { key: effectivePreviewUrl, aspectWidth, aspectHeight, preferredWidth },
      );
    },
    [effectivePreviewUrl],
  );
  const { resolvedUrl, failed, retry, markFailed, markLoaded } = useRemoteDesktopImage({
    fetchUrl: effectivePreviewUrl,
    executorId: executorId ?? '',
    executorOnline: executorOnline ?? true,
    visible: visible ?? true,
    enabled: isDirect || autoPreview,
    cacheVersion,
    hostRef,
  });

  const handleImageLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      markLoaded();
      measureImgBox(event.currentTarget);
    },
    [markLoaded, measureImgBox],
  );
  const activeFootprint =
    measuredFootprint && effectivePreviewUrl && measuredFootprint.key === effectivePreviewUrl
      ? measuredFootprint
      : null;

  useEffect(() => {
    const img = imgRef.current;
    if (!resolvedUrl || failed || !img || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      measureImgBox(img);
    });
    ro.observe(img);
    return () => {
      ro.disconnect();
    };
  }, [resolvedUrl, failed, measureImgBox]);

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
          style={
            activeFootprint
              ? {
                  width: `${activeFootprint.preferredWidth}px`,
                  maxWidth: '100%',
                  height: 'auto',
                  minHeight: 0,
                  aspectRatio: `${activeFootprint.aspectWidth} / ${activeFootprint.aspectHeight}`,
                  justifyContent: 'center',
                }
              : undefined
          }
          title={executorOnline ? t('composer.imageLoading') : t('composer.attachOffline')}
          aria-label={executorOnline ? t('composer.imageLoading') : `${label} — ${t('composer.attachOffline')}`}
        >
          {executorOnline ? (
            <Spinner size={14} />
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
          ref={imgRef}
          src={resolvedUrl}
          alt={alt}
          className="nara-md-image-img"
          loading="lazy"
          referrerPolicy={isDirect ? 'no-referrer' : undefined}
          onLoad={handleImageLoad}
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
          ref={imgRef}
          src={resolvedUrl}
          alt={alt}
          className="nara-md-image-img"
          loading="lazy"
          referrerPolicy={isDirect ? 'no-referrer' : undefined}
          onLoad={handleImageLoad}
          onError={markFailed}
        />
      </button>
    </span>
  );
}
