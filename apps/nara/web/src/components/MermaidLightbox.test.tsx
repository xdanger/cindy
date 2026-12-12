// @vitest-environment jsdom
import { act } from 'react';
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

import { I18nProvider } from '../i18n';
import * as mermaidDiagram from '../mermaidDiagram';
import { MarkdownProse } from './MarkdownProse';
import { MermaidLightbox } from './MermaidLightbox';
import { RichAnswer } from './RichAnswer';
import { RichDiagram } from './RichAnswerParts';

const SAMPLE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" width="200" height="100"><rect width="200" height="100" /></svg>';

describe('MermaidLightbox', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    vi.spyOn(mermaidDiagram, 'useMermaidSvg').mockReturnValue({ svg: SAMPLE_SVG, busy: false });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('opens from MarkdownProse mermaid block, supports zoom, source toggle, download, and closes on Escape', () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:mermaid-svg');
    URL.revokeObjectURL = vi.fn();
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      act(() => {
        root.render(
          <I18nProvider>
            <MarkdownProse text={'```mermaid\ngraph LR\n  A --> B\n```'} />
          </I18nProvider>,
        );
      });

      const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom diagram"]')!;
      expect(expandBtn).not.toBeNull();
      act(() => expandBtn.click());

      const dialog = document.body.querySelector<HTMLElement>('[data-mermaid-lightbox]')!;
      expect(dialog).not.toBeNull();
      expect(dialog.querySelector('.nara-svg-lightbox-zoom')?.textContent).toBe('100%');

      act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!.click());
      expect(dialog.querySelector('.nara-svg-lightbox-zoom')?.textContent).toBe('120%');

      act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Fit"]')!.click());
      expect(dialog.querySelector('.nara-svg-lightbox-zoom')?.textContent).toBe('100%');

      act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Download"]')!.click());
      expect(clickSpy).toHaveBeenCalledTimes(1);

      act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="View source"]')!.click());
      expect(dialog.querySelector('.nara-mermaid-lightbox-source')?.textContent).toContain('graph LR');

      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(document.body.querySelector('[data-mermaid-lightbox]')).toBeNull();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('opens from RichDiagram when clicked and closes when hidden', () => {
    act(() => {
      root.render(
        <I18nProvider>
          <RichDiagram text="flowchart TD\n  A --> B" visible={true} />
        </I18nProvider>,
      );
    });

    const diagram = container.querySelector<HTMLElement>('.rich-answer-diagram')!;
    expect(diagram).not.toBeNull();
    act(() => diagram.click());
    expect(document.body.querySelector('[data-mermaid-lightbox]')).not.toBeNull();

    act(() => {
      root.render(
        <I18nProvider>
          <RichDiagram text="flowchart TD\n  A --> B" visible={false} />
        </I18nProvider>,
      );
    });
    expect(document.body.querySelector('[data-mermaid-lightbox]')).toBeNull();
  });

  it('serializes Mermaid HTML-mode labels into valid standalone image/svg+xml on download', async () => {
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    const blobs: Blob[] = [];
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      blobs.push(blob as Blob);
      return 'blob:standalone-svg';
    });
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      const htmlModeMermaidSvg =
        '<svg id="m1" viewBox="0 0 200 100"><foreignObject width="200" height="100"><div xmlns="http://www.w3.org/1999/xhtml">Line 1<br>Line&nbsp;2</div></foreignObject></svg>';
      act(() => {
        root.render(
          <I18nProvider>
            <MermaidLightbox svg={htmlModeMermaidSvg} onClose={() => undefined} />
          </I18nProvider>,
        );
      });
      const dialog = document.body.querySelector<HTMLElement>('[data-mermaid-lightbox]')!;
      act(() => dialog.querySelector<HTMLButtonElement>('button[aria-label="Download"]')!.click());
      expect(blobs).toHaveLength(1);
      const xmlText = await blobs[0]!.text();
      const parsed = new DOMParser().parseFromString(xmlText, 'image/svg+xml');
      expect(parsed.querySelector('parsererror')).toBeNull();
      expect(xmlText).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(xmlText).not.toContain('&nbsp;');
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it('consolidates expand:true rich-answer diagrams into the single Mermaid lightbox trigger and preserves expand fallback when unrenderable', () => {
    const ops = JSON.stringify({
      version: 1,
      seq: 1,
      op: 'create',
      id: 'd1',
      kind: 'diagram',
      props: { text: 'flowchart TD\n  A --> B', expand: true },
    });
    act(() => {
      root.render(
        <I18nProvider>
          <RichAnswer source={ops} complete={true} stateKey="diag-expand" />
        </I18nProvider>,
      );
    });

    expect(container.querySelectorAll('.rich-answer-diagram-zoom')).toHaveLength(1);
    expect(container.querySelector('.rich-answer-expand')).toBeNull();

    vi.spyOn(mermaidDiagram, 'useMermaidSvg').mockReturnValue({ svg: null, busy: true });
    act(() => {
      root.render(
        <I18nProvider>
          <RichAnswer source={ops} complete={true} stateKey="diag-expand-loading" />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('.rich-answer-expand')).toBeNull();

    vi.spyOn(mermaidDiagram, 'useMermaidSvg').mockReturnValue({ svg: null, busy: false });
    act(() => {
      root.render(
        <I18nProvider>
          <RichAnswer source={ops} complete={true} stateKey="diag-expand-fallback" />
        </I18nProvider>,
      );
    });
    expect(container.querySelector('.rich-answer-diagram-zoom')).toBeNull();
    expect(container.querySelectorAll('.rich-answer-expand')).toHaveLength(1);
  });
});
