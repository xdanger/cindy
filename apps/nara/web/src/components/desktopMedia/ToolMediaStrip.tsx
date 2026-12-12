import { categorizeAttachment, extractFileExt } from '../../attachments';
import { resolveDesktopMediaTarget, type DesktopMediaContext } from '../../desktopMedia';
import {
  classifyFilePreviewKind,
  resolveLinkedFilePreviewTarget,
  type FilePreviewTarget,
} from '../../filePreview';
import type { TranscriptToolMedia } from '../../transcriptModel';
import { DesktopAudioCard } from './DesktopAudioCard';
import { DesktopFileDownloadButton } from './DesktopFileDownloadButton';
import { DesktopMarkdownImage } from './DesktopMarkdownImage';
import { DesktopVideoPreview } from './DesktopVideoPreview';
import type { LightboxImageTarget } from './helpers';
import { MediaCategoryIcon } from './MediaCategoryIcon';

export function ToolMediaStrip({
  media,
  mediaContext,
  visible,
  cacheScope,
  onPreviewImage,
  onPreviewFile,
}: {
  media: readonly TranscriptToolMedia[];
  mediaContext: DesktopMediaContext;
  visible: boolean;
  cacheScope?: string;
  onPreviewImage: (target: LightboxImageTarget) => void;
  onPreviewFile?: (target: FilePreviewTarget) => void;
}) {
  if (media.length === 0) return null;

  const images = media.filter((item) => item.kind === 'image');
  const videos = media.filter((item) => item.kind === 'video');
  const nonVisual = media.filter((item) => item.kind !== 'image' && item.kind !== 'video');
  const resolvedNonVisual = nonVisual.flatMap((item, idx) => {
    const resolved = resolveDesktopMediaTarget(item.url, mediaContext, { kindHint: 'file' });
    if (resolved.kind !== 'desktop-file' && resolved.kind !== 'desktop-image') {
      return [];
    }
    const fileName = item.name || resolved.fileName;
    const itemExt = extractFileExt(fileName);
    const resolvedExt = extractFileExt(resolved.fileName);
    const mediaKind =
      item.kind === 'audio'
        ? 'audio'
        : resolved.kind === 'desktop-file'
          ? resolved.mediaKind
          : 'file';
    const itemKind = classifyFilePreviewKind(fileName, mediaKind);
    const resolvedKind = classifyFilePreviewKind(resolved.fileName, mediaKind);
    const classifyFileName = !resolvedExt
      ? fileName
      : itemExt && itemExt === resolvedExt && (itemKind === resolvedKind || (resolvedKind === 'text' && itemKind !== 'text'))
        ? fileName
        : resolved.fileName;
    return [{ item, idx, resolved, fileName, classifyFileName, mediaKind }];
  });
  const audios = resolvedNonVisual.filter((entry) => entry.mediaKind === 'audio');
  const files = resolvedNonVisual.filter((entry) => entry.mediaKind !== 'audio');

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
      {audios.length > 0 && (
        <div className="nara-msg-audios-list">
          {audios.map(({ item, idx, resolved, fileName }) => (
            <DesktopAudioCard
              key={`${item.url}-${idx}`}
              executorId={mediaContext.executorId}
              executorOnline={mediaContext.executorOnline}
              fetchUrl={resolved.fetchUrl}
              fileName={fileName}
              visible={visible}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="nara-msg-files-row">
          {files.map(({ item, idx, resolved, fileName, classifyFileName, mediaKind }) => {
            const previewTarget =
              onPreviewFile && resolved.kind === 'desktop-file'
                ? resolveLinkedFilePreviewTarget(
                    { fetchUrl: resolved.fetchUrl, fileName: classifyFileName, mediaKind },
                    mediaContext,
                  )
                : null;
            if (previewTarget && previewTarget.kind !== 'binary' && onPreviewFile) {
              return (
                <button
                  key={`${item.url}-${idx}`}
                  type="button"
                  className="nara-msg-attach-chip is-downloadable"
                  onClick={() => onPreviewFile(previewTarget)}
                  title={fileName}
                >
                  <span className="nara-msg-attach-chip-icon" aria-hidden="true">
                    <MediaCategoryIcon
                      category={categorizeAttachment(classifyFileName)}
                      mediaKind={mediaKind}
                      fileName={classifyFileName}
                      size={12.5}
                    />
                  </span>
                  <span className="nara-msg-attach-chip-name">{fileName}</span>
                </button>
              );
            }
            return (
              <DesktopFileDownloadButton
                key={`${item.url}-${idx}`}
                executorId={mediaContext.executorId}
                executorOnline={mediaContext.executorOnline}
                fetchUrl={resolved.fetchUrl}
                fileName={fileName}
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
