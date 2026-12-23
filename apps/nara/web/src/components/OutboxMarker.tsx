import { createPortal } from 'react-dom';
import { Pencil, RotateCcw, Trash2, Undo2, type LucideIcon } from 'lucide-react';
import { useI18n } from '../i18n';
import { handleMenuKeyDown } from './menuNavigation';
import { useAnchoredMenu } from './useAnchoredMenu';

export type OutboxMarkerState = 'sending' | 'waiting' | 'failed';

export function OutboxMarker({
  state,
  reason,
  busy = false,
  retryDisabled = false,
  editDisabled = false,
  deleteDisabled = false,
  onRetry,
  onEdit,
  onDelete,
}: {
  state: OutboxMarkerState;
  reason?: string;
  busy?: boolean;
  retryDisabled?: boolean;
  editDisabled?: boolean;
  deleteDisabled?: boolean;
  onRetry?: () => void;
  onEdit?: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const { menuOpen, setMenuOpen, triggerRef, menuRef, menuStyle } = useAnchoredMenu('left');
  const failed = state === 'failed';
  const label = t(
    failed ? 'thread.unsentLabel' : state === 'sending' ? 'outbox.sending' : 'outbox.waiting',
  );
  const items: {
    key: string;
    icon: LucideIcon;
    text: string;
    disabled: boolean;
    run: () => void;
  }[] = [];
  if (onRetry) {
    items.push({ key: 'retry', icon: RotateCcw, text: t('thread.unsentResend'), disabled: retryDisabled, run: onRetry });
  }
  if (onEdit) {
    items.push({
      key: 'edit',
      icon: failed ? Pencil : Undo2,
      text: t(failed ? 'thread.queueEdit' : 'outbox.withdraw'),
      disabled: editDisabled,
      run: onEdit,
    });
  }
  items.push({ key: 'delete', icon: Trash2, text: t('thread.unsentDelete'), disabled: deleteDisabled, run: onDelete });
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-outbox-marker is-${state}`}
        title={menuOpen ? undefined : label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={busy}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <span className="nara-outbox-glyph" aria-hidden="true">
          {failed ? '!' : null}
        </span>
      </button>
      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            tabIndex={-1}
            aria-label={label}
            className="nara-ctx-menu nara-outbox-menu"
            style={menuStyle}
            onKeyDown={handleMenuKeyDown}
          >
            {reason && <div className="nara-outbox-reason">{reason}</div>}
            {items.map(({ key, icon: Icon, text, disabled, run }) => (
              <button
                key={key}
                type="button"
                role="menuitem"
                className={`nara-ctx-item ${key === 'delete' ? 'danger' : ''}`}
                disabled={disabled}
                onClick={() => {
                  setMenuOpen(false);
                  run();
                }}
              >
                <span className="nara-ctx-icon">
                  <Icon size={14} />
                </span>
                <span className="nara-ctx-label">{text}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
