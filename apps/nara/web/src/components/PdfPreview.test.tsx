// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const pdfMock = vi.hoisted(() => {
  const getDocument = vi.fn();
  const textLayerRender = vi.fn(() => Promise.resolve());
  const textLayerCancel = vi.fn();
  class TextLayer {
    render = textLayerRender;
    cancel = textLayerCancel;
    constructor(_opts: unknown) {}
  }
  return {
    getDocument,
    textLayerRender,
    textLayerCancel,
    TextLayer,
    GlobalWorkerOptions: { workerSrc: '' },
    PasswordResponses: { NEED_PASSWORD: 1, INCORRECT_PASSWORD: 2 },
  };
});

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => pdfMock);
vi.mock('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url', () => ({ default: '/assets/pdf.worker.test.mjs' }));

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
import {
  PDF_PREVIEW_MAX_CANVAS_PIXELS,
  PDF_PREVIEW_MAX_DPR,
  PdfPreview,
  findFirstVisiblePdfPage,
  getPdfRenderPixelRatio,
  getPdfScale,
} from './PdfPreview';

function createMockPdf(
  numPages: number,
  options?: { userUnit?: number; failTextContent?: boolean; deferRender?: boolean },
) {
  const renderCalls: Array<{
    pageNumber: number;
    scale: number;
    canvas: HTMLCanvasElement | null;
    resolveRender: () => void;
  }> = [];
  const cleanupCalls: number[] = [];
  const destroy = vi.fn(() => Promise.resolve());
  const getPage = vi.fn(async (pageNumber: number) => ({
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: 600 * scale * (options?.userUnit ?? 1),
      height: 800 * scale * (options?.userUnit ?? 1),
      scale,
      userUnit: options?.userUnit ?? 1,
    })),
    render: vi.fn((params: { canvas: HTMLCanvasElement | null; viewport: { scale: number } }) => {
      let resolveRender = () => {};
      const promise = options?.deferRender
        ? new Promise<void>((resolve) => {
            resolveRender = resolve;
          })
        : Promise.resolve();
      renderCalls.push({ pageNumber, scale: params.viewport.scale, canvas: params.canvas, resolveRender });
      return {
        promise,
        cancel: vi.fn(),
      };
    }),
    getTextContent: vi.fn(async () => {
      if (options?.failTextContent) throw new Error('corrupt font map');
      return { items: [] };
    }),
    cleanup: vi.fn(() => {
      cleanupCalls.push(pageNumber);
    }),
  }));
  const doc = {
    numPages,
    getPage,
    loadingTask: { destroy },
  };
  return { doc, getPage, destroy, renderCalls, cleanupCalls };
}

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('PdfPreview pure sizing helpers', () => {
  it('computes fit-width, fit-page (including below 25% for wide pages on narrow screens), and clamped custom scales', () => {
    const page = { width: 600, height: 800 };
    expect(getPdfScale({ mode: 'width' }, { width: 632, height: 900 }, page)).toBeCloseTo(1);
    expect(getPdfScale({ mode: 'width' }, { width: 380, height: 700 }, page)).toBeCloseTo(364 / 600);
    expect(getPdfScale({ mode: 'width' }, { width: 380, height: 700 }, { width: 1920, height: 1080 })).toBeCloseTo(
      364 / 1920,
    );
    expect(getPdfScale({ mode: 'page' }, { width: 1000, height: 484 }, page)).toBeCloseTo(0.5);
    expect(getPdfScale({ mode: 'custom', scale: 10 }, { width: 800, height: 800 }, page)).toBe(5);
    expect(getPdfScale({ mode: 'custom', scale: 0.05 }, { width: 800, height: 800 }, page)).toBe(0.25);
  });

  it('caps render pixel ratio to DPR <= 2 and canvas pixel budget', () => {
    expect(getPdfRenderPixelRatio(500, 700, 3)).toBe(PDF_PREVIEW_MAX_DPR);
    const ratio = getPdfRenderPixelRatio(2500, 3500, 2);
    expect(Math.floor(2500 * ratio) * Math.floor(3500 * ratio)).toBeLessThanOrEqual(
      PDF_PREVIEW_MAX_CANVAS_PIXELS,
    );
  });

  it('locates the first visible PDF page via binary search across edge cases', () => {
    const makePage = (pageNum: number | null, bottom: number, onRead?: () => void) => {
      const el = document.createElement('div');
      if (pageNum !== null) el.dataset.pdfPage = String(pageNum);
      vi.spyOn(el, 'getBoundingClientRect').mockImplementation(() => {
        onRead?.();
        return new DOMRect(0, bottom - 100, 600, 100);
      });
      return el;
    };

    expect(findFirstVisiblePdfPage([], 100)).toBeNull();
    expect(findFirstVisiblePdfPage([makePage(1, 124)], 100)).toBeNull();
    expect(findFirstVisiblePdfPage([makePage(1, 125)], 100)?.dataset.pdfPage).toBe('1');

    const three = [makePage(1, 124), makePage(2, 224), makePage(3, 324)];
    expect(findFirstVisiblePdfPage(three, 100)?.dataset.pdfPage).toBe('2');
    expect(findFirstVisiblePdfPage(three, 0)?.dataset.pdfPage).toBe('1');
    expect(findFirstVisiblePdfPage(three, 200)?.dataset.pdfPage).toBe('3');
    expect(findFirstVisiblePdfPage(three, 300)).toBeNull();
    expect(findFirstVisiblePdfPage(three, 100, 0)).toBeNull();

    const nonPage = makePage(null, 500);
    expect(findFirstVisiblePdfPage([makePage(1, 100), nonPage], 100)).toBeNull();

    let reads = 0;
    const sixtyThree = Array.from({ length: 63 }, (_, index) =>
      makePage(index + 1, (index + 1) * 100, () => {
        reads += 1;
      }),
    );
    let trailingRead = false;
    const trailing = makePage(null, 7000, () => {
      trailingRead = true;
    });
    const combined = [...sixtyThree, trailing];
    expect(findFirstVisiblePdfPage(combined, 6080, 63)?.dataset.pdfPage).toBe('62');
    expect(reads).toBeLessThanOrEqual(6);
    expect(trailingRead).toBe(false);
  });
});

describe('PdfPreview component', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    localStorage.setItem('nara_locale', 'en');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    pdfMock.getDocument.mockReset();
    pdfMock.textLayerRender.mockClear();
    pdfMock.textLayerCancel.mockClear();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders visible pages lazily with CSP-safe options, cleans up offscreen pages, ignores hidden-tab observer reports, and supports zoom/fit controls', async () => {
    let reportIntersection!: (entries: Partial<IntersectionObserverEntry>[]) => void;
    const observed: Element[] = [];
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: IntersectionObserverEntry[]) => void) {
          reportIntersection = (entries) => callback(entries as IntersectionObserverEntry[]);
        }
        observe(el: Element) {
          observed.push(el);
        }
        disconnect() {}
      },
    );

    const { doc, renderCalls, cleanupCalls, destroy } = createMockPdf(3, { userUnit: 2, deferRender: true });
    pdfMock.getDocument.mockReturnValue({
      promise: Promise.resolve(doc),
      destroy,
      onPassword: null,
    });

    const onPageCount = vi.fn();
    const blob = new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF')], { type: 'application/pdf' });

    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-1" fileName="report.pdf" onPageCount={onPageCount} />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(pdfMock.getDocument).toHaveBeenCalledTimes(1);
    const initArgs = pdfMock.getDocument.mock.calls[0]![0] as Record<string, unknown>;
    expect(initArgs.data).toBeInstanceOf(Uint8Array);
    expect(initArgs.enableXfa).toBe(false);
    expect(initArgs.cMapPacked).toBe(true);
    expect(String(initArgs.cMapUrl)).toMatch(/\/cmaps\/$/);
    expect(String(initArgs.standardFontDataUrl)).toMatch(/\/standard_fonts\/$/);
    expect(String(initArgs.iccUrl)).toMatch(/\/iccs\/$/);
    expect(String(initArgs.wasmUrl)).toMatch(/\/wasm\/$/);

    expect(onPageCount).toHaveBeenCalledWith(3);
    expect(observed).toHaveLength(3);
    expect(container.querySelector('.nara-pdf-page-total')?.textContent).toBe('/ 3');

    const inView = { height: 800 } as DOMRectReadOnly;
    act(() => {
      reportIntersection([{ target: observed[0]!, isIntersecting: true, rootBounds: inView }]);
    });
    await flushMicrotasks();
    expect(observed[0]!.classList.contains('is-rendering')).toBe(true);

    act(() => {
      renderCalls[0]!.resolveRender();
    });
    await flushMicrotasks();
    expect(renderCalls.map((call) => call.pageNumber)).toEqual([1]);
    expect(pdfMock.textLayerRender).toHaveBeenCalledTimes(1);
    expect(observed[0]!.classList.contains('is-rendering')).toBe(false);
    expect(observed[0]!.getAttribute('data-pdf-page-placeholder')).toBeNull();

    const textLayer = observed[0]!.querySelector<HTMLElement>('.nara-pdf-text-layer')!;
    expect(Number(textLayer.style.getPropertyValue('--user-unit'))).toBe(2);
    expect(Number(textLayer.style.getPropertyValue('--total-scale-factor'))).toBeCloseTo(
      Number(textLayer.style.getPropertyValue('--scale-factor')) * 2,
    );

    act(() => {
      reportIntersection([{ target: observed[0]!, isIntersecting: false, rootBounds: null }]);
    });
    await flushMicrotasks();
    expect(observed[0]!.getAttribute('data-pdf-page-placeholder')).toBeNull();

    const cleanupsBeforeScrollOff = cleanupCalls.length;
    act(() => {
      reportIntersection([{ target: observed[0]!, isIntersecting: false, rootBounds: inView }]);
    });
    await flushMicrotasks();
    expect(cleanupCalls.length).toBeGreaterThan(cleanupsBeforeScrollOff);
    expect(observed[0]!.getAttribute('data-pdf-page-placeholder')).toBe('true');

    const fitBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Fit page"]')!;
    act(() => fitBtn.click());
    expect(container.querySelector('button[aria-label="Fit width"]')).not.toBeNull();
    const zoomInBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    act(() => zoomInBtn.click());
    await flushMicrotasks();
  });

  it('does not enlarge a wide page fitted below 25% when zooming out via wheel gesture', async () => {
    const destroy = vi.fn(() => Promise.resolve());
    const wideDoc = {
      numPages: 1,
      loadingTask: { destroy },
      getPage: vi.fn(async () => ({
        getViewport: vi.fn(({ scale }: { scale: number }) => ({
          width: 1920 * scale,
          height: 1080 * scale,
          scale,
          userUnit: 1,
        })),
        render: vi.fn(() => ({ promise: Promise.resolve(), cancel: vi.fn() })),
        getTextContent: vi.fn(async () => ({ items: [] })),
        cleanup: vi.fn(),
      })),
    };
    pdfMock.getDocument.mockReturnValue({ promise: Promise.resolve(wideDoc), destroy, onPassword: null });

    const blob = new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF')], { type: 'application/pdf' });
    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-wide" fileName="poster.pdf" />
        </I18nProvider>,
      );
    });
    const scroller = container.querySelector<HTMLElement>('.nara-pdf-scroller')!;
    Object.defineProperty(scroller, 'clientWidth', { value: 380, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 700, configurable: true });
    await flushMicrotasks();

    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-wide" fileName="poster.pdf" active={false} />
        </I18nProvider>,
      );
    });
    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-wide" fileName="poster.pdf" active={true} />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const pctBefore = container.querySelector('.nara-pdf-zoom-pct')?.textContent;
    expect(pctBefore).toBe('19%');

    act(() => {
      scroller.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, ctrlKey: true, cancelable: true }));
    });
    await flushMicrotasks();
    expect(container.querySelector('.nara-pdf-zoom-pct')?.textContent).toBe('19%');
  });

  it('keeps rendered canvas intact when optional text layer extraction fails', async () => {
    const { doc, destroy } = createMockPdf(1, { failTextContent: true });
    pdfMock.getDocument.mockReturnValue({
      promise: Promise.resolve(doc),
      destroy,
      onPassword: null,
    });

    const blob = new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF')], { type: 'application/pdf' });
    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-text-err" fileName="scanned.pdf" />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const pageEl = container.querySelector<HTMLElement>('[data-pdf-page="1"]')!;
    expect(pageEl).not.toBeNull();
    expect(pageEl.getAttribute('data-pdf-page-placeholder')).toBeNull();
    expect(destroy).not.toHaveBeenCalled();
    expect(container.querySelector('.nara-pdf-page-total')?.textContent).toBe('/ 1');
  });

  it('handles password prompts (including wrong password) and unlocks cleanly', async () => {
    const { doc, destroy } = createMockPdf(2);
    let resolveDoc!: (value: typeof doc) => void;
    const task: {
      promise: Promise<typeof doc>;
      destroy: typeof destroy;
      onPassword: ((update: (pw: string) => void, reason: number) => void) | null;
    } = {
      promise: new Promise((resolve) => {
        resolveDoc = resolve;
      }),
      destroy,
      onPassword: null,
    };
    pdfMock.getDocument.mockReturnValue(task);

    const blob = new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF')], { type: 'application/pdf' });
    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-pw" fileName="locked.pdf" />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const submitted: string[] = [];
    const reply = (pw: string) => {
      submitted.push(pw);
      if (pw === 'bad') {
        task.onPassword?.(reply, pdfMock.PasswordResponses.INCORRECT_PASSWORD);
      } else {
        resolveDoc(doc);
      }
    };
    act(() => {
      task.onPassword?.(reply, pdfMock.PasswordResponses.NEED_PASSWORD);
    });
    expect(container.querySelector('.nara-pdf-password')).not.toBeNull();
    expect(container.querySelector('.nara-pdf-password-error')).toBeNull();

    const submitPassword = async (value: string) => {
      const input = container.querySelector<HTMLInputElement>('input[type="password"]')!;
      const form = container.querySelector<HTMLFormElement>('form.nara-pdf-password')!;
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    };

    await submitPassword('bad');
    expect(container.querySelector('.nara-pdf-password-error')?.textContent).toBe('Incorrect password, try again');

    await submitPassword('secret');
    await flushMicrotasks();
    expect(submitted).toEqual(['bad', 'secret']);
    expect(container.querySelector('.nara-pdf-password')).toBeNull();
    expect(container.querySelector('.nara-pdf-page-total')?.textContent).toBe('/ 2');
  });

  it('recovers from parse failures on Retry using a fresh byte copy from Blob', async () => {
    const { doc, destroy } = createMockPdf(1);
    const seenByteLengths: number[] = [];
    pdfMock.getDocument
      .mockImplementationOnce((opts: { data: Uint8Array }) => {
        seenByteLengths.push(opts.data.byteLength);
        return { promise: Promise.reject(new Error('corrupt')), destroy, onPassword: null };
      })
      .mockImplementationOnce((opts: { data: Uint8Array }) => {
        seenByteLengths.push(opts.data.byteLength);
        return { promise: Promise.resolve(doc), destroy, onPassword: null };
      });

    const onDownload = vi.fn();
    const raw = new TextEncoder().encode('%PDF-1.4\n%%EOF');
    const blob = new Blob([raw], { type: 'application/pdf' });

    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview
            blob={blob}
            fingerprint="fp-err"
            fileName="broken.pdf"
            onDownload={onDownload}
            downloadLabel="Download broken.pdf"
          />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('.nara-file-preview-status')?.textContent).toContain("Couldn't open this file");
    expect(destroy).toHaveBeenCalledTimes(1);
    const dlBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Download broken.pdf"]')!;
    act(() => dlBtn.click());
    expect(onDownload).toHaveBeenCalledTimes(1);

    const retryBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Retry'),
    )!;
    await act(async () => retryBtn.click());
    await flushMicrotasks();

    expect(seenByteLengths).toEqual([raw.byteLength, raw.byteLength]);
    expect(container.querySelector('.nara-pdf-page-total')?.textContent).toBe('/ 1');
  });

  it('tracks scrolled pages in O(log N) without querySelectorAll and ignores trailing non-page children', async () => {
    const { doc, destroy } = createMockPdf(63);
    pdfMock.getDocument.mockReturnValue({
      promise: Promise.resolve(doc),
      destroy,
      onPassword: null,
    });
    const blob = new Blob([new TextEncoder().encode('%PDF-1.4\n%%EOF')], { type: 'application/pdf' });
    await act(async () => {
      root.render(
        <I18nProvider>
          <PdfPreview blob={blob} fingerprint="fp-63" fileName="long.pdf" />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const scroller = container.querySelector<HTMLElement>('.nara-pdf-scroller')!;
    const host = container.querySelector<HTMLElement>('.nara-pdf-pages')!;
    const pageEls = [...host.querySelectorAll<HTMLElement>('[data-pdf-page]')];
    expect(pageEls).toHaveLength(63);

    const trailing = document.createElement('div');
    host.append(trailing);
    const trailingRect = vi.spyOn(trailing, 'getBoundingClientRect');

    Object.defineProperties(scroller, {
      scrollHeight: { value: 6400, configurable: true },
      clientHeight: { value: 40, configurable: true },
    });
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 40));

    let reads = 0;
    pageEls.forEach((node, index) => {
      vi.spyOn(node, 'getBoundingClientRect').mockImplementation(() => {
        reads += 1;
        return new DOMRect(0, 24 + index * 100 - scroller.scrollTop, 600, 92);
      });
    });

    const querySpy = vi.spyOn(host, 'querySelectorAll');
    const pageInput = container.querySelector<HTMLInputElement>('.nara-pdf-page-input')!;

    act(() => {
      scroller.scrollTop = 6110;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(pageInput.value).toBe('62');
    expect(reads).toBeLessThanOrEqual(6);
    expect(querySpy).not.toHaveBeenCalled();
    expect(trailingRect).not.toHaveBeenCalled();

    reads = 0;
    act(() => {
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
    });
    expect(pageInput.value).toBe('1');
    expect(reads).toBeLessThanOrEqual(6);

    reads = 0;
    const zoomInBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Zoom in"]')!;
    act(() => {
      zoomInBtn.click();
    });
    expect(reads).toBeLessThanOrEqual(8);
    expect(querySpy).not.toHaveBeenCalled();
    expect(trailingRect).not.toHaveBeenCalled();
  });
});
