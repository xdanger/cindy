import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Check, Code2, Copy, Download, Eye, Loader2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import { downloadResolvedUrl, type DesktopMediaContext } from '../desktopMedia';
import {
  FILE_PREVIEW_MAX_BYTES,
  FilePreviewOversizeError,
  HTML_PREVIEW_MAX_BYTES,
  MARKDOWN_RENDER_MAX_CHARS,
  loadFilePreviewContent,
  prepareHtmlPreviewSrcDoc,
  type FilePreviewTarget,
} from '../filePreview';
import { DesktopFileDownloadButton } from './DesktopMediaViews';
import { MarkdownProse } from './MarkdownProse';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), iframe:not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])';

type LoadState =
  | { phase: 'loading' }
  | { phase: 'text'; text: string; bytes: Uint8Array; mimeType: string }
  /** Nothing to draw: the reason is shown with a download when the device can still send the file. */
  | { phase: 'unavailable'; reason: 'offline' | 'oversize' | 'binary' | 'failed' };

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

function lineNumbers(text: string): string {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  // A final newline ends the last line rather than starting an empty one.
  if (text.endsWith('\n') && count > 1) count -= 1;
  let out = '1';
  for (let n = 2; n <= count; n += 1) out += `\n${n}`;
  return out;
}

/**
 * Shows a file a tool read or changed: Markdown as a document, anything else as numbered source.
 * Mount it per opened file: the file is read from the device on mount and dropped on unmount.
 */
export function FilePreviewModal({
  target,
  mediaContext,
  onClose,
}: {
  target: FilePreviewTarget;
  mediaContext: DesktopMediaContext;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { executorId, executorOnline } = mediaContext;
  const panelRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [previewBridgeToken] = useState(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  );
  // Going offline after the viewer opened keeps what is already shown.
  const [load, setLoad] = useState<LoadState>(() =>
    target.kind !== 'text'
      ? { phase: 'unavailable', reason: 'binary' }
      : executorOnline
        ? { phase: 'loading' }
        : { phase: 'unavailable', reason: 'offline' },
  );
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);

  // Escape closes, Tab stays inside, and focus returns to the row that opened the viewer.
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCloseRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const panel = panelRef.current;
      const focusables = panel ? Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)) : [];
      if (!panel || focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (!active || !panel.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  // One read per opened file, started on mount and abandoned when the viewer closes.
  useEffect(() => {
    if (load.phase !== 'loading') return;
    const controller = new AbortController();
    const maxBytes = target.html ? HTML_PREVIEW_MAX_BYTES : FILE_PREVIEW_MAX_BYTES;
    loadFilePreviewContent(executorId, target.fetchUrl, controller.signal, maxBytes).then(
      (content) => {
        if (controller.signal.aborted) return;
        setLoad(
          content.kind === 'text'
            ? {
                phase: 'text',
                text: content.text,
                bytes: content.bytes,
                mimeType: content.mimeType,
              }
            : { phase: 'unavailable', reason: 'binary' },
        );
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setLoad({
          phase: 'unavailable',
          reason: error instanceof FilePreviewOversizeError ? 'oversize' : 'failed',
        });
      },
    );
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1600);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // Links and images inside the document are relative to its own folder, not the task folder.
  // Each open gets its own image cache scope: the files it shows may have changed since the last.
  const openId = useId();
  const documentContext = useMemo(
    () => ({ ...mediaContext, relativeBaseDir: target.absDir || null, cacheScope: `file-preview:${openId}` }),
    [mediaContext, target.absDir, openId],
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
    const target =
      Array.from(body.querySelectorAll('[id]')).find((el) => el.id === anchor) ??
      findHeading(body.querySelectorAll('h1, h2, h3, h4, h5, h6'), anchor.toLowerCase());
    target?.scrollIntoView({ block: 'start' });
  };
  const isHtml = target.html === true;
  const text = load.phase === 'text' ? load.text : null;
  const canRenderMarkdown = target.markdown && text !== null && text.length <= MARKDOWN_RENDER_MAX_CHARS;
  const canToggleSource =
    text !== null && (canRenderMarkdown || (isHtml && text.length <= MARKDOWN_RENDER_MAX_CHARS));
  const renderedHtml = isHtml && text !== null && (!showSource || text.length > MARKDOWN_RENDER_MAX_CHARS);
  const renderedMarkdown = !isHtml && canRenderMarkdown && !showSource;
  const showingSource = text !== null && !renderedHtml && !renderedMarkdown;
  const htmlSrcDoc = useMemo(
    () => (renderedHtml && text !== null ? prepareHtmlPreviewSrcDoc(text, previewBridgeToken) : ''),
    [renderedHtml, text, previewBridgeToken],
  );
  const gutter = useMemo(() => (showingSource && text !== null ? lineNumbers(text) : ''), [showingSource, text]);

  // Receive Escape / boundary Tab notifications posted from the nested opaque-origin HTML preview iframe.
  useEffect(() => {
    if (!renderedHtml) return;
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
        onCloseRef.current();
        return;
      }
      if (data.key === 'Tab') {
        const panel = panelRef.current;
        const focusables = panel
          ? Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
              (el) => el.tagName !== 'IFRAME',
            )
          : [];
        if (focusables.length === 0) return;
        const targetEl = data.shiftKey ? focusables[focusables.length - 1]! : focusables[0]!;
        targetEl.focus();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [renderedHtml, previewBridgeToken]);

  const unavailableText =
    load.phase !== 'unavailable'
      ? ''
      : load.reason === 'offline'
        ? t('composer.attachOffline')
        : load.reason === 'oversize'
          ? t('filePreview.tooLarge')
          : load.reason === 'binary'
            ? t('filePreview.notText')
            : t('filePreview.loadFailed');
  const toggleLabel = showSource ? t('filePreview.viewRendered') : t('filePreview.viewSource');
  const copyLabel = copied ? t('codeBlock.copied') : t('codeBlock.copy');
  const downloadLabel = t('composer.attachDownload', { name: target.fileName });

  const handleDownloadLoadedText = () => {
    if (load.phase !== 'text') return;
    const mimeType = load.mimeType || (isHtml ? 'text/html' : 'text/plain');
    const blob = new Blob([load.bytes as BlobPart], { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    void downloadResolvedUrl(objectUrl, target.fileName, { mimeType }).finally(() => {
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
    });
  };

  return (
    <div
      className="nara-file-preview-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className={`nara-file-preview ${isHtml ? 'is-html' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={target.fileName}
      >
        <div className="nara-file-preview-head">
          <div className="nara-file-preview-title" title={target.dir ? `${target.dir}/${target.fileName}` : target.fileName}>
            <span className="nara-file-preview-name">{target.fileName}</span>
            {target.dir && (
              <span className="nara-file-preview-dir">
                <bdi dir="ltr">{target.dir}</bdi>
              </span>
            )}
          </div>
          <div className="nara-file-preview-actions">
            {canToggleSource && (
              <button
                type="button"
                className="nara-file-preview-action"
                onClick={() => setShowSource((v) => !v)}
                title={toggleLabel}
                aria-label={toggleLabel}
              >
                {showSource ? <Eye size={15} /> : <Code2 size={15} />}
              </button>
            )}
            {text !== null && (
              <button
                type="button"
                className="nara-file-preview-action"
                onClick={handleDownloadLoadedText}
                title={downloadLabel}
                aria-label={downloadLabel}
              >
                <Download size={15} />
              </button>
            )}
            {text !== null && (!isHtml || text.length <= MARKDOWN_RENDER_MAX_CHARS) && (
              <button
                type="button"
                className="nara-file-preview-action"
                onClick={() => {
                  void navigator.clipboard?.writeText(text).then(() => setCopied(true));
                }}
                title={copyLabel}
                aria-label={copyLabel}
              >
                {copied ? <Check size={15} /> : <Copy size={15} />}
              </button>
            )}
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
          </div>
        </div>

        {load.phase === 'loading' ? (
          <div className="nara-file-preview-status" role="status">
            <span className="nara-spin nara-file-preview-spinner" aria-hidden="true">
              <Loader2 size={18} />
            </span>
          </div>
        ) : load.phase === 'unavailable' ? (
          <div className="nara-file-preview-status" role="status">
            <span>{unavailableText}</span>
            {load.reason !== 'offline' && (
              <DesktopFileDownloadButton
                executorId={executorId}
                executorOnline={executorOnline}
                fetchUrl={target.fetchUrl}
                fileName={target.fileName}
              />
            )}
          </div>
        ) : renderedHtml ? (
          <div className="nara-file-preview-body is-html">
            {/* Strictly omit allow-same-origin, allow-forms, and allow-popups; CSP blocks external egress. */}
            <iframe
              ref={iframeRef}
              className="nara-file-preview-html"
              title={target.fileName}
              sandbox="allow-scripts allow-pointer-lock allow-downloads"
              referrerPolicy="no-referrer"
              srcDoc={htmlSrcDoc}
            />
          </div>
        ) : renderedMarkdown ? (
          // The body is a tab stop so the keyboard can scroll a file that has nothing else to focus.
          <div className="nara-file-preview-body is-document" tabIndex={0} onClick={onDocumentClick}>
            {/* No image viewer here: it would open above this one and both would answer Escape. */}
            <MarkdownProse text={load.text} mediaContext={documentContext} />
          </div>
        ) : (
          <div className="nara-file-preview-body is-source" tabIndex={0}>
            <pre className="nara-file-preview-gutter" aria-hidden="true">
              {gutter}
            </pre>
            <pre className="nara-file-preview-source">
              <code>{load.text}</code>
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
