// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RichNode } from '@cindy/maker-shared/rich-answer';

vi.hoisted(() => {
  const store = new Map<string, string>();
  const storage: Storage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, String(value)),
    removeItem: (key: string) => void store.delete(key),
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
});

import { I18nProvider } from '../i18n';
import { clearRichAnswerViewState } from '../richAnswerHost';
import { readSelectionContent } from '../selectionContent';
import { loadSvgTools } from '../svgDiagram';
import { AssistantBody, preloadRichAnswer } from './AssistantBody';
import { MarkdownProse, QuestionMarkdown, UserMessageMarkdown } from './MarkdownProse';
import { SVG_LIGHT_CANVAS } from './MarkdownSvgBlock';
import { RichVectorSvg } from './RichVectorSvg';
import { useModalFocusScope } from './useModalFocusScope';

const FLOWCHART = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 60">
  <title>Two steps</title>
  <rect x="5" y="5" width="80" height="50" fill="#E3F2FD" stroke="#1976D2"/>
  <text x="45" y="35" text-anchor="middle">A</text>
  <line x1="85" y1="30" x2="115" y2="30" stroke="#333"/>
  <rect x="115" y="5" width="80" height="50" fill="none" stroke="#333"/>
</svg>`;

const HOSTILE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><script>alert(2)</script><rect width="5" height="5"/></svg>`;
const LOSSY = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="5" height="5" filter="url(#f)"/></svg>`;
const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 3 L21 21"/></svg>`;
const SCHEMED = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><style>rect { fill: #111111 } @media (prefers-color-scheme: dark) { rect { fill: #eeeeee } }</style><rect width="5" height="5"/></svg>`;

const drawing = (root: ParentNode) => root.querySelector('svg[data-chat-rich-svg]');
const canvasOf = (root: ParentNode) => root.querySelector<HTMLElement>('[data-svg-canvas]');
const byAriaLabel = (root: ParentNode, label: string) =>
  root.querySelector<HTMLElement>(`[aria-label="${label}"]`);

async function flush(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
}

function renderWithI18n(root: Root, element: React.ReactNode): Promise<void> {
  return act(async () => {
    root.render(<I18nProvider initialLocale="en">{element}</I18nProvider>);
  });
}

describe('Markdown SVG preview and RichVectorSvg', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.clear();
    clearRichAnswerViewState();
    document.documentElement.removeAttribute('data-theme');
    if (typeof globalThis.ResizeObserver === 'undefined') {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
    }
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.documentElement.removeAttribute('data-theme');
    vi.restoreAllMocks();
  });

  it('keeps an oversized closed svg fence as raw source without rendering a drawing', async () => {
    const oversized = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><desc>${'a'.repeat(132_000)}</desc><rect width="5" height="5"/></svg>`;
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${oversized}\n\`\`\``} />);
    await flush();
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain("Can't show as image");
    expect(byAriaLabel(container, 'View source')).toBeNull();
    expect(byAriaLabel(container, 'View image')).toBeNull();
  });

  it('draws a closed svg fence using RichVectorSvg and strips hostile markup', async () => {
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${FLOWCHART}\n\`\`\``} />);
    await loadSvgTools();
    await flush();

    const svg = drawing(container);
    expect(svg).not.toBeNull();
    expect(svg?.getAttribute('viewBox')).toBe('0 0 200 60');
    expect(svg?.getAttribute('aria-label')).toBe('Two steps');
    expect(container.querySelector('[data-chat-svg-drawing]')?.getAttribute('aria-label')).toBe(
      'Two steps · View original',
    );
    const firstRect = svg?.querySelector('rect') as SVGElement;
    expect(firstRect.style.fill).toBe('rgb(227, 242, 253)');
    expect(firstRect.style.stroke).toBe('rgb(25, 118, 210)');

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${HOSTILE}\n\`\`\``} />);
    await flush();
    expect(drawing(container)).not.toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('[onload]')).toBeNull();
    expect(drawing(container)?.outerHTML).not.toContain('alert');
  });

  it('keeps unclosed fences as source until closed across streaming and nested containers', async () => {
    await loadSvgTools();
    const reply = (closed: boolean) => `Intro\n\n\`\`\`svg\n${FLOWCHART}\n${closed ? '```\n' : ''}`;

    await renderWithI18n(root, <MarkdownProse text={reply(false)} streaming />);
    expect(drawing(container)).toBeNull();
    expect(container.querySelector('code.language-svg')?.textContent).toContain('<rect');
    expect(byAriaLabel(container, 'View original')).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={reply(false)} streaming={false} />);
    expect(drawing(container)).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={reply(true)} streaming />);
    await flush();
    expect(drawing(container)).not.toBeNull();

    const quotedOpen = `> \`\`\`svg\n${FLOWCHART.split('\n')
      .map((line) => `> ${line}`)
      .join('\n')}`;
    await renderWithI18n(root, <MarkdownProse text={`${quotedOpen}\n\nafter`} />);
    expect(drawing(container)).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={`${quotedOpen}\n> \`\`\``} />);
    await flush();
    expect(drawing(container)).not.toBeNull();

    const listOpen = `1. Step\n   \`\`\`svg\n${FLOWCHART.split('\n')
      .map((line) => `   ${line}`)
      .join('\n')}`;
    await renderWithI18n(root, <MarkdownProse text={listOpen} />);
    expect(drawing(container)).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`\`svg\n${FLOWCHART}\n\`\`\``} />);
    expect(drawing(container)).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${FLOWCHART}\n    \`\`\``} />);
    expect(drawing(container)).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={`~~~svg\n${FLOWCHART}\n~~~`} />);
    await flush();
    expect(drawing(container)).not.toBeNull();

    await renderWithI18n(root, <MarkdownProse text={`${quotedOpen}\n\n\`\`\`svg\n${FLOWCHART}\n\`\`\``} />);
    await flush();
    expect(container.querySelectorAll('svg[data-chat-rich-svg]')).toHaveLength(1);
    expect(container.querySelectorAll('code.language-svg')).toHaveLength(1);
  });

  it('keeps malformed svg fences as source with an unsupported note', async () => {
    await loadSvgTools();
    await renderWithI18n(root, <MarkdownProse text={'```svg\n<svg></svg>\n```'} />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain("Can't show as image");
    expect(byAriaLabel(container, 'View source')).toBeNull();
    expect(byAriaLabel(container, 'View original')).not.toBeNull();

    await renderWithI18n(root, <MarkdownProse text={'```svg\nnot an svg at all\n```'} />);
    expect(drawing(container)).toBeNull();
    expect(container.textContent).toContain("Can't show as image");
    expect(byAriaLabel(container, 'View original')).toBeNull();
  });

  it('leaves closed svg fences as raw source inside user and question markdown', async () => {
    await loadSvgTools();
    const md = `\`\`\`svg\n${FLOWCHART}\n\`\`\``;
    await renderWithI18n(root, <UserMessageMarkdown text={md} />);
    expect(container.querySelector('[data-chat-svg-block]')).toBeNull();
    expect(drawing(container)).toBeNull();

    await renderWithI18n(root, <QuestionMarkdown text={md} />);
    expect(container.querySelector('[data-chat-svg-block]')).toBeNull();
    expect(drawing(container)).toBeNull();
  });

  it('toggles between image and source views and copies raw svg text', async () => {
    await loadSvgTools();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${FLOWCHART}\n\`\`\``} />);
    expect(drawing(container)).not.toBeNull();

    await act(async () => {
      byAriaLabel(container, 'View source')?.click();
    });
    expect(drawing(container)).toBeNull();
    expect(container.querySelector('code.language-svg')?.textContent).toBe(FLOWCHART);

    await act(async () => {
      byAriaLabel(container, 'View image')?.click();
    });
    expect(drawing(container)).not.toBeNull();

    await act(async () => {
      byAriaLabel(container, 'Copy')?.click();
    });
    expect(writeText).toHaveBeenCalledWith(FLOWCHART);
    expect(byAriaLabel(container, 'Copied')).not.toBeNull();
  });

  it('wraps only non-themed svgs in a light canvas in dark mode', async () => {
    await loadSvgTools();
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${FLOWCHART}\n\`\`\``} />);
    expect(canvasOf(container)).toBeNull();

    document.documentElement.setAttribute('data-theme', 'dark');
    await flush();
    const canvas = canvasOf(container);
    expect(canvas?.getAttribute('data-svg-canvas')).toBe('light');
    expect(canvas?.style.backgroundColor).toBe('rgb(253, 253, 248)');
    expect(SVG_LIGHT_CANVAS).toBe('#fdfdf8');

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${ICON}\n\`\`\``} />);
    expect(canvasOf(container)).toBeNull();
    expect(drawing(container)?.querySelector('path')?.getAttribute('style')).toContain('var(--nara-fg)');

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${SCHEMED}\n\`\`\``} />);
    expect(canvasOf(container)).toBeNull();
    expect((drawing(container)?.querySelector('rect') as SVGElement).style.fill).toBe('rgb(238, 238, 238)');
  });

  it('opens a scriptless data-url lightbox with backdrop, zoom, download, Escape, and backdrop dismiss', async () => {
    await loadSvgTools();
    const createObjectURL = vi.fn(() => 'blob:mock-svg');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${HOSTILE}\n\`\`\``} />);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });

    const viewer = document.querySelector<HTMLElement>('[data-svg-original-lightbox]');
    expect(viewer).not.toBeNull();
    const stage = viewer!.querySelector<HTMLElement>('[data-svg-original-stage]')!;
    const img = stage.querySelector('img')!;
    expect(img.getAttribute('src')?.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(img.getAttribute('src')!.split(',').slice(1).join(','))).toBe(HOSTILE);
    expect(stage.querySelector('svg')).toBeNull();
    expect(stage.querySelector('script')).toBeNull();
    expect(viewer!.textContent).toContain('10 × 10');

    await act(async () => {
      viewer!.querySelector<HTMLElement>('[data-backdrop-choice="dark"]')?.click();
    });
    expect(stage.getAttribute('data-backdrop')).toBe('dark');

    await act(async () => {
      viewer!.querySelector<HTMLElement>('[data-backdrop-choice="checker"]')?.click();
    });
    expect(stage.getAttribute('data-backdrop')).toBe('checker');

    await act(async () => {
      byAriaLabel(viewer!, 'Zoom in')?.click();
    });
    expect(viewer!.textContent).toContain('120%');

    await act(async () => {
      byAriaLabel(viewer!, '1:1')?.click();
    });
    expect(viewer!.textContent).toContain('100%');

    await act(async () => {
      byAriaLabel(viewer!, 'Download')?.click();
    });
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-svg-original-lightbox]')).toBeNull();

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${LOSSY}\n\`\`\``} />);
    const lossyBtn = container.querySelector<HTMLButtonElement>('.nara-svg-note.is-action');
    expect(lossyBtn).not.toBeNull();
    await act(async () => {
      lossyBtn?.click();
    });
    const reopened = document.querySelector<HTMLElement>('[data-svg-original-lightbox]');
    expect(reopened).not.toBeNull();
    await act(async () => {
      reopened?.click();
    });
    expect(document.querySelector('[data-svg-original-lightbox]')).toBeNull();
  });

  it('disables svg fence preview inside RichAnswer and restricts rich svg nodes to palette tokens', async () => {
    await Promise.all([preloadRichAnswer(), loadSvgTools()]);
    const cindyUi = (...ops: object[]) =>
      `\`\`\`cindy-ui\n${ops
        .map((op, index) => JSON.stringify({ ...(index === 0 ? { version: 1 } : {}), seq: index + 1, ...op }))
        .join('\n')}\n\`\`\``;
    const content = [
      `\`\`\`svg\n${FLOWCHART}\n\`\`\``,
      '',
      cindyUi(
        { op: 'create', id: 'root', kind: 'stack', children: ['c', 'v'] },
        { op: 'create', id: 'c', kind: 'code', props: { language: 'svg', text: FLOWCHART } },
        {
          op: 'create',
          id: 'v',
          kind: 'svg',
          props: {
            viewBox: '0 0 100 60',
            alt: 'bars',
            shapes: [
              { type: 'rect', x: 10, y: 30, width: 15, height: 25, fill: 'success' },
              { type: 'rect', x: 40, y: 10, width: 15, height: 45, fill: '#ff0000', stroke: 'primary' },
            ],
          },
        },
      ),
    ].join('\n');

    await renderWithI18n(root, <AssistantBody text={content} streaming={false} messageKey="m-svg" />);
    await flush();

    expect(container.querySelectorAll('[data-chat-svg-block]')).toHaveLength(1);
    const richCode = container.querySelector('.rich-answer pre code.language-svg');
    expect(richCode?.textContent).toBe(FLOWCHART);
    const richSvg = container.querySelector('.rich-answer svg[data-chat-rich-svg]');
    expect(richSvg?.getAttribute('aria-label')).toBe('bars');
    const [first, second] = Array.from(richSvg?.querySelectorAll('rect') ?? []);
    expect(first?.getAttribute('style')).toBe('fill: var(--nara-green);');
    expect(second?.getAttribute('style')).toBe('stroke: var(--nara-fg);');
  });

  it('supports rawColors and colored tspan runs in RichVectorSvg only when rawColors is enabled', async () => {
    const node: RichNode = {
      id: 'vec',
      kind: 'svg',
      props: {
        viewBox: '0 0 100 24',
        shapes: [
          { type: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#3F51B5' },
          {
            type: 'text',
            x: 12,
            y: 16,
            text: 'North South',
            runs: [
              { text: 'North ', fill: '#3F51B5' },
              { text: 'South', fill: '#9C27B0' },
            ],
          },
        ],
      },
      children: [],
    };

    await renderWithI18n(root, <RichVectorSvg node={node} label="legend" rawColors />);
    expect((drawing(container)?.querySelector('rect') as SVGElement).style.fill).toBe('rgb(63, 81, 181)');
    const spans = Array.from(drawing(container)?.querySelectorAll('text tspan') ?? []) as SVGElement[];
    expect(spans.map((span) => [span.textContent, span.style.fill])).toEqual([
      ['North ', 'rgb(63, 81, 181)'],
      ['South', 'rgb(156, 39, 176)'],
    ]);

    await renderWithI18n(root, <RichVectorSvg node={node} label="legend" />);
    expect((drawing(container)?.querySelector('rect') as SVGElement).style.fill).toBe('');
    expect(drawing(container)?.querySelectorAll('text tspan')).toHaveLength(0);
    expect(drawing(container)?.querySelector('text')?.textContent).toBe('North South');
  });

  it('serializes text selection across a rendered svg drawing as a fenced svg code block', async () => {
    await loadSvgTools();
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${LOSSY}\n\`\`\``} />);
    const drawnEl = container.querySelector('[data-chat-svg-drawing]')!;
    const range = document.createRange();
    range.selectNodeContents(drawnEl);
    const selected = readSelectionContent(range, container);
    expect(selected.markdown).toBe(`\`\`\`svg\n${LOSSY}\n\`\`\``);
  });

  it('downloads normalized standalone svg with xmlns while keeping Copy byte-for-byte', async () => {
    await loadSvgTools();
    const bare = '<svg viewBox="0 0 12 12"><rect width="6" height="6"/></svg>';
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    let capturedBlob: Blob | null = null;
    Object.defineProperty(URL, 'createObjectURL', {
      value: vi.fn((blob: Blob) => {
        capturedBlob = blob;
        return 'blob:standalone-svg';
      }),
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${bare}\n\`\`\``} />);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });
    const viewer = document.querySelector<HTMLElement>('[data-svg-original-lightbox]')!;
    await act(async () => {
      byAriaLabel(viewer, 'Copy')?.click();
      byAriaLabel(viewer, 'Download')?.click();
    });
    expect(writeText).toHaveBeenCalledWith(bare);
    expect(capturedBlob).not.toBeNull();
    expect(await capturedBlob!.text()).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 12"><rect width="6" height="6"/></svg>',
    );
  });

  it('keeps Escape and Tab confined to the topmost lightbox when opened inside another modal', async () => {
    await loadSvgTools();
    const onParentClose = vi.fn();

    function ParentModal() {
      const ref = React.useRef<HTMLDivElement | null>(null);
      useModalFocusScope(ref, onParentClose, undefined, { containFocus: true });
      return (
        <div ref={ref} role="dialog" tabIndex={-1}>
          <button type="button">Parent control</button>
          <MarkdownProse text={`\`\`\`svg\n${FLOWCHART}\n\`\`\``} />
        </div>
      );
    }

    await renderWithI18n(root, <ParentModal />);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });
    const viewer = document.querySelector<HTMLElement>('[data-svg-original-lightbox]')!;
    expect(viewer.contains(document.activeElement)).toBe(true);

    const copyBtn = byAriaLabel(viewer, 'Copy')!;
    await act(async () => {
      copyBtn.focus();
    });
    expect(document.activeElement).toBe(copyBtn);

    const zoomInBtn = byAriaLabel(viewer, 'Zoom in')!;
    await act(async () => {
      zoomInBtn.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(copyBtn);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.querySelector('[data-svg-original-lightbox]')).toBeNull();
    expect(onParentClose).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onParentClose).toHaveBeenCalledTimes(1);
  });

  it('dismisses the lightbox when its pane becomes hidden', async () => {
    await loadSvgTools();
    const md = `\`\`\`svg\n${FLOWCHART}\n\`\`\``;
    await renderWithI18n(
      root,
      <MarkdownProse text={md} mediaContext={{ executorId: 'dev-1', executorOnline: true, visible: true }} />,
    );
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });
    expect(document.querySelector('[data-svg-original-lightbox]')).not.toBeNull();

    await renderWithI18n(
      root,
      <MarkdownProse text={md} mediaContext={{ executorId: 'dev-1', executorOnline: true, visible: false }} />,
    );
    expect(document.querySelector('[data-svg-original-lightbox]')).toBeNull();
  });

  it('shows the unsupported fallback in the lightbox when svg source contains an unpaired surrogate', async () => {
    await loadSvgTools();
    const malformed = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><desc>\uD800</desc><rect width="5" height="5"/></svg>';
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${malformed}\n\`\`\``} />);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });
    const viewer = document.querySelector<HTMLElement>('[data-svg-original-lightbox]');
    expect(viewer).not.toBeNull();
    expect(viewer?.textContent).toContain("Can't show as image");
    expect((byAriaLabel(viewer!, 'Download') as HTMLButtonElement).disabled).toBe(true);
  });

  it('preserves explicit svg width and height aspect ratio on the inline preview', async () => {
    await loadSvgTools();
    const wide = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="100" viewBox="0 0 100 100"><rect width="100" height="100"/></svg>';
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${wide}\n\`\`\``} />);
    expect((drawing(container) as SVGElement).style.aspectRatio).toBe('400 / 100');
  });

  it('focuses the lightbox stage and pans with arrow keys and Shift without blocking Escape', async () => {
    await loadSvgTools();
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${FLOWCHART}\n\`\`\``} />);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });
    const viewer = document.querySelector<HTMLElement>('[data-svg-original-lightbox]')!;
    const stage = viewer.querySelector<HTMLElement>('[data-svg-original-stage]')!;
    const img = stage.querySelector('img')!;
    expect(stage.getAttribute('tabindex')).toBe('0');
    expect(stage.getAttribute('role')).toBe('region');
    expect(stage.getAttribute('aria-label')).toBe('Two steps');

    await act(async () => {
      byAriaLabel(viewer, '1:1')?.click();
      stage.focus();
    });
    expect(document.activeElement).toBe(stage);

    const dispatchKey = (key: string, init: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
      stage.dispatchEvent(event);
      return event;
    };

    let event!: KeyboardEvent;
    await act(async () => {
      event = dispatchKey('ArrowRight');
    });
    expect(event.defaultPrevented).toBe(true);
    expect(img.style.transform).toBe('translate(-48px, 0px) scale(1)');

    await act(async () => {
      event = dispatchKey('ArrowDown', { shiftKey: true });
    });
    expect(event.defaultPrevented).toBe(true);
    expect(img.style.transform).toBe('translate(-48px, -160px) scale(1)');

    await act(async () => {
      dispatchKey('ArrowLeft');
      dispatchKey('ArrowUp');
    });
    expect(img.style.transform).toBe('translate(0px, -112px) scale(1)');

    await act(async () => {
      event = dispatchKey('ArrowRight', { ctrlKey: true });
    });
    expect(event.defaultPrevented).toBe(false);
    expect(img.style.transform).toBe('translate(0px, -112px) scale(1)');

    await act(async () => {
      dispatchKey('Escape');
    });
    expect(document.querySelector('[data-svg-original-lightbox]')).toBeNull();

    const malformed = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><desc>\uD800</desc><rect width="5" height="5"/></svg>';
    await renderWithI18n(root, <MarkdownProse text={`\`\`\`svg\n${malformed}\n\`\`\``} />);
    await act(async () => {
      container.querySelector<HTMLElement>('[data-chat-svg-drawing]')?.click();
    });
    expect(document.querySelector('[data-svg-original-stage]')?.getAttribute('tabindex')).toBeNull();
  });
});
