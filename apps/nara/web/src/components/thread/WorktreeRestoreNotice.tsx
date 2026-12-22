import { FolderGit2, X } from 'lucide-react';
import { useCallback } from 'react';
import { useI18n } from '../../i18n';
import { useWorktreeRestore, type WorktreeRestoreOutcome } from '../../useWorktreeRestore';
import { worktreeNameOf } from '../../worktreeRestore';

export function WorktreeRestoreNotice({
  threadId,
  enabled,
  onToast,
}: {
  threadId: string;
  enabled: boolean;
  onToast?: (message: string, kind?: 'info' | 'error') => void;
}) {
  const { t } = useI18n();
  const onOutcome = useCallback(
    (outcome: WorktreeRestoreOutcome) => {
      onToast?.(t(`worktreeRestore.${outcome}`), outcome === 'restored' ? 'info' : 'error');
    },
    [onToast, t],
  );
  const { notice, restoring, restore, dismiss } = useWorktreeRestore({ threadId, enabled, onOutcome });
  if (!notice) return null;
  const pending = notice.state === 'pending';
  return (
    <div className="nara-agent-net-banner nara-m-rise" role="status" title={notice.worktreePath}>
      <div className="nara-agent-net-banner-body">
        <FolderGit2
          size={14}
          className={`nara-worktree-notice-glyph${restoring ? ' is-working' : ''}`}
          aria-hidden="true"
        />
        <span>
          {t(pending ? 'worktreeRestore.changesPending' : 'worktreeRestore.missing', {
            name: worktreeNameOf(notice.worktreePath),
          })}
        </span>
      </div>
      <button
        type="button"
        className="nara-agent-net-banner-btn"
        disabled={restoring}
        aria-busy={restoring}
        onClick={() => void restore()}
      >
        {t(pending ? 'worktreeRestore.applyChanges' : 'worktreeRestore.restore')}
      </button>
      <button
        type="button"
        className="nara-icon-btn nara-agent-net-banner-dismiss"
        disabled={restoring}
        onClick={dismiss}
        title={t('worktreeRestore.dismiss')}
        aria-label={t('worktreeRestore.dismiss')}
      >
        <X size={13} />
      </button>
    </div>
  );
}
