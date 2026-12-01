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
  parseMarkdownToDoc,
  trimBareUrl,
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

/** Check in O(distance since lastIndex) whether a URL at `start` is the destination of an inert `![alt](url)`. */
function isInertMarkdownImageUrl(
  text: string,
  start: number,
  minScanIndex: number,
  trailing: string,
): boolean {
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

function linkifyBareUrls(text: string, keyPrefix: string): ReactNode {
  if (!text.includes('http://') && !text.includes('https://')) {
    return text;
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
      parts.push(text.slice(lastIndex, start + raw.length));
      lastIndex = start + raw.length;
      continue;
    }
    if (start > lastIndex) {
      parts.push(text.slice(lastIndex, start));
    }
    if (url) {
      parts.push(
        <a key={`${keyPrefix}-u${partIdx++}`} href={url} target="_blank" rel="noreferrer noopener">
          {url}
        </a>,
      );
    }
    if (trailing) {
      parts.push(trailing);
    }
    lastIndex = start + raw.length;
  }
  if (lastIndex === 0) return text;
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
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

function renderInlinePart(part: InlinePart, key: string, linkify: boolean): ReactNode {
  if (part.kind === 'break') return <br key={key} />;
  if (part.kind === 'code') return <code key={key}>{part.text}</code>;
  const content = linkify ? linkifyBareUrls(part.text, key) : part.text;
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
    if (
      part.kind === 'text' &&
      (part.text.includes('](http://') || part.text.includes('](https://'))
    ) {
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
function renderInlineChildren(parent: PMNode, keyPrefix: string): ReactNode[] {
  const parts = collectInlineParts(parent);
  const linkSpans = findExplicitLinkSpans(parts);
  if (linkSpans.length === 0) {
    return parts.map((part, idx) => renderInlinePart(part, `${keyPrefix}-${idx}`, true));
  }

  const out: ReactNode[] = [];
  let keyCounter = 0;
  let curPart = 0;
  let curOffset = 0;

  const emitRange = (endPart: number, endOffset: number) => {
    const rangeParts = sliceInlineParts(parts, curPart, curOffset, endPart, endOffset);
    for (const rp of rangeParts) {
      out.push(renderInlinePart(rp, `${keyPrefix}-${keyCounter++}`, true));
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
    out.push(
      <a key={linkKey} href={span.url} target="_blank" rel="noreferrer noopener">
        {labelParts.map((lp, idx) => renderInlinePart(lp, `${linkKey}-${idx}`, false))}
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

function renderComposerChildren(parent: PMNode, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  for (let i = 0; i < parent.childCount; i += 1) {
    nodes.push(renderComposerNode(parent.child(i), `${keyPrefix}-${i}`));
  }
  return nodes;
}

function renderComposerNode(node: PMNode, key: string): ReactNode {
  switch (node.type.name) {
    case 'paragraph':
      if (node.childCount === 0) {
        return (
          <p key={key} className="nara-prose-user-empty">
            <br />
          </p>
        );
      }
      return <p key={key}>{renderInlineChildren(node, key)}</p>;
    case 'heading': {
      const level = Math.min(3, Math.max(1, Number(node.attrs.level) || 1));
      const children = renderInlineChildren(node, key);
      if (level === 1) return <h1 key={key}>{children}</h1>;
      if (level === 2) return <h2 key={key}>{children}</h2>;
      return <h3 key={key}>{children}</h3>;
    }
    case 'bulletList':
      return <ul key={key}>{renderComposerChildren(node, key)}</ul>;
    case 'orderedList': {
      const start = Number(node.attrs.start);
      return (
        <ol key={key} start={Number.isInteger(start) && start > 1 ? start : undefined}>
          {renderComposerChildren(node, key)}
        </ol>
      );
    }
    case 'listItem':
      return <li key={key}>{renderComposerChildren(node, key)}</li>;
    case 'blockquote':
      return <blockquote key={key}>{renderComposerChildren(node, key)}</blockquote>;
    case 'codeBlock': {
      const language = typeof node.attrs.language === 'string' ? node.attrs.language.trim() : '';
      const langToken = language.split(/\s+/)[0] ?? '';
      return (
        <CodeBlock key={key} className={langToken ? `language-${langToken}` : undefined}>
          {node.textContent}
        </CodeBlock>
      );
    }
    default:
      return <p key={key}>{node.textContent}</p>;
  }
}

export function UserMessageMarkdown({ text }: { text: string }) {
  const doc = useMemo(() => {
    if (exceedsUserMarkdownBudget(text)) return null;
    try {
      return parseMarkdownToDoc(text, getUserMarkdownSchema(), { preserveUrls: true });
    } catch {
      return null;
    }
  }, [text]);

  if (!doc) {
    return <div className="nara-msg-user-plain">{text}</div>;
  }

  return <div className="nara-prose nara-prose-user">{renderComposerChildren(doc, 'u')}</div>;
}
