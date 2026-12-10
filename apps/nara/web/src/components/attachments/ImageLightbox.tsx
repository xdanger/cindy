import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Download, ExternalLink, X } from 'lucide-react';
import { Spinner } from '../Spinner';
import { useModalFocusScope } from '../useModalFocusScope';
import { api } from '../../api';
import { isFetchableDesktopMediaUrl } from '../../attachments';
import {
  applyBrowserDownloadSizeCap,
  downloadDesktopMedia,
  downloadResolvedUrl,
  lookupSentMediaPreview,
} from '../../desktopMedia';
import { useI18n } from '../../i18n';
import type { LightboxImageTarget } from '../DesktopMediaViews';

const DIRECT_BROWSER_IMAGE_URL_RE = /^(?:data:image\/|blob:|https?:\/\/|\/\/[^/\\])/i;
const EXTERNAL_WEB_URL_RE = /^(?:https?:\/\/|\/\/[^/\\])/i;
const HTTP_URL_RE = /^https?:\/\//i;

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const onAbort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function ImageLightbox({
  target,
  onClose,
}: {
  target: LightboxImageTarget | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const hadTargetRef = useRef(false);
  const [src, setSrc] = useState<string | null>(null);
  const [fullResSrc, setFullResSrc] = useState<{ url: string; mimeType?: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [downloadStatus, setDownloadStatus] = useState<'idle' | 'downloading' | 'done' | 'error'>(
    'idle',
  );
  const downloadAbortRef = useRef<AbortController | null>(null);
  const downloadDoneTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightFullResRef = useRef<Promise<{ url: string; mimeType?: string }> | null>(null);

  useModalFocusScope(dialogRef, onClose, closeBtnRef, {
    enabled: target !== null,
    resetKey: target,
    capture: false,
    ignoreDefaultPrevented: true,
    stopEscapePropagation: false,
  });

  useEffect(() => {
    if (!target) {
      if (hadTargetRef.current) {
        hadTargetRef.current = false;
        downloadAbortRef.current?.abort();
        downloadAbortRef.current = null;
        if (downloadDoneTimerRef.current !== null) {
          clearTimeout(downloadDoneTimerRef.current);
          downloadDoneTimerRef.current = null;
        }
        setSrc(null);
        setFullResSrc(null);
        setLoading(false);
        setFailed(false);
        setDownloadStatus('idle');
      }
      return;
    }
    hadTargetRef.current = true;
    setDownloadStatus('idle');
  }, [target]);

  useEffect(() => {
    if (!target) return;
    setFullResSrc(null);
    inFlightFullResRef.current = null;

    const cached = lookupSentMediaPreview(target.url, target.sha256);
    if (cached) {
      setSrc(cached.url);
      setFullResSrc({ url: cached.url, mimeType: cached.mimeType });
      setLoading(false);
      setFailed(false);
      return;
    }

    const isDirectBrowserUrl = DIRECT_BROWSER_IMAGE_URL_RE.test(target.url);
    if (target.isLocalPreview || isDirectBrowserUrl) {
      const displayUrl = target.previewUrl || (isDirectBrowserUrl ? target.url : null);
      const downloadableUrl = isDirectBrowserUrl ? target.url : displayUrl;
      setSrc(displayUrl);
      setFullResSrc(downloadableUrl ? { url: downloadableUrl } : null);
      setLoading(false);
      setFailed(!displayUrl);
      return;
    }

    const hasPreview = Boolean(target.previewUrl);
    if (hasPreview) {
      setSrc(target.previewUrl!);
      setLoading(false);
      setFailed(false);
    }

    if (!target.executorId || !isFetchableDesktopMediaUrl(target.url)) {
      if (!hasPreview) {
        setSrc(null);
        setLoading(false);
        setFailed(true);
      }
      return;
    }

    if (target.executorOnline === false) {
      if (!hasPreview) {
        setSrc(null);
        setLoading(false);
        setFailed(true);
      }
      return;
    }

    const controller = new AbortController();
    let revoke: (() => void) | undefined;
    let active = true;
    if (!hasPreview) {
      setLoading(true);
      setFailed(false);
    }

    const fullResWork = api
      .fetchRemoteMedia(target.executorId, applyBrowserDownloadSizeCap(target.url), {
        thumbnail: false,
        sha256: target.sha256,
        signal: controller.signal,
      })
      .then((res) => {
        if (!active) {
          res.revoke?.();
          throw new DOMException('Aborted', 'AbortError');
        }
        revoke = res.revoke;
        const resolved = { url: res.url, mimeType: res.mimeType };
        setSrc(res.url);
        setFullResSrc(resolved);
        setLoading(false);
        setFailed(false);
        return resolved;
      });

    inFlightFullResRef.current = fullResWork;

    void fullResWork
      .catch(() => {
        if (!active || controller.signal.aborted) return;
        if (!hasPreview) {
          void api
            .fetchRemoteMedia(target.executorId!, applyBrowserDownloadSizeCap(target.url), {
              thumbnail: true,
              sha256: target.sha256,
              signal: controller.signal,
            })
            .then((thumb) => {
              if (!active) {
                thumb.revoke?.();
                return;
              }
              revoke = thumb.revoke;
              setSrc(thumb.url);
              setLoading(false);
              setFailed(false);
            })
            .catch(() => {
              if (active && !controller.signal.aborted) {
                setLoading(false);
                setFailed(true);
              }
            });
        }
      })
      .finally(() => {
        if (inFlightFullResRef.current === fullResWork) {
          inFlightFullResRef.current = null;
        }
      });

    return () => {
      active = false;
      if (inFlightFullResRef.current === fullResWork) {
        inFlightFullResRef.current = null;
      }
      controller.abort();
      revoke?.();
    };
  }, [target]);

  const handleDownload = useCallback(() => {
    if (!target || downloadStatus === 'downloading') return;
    downloadAbortRef.current?.abort();
    if (downloadDoneTimerRef.current !== null) {
      clearTimeout(downloadDoneTimerRef.current);
      downloadDoneTimerRef.current = null;
    }

    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadStatus('downloading');

    const isRemoteDesktopSource = Boolean(
      target.executorId && isFetchableDesktopMediaUrl(target.url),
    );
    const canFetchOriginalFromDesktop = isRemoteDesktopSource && target.executorOnline !== false;

    const work = fullResSrc
      ? downloadResolvedUrl(fullResSrc.url, target.name, {
          mimeType: fullResSrc.mimeType,
          signal: controller.signal,
        }).catch((err) => {
          if (
            !controller.signal.aborted &&
            canFetchOriginalFromDesktop &&
            HTTP_URL_RE.test(fullResSrc.url)
          ) {
            setFullResSrc(null);
            return downloadDesktopMedia({
              executorId: target.executorId!,
              fetchUrl: target.url,
              fileName: target.name,
              sha256: target.sha256,
              signal: controller.signal,
            });
          }
          throw err;
        })
      : inFlightFullResRef.current
        ? awaitWithAbort(inFlightFullResRef.current, controller.signal).then((resolved) =>
            downloadResolvedUrl(resolved.url, target.name, {
              mimeType: resolved.mimeType,
              signal: controller.signal,
            }),
          )
        : canFetchOriginalFromDesktop
          ? downloadDesktopMedia({
              executorId: target.executorId!,
              fetchUrl: target.url,
              fileName: target.name,
              sha256: target.sha256,
              signal: controller.signal,
            })
          : !isRemoteDesktopSource && src
            ? downloadResolvedUrl(src, target.name, { signal: controller.signal })
            : Promise.reject(new Error('Original image unavailable'));

    void work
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
  }, [target, fullResSrc, src, downloadStatus]);

  if (!target) return null;

  const isRemoteDesktopSource = Boolean(
    target.executorId && isFetchableDesktopMediaUrl(target.url),
  );
  const isExternalWebSource = EXTERNAL_WEB_URL_RE.test(target.url);
  const canDownload = Boolean(
    fullResSrc || (isRemoteDesktopSource ? target.executorOnline !== false : src),
  );
  const downloadLabel =
    downloadStatus === 'downloading'
      ? t('composer.attachDownloading')
      : downloadStatus === 'error'
        ? t('composer.attachDownloadFailed')
        : isRemoteDesktopSource && !fullResSrc && target.executorOnline === false
          ? t('composer.attachOffline')
          : t('composer.imageDownload');

  return (
    <div
      ref={dialogRef}
      className="nara-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={target.name}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="nara-lightbox-header">
        <span className="nara-lightbox-title">{target.name}</span>
        <div className="nara-lightbox-actions">
          {isExternalWebSource && (
            <a
              href={target.url}
              target="_blank"
              rel="noreferrer noopener"
              className="nara-lightbox-action"
              title={t('composer.imageOpenOriginal')}
              aria-label={t('composer.imageOpenOriginal')}
            >
              <ExternalLink size={15} />
            </a>
          )}
          <button
            type="button"
            className={`nara-lightbox-action ${downloadStatus === 'error' ? 'is-error' : ''}`}
            disabled={!canDownload || downloadStatus === 'downloading'}
            onClick={handleDownload}
            title={downloadLabel}
            aria-label={downloadLabel}
          >
            {downloadStatus === 'downloading' ? (
              <Spinner size={15} />
            ) : downloadStatus === 'done' ? (
              <Check size={15} />
            ) : downloadStatus === 'error' ? (
              <AlertCircle size={15} />
            ) : (
              <Download size={15} />
            )}
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="nara-lightbox-close"
            onClick={onClose}
            title={t('composer.imagePreviewClose')}
            aria-label={t('composer.imagePreviewClose')}
          >
            <X size={16} />
          </button>
        </div>
      </div>
      <div
        className="nara-lightbox-stage"
        onClick={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      >
        {loading ? (
          <div className="nara-lightbox-status">
            <Spinner size={20} />
          </div>
        ) : failed || !src ? (
          <div className="nara-lightbox-status">{t('composer.imageLoadFailed')}</div>
        ) : (
          <img
            src={src}
            alt={target.name}
            className="nara-lightbox-img"
            referrerPolicy={HTTP_URL_RE.test(src) ? 'no-referrer' : undefined}
            onError={() => setFailed(true)}
          />
        )}
      </div>
    </div>
  );
}
