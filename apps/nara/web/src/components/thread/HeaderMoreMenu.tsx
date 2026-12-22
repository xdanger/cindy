import { Fragment, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Ellipsis } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useAnchoredMenu } from '../useAnchoredMenu';

export interface HeaderMenuItem {
  id: string;
  icon: ReactNode;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  separated?: boolean;
  onSelect: () => void;
}

export function HeaderMoreMenu({ items }: { items: readonly HeaderMenuItem[] }) {
  const { t } = useI18n();
  const { menuOpen, setMenuOpen, triggerRef, menuRef, menuStyle } = useAnchoredMenu('right');
  const label = t('nav.moreActions');

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-icon-btn nara-header-more${menuOpen ? ' active' : ''}`}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((value) => !value)}
      >
        <Ellipsis size={14} />
      </button>
      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            tabIndex={-1}
            aria-label={label}
            className="nara-ctx-menu"
            style={menuStyle}
            onKeyDown={(event) => {
              if (event.key === 'Tab') {
                event.preventDefault();
                setMenuOpen(false);
                triggerRef.current?.focus();
                return;
              }
              const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
              const edge = { Home: 0, End: -1 }[event.key];
              if (step === undefined && edge === undefined) return;
              event.preventDefault();
              const rows = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '[role="menuitem"]:not(:disabled)',
                ),
              );
              const at = rows.indexOf(document.activeElement as HTMLButtonElement);
              const next =
                edge !== undefined ? rows.at(edge) : rows[(at + step! + rows.length) % rows.length];
              next?.focus();
            }}
          >
            {items.map((item) => (
              <Fragment key={item.id}>
                {item.separated && <div className="nara-ctx-divider" />}
                <button
                  type="button"
                  role="menuitem"
                  className="nara-ctx-item"
                  disabled={item.disabled}
                  onClick={() => {
                    setMenuOpen(false);
                    triggerRef.current?.focus({ preventScroll: true });
                    item.onSelect();
                  }}
                >
                  <span className="nara-ctx-icon">{item.icon}</span>
                  <span className="nara-ctx-label">{item.label}</span>
                  {item.shortcut && <kbd className="nara-ctx-meta">{item.shortcut}</kbd>}
                </button>
              </Fragment>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
