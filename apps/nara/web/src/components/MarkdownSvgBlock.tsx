import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, Code2, Copy, Eye, Maximize2 } from 'lucide-react';
import type { RichNode } from '@cindy/maker-shared/rich-answer';
import { useI18n } from '../i18n';
import { useSvgVector } from '../svgDiagram';
import { RichVectorSvg } from './RichVectorSvg';
import { SvgOriginalLightbox } from './SvgOriginalLightbox';

export const SVG_LIGHT_CANVAS = '#fdfdf8';

export const MarkdownSvgBlock = memo(function MarkdownSvgBlock({
  lang,
  source,
  open = false,
  visible = true,
  sourceBody,
  onResized,
}: {
  lang: string;
  source: string;
  open?: boolean;
  visible?: boolean;
  sourceBody: ReactNode;
  onResized?: ((block: HTMLElement, grewBy: number) => void) | null;
}) {
  const { t } = useI18n();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const heightRef = useRef<number | null>(null);
  const reportedRef = useRef<string | null>(null);
  const { result, info, tools, dark, busy } = useSvgVector(source, open);

  const node = useMemo<RichNode | null>(
    () =>
      result?.ok
        ? { id: 'svg-fence', kind: 'svg', props: { viewBox: result.viewBox, shapes: result.shapes }, children: [] }
        : null,
    [result],
  );

  useEffect(() => {
    if (!visible) setViewerOpen(false);
  }, [visible]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const drawn = node !== null && !showSource;
  const drawnKey = drawn ? source : null;

  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const height = frame.offsetHeight;
    const before = heightRef.current;
    heightRef.current = height;
    if (drawnKey === reportedRef.current) return;
    reportedRef.current = drawnKey;
    if (drawnKey !== null) onResized?.(frame, before === null ? 0 : height - before);
  });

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

  const intrinsicWidth = info?.width ?? Number(result?.ok ? result.viewBox.split(' ')[2] : 0);
  const maxWidth = Number.isFinite(intrinsicWidth) && intrinsicWidth > 0 ? Math.max(intrinsicWidth, 64) : undefined;
  const aspectRatio = info?.width && info?.height ? `${info.width} / ${info.height}` : undefined;
  const label = result?.ok ? result.alt : undefined;
  const needsLightCanvas = drawn && result?.ok && !result.themed && dark;
  const canViewOriginal = !open && result !== null && (result.ok || (result.reason !== 'empty' && result.reason !== 'no-svg'));
  const toggleLabel = showSource ? t('svgBlock.viewImage') : t('svgBlock.viewSource');
  const copyLabel = copied ? t('codeBlock.copied') : t('codeBlock.copy');
  const drawingLabel = label ? `${label} · ${t('svgBlock.viewOriginal')}` : t('svgBlock.viewOriginal');

  return (
    <div ref={frameRef} data-chat-svg-block className="nara-code-block">
      <div className="nara-code-head">
        <span className="nara-code-lang">
          {lang}
          {busy && <span className="nara-svg-loading-dot" aria-hidden="true" />}
        </span>
        <div className="nara-code-actions">
          {node !== null && (
            <button
              type="button"
              className="nara-code-icon-btn"
              onClick={() => setShowSource((value) => !value)}
              aria-label={toggleLabel}
              title={toggleLabel}
            >
              {showSource ? <Eye size={13} aria-hidden="true" /> : <Code2 size={13} aria-hidden="true" />}
            </button>
          )}
          {canViewOriginal && (
            <button
              type="button"
              className="nara-code-icon-btn"
              onClick={() => setViewerOpen(true)}
              aria-label={t('svgBlock.viewOriginal')}
              title={t('svgBlock.viewOriginal')}
            >
              <Maximize2 size={12} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="nara-code-icon-btn"
            onClick={handleCopy}
            aria-label={copyLabel}
            title={copyLabel}
          >
            {copied ? <Check size={12.5} aria-hidden="true" /> : <Copy size={12.5} aria-hidden="true" />}
          </button>
        </div>
      </div>

      {drawn ? (
        <div
          data-chat-svg-drawing
          data-svg-source={source}
          role="button"
          tabIndex={0}
          className="nara-code-svg"
          aria-label={drawingLabel}
          onClick={() => setViewerOpen(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setViewerOpen(true);
            }
          }}
        >
          {needsLightCanvas ? (
            <div
              data-svg-canvas="light"
              className="nara-svg-light-canvas"
              style={{
                backgroundColor: SVG_LIGHT_CANVAS,
                maxWidth: maxWidth ? `min(100%, ${maxWidth + 26}px)` : '100%',
              }}
            >
              <RichVectorSvg node={node} label={label} rawColors style={{ maxHeight: '60vh', aspectRatio }} />
            </div>
          ) : (
            <RichVectorSvg
              node={node}
              label={label}
              rawColors
              style={{ maxWidth: maxWidth ? `min(100%, ${maxWidth}px)` : '100%', maxHeight: '60vh', aspectRatio }}
            />
          )}
        </div>
      ) : (
        sourceBody
      )}

      {!open && result && !result.ok ? (
        <div className="nara-svg-note" role="status">
          {t('svgBlock.unsupported')}
        </div>
      ) : drawn && result?.ok && result.lossy ? (
        <button type="button" className="nara-svg-note is-action" onClick={() => setViewerOpen(true)}>
          {t('svgBlock.lossyHint')}
        </button>
      ) : null}

      {viewerOpen && visible && (
        <SvgOriginalLightbox
          source={source}
          title={label}
          initialTools={tools}
          onClose={() => setViewerOpen(false)}
        />
      )}
    </div>
  );
});
