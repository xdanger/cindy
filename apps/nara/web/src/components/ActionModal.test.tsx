// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActionModal } from './ActionModal';
import { useModalFocusScope } from './useModalFocusScope';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('ActionModal', () => {
  let host: HTMLDivElement;
  let opener: HTMLButtonElement;
  let root: Root;

  beforeEach(() => {
    opener = document.createElement('button');
    opener.textContent = 'Open';
    document.body.appendChild(opener);
    opener.focus();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    opener.remove();
  });

  it('sets dialog semantics, manages initial focus, traps Tab, guards IME Escape, and restores focus', () => {
    const onClose = vi.fn();
    function Dialog() {
      const cancelRef = useRef<HTMLButtonElement | null>(null);
      return (
        <ActionModal
          title="Delete item"
          titleId="delete-title"
          onClose={onClose}
          closeLabel="Close"
          initialFocusRef={cancelRef}
          footer={
            <>
              <button ref={cancelRef} type="button">
                Cancel
              </button>
              <button type="button">Confirm</button>
            </>
          }
        >
          <p>Body text</p>
        </ActionModal>
      );
    }

    act(() => root.render(<Dialog />));
    const dialog = host.querySelector<HTMLDivElement>('[role="dialog"]')!;
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('delete-title');
    expect(host.querySelector('.nara-action-modal-body')?.textContent).toBe('Body text');

    const buttons = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button'));
    const [closeBtn, cancelBtn, confirmBtn] = buttons;
    expect(document.activeElement).toBe(cancelBtn);

    confirmBtn!.focus();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(closeBtn);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true }),
      );
    });
    expect(document.activeElement).toBe(confirmBtn);

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => root.unmount());
    expect(document.activeElement).toBe(opener);
  });

  it('respects closeDisabled and opts into backdrop dismissal only when requested', () => {
    const onClose = vi.fn();
    act(() =>
      root.render(
        <ActionModal title="Busy modal" ariaLabel="Busy modal" onClose={onClose} closeLabel="Close" closeDisabled closeOnBackdrop>
          <span>Working</span>
        </ActionModal>,
      ),
    );
    const backdrop = host.querySelector<HTMLDivElement>('.nara-modal-backdrop')!;
    const closeBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    expect(closeBtn.disabled).toBe(true);

    act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    act(() =>
      root.render(
        <ActionModal title="Ready modal" ariaLabel="Ready modal" onClose={onClose} closeOnBackdrop>
          <span>Ready</span>
        </ActionModal>,
      ),
    );
    expect(host.querySelector('button[aria-label="Close"]')).toBeNull();
    act(() => {
      host.querySelector('.nara-action-modal')!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders confirm variant classes and routes custom onEscape', () => {
    const onClose = vi.fn();
    const onEscape = vi.fn();
    act(() =>
      root.render(
        <ActionModal
          variant="confirm"
          title="Confirm action"
          titleId="confirm-title"
          describedBy="confirm-desc"
          footerClassName="is-wrap"
          onClose={onClose}
          onEscape={onEscape}
          footer={<button type="button">OK</button>}
        >
          <p id="confirm-desc">Proceed?</p>
        </ActionModal>,
      ),
    );
    const dialog = host.querySelector<HTMLDivElement>('.nara-action-modal.nara-confirm-dialog')!;
    expect(dialog.getAttribute('aria-describedby')).toBe('confirm-desc');
    expect(dialog.querySelector('.nara-action-modal-head')).toBeNull();
    expect(dialog.querySelector('.nara-confirm-dialog-title')?.textContent).toBe('Confirm action');
    expect(dialog.querySelector('.nara-confirm-dialog-footer.is-wrap')).not.toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('skips controls hidden by stylesheet display:none and restores fallback focus when opened from document.body', () => {
    const style = document.createElement('style');
    style.textContent = '.test-hidden-wrap { display: none; }';
    document.head.appendChild(style);
    const fallback = document.createElement('button');
    fallback.className = 'test-shell-fallback';
    document.body.appendChild(fallback);
    opener.blur();
    expect(document.activeElement).toBe(document.body);

    function ScopedDialog() {
      const ref = useRef<HTMLDivElement | null>(null);
      useModalFocusScope(ref, () => undefined, undefined, {
        restoreFallbackSelector: '.test-shell-fallback',
      });
      return (
        <div ref={ref} tabIndex={-1}>
          <div className="test-hidden-wrap">
            <button type="button" data-testid="hidden-btn">
              Hidden
            </button>
          </div>
          <button type="button" data-testid="first-visible">
            First
          </button>
          <button type="button" data-testid="last-visible">
            Last
          </button>
        </div>
      );
    }

    try {
      act(() => root.render(<ScopedDialog />));
      const first = host.querySelector<HTMLButtonElement>('[data-testid="first-visible"]')!;
      const last = host.querySelector<HTMLButtonElement>('[data-testid="last-visible"]')!;
      expect(document.activeElement).toBe(first);

      last.focus();
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
      });
      expect(document.activeElement).toBe(first);

      act(() => root.unmount());
      expect(document.activeElement).toBe(fallback);
    } finally {
      style.remove();
      fallback.remove();
    }
  });
});
