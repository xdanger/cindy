import {
  Box,
  File as FileIcon,
  FileAudio,
  FileCode,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image as ImageIcon,
  Workflow,
} from 'lucide-react';
import type { NaraAttachmentCategory } from '../../attachments';
import { isDrawioFileName, isModelFileName } from '../../filePreview';

export function MediaCategoryIcon({
  category,
  mediaKind,
  fileName,
  size = 13,
}: {
  category?: NaraAttachmentCategory;
  mediaKind?: 'video' | 'audio' | 'file';
  fileName?: string;
  size?: number;
}) {
  if (mediaKind === 'video') return <FileVideo size={size} />;
  if (mediaKind === 'audio') return <FileAudio size={size} />;
  if (fileName && isDrawioFileName(fileName)) return <Workflow size={size} />;
  if (fileName && isModelFileName(fileName)) return <Box size={size} />;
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
