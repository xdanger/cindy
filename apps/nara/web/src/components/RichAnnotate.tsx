/**
 * Image annotation for answers, ported from Cindy Desktop
 * (`apps/desktop/src/renderer/components/chat/RichAnnotate.tsx`). Marks are data (normalized
 * 0–1) bound like any input, so a button can send or submit them. Nothing here talks to the
 * model or a plugin.
 *
 * Where it departs from Desktop: a mark has to start on the image, the mark limit holds while
 * drawing, undo history resets when another view of the same marks edits them, an image that
 * fails to load says so, and zooming is left to the buttons and keys (Ctrl+wheel also zooms
 * the page in a browser).
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import {
  ArrowUpRight, Crosshair, Hand, Image as ImageIcon, Loader2, Maximize, Minus, MousePointer2, Pencil, Plus, Redo2, Square, Trash2, Undo2,
} from 'lucide-react';
import {
  richMarks, richMarksValue, richMarkTools, richNextMarkId, richStageHeight, richString,
  type RichData, type RichMark, type RichMarkType, type RichNode,
} from '@cindy/maker-shared/rich-answer';
import { api } from '../api';
import { applyBrowserDownloadSizeCap, resolveDesktopMediaTarget, type ResolvedDesktopMediaTarget } from '../desktopMedia';
import { useI18n, type MessageKey } from '../i18n';
import type { MarkdownMediaContext } from './MarkdownProse';

type Tool = 'select' | 'pan' | RichMarkType;
const TOOL_ICONS: Record<Tool, ReactNode> = {
  select: <MousePointer2 size={14} aria-hidden="true" />,
  pan: <Hand size={14} aria-hidden="true" />,
  point: <Crosshair size={14} aria-hidden="true" />,
  box: <Square size={14} aria-hidden="true" />,
  brush: <Pencil size={14} aria-hidden="true" />,
  arrow: <ArrowUpRight size={14} aria-hidden="true" />,
};
const TOOL_LABELS: Record<Tool, MessageKey> = {
  select: 'richAnswer.annotate.select',
  pan: 'richAnswer.annotate.pan',
  point: 'richAnswer.annotate.point',
  box: 'richAnswer.annotate.box',
  brush: 'richAnswer.annotate.brush',
  arrow: 'richAnswer.annotate.arrow',
};
const SHORTCUTS: Record<string, Tool> = { v: 'select', h: 'pan', p: 'point', r: 'box', b: 'brush', a: 'arrow' };
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

export function RichAnnotate({ node, src, value, onChange, mediaContext }: {
  node: RichNode;
  src: string | null;
  value: RichData | undefined;
  onChange: (marks: RichMark[]) => void;
  mediaContext?: MarkdownMediaContext;
}) {
  const { t } = useI18n();
  const unavailable = <p className="rich-answer-caption" role="status">{t('richAnswer.annotate.imageUnavailable')}</p>;
  if (!src) return unavailable;
  // Keyed by the image: a corrected source starts a fresh canvas instead of keeping the old one's failure.
  const canvas = (url: string) => <AnnotateCanvas key={url} node={node} url={url} value={value} onChange={onChange} />;
  const target = resolveDesktopMediaTarget(src, mediaContext, { kindHint: 'image' });
  if (target.kind === 'direct-image') return canvas(target.url);
  if (target.kind === 'desktop-image' && mediaContext?.executorId)
    return <DeviceImage key={target.fetchUrl} target={target} executorId={mediaContext.executorId} executorOnline={mediaContext.executorOnline}>{canvas}</DeviceImage>;
  return unavailable;
}

type LoadedImage = { url: string; revoke?: () => void };
type ImageLoad = { promise: Promise<LoadedImage>; holders: number; abort: AbortController };

/**
 * Full images fetched for annotation, shared while any canvas shows them. The inline canvas
 * and its full view are two components over the same picture; without this, each opening of
 * the full view would transfer the whole image from the device again.
 */
const imageLoads = new Map<string, ImageLoad>();

function holdImageLoad(key: string, start: (signal: AbortSignal) => Promise<LoadedImage>): { promise: Promise<LoadedImage>; release: () => void } {
  let load = imageLoads.get(key);
  if (!load) {
    const abort = new AbortController();
    const created: ImageLoad = { promise: start(abort.signal), holders: 0, abort };
    // A failed load is forgotten, so the next attempt starts over.
    created.promise.catch(() => {
      if (imageLoads.get(key) === created) imageLoads.delete(key);
    });
    imageLoads.set(key, created);
    load = created;
  }
  const held = load;
  held.holders += 1;
  let released = false;
  return {
    promise: held.promise,
    release: () => {
      if (released) return;
      released = true;
      held.holders -= 1;
      if (held.holders > 0) return;
      if (imageLoads.get(key) === held) imageLoads.delete(key);
      held.abort.abort();
      void held.promise.then((image) => image.revoke?.()).catch(() => undefined);
    },
  };
}

/**
 * An image on the device. One inside the thread's folder loads on its own once its canvas is
 * on screen, like the same image in Markdown; one outside it is fetched only when the viewer asks.
 */
function DeviceImage({ target, executorId, executorOnline, children }: {
  target: Extract<ResolvedDesktopMediaTarget, { kind: 'desktop-image' }>;
  executorId: string;
  executorOnline: boolean;
  children: (url: string) => ReactNode;
}) {
  const { t } = useI18n();
  const automatic = target.autoPreview ? target.previewFetchUrl : undefined;
  // An explicit click asks for the original file, which may be larger than the preview allows.
  const original = applyBrowserDownloadSizeCap(target.fetchUrl);
  const keyOf = (url: string) => `${executorId}\0${url}`;
  const [state, setState] = useState<{ status: 'idle' | 'loading' | 'failed' } | { status: 'ready'; url: string }>({ status: 'idle' });
  const held = useRef<{ release: () => void } | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const load = (url: string) => {
    held.current?.release();
    // The full image, not a thumbnail: marks are placed while zoomed in.
    const hold = holdImageLoad(keyOf(url), async (signal) => {
      const fetched = await api.fetchRemoteMedia(executorId, url, { thumbnail: false, signal });
      return { url: fetched.url, revoke: fetched.revoke };
    });
    held.current = hold;
    setState({ status: 'loading' });
    hold.promise.then(
      (image) => {
        if (held.current === hold) setState({ status: 'ready', url: image.url });
      },
      () => {
        if (held.current !== hold) return;
        hold.release();
        held.current = null;
        setState({ status: 'failed' });
      },
    );
  };
  const loadRef = useRef(load);
  loadRef.current = load;
  // What this canvas holds is given back only when it goes away, not when the device's
  // connection state flips while the image is on screen.
  useEffect(() => () => {
    held.current?.release();
    held.current = null;
  }, []);
  const pending = state.status === 'idle';
  useEffect(() => {
    if (!pending) return;
    // Another canvas over the same picture already has it: join that load, no transfer.
    const loaded = [original, automatic].find((url) => url && imageLoads.has(keyOf(url)));
    if (loaded) {
      loadRef.current(loaded);
      return;
    }
    const element = host.current;
    if (!automatic || !executorOnline || !element) return;
    // Only once it is on screen: a canvas in a tab the viewer never opens transfers nothing.
    if (typeof IntersectionObserver === 'undefined') {
      loadRef.current(automatic);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      loadRef.current(automatic);
    });
    observer.observe(element);
    return () => observer.disconnect();
    // Re-runs when the device comes back online, so an image that could not start then does now.
  }, [automatic, original, executorOnline, pending]);
  if (state.status === 'ready') return <>{children(state.url)}</>;
  const busy = state.status === 'loading';
  return (
    <div ref={host} className="rich-answer-layout rich-answer-stack">
      <button type="button" className="rich-answer-btn is-quiet rich-answer-device-media" disabled={busy || !executorOnline} aria-busy={busy || undefined}
        title={target.fileName} onClick={() => load(original)}>
        {busy ? <span className="nara-spin" aria-hidden="true"><Loader2 size={14} /></span> : <ImageIcon size={14} aria-hidden="true" />}
        <span>{target.fileName}</span>
      </button>
      {state.status === 'failed' && <p className="rich-answer-caption" role="alert">{t('richAnswer.annotate.imageUnavailable')}</p>}
    </div>
  );
}

function AnnotateCanvas({ node, url, value, onChange }: {
  node: RichNode; url: string; value: RichData | undefined; onChange: (marks: RichMark[]) => void;
}) {
  const { t } = useI18n();
  const marks = useMemo(() => richMarks(value), [value]);
  const tools = richMarkTools(node);
  const [tool, setTool] = useState<Tool>(tools[0]);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [stageWidth, setStageWidth] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [draft, setDraft] = useState<RichMark | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);
  const [past, setPast] = useState<RichMark[][]>([]);
  const [future, setFuture] = useState<RichMark[][]>([]);
  const imageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);
  const stageRef = (element: HTMLDivElement | null) => {
    if (element && element.clientWidth !== stageWidth) setStageWidth(element.clientWidth);
  };
  // Fit inside the stage first; zoom multiplies the fitted size.
  const stageHeight = richStageHeight(natural, stageWidth, 480, 200);
  const fit = natural && stageWidth ? Math.min(1, stageWidth / natural.w, stageHeight / natural.h) : 1;
  const scale = fit * zoom;
  const width = natural ? natural.w * scale : 0, height = natural ? natural.h * scale : 0;

  // Another view of the same marks (the full view beside the inline one) may edit them. This
  // view's history then no longer leads back to what is shown, so it starts over instead of
  // undoing the other view's edits along with its own.
  const ownEdit = useRef<string | null>(null);
  const shownMarks = JSON.stringify(marks);
  useEffect(() => {
    if (ownEdit.current === shownMarks) return;
    ownEdit.current = shownMarks;
    setPast([]);
    setFuture([]);
  }, [shownMarks]);
  const apply = (next: RichMark[]) => {
    ownEdit.current = JSON.stringify(richMarks(richMarksValue(next)));
    onChange(next);
  };
  const commit = (next: RichMark[]) => {
    // What is saved is what can be shown: a mark past the limit would be sent unseen.
    if (richMarks(richMarksValue(next)).length < next.length) return;
    setPast((list) => [...list.slice(-49), marks]);
    setFuture([]);
    apply(next);
  };
  const undo = () => {
    if (!past.length) return;
    setFuture((list) => [marks, ...list]);
    apply(past[past.length - 1]);
    setPast((list) => list.slice(0, -1));
  };
  const redo = () => {
    if (!future.length) return;
    setPast((list) => [...list, marks]);
    apply(future[0]);
    setFuture((list) => list.slice(1));
  };
  const remove = () => {
    if (!selected) return;
    commit(marks.filter((mark) => mark.id !== selected));
    setSelected(null);
  };
  const zoomBy = (direction: 1 | -1) => {
    const steps = direction > 0 ? ZOOM_STEPS.filter((z) => z > zoom + 1e-6) : ZOOM_STEPS.filter((z) => z < zoom - 1e-6).reverse();
    if (steps.length) setZoom(steps[0]);
  };
  const reset = () => { setZoom(1); setOffset({ x: 0, y: 0 }); };

  // A stroke that runs off the image is clamped to its edge; a mark cannot start outside it,
  // or a click on the stage's padding would be sent as a click on the picture.
  const point = (event: PointerEvent, start = false) => {
    const rect = imageRef.current?.getBoundingClientRect();
    if (!rect || !rect.width || !rect.height) return null;
    const x = (event.clientX - rect.left) / rect.width, y = (event.clientY - rect.top) / rect.height;
    if (start && (x < 0 || x > 1 || y < 0 || y > 1)) return null;
    const clamp = (n: number) => Math.min(1, Math.max(0, n));
    return { x: clamp(x), y: clamp(y) };
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    const markId = (event.target as Element).closest('[data-mark]')?.getAttribute('data-mark');
    if (tool === 'select') { setSelected(markId ?? null); return; }
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (tool === 'pan' || event.button === 1) {
      drag.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
      return;
    }
    const at = point(event, true);
    if (!at) return;
    const id = richNextMarkId(marks);
    if (tool === 'point') { commit([...marks, { id, type: 'point', ...at }]); setSelected(id); return; }
    if (tool === 'box') setDraft({ id, type: 'box', ...at, w: 0, h: 0 });
    if (tool === 'arrow') setDraft({ id, type: 'arrow', ...at, x2: at.x, y2: at.y });
    if (tool === 'brush') setDraft({ id, type: 'brush', ...at, points: [[at.x, at.y]] });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current) {
      setOffset({ x: drag.current.ox + event.clientX - drag.current.x, y: drag.current.oy + event.clientY - drag.current.y });
      return;
    }
    if (!draft) return;
    const at = point(event);
    if (!at) return;
    if (draft.type === 'box') setDraft({ ...draft, w: at.x - draft.x, h: at.y - draft.y });
    if (draft.type === 'arrow') setDraft({ ...draft, x2: at.x, y2: at.y });
    if (draft.type === 'brush') {
      const last = draft.points![draft.points!.length - 1];
      if (Math.hypot(at.x - last[0], at.y - last[1]) > 0.004 && draft.points!.length < 400)
        setDraft({ ...draft, points: [...draft.points!, [at.x, at.y]] });
    }
  };
  const onPointerUp = () => {
    drag.current = null;
    if (!draft) return;
    let mark: RichMark | null = draft;
    if (draft.type === 'box') {
      // Store the box from its top-left corner whichever way it was dragged.
      const w = draft.w ?? 0, h = draft.h ?? 0;
      mark = Math.abs(w) > 0.005 && Math.abs(h) > 0.005
        ? { ...draft, x: w < 0 ? draft.x + w : draft.x, y: h < 0 ? draft.y + h : draft.y, w: Math.abs(w), h: Math.abs(h) } : null;
    }
    if (draft.type === 'arrow' && Math.hypot((draft.x2 ?? 0) - draft.x, (draft.y2 ?? 0) - draft.y) < 0.01) mark = null;
    if (draft.type === 'brush' && (draft.points?.length ?? 0) < 2) mark = null;
    setDraft(null);
    if (mark) { commit([...marks, mark]); setSelected(mark.id); }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.target as Element).closest('input, textarea')) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (mod && key === 'z') { event.preventDefault(); if (event.shiftKey) redo(); else undo(); return; }
    if (mod && key === 'y') { event.preventDefault(); redo(); return; }
    if (mod) return;
    if ((key === 'delete' || key === 'backspace') && selected) { event.preventDefault(); remove(); return; }
    if (key === '+' || key === '=') { event.preventDefault(); zoomBy(1); return; }
    if (key === '-') { event.preventDefault(); zoomBy(-1); return; }
    if (key === '0') { event.preventDefault(); reset(); return; }
    const next = SHORTCUTS[key];
    if (next && (next === 'select' || next === 'pan' || tools.includes(next))) { event.preventDefault(); setTool(next); }
  };

  const shown = draft ? [...marks, draft] : marks;
  const label = richString(node, 'label', richString(node, 'alt'));
  if (broken) return <p className="rich-answer-caption" role="status">{t('richAnswer.annotate.imageUnavailable')}</p>;
  const toolButton = (name: Tool) => (
    <button key={name} type="button" className="rich-answer-btn is-quiet is-icon" aria-pressed={tool === name}
      aria-label={t(TOOL_LABELS[name])} title={t(TOOL_LABELS[name])} onClick={() => setTool(name)}>
      {TOOL_ICONS[name]}
    </button>
  );
  return (
    <div className="rich-annotate" tabIndex={0} onKeyDown={onKeyDown} aria-label={label || undefined} role="group">
      <div className="rich-annotate-toolbar">
        <div className="rich-annotate-tools">
          <button type="button" className="rich-answer-btn is-quiet is-icon" disabled={!past.length}
            aria-label={t('richAnswer.annotate.undo')} title={t('richAnswer.annotate.undo')} onClick={undo}><Undo2 size={14} aria-hidden="true" /></button>
          <button type="button" className="rich-answer-btn is-quiet is-icon" disabled={!future.length}
            aria-label={t('richAnswer.annotate.redo')} title={t('richAnswer.annotate.redo')} onClick={redo}><Redo2 size={14} aria-hidden="true" /></button>
        </div>
        <div className="rich-annotate-tools">
          {(['select', 'pan', ...tools] as Tool[]).map(toolButton)}
          <button type="button" className="rich-answer-btn is-quiet is-icon" disabled={!selected}
            aria-label={t('richAnswer.annotate.remove')} title={t('richAnswer.annotate.remove')} onClick={remove}><Trash2 size={14} aria-hidden="true" /></button>
        </div>
        <div className="rich-annotate-tools">
          <button type="button" className="rich-answer-btn is-quiet is-icon" aria-label={t('richAnswer.annotate.zoomOut')}
            title={t('richAnswer.annotate.zoomOut')} onClick={() => zoomBy(-1)}><Minus size={14} aria-hidden="true" /></button>
          <output className="rich-annotate-zoom">{natural ? `${Math.round(scale * 100)}%` : '—'}</output>
          <button type="button" className="rich-answer-btn is-quiet is-icon" aria-label={t('richAnswer.annotate.zoomIn')}
            title={t('richAnswer.annotate.zoomIn')} onClick={() => zoomBy(1)}><Plus size={14} aria-hidden="true" /></button>
          <button type="button" className="rich-answer-btn is-quiet is-icon" aria-label={t('richAnswer.annotate.fit')}
            title={t('richAnswer.annotate.fit')} onClick={reset}><Maximize size={14} aria-hidden="true" /></button>
        </div>
      </div>
      <div ref={stageRef} className="rich-annotate-stage" data-tool={tool} style={{ height: stageHeight }}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={onPointerUp}>
        <div ref={imageRef} className="rich-annotate-image"
          style={{ width, height, transform: `translate(${offset.x}px, ${offset.y}px)` }}>
          <img src={url} alt={richString(node, 'alt')} draggable={false} onError={() => setBroken(true)}
            onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth || 1, h: event.currentTarget.naturalHeight || 1 })} />
          {natural && (
            <svg viewBox={`0 0 ${natural.w} ${natural.h}`} preserveAspectRatio="none" aria-hidden="true">
              {/* A light underlay keeps marks readable on dark and light photos alike. */}
              {shown.map((mark) => <MarkShape key={`${mark.id}-halo`} halo mark={mark} w={natural.w} h={natural.h} scale={scale} selected={mark.id === selected} />)}
              {shown.map((mark) => <MarkShape key={mark.id} mark={mark} w={natural.w} h={natural.h} scale={scale} selected={mark.id === selected} />)}
            </svg>
          )}
          {natural && shown.map((mark) => (
            <span key={mark.id} className="rich-annotate-label" data-mark={mark.id} data-selected={mark.id === selected || undefined}
              style={{ left: `${mark.x * 100}%`, top: `${mark.y * 100}%` }}>{mark.id}</span>
          ))}
        </div>
      </div>
      {label && <div className="rich-answer-caption">{label}</div>}
    </div>
  );
}

/** Drawn in image pixels; strokes keep their on-screen width at any zoom. */
function MarkShape({ mark, w, h, scale, selected, halo = false }: { mark: RichMark; w: number; h: number; scale: number; selected: boolean; halo?: boolean }) {
  const common = { 'data-mark': mark.id, 'data-selected': selected || undefined, vectorEffect: 'non-scaling-stroke' as const, className: halo ? 'rich-annotate-halo' : 'rich-annotate-mark' };
  if (mark.type === 'point') return <circle {...common} cx={mark.x * w} cy={mark.y * h} r={(halo ? 7 : 5) / scale} />;
  if (mark.type === 'box') {
    const bw = mark.w ?? 0, bh = mark.h ?? 0;
    return <rect {...common} fill="none" x={(bw < 0 ? mark.x + bw : mark.x) * w}
      y={(bh < 0 ? mark.y + bh : mark.y) * h} width={Math.abs(bw) * w} height={Math.abs(bh) * h} />;
  }
  if (mark.type === 'brush')
    return <polyline {...common} fill="none" points={(mark.points ?? []).map(([x, y]) => `${x * w},${y * h}`).join(' ')} />;
  const x1 = mark.x * w, y1 = mark.y * h, x2 = (mark.x2 ?? mark.x) * w, y2 = (mark.y2 ?? mark.y) * h;
  const angle = Math.atan2(y2 - y1, x2 - x1), head = 12 / scale;
  const wing = (side: 1 | -1) => `${x2 - head * Math.cos(angle - side * 0.45)},${y2 - head * Math.sin(angle - side * 0.45)}`;
  return (
    <g {...common}>
      <line x1={x1} y1={y1} x2={x2} y2={y2} vectorEffect="non-scaling-stroke" />
      <polyline fill="none" points={`${wing(1)} ${x2},${y2} ${wing(-1)}`} vectorEffect="non-scaling-stroke" />
    </g>
  );
}
