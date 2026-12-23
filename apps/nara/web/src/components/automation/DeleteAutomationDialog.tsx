import { useState } from 'react';
import { useI18n } from '../../i18n';
import { automationActionErrorText } from './automationErrors';
import { ActionModal } from '../ActionModal';

export function DeleteAutomationDialog({
  name,
  onClose,
  onDelete,
}: {
  name: string;
  onClose: () => void;
  onDelete: () => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onDelete();
      onClose();
    } catch (failure) {
      setError(automationActionErrorText(failure, t));
      setBusy(false);
    }
  };
  return (
    <ActionModal
      variant="confirm"
      title={t('automations.action.deleteTitle')}
      titleId="nara-delete-automation-title"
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
      <p className="nara-confirm-dialog-body">{error ?? name}</p>
    </ActionModal>
  );
}
