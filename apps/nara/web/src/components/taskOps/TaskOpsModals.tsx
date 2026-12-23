import { useId, type CSSProperties } from 'react';
import { Archive, Check } from 'lucide-react';
import type { BulkTaskActions, ProjectArchiveRow } from '../../app/useBulkTaskActions';
import { formatThreadDisplayTitle, useI18n } from '../../i18n';
import { ActionModal } from '../ActionModal';
import { ThreadCrystal } from '../ThreadCrystal';
import { TaskReason } from './TaskReason';

export function TaskOpsModals({
  bulk,
  onOpenThread,
  onProjectChanged,
}: {
  bulk: BulkTaskActions;
  onOpenThread: (threadId: string) => void;
  onProjectChanged: (deviceId: string) => void;
}) {
  return (
    <>
      {bulk.report && <BulkReportModal bulk={bulk} onOpenThread={onOpenThread} />}
      {bulk.projectArchive && <ProjectArchiveModal bulk={bulk} onChanged={onProjectChanged} />}
    </>
  );
}

function BulkReportModal({
  bulk,
  onOpenThread,
}: {
  bulk: BulkTaskActions;
  onOpenThread: (threadId: string) => void;
}) {
  const { t, tp } = useI18n();
  const titleId = useId();
  const report = bulk.report!;
  return (
    <ActionModal
      className="nara-bulk-modal nara-m-pop"
      titleId={titleId}
      title={tp(report.issues.length, 'taskBulk.leftOne', 'taskBulk.left', {
        count: report.issues.length,
      })}
      onClose={bulk.closeReport}
      closeLabel={t('taskBulk.close')}
      closeOnBackdrop
    >
      <ul className="nara-bulk-rows">
        {report.done.length > 0 && (
          <li className="nara-bulk-row is-done">
            <span className="nara-bulk-mark">
              <Check size={13} aria-hidden="true" />
            </span>
            <span className="nara-bulk-title">
              {t('taskBulk.progress', {
                done: report.done.length,
                total: report.done.length + report.issues.length,
              })}
            </span>
          </li>
        )}
        {report.issues.map((issue, index) => (
          <li
            key={issue.id}
            className="nara-m-rise"
            style={{ '--nara-i': index } as CSSProperties}
          >
            <button
              type="button"
              className="nara-bulk-row"
              onClick={() => {
                bulk.closeReport();
                onOpenThread(issue.id);
              }}
            >
              <span className="nara-bulk-mark">
                <ThreadCrystal running={issue.reason === 'running'} />
              </span>
              <span className="nara-bulk-title">{formatThreadDisplayTitle(issue.title, t)}</span>
              <TaskReason reason={issue.reason} detail={issue.detail} />
            </button>
          </li>
        ))}
      </ul>
    </ActionModal>
  );
}

function ProjectArchiveModal({
  bulk,
  onChanged,
}: {
  bulk: BulkTaskActions;
  onChanged: (deviceId: string) => void;
}) {
  const { t, tp } = useI18n();
  const titleId = useId();
  const { target, phase, rows } = bulk.projectArchive!;
  const going = rows.filter(
    (row) => row.state !== 'kept' && (phase === 'ready' || phase === 'working' || !row.skipped),
  );
  const choosable = going.some((row) => row.state === 'ready');
  const kept = rows.filter((row) => row.state === 'kept');
  const ready = rows.filter((row) => row.state === 'ready' && !row.skipped);
  const done = rows.filter((row) => row.state === 'done').length;
  const working = phase === 'working';
  const total = phase === 'working' ? done + ready.length : 0;

  return (
    <ActionModal
      className="nara-bulk-modal nara-m-pop"
      titleId={titleId}
      title={t('taskBulk.project')}
      onClose={bulk.closeProjectArchive}
      closeLabel={t('taskBulk.close')}
      closeDisabled={working}
      closeOnBackdrop
      footer={
        phase === 'ready' && choosable ? (
          <>
            <button type="button" className="nara-btn-ghost" onClick={bulk.closeProjectArchive}>
              {t('common.cancel')}
            </button>
            <button
              type="button"
              className="nara-btn-primary"
              disabled={ready.length === 0}
              onClick={() =>
                void bulk.applyProjectArchive(() => onChanged(target.deviceId))
              }
            >
              {t('taskBulk.projectArchive', { count: ready.length })}
            </button>
          </>
        ) : undefined
      }
    >
      <div className="nara-bulk-project">
        <Archive size={13} aria-hidden="true" />
        <span>{target.name}</span>
        <span
          className={`nara-bulk-progress${working ? ' is-on' : ''}`}
          style={{ '--p': total > 0 ? done / total : 0 } as CSSProperties}
          aria-hidden="true"
        />
      </div>
      {phase === 'reading' ? (
        <div className="nara-bulk-reading" role="status">
          <span className="nara-sr-only">{t('taskBulk.reading')}</span>
          <i />
          <i />
          <i />
        </div>
      ) : phase === 'failed' ? (
        <p className="nara-bulk-empty">{t('taskBulk.projectFailed')}</p>
      ) : rows.length === 0 || (going.length === 0 && kept.length === 0) ? (
        <p className="nara-bulk-empty">{t('taskBulk.projectEmpty')}</p>
      ) : (
        <div className="nara-bulk-scroll">
          <ProjectRows
            rows={going}
            untitled={(count) => tp(count, 'taskBulk.olderOne', 'taskBulk.older', { count })}
            onChoose={phase === 'ready' ? bulk.toggleProjectRows : undefined}
          />
          {kept.length > 0 && (
            <>
              <h4 className="nara-bulk-head">{t('taskBulk.stays')}</h4>
              <ProjectRows rows={kept} untitled={(count) => tp(count, 'taskBulk.olderOne', 'taskBulk.older', { count })} />
            </>
          )}
        </div>
      )}
    </ActionModal>
  );
}

function ProjectRows({
  rows,
  untitled,
  onChoose,
}: {
  rows: readonly ProjectArchiveRow[];
  untitled: (count: number) => string;
  onChoose?: (ids: readonly string[], included: boolean) => void;
}) {
  const { t } = useI18n();
  const named = rows.filter((row) => row.title !== null);
  const older = rows.filter((row) => row.title === null);
  const groups = new Map<string, ProjectArchiveRow[]>();
  for (const row of older) {
    const key = row.state === 'kept' ? (row.detail ?? row.reason ?? '') : row.state;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return (
    <ul className="nara-bulk-rows">
      {named.map((row, index) => (
        <li key={row.id} className="nara-m-rise" style={{ '--nara-i': index } as CSSProperties}>
          <ProjectRow
            rows={[row]}
            title={formatThreadDisplayTitle(row.title ?? '', t)}
            onChoose={onChoose}
          />
        </li>
      ))}
      {[...groups.entries()].map(([key, group]) => (
        <li key={key}>
          <ProjectRow rows={group} title={untitled(group.length)} onChoose={onChoose} older />
        </li>
      ))}
    </ul>
  );
}

function ProjectRow({
  rows,
  title,
  onChoose,
  older = false,
}: {
  rows: readonly ProjectArchiveRow[];
  title: string;
  onChoose?: (ids: readonly string[], included: boolean) => void;
  older?: boolean;
}) {
  const row = rows[0]!;
  const included = !row.skipped;
  const className = `nara-bulk-row${older ? ' is-older' : ''} is-${row.state}`;
  if (onChoose && row.state === 'ready') {
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={included}
        className={`${className} is-choice`}
        onClick={() =>
          onChoose(
            rows.map((item) => item.id),
            !included,
          )
        }
      >
        <span className="nara-bulk-mark">
          <span className={`nara-pick-box${included ? ' is-on' : ''}`} aria-hidden="true">
            {included && <Check size={11} strokeWidth={2.8} />}
          </span>
        </span>
        <span className="nara-bulk-title">{title}</span>
      </button>
    );
  }
  return (
    <div className={className}>
      <RowMark row={row} />
      <span className="nara-bulk-title">{title}</span>
      {row.reason && <TaskReason reason={row.reason} detail={row.detail} />}
    </div>
  );
}

function RowMark({ row }: { row: ProjectArchiveRow }) {
  return (
    <span className="nara-bulk-mark">
      {row.state === 'done' ? (
        <Check size={13} className="nara-m-pop" aria-hidden="true" />
      ) : (
        <ThreadCrystal running={row.reason === 'running'} />
      )}
    </span>
  );
}
