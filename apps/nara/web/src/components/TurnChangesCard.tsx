import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronRight,
  FileDiff,
  Redo2,
  Undo2,
} from 'lucide-react';
import type { DesktopMediaContext } from '../desktopMedia';
import { resolveFilePreviewTarget, type FilePreviewTarget } from '../filePreview';
import { useI18n } from '../i18n';
import type {
  TurnChangeSetDetail,
  TurnChangeSetSummary,
  TurnFileDiff,
} from '../net/gitReview';
import type { TurnChangeAction } from '../workspace/turnChangeAction';
import { Reveal } from './Reveal';
import { ChangeStats, ChangeStatusMark, SplitPath } from './workspace/ChangeMarks';
import { FileDiffBody } from './workspace/DiffLines';
import { TurnChangeActionDialog } from './workspace/TurnChangeActionDialog';

function resolveDiffPath(cwd: string, filePath: string): string {
  if (filePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(filePath)) return filePath;
  if (!cwd) return filePath;
  return `${cwd.replace(/\/+$/, '')}/${filePath.replace(/^\/+/, '')}`;
}

export function TurnChangesCard({
  summary,
  detail,
  loadingDetail,
  detailError,
  mediaContext,
  onLoadDetail,
  onOpenFile,
  busy = false,
  onApplyAction,
}: {
  summary: TurnChangeSetSummary;
  detail?: TurnChangeSetDetail;
  loadingDetail?: boolean;
  detailError?: boolean;
  mediaContext: DesktopMediaContext;
  onLoadDetail: (changeSetId: string) => Promise<TurnChangeSetDetail | null>;
  onOpenFile?: (target: FilePreviewTarget) => void;
  busy?: boolean;
  onApplyAction?: (changeSetId: string, action: TurnChangeAction) => Promise<void>;
}) {
  const { t, tp } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState<TurnChangeAction | null>(null);
  const undone = summary.workspaceState === 'undone';
  const nextAction: TurnChangeAction = undone ? 'reapply' : 'undo';
  const canApply = Boolean(onApplyAction) && summary.isReversible;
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
      className={`nara-turnchanges${undone ? ' is-undone' : ''}`}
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
          {undone && <span className="nara-turnchanges-undone nara-m-pop">{t('workspace.undo.undone')}</span>}
          <ChangeStats additions={summary.additions} deletions={summary.deletions} />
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
        {canApply && (
          <button
            type="button"
            className="nara-icon-btn nara-turnchanges-action"
            disabled={busy}
            title={t(
              busy
                ? 'workspace.undo.running'
                : undone
                  ? 'workspace.undo.reapplyAction'
                  : 'workspace.undo.undoAction',
            )}
            aria-label={t(undone ? 'workspace.undo.reapplyAction' : 'workspace.undo.undoAction')}
            onClick={() => setConfirming(nextAction)}
          >
            {undone ? <Redo2 size={13} /> : <Undo2 size={13} />}
          </button>
        )}
      </div>
      {confirming && onApplyAction && (
        <TurnChangeActionDialog
          action={confirming}
          files={displayedFiles}
          partial={summary.state === 'partial'}
          onApply={(action) => onApplyAction(summary.id, action)}
          onClose={() => setConfirming(null)}
        />
      )}

      <Reveal open={expanded}>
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
                      <ChangeStatusMark status={file.status} />
                      <SplitPath path={file.path} oldPath={file.oldPath} />
                      <ChangeStats additions={file.additions} deletions={file.deletions} />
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
                  <Reveal open={isOpen && Boolean(fileDiff)}>
                    {fileDiff && <FileDiffBody diff={fileDiff} />}
                  </Reveal>
                </div>
              );
            })}
            {omittedCount > 0 && (
              <div className="nara-turnchanges-note">
                {tp(omittedCount, 'turnChanges.moreFilesOne', 'turnChanges.moreFiles')}
              </div>
            )}
          </div>
        </div>
      </Reveal>
    </div>
  );
}
