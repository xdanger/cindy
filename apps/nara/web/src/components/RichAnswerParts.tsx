/**
 * Answer parts that need something heavier than plain DOM: formulas (KaTeX) and diagrams
 * (Mermaid) load their library on first use, device video and audio fetch their bytes on a
 * click, and `expand` opens a part over the window.
 */
import { Maximize2, Play, X } from 'lucide-react';
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api';
import { applyBrowserDownloadSizeCap } from '../desktopMedia';
import { useI18n } from '../i18n';
import { loadKatex } from '../katexLoader';
import { useMermaidSvg } from '../mermaidDiagram';
import { resolveBrowserVideoCompat } from '../videoCompat';
import { DesktopFileDownloadButton, DesktopVideoPreview, isManagedVideoUrl } from './DesktopMediaViews';
import { MermaidLightbox } from './MermaidLightbox';
import { Spinner } from './Spinner';
import { useModalFocusScope } from './useModalFocusScope';

/** Source stays readable while the library loads, while a formula or diagram is still being
 * written, and whenever it cannot be drawn. */
function PartSource({ text, busy }: { text: string; busy: boolean }) {
  return (
    <pre className="rich-answer-part-source" aria-busy={busy || undefined}>
      {busy && <Spinner size={12} className="rich-answer-part-busy" />}
      <code>{text}</code>
    </pre>
  );
}

export function RichMath({ text }: { text: string }) {
  const [drawn, setDrawn] = useState<{ text: string; html: string | null } | null>(null);
  useEffect(() => {
    let alive = true;
    loadKatex()
      .then((katex) => {
        if (!alive) return;
        let html: string | null = null;
        try {
          // `trust: false` keeps commands that could emit links or raw HTML switched off.
          html = katex.renderToString(text, { displayMode: true, throwOnError: true, trust: false, strict: 'ignore' });
        } catch {
          html = null;
        }
        setDrawn({ text, html });
      })
      .catch(() => {
        if (alive) setDrawn({ text, html: null });
      });
    return () => {
      alive = false;
    };
  }, [text]);
  const current = drawn?.text === text ? drawn : null;
  if (!current?.html) return <PartSource text={text} busy={!current} />;
  return <div className="rich-answer-math" dangerouslySetInnerHTML={{ __html: current.html }} />;
}

export function RichDiagram({
  nodeId,
  text,
  caption,
  style,
  expandFallback,
  visible = true,
}: {
  nodeId?: string;
  text: string;
  caption?: string;
  style?: CSSProperties;
  expandFallback?: { label: string; placement: CSSProperties; appearance: CSSProperties };
  visible?: boolean;
}) {
  const { t } = useI18n();
  const insideFullView = useContext(InsideFullView);
  const { svg, busy } = useMermaidSvg(text);
  const [viewerOpen, setViewerOpen] = useState(false);

  useEffect(() => {
    if (!visible || insideFullView) setViewerOpen(false);
  }, [visible, insideFullView]);

  const wrapNode = (body: ReactNode, nodeStyle?: CSSProperties) =>
    nodeId !== undefined ? (
      <div data-rich-node={nodeId} className="rich-answer-content" style={nodeStyle}>
        {body}
        {caption && <div className="rich-answer-caption">{caption}</div>}
      </div>
    ) : (
      body
    );

  if (!svg) {
    const sourceNode = <PartSource text={text} busy={busy} />;
    if (expandFallback && !busy && !insideFullView) {
      const appearance = Object.keys(expandFallback.appearance).length ? expandFallback.appearance : undefined;
      return (
        <RichExpandable
          label={expandFallback.label}
          style={expandFallback.placement}
          body={() => wrapNode(<PartSource text={text} busy={false} />, appearance)}
        >
          {wrapNode(sourceNode, appearance)}
        </RichExpandable>
      );
    }
    return wrapNode(sourceNode, style);
  }
  if (insideFullView) {
    return wrapNode(<div className="rich-answer-diagram" dangerouslySetInnerHTML={{ __html: svg }} />, style);
  }
  const openLightbox = () => {
    const selected = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
    if (selected && selected.trim().length > 0) return;
    setViewerOpen(true);
  };
  return wrapNode(
    <div className="rich-answer-diagram-wrap">
      <div
        className="rich-answer-diagram is-zoomable"
        role="button"
        tabIndex={0}
        aria-label={t('mermaidLightbox.expand')}
        onClick={openLightbox}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setViewerOpen(true);
          }
        }}
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <button
        type="button"
        className="rich-answer-btn is-quiet is-icon rich-answer-diagram-zoom"
        aria-label={t('mermaidLightbox.expand')}
        title={t('mermaidLightbox.expand')}
        onClick={() => setViewerOpen(true)}
      >
        <Maximize2 size={13} aria-hidden="true" />
      </button>
      {viewerOpen && (
        <MermaidLightbox svg={svg} source={text} onClose={() => setViewerOpen(false)} />
      )}
    </div>,
    style,
  );
}

/** Video or audio that lives on the device: managed videos (`cindy-media://`, `xdt-video://`)
 * preview inline when scrolled into view; local path video/audio fetches on a click. */
export function RichDeviceMedia(props: {
  kind: 'video' | 'audio';
  executorId: string;
  executorOnline: boolean;
  fetchUrl: string;
  fileName: string;
  label: string;
  visible?: boolean;
  cacheVersion?: string;
}) {
  if (props.kind === 'video' && isManagedVideoUrl(props.fetchUrl)) {
    return (
      <DesktopVideoPreview
        executorId={props.executorId}
        executorOnline={props.executorOnline}
        fetchUrl={props.fetchUrl}
        fileName={props.fileName}
        label={props.label}
        visible={props.visible ?? true}
        autoPreview={true}
        cacheVersion={props.cacheVersion}
      />
    );
  }
  return <RichClickToPlayMedia {...props} />;
}

function RichClickToPlayMedia({
  kind,
  executorId,
  executorOnline,
  fetchUrl,
  fileName,
  label,
}: {
  kind: 'video' | 'audio';
  executorId: string;
  executorOnline: boolean;
  fetchUrl: string;
  fileName: string;
  label: string;
}) {
  const [state, setState] = useState<{ status: 'idle' | 'loading' | 'failed' } | { status: 'ready'; url: string }>({ status: 'idle' });
  const release = useRef<(() => void) | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      abort.current?.abort();
      release.current?.();
    },
    [],
  );
  const play = () => {
    if (state.status === 'loading' || !executorOnline) return;
    const controller = new AbortController();
    abort.current = controller;
    setState({ status: 'loading' });
    const videoCompat =
      kind === 'video' ? resolveBrowserVideoCompat(fetchUrl, fileName, executorId) : undefined;
    api
      .fetchRemoteMedia(executorId, applyBrowserDownloadSizeCap(fetchUrl), {
        thumbnail: false,
        ...(videoCompat ? { videoCompat } : {}),
        signal: controller.signal,
      })
      .then((fetched) => {
        if (controller.signal.aborted) {
          fetched.revoke?.();
          return;
        }
        release.current = fetched.revoke ?? null;
        setState({ status: 'ready', url: fetched.url });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ status: 'failed' });
      });
  };
  if (state.status === 'ready') {
    // Bytes the browser cannot decode (an unsupported codec, say) still deserve a way out.
    const undecodable = () => setState({ status: 'failed' });
    return kind === 'audio'
      ? <audio controls autoPlay src={state.url} aria-label={label} onError={undecodable} />
      : <video controls autoPlay playsInline src={state.url} aria-label={label} onError={undecodable} />;
  }
  if (state.status === 'failed') {
    return (
      <DesktopFileDownloadButton executorId={executorId} executorOnline={executorOnline} fetchUrl={fetchUrl} fileName={fileName} mediaKind={kind} variant="chip">
        {label}
      </DesktopFileDownloadButton>
    );
  }
  const busy = state.status === 'loading';
  return (
    <button type="button" className="rich-answer-btn is-quiet rich-answer-device-media" disabled={busy || !executorOnline} aria-busy={busy || undefined} onClick={play} title={fileName}>
      {busy
        ? <Spinner size={14} />
        : <Play size={14} aria-hidden="true" />}
      <span>{label}</span>
    </button>
  );
}

/** A part the answer marks `expand:true` can open over the window. It closes with its close
 * button or Esc, not a click outside, so a stray click cannot dismiss work in progress. */
const InsideFullView = createContext(false);

export function RichExpandable({ label, body, style, children }: {
  label: string;
  /** The enlarged copy lays itself out for the dialog's width, not the message column's. */
  body: (width?: number) => ReactNode;
  /** How the part sits in its parent (width, grow, margins): the wrapper is the parent's child now. */
  style?: CSSProperties;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  // One full view at a time: inside it a part keeps its wrapper, and with it its place in the
  // layout, but offers no second view. Two stacked dialogs would fight over Tab, and one
  // Escape would close both.
  if (useContext(InsideFullView)) return <div className="rich-answer-expandable" style={style}>{children}</div>;
  return (
    <div className="rich-answer-expandable" style={style}>
      {children}
      <button type="button" className="rich-answer-btn is-quiet is-icon rich-answer-expand" aria-label={t('richAnswer.expand')} title={t('richAnswer.expand')} onClick={() => setOpen(true)}>
        <Maximize2 size={14} aria-hidden="true" />
      </button>
      {open && <RichExpandedDialog label={label} body={body} onClose={() => setOpen(false)} />}
    </div>
  );
}

function RichExpandedDialog({ label, body, onClose }: { label: string; body: (width?: number) => ReactNode; onClose: () => void }) {
  const { t } = useI18n();
  const [width, setWidth] = useState<number>();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const measured = useRef<HTMLDivElement>(null);
  const titleId = useId();
  // Keeps Tab inside the panel, closes on Escape and hands focus back to the opener.
  useModalFocusScope(panel, onClose, close);
  useLayoutEffect(() => {
    const element = measured.current;
    if (!element) return;
    const measure = () => setWidth(element.clientWidth || undefined);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return createPortal(
    <div className="nara-modal-backdrop rich-answer-expanded-backdrop" role="dialog" aria-modal="true" aria-labelledby={label ? titleId : undefined} aria-label={label ? undefined : t('richAnswer.expand')}>
      <div ref={panel} className="rich-answer-expanded" tabIndex={-1}>
        <div className="rich-answer-expanded-head">
          <div id={titleId} className="rich-answer-heading">{label}</div>
          <button ref={close} type="button" className="rich-answer-btn is-quiet is-icon" aria-label={t('richAnswer.close')} title={t('richAnswer.close')} onClick={onClose}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <div ref={measured} className="rich-answer rich-answer-expanded-body">
          <InsideFullView.Provider value={true}>{body(width)}</InsideFullView.Provider>
        </div>
      </div>
    </div>,
    document.body,
  );
}
