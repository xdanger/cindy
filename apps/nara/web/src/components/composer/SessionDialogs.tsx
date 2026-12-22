import { useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import { ActionModal } from '../ActionModal';
import type { useSessionActions } from '../thread/useSessionActions';
import type { ThreadGoalControl } from '../thread/useThreadGoal';
import { GoalDialog } from './GoalDialog';

export function SessionDialogs({
  actions,
  goal,
}: {
  actions: ReturnType<typeof useSessionActions>;
  goal: ThreadGoalControl;
}) {
  if (actions.dialog === 'goal') {
    return (
      <GoalDialog
        goal={goal.goal?.status === 'complete' ? null : goal.goal}
        control={goal}
        onClose={actions.closeDialog}
      />
    );
  }
  if (actions.dialog === 'clear') return <ClearContextDialog actions={actions} />;
  return null;
}

function ClearContextDialog({ actions }: { actions: ReturnType<typeof useSessionActions> }) {
  const { t } = useI18n();
  const titleId = useId();
  const bodyId = useId();
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  return createPortal(
    <ActionModal
      variant="confirm"
      title={t('sessionAction.clearTitle')}
      titleId={titleId}
      describedBy={bodyId}
      closeOnBackdrop
      initialFocusRef={confirmRef}
      onClose={actions.closeDialog}
      footer={
        <>
          <button type="button" className="nara-confirm-pill-cancel" onClick={actions.closeDialog}>
            {t('common.cancel')}
          </button>
          <button
            ref={confirmRef}
            type="button"
            className="nara-confirm-pill-primary"
            disabled={actions.clearing}
            onClick={() => void actions.confirmClear()}
          >
            {t('sessionAction.clear')}
          </button>
        </>
      }
    >
      <p id={bodyId} className="nara-confirm-dialog-desc">
        {t('sessionAction.clearBody')}
      </p>
    </ActionModal>,
    document.body,
  );
}
