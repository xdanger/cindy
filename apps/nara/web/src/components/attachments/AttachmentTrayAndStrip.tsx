import {
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { AlertCircle, Image as ImageIcon, RotateCw, X } from 'lucide-react';
import { Spinner } from '../Spinner';
import {
  categorizeAttachment,
  formatAttachmentBytes,
  isFetchableDesktopMediaUrl,
} from '../../attachments';
import {
  lookupSentMediaPreview,
  resolveDesktopMediaTarget,
  type DesktopMediaContext,
} from '../../desktopMedia';
import { resolveLinkedFilePreviewTarget, type FilePreviewTarget } from '../../filePreview';
import { useI18n } from '../../i18n';
import {
  mediaSizeKey,
  mediaStripScrollTarget,
  mediaTileHeight,
  recallMediaSize,
  rememberMediaSize,
  resolveMediaTileGeometry,
} from '../../messageMedia';
import type { TranscriptUserFile, TranscriptUserImage } from '../../transcriptModel';
import { useHorizontalScrollStrip } from '../../useHorizontalScrollStrip';
import {
  DesktopFileDownloadButton,
  MediaCategoryIcon,
  useRemoteDesktopImage,
  type LightboxImageTarget,
} from '../DesktopMediaViews';
import { prefersReducedMotion } from '../../frameClock';
import type { ComposerAttachmentItem } from './types';

export function ComposerAttachmentTray({
  items,
  disabled = false,
  onRemove,
  onRetry,
  onPreviewImage,
}: {
  items: readonly ComposerAttachmentItem[];
  disabled?: boolean;
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  onPreviewImage?: (target: LightboxImageTarget) => void;
}) {
  const { t, locale } = useI18n();
  if (items.length === 0) return null;

  return (
    <div className="nara-attach-tray" role="list">
      {items.map((item) => {
        const isUploading = item.status === 'queued' || item.status === 'uploading';
        const isError = item.status === 'error';
        const progressPct = Math.round(item.progress * 100);
        const itemTitle =
          isError && item.error
            ? `${item.name} — ${item.error}`
            : `${item.name} · ${formatAttachmentBytes(item.size, locale)}`;

        if (item.category === 'image' && item.previewUrl) {
          return (
            <div
              key={item.localId}
              className={`nara-attach-thumb ${isUploading ? 'is-uploading' : ''} ${isError ? 'is-error' : ''}`}
              role="listitem"
              title={itemTitle}
            >
              <button
                type="button"
                className="nara-attach-thumb-trigger"
                onClick={() => {
                  if (isError) {
                    onRetry(item.localId);
                  } else if (onPreviewImage && item.previewUrl) {
                    onPreviewImage({
                      url: item.previewUrl,
                      name: item.name,
                      isLocalPreview: true,
                    });
                  }
                }}
                aria-label={isError ? t('composer.attachRetry') : item.name}
              >
                <img src={item.previewUrl} alt={item.name} className="nara-attach-thumb-img" />
                {isUploading && (
                  <span
                    className="nara-attach-thumb-overlay"
                    aria-label={t('composer.attachUploading')}
                  >
                    <Spinner size={15} />
                  </span>
                )}
                {isError && (
                  <span
                    className="nara-attach-thumb-overlay is-error"
                    aria-label={t('composer.attachRetry')}
                  >
                    <RotateCw size={14} />
                  </span>
                )}
                {isUploading && (
                  <span className="nara-attach-progress-track" aria-hidden="true">
                    <span
                      className="nara-attach-progress-fill"
                      style={{ width: `${Math.max(10, progressPct)}%` }}
                    />
                  </span>
                )}
              </button>
              <button
                type="button"
                className="nara-attach-remove"
                disabled={disabled}
                onClick={() => onRemove(item.localId)}
                title={t('composer.attachRemove', { name: item.name })}
                aria-label={t('composer.attachRemove', { name: item.name })}
              >
                <X size={10} />
              </button>
            </div>
          );
        }

        return (
          <div
            key={item.localId}
            className={`nara-attach-chip ${isUploading ? 'is-uploading' : ''} ${isError ? 'is-error' : ''}`}
            role="listitem"
            title={itemTitle}
          >
            <span className="nara-attach-chip-icon" aria-hidden="true">
              {isUploading ? (
                <Spinner size={13} />
              ) : isError ? (
                <AlertCircle size={13} />
              ) : (
                <MediaCategoryIcon category={item.category} size={13} />
              )}
            </span>
            <span className="nara-attach-chip-meta">
              <span className="nara-attach-chip-name">{item.name}</span>
              <span className="nara-attach-chip-sub">
                {isError
                  ? t('composer.attachErrFailed')
                  : isUploading
                    ? t('composer.attachUploading')
                    : formatAttachmentBytes(item.size, locale)}
              </span>
            </span>
            {isError && (
              <button
                type="button"
                className="nara-attach-chip-action"
                disabled={disabled}
                onClick={() => onRetry(item.localId)}
                title={t('composer.attachRetry')}
                aria-label={t('composer.attachRetry')}
              >
                <RotateCw size={12} />
              </button>
            )}
            <button
              type="button"
              className="nara-attach-chip-action"
              disabled={disabled}
              onClick={() => onRemove(item.localId)}
              title={t('composer.attachRemove', { name: item.name })}
              aria-label={t('composer.attachRemove', { name: item.name })}
            >
              <X size={12} />
            </button>
            {isUploading && (
              <span className="nara-attach-progress-track" aria-hidden="true">
                <span
                  className="nara-attach-progress-fill"
                  style={{ width: `${Math.max(10, progressPct)}%` }}
                />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

function RemoteImageThumb({
  image,
  mediaContext,
  visible,
  cacheScope,
  tileHeight,
  onOpen,
}: {
  image: TranscriptUserImage;
  mediaContext: DesktopMediaContext;
  visible: boolean;
  cacheScope?: string;
  tileHeight: number;
  onOpen: (target: LightboxImageTarget) => void;
}) {
  const { t } = useI18n();
  const hostRef = useRef<HTMLSpanElement | null>(null);
  const { executorId, executorOnline } = mediaContext;
  const sizeKey = mediaSizeKey({
    sha256: image.sha256,
    url: image.url,
    executorId,
    scope: cacheScope,
  });
  const [recalledSize] = useState(() => recallMediaSize(sizeKey));
  const [naturalSize, setNaturalSize] = useState(recalledSize);
  const [loadedUrl, setLoadedUrl] = useState<string | null>(null);
  const geometry = resolveMediaTileGeometry(naturalSize, tileHeight);

  const sentCached = lookupSentMediaPreview(image.url, image.sha256);
  const target = resolveDesktopMediaTarget(image.url, mediaContext, { kindHint: 'image' });
  const autoPreview =
    Boolean(sentCached) ||
    target.kind === 'direct-image' ||
    (target.kind === 'desktop-image' ? target.autoPreview : false);
  const previewUrl = sentCached
    ? image.url
    : target.kind === 'desktop-image'
      ? (target.previewFetchUrl ?? null)
      : target.kind === 'direct-image'
        ? target.url
        : null;
  const fullSourceUrl = sentCached
    ? image.url
    : target.kind === 'desktop-image' || target.kind === 'desktop-file'
      ? target.fetchUrl
      : target.kind === 'direct-image'
        ? target.url
        : null;
  const isDirectOrLocal =
    Boolean(sentCached) ||
    target.kind === 'direct-image' ||
    (fullSourceUrl !== null && !isFetchableDesktopMediaUrl(fullSourceUrl));

  const { resolvedUrl, failed, retry, markFailed, markLoaded } = useRemoteDesktopImage({
    fetchUrl: autoPreview ? previewUrl : null,
    executorId,
    executorOnline,
    visible,
    enabled: autoPreview && previewUrl !== null,
    sha256: image.sha256,
    cacheVersion: cacheScope,
    hostRef,
  });

  if (!sentCached && target.kind === 'desktop-image' && !target.autoPreview) {
    return (
      <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
        <button
          type="button"
          className="nara-msg-attach-chip is-downloadable"
          disabled={!executorOnline}
          onClick={() =>
            onOpen({
              url: target.fetchUrl,
              name: image.name,
              executorId,
              executorOnline,
              sha256: image.sha256,
              isLocalPreview: false,
            })
          }
          title={
            executorOnline ? image.name : `${image.name} — ${t('composer.attachOffline')}`
          }
          aria-label={image.name}
        >
          <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{image.name}</span>
        </button>
      </span>
    );
  }

  if (failed || (!autoPreview && !fullSourceUrl)) {
    if (!previewUrl) {
      return (
        <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
          <span className="nara-msg-attach-chip is-fallback" title={image.name}>
            <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{image.name}</span>
          </span>
        </span>
      );
    }
    const canOpenOriginal = Boolean(fullSourceUrl && (isDirectOrLocal || executorOnline));
    if (canOpenOriginal && fullSourceUrl) {
      return (
        <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
          <button
            type="button"
            className="nara-msg-attach-chip is-fallback is-downloadable"
            onClick={() =>
              onOpen({
                url: fullSourceUrl,
                name: image.name,
                executorId,
                executorOnline,
                sha256: image.sha256,
                isLocalPreview: isDirectOrLocal,
              })
            }
            title={image.name}
            aria-label={image.name}
          >
            <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            <span className="nara-msg-attach-chip-name">{image.name}</span>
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
      <span ref={hostRef} className="nara-msg-image-slot is-placeholder">
        <button
          type="button"
          className="nara-msg-attach-chip is-fallback is-retryable"
          onClick={retry}
          title={`${image.name} — ${t('composer.attachRetry')}`}
          aria-label={`${image.name} — ${t('composer.attachRetry')}`}
        >
          <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
          <span className="nara-msg-attach-chip-name">{image.name}</span>
          <RotateCw size={11.5} className="nara-msg-attach-chip-retry" aria-hidden="true" />
        </button>
      </span>
    );
  }

  const loaded = resolvedUrl !== null && loadedUrl === resolvedUrl;
  const pending = !loaded && (Boolean(resolvedUrl) || executorOnline);
  return (
    <span
      ref={hostRef}
      className="nara-msg-image-slot"
      style={
        { '--nara-media-ratio': String(Number(geometry.ratio.toFixed(4))) } as CSSProperties
      }
    >
      <button
        type="button"
        className={`nara-msg-image-btn ${resolvedUrl ? '' : 'is-loading'} ${pending ? 'is-pending' : ''} ${loaded ? 'is-ready' : ''} ${recalledSize ? 'is-recalled' : ''} ${geometry.fit === 'natural' ? 'is-natural' : ''} ${geometry.anchor === 'top' ? 'is-top' : ''}`}
        disabled={!resolvedUrl && !executorOnline}
        onClick={() =>
          onOpen({
            url: fullSourceUrl ?? resolvedUrl ?? '',
            previewUrl: resolvedUrl ?? undefined,
            name: image.name,
            executorId,
            executorOnline,
            sha256: image.sha256,
            isLocalPreview: isDirectOrLocal,
          })
        }
        title={image.name}
        aria-label={image.name}
      >
        {resolvedUrl && (
          <img
            src={resolvedUrl}
            alt={image.name}
            className="nara-msg-image-img"
            loading="lazy"
            onLoad={(event) => {
              markLoaded();
              const size = {
                width: event.currentTarget.naturalWidth,
                height: event.currentTarget.naturalHeight,
              };
              rememberMediaSize(sizeKey, size);
              setNaturalSize(size);
              setLoadedUrl(resolvedUrl);
            }}
            onError={markFailed}
          />
        )}
        {!loaded &&
          (pending ? (
            <span
              className="nara-msg-image-skeleton"
              role="status"
              aria-label={t('composer.imageLoading')}
            >
              <ImageIcon size={16} strokeWidth={1.7} aria-hidden="true" />
            </span>
          ) : (
            <span className="nara-msg-image-skeleton" aria-hidden="true">
              <ImageIcon size={16} strokeWidth={1.7} />
            </span>
          ))}
      </button>
    </span>
  );
}

function MessageMediaStrip({
  images,
  mediaContext,
  visible,
  cacheScope,
  onOpen,
}: {
  images: readonly TranscriptUserImage[];
  mediaContext: DesktopMediaContext;
  visible: boolean;
  cacheScope?: string;
  onOpen: (target: LightboxImageTarget) => void;
}) {
  const { t } = useI18n();
  const tileHeight = mediaTileHeight(images.length);
  const strip = useHorizontalScrollStrip<HTMLDivElement>(String(images.length), {
    wheel: false,
  });
  const scrollable = strip.edges.left || strip.edges.right;
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const row = event.currentTarget;
    const left = mediaStripScrollTarget(event.key, row);
    if (left === null) return;
    event.preventDefault();
    const still = event.repeat || prefersReducedMotion();
    row.scrollTo({ left, behavior: still ? 'auto' : 'smooth' });
  };
  return (
    <div
      ref={strip.ref}
      onScroll={strip.onScroll}
      role={scrollable ? 'group' : undefined}
      aria-label={scrollable ? t('composer.imageStrip') : undefined}
      tabIndex={scrollable ? 0 : undefined}
      onKeyDown={scrollable ? onKeyDown : undefined}
      className={`nara-msg-media-strip ${strip.edgeClassName}`}
      style={{ '--nara-media-h': `${tileHeight}px` } as CSSProperties}
    >
      {images.map((img, idx) => (
        <RemoteImageThumb
          key={`${img.url}-${idx}`}
          image={img}
          mediaContext={mediaContext}
          visible={visible}
          cacheScope={cacheScope}
          tileHeight={tileHeight}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

export function UserMessageAttachments({
  images,
  files,
  executorId,
  executorOnline = true,
  workingDir,
  projectDir,
  sessionId,
  remoteHostId,
  cacheScope,
  visible = true,
  onPreviewImage,
  onPreviewFile,
}: {
  images?: readonly TranscriptUserImage[];
  files?: readonly TranscriptUserFile[];
  executorId: string;
  executorOnline?: boolean;
  workingDir?: string | null;
  projectDir?: string | null;
  sessionId?: string | null;
  remoteHostId?: string | null;
  cacheScope?: string;
  visible?: boolean;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onPreviewFile?: (target: FilePreviewTarget) => void;
}) {
  const { locale } = useI18n();
  const hasImages = Boolean(images && images.length > 0);
  const hasFiles = Boolean(files && files.length > 0);
  if (!hasImages && !hasFiles) return null;

  const mediaContext: DesktopMediaContext = {
    executorId,
    executorOnline,
    workingDir,
    projectDir,
    sessionId,
    remoteHostId,
  };

  return (
    <div className="nara-msg-attachments">
      {hasImages && (
        <MessageMediaStrip
          images={images!}
          mediaContext={mediaContext}
          visible={visible}
          cacheScope={cacheScope}
          onOpen={onPreviewImage}
        />
      )}
      {hasFiles && (
        <div className="nara-msg-files-row">
          {files!.map((file, idx) => {
            const resolved = resolveDesktopMediaTarget(file.path, mediaContext, {
              kindHint: 'file',
            });
            if (resolved.kind === 'desktop-file' || resolved.kind === 'desktop-image') {
              const mediaKind = resolved.kind === 'desktop-file' ? resolved.mediaKind : 'file';
              const previewTarget =
                onPreviewFile && resolved.kind === 'desktop-file'
                  ? resolveLinkedFilePreviewTarget(
                      { fetchUrl: resolved.fetchUrl, fileName: file.name, mediaKind },
                      mediaContext,
                    )
                  : null;
              if (previewTarget && previewTarget.kind !== 'binary' && onPreviewFile) {
                return (
                  <button
                    key={`${file.path || file.name}-${idx}`}
                    type="button"
                    className="nara-msg-attach-chip is-downloadable"
                    onClick={() => onPreviewFile(previewTarget)}
                    title={
                      file.size
                        ? `${file.name} · ${formatAttachmentBytes(file.size, locale)}`
                        : file.name
                    }
                  >
                    <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                      <MediaCategoryIcon
                        category={categorizeAttachment(file.name)}
                        mediaKind={mediaKind}
                        size={12.5}
                      />
                    </span>
                    <span className="nara-msg-attach-chip-name">{file.name}</span>
                    {file.size ? (
                      <span className="nara-msg-attach-chip-size">
                        {formatAttachmentBytes(file.size, locale)}
                      </span>
                    ) : null}
                  </button>
                );
              }
              return (
                <DesktopFileDownloadButton
                  key={`${file.path || file.name}-${idx}`}
                  executorId={executorId}
                  executorOnline={executorOnline}
                  fetchUrl={resolved.fetchUrl}
                  fileName={file.name}
                  size={file.size}
                  sha256={file.sha256}
                  mediaKind={mediaKind}
                  variant="chip"
                />
              );
            }
            const category = categorizeAttachment(file.name);
            return (
              <div
                key={`${file.path || file.name}-${idx}`}
                className="nara-msg-attach-chip"
                title={
                  file.size
                    ? `${file.name} · ${formatAttachmentBytes(file.size, locale)}`
                    : file.name
                }
              >
                <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                  <MediaCategoryIcon category={category} size={12.5} />
                </span>
                <span className="nara-msg-attach-chip-name">{file.name}</span>
                {file.size ? (
                  <span className="nara-msg-attach-chip-size">
                    {formatAttachmentBytes(file.size, locale)}
                  </span>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
