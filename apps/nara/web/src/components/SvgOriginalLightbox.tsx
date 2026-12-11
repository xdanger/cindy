import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Copy, Download, Maximize, Minus, Plus, X } from 'lucide-react';
import { downloadResolvedUrl } from '../desktopMedia';
import { formatLocalizedBytes, useI18n, type MessageKey } from '../i18n';
import { loadSvgTools, type SvgTools } from '../svgDiagram';
import { useModalFocusScope } from './useModalFocusScope';

type Backdrop = 'light' | 'dark' | 'checker';
type SizeMode = 'fit' | 'actual';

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
const STAGE_INSET = { x: 32, y: 32 };
const INITIAL_VIEWPORT: Viewport = { scale: 1, tx: 0, ty: 0 };

const BACKDROP_KEYS: Readonly<Record<Backdrop, MessageKey>> = {
  light: 'svgBlock.backgroundLight',
  dark: 'svgBlock.backgroundDark',
  checker: 'svgBlock.backgroundChecker',
};

const BACKDROPS: readonly Backdrop[] = ['light', 'dark', 'checker'];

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

function svgDownloadName(title: string | undefined): string {
  const cleaned = (title ?? '')
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) return 'image.svg';
  return /\.svg$/i.test(cleaned) ? cleaned : `${cleaned}.svg`;
}

export function SvgOriginalLightbox({
  source,
  title,
  initialTools,
  onClose,
}: {
  source: string;
  title?: string;
  initialTools: SvgTools | null;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [tools, setTools] = useState<SvgTools | null>(initialTools);
  const [loadFailed, setLoadFailed] = useState(false);
  const [backdrop, setBackdrop] = useState<Backdrop>('light');
  const [mode, setMode] = useState<SizeMode>('fit');
  const [imgFailed, setImgFailed] = useState(false);
  const [viewport, setViewport] = useState<Viewport>(INITIAL_VIEWPORT);
  const [dragging, setDragging] = useState(false);
  const [wheeling, setWheeling] = useState(false);
  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<Viewport>(INITIAL_VIEWPORT);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; tx: number; ty: number } | null>(null);
  const wheelTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (initialTools && !tools) {
      setTools(initialTools);
      return;
    }
    if (tools) return;
    let alive = true;
    void loadSvgTools().then(
      (resolved) => {
        if (alive) setTools(resolved);
      },
      () => {
        if (alive) setLoadFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [initialTools, tools]);

  const srcState = useMemo<{ url: string | null; invalid: boolean }>(() => {
    if (!tools) return { url: null, invalid: false };
    try {
      return { url: tools.svgDataUrl(source), invalid: false };
    } catch {
      return { url: null, invalid: true };
    }
  }, [tools, source]);
  const src = srcState.url;
  const failed = loadFailed || imgFailed || srcState.invalid;
  const info = useMemo(() => (tools ? tools.svgSourceInfo(source) : null), [tools, source]);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(() =>
    info?.width && info?.height ? { width: info.width, height: info.height } : null,
  );

  const applyViewport = useCallback((next: Viewport) => {
    viewportRef.current = next;
    setViewport(next);
  }, []);

  useEffect(() => {
    setNatural(info?.width && info?.height ? { width: info.width, height: info.height } : null);
    setImgFailed(false);
    setMode('fit');
    applyViewport(INITIAL_VIEWPORT);
  }, [source, info?.width, info?.height, applyViewport]);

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
    if (!stage) return;
    const measure = () => setStageSize({ width: stage.clientWidth, height: stage.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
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
  }, [applyViewport]);

  const showMode = (next: SizeMode) => {
    setMode(next);
    applyViewport(INITIAL_VIEWPORT);
  };

  const zoomBy = (factor: number) => {
    const current = viewportRef.current;
    const scale = clampScale(current.scale * factor);
    if (scale !== current.scale) applyViewport({ ...current, scale });
  };

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(source)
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
    if (!src) return;
    const comma = src.indexOf(',');
    const standalone = comma >= 0 ? decodeURIComponent(src.slice(comma + 1)) : source;
    const blob = new Blob([standalone], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    void downloadResolvedUrl(url, svgDownloadName(title), { mimeType: 'image/svg+xml' })
      .catch(() => {})
      .finally(() => {
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      });
  };

  const hasStage = stageSize.width > STAGE_INSET.x && stageSize.height > STAGE_INSET.y;
  const baseRatio =
    mode === 'actual' || !natural || !hasStage
      ? 1
      : Math.min(
          (stageSize.width - STAGE_INSET.x) / natural.width,
          (stageSize.height - STAGE_INSET.y) / natural.height,
        );
  const base = natural && (mode === 'actual' || hasStage)
    ? { width: natural.width * baseRatio, height: natural.height * baseRatio }
    : null;

  const dimensions = natural ? `${natural.width} × ${natural.height}` : null;
  const byteLabel = info ? formatLocalizedBytes(info.bytes, locale) : null;
  const detail = [dimensions, byteLabel].filter(Boolean).join(' · ');
  const copyLabel = copied ? t('codeBlock.copied') : t('codeBlock.copy');
  const displayTitle = title || 'SVG';
  const canPan = Boolean(src) && !failed;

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

  return createPortal(
    <div
      ref={dialogRef}
      data-svg-original-lightbox
      className="nara-lightbox-backdrop nara-svg-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={displayTitle}
      tabIndex={-1}
      onClick={closeOnBackdrop}
    >
      <div className="nara-lightbox-header" onClick={closeOnBackdrop}>
        <div className="nara-svg-lightbox-heading">
          <span className="nara-lightbox-title">{displayTitle}</span>
          {detail && <span className="nara-svg-lightbox-detail">{detail}</span>}
        </div>
        <div className="nara-lightbox-actions">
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
            disabled={!canPan}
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
        <div
          ref={stageRef}
          data-svg-original-stage
          data-backdrop={backdrop}
          role={canPan ? 'region' : undefined}
          aria-label={canPan ? displayTitle : undefined}
          tabIndex={canPan ? 0 : undefined}
          className={`nara-svg-lightbox-stage ${dragging ? 'is-dragging' : ''}`}
          onKeyDown={(event) => {
            if (
              !canPan ||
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
            if (event.button !== 0 || !canPan) return;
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
          onDoubleClick={() => applyViewport(INITIAL_VIEWPORT)}
        >
          {failed ? (
            <div className="nara-svg-lightbox-status">{t('svgBlock.unsupported')}</div>
          ) : !src ? (
            <span className="nara-svg-loading-dot" aria-hidden="true" />
          ) : (
            <img
              src={src}
              alt={title ?? ''}
              draggable={false}
              className={`nara-svg-lightbox-img ${dragging || wheeling ? 'is-moving' : ''}`}
              onLoad={(event) => {
                const img = event.currentTarget;
                if (!natural && img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNatural({ width: img.naturalWidth, height: img.naturalHeight });
                }
              }}
              onError={() => setImgFailed(true)}
              style={{
                width: base ? `${base.width}px` : undefined,
                height: base ? `${base.height}px` : undefined,
                maxWidth: base ? 'none' : '100%',
                maxHeight: base ? 'none' : '100%',
                transform: `translate(${viewport.tx}px, ${viewport.ty}px) scale(${viewport.scale})`,
              }}
            />
          )}
        </div>
      </div>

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
            aria-pressed={mode === 'fit'}
            aria-label={t('svgBlock.fit')}
            title={t('svgBlock.fit')}
            onClick={() => showMode('fit')}
          >
            <Maximize size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="nara-svg-lightbox-mode is-text"
            aria-pressed={mode === 'actual'}
            aria-label={t('svgBlock.actualSize')}
            title={t('svgBlock.actualSize')}
            onClick={() => showMode('actual')}
          >
            {t('svgBlock.actualSize')}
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
          <span className="nara-svg-lightbox-zoom">{Math.round(baseRatio * viewport.scale * 100)}%</span>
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
    </div>,
    document.body,
  );
}
