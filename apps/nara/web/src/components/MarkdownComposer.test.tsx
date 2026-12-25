// @vitest-environment jsdom
// Basis: Production Nara diagnostics on iPhone Safari (iOS 18.7) recorded React Error #185 ("Maximum update depth exceeded") inside NewThreadModal's MarkdownComposer onChange -> setPrompt during DOMObserver.flush/readDOMChange deletes.
// Coverage gap: Existing Nara tests cover markdownComposerSchema and composerState as pure logic but never mount NewThreadModal/MarkdownComposer/ImageLightbox together under React 19 discrete-lane DOM mutations or verify useEditor options stability across typing renders.
// Minimal failing input: Mounting NewThreadModal (which passes an inline onClose callback to ImageLightbox) and performing >50 discrete-event DOM deletions in MarkdownComposer triggers ImageLightbox's [target, onClose] useEffect to enqueue a DefaultLane setState on every SyncLane commit, tripping React Error #185 on edit #52; typing also triggers editor.setOptions on every keystroke when editorProps is recreated per render.
// Tier: unit
import React, { act, Component, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AllSelection } from '@tiptap/pm/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { api } from '../api';
import { ThreadDraftSyncStore } from '../draftSync';
import { I18nProvider } from '../i18n';
import { NewThreadDraftStore, newThreadDraftStore } from '../newThreadDraftStore';
import { ImageLightbox } from './ComposerAttachments';
import {
  MarkdownComposer,
  type MarkdownComposerChangeMeta,
  type MarkdownComposerCompositionEnd,
  type MarkdownComposerHandle,
} from './MarkdownComposer';
import { NewThreadModal } from './NewThreadModal';
import { createNewThreadPickerHandlers } from './newThread/pickerHandlers';
import type { NewThreadSharedRefs } from './newThread/sharedRefs';
import { createNewThreadSubmitHandler } from './newThread/submitHandler';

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

  it('reserves marker room for the widest number as an ordered list grows, shrinks or starts late', async () => {
    let setControlledValue: ((next: string) => void) | null = null;
    const lines = (from: number, count: number) =>
      Array.from({ length: count }, (_, index) => `${from + index}. item`).join('\n');
    function ControlledComposer() {
      const [val, setVal] = useState(lines(1, 9));
      setControlledValue = setVal;
      return <MarkdownComposer value={val} onChange={setVal} />;
    }
    root.render(<ControlledComposer />);
    await flushUi();

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor?: any };
    const list = () => editorEl.querySelector('ol')!;
    const digits = () => [list().dataset.markerDigits, list().style.getPropertyValue('--marker-digits')];
    const pressKey = async (key: string) => {
      editorEl.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await flushUi();
    };
    expect(digits()).toEqual([undefined, '']);

    const typedInto = list();
    editorEl.editor.commands.focus('end');
    await pressKey('Enter');
    expect(list().children).toHaveLength(10);
    expect(list()).toBe(typedInto);
    expect(digits()).toEqual(['2', '2']);
    await pressKey('Backspace');
    expect(digits()).toEqual([undefined, '']);

    for (const [from, count, expected] of [
      [98, 2, '2'],
      [99, 2, '3'],
      [100, 1, '3'],
    ] as const) {
      setControlledValue!(lines(from, count));
      await flushUi();
      expect(list().getAttribute('start')).toBe(String(from));
      expect(digits()).toEqual([expected, expected]);
    }
    setControlledValue!('1. short');
    await flushUi();
    expect(list().hasAttribute('start')).toBe(false);
    expect(digits()).toEqual([undefined, '']);
  });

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

describe('MarkdownComposer IME draft sync guard', () => {
  let container: HTMLDivElement;
  let root: Root;
  let prevActEnv: boolean | undefined;

  function mockNewThreadDeviceConfig(): void {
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
        workdirs: ['/workspace/cindy', '/workspace/project-a'],
      },
    } as ReturnType<typeof api.getDeviceConfigSnapshot>);
    vi.spyOn(api, 'subscribeEvents').mockReturnValue(() => undefined);
    vi.spyOn(api, 'peekCachedRunnerWorkdirs').mockReturnValue([]);
  }

  function makeTestRunners() {
    return [
      {
        deviceId: 'dev-1',
        name: 'MacBook',
        platform: 'darwin',
        online: true,
        remoteControlEnabled: true,
        lastSeenAt: Date.now(),
      },
    ] as Parameters<typeof NewThreadModal>[0]['runners'];
  }

  function mountControlledComposer(
    initialValue = '',
    opts?: { onCompositionEnd?: (result: MarkdownComposerCompositionEnd) => boolean | void },
  ) {
    const changes: Array<{ value: string; meta?: MarkdownComposerChangeMeta }> = [];
    const compositionEnds: MarkdownComposerCompositionEnd[] = [];
    const submitted: string[] = [];
    const slashTriggers: string[] = [];
    let compositionStarts = 0;
    let latestValue = initialValue;
    let handle: MarkdownComposerHandle | null = null;
    let setExternalValue!: (next: string) => void;

    function Harness() {
      const ref = useRef<MarkdownComposerHandle | null>(null);
      const [val, setVal] = useState(initialValue);
      latestValue = val;
      setExternalValue = setVal;
      useLayoutEffect(() => {
        handle = ref.current;
      });
      return (
        <MarkdownComposer
          ref={ref}
          value={val}
          sendMode="enter"
          onSlashTriggerChange={(trigger) => {
            slashTriggers.push(trigger.kind === 'slash' ? `/${trigger.query}` : 'none');
          }}
          onCompositionStart={() => {
            compositionStarts += 1;
          }}
          onCompositionEnd={(result) => {
            compositionEnds.push(result);
            return opts?.onCompositionEnd?.(result);
          }}
          onChange={(next, meta) => {
            changes.push({ value: next, meta });
            setVal(next);
          }}
          onSubmit={() => {
            submitted.push(val);
          }}
        />
      );
    }

    return {
      render: async () => {
        await act(async () => {
          root.render(<Harness />);
        });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
        });
        const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
        if (!editorEl?.editor) {
          throw new Error('Expected mounted ProseMirror editor');
        }
        return { editorEl, editor: editorEl.editor };
      },
      changes,
      compositionEnds,
      submitted,
      slashTriggers,
      getCompositionStarts: () => compositionStarts,
      getLatestValue: () => latestValue,
      getHandle: () => handle!,
      setExternalValue: async (next: string) => {
        await act(async () => {
          setExternalValue(next);
        });
      },
    };
  }

  function replaceEditorText(editor: any, text: string): void {
    const content = text ? editor.schema.text(text) : undefined;
    const paragraph = editor.schema.nodes.paragraph.create(null, content);
    editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, paragraph));
  }

  function stubViewComposing(editor: any, initial: boolean) {
    let value = initial;
    const view = editor.view;
    const ownDescriptor = Object.getOwnPropertyDescriptor(view, 'composing');
    Object.defineProperty(view, 'composing', {
      configurable: true,
      get: () => value,
    });
    return {
      set: (next: boolean) => {
        value = next;
      },
      restore: () => {
        if (ownDescriptor) {
          Object.defineProperty(view, 'composing', ownDescriptor);
        } else {
          delete view.composing;
        }
      },
    };
  }

  beforeEach(() => {
    prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    installProseMirrorJsdomPolyfills();
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  });

  it('flags composition and post-compositionend WebKit updates as composing while keeping local value live and committing once', async () => {
    const harness = mountControlledComposer('');
    const { editorEl, editor } = await harness.render();
    harness.slashTriggers.length = 0;

    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      replaceEditorText(editor, '/ni');
      replaceEditorText(editor, "ni'hao");
    });

    expect(harness.getCompositionStarts()).toBe(1);
    expect(harness.getLatestValue()).toBe("ni'hao");
    expect(harness.slashTriggers).toEqual([]);
    expect(harness.changes).toEqual([
      { value: '/ni', meta: { composing: true, dirty: true } },
      { value: "ni'hao", meta: { composing: true, dirty: true } },
    ]);
    expect(harness.compositionEnds).toEqual([]);

    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
    });
    await Promise.resolve();
    expect(harness.compositionEnds).toEqual([]);

    await act(async () => {
      replaceEditorText(editor, '你好');
    });
    expect(harness.changes.at(-1)).toEqual({ value: '你好', meta: { composing: true, dirty: true } });
    expect(harness.compositionEnds).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(harness.compositionEnds).toEqual([{ committed: true, value: '你好' }]);
  });

  it('marks updates as composing when editor.view.composing is true without compositionstart', async () => {
    const harness = mountControlledComposer('base ');
    const { editorEl, editor } = await harness.render();
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        replaceEditorText(editor, 'base pinyin');
      });
      expect(harness.getCompositionStarts()).toBe(1);
      expect(harness.changes).toEqual([
        { value: 'base pinyin', meta: { composing: true, dirty: true } },
      ]);

      await act(async () => {
        replaceEditorText(editor, 'base 拼音');
        composing.set(false);
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '拼音' }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(harness.compositionEnds).toEqual([{ committed: true, value: 'base 拼音' }]);
    } finally {
      composing.restore();
    }
  });

  it('reports cancellation on a CRLF draft as uncommitted and replays deferred external value once ProseMirror exits composing', async () => {
    const harness = mountControlledComposer('line1\r\nline2');
    const { editorEl, editor } = await harness.render();
    const initialDoc = editor.state.doc;
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, "line1\nline2 ni'hao");
      });
      await harness.setExternalValue('remote update');
      expect(editor.state.doc.textContent).toBe("line1\nline2 ni'hao");

      await act(async () => {
        editor.view.dispatch(
          editor.state.tr.replaceWith(0, editor.state.doc.content.size, initialDoc.content),
        );
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(harness.changes.at(-1)?.meta).toEqual({ composing: true, dirty: false });
      expect(harness.compositionEnds).toEqual([{ committed: false, value: 'line1\nline2' }]);
      expect(editor.state.doc.textContent).toBe('line1line2');
    } finally {
      composing.restore();
    }

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(editor.state.doc.textContent).toBe('remote update');
  });

  it('emits an immediate non-IME edit as non-composing even while synthetic view.composing remains true after compositionend', async () => {
    const harness = mountControlledComposer('');
    const { editorEl, editor } = await harness.render();
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, '你好');
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(harness.compositionEnds).toEqual([{ committed: true, value: '你好' }]);

      await act(async () => {
        replaceEditorText(editor, '你好!');
      });
      expect(harness.changes.at(-1)).toEqual({ value: '你好!', meta: { composing: false, dirty: true } });
    } finally {
      composing.restore();
    }
  });

  it('closes the settled composition before opening a chained compositionstart', async () => {
    const harness = mountControlledComposer('');
    const { editorEl, editor } = await harness.render();

    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      replaceEditorText(editor, '你好');
      editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
      editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
    });

    expect(harness.getCompositionStarts()).toBe(2);
    expect(harness.compositionEnds).toEqual([{ committed: true, value: '你好' }]);

    await act(async () => {
      replaceEditorText(editor, '你好shijie');
      replaceEditorText(editor, '你好世界');
      editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '世界' }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(harness.compositionEnds).toEqual([
      { committed: true, value: '你好' },
      { committed: true, value: '你好世界' },
    ]);
  });

  it('recovers when the browser omits compositionend once ProseMirror clears view.composing', async () => {
    const harness = mountControlledComposer('');
    const { editorEl, editor } = await harness.render();
    editor.commands.focus('end');
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, '你好');
      });
      composing.set(false);

      await act(async () => {
        editorEl.dispatchEvent(new InputEvent('input', { inputType: 'insertText', isComposing: false }));
      });
      expect(harness.compositionEnds).toEqual([{ committed: true, value: '你好' }]);

      await act(async () => {
        replaceEditorText(editor, '你好!');
      });
      expect(harness.changes.at(-1)).toEqual({ value: '你好!', meta: { composing: false, dirty: true } });

      composing.set(true);
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, '你好!世界');
      });
      composing.set(false);
      await act(async () => {
        editorEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      });
      expect(harness.compositionEnds.at(-1)).toEqual({ committed: true, value: '你好!世界' });
      expect(harness.submitted).toEqual(['你好!世界']);
    } finally {
      composing.restore();
    }
  });

  it('applies an explicit local replacement when onCompositionEnd returns false even after polling expires', async () => {
    const harness = mountControlledComposer('hello', {
      onCompositionEnd: () => false,
    });
    const { editorEl, editor } = await harness.render();
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, 'hello 你好');
      });
      await harness.setExternalValue('restored stash');
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(editor.state.doc.textContent).toBe('hello 你好');

      composing.set(false);
      await act(async () => {
        editorEl.dispatchEvent(new FocusEvent('focus'));
      });
      expect(editor.state.doc.textContent).toBe('restored stash');
    } finally {
      composing.restore();
    }
  });

  it('commits a settling edit on unmount and cancels an uncommitted active composition on unmount', async () => {
    const settledHarness = mountControlledComposer('');
    const first = await settledHarness.render();
    await act(async () => {
      first.editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      replaceEditorText(first.editor, '已选字');
      first.editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '已选字' }));
    });
    await act(async () => {
      root.unmount();
    });
    expect(settledHarness.compositionEnds).toEqual([{ committed: true, value: '已选字' }]);

    root = createRoot(container);
    const activeHarness = mountControlledComposer('');
    const second = await activeHarness.render();
    await act(async () => {
      second.editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      replaceEditorText(second.editor, 'weixuanzi');
    });
    await act(async () => {
      root.unmount();
    });
    expect(activeHarness.compositionEnds).toEqual([{ committed: false, value: 'weixuanzi' }]);
  });

  it('holds ThreadDraftSyncStore outbound sync during composition, merges remote fields on commit, handles cancel/stash/pagehide', () => {
    const store = new ThreadDraftSyncStore({ channelName: 'test_ime_thread_channel' });
    const outbound: string[] = [];
    const listenerTexts: string[] = [];
    const scope = 'us:user-1';
    const threadId = 'thread-1';
    const unsubOut = store.onOutboundUpdate((event) => outbound.push(event.draft.text));
    const unsubDraft = store.subscribe(scope, threadId, (draft) => listenerTexts.push(draft.text));
    try {
      store.setImeComposing(scope, threadId, true);
      store.stageImeDraftText(scope, threadId, "ge'ren'hua");
      expect(outbound).toEqual([]);
      expect(localStorage.length).toBe(0);

      store.applyRemoteDraft(scope, threadId, {
        text: 'remote text',
        attachments: [],
        stashedDrafts: [],
        rev: 5,
        updatedAt: 1000,
      });
      expect(listenerTexts).toEqual([]);

      expect(store.commitImeDraftText(scope, threadId, '个人化')).toBe(true);
      expect(outbound).toEqual(['个人化']);
      expect(listenerTexts).toEqual(['个人化']);
      expect(store.getDraft(scope, threadId).text).toBe('个人化');

      outbound.length = 0;
      listenerTexts.length = 0;
      store.setImeComposing(scope, threadId, true);
      store.stageImeDraftText(scope, threadId, '个人化pinyin');
      store.clearStagedImeDraft(scope, threadId);
      store.applyRemoteDraft(scope, threadId, {
        text: 'remote wins on cancel',
        attachments: [],
        stashedDrafts: [],
        rev: 10,
        updatedAt: 2000,
      });
      expect(listenerTexts).toEqual([]);
      store.cancelImeDraft(scope, threadId);
      expect(outbound).toEqual([]);
      expect(listenerTexts).toEqual(['remote wins on cancel']);

      outbound.length = 0;
      store.setImeComposing(scope, threadId, true);
      store.stageImeDraftText(scope, threadId, 'about to commit');
      store.updateDraft(scope, threadId, { text: 'restored stash' }, { immediatePersist: true });
      expect(store.stageImeDraftText(scope, threadId, 'stray post-stash preedit')).toBe(false);
      expect(store.commitImeDraftText(scope, threadId, 'about to commit')).toBe(false);
      expect(store.getDraft(scope, threadId).text).toBe('restored stash');
      expect(outbound).toEqual(['restored stash']);

      outbound.length = 0;
      store.setImeComposing(scope, threadId, true);
      store.stageImeDraftText(scope, threadId, "closing ge'ren");
      window.dispatchEvent(new Event('beforeunload'));
      window.dispatchEvent(new Event('pagehide'));
      expect(outbound).toEqual(["closing ge'ren"]);
      expect(store.getDraft(scope, threadId).text).toBe("closing ge'ren");

      store.cancelImeDraft(scope, threadId);
      expect(store.getDraft(scope, threadId).text).toBe('restored stash');
      expect(outbound).toEqual(["closing ge'ren", 'restored stash']);
    } finally {
      unsubOut();
      unsubDraft();
      store.dispose();
    }
  });

  it('holds NewThreadDraftStore outbound sync during composition and flushes staged text on pagehide', async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }));
    const store = new NewThreadDraftStore({
      channelName: 'test_ime_new_thread_channel',
      disableIndexedDb: true,
      fetchFn: fetchSpy as unknown as typeof fetch,
      authProvider: async () => ({
        accountScope: 'global:user-1',
        token: 'tok',
        region: 'global',
      }),
    });
    const scope = 'global:user-1';
    try {
      store.setImeComposing(scope, true);
      store.stageImeDraft(scope, { prompt: 'pinyin draft' });
      expect(localStorage.length).toBe(0);

      store.clearDraft(scope, { syncCloud: false });
      expect(store.commitImeDraft(scope, { prompt: 'pinyin draft' })).toBe(false);
      expect(store.getDraft(scope).prompt).toBe('');

      store.setImeComposing(scope, true);
      store.stageImeDraft(scope, { prompt: '已确认草稿' });
      expect(store.commitImeDraft(scope, { prompt: '已确认草稿' })).toBe(true);
      expect(store.getDraft(scope).prompt).toBe('已确认草稿');

      fetchSpy.mockClear();
      store.setImeComposing(scope, true);
      store.stageImeDraft(scope, { prompt: '页面关闭草稿' });
      window.dispatchEvent(new Event('pagehide'));
      expect(store.getDraft(scope).prompt).toBe('页面关闭草稿');
      expect(localStorage.getItem('nara_new_thread_draft_v1::global%3Auser-1')).toContain(
        '页面关闭草稿',
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining('/proxy/drafts/new-thread'),
        expect.objectContaining({ keepalive: true }),
      );

      store.cancelImeDraft(scope);
      expect(store.getDraft(scope).prompt).toBe('已确认草稿');

      store.setImeComposing(scope, true);
      store.stageImeDraft(scope, {
        prompt: '新词',
        executorId: 'dev-old',
        workingDir: '/old',
      });
      store.applyCloudDraft(scope, {
        schemaVersion: 1,
        prompt: 'remote prompt',
        executorId: 'dev-new',
        workingDir: '/new',
        modelSelection: null,
        attachments: [],
        serverRev: 99,
        updatedAt: Date.now() + 5000,
        cleared: false,
      });
      expect(store.hasDeferredImeRemote(scope)).toBe(true);
      expect(
        store.commitImeDraft(scope, {
          prompt: '新词',
          executorId: 'dev-old',
          workingDir: '/old',
        }),
      ).toBe(true);
      expect(store.getDraft(scope).prompt).toBe('新词');
      expect(store.getDraft(scope).executorId).toBe('dev-new');
      expect(store.getDraft(scope).workingDir).toBe('/new');
    } finally {
      store.dispose();
    }
  });

  it('preserves distinct project and global drafts when closing a project-launched NewThreadModal during settlement', async () => {
    mockNewThreadDeviceConfig();
    const scope = 'acct-project-ime';
    const runners = makeTestRunners();
    newThreadDraftStore.updateDraft(
      scope,
      { prompt: 'global draft text', executorId: 'dev-1', workingDir: '/workspace/cindy' },
      { immediatePersist: true, skipCloudPush: true },
    );

    const renderModal = async (open: boolean, preferredWorkingDir: string | null) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <NewThreadModal
              open={open}
              accountScope={scope}
              runners={runners}
              preferredExecutorId={preferredWorkingDir ? 'dev-1' : null}
              preferredWorkingDir={preferredWorkingDir}
              sendShortcut="Enter"
              onClose={() => undefined}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
    };

    try {
      await renderModal(true, '/workspace/project-a');
      const projectEditorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      await act(async () => {
        projectEditorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(projectEditorEl.editor, 'project 你好');
        projectEditorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
      });

      await renderModal(false, null);
      expect(newThreadDraftStore.getDraft(scope).prompt).toBe('global draft text');

      await renderModal(true, null);
      const globalEditorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      expect(globalEditorEl.editor.state.doc.textContent).toBe('global draft text');

      await renderModal(false, null);
      await renderModal(true, '/workspace/project-a');
      const reopenedProjectEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      expect(reopenedProjectEl.editor.state.doc.textContent).toBe('project 你好');
    } finally {
      newThreadDraftStore.clearScope(scope);
    }
  });

  it('enables Send on the first IME word and sends the committed word when clicking Send in NewThreadModal during settlement', async () => {
    mockNewThreadDeviceConfig();
    const scope = 'acct-ime-send';
    const createThreadSpy = vi.spyOn(api, 'createThread').mockResolvedValue({
      threadId: 'thread-ime',
      executorId: 'dev-1',
      sessionId: 'session-ime',
    });

    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <NewThreadModal
              open={true}
              accountScope={scope}
              runners={makeTestRunners()}
              sendShortcut="⌘Enter"
              sendMode="multiline-mod-enter"
              onClose={() => undefined}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });

      const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      const submitBtn = container.querySelector('.nara-send-circle') as HTMLButtonElement;
      expect(submitBtn.getAttribute('aria-keyshortcuts')).not.toBe('Enter');

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editorEl.editor, 'nihao');
      });
      expect(submitBtn.getAttribute('aria-keyshortcuts')).toBe('Enter');
      expect(newThreadDraftStore.getDraft(scope).prompt).toBe('');

      await act(async () => {
        replaceEditorText(editorEl.editor, '你好');
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
      });
      await act(async () => {
        submitBtn.click();
        await vi.advanceTimersByTimeAsync(20);
      });

      expect(createThreadSpy).toHaveBeenCalledTimes(1);
      expect(createThreadSpy).toHaveBeenCalledWith(expect.objectContaining({ prompt: '你好' }));
      expect(newThreadDraftStore.getDraft(scope).prompt).toBe('');
    } finally {
      await act(async () => {
        newThreadDraftStore.clearScope(scope);
      });
    }
  });

  it('settles view-detected compositions without compositionend and clears open slash trigger on unmount', async () => {
    const harness = mountControlledComposer('');
    const { editor } = await harness.render();
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        replaceEditorText(editor, 'pinyin');
      });
      expect(harness.getCompositionStarts()).toBe(1);

      composing.set(false);
      await act(async () => {
        replaceEditorText(editor, 'pinyin!');
      });
      expect(harness.compositionEnds).toEqual([{ committed: true, value: 'pinyin!' }]);

      composing.set(true);
      await act(async () => {
        replaceEditorText(editor, 'pinyin!next');
      });
      expect(harness.getCompositionStarts()).toBe(2);

      composing.set(false);
      await act(async () => {
        replaceEditorText(editor, '/help');
      });
      expect(harness.slashTriggers.at(-1)).toBe('/help');

      await act(async () => {
        root.unmount();
      });
      expect(harness.slashTriggers.at(-1)).toBe('none');
    } finally {
      composing.restore();
    }
  });

  it('rejects trailing composing updates after global draft restore, resets prompt on cancel, and invalidates pending send for project IME commits', () => {
    const scope = 'acct-picker-ime';
    const refs = {
      open: true,
      accountScope: scope,
      suppressDraftSync: false,
      isProjectLaunch: false,
      preserveGlobalDraftDuringRestore: false,
      activeExecutorId: 'dev-1',
      workingDir: '/workspace/cindy',
      modelSelection: null,
      permissionMode: null,
      prompt: 'saved baseline',
    } as unknown as NewThreadSharedRefs;
    let promptState = 'saved baseline';
    const invalidatePendingSend = vi.fn();
    const makeHandlers = () =>
      createNewThreadPickerHandlers({
        accountScope: scope,
        executorId: 'dev-1',
        submitting: false,
        catalog: { agents: [], providers: [], allItems: [] } as any,
        threads: [],
        currentShownModel: null,
        attachments: { items: [], readyAttachments: [], retryItem: vi.fn() } as any,
        invalidatePendingSend,
        clearPendingSend: vi.fn(),
        refs,
        setters: {
          setPrompt: (next) => {
            promptState = typeof next === 'function' ? next(promptState) : next;
          },
          setExecutorId: vi.fn(),
          setWorkingDir: vi.fn(),
          setModelSelection: vi.fn(),
          setPermissionMode: vi.fn(),
          setHasExplicitDraftPermission: vi.fn(),
        } as any,
      });

    try {
      newThreadDraftStore.updateDraft(
        scope,
        { prompt: 'saved baseline', executorId: 'dev-1', workingDir: '/workspace/cindy' },
        { immediatePersist: true, skipCloudPush: true },
      );
      const handlers = makeHandlers();
      handlers.handlePromptCompositionStart();
      handlers.handlePromptChange('preedit', { composing: true, dirty: true });
      expect(promptState).toBe('preedit');

      newThreadDraftStore.updateDraft(
        scope,
        { prompt: 'explicitly restored' },
        { immediatePersist: true, skipCloudPush: true },
      );
      promptState = 'explicitly restored';
      refs.prompt = 'explicitly restored';
      handlers.handlePromptChange('stale trailing preedit', { composing: true, dirty: true });
      expect(promptState).toBe('explicitly restored');
      expect(handlers.handlePromptCompositionEnd({ committed: true, value: 'stale trailing preedit' })).toBe(
        false,
      );

      handlers.handlePromptCompositionStart();
      handlers.handlePromptChange('abandoned preedit', { composing: true, dirty: true });
      refs.open = false;
      handlers.handlePromptCompositionEnd({ committed: false, value: 'abandoned preedit' });
      expect(promptState).toBe('explicitly restored');
      expect(refs.prompt).toBe('explicitly restored');

      refs.open = true;
      refs.isProjectLaunch = true;
      const projectHandlers = makeHandlers();
      projectHandlers.handlePromptCompositionEnd({ committed: true, value: 'project edit' });
      expect(invalidatePendingSend).toHaveBeenCalledTimes(1);
    } finally {
      newThreadDraftStore.clearScope(scope);
    }
  });

  it('merges remote attachments during mid-IME local attachment updates and restores deferred remote text when canceling after pagehide', () => {
    const scope = 'global:user-merge';
    const threadId = 'thread-merge';
    const threadStore = new ThreadDraftSyncStore({ channelName: 'test_ime_merge_thread' });
    const receivedThreadTexts: string[] = [];
    const unsub = threadStore.subscribe(scope, threadId, (draft) => receivedThreadTexts.push(draft.text));
    const newStore = new NewThreadDraftStore({
      channelName: 'test_ime_merge_new',
      disableIndexedDb: true,
    });
    const makeThreadAtt = (path: string) => ({
      path,
      name: path,
      ext: '.txt',
      size: 1,
      sha256: path,
      category: 'file' as const,
      mimeType: 'text/plain',
      originalName: path,
    });
    const makeNewAtt = (blobId: string) => ({
      blobId,
      name: blobId,
      size: 1,
      mimeType: 'text/plain',
      category: 'file' as const,
      cloudStored: false,
    });
    try {
      threadStore.setImeComposing(scope, threadId, true);
      threadStore.stageImeDraftText(scope, threadId, 'flushed preedit');
      threadStore.applyRemoteDraft(scope, threadId, {
        text: 'remote authoritative',
        attachments: [makeThreadAtt('/remote-b')],
        stashedDrafts: [],
        rev: 4,
        updatedAt: 1000,
      });
      threadStore.updateDraft(scope, threadId, { attachments: [makeThreadAtt('/local-a')] });
      expect(threadStore.getDraft(scope, threadId).attachments.map((att) => att.path)).toEqual([
        '/remote-b',
        '/local-a',
      ]);
      threadStore.updateDraft(scope, threadId, { attachments: [] });
      expect(threadStore.getDraft(scope, threadId).attachments.map((att) => att.path)).toEqual([
        '/remote-b',
      ]);
      threadStore.updateDraft(scope, threadId, { attachments: [makeThreadAtt('/local-a')] });
      expect(threadStore.getDraft(scope, threadId).attachments.map((att) => att.path)).toEqual([
        '/remote-b',
        '/local-a',
      ]);

      window.dispatchEvent(new Event('pagehide'));
      expect(threadStore.getDraft(scope, threadId).text).toBe('flushed preedit');
      threadStore.cancelImeDraft(scope, threadId);
      expect(threadStore.getDraft(scope, threadId).text).toBe('remote authoritative');
      expect(receivedThreadTexts.at(-1)).toBe('remote authoritative');

      newStore.setImeComposing(scope, true);
      newStore.stageImeDraft(scope, { prompt: 'new flushed preedit' });
      newStore.applyCloudDraft(scope, {
        schemaVersion: 1,
        prompt: 'cloud authoritative',
        executorId: 'dev-remote',
        workingDir: '/remote',
        modelSelection: null,
        attachments: [makeNewAtt('blob-remote')],
        serverRev: 12,
        updatedAt: Date.now() + 5000,
        cleared: false,
      });
      newStore.updateDraft(
        scope,
        { attachments: [makeNewAtt('blob-local')] },
        { immediatePersist: true, skipCloudPush: true },
      );
      expect(newStore.getDraft(scope).attachments.map((att) => att.blobId)).toEqual([
        'blob-remote',
        'blob-local',
      ]);
      newStore.updateDraft(
        scope,
        { attachments: [] },
        { immediatePersist: true, skipCloudPush: true },
      );
      expect(newStore.getDraft(scope).attachments.map((att) => att.blobId)).toEqual([
        'blob-remote',
      ]);
      newStore.updateDraft(
        scope,
        { attachments: [makeNewAtt('blob-local')] },
        { immediatePersist: true, skipCloudPush: true },
      );
      expect(newStore.getDraft(scope).attachments.map((att) => att.blobId)).toEqual([
        'blob-remote',
        'blob-local',
      ]);

      window.dispatchEvent(new Event('pagehide'));
      expect(newStore.getDraft(scope).prompt).toBe('new flushed preedit');
      newStore.cancelImeDraft(scope);
      expect(newStore.getDraft(scope).prompt).toBe('cloud authoritative');
    } finally {
      unsub();
      threadStore.dispose();
      newStore.dispose();
    }
  });

  it('pauses NewThreadModal submission for review when clicking Send reconciles a deferred remote target change', async () => {
    mockNewThreadDeviceConfig();
    const scope = 'global:acct-ime-reconcile';
    const createThreadSpy = vi.spyOn(api, 'createThread').mockResolvedValue({
      threadId: 'thread-should-not-create',
      executorId: 'dev-1',
      sessionId: 'session-1',
    });
    try {
      await act(async () => {
        root.render(
          <I18nProvider>
            <NewThreadModal
              open={true}
              accountScope={scope}
              runners={makeTestRunners()}
              sendShortcut="⌘Enter"
              onClose={() => undefined}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });

      const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editorEl.editor, '你好');
      });
      newThreadDraftStore.applyCloudDraft(scope, {
        schemaVersion: 1,
        prompt: 'remote text',
        executorId: 'dev-1',
        workingDir: '/workspace/project-a',
        modelSelection: null,
        attachments: [],
        serverRev: 20,
        updatedAt: Date.now() + 5000,
        cleared: false,
      });
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '你好' }));
      });

      const submitBtn = container.querySelector('.nara-send-circle') as HTMLButtonElement;
      await act(async () => {
        submitBtn.click();
        await vi.advanceTimersByTimeAsync(20);
      });

      expect(createThreadSpy).not.toHaveBeenCalled();
      expect(newThreadDraftStore.getDraft(scope).prompt).toBe('你好');
      expect(newThreadDraftStore.getDraft(scope).workingDir).toBe('/workspace/project-a');
    } finally {
      await act(async () => {
        newThreadDraftStore.clearScope(scope);
      });
    }
  });

  it('aborts new-thread submission during IME settlement when invalidating pendingSend queues protected attachment reuploads', async () => {
    const scope = 'global:acct-ime-reupload';
    const createThreadSpy = vi.spyOn(api, 'createThread');
    const setSubmitting = vi.fn();
    let hasNonReady = false;
    const refs = {
      open: true,
      accountScope: scope,
      isProjectLaunch: false,
      preserveGlobalDraftDuringRestore: false,
      activeExecutorId: 'dev-1',
      workingDir: '/workspace/cindy',
      modelSelection: null,
      permissionMode: null,
      prompt: 'edited 你好',
      composerRef: { current: null },
    } as unknown as NewThreadSharedRefs;

    try {
      newThreadDraftStore.setImeComposing(scope, true);
      newThreadDraftStore.stageImeDraft(scope, {
        prompt: 'edited 你好',
        executorId: 'dev-1',
        workingDir: '/workspace/cindy',
      });
      const submit = createNewThreadSubmitHandler({
        accountScope: scope,
        executorId: 'dev-1',
        submitting: false,
        loadingRoster: false,
        rosterLoadError: null,
        targetReachable: true,
        resolvedModel: {
          item: { id: 'claude-sonnet-4-5', name: 'Sonnet 4.5', group: 'anthropic' },
          harness: { id: 'claude-code', name: 'Claude Code' },
          effort: 'medium',
          speed: 'default',
        } as any,
        modelNameGenerations: new Map(),
        prompt: 'edited 你好',
        workingDir: '/workspace/cindy',
        rememberPermissionMode: false,
        effectivePermissionMode: 'default',
        selectedRunner: null,
        resolveDirName: () => 'cindy',
        attachments: {
          items: [{ localId: 'blob-1', status: 'ready' }],
          hasUploading: false,
          hasFailed: false,
          hasNonReadyItems: () => hasNonReady,
          outgoing: () => [{ file: null, uploaded: { path: '/stale/path' } }],
          readyAttachments: [{ path: '/stale/path' }],
          revalidateExpiredAttachments: () => false,
        } as any,
        pendingSend: {
          clientIdRef: { current: 'old-client-id' },
          acquire: vi.fn(() => 'new-client-id'),
          invalidate: vi.fn(() => {
            hasNonReady = true;
          }),
          clear: vi.fn(),
          clearIfMatches: vi.fn(),
        },
        slash: { resolveSendPayload: vi.fn() } as any,
        isRetainedAttachmentExpired: () => false,
        t: (key) => key,
        refs,
        onClose: vi.fn(),
        setters: {
          setSubmitting,
          setError: vi.fn(),
          setParkedProjectDraftCount: vi.fn(),
          setHasExplicitDraftPermission: vi.fn(),
          setPrompt: vi.fn(),
        },
      });

      await submit();

      expect(setSubmitting).not.toHaveBeenCalled();
      expect(createThreadSpy).not.toHaveBeenCalled();
      expect(newThreadDraftStore.getDraft(scope).prompt).toBe('edited 你好');
    } finally {
      newThreadDraftStore.clearScope(scope);
    }
  });
});

function typeEditorChunk(editor: any, chunk: string): void {
  const { from, to } = editor.state.selection;
  const handled =
    editor.view.someProp('handleTextInput', (handler: any) =>
      handler(editor.view, from, to, chunk, () => editor.state.tr.insertText(chunk, from, to)),
    ) === true;
  if (!handled) {
    editor.view.dispatch(editor.state.tr.insertText(chunk, from, to));
  }
}

function typeEditorCharacters(editor: any, text: string): void {
  for (const ch of Array.from(text)) {
    typeEditorChunk(editor, ch);
  }
}

describe('MarkdownComposer input rules', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    installProseMirrorJsdomPolyfills();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    root.unmount();
    container.remove();
    vi.restoreAllMocks();
  });

  async function mountControlledComposer(initialValue = '') {
    let latestValue = initialValue;
    const onChangeValues: string[] = [];

    function ControlledHarness() {
      const [val, setVal] = useState(initialValue);
      return (
        <MarkdownComposer
          value={val}
          onChange={(next) => {
            latestValue = next;
            onChangeValues.push(next);
            setVal(next);
          }}
        />
      );
    }

    root.render(<ControlledHarness />);
    await flushUi();

    const editorEl = container.querySelector('.ProseMirror') as (HTMLElement & { editor?: any }) | null;
    expect(editorEl?.editor).toBeTruthy();

    return {
      editorEl: editorEl!,
      editor: editorEl!.editor,
      getValue: () => latestValue,
      onChangeValues,
    };
  }

  it.each([
    {
      name: 'inline code',
      typed: '`foo`',
      tag: 'code',
      innerText: 'foo',
      expectedMarkdown: '`foo`',
      followUpMarkdown: '`foo` bar',
    },
    {
      name: 'bold',
      typed: '**bold**',
      tag: 'strong',
      innerText: 'bold',
      expectedMarkdown: '**bold**',
      followUpMarkdown: '**bold** bar',
    },
    {
      name: 'italic',
      typed: '*italic*',
      tag: 'em',
      innerText: 'italic',
      expectedMarkdown: '*italic*',
      followUpMarkdown: '*italic* bar',
    },
    {
      name: 'strikethrough',
      typed: '~~strike~~',
      tag: 's',
      innerText: 'strike',
      expectedMarkdown: '~~strike~~',
      followUpMarkdown: '~~strike~~ bar',
    },
  ])(
    'strips both delimiters and exits mark for $name input rule',
    async ({ typed, tag, innerText, expectedMarkdown, followUpMarkdown }) => {
      const { editorEl, editor, getValue } = await mountControlledComposer();

      typeEditorCharacters(editor, typed);
      await flushUi();

      const markEl = editorEl.querySelector(tag);
      expect(markEl?.textContent).toBe(innerText);
      expect(editorEl.querySelector('p')?.textContent).toBe(innerText);
      expect(getValue()).toBe(expectedMarkdown);

      typeEditorCharacters(editor, ' bar');
      await flushUi();

      expect(editorEl.querySelector(tag)?.textContent).toBe(innerText);
      expect(editorEl.querySelector('p')?.textContent).toBe(`${innerText} bar`);
      expect(getValue()).toBe(followUpMarkdown);
    },
  );

  it('preserves prefixes, surrogate pairs, trailing text, selection replacement, and multi-char input', async () => {
    const { editorEl, editor, getValue } = await mountControlledComposer();

    typeEditorCharacters(editor, 'a`foo😀` 这是*斜体* (~~old~~)');
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('foo😀');
    expect(editorEl.querySelector('em')?.textContent).toBe('斜体');
    expect(editorEl.querySelector('s')?.textContent).toBe('old');
    expect(getValue()).toBe('a`foo😀` 这是*斜体* (~~old~~)');

    editor.commands.clearContent();
    typeEditorCharacters(editor, '`mid tail');
    editor.commands.setTextSelection(5);
    typeEditorChunk(editor, '`');
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('mid');
    expect(getValue()).toBe('`mid` tail');

    editor.commands.clearContent();
    typeEditorCharacters(editor, '`repX');
    editor.commands.setTextSelection({ from: 5, to: 6 });
    typeEditorChunk(editor, '`');
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('rep');
    expect(getValue()).toBe('`rep`');

    editor.commands.clearContent();
    typeEditorChunk(editor, '`multi`');
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('multi');
    expect(getValue()).toBe('`multi`');
  });

  it('preserves inner marks when outer bold input rule triggers and skips inside code', async () => {
    const { editorEl, editor, getValue } = await mountControlledComposer();

    typeEditorCharacters(editor, '**bold *italic* text**');
    await flushUi();

    expect(editorEl.querySelector('strong')?.textContent).toBe('bold italic text');
    expect(editorEl.querySelector('em')?.textContent).toBe('italic');
    expect(getValue()).toBe('**bold *italic* text**');

    editor.commands.clearContent();
    typeEditorCharacters(editor, '```ts ');
    typeEditorCharacters(editor, '`raw` **raw**');
    await flushUi();

    expect(editorEl.querySelector('pre code')?.textContent).toBe('`raw` **raw**');
    expect(editorEl.querySelector('strong')).toBeNull();
    expect(getValue()).toBe('```ts\n`raw` **raw**\n```');
  });

  it('supports Backspace undoInputRule and history undo after inline code conversion', async () => {
    const { editorEl, editor, getValue } = await mountControlledComposer();

    typeEditorCharacters(editor, '`foo`');
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('foo');

    editor.view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }),
    );
    await flushUi();

    expect(editorEl.querySelector('code')).toBeNull();
    expect(editor.state.doc.textContent).toBe('`foo`');

    editor.commands.clearContent();
    typeEditorCharacters(editor, '`bar`');
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('bar');
    expect(getValue()).toBe('`bar`');

    editor.commands.undo();
    await flushUi();

    expect(editorEl.querySelector('code')).toBeNull();
    expect(editor.state.doc.textContent).toBe('`bar`');
  });

  it('converts inline code cleanly on compositionend, applyInputRules, and block input rules', async () => {
    const { editorEl, editor, getValue } = await mountControlledComposer();

    editor.view.dispatch(editor.state.tr.insertText('`中文`'));
    editor.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('中文');
    expect(getValue()).toBe('`中文`');

    editor.commands.clearContent();
    editor.commands.insertContent('`cmd`', { applyInputRules: true });
    await flushUi();

    expect(editorEl.querySelector('code')?.textContent).toBe('cmd');
    expect(getValue()).toBe('`cmd`');

    for (const [typed, selector] of [
      ['# ', 'h1'],
      ['> ', 'blockquote'],
      ['- ', 'ul'],
      ['1. ', 'ol'],
      ['```ts ', 'pre'],
    ] as const) {
      editor.commands.clearContent();
      typeEditorCharacters(editor, typed);
      await flushUi();

      expect(editorEl.querySelector(selector)).not.toBeNull();
      expect(editor.state.doc.textContent).toBe('');
    }
  });
});

describe('MarkdownComposer voice dictation and caret stability', () => {
  let container: HTMLDivElement;
  let root: Root;
  let prevActEnv: boolean | undefined;

  function mockModalDeviceConfig(): void {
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
  }

  function replaceEditorText(editor: any, nextText: string): void {
    const tr = editor.state.tr;
    const end = editor.state.doc.content.size - 1;
    if (nextText.length > 0) {
      tr.insertText(nextText, 1, Math.max(1, end));
    } else if (end > 1) {
      tr.delete(1, end);
    }
    editor.view.dispatch(tr);
  }

  function stubViewComposing(editor: any, initial: boolean) {
    let value = initial;
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editor.view), 'composing');
    Object.defineProperty(editor.view, 'composing', {
      configurable: true,
      get: () => value,
    });
    return {
      set(next: boolean) {
        value = next;
      },
      restore() {
        if (desc) {
          Object.defineProperty(editor.view, 'composing', desc);
        } else {
          delete editor.view.composing;
        }
      },
    };
  }

  beforeEach(() => {
    prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    installProseMirrorJsdomPolyfills();
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv;
  });

  it.each([{ versioned: false }, { versioned: true }])(
    'preserves caret at end and text order when stale local echoes lag behind rapid non-composing voice edits (versioned=$versioned)',
    async ({ versioned }) => {
      const queuedProps: string[] = [];
      let applyPropValue!: (next: string, external?: boolean) => void;

      function LaggedEchoHarness() {
        const [val, setVal] = useState('');
        const [ver, setVer] = useState(0);
        applyPropValue = (next, external = false) => {
          setVal(next);
          if (external) setVer((v) => v + 1);
        };
        return (
          <MarkdownComposer
            value={val}
            {...(versioned ? { valueVersion: ver } : {})}
            onChange={(next) => {
              queuedProps.push(next);
            }}
          />
        );
      }

      await act(async () => {
        root.render(<LaggedEchoHarness />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });

      const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      const editor = editorEl.editor;
      editor.commands.focus('end');

      await act(async () => {
        editor.view.dispatch(editor.state.tr.insertText('今天'));
        editor.view.dispatch(editor.state.tr.insertText('天气'));
      });
      expect(queuedProps).toEqual(['今天', '今天天气']);
      expect(editor.state.doc.textContent).toBe('今天天气');
      const endAfterSecond = editor.state.selection.to;

      await act(async () => {
        applyPropValue(queuedProps[0]!);
      });
      expect(editor.state.doc.textContent).toBe('今天天气');
      expect(editor.state.selection.to).toBe(endAfterSecond);

      await act(async () => {
        applyPropValue(queuedProps[1]!);
      });
      expect(editor.state.doc.textContent).toBe('今天天气');
      expect(editor.state.selection.to).toBe(endAfterSecond);

      await act(async () => {
        editor.view.dispatch(editor.state.tr.insertText('真好'));
      });
      expect(editor.state.doc.textContent).toBe('今天天气真好');

      queuedProps.length = 0;
      await act(async () => {
        editor.view.dispatch(editor.state.tr.delete(1, editor.state.doc.content.size - 1));
        editor.view.dispatch(editor.state.tr.insertText('您好明天'));
      });
      expect(queuedProps).toEqual(['', '您好明天']);

      await act(async () => {
        applyPropValue(queuedProps[0]!);
      });
      await act(async () => {
        applyPropValue(queuedProps[1]!);
      });
      expect(editor.state.doc.textContent).toBe('您好明天');

      await act(async () => {
        editor.view.dispatch(editor.state.tr.insertText('见'));
      });
      expect(editor.state.doc.textContent).toBe('您好明天见');
    },
  );

  it.each([{ versioned: false }, { versioned: true }])(
    'does not poison pending external sync with stale streaming compositionupdate echoes (versioned=$versioned)',
    async ({ versioned }) => {
      const queuedProps: string[] = [];
      let applyPropValue!: (next: string, external?: boolean) => void;

      function StreamingCompositionHarness() {
        const [val, setVal] = useState('前缀');
        const [ver, setVer] = useState(0);
        applyPropValue = (next, external = false) => {
          setVal(next);
          if (external) setVer((v) => v + 1);
        };
        return (
          <MarkdownComposer
            value={val}
            {...(versioned ? { valueVersion: ver } : {})}
            onChange={(next) => {
              queuedProps.push(next);
            }}
          />
        );
      }

      await act(async () => {
        root.render(<StreamingCompositionHarness />);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });

      const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      const editor = editorEl.editor;
      editor.commands.focus('end');

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        editor.view.dispatch(editor.state.tr.insertText('今'));
        editor.view.dispatch(editor.state.tr.insertText('天'));
      });
      expect(queuedProps).toEqual(['前缀今', '前缀今天']);

      await act(async () => {
        applyPropValue(queuedProps[0]!);
      });
      await act(async () => {
        applyPropValue(queuedProps[1]!);
      });

      await act(async () => {
        editor.view.dispatch(editor.state.tr.delete(3, 5));
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
        await vi.advanceTimersByTimeAsync(0);
      });

      expect(editor.state.doc.textContent).toBe('前缀');

      await act(async () => {
        editorEl.dispatchEvent(new FocusEvent('focus'));
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(editor.state.doc.textContent).toBe('前缀');

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        editor.view.dispatch(editor.state.tr.insertText('晚上'));
        applyPropValue('远程更新', true);
      });
      expect(editor.state.doc.textContent).toBe('前缀晚上');

      await act(async () => {
        editor.view.dispatch(editor.state.tr.delete(3, 5));
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(editor.state.doc.textContent).toBe('远程更新');
    },
  );

  it('does not overwrite live DOM in beforeinput or input before ProseMirror reads a new voice chunk', async () => {
    let applyPropValue!: (next: string) => void;

    function DeferredExternalHarness() {
      const [val, setVal] = useState('初始');
      const [ver, setVer] = useState(0);
      applyPropValue = (next) => {
        setVal(next);
        setVer((v) => v + 1);
      };
      return (
        <MarkdownComposer
          value={val}
          valueVersion={ver}
          onChange={() => undefined}
        />
      );
    }

    await act(async () => {
      root.render(<DeferredExternalHarness />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    editor.commands.focus('end');

    let viewComposing = true;
    const ownDescriptor = Object.getOwnPropertyDescriptor(editor.view, 'composing');
    Object.defineProperty(editor.view, 'composing', {
      configurable: true,
      get: () => viewComposing,
    });

    try {
      await act(async () => {
        applyPropValue('过期远端草稿');
      });
      expect(editor.state.doc.textContent).toBe('初始');

      viewComposing = false;
      const dispatchSpy = vi.spyOn(editor.view, 'dispatch');

      await act(async () => {
        editorEl.dispatchEvent(
          new InputEvent('beforeinput', {
            inputType: 'insertFromDictation',
            isComposing: false,
            bubbles: true,
          }),
        );
        editorEl.dispatchEvent(
          new InputEvent('input', {
            inputType: 'insertFromDictation',
            isComposing: false,
            bubbles: true,
          }),
        );
      });

      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(editor.state.doc.textContent).toBe('初始');

      await act(async () => {
        editor.view.dispatch(editor.state.tr.insertText('新语音'));
      });
      expect(editor.state.doc.textContent).toBe('初始新语音');

      await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
      });
      expect(editor.state.doc.textContent).toBe('初始新语音');
    } finally {
      if (ownDescriptor) {
        Object.defineProperty(editor.view, 'composing', ownDescriptor);
      } else {
        delete editor.view.composing;
      }
    }
  });

  it('defers placeholder and slash command dispatches during active composition and preserves end caret on external growth', async () => {
    let setAuxProps!: (next: {
      placeholder?: string;
      slashCommands?: Array<{ name: string; description: string }>;
      value?: string;
      bumpVersion?: boolean;
    }) => void;

    function AuxPropsHarness() {
      const [state, setState] = useState({
        value: '',
        version: 0,
        placeholder: 'Ask anything...',
        slashCommands: [] as Array<{ name: string; description: string }>,
      });
      setAuxProps = (next) =>
        setState((prev) => ({
          value: next.value ?? prev.value,
          version: next.bumpVersion ? prev.version + 1 : prev.version,
          placeholder: next.placeholder ?? prev.placeholder,
          slashCommands: next.slashCommands ?? prev.slashCommands,
        }));
      return (
        <MarkdownComposer
          value={state.value}
          valueVersion={state.version}
          placeholder={state.placeholder}
          slashCommands={state.slashCommands}
          onChange={(next) => setState((prev) => ({ ...prev, value: next }))}
        />
      );
    }

    await act(async () => {
      root.render(<AuxPropsHarness />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    editor.commands.focus('end');

    const dispatchSpy = vi.spyOn(editor.view, 'dispatch');
    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      setAuxProps({
        placeholder: 'Queue a follow-up...',
        slashCommands: [{ name: 'compact', description: 'Compact' }],
      });
    });

    expect(dispatchSpy).not.toHaveBeenCalled();

    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '' }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(dispatchSpy).toHaveBeenCalled();

    await act(async () => {
      editorEl.focus();
      editor.view.dispatch(editor.state.tr.insertText('第一句'));
    });
    const endPosBeforeExternal = editor.state.selection.to;
    expect(endPosBeforeExternal).toBe(4);
    expect(editor.isFocused).toBe(true);

    await act(async () => {
      setAuxProps({ value: '第一句加上更多文字', bumpVersion: true });
    });
    expect(editor.state.doc.textContent).toBe('第一句加上更多文字');
    expect(editor.state.selection.to).toBe(editor.state.doc.content.size - 1);

    await act(async () => {
      editor.commands.setTextSelection(3);
      setAuxProps({ value: '第一句加上更多文字和后缀', bumpVersion: true });
    });
    expect(editor.state.selection.to).toBe(3);
  });

  it('does not yank caret in NewThreadModal on background runner list changes and preserves IME hold during suppressDraftSync', async () => {
    mockModalDeviceConfig();
    const scope = 'acct-voice-modal';
    const initialRunners = [
      {
        deviceId: 'dev-1',
        name: 'MacBook',
        platform: 'darwin',
        online: true,
        remoteControlEnabled: true,
        lastSeenAt: Date.now(),
      },
    ] as Parameters<typeof NewThreadModal>[0]['runners'];

    const renderModal = async (runners: typeof initialRunners) => {
      await act(async () => {
        root.render(
          <I18nProvider>
            <NewThreadModal
              open={true}
              accountScope={scope}
              runners={runners}
              sendShortcut="Enter"
              onClose={() => undefined}
            />
          </I18nProvider>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30);
      });
    };

    try {
      await renderModal(initialRunners);
      const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      const editor = editorEl.editor;

      await act(async () => {
        editor.view.dispatch(editor.state.tr.insertText('今天天气不错'));
        editor.commands.setTextSelection(3);
      });
      expect(editor.state.selection.to).toBe(3);

      await renderModal([
        ...initialRunners,
        {
          deviceId: 'dev-2',
          name: 'Studio',
          platform: 'darwin',
          online: true,
          remoteControlEnabled: true,
          lastSeenAt: Date.now(),
        } as (typeof initialRunners)[number],
      ]);
      expect(editor.state.selection.to).toBe(3);

      const refs = {
        open: true,
        accountScope: scope,
        suppressDraftSync: true,
        isProjectLaunch: false,
        preserveGlobalDraftDuringRestore: false,
        activeExecutorId: 'dev-1',
        workingDir: '/workspace/cindy',
        modelSelection: null,
        permissionMode: null,
        prompt: '初始',
      } as unknown as NewThreadSharedRefs;
      let latestPrompt = '初始';
      const handlers = createNewThreadPickerHandlers({
        accountScope: scope,
        executorId: 'dev-1',
        submitting: false,
        catalog: { agents: [], providers: [], allItems: [] } as any,
        threads: [],
        currentShownModel: null,
        attachments: { items: [], readyAttachments: [], retryItem: vi.fn() } as any,
        invalidatePendingSend: vi.fn(),
        clearPendingSend: vi.fn(),
        refs,
        setters: {
          setPrompt: (next) => {
            latestPrompt = typeof next === 'function' ? next(latestPrompt) : next;
          },
          setExecutorId: vi.fn(),
          setWorkingDir: vi.fn(),
          setModelSelection: vi.fn(),
          setPermissionMode: vi.fn(),
          setHasExplicitDraftPermission: vi.fn(),
        } as any,
      });

      handlers.handlePromptCompositionStart();
      expect(newThreadDraftStore.isImeComposing(scope)).toBe(true);
      refs.suppressDraftSync = false;
      handlers.handlePromptChange('初始语音', { composing: true, dirty: true });
      expect(latestPrompt).toBe('初始语音');
      expect(handlers.handlePromptCompositionEnd({ committed: true, value: '初始语音' })).toBe(true);
      expect(newThreadDraftStore.getDraft(scope).prompt).toBe('初始语音');
    } finally {
      await act(async () => {
        newThreadDraftStore.clearScope(scope);
      });
    }
  });

  it('defers slash pill inline decoration during composition transactions and collapses cross-node empty doc selection', async () => {
    const slashCommands = [{ name: 'compact', description: 'Compact' }];

    await act(async () => {
      root.render(
        <MarkdownComposer
          value=""
          slashCommands={slashCommands}
          onChange={() => undefined}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;

    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      editor.view.dispatch(editor.state.tr.insertText('/compact').setMeta('composition', 1));
    });
    expect(editorEl.querySelector('.slash-cmd-pill')).toBeNull();

    await act(async () => {
      editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '/compact' }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(editorEl.querySelector('.slash-cmd-pill')?.textContent).toBe('/compact');

    await act(async () => {
      editor.view.dispatch(editor.state.tr.delete(1, editor.state.doc.content.size - 1));
      editor.view.dispatch(editor.state.tr.setSelection(new AllSelection(editor.state.doc)));
    });
    expect(editor.state.selection.empty).toBe(true);
    expect(editor.state.selection.from).toBe(1);
  });

  it('invalidates a deferred forced external restore when a newer non-IME local edit is accepted while view.composing settles', async () => {
    let parentValue = 'saved';
    let version = 0;

    const renderVersioned = async () => {
      await act(async () => {
        root.render(
          <MarkdownComposer
            value={parentValue}
            valueVersion={version}
            onChange={(next, meta) => {
              if (!meta?.composing) {
                parentValue = next;
              }
            }}
            onCompositionEnd={() => false}
          />,
        );
      });
    };

    await renderVersioned();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, 'rejected preedit');
      });

      parentValue = 'restored remote';
      version += 1;
      await renderVersioned();

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: 'rejected preedit' }));
        await vi.advanceTimersByTimeAsync(1);
      });

      await act(async () => {
        replaceEditorText(editor, 'newer local edit');
      });
      await renderVersioned();
      expect(parentValue).toBe('newer local edit');

      composing.set(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });

      expect(editor.state.doc.textContent).toBe('newer local edit');
      expect(parentValue).toBe('newer local edit');
    } finally {
      composing.restore();
    }
  });

  it('retires all queued unversioned echoes when parent catches up to latest duplicate value', async () => {
    let currentValue = '';
    const renderControlled = async (nextValue: string) => {
      currentValue = nextValue;
      await act(async () => {
        root.render(
          <MarkdownComposer
            value={currentValue}
            onChange={() => undefined}
          />,
        );
      });
    };

    await renderControlled('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;

    await act(async () => {
      replaceEditorText(editor, 'a');
      replaceEditorText(editor, 'ab');
      replaceEditorText(editor, 'a');
    });

    await renderControlled('a');
    expect(editor.state.doc.textContent).toBe('a');

    await renderControlled('ab');
    expect(editor.state.doc.textContent).toBe('ab');
  });

  it('rebuilds deferred slash decorations after view.composing clears past compositionend and on missing compositionend', async () => {
    const slashCommands = [{ name: 'compact', description: 'Compact' }];

    await act(async () => {
      root.render(
        <MarkdownComposer
          value=""
          slashCommands={slashCommands}
          onChange={() => undefined}
        />,
      );
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        editor.view.dispatch(editor.state.tr.insertText('/compact').setMeta('composition', 1));
      });
      expect(editorEl.querySelector('.slash-cmd-pill')).toBeNull();

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: '/compact' }));
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(editorEl.querySelector('.slash-cmd-pill')).toBeNull();

      composing.set(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(editorEl.querySelector('.slash-cmd-pill')?.textContent).toBe('/compact');

      await act(async () => {
        replaceEditorText(editor, '');
      });
      composing.set(true);
      await act(async () => {
        editor.view.dispatch(editor.state.tr.insertText('/compact').setMeta('composition', 1));
      });
      expect(editorEl.querySelector('.slash-cmd-pill')).toBeNull();

      composing.set(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(editorEl.querySelector('.slash-cmd-pill')?.textContent).toBe('/compact');
    } finally {
      composing.restore();
    }
  });

  it('preserves initial NewThreadModal composer autofocus under React StrictMode', async () => {
    const scope = 'acct-strict-autofocus';
    try {
      newThreadDraftStore.clearScope(scope);
      await act(async () => {
        root.render(
          <React.StrictMode>
            <I18nProvider>
              <NewThreadModal
                open
                accountScope={scope}
                runners={[
                  {
                    deviceId: 'dev-1',
                    name: 'MacBook',
                    platform: 'darwin',
                    online: true,
                    remoteControlEnabled: true,
                    lastSeenAt: Date.now(),
                  } as any,
                ]}
                threads={[]}
                onClose={() => undefined}
                onCreateThread={async () => ({ ok: true, threadId: 't-strict' })}
              />
            </I18nProvider>
          </React.StrictMode>,
        );
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
      const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
      expect(document.activeElement).toBe(editorEl);
    } finally {
      await act(async () => {
        newThreadDraftStore.clearScope(scope);
      });
    }
  });

  it('defers pending external replacement across omitted-compositionend native input until ProseMirror reads the new chunk', async () => {
    let parentValue = 'base';
    let version = 0;

    const renderVersioned = async () => {
      await act(async () => {
        root.render(
          <MarkdownComposer
            value={parentValue}
            valueVersion={version}
            onChange={(next, meta) => {
              if (!meta?.composing) {
                parentValue = next;
              }
            }}
            onCompositionEnd={({ committed, value }) => {
              if (committed) {
                parentValue = value;
                return true;
              }
              return false;
            }}
          />,
        );
      });
    };

    await renderVersioned();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
      });

      parentValue = 'remote stale';
      version += 1;
      await renderVersioned();

      composing.set(false);
      await act(async () => {
        editorEl.dispatchEvent(
          new InputEvent('input', { inputType: 'insertFromDictation', isComposing: false }),
        );
        expect(editor.state.doc.textContent).toBe('base');
        replaceEditorText(editor, 'base语音');
        await vi.advanceTimersByTimeAsync(50);
      });

      expect(editor.state.doc.textContent).toBe('base语音');
      expect(parentValue).toBe('base语音');
    } finally {
      composing.restore();
    }
  });

  it('preserves first keystroke after a forced IME restore via keydown or direct edit once view.composing clears', async () => {
    let parentValue = 'saved';
    let version = 0;

    const renderVersioned = async () => {
      await act(async () => {
        root.render(
          <MarkdownComposer
            value={parentValue}
            valueVersion={version}
            onChange={(next, meta) => {
              if (!meta?.composing) {
                parentValue = next;
              }
            }}
            onCompositionEnd={() => false}
          />,
        );
      });
    };

    await renderVersioned();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    const composing = stubViewComposing(editor, true);
    try {
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, 'rejected');
      });

      parentValue = 'restored';
      version += 1;
      await renderVersioned();

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: 'rejected' }));
        await vi.advanceTimersByTimeAsync(1);
      });

      composing.set(false);
      await act(async () => {
        editorEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true }));
      });
      expect(editor.state.doc.textContent).toBe('restored');

      composing.set(true);
      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionstart', { data: '' }));
        replaceEditorText(editor, 'rejected2');
      });

      parentValue = 'restored2';
      version += 1;
      await renderVersioned();

      await act(async () => {
        editorEl.dispatchEvent(new CompositionEvent('compositionend', { data: 'rejected2' }));
        await vi.advanceTimersByTimeAsync(1);
      });

      composing.set(false);
      await act(async () => {
        replaceEditorText(editor, 'direct voice edit');
        await vi.advanceTimersByTimeAsync(60);
      });
      expect(editor.state.doc.textContent).toBe('direct voice edit');
      expect(parentValue).toBe('direct voice edit');
    } finally {
      composing.restore();
    }
  });

  it('resets empty structured documents such as an empty blockquote on external clear', async () => {
    let val = '>';
    let ver = 0;

    const renderVersioned = async () => {
      await act(async () => {
        root.render(
          <MarkdownComposer
            value={val}
            valueVersion={ver}
            onChange={() => undefined}
          />,
        );
      });
    };

    await renderVersioned();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    expect(editor.state.doc.firstChild?.type.name).toBe('blockquote');

    val = '';
    ver += 1;
    await renderVersioned();

    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(editor.state.doc.textContent).toBe('');
  });

  it('retires stale unversioned echoes when batched edits return to the unchanged current prop value', async () => {
    let currentValue = 'a';
    const renderControlled = async (nextValue: string) => {
      currentValue = nextValue;
      await act(async () => {
        root.render(
          <MarkdownComposer
            value={currentValue}
            onChange={() => undefined}
          />,
        );
      });
    };

    await renderControlled('a');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20);
    });

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;

    await act(async () => {
      replaceEditorText(editor, 'ab');
      replaceEditorText(editor, 'a');
    });

    await renderControlled('ab');
    expect(editor.state.doc.textContent).toBe('ab');
  });
});

describe('MarkdownComposer real-timer DefaultLane voice streaming', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    installProseMirrorJsdomPolyfills();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    root.unmount();
    container.remove();
    vi.restoreAllMocks();
  });

  it('keeps caret at end across rapid DefaultLane passive effects in controlled MarkdownComposer', async () => {
    function ControlledVoiceComposer() {
      const [val, setVal] = useState('');
      return (
        <MarkdownComposer
          value={val}
          onChange={(next) => {
            setVal(next);
          }}
        />
      );
    }

    root.render(<ControlledVoiceComposer />);
    await flushUi();

    const editorEl = container.querySelector('.ProseMirror') as HTMLElement & { editor: any };
    const editor = editorEl.editor;
    editorEl.focus();

    const chunks = ['今天', '天气', '真的', '非常', '不错', '，我们', '出去', '散步吧'];
    for (const chunk of chunks) {
      editor.view.dispatch(editor.state.tr.insertText(chunk));
      await Promise.resolve();
    }
    await flushUi();

    const expected = chunks.join('');
    expect(editor.state.doc.textContent).toBe(expected);
    expect(editor.state.selection.to).toBe(editor.state.doc.content.size - 1);
  });
});
