import type { NaraAttachmentCategory, NaraSerializedAttachment } from '../../attachments';

export type ComposerAttachmentStatus = 'queued' | 'uploading' | 'ready' | 'error';

export interface ComposerAttachmentItem {
  localId: string;
  file: File | null;
  name: string;
  size: number;
  category: NaraAttachmentCategory;
  previewUrl: string | null;
  status: ComposerAttachmentStatus;
  progress: number;
  error: string | null;
  uploaded: NaraSerializedAttachment | null;
  targetDeviceId: string;
}

export interface HydratableDraftAttachment {
  blobId: string;
  name: string;
  size: number;
  mimeType: string;
  category: NaraAttachmentCategory;
  file: File | null;
  uploaded: NaraSerializedAttachment | null;
  uploadedTargetDeviceId?: string;
  staleUploadedPath?: string;
  needsUpload: boolean;
  loadingRemoteBlob?: boolean;
}
