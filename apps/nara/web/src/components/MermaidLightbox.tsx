import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Code2, Copy, Download, Eye, Maximize, Minus, Plus, X } from 'lucide-react';
import { downloadResolvedUrl } from '../desktopMedia';
import { useI18n, type MessageKey } from '../i18n';
import { inlineFlowchartColors, mermaidNaturalWidth, useDarkTheme } from '../mermaidDiagram';
import { useModalFocusScope } from './useModalFocusScope';

type Backdrop = 'light' | 'dark';

interface Viewport {
  scale: number;
  tx: number;
  ty: number;
}

const MIN_SCALE = 0.2;
const MAX_SCALE = 8;
const ZOOM_STEP = 1.2;
const WHEEL_SENSITIVITY = 0.01;
const WHEEL_DELTA_CLAMP = 40;
const WHEEL_IDLE_MS = 120;
const KEYBOARD_PAN_STEP = 48;
const KEYBOARD_PAN_FAST_STEP = 160;
const STAGE_INSET = 48;
const MAX_INITIAL_FIT_SCALE = 2;
const INITIAL_VIEWPORT: Viewport = { scale: 1, tx: 0, ty: 0 };

const BACKDROPS: readonly Backdrop[] = ['light', 'dark'];
const BACKDROP_KEYS: Readonly<Record<Backdrop, MessageKey>> = {
  light: 'svgBlock.backgroundLight',
  dark: 'svgBlock.backgroundDark',
};
const BACKDROP_TOKENS: Readonly<Record<Backdrop, Readonly<Record<string, string>>>> = {
  light: {
    '--nara-elevated': '#fdfdf8',
    '--nara-fg': '#171428',
    '--nara-fg-secondary': '#403a51',
    '--nara-border': 'rgba(96, 81, 136, 0.13)',
    '--nara-blue': '#286bbd',
  },
  dark: {
    '--nara-elevated': '#14111f',
    '--nara-fg': '#d4d2db',
    '--nara-fg-secondary': '#c4c0ce',
    '--nara-border': 'rgba(165, 146, 229, 0.14)',
    '--nara-blue': '#6ca0e0',
  },
};

function parseMermaidSvgSize(svg: string): { width: number; height: number } | null {
  const openTag = /^<svg\b[^>]*>/i.exec(svg)?.[0] ?? '';
  const vbMatch = /\bviewBox=["']\s*-?[\d.]+[\s,]+-?[\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i.exec(openTag);
  if (vbMatch) {
    const width = Number(vbMatch[1]);
    const height = Number(vbMatch[2]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  const wAttr = /\bwidth=["']([\d.]+)(?:px)?["']/i.exec(openTag)?.[1];
  const hAttr = /\bheight=["']([\d.]+)(?:px)?["']/i.exec(openTag)?.[1];
  const width = wAttr ? Number(wAttr) : mermaidNaturalWidth(svg) ?? Number.NaN;
  const height = hAttr ? Number(hAttr) : Number.NaN;
  if (Number.isFinite(width) && width > 0) {
    return { width, height: Number.isFinite(height) && height > 0 ? height : Math.round(width * 0.6) };
  }
  return null;
}

function scopeMermaidSvgIds(svg: string, suffix: string): string {
  const rootId = /^<svg\b[^>]*\bid=["']([^"']+)["']/i.exec(svg)?.[1];
  if (!rootId) return svg;
  return svg.split(rootId).join(`${rootId}-${suffix}`);
}

function serializeStandaloneSvg(
  svgMarkup: string,
  liveContainer: HTMLElement | null,
  fallbackTokens?: Readonly<Record<string, string>>,
): string {
  let svgEl: SVGSVGElement | null = null;
  let liveSvg: SVGSVGElement | null = null;
  if (liveContainer) {
    liveSvg = liveContainer.querySelector('svg');
    if (liveSvg) svgEl = liveSvg.cloneNode(true) as SVGSVGElement;
  }
  if (!svgEl && typeof document !== 'undefined') {
    const tmp = document.createElement('div');
    tmp.innerHTML = svgMarkup;
    const parsedSvg = tmp.querySelector('svg');
    if (parsedSvg) svgEl = parsedSvg.cloneNode(true) as SVGSVGElement;
  }
  if (!svgEl || typeof XMLSerializer === 'undefined') return svgMarkup;
  inlineFlowchartColors(svgEl, liveSvg, fallbackTokens);
  if (!svgEl.style.fontFamily || svgEl.style.fontFamily === 'inherit') {
    const embeddedRootFont = svgEl
      .querySelector('style')
      ?.textContent?.match(/font-family\s*:\s*([^;}\n]+)/i)?.[1]
      ?.trim();
    const inheritsFont = !embeddedRootFont || embeddedRootFont === 'inherit';
    if (liveSvg || inheritsFont) {
      const fontSource = liveSvg ?? (typeof document !== 'undefined' ? document.body : null);
      const fontFamily = fontSource ? getComputedStyle(fontSource).fontFamily.trim() : '';
      if (fontFamily && fontFamily !== 'inherit') {
        svgEl.style.fontFamily = fontFamily;
      }
    }
  }
  const nodes: Element[] = [svgEl, ...Array.from(svgEl.querySelectorAll('*'))];
  for (const node of nodes) {
    if (node.namespaceURI && node.getAttribute('xmlns') === node.namespaceURI) {
      node.removeAttribute('xmlns');
    }
  }
  if (!svgEl.namespaceURI && !svgEl.getAttribute('xmlns')) {
    svgEl.setAttributeNS('http://www.w3.org/2000/xmlns/', 'xmlns', 'http://www.w3.org/2000/svg');
  }
  return new XMLSerializer().serializeToString(svgEl);
}

function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value));
}

function normalizeWheelDelta(delta: number, deltaMode: number): number {
  if (deltaMode === 1) return delta * 16;
  if (deltaMode === 2) return delta * 800;
  return delta;
}

function zoomAtPoint(viewport: Viewport, cx: number, cy: number, factor: number): Viewport {
  const nextScale = clampScale(viewport.scale * factor);
  if (nextScale === viewport.scale) return viewport;
  const ratio = nextScale / viewport.scale;
  return {
    scale: nextScale,
    tx: cx - (cx - viewport.tx) * ratio,
    ty: cy - (cy - viewport.ty) * ratio,
  };
}

export function MermaidLightbox({
  svg,
  source,
  onClose,
}: {
  svg: string;
  source?: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const dark = useDarkTheme();
  const scopeSuffix = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [backdrop, setBackdrop] = useState<Backdrop>(() => (dark ? 'dark' : 'light'));
  const [showSource, setShowSource] = useState(false);
  const [viewport, setViewport] = useState<Viewport>(INITIAL_VIEWPORT);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [dragging, setDragging] = useState(false);
  const [wheeling, setWheeling] = useState(false);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const svgWrapRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<Viewport>(INITIAL_VIEWPORT);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; tx: number; ty: number } | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const scopedSvg = useMemo(() => scopeMermaidSvgIds(svg, `lb${scopeSuffix}`), [svg, scopeSuffix]);
  const naturalSize = useMemo(() => parseMermaidSvgSize(svg), [svg]);

  const applyViewport = useCallback((next: Viewport) => {
    viewportRef.current = next;
    setViewport(next);
  }, []);

  useEffect(() => {
    applyViewport(INITIAL_VIEWPORT);
  }, [svg, applyViewport]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || showSource) return;
    const measure = () => setStageSize({ width: stage.clientWidth, height: stage.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [showSource]);

  useEffect(
    () => () => {
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useModalFocusScope(dialogRef, onClose, closeBtnRef, {
    containFocus: true,
  });

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || showSource) return;
    const onWheel = (event: globalThis.WheelEvent) => {
      event.preventDefault();
      const current = viewportRef.current;
      setWheeling(true);
      if (wheelTimerRef.current !== null) window.clearTimeout(wheelTimerRef.current);
      wheelTimerRef.current = window.setTimeout(() => {
        setWheeling(false);
        wheelTimerRef.current = null;
      }, WHEEL_IDLE_MS);
      if (event.ctrlKey || event.metaKey) {
        const rect = stage.getBoundingClientRect();
        const deltaY = Math.min(
          WHEEL_DELTA_CLAMP,
          Math.max(-WHEEL_DELTA_CLAMP, normalizeWheelDelta(event.deltaY, event.deltaMode)),
        );
        const factor = Math.exp(-deltaY * WHEEL_SENSITIVITY);
        const next = zoomAtPoint(
          current,
          event.clientX - rect.left - rect.width / 2,
          event.clientY - rect.top - rect.height / 2,
          factor,
        );
        if (next !== current) applyViewport(next);
        return;
      }
      if (event.deltaX === 0 && event.deltaY === 0) return;
      applyViewport({
        ...current,
        tx: current.tx - normalizeWheelDelta(event.deltaX, event.deltaMode),
        ty: current.ty - normalizeWheelDelta(event.deltaY, event.deltaMode),
      });
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, [applyViewport, showSource]);

  const zoomBy = (factor: number) => {
    const current = viewportRef.current;
    const scale = clampScale(current.scale * factor);
    if (scale !== current.scale) applyViewport({ ...current, scale });
  };

  const resetViewport = () => applyViewport(INITIAL_VIEWPORT);

  const handleCopy = () => {
    const textToCopy = source ?? svg;
    void navigator.clipboard
      ?.writeText(textToCopy)
      .then(() => {
        setCopied(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          setCopied(false);
          copyTimerRef.current = null;
        }, 1600);
      })
      .catch(() => {});
  };

  const handleDownload = () => {
    const standalone = serializeStandaloneSvg(svg, svgWrapRef.current, BACKDROP_TOKENS[backdrop]);
    const blob = new Blob([standalone], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    void downloadResolvedUrl(url, 'diagram.svg', { mimeType: 'image/svg+xml' })
      .catch(() => {})
      .finally(() => {
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      });
  };

  const closeOnBackdrop = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  const endDrag = (pointerId: number, element: HTMLDivElement) => {
    if (dragRef.current?.pointerId !== pointerId) return;
    dragRef.current = null;
    setDragging(false);
    if (element.hasPointerCapture?.(pointerId)) {
      element.releasePointerCapture(pointerId);
    }
  };

  const copyLabel = copied ? t('codeBlock.copied') : t('codeBlock.copy');
  const toggleSourceLabel = showSource ? t('filePreview.viewRendered') : t('filePreview.viewSource');

  const fittedStyle = useMemo(() => {
    const transform = `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`;
    if (!naturalSize) {
      return { width: 'min(760px, calc(100% - 48px))', height: 'min(520px, calc(100% - 48px))', transform };
    }
    const availW = stageSize.width - STAGE_INSET;
    const availH = stageSize.height - STAGE_INSET;
    if (availW > 0 && availH > 0) {
      const fitScale = Math.min(availW / naturalSize.width, availH / naturalSize.height, MAX_INITIAL_FIT_SCALE);
      return {
        width: `${Math.max(1, Math.round(naturalSize.width * fitScale))}px`,
        height: `${Math.max(1, Math.round(naturalSize.height * fitScale))}px`,
        transform,
      };
    }
    return {
      width: `${Math.round(naturalSize.width)}px`,
      height: `${Math.round(naturalSize.height)}px`,
      transform,
    };
  }, [naturalSize, stageSize.width, stageSize.height, viewport.tx, viewport.ty, viewport.scale]);

  return createPortal(
    <div
      ref={dialogRef}
      data-mermaid-lightbox
      className="nara-lightbox-backdrop nara-svg-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Mermaid"
      tabIndex={-1}
      onClick={closeOnBackdrop}
    >
      <div className="nara-lightbox-header" onClick={closeOnBackdrop}>
        <div className="nara-svg-lightbox-heading">
          <span className="nara-lightbox-title">Mermaid</span>
        </div>
        <div className="nara-lightbox-actions">
          {source && (
            <button
              type="button"
              className="nara-svg-lightbox-btn"
              onClick={() => setShowSource((v) => !v)}
              title={toggleSourceLabel}
              aria-label={toggleSourceLabel}
              aria-pressed={showSource}
            >
              {showSource ? <Eye size={15} aria-hidden="true" /> : <Code2 size={15} aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            className="nara-svg-lightbox-btn"
            onClick={handleCopy}
            title={copyLabel}
            aria-label={copyLabel}
          >
            {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
          </button>
          <button
            type="button"
            className="nara-svg-lightbox-btn"
            onClick={handleDownload}
            title={t('svgBlock.download')}
            aria-label={t('svgBlock.download')}
          >
            <Download size={15} aria-hidden="true" />
          </button>
          <button
            ref={closeBtnRef}
            type="button"
            className="nara-svg-lightbox-btn"
            onClick={onClose}
            title={t('richAnswer.close')}
            aria-label={t('richAnswer.close')}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="nara-svg-lightbox-frame" onClick={closeOnBackdrop}>
        {showSource ? (
          <div className="nara-mermaid-lightbox-source" tabIndex={0}>
            <pre>
              <code>{source ?? svg}</code>
            </pre>
          </div>
        ) : (
          <div
            ref={stageRef}
            data-mermaid-lightbox-stage
            data-backdrop={backdrop}
            role="region"
            aria-label="Mermaid"
            tabIndex={0}
            className={`nara-svg-lightbox-stage ${dragging ? 'is-dragging' : ''}`}
            onKeyDown={(event) => {
              if (
                event.target !== event.currentTarget ||
                event.ctrlKey ||
                event.metaKey ||
                event.altKey ||
                event.nativeEvent.isComposing
              ) {
                return;
              }
              const step = event.shiftKey ? KEYBOARD_PAN_FAST_STEP : KEYBOARD_PAN_STEP;
              const current = viewportRef.current;
              switch (event.key) {
                case 'ArrowLeft':
                  event.preventDefault();
                  applyViewport({ ...current, tx: current.tx + step });
                  return;
                case 'ArrowRight':
                  event.preventDefault();
                  applyViewport({ ...current, tx: current.tx - step });
                  return;
                case 'ArrowUp':
                  event.preventDefault();
                  applyViewport({ ...current, ty: current.ty + step });
                  return;
                case 'ArrowDown':
                  event.preventDefault();
                  applyViewport({ ...current, ty: current.ty - step });
                  return;
                default:
                  return;
              }
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              event.preventDefault();
              const current = viewportRef.current;
              dragRef.current = {
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                tx: current.tx,
                ty: current.ty,
              };
              setDragging(true);
              event.currentTarget.setPointerCapture?.(event.pointerId);
            }}
            onPointerMove={(event) => {
              const drag = dragRef.current;
              if (!drag || drag.pointerId !== event.pointerId) return;
              applyViewport({
                scale: viewportRef.current.scale,
                tx: drag.tx + event.clientX - drag.x,
                ty: drag.ty + event.clientY - drag.y,
              });
            }}
            onPointerUp={(event) => endDrag(event.pointerId, event.currentTarget)}
            onPointerCancel={(event) => endDrag(event.pointerId, event.currentTarget)}
            onDoubleClick={resetViewport}
          >
            <div
              ref={svgWrapRef}
              className={`nara-mermaid-lightbox-svg ${dragging || wheeling ? 'is-moving' : ''}`}
              style={fittedStyle}
              dangerouslySetInnerHTML={{ __html: scopedSvg }}
            />
          </div>
        )}
      </div>

      {!showSource && (
        <div className="nara-svg-lightbox-footer-wrap" onClick={closeOnBackdrop}>
          <div className="nara-svg-lightbox-toolbar">
            <div role="group" aria-label={t('svgBlock.background')} className="nara-svg-lightbox-swatches">
              {BACKDROPS.map((value) => {
                const label = t(BACKDROP_KEYS[value]);
                return (
                  <button
                    key={value}
                    type="button"
                    data-backdrop-choice={value}
                    className="nara-svg-lightbox-swatch-btn"
                    aria-pressed={backdrop === value}
                    aria-label={label}
                    title={label}
                    onClick={() => setBackdrop(value)}
                  >
                    <span className={`nara-svg-lightbox-swatch is-${value}`} aria-hidden="true" />
                  </button>
                );
              })}
            </div>
            <span className="nara-svg-lightbox-divider" aria-hidden="true" />
            <button
              type="button"
              className="nara-svg-lightbox-mode"
              aria-label={t('svgBlock.fit')}
              title={t('svgBlock.fit')}
              onClick={resetViewport}
            >
              <Maximize size={13} aria-hidden="true" />
            </button>
            <span className="nara-svg-lightbox-divider" aria-hidden="true" />
            <button
              type="button"
              className="nara-svg-lightbox-tool"
              aria-label={t('svgBlock.zoomOut')}
              title={t('svgBlock.zoomOut')}
              onClick={() => zoomBy(1 / ZOOM_STEP)}
            >
              <Minus size={13} aria-hidden="true" />
            </button>
            <span className="nara-svg-lightbox-zoom">{Math.round(viewport.scale * 100)}%</span>
            <button
              type="button"
              className="nara-svg-lightbox-tool"
              aria-label={t('svgBlock.zoomIn')}
              title={t('svgBlock.zoomIn')}
              onClick={() => zoomBy(ZOOM_STEP)}
            >
              <Plus size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
