/**
 * Answer parts that need something heavier than plain DOM: formulas (KaTeX) and diagrams
 * (Mermaid) load their library on first use, device video and audio fetch their bytes on a
 * click, and `expand` opens a part over the window.
 */
import { Loader2, Maximize2, Play, X } from 'lucide-react';
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { repairMermaidSource } from '@cindy/maker-shared/mermaid-autofix';
import { api } from '../api';
import { applyBrowserDownloadSizeCap } from '../desktopMedia';
import { useI18n } from '../i18n';
import { DesktopFileDownloadButton, DesktopVideoPreview, isManagedVideoUrl } from './DesktopMediaViews';
import { useModalFocusScope } from './ThreadActionModals';

type Katex = (typeof import('katex'))['default'];
type Mermaid = (typeof import('mermaid'))['default'];

let katexLoading: Promise<Katex> | null = null;
const loadKatex = (): Promise<Katex> =>
  (katexLoading ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')]).then(([mod]) => mod.default));

let mermaidLoading: Promise<Mermaid> | null = null;
const loadMermaid = (): Promise<Mermaid> => (mermaidLoading ??= import('mermaid').then((mod) => mod.default));

/** Source stays readable while the library loads, while a formula or diagram is still being
 * written, and whenever it cannot be drawn. */
function PartSource({ text, busy }: { text: string; busy: boolean }) {
  return (
    <pre className="rich-answer-part-source" aria-busy={busy || undefined}>
      {busy && (
        <span className="nara-spin rich-answer-part-busy" aria-hidden="true">
          <Loader2 size={12} />
        </span>
      )}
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

const systemDark = (): MediaQueryList | null =>
  typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-color-scheme: dark)') : null;

/** Nara marks an explicit choice on the root element; with none, the system setting decides. */
function isDark(): boolean {
  const chosen = document.documentElement.getAttribute('data-theme');
  return chosen ? chosen === 'dark' : Boolean(systemDark()?.matches);
}

/** Follows the light / dark switch, whether the viewer flips it in Nara or in the system. */
function useDarkTheme(): boolean {
  const [dark, setDark] = useState(isDark);
  useEffect(() => {
    const update = () => setDark(isDark());
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const system = systemDark();
    system?.addEventListener('change', update);
    return () => {
      observer.disconnect();
      system?.removeEventListener('change', update);
    };
  }, []);
  return dark;
}

// Mermaid keeps one global configuration, so diagrams are drawn one at a time.
let mermaidQueue: Promise<unknown> = Promise.resolve();

async function drawMermaid(mermaid: Mermaid, id: string, source: string, dark: boolean): Promise<string> {
  mermaid.initialize({
    startOnLoad: false,
    // Labels are sanitized and cannot carry scripts, links or raw HTML.
    securityLevel: 'strict',
    theme: dark ? 'dark' : 'default',
    suppressErrorRendering: true,
  });
  await mermaid.parse(source);
  return (await mermaid.render(id, source)).svg;
}

export function RichDiagram({ text }: { text: string }) {
  const id = `rich-diagram-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const dark = useDarkTheme();
  const [drawn, setDrawn] = useState<{ key: string; svg: string | null } | null>(null);
  const key = `${dark}\0${text}`;
  useEffect(() => {
    let alive = true;
    const source = text.trim();
    const done = (svg: string | null) => {
      if (alive) setDrawn({ key, svg });
    };
    if (!source) {
      done(null);
      return;
    }
    mermaidQueue = mermaidQueue
      .then(() => loadMermaid())
      .then(async (mermaid) => {
        if (!alive) return;
        try {
          done(await drawMermaid(mermaid, id, source, dark));
        } catch {
          // Common slips in model-written diagrams have deterministic repairs.
          const repaired = repairMermaidSource(source);
          if (!repaired || repaired === source) throw new Error('diagram');
          done(await drawMermaid(mermaid, id, repaired, dark));
        }
      })
      .catch(() => done(null));
    return () => {
      alive = false;
    };
  }, [id, key, text, dark]);
  const current = drawn?.key === key ? drawn : null;
  if (!current?.svg) return <PartSource text={text} busy={!current} />;
  return <div className="rich-answer-diagram" dangerouslySetInnerHTML={{ __html: current.svg }} />;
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
    api
      .fetchRemoteMedia(executorId, applyBrowserDownloadSizeCap(fetchUrl), { thumbnail: false, signal: controller.signal })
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
        ? <span className="nara-spin" aria-hidden="true"><Loader2 size={14} /></span>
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
