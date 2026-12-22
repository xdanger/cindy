import { useLayoutEffect, useRef, type RefObject } from 'react';
import { isFocusableVisible } from './useModalFocusScope';

const TEXT_ENTRY_SELECTOR = 'input, textarea, select, [contenteditable="true"]';

function keyboardOpener(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  if (active.matches(TEXT_ENTRY_SELECTOR)) return null;
  return active.matches(':focus-visible') ? active : null;
}

export function useSidePanelFocus(
  panelRef: RefObject<HTMLElement | null>,
  open: boolean,
  fallbackRef: RefObject<HTMLElement | null>,
): void {
  const wasOpenRef = useRef(open);
  const openerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (wasOpenRef.current === open) return;
    wasOpenRef.current = open;
    if (open) {
      openerRef.current = keyboardOpener();
      if (openerRef.current) panelRef.current?.focus({ preventScroll: true });
      return;
    }
    const opener = openerRef.current;
    openerRef.current = null;
    const active = document.activeElement;
    if (!opener || (active && active !== document.body && !panelRef.current?.contains(active))) {
      return;
    }
    const target = isFocusableVisible(opener) ? opener : fallbackRef.current;
    target?.focus({ preventScroll: true });
  }, [open, panelRef, fallbackRef]);
}
