import { useEffect, useRef, type RefObject } from 'react';
import { useBackLayer } from '../app/useBackLayer';
import { isImeComposing } from '../ime';

type ListenerTargetKind = 'window' | 'document';

export interface UseDismissableLayerOptions {
  enabled?: boolean;
  refs?: readonly RefObject<Node | null>[];
  isInside?: (target: EventTarget | null) => boolean;
  onDismiss?: () => void;
  onPointerDownOutside?: (event: PointerEvent | MouseEvent) => void;
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
  onFocusOutside?: (event: FocusEvent) => void;
  pointerEvent?: 'pointerdown' | 'mousedown' | null;
  pointerTarget?: ListenerTargetKind;
  pointerCapture?: boolean;
  escapeTarget?: ListenerTargetKind;
  escapeCapture?: boolean;
  ignoreDefaultPrevented?: boolean;
  preventEscapeDefault?: boolean;
  stopEscapePropagation?: boolean;
  requireFocusWithinForEscape?: boolean;
  closeOnBack?: boolean;
}

function resolveTarget(kind: ListenerTargetKind): Window | Document {
  return kind === 'document' ? document : window;
}

export function useDismissableLayer(options: UseDismissableLayerOptions): void {
  const {
    enabled = true,
    pointerEvent = 'pointerdown',
    pointerTarget = 'window',
    pointerCapture = false,
    escapeTarget = 'window',
    escapeCapture = true,
  } = options;
  const hasPointer = pointerEvent !== null && Boolean(options.onPointerDownOutside || options.onDismiss);
  const hasEscape = Boolean(options.onEscapeKeyDown || options.onDismiss);
  const hasFocusOutside = Boolean(options.onFocusOutside);

  const optionsRef = useRef(options);
  optionsRef.current = options;

  useBackLayer(enabled && (options.closeOnBack ?? (hasPointer && hasEscape)), () => {
    const { onEscapeKeyDown, onDismiss } = optionsRef.current;
    if (onEscapeKeyDown) onEscapeKeyDown(new KeyboardEvent('keydown', { key: 'Escape' }));
    else onDismiss?.();
  });

  useEffect(() => {
    if (!enabled || (!hasPointer && !hasEscape && !hasFocusOutside)) return;

    const hasBoundary = () => {
      const { refs, isInside } = optionsRef.current;
      return Boolean(isInside || !refs || refs.length === 0 || refs.some((ref) => ref.current !== null));
    };

    const isEventInside = (target: EventTarget | null) => {
      const { refs, isInside } = optionsRef.current;
      if (target instanceof Node && refs?.some((ref) => ref.current?.contains(target))) {
        return true;
      }
      return Boolean(isInside?.(target));
    };

    const pTarget = resolveTarget(pointerTarget);
    const eTarget = resolveTarget(escapeTarget);

    const handlePointer = (event: Event) => {
      if (!hasBoundary()) return;
      if (!(event.target instanceof Node) || isEventInside(event.target)) return;
      const opts = optionsRef.current;
      if (opts.onPointerDownOutside) {
        opts.onPointerDownOutside(event as PointerEvent | MouseEvent);
      } else {
        opts.onDismiss?.();
      }
    };

    const handleKeyDown = (event: Event) => {
      const keyEvent = event as KeyboardEvent;
      const opts = optionsRef.current;
      if (keyEvent.key !== 'Escape' || isImeComposing(keyEvent)) return;
      if (opts.ignoreDefaultPrevented && keyEvent.defaultPrevented) return;
      if (opts.requireFocusWithinForEscape) {
        const active = document.activeElement;
        if (active && active !== document.body && !isEventInside(active)) return;
      }
      if (opts.preventEscapeDefault ?? true) {
        keyEvent.preventDefault();
      }
      if (opts.stopEscapePropagation ?? true) {
        keyEvent.stopPropagation();
      }
      if (opts.onEscapeKeyDown) {
        opts.onEscapeKeyDown(keyEvent);
      } else {
        opts.onDismiss?.();
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (!hasBoundary()) return;
      if (!(event.target instanceof Node) || isEventInside(event.target)) return;
      optionsRef.current.onFocusOutside?.(event);
    };

    if (hasPointer && pointerEvent) {
      pTarget.addEventListener(pointerEvent, handlePointer, pointerCapture);
    }
    if (hasEscape) {
      eTarget.addEventListener('keydown', handleKeyDown, escapeCapture);
    }
    if (hasFocusOutside) {
      window.addEventListener('focusin', handleFocusIn);
    }

    return () => {
      if (hasPointer && pointerEvent) {
        pTarget.removeEventListener(pointerEvent, handlePointer, pointerCapture);
      }
      if (hasEscape) {
        eTarget.removeEventListener('keydown', handleKeyDown, escapeCapture);
      }
      if (hasFocusOutside) {
        window.removeEventListener('focusin', handleFocusIn);
      }
    };
  }, [
    enabled,
    pointerEvent,
    pointerTarget,
    pointerCapture,
    escapeTarget,
    escapeCapture,
    hasPointer,
    hasEscape,
    hasFocusOutside,
  ]);
}
