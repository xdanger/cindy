import { normalizeMathDelimiters } from '@cindy/maker-shared/math-markdown';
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

const parser = unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();

const MATH_HINT_RE = /\\[([]|\$\$/;
const MAX_CONTAINER_DEPTH = 8;
const QUOTE_MARKER_RE = /^ {0,3}> ?/;
const LIST_MARKER_RE = /^([ \t]*(?:[-+*•◦▪]|\d{1,9}[.)]))([ \t]+|(?=\n|$))/;
const LITERAL_NODE_TYPES = new Set(['link', 'image', 'definition', 'inlineCode']);
const MASK_OPEN = '\uE000';
const MASK_CLOSE = '\uE001';
const MASK_RE = /\uE000(\d+)\uE001/g;
const DISPLAY_BRACKET_OPEN_RE = /^[ \t>]*\\\[/;
const CODE_FENCE_RE = /^[ \t>]*(`{3,}|~{3,})/;

function displayBracketOpenAfter(text: string, from: number, to: number, open: boolean): boolean {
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
    } else if (open) {
      if (line.includes('\\]')) open = false;
    } else if (marker) {
      fence = marker;
    } else if (DISPLAY_BRACKET_OPEN_RE.test(line)) {
      open = !line.includes('\\]', line.indexOf('\\[') + 2);
    }
  }
  return open;
}

export function joinBlocksAcrossDisplayMath(blocks: readonly MarkdownBlock[]): MarkdownBlock[] {
  const joined: MarkdownBlock[] = [];
  let open = false;
  for (const block of blocks) {
    const previous = joined[joined.length - 1];
    if (previous && open) joined[joined.length - 1] = { start: previous.start, text: previous.text + block.text };
    else joined.push(block);
    if (open || block.text.includes('\\[')) open = displayBracketOpenAfter(block.text, 0, block.text.length, open);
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

function collectLiterals(nodes: readonly SyntaxNode[], from: number, to: number, into: [number, number][]): void {
  for (const node of nodes) {
    const start = node.position?.start;
    const end = node.position?.end;
    if (
      LITERAL_NODE_TYPES.has(node.type) &&
      start?.offset !== undefined &&
      end?.offset !== undefined &&
      start.line === end.line &&
      start.offset >= from &&
      end.offset <= to
    ) {
      into.push([start.offset, end.offset]);
    } else if (node.children) {
      collectLiterals(node.children, from, to, into);
    }
  }
}

function normalizeRun(text: string, from: number, to: number, nodes: readonly SyntaxNode[]): string {
  const run = text.slice(from, to);
  if (!MATH_HINT_RE.test(run)) return run;
  const ranges: [number, number][] = [];
  if (!run.includes(MASK_OPEN)) collectLiterals(nodes, from, to, ranges);
  const literals: string[] = [];
  let masked = '';
  let cursor = from;
  for (const [start, end] of ranges) {
    if (start < cursor) continue;
    masked += `${text.slice(cursor, start)}${MASK_OPEN}${literals.length}${MASK_CLOSE}`;
    literals.push(text.slice(start, end));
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
  if (!marker || marker[0].includes('\t')) return slice;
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
  const nodes = (parser.parse(text) as SyntaxNode).children ?? [];
  let out = '';
  let runStart = 0;
  let runNodes: SyntaxNode[] = [];
  let scanned = 0;
  let bracketOpen = false;
  for (const node of nodes) {
    const kept = node.type === 'code' || node.type === 'blockquote' || node.type === 'list';
    const range = kept ? lineRange(text, node, runStart, text.length) : null;
    if (range) {
      bracketOpen = displayBracketOpenAfter(text, scanned, range[0], bracketOpen);
      scanned = range[0];
    }
    if (!range || bracketOpen) {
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
    runNodes = [];
  }
  return out + normalizeRun(text, runStart, text.length, runNodes);
}
