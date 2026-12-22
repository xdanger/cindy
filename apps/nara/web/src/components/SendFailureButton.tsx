import { createPortal } from 'react-dom';
import { Pencil, RotateCcw, Trash2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { handleMenuKeyDown } from './menuNavigation';
import { useAnchoredMenu } from './useAnchoredMenu';

export function SendFailureButton({
  reason,
  busy = false,
  retryDisabled = false,
  editDisabled = false,
  deleteDisabled = false,
  onRetry,
  onEdit,
  onDelete,
}: {
  reason?: string;
  busy?: boolean;
  retryDisabled?: boolean;
  editDisabled?: boolean;
  deleteDisabled?: boolean;
  onRetry: () => void;
  onEdit?: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const { menuOpen, setMenuOpen, triggerRef, menuRef, menuStyle } = useAnchoredMenu('left');
  const label = t('thread.unsentLabel');
  const items = [
    { key: 'retry', icon: RotateCcw, text: t('thread.unsentResend'), disabled: retryDisabled, run: onRetry },
    ...(onEdit
      ? [{ key: 'edit', icon: Pencil, text: t('thread.queueEdit'), disabled: editDisabled, run: onEdit }]
      : []),
    { key: 'delete', icon: Trash2, text: t('thread.unsentDelete'), disabled: deleteDisabled, run: onDelete },
  ];
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="nara-send-failed-btn"
        title={menuOpen ? undefined : label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={busy}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <span aria-hidden="true">!</span>
      </button>
      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            tabIndex={-1}
            aria-label={label}
            className="nara-ctx-menu nara-send-failed-menu"
            style={menuStyle}
            onKeyDown={handleMenuKeyDown}
          >
            {reason && <div className="nara-send-failed-reason">{reason}</div>}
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
