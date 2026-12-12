import { findInlineCodeRanges, normalizeMathDelimiters } from '@cindy/maker-shared/math-markdown';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { MARKDOWN_SYNTAX_PLUGINS, type MarkdownBlock } from './markdownStreamBlocks';
import { normalizeDisplayMathFences } from './normalizeDisplayMath';

interface SourcePoint {
  line: number;
  offset?: number;
}

interface SyntaxNode {
  type: string;
  children?: SyntaxNode[];
  position?: { start: SourcePoint; end: SourcePoint };
}

function buildMathParser() {
  return unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();
}

let mathParser: ReturnType<typeof buildMathParser> | null = null;

function getMathParser() {
  if (!mathParser) mathParser = buildMathParser();
  return mathParser;
}

const MATH_HINT_RE = /\\[([]|\$\$/;
const MAX_CONTAINER_DEPTH = 8;
const QUOTE_MARKER_RE = /^ {0,3}> ?/;
const LIST_MARKER_RE = /^([ \t]*(?:[-+*•◦▪]|\d{1,9}[.)]))([ \t]+|(?=\n|$))/;
const LITERAL_NODE_TYPES = new Set(['link', 'image', 'definition', 'inlineCode']);
const MASK_OPEN = '\uE000';
const MASK_CLOSE = '\uE001';
const MASK_RE = /\uE000(\d+)\uE001/g;
const CODE_FENCE_RE = /^[ \t>]*(`{3,}|~{3,})/;
const TASK_MARKER_RE = /^\[[ xX]\](?:[ \t]|$)/;

interface OpenMath {
  bracket: boolean;
  dollars: boolean;
}

const CLOSED: OpenMath = { bracket: false, dollars: false };

function mathOpenAfter(text: string, from: number, to: number, open: OpenMath): OpenMath {
  let fence: string | null = null;
  let lineStart = from;
  while (lineStart < to) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline < 0 || newline > to ? to : newline;
    const line = text.slice(lineStart, lineEnd);
    lineStart = lineEnd + 1;
    const marker = CODE_FENCE_RE.exec(line)?.[1];
    if (fence !== null) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
    } else if (marker && !open.bracket && !open.dollars) {
      fence = marker;
    } else if (line.includes('\\') || line.includes('$$')) {
      open = mathOpenAfterLine(line, open);
    }
  }
  return open;
}

function mathOpenAfterLine(line: string, open: OpenMath): OpenMath {
  let { bracket, dollars } = open;
  const codeRanges = findInlineCodeRanges(line);
  let range = 0;
  let index = 0;
  while (index < line.length) {
    const char = line[index];
    if (char !== '\\' && char !== '$') {
      index += 1;
      continue;
    }
    while (range < codeRanges.length && codeRanges[range]![1] <= index) range += 1;
    const code = codeRanges[range];
    if (code && index >= code[0]) {
      index = code[1];
      continue;
    }
    if (char === '\\') {
      if (line[index + 1] === '[') bracket = true;
      else if (line[index + 1] === ']') bracket = false;
      index += 2;
      continue;
    }
    let runEnd = index + 1;
    while (line[runEnd] === '$') runEnd += 1;
    if (runEnd - index === 2) dollars = !dollars;
    index = runEnd;
  }
  return { bracket, dollars };
}

export function joinBlocksAcrossDisplayMath(blocks: readonly MarkdownBlock[]): MarkdownBlock[] {
  const joined: MarkdownBlock[] = [];
  let open = CLOSED;
  for (const block of blocks) {
    const previous = joined[joined.length - 1];
    if (previous && (open.bracket || open.dollars)) {
      joined[joined.length - 1] = { start: previous.start, text: previous.text + block.text };
    } else {
      joined.push(block);
    }
    if (open.bracket || open.dollars || block.text.includes('\\[') || block.text.includes('$$')) {
      open = mathOpenAfter(block.text, 0, block.text.length, open);
    }
  }
  return joined;
}

function lineRange(text: string, node: SyntaxNode, floor: number, ceiling: number): [number, number] | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return null;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  if (lineStart < floor) return null;
  const newline = text.indexOf('\n', end);
  return [lineStart, Math.min(newline < 0 ? text.length : newline, ceiling)];
}

function collectLiterals(
  text: string,
  nodes: readonly SyntaxNode[],
  from: number,
  to: number,
  into: [number, number][],
): void {
  for (const node of nodes) {
    const start = node.position?.start;
    const end = node.position?.end;
    if (
      LITERAL_NODE_TYPES.has(node.type) &&
      start?.offset !== undefined &&
      end?.offset !== undefined &&
      start.offset >= from &&
      end.offset <= to
    ) {
      const label = node.type === 'link' || node.type === 'image' ? node.children?.[node.children.length - 1] : undefined;
      const labelEnd = label?.position?.end.offset;
      const inline = labelEnd !== undefined && text.startsWith('](', labelEnd) && text[end.offset - 1] === ')';
      into.push(inline ? [labelEnd + 2, end.offset - 1] : [start.offset, end.offset]);
    } else if (node.children) {
      collectLiterals(text, node.children, from, to, into);
    }
  }
}

function normalizeRun(text: string, from: number, to: number, nodes: readonly SyntaxNode[]): string {
  const run = text.slice(from, to);
  if (!MATH_HINT_RE.test(run)) return run;
  const ranges: [number, number][] = [];
  if (!run.includes(MASK_OPEN)) collectLiterals(text, nodes, from, to, ranges);
  const literals: string[] = [];
  let masked = '';
  let cursor = from;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    masked += text.slice(cursor, start);
    masked += text
      .slice(start, end)
      .split('\n')
      .map((line) => {
        if (!line) return line;
        literals.push(line);
        return `${MASK_OPEN}${literals.length - 1}${MASK_CLOSE}`;
      })
      .join('\n');
    cursor = end;
  }
  masked += text.slice(cursor, to);
  const normalized = normalizeDisplayMathFences(normalizeMathDelimiters(masked));
  return literals.length === 0
    ? normalized
    : normalized.replace(MASK_RE, (placeholder, index: string) => literals[Number(index)] ?? placeholder);
}

function normalizeQuote(slice: string, depth: number): string {
  const inner = slice
    .split('\n')
    .map((line) => line.replace(QUOTE_MARKER_RE, ''))
    .join('\n');
  const normalized = normalizeMarkdownMath(inner, depth + 1);
  if (normalized === inner) return slice;
  return normalized
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

function normalizeListItem(slice: string, depth: number): string {
  const marker = LIST_MARKER_RE.exec(slice);
  if (!marker || /[\t•◦▪]/.test(marker[0])) return slice;
  const gap = marker[2]!.length > 4 ? marker[2]!.slice(0, 1) : marker[2]!;
  const prefix = `${marker[1]}${gap || ' '}`;
  const indent = ' '.repeat(prefix.length);
  const [first = '', ...rest] = slice.split('\n');
  const inner = [
    first.slice(marker[1]!.length + gap.length),
    ...rest.map((line) => line.replace(new RegExp(`^ {0,${prefix.length}}`), '')),
  ].join('\n');
  const normalized = normalizeMarkdownMath(inner, depth + 1);
  if (normalized === inner) return slice;
  if (TASK_MARKER_RE.test(inner) && normalized.split('\n').length !== inner.split('\n').length) return slice;
  return normalized
    .replace(/^\n+|\n+$/g, '')
    .split('\n')
    .map((line, index) => (index === 0 ? `${prefix}${line}` : line ? `${indent}${line}` : ''))
    .join('\n');
}

function normalizeList(text: string, list: SyntaxNode, from: number, to: number, depth: number): string {
  let out = '';
  let cursor = from;
  for (const item of list.children ?? []) {
    const range = lineRange(text, item, cursor, to);
    if (!range) continue;
    out += text.slice(cursor, range[0]) + normalizeListItem(text.slice(range[0], range[1]), depth);
    cursor = range[1];
  }
  return out + text.slice(cursor, to);
}

export function normalizeMarkdownMath(text: string, depth = 0): string {
  if (!MATH_HINT_RE.test(text)) return text;
  const nodes = (getMathParser().parse(text) as SyntaxNode).children ?? [];
  let out = '';
  let runStart = 0;
  let runNodes: SyntaxNode[] = [];
  let scanned = 0;
  let open = CLOSED;
  for (const node of nodes) {
    const kept = node.type === 'code' || node.type === 'blockquote' || node.type === 'list';
    const range = kept ? lineRange(text, node, runStart, text.length) : null;
    if (range) {
      open = mathOpenAfter(text, scanned, range[0], open);
      scanned = range[0];
    }
    const insideMath =
      (open.bracket && text.includes('\\]', range?.[0])) || (open.dollars && text.includes('$$', range?.[0]));
    if (!range || insideMath) {
      runNodes.push(node);
      continue;
    }
    const [from, to] = range;
    out += normalizeRun(text, runStart, from, runNodes);
    const slice = text.slice(from, to);
    if (node.type === 'code' || depth >= MAX_CONTAINER_DEPTH) out += slice;
    else if (node.type === 'blockquote') out += normalizeQuote(slice, depth);
    else out += normalizeList(text, node, from, to, depth);
    runStart = to;
    scanned = to;
    open = CLOSED;
    runNodes = [];
  }
  return out + normalizeRun(text, runStart, text.length, runNodes);
}
