// @vitest-environment jsdom
// Basis: Production Nara diagnostics on iPhone Safari (iOS 18.7) recorded React Error #185 ("Maximum update depth exceeded") inside NewThreadModal's MarkdownComposer onChange -> setPrompt during DOMObserver.flush/readDOMChange deletes.
// Coverage gap: Existing Nara tests cover markdownComposerSchema and composerState as pure logic but never mount NewThreadModal/MarkdownComposer/ImageLightbox together under React 19 discrete-lane DOM mutations or verify useEditor options stability across typing renders.
// Minimal failing input: Mounting NewThreadModal (which passes an inline onClose callback to ImageLightbox) and performing >50 discrete-event DOM deletions in MarkdownComposer triggers ImageLightbox's [target, onClose] useEffect to enqueue a DefaultLane setState on every SyncLane commit, tripping React Error #185 on edit #52; typing also triggers editor.setOptions on every keystroke when editorProps is recreated per render.
// Tier: unit
import React, { act, Component, useLayoutEffect, useRef, useState } from 'react';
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

import { api } from '../api';
import { I18nProvider } from '../i18n';
import { ImageLightbox } from './ComposerAttachments';
import { MarkdownComposer, type MarkdownComposerHandle } from './MarkdownComposer';
import { NewThreadModal } from './NewThreadModal';

function installProseMirrorJsdomPolyfills(): void {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
  }
  if (!Element.prototype.getClientRects) {
    Element.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  HTMLElement.prototype.scrollIntoView = () => {};
}

async function flushUi(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
}

describe('MarkdownComposer & NewThreadModal React #185 regression', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    installProseMirrorJsdomPolyfills();
    vi.spyOn(api, 'retainDeviceConfig').mockReturnValue(() => undefined);
    vi.spyOn(api, 'getDeviceConfigSnapshot').mockReturnValue({
      primaryLoaded: true,
      coreReady: true,
      hasStalePrimary: false,
      remoteCatalogsFresh: true,
      hasStaleWorkdirs: false,
      meta: {
        agents: [{ id: 'claude-code', name: 'Claude Code' }],
        providers: [
          {
            id: 'anthropic',
            name: 'Claude',
            connected: true,
            agents: ['claude-code'],
            routing: {
              'claude-code': { wireProtocol: 'anthropic-messages' },
            },
            models: {
              'claude-code': [
                {
                  id: 'claude-sonnet-4-5',
                  name: 'Sonnet 4.5',
                  group: 'anthropic',
                  efforts: ['low', 'medium', 'high'],
                  defaultEffort: 'medium',
                },
              ],
            },
          },
        ],
        workdirs: ['/workspace/cindy'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'peekCachedRunnerWorkdirs').mockReturnValue([]);

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    delete (window as unknown as { event?: unknown }).event;
    root.unmount();
    container.remove();
    vi.restoreAllMocks();
  });

  it('does not trigger React Error #185 during >50 rapid discrete DOM deletions in NewThreadModal', async () => {
    const uncaughtErrors: unknown[] = [];
    const onError = (e: ErrorEvent) => {
      e.preventDefault();
      uncaughtErrors.push(e.error ?? e.message);
    };
    window.addEventListener('error', onError);

    const createThreadSpy = vi.spyOn(api, 'createThread').mockResolvedValue({
      threadId: 'thread-1',
      executorId: 'dev-1',
      sessionId: 'session-1',
    });

    const runners = [
      {
        deviceId: 'dev-1',
        name: 'MacBook',
        platform: 'darwin',
        online: true,
        remoteControlEnabled: true,
        lastSeenAt: Date.now(),
      },
    ] as Parameters<typeof NewThreadModal>[0]['runners'];

    root.render(
      <I18nProvider>
        <NewThreadModal
          open={true}
          accountScope="acct-1"
          runners={runners}
          sendShortcut="⌘Enter"
          onClose={() => undefined}
        />
      </I18nProvider>,
    );

    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    expect(editorEl?.editor).toBeTruthy();

    editorEl!.editor.commands.insertContent('a'.repeat(70));
    await flushUi();
    expect(editorEl!.editor.state.doc.textContent).toBe('a'.repeat(70));

    // Simulate discrete browser input event context (SyncLane) while MutationObserver flushes deletions.
    Object.defineProperty(window, 'event', {
      value: { type: 'input' },
      configurable: true,
      writable: true,
    });

    const p = editorEl!.querySelector('p')!;
    for (let i = 0; i < 60; i += 1) {
      const textNode = p.firstChild;
      if (!textNode || !textNode.nodeValue) break;
      textNode.nodeValue = textNode.nodeValue.slice(0, -1);
      await Promise.resolve();
      await Promise.resolve();
    }

    delete (window as unknown as { event?: unknown }).event;
    await flushUi();
    window.removeEventListener('error', onError);

    expect(uncaughtErrors).toEqual([]);
    expect(editorEl!.editor.state.doc.textContent).toBe('a'.repeat(10));
    expect(p.textContent).toBe('a'.repeat(10));

    // Confirm NewThreadModal's React `prompt` state actually received the DOMObserver updates.
    const submitBtn = container.querySelector('.nara-send-circle') as HTMLButtonElement | null;
    expect(submitBtn).toBeTruthy();
    expect(submitBtn!.disabled).toBe(false);
    submitBtn!.click();
    await flushUi();
    expect(createThreadSpy).toHaveBeenCalledTimes(1);
    expect(createThreadSpy).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'a'.repeat(10) }));
  });

  it('does not call editor.setOptions on every keystroke render in MarkdownComposer', async () => {
    const receivedValues: string[] = [];
    function ControlledComposer() {
      const [val, setVal] = useState('');
      const [, setPlainEnter] = useState(true);
      return (
        <>
          <MarkdownComposer
            value={val}
            placeholder="Ask anything..."
            ariaLabel="Ask anything..."
            onChange={(next) => {
              receivedValues.push(next);
              setVal(next);
            }}
            onPlainEnterSendChange={setPlainEnter}
          />
          <output data-testid="controlled-value">{val}</output>
        </>
      );
    }

    root.render(<ControlledComposer />);
    await flushUi();

    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    const editor = editorEl?.editor;
    expect(editor).toBeTruthy();
    expect(editorEl?.getAttribute('aria-label')).toBe('Ask anything...');

    editor.commands.insertContent('hello world');
    await flushUi();
    expect(editor.state.doc.textContent).toBe('hello world');

    const setOptionsSpy = vi.spyOn(editor, 'setOptions');
    const p = editorEl!.querySelector('p')!;
    for (let i = 0; i < 5; i += 1) {
      const textNode = p.firstChild!;
      textNode.nodeValue = textNode.nodeValue!.slice(0, -1);
      await flushUi();
    }

    expect(editor.state.doc.textContent).toBe('hello ');
    expect(receivedValues.slice(-5)).toEqual(['hello worl', 'hello wor', 'hello wo', 'hello w', 'hello ']);
    expect(container.querySelector('[data-testid="controlled-value"]')?.textContent).toBe('hello ');
    expect(setOptionsSpy).not.toHaveBeenCalled();
    expect(p.textContent).toBe('hello ');
  });

  // Basis: Reply on text selected in the transcript quotes it through `insertQuote`; the reader then
  //   types straight away, so the caret must land on a plain line under the quote, not inside it.
  // Coverage gap: no test drives the composer handle to add blocks to an existing draft.
  // Minimal failing input: a draft with text, then two quotes in a row (which would read back from
  //   Markdown as one quote unless kept apart), then typing.
  // Tier: unit (jsdom + real Tiptap, shares this file's editor setup).
  it('adds a reply quote under the draft and leaves the caret on a plain line below it', async () => {
    const received: string[] = [];
    let handle: MarkdownComposerHandle | null = null;
    function Harness() {
      const ref = useRef<MarkdownComposerHandle | null>(null);
      const [val, setVal] = useState('note');
      useLayoutEffect(() => {
        handle = ref.current;
      });
      return (
        <MarkdownComposer
          ref={ref}
          value={val}
          onChange={(next) => {
            received.push(next);
            setVal(next);
          }}
        />
      );
    }

    root.render(<Harness />);
    await flushUi();
    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    const editor = editorEl?.editor;
    expect(editor).toBeTruthy();

    expect(handle!.insertQuote('first **bold**\n\nsecond')).toBe(true);
    await flushUi();
    expect(received.at(-1)).toBe('note\n> first **bold**\n> second\n');
    expect(editorEl!.querySelector('blockquote strong')?.textContent).toBe('bold');
    const caret = editor.state.selection.$from;
    expect(caret.depth).toBe(1);
    expect(caret.parent.type.name).toBe('paragraph');
    expect(caret.parent.content.size).toBe(0);

    expect(handle!.insertQuote('again')).toBe(true);
    editor.commands.insertContent('my reply');
    await flushUi();
    expect(received.at(-1)).toBe('note\n> first **bold**\n> second\n\n> again\nmy reply');
    expect(editorEl!.querySelectorAll('blockquote')).toHaveLength(2);

    expect(handle!.insertQuote('   ')).toBe(false);
  });

  it('keeps ImageLightbox Escape handling working without re-running effect on parent re-renders', async () => {
    let closeCalls = 0;
    let triggerRerender: (() => void) | null = null;

    function LightboxHost() {
      const [tick, setTick] = useState(0);
      const [target, setTarget] = useState<{ url: string; name: string; isLocalPreview: boolean } | null>({
        url: 'data:image/png;base64,iVBORw0KGgo=',
        name: 'preview.png',
        isLocalPreview: true,
      });
      triggerRerender = () => setTick((n) => n + 1);
      return (
        <I18nProvider>
          <button type="button" data-testid="opener">
            {tick}
          </button>
          <ImageLightbox
            target={target}
            onClose={() => {
              closeCalls += 1;
              setTarget(null);
            }}
          />
        </I18nProvider>
      );
    }

    root.render(<LightboxHost />);
    await flushUi();

    const opener = container.querySelector('[data-testid="opener"]') as HTMLButtonElement;
    const closeBtn = container.querySelector('.nara-lightbox-close') as HTMLButtonElement;
    expect(closeBtn).toBeTruthy();
    expect(document.activeElement).toBe(closeBtn);

    const openerFocusSpy = vi.spyOn(opener, 'focus');
    const closeFocusSpy = vi.spyOn(closeBtn, 'focus');

    // Re-rendering the host passes a fresh inline `onClose` function; lightbox must not tear down/refocus.
    triggerRerender!();
    await flushUi();
    expect(openerFocusSpy).not.toHaveBeenCalled();
    expect(closeFocusSpy).not.toHaveBeenCalled();

    // Pressing Escape still invokes the latest `onClose` and closes the lightbox cleanly.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(closeCalls).toBe(1);
    expect(container.querySelector('.nara-lightbox-backdrop')).toBeNull();
  });

  // Basis: Pressing Enter after a bullet (`-`) or ordered (`1.`) list item creates an empty second
  // item; pressing Backspace once lifts it out (removing the marker), and pressing Backspace a second
  // time previously triggered ProseMirror's default `joinBackward` -> `deleteBarrier` `findWrapping`
  // path, wrapping the paragraph right back into a new `listItem` so `2.` / `-` reappeared.
  // Coverage gap: Existing schema tests did not mount the full Tiptap keymap chain (`ComposerListItem`
  // + `@tiptap/core` base keymap) to test repeated Backspace / Delete across list boundaries.
  // Minimal failing input: `1. 水电费` (or `- 水电费`) -> Enter -> Backspace -> Backspace.
  // Tier: unit
  it.each([
    { label: 'ordered list', initial: '1. 水电费', afterEnter: '1. 水电费\n2. ', listType: 'orderedList' },
    { label: 'bullet list', initial: '- 水电费', afterEnter: '- 水电费\n- ', listType: 'bulletList' },
  ])(
    'does not resurrect the list marker on repeated Backspace after lifting an empty $label item',
    async ({ initial, afterEnter, listType }) => {
      let latestValue = initial;
      function ControlledComposer() {
        const [val, setVal] = useState(initial);
        return (
          <MarkdownComposer
            value={val}
            onChange={(next) => {
              latestValue = next;
              setVal(next);
            }}
          />
        );
      }

      root.render(<ControlledComposer />);
      await flushUi();

      const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
      const editor = editorEl?.editor;
      expect(editor).toBeTruthy();

      editor.commands.focus('end');
      await flushUi();

      const pressKey = (key: string, init: KeyboardEventInit = {}) => {
        editorEl!.dispatchEvent(
          new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
        );
      };

      // Enter creates an empty second list item (`2. ` or `- `).
      pressKey('Enter');
      await flushUi();
      expect(editor.state.doc.childCount).toBe(1);
      expect(editor.state.doc.firstChild?.type.name).toBe(listType);
      expect(editor.state.doc.firstChild?.childCount).toBe(2);
      expect(latestValue).toBe(afterEnter);

      // 1st Backspace lifts the empty second item out of the list (marker disappears).
      pressKey('Backspace');
      await flushUi();
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.doc.child(0).type.name).toBe(listType);
      expect(editor.state.doc.child(0).childCount).toBe(1);
      expect(editor.state.doc.child(1).type.name).toBe('paragraph');
      expect(latestValue).toBe(`${initial}\n`);

      // 2nd Backspace deletes the empty trailing paragraph and returns caret to end of item 1
      // instead of re-wrapping the paragraph into a new `listItem`.
      pressKey('Backspace');
      await flushUi();
      expect(editor.state.doc.childCount).toBe(1);
      expect(editor.state.doc.firstChild?.type.name).toBe(listType);
      expect(editor.state.doc.firstChild?.childCount).toBe(1);
      expect(editor.state.selection.$from.parent.textContent).toBe('水电费');
      expect(editor.state.selection.$from.parentOffset).toBe('水电费'.length);
      expect(latestValue).toBe(initial);
    },
  );

  it('merges paragraphs across list boundaries without re-wrapping on Backspace or Delete', async () => {
    let latestValue = '';
    let setControlledValue: ((next: string) => void) | null = null;
    function ControlledComposer() {
      const [val, setVal] = useState('1. 水电费\n继续');
      setControlledValue = setVal;
      return (
        <MarkdownComposer
          value={val}
          onChange={(next) => {
            latestValue = next;
            setVal(next);
          }}
        />
      );
    }

    root.render(<ControlledComposer />);
    await flushUi();

    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    const editor = editorEl?.editor;
    expect(editor).toBeTruthy();

    const pressKey = (key: string, init: KeyboardEventInit = {}) => {
      editorEl!.dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }),
      );
    };

    // 1. Non-empty paragraph right after a list: Backspace at offset 0 merges into item 1.
    const secondBlockStart = editor.state.doc.child(0).nodeSize + 1;
    editor.commands.focus(secondBlockStart);
    await flushUi();
    pressKey('Backspace');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.childCount).toBe(1);
    expect(latestValue).toBe('1. 水电费继续');

    // 2. Forward Delete at end of last list item followed by paragraph merges instead of wrapping.
    setControlledValue!('1. 水电费\n继续');
    await flushUi();
    const firstItemEnd = editor.state.doc.child(0).nodeSize - 3;
    editor.commands.focus(firstItemEnd);
    await flushUi();
    pressKey('Delete');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.childCount).toBe(1);
    expect(latestValue).toBe('1. 水电费继续');

    // 3. List inside a blockquote: Enter -> Backspace -> Backspace returns to item 1.
    setControlledValue!('> 1. 水电费');
    await flushUi();
    editor.commands.focus('end');
    await flushUi();
    pressKey('Enter');
    pressKey('Backspace');
    pressKey('Backspace');
    await flushUi();
    expect(latestValue).toBe('> 1. 水电费');
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');
    expect(editor.state.doc.firstChild?.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.firstChild?.childCount).toBe(1);

    // 4. List ending in a codeBlock followed by prose: Backspace/Delete must keep prose out of fenced code
    // without re-wrapping it into `2. `, while still removing an empty trailing paragraph.
    const { schema } = editor;
    const codeListWithProse = schema.nodes.doc!.create(null, [
      schema.nodes.orderedList!.create({ start: 1 }, [
        schema.nodes.listItem!.create(null, [
          schema.nodes.paragraph!.create(null, [schema.text('item')]),
          schema.nodes.codeBlock!.create({ language: 'ts' }, [schema.text('const x = 1;')]),
        ]),
      ]),
      schema.nodes.paragraph!.create(null, [schema.text('Explanation')]),
    ]);
    editor.view.dispatch(
      editor.state.tr.replaceWith(0, editor.state.doc.content.size, codeListWithProse.content),
    );
    const trailingParaStart = editor.state.doc.child(0).nodeSize + 1;
    editor.commands.focus(trailingParaStart);
    await flushUi();
    pressKey('Backspace');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).childCount).toBe(1);
    expect(editor.state.doc.child(0).firstChild?.child(1).textContent).toBe('const x = 1;');
    expect(editor.state.doc.child(1).type.name).toBe('paragraph');
    expect(editor.state.doc.child(1).textContent).toBe('Explanation');

    const codeBlockEnd = editor.state.doc.child(0).nodeSize - 3;
    editor.commands.focus(codeBlockEnd);
    await flushUi();
    pressKey('Delete');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).firstChild?.child(1).textContent).toBe('const x = 1;');
    expect(editor.state.doc.child(1).textContent).toBe('Explanation');

    const codeListWithEmpty = schema.nodes.doc!.create(null, [
      schema.nodes.orderedList!.create({ start: 1 }, [
        schema.nodes.listItem!.create(null, [
          schema.nodes.paragraph!.create(null, [schema.text('item')]),
          schema.nodes.codeBlock!.create({ language: 'ts' }, [schema.text('const x = 1;')]),
        ]),
      ]),
      schema.nodes.paragraph!.create(),
    ]);
    editor.view.dispatch(
      editor.state.tr.replaceWith(0, editor.state.doc.content.size, codeListWithEmpty.content),
    );
    editor.commands.focus(editor.state.doc.child(0).nodeSize + 1);
    await flushUi();
    pressKey('Backspace');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.child(0).childCount).toBe(1);
    expect(editor.state.selection.$from.parent.type.name).toBe('codeBlock');
    expect(editor.state.selection.$from.parent.textContent).toBe('const x = 1;');

    // 5. List ending in a blockquote (including a list nested inside that blockquote) followed by prose:
    // Backspace/Delete keep unquoted prose out of the quote.
    const quotedListWithProse = schema.nodes.doc!.create(null, [
      schema.nodes.orderedList!.create({ start: 1 }, [
        schema.nodes.listItem!.create(null, [
          schema.nodes.paragraph!.create(null, [schema.text('item')]),
          schema.nodes.blockquote!.create(null, [
            schema.nodes.bulletList!.create({ marker: '-' }, [
              schema.nodes.listItem!.create(null, [
                schema.nodes.paragraph!.create(null, [schema.text('quoted item')]),
              ]),
            ]),
          ]),
        ]),
      ]),
      schema.nodes.paragraph!.create(null, [schema.text('My response')]),
    ]);
    editor.view.dispatch(
      editor.state.tr.replaceWith(0, editor.state.doc.content.size, quotedListWithProse.content),
    );
    editor.commands.focus(editor.state.doc.child(0).nodeSize + 1);
    pressKey('Backspace');
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).firstChild?.child(1).textContent).toBe('quoted item');
    expect(editor.state.doc.child(1).textContent).toBe('My response');

    editor.commands.focus(editor.state.doc.child(0).nodeSize - 6);
    pressKey('Delete');
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).firstChild?.child(1).textContent).toBe('quoted item');
    expect(editor.state.doc.child(1).textContent).toBe('My response');

    // 6. Removing an empty middle list item rejoins split ordered-list halves (including start > 1).
    const middleEmptyList = schema.nodes.doc!.create(null, [
      schema.nodes.orderedList!.create({ start: 3 }, [
        schema.nodes.listItem!.create(null, [
          schema.nodes.paragraph!.create(null, [schema.text('first')]),
        ]),
        schema.nodes.listItem!.create(null, [schema.nodes.paragraph!.create()]),
        schema.nodes.listItem!.create(null, [
          schema.nodes.paragraph!.create(null, [schema.text('third')]),
        ]),
      ]),
    ]);
    editor.view.dispatch(
      editor.state.tr.replaceWith(0, editor.state.doc.content.size, middleEmptyList.content),
    );
    const secondItemPos = 1 + editor.state.doc.firstChild!.child(0).nodeSize + 2;
    editor.commands.focus(secondItemPos);
    pressKey('Backspace');
    pressKey('Backspace');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.type.name).toBe('orderedList');
    expect(editor.state.doc.firstChild?.attrs.start).toBe(3);
    expect(editor.state.doc.firstChild?.childCount).toBe(2);
    expect(latestValue).toBe('3. first\n4. third');

    // 7. Deleting a blank line between two independent renumbered ordered lists (`1. first\n\n1. restart`)
    // preserves the second list's explicit restart instead of merging it into `2. restart`.
    setControlledValue!('1. first\n\n1. restart');
    await flushUi();
    const blankParaPos = editor.state.doc.child(0).nodeSize + 1;
    editor.commands.focus(blankParaPos);
    pressKey('Backspace');
    await flushUi();
    expect(editor.state.doc.childCount).toBe(2);
    expect(editor.state.doc.child(0).type.name).toBe('orderedList');
    expect(editor.state.doc.child(0).attrs.start).toBe(1);
    expect(editor.state.doc.child(1).type.name).toBe('orderedList');
    expect(editor.state.doc.child(1).attrs.start).toBe(1);
    expect(latestValue).toBe('1. first\n1. restart');

    // 8. When a modified Backspace alias is bound to a global input shortcut, the composer consumes it
    // without mutating the draft while still letting the keydown bubble to window listeners.
    localStorage.setItem('nara_shortcuts_v1', JSON.stringify({ toggleSidebar: 'Mod+Backspace' }));
    try {
      setControlledValue!('1. 水电费\n');
      await flushUi();
      const pmMac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
      let bubbledToWindow = false;
      let prevented = false;
      const onWindowKeyDown = (e: KeyboardEvent) => {
        bubbledToWindow = true;
        prevented = e.defaultPrevented;
      };
      window.addEventListener('keydown', onWindowKeyDown);
      try {
        editor.commands.focus(editor.state.doc.child(0).nodeSize + 1);
        pressKey('Backspace', pmMac ? { metaKey: true } : { ctrlKey: true });
      } finally {
        window.removeEventListener('keydown', onWindowKeyDown);
      }
      expect(bubbledToWindow).toBe(true);
      expect(prevented).toBe(true);
      expect(editor.state.doc.childCount).toBe(2);
      expect(editor.state.doc.child(0).childCount).toBe(1);
      expect(editor.state.doc.child(1).type.name).toBe('paragraph');
    } finally {
      localStorage.removeItem('nara_shortcuts_v1');
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：真实 `<MarkdownComposer>` 在 Tiptap 编辑器实例于 passive effect 运行前
  //   或运行后被销毁（`editor.isDestroyed === true` / `editorView === null`）时，其副作用（ARIA 属性同步、
  //   `compositionend` 监听、placeholder/disabled/value 同步）与 imperative handle（`focus`/`clear`/
  //   `insertSlashCommand`）不得访问已卸载的 `editor.view.dom` 抛出未捕获渲染错误；随后 `useEditor` 重建的新实例
  //   须正常挂载并同步初始内容与 ARIA。
  // - Bug／规则依据：生产 2026-12-04 `REACT_RENDER_ERROR`（`17e5150dfb`，Chrome macOS，`OrcaCollabPanel`
  //   → `MarkdownComposer`）：`Error: [tiptap error]: The editor view is not available. Cannot access
  //   view['dom']. The editor may not be mounted yet.`。
  // - 现有覆盖缺口：此前单测仅在常规同步挂载后操作已就绪的 `editor.view`，未覆盖 `editor` 在 passive effect
  //   运行前或 props/ref 更新前已被销毁的场景。
  // - 最小失败输入：在同棵子树兄弟组件的 `useLayoutEffect` 中（passive effect 运行前）销毁刚创建的 Tiptap
  //   editor，随后再在重建后显式销毁并触发 props 更新与 ref 方法。
  // - tier：unit（jsdom + 假时钟 + 真实 React 19 + 真实 Tiptap `useEditor`，无真实等待，耗时 <1s）。
  it('does not crash when Tiptap destroys an editor before passive effects or imperative calls run', async () => {
    const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers();
    try {
      const boundaryErrors: unknown[] = [];
      class TestErrorBoundary extends Component<
        { children: React.ReactNode },
        { hasError: boolean }
      > {
        state = { hasError: false };
        static getDerivedStateFromError() {
          return { hasError: true };
        }
        componentDidCatch(error: Error) {
          boundaryErrors.push(error);
        }
        render() {
          return this.state.hasError ? null : this.props.children;
        }
      }

      const uncaughtErrors: unknown[] = [];
      const onError = (e: ErrorEvent) => {
        e.preventDefault();
        uncaughtErrors.push(e.error ?? e.message);
      };
      window.addEventListener('error', onError);

      let destroyedBeforePassiveEffects = false;
      function DestroyBeforePassiveEffects() {
        // Destroy the newly created editor during layout commit (before passive effects run),
        // exercising both `editor.view.dom` passive effects (ARIA sync + compositionend listener)
        // against a destroyed editor whose view proxy throws.
        useLayoutEffect(() => {
          const live = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
          if (!live?.editor) throw new Error('Expected a live editor before passive effects');
          live.editor.destroy();
          destroyedBeforePassiveEffects = true;
        }, []);
        return null;
      }

      let composerHandle: MarkdownComposerHandle | null = null;
      let updateProps!: (next: {
        value?: string;
        placeholder?: string;
        ariaLabel?: string;
        disabled?: boolean;
      }) => void;

      function Harness() {
        const ref = useRef<MarkdownComposerHandle | null>(null);
        const [propsState, setPropsState] = useState({
          value: 'hello after recreate',
          placeholder: 'Reply...',
          ariaLabel: 'Collab reply',
          disabled: false,
        });
        composerHandle = ref.current;
        updateProps = (next) => setPropsState((prev) => ({ ...prev, ...next }));
        return (
          <TestErrorBoundary>
            <MarkdownComposer
              ref={(handle) => {
                ref.current = handle;
                composerHandle = handle;
              }}
              value={propsState.value}
              placeholder={propsState.placeholder}
              ariaLabel={propsState.ariaLabel}
              disabled={propsState.disabled}
              onChange={() => undefined}
            />
            <DestroyBeforePassiveEffects />
          </TestErrorBoundary>
        );
      }

      try {
        await act(async () => {
          root.render(<Harness />);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
        });

        expect(destroyedBeforePassiveEffects).toBe(true);
        expect(boundaryErrors).toEqual([]);
        expect(uncaughtErrors).toEqual([]);

        const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
        expect(editorEl?.editor).toBeTruthy();
        expect(editorEl?.getAttribute('aria-label')).toBe('Collab reply');
        expect(editorEl?.editor.state.doc.textContent).toBe('hello after recreate');

        // Also verify that if an editor instance is destroyed before React re-runs effects or
        // imperative handle calls, MarkdownComposer degrades safely without throwing and
        // recovers cleanly once useEditor mounts the replacement instance.
        const liveEditor = editorEl!.editor;
        liveEditor.destroy();
        expect(liveEditor.isDestroyed).toBe(true);

        // Imperative handle calls while the current editor is destroyed must be safe no-ops.
        expect(() => composerHandle?.focus('end')).not.toThrow();
        expect(() => composerHandle?.clear()).not.toThrow();
        expect(
          composerHandle?.insertSlashCommand(
            { from: 1, query: 'help' },
            { name: 'help', source: 'builtin', description: 'Help' },
          ),
        ).toBe(false);

        await act(async () => {
          updateProps({
            value: 'external update while destroyed',
            placeholder: 'Updated placeholder',
            ariaLabel: 'Updated label',
            disabled: true,
          });
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(10);
        });

        expect(boundaryErrors).toEqual([]);
        expect(uncaughtErrors).toEqual([]);
        const recoveredEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
        expect(recoveredEl?.editor).toBeTruthy();
        expect(recoveredEl?.editor.isDestroyed).toBe(false);
        expect(recoveredEl?.getAttribute('aria-label')).toBe('Updated label');
        expect(recoveredEl?.getAttribute('aria-disabled')).toBe('true');
        expect(recoveredEl?.editor.state.doc.textContent).toBe('external update while destroyed');
      } finally {
        window.removeEventListener('error', onError);
      }
    } finally {
      vi.useRealTimers();
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
    }
  });
});
