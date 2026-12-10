import {
  File as FileIcon,
  FileAudio,
  FileCode,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image as ImageIcon,
} from 'lucide-react';
import type { NaraAttachmentCategory } from '../../attachments';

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
