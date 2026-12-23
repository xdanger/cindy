import { useI18n } from '../../i18n';
import type { TurnChangeKind } from '../../net/gitReview';

const LETTERS: Partial<Record<TurnChangeKind, string>> = {
  added: 'A',
  untracked: 'A',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
};

export function ChangeStatusMark({
  status,
  conflicted = false,
}: {
  status: TurnChangeKind;
  conflicted?: boolean;
}) {
  const { t } = useI18n();
  if (conflicted) {
    return (
      <span
        className="nara-turnchanges-status is-deleted"
        role="img"
        title={t('workspace.changes.conflict')}
        aria-label={t('workspace.changes.conflict')}
      >
        !
      </span>
    );
  }
  const tone =
    status === 'added' || status === 'untracked'
      ? 'is-added'
      : status === 'deleted'
        ? 'is-deleted'
        : 'is-modified';
  return <span className={`nara-turnchanges-status ${tone}`}>{LETTERS[status] ?? 'M'}</span>;
}

export function ChangeStats({ additions, deletions }: { additions: number; deletions: number }) {
  if (additions <= 0 && deletions <= 0) return null;
  return (
    <span className="nara-turnchanges-stats">
      {additions > 0 && <span className="nara-turnchanges-add">+{additions}</span>}
      {deletions > 0 && <span className="nara-turnchanges-del">−{deletions}</span>}
    </span>
  );
}

export function SplitPath({ path, oldPath }: { path: string; oldPath?: string | null }) {
  const cut = path.lastIndexOf('/');
  const previousName = oldPath && oldPath !== path ? oldPath.slice(oldPath.lastIndexOf('/') + 1) : null;
  return (
    <span className="nara-split-path">
      <span className="nara-split-path-name">
        {previousName && <span className="nara-split-path-old">{previousName} → </span>}
        {path.slice(cut + 1)}
      </span>
      {cut > 0 && <span className="nara-split-path-dir">{path.slice(0, cut)}</span>}
    </span>
  );
}
