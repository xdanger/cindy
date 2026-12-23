import { useState } from 'react';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { automationActionErrorText } from './automationErrors';
import { ActionModal } from '../ActionModal';

export function DeleteRunDialog({
  executorId,
  runId,
  summary,
  onClose,
  onDeleted,
}: {
  executorId: string;
  runId: string;
  summary: string;
  onClose: () => void;
  onDeleted: (runId: string) => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.deleteScheduleRun(executorId, runId);
      onDeleted(runId);
    } catch (failure) {
      setError(automationActionErrorText(failure, t));
      setBusy(false);
    }
  };
  return (
    <ActionModal
      variant="confirm"
      title={t('automationRuns.deleteConfirm')}
      titleId="nara-delete-run-title"
      closeDisabled={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="nara-btn-secondary" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="nara-btn-danger" disabled={busy} onClick={() => void confirm()}>
            {t('automations.action.delete')}
          </button>
        </>
      }
    >
      <p className="nara-confirm-dialog-body">{error ?? summary}</p>
    </ActionModal>
  );
}
