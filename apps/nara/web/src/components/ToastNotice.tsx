import type { ToastNoticeState } from '../app/types';

export function ToastNotice({
  notice,
  onHold,
  onClose,
}: {
  notice: ToastNoticeState;
  onHold: (held: boolean) => void;
  onClose: () => void;
}) {
  const { action } = notice;
  const className = `nara-toast${notice.kind === 'error' ? ' error' : ''}${action ? ' has-action' : ''}`;
  if (!action) {
    return (
      <div className={className} role="status" aria-live="polite">
        {notice.message}
      </div>
    );
  }
  return (
    <div
      className={className}
      onPointerEnter={() => onHold(true)}
      onPointerLeave={() => onHold(false)}
      onFocus={() => onHold(true)}
      onBlur={() => onHold(false)}
    >
      <span role="status" aria-live="polite">
        {notice.message}
      </span>
      <button
        type="button"
        onClick={() => {
          onClose();
          action.run();
        }}
      >
        {action.label}
      </button>
    </div>
  );
}
