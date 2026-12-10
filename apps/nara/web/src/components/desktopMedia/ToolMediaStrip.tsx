import { resolveDesktopMediaTarget, type DesktopMediaContext } from '../../desktopMedia';
import type { TranscriptToolMedia } from '../../transcriptModel';
import { DesktopFileDownloadButton } from './DesktopFileDownloadButton';
import { DesktopMarkdownImage } from './DesktopMarkdownImage';
import { DesktopVideoPreview } from './DesktopVideoPreview';
import type { LightboxImageTarget } from './helpers';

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
