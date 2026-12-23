import { useRef } from 'react';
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
  const attention = useRef({ hover: false, focus: false });
  const attend = (change: Partial<typeof attention.current>) => {
    Object.assign(attention.current, change);
    onHold(attention.current.hover || attention.current.focus);
  };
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
      onPointerEnter={() => attend({ hover: true })}
      onPointerLeave={() => attend({ hover: false })}
      onFocus={() => attend({ focus: true })}
      onBlur={() => attend({ focus: false })}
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
