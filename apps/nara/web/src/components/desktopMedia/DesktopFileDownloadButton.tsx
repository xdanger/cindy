import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, Check, Download } from 'lucide-react';
import { categorizeAttachment, formatAttachmentBytes } from '../../attachments';
import { downloadDesktopMedia, lookupSentMediaPreview } from '../../desktopMedia';
import { useI18n } from '../../i18n';
import { Spinner } from '../Spinner';
import type { DownloadStatus } from './helpers';
import { MediaCategoryIcon } from './MediaCategoryIcon';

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
    if (!executorOnline && !lookupSentMediaPreview(fetchUrl, sha256)) return;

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

  const hasLocalCached = Boolean(lookupSentMediaPreview(fetchUrl, sha256));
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
      <Spinner size={11.5} className="nara-msg-attach-chip-action" />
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
          <MediaCategoryIcon category={category} mediaKind={mediaKind} fileName={fileName} size={12.5} />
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
        <MediaCategoryIcon category={category} mediaKind={mediaKind} fileName={fileName} size={12.5} />
      </span>
      <span className="nara-msg-attach-chip-name">{children ?? fileName}</span>
      {size ? (
        <span className="nara-msg-attach-chip-size">{formatAttachmentBytes(size, locale)}</span>
      ) : null}
      {trailingIcon}
    </button>
  );
}
