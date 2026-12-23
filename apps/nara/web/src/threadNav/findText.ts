export const MAX_FIND_MATCHES = 999;
const ROW = '[data-transcript-key]';
const SKIPPED =
  'button, textarea, input, script, style, svg, [hidden], [inert], [aria-hidden="true"], .nara-msg-action-bar';
const BLOCKS =
  'p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, dt, dd, div, section, article, details, summary';

interface TextSpan {
  node: Text;
  start: number;
}

export function findOccurrences(text: string, query: string, limit = MAX_FIND_MATCHES): number[] {
  const needle = query.toLocaleLowerCase();
  const haystack = text.toLocaleLowerCase();
  if (!needle || haystack.length !== text.length) return needle ? scan(text, query, limit) : [];
  return scan(haystack, needle, limit);
}

function scan(haystack: string, needle: string, limit: number): number[] {
  const found: number[] = [];
  let from = 0;
  while (found.length < limit) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    found.push(at);
    from = at + needle.length;
  }
  return found;
}

function flatten(root: Element): { text: string; spans: TextSpan[] } {
  const spans: TextSpan[] = [];
  let text = '';
  let lastBlock: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node instanceof Element
        ? node.matches(SKIPPED)
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_SKIP
        : NodeFilter.FILTER_ACCEPT,
  });
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const content = node.nodeValue ?? '';
    if (!content) continue;
    const block = node.parentElement?.closest(BLOCKS) ?? null;
    if (text && block !== lastBlock) text += '\n';
    lastBlock = block;
    spans.push({ node: node as Text, start: text.length });
    text += content;
  }
  return { text, spans };
}

function spanAt(spans: readonly TextSpan[], offset: number): TextSpan {
  let low = 0;
  let high = spans.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (spans[middle]!.start <= offset) low = middle;
    else high = middle - 1;
  }
  return spans[low]!;
}

export function findRanges(root: Element, query: string): Range[] {
  const needle = query.trim();
  if (!needle) return [];
  const ranges: Range[] = [];
  for (const row of root.querySelectorAll(ROW)) {
    if (row.parentElement?.closest(ROW)) continue;
    const { text, spans } = flatten(row);
    if (spans.length === 0) continue;
    for (const start of findOccurrences(text, needle, MAX_FIND_MATCHES)) {
      const first = spanAt(spans, start);
      const last = spanAt(spans, start + needle.length - 1);
      const range = document.createRange();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, start + needle.length - last.start);
      if (range.getClientRects().length > 0) ranges.push(range);
    }
    if (ranges.length >= MAX_FIND_MATCHES) break;
  }
  return ranges;
}

export function nearestMatch(ranges: readonly Range[], viewportMiddle: number): number {
  let best = -1;
  let distance = Number.POSITIVE_INFINITY;
  ranges.forEach((range, index) => {
    const rect = range.getBoundingClientRect();
    const away = Math.abs(rect.top + rect.height / 2 - viewportMiddle);
    if (away < distance) {
      best = index;
      distance = away;
    }
  });
  return best;
}
