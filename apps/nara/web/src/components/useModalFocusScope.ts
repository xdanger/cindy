import { useEffect, useRef, type RefObject } from 'react';
import { useBackLayer } from '../app/useBackLayer';
import { isImeComposing } from '../ime';

export const FOCUSABLE_SELECTOR =
  'a[href], area[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), video[controls], audio[controls], [contenteditable="true"], iframe:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

export const SHELL_FOCUS_FALLBACK_SELECTOR =
  '.nara-sidebar-toggle-btn, .nara-sidebar button, .nara-rail button';

export function isFocusableVisible(el: HTMLElement): boolean {
  if (!el.isConnected || el.closest('[hidden], [aria-hidden="true"], [inert]') !== null) {
    return false;
  }
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ visibilityProperty: true });
  }
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    if (cur.style.display === 'none' || window.getComputedStyle(cur).display === 'none') {
      return false;
    }
  }
  return window.getComputedStyle(el).visibility !== 'hidden';
}

export function getVisibleFocusables(
  root: ParentNode,
  selector: string = FOCUSABLE_SELECTOR,
): HTMLElement[] {
  const active = document.activeElement;
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => (!el.hasAttribute('tabindex') || el.tabIndex >= 0) && (isFocusableVisible(el) || el === active),
  );
}

export interface UseModalFocusScopeOptions {
  enabled?: boolean;
  resetKey?: unknown;
  initialFocus?: 'first' | 'container' | 'none';
  deferInitialFocus?: boolean;
  restoreFocus?: boolean;
  restoreFallbackSelector?: string;
  containFocus?: boolean;
  capture?: boolean;
  ignoreDefaultPrevented?: boolean;
  stopEscapePropagation?: boolean;
  selector?: string;
  closeOnBack?: boolean;
}

const activeModalScopes: symbol[] = [];

export function useModalFocusScope(
  modalRef: RefObject<HTMLElement | null>,
  onEscape: () => void,
  initialFocusRef?: RefObject<HTMLElement | null>,
  options: UseModalFocusScopeOptions = {},
): void {
  const {
    enabled = true,
    resetKey,
    initialFocus = 'first',
    deferInitialFocus = false,
    restoreFocus = true,
    restoreFallbackSelector,
    containFocus = false,
    capture = true,
    ignoreDefaultPrevented = false,
    stopEscapePropagation = true,
    selector = FOCUSABLE_SELECTOR,
    closeOnBack = true,
  } = options;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;
  useBackLayer(enabled && closeOnBack, onEscape);

  useEffect(() => {
    if (!enabled) return;
    const scopeId = Symbol();
    activeModalScopes.push(scopeId);
    const isTopmost = () => activeModalScopes[activeModalScopes.length - 1] === scopeId;
    const prevFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const focusInitial = () => {
      if (!isTopmost()) return;
      const modal = modalRef.current;
      if (!modal || initialFocus === 'none') return;
      if (initialFocusRef?.current && !initialFocusRef.current.hasAttribute('disabled')) {
        initialFocusRef.current.focus();
        return;
      }
      if (initialFocus === 'container') {
        if (!modal.contains(document.activeElement)) {
          modal.focus({ preventScroll: true });
        }
        return;
      }
      const first = getVisibleFocusables(modal, selector)[0];
      if (first) {
        first.focus();
      } else {
        modal.focus();
      }
    };

    const raf = deferInitialFocus ? window.requestAnimationFrame(focusInitial) : null;
    if (!deferInitialFocus) {
      focusInitial();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isTopmost() || (ignoreDefaultPrevented && e.defaultPrevented) || isImeComposing(e)) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (stopEscapePropagation) {
          e.stopPropagation();
        }
        onEscapeRef.current();
        return;
      }
      if (e.key === 'Tab') {
        const modal = modalRef.current;
        if (!modal) return;
        const focusables = getVisibleFocusables(modal, selector);
        if (focusables.length === 0) {
          e.preventDefault();
          if (initialFocus === 'container') {
            modal.focus({ preventScroll: true });
          }
          return;
        }
        const first = focusables[0]!;
        const last = focusables[focusables.length - 1]!;
        const active =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (e.shiftKey) {
          if (!active || active === modal || !modal.contains(active) || active === first) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || !modal.contains(active) || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    const onFocusIn = containFocus
      ? () => {
          if (!isTopmost()) return;
          const modal = modalRef.current;
          if (!modal) return;
          const active = document.activeElement;
          if (active && active !== document.body && !modal.contains(active)) {
            modal.focus({ preventScroll: true });
          }
        }
      : null;

    window.addEventListener('keydown', onKeyDown, capture);
    if (onFocusIn) {
      window.addEventListener('focusin', onFocusIn);
    }
    return () => {
      const scopeIndex = activeModalScopes.lastIndexOf(scopeId);
      if (scopeIndex >= 0) {
        activeModalScopes.splice(scopeIndex, 1);
      }
      if (raf !== null) {
        window.cancelAnimationFrame(raf);
      }
      window.removeEventListener('keydown', onKeyDown, capture);
      if (onFocusIn) {
        window.removeEventListener('focusin', onFocusIn);
      }
      if (!restoreFocus) return;
      let restored = false;
      if (
        prevFocus &&
        prevFocus !== document.body &&
        prevFocus !== document.documentElement &&
        isFocusableVisible(prevFocus)
      ) {
        prevFocus.focus();
        restored = document.activeElement === prevFocus;
      }
      if (!restored && restoreFallbackSelector) {
        const fallback = Array.from(
          document.querySelectorAll<HTMLElement>(restoreFallbackSelector),
        ).find((el) => isFocusableVisible(el));
        fallback?.focus();
      }
    };
  }, [
    modalRef,
    initialFocusRef,
    enabled,
    resetKey,
    initialFocus,
    deferInitialFocus,
    restoreFocus,
    restoreFallbackSelector,
    containFocus,
    capture,
    ignoreDefaultPrevented,
    stopEscapePropagation,
    selector,
  ]);
}
