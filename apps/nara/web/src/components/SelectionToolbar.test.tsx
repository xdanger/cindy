// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

vi.mock('../threadContextMenuModel', () => ({
  copyTextToClipboard: vi.fn(async () => true),
  copyRichTextToClipboard: vi.fn(async () => true),
}));

import { I18nProvider } from '../i18n';
import { resolveShortcutBindings, saveShortcutOverrides, type ShortcutBindings } from '../shortcuts';
import { copyRichTextToClipboard, copyTextToClipboard } from '../threadContextMenuModel';
import { SelectionToolbar, matchSelectionShortcutAction } from './SelectionToolbar';

const RECT = (left: number, top: number, width: number, height: number): DOMRect =>
  ({
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }) as DOMRect;

function dispatchKey(
  init: KeyboardEventInit & { keyCode?: number; isComposing?: boolean },
  target: EventTarget = document.body,
): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode });
  }
  if (init.isComposing !== undefined) {
    Object.defineProperty(event, 'isComposing', { value: init.isComposing });
  }
  target.dispatchEvent(event);
  return event;
}

describe('SelectionToolbar keyboard shortcuts', () => {
  let host: HTMLDivElement;
  let root: Root;
  let origElementFromPoint: typeof document.elementFromPoint | undefined;
  let origGetClientRects: typeof Range.prototype.getClientRects | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.mocked(copyTextToClipboard).mockClear();
    vi.mocked(copyRichTextToClipboard).mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    origElementFromPoint = document.elementFromPoint;
    origGetClientRects = Range.prototype.getClientRects;
    Range.prototype.getClientRects = () => [RECT(100, 200, 220, 20)] as unknown as DOMRectList;
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    window.getSelection()?.removeAllRanges();
    if (origElementFromPoint) {
      document.elementFromPoint = origElementFromPoint;
    } else {
      delete (document as Partial<Document>).elementFromPoint;
    }
    if (origGetClientRects) {
      Range.prototype.getClientRects = origGetClientRects;
    } else {
      delete (Range.prototype as Partial<Range>).getClientRects;
    }
    saveShortcutOverrides({});
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function mountToolbar(opts?: {
    scopeKey?: string;
    shortcutBindings?: ShortcutBindings;
    active?: boolean;
    canReply?: boolean;
    onReply?: (md: string) => boolean;
  }) {
    const onReply = vi.fn(opts?.onReply ?? (() => true));
    const onCopied = vi.fn();

    function Harness({
      scopeKey,
      shortcutBindings,
      active,
      canReply,
    }: {
      scopeKey?: string;
      shortcutBindings?: ShortcutBindings;
      active: boolean;
      canReply: boolean;
    }) {
      const scrollRef = useRef<HTMLDivElement | null>(null);
      return (
        <I18nProvider>
          <div ref={scrollRef} data-testid="transcript">
            <p>Selected transcript line</p>
          </div>
          <SelectionToolbar
            rootRef={scrollRef}
            scopeKey={scopeKey}
            shortcutBindings={shortcutBindings}
            active={active}
            canReply={canReply}
            onReply={onReply}
            onCopied={onCopied}
          />
        </I18nProvider>
      );
    }

    const render = (
      active = opts?.active ?? true,
      canReply = opts?.canReply ?? true,
      scopeKey = opts?.scopeKey,
      shortcutBindings = opts?.shortcutBindings,
    ) => {
      act(() => {
        root.render(
          <Harness scopeKey={scopeKey} shortcutBindings={shortcutBindings} active={active} canReply={canReply} />,
        );
      });
    };

    render();

    const transcript = host.querySelector('[data-testid="transcript"]') as HTMLDivElement;
    transcript.getBoundingClientRect = () => RECT(0, 0, 800, 600);
    const textNode = transcript.querySelector('p')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(textNode, 0);
    range.setEnd(textNode, textNode.data.length);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);

    act(() => {
      document.dispatchEvent(new Event('selectionchange'));
      vi.advanceTimersByTime(150);
    });

    const toolbar = document.body.querySelector('.nara-selection-toolbar') as HTMLDivElement;
    expect(toolbar).not.toBeNull();
    toolbar.getBoundingClientRect = () => RECT(180, 150, 94, 34);
    for (const [index, btn] of Array.from(toolbar.querySelectorAll('button')).entries()) {
      btn.getBoundingClientRect = () => RECT(183 + index * 30, 153, 28, 28);
    }
    document.elementFromPoint = vi.fn(() => toolbar);

    return { toolbar, transcript, onReply, onCopied, render };
  }

  it('matches bare letters, shifted letters, and IME Process keyCodes while rejecting modifiers', () => {
    expect(
      matchSelectionShortcutAction(
        { key: 'r', code: 'KeyR', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        true,
      )?.id,
    ).toBe('replyToSelection');
    expect(
      matchSelectionShortcutAction(
        { key: 'R', code: 'KeyR', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true },
        true,
      )?.id,
    ).toBe('replyToSelection');
    expect(
      matchSelectionShortcutAction(
        { key: 'Process', code: 'KeyC', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        true,
      )?.id,
    ).toBe('copySelectionMarkdown');
    expect(
      matchSelectionShortcutAction(
        { key: 'S', code: 'KeyS', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true },
        true,
      )?.id,
    ).toBe('copySelectionStyled');
    expect(
      matchSelectionShortcutAction(
        { key: 'r', code: 'KeyR', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false },
        true,
      ),
    ).toBeUndefined();
    expect(
      matchSelectionShortcutAction(
        { key: 'c', code: 'KeyC', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false },
        false,
      ),
    ).toBeUndefined();
  });

  it('handles R under an active IME (keyCode 229) and defers reply past the keydown turn', () => {
    const { onReply } = mountToolbar();
    const evt = dispatchKey({ key: 'Process', code: 'KeyR', keyCode: 229, isComposing: true });
    expect(evt.defaultPrevented).toBe(true);
    expect(onReply).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onReply).toHaveBeenCalledWith('Selected transcript line', expect.any(Range));
    expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();
  });

  it('handles Shift+C and Shift+S as well as IME C and S copy shortcuts', async () => {
    const first = mountToolbar();
    const evtC = dispatchKey({ key: 'C', code: 'KeyC', shiftKey: true });
    expect(evtC.defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(copyTextToClipboard).toHaveBeenCalledWith('Selected transcript line');
    expect(first.onCopied).toHaveBeenCalledWith('markdown', true);

    act(() => {
      root.unmount();
    });
    root = createRoot(host);

    const second = mountToolbar();
    const evtS = dispatchKey({ key: 'Process', code: 'KeyS', keyCode: 229 });
    expect(evtS.defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
    });
    expect(copyRichTextToClipboard).toHaveBeenCalledTimes(1);
    expect(second.onCopied).toHaveBeenCalledWith('styled', true);
  });

  it('ignores shortcuts when focus is in an editable element', () => {
    const { onReply } = mountToolbar();
    const input = document.createElement('input');
    document.body.appendChild(input);
    input.focus();
    const inputEvt = dispatchKey({ key: 'r', code: 'KeyR' }, input);
    expect(inputEvt.defaultPrevented).toBe(false);
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(onReply).not.toHaveBeenCalled();
    input.remove();
  });

  it('ignores shortcuts when a modal covers the toolbar, yet responds when a button stays uncovered', () => {
    const { onReply, toolbar } = mountToolbar();
    const backdrop = document.createElement('div');
    document.body.appendChild(backdrop);
    document.elementFromPoint = vi.fn(() => backdrop);
    const coveredEvt = dispatchKey({ key: 'r', code: 'KeyR' });
    expect(coveredEvt.defaultPrevented).toBe(false);

    const replyBtn = toolbar.querySelectorAll('button')[0]!;
    document.elementFromPoint = vi.fn((x: number) => (x < 210 ? replyBtn : backdrop));
    let partialEvt!: KeyboardEvent;
    act(() => {
      partialEvt = dispatchKey({ key: 'r', code: 'KeyR' });
    });
    expect(partialEvt.defaultPrevented).toBe(true);

    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(onReply).toHaveBeenCalledTimes(1);
    backdrop.remove();
  });

  it('yields Shift+R/C/S when a user explicitly bound that combo to a global shortcut', () => {
    const overridden = resolveShortcutBindings({ openPreferences: 'Shift+R' });
    expect(
      matchSelectionShortcutAction(
        { key: 'R', code: 'KeyR', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true },
        true,
        overridden,
      ),
    ).toBeUndefined();
    expect(
      matchSelectionShortcutAction(
        { key: 'r', code: 'KeyR', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false },
        true,
        overridden,
      )?.id,
    ).toBe('replyToSelection');

    saveShortcutOverrides({});
    const { onReply } = mountToolbar({ scopeKey: 'thread-1', shortcutBindings: overridden });
    const shiftEvt = dispatchKey({ key: 'R', code: 'KeyR', shiftKey: true });
    expect(shiftEvt.defaultPrevented).toBe(false);
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(onReply).not.toHaveBeenCalled();
  });

  it('cancels a deferred keyboard reply if the toolbar deactivates or switches threads before the tick runs', () => {
    const first = mountToolbar({ scopeKey: 'thread-a' });
    dispatchKey({ key: 'r', code: 'KeyR' });
    first.render(false, true, 'thread-a');
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(first.onReply).not.toHaveBeenCalled();

    act(() => {
      root.unmount();
    });
    root = createRoot(host);

    const second = mountToolbar({ scopeKey: 'thread-a' });
    dispatchKey({ key: 'r', code: 'KeyR' });
    second.render(true, true, 'thread-b');
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(second.onReply).not.toHaveBeenCalled();
  });

  it('dismisses on native copy inside rootRef without clearing DOM selection or reopening from queued timers', () => {
    const dispatchPointer = (type: string, target: EventTarget) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 120,
        clientY: 210,
      });
      Object.defineProperty(event, 'pointerType', { value: 'mouse' });
      target.dispatchEvent(event);
    };
    const { transcript } = mountToolbar();
    const paragraph = transcript.querySelector('p')!;
    const outside = document.createElement('p');
    outside.textContent = 'Outside transcript';
    document.body.appendChild(outside);
    try {
      act(() => {
        outside.dispatchEvent(new Event('copy', { bubbles: true }));
      });
      expect(document.body.querySelector('.nara-selection-toolbar')).not.toBeNull();

      act(() => {
        paragraph.dispatchEvent(new Event('copy', { bubbles: true }));
      });
      expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();
      expect(window.getSelection()?.toString()).toBe('Selected transcript line');

      act(() => {
        dispatchPointer('pointerdown', paragraph);
        dispatchPointer('pointerup', paragraph);
        paragraph.dispatchEvent(new Event('copy', { bubbles: true }));
        vi.advanceTimersByTime(10);
      });
      expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();
      expect(window.getSelection()?.toString()).toBe('Selected transcript line');

      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(50);
        paragraph.dispatchEvent(new Event('copy', { bubbles: true }));
        vi.advanceTimersByTime(100);
      });
      expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();
      expect(window.getSelection()?.toString()).toBe('Selected transcript line');

      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(150);
      });
      expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();

      const initialText = paragraph.firstChild as Text;
      window.getSelection()!.setBaseAndExtent(initialText, 0, initialText, 12);
      act(() => {
        document.dispatchEvent(new Event('selectionchange'));
        vi.advanceTimersByTime(150);
      });
      expect(document.body.querySelector('.nara-selection-toolbar')).not.toBeNull();

      const input = document.createElement('input');
      document.body.appendChild(input);
      try {
        input.focus();
        act(() => {
          input.dispatchEvent(new Event('copy', { bubbles: true }));
        });
        expect(document.body.querySelector('.nara-selection-toolbar')).not.toBeNull();
      } finally {
        input.blur();
        input.remove();
      }

      const above = document.createElement('p');
      above.textContent = 'Above transcript';
      transcript.parentElement!.insertBefore(above, transcript);
      try {
        const transcriptText = paragraph.firstChild as Text;
        const aboveText = above.firstChild as Text;
        const selection = window.getSelection()!;
        selection.setBaseAndExtent(transcriptText, transcriptText.data.length, aboveText, 0);
        act(() => {
          document.dispatchEvent(new Event('selectionchange'));
          vi.advanceTimersByTime(150);
        });
        expect(document.body.querySelector('.nara-selection-toolbar')).not.toBeNull();

        act(() => {
          above.dispatchEvent(new Event('copy', { bubbles: true }));
        });
        expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();
        expect(selection.isCollapsed).toBe(false);
        expect(selection.anchorNode).toBe(transcriptText);

        selection.setBaseAndExtent(transcriptText, 0, transcriptText, 8);
        act(() => {
          dispatchPointer('pointerdown', paragraph);
          paragraph.dispatchEvent(new Event('copy', { bubbles: true }));
          dispatchPointer('pointerup', paragraph);
          vi.advanceTimersByTime(10);
        });
        expect(document.body.querySelector('.nara-selection-toolbar')).toBeNull();
        expect(selection.toString()).toBe('Selected');

        act(() => {
          dispatchPointer('pointerdown', paragraph);
          paragraph.dispatchEvent(new Event('copy', { bubbles: true }));
          selection.setBaseAndExtent(transcriptText, 0, transcriptText, transcriptText.data.length);
          dispatchPointer('pointerup', paragraph);
          vi.advanceTimersByTime(10);
        });
        expect(document.body.querySelector('.nara-selection-toolbar')).not.toBeNull();
      } finally {
        above.remove();
      }

      const clearTimeoutSpy = vi.spyOn(window, 'clearTimeout');
      act(() => {
        dispatchPointer('pointerdown', paragraph);
        dispatchPointer('pointerup', paragraph);
      });
      clearTimeoutSpy.mockClear();
      act(() => {
        root.unmount();
      });
      expect(clearTimeoutSpy).toHaveBeenCalled();
      root = createRoot(host);
    } finally {
      outside.remove();
    }
  });
});
