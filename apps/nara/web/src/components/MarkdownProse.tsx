import { Fragment, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import { getSchema } from '@tiptap/core';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { Check, Copy } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  createMarkdownComposerExtensions,
  isRecursiveGlobDoubleStar,
  parseMarkdownToDoc,
} from '../markdownComposerSchema';

export const USER_MARKDOWN_MAX_CHARS = 24_000;
export const USER_MARKDOWN_MAX_LINES = 400;
export const USER_MARKDOWN_MAX_QUOTE_DEPTH = 16;

const BASE_REMARK_PLUGINS = [remarkGfm, remarkCjkFriendly];

function CodeBlock({ className, children }: { className?: string; children: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const langMatch = /language-([^\s]+)/.exec(className || '');
  const lang = langMatch?.[1] || 'text';

  const handleCopy = () => {
    void navigator.clipboard?.writeText(children).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };

  return (
    <div className="nara-code-block">
      <div className="nara-code-head">
        <span>{lang}</span>
        <button type="button" className="nara-code-copy" onClick={handleCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? t('codeBlock.copied') : t('codeBlock.copy')}</span>
        </button>
      </div>
      <div className="nara-code-body">
        <pre>
          <code className={className}>{children}</code>
        </pre>
      </div>
    </div>
  );
}

const BASE_MARKDOWN_COMPONENTS: Components = {
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children, node: _node, ...rest }) {
    const raw = String(children ?? '');
    const isBlock = Boolean(className) || raw.includes('\n');
    if (isBlock) {
      return <CodeBlock className={className}>{raw.replace(/\n$/, '')}</CodeBlock>;
    }
    return (
      <code className={className} {...rest}>
        {children}
      </code>
    );
  },
  table({ children }) {
    return (
      <div className="nara-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
  a({ href, children }) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    );
  },
};

export function MarkdownProse({ text }: { text: string }) {
  return (
    <div className="nara-prose">
      <ReactMarkdown remarkPlugins={BASE_REMARK_PLUGINS} components={BASE_MARKDOWN_COMPONENTS}>
        {text}
      </ReactMarkdown>
    </div>
  );
}

// ─── Sent User Message Markdown (shared grammar with MarkdownComposer) ──────

let cachedUserMarkdownSchema: Schema | null = null;
function getUserMarkdownSchema(): Schema {
  if (!cachedUserMarkdownSchema) {
    cachedUserMarkdownSchema = getSchema(createMarkdownComposerExtensions(''));
  }
  return cachedUserMarkdownSchema;
}

function exceedsUserMarkdownBudget(text: string): boolean {
  if (text.length > USER_MARKDOWN_MAX_CHARS) return true;
  let lineBreaks = 0;
  let atLineStart = true;
  let quoteDepth = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      lineBreaks += 1;
      if (lineBreaks > USER_MARKDOWN_MAX_LINES) return true;
      if (code === 13 && text.charCodeAt(i + 1) === 10) i += 1;
      atLineStart = true;
      quoteDepth = 0;
      continue;
    }
    if (atLineStart) {
      if (code === 32 || code === 9) continue;
      if (code === 62 /* '>' */) {
        quoteDepth += 1;
        if (quoteDepth > USER_MARKDOWN_MAX_QUOTE_DEPTH) return true;
        continue;
      }
      atLineStart = false;
    }
  }
  return false;
}

// Stop bare URLs before whitespace, HTML/quote delimiters, or CJK/full-width punctuation
// (keeping full-width letters/digits U+FF10-FF19, U+FF21-FF3A, U+FF41-FF5A, and half-width kana).
const BARE_URL_CHARS =
  '[^\\s<>\'"\\u3000-\\u3002\\u3008-\\u3011\\u3014-\\u301f\\u2018-\\u201f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65]';
const BARE_URL_RE = new RegExp(`https?:\\/\\/${BARE_URL_CHARS}+`, 'g');
const MD_LINK_CLOSE_RE = /^\]\((https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)\)/;
const TRAILING_URL_PUNCT_RE = /[.,;:!?'"\}]$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(?:>[ \t]*)*(`{3,}|~{3,})(.*)$/;
const BARE_URL_NO_PAREN_CHARS =
  '[^\\s<>()\'"\\u3000-\\u3002\\u3008-\\u3011\\u3014-\\u301f\\u2018-\\u201f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65]';
const PROTECTABLE_URL_RE = new RegExp(
  `https?:\\/\\/${BARE_URL_NO_PAREN_CHARS}+(?:\\(${BARE_URL_NO_PAREN_CHARS}*\\)${BARE_URL_NO_PAREN_CHARS}*)*`,
  'g',
);
const URL_PLACEHOLDER_PREFIX = 'https://nara-url-placeholder.invalid/';
const URL_PLACEHOLDER_RE = /https:\/\/nara-url-placeholder\.invalid\/(\d+)\//g;

interface ProtectedUrlState {
  text: string;
  urls: readonly string[];
}

function isAsciiAlphaNumChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function peelClosingInlineDelimiters(
  url: string,
  before: string,
): { url: string; trailing: string } {
  // Explicit Markdown destinations (`[label](url)`) terminate at `)`, not emphasis markers.
  if (before.endsWith('](')) {
    return { url, trailing: '' };
  }
  let openStrike = false;
  let openBold = false;
  let openItalic = false;
  for (let i = 0; i < before.length; i += 1) {
    const prev = before[i - 1];
    if (before.startsWith('~~', i)) {
      if (!openStrike) {
        if (before[i + 2] !== '~' && before[i + 2] !== ' ' && before[i + 2] !== '\t') {
          openStrike = true;
        }
      } else if (prev !== ' ' && prev !== '\t') {
        openStrike = false;
      }
      i += 1;
    } else if (before.startsWith('***', i) && !openBold && !openItalic) {
      if (before[i + 3] !== '*' && before[i + 3] !== ' ' && before[i + 3] !== '\t') {
        openBold = true;
        openItalic = true;
        i += 2;
      }
    } else if (before.startsWith('**', i)) {
      if (isRecursiveGlobDoubleStar(before, i)) {
        i += 1;
        continue;
      }
      if (!openBold) {
        if (before[i + 2] !== '*' && before[i + 2] !== ' ' && before[i + 2] !== '\t') {
          openBold = true;
        }
      } else if (prev !== ' ' && prev !== '\t') {
        openBold = false;
      }
      i += 1;
    } else if (before[i] === '*') {
      const next = before[i + 1];
      if (!openItalic) {
        if (
          prev !== '*' &&
          prev !== '/' &&
          next !== '*' &&
          next !== ' ' &&
          next !== '\t' &&
          !isAsciiAlphaNumChar(prev)
        ) {
          openItalic = true;
        }
      } else if (
        prev !== '*' &&
        next !== '*' &&
        prev !== ' ' &&
        prev !== '\t' &&
        prev !== '/' &&
        !isAsciiAlphaNumChar(next)
      ) {
        openItalic = false;
      }
    }
  }

  let cur = url;
  let peeled = '';
  let changed = true;
  while (changed) {
    changed = false;
    if (openStrike && cur.endsWith('~~')) {
      cur = cur.slice(0, -2);
      peeled = `~~${peeled}`;
      openStrike = false;
      changed = true;
    } else if (openBold && cur.endsWith('**')) {
      cur = cur.slice(0, -2);
      peeled = `**${peeled}`;
      openBold = false;
      changed = true;
    } else if (openItalic && cur.endsWith('*')) {
      cur = cur.slice(0, -1);
      peeled = `*${peeled}`;
      openItalic = false;
      changed = true;
    }
  }
  return { url: cur, trailing: peeled };
}

function protectUrlsInPlainSegment(segment: string, urls: string[]): string {
  if (
    (!segment.includes('http://') && !segment.includes('https://')) ||
    (!segment.includes('*') && !segment.includes('~'))
  ) {
    return segment;
  }
  PROTECTABLE_URL_RE.lastIndex = 0;
  return segment.replace(PROTECTABLE_URL_RE, (raw, offset: number) => {
    if (!raw.includes('*') && !raw.includes('~')) return raw;
    const trimmed = trimBareUrl(raw);
    const peeled = peelClosingInlineDelimiters(trimmed.url, segment.slice(0, offset));
    const url = peeled.url;
    const trailing = `${peeled.trailing}${trimmed.trailing}`;
    if (!url || (!url.includes('*') && !url.includes('~'))) return raw;
    const idx = urls.length;
    urls.push(url);
    return `${URL_PLACEHOLDER_PREFIX}${idx}/${trailing}`;
  });
}

function protectUrlsOutsideInlineCode(line: string, urls: string[]): string {
  if (
    (!line.includes('http://') && !line.includes('https://')) ||
    (!line.includes('*') && !line.includes('~'))
  ) {
    return line;
  }
  if (!line.includes('`')) return protectUrlsInPlainSegment(line, urls);

  let out = '';
  let plainStart = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1;
      const delim = '`'.repeat(ticks);
      let close = line.indexOf(delim, i + ticks);
      while (close !== -1 && (line[close - 1] === '`' || line[close + ticks] === '`')) {
        close = line.indexOf(delim, close + 1);
      }
      if (close !== -1) {
        if (i > plainStart) {
          out += protectUrlsInPlainSegment(line.slice(plainStart, i), urls);
        }
        out += line.slice(i, close + ticks);
        i = close + ticks;
        plainStart = i;
        continue;
      }
      i += ticks;
      continue;
    }
    i += 1;
  }
  if (plainStart < line.length) {
    out += protectUrlsInPlainSegment(line.slice(plainStart), urls);
  }
  return out;
}

/**
 * Protect HTTP(S) URLs containing `*` or `~` before `parseMarkdownToDoc` so emphasis/strike
 * parsing never splits a URL destination (e.g. `[Search](https://example.com/?q=**test**)`).
 */
function protectEmphasisBearingUrls(text: string): ProtectedUrlState {
  if (
    (!text.includes('http://') && !text.includes('https://')) ||
    (!text.includes('*') && !text.includes('~')) ||
    text.includes(URL_PLACEHOLDER_PREFIX)
  ) {
    return { text, urls: [] };
  }
  const urls: string[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let activeFence: { closeRe: RegExp } | null = null;
  const out = lines.map((line, i) => {
    if (activeFence) {
      const stripped = line.replace(/^[ ]{0,3}(?:>[ \t]*)*/, '');
      if (activeFence.closeRe.test(stripped)) activeFence = null;
      return line;
    }
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? '';
      const char = marker[0] as '`' | '~';
      if (char === '~' || !info.includes('`')) {
        const closeRe = new RegExp(`^${char}{${marker.length},}[ \\t]*$`);
        let hasClosingFence = false;
        for (let j = i + 1; j < lines.length; j += 1) {
          const candidate = lines[j]!.replace(/^[ ]{0,3}(?:>[ \t]*)*/, '');
          if (closeRe.test(candidate)) {
            hasClosingFence = true;
            break;
          }
        }
        if (hasClosingFence) {
          activeFence = { closeRe };
          return line;
        }
      }
    }
    return protectUrlsOutsideInlineCode(line, urls);
  });
  return { text: out.join('\n'), urls };
}

function restoreProtectedUrls(value: string, urls: readonly string[]): string {
  if (urls.length === 0 || !value.includes(URL_PLACEHOLDER_PREFIX)) return value;
  URL_PLACEHOLDER_RE.lastIndex = 0;
  return value.replace(URL_PLACEHOLDER_RE, (full, idxStr: string) => {
    const restored = urls[Number.parseInt(idxStr, 10)];
    return restored ?? full;
  });
}

function trimBareUrl(raw: string): { url: string; trailing: string } {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(') openParen += 1;
    else if (ch === ')') closeParen += 1;
    else if (ch === '[') openBracket += 1;
    else if (ch === ']') closeBracket += 1;
  }

  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (TRAILING_URL_PUNCT_RE.test(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ')' && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      continue;
    }
    if (ch === ']' && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return { url: raw.slice(0, end), trailing: raw.slice(end) };
}

/** Check in O(distance since lastIndex) whether a URL at `start` is the destination of an inert `![alt](url)`. */
function isInertMarkdownImageUrl(text: string, start: number, minScanIndex: number, trailing: string): boolean {
  if (start < 3 || text[start - 1] !== '(' || text[start - 2] !== ']') return false;
  if (!trailing.startsWith(')')) return false;
  for (let i = start - 3; i >= minScanIndex; i -= 1) {
    const ch = text[i];
    if (ch === '\n' || ch === ']') return false;
    if (ch === '[') {
      return i > 0 && text[i - 1] === '!';
    }
  }
  return false;
}

function linkifyBareUrls(text: string, keyPrefix: string, protectedUrls: readonly string[]): ReactNode {
  if (!text.includes('http://') && !text.includes('https://')) {
    return restoreProtectedUrls(text, protectedUrls);
  }
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let partIdx = 0;
  BARE_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_URL_RE.exec(text)) !== null) {
    const start = match.index;
    const raw = match[0];
    const { url, trailing } = trimBareUrl(raw);
    if (isInertMarkdownImageUrl(text, start, lastIndex, trailing)) {
      // Inert Markdown image syntax: keep literal text, never emit <img> or auto-link its URL.
      parts.push(restoreProtectedUrls(text.slice(lastIndex, start + raw.length), protectedUrls));
      lastIndex = start + raw.length;
      continue;
    }
    if (start > lastIndex) {
      parts.push(restoreProtectedUrls(text.slice(lastIndex, start), protectedUrls));
    }
    if (url) {
      const restoredUrl = restoreProtectedUrls(url, protectedUrls);
      parts.push(
        <a key={`${keyPrefix}-u${partIdx++}`} href={restoredUrl} target="_blank" rel="noreferrer noopener">
          {restoredUrl}
        </a>,
      );
    }
    if (trailing) {
      parts.push(restoreProtectedUrls(trailing, protectedUrls));
    }
    lastIndex = start + raw.length;
  }
  if (lastIndex === 0) return restoreProtectedUrls(text, protectedUrls);
  if (lastIndex < text.length) {
    parts.push(restoreProtectedUrls(text.slice(lastIndex), protectedUrls));
  }
  return parts;
}

interface InlineMarks {
  bold: boolean;
  italic: boolean;
  strike: boolean;
}

type InlinePart =
  | { kind: 'text'; text: string; marks: InlineMarks }
  | { kind: 'code'; text: string }
  | { kind: 'break' };

function wrapMarks(content: ReactNode, marks: InlineMarks): ReactNode {
  let out = content;
  if (marks.strike) out = <del>{out}</del>;
  if (marks.italic) out = <em>{out}</em>;
  if (marks.bold) out = <strong>{out}</strong>;
  return out;
}

function renderInlinePart(
  part: InlinePart,
  key: string,
  linkify: boolean,
  protectedUrls: readonly string[],
): ReactNode {
  if (part.kind === 'break') return <br key={key} />;
  if (part.kind === 'code') return <code key={key}>{restoreProtectedUrls(part.text, protectedUrls)}</code>;
  const content = linkify
    ? linkifyBareUrls(part.text, key, protectedUrls)
    : restoreProtectedUrls(part.text, protectedUrls);
  return <Fragment key={key}>{wrapMarks(content, part.marks)}</Fragment>;
}

function collectInlineParts(parent: PMNode): InlinePart[] {
  const parts: InlinePart[] = [];
  for (let i = 0; i < parent.childCount; i += 1) {
    const child = parent.child(i);
    if (child.type.name === 'hardBreak') {
      parts.push({ kind: 'break' });
      continue;
    }
    if (!child.isText) continue;
    const text = child.text ?? '';
    const hasMark = (name: string) => child.marks.some((m) => m.type.name === name);
    if (hasMark('code')) {
      parts.push({ kind: 'code', text });
    } else {
      parts.push({
        kind: 'text',
        text,
        marks: {
          bold: hasMark('bold'),
          italic: hasMark('italic'),
          strike: hasMark('strike'),
        },
      });
    }
  }
  return parts;
}

interface ResolvedLinkSpan {
  startPart: number;
  startOffset: number;
  endPart: number;
  endOffset: number;
  url: string;
}

function charBeforeOpenBracket(
  parts: readonly InlinePart[],
  partIdx: number,
  offset: number,
): string | undefined {
  if (offset > 0) {
    const current = parts[partIdx]!;
    return current.kind === 'text' ? current.text[offset - 1] : undefined;
  }
  if (partIdx > 0) {
    const prev = parts[partIdx - 1]!;
    return prev.kind === 'text' && prev.text.length > 0 ? prev.text[prev.text.length - 1] : undefined;
  }
  return undefined;
}

/**
 * Single-pass O(N) Markdown link finder across inline mark runs.
 * Avoids quadratic re-scanning on paragraphs with many unmatched `[` characters.
 */
function findExplicitLinkSpans(parts: readonly InlinePart[]): ResolvedLinkSpan[] {
  let hasCloseCandidate = false;
  for (const part of parts) {
    if (part.kind === 'text' && (part.text.includes('](http://') || part.text.includes('](https://'))) {
      hasCloseCandidate = true;
      break;
    }
  }
  if (!hasCloseCandidate) return [];

  const spans: ResolvedLinkSpan[] = [];
  const openStack: Array<{ partIdx: number; offset: number; isImage: boolean }> = [];

  for (let pIdx = 0; pIdx < parts.length; pIdx += 1) {
    const part = parts[pIdx]!;
    if (part.kind === 'break') {
      openStack.length = 0;
      continue;
    }
    if (part.kind !== 'text') continue;

    for (let c = 0; c < part.text.length; c += 1) {
      const ch = part.text[c]!;
      if (ch === '[') {
        openStack.push({
          partIdx: pIdx,
          offset: c,
          isImage: charBeforeOpenBracket(parts, pIdx, c) === '!',
        });
      } else if (ch === ']' && openStack.length > 0) {
        const opener = openStack.pop()!;
        if (opener.isImage) continue;
        const closeMatch = MD_LINK_CLOSE_RE.exec(part.text.slice(c));
        if (!closeMatch) continue;
        const hasLabel = opener.partIdx !== pIdx || c > opener.offset + 1;
        if (!hasLabel) continue;
        spans.push({
          startPart: opener.partIdx,
          startOffset: opener.offset,
          endPart: pIdx,
          endOffset: c + closeMatch[0].length,
          url: closeMatch[1]!,
        });
        // Prevent outer brackets from creating nested links around this link.
        openStack.length = 0;
        c += closeMatch[0].length - 1;
      }
    }
  }

  return spans;
}

function sliceInlineParts(
  parts: readonly InlinePart[],
  startPart: number,
  startOffset: number,
  endPart: number,
  endOffset: number,
): InlinePart[] {
  const sliced: InlinePart[] = [];
  for (let pIdx = startPart; pIdx <= endPart; pIdx += 1) {
    const part = parts[pIdx]!;
    if (part.kind !== 'text') {
      sliced.push(part);
      continue;
    }
    const from = pIdx === startPart ? startOffset : 0;
    const to = pIdx === endPart ? endOffset : part.text.length;
    if (to > from) {
      sliced.push({ kind: 'text', text: part.text.slice(from, to), marks: part.marks });
    }
  }
  return sliced;
}

/** Render inline children of a paragraph/heading, supporting `[formatted **label**](https://...)` in O(N). */
function renderInlineChildren(
  parent: PMNode,
  keyPrefix: string,
  protectedUrls: readonly string[],
): ReactNode[] {
  const parts = collectInlineParts(parent);
  const linkSpans = findExplicitLinkSpans(parts);
  if (linkSpans.length === 0) {
    return parts.map((part, idx) =>
      renderInlinePart(part, `${keyPrefix}-${idx}`, true, protectedUrls),
    );
  }

  const out: ReactNode[] = [];
  let keyCounter = 0;
  let curPart = 0;
  let curOffset = 0;

  const emitRange = (endPart: number, endOffset: number) => {
    const rangeParts = sliceInlineParts(parts, curPart, curOffset, endPart, endOffset);
    for (const rp of rangeParts) {
      out.push(renderInlinePart(rp, `${keyPrefix}-${keyCounter++}`, true, protectedUrls));
    }
  };

  for (const span of linkSpans) {
    emitRange(span.startPart, span.startOffset);
    const closeBracketOffset = span.endOffset - (span.url.length + 3); // minus `](url)`
    const labelParts = sliceInlineParts(
      parts,
      span.startPart,
      span.startOffset + 1,
      span.endPart,
      closeBracketOffset,
    );
    const linkKey = `${keyPrefix}-l${keyCounter++}`;
    const href = restoreProtectedUrls(span.url, protectedUrls);
    out.push(
      <a key={linkKey} href={href} target="_blank" rel="noreferrer noopener">
        {labelParts.map((lp, idx) =>
          renderInlinePart(lp, `${linkKey}-${idx}`, false, protectedUrls),
        )}
      </a>,
    );
    curPart = span.endPart;
    curOffset = span.endOffset;
    const endPartNode = parts[curPart];
    if (endPartNode && endPartNode.kind === 'text' && curOffset >= endPartNode.text.length) {
      curPart += 1;
      curOffset = 0;
    }
  }

  if (curPart < parts.length) {
    const lastPartIdx = parts.length - 1;
    const lastPart = parts[lastPartIdx]!;
    emitRange(lastPartIdx, lastPart.kind === 'text' ? lastPart.text.length : 0);
  }

  return out;
}

function renderComposerChildren(
  parent: PMNode,
  keyPrefix: string,
  protectedUrls: readonly string[],
): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let i = 0; i < parent.childCount; i += 1) {
    nodes.push(renderComposerNode(parent.child(i), `${keyPrefix}-${i}`, protectedUrls));
  }
  return nodes;
}

function renderComposerNode(
  node: PMNode,
  key: string,
  protectedUrls: readonly string[],
): ReactNode {
  switch (node.type.name) {
    case 'paragraph':
      if (node.childCount === 0) {
        return (
          <p key={key} className="nara-prose-user-empty">
            <br />
          </p>
        );
      }
      return <p key={key}>{renderInlineChildren(node, key, protectedUrls)}</p>;
    case 'heading': {
      const level = Math.min(3, Math.max(1, Number(node.attrs.level) || 1));
      const children = renderInlineChildren(node, key, protectedUrls);
      if (level === 1) return <h1 key={key}>{children}</h1>;
      if (level === 2) return <h2 key={key}>{children}</h2>;
      return <h3 key={key}>{children}</h3>;
    }
    case 'bulletList':
      return <ul key={key}>{renderComposerChildren(node, key, protectedUrls)}</ul>;
    case 'orderedList': {
      const start = Number(node.attrs.start);
      return (
        <ol key={key} start={Number.isInteger(start) && start > 1 ? start : undefined}>
          {renderComposerChildren(node, key, protectedUrls)}
        </ol>
      );
    }
    case 'listItem':
      return <li key={key}>{renderComposerChildren(node, key, protectedUrls)}</li>;
    case 'blockquote':
      return <blockquote key={key}>{renderComposerChildren(node, key, protectedUrls)}</blockquote>;
    case 'codeBlock': {
      const language = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
      const langToken = language.split(/\s+/)[0] ?? '';
      return (
        <CodeBlock key={key} className={langToken ? `language-${langToken}` : undefined}>
          {restoreProtectedUrls(node.textContent, protectedUrls)}
        </CodeBlock>
      );
    }
    default:
      return <p key={key}>{restoreProtectedUrls(node.textContent, protectedUrls)}</p>;
  }
}

export function UserMessageMarkdown({ text }: { text: string }) {
  const parsed = useMemo(() => {
    if (exceedsUserMarkdownBudget(text)) return null;
    try {
      const protectedState = protectEmphasisBearingUrls(text);
      return {
        doc: parseMarkdownToDoc(protectedState.text, getUserMarkdownSchema()),
        protectedUrls: protectedState.urls,
      };
    } catch {
      return null;
    }
  }, [text]);

  if (!parsed) {
    return <div className="nara-msg-user-plain">{text}</div>;
  }

  return (
    <div className="nara-prose nara-prose-user">
      {renderComposerChildren(parsed.doc, 'u', parsed.protectedUrls)}
    </div>
  );
}
