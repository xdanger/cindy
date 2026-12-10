import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Check,
  ClipboardList,
  CodeXml,
  Hand,
  Loader2,
  LockOpen,
  Sparkles,
} from 'lucide-react';
import { useI18n, type MessageKey } from '../i18n';
import {
  canonicalPermissionDisplayMode,
  type PermissionDisplayMode,
  type SharedPermissionMode,
} from '../permissionMode';
import { usePopoverViewportLayout } from './ComposerPickers';
import { isImeComposing } from '../ime';

const PERMISSION_ICONS: Readonly<Record<PermissionDisplayMode, typeof Hand>> = {
  ask: Hand,
  acceptEdits: CodeXml,
  auto: Sparkles,
  plan: ClipboardList,
  bypassPermissions: LockOpen,
};

export function permissionModeLabelKey(mode: SharedPermissionMode): MessageKey {
  switch (canonicalPermissionDisplayMode(mode)) {
    case 'ask':
      return 'permission.mode.ask.label';
    case 'acceptEdits':
      return 'permission.mode.acceptEdits.label';
    case 'auto':
      return 'permission.mode.auto.label';
    case 'plan':
      return 'permission.mode.plan.label';
    case 'bypassPermissions':
      return 'permission.mode.bypassPermissions.label';
  }
}

export function permissionModeDescKey(mode: SharedPermissionMode): MessageKey {
  switch (canonicalPermissionDisplayMode(mode)) {
    case 'ask':
      return 'permission.mode.ask.desc';
    case 'acceptEdits':
      return 'permission.mode.acceptEdits.desc';
    case 'auto':
      return 'permission.mode.auto.desc';
    case 'plan':
      return 'permission.mode.plan.desc';
    case 'bypassPermissions':
      return 'permission.mode.bypassPermissions.desc';
  }
}

export function PermissionModeIcon({
  mode,
  size = 15,
}: {
  mode: SharedPermissionMode;
  size?: number;
}) {
  const Icon = PERMISSION_ICONS[canonicalPermissionDisplayMode(mode)] ?? Hand;
  return <Icon size={size} aria-hidden="true" />;
}

export function PermissionPicker({
  modes,
  value,
  disabled = false,
  disabledTitle = null,
  switching = false,
  open,
  onOpenChange,
  onSelect,
}: {
  modes: readonly SharedPermissionMode[];
  value: SharedPermissionMode;
  disabled?: boolean;
  disabledTitle?: string | null;
  switching?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelect: (mode: SharedPermissionMode) => void;
}) {
  const { t } = useI18n();
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const { openUpward, style: popoverStyle } = usePopoverViewportLayout(
    open,
    anchorRef,
    popoverRef,
    `${modes.join(',')}:${value}`,
  );

  const closeAndRestoreFocus = () => {
    onOpenChange(false);
    window.setTimeout(() => triggerRef.current?.focus(), 0);
  };

  useEffect(() => {
    if (!open) return;
    const selectedIdx = Math.max(
      0,
      modes.findIndex((m) => m === value),
    );
    const timer = window.setTimeout(() => {
      optionRefs.current[selectedIdx]?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open, modes, value]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(event.target as Node)) {
        onOpenChange(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      closeAndRestoreFocus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open, onOpenChange]);

  const handleOptionKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (isImeComposing(event) || modes.length === 0) return;
    let nextIndex: number | null = null;
    if (event.key === 'ArrowDown') {
      nextIndex = (index + 1) % modes.length;
    } else if (event.key === 'ArrowUp') {
      nextIndex = (index - 1 + modes.length) % modes.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = modes.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    optionRefs.current[nextIndex]?.focus();
  };

  const currentLabel = t(permissionModeLabelKey(value));
  const triggerAria = t('permission.triggerAria', { mode: currentLabel });
  const triggerTitle = disabled && disabledTitle ? disabledTitle : triggerAria;

  return (
    <div className="nara-composer-picker-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`nara-attach-btn nara-permission-trigger${open ? ' is-open' : ''}`}
        disabled={disabled || modes.length === 0}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={triggerAria}
        title={triggerTitle}
        data-testid="nara-permission-trigger"
        onClick={() => onOpenChange(!open)}
      >
        {switching ? (
          <span className="nara-spin" aria-hidden="true">
            <Loader2 size={14} />
          </span>
        ) : (
          <PermissionModeIcon mode={value} size={15} />
        )}
      </button>

      {open && !disabled && modes.length > 0 && (
        <div
          ref={popoverRef}
          className={`nara-composer-popover nara-permission-popover${openUpward ? ' is-upward' : ''}`}
          style={popoverStyle}
          role="dialog"
          aria-label={t('permission.menuLabel')}
          data-testid="nara-permission-popover"
        >
          <div
            className="nara-popover-scroll nara-permission-list"
            role="listbox"
            aria-label={t('permission.menuLabel')}
          >
            {modes.map((mode, index) => {
              const isSelected = mode === value;
              return (
                <button
                  key={mode}
                  ref={(el) => {
                    optionRefs.current[index] = el;
                  }}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`nara-popover-row nara-permission-row${isSelected ? ' is-selected' : ''}`}
                  data-permission-mode={mode}
                  onKeyDown={(e) => handleOptionKeyDown(e, index)}
                  onClick={() => {
                    onSelect(mode);
                    closeAndRestoreFocus();
                  }}
                >
                  <span className="nara-popover-row-icon nara-permission-row-icon">
                    <PermissionModeIcon mode={mode} size={15} />
                  </span>
                  <span className="nara-popover-row-body">
                    <span className="nara-popover-row-title">{t(permissionModeLabelKey(mode))}</span>
                    <span className="nara-permission-row-desc">{t(permissionModeDescKey(mode))}</span>
                  </span>
                  {isSelected && (
                    <Check
                      size={14}
                      className="nara-permission-row-check"
                      aria-hidden="true"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
