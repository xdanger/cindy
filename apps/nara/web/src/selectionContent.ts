/**
 * What a text selection in the transcript becomes once it leaves the page: Markdown for the
 * composer quote and the clipboard, and plain HTML that pastes with its formatting elsewhere.
 *
 * The selection is first copied node by node, leaving out controls drawn around the content
 * and anything the reader could not have selected. Both outputs are then read from that copy.
 */

export interface SelectionContent {
  markdown: string;
  html: string;
  /** The same content without any formatting, for where neither of the other two can go. */
  text: string;
}

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

/** Controls drawn around the content, never part of what was written. */
const CHROME_SELECTOR = '.nara-code-head, .nara-draft-head, .nara-svg-note, .nara-msg-action-bar';

/** Formatting that still applies to a selection made entirely inside it. */
const INLINE_CONTEXT_TAGS = new Set(['STRONG', 'B', 'EM', 'I', 'DEL', 'S', 'CODE', 'A']);
const TABLE_CONTEXT_TAGS = new Set(['TR', 'THEAD', 'TBODY', 'TABLE']);

const BLOCK_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'TABLE', 'HR',
  'DIV', 'SECTION', 'ARTICLE', 'DETAILS', 'SUMMARY', 'FIGURE', 'FIGCAPTION',
]);

/** Set on a drawn diagram, holding the source it was drawn from. */
const DIAGRAM_SOURCE_ATTR = 'data-diagram-source';
const SVG_SOURCE_ATTR = 'data-svg-source';

const MATH_SOURCE_ATTR = 'data-math-source';

/** Marks a code block of which only a part was selected. Internal to the copy. */
const PARTIAL_ATTR = 'data-selection-partial';

function isElement(node: Node): node is Element {
  return node.nodeType === ELEMENT_NODE;
}

function isText(node: Node): node is Text {
  return node.nodeType === TEXT_NODE;
}

function computedStyleOf(el: Element): CSSStyleDeclaration | null {
  const view = el.ownerDocument.defaultView;
  if (!view) return null;
  try {
    return view.getComputedStyle(el);
  } catch {
    return null;
  }
}

function isLeftOut(el: Element): boolean {
  if (el.namespaceURI === SVG_NAMESPACE) return true;
  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE') return true;
  if (el.getAttribute('aria-hidden') === 'true' || el.hasAttribute('hidden')) return true;
  if (el.matches(CHROME_SELECTOR)) return true;
  const style = computedStyleOf(el);
  if (!style) return false;
  if (style.display === 'none' || style.visibility === 'hidden') return true;
  const userSelect = style.userSelect || style.getPropertyValue('-webkit-user-select');
  return userSelect === 'none';
}

/**
 * Whether the selection lies wholly inside something that is never copied, such as the header
 * of a code block: there is then nothing in it to quote or copy.
 */
export function isSelectionLeftOut(range: Range, boundary: Element): boolean {
  const common = range.commonAncestorContainer;
  let el = isElement(common) ? common : common.parentElement;
  // A drawn diagram is read as its source, wherever in the drawing the selection is.
  if (el?.closest(`[${DIAGRAM_SOURCE_ATTR}], [${SVG_SOURCE_ATTR}], [${MATH_SOURCE_ATTR}]`)) return false;
  while (el && el !== boundary) {
    if (isLeftOut(el)) return true;
    el = el.parentElement;
  }
  return false;
}

function keepsLineBreaks(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest('pre')) return true;
  const whiteSpace = computedStyleOf(el)?.whiteSpace ?? '';
  return whiteSpace.startsWith('pre') || whiteSpace === 'break-spaces';
}

function copyWithin(node: Node, range: Range, doc: Document): Node | null {
  if (isText(node)) {
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : node.data.length;
    if (end <= start) return null;
    const selected = node.data.slice(start, end);
    // Outside preformatted text a line break in the source reads as a space.
    return doc.createTextNode(
      keepsLineBreaks(node.parentElement) ? selected : selected.replace(/\s+/g, ' '),
    );
  }
  if (!isElement(node) || isLeftOut(node)) return null;
  if (node.hasAttribute(DIAGRAM_SOURCE_ATTR)) return diagramSource(node, doc, DIAGRAM_SOURCE_ATTR, 'language-mermaid');
  if (node.hasAttribute(SVG_SOURCE_ATTR)) return diagramSource(node, doc, SVG_SOURCE_ATTR, 'language-svg');
  if (node.hasAttribute(MATH_SOURCE_ATTR)) return mathSource(node, doc);
  const copy = node.cloneNode(false) as Element;
  if (node.tagName === 'A') {
    copy.setAttribute('href', (node as HTMLAnchorElement).href);
  } else if (node.tagName === 'IMG') {
    copy.setAttribute('src', (node as HTMLImageElement).src);
  } else if (node.tagName === 'INPUT' && (node as HTMLInputElement).checked) {
    copy.setAttribute('checked', '');
  }
  if (node.tagName === 'OL') continueNumbering(copy, node, range);
  // An element the selection only touched at its edge contributes nothing.
  if (!copyChildrenWithin(node, range, doc, copy) && node.hasChildNodes()) return null;
  return copy;
}

/** Copies the selected children of `parent` into `into`; false when none of them was selected. */
function copyChildrenWithin(parent: Node, range: Range, doc: Document, into: Node): boolean {
  const el = isElement(parent) ? parent : null;
  // A closed disclosure shows its summary and nothing else.
  const summaryOnly = el?.tagName === 'DETAILS' && !el.hasAttribute('open');
  const row = el?.tagName === 'TR';
  let copied = false;
  for (const child of Array.from(parent.childNodes)) {
    if (summaryOnly && !(isElement(child) && child.tagName === 'SUMMARY')) continue;
    if (!range.intersectsNode(child)) {
      // Cells before the first selected one keep their place, so values stay under their headers.
      if (row && !copied && isElement(child) && (child.tagName === 'TD' || child.tagName === 'TH')) {
        into.appendChild(child.cloneNode(false));
      }
      continue;
    }
    const childCopy = copyWithin(child, range, doc);
    if (!childCopy) continue;
    into.appendChild(childCopy);
    copied = true;
  }
  if (!copied) {
    while (into.firstChild) into.removeChild(into.firstChild);
  }
  return copied;
}

function listStart(list: Element): number {
  const start = Number.parseInt(list.getAttribute('start') ?? '', 10);
  return Number.isFinite(start) ? start : 1;
}

/** Numbering continues from the first item that was selected. */
function continueNumbering(copy: Element, list: Element, range: Range): void {
  const items = Array.from(list.children).filter((child) => child.tagName === 'LI');
  const firstIndex = items.findIndex((item) => range.intersectsNode(item));
  if (firstIndex > 0) copy.setAttribute('start', String(listStart(list) + firstIndex));
}

/** A drawn diagram stands for its source, whichever part of the drawing was selected. */
function diagramSource(diagram: Element, doc: Document, attr: string, className: string): Element {
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.className = className;
  code.textContent = diagram.getAttribute(attr) ?? '';
  pre.appendChild(code);
  return pre;
}

function mathSource(math: Element, doc: Document): Node {
  const tex = math.getAttribute(MATH_SOURCE_ATTR) ?? '';
  if (math.tagName !== 'DIV') return doc.createTextNode(`$${tex}$`);
  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.className = 'language-math';
  code.textContent = tex;
  pre.appendChild(code);
  return pre;
}

function shallowContext(el: Element): Element {
  const copy = el.cloneNode(false) as Element;
  if (el.tagName === 'A') copy.setAttribute('href', (el as HTMLAnchorElement).href);
  return copy;
}

/**
 * Wraps the copied nodes in the formatting the selection sat inside: the bold or link around
 * a phrase, the list around its items, the table around its rows, the code block around lines.
 */
function restoreContext(content: Node, range: Range, boundary: Element, doc: Document): Node {
  let wrapped = content;
  const wrapIn = (el: Element): Element => {
    const copy = shallowContext(el);
    copy.appendChild(wrapped);
    wrapped = copy;
    return copy;
  };

  const common = range.commonAncestorContainer;
  let el: Element | null = isElement(common) ? common : common.parentElement;
  const commonEl = el;
  while (el && el !== boundary && boundary.contains(el)) {
    const tag = el.tagName;
    if (tag === 'PRE') {
      wrapIn(el).setAttribute(PARTIAL_ATTR, '');
      break;
    }
    if (INLINE_CONTEXT_TAGS.has(tag)) {
      wrapIn(el);
    } else if (TABLE_CONTEXT_TAGS.has(tag)) {
      wrapIn(el);
      if (tag === 'TABLE') break;
    } else if (tag === 'UL' || tag === 'OL' || tag === 'BLOCKQUOTE') {
      // Only when the selection spans its items or paragraphs, not when it sits inside one.
      if (el !== commonEl) break;
      const container = wrapIn(el);
      if (tag === 'OL') continueNumbering(container, el, range);
      break;
    } else if (BLOCK_TAGS.has(tag) || tag === 'TD' || tag === 'TH') {
      break;
    }
    el = el.parentElement;
  }

  if (wrapped.nodeType === ELEMENT_NODE) {
    const fragment = doc.createDocumentFragment();
    fragment.appendChild(wrapped);
    return fragment;
  }
  return wrapped;
}

/** The part of `range` inside `boundary`, for a selection dragged past either end of it. */
export function clampRangeTo(range: Range, boundary: Element): Range {
  const clamped = range.cloneRange();
  if (!boundary.contains(range.startContainer)) clamped.setStart(boundary, 0);
  if (!boundary.contains(range.endContainer)) clamped.setEnd(boundary, boundary.childNodes.length);
  return clamped;
}

// ─── Markdown ────────────────────────────────────────────────────────────────

function wrapMark(inner: string, marker: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner);
  if (!match || !match[2]) return inner;
  return `${match[1]}${marker}${match[2]}${marker}${match[3]}`;
}

function inlineCode(text: string): string {
  if (!text) return '';
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

function isWebUrl(url: string): boolean {
  return /^(?:https?:|mailto:|tel:)/i.test(url);
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/[\\[\]]/g, '\\$&');
}

function inlineMarkdown(node: Node, escapeLinkText = false): string {
  if (isText(node)) return escapeLinkText ? escapeMarkdownLinkText(node.data) : node.data;
  if (!isElement(node)) return '';
  const children = (escape = escapeLinkText) =>
    Array.from(node.childNodes)
      .map((child) => inlineMarkdown(child, escape))
      .join('');
  switch (node.tagName) {
    case 'BR':
      return '\n';
    case 'STRONG':
    case 'B':
      return wrapMark(children(), '**');
    case 'EM':
    case 'I':
      return wrapMark(children(), '*');
    case 'DEL':
    case 'S':
      return wrapMark(children(), '~~');
    case 'CODE':
      return inlineCode(node.textContent ?? '');
    case 'A': {
      const label = children(false);
      const href = node.getAttribute('href') ?? '';
      if (!label.trim() || !isWebUrl(href)) return label;
      const bare = label.trim();
      if (bare === href || `${bare}/` === href) return label;
      return `[${children(true).trim()}](${href})`;
    }
    case 'IMG': {
      const alt = node.getAttribute('alt') ?? '';
      const src = node.getAttribute('src') ?? '';
      if (/^https?:/i.test(src)) return `![${escapeMarkdownLinkText(alt)}](${src})`;
      return escapeLinkText ? escapeMarkdownLinkText(alt) : alt;
    }
    case 'INPUT':
      if (node.getAttribute('type') !== 'checkbox') return '';
      return node.hasAttribute('checked') ? '[x] ' : '[ ] ';
    default:
      return children();
  }
}

function isBlock(node: Node): node is Element {
  return isElement(node) && BLOCK_TAGS.has(node.tagName);
}

function fencedCode(pre: Element): string {
  const code = (pre.textContent ?? '').replace(/\n$/, '');
  if (pre.hasAttribute(PARTIAL_ATTR) && !code.includes('\n')) return inlineCode(code);
  const language = /language-([^\s]+)/.exec(pre.querySelector('code')?.className ?? '')?.[1] ?? '';
  const longestRun = Math.max(2, ...(code.match(/`{3,}/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(longestRun + 1);
  return `${fence}${language === 'text' ? '' : language}\n${code}\n${fence}`;
}

function listMarkdown(list: Element): string {
  const ordered = list.tagName === 'OL';
  let number = listStart(list);
  const lines: string[] = [];
  for (const item of Array.from(list.children)) {
    if (item.tagName !== 'LI') continue;
    const marker = ordered ? `${number}. ` : '- ';
    number += 1;
    lines.push(...listItemLines(item, marker));
  }
  return lines.join('\n');
}

function listItemLines(item: Element, marker: string): string[] {
  const blocks = blocksMarkdown(item);
  const indent = ' '.repeat(marker.length);
  const lines: string[] = [];
  blocks.forEach((block, index) => {
    // A nested list hugs its item; other blocks inside one item stand apart.
    if (index > 0 && !block.list) lines.push('');
    lines.push(...block.text.split('\n'));
  });
  if (lines.length === 0) return [marker.trimEnd()];
  return lines.map((line, index) => (index === 0 ? `${marker}${line}` : line ? `${indent}${line}` : ''));
}

function tableMarkdown(table: Element): string {
  const rows = Array.from(table.querySelectorAll('tr')).filter((row) => row.closest('table') === table);
  if (rows.length === 0) return '';
  const cellsOf = (row: Element) =>
    Array.from(row.children).filter((cell) => cell.tagName === 'TD' || cell.tagName === 'TH');
  const cellText = (cell: Element) =>
    inlineMarkdown(cell).trim().replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|');
  const width = Math.max(...rows.map((row) => cellsOf(row).length));
  if (width === 0) return '';
  const line = (cells: string[]) =>
    `| ${Array.from({ length: width }, (_, index) => cells[index] ?? '').join(' | ')} |`;
  const header = cellsOf(rows[0]!);
  const align = (cell: Element | undefined) => {
    const value = (cell as HTMLElement | undefined)?.style?.textAlign || cell?.getAttribute('align') || '';
    if (value === 'center') return ':---:';
    if (value === 'right') return '---:';
    return '---';
  };
  return [
    line(header.map(cellText)),
    line(Array.from({ length: width }, (_, index) => align(header[index]))),
    ...rows.slice(1).map((row) => line(cellsOf(row).map(cellText))),
  ].join('\n');
}

interface MarkdownBlock {
  text: string;
  list?: boolean;
}

function blockMarkdown(el: Element): MarkdownBlock[] {
  const tag = el.tagName;
  switch (tag) {
    case 'H1':
    case 'H2':
    case 'H3':
    case 'H4':
    case 'H5':
    case 'H6': {
      const text = inlineMarkdown(el).trim().replace(/\s*\n\s*/g, ' ');
      return text ? [{ text: `${'#'.repeat(Number(tag[1]))} ${text}` }] : [];
    }
    case 'BLOCKQUOTE': {
      const inner = blocksMarkdown(el).map((block) => block.text).join('\n\n');
      return inner ? [{ text: quoteMarkdown(inner) }] : [];
    }
    case 'PRE': {
      const text = fencedCode(el);
      return text ? [{ text }] : [];
    }
    case 'UL':
    case 'OL': {
      const text = listMarkdown(el);
      return text ? [{ text, list: true }] : [];
    }
    case 'LI':
      return [{ text: listItemLines(el, '- ').join('\n'), list: true }];
    case 'TABLE': {
      const text = tableMarkdown(el);
      return text ? [{ text }] : [];
    }
    case 'HR':
      return [{ text: '---' }];
    default:
      return blocksMarkdown(el);
  }
}

/** Reads the children of a container as blocks; loose text between blocks is a paragraph. */
function blocksMarkdown(container: Node): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let run = '';
  const flushRun = () => {
    // A lone leading space is left over from a line break in the source; more is indentation.
    const text = run
      .split('\n')
      .map((line) => line.trimEnd().replace(/^ (?! )/, ''))
      .join('\n')
      .replace(/^\n+|\n+$/g, '');
    if (text.trim()) blocks.push({ text });
    run = '';
  };
  for (const child of Array.from(container.childNodes)) {
    if (isBlock(child)) {
      flushRun();
      blocks.push(...blockMarkdown(child));
    } else if (isElement(child) && child.querySelector('p, pre, ul, ol, table, blockquote, h1, h2, h3, h4, h5, h6')) {
      // A wrapper that is not a block itself but holds blocks.
      flushRun();
      blocks.push(...blocksMarkdown(child));
    } else {
      run += inlineMarkdown(child);
    }
  }
  flushRun();
  return blocks;
}

/** Prefixes every line so the text reads as a Markdown quote. */
export function quoteMarkdown(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

// ─── HTML ────────────────────────────────────────────────────────────────────

const HTML_TAGS = new Set([
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'STRONG',
  'B', 'EM', 'I', 'DEL', 'S', 'A', 'BR', 'HR', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'IMG',
  'DIV', 'INPUT',
]);
const VOID_TAGS = new Set(['BR', 'HR', 'IMG', 'INPUT']);
const KEPT_ATTRIBUTES: Readonly<Record<string, readonly string[]>> = {
  A: ['href'],
  IMG: ['src', 'alt'],
  OL: ['start'],
  TD: ['colspan', 'rowspan', 'align'],
  TH: ['colspan', 'rowspan', 'align'],
  INPUT: ['type', 'checked', 'disabled'],
};

/**
 * The few rules a paste target has no stylesheet for. Colors are left to the target, so text
 * copied from a dark page still reads on a light one.
 */
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const INLINE_STYLES: Readonly<Record<string, string>> = {
  PRE: `font-family: ${MONO}; white-space: pre-wrap; padding: 8px 12px; border: 1px solid #8884; border-radius: 6px;`,
  CODE: `font-family: ${MONO};`,
  BLOCKQUOTE: 'margin: 0.5em 0; padding-left: 12px; border-left: 3px solid #8888;',
  TABLE: 'border-collapse: collapse;',
  TH: 'border: 1px solid #8888; padding: 4px 8px;',
  TD: 'border: 1px solid #8888; padding: 4px 8px;',
};

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

/** Line breaks and indentation that survived the copy were visible, so they stay visible. */
function textHtml(text: string): string {
  return escapeHtml(text)
    .replace(/\n( *)/g, (_match, indent: string) => `<br>${'&nbsp;'.repeat(indent.length)}`)
    .replace(/ {2,}/g, (run) => ` ${'&nbsp;'.repeat(run.length - 1)}`);
}

function plainHtml(node: Node, preformatted = false): string {
  if (isText(node)) return preformatted ? escapeHtml(node.data) : textHtml(node.data);
  if (!isElement(node) && node.nodeType !== 11) return '';
  const inPre = preformatted || (isElement(node) && node.tagName === 'PRE');
  const inner = Array.from(node.childNodes)
    .map((child) => plainHtml(child, inPre))
    .join('');
  if (!isElement(node)) return inner;
  const tag = node.tagName;
  if (!HTML_TAGS.has(tag)) return inner;
  if (tag === 'INPUT' && node.getAttribute('type') !== 'checkbox') return '';
  if (tag === 'A' && !isWebUrl(node.getAttribute('href') ?? '')) return inner;
  if (tag === 'IMG' && !/^https?:/i.test(node.getAttribute('src') ?? '')) {
    return escapeHtml(node.getAttribute('alt') ?? '');
  }
  let attributes = '';
  for (const name of KEPT_ATTRIBUTES[tag] ?? []) {
    const value = node.getAttribute(name);
    if (value !== null) attributes += ` ${name}="${escapeAttribute(value)}"`;
  }
  const textAlign = (node as HTMLElement).style?.textAlign;
  const style = `${INLINE_STYLES[tag] ?? ''}${textAlign ? ` text-align: ${textAlign};` : ''}`.trim();
  if (style) attributes += ` style="${escapeAttribute(style)}"`;
  const name = tag.toLowerCase();
  return VOID_TAGS.has(tag) ? `<${name}${attributes}>` : `<${name}${attributes}>${inner}</${name}>`;
}

// ─── Plain text ──────────────────────────────────────────────────────────────

// Stand-ins for the white space of a code block, which the tidying below must leave alone.
const CODE_NEWLINE = '\uE000';
const CODE_SPACE = '\uE001';
const CODE_TAB = '\uE002';

function plainText(content: Node): string {
  let out = '';
  const endsLine = () => out.endsWith('\n') || out.endsWith(CODE_NEWLINE);
  const walk = (node: Node, inCode: boolean) => {
    if (isText(node)) {
      if (inCode) {
        out += node.data.replace(/\n/g, CODE_NEWLINE).replace(/ /g, CODE_SPACE).replace(/\t/g, CODE_TAB);
        return;
      }
      // Source line breaks between table rows or list items are not content.
      const parent = node.parentNode;
      const between =
        parent &&
        isElement(parent) &&
        (TABLE_CONTEXT_TAGS.has(parent.tagName) || parent.tagName === 'UL' || parent.tagName === 'OL');
      if (!between || node.data.trim()) out += node.data;
      return;
    }
    const tag = isElement(node) ? node.tagName : '';
    if (tag === 'BR') {
      out += '\n';
      return;
    }
    const block = BLOCK_TAGS.has(tag) || tag === 'TR';
    if (block && out && !endsLine()) out += '\n';
    if ((tag === 'TD' || tag === 'TH') && node.previousSibling) out += '\t';
    node.childNodes.forEach((child) => walk(child, inCode || tag === 'PRE'));
    if (block && !endsLine()) out += '\n';
  };
  walk(content, false);
  return out
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .replaceAll(CODE_NEWLINE, '\n')
    .replaceAll(CODE_SPACE, ' ')
    .replaceAll(CODE_TAB, '\t')
    .replace(/^\n+|\n+$/g, '');
}

// ─── Entry ───────────────────────────────────────────────────────────────────

/** Reads the part of `range` that lies inside `boundary`. */
export function readSelectionContent(range: Range, boundary: Element): SelectionContent {
  const doc = boundary.ownerDocument;
  const clamped = clampRangeTo(range, boundary);
  const common = clamped.commonAncestorContainer;
  const commonEl = isElement(common) ? common : common.parentElement;
  const diagram = commonEl?.closest(`[${DIAGRAM_SOURCE_ATTR}], [${SVG_SOURCE_ATTR}]`);
  if (diagram && boundary.contains(diagram)) {
    const isSvg = diagram.hasAttribute(SVG_SOURCE_ATTR);
    const pre = diagramSource(
      diagram,
      doc,
      isSvg ? SVG_SOURCE_ATTR : DIAGRAM_SOURCE_ATTR,
      isSvg ? 'language-svg' : 'language-mermaid',
    );
    return { markdown: fencedCode(pre), html: plainHtml(pre), text: pre.textContent ?? '' };
  }
  const math = commonEl?.closest(`[${MATH_SOURCE_ATTR}]`);
  if (math && boundary.contains(math)) {
    const source = mathSource(math, doc);
    if (isText(source)) return { markdown: source.data, html: escapeHtml(source.data), text: source.data };
    return { markdown: fencedCode(source as Element), html: plainHtml(source), text: source.textContent ?? '' };
  }

  if (isSelectionLeftOut(clamped, boundary)) return { markdown: '', html: '', text: '' };

  const fragment = doc.createDocumentFragment();
  if (isText(common)) {
    const copy = copyWithin(common, clamped, doc);
    if (copy) fragment.appendChild(copy);
  } else {
    copyChildrenWithin(common, clamped, doc, fragment);
  }

  const content = restoreContext(fragment, clamped, boundary, doc);
  const markdown = blocksMarkdown(content)
    .map((block) => block.text)
    .join('\n\n');
  return { markdown, html: plainHtml(content), text: plainText(content) };
}
