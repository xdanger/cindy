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
  downloadDesktopMedia,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from '../desktopMedia';
import { useI18n } from '../i18n';
import {
  buildRemoteThumbCacheKey,
  remoteMediaCache,
  sentMediaPreviewCache,
} from '../net/browserMedia';
import type { TranscriptToolMedia } from '../transcriptModel';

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
  const files = media.filter((item) => item.kind !== 'image');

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
      {files.length > 0 && (
        <div className="nara-msg-files-row">
          {files.map((item, idx) => {
            const resolved = resolveDesktopMediaTarget(item.url, mediaContext, { kindHint: 'file' });
            if (resolved.kind !== 'desktop-file' && resolved.kind !== 'desktop-image') {
              return null;
            }
            const mediaKind =
              item.kind === 'video'
                ? 'video'
                : item.kind === 'audio'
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
