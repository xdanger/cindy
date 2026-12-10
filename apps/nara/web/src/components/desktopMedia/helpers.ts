export const VIDEO_AUTO_PREVIEW_MAX_BYTES = 24 * 1024 * 1024;

export function isManagedVideoUrl(url: string | undefined | null): boolean {
  return Boolean(url && (url.startsWith('cindy-media://') || url.startsWith('xdt-video://')));
}

export interface LightboxImageTarget {
  url: string;
  previewUrl?: string;
  name: string;
  executorId?: string;
  executorOnline?: boolean;
  sha256?: string;
  isLocalPreview?: boolean;
}

export type DownloadStatus = 'idle' | 'downloading' | 'done' | 'error';
