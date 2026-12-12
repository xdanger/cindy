import {
  externalMailImageUrl,
  mailTextParagraphs,
  safeMailDocument,
  type MailInlineImage,
} from '@cindy/maker-shared/mail-text-edit';
import { restoreMailPreviewPaint } from './mailPreviewAppearance';

export function mailBodySerializer(
  doc: Document,
  source: string,
  images: () => readonly MailInlineImage[] = () => [],
): () => { html: string; text: string } | null {
  const head = safeMailDocument(source).match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? '';
  return () => {
    const inert = doc.createElement('template').content.ownerDocument;
    const body = inert.importNode(doc.body, true) as HTMLElement;
    restoreMailPreviewPaint(body);
    const copies = [body, ...body.querySelectorAll('*')];
    for (const copy of copies) {
      const cid = copy.getAttribute('data-cindy-mail-cid');
      if (cid) {
        const image = images().find((entry) => entry.cid === cid);
        if (image) copy.setAttribute('src', `cid:${image.cid}`);
      }
      const externalSrc = copy.getAttribute('data-cindy-mail-external-src');
      if (externalSrc) {
        const safeExternal = externalMailImageUrl(externalSrc);
        if (safeExternal) copy.setAttribute('src', safeExternal);
        copy.removeAttribute('data-cindy-mail-external-src');
      }
      copy.removeAttribute('contenteditable');
      copy.removeAttribute('spellcheck');
    }
    for (const span of body.querySelectorAll('[data-cindy-mail-run]')) {
      const walker = inert.createTreeWalker(span, 4);
      const texts: Text[] = [];
      while (walker.nextNode()) texts.push(walker.currentNode as Text);
      for (const node of texts) {
        if (!node.data.includes('\n')) continue;
        const parts = node.data.split('\n');
        node.replaceWith(
          ...parts.flatMap((text, index) =>
            index
              ? [inert.createElement('br'), inert.createTextNode(text)]
              : [inert.createTextNode(text)],
          ),
        );
      }
      span.replaceWith(...span.childNodes);
    }
    const html = safeMailDocument(
      `<html><head>${head}</head>${body.outerHTML}</html>`,
      false,
      [],
      true,
      false,
    ).replace(/ data-cindy-mail-cid="[^"]*"/g, '');
    const text = mailTextParagraphs(html)
      .map((paragraph) => paragraph.text)
      .join('\n\n');
    return html.length <= 64000 && text.length <= 16000 && !text.includes('\0')
      ? { html, text }
      : null;
  };
}
