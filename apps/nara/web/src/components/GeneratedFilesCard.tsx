import { FileCode2, FileSpreadsheet, FileText, Image as ImageIcon } from 'lucide-react';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import type { DesktopMediaContext } from '../desktopMedia';
import { useI18n } from '../i18n';
import type { GeneratedFileEntry } from '../transcript/turnSummaries';

const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'css',
  'scss',
  'html',
  'json',
  'yaml',
  'yml',
  'sh',
  'sql',
]);
const SHEET_EXTS = new Set(['csv', 'tsv', 'xls', 'xlsx']);

function FileIcon({ file }: { file: GeneratedFileEntry }) {
  if (file.category === 'image') return <ImageIcon size={12.5} aria-hidden="true" />;
  if (SHEET_EXTS.has(file.ext)) return <FileSpreadsheet size={12.5} aria-hidden="true" />;
  if (CODE_EXTS.has(file.ext)) return <FileCode2 size={12.5} aria-hidden="true" />;
  return <FileText size={12.5} aria-hidden="true" />;
}

export function GeneratedFilesCard({
  files,
  mediaContext,
  onOpenFile,
}: {
  files: readonly GeneratedFileEntry[];
  mediaContext: DesktopMediaContext;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const { t, tp } = useI18n();
  if (files.length === 0) return null;

  return (
    <div
      className="nara-genfiles"
      data-testid="generated-files-card"
      aria-label={tp(files.length, 'generatedFiles.titleOne', 'generatedFiles.title')}
    >
      <div className="nara-genfiles-strip">
        {files.map((file) => {
          const target = onOpenFile ? resolveFilePreviewTarget(file.path, mediaContext) : null;
          if (target && onOpenFile) {
            return (
              <button
                key={file.path}
                type="button"
                className="nara-genfiles-chip"
                title={file.path}
                onClick={() => onOpenFile(target)}
              >
                <span className="nara-genfiles-icon">
                  <FileIcon file={file} />
                </span>
                <span className="nara-genfiles-name">{file.name}</span>
                {file.ext && <span className="nara-genfiles-ext">{file.ext}</span>}
              </button>
            );
          }
          return (
            <span key={file.path} className="nara-genfiles-chip is-static" title={file.path}>
              <span className="nara-genfiles-icon">
                <FileIcon file={file} />
              </span>
              <span className="nara-genfiles-name">{file.name}</span>
              {file.ext && <span className="nara-genfiles-ext">{file.ext}</span>}
            </span>
          );
        })}
      </div>
    </div>
  );
}
