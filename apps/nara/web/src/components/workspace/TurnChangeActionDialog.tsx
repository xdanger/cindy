import { useEffect, useRef, useState } from 'react';
import { useI18n, type MessageKey } from '../../i18n';
import type { TurnChangeFileSummary } from '../../net/gitReview';
import {
  classifyTurnChangeFailure,
  type TurnChangeAction,
  type TurnChangeActionFailure,
} from '../../workspace/turnChangeAction';
import { ActionModal } from '../ActionModal';
import { ChangeStats, ChangeStatusMark, SplitPath } from './ChangeMarks';

const FAILURE_LABELS: Record<TurnChangeActionFailure, MessageKey> = {
  running: 'workspace.undo.running',
  conflict: 'workspace.undo.conflict',
  unsupported: 'workspace.undo.unsupported',
  git: 'workspace.undo.git',
  failed: 'workspace.undo.failed',
};

export function TurnChangeActionDialog({
  action,
  files,
  partial,
  onApply,
  onClose,
}: {
  action: TurnChangeAction;
  files: readonly TurnChangeFileSummary[];
  partial: boolean;
  onApply: (action: TurnChangeAction) => Promise<void>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<TurnChangeActionFailure | null>(null);
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const confirm = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await onApply(action);
      if (mountedRef.current) onClose();
    } catch (error) {
      if (!mountedRef.current) return;
      setFailure(classifyTurnChangeFailure(error));
      setBusy(false);
    }
  };

  const undoing = action === 'undo';
  return (
    <ActionModal
      variant="confirm"
      title={t(undoing ? 'workspace.undo.title' : 'workspace.undo.reapplyTitle')}
      className="nara-undo-dialog"
      onClose={onClose}
      closeDisabled={busy}
      closeOnBackdrop={!busy}
      initialFocusRef={cancelRef}
      footer={
        <>
          <button
            ref={cancelRef}
            type="button"
            className="nara-btn-secondary"
            disabled={busy}
            onClick={onClose}
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={undoing ? 'nara-btn-danger' : 'nara-btn-primary'}
            disabled={busy || failure === 'unsupported'}
            aria-busy={busy}
            onClick={() => void confirm()}
          >
            {t(undoing ? 'workspace.undo.undo' : 'workspace.undo.reapply')}
          </button>
        </>
      }
    >
      <ul className="nara-undo-files">
        {files.map((file) => (
          <li key={file.id} title={file.path}>
            <ChangeStatusMark status={file.status} />
            <SplitPath path={file.path} oldPath={file.oldPath} />
            <ChangeStats additions={file.additions} deletions={file.deletions} />
          </li>
        ))}
      </ul>
      {partial && <p className="nara-undo-note">{t('turnChanges.partialHint')}</p>}
      {failure && (
        <p className="nara-undo-note is-error" role="alert">
          {t(FAILURE_LABELS[failure])}
        </p>
      )}
    </ActionModal>
  );
}
