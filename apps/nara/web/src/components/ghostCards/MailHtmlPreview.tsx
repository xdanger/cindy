import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Image as ImageIcon, Maximize2 } from 'lucide-react';
import {
  MAIL_INLINE_STYLE,
  externalMailImageUrl,
  hasMailExternalImages,
  mailReadingDocument,
  safeMailDocument,
  validMailImageUrl,
  type MailInlineImage,
} from '@cindy/maker-shared/mail-text-edit';
import { api } from '../../api';
import { useI18n } from '../../i18n';
import { isImeComposing } from '../../ime';
import { encodeBytesBase64 } from '../../mcpApps/packageSrcdoc';
import { ActionModal } from '../ActionModal';
import { getVisibleFocusables } from '../useModalFocusScope';
import { mailBodySerializer } from './mailBodyEditing';
import { followMailPreviewTheme, mailPreviewLinkUrl } from './mailPreviewAppearance';

const INNER_FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable]:not([contenteditable="false"])';

function isInnerFocusableVisible(doc: Document, el: HTMLElement): boolean {
  if (el === doc.activeElement) return true;
  if (!el.isConnected || el.closest('[hidden], [aria-hidden="true"], [inert]') !== null) {
    return false;
  }
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility({ visibilityProperty: true });
  }
  const view = doc.defaultView ?? window;
  for (let cur: HTMLElement | null = el; cur; cur = cur.parentElement) {
    if (cur.style.display === 'none' || view.getComputedStyle(cur).display === 'none') {
      return false;
    }
  }
  return view.getComputedStyle(el).visibility !== 'hidden';
}

export const safeMailHtml = safeMailDocument;

function mailEditablePreviewDocument(
  source: string,
  images: MailInlineImage[] = [],
  allowExternalImages = false,
): string {
  return (
    '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; img-src data: cindy-media:' +
    (allowExternalImages ? ' https: http:' : '') +
    '; style-src \'unsafe-inline\'; form-action \'none\'; base-uri \'none\'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
    MAIL_INLINE_STYLE +
    '</style>' +
    safeMailDocument(source, true, images, true, true)
  );
}

const MAIL_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const MAIL_IMAGES_TOTAL_MAX_CHARS = 8 * 1024 * 1024;
const MAIL_ALLOWED_IMAGE_MIME_RE = /^image\/(png|jpeg|gif|webp)$/i;

function normalizeMailImageMime(rawMime: string | undefined, url: string): string | null {
  const cleaned = (rawMime ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const mapped = cleaned === 'image/jpg' ? 'image/jpeg' : cleaned;
  if (MAIL_ALLOWED_IMAGE_MIME_RE.test(mapped)) return mapped;
  const ext = /\.([a-z0-9]+)(?:$|[?#])/i.exec(url)?.[1]?.toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  return null;
}

function insertPlainTextInDocument(doc: Document, text: string): void {
  if (typeof doc.execCommand === 'function') {
    try {
      if (doc.execCommand('insertText', false, text)) return;
    } catch {
    }
  }
  const selection = doc.getSelection?.();
  if (!selection || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  range.deleteContents();
  const textNode = doc.createTextNode(text);
  range.insertNode(textNode);
  range.setStartAfter(textNode);
  range.collapse(true);
  selection.removeAllRanges();
  selection.addRange(range);
}

function useResolvedMailImages(
  deviceId: string | undefined,
  online: boolean,
  visible: boolean,
  images: readonly MailInlineImage[],
): MailInlineImage[] {
  const imagesKey = JSON.stringify(images);
  const binding = `${deviceId ?? ''}\0${imagesKey}`;
  const stableImages = useMemo<MailInlineImage[]>(() => {
    try {
      return JSON.parse(imagesKey) as MailInlineImage[];
    } catch {
      return [];
    }
  }, [imagesKey]);
  const [resolved, setResolved] = useState<{ binding: string; urls: Record<string, string> }>({
    binding,
    urls: {},
  });

  useEffect(() => {
    const remoteImages = stableImages.filter((image) => image.url.startsWith('cindy-media://blobs/'));
    if (!deviceId || !online || !visible || remoteImages.length === 0) return;
    const controller = new AbortController();
    let active = true;
    const urls: Record<string, string> = {};
    let totalChars = 0;

    void (async () => {
      for (const image of remoteImages) {
        if (!active || controller.signal.aborted || totalChars >= MAIL_IMAGES_TOTAL_MAX_CHARS) return;
        let fetched: Awaited<ReturnType<typeof api.fetchRemoteMedia>> | undefined;
        try {
          fetched = await api.fetchRemoteMedia(deviceId, image.url, {
            thumbnail: true,
            maxBytes: MAIL_IMAGE_MAX_BYTES,
            signal: controller.signal,
          });
          if (!active || controller.signal.aborted) return;
          let resolvedUrl: string | null = null;
          if (fetched.url.startsWith('data:image/') && validMailImageUrl(fetched.url)) {
            resolvedUrl = fetched.url;
          } else {
            const response = await fetch(fetched.url, { signal: controller.signal });
            if (!response.ok) continue;
            const buffer = await response.arrayBuffer();
            if (!active || controller.signal.aborted) return;
            if (buffer.byteLength <= 0 || buffer.byteLength > MAIL_IMAGE_MAX_BYTES) continue;
            const mime = normalizeMailImageMime(
              fetched.mimeType || response.headers.get('content-type') || undefined,
              image.url,
            );
            if (!mime) continue;
            const dataUrl = `data:${mime};base64,${encodeBytesBase64(new Uint8Array(buffer))}`;
            if (validMailImageUrl(dataUrl)) resolvedUrl = dataUrl;
          }
          if (!resolvedUrl) continue;
          if (totalChars + resolvedUrl.length > MAIL_IMAGES_TOTAL_MAX_CHARS) continue;
          totalChars += resolvedUrl.length;
          urls[image.cid] = resolvedUrl;
          if (active) setResolved({ binding, urls: { ...urls } });
        } catch {
        } finally {
          fetched?.revoke?.();
        }
      }
    })();

    return () => {
      active = false;
      controller.abort();
    };
  }, [binding, deviceId, online, stableImages, visible]);

  return useMemo(() => {
    const fetchedUrls = resolved.binding === binding ? resolved.urls : {};
    const out: MailInlineImage[] = [];
    for (const image of stableImages) {
      const mapped = fetchedUrls[image.cid];
      if (mapped && validMailImageUrl(mapped)) {
        out.push({ cid: image.cid, url: mapped });
      } else if (image.url.startsWith('data:image/') && validMailImageUrl(image.url)) {
        out.push(image);
      }
    }
    return out;
  }, [binding, stableImages, resolved]);
}

export interface MailHtmlPreviewProps {
  value: string;
  images?: readonly MailInlineImage[];
  deviceId?: string;
  online?: boolean;
  visible?: boolean;
  disabled?: boolean;
  reading?: boolean;
  showEnlarge?: boolean;
  onEnlarge?: () => void;
  onChange?: (html: string, text: string) => void;
}

function MailPreviewFrame({
  value,
  images = [],
  enlarged = false,
  reading = false,
  disabled = false,
  allowExternalImages = false,
  onChange,
}: {
  value: string;
  images: readonly MailInlineImage[];
  enlarged?: boolean;
  reading?: boolean;
  disabled?: boolean;
  allowExternalImages?: boolean;
  onChange?: (html: string, text: string) => void;
}) {
  const { t } = useI18n();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const boundDocRef = useRef<Document | undefined>(undefined);
  const stopThemeRef = useRef<(() => void) | undefined>(undefined);
  const bodyResizeRef = useRef<ResizeObserver | undefined>(undefined);
  const readyRef = useRef(false);
  const serializeRef = useRef<ReturnType<typeof mailBodySerializer> | undefined>(undefined);

  useLayoutEffect(
    () => () => {
      stopThemeRef.current?.();
      bodyResizeRef.current?.disconnect();
    },
    [],
  );

  const modelRef = useRef({ emitted: value, received: value, revision: 0 });
  if (modelRef.current.received !== value) {
    if (value !== modelRef.current.emitted) {
      modelRef.current = {
        emitted: value,
        received: value,
        revision: modelRef.current.revision + 1,
      };
    } else {
      modelRef.current.received = value;
    }
  }

  const currentRef = useRef({ disabled, onChange, images, reading, allowExternalImages });
  currentRef.current = { disabled, onChange, images, reading, allowExternalImages };

  const editable = Boolean(onChange);
  const revision = modelRef.current.revision;
  const previewDocument = editable ? mailEditablePreviewDocument : mailReadingDocument;
  const [initialHtml] = useState(() => previewDocument(value, [...images], allowExternalImages));

  const fit = () => {
    const el = frameRef.current;
    const doc = el?.contentDocument;
    if (!el || !doc?.body || enlarged) return;
    el.style.height = '0px';
    const rawHeight = Math.ceil(
      Math.max(
        doc.body.scrollHeight,
        doc.documentElement.scrollHeight,
        doc.body.getBoundingClientRect().bottom,
      ),
    );
    const height = rawHeight + 12;
    el.style.height = `${Math.max(84, Math.min(reading ? Infinity : 440, height))}px`;
  };

  const refresh = () => {
    const doc = frameRef.current?.contentDocument;
    if (!readyRef.current || !doc?.body) return;
    for (const el of doc.querySelectorAll<HTMLElement>('[data-cindy-mail-run]')) {
      el.removeAttribute('contenteditable');
    }
    doc.body.contentEditable =
      currentRef.current.onChange && !currentRef.current.disabled ? 'true' : 'false';
    doc.body.spellcheck = true;
    for (const el of doc.querySelectorAll<HTMLImageElement>('img[data-cindy-mail-cid]')) {
      const image = currentRef.current.images.find(
        (entry) => entry.cid === el.getAttribute('data-cindy-mail-cid'),
      );
      if (image && validMailImageUrl(image.url) && el.getAttribute('src') !== image.url) {
        el.src = image.url;
      }
    }
    if (currentRef.current.allowExternalImages) {
      for (const el of doc.querySelectorAll<HTMLImageElement>('img[data-cindy-mail-external-src]')) {
        const url = externalMailImageUrl(el.getAttribute('data-cindy-mail-external-src') || '');
        if (url && el.getAttribute('src') !== url) el.src = url;
      }
    }
  };

  const applySource = (replaceContents = true) => {
    const doc = frameRef.current?.contentDocument;
    if (!readyRef.current || !doc?.body || !doc.head) return;
    const scroll: [number, number] = [doc.documentElement.scrollTop, doc.body.scrollTop];
    stopThemeRef.current?.();
    if (replaceContents) {
      const next = new DOMParser().parseFromString(
        previewDocument(
          modelRef.current.emitted,
          [...currentRef.current.images],
          currentRef.current.allowExternalImages,
        ),
        'text/html',
      );
      const pairs: Array<[Element, Element]> = [
        [doc.documentElement, next.documentElement],
        [doc.head, next.head],
        [doc.body, next.body],
      ];
      for (const [target, source] of pairs) {
        for (const attr of [...target.attributes]) target.removeAttribute(attr.name);
        for (const attr of source.attributes) target.setAttribute(attr.name, attr.value);
      }
      doc.head.replaceChildren(...[...next.head.childNodes].map((node) => doc.importNode(node, true)));
      doc.body.replaceChildren(...[...next.body.childNodes].map((node) => doc.importNode(node, true)));
    }
    serializeRef.current = currentRef.current.onChange
      ? mailBodySerializer(doc, modelRef.current.emitted, () => currentRef.current.images)
      : undefined;
    stopThemeRef.current = followMailPreviewTheme(doc, document, !currentRef.current.onChange);
    bodyResizeRef.current?.disconnect();
    if (!enlarged && typeof ResizeObserver !== 'undefined') {
      bodyResizeRef.current = new ResizeObserver(fit);
      bodyResizeRef.current.observe(doc.body);
    }
    refresh();
    fit();
    doc.documentElement.scrollTop = scroll[0];
    doc.body.scrollTop = scroll[1];
  };

  useLayoutEffect(applySource, [revision, reading, editable, allowExternalImages]);
  const imagesSignature = JSON.stringify(images);
  useEffect(refresh, [disabled, editable, imagesSignature, allowExternalImages]);

  useEffect(() => {
    if (!frameRef.current || typeof ResizeObserver === 'undefined') return;
    let width = -1;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next !== width) {
        width = next;
        fit();
      }
    });
    observer.observe(frameRef.current);
    return () => observer.disconnect();
  }, [enlarged, reading]);

  return (
    <iframe
      ref={frameRef}
      title={t('ghostCard.mailPreview')}
      sandbox="allow-same-origin"
      className="nara-gcard-mail-iframe"
      aria-busy="true"
      style={{
        height: enlarged ? '100%' : 120,
        visibility: 'hidden',
      }}
      srcDoc={initialHtml}
      onLoad={() => {
        const iframe = frameRef.current;
        const doc = iframe?.contentDocument;
        if (!iframe || !doc?.body || !doc.head) return;
        if (boundDocRef.current === doc) return;
        boundDocRef.current = doc;
        readyRef.current = true;
        const expected = previewDocument(
          modelRef.current.emitted,
          [...currentRef.current.images],
          currentRef.current.allowExternalImages,
        );
        applySource(expected !== initialHtml);
        let composing = false;
        const emitEdit = () => {
          if (composing || currentRef.current.disabled || !currentRef.current.onChange) return;
          const next = serializeRef.current?.();
          if (!next) {
            applySource(true);
            return;
          }
          modelRef.current.emitted = next.html;
          currentRef.current.onChange(next.html, next.text);
          fit();
        };
        doc.addEventListener('compositionstart', () => {
          composing = true;
        });
        doc.addEventListener('compositionend', () => {
          composing = false;
          emitEdit();
        });
        doc.addEventListener('input', emitEdit);
        doc.addEventListener('keydown', (event) => {
          if (event.defaultPrevented || isImeComposing(event)) return;
          const dialog = iframe.closest<HTMLElement>('[role="dialog"]');
          if (!dialog) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            dialog.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
            );
            return;
          }
          if (event.key === 'Tab') {
            const innerFocusables = Array.from(
              doc.querySelectorAll<HTMLElement>(INNER_FOCUSABLE_SELECTOR),
            ).filter(
              (el) =>
                el !== doc.body &&
                el !== doc.documentElement &&
                isInnerFocusableVisible(doc, el),
            );
            const activeInner = doc.activeElement as HTMLElement | null;
            const atInnerBoundary =
              innerFocusables.length === 0 ||
              (event.shiftKey
                ? !activeInner ||
                  activeInner === doc.body ||
                  activeInner === doc.documentElement ||
                  activeInner === innerFocusables[0]
                : activeInner === innerFocusables[innerFocusables.length - 1]);
            if (!atInnerBoundary) return;
            const focusables = getVisibleFocusables(dialog);
            const at = focusables.indexOf(iframe);
            const next =
              at >= 0
                ? focusables[
                    (at + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length
                  ]
                : event.shiftKey
                  ? focusables[focusables.length - 1]
                  : focusables[0];
            if (next && next !== iframe) {
              event.preventDefault();
              next.focus();
            } else if (focusables.length <= 1) {
              event.preventDefault();
              dialog.focus();
            }
          }
        });
        const openLink = (event: MouseEvent) => {
          const link = (event.target as Element | null)?.closest('a');
          if (!link) return;
          event.preventDefault();
          const href = mailPreviewLinkUrl(link.getAttribute('href'));
          if (!currentRef.current.onChange && href) {
            window.open(href, '_blank', 'noopener,noreferrer');
          }
        };
        doc.addEventListener('click', openLink);
        doc.addEventListener('auxclick', (event) => {
          if (event.button === 1) openLink(event);
        });
        doc.addEventListener('drop', (event) => event.preventDefault());
        doc.addEventListener('paste', (event) => {
          if (!currentRef.current.onChange || currentRef.current.disabled) return;
          event.preventDefault();
          insertPlainTextInDocument(doc, event.clipboardData?.getData('text/plain') || '');
          emitEdit();
        });
        doc.addEventListener('load', fit, true);
        refresh();
        fit();
        iframe.style.visibility = 'visible';
        iframe.setAttribute('aria-busy', 'false');
      }}
    />
  );
}

export function MailHtmlPreview({
  value,
  images = [],
  deviceId,
  online = true,
  visible = true,
  disabled = false,
  reading = false,
  showEnlarge = true,
  onEnlarge,
  onChange,
}: MailHtmlPreviewProps) {
  const { t } = useI18n();
  const titleId = useId();
  const [enlargedOpen, setEnlargedOpen] = useState(false);
  const lastEmittedRef = useRef<string | null>(null);
  const [externalImages, setExternalImages] = useState({ source: value, allowed: false });
  if (externalImages.source !== value) {
    if (lastEmittedRef.current === value) {
      setExternalImages((prev) => ({ source: value, allowed: prev.allowed }));
    } else {
      lastEmittedRef.current = null;
      setExternalImages({ source: value, allowed: false });
    }
  }
  const handleEditableChange = useMemo(
    () =>
      onChange
        ? (nextHtml: string, nextText: string) => {
            lastEmittedRef.current = nextHtml;
            onChange(nextHtml, nextText);
          }
        : undefined,
    [onChange],
  );
  const hasExternalImages = useMemo(() => hasMailExternalImages(value), [value]);
  const allowExternalImages = Boolean(
    hasExternalImages && externalImages.source === value && externalImages.allowed,
  );
  const resolvedImages = useResolvedMailImages(deviceId, online, visible, images);

  const externalBar =
    hasExternalImages && !allowExternalImages ? (
      <div className="nara-gcard-mail-ext-bar">
        <button
          type="button"
          className="nara-gcard-btn is-secondary is-compact"
          onClick={() => setExternalImages({ source: value, allowed: true })}
        >
          <ImageIcon size={12} strokeWidth={1.85} aria-hidden="true" />
          <span className="nara-gcard-btn-label">{t('ghostCard.mailShowExternalImages')}</span>
        </button>
      </div>
    ) : null;

  if (reading) {
    return (
      <div className="nara-gcard-mail-html is-reading">
        {externalBar}
        <MailPreviewFrame
          key={String(allowExternalImages)}
          value={value}
          images={resolvedImages}
          reading
          disabled={disabled}
          allowExternalImages={allowExternalImages}
          onChange={handleEditableChange}
        />
      </div>
    );
  }

  return (
    <div className="nara-gcard-mail-html">
      {(externalBar || showEnlarge) && (
        <div className="nara-gcard-mail-html-bar">
          {externalBar}
          {showEnlarge && (
            <button
              type="button"
              className="nara-gcard-icon-btn nara-gcard-mail-enlarge-btn"
              title={t('ghostCard.mailEnlarge')}
              aria-label={t('ghostCard.mailEnlarge')}
              onClick={onEnlarge ?? (() => setEnlargedOpen(true))}
            >
              <Maximize2 size={13} strokeWidth={1.85} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <MailPreviewFrame
        key={String(allowExternalImages)}
        value={value}
        images={resolvedImages}
        disabled={disabled}
        allowExternalImages={allowExternalImages}
        onChange={handleEditableChange}
      />
      {enlargedOpen && (
        <ActionModal
          title={t('ghostCard.mailPreview')}
          titleId={titleId}
          className="nara-gcard-mail-modal"
          closeLabel={t('ghostCard.close')}
          closeTitle={t('ghostCard.close')}
          closeOnBackdrop={false}
          onClose={() => setEnlargedOpen(false)}
        >
          <div className="nara-gcard-mail-modal-frame">
            {externalBar}
            <MailPreviewFrame
              key={`modal-${String(allowExternalImages)}`}
              value={value}
              images={resolvedImages}
              enlarged
              disabled={disabled}
              allowExternalImages={allowExternalImages}
              onChange={handleEditableChange}
            />
          </div>
        </ActionModal>
      )}
    </div>
  );
}
