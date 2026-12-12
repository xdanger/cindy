import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import remarkStrictInlineMath from './remarkStrictInlineMath';
import { remarkUnicodeListMarkers } from './remarkUnicodeListMarkers';

/** The syntax every Markdown reply is read with; the block finder below must read the same one. */
export const MARKDOWN_SYNTAX_PLUGINS = [
  remarkUnicodeListMarkers,
  remarkGfm,
  remarkCjkFriendly,
  remarkMath,
  remarkStrictInlineMath,
];

export interface MarkdownBlock {
  /** Offset of the block in the reply; stable for as long as the reply only grows. */
  start: number;
  text: string;
}

/**
 * Where a reply that is still growing is cut into blocks that each read the same alone as they
 * do inside the whole reply. Carried from one update to the next so that only the end of the
 * reply is read again.
 */
export interface MarkdownStreamSplit {
  /** The text this split describes. */
  readonly source: string;
  /** Offsets of the cuts that are final; the text in front of the last one is never read again. */
  readonly starts: readonly number[];
  /** Offset of the cut in front of the block being written, checked again on every update. */
  readonly open: number | null;
  /** Cuts up to this offset did not hold when they were about to become final; not tried again. */
  readonly refused: number;
  /** While one long block keeps growing, the text is not read again before it is this long. */
  readonly lookAt: number;
  /** Blocks of this reply depend on each other, so it is read whole from now on. */
  readonly whole: boolean;
  /** The text stopped growing and its blocks were checked against the whole text. */
  readonly settled: boolean;
}

interface SyntaxNode {
  type: string;
  children?: SyntaxNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

function buildBlockParser() {
  return unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();
}

let blockParser: ReturnType<typeof buildBlockParser> | null = null;

function getBlockParser() {
  if (!blockParser) blockParser = buildBlockParser();
  return blockParser;
}

const topLevel = (text: string): SyntaxNode[] =>
  (getBlockParser().parse(text) as SyntaxNode).children ?? [];

function sameSyntax(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((entry, index) => sameSyntax(entry, b[index]))
    );
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  keys.delete('position');
  for (const key of keys) {
    if (!sameSyntax(left[key], right[key])) return false;
  }
  return true;
}

const FENCE_RE = /^ {0,3}(?:`{3,}|~{3,})/;

function isIndentedCode(node: SyntaxNode | undefined, text: string, lineStart: number): boolean {
  return node?.type === 'code' && !FENCE_RE.test(text.slice(lineStart, lineStart + 8));
}

// A reference or footnote definition changes how text in other blocks reads.
function holdsDefinition(nodes: readonly SyntaxNode[]): boolean {
  return nodes.some(
    (node) =>
      node.type === 'definition' ||
      node.type === 'footnoteDefinition' ||
      (node.children ? holdsDefinition(node.children) : false),
  );
}

// The label of a definition opens a line with "[" and closes with "]:".
const DEFINITION_OPEN_RE = /^[ \t\u2003>*+\-\d.)•◦▪]*\[/m;

/** Whether the text added since `seen` completed a definition somewhere after `from`. */
function definitionArrived(text: string, from: number, seen: number): boolean {
  // "]:" can straddle two updates, and a destination on the following line completes it, so
  // the look starts one line before the text seen so far ended.
  const lookFrom = Math.max(from, text.lastIndexOf('\n', text.lastIndexOf('\n', seen - 1) - 1) + 1);
  const firstClose = text.indexOf(']:', lookFrom);
  if (firstClose < 0) return false;
  const run = Math.max(from, text.lastIndexOf('\n\n', firstClose) + 1);
  // Only then is the unfinished text worth reading: "]:" is common in code, a line opening
  // with "[" in front of it is not.
  return (
    DEFINITION_OPEN_RE.test(text.slice(run, text.lastIndexOf(']:'))) &&
    holdsDefinition(topLevel(text.slice(from)))
  );
}

/** A block this long is worth not reading again on every update while it grows. */
const LONG_BLOCK_CHARS = 2_000;

const NO_SPLIT: MarkdownStreamSplit = {
  source: '',
  starts: [],
  open: null,
  refused: -1,
  lookAt: 0,
  whole: false,
  settled: false,
};

/** Where `text` may be cut in front of `nodes[index]`: the start of that block's first line. */
function cutBefore(nodes: readonly SyntaxNode[], index: number, text: string): number | null {
  const node = nodes[index];
  const before = nodes[index - 1];
  const start = node?.position?.start.offset;
  const beforeStart = before?.position?.start.offset;
  const beforeEnd = before?.position?.end.offset;
  if (start === undefined || beforeStart === undefined || beforeEnd === undefined) return null;
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  if (lineStart < beforeEnd || lineStart === 0) return null;
  // The parser carries state out of an indented code block that depends on what stood in front
  // of it (a bare "-" after one is a list item or plain text), so such a block is never left at
  // the edge of a cut.
  if (
    isIndentedCode(node, text, lineStart) ||
    isIndentedCode(before, text, text.lastIndexOf('\n', beforeStart - 1) + 1)
  ) {
    return null;
  }
  return lineStart;
}

// The text in front of the open cut stays the same from one update to the next.
let readBefore: { text: string; nodes: SyntaxNode[] } | null = null;
function topLevelOnce(text: string): SyntaxNode[] {
  if (readBefore?.text !== text) readBefore = { text, nodes: topLevel(text) };
  return readBefore.nodes;
}

export function advanceMarkdownStreamSplit(
  prev: MarkdownStreamSplit | null,
  text: string,
): MarkdownStreamSplit {
  if (prev?.source === text && !prev.settled) return prev;
  const base = prev && text.startsWith(prev.source) ? prev : NO_SPLIT;
  const carried: MarkdownStreamSplit = { ...base, source: text, settled: false };
  if (base.whole) return carried;

  const readWhole: MarkdownStreamSplit = { ...NO_SPLIT, source: text, whole: true };
  let from = base.starts[base.starts.length - 1] ?? 0;
  if (text.length < base.lookAt) {
    return definitionArrived(text, from, base.source.length) ? readWhole : carried;
  }

  // Everything after the last final cut is read again, the unfinished line included, so a new
  // block is on its own from its first character and nothing drawn has to move later.
  let active = text.slice(from);
  let nodes = topLevel(active);
  if (holdsDefinition(nodes)) return readWhole;

  // A cut becomes final once a whole block stands between it and the block being written: what
  // a block reads as can still change while it or the block right after it is being written
  // ("2" turns into a list item with ".", an indented line can join the item before it). Every
  // block has to read the same alone as it does in place: an open fence inside a list item, for
  // one, keeps its trailing blank line only when nothing follows the list. Each block gets its
  // own cut, so that a block already drawn on its own is never merged into another.
  let { starts, refused } = base;
  let first = 0;
  let offset = 0;
  for (let index = 1; index <= nodes.length - 2; index += 1) {
    const cut = cutBefore(nodes, index, active);
    if (cut === null || from + cut <= refused) continue;
    if (sameSyntax(topLevel(active.slice(offset, cut)), nodes.slice(first, index))) {
      starts = [...starts, from + cut];
      first = index;
      offset = cut;
    } else {
      refused = from + cut;
    }
  }
  if (first > 0) {
    from += offset;
    active = active.slice(offset);
    const after = topLevel(active);
    if (!sameSyntax(after, nodes.slice(first))) {
      // What follows the new cuts reads differently without the text in front of it, so they
      // are given up for good and the text after the last final cut is drawn as one block.
      return { ...carried, open: null, refused: from, lookAt: 0 };
    }
    nodes = after;
  }

  let open: number | null = null;
  if (nodes.length >= 2) {
    const cut = cutBefore(nodes, nodes.length - 1, active);
    if (
      cut !== null &&
      sameSyntax(topLevel(active.slice(cut)), nodes.slice(-1)) &&
      sameSyntax(topLevelOnce(active.slice(0, cut)), nodes.slice(0, -1))
    ) {
      open = from + cut;
    }
  }

  // One block that keeps growing (a long code listing, a long list) is read again only after it
  // has grown by an eighth, so looking for its end stays cheap next to drawing it.
  const written = text.length - (open ?? from);
  const lookAt = written >= LONG_BLOCK_CHARS ? text.length + (written >> 3) : 0;
  return { source: text, starts, open, refused, lookAt, whole: false, settled: false };
}

/**
 * The split to keep now that the text has stopped growing, or null to read it whole. It is kept
 * only when its blocks read exactly as the whole text does, so that what is already on screen
 * stays as it is: redrawing it would reset every control inside, such as a running download.
 */
export function settleMarkdownStreamSplit(
  prev: MarkdownStreamSplit | null,
  text: string,
): MarkdownStreamSplit | null {
  if (!prev || !text.startsWith(prev.source)) return null;
  if (prev.settled && prev.source === text) return prev;
  const split = advanceMarkdownStreamSplit(prev, text);
  const blocks = markdownStreamBlocks(split);
  if (blocks.length < 2) return null;
  const whole = topLevel(text);
  return !holdsDefinition(whole) && sameSyntax(blocks.flatMap((block) => topLevel(block.text)), whole)
    ? { ...split, settled: true }
    : null;
}

export function markdownStreamBlocks(split: MarkdownStreamSplit): MarkdownBlock[] {
  const { source } = split;
  const cuts = split.open === null ? split.starts : [...split.starts, split.open];
  if (split.whole || cuts.length === 0) return [{ start: 0, text: source }];
  const blocks: MarkdownBlock[] = [];
  let start = 0;
  for (const next of cuts) {
    blocks.push({ start, text: source.slice(start, next) });
    start = next;
  }
  blocks.push({ start, text: source.slice(start) });
  return blocks;
}
