// @vitest-environment jsdom
// Basis: Production Nara diagnostics on iPhone Safari (iOS 18.7) recorded React Error #185 ("Maximum update depth exceeded") inside NewThreadModal's MarkdownComposer onChange -> setPrompt during DOMObserver.flush/readDOMChange deletes.
// Coverage gap: Existing Nara tests cover markdownComposerSchema and composerState as pure logic but never mount NewThreadModal/MarkdownComposer/ImageLightbox together under React 19 discrete-lane DOM mutations or verify useEditor options stability across typing renders.
// Minimal failing input: Mounting NewThreadModal (which passes an inline onClose callback to ImageLightbox) and performing >50 discrete-event DOM deletions in MarkdownComposer triggers ImageLightbox's [target, onClose] useEffect to enqueue a DefaultLane setState on every SyncLane commit, tripping React Error #185 on edit #52; typing also triggers editor.setOptions on every keystroke when editorProps is recreated per render.
// Tier: unit
import React, { useState } from 'react';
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
import { MarkdownComposer } from './MarkdownComposer';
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
});
