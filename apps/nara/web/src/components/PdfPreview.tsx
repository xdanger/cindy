import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  Lock,
  Maximize,
  Minus,
  MoveHorizontal,
  Plus,
  RotateCw,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { FileGlyph } from './FileGlyph';
import { Spinner } from './Spinner';

if (pdfjs.GlobalWorkerOptions) {
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
}

export const PDF_PREVIEW_MAX_DPR = 2;
export const PDF_PREVIEW_MAX_CANVAS_PIXELS = 4_000_000;
export const PDF_MIN_SCALE = 0.25;
export const PDF_FIT_MIN_SCALE = 0.05;
export const PDF_MAX_SCALE = 5;

const PDF_DEFAULT_PAGE_SIZE = { width: 612, height: 792 };
const PDF_PAGE_ROOT_MARGIN = '400px 0px';
const PDF_SCROLL_EDGE_INSET_PX = 24;

export type PdfZoom = { mode: 'width' | 'page' } | { mode: 'custom'; scale: number };
export type PdfDimensions = { width: number; height: number };

export interface PdfPreviewProps {
  blob: Blob;
  fingerprint: string;
  fileName: string;
  active?: boolean;
  onPageCount?: (count: number | null) => void;
  onDownload?: () => void;
  downloadDisabled?: boolean;
  downloadLabel?: string;
  downloadStatus?: 'idle' | 'downloading' | 'done' | 'error';
}

type DocState = 'loading' | 'ready' | 'error';
type PageRenderState = 'idle' | 'rendering' | 'rendered';

type ActiveRenderTask = {
  cancel: () => void;
  promise: Promise<unknown>;
};

function clampScale(scale: number, min = PDF_MIN_SCALE): number {
  return Math.min(PDF_MAX_SCALE, Math.max(min, scale));
}

export function getPdfScale(zoom: PdfZoom, container: PdfDimensions, page: PdfDimensions): number {
  if (zoom.mode === 'custom') return clampScale(zoom.scale, PDF_MIN_SCALE);
  const horizontalPad = container.width <= 480 ? 16 : 32;
  const widthScale = Math.max(1, container.width - horizontalPad) / Math.max(1, page.width);
  if (zoom.mode === 'width') return clampScale(widthScale, PDF_FIT_MIN_SCALE);
  const heightScale = Math.max(1, container.height - 84) / Math.max(1, page.height);
  return clampScale(Math.min(widthScale, heightScale), PDF_FIT_MIN_SCALE);
}

export function getPdfRenderPixelRatio(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): number {
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const dpr = Math.min(safeDpr, PDF_PREVIEW_MAX_DPR);
  const width = Math.max(1, cssWidth);
  const height = Math.max(1, cssHeight);
  const areaRatio = Math.sqrt(PDF_PREVIEW_MAX_CANVAS_PIXELS) / Math.sqrt(width) / Math.sqrt(height);
  const sideRatio = PDF_PREVIEW_MAX_CANVAS_PIXELS / Math.max(width, height);
  return Math.min(dpr, areaRatio, sideRatio);
}

export function findFirstVisiblePdfPage(
  pages: ArrayLike<Element>,
  edgeTop: number,
  maxCount = pages.length,
): HTMLElement | null {
  const count = Number.isFinite(maxCount)
    ? Math.min(Math.max(0, Math.floor(maxCount)), pages.length)
    : pages.length;
  if (count === 0) return null;
  const threshold = edgeTop + PDF_SCROLL_EDGE_INSET_PX;
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const candidate = pages[mid];
    if (candidate && candidate.getBoundingClientRect().bottom > threshold) {
      high = mid;
    } else {
      low = mid + 1;
    }
  }
  if (low >= count) return null;
  const match = pages[low];
  if (!(match instanceof HTMLElement) || !match.hasAttribute('data-pdf-page')) return null;
  return match;
}

function pdfjsAssetUrl(subdir: 'cmaps' | 'standard_fonts' | 'iccs' | 'wasm'): string {
  const rawBase =
    typeof __NARA_PDFJS_ASSET_BASE__ === 'string' && __NARA_PDFJS_ASSET_BASE__.trim()
      ? __NARA_PDFJS_ASSET_BASE__.trim()
      : '/assets/pdfjs/';
  const normalizedBase = rawBase.endsWith('/') ? rawBase : `${rawBase}/`;
  const relative = `${normalizedBase}${subdir}/`;
  if (typeof window !== 'undefined' && window.location?.href) {
    try {
      return new URL(relative, window.location.href).href;
    } catch {
      return relative;
    }
  }
  return relative;
}

function isCancelledRenderError(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('name' in error)) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'RenderingCancelledException' || name === 'AbortException';
}

function cancelRenderTask(task: ActiveRenderTask | null): void {
  if (!task) return;
  try {
    task.cancel();
  } catch {
    return;
  }
}

function releasePageResources(page: pdfjs.PDFPageProxy | null): void {
  if (!page || typeof page.cleanup !== 'function') return;
  try {
    page.cleanup();
  } catch {
    return;
  }
}

function clearCanvas(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
  canvas.style.width = '0px';
  canvas.style.height = '0px';
}

function PdfPage({
  pdf,
  pageNumber,
  isVisible,
  zoom,
  containerSize,
  naturalSize,
  onSize,
  onError,
}: {
  pdf: pdfjs.PDFDocumentProxy;
  pageNumber: number;
  isVisible: boolean;
  zoom: PdfZoom;
  containerSize: PdfDimensions;
  naturalSize: PdfDimensions;
  onSize: (pageNumber: number, size: PdfDimensions) => void;
  onError: (error: unknown) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const renderTaskRef = useRef<ActiveRenderTask | null>(null);
  const pageRef = useRef<pdfjs.PDFPageProxy | null>(null);
  const [renderState, setRenderState] = useState<PageRenderState>('idle');
  const [page, setPage] = useState<pdfjs.PDFPageProxy | null>(null);
  pageRef.current = page;

  const scale = getPdfScale(zoom, containerSize, naturalSize);
  const cssWidth = Math.max(1, Math.floor(naturalSize.width * scale));
  const cssHeight = Math.max(1, Math.floor(naturalSize.height * scale));

  useEffect(
    () => () => {
      cancelRenderTask(renderTaskRef.current);
      renderTaskRef.current = null;
      releasePageResources(pageRef.current);
      pageRef.current = null;
    },
    [],
  );

  useEffect(() => {
    if (isVisible) return;
    cancelRenderTask(renderTaskRef.current);
    renderTaskRef.current = null;
    clearCanvas(canvasRef.current);
    textRef.current?.replaceChildren();
    setRenderState((prev) => (prev === 'idle' ? prev : 'idle'));
    setPage((current) => {
      releasePageResources(current);
      return null;
    });
  }, [isVisible]);

  useEffect(() => {
    if (!isVisible || page) return;
    let cancelled = false;
    void pdf
      .getPage(pageNumber)
      .then((loaded) => {
        if (cancelled) {
          releasePageResources(loaded);
          return;
        }
        const natural = loaded.getViewport({ scale: 1 });
        onSize(pageNumber, { width: natural.width, height: natural.height });
        setPage(loaded);
      })
      .catch((error: unknown) => {
        if (!cancelled) onError(error);
      });
    return () => {
      cancelled = true;
    };
  }, [isVisible, onError, onSize, page, pageNumber, pdf]);

  useEffect(() => {
    if (!isVisible || !page) return;
    let cancelled = false;
    let activeTask: ActiveRenderTask | null = null;
    let textTask: pdfjs.TextLayer | null = null;

    setRenderState('rendering');
    void (async () => {
      try {
        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        const pixelRatio = getPdfRenderPixelRatio(
          viewport.width,
          viewport.height,
          typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
        );
        canvas.width = Math.max(1, Math.floor(viewport.width * pixelRatio));
        canvas.height = Math.max(1, Math.floor(viewport.height * pixelRatio));
        canvas.style.width = `${Math.max(1, Math.floor(viewport.width))}px`;
        canvas.style.height = `${Math.max(1, Math.floor(viewport.height))}px`;

        const task = page.render({
          canvas,
          viewport,
          transform: pixelRatio !== 1 ? [pixelRatio, 0, 0, pixelRatio, 0, 0] : undefined,
        });
        activeTask = task;
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled || renderTaskRef.current !== task) return;
        renderTaskRef.current = null;
        setRenderState('rendered');

        const container = textRef.current;
        if (container && typeof pdfjs.TextLayer === 'function') {
          try {
            container.replaceChildren();
            const userUnit =
              typeof viewport.userUnit === 'number' &&
              Number.isFinite(viewport.userUnit) &&
              viewport.userUnit > 0
                ? viewport.userUnit
                : 1;
            container.style.setProperty('--scale-factor', String(viewport.scale));
            container.style.setProperty('--user-unit', String(userUnit));
            container.style.setProperty('--total-scale-factor', String(viewport.scale * userUnit));
            const textContentSource = await page.getTextContent();
            if (cancelled) return;
            textTask = new pdfjs.TextLayer({ textContentSource, container, viewport });
            await textTask.render();
          } catch {
            if (!cancelled) container.replaceChildren();
          }
        }
      } catch (error) {
        if (cancelled || isCancelledRenderError(error)) {
          if (renderTaskRef.current === activeTask) renderTaskRef.current = null;
          if (!cancelled) setRenderState('idle');
          return;
        }
        renderTaskRef.current = null;
        setRenderState('idle');
        onError(error);
      }
    })();

    return () => {
      cancelled = true;
      textTask?.cancel();
      textRef.current?.replaceChildren();
      cancelRenderTask(activeTask ?? renderTaskRef.current);
      if (renderTaskRef.current === activeTask) renderTaskRef.current = null;
    };
  }, [isVisible, onError, page, scale]);

  const renderingVisible = isVisible && renderState !== 'rendered';

  return (
    <div
      className={`nara-pdf-page ${renderingVisible ? 'is-rendering' : ''}`}
      data-pdf-page={pageNumber}
      data-pdf-page-placeholder={renderState !== 'rendered' ? 'true' : undefined}
      aria-busy={renderState !== 'rendered'}
      style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
    >
      {(isVisible || renderState !== 'idle') && (
        <canvas
          ref={canvasRef}
          width={0}
          height={0}
          aria-hidden={renderState !== 'rendered'}
          className="nara-pdf-canvas"
          style={{
            display: renderState === 'rendered' ? 'block' : 'none',
            width: renderState === 'rendered' ? `${cssWidth}px` : '0px',
            height: renderState === 'rendered' ? `${cssHeight}px` : '0px',
          }}
        />
      )}
      <div ref={textRef} className="nara-pdf-text-layer" />
    </div>
  );
}

export function PdfPreview({
  blob,
  fingerprint,
  fileName,
  active = true,
  onPageCount,
  onDownload,
  downloadDisabled = false,
  downloadLabel,
  downloadStatus = 'idle',
}: PdfPreviewProps) {
  const { t } = useI18n();
  const passwordInputId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pagesHostRef = useRef<HTMLDivElement | null>(null);
  const onPageCountRef = useRef(onPageCount);
  onPageCountRef.current = onPageCount;

  const [docVersion, setDocVersion] = useState(0);
  const [docState, setDocState] = useState<DocState>('loading');
  const [pdfDoc, setPdfDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [visiblePages, setVisiblePages] = useState<ReadonlySet<number>>(() => new Set());
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState<string | null>(null);
  const [zoom, setZoom] = useState<PdfZoom>({ mode: 'width' });
  const [containerSize, setContainerSize] = useState<PdfDimensions>({ width: 680, height: 800 });
  const [pageSizes, setPageSizes] = useState<Record<number, PdfDimensions>>({});
  const [retry, setRetry] = useState(0);

  const [passwordPrompt, setPasswordPrompt] = useState<{ wrong: boolean } | null>(null);
  const [password, setPassword] = useState('');
  const passwordReplyRef = useRef<((value: string) => void) | null>(null);

  const scrollTopRef = useRef(0);
  const anchorRef = useRef<{ page: number; ratio: number } | null>(null);
  const containerSizeRef = useRef(containerSize);
  containerSizeRef.current = containerSize;
  const pageSizesRef = useRef(pageSizes);
  pageSizesRef.current = pageSizes;
  const currentPageRef = useRef(currentPage);
  currentPageRef.current = currentPage;
  const pageCountRef = useRef(pageCount);
  pageCountRef.current = pageCount;

  const firstPageSize = pageSizes[1] ?? PDF_DEFAULT_PAGE_SIZE;
  const activePageSize = pageSizes[currentPage] ?? firstPageSize;
  const effectiveScale = getPdfScale(zoom, containerSize, activePageSize);

  const captureScrollAnchor = useCallback(() => {
    const root = scrollRef.current;
    const host = pagesHostRef.current;
    const count = pageCountRef.current;
    if (!root || !host || count <= 0) return;
    const edge = root.getBoundingClientRect().top;
    const pageEl = findFirstVisiblePdfPage(host.children, edge, count);
    if (!pageEl) return;
    const rect = pageEl.getBoundingClientRect();
    const ratio = rect.height > 0 ? Math.max(0, Math.min(1, (edge - rect.top) / rect.height)) : 0;
    anchorRef.current = { page: Number(pageEl.dataset.pdfPage) || 1, ratio };
  }, []);

  const changeZoom = useCallback(
    (next: PdfZoom | ((prev: PdfZoom) => PdfZoom)) => {
      captureScrollAnchor();
      setZoom(next);
    },
    [captureScrollAnchor],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      changeZoom((prev) => {
        const refSize = pageSizesRef.current[currentPageRef.current] ?? pageSizesRef.current[1] ?? PDF_DEFAULT_PAGE_SIZE;
        const current = getPdfScale(prev, containerSizeRef.current, refSize);
        if (factor < 1 && current <= PDF_MIN_SCALE) return prev;
        return { mode: 'custom', scale: clampScale(current * factor, PDF_MIN_SCALE) };
      });
    },
    [changeZoom],
  );

  const jumpToPage = useCallback(
    (rawPage: number) => {
      if (pageCount <= 0) return;
      const target = Math.max(1, Math.min(pageCount, Math.round(rawPage)));
      setCurrentPage(target);
      setPageInput(null);
      const pageEl = pagesHostRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${target}"]`);
      pageEl?.scrollIntoView({ block: 'start' });
    },
    [pageCount],
  );

  const handlePageSize = useCallback(
    (pageNumber: number, size: PdfDimensions) => {
      setPageSizes((prev) => {
        const existing = prev[pageNumber];
        if (existing && Math.abs(existing.width - size.width) < 0.5 && Math.abs(existing.height - size.height) < 0.5) {
          return prev;
        }
        captureScrollAnchor();
        return { ...prev, [pageNumber]: size };
      });
    },
    [captureScrollAnchor],
  );

  const handlePageError = useCallback(() => {
    onPageCountRef.current?.(null);
    setDocState('error');
  }, []);

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (!root) return;
    const measure = () => {
      if (!root.clientWidth || !root.clientHeight) return;
      setContainerSize((prev) => {
        if (Math.abs(prev.width - root.clientWidth) < 1 && Math.abs(prev.height - root.clientHeight) < 1) {
          return prev;
        }
        captureScrollAnchor();
        return { width: root.clientWidth, height: root.clientHeight };
      });
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [active, captureScrollAnchor, docState]);

  useLayoutEffect(() => {
    const root = scrollRef.current;
    if (active && root && scrollTopRef.current > 0) {
      root.scrollTop = scrollTopRef.current;
    }
  }, [active]);

  useLayoutEffect(() => {
    const saved = anchorRef.current;
    const root = scrollRef.current;
    if (!saved || !root) return;
    anchorRef.current = null;
    const pageEl = pagesHostRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${saved.page}"]`);
    if (!pageEl) return;
    const nextTop =
      root.scrollTop +
      (pageEl.getBoundingClientRect().top - root.getBoundingClientRect().top) +
      pageEl.offsetHeight * saved.ratio;
    root.scrollTop = Math.max(0, nextTop);
    scrollTopRef.current = root.scrollTop;
  }, [zoom, containerSize, pageSizes]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !pdfDoc) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      zoomBy(event.deltaY < 0 ? 1.15 : 1 / 1.15);
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [pdfDoc, zoomBy]);

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;

    setDocVersion((v) => v + 1);
    setDocState('loading');
    setPdfDoc(null);
    setPageCount(0);
    setVisiblePages(new Set());
    setCurrentPage(1);
    setPageInput(null);
    setPageSizes({});
    setZoom({ mode: 'width' });
    setPasswordPrompt(null);
    setPassword('');
    passwordReplyRef.current = null;
    anchorRef.current = null;
    scrollTopRef.current = 0;
    onPageCountRef.current?.(null);
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
      scrollRef.current.scrollLeft = 0;
    }

    void (async () => {
      try {
        const buffer = await blob.arrayBuffer();
        if (cancelled) return;
        loadingTask = pdfjs.getDocument({
          data: new Uint8Array(buffer),
          cMapUrl: pdfjsAssetUrl('cmaps'),
          cMapPacked: true,
          standardFontDataUrl: pdfjsAssetUrl('standard_fonts'),
          iccUrl: pdfjsAssetUrl('iccs'),
          wasmUrl: pdfjsAssetUrl('wasm'),
          enableXfa: false,
        });
        loadingTask.onPassword = (updatePassword: (pw: string) => void, reason: number) => {
          if (cancelled) return;
          passwordReplyRef.current = updatePassword;
          setPassword('');
          setPasswordPrompt({
            wrong: reason === (pdfjs.PasswordResponses?.INCORRECT_PASSWORD ?? 2),
          });
        };
        const pdf = await loadingTask.promise;
        if (cancelled) return;
        const first = await pdf.getPage(1);
        if (cancelled) return;
        const viewport = first.getViewport({ scale: 1 });
        releasePageResources(first);
        setPageSizes({ 1: { width: viewport.width, height: viewport.height } });
        setPdfDoc(pdf);
        setPageCount(pdf.numPages);
        setPasswordPrompt(null);
        setDocState('ready');
        onPageCountRef.current?.(pdf.numPages);
      } catch {
        void loadingTask?.destroy();
        loadingTask = null;
        if (cancelled) return;
        setPdfDoc(null);
        setPageCount(0);
        setPasswordPrompt(null);
        setDocState('error');
        onPageCountRef.current?.(null);
      }
    })();

    return () => {
      cancelled = true;
      passwordReplyRef.current = null;
      onPageCountRef.current?.(null);
      void loadingTask?.destroy();
    };
  }, [blob, fingerprint, retry]);

  useEffect(() => {
    const host = pagesHostRef.current;
    if (docState !== 'ready' || !pdfDoc || pageCount === 0 || !host) {
      setVisiblePages(new Set());
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisiblePages(new Set([1]));
      return;
    }
    let disposed = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed || !entries[0]?.rootBounds?.height) return;
        setVisiblePages((prev) => {
          let next: Set<number> | null = null;
          for (const entry of entries) {
            const pageNumber = Number((entry.target as HTMLElement).dataset.pdfPage);
            if (!Number.isInteger(pageNumber) || pageNumber < 1) continue;
            const has = (next ?? prev).has(pageNumber);
            if (entry.isIntersecting && !has) {
              next ??= new Set(prev);
              next.add(pageNumber);
            } else if (!entry.isIntersecting && has) {
              next ??= new Set(prev);
              next.delete(pageNumber);
            }
          }
          return next ?? prev;
        });
      },
      {
        root: scrollRef.current,
        rootMargin: PDF_PAGE_ROOT_MARGIN,
        threshold: 0,
      },
    );
    host.querySelectorAll<HTMLElement>('[data-pdf-page]').forEach((pageEl) => observer.observe(pageEl));
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [docState, pageCount, pdfDoc]);

  useEffect(() => {
    if (docState !== 'error' || !pdfDoc) return;
    setPdfDoc(null);
    setPageCount(0);
    setVisiblePages(new Set());
    void pdfDoc.loadingTask.destroy();
  }, [docState, pdfDoc]);

  const handleScroll = () => {
    const root = scrollRef.current;
    if (!root) return;
    scrollTopRef.current = root.scrollTop;
    if (pageCount <= 0) return;
    if (root.scrollTop > 0 && root.scrollHeight - root.clientHeight - root.scrollTop <= 1) {
      setCurrentPage(pageCount);
      return;
    }
    const host = pagesHostRef.current;
    if (!host) return;
    const edge = root.getBoundingClientRect().top;
    const pageEl = findFirstVisiblePdfPage(host.children, edge, pageCount);
    if (pageEl) {
      const next = Number(pageEl.dataset.pdfPage);
      if (Number.isInteger(next) && next >= 1) setCurrentPage(next);
    }
  };

  if (docState === 'error') {
    const dlLabel = downloadLabel ?? t('composer.attachDownload', { name: fileName });
    return (
      <div className="nara-file-preview-status" role="status">
        <span className="nara-fp-empty-glyph" aria-hidden="true">
          <FileGlyph fileName={fileName} size={26} />
        </span>
        <span className="nara-fp-empty-name">{fileName}</span>
        <span className="nara-fp-empty-reason">{t('filePreview.loadFailed')}</span>
        <div className="nara-pdf-error-actions">
          <button
            type="button"
            className="nara-btn-secondary"
            onClick={() => setRetry((value) => value + 1)}
          >
            <RotateCw size={14} aria-hidden="true" />
            <span>{t('thread.activity.retry')}</span>
          </button>
          {onDownload && (
            <button
              type="button"
              className="nara-btn-secondary nara-fp-download-btn"
              onClick={onDownload}
              disabled={downloadDisabled}
              title={dlLabel}
              aria-label={dlLabel}
            >
              {downloadStatus === 'downloading' ? (
                <Spinner size={14} className="nara-fp-download-state" />
              ) : downloadStatus === 'done' ? (
                <Check size={14} className="nara-fp-download-done" />
              ) : downloadStatus === 'error' ? (
                <AlertCircle size={14} className="nara-fp-download-error" />
              ) : (
                <Download size={14} aria-hidden="true" />
              )}
              <span>{dlLabel}</span>
            </button>
          )}
        </div>
      </div>
    );
  }

  const nextFitMode: 'width' | 'page' = zoom.mode === 'width' ? 'page' : 'width';
  const fitLabel = nextFitMode === 'page' ? t('filePreview.pdfFitPage') : t('filePreview.pdfFitWidth');

  return (
    <div className="nara-pdf-viewer">
      <div
        ref={scrollRef}
        className="nara-pdf-scroller"
        tabIndex={0}
        onScroll={handleScroll}
      >
        {docState === 'loading' && !passwordPrompt ? (
          <div className="nara-file-preview-status is-loading" role="status" aria-busy="true">
            <div className="nara-fp-skeleton" aria-hidden="true">
              {[62, 88, 74, 40, 0, 81, 56, 93, 68, 30].map((width, index) => (
                <span key={index} style={{ width: `${width}%` }} />
              ))}
            </div>
          </div>
        ) : (
          <div ref={pagesHostRef} className="nara-pdf-pages">
            {pdfDoc &&
              Array.from({ length: pageCount }, (_, index) => (
                <PdfPage
                  key={`${docVersion}-${index + 1}`}
                  pdf={pdfDoc}
                  pageNumber={index + 1}
                  isVisible={visiblePages.has(index + 1)}
                  zoom={zoom}
                  containerSize={containerSize}
                  naturalSize={pageSizes[index + 1] ?? firstPageSize}
                  onSize={handlePageSize}
                  onError={handlePageError}
                />
              ))}
          </div>
        )}
      </div>

      {passwordPrompt && (
        <form
          className="nara-pdf-password"
          onSubmit={(event) => {
            event.preventDefault();
            const reply = passwordReplyRef.current;
            passwordReplyRef.current = null;
            setPasswordPrompt(null);
            reply?.(password);
            setPassword('');
          }}
        >
          <span className="nara-fp-empty-glyph" aria-hidden="true">
            <Lock size={24} />
          </span>
          <label className="nara-pdf-password-label" htmlFor={passwordInputId}>
            {t('filePreview.pdfPassword')}
          </label>
          {passwordPrompt.wrong && (
            <span className="nara-pdf-password-error" role="alert">
              {t('filePreview.pdfWrongPassword')}
            </span>
          )}
          <div className="nara-pdf-password-row">
            <input
              id={passwordInputId}
              className="nara-pdf-password-input"
              type="password"
              autoFocus
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
            <button type="submit" className="nara-btn-primary">
              {t('filePreview.pdfUnlock')}
            </button>
          </div>
        </form>
      )}

      {docState === 'ready' && pageCount > 0 && (
        <div className="nara-pdf-controls" role="toolbar" aria-label={fileName}>
          <button
            type="button"
            className="nara-pdf-ctrl-btn"
            disabled={currentPage <= 1}
            onClick={() => jumpToPage(currentPage - 1)}
            title={t('filePreview.pdfPrevPage')}
            aria-label={t('filePreview.pdfPrevPage')}
          >
            <ChevronLeft size={15} />
          </button>
          <form
            className="nara-pdf-page-form"
            onSubmit={(event) => {
              event.preventDefault();
              const parsed = Number(pageInput);
              if (pageInput?.trim() && Number.isFinite(parsed)) jumpToPage(parsed);
              else setPageInput(null);
            }}
          >
            <input
              className="nara-pdf-page-input"
              aria-label={t('filePreview.pdfPageNumber')}
              inputMode="numeric"
              value={pageInput ?? String(currentPage)}
              onChange={(event) => setPageInput(event.target.value)}
              onFocus={(event) => event.target.select()}
              onBlur={() => setPageInput(null)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setPageInput(null);
                  event.currentTarget.blur();
                }
              }}
            />
            <span className="nara-pdf-page-total">/ {pageCount}</span>
          </form>
          <button
            type="button"
            className="nara-pdf-ctrl-btn"
            disabled={currentPage >= pageCount}
            onClick={() => jumpToPage(currentPage + 1)}
            title={t('filePreview.pdfNextPage')}
            aria-label={t('filePreview.pdfNextPage')}
          >
            <ChevronRight size={15} />
          </button>

          <span className="nara-pdf-divider" aria-hidden="true" />

          <button
            type="button"
            className="nara-pdf-ctrl-btn"
            disabled={effectiveScale <= PDF_MIN_SCALE + 0.001}
            onClick={() => zoomBy(1 / 1.25)}
            title={t('svgBlock.zoomOut')}
            aria-label={t('svgBlock.zoomOut')}
          >
            <Minus size={14} />
          </button>
          <span className="nara-pdf-zoom-pct">{Math.round(effectiveScale * 100)}%</span>
          <button
            type="button"
            className="nara-pdf-ctrl-btn"
            disabled={effectiveScale >= PDF_MAX_SCALE - 0.001}
            onClick={() => zoomBy(1.25)}
            title={t('svgBlock.zoomIn')}
            aria-label={t('svgBlock.zoomIn')}
          >
            <Plus size={14} />
          </button>

          <span className="nara-pdf-divider" aria-hidden="true" />

          <button
            type="button"
            className="nara-pdf-ctrl-btn"
            onClick={() => changeZoom({ mode: nextFitMode })}
            title={fitLabel}
            aria-label={fitLabel}
          >
            {nextFitMode === 'page' ? <Maximize size={14} /> : <MoveHorizontal size={14} />}
          </button>
        </div>
      )}
    </div>
  );
}
