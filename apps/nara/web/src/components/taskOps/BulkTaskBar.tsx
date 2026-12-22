import type { CSSProperties } from 'react';
import {
  Archive,
  ArchiveRestore,
  CheckCheck,
  ListChecks,
  Pin,
  PinOff,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import type { BulkTaskAction, BulkTaskProgress } from '../../taskOps/bulkTasks';
import type { UnifiedThread } from '../../types';

export function BulkTaskBar({
  selected,
  selectableCount,
  archivedList,
  progress,
  onSelectAll,
  onClose,
  onRun,
}: {
  selected: readonly UnifiedThread[];
  selectableCount: number;
  archivedList: boolean;
  progress: BulkTaskProgress | null;
  onSelectAll: () => void;
  onClose: () => void;
  onRun: (action: BulkTaskAction) => void;
}) {
  const { t } = useI18n();
  const allPinned = selected.length > 0 && selected.every((thread) => thread.pinned);
  const allSelected = selected.length > 0 && selected.length === selectableCount;
  const hasUnread = selected.some((thread) => thread.unreadAttention || thread.needsYou);
  const actions: Array<{ action: BulkTaskAction; icon: LucideIcon; label: string; off?: boolean }> =
    archivedList
      ? [{ action: 'restore', icon: ArchiveRestore, label: t('taskBulk.restore') }]
      : [
          { action: 'read', icon: CheckCheck, label: t('taskBulk.read'), off: !hasUnread },
          allPinned
            ? { action: 'unpin', icon: PinOff, label: t('taskBulk.unpin') }
            : { action: 'pin', icon: Pin, label: t('taskBulk.pin') },
          { action: 'archive', icon: Archive, label: t('taskBulk.archive') },
        ];
  const busy = progress !== null;
  const selectAllLabel = t(allSelected ? 'taskBulk.none' : 'taskBulk.all');

  return (
    <div className="nara-bulk-bar nara-m-pop" role="toolbar" aria-label={t('taskBulk.select')}>
      <button
        type="button"
        className="nara-icon-btn"
        disabled={busy}
        onClick={onClose}
        title={t('taskBulk.exit')}
        aria-label={t('taskBulk.exit')}
      >
        <X size={15} />
      </button>
      <span className="nara-bulk-count" role="status">
        <span aria-hidden="true">
          {progress ? `${progress.done}/${progress.total}` : selected.length}
        </span>
        <span className="nara-sr-only">
          {progress
            ? t('taskBulk.progress', { done: progress.done, total: progress.total })
            : t('taskBulk.count', { count: selected.length })}
        </span>
      </span>
      <button
        type="button"
        className={`nara-icon-btn${allSelected ? ' active' : ''}`}
        disabled={busy}
        onClick={onSelectAll}
        aria-pressed={allSelected}
        title={selectAllLabel}
        aria-label={selectAllLabel}
      >
        <ListChecks size={15} />
      </button>
      <span className="nara-bulk-gap" />
      {actions.map(({ action, icon: Icon, label, off }) => (
        <button
          key={action}
          type="button"
          className="nara-icon-btn"
          disabled={busy || selected.length === 0 || off}
          onClick={() => onRun(action)}
          title={label}
          aria-label={label}
        >
          <Icon size={15} />
        </button>
      ))}
      <span
        className={`nara-bulk-progress${busy ? ' is-on' : ''}`}
        style={{ '--p': progress ? progress.done / progress.total : 0 } as CSSProperties}
        aria-hidden="true"
      />
    </div>
  );
}
