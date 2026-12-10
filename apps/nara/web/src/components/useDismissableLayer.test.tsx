// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDismissableLayer, type UseDismissableLayerOptions } from './useDismissableLayer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('useDismissableLayer', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function mount(props: Omit<UseDismissableLayerOptions, 'refs'> & { withTrigger?: boolean }) {
    function Harness() {
      const panelRef = useRef<HTMLDivElement | null>(null);
      const triggerRef = useRef<HTMLButtonElement | null>(null);
      useDismissableLayer({
        ...props,
        refs: props.withTrigger ? [panelRef, triggerRef] : [panelRef],
      });
      return (
        <div>
          <button ref={triggerRef} type="button" data-testid="trigger">
            Trigger
          </button>
          <div ref={panelRef} data-testid="panel">
            <button type="button" data-testid="inside">
              Inside
            </button>
          </div>
          <button type="button" data-testid="outside">
            Outside
          </button>
        </div>
      );
    }
    act(() => root.render(<Harness />));
    return {
      trigger: host.querySelector<HTMLButtonElement>('[data-testid="trigger"]')!,
      inside: host.querySelector<HTMLButtonElement>('[data-testid="inside"]')!,
      outside: host.querySelector<HTMLButtonElement>('[data-testid="outside"]')!,
    };
  }

  it('dismisses on outside pointerdown while ignoring clicks inside allowed refs', () => {
    const onDismiss = vi.fn();
    const { trigger, inside, outside } = mount({ withTrigger: true, onDismiss });

    act(() => {
      inside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).not.toHaveBeenCalled();

    act(() => {
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('ignores Escape during IME composition via isComposing or keyCode 229', () => {
    const onEscapeKeyDown = vi.fn();
    mount({ onEscapeKeyDown });

    const composingEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    const legacyImeEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(legacyImeEvt, 'keyCode', { value: 229 });

    act(() => {
      window.dispatchEvent(composingEvt);
      window.dispatchEvent(legacyImeEvt);
    });
    expect(onEscapeKeyDown).not.toHaveBeenCalled();

    const realEvt = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      window.dispatchEvent(realEvt);
    });
    expect(onEscapeKeyDown).toHaveBeenCalledTimes(1);
    expect(realEvt.defaultPrevented).toBe(true);
  });

  it('respects requireFocusWithinForEscape and ignoreDefaultPrevented', () => {
    const onEscapeKeyDown = vi.fn();
    const { inside, outside } = mount({
      onEscapeKeyDown,
      requireFocusWithinForEscape: true,
      ignoreDefaultPrevented: true,
    });

    outside.focus();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onEscapeKeyDown).not.toHaveBeenCalled();

    inside.focus();
    const prevented = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    prevented.preventDefault();
    act(() => {
      window.dispatchEvent(prevented);
    });
    expect(onEscapeKeyDown).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onEscapeKeyDown).toHaveBeenCalledTimes(1);
  });

  it('supports mousedown, custom isInside, and onFocusOutside without enabling unrelated listeners', () => {
    const onPointerDownOutside = vi.fn();
    const onFocusOutside = vi.fn();
    const { outside, inside } = mount({
      pointerEvent: 'mousedown',
      pointerTarget: 'document',
      isInside: (target) => target instanceof Element && target.hasAttribute('data-allowed'),
      onPointerDownOutside,
      onFocusOutside,
    });

    const allowed = document.createElement('button');
    allowed.setAttribute('data-allowed', 'true');
    document.body.appendChild(allowed);

    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        allowed.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
        inside.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });
      expect(onPointerDownOutside).not.toHaveBeenCalled();
      expect(onFocusOutside).not.toHaveBeenCalled();

      act(() => {
        outside.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        outside.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      });
      expect(onPointerDownOutside).toHaveBeenCalledTimes(1);
      expect(onFocusOutside).toHaveBeenCalledTimes(1);
    } finally {
      allowed.remove();
    }
  });

  it('stays inert when disabled or when no boundary ref is attached', () => {
    const onDismiss = vi.fn();
    function Unattached() {
      const missingRef = useRef<HTMLDivElement | null>(null);
      useDismissableLayer({ refs: [missingRef], onPointerDownOutside: onDismiss });
      return null;
    }
    act(() => root.render(<Unattached />));
    act(() => {
      document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    expect(onDismiss).not.toHaveBeenCalled();

    const { outside } = mount({ enabled: false, onDismiss });
    act(() => {
      outside.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onDismiss).not.toHaveBeenCalled();
  });
});
