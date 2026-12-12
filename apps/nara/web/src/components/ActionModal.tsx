import { useRef, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { useModalFocusScope } from './useModalFocusScope';

export interface ActionModalProps {
  title: ReactNode;
  titleId?: string;
  titleAs?: 'h2' | 'h3';
  ariaLabel?: string;
  describedBy?: string;
  variant?: 'default' | 'confirm';
  className?: string;
  footerClassName?: string;
  wrapBody?: boolean;
  onClose?: () => void;
  onEscape?: () => void;
  closeLabel?: string;
  closeTitle?: string;
  closeDisabled?: boolean;
  closeOnBackdrop?: boolean;
  preserveFocusOnClose?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  closeButtonRef?: RefObject<HTMLButtonElement | null>;
  footer?: ReactNode;
  children: ReactNode;
}

export function ActionModal({
  title,
  titleId,
  titleAs = 'h3',
  ariaLabel,
  describedBy,
  variant = 'default',
  className,
  footerClassName,
  wrapBody = true,
  onClose,
  onEscape,
  closeLabel,
  closeTitle,
  closeDisabled = false,
  closeOnBackdrop = false,
  preserveFocusOnClose = false,
  initialFocusRef,
  closeButtonRef,
  footer,
  children,
}: ActionModalProps) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const Heading = titleAs;

  useModalFocusScope(
    modalRef,
    () => {
      if (onEscape) {
        onEscape();
      } else if (!closeDisabled) {
        onClose?.();
      }
    },
    initialFocusRef,
  );

  const isConfirm = variant === 'confirm';
  const dialogClasses = [
    'nara-action-modal',
    isConfirm ? 'nara-confirm-dialog' : null,
    className ?? null,
  ]
    .filter(Boolean)
    .join(' ');
  const footerBase = isConfirm ? 'nara-confirm-dialog-footer' : 'nara-action-modal-footer';
  const footerClasses = footerClassName ? `${footerBase} ${footerClassName}` : footerBase;

  return (
    <div
      className="nara-modal-backdrop"
      role="presentation"
      onMouseDown={
        closeOnBackdrop
          ? (e) => {
              if (e.target === e.currentTarget && !closeDisabled) {
                onClose?.();
              }
            }
          : undefined
      }
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className={dialogClasses}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-label={ariaLabel}
        aria-describedby={describedBy}
      >
        {isConfirm ? (
          <>
            <Heading id={titleId} className="nara-confirm-dialog-title">
              {title}
            </Heading>
            {children}
          </>
        ) : (
          <>
            <div className="nara-action-modal-head">
              <Heading id={titleId} className="nara-action-modal-title">
                {title}
              </Heading>
              {onClose && closeLabel && (
                <button
                  ref={closeButtonRef}
                  type="button"
                  data-modal-close="true"
                  className="nara-icon-btn"
                  disabled={closeDisabled}
                  onMouseDown={preserveFocusOnClose ? (e) => e.preventDefault() : undefined}
                  onClick={onClose}
                  title={closeTitle}
                  aria-label={closeLabel}
                >
                  <X size={15} />
                </button>
              )}
            </div>
            {wrapBody ? <div className="nara-action-modal-body">{children}</div> : children}
          </>
        )}
        {footer !== undefined && footer !== null && <div className={footerClasses}>{footer}</div>}
      </div>
    </div>
  );
}
