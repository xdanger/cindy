import { useEffect, useId, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Check, Code2, Copy, Eye, Loader2, X } from 'lucide-react';
import { useI18n } from '../i18n';
import type { DesktopMediaContext } from '../desktopMedia';
import {
  FilePreviewOversizeError,
  MARKDOWN_RENDER_MAX_CHARS,
  loadFilePreviewContent,
  type FilePreviewTarget,
} from '../filePreview';
import { DesktopFileDownloadButton } from './DesktopMediaViews';
import { MarkdownProse } from './MarkdownProse';

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type LoadState =
  | { phase: 'loading' }
  | { phase: 'text'; text: string }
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
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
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
    loadFilePreviewContent(executorId, target.fetchUrl, controller.signal).then(
      (content) => {
        if (controller.signal.aborted) return;
        setLoad(
          content.kind === 'text'
            ? { phase: 'text', text: content.text }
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
  const text = load.phase === 'text' ? load.text : null;
  const canRender = target.markdown && text !== null && text.length <= MARKDOWN_RENDER_MAX_CHARS;
  const rendered = canRender && !showSource;
  const gutter = useMemo(() => (text !== null && !rendered ? lineNumbers(text) : ''), [text, rendered]);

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

  return (
    <div
      className="nara-file-preview-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        className="nara-file-preview"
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
            {canRender && (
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
        ) : rendered ? (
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
