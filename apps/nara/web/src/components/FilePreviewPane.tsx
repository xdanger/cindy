import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import {
  AlertCircle,
  Check,
  Code2,
  Copy,
  Download,
  Eye,
  File as FileIcon,
  FileArchive,
  FileAudio,
  FileCode,
  FileSpreadsheet,
  FileText,
  FileVideo,
  Image as ImageIcon,
  Loader2,
  WrapText,
  X,
} from 'lucide-react';
import { extractFileExt, formatAttachmentBytes } from '../attachments';
import { downloadDesktopMedia, downloadResolvedUrl } from '../desktopMedia';
import { SOURCE_CHUNK_LINES, highlightSource, languageForFile, type SourceLine } from '../fileHighlight';
import { sourceTokenNodes } from './SourceTokens';
import {
  FILE_PREVIEW_MAX_BYTES,
  FilePreviewGoneError,
  FilePreviewOversizeError,
  HTML_PREVIEW_MAX_BYTES,
  MARKDOWN_RENDER_MAX_CHARS,
  loadFilePreviewContent,
  prepareHtmlPreviewSrcDoc,
  resolveFileTabTarget,
  tableDelimiterFor,
  type FilePreviewTarget,
} from '../filePreview';
import { parseDelimitedText } from '../fileTable';
import { useI18n } from '../i18n';
import type { ThreadFeatureTab } from '../threadTabs';
import { MarkdownProse, type MarkdownMediaContext } from './MarkdownProse';

export const FILE_PREVIEW_FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

/** A file shown again is read again only when the last read is at least this old. */
const REVALIDATE_MIN_INTERVAL_MS = 2_000;

type LoadState =
  | { phase: 'loading' }
  | { phase: 'text'; text: string; bytes: Uint8Array; mimeType: string }
  /** Nothing to draw: the reason is shown with a download when the device can still send the file. */
  | { phase: 'unavailable'; reason: 'offline' | 'oversize' | 'binary' | 'failed' };

const ARCHIVE_EXTS: ReadonlySet<string> = new Set(['.zip', '.gz', '.tgz', '.tar', '.tar.gz', '.bz2', '.xz', '.7z', '.rar']);
const SHEET_EXTS: ReadonlySet<string> = new Set(['.csv', '.tsv', '.tab', '.xls', '.xlsx', '.numbers']);
const PROSE_EXTS: ReadonlySet<string> = new Set(['.md', '.markdown', '.mdx', '.txt', '.log', '.pdf', '.doc', '.docx', '.pages', '.rtf']);
const VIDEO_EXTS: ReadonlySet<string> = new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi', '.m4v']);
const AUDIO_EXTS: ReadonlySet<string> = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.flac', '.opus']);
const IMAGE_EXTS: ReadonlySet<string> = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico', '.avif', '.heic', '.tiff']);
const OPAQUE_EXTS: ReadonlySet<string> = new Set(['.exe', '.dll', '.so', '.dylib', '.bin', '.wasm', '.class', '.jar', '.dmg', '.iso', '.sqlite', '.db', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.psd', '.key', '.ppt', '.pptx']);

/** The icon a file is known by in a tab and at the head of its viewer. */
export function FileGlyph({ fileName, size = 14 }: { fileName: string; size?: number }) {
  const ext = extractFileExt(fileName);
  if (PROSE_EXTS.has(ext)) return <FileText size={size} />;
  if (SHEET_EXTS.has(ext)) return <FileSpreadsheet size={size} />;
  if (ARCHIVE_EXTS.has(ext)) return <FileArchive size={size} />;
  if (IMAGE_EXTS.has(ext)) return <ImageIcon size={size} />;
  if (VIDEO_EXTS.has(ext)) return <FileVideo size={size} />;
  if (AUDIO_EXTS.has(ext)) return <FileAudio size={size} />;
  if (OPAQUE_EXTS.has(ext)) return <FileIcon size={size} />;
  return <FileCode size={size} />;
}

/**
 * Finds the heading a document's own contents list links to. Anchors follow GitHub: the heading
 * text in lower case with punctuation dropped, numbered `-1`, `-2`… until no earlier heading has it.
 */
function findHeading(headings: Iterable<Element>, anchor: string): Element | undefined {
  const taken = new Map<string, number>();
  for (const heading of headings) {
    const base = (heading.textContent ?? '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s/g, '-');
    let slug = base;
    while (taken.has(slug)) {
      const next = (taken.get(base) ?? 0) + 1;
      taken.set(base, next);
      slug = `${base}-${next}`;
    }
    taken.set(slug, 0);
    if (slug === anchor) return heading;
  }
  return undefined;
}

function splitSourceLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  // A final newline ends the last line rather than starting an empty one.
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Whether this browser tab is the one in front. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden');
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

// ─── Source ──────────────────────────────────────────────────────────────────

/**
 * A file up to this many lines has every line in the page, so the browser's own find reaches all of
 * it. A longer one keeps only the chunks near the view: its line count, not its size, is what
 * would otherwise stall the page.
 */
const SOURCE_MOUNT_ALL_MAX_LINES = 10_000;
/** How far outside the view a chunk of a long file is still kept drawn. */
const SOURCE_KEEP_MARGIN_PX = 1_600;

const SourceChunk = memo(function SourceChunk({
  index,
  lines,
  start,
  end,
  tokens,
  parked,
  parkedHeight,
  target,
}: {
  index: number;
  lines: readonly string[];
  start: number;
  end: number;
  tokens: readonly SourceLine[] | undefined;
  /** Far from view in a long file: the chunk keeps its place and draws no lines. */
  parked: boolean;
  /** The height the chunk had when it was last drawn, if it has been. */
  parkedHeight: number | undefined;
  target?: number;
}) {
  if (parked) {
    return (
      <div
        className="nara-src-chunk is-parked"
        data-chunk={index}
        style={{
          ['--nara-src-chunk-lines' as string]: end - start,
          blockSize: parkedHeight === undefined ? undefined : `${parkedHeight}px`,
        }}
      />
    );
  }
  const rows: ReactNode[] = [];
  for (let i = start; i < end; i += 1) {
    const colored = tokens?.[i - start];
    rows.push(
      <div
        key={i}
        className={i === target ? 'nara-src-line is-target' : 'nara-src-line'}
        // Line numbers are counted in CSS. Each chunk restarts the count at its own first line,
        // so one left undrawn off screen does not renumber the lines after it.
        style={i === start ? { counterReset: `nara-src-line ${start}` } : undefined}
      >
        {colored ? sourceTokenNodes(colored) : lines[i]}
      </div>,
    );
  }
  return (
    <div className="nara-src-chunk" data-chunk={index} style={{ ['--nara-src-chunk-lines' as string]: end - start }}>
      {rows}
    </div>
  );
});

const FIRST_CHUNK_ONLY: ReadonlySet<number> = new Set([0]);

/**
 * A file as numbered source. The text is on screen at once; colours follow a chunk at a time.
 * Chunks off screen are not painted until scrolled to, and in a very long file are not in the page
 * at all, so a long file opens as fast as a short one.
 */
function FileSourceView({
  text,
  language,
  wrap,
  targetLine,
}: {
  text: string;
  language: string | null;
  wrap: boolean;
  targetLine?: number;
}) {
  const lines = useMemo(() => splitSourceLines(text), [text]);
  const target = targetLine !== undefined && targetLine <= lines.length ? targetLine - 1 : undefined;
  const targetChunk = target === undefined ? undefined : Math.floor(target / SOURCE_CHUNK_LINES);
  const [colored, setColored] = useState<{ lines: readonly string[]; chunks: readonly (SourceLine[] | undefined)[] }>({
    lines,
    chunks: [],
  });

  useEffect(() => {
    if (!language) return;
    const controller = new AbortController();
    void highlightSource({
      lang: language,
      lines,
      signal: controller.signal,
      onChunk: (chunkIndex, chunkLines) => {
        if (controller.signal.aborted) return;
        setColored((prev) => {
          const chunks = prev.lines === lines ? prev.chunks.slice() : [];
          chunks[chunkIndex] = chunkLines;
          return { lines, chunks };
        });
      },
    });
    return () => controller.abort();
  }, [language, lines]);

  // Colours of an earlier text are never drawn over a newer one.
  const chunks = language && colored.lines === lines ? colored.chunks : [];
  const chunkCount = Math.ceil(lines.length / SOURCE_CHUNK_LINES);
  const gutterDigits = String(lines.length).length;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const virtual = lines.length > SOURCE_MOUNT_ALL_MAX_LINES && typeof IntersectionObserver !== 'undefined';
  // The chunks near the view, for one text and one way of laying it out. A chunk's height is
  // remembered when it is put away, so the lines after it stay where they were.
  const layout = useMemo(() => ({ lines, wrap }), [lines, wrap]);
  const [near, setNear] = useState<{ layout: object; chunks: ReadonlySet<number> }>({
    layout,
    chunks: FIRST_CHUNK_ONLY,
  });
  const heightsRef = useRef<{ layout: object; byChunk: Map<number, number> }>({ layout, byChunk: new Map() });
  if (heightsRef.current.layout !== layout) heightsRef.current = { layout, byChunk: new Map() };
  const nearChunks = near.layout === layout ? near.chunks : FIRST_CHUNK_ONLY;

  useEffect(() => {
    const container = containerRef.current;
    if (!virtual || !container) return;
    const heights = heightsRef.current.byChunk;
    const observer = new IntersectionObserver(
      (entries) => {
        // A pane in a background tab has no layout: every chunk reports as out of view and as
        // having no height. Nothing is put away on that report, so the return finds the file as
        // it was left.
        if (!entries[0]?.rootBounds?.height) return;
        const changes = entries.map((entry) => {
          const index = Number((entry.target as HTMLElement).dataset.chunk);
          if (!entry.isIntersecting && !entry.target.classList.contains('is-parked')) {
            heights.set(index, entry.boundingClientRect.height);
          }
          return [index, entry.isIntersecting] as const;
        });
        setNear((prev) => {
          const current = prev.layout === layout ? prev.chunks : FIRST_CHUNK_ONLY;
          let next: Set<number> | null = null;
          for (const [index, intersecting] of changes) {
            if (current.has(index) === intersecting) continue;
            next ??= new Set(current);
            if (intersecting) next.add(index);
            else next.delete(index);
          }
          return next ? { layout, chunks: next } : prev.layout === layout ? prev : { layout, chunks: current };
        });
      },
      { root: container.closest('.nara-file-preview-body'), rootMargin: `${SOURCE_KEEP_MARGIN_PX}px 0px` },
    );
    for (const chunk of Array.from(container.children)) observer.observe(chunk);
    return () => observer.disconnect();
  }, [virtual, layout, chunkCount]);

  return (
    <div
      ref={containerRef}
      className={`nara-file-preview-source nara-src ${wrap ? 'is-wrap' : ''}`}
      style={{ ['--nara-src-digits' as string]: gutterDigits }}
    >
      {Array.from({ length: chunkCount }, (_, index) => {
        const parked = virtual && !nearChunks.has(index) && index !== targetChunk;
        return (
          <SourceChunk
            key={index}
            index={index}
            lines={lines}
            start={index * SOURCE_CHUNK_LINES}
            end={Math.min(lines.length, (index + 1) * SOURCE_CHUNK_LINES)}
            tokens={parked ? undefined : chunks[index]}
            parked={parked}
            parkedHeight={parked ? heightsRef.current.byChunk.get(index) : undefined}
            target={index === targetChunk ? target : undefined}
          />
        );
      })}
    </div>
  );
}

// ─── Table ───────────────────────────────────────────────────────────────────

function FileTableView({ text, delimiter }: { text: string; delimiter: string }) {
  const { t, locale } = useI18n();
  const table = useMemo(() => parseDelimitedText(text, delimiter), [text, delimiter]);
  const shown = table.rows.length;
  const count = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  return (
    <>
      <table className="nara-fp-table">
        <thead>
          <tr>
            <th className="nara-fp-table-index" aria-hidden="true" />
            {table.header.map((cell, column) => (
              <th key={column} className={table.numeric[column] ? 'is-num' : undefined} scope="col">
                {cell}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.slice(0, shown).map((row, index) => (
            <tr key={index}>
              <td className="nara-fp-table-index" aria-hidden="true">
                {index + 1}
              </td>
              {row.map((cell, column) => (
                <td key={column} className={table.numeric[column] ? 'is-num' : undefined}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {(table.totalRows > shown || table.totalColumns > table.header.length) && (
        // What is left out is said, so a cut table is never taken for the whole file.
        <div className="nara-fp-table-more">
          {[
            table.totalRows > shown &&
              t('filePreview.rowsShown', { shown: count.format(shown), total: count.format(table.totalRows) }),
            table.totalColumns > table.header.length &&
              t('filePreview.columnsShown', {
                shown: count.format(table.header.length),
                total: count.format(table.totalColumns),
              }),
          ]
            .filter(Boolean)
            .join(' · ')}
        </div>
      )}
    </>
  );
}

// ─── Document outline ────────────────────────────────────────────────────────

interface OutlineEntry {
  element: HTMLElement;
  text: string;
  depth: number;
}

const OUTLINE_MIN_HEADINGS = 3;

/**
 * The headings of the document beside it, with the one being read marked. It reads them from the
 * drawn document, so it follows whatever the Markdown renderer made of the text.
 */
function DocumentOutline({
  scrollerRef,
  articleRef,
  text,
}: {
  scrollerRef: RefObject<HTMLDivElement | null>;
  articleRef: RefObject<HTMLDivElement | null>;
  text: string;
}) {
  const { t } = useI18n();
  const [entries, setEntries] = useState<OutlineEntry[]>([]);
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    const article = articleRef.current;
    if (!article) return;
    const headings = Array.from(article.querySelectorAll<HTMLElement>('h1, h2, h3')).filter(
      (heading) => (heading.textContent ?? '').trim() !== '',
    );
    const top = headings.reduce((min, heading) => Math.min(min, Number(heading.tagName[1])), 6);
    setEntries(
      headings.map((element) => ({
        element,
        text: (element.textContent ?? '').trim(),
        depth: Number(element.tagName[1]) - top,
      })),
    );
  }, [articleRef, text]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || entries.length < OUTLINE_MIN_HEADINGS) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const line = scroller.getBoundingClientRect().top + 32;
      let index = 0;
      for (let i = 0; i < entries.length; i += 1) {
        if (entries[i]!.element.getBoundingClientRect().top <= line) index = i;
        else break;
      }
      setCurrent(index);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [scrollerRef, entries]);

  if (entries.length < OUTLINE_MIN_HEADINGS) return null;
  return (
    <nav className="nara-fp-outline" aria-label={t('filePreview.outline')}>
      {entries.map((entry, index) => (
        <button
          key={index}
          type="button"
          className={`nara-fp-outline-item ${index === current ? 'is-current' : ''}`}
          style={{ ['--nara-fp-outline-depth' as string]: entry.depth }}
          aria-current={index === current ? 'location' : undefined}
          title={entry.text}
          onClick={() =>
            entry.element.scrollIntoView({ block: 'start', behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
          }
        >
          {entry.text}
        </button>
      ))}
    </nav>
  );
}

// ─── Download ────────────────────────────────────────────────────────────────

type DownloadStatus = 'idle' | 'downloading' | 'done' | 'error';

/**
 * Saving the file: from the bytes already read when there are any, so what is saved is what is
 * shown, otherwise by asking the device for it.
 */
function useFileDownload(
  target: FilePreviewTarget,
  executorId: string,
  executorOnline: boolean,
  loaded: { bytes: Uint8Array; mimeType: string; html: boolean } | null,
) {
  const [status, setStatus] = useState<DownloadStatus>('idle');
  const abortRef = useRef<AbortController | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    },
    [],
  );

  const settle = (next: DownloadStatus) => {
    setStatus(next);
    if (settleTimerRef.current !== null) clearTimeout(settleTimerRef.current);
    settleTimerRef.current =
      next === 'done' ? setTimeout(() => setStatus('idle'), 1800) : null;
  };

  const start = () => {
    if (status === 'downloading') return;
    if (loaded) {
      const mimeType = loaded.mimeType || (loaded.html ? 'text/html' : 'text/plain');
      const objectUrl = URL.createObjectURL(new Blob([loaded.bytes as BlobPart], { type: mimeType }));
      void downloadResolvedUrl(objectUrl, target.fileName, { mimeType })
        .then(
          () => settle('done'),
          () => settle('error'),
        )
        .finally(() => {
          window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
        });
      return;
    }
    if (!executorOnline) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    settle('downloading');
    downloadDesktopMedia({ executorId, fetchUrl: target.fetchUrl, fileName: target.fileName, signal: controller.signal }).then(
      () => {
        if (!controller.signal.aborted) settle('done');
      },
      () => {
        if (!controller.signal.aborted) settle('error');
      },
    );
  };

  return { status, start, disabled: status === 'downloading' || (!loaded && !executorOnline) };
}

function DownloadStatusIcon({ status, size }: { status: DownloadStatus; size: number }) {
  if (status === 'downloading') {
    return (
      <span className="nara-spin nara-fp-download-state" aria-hidden="true">
        <Loader2 size={size} />
      </span>
    );
  }
  if (status === 'done') return <Check size={size} className="nara-fp-download-done" />;
  if (status === 'error') return <AlertCircle size={size} className="nara-fp-download-error" />;
  return <Download size={size} />;
}

// ─── Pane ────────────────────────────────────────────────────────────────────

/**
 * A file, drawn the way its kind is read: Markdown as a document with its outline, CSV as a table,
 * HTML running in a sandbox, anything else textual as numbered, coloured source. A file that is not
 * text says so and offers the download, which every file has in the bar above it.
 *
 * It is the whole content of a thread's file tab and of the viewer opened over a thread that has no
 * tabs. Mount it per file: the file is read from the device on mount and dropped on unmount.
 */
export function FilePreviewPane({
  target,
  mediaContext,
  active = true,
  agentRunning = false,
  onClose,
  closeBtnRef,
  lineRequest,
}: {
  target: FilePreviewTarget;
  mediaContext: MarkdownMediaContext;
  /** In front in its thread. A pane kept in a background tab asks the device for nothing. */
  active?: boolean;
  /** The agent is working: when it stops, the file may have changed and is read again. */
  agentRunning?: boolean;
  /** Set where the pane can be dismissed: adds the close control and answers Escape from a page. */
  onClose?: () => void;
  closeBtnRef?: RefObject<HTMLButtonElement | null>;
  lineRequest?: string;
}) {
  const { t, tp, locale } = useI18n();
  const { executorId, executorOnline } = mediaContext;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const articleRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [previewBridgeToken] = useState(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  );
  // Going offline after the file was read keeps what is already shown.
  const [load, setLoad] = useState<LoadState>(() =>
    target.kind !== 'text'
      ? { phase: 'unavailable', reason: 'binary' }
      : executorOnline
        ? { phase: 'loading' }
        : { phase: 'unavailable', reason: 'offline' },
  );
  const loadRef = useRef(load);
  loadRef.current = load;
  const [sourceChoice, setShowSource] = useState<boolean | null>(null);
  const [request, setRequest] = useState({ line: target.line, key: lineRequest });
  const requestedLine = request.line;
  const showSource = sourceChoice ?? requestedLine !== undefined;
  const pendingLineRef = useRef(target.line);
  const landedJumpRef = useRef<{ load: LoadState; scrollTop: number } | null>(null);
  if (request.line !== target.line || request.key !== lineRequest) {
    setRequest({ line: target.line, key: lineRequest });
    pendingLineRef.current = target.line;
    landedJumpRef.current = null;
    if (target.line !== undefined) setShowSource(null);
  }
  const [wrapChoice, setWrapChoice] = useState<boolean | null>(null);
  const [copied, setCopied] = useState(false);

  const readable = target.kind === 'text';
  const maxBytes = target.html ? HTML_PREVIEW_MAX_BYTES : FILE_PREVIEW_MAX_BYTES;
  // On screen: in front in its thread, in a browser tab that is itself in front. Only then is the
  // device asked for the file; a reason to read it that comes up meanwhile is kept for the return.
  const pageVisible = usePageVisible();
  const visible = active && pageVisible;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const onlineRef = useRef(executorOnline);
  onlineRef.current = executorOnline;
  const controllerRef = useRef<AbortController | null>(null);
  /** A read is on its way. Kept apart from what is shown: a quiet read shows the old text meanwhile. */
  const readingRef = useRef(false);
  const loadedAtRef = useRef(0);
  /** The file may have changed since the last read began: a turn ended, or the device came back. */
  const staleRef = useRef(false);
  /** Goes up when the files may have changed, so pictures in the document are fetched afresh. */
  const [mediaRevision, setMediaRevision] = useState(0);

  /**
   * Reads the file. A quiet read replaces what is shown only when the file changed, and a quiet
   * read that fails in passing leaves it alone: the reader keeps the text they have. A file the
   * device says is gone, withheld or now too large is no longer shown as if it were still there.
   */
  const settleLineRequest = useCallback(() => {
    if (pendingLineRef.current === undefined || readingRef.current || !visibleRef.current) return;
    if (loadRef.current.phase !== 'text') return;
    if (!bodyRef.current?.querySelector('.nara-src-line.is-target')) pendingLineRef.current = undefined;
  }, []);

  const read = useCallback(
    (quiet: boolean) => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      readingRef.current = true;
      // Read because something may have changed the files: the pictures the document shows are
      // taken to have changed with it, whether or not its own text did.
      const forChange = staleRef.current;
      staleRef.current = false;
      if (!quiet) setLoad({ phase: 'loading' });
      // What landed may already be old (a turn ended while it was on its way), so it is read once
      // more. `showingText` is null for a file that turned out not to be text: there is no more to read.
      const landed = (showingText: boolean | null) => {
        readingRef.current = false;
        loadedAtRef.current = Date.now();
        if (showingText !== null && staleRef.current && visibleRef.current && onlineRef.current) read(showingText);
      };
      loadFilePreviewContent(executorId, target.fetchUrl, controller.signal, maxBytes).then(
        (content) => {
          if (controller.signal.aborted) return;
          if (content.kind !== 'text') {
            setLoad({ phase: 'unavailable', reason: 'binary' });
            landed(null);
            return;
          }
          const current = loadRef.current;
          const unchanged =
            pendingLineRef.current !== undefined && current.phase === 'text' && sameBytes(current.bytes, content.bytes);
          setLoad((prev) =>
            prev.phase === 'text' && sameBytes(prev.bytes, content.bytes)
              ? prev
              : { phase: 'text', text: content.text, bytes: content.bytes, mimeType: content.mimeType },
          );
          if (forChange) setMediaRevision((revision) => revision + 1);
          landed(true);
          if (unchanged) settleLineRequest();
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          const oversize = error instanceof FilePreviewOversizeError;
          const keepsText = quiet && !oversize && !(error instanceof FilePreviewGoneError);
          if (!keepsText) setLoad({ phase: 'unavailable', reason: oversize ? 'oversize' : 'failed' });
          landed(keepsText);
          if (keepsText) settleLineRequest();
        },
      );
    },
    [executorId, target.fetchUrl, maxBytes, settleLineRequest],
  );

  /**
   * Reads the file when it is on screen and there is a reason to: it has not been read yet, it may
   * have changed, or the last read is old enough. There is no refresh control: this is what keeps
   * the file shown the file as it is. A read already on its way is left to land, and reads again
   * itself if the file went stale under it.
   */
  const refresh = useCallback(() => {
    const current = loadRef.current;
    if (!readable || !visibleRef.current || !onlineRef.current || readingRef.current) return;
    if (current.phase === 'unavailable' && current.reason === 'binary') return;
    // Flicking between tabs is not worth a read each time.
    const recent = Date.now() - loadedAtRef.current < REVALIDATE_MIN_INTERVAL_MS;
    if (current.phase !== 'loading' && !staleRef.current && recent) return;
    read(current.phase === 'text');
  }, [readable, read]);

  const wasVisibleRef = useRef(false);
  useEffect(
    () => () => {
      controllerRef.current?.abort();
      // A pane whose effects are run again starts over instead of waiting on the read it gave up.
      readingRef.current = false;
      wasVisibleRef.current = false;
    },
    [],
  );

  // The reasons to read, taken together so that several at once make one read:
  // - coming on screen: the first read, or a fresh look at a file last read a while ago;
  // - the agent finishing a turn, which is when the file is most likely to have changed;
  // - the device coming back: it is asked for a file it could not send before, and for one it did
  //   send, which may have changed while the device was out of reach.
  const wasRunningRef = useRef(agentRunning);
  const wasOnlineRef = useRef(executorOnline);
  useEffect(() => {
    const shown = visible && !wasVisibleRef.current;
    const turnEnded = wasRunningRef.current && !agentRunning;
    const cameOnline = executorOnline && !wasOnlineRef.current;
    wasVisibleRef.current = visible;
    wasRunningRef.current = agentRunning;
    wasOnlineRef.current = executorOnline;
    if (turnEnded || cameOnline) staleRef.current = true;
    if (shown || turnEnded || cameOnline) refresh();
  }, [visible, agentRunning, executorOnline, refresh]);

  useEffect(() => {
    settleLineRequest();
  });

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // A hidden pane loses its scroll position with its layout; it is put back on return.
  const scrollTopRef = useRef(0);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (active && body && scrollTopRef.current > 0) body.scrollTop = scrollTopRef.current;
  }, [active]);

  useLayoutEffect(() => {
    const current = loadRef.current;
    const landed = landedJumpRef.current;
    const body = bodyRef.current;
    const followUp =
      pendingLineRef.current === undefined &&
      landed !== null &&
      landed.load !== current &&
      body?.scrollTop === landed.scrollTop;
    if (pendingLineRef.current === undefined && !followUp) return;
    if (!active || current.phase !== 'text') return;
    const row = body?.querySelector('.nara-src-line.is-target');
    if (!body || !row) return;
    pendingLineRef.current = undefined;
    body.scrollTop += row.getBoundingClientRect().top - body.getBoundingClientRect().top - body.clientHeight / 3;
    scrollTopRef.current = body.scrollTop;
    landedJumpRef.current = followUp ? null : { load: current, scrollTop: body.scrollTop };
  });

  // Links and images inside the document are relative to its own folder, not the task folder.
  // Each open gets its own image cache scope, renewed whenever the files may have changed.
  const openId = useId();
  const documentContext = useMemo<MarkdownMediaContext>(
    () => ({
      ...mediaContext,
      relativeBaseDir: target.absDir || null,
      cacheScope: `file-preview:${openId}:${mediaRevision}`,
      // Like the text, pictures are fetched only for a reader who is there.
      visible,
    }),
    [mediaContext, target.absDir, openId, mediaRevision, visible],
  );
  // A link into this document scrolls to its target instead of opening a new tab: an element
  // carrying that id (a footnote and its reference), otherwise the heading the anchor names.
  const onDocumentClick = (e: MouseEvent<HTMLDivElement>) => {
    const href = (e.target as Element).closest('a')?.getAttribute('href');
    if (!href?.startsWith('#')) return;
    e.preventDefault();
    let anchor = href.slice(1);
    try {
      anchor = decodeURIComponent(anchor);
    } catch {
      // Keep the anchor as written.
    }
    const body = e.currentTarget;
    const destination =
      Array.from(body.querySelectorAll('[id]')).find((el) => el.id === anchor) ??
      findHeading(body.querySelectorAll('h1, h2, h3, h4, h5, h6'), anchor.toLowerCase());
    destination?.scrollIntoView({ block: 'start' });
  };

  const isHtml = target.html === true;
  const text = load.phase === 'text' ? load.text : null;
  const delimiter = tableDelimiterFor(target.fileName);
  const rendering = isHtml ? 'html' : target.markdown ? 'markdown' : delimiter ? 'table' : null;
  const withinRenderLimit = text !== null && text.length <= MARKDOWN_RENDER_MAX_CHARS;
  // A huge page is still run, but its source is too long to lay out; a huge document is the reverse.
  const canRender = text !== null && rendering !== null && (isHtml || withinRenderLimit);
  const canShowSource = text !== null && (!isHtml || withinRenderLimit);
  const canToggleSource = canRender && canShowSource;
  const sourceOutOfReach =
    isHtml && sourceChoice === null && requestedLine !== undefined && text !== null && !canShowSource;
  const rendered = !sourceOutOfReach && canRender && (!showSource || !canShowSource) ? rendering : null;
  const showingSource = text !== null && rendered === null && !sourceOutOfReach;
  const shown: LoadState = sourceOutOfReach ? { phase: 'unavailable', reason: 'oversize' } : load;
  const language = useMemo(
    () => (showingSource && text !== null ? languageForFile(target.fileName, text) : null),
    [showingSource, text, target.fileName],
  );
  // Prose wraps and code scrolls sideways unless the reader says otherwise.
  const wrap = wrapChoice ?? (language === null || language === 'markdown' || language === 'log');
  const lineCount = useMemo(() => (text === null ? 0 : splitSourceLines(text).length), [text]);
  const htmlSrcDoc = useMemo(
    () => (rendered === 'html' && text !== null ? prepareHtmlPreviewSrcDoc(text, previewBridgeToken) : ''),
    [rendered, text, previewBridgeToken],
  );
  // A page is kept while its tab is in the background, as a browser keeps one: coming back finds
  // it where it was left, not started over. Closing the tab ends it.
  const runPage = rendered === 'html';

  // Receive Escape / boundary Tab notifications posted from the nested opaque-origin HTML preview iframe.
  useEffect(() => {
    if (!runPage) return;
    const onMessage = (e: MessageEvent) => {
      const outerWin = iframeRef.current?.contentWindow;
      let innerWin: Window | null = null;
      try {
        innerWin = outerWin?.[0] ?? null;
      } catch {
        innerWin = null;
      }
      if (!e.source || (e.source !== innerWin && e.source !== outerWin)) return;
      const data = e.data as { __naraHtmlPreview?: unknown; key?: unknown; shiftKey?: unknown } | null;
      if (!data || typeof data !== 'object' || data.__naraHtmlPreview !== previewBridgeToken) return;
      if (data.key === 'Escape') {
        onCloseRef.current?.();
        return;
      }
      if (data.key === 'Tab') {
        const root = rootRef.current;
        if (!root) return;
        if (!onCloseRef.current) {
          // In a tab the page is one stop in the app's own order: focus moves on past it, or back
          // to what came before it, rather than circling inside the pane.
          const order = Array.from(document.querySelectorAll<HTMLElement>(FILE_PREVIEW_FOCUSABLE_SELECTOR)).filter(
            (el) => el === iframeRef.current || el.checkVisibility?.() !== false,
          );
          const at = iframeRef.current ? order.indexOf(iframeRef.current) : -1;
          if (at < 0) return;
          // Past the last stop on the page, or before the first, focus comes round to the other end.
          const next = order[(at + (data.shiftKey ? -1 : 1) + order.length) % order.length];
          if (next !== iframeRef.current) next?.focus();
          return;
        }
        // Over the conversation the pane is a dialog, and focus stays inside it.
        const focusables = Array.from(root.querySelectorAll<HTMLElement>(FILE_PREVIEW_FOCUSABLE_SELECTOR)).filter(
          (el) => el.tagName !== 'IFRAME',
        );
        if (focusables.length === 0) return;
        (data.shiftKey ? focusables[focusables.length - 1]! : focusables[0]!).focus();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [runPage, previewBridgeToken]);

  const download = useFileDownload(
    target,
    executorId,
    executorOnline,
    load.phase === 'text' ? { bytes: load.bytes, mimeType: load.mimeType, html: isHtml } : null,
  );

  const unavailableText =
    shown.phase !== 'unavailable'
      ? ''
      : shown.reason === 'offline'
        ? t('composer.attachOffline')
        : shown.reason === 'oversize'
          ? t('filePreview.tooLarge')
          : shown.reason === 'binary'
            ? t('filePreview.notText')
            : t('filePreview.loadFailed');
  const copyLabel = copied ? t('codeBlock.copied') : t('codeBlock.copy');
  const downloadLabel =
    download.status === 'downloading'
      ? t('composer.attachDownloading')
      : download.status === 'error'
        ? t('composer.attachDownloadFailed')
        : load.phase !== 'text' && !executorOnline
          ? `${target.fileName} — ${t('composer.attachOffline')}`
          : t('composer.attachDownload', { name: target.fileName });
  const fullPath = target.dir ? `${target.dir}/${target.fileName}` : target.fileName;
  const meta =
    load.phase === 'text'
      ? [
          formatAttachmentBytes(load.bytes.length, locale),
          tp(lineCount, 'filePreview.lineCountOne', 'filePreview.lineCount', {
            count: new Intl.NumberFormat(locale).format(lineCount),
          }),
        ]
      : [];

  return (
    <div ref={rootRef} className={`nara-fp ${isHtml ? 'is-html' : ''}`}>
      <div className="nara-file-preview-head">
        <div className="nara-file-preview-title" title={fullPath}>
          <span className="nara-fp-glyph" aria-hidden="true">
            <FileGlyph fileName={target.fileName} size={15} />
          </span>
          {target.dir && (
            <span className="nara-file-preview-dir">
              <bdi dir="ltr">{target.dir}/</bdi>
            </span>
          )}
          <span className="nara-file-preview-name">{target.fileName}</span>
          {meta.length > 0 && <span className="nara-fp-meta">{meta.join(' · ')}</span>}
        </div>
        <div className="nara-file-preview-actions">
          {showingSource && (
            <button
              type="button"
              className={`nara-file-preview-action ${wrap ? 'is-on' : ''}`}
              onClick={() => setWrapChoice(!wrap)}
              title={t('filePreview.wrapLines')}
              aria-label={t('filePreview.wrapLines')}
              aria-pressed={wrap}
            >
              <WrapText size={15} />
            </button>
          )}
          {canToggleSource && (
            <div className="nara-fp-segmented" role="group">
              <button
                type="button"
                className={`nara-fp-segment ${showSource ? '' : 'is-on'}`}
                onClick={() => setShowSource(false)}
                title={t('filePreview.viewRendered')}
                aria-label={t('filePreview.viewRendered')}
                aria-pressed={!showSource}
              >
                <Eye size={14} />
              </button>
              <button
                type="button"
                className={`nara-fp-segment ${showSource ? 'is-on' : ''}`}
                onClick={() => setShowSource(true)}
                title={t('filePreview.viewSource')}
                aria-label={t('filePreview.viewSource')}
                aria-pressed={showSource}
              >
                <Code2 size={14} />
              </button>
            </div>
          )}
          {canShowSource && (
            <button
              type="button"
              className="nara-file-preview-action"
              onClick={() => {
                void navigator.clipboard?.writeText(text!).then(() => setCopied(true));
              }}
              title={copyLabel}
              aria-label={copyLabel}
            >
              {copied ? <Check size={15} /> : <Copy size={15} />}
            </button>
          )}
          <button
            type="button"
            className="nara-file-preview-action"
            onClick={download.start}
            disabled={download.disabled}
            title={downloadLabel}
            aria-label={downloadLabel}
          >
            <DownloadStatusIcon status={download.status} size={15} />
          </button>
          {onClose && (
            <button
              ref={closeBtnRef}
              type="button"
              className="nara-file-preview-action"
              onClick={onClose}
              title={t('composer.imagePreviewClose')}
              aria-label={t('composer.imagePreviewClose')}
            >
              <X size={16} />
            </button>
          )}
        </div>
      </div>

      {shown.phase === 'loading' ? (
        <div className="nara-file-preview-status is-loading" role="status" aria-busy="true">
          <div className="nara-fp-skeleton" aria-hidden="true">
            {[62, 88, 74, 40, 0, 81, 56, 93, 68, 30].map((width, index) => (
              <span key={index} style={{ width: `${width}%` }} />
            ))}
          </div>
        </div>
      ) : shown.phase === 'unavailable' ? (
        <div className="nara-file-preview-status" role="status">
          <span className="nara-fp-empty-glyph" aria-hidden="true">
            <FileGlyph fileName={target.fileName} size={26} />
          </span>
          <span className="nara-fp-empty-name">{target.fileName}</span>
          <span className="nara-fp-empty-reason">{unavailableText}</span>
          {shown.reason !== 'offline' && (
            <button
              type="button"
              className="nara-btn-secondary nara-fp-download-btn"
              onClick={download.start}
              disabled={download.disabled}
              aria-label={t('composer.attachDownload', { name: target.fileName })}
            >
              <DownloadStatusIcon status={download.status} size={14} />
              <span>{t('composer.attachDownload', { name: target.fileName })}</span>
            </button>
          )}
        </div>
      ) : rendered === 'html' ? (
        <div className="nara-file-preview-body is-html">
          {/* Strictly omit allow-same-origin, allow-forms, and allow-popups; CSP blocks external egress. */}
          {runPage && (
            <iframe
              ref={iframeRef}
              className="nara-file-preview-html"
              title={target.fileName}
              sandbox="allow-scripts allow-pointer-lock allow-downloads"
              referrerPolicy="no-referrer"
              srcDoc={htmlSrcDoc}
            />
          )}
        </div>
      ) : (
        // The body is a tab stop so the keyboard can scroll a file that has nothing else to focus.
        <div
          // Each way of drawing the file scrolls on its own.
          key={rendered ?? 'source'}
          ref={bodyRef}
          className={`nara-file-preview-body ${
            rendered === 'markdown' ? 'is-document' : rendered === 'table' ? 'is-table' : 'is-source'
          }`}
          tabIndex={0}
          onClick={rendered === 'markdown' ? onDocumentClick : undefined}
          onScroll={(e) => {
            scrollTopRef.current = e.currentTarget.scrollTop;
          }}
        >
          {rendered === 'markdown' ? (
            <div className="nara-fp-doc">
              <div ref={articleRef} className="nara-fp-article">
                <MarkdownProse text={shown.text} mediaContext={documentContext} />
              </div>
              <DocumentOutline scrollerRef={bodyRef} articleRef={articleRef} text={shown.text} />
            </div>
          ) : rendered === 'table' ? (
            <FileTableView text={shown.text} delimiter={delimiter!} />
          ) : (
            <FileSourceView text={shown.text} language={language} wrap={wrap} targetLine={requestedLine} />
          )}
        </div>
      )}
    </div>
  );
}

/** What a thread's `file` tab shows: the file the tab holds, read on the device the thread runs on. */
export function FileTabPreview({
  tab,
  mediaContext,
  active,
  agentRunning,
}: {
  tab: ThreadFeatureTab;
  mediaContext: MarkdownMediaContext;
  active: boolean;
  agentRunning: boolean;
}) {
  const { t } = useI18n();
  const { executorId, workingDir, projectDir, sessionId, remoteHostId } = mediaContext;
  const target = useMemo(
    () =>
      resolveFileTabTarget(tab, { executorId, executorOnline: true, workingDir, projectDir, sessionId, remoteHostId }),
    [tab, executorId, workingDir, projectDir, sessionId, remoteHostId],
  );
  if (!target) {
    return (
      <div className="nara-feature-tab-empty">
        <FileIcon size={20} />
        <div>{t('filePreview.loadFailed')}</div>
      </div>
    );
  }
  return (
    <FilePreviewPane
      key={target.fetchUrl}
      target={target}
      mediaContext={mediaContext}
      active={active}
      agentRunning={agentRunning}
      lineRequest={tab.params?.opened}
    />
  );
}
