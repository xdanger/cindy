// Basis: a reply that is still streaming used to be re-read from its first character on every
// update, so a long reply cost O(N²) and dropped frames. It is now cut into finished blocks that
// are read once plus the block still being written; a wrong cut would draw a broken reply.
// Coverage gap: nothing checked where a growing reply may be cut, or that the cut blocks read
// the same as the whole reply.
// Minimal failing input: a long reply followed by "```\na\n\nb\n```" cut at the blank line inside
// the fence, or "1. a\n\n2" cut before the "2" that turns into a second list item once "." arrives.
// Tier: unit (pure text in, block list out)
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import {
  MARKDOWN_SYNTAX_PLUGINS,
  advanceMarkdownStreamSplit,
  markdownStreamBlocks,
  settleMarkdownStreamSplit,
  type MarkdownStreamSplit,
} from './markdownStreamBlocks';

// The opening of a long reply, in paragraphs short enough that each update reads little.
const HEAD = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} of a long reply that keeps going for a while.\n\n`).join('');

const reference = unified().use(remarkParse).use(MARKDOWN_SYNTAX_PLUGINS).freeze();

function withoutPositions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPositions);
  if (!value || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'position') out[key] = withoutPositions(entry);
  }
  return out;
}

const parsed = new Map<string, unknown[]>();
/**
 * The top-level blocks of `text`. HEAD is plain paragraphs closed by a blank line, so it reads
 * the same alone; reading it once keeps every step of a long reply cheap to check.
 */
function topLevel(text: string): unknown[] {
  if (text.startsWith(HEAD) && text.length > HEAD.length) {
    return [...topLevel(HEAD), ...topLevel(text.slice(HEAD.length))];
  }
  let nodes = parsed.get(text);
  if (!nodes) {
    nodes = withoutPositions((reference.parse(text) as { children: unknown[] }).children) as unknown[];
    parsed.set(text, nodes);
  }
  return nodes;
}

/** Feeds `doc` in the given pieces and checks, after each one, that the blocks read as the whole. */
function stream(doc: string, pieces: readonly number[]): MarkdownStreamSplit {
  let split: MarkdownStreamSplit | null = null;
  // The long opening arrives at once; the part under test arrives in the given pieces.
  let end = 0;
  let step = -1;
  while (end < doc.length) {
    end = Math.min(doc.length, end + (step < 0 && doc.startsWith(HEAD) ? HEAD.length : pieces[step % pieces.length]!));
    step += 1;
    const text = doc.slice(0, end);
    const previous: MarkdownStreamSplit | null = split;
    split = advanceMarkdownStreamSplit(previous, text);
    const blocks = markdownStreamBlocks(split);
    expect(blocks.map((block) => block.text).join('')).toBe(text);
    if (previous && !split.whole) {
      // A cut that became final never changes again, so the text in front of it is never read twice.
      expect(split.starts.slice(0, previous.starts.length)).toEqual(previous.starts);
    }
    expect(blocks.flatMap((block) => topLevel(block.text))).toEqual(topLevel(text));
  }
  return split!;
}

/** Offsets, counted from the end of HEAD, where the part after HEAD is cut. */
const cutsAfterHead = (split: MarkdownStreamSplit): number[] =>
  markdownStreamBlocks(split)
    .map((block) => block.start - HEAD.length)
    .filter((start) => start > 0);

describe('cutting a growing Markdown reply into blocks', () => {
  it('cuts a reply from its first blocks on, so that no length is ever crossed that would redraw it', () => {
    const doc = 'One.\n\nTwo.\n\nThree.\n';
    for (const pieces of [[1], [3], [100]]) {
      expect(markdownStreamBlocks(stream(doc, pieces)).map((block) => block.text)).toEqual([
        'One.\n\n',
        'Two.\n\n',
        'Three.\n',
      ]);
    }
  });

  // Each entry is the reply after HEAD, written as the blocks a cut may fall between.
  it.each<[string, string[]]>([
    ['a fence that is still open keeps its blank lines', ['```ts\nconst a = 1;\n\nconst b = 2;\n']],
    ['a formula that is still open keeps its blank lines', ['$$\na = 1\n\nb = 2\n']],
    ['a closed formula with blank lines is one block', ['$$\na = 1\n\nb = 2\n$$\n\n', 'After the formula.\n']],
    [
      'a closed fence with blank lines is one block',
      ['```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n', 'After the fence.\n'],
    ],
    [
      'a longer or tilde fence is not closed by a shorter or different one',
      ['````md\n```\n\ninner\n```\n\nstill code\n````\n\n', '~~~\n```\n\n~~~\n\n', 'After the fences.\n'],
    ],
    [
      'an indented fence inside a list item stays with its item',
      ['- step\n\n  ```sh\n  ls\n\n  pwd\n  ```\n\n- next\n\n', 'After the list.\n'],
    ],
    [
      'an open fence inside a list item stays with the fence after the list',
      // Alone, the fence keeps its trailing blank line; followed by another block it does not.
      ['- step\n  ```\n  code\n  \n```js\nmore\n```\n\n', 'After the fences.\n'],
    ],
    [
      'a table stays whole and ends at the blank line',
      ['Intro.\n', '| a | b |\n| - | - |\n| 1 | 2 |\n| 3 | 4 |\n\n', 'After the table.\n'],
    ],
    [
      'a loose list with indented continuation is one block',
      ['1. one\n\n   more of one\n\n2. two\n   - nested\n\n     deep\n\n', 'After the list.\n'],
    ],
    [
      'a line that can still join the list before it is not cut off',
      // "2" alone is a paragraph; "2." makes it the second item of the list.
      ['1. one\n\n2. two\n\n', 'After the list.\n'],
    ],
    [
      'quotes separated by a blank line are separate, a lazy line is not',
      ['> first\nlazy line\n\n', '> second\n>\n> same quote\n\n', 'After the quotes.\n'],
    ],
    ['an HTML comment keeps its blank lines', ['<!--\n\nhidden\n-->\n\n', 'After the comment.\n']],
    [
      'indented code stays with the blocks around it',
      // After indented code the parser reads a bare "-" as a list item or as text depending on
      // what stood in front of the code, so the code never sits at the edge of a cut.
      ['Intro.\n\n    code\n\n    more code\n\n-\nplain\n\n', 'After the code.\n'],
    ],
    ['a heading underline stays with its text', ['Title\n=====\n\n', 'Body.\n\n', 'After the heading.\n']],
    [
      'a loose list with pasted bullets and em-space children is one block',
      ['• 第一项\n\n• 第二项\n\n ◦ 子项\n  ▪ 孙项\n\n', 'After the list.\n'],
    ],
    [
      'a quoted list with pasted bullets is one block',
      ['> 1. 调用说明：\n>    ◦ **国内**\n>      ▪ 细节\n>    ◦ 海外\n> 2. 后续工作\n\n', 'After the quote.\n'],
    ],
  ])('%s', (_name, parts) => {
    const allowed = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('').length);
    for (const pieces of [[1], [7], [4_000]]) {
      const cuts = cutsAfterHead(stream(HEAD + parts.join(''), pieces));
      expect(allowed).toEqual(expect.arrayContaining(cuts));
      // However it arrives, the last block stands on its own.
      if (parts.length > 1) expect(cuts).toContain(allowed[allowed.length - 1]);
    }
  });

  it.each([
    ['a reference definition', '[docs]: https://example.com/docs\n\nAfter.\n'],
    ['a footnote', '[^1]: The source.\n\nAfter.\n'],
    ['a definition inside a quote', '> [docs]: https://example.com/docs\n\nAfter.\n'],
    ['a definition whose label spans two lines', '[the\ndocs]: https://example.com/docs\n\nAfter.\n'],
    ['a definition whose address is on the next line', '[docs]:\nhttps://example.com/docs\n\nAfter.\n'],
    // Still unfinished, and arriving together with an earlier "]:" that defines nothing.
    ['a footnote behind other text holding "]:"', 'items[0]: value\n[^1]: The so'],
  ])('reads the reply whole from the moment it holds %s', (_name, definition) => {
    const before = `${HEAD}See [the docs][docs], [the docs] and a claim.[^1]\n\nMore.\n\n`;
    expect(markdownStreamBlocks(stream(before, [7])).length).toBeGreaterThan(1);
    const doc = before + definition;
    // Whether it arrives a character at a time or with several lines at once.
    for (const pieces of [[1], [13], [400]]) {
      expect(markdownStreamBlocks(stream(doc, pieces))).toEqual([{ start: 0, text: doc }]);
    }
  });

  it('reads the reply whole once a long pasted list gains a definition behind its bullet', () => {
    const list = Array.from({ length: 300 }, (_, i) => `• item ${i}\n`).join('');
    const before = `${HEAD}See [the docs][docs].\n\n${list}`;
    const split = stream(before, [4_000]);
    expect(markdownStreamBlocks(split).length).toBeGreaterThan(1);
    const doc = `${before}• [docs]: https://example.com/docs\n`;
    expect(markdownStreamBlocks(advanceMarkdownStreamSplit(split, doc))).toEqual([{ start: 0, text: doc }]);
  });

  it('gives every block its own place from its first character and never merges two', () => {
    // Nothing that is already drawn moves into another block when more text arrives, so a
    // control in it (a download that was just started) is not reset.
    const before = `${HEAD}A finished paragraph.\n\n`;
    const written = stream(`${before}S`, [1]);
    expect(markdownStreamBlocks(written).pop()).toEqual({ start: before.length, text: 'S' });
    const link = 'See [the file](./report.pdf) for more.\n\n';
    // The next update brings several blocks at once.
    const grown = advanceMarkdownStreamSplit(stream(before + link.slice(0, -2), [1]), `${before}${link}Two.\n\nThree.\n\nFour`);
    expect(markdownStreamBlocks(grown).slice(-4).map((block) => block.text)).toEqual([
      link,
      'Two.\n\n',
      'Three.\n\n',
      'Four',
    ]);
  });

  it('reads one long growing block again only now and then', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `const value${i} = items[${i}];\n`);
    let split = stream(`${HEAD}\`\`\`ts\n`, [7]);
    const looks = new Set<number>();
    for (const line of lines) {
      split = advanceMarkdownStreamSplit(split, split.source + line);
      looks.add(split.lookAt);
    }
    // Reading the block again on every line would double the cost of drawing it.
    expect(looks.size).toBeLessThan(40);
    expect(cutsAfterHead(split)).toEqual([]);
  });

  it('starts over when the text is replaced instead of grown', () => {
    const first = stream(`${HEAD}One.\n\nTwo.\n\nThree.\n`, [50]);
    expect(markdownStreamBlocks(first).length).toBeGreaterThan(1);
    const replaced = `Rewritten. ${HEAD}Only.\n`;
    expect(markdownStreamBlocks(advanceMarkdownStreamSplit(first, replaced))).toEqual(
      markdownStreamBlocks(advanceMarkdownStreamSplit(null, replaced)),
    );
  });

  it('keeps the blocks of a finished reply only when they read as the whole reply', () => {
    const doc = `${HEAD}One.\n\n\`\`\`ts\nconst a = 1;\n\nconst b = 2;\n\`\`\`\n\nLast words`;
    const grown = stream(doc.slice(0, -4), [9]);
    const settled = settleMarkdownStreamSplit(grown, doc);
    const starts = markdownStreamBlocks(settled!).map((block) => block.start);
    expect(starts).toEqual(markdownStreamBlocks(grown).map((block) => block.start));
    expect(starts.length).toBeGreaterThan(2);
    expect(markdownStreamBlocks(settled!).map((block) => block.text).join('')).toBe(doc);
    expect(settleMarkdownStreamSplit(settled, doc)).toBe(settled);

    // A cut that does not hold (here inside the fence) sends the reply back to one whole read.
    const insideFence = doc.indexOf('\n\nconst b') + 1;
    const wrong = { ...grown, source: doc, starts: [insideFence], open: null };
    expect(settleMarkdownStreamSplit(wrong, doc)).toBeNull();
    expect(settleMarkdownStreamSplit(grown, `Other text. ${doc}`)).toBeNull();
    expect(settleMarkdownStreamSplit(null, doc)).toBeNull();
    expect(settleMarkdownStreamSplit(grown, `${doc}\n\n[docs]: https://example.com/docs\n`)).toBeNull();
  });

  it('reads the same as the whole reply for random mixes of block constructs', () => {
    const lines = [
      '', '', '', 'plain text', 'more text', 'text with two spaces  ', '- item', '  - nested', '  continuation',
      '   - three', '* star', '+ plus', '-', '1. one', '2. two', '2', '1) paren', '- [ ] task', '> quote', '>',
      '> - quoted item', 'lazy', '```', '```js', '~~~', '````', '   ```', '    indented', '\ttabbed', '| a | b |',
      '| - | - |', '| 1 | 2 |', '# heading', '===', '---', '***', '<div>', '</div>', '<!--', '-->', '<pre>',
      '</pre>', '<details>', '**bold** and `code`', '[link](https://example.com)', 'a\\', '  ', '\r',
      'see [ref] and a note[^1]', '[ref]: https://example.com', '[^1]: note', 'items[0]: value',
      '$$', '$x^2$ and $5', '$$a$$ inline',
    ];
    // Deterministic generator, so a failure can be replayed from its seed.
    const random = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let cuts = 0;
    for (let seed = 1; seed <= 30; seed += 1) {
      const next = random(seed);
      const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
      const doc = HEAD + Array.from({ length: 30 }, () => pick(lines)).join('\n');
      const pieces = Array.from({ length: 12 }, () => 1 + Math.floor(next() * 24));
      cuts += cutsAfterHead(stream(doc, pieces)).length;
    }
    expect(cuts).toBeGreaterThan(30);
  });
});
