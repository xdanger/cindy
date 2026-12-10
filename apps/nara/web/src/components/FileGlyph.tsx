import {
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image as ImageIcon,
} from 'lucide-react';
import { extractFileExt } from '../attachments';

const ARCHIVE_EXTS: ReadonlySet<string> = new Set([
  '.zip',
  '.gz',
  '.tgz',
  '.tar',
  '.tar.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
]);
const SHEET_EXTS: ReadonlySet<string> = new Set([
  '.csv',
  '.tsv',
  '.tab',
  '.xls',
  '.xlsx',
  '.numbers',
]);
const PROSE_EXTS: ReadonlySet<string> = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.log',
  '.pdf',
  '.doc',
  '.docx',
  '.pages',
  '.rtf',
]);
const VIDEO_EXTS: ReadonlySet<string> = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']);
const AUDIO_EXTS: ReadonlySet<string> = new Set([
  '.mp3',
  '.wav',
  '.m4a',
  '.aac',
  '.ogg',
  '.flac',
  '.opus',
]);
const IMAGE_EXTS: ReadonlySet<string> = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.ico',
  '.avif',
  '.heic',
  '.tiff',
]);
const OPAQUE_EXTS: ReadonlySet<string> = new Set([
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bin',
  '.wasm',
  '.class',
  '.jar',
  '.dmg',
  '.iso',
  '.sqlite',
  '.db',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
  '.psd',
  '.key',
  '.ppt',
  '.pptx',
]);

export function FileGlyph({ fileName, size = 14 }: { fileName: string; size?: number }) {
  const ext = extractFileExt(fileName);
  if (PROSE_EXTS.has(ext)) return <FileText size={size} />;
  if (SHEET_EXTS.has(ext)) return <FileSpreadsheet size={size} />;
  if (ARCHIVE_EXTS.has(ext)) return <FileArchive size={size} />;
  if (IMAGE_EXTS.has(ext)) return <ImageIcon size={size} />;
  if (VIDEO_EXTS.has(ext)) return <FileVideo size={size} />;
  if (AUDIO_EXTS.has(ext)) return <FileAudio size={size} />;
  if (OPAQUE_EXTS.has(ext)) return <FileIcon size={size} />;
  return <FileCode size={size} />;
}
