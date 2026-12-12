import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  FileDiff,
} from 'lucide-react';
import type { DesktopMediaContext } from '../desktopMedia';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import type {
  TurnChangeKind,
  TurnChangeSetDetail,
  TurnChangeSetSummary,
  TurnFileDiff,
} from '../net/gitReview';

function statusBadgeLetter(status: TurnChangeKind): string {
  switch (status) {
    case 'added':
    case 'untracked':
      return 'A';
    case 'deleted':
      return 'D';
    case 'renamed':
      return 'R';
    case 'copied':
      return 'C';
    default:
      return 'M';
  }
}

function statusBadgeTone(status: TurnChangeKind): string {
  if (status === 'added' || status === 'untracked') return 'is-added';
  if (status === 'deleted') return 'is-deleted';
  return 'is-modified';
}

function resolveDiffPath(cwd: string, filePath: string): string {
  if (filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath)) return filePath;
  if (!cwd) return filePath;
  return `${cwd.replace(/\/+$/, '')}/${filePath.replace(/^\/+/, '')}`;
}

function FileDiffBody({ diff }: { diff: TurnFileDiff }) {
  const { t } = useI18n();
  if (diff.error) {
    return <div className="nara-turnchanges-note is-error">{diff.error}</div>;
  }
  if (diff.isBinary) {
    return <div className="nara-turnchanges-note">{t('turnChanges.binaryFile')}</div>;
  }
  if (diff.isTooLarge) {
    return <div className="nara-turnchanges-note">{t('turnChanges.tooLarge')}</div>;
  }
  if (diff.hunks.length > 0) {
    return (
      <div className="nara-turnchanges-diff" role="region" aria-label={diff.path}>
        {diff.hunks.map((hunk) => (
          <div key={hunk.index} className="nara-turnchanges-hunk">
            {hunk.header && (
              <div className="nara-turnchanges-hunk-head">
                {hunk.header}
                {hunk.section ? ` ${hunk.section}` : ''}
              </div>
            )}
            <div className="nara-turnchanges-lines">
              {hunk.lines.map((line) => (
                <div key={line.index} className={`nara-turnchanges-line is-${line.type}`}>
                  <span className="nara-turnchanges-ln" aria-hidden="true">
                    {line.oldLineNumber ?? ''}
                  </span>
                  <span className="nara-turnchanges-ln" aria-hidden="true">
                    {line.newLineNumber ?? ''}
                  </span>
                  <span className="nara-turnchanges-prefix" aria-hidden="true">
                    {line.type === 'add' ? '+' : line.type === 'delete' ? '-' : ' '}
                  </span>
                  <span className="nara-turnchanges-code">{line.content}</span>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    );
  }
  if (diff.rawPatch.trim()) {
    return <pre className="nara-turnchanges-raw">{diff.rawPatch}</pre>;
  }
  return <div className="nara-turnchanges-note">{t('turnChanges.emptyDiff')}</div>;
}

export function TurnChangesCard({
  summary,
  detail,
  loadingDetail,
  detailError,
  mediaContext,
  onLoadDetail,
  onOpenFile,
}: {
  summary: TurnChangeSetSummary;
  detail?: TurnChangeSetDetail;
  loadingDetail?: boolean;
  detailError?: boolean;
  mediaContext: DesktopMediaContext;
  onLoadDetail: (changeSetId: string) => Promise<TurnChangeSetDetail | null>;
  onOpenFile?: (target: FilePreviewTarget) => void;
}) {
  const { t, tp } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [expandedFiles, setExpandedFiles] = useState<ReadonlySet<string>>(
    () => new Set(summary.files.length === 1 ? [summary.files[0]!.id] : []),
  );

  const displayedFiles = (() => {
    if (!detail || detail.diffs.length === 0) return summary.files;
    const result = [...summary.files];
    const seenIds = new Set(result.map((file) => file.id));
    const seenPaths = new Set(result.map((file) => file.path));
    for (const diff of detail.diffs) {
      if (seenIds.has(diff.id) || seenPaths.has(diff.path)) continue;
      seenIds.add(diff.id);
      seenPaths.add(diff.path);
      result.push({
        id: diff.id,
        path: diff.path,
        oldPath: diff.oldPath,
        status: diff.status,
        additions: diff.additions,
        deletions: diff.deletions,
      });
    }
    return result;
  })();

  const fileCount = Math.max(summary.fileCount, displayedFiles.length);
  const omittedCount = Math.max(0, fileCount - displayedFiles.length);
  const label = tp(fileCount, 'turnChanges.filesOne', 'turnChanges.filesOther', {
    count: fileCount,
  });

  const handleToggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !detail && !loadingDetail && detailError) {
      void onLoadDetail(summary.id);
    }
  };

  useEffect(() => {
    if (expanded && !detail && !loadingDetail && !detailError) {
      void onLoadDetail(summary.id);
    }
  }, [expanded, detail, loadingDetail, detailError, onLoadDetail, summary.id]);

  const toggleFile = (fileId: string) => {
    setExpandedFiles((prev) => {
      const next = new Set(prev);
      if (!next.delete(fileId)) next.add(fileId);
      return next;
    });
    if (!detail && !loadingDetail) {
      void onLoadDetail(summary.id);
    }
  };

  const diffByPath = new Map<string, TurnFileDiff>();
  for (const d of detail?.diffs ?? []) {
    diffByPath.set(d.id, d);
    diffByPath.set(d.path, d);
  }

  return (
    <div
      className="nara-turnchanges"
      data-testid="turn-changes-card"
      data-change-set-id={summary.id}
    >
      <div className="nara-turnchanges-head">
        <button
          type="button"
          className="nara-turnchanges-toggle"
          aria-expanded={expanded}
          onClick={handleToggle}
        >
          <FileDiff size={13} className="nara-syscard-icon" aria-hidden="true" />
          <span className="nara-turnchanges-title">{label}</span>
          <span className="nara-turnchanges-stats">
            {summary.additions > 0 && (
              <span className="nara-turnchanges-add">+{summary.additions}</span>
            )}
            {summary.deletions > 0 && (
              <span className="nara-turnchanges-del">-{summary.deletions}</span>
            )}
          </span>
          {summary.state === 'partial' && (
            <span
              className="nara-turnchanges-partial"
              title={t('turnChanges.partialHint')}
              aria-label={t('turnChanges.partialHint')}
            >
              <AlertTriangle size={12} aria-hidden="true" />
            </span>
          )}
          <ChevronRight
            size={12}
            className={`nara-syscard-chevron ${expanded ? 'is-open' : ''}`}
            aria-hidden="true"
          />
        </button>
      </div>

      {expanded && (
        <div className="nara-turnchanges-body">
          {summary.state === 'partial' && (
            <div className="nara-turnchanges-note">{t('turnChanges.partialHint')}</div>
          )}
          {loadingDetail && !detail && (
            <div className="nara-turnchanges-loading" role="status">
              <span className="nara-breathe-dot is-inline is-active" aria-hidden="true" />
              <span>{t('turnChanges.loadingDiff')}</span>
            </div>
          )}
          {detailError && !detail && (
            <div className="nara-turnchanges-note is-error">{t('turnChanges.diffUnavailable')}</div>
          )}
          <div className="nara-turnchanges-files">
            {displayedFiles.map((file) => {
              const fileDiff = diffByPath.get(file.id) ?? diffByPath.get(file.path);
              const isOpen = expandedFiles.has(file.id);
              const openTarget =
                onOpenFile && file.status !== 'deleted'
                  ? resolveFilePreviewTarget(resolveDiffPath(summary.cwd, file.path), mediaContext)
                  : null;
              return (
                <div key={file.id} className="nara-turnchanges-file">
                  <div className="nara-turnchanges-file-row">
                    <button
                      type="button"
                      className="nara-turnchanges-file-toggle"
                      aria-expanded={isOpen}
                      title={file.path}
                      onClick={() => toggleFile(file.id)}
                    >
                      <span className={`nara-turnchanges-status ${statusBadgeTone(file.status)}`}>
                        {statusBadgeLetter(file.status)}
                      </span>
                      <span className="nara-turnchanges-path">{file.path}</span>
                      <span className="nara-turnchanges-stats">
                        {file.additions > 0 && (
                          <span className="nara-turnchanges-add">+{file.additions}</span>
                        )}
                        {file.deletions > 0 && (
                          <span className="nara-turnchanges-del">-{file.deletions}</span>
                        )}
                      </span>
                      <ChevronRight
                        size={11}
                        className={`nara-syscard-chevron ${isOpen ? 'is-open' : ''}`}
                        aria-hidden="true"
                      />
                    </button>
                    {openTarget && onOpenFile && (
                      <button
                        type="button"
                        className="nara-syscard-icon-btn"
                        title={t('turnChanges.openFile')}
                        aria-label={t('turnChanges.openFile')}
                        onClick={() => onOpenFile(openTarget)}
                      >
                        <ArrowUpRight size={12} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {isOpen && fileDiff && <FileDiffBody diff={fileDiff} />}
                </div>
              );
            })}
            {omittedCount > 0 && (
              <div className="nara-turnchanges-note">
                {t('turnChanges.moreFiles', { count: omittedCount })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
