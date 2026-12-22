import { createPortal } from 'react-dom';
import { Check, ChevronDown, GitBranch } from 'lucide-react';
import { useI18n } from '../../i18n';
import type { BranchChanges } from '../../workspace/changes';
import { handleMenuKeyDown } from '../menuNavigation';
import { useAnchoredMenu } from '../useAnchoredMenu';

export function BasePicker({
  value,
  candidates,
  onSelect,
}: {
  value: string;
  candidates: BranchChanges['candidates'];
  onSelect: (refName: string) => void;
}) {
  const { t } = useI18n();
  const { menuOpen, setMenuOpen, triggerRef, menuRef, menuStyle } = useAnchoredMenu('right');
  const label = t('workspace.changes.compareWith');
  const options = candidates.some((candidate) => candidate.refName === value)
    ? candidates
    : [{ refName: value, shortName: value }, ...candidates];
  const current = options.find((option) => option.refName === value)?.shortName ?? value;
  return (
    <span className="nara-ws-base">
      <span aria-hidden="true">←</span>
      <button
        ref={triggerRef}
        type="button"
        className="nara-ws-base-trigger"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={`${label}: ${current}`}
        title={menuOpen ? undefined : `${label}: ${current}`}
        onClick={() => setMenuOpen((open) => !open)}
      >
        <span>{current}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            tabIndex={-1}
            aria-label={label}
            className="nara-ctx-menu nara-ws-base-menu"
            style={menuStyle}
            onKeyDown={handleMenuKeyDown}
          >
            {options.map((option) => {
              const selected = option.refName === value;
              return (
                <button
                  key={option.refName}
                  type="button"
                  role="menuitem"
                  aria-current={selected ? 'true' : undefined}
                  className="nara-ctx-item"
                  title={option.refName}
                  onClick={() => {
                    setMenuOpen(false);
                    triggerRef.current?.focus();
                    if (!selected) onSelect(option.refName);
                  }}
                >
                  <span className="nara-ctx-icon">
                    <GitBranch size={14} aria-hidden="true" />
                  </span>
                  <span className="nara-ctx-label">{option.shortName}</span>
                  {selected && <Check size={13} aria-hidden="true" />}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </span>
  );
}
